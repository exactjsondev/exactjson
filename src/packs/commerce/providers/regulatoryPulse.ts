import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";

const FEDERAL_REGISTER_DOCS_URL = "https://www.federalregister.gov/api/v1/documents.json";

export interface FederalRegisterDocument {
  documentNumber: string;
  title: string;
  docType: string;
  abstractText: string | null;
  publicationDate: string;
  effectiveOn: string | null;
  commentsCloseOn: string | null;
  significant: boolean;
  agencies: readonly string[];
  docketIds: readonly string[];
  cfrTitles: readonly number[];
  htmlUrl: string;
}

export interface FederalRegisterResultData {
  totalCount: number;
  documents: readonly FederalRegisterDocument[];
}

export interface RegulatoryPulseQuery {
  query: string | null;
  agencySlug: string | null;
  agencyIsKnownAlias?: boolean;
  docType: "ALL" | "RULE" | "PRORULE" | "NOTICE" | "PRESDOCU";
  significantOnly: boolean;
  limit: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const REQUESTED_FIELDS = [
  "document_number",
  "title",
  "type",
  "abstract",
  "publication_date",
  "effective_on",
  "comments_close_on",
  "significant",
  "agencies",
  "docket_ids",
  "cfr_references",
  "html_url",
] as const;

export function parseFederalRegisterPayload(raw: unknown): FederalRegisterResultData {
  if (
    !isPlainObject(raw) ||
    Object.hasOwn(raw, "errors") ||
    typeof raw.count !== "number" ||
    !Number.isFinite(raw.count) ||
    (raw.count > 0 && !Array.isArray(raw.results))
  ) {
    throw new UpstreamError(
      "FEDERAL_REGISTER",
      "FEDERAL_REGISTER_BAD_SCHEMA",
      "Federal Register returned invalid or error JSON payload",
    );
  }

  const totalCount = Math.max(0, Math.round(raw.count));
  const rawResults = Array.isArray(raw.results) ? raw.results : [];

  const documents: FederalRegisterDocument[] = [];
  for (const item of rawResults) {
    if (!isPlainObject(item)) continue;
    const documentNumber =
      typeof item.document_number === "string" ? item.document_number.trim() : "";
    const title = typeof item.title === "string" ? item.title.trim() : "";
    const publicationDate =
      typeof item.publication_date === "string" ? item.publication_date.trim() : "";
    if (!documentNumber || !title || !publicationDate) continue;

    const agencies: string[] = [];
    if (Array.isArray(item.agencies)) {
      for (const ag of item.agencies) {
        if (isPlainObject(ag) && typeof ag.name === "string" && ag.name.trim()) {
          agencies.push(ag.name.trim());
        }
      }
    }

    const docketIds = Array.isArray(item.docket_ids)
      ? item.docket_ids
          .filter((d): d is string => typeof d === "string" && d.trim().length > 0)
          .slice(0, 5)
      : [];

    const cfrSet = new Set<number>();
    if (Array.isArray(item.cfr_references)) {
      for (const ref of item.cfr_references) {
        if (isPlainObject(ref) && typeof ref.title === "number" && Number.isFinite(ref.title)) {
          cfrSet.add(ref.title);
        }
      }
    }

    const rawAbstract =
      typeof item.abstract === "string" && item.abstract.trim().length > 0
        ? item.abstract.trim()
        : null;
    const abstractText =
      rawAbstract && rawAbstract.length > 280 ? `${rawAbstract.slice(0, 277)}...` : rawAbstract;

    const rawHtmlUrl = typeof item.html_url === "string" ? item.html_url.trim() : "";
    const safeHtmlUrl =
      /^https:\/\/(?:www\.)?federalregister\.gov\//.test(rawHtmlUrl) &&
      !/[\u0000-\u0020\u007f]/.test(rawHtmlUrl)
        ? rawHtmlUrl
        : `https://www.federalregister.gov/d/${encodeURIComponent(documentNumber)}`;

    documents.push({
      documentNumber,
      title,
      docType: typeof item.type === "string" ? item.type.trim() : "Unknown",
      abstractText,
      publicationDate,
      effectiveOn:
        typeof item.effective_on === "string" && item.effective_on.trim()
          ? item.effective_on.trim()
          : null,
      commentsCloseOn:
        typeof item.comments_close_on === "string" && item.comments_close_on.trim()
          ? item.comments_close_on.trim()
          : null,
      significant: item.significant === true,
      agencies: Array.from(new Set(agencies)).slice(0, 4),
      docketIds,
      cfrTitles: Array.from(cfrSet).sort((a, b) => a - b),
      htmlUrl: safeHtmlUrl,
    });
  }

  return { totalCount, documents };
}

export async function fetchFederalRegisterPulse(
  input: RegulatoryPulseQuery,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: FederalRegisterResultData; cacheHit: boolean }> {
  const cacheKey = [
    "fedreg:v2",
    input.query ? encodeURIComponent(input.query.toLowerCase()) : "_",
    input.agencySlug ? encodeURIComponent(input.agencySlug) : "_",
    input.docType,
    input.significantOnly ? "sig1" : "sig0",
    String(input.limit),
  ].join(":");

  const { value, cacheHit } = await withTwoTierCache<FederalRegisterResultData>({
    key: cacheKey,
    ttlMs: TTL_MS.GOV_REGULATORY_PULSE,
    cache,
    waitUntil,
    fetcher: async () => {
      const params = new URLSearchParams();
      params.set("per_page", String(input.limit));
      params.set("order", "newest");
      for (const field of REQUESTED_FIELDS) {
        params.append("fields[]", field);
      }
      if (input.query) {
        params.set("conditions[term]", input.query);
      }
      if (input.agencySlug) {
        params.append("conditions[agencies][]", input.agencySlug);
      }
      if (input.docType !== "ALL") {
        params.append("conditions[type][]", input.docType);
      }
      if (input.significantOnly) {
        params.set("conditions[significant]", "1");
      }

      const url = `${FEDERAL_REGISTER_DOCS_URL}?${params.toString()}`;
      const res = await fetchJsonWithTimeout<unknown>(url, {
        provider: "FEDERAL_REGISTER",
        timeoutMs: 4500,
        redirectPolicy: "error",
        maxBytes: 512 * 1024,
        fetchImpl,
      });
      if (res.status !== "ok") {
        throw new UpstreamError(
          "FEDERAL_REGISTER",
          "FEDERAL_REGISTER_UNAVAILABLE",
          "Federal Register API unavailable",
        );
      }
      return parseFederalRegisterPayload(res.data);
    },
  });

  return { data: value, cacheHit };
}
