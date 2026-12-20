import { type BoundedTtlCache, isolateCache, TTL_MS, withTwoTierCache } from "../../../lib/cache";
import { fetchJsonWithTimeout, UpstreamError } from "../../../lib/http";

export type RecallSeverity = "LOW" | "MODERATE" | "HIGH" | "CRITICAL_CLASS_I";

export interface NormalizedRecallItem {
  agency: "US_CPSC" | "US_FDA";
  category: "consumer" | "food" | "drug" | "device";
  recall_number: string;
  recall_date: string | null;
  status: "ACTIVE" | "TERMINATED";
  severity: RecallSeverity;
  classification: string | null;
  firm: string | null;
  title: string;
  hazard_or_reason: string | null;
  remedy: string | null;
  url: string | null;
}

function extractCpscNamedList(raw: unknown): string[] {
  if (typeof raw === "string" && raw.trim()) {
    return [raw.trim()];
  }
  if (!Array.isArray(raw)) return [];
  const out: string[] = [];
  for (const item of raw) {
    if (typeof item === "string" && item.trim()) {
      out.push(item.trim());
    } else if (item && typeof item === "object") {
      const obj = item as Record<string, unknown>;
      const val =
        typeof obj.Name === "string"
          ? obj.Name
          : typeof obj.ProductName === "string"
            ? obj.ProductName
            : typeof obj.Description === "string"
              ? obj.Description
              : null;
      if (val?.trim()) out.push(val.trim());
    }
  }
  return out;
}

function truncateClean(text: string | null | undefined, maxLen = 220): string | null {
  if (!text) return null;
  const compact = text.replace(/\s+/g, " ").trim();
  if (!compact) return null;
  if (compact.length <= maxLen) return compact;
  return `${compact.slice(0, maxLen - 1).trimEnd()}…`;
}

function classifyCpscSeverity(
  title: string,
  hazard: string | null,
  injuries: string | null,
): RecallSeverity {
  const combined = `${title} ${hazard ?? ""} ${injuries ?? ""}`.toLowerCase();
  if (
    /\b(death|deaths|fatal|fatality|suffocation|strangulation|drowning|electrocution|ingestion|lead poisoning|anaphylaxis)\b/.test(
      combined,
    )
  ) {
    return "HIGH";
  }
  if (
    /\b(serious injury|choking|fire|burn|laceration|fall hazard|tip-over|entrapment|amputation|explosion|lithium)\b/.test(
      combined,
    )
  ) {
    return "HIGH";
  }
  return "MODERATE";
}

const CONTROL_CHAR_RE = /[\u0000-\u001F\u007F]/;
const MAX_CPSC_SCAN_ROWS = 2500;
const MAX_CPSC_CACHED_ROWS = 400;
const MAX_CPSC_RETURNED_ROWS = 25;
const OPENFDA_404_MAX_BYTES = 16 * 1024;

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function sanitizeExternalHttpUrl(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!trimmed || trimmed.length > 512 || CONTROL_CHAR_RE.test(trimmed)) return null;
  if (!/^https?:\/\//i.test(trimmed)) return null;
  try {
    const parsed = new URL(trimmed);
    if (parsed.protocol !== "http:" && parsed.protocol !== "https:") return null;
    if (parsed.username || parsed.password) return null;
    return parsed.toString();
  } catch {
    return null;
  }
}

interface SlimCpscRecord {
  recallNumber: string;
  recallId: number;
  sortDate: string;
  recallDate: string | null;
  severity: RecallSeverity;
  firm: string | null;
  title: string;
  hazardOrReason: string | null;
  remedy: string | null;
  url: string | null;
  brandHaystack: string;
}

function compareCpscRecordsNewestFirst(a: SlimCpscRecord, b: SlimCpscRecord): number {
  if (a.sortDate !== b.sortDate) {
    return a.sortDate > b.sortDate ? -1 : 1;
  }
  return b.recallId - a.recallId;
}

function slimCpscRows(rawRows: unknown[]): SlimCpscRecord[] {
  // CPSC returns rows in ascending RecallID order (oldest first); bound scan to the newest tail window.
  const boundedRows =
    rawRows.length > MAX_CPSC_SCAN_ROWS ? rawRows.slice(-MAX_CPSC_SCAN_ROWS) : rawRows;
  const byNumber = new Map<string, SlimCpscRecord>();

  for (const raw of boundedRows) {
    if (!isPlainObject(raw)) continue;
    const recallNumber =
      typeof raw.RecallNumber === "string" && raw.RecallNumber.trim()
        ? raw.RecallNumber.trim()
        : typeof raw.RecallID === "number"
          ? String(raw.RecallID)
          : null;
    if (!recallNumber) continue;

    const title =
      typeof raw.Title === "string" && raw.Title.trim()
        ? raw.Title.trim()
        : typeof raw.RecallTitle === "string" && raw.RecallTitle.trim()
          ? raw.RecallTitle.trim()
          : null;
    const description =
      typeof raw.Description === "string"
        ? raw.Description
        : typeof raw.RecallDescription === "string"
          ? raw.RecallDescription
          : null;
    if (!title && !description) continue;

    const manufacturers = extractCpscNamedList(raw.Manufacturers);
    const products = extractCpscNamedList(raw.Products);
    const hazards = extractCpscNamedList(raw.Hazards);
    const remedies = extractCpscNamedList(raw.Remedies);
    const injuries = extractCpscNamedList(raw.Injuries);

    const rawDate = typeof raw.RecallDate === "string" ? raw.RecallDate.slice(0, 10) : null;
    const recallDate = rawDate && /^\d{4}-\d{2}-\d{2}$/.test(rawDate) ? rawDate : null;
    const recallId =
      typeof raw.RecallID === "number" && Number.isFinite(raw.RecallID) ? raw.RecallID : 0;
    const hazardStr = truncateClean(hazards.join("; ") || description, 200);
    const injuryStr = injuries.join("; ");
    const url = sanitizeExternalHttpUrl(raw.URL) ?? sanitizeExternalHttpUrl(raw.RecallURL);

    let firm: string | null = manufacturers[0] ?? null;
    if (!firm && title) {
      const m = /^(.+?)\s+Recalls\s+/i.exec(title.slice(0, 200));
      if (m?.[1] && m[1].length <= 80) firm = m[1].trim();
    }

    const brandHaystack = `${title ?? ""} ${(description ?? "").slice(0, 300)} ${manufacturers.join(" ")} ${products.join(" ")}`
      .replace(/\s+/g, " ")
      .trim()
      .slice(0, 600)
      .toLowerCase();

    const record: SlimCpscRecord = {
      recallNumber,
      recallId,
      sortDate: recallDate ?? "",
      recallDate,
      severity: classifyCpscSeverity(title ?? "", hazardStr, injuryStr),
      firm: truncateClean(firm, 100),
      title: truncateClean(title ?? products[0] ?? "CPSC Consumer Product Recall", 180)!,
      hazardOrReason: hazardStr,
      remedy: truncateClean(remedies.join("; "), 140),
      url,
      brandHaystack,
    };

    const existing = byNumber.get(recallNumber);
    if (!existing || compareCpscRecordsNewestFirst(record, existing) < 0) {
      byNumber.set(recallNumber, record);
    }
  }

  const records = Array.from(byNumber.values());
  if (records.length > MAX_CPSC_CACHED_ROWS) {
    records.sort(compareCpscRecordsNewestFirst);
    return records.slice(0, MAX_CPSC_CACHED_ROWS);
  }
  return records;
}

function selectCpscRecallsNewestFirst(
  records: readonly SlimCpscRecord[],
  brandLower: string | null,
): NormalizedRecallItem[] {
  // Filter by brand BEFORE sorting so non-matching rows are discarded immediately
  const matching = brandLower
    ? records.filter((rec) => rec.brandHaystack.includes(brandLower))
    : [...records];
  matching.sort(compareCpscRecordsNewestFirst);

  return matching.slice(0, MAX_CPSC_RETURNED_ROWS).map((rec) => ({
    agency: "US_CPSC",
    category: "consumer",
    recall_number: rec.recallNumber,
    recall_date: rec.recallDate,
    status: "ACTIVE",
    severity: rec.severity,
    classification: null,
    firm: rec.firm,
    title: rec.title,
    hazard_or_reason: rec.hazardOrReason,
    remedy: rec.remedy,
    url: rec.url,
  }));
}

export async function fetchCpscRecalls(
  query: string,
  brand: string | null,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ items: NormalizedRecallItem[]; cacheHit: boolean }> {
  const normQuery = query.trim().replace(/\s+/g, " ").toLowerCase();
  const brandLower = brand ? brand.trim().replace(/\s+/g, " ").toLowerCase() : null;

  const fetchCachedCpscFeed = async (
    field: "ProductName" | "RecallTitle",
    retries: number,
  ): Promise<{ records: SlimCpscRecord[]; cacheHit: boolean }> => {
    const cacheKey = `commerce:cpsc:v2:${field === "ProductName" ? "product" : "title"}:${normQuery}`;
    const { value, cacheHit } = await withTwoTierCache<SlimCpscRecord[]>({
      key: cacheKey,
      ttlMs: TTL_MS.COMMERCE_CPSC_RECALLS,
      cache,
      waitUntil,
      fetcher: async () => {
        const params = new URLSearchParams({
          format: "json",
          [field]: query,
        });
        const res = await fetchJsonWithTimeout<unknown>(
          `https://www.saferproducts.gov/RestWebServices/Recall?${params.toString()}`,
          {
            provider: "US_CPSC",
            timeoutMs: 4500,
            retries,
            maxBytes: 6 * 1024 * 1024,
            fetchImpl,
          },
        );
        if (res.status !== "ok" || !Array.isArray(res.data)) {
          throw new UpstreamError(
            "US_CPSC",
            "CPSC_BAD_SCHEMA",
            "Invalid US CPSC Recall JSON array",
          );
        }
        return slimCpscRows(res.data);
      },
    });
    return { records: value, cacheHit };
  };

  const productFeed = await fetchCachedCpscFeed("ProductName", 1);
  let items = selectCpscRecallsNewestFirst(productFeed.records, brandLower);
  let allCacheHits = productFeed.cacheHit;

  // Fallback to RecallTitle if ProductName yielded 0 matches (cached independently by query alone)
  if (items.length === 0) {
    const titleFeed = await fetchCachedCpscFeed("RecallTitle", 0);
    items = selectCpscRecallsNewestFirst(titleFeed.records, brandLower);
    allCacheHits = productFeed.cacheHit && titleFeed.cacheHit;
  }

  return { items, cacheHit: allCacheHits };
}

function normalizeFdaDate(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (/^\d{8}$/.test(trimmed)) {
    return `${trimmed.slice(0, 4)}-${trimmed.slice(4, 6)}-${trimmed.slice(6, 8)}`;
  }
  if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
    return trimmed.slice(0, 10);
  }
  return null;
}

function mapFdaSeverity(classification: string | null): RecallSeverity {
  if (!classification) return "MODERATE";
  const upper = classification.toUpperCase();
  if (upper.includes("CLASS I") && !upper.includes("CLASS II") && !upper.includes("CLASS III")) {
    return "CRITICAL_CLASS_I";
  }
  if (upper.includes("CLASS II") && !upper.includes("CLASS III")) {
    return "HIGH";
  }
  if (upper.includes("CLASS III")) {
    return "LOW";
  }
  return "MODERATE";
}

async function isAuthoritativeOpenFdaNotFound(response: Response): Promise<boolean> {
  let rawText = "";
  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;
    try {
      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;
        totalBytes += value.byteLength;
        if (totalBytes > OPENFDA_404_MAX_BYTES) {
          await reader.cancel().catch(() => {});
          return false;
        }
        chunks.push(value);
      }
    } catch {
      await reader.cancel().catch(() => {});
      return false;
    }
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    rawText = new TextDecoder().decode(combined);
  } else {
    rawText = await response.text().catch(() => "");
    if (new TextEncoder().encode(rawText).byteLength > OPENFDA_404_MAX_BYTES) {
      return false;
    }
  }

  try {
    const parsed = JSON.parse(rawText) as unknown;
    return (
      isPlainObject(parsed) &&
      isPlainObject(parsed.error) &&
      parsed.error.code === "NOT_FOUND"
    );
  } catch {
    return false;
  }
}

export async function fetchOpenFdaRecalls(
  vertical: "food" | "drug" | "device",
  query: string,
  brand: string | null,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ items: NormalizedRecallItem[]; cacheHit: boolean }> {
  const cleanQuery = query
    .replace(/["\\()+:^~*?[\]{}|]/g, " ")
    .replace(/\s+/g, " ")
    .trim();
  const cleanBrand = brand
    ? brand
        .replace(/["\\()+:^~*?[\]{}|]/g, " ")
        .replace(/\s+/g, " ")
        .trim()
    : null;

  const normKey = JSON.stringify([
    vertical,
    cleanQuery.toLowerCase(),
    (cleanBrand ?? "").toLowerCase(),
  ]);
  const { value, cacheHit } = await withTwoTierCache<NormalizedRecallItem[]>({
    key: `commerce:openfda:${normKey}`,
    ttlMs: TTL_MS.COMMERCE_OPENFDA_RECALLS,
    cache,
    waitUntil,
    fetcher: async () => {
      if (!cleanQuery) return [];
      const clauses = [`product_description:"${cleanQuery}"`];
      if (cleanBrand) {
        clauses.push(`recalling_firm:"${cleanBrand}"`);
      }
      const url = `https://api.fda.gov/${vertical}/enforcement.json?search=${encodeURIComponent(clauses[0]!)}${cleanBrand ? `+AND+${encodeURIComponent(clauses[1]!)}` : ""}&sort=recall_initiation_date:desc&limit=8`;

      // Inspect HTTP 404 body to confirm openFDA's authoritative JSON error.code === "NOT_FOUND"
      const openFdaFetch: typeof fetch = async (input, init) => {
        const response = await fetchImpl(input, init);
        if (response.status !== 404) {
          return response;
        }
        const confirmedNotFound = await isAuthoritativeOpenFdaNotFound(response);
        if (confirmedNotFound) {
          return new Response(JSON.stringify({ results: [] }), {
            status: 200,
            headers: { "Content-Type": "application/json" },
          });
        }
        return new Response(null, { status: 404 });
      };

      const res = await fetchJsonWithTimeout<{ results?: unknown }>(url, {
        provider: "OPENFDA",
        timeoutMs: 4500,
        redirectPolicy: "error",
        fetchImpl: openFdaFetch,
      });

      if (res.status !== "ok" || !isPlainObject(res.data) || !Array.isArray(res.data.results)) {
        throw new UpstreamError(
          "OPENFDA",
          "OPENFDA_BAD_SCHEMA",
          "Invalid openFDA enforcement results payload",
        );
      }

      const items: NormalizedRecallItem[] = [];
      for (const rawRow of res.data.results) {
        if (!rawRow || typeof rawRow !== "object") continue;
        const row = rawRow as Record<string, unknown>;
        const recallNumber =
          typeof row.recall_number === "string" && row.recall_number.trim()
            ? row.recall_number.trim()
            : typeof row.event_id === "string"
              ? row.event_id.trim()
              : null;
        const prodDesc =
          typeof row.product_description === "string" ? row.product_description : null;
        if (!recallNumber || !prodDesc) continue;

        const classification =
          typeof row.classification === "string" && row.classification.trim()
            ? row.classification.trim()
            : null;
        const rawStatus = typeof row.status === "string" ? row.status.trim().toLowerCase() : "";
        const status: "ACTIVE" | "TERMINATED" = rawStatus.includes("ongoing")
          ? "ACTIVE"
          : "TERMINATED";

        items.push({
          agency: "US_FDA",
          category: vertical,
          recall_number: recallNumber,
          recall_date: normalizeFdaDate(row.recall_initiation_date ?? row.report_date),
          status,
          severity: mapFdaSeverity(classification),
          classification,
          firm: truncateClean(
            typeof row.recalling_firm === "string" ? row.recalling_firm : null,
            100,
          ),
          title: truncateClean(prodDesc, 180)!,
          hazard_or_reason: truncateClean(
            typeof row.reason_for_recall === "string" ? row.reason_for_recall : null,
            200,
          ),
          remedy: null,
          url: null,
        });
      }

      return items;
    },
  });

  return { items: value, cacheHit };
}
