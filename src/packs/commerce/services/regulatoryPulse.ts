import { getAttributionsForSources } from "../../../config/attributions";
import { COMMERCE_DISCLAIMER } from "../../../config/catalog/commerce";
import type { ValidationResult } from "../../../lib/validation";
import type {
  FederalRegisterResultData,
  RegulatoryPulseQuery,
} from "../providers/regulatoryPulse";

export type RegulatoryActivityRegime = "HIGH_RULEMAKING_VELOCITY" | "ACTIVE_DOCKETS" | "QUIET";

const AGENCY_ALIASES: Readonly<Record<string, string>> = {
  sec: "securities-and-exchange-commission",
  cftc: "commodity-futures-trading-commission",
  fda: "food-and-drug-administration",
  ftc: "federal-trade-commission",
  epa: "environmental-protection-agency",
  faa: "federal-aviation-administration",
  fcc: "federal-communications-commission",
  fed: "federal-reserve-system",
  fdic: "federal-deposit-insurance-corporation",
  occ: "comptroller-of-the-currency",
  cfpb: "consumer-financial-protection-bureau",
  treasury: "treasury-department",
  ofac: "foreign-assets-control-office",
  fincen: "financial-crimes-enforcement-network",
  bis: "industry-and-security-bureau",
  commerce: "commerce-department",
  doj: "justice-department",
  hhs: "health-and-human-services-department",
  doe: "energy-department",
  dod: "defense-department",
  dhs: "homeland-security-department",
  osha: "occupational-safety-and-health-administration",
  nhtsa: "national-highway-traffic-safety-administration",
  cpsc: "consumer-product-safety-commission",
};

const AGENCY_SLUG_RE = /^[a-z0-9][a-z0-9-]{1,79}$/;
const DOC_TYPES = new Set(["ALL", "RULE", "PRORULE", "NOTICE", "PRESDOCU"]);

export function parseRegulatoryPulseInput(raw: {
  query?: string;
  agency?: string;
  type?: string;
  significant_only?: string;
  limit?: string;
}): ValidationResult<RegulatoryPulseQuery> {
  let query: string | null = null;
  if (raw.query !== undefined && raw.query.trim().length > 0) {
    const q = raw.query.trim();
    if (q.length < 2 || q.length > 120 || /[\u0000-\u001f\u007f<>]/.test(q)) {
      return {
        ok: false,
        error: "Parameter 'query' must be 2-120 printable characters (e.g., 'stablecoin', 'PFAS', 'artificial intelligence').",
      };
    }
    query = q;
  }

  let agencySlug: string | null = null;
  let agencyIsKnownAlias = false;
  if (raw.agency !== undefined && raw.agency.trim().length > 0) {
    const lowered = raw.agency.trim().toLowerCase();
    agencyIsKnownAlias = Object.hasOwn(AGENCY_ALIASES, lowered);
    const mapped = agencyIsKnownAlias ? AGENCY_ALIASES[lowered]! : lowered;
    if (!AGENCY_SLUG_RE.test(mapped) || mapped.includes("--")) {
      return {
        ok: false,
        error:
          "Invalid 'agency' parameter (expected Federal Register slug like 'securities-and-exchange-commission' or alias like 'sec', 'fda', 'epa', 'cftc', 'treasury').",
      };
    }
    agencySlug = mapped;
  }

  let docType: RegulatoryPulseQuery["docType"] = "ALL";
  if (raw.type !== undefined && raw.type.trim().length > 0) {
    const upper = raw.type.trim().toUpperCase();
    if (!DOC_TYPES.has(upper)) {
      return {
        ok: false,
        error: "Invalid 'type' parameter (expected ALL, RULE, PRORULE, NOTICE, or PRESDOCU).",
      };
    }
    docType = upper as RegulatoryPulseQuery["docType"];
  }

  let significantOnly = false;
  if (raw.significant_only !== undefined && raw.significant_only.trim().length > 0) {
    const b = raw.significant_only.trim().toLowerCase();
    if (b === "true" || b === "1") {
      significantOnly = true;
    } else if (b === "false" || b === "0") {
      significantOnly = false;
    } else {
      return {
        ok: false,
        error: "Invalid 'significant_only' parameter (expected 'true' or 'false').",
      };
    }
  }

  if (!query && !agencySlug && !significantOnly) {
    return {
      ok: false,
      error:
        "Provide at least one filter: 'query' (topic/keyword), 'agency' (e.g., sec, fda, epa), or 'significant_only=true'.",
    };
  }

  let limit = 10;
  if (raw.limit !== undefined && raw.limit.trim().length > 0) {
    const trimmedLim = raw.limit.trim();
    if (!/^\d{1,2}$/.test(trimmedLim)) {
      return { ok: false, error: "Parameter 'limit' must be an integer between 1 and 20." };
    }
    const n = Number.parseInt(trimmedLim, 10);
    if (n < 1 || n > 20) {
      return { ok: false, error: "Parameter 'limit' must be between 1 and 20." };
    }
    limit = n;
  }

  return {
    ok: true,
    value: { query, agencySlug, agencyIsKnownAlias, docType, significantOnly, limit },
  };
}

function daysBetweenIsoDates(fromUtcDate: string, targetIsoDate: string | null): number | null {
  if (!targetIsoDate || !/^\d{4}-\d{2}-\d{2}$/.test(targetIsoDate)) return null;
  const t0 = Date.parse(`${fromUtcDate}T00:00:00Z`);
  const t1 = Date.parse(`${targetIsoDate}T00:00:00Z`);
  if (!Number.isFinite(t0) || !Number.isFinite(t1)) return null;
  return Math.round((t1 - t0) / 86_400_000);
}

export function computeRegulatoryPulse(
  input: RegulatoryPulseQuery,
  data: FederalRegisterResultData,
  nowMs: number,
) {
  const todayUtc = new Date(nowMs).toISOString().slice(0, 10);
  const flags: string[] = [];

  let openCommentCount = 0;
  let imminentEffective30dCount = 0;
  let significantCount = 0;
  let recent30dPublishedCount = 0;

  const formattedDocs = data.documents.map((doc) => {
    const commentDaysRemaining = daysBetweenIsoDates(todayUtc, doc.commentsCloseOn);
    const commentWindowOpen = commentDaysRemaining !== null && commentDaysRemaining >= 0;
    if (commentWindowOpen) openCommentCount += 1;

    const daysUntilEffective = daysBetweenIsoDates(todayUtc, doc.effectiveOn);
    if (daysUntilEffective !== null && daysUntilEffective >= 0 && daysUntilEffective <= 30) {
      imminentEffective30dCount += 1;
    }

    const pubAgeDays = daysBetweenIsoDates(doc.publicationDate, todayUtc);
    if (pubAgeDays !== null && pubAgeDays >= 0 && pubAgeDays <= 30) {
      recent30dPublishedCount += 1;
    }

    if (doc.significant) {
      significantCount += 1;
    }

    return {
      document_number: doc.documentNumber,
      type: doc.docType,
      title: doc.title,
      abstract: doc.abstractText,
      publication_date: doc.publicationDate,
      effective_on: doc.effectiveOn,
      days_until_effective: daysUntilEffective,
      comments_close_on: doc.commentsCloseOn,
      comment_window_open: commentWindowOpen,
      comment_days_remaining: commentWindowOpen ? commentDaysRemaining : null,
      economically_significant: doc.significant,
      agencies: [...doc.agencies],
      docket_ids: [...doc.docketIds],
      cfr_titles: [...doc.cfrTitles],
      url: doc.htmlUrl,
    };
  });

  if (openCommentCount > 0) {
    flags.push("OPEN_PUBLIC_COMMENT_WINDOW");
  }
  if (imminentEffective30dCount > 0) {
    flags.push("FINAL_RULE_EFFECTIVE_WITHIN_30D");
  }
  if (significantCount > 0) {
    flags.push("ECONOMICALLY_SIGNIFICANT_ACTION_PRESENT");
  }

  let activityRegime: RegulatoryActivityRegime = "QUIET";
  if (significantCount > 0 || imminentEffective30dCount > 0 || recent30dPublishedCount >= 5) {
    activityRegime = "HIGH_RULEMAKING_VELOCITY";
  } else if (data.documents.length > 0) {
    activityRegime = "ACTIVE_DOCKETS";
  }

  return {
    filters: {
      query: input.query,
      agency_slug: input.agencySlug,
      type: input.docType,
      significant_only: input.significantOnly,
      limit: input.limit,
    },
    activity_regime: activityRegime,
    flags,
    summary: {
      total_matching_documents: data.totalCount,
      returned_count: formattedDocs.length,
      published_last_30d_in_sample: recent30dPublishedCount,
      open_comment_window_count: openCommentCount,
      imminent_effective_30d_count: imminentEffective30dCount,
      economically_significant_count: significantCount,
    },
    documents: formattedDocs,
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources: ["us_federal_register"],
      attributions: getAttributionsForSources(["us_federal_register"]),
      disclaimer: COMMERCE_DISCLAIMER,
    },
  };
}
