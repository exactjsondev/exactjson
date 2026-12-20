import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  referenceCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { extractRegistrableDomain } from "../validation";
import { getNegativeCache, NEGATIVE_CACHE_TTL_MS } from "./negativeCache";

const CF_DOH_URL = "https://cloudflare-dns.com/dns-query";
const CF_SECURITY_DOH_URL = "https://security.cloudflare-dns.com/dns-query";
const IANA_RDAP_DNS_URL = "https://data.iana.org/rdap/dns.json";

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

export interface ParsedCaaPosture {
  present: boolean;
  inheritedFromRegistrableDomain: boolean;
  criticalFlagPresent: boolean;
  restrictsIssuance: boolean;
  restrictsWildcardOnly: boolean;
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

export interface DomainDnsBundle {
  malwareSinkholed: boolean;
  dnssecBogus: boolean;
  dnssecValidated: boolean;
  resolvesAOrAaaa: boolean;
  aRecordCount: number;
  aaaaRecordCount: number;
  hasMx: boolean;
  spfPresent: boolean;
  spfRecordCount: number;
  spfPermerror: boolean;
  spfDirectLookupCount: number;
  spfAllQualifier: string | null;
  spfImplicitNeutral: boolean;
  dmarcPresent: boolean;
  dmarcPolicy: string | null;
  dmarcSubdomainPolicy: string | null;
  dmarcEffectivePolicy: string | null;
  dmarcPct: number | null;
  dmarcInheritedFromOrgDomain: boolean;
  dmarcEnforced: boolean;
  caa: ParsedCaaPosture;
  httpsSvcb: ParsedHttpsSvcbPosture;
  daneTlsa: ParsedDaneTlsaPosture;
}

export interface DomainRdapInfo {
  rdapSupported: boolean;
  recordFound: boolean;
  registeredAt: string | null;
  expiresAt: string | null;
  registrar: string | null;
  transferLocked: boolean | null;
  registryHold: boolean | null;
}

function normalizeTxtData(raw: unknown): string {
  if (typeof raw !== "string") return "";
  // Join adjacent quoted segments `"part1" "part2"` -> `part1part2` and unescape `\"`
  const matches = raw.match(/"((?:\\.|[^"\\])*)"/g);
  if (matches && matches.length > 0) {
    return matches.map((seg) => seg.slice(1, -1).replace(/\\(.)/g, "$1")).join("");
  }
  return raw.replace(/^"+|"+$/g, "");
}

function normalizeDohComment(comment: unknown): string {
  if (typeof comment === "string") return comment;
  if (Array.isArray(comment)) {
    return comment.filter((c): c is string => typeof c === "string").join(" ");
  }
  return "";
}

const DNSSEC_BOGUS_RE = /\bEDE\s*(?:6|7|8|9|10|11|12)\b|DNSSEC|DNSKEY|RRSIG|NSEC/i;

function checkDohStatus(
  res: DohResponse,
  provider: "CF_DOH" | "CF_SECURITY_DOH"
): { status: number; dnssecBogus: boolean; comment: string } {
  const status = res.Status;
  if (typeof status !== "number") {
    throw new UpstreamError(provider, `${provider}_BAD_SCHEMA`, `${provider} missing Status`);
  }
  const comment = normalizeDohComment(res.Comment);
  if (status === 0 || status === 3) {
    return { status, dnssecBogus: false, comment };
  }
  if (status === 2 && DNSSEC_BOGUS_RE.test(comment)) {
    return { status, dnssecBogus: true, comment };
  }
  throw new UpstreamError(
    provider,
    `${provider}_SERVFAIL`,
    `${provider} returned DNS Status ${status}`
  );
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
  if (status === 2 || status === 4 || status === 5) {
    return { usable: false, dnssecBogus: false };
  }
  throw new UpstreamError("CF_DOH", "CF_DOH_SERVFAIL", `CF_DOH returned DNS Status ${status}`);
}

async function queryDoh(
  baseUrl: string,
  provider: "CF_DOH" | "CF_SECURITY_DOH",
  name: string,
  qtype: "A" | "AAAA" | "MX" | "TXT" | "257" | "65" | "52",
  fetchImpl: typeof fetch,
  retries: number = 1,
  timeoutMs: number = 2500,
): Promise<DohResponse> {
  const url = `${baseUrl}?name=${encodeURIComponent(name)}&type=${qtype}`;
  const res = await fetchJsonWithTimeout<DohResponse>(url, {
    provider,
    timeoutMs,
    retries,
    redirectPolicy: "error",
    headers: { Accept: "application/dns-json" },
    fetchImpl,
  });
  if (res.status !== "ok" || !res.data || typeof res.data.Status !== "number") {
    throw new UpstreamError(provider, `${provider}_BAD_SCHEMA`, `${provider} invalid DNS JSON`);
  }
  return res.data;
}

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
      restrictsWildcardOnly: false,
      blocksAllIssuance: false,
      wildcardIssuanceBlocked: false,
      authorizedCas: [],
      wildcardCas: [],
      hasIodefReporting: false,
    };
  }

  let criticalFlagPresent = false;
  let hasCriticalUnknownTag = false;
  let hasIssueTag = false;
  let hasIssueWildTag = false;
  let hasIodefReporting = false;
  const issueCas = new Set<string>();
  const issueWildCas = new Set<string>();

  for (const entry of caaEntries) {
    const isCritical = (entry.flags & 128) !== 0;
    if (isCritical) {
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
    } else if (entry.tag === "iodef") {
      if (entry.value.length > 0) {
        hasIodefReporting = true;
      }
    } else if (isCritical) {
      hasCriticalUnknownTag = true;
    }
  }

  const authorizedCas = Array.from(issueCas).sort();
  const effectiveWildcardCas = hasIssueWildTag ? Array.from(issueWildCas).sort() : authorizedCas;
  const blocksAllIssuance =
    hasIssueTag && authorizedCas.length === 0 && effectiveWildcardCas.length === 0;
  const wildcardIssuanceBlocked =
    (hasIssueWildTag && issueWildCas.size === 0) ||
    (!hasIssueWildTag && hasIssueTag && issueCas.size === 0);
  const restrictsIssuance = hasIssueTag || hasIssueWildTag || hasCriticalUnknownTag;
  const restrictsWildcardOnly = hasIssueWildTag && !hasIssueTag && !hasCriticalUnknownTag;

  return {
    present: true,
    inheritedFromRegistrableDomain,
    criticalFlagPresent,
    restrictsIssuance,
    restrictsWildcardOnly,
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

const MAX_CAA_PARENT_CLIMB_HOPS = 8;

// Climb parent labels strictly in RFC 8659 order without leapfrogging uninspected intermediate zones.
function buildCaaParentCandidates(domain: string, registrableDomain: string): string[] {
  if (domain === registrableDomain) return [];
  if (!domain.endsWith(`.${registrableDomain}`)) {
    return [registrableDomain];
  }
  const intermediates: string[] = [];
  let cur = domain;
  let reachedRegistrable = false;
  while (intermediates.length < MAX_CAA_PARENT_CLIMB_HOPS) {
    const dotIdx = cur.indexOf(".");
    if (dotIdx === -1) break;
    cur = cur.slice(dotIdx + 1);
    if (cur === registrableDomain) {
      reachedRegistrable = true;
      break;
    }
    if (!cur.endsWith(`.${registrableDomain}`)) break;
    intermediates.push(cur);
  }
  if (!reachedRegistrable) {
    const dotIdx = cur.indexOf(".");
    if (dotIdx !== -1 && cur.slice(dotIdx + 1) === registrableDomain) {
      reachedRegistrable = true;
    }
  }
  return reachedRegistrable ? [...intermediates, registrableDomain] : intermediates;
}

const SPF_RECORD_RE = /^v\s*=\s*spf1(?:\s|$)/i;
const SPF_LOOKUP_TOKEN_RE =
  /^(?:[+?~-]?(?:include:.+|a(?:[:/].*|$)|mx(?:[:/].*|$)|ptr(?::.*|$)|exists:.+)|redirect=.+)$/i;
const SPF_QUALIFIER_RANK: Readonly<Record<string, number>> = {
  "-all": 1,
  "~all": 2,
  "?all": 3,
  "+all": 4,
};

const DMARC_POLICIES = new Set(["none", "quarantine", "reject"]);

interface ParsedDmarcRecord {
  present: boolean;
  invalidOrDuplicate: boolean;
  policy: string | null;
  subdomainPolicy: string | null;
  pct: number | null;
}

function extractDmarc(answers: DohAnswer[] | undefined): ParsedDmarcRecord {
  const dmarcTxts: string[] = [];
  for (const ans of answers ?? []) {
    if (ans.type !== 16) continue;
    const txt = normalizeTxtData(ans.data).trim();
    const firstSeg = txt.split(";")[0] ?? "";
    if (/^\s*v\s*=\s*DMARC1\s*$/i.test(firstSeg)) {
      dmarcTxts.push(txt);
    }
  }

  if (dmarcTxts.length === 0) {
    return {
      present: false,
      invalidOrDuplicate: false,
      policy: null,
      subdomainPolicy: null,
      pct: null,
    };
  }

  if (dmarcTxts.length > 1) {
    return {
      present: true,
      invalidOrDuplicate: true,
      policy: null,
      subdomainPolicy: null,
      pct: null,
    };
  }

  const segments = dmarcTxts[0]!.split(";").slice(1);
  let policy: string | null = null;
  let subdomainPolicy: string | null = null;
  let pct: number | null = null;
  let invalid = false;
  let tagIndex = 0;
  const seenKeys = new Set<string>();

  for (let i = 0; i < segments.length; i += 1) {
    const seg = segments[i]!.trim();
    if (!seg) {
      if (i < segments.length - 1) {
        invalid = true;
        break;
      }
      continue;
    }
    const eqIdx = seg.indexOf("=");
    if (eqIdx === -1) {
      invalid = true;
      break;
    }
    const key = seg.slice(0, eqIdx).trim().toLowerCase();
    const val = seg.slice(eqIdx + 1).trim().toLowerCase();

    if (!key || seenKeys.has(key) || (tagIndex === 0 && key !== "p")) {
      invalid = true;
      break;
    }
    seenKeys.add(key);
    tagIndex += 1;

    if (key === "p") {
      if (DMARC_POLICIES.has(val)) {
        policy = val;
      } else {
        invalid = true;
        break;
      }
    } else if (key === "sp") {
      if (DMARC_POLICIES.has(val)) {
        subdomainPolicy = val;
      } else {
        invalid = true;
        break;
      }
    } else if (key === "pct") {
      if (/^\d{1,3}$/.test(val)) {
        const parsedPct = Number.parseInt(val, 10);
        if (parsedPct > 100) {
          invalid = true;
          break;
        }
        pct = parsedPct;
      } else {
        invalid = true;
        break;
      }
    }
  }

  if (invalid || policy === null) {
    return {
      present: true,
      invalidOrDuplicate: true,
      policy: null,
      subdomainPolicy: null,
      pct: null,
    };
  }

  return {
    present: true,
    invalidOrDuplicate: false,
    policy,
    subdomainPolicy,
    pct: pct ?? 100,
  };
}

function parseSpfRecords(answers: DohAnswer[] | undefined): {
  spfPresent: boolean;
  spfRecordCount: number;
  spfPermerror: boolean;
  spfDirectLookupCount: number;
  spfAllQualifier: string | null;
  spfImplicitNeutral: boolean;
} {
  let spfRecordCount = 0;
  let spfDirectLookupCount = 0;
  let spfAllQualifier: string | null = null;
  let spfAllRank = 0;
  let spfImplicitNeutral = false;

  for (const ans of answers ?? []) {
    if (ans.type !== 16) continue;
    const txt = normalizeTxtData(ans.data).trim();
    if (!SPF_RECORD_RE.test(txt)) continue;

    spfRecordCount += 1;
    const tokens = txt.split(/\s+/);
    let lookups = 0;
    let hasRedirect = false;
    for (let i = 1; i < tokens.length; i += 1) {
      const token = tokens[i]!;
      if (SPF_LOOKUP_TOKEN_RE.test(token)) {
        lookups += 1;
      }
      if (/^redirect=.+$/i.test(token)) {
        hasRedirect = true;
      }
    }
    if (lookups > spfDirectLookupCount) {
      spfDirectLookupCount = lookups;
    }

    const allMatch = txt.match(/(?:^|\s)([+?~-]?all)(?:\s|$)/i);
    if (allMatch?.[1]) {
      const rawQual = allMatch[1].toLowerCase();
      const normalizedQual = rawQual === "all" ? "+all" : rawQual;
      const rank = SPF_QUALIFIER_RANK[normalizedQual] ?? 0;
      if (rank > spfAllRank) {
        spfAllRank = rank;
        spfAllQualifier = normalizedQual;
      }
    } else if (!hasRedirect) {
      spfImplicitNeutral = true;
    }
  }

  return {
    spfPresent: spfRecordCount > 0,
    spfRecordCount,
    spfPermerror: spfRecordCount > 1 || spfDirectLookupCount > 10,
    spfDirectLookupCount,
    spfAllQualifier,
    spfImplicitNeutral,
  };
}

export async function fetchDomainDnsBundle(
  domain: string,
  registrableDomain: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ status: "not_found"; cacheHit: boolean } | { status: "ok"; data: DomainDnsBundle; cacheHit: boolean }> {
  const cacheKey = `doh:trust:v4:${domain}`;
  const negativeCache = getNegativeCache(cache);
  if (negativeCache.get<true>(cacheKey).hit) {
    return { status: "not_found", cacheHit: true };
  }

  const { value, cacheHit } = await withTwoTierCache<
    { status: "not_found" } | { status: "ok"; data: DomainDnsBundle }
  >({
    key: cacheKey,
    ttlMs: TTL_MS.NET_DOMAIN_DOH,
    cache,
    waitUntil,
    shouldCache: (v) => v.status === "ok",
    fetcher: async () => {
      // Split core DoH lookups into two 3-request waves to stay safely under Cloudflare Workers' 6-connection cap
      const [resA, resAAAA, resSec] = await Promise.all([
        queryDoh(CF_DOH_URL, "CF_DOH", domain, "A", fetchImpl),
        queryDoh(CF_DOH_URL, "CF_DOH", domain, "AAAA", fetchImpl),
        queryDoh(CF_SECURITY_DOH_URL, "CF_SECURITY_DOH", domain, "A", fetchImpl),
      ]);
      const [resMx, resTxt, resDmarc] = await Promise.all([
        queryDoh(CF_DOH_URL, "CF_DOH", domain, "MX", fetchImpl, 0),
        queryDoh(CF_DOH_URL, "CF_DOH", domain, "TXT", fetchImpl, 0),
        queryDoh(CF_DOH_URL, "CF_DOH", `_dmarc.${domain}`, "TXT", fetchImpl, 0),
      ]);

      const chkA = checkDohStatus(resA, "CF_DOH");
      const chkAAAA = checkDohStatus(resAAAA, "CF_DOH");
      const chkMx = checkDohStatus(resMx, "CF_DOH");
      const chkTxt = checkDohStatus(resTxt, "CF_DOH");
      const chkDmarc = checkDohStatus(resDmarc, "CF_DOH");
      const chkSec = checkDohStatus(resSec, "CF_SECURITY_DOH");

      let dnssecBogus =
        chkA.dnssecBogus ||
        chkAAAA.dnssecBogus ||
        chkMx.dnssecBogus ||
        chkTxt.dnssecBogus ||
        chkDmarc.dnssecBogus ||
        chkSec.dnssecBogus;

      // NXDOMAIN on both A and AAAA (and not DNSSEC-bogus) -> non-existent domain (404 unsettled)
      if (!dnssecBogus && chkA.status === 3 && chkAAAA.status === 3) {
        return { status: "not_found" };
      }

      let dmarc = extractDmarc(Array.isArray(resDmarc.Answer) ? resDmarc.Answer : []);
      const needOrgDmarc = !dmarc.present && domain !== registrableDomain;

      const [resCaa, resHttps, resTlsa, orgDmarcRes] = await Promise.all([
        queryDoh(CF_DOH_URL, "CF_DOH", domain, "257", fetchImpl, 0, 2000),
        queryDoh(CF_DOH_URL, "CF_DOH", domain, "65", fetchImpl, 0, 2000),
        queryDoh(CF_DOH_URL, "CF_DOH", `_443._tcp.${domain}`, "52", fetchImpl, 0, 2000),
        needOrgDmarc
          ? queryDoh(CF_DOH_URL, "CF_DOH", `_dmarc.${registrableDomain}`, "TXT", fetchImpl, 0, 2000)
          : Promise.resolve(null),
      ]);

      const chkCaa = checkOptionalTransportDohStatus(resCaa);
      const chkHttps = checkOptionalTransportDohStatus(resHttps);
      const chkTlsa = checkOptionalTransportDohStatus(resTlsa);

      dnssecBogus =
        dnssecBogus || chkCaa.dnssecBogus || chkHttps.dnssecBogus || chkTlsa.dnssecBogus;

      const secAnswers = Array.isArray(resSec.Answer) ? resSec.Answer : [];
      const secComment = chkSec.comment;
      const sinkholeAnswer = secAnswers.some(
        (a) => a.data === "0.0.0.0" || a.data === "::"
      );
      const sinkholeComment =
        /\bEDE\s*(?:15|16|17)\b|Blocked|Censored|Filtered|Malware|Phishing/i.test(secComment);
      const malwareSinkholed = sinkholeAnswer || sinkholeComment;

      const aAnswers = (Array.isArray(resA.Answer) ? resA.Answer : []).filter(
        (a) => a.type === 1 && typeof a.data === "string" && a.data !== "0.0.0.0"
      );
      const aaaaAnswers = (Array.isArray(resAAAA.Answer) ? resAAAA.Answer : []).filter(
        (a) => a.type === 28 && typeof a.data === "string" && a.data !== "::"
      );

      const mxAnswers = (Array.isArray(resMx.Answer) ? resMx.Answer : []).filter(
        (a) => a.type === 15 && typeof a.data === "string" && a.data.trim() !== "0 ."
      );

      const spf = parseSpfRecords(Array.isArray(resTxt.Answer) ? resTxt.Answer : []);

      let dmarcInheritedFromOrgDomain = false;
      if (orgDmarcRes) {
        const chkOrgDmarc = checkDohStatus(orgDmarcRes, "CF_DOH");
        dnssecBogus = dnssecBogus || chkOrgDmarc.dnssecBogus;
        const orgDmarc = extractDmarc(Array.isArray(orgDmarcRes.Answer) ? orgDmarcRes.Answer : []);
        if (orgDmarc.present) {
          dmarc = orgDmarc;
          dmarcInheritedFromOrgDomain = true;
        }
      }

      const dmarcEffectivePolicy =
        dmarc.present && !dmarc.invalidOrDuplicate
          ? dmarcInheritedFromOrgDomain && dmarc.subdomainPolicy
            ? dmarc.subdomainPolicy
            : dmarc.policy
          : null;
      const dmarcEnforced =
        (dmarcEffectivePolicy === "quarantine" || dmarcEffectivePolicy === "reject") &&
        (dmarc.pct ?? 0) > 0;

      const directCaaAnswers = chkCaa.usable
        ? (Array.isArray(resCaa.Answer) ? resCaa.Answer : []).filter((a) => a.type === 257)
        : [];
      let caa = parseCaaAnswers(directCaaAnswers, false);

      if (chkCaa.usable && !caa.present && domain !== registrableDomain) {
        const parentCandidates = buildCaaParentCandidates(domain, registrableDomain);
        let stopClimb = false;
        for (let i = 0; i < parentCandidates.length && !stopClimb; i += 3) {
          const waveZones = parentCandidates.slice(i, i + 3);
          const waveResponses = await Promise.all(
            waveZones.map((zone) => queryDoh(CF_DOH_URL, "CF_DOH", zone, "257", fetchImpl, 0, 2000)),
          );
          for (let j = 0; j < waveZones.length; j += 1) {
            const parentZone = waveZones[j]!;
            const resParentCaa = waveResponses[j]!;
            const chkParentCaa = checkOptionalTransportDohStatus(resParentCaa);
            dnssecBogus = dnssecBogus || chkParentCaa.dnssecBogus;
            if (!chkParentCaa.usable) {
              stopClimb = true;
              break;
            }
            const parentAnswers = (
              Array.isArray(resParentCaa.Answer) ? resParentCaa.Answer : []
            ).filter((a) => a.type === 257);
            const parentParsed = parseCaaAnswers(parentAnswers, parentZone === registrableDomain);
            if (parentParsed.present) {
              caa = parentParsed;
              stopClimb = true;
              break;
            }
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
      const tlsaDnssecBacked = chkTlsa.usable && !dnssecBogus ? Boolean(resTlsa.AD) : false;

      return {
        status: "ok",
        data: {
          malwareSinkholed,
          dnssecBogus,
          dnssecValidated: !dnssecBogus && Boolean(resA.AD || resAAAA.AD),
          resolvesAOrAaaa: aAnswers.length > 0 || aaaaAnswers.length > 0,
          aRecordCount: aAnswers.length,
          aaaaRecordCount: aaaaAnswers.length,
          hasMx: mxAnswers.length > 0,
          spfPresent: spf.spfPresent,
          spfRecordCount: spf.spfRecordCount,
          spfPermerror: spf.spfPermerror,
          spfDirectLookupCount: spf.spfDirectLookupCount,
          spfAllQualifier: spf.spfAllQualifier,
          spfImplicitNeutral: spf.spfImplicitNeutral,
          dmarcPresent: dmarc.present,
          dmarcPolicy: dmarc.policy,
          dmarcSubdomainPolicy: dmarc.subdomainPolicy,
          dmarcEffectivePolicy,
          dmarcPct: dmarc.pct,
          dmarcInheritedFromOrgDomain,
          dmarcEnforced,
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
    negativeCache.set(cacheKey, true, NEGATIVE_CACHE_TTL_MS);
    return { status: "not_found", cacheHit };
  }
  negativeCache.delete(cacheKey);
  return { status: "ok", data: value.data, cacheHit };
}

const SAFE_RDAP_HOST_RE =
  /^(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/i;
const BLOCKED_RDAP_TLDS = [
  "local",
  "localdomain",
  "internal",
  "localhost",
  "arpa",
  "onion",
  "invalid",
  "test",
  "example",
  "alt",
  "corp",
  "home",
  "lan",
  "intranet",
  "private",
] as const;
const BLOCKED_RDAP_DOMAINS = ["exactjson.com", "workers.dev"] as const;
const RDAP_DOMAIN_PATH_RE = /\/domain\/[^/]+(?:\/)?$/i;

export interface RdapRedirectValidationOptions {
  allowedHosts?: ReadonlySet<string>;
  initialBaseUrl?: string;
}

function isAllowedRdapHostname(hostname: string): boolean {
  const lowerHost = hostname.toLowerCase();
  if (lowerHost.length === 0 || lowerHost.length > 253 || !SAFE_RDAP_HOST_RE.test(lowerHost)) {
    return false;
  }
  for (const blocked of BLOCKED_RDAP_TLDS) {
    if (lowerHost === blocked || lowerHost.endsWith(`.${blocked}`)) {
      return false;
    }
  }
  for (const blockedDomain of BLOCKED_RDAP_DOMAINS) {
    if (lowerHost === blockedDomain || lowerHost.endsWith(`.${blockedDomain}`)) {
      return false;
    }
  }
  return true;
}

function parseSafeRdapHttpsUrl(rawUrl: unknown): URL | null {
  if (typeof rawUrl !== "string") return null;
  const trimmed = rawUrl.trim();
  if (!trimmed || trimmed.includes("?")) return null;
  try {
    const parsed = new URL(trimmed);
    if (
      parsed.protocol !== "https:" ||
      parsed.username ||
      parsed.password ||
      (parsed.port !== "" && parsed.port !== "443") ||
      parsed.search !== "" ||
      parsed.hash ||
      !isAllowedRdapHostname(parsed.hostname)
    ) {
      return null;
    }
    return parsed;
  } catch {
    return null;
  }
}

export function extractIanaRdapHosts(ianaMap: ReadonlyMap<string, string>): ReadonlySet<string> {
  const hosts = new Set<string>();
  for (const baseUrl of ianaMap.values()) {
    const parsed = parseSafeRdapHttpsUrl(baseUrl);
    if (parsed) {
      hosts.add(parsed.hostname.toLowerCase());
    }
  }
  return hosts;
}

export function sanitizeRdapUrl(
  rawUrl: unknown,
  options?: RdapRedirectValidationOptions,
): string | null {
  const parsed = parseSafeRdapHttpsUrl(rawUrl);
  if (!parsed) return null;
  if (!RDAP_DOMAIN_PATH_RE.test(parsed.pathname)) {
    return null;
  }

  const lowerHost = parsed.hostname.toLowerCase();
  if (options && (options.allowedHosts !== undefined || options.initialBaseUrl !== undefined)) {
    const allowedByBootstrap = options.allowedHosts?.has(lowerHost) ?? false;
    let allowedByRegistrable = false;
    if (!allowedByBootstrap && options.initialBaseUrl) {
      const initialParsed = parseSafeRdapHttpsUrl(options.initialBaseUrl);
      if (initialParsed) {
        const initialHost = initialParsed.hostname.toLowerCase();
        allowedByRegistrable =
          lowerHost === initialHost ||
          extractRegistrableDomain(lowerHost) === extractRegistrableDomain(initialHost);
      }
    }
    if (!allowedByBootstrap && !allowedByRegistrable) {
      return null;
    }
  }

  return `https://${lowerHost}${parsed.pathname}`;
}

export function createRdapRedirectValidator(
  rdapBase: string,
  ianaMap: ReadonlyMap<string, string>,
): (url: string) => string | null {
  const allowedHosts = extractIanaRdapHosts(ianaMap);
  return (nextUrl: string) =>
    sanitizeRdapUrl(nextUrl, {
      allowedHosts,
      initialBaseUrl: rdapBase,
    });
}

function sanitizeRdapBaseUrl(rawUrl: unknown): string | null {
  const parsed = parseSafeRdapHttpsUrl(rawUrl);
  if (!parsed) return null;
  const normalizedPath = parsed.pathname.endsWith("/")
    ? parsed.pathname
    : `${parsed.pathname}/`;
  return `https://${parsed.hostname.toLowerCase()}${normalizedPath}`;
}

export function parseIanaRdapDnsMap(raw: unknown): Map<string, string> {
  const obj = raw as { services?: unknown } | null;
  if (!obj || !Array.isArray(obj.services)) {
    throw new UpstreamError("IANA_RDAP", "IANA_RDAP_BAD_SCHEMA", "Invalid IANA RDAP bootstrap");
  }

  const map = new Map<string, string>();
  for (const entry of obj.services) {
    if (!Array.isArray(entry) || entry.length < 2) continue;
    const [tlds, urls] = entry as [unknown, unknown];
    if (!Array.isArray(tlds) || !Array.isArray(urls)) continue;

    let safeBase: string | null = null;
    for (const candidateUrl of urls) {
      safeBase = sanitizeRdapBaseUrl(candidateUrl);
      if (safeBase) break;
    }
    if (!safeBase) continue;

    for (const tld of tlds) {
      if (typeof tld === "string" && tld.trim().length > 0) {
        map.set(tld.trim().toLowerCase(), safeBase);
      }
    }
  }
  return map;
}

export async function fetchIanaRdapMap(
  cache: BoundedTtlCache = referenceCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ map: Map<string, string>; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<
    Map<string, string>,
    Array<[string, string]>
  >({
    key: "iana:rdap:dns:v2",
    ttlMs: TTL_MS.NET_RDAP_BOOTSTRAP,
    cache,
    waitUntil,
    serializeEdge: (m) => Array.from(m.entries()),
    deserializeEdge: (arr) => (Array.isArray(arr) ? new Map(arr) : null),
    fetcher: async () => {
      const res = await fetchJsonWithTimeout<unknown>(IANA_RDAP_DNS_URL, {
        provider: "IANA_RDAP",
        timeoutMs: 4000,
        redirectPolicy: "error",
        fetchImpl,
      });
      if (res.status !== "ok") {
        throw new UpstreamError("IANA_RDAP", "IANA_RDAP_UNAVAILABLE", "IANA RDAP unavailable");
      }
      return parseIanaRdapDnsMap(res.data);
    },
  });

  return { map: value, cacheHit };
}

function extractRegistrarName(entities: unknown): string | null {
  if (!Array.isArray(entities)) return null;
  for (const ent of entities) {
    if (!ent || typeof ent !== "object") continue;
    const record = ent as { roles?: unknown; vcardArray?: unknown; handle?: unknown };
    const roles = Array.isArray(record.roles) ? record.roles : [];
    if (!roles.some((r) => typeof r === "string" && r.toLowerCase() === "registrar")) continue;

    if (Array.isArray(record.vcardArray) && Array.isArray(record.vcardArray[1])) {
      for (const prop of record.vcardArray[1] as unknown[]) {
        if (Array.isArray(prop) && prop[0] === "fn" && typeof prop[3] === "string" && prop[3].trim()) {
          return prop[3].trim();
        }
      }
    }
    if (typeof record.handle === "string" && record.handle.trim()) {
      return record.handle.trim();
    }
  }
  return null;
}

export async function fetchDomainRdapInfo(
  registrableDomain: string,
  tld: string,
  ianaMap: Map<string, string>,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ info: DomainRdapInfo; cacheHit: boolean }> {
  const rdapBase = ianaMap.get(tld);
  if (!rdapBase) {
    return {
      info: {
        rdapSupported: false,
        recordFound: false,
        registeredAt: null,
        expiresAt: null,
        registrar: null,
        transferLocked: null,
        registryHold: null,
      },
      cacheHit: true,
    };
  }

  const cacheKey = `rdap:domain:v2:${registrableDomain}`;
  const negativeCache = getNegativeCache(cache);
  if (negativeCache.get<true>(cacheKey).hit) {
    return {
      info: {
        rdapSupported: true,
        recordFound: false,
        registeredAt: null,
        expiresAt: null,
        registrar: null,
        transferLocked: null,
        registryHold: null,
      },
      cacheHit: true,
    };
  }

  const validateRedirectUrl = createRdapRedirectValidator(rdapBase, ianaMap);
  const { value, cacheHit } = await withTwoTierCache<DomainRdapInfo>({
    key: cacheKey,
    ttlMs: TTL_MS.NET_RDAP_DOMAIN,
    cache,
    waitUntil,
    shouldCache: (v) => v.recordFound,
    fetcher: async () => {
      const res = await fetchJsonWithTimeout<Record<string, unknown>>(
        `${rdapBase}domain/${encodeURIComponent(registrableDomain)}`,
        {
          provider: "RDAP",
          allow404: true,
          timeoutMs: 3500,
          retries: 0,
          redirectPolicy: "validated",
          maxRedirects: 3,
          validateRedirectUrl,
          headers: { Accept: "application/rdap+json, application/json" },
          fetchImpl,
        }
      );

      if (res.status === "not_found") {
        return {
          rdapSupported: true,
          recordFound: false,
          registeredAt: null,
          expiresAt: null,
          registrar: null,
          transferLocked: null,
          registryHold: null,
        };
      }

      const raw = res.data;
      if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
        throw new UpstreamError("RDAP", "RDAP_BAD_SCHEMA", "Invalid RDAP domain response");
      }
      if (typeof raw.errorCode === "number" && raw.errorCode >= 400) {
        throw new UpstreamError(
          "RDAP",
          `RDAP_${raw.errorCode}`,
          `RDAP returned errorCode ${raw.errorCode}`,
          raw.errorCode,
        );
      }
      let registeredAt: string | null = null;
      let expiresAt: string | null = null;
      const events = Array.isArray(raw.events)
        ? (raw.events as Array<{ eventAction?: unknown; eventDate?: unknown }>)
        : [];
      for (const ev of events) {
        if (typeof ev?.eventAction !== "string" || typeof ev?.eventDate !== "string") continue;
        const action = ev.eventAction.toLowerCase();
        if (action === "registration" && !registeredAt) {
          registeredAt = ev.eventDate;
        } else if (action === "expiration" && !expiresAt) {
          expiresAt = ev.eventDate;
        }
      }

      const statuses = Array.isArray(raw.status)
        ? raw.status.filter((s): s is string => typeof s === "string").map((s) => s.toLowerCase())
        : [];
      const transferLocked = statuses.some((s) => s.includes("transfer prohibited"));
      const registryHold = statuses.some(
        (s) =>
          s.includes("client hold") ||
          s.includes("server hold") ||
          s.includes("clienthold") ||
          s.includes("serverhold")
      );

      return {
        rdapSupported: true,
        recordFound: true,
        registeredAt,
        expiresAt,
        registrar: extractRegistrarName(raw.entities),
        transferLocked,
        registryHold,
      };
    },
  });

  if (value.rdapSupported && !value.recordFound) {
    negativeCache.set(cacheKey, true, NEGATIVE_CACHE_TTL_MS);
  } else if (value.recordFound) {
    negativeCache.delete(cacheKey);
  }

  return { info: value, cacheHit };
}
