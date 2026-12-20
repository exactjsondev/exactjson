import { getAttributionsForSources } from "../../../config/attributions";
import { COMMERCE_DISCLAIMER } from "../../../config/catalog/commerce";
import type {
  SlimSecEdgarProfile,
  UsaSpendingBrief,
  WikidataCorporateMeta,
} from "../providers/companyFeeds";
import type { SlimGleifEntity } from "../providers/viesAndGleif";

const US_STATE_CODES: ReadonlySet<string> = new Set([
  "AL", "AK", "AZ", "AR", "CA", "CO", "CT", "DE", "DC", "FL",
  "GA", "HI", "ID", "IL", "IN", "IA", "KS", "KY", "LA", "ME",
  "MD", "MA", "MI", "MN", "MS", "MO", "MT", "NE", "NV", "NH",
  "NJ", "NM", "NY", "NC", "ND", "OH", "OK", "OR", "PA", "PR",
  "RI", "SC", "SD", "TN", "TX", "UT", "VT", "VA", "VI", "WA",
  "WV", "WI", "WY",
]);

export interface ComputeCompanyVerifyInput {
  gleifEntity: SlimGleifEntity | null;
  directParent: SlimGleifEntity | null;
  ultimateParent: SlimGleifEntity | null;
  wikidataMeta: WikidataCorporateMeta | null;
  secProfile: SlimSecEdgarProfile | null;
  usaSpending: UsaSpendingBrief;
  usaSpendingSucceeded: boolean;
  partialEnrichment: boolean;
  identifierMismatch?: boolean;
  nowMs: number;
}

const LEGAL_SUFFIX_TOKENS: ReadonlySet<string> = new Set([
  "inc",
  "incorporated",
  "corp",
  "corporation",
  "co",
  "company",
  "ltd",
  "limited",
  "llc",
  "llp",
  "lp",
  "plc",
  "gmbh",
  "mbh",
  "ag",
  "aktiengesellschaft",
  "gesellschaft",
  "sa",
  "sas",
  "sarl",
  "sasu",
  "nv",
  "bv",
  "se",
  "spa",
  "srl",
  "ab",
  "oy",
  "oyj",
  "as",
  "asa",
  "kgaa",
  "ohg",
  "kg",
  "pty",
  "pte",
  "bhd",
  "sdn",
  "kk",
  "the",
]);

const SUBSIDIARY_OR_GEO_TOKENS: ReadonlySet<string> = new Set([
  "us",
  "usa",
  "uk",
  "eu",
  "de",
  "fr",
  "ie",
  "nl",
  "ch",
  "jp",
  "cn",
  "ca",
  "au",
  "germany",
  "ireland",
  "france",
  "britain",
  "england",
  "europe",
  "emea",
  "apac",
  "americas",
  "asia",
  "china",
  "japan",
  "canada",
  "australia",
  "netherlands",
  "switzerland",
  "singapore",
  "india",
  "brazil",
  "mexico",
  "italy",
  "spain",
  "sweden",
  "norway",
  "denmark",
  "finland",
  "belgium",
  "austria",
  "poland",
  "luxembourg",
  "retail",
  "distribution",
  "finance",
  "financial",
  "capital",
  "bank",
  "payments",
  "services",
]);

const DESCRIPTION_COUNTRY_PATTERNS: ReadonlyArray<readonly [RegExp, string]> = [
  [/\b(?:american|united\s+states|u\.s\.a?\.?)\b/i, "US"],
  [/\b(?:german|germany)\b/i, "DE"],
  [/\b(?:british|united\s+kingdom|english|scottish)\b/i, "GB"],
  [/\b(?:irish|ireland)\b/i, "IE"],
  [/\b(?:french|france)\b/i, "FR"],
  [/\b(?:dutch|netherlands)\b/i, "NL"],
  [/\b(?:swiss|switzerland)\b/i, "CH"],
  [/\b(?:japanese|japan)\b/i, "JP"],
  [/\b(?:chinese|china)\b/i, "CN"],
  [/\b(?:canadian|canada)\b/i, "CA"],
  [/\b(?:australian|australia)\b/i, "AU"],
  [/\b(?:italian|italy)\b/i, "IT"],
  [/\b(?:spanish|spain)\b/i, "ES"],
  [/\b(?:swedish|sweden)\b/i, "SE"],
  [/\b(?:danish|denmark)\b/i, "DK"],
  [/\b(?:norwegian|norway)\b/i, "NO"],
  [/\b(?:finnish|finland)\b/i, "FI"],
  [/\b(?:belgian|belgium)\b/i, "BE"],
  [/\b(?:austrian|austria)\b/i, "AT"],
  [/\b(?:south\s+korean|korean|south\s+korea)\b/i, "KR"],
  [/\b(?:indian|india)\b/i, "IN"],
  [/\b(?:brazilian|brazil)\b/i, "BR"],
  [/\b(?:singaporean|singapore)\b/i, "SG"],
  [/\b(?:luxembourgish|luxembourg)\b/i, "LU"],
  [/\b(?:taiwanese|taiwan)\b/i, "TW"],
];

export function normalizeCorporateName(name: string): string {
  const folded = name
    .normalize("NFKD")
    .replace(/\p{M}/gu, "")
    .replace(/ß/gi, "ss")
    .replace(/ø/gi, "o")
    .replace(/ł/gi, "l")
    .toLowerCase()
    .replace(/\bp\.l\.c\.?/g, "plc")
    .replace(/\bs\.a\.?/g, "sa")
    .replace(/\bn\.v\.?/g, "nv")
    .replace(/\bb\.v\.?/g, "bv")
    .replace(/\ba\.g\.?/g, "ag")
    .replace(/\bs\.r\.l\.?/g, "srl")
    .replace(/\bs\.p\.a\.?/g, "spa")
    .replace(/\bco\./g, "co")
    .replace(/\binc\./g, "inc")
    .replace(/\bcorp\./g, "corp")
    .replace(/\bltd\./g, "ltd")
    .replace(/&/g, " and ")
    .replace(/[^\p{L}\p{N}]+/gu, " ")
    .trim();
  if (!folded) return "";

  const rawTokens = folded.split(" ").filter(Boolean);
  const stripped = rawTokens.filter((token) => !LEGAL_SUFFIX_TOKENS.has(token));
  return (stripped.length > 0 ? stripped : rawTokens).join(" ");
}

export function corporateNamesAlign(
  nameA: string | null | undefined,
  nameB: string | null | undefined,
  mode: "strict" | "query_hint" = "strict",
): boolean {
  if (!nameA || !nameB) return false;
  const normA = normalizeCorporateName(nameA);
  const normB = normalizeCorporateName(nameB);
  if (!normA || !normB) return false;
  if (normA === normB) return true;

  const tokensA = normA.split(" ");
  const tokensB = normB.split(" ");
  const [shorter, longer] =
    tokensA.length <= tokensB.length ? [tokensA, tokensB] : [tokensB, tokensA];
  const longerSet = new Set(longer);
  const allShorterPresent = shorter.every((tok) => longerSet.has(tok));
  if (!allShorterPresent) return false;

  if (mode === "query_hint") {
    if (shorter.length >= 2) return true;
    const single = shorter[0]!;
    return single.length >= 4 && longer[0] === single;
  }

  if (shorter.length < 2 || longer.length - shorter.length > 1) {
    return false;
  }
  const shorterSet = new Set(shorter);
  const extraTokens = longer.filter((tok) => !shorterSet.has(tok));
  return extraTokens.every((tok) => !SUBSIDIARY_OR_GEO_TOKENS.has(tok));
}

export function inferWikidataCountry(meta: WikidataCorporateMeta): string | null {
  if (typeof meta.country === "string") {
    const iso2 = meta.country.trim().toUpperCase();
    if (/^[A-Z]{2}$/.test(iso2)) {
      return iso2;
    }
  }
  if (meta.description) {
    for (const [pattern, code] of DESCRIPTION_COUNTRY_PATTERNS) {
      if (pattern.test(meta.description)) {
        return code;
      }
    }
  }
  return null;
}

export function getGleifCountries(entity: SlimGleifEntity): Set<string> {
  const countries = new Set<string>();
  for (const candidate of [
    entity.country,
    entity.legalAddress.country,
    entity.headquartersAddress.country,
    entity.jurisdiction?.slice(0, 2),
  ]) {
    if (typeof candidate === "string") {
      const upper = candidate.trim().toUpperCase();
      if (/^[A-Z]{2}$/.test(upper)) {
        countries.add(upper);
      }
    }
  }
  return countries;
}

export function shouldAcceptWikidataForGleif(
  gleifEntity: SlimGleifEntity,
  wikidataMeta: WikidataCorporateMeta,
  requestedCountry: string | null,
): boolean {
  if (wikidataMeta.lei) {
    return wikidataMeta.lei.toUpperCase() === gleifEntity.lei.toUpperCase();
  }
  if (!corporateNamesAlign(gleifEntity.legalName, wikidataMeta.label, "strict")) {
    return false;
  }
  const wdCountry = inferWikidataCountry(wikidataMeta);
  if (requestedCountry) {
    return wdCountry !== null && wdCountry === requestedCountry;
  }
  const gleifCountries = getGleifCountries(gleifEntity);
  if (wdCountry && gleifCountries.size > 0 && !gleifCountries.has(wdCountry)) {
    return false;
  }
  return true;
}

export function bicMatchesGleifEntity(bic11: string, gleifEntity: SlimGleifEntity): boolean {
  const target11 = bic11.trim().toUpperCase();
  const target8 = target11.slice(0, 8);
  if (gleifEntity.bics.length === 0) return false;
  for (const rawBic of gleifEntity.bics) {
    const norm = rawBic.trim().toUpperCase();
    if (norm.length !== 8 && norm.length !== 11) continue;
    const norm11 = norm.length === 8 ? `${norm}XXX` : norm;
    if (norm11 === target11) return true;
    if (norm11 === `${target8}XXX` || target11 === `${norm.slice(0, 8)}XXX`) {
      return true;
    }
  }
  return false;
}

export function secProfileAlignsWithGleif(
  secProfile: SlimSecEdgarProfile,
  gleifEntity: SlimGleifEntity,
  verifiedWikidataMeta: WikidataCorporateMeta | null,
): boolean {
  if (verifiedWikidataMeta?.cik) {
    return verifiedWikidataMeta.cik === secProfile.cik;
  }
  return corporateNamesAlign(gleifEntity.legalName, secProfile.name, "strict");
}

function summarizeParent(parent: SlimGleifEntity | null, selfLei: string | null) {
  if (!parent || (selfLei && parent.lei === selfLei)) return null;
  return {
    lei: parent.lei,
    legal_name: parent.legalName,
    entity_status: parent.entityStatus,
    country: parent.country,
    jurisdiction: parent.jurisdiction,
  };
}

export function computeCompanyVerify(input: ComputeCompanyVerifyInput) {
  const {
    gleifEntity,
    directParent,
    ultimateParent,
    wikidataMeta,
    secProfile,
    usaSpending,
    usaSpendingSucceeded,
    partialEnrichment,
    identifierMismatch = false,
    nowMs,
  } = input;

  const legalName =
    gleifEntity?.legalName ?? secProfile?.name ?? wikidataMeta?.label ?? "Unknown Entity";
  const lei = gleifEntity?.lei ?? wikidataMeta?.lei ?? null;
  const entityStatus = gleifEntity?.entityStatus ?? (secProfile ? "SEC_REGISTERED" : "UNVERIFIED_REGISTRY");
  const leiRegStatus = gleifEntity?.registrationStatus ?? null;

  const tickersSet = new Set<string>([
    ...(secProfile?.tickers ?? []),
    ...(wikidataMeta?.tickers ?? []),
  ]);

  const riskFlags: string[] = [];
  if (gleifEntity) {
    if (gleifEntity.entityStatus !== "ACTIVE") {
      riskFlags.push(`ENTITY_STATUS_${gleifEntity.entityStatus}`);
    }
    if (
      gleifEntity.registrationStatus === "LAPSED" ||
      gleifEntity.registrationStatus === "RETIRED" ||
      gleifEntity.registrationStatus === "ANNULLED"
    ) {
      riskFlags.push(`LEI_REGISTRATION_${gleifEntity.registrationStatus}`);
    }
  } else {
    riskFlags.push("NO_GLEIF_LEI_RECORD");
  }

  if (partialEnrichment) {
    riskFlags.push("PARTIAL_ENRICHMENT_UNAVAILABLE");
  }
  if (identifierMismatch) {
    riskFlags.push("ENTITY_IDENTIFIER_MISMATCH");
  }

  let kybStatus: "VERIFIED_ACTIVE" | "ATTENTION_REQUIRED" | "INACTIVE_OR_LAPSED" =
    "VERIFIED_ACTIVE";
  if (
    gleifEntity &&
    (gleifEntity.entityStatus === "INACTIVE" ||
      gleifEntity.registrationStatus === "RETIRED" ||
      gleifEntity.registrationStatus === "ANNULLED")
  ) {
    kybStatus = "INACTIVE_OR_LAPSED";
  } else if (
    gleifEntity &&
    (gleifEntity.registrationStatus === "LAPSED" || gleifEntity.entityStatus !== "ACTIVE")
  ) {
    kybStatus = "ATTENTION_REQUIRED";
  } else if (!gleifEntity) {
    kybStatus = secProfile ? "VERIFIED_ACTIVE" : "ATTENTION_REQUIRED";
  }
  if (identifierMismatch && kybStatus === "VERIFIED_ACTIVE") {
    kybStatus = "ATTENTION_REQUIRED";
  }

  const directSummary = summarizeParent(directParent, lei);
  const ultimateSummary = summarizeParent(ultimateParent, lei);
  const isUltimateParent = Boolean(
    gleifEntity && !directSummary && !ultimateSummary && !gleifEntity.hasParentException
  );

  const secIncorp = secProfile?.state_of_incorporation?.toUpperCase() ?? null;
  const inferredSecCountry = secIncorp && US_STATE_CODES.has(secIncorp) ? "US" : null;

  const sources: string[] = [];
  if (gleifEntity) sources.push("gleif_lei");
  if (wikidataMeta) sources.push("wikidata");
  if (secProfile) sources.push("sec_edgar");
  if (usaSpendingSucceeded) sources.push("usaspending");

  return {
    kyb_status: kybStatus,
    risk_flags: riskFlags,
    entity: {
      legal_name: legalName,
      lei,
      entity_status: entityStatus,
      lei_registration_status: leiRegStatus,
      jurisdiction: gleifEntity?.jurisdiction ?? secProfile?.state_of_incorporation ?? null,
      country: gleifEntity?.country ?? inferredSecCountry,
      registered_as: gleifEntity?.registeredAs ?? null,
      legal_address: gleifEntity?.legalAddress ?? null,
      headquarters_address: gleifEntity?.headquartersAddress ?? null,
      bics: gleifEntity?.bics ?? [],
      official_website: wikidataMeta?.officialWebsite ?? null,
      official_domain: wikidataMeta?.officialDomain ?? null,
      tickers: [...tickersSet],
      wikidata_id: wikidataMeta?.wikidataId ?? null,
    },
    ownership: {
      is_ultimate_parent: isUltimateParent,
      direct_parent: directSummary,
      ultimate_parent: ultimateSummary,
    },
    sec_edgar: secProfile
      ? {
          cik: secProfile.cik,
          sic: secProfile.sic,
          sic_description: secProfile.sic_description,
          state_of_incorporation: secProfile.state_of_incorporation,
          ein: secProfile.ein,
          exchanges: secProfile.exchanges,
          recent_filings: secProfile.recent_filings,
        }
      : null,
    us_federal_contracts: usaSpending,
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources,
      attributions: getAttributionsForSources(sources),
      disclaimer: COMMERCE_DISCLAIMER,
    },
  };
}
