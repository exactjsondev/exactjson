import { USER_AGENT } from "../../../config/catalog";
import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";

const MDN_ANALYZE_URL = "https://observatory-api.mdn.mozilla.net/api/v2/analyze";
const CF_DOH_URL = "https://cloudflare-dns.com/dns-query";
const MAX_MDN_RESPONSE_BYTES = 256 * 1024;
const MAX_DOH_RESPONSE_BYTES = 64 * 1024;
const MDN_TIMEOUT_MS = 9500;

interface DohAnswer {
  name?: unknown;
  type?: unknown;
  TTL?: unknown;
  data?: unknown;
}

interface DohResponse {
  Status?: unknown;
  AD?: unknown;
  Comment?: unknown;
  Answer?: DohAnswer[];
}

export interface ObservatoryTestEntry {
  pass: boolean | null;
  result: string;
  expectation: string | null;
  scoreModifier: number;
  data: unknown;
  maxAge?: number | null;
  includeSubDomains?: boolean | null;
  preload?: boolean | null;
  preloaded?: boolean | null;
}

export interface ObservatoryHistoryPoint {
  scannedAt: string;
  grade: string;
  score: number;
}

export interface MdnObservatoryData {
  scanId: number | null;
  algorithmVersion: number | null;
  scannedAt: string;
  grade: string;
  score: number;
  httpStatusCode: number | null;
  testsPassed: number;
  testsFailed: number;
  testsQuantity: number;
  responseHeaders: Readonly<Record<string, string>>;
  tests: Readonly<Record<string, ObservatoryTestEntry>>;
  history: readonly ObservatoryHistoryPoint[];
}

export type MdnObservatoryResult =
  | { status: "ok"; data: MdnObservatoryData; cacheHit: boolean }
  | { status: "not_found"; cacheHit: boolean }
  | { status: "unreachable"; detail: string; cacheHit: boolean };

export interface ParsedCaaPosture {
  present: boolean;
  inheritedFromRegistrableDomain: boolean;
  criticalFlagPresent: boolean;
  restrictsIssuance: boolean;
  blocksAllIssuance: boolean;
  wildcardIssuanceBlocked: boolean;
  authorizedCas: readonly string[];
  wildcardCas: readonly string[];
  hasIodefReporting: boolean;
}

export interface ParsedHttpsSvcbPosture {
  present: boolean;
  http3Supported: boolean;
  http2Supported: boolean;
  echAdvertised: boolean;
}

export interface ParsedDaneTlsaPosture {
  present: boolean;
  recordCount: number;
  dnssecBacked: boolean;
  effective: boolean;
}

export interface WebSecurityDnsData {
  dnssecValidated: boolean;
  dnssecBogus: boolean;
  resolvesAOrAaaa: boolean;
  ipv6Supported: boolean;
  caa: ParsedCaaPosture;
  httpsSvcb: ParsedHttpsSvcbPosture;
  daneTlsa: ParsedDaneTlsaPosture;
}

export type WebSecurityDnsResult =
  | { status: "ok"; data: WebSecurityDnsData; cacheHit: boolean }
  | { status: "not_found"; cacheHit: boolean };

function cancelBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // Ignore stream cancellation errors
  }
}

async function readBoundedText(response: Response, maxBytes: number): Promise<string> {
  const declared = response.headers.get("content-length");
  if (declared) {
    const num = Number(declared.trim());
    if (Number.isFinite(num) && num > maxBytes) {
      cancelBody(response);
      throw new UpstreamError(
        "MDN_OBSERVATORY",
        "MDN_OBSERVATORY_BODY_TOO_LARGE",
        `MDN_OBSERVATORY response exceeded ${maxBytes} byte limit`,
        response.status,
      );
    }
  }

  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let total = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      total += value.byteLength;
      if (total > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new UpstreamError(
          "MDN_OBSERVATORY",
          "MDN_OBSERVATORY_BODY_TOO_LARGE",
          `MDN_OBSERVATORY response exceeded ${maxBytes} byte limit`,
          response.status,
        );
      }
      chunks.push(value);
    }
    const merged = new Uint8Array(total);
    let offset = 0;
    for (const chunk of chunks) {
      merged.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(merged);
  }

  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new UpstreamError(
      "MDN_OBSERVATORY",
      "MDN_OBSERVATORY_BODY_TOO_LARGE",
      `MDN_OBSERVATORY response exceeded ${maxBytes} byte limit`,
      response.status,
    );
  }
  return text;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const REQUIRED_MDN_TEST_KEYS = [
  "content-security-policy",
  "strict-transport-security",
  "x-frame-options",
  "x-content-type-options",
  "redirection",
  "cookies",
  "referrer-policy",
  "subresource-integrity",
  "cross-origin-resource-sharing",
] as const;

const FORBIDDEN_PROTO_KEYS = new Set(["__proto__", "constructor", "prototype"]);

export function parseMdnAnalyzePayload(
  raw: unknown,
):
  | { status: "ok"; data: MdnObservatoryData }
  | { status: "not_found" }
  | { status: "unreachable"; detail: string } {
  if (!isPlainObject(raw) || !isPlainObject(raw.scan)) {
    throw new UpstreamError(
      "MDN_OBSERVATORY",
      "MDN_OBSERVATORY_BAD_SCHEMA",
      "MDN HTTP Observatory response missing scan object",
    );
  }

  const scan = raw.scan;
  if (typeof scan.error === "string" && scan.error.trim().length > 0) {
    const errKey = scan.error.trim().toLowerCase();
    if (errKey === "invalid-hostname-lookup" || errKey === "invalid-hostname") {
      return { status: "not_found" };
    }
    if (errKey === "scan-failed" || errKey === "site-down") {
      return {
        status: "unreachable",
        detail: "Target host did not respond over HTTP/HTTPS during Mozilla Observatory scan.",
      };
    }
    throw new UpstreamError(
      "MDN_OBSERVATORY",
      "MDN_OBSERVATORY_SCAN_ERROR",
      `MDN HTTP Observatory reported scan error '${errKey}'`,
    );
  }

  if (
    typeof scan.grade !== "string" ||
    scan.grade.trim().length === 0 ||
    typeof scan.score !== "number" ||
    !Number.isFinite(scan.score) ||
    typeof scan.scanned_at !== "string" ||
    !isPlainObject(raw.tests)
  ) {
    throw new UpstreamError(
      "MDN_OBSERVATORY",
      "MDN_OBSERVATORY_BAD_SCHEMA",
      "MDN HTTP Observatory scan missing grade, score, timestamp, or tests map",
    );
  }

  const responseHeaders: Record<string, string> = {};
  if (isPlainObject(scan.response_headers)) {
    for (const [k, v] of Object.entries(scan.response_headers)) {
      const lowerKey = k.toLowerCase();
      if (FORBIDDEN_PROTO_KEYS.has(lowerKey)) continue;
      if (typeof v === "string") {
        responseHeaders[lowerKey] = v;
      } else if (Array.isArray(v)) {
        const joined = v.filter((item): item is string => typeof item === "string").join(", ");
        if (joined) responseHeaders[lowerKey] = joined;
      }
    }
  }

  const tests: Record<string, ObservatoryTestEntry> = {};
  for (const [key, entry] of Object.entries(raw.tests)) {
    if (FORBIDDEN_PROTO_KEYS.has(key)) continue;
    if (!isPlainObject(entry) || typeof entry.result !== "string") continue;
    tests[key] = {
      pass: typeof entry.pass === "boolean" ? entry.pass : null,
      result: entry.result,
      expectation: typeof entry.expectation === "string" ? entry.expectation : null,
      scoreModifier:
        typeof entry.score_modifier === "number" && Number.isFinite(entry.score_modifier)
          ? entry.score_modifier
          : 0,
      // Retain raw test data only for HSTS header fallback; omit verbose SRI/cookie/CSP maps from cache
      data: key === "strict-transport-security" && typeof entry.data === "string" ? entry.data : null,
      ...(typeof entry.max_age === "number" && Number.isFinite(entry.max_age) && entry.max_age >= 0
        ? { maxAge: Math.round(entry.max_age) }
        : {}),
      ...(typeof entry.include_sub_domains === "boolean"
        ? { includeSubDomains: entry.include_sub_domains }
        : {}),
      ...(typeof entry.preload === "boolean" ? { preload: entry.preload } : {}),
      ...(typeof entry.preloaded === "boolean" ? { preloaded: entry.preloaded } : {}),
    };
  }

  for (const reqKey of REQUIRED_MDN_TEST_KEYS) {
    if (!Object.hasOwn(tests, reqKey)) {
      throw new UpstreamError(
        "MDN_OBSERVATORY",
        "MDN_OBSERVATORY_BAD_SCHEMA",
        `MDN HTTP Observatory response missing required core test '${reqKey}'`,
      );
    }
  }

  const history: ObservatoryHistoryPoint[] = [];
  if (Array.isArray(raw.history)) {
    for (const item of raw.history) {
      if (
        isPlainObject(item) &&
        typeof item.scanned_at === "string" &&
        typeof item.grade === "string" &&
        typeof item.score === "number" &&
        Number.isFinite(item.score)
      ) {
        history.push({
          scannedAt: item.scanned_at,
          grade: item.grade.trim(),
          score: item.score,
        });
      }
    }
  }

  const testsPassed =
    typeof scan.tests_passed === "number" && Number.isFinite(scan.tests_passed)
      ? Math.max(0, Math.round(scan.tests_passed))
      : 0;
  const testsFailed =
    typeof scan.tests_failed === "number" && Number.isFinite(scan.tests_failed)
      ? Math.max(0, Math.round(scan.tests_failed))
      : 0;
  const testsQuantity =
    typeof scan.tests_quantity === "number" && Number.isFinite(scan.tests_quantity)
      ? Math.max(testsPassed + testsFailed, Math.round(scan.tests_quantity))
      : testsPassed + testsFailed;

  return {
    status: "ok",
    data: {
      scanId: typeof scan.id === "number" && Number.isFinite(scan.id) ? scan.id : null,
      algorithmVersion:
        typeof scan.algorithm_version === "number" && Number.isFinite(scan.algorithm_version)
          ? scan.algorithm_version
          : null,
      scannedAt: scan.scanned_at,
      grade: scan.grade.trim(),
      score: Math.round(scan.score),
      httpStatusCode:
        typeof scan.status_code === "number" && Number.isFinite(scan.status_code)
          ? scan.status_code
          : null,
      testsPassed,
      testsFailed,
      testsQuantity,
      responseHeaders,
      tests,
      history,
    },
  };
}

type CachedMdnVal =
  | { status: "ok"; data: MdnObservatoryData }
  | { status: "not_found" }
  | { status: "unreachable"; detail: string };

export async function fetchMdnObservatoryAnalyze(
  domain: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<MdnObservatoryResult> {
  const { value, cacheHit } = await withTwoTierCache<CachedMdnVal, MdnObservatoryData>({
    key: `mdn:websec:v3:${domain}`,
    ttlMs: TTL_MS.NET_WEB_SECURITY_MDN,
    cache,
    waitUntil,
    shouldCache: (v) => v.status === "ok",
    serializeEdge: (v) => (v as { status: "ok"; data: MdnObservatoryData }).data,
    deserializeEdge: (data) => (data && typeof data.grade === "string" ? { status: "ok", data } : null),
    fetcher: async (): Promise<CachedMdnVal> => {
      const url = `${MDN_ANALYZE_URL}?host=${encodeURIComponent(domain)}`;
      const controller = new AbortController();
      const timer = setTimeout(() => controller.abort(), MDN_TIMEOUT_MS);

      try {
        const response = await fetchImpl(url, {
          method: "GET",
          headers: {
            "User-Agent": USER_AGENT,
            Accept: "application/json",
          },
          signal: controller.signal,
          redirect: "manual",
        });

        if (response.status >= 300 && response.status < 400) {
          cancelBody(response);
          throw new UpstreamError(
            "MDN_OBSERVATORY",
            "MDN_OBSERVATORY_REDIRECT_BLOCKED",
            `MDN_OBSERVATORY redirect blocked (HTTP ${response.status})`,
            response.status,
          );
        }

        if (response.status === 422) {
          const errText = await readBoundedText(response, 16 * 1024);
          let errObj: Record<string, unknown> | null = null;
          try {
            const parsed: unknown = JSON.parse(errText);
            errObj = isPlainObject(parsed) ? parsed : null;
          } catch {
            errObj = null;
          }
          const errCode = typeof errObj?.error === "string" ? errObj.error.toLowerCase() : "";

          if (errCode === "invalid-hostname-lookup") {
            return { status: "not_found" };
          }
          if (errCode === "scan-failed" || errCode === "site-down") {
            return {
              status: "unreachable",
              detail: "Target host did not respond over HTTP/HTTPS during Mozilla Observatory scan.",
            };
          }
          throw new UpstreamError(
            "MDN_OBSERVATORY",
            "MDN_OBSERVATORY_422",
            `MDN_OBSERVATORY returned 422 (${errCode || "unclassified"})`,
            422,
          );
        }

        if (!response.ok) {
          cancelBody(response);
          const code =
            response.status === 429
              ? "MDN_OBSERVATORY_429"
              : response.status >= 500
                ? "MDN_OBSERVATORY_5XX"
                : `MDN_OBSERVATORY_${response.status}`;
          throw new UpstreamError(
            "MDN_OBSERVATORY",
            code,
            `MDN_OBSERVATORY returned HTTP ${response.status}`,
            response.status,
          );
        }

        const rawText = await readBoundedText(response, MAX_MDN_RESPONSE_BYTES);
        let parsedJson: unknown;
        try {
          parsedJson = JSON.parse(rawText);
        } catch {
          throw new UpstreamError(
            "MDN_OBSERVATORY",
            "MDN_OBSERVATORY_BAD_JSON",
            "MDN_OBSERVATORY returned invalid JSON",
            response.status,
          );
        }

        return parseMdnAnalyzePayload(parsedJson);
      } catch (err) {
        if (err instanceof UpstreamError) {
          throw err;
        }
        if (err instanceof Error && err.name === "AbortError") {
          throw new UpstreamError(
            "MDN_OBSERVATORY",
            "MDN_OBSERVATORY_TIMEOUT",
            `MDN_OBSERVATORY timed out after ${MDN_TIMEOUT_MS}ms`,
            null,
          );
        }
        throw new UpstreamError(
          "MDN_OBSERVATORY",
          "MDN_OBSERVATORY_NETWORK_ERROR",
          "MDN_OBSERVATORY request failed",
          null,
        );
      } finally {
        clearTimeout(timer);
      }
    },
  });

  if (value.status === "not_found") {
    return { status: "not_found", cacheHit };
  }
  if (value.status === "unreachable") {
    return { status: "unreachable", detail: value.detail, cacheHit };
  }
  return { status: "ok", data: value.data, cacheHit };
}

const DNSSEC_BOGUS_RE = /\bEDE\s*(?:6|7|8|9|10|11|12)\b|DNSSEC|DNSKEY|RRSIG|NSEC/i;

function normalizeDohComment(comment: unknown): string {
  if (typeof comment === "string") return comment;
  if (Array.isArray(comment)) {
    return comment.filter((c): c is string => typeof c === "string").join(" ");
  }
  return "";
}

function checkDohStatus(res: DohResponse): { status: number; dnssecBogus: boolean } {
  const status = res.Status;
  if (typeof status !== "number") {
    throw new UpstreamError("CF_DOH", "CF_DOH_BAD_SCHEMA", "CF_DOH missing Status");
  }
  const comment = normalizeDohComment(res.Comment);
  if (status === 0 || status === 3) {
    return { status, dnssecBogus: false };
  }
  if (status === 2 && DNSSEC_BOGUS_RE.test(comment)) {
    return { status, dnssecBogus: true };
  }
  throw new UpstreamError("CF_DOH", "CF_DOH_SERVFAIL", `CF_DOH returned DNS Status ${status}`);
}

function checkOptionalTransportDohStatus(res: DohResponse): {
  usable: boolean;
  dnssecBogus: boolean;
} {
  const status = res.Status;
  if (typeof status !== "number") {
    throw new UpstreamError("CF_DOH", "CF_DOH_BAD_SCHEMA", "CF_DOH missing Status");
  }
  const comment = normalizeDohComment(res.Comment);
  if (status === 0 || status === 3) {
    return { usable: true, dnssecBogus: false };
  }
  if (status === 2 && DNSSEC_BOGUS_RE.test(comment)) {
    return { usable: false, dnssecBogus: true };
  }
  // Authoritative GSLB/enterprise nameservers may return NOTIMP (4), REFUSED (5), or non-DNSSEC
  // SERVFAIL (2) on optional _443._tcp TLSA (52) or HTTPS SVCB (65) while A/AAAA resolve cleanly.
  if (status === 2 || status === 4 || status === 5) {
    return { usable: false, dnssecBogus: false };
  }
  throw new UpstreamError("CF_DOH", "CF_DOH_SERVFAIL", `CF_DOH returned DNS Status ${status}`);
}

async function queryDohRecord(
  name: string,
  qtype: "A" | "AAAA" | "257" | "65" | "52",
  fetchImpl: typeof fetch,
): Promise<DohResponse> {
  const url = `${CF_DOH_URL}?name=${encodeURIComponent(name)}&type=${qtype}`;
  const res = await fetchJsonWithTimeout<DohResponse>(url, {
    provider: "CF_DOH",
    headers: { Accept: "application/dns-json" },
    redirectPolicy: "error",
    maxBytes: MAX_DOH_RESPONSE_BYTES,
    fetchImpl,
  });
  if (res.status !== "ok" || !res.data || typeof res.data.Status !== "number") {
    throw new UpstreamError("CF_DOH", "CF_DOH_BAD_SCHEMA", "CF_DOH invalid DNS JSON");
  }
  return res.data;
}

// Disjoint alternation (\\. vs [^"\\]) guarantees strictly O(n) linear-time parsing without ReDoS
const CAA_DATA_RE = /^(\d{1,3})\s+([A-Za-z0-9-]+)\s+"?((?:\\.|[^"\\])*)"?$/;

/**
 * Parses RFC 8659 CAA Resource Records (`type=257`).
 */
export function parseCaaAnswers(
  answers: readonly DohAnswer[],
  inheritedFromRegistrableDomain: boolean,
): ParsedCaaPosture {
  const caaEntries: Array<{ flags: number; tag: string; value: string }> = [];

  for (const ans of answers) {
    if (ans.type !== 257 || typeof ans.data !== "string") continue;
    const trimmed = ans.data.trim();
    const match = CAA_DATA_RE.exec(trimmed);
    if (!match) continue;
    const flags = Number.parseInt(match[1]!, 10);
    const tag = match[2]!.toLowerCase();
    const unescapedVal = match[3]!.replace(/\\(.)/g, "$1").trim();
    if (!Number.isFinite(flags) || flags < 0 || flags > 255) continue;
    caaEntries.push({ flags, tag, value: unescapedVal });
  }

  if (caaEntries.length === 0) {
    return {
      present: false,
      inheritedFromRegistrableDomain: false,
      criticalFlagPresent: false,
      restrictsIssuance: false,
      blocksAllIssuance: false,
      wildcardIssuanceBlocked: false,
      authorizedCas: [],
      wildcardCas: [],
      hasIodefReporting: false,
    };
  }

  let criticalFlagPresent = false;
  let hasIssueTag = false;
  let hasIssueWildTag = false;
  let hasIodefReporting = false;
  const issueCas = new Set<string>();
  const issueWildCas = new Set<string>();

  for (const entry of caaEntries) {
    if ((entry.flags & 128) !== 0) {
      criticalFlagPresent = true;
    }
    if (entry.tag === "issue") {
      hasIssueTag = true;
      const caDomain = (entry.value.split(";")[0] ?? "").trim().toLowerCase();
      if (caDomain.length > 0) {
        issueCas.add(caDomain);
      }
    } else if (entry.tag === "issuewild") {
      hasIssueWildTag = true;
      const caDomain = (entry.value.split(";")[0] ?? "").trim().toLowerCase();
      if (caDomain.length > 0) {
        issueWildCas.add(caDomain);
      }
    } else if (entry.tag === "iodef" && entry.value.length > 0) {
      hasIodefReporting = true;
    }
  }

  const authorizedCas = Array.from(issueCas).sort();
  // RFC 8659 §4.3: issuewild overrides issue for wildcard names when any issuewild property is present
  const effectiveWildcardCas = hasIssueWildTag ? Array.from(issueWildCas).sort() : authorizedCas;
  const blocksAllIssuance = hasIssueTag && authorizedCas.length === 0 && effectiveWildcardCas.length === 0;
  const wildcardIssuanceBlocked =
    (hasIssueWildTag && issueWildCas.size === 0) || (!hasIssueWildTag && hasIssueTag && issueCas.size === 0);
  const restrictsIssuance = hasIssueTag || hasIssueWildTag;

  return {
    present: true,
    inheritedFromRegistrableDomain,
    criticalFlagPresent,
    restrictsIssuance,
    blocksAllIssuance,
    wildcardIssuanceBlocked,
    authorizedCas,
    wildcardCas: effectiveWildcardCas,
    hasIodefReporting,
  };
}

/**
 * Parses RFC 9460 HTTPS SVCB Resource Records (`type=65`).
 */
export function parseHttpsSvcbAnswers(answers: readonly DohAnswer[]): ParsedHttpsSvcbPosture {
  let present = false;
  let http3Supported = false;
  let http2Supported = false;
  let echAdvertised = false;

  for (const ans of answers) {
    if (ans.type !== 65 || typeof ans.data !== "string") continue;
    const trimmed = ans.data.trim();
    if (!trimmed) continue;
    present = true;

    // Priority 0 is AliasMode (no SvcParams); Priority >= 1 is ServiceMode
    const parts = trimmed.split(/\s+/);
    const prio = Number.parseInt(parts[0] ?? "", 10);
    if (!Number.isFinite(prio) || prio <= 0) continue;

    const alpnMatch = trimmed.match(/(?:^|\s)alpn=(?:"([^"]+)"|([^\s"]+))/i);
    const alpnRaw = alpnMatch?.[1] ?? alpnMatch?.[2] ?? "";
    if (alpnRaw) {
      const tokens = alpnRaw
        .split(",")
        .map((t) => t.trim().toLowerCase())
        .filter(Boolean);
      if (tokens.some((t) => t === "h3" || t.startsWith("h3-"))) {
        http3Supported = true;
      }
      if (tokens.includes("h2")) {
        http2Supported = true;
      }
    }

    if (/(?:^|\s)ech=(?:"[^"]+"|[^\s"]+)/i.test(trimmed)) {
      echAdvertised = true;
    }
  }

  return {
    present,
    http3Supported,
    http2Supported,
    echAdvertised,
  };
}

function buildCaaParentCandidates(domain: string, registrableDomain: string): string[] {
  if (domain === registrableDomain) return [];
  if (!domain.endsWith(`.${registrableDomain}`)) {
    return [registrableDomain];
  }
  const intermediates: string[] = [];
  let cur = domain;
  while (true) {
    const dotIdx = cur.indexOf(".");
    if (dotIdx === -1) break;
    cur = cur.slice(dotIdx + 1);
    if (cur === registrableDomain || !cur.endsWith(`.${registrableDomain}`)) break;
    intermediates.push(cur);
  }
  // Check up to 2 nearest intermediate zones before falling back to registrableDomain (<= 3 hops total)
  return [...intermediates.slice(0, 2), registrableDomain];
}

export async function fetchWebSecurityDnsPosture(
  domain: string,
  registrableDomain: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<WebSecurityDnsResult> {
  type CachedDnsVal = { status: "not_found" } | { status: "ok"; data: WebSecurityDnsData };

  const { value, cacheHit } = await withTwoTierCache<CachedDnsVal>({
    key: `doh:websec:v3:${domain}`,
    ttlMs: TTL_MS.NET_WEB_SECURITY_DNS,
    cache,
    waitUntil,
    shouldCache: (v) => v.status === "ok",
    fetcher: async (): Promise<CachedDnsVal> => {
      const [resA, resAAAA, resCaa, resHttps, resTlsa] = await Promise.all([
        queryDohRecord(domain, "A", fetchImpl),
        queryDohRecord(domain, "AAAA", fetchImpl),
        queryDohRecord(domain, "257", fetchImpl),
        queryDohRecord(domain, "65", fetchImpl),
        queryDohRecord(`_443._tcp.${domain}`, "52", fetchImpl),
      ]);

      const chkA = checkDohStatus(resA);
      const chkAAAA = checkDohStatus(resAAAA);
      const chkCaa = checkDohStatus(resCaa);
      const chkHttps = checkOptionalTransportDohStatus(resHttps);
      const chkTlsa = checkOptionalTransportDohStatus(resTlsa);

      let dnssecBogus =
        chkA.dnssecBogus ||
        chkAAAA.dnssecBogus ||
        chkCaa.dnssecBogus ||
        chkHttps.dnssecBogus ||
        chkTlsa.dnssecBogus;

      if (!dnssecBogus && chkA.status === 3 && chkAAAA.status === 3) {
        return { status: "not_found" };
      }

      const aRecords = (Array.isArray(resA.Answer) ? resA.Answer : []).filter(
        (a) => a.type === 1 && typeof a.data === "string" && a.data !== "0.0.0.0",
      );
      const aaaaRecords = (Array.isArray(resAAAA.Answer) ? resAAAA.Answer : []).filter(
        (a) => a.type === 28 && typeof a.data === "string" && a.data !== "::",
      );

      const directCaaAnswers = (Array.isArray(resCaa.Answer) ? resCaa.Answer : []).filter(
        (a) => a.type === 257,
      );
      let caa = parseCaaAnswers(directCaaAnswers, false);

      // RFC 8659 §3 label-by-label tree-climbing fallback up to registrable organizational domain
      if (!caa.present && domain !== registrableDomain) {
        for (const parentZone of buildCaaParentCandidates(domain, registrableDomain)) {
          const resParentCaa = await queryDohRecord(parentZone, "257", fetchImpl);
          const chkParentCaa = checkDohStatus(resParentCaa);
          dnssecBogus = dnssecBogus || chkParentCaa.dnssecBogus;
          const parentAnswers = (
            Array.isArray(resParentCaa.Answer) ? resParentCaa.Answer : []
          ).filter((a) => a.type === 257);
          const parentParsed = parseCaaAnswers(parentAnswers, true);
          if (parentParsed.present) {
            caa = parentParsed;
            break;
          }
        }
      }

      const httpsSvcb = chkHttps.usable
        ? parseHttpsSvcbAnswers(Array.isArray(resHttps.Answer) ? resHttps.Answer : [])
        : {
            present: false,
            http3Supported: false,
            http2Supported: false,
            echAdvertised: false,
          };

      const tlsaAnswers = chkTlsa.usable
        ? (Array.isArray(resTlsa.Answer) ? resTlsa.Answer : []).filter(
            (a) => a.type === 52 && typeof a.data === "string" && a.data.trim().length > 0,
          )
        : [];
      const tlsaPresent = tlsaAnswers.length > 0;
      const tlsaDnssecBacked = chkTlsa.usable ? Boolean(resTlsa.AD) : false;

      return {
        status: "ok",
        data: {
          dnssecValidated: !dnssecBogus && Boolean(resA.AD || resAAAA.AD),
          dnssecBogus,
          resolvesAOrAaaa: aRecords.length > 0 || aaaaRecords.length > 0,
          ipv6Supported: aaaaRecords.length > 0,
          caa,
          httpsSvcb,
          daneTlsa: {
            present: tlsaPresent,
            recordCount: tlsaAnswers.length,
            dnssecBacked: tlsaDnssecBacked,
            effective: tlsaPresent && tlsaDnssecBacked,
          },
        },
      };
    },
  });

  if (value.status === "not_found") {
    return { status: "not_found", cacheHit };
  }
  return { status: "ok", data: value.data, cacheHit };
}
