import { getAttributionsForSources } from "../attributions";
import {
  type EndpointCatalogEntry,
  PAID_METADATA_OUTPUT_SCHEMA,
  type PackDefinition,
} from "./types";

export const COMMERCE_DISCLAIMER =
  "Informational entity/compliance data only; not legal, tax, or accounting advice." as const;

export const COMMERCE_PACK: PackDefinition = {
  id: "commerce",
  title: "EU VAT, Corporate KYB, Sovereign Risk, Recalls & Regulation",
  subtitle:
    "EU VIES VAT + IBAN/BIC/LEI consistency checks, GLEIF + SEC corporate KYB, World Bank sovereign country risk, U.S. Federal Register rulemaking dockets, and U.S. CPSC + openFDA recall screening.",
  shortDescription:
    "EU VAT/IBAN/BIC checks, corporate KYB, sovereign country risk, Federal Register rules, and U.S. recall lookups.",
  mcpPath: "/mcp/commerce",
  disclaimer: COMMERCE_DISCLAIMER,
  workflows: [
    "When onboarding a B2B supplier or entering a jurisdiction, call exactjson_entity_company_verify ($0.01), exactjson_commerce_vat_verify ($0.01), and exactjson_macro_country_risk ($0.01).",
    "To search U.S. product/food/drug recalls or track U.S. federal rulemaking dockets, call exactjson_consumer_safety_recall ($0.01) or exactjson_gov_regulatory_pulse ($0.01).",
  ],
};

export const COMMERCE_CATALOG: readonly EndpointCatalogEntry[] = [
  {
    id: "commerce_vat_verify",
    pack: "commerce",
    method: "GET",
    path: "/v1/commerce/vat-verify",
    routeKey: "GET /v1/commerce/vat-verify",
    summary:
      "Live EU-27 + XI VIES VAT lookup, 90-country IBAN/SEPA check, GLEIF BIC lookup & mismatch flags",
    description: `Verify EU-27 + XI VAT via VIES, 90-country IBAN/SEPA checksums, GLEIF BIC banks, and LEI digits. Pass multiple identifiers (vat, iban, bic, lei, country) together for cross-country mismatch flags; fails closed (502) if VIES is unavailable. Do NOT use for tax advice, UK GB HMRC VAT, or ownership trees (use exactjson_entity_company_verify). ${COMMERCE_DISCLAIMER}`,
    tags: ["commerce", "vat", "vies", "iban", "bic", "lei"],
    priceAmount: "0.01",
    priceFormatted: "$0.01",
    priceUsd: 0.01,
    queryParamName: "vat",
    queryParamDescription:
      "EU-27 or Northern Ireland (XI) VAT number (e.g., IE6388047V, DE122268496, EL094019245). Optional when iban, bic, or lei is supplied.",
    queryParamExample: "IE6388047V",
    exampleQueryParams: {
      vat: "IE6388047V",
    },
    inputSchema: {
      type: "object",
      properties: {
        vat: {
          type: "string",
          minLength: 4,
          maxLength: 28,
          description:
            "EU-27 or Northern Ireland (XI) VAT number (e.g., IE6388047V, DE122268496, EL094019245; Greece GR prefix auto-normalizes to VIES EL). Supply at least one of vat, iban, bic, or lei.",
          example: "IE6388047V",
        },
        iban: {
          type: "string",
          minLength: 14,
          maxLength: 42,
          description:
            "Optional ISO 13616 International Bank Account Number across 90 countries for MOD 97-10, length, SEPA, and VAT/BIC country-mismatch checks.",
          example: "IE29AIBK93115212345678",
        },
        bic: {
          type: "string",
          minLength: 8,
          maxLength: 11,
          description:
            "Optional 8- or 11-character ISO 9362 SWIFT/BIC code resolved against GLEIF BIC-to-LEI bank registry.",
          example: "AIBKIE2DXXX",
        },
        lei: {
          type: "string",
          minLength: 20,
          maxLength: 20,
          description:
            "Optional 20-character ISO 17442 Legal Entity Identifier for MOD 97-10 check-digit verification.",
          example: "YYPPRNO5HB304LHFVG31",
        },
        country: {
          type: "string",
          minLength: 2,
          maxLength: 64,
          description:
            "Optional expected vendor ISO country code (e.g., IE, DE, GB, CH) to flag cross-border IBAN/BIC country mismatches.",
          example: "IE",
        },
      },
      required: [],
    },
    outputExample: {
      identifier_check_status: "CONSISTENT",
      vies_registration_active: true,
      fraud_flags: [],
      vat: {
        checked: true,
        input: "IE6388047V",
        vies_country_code: "IE",
        iso_country_code: "IE",
        vat_number: "6388047V",
        valid: true,
        vies_status: "VALID",
        registered_name: "GOOGLE IRELAND LIMITED",
        registered_address: "3RD FLOOR, GORDON HOUSE, BARROW STREET, DUBLIN 4",
        checked_at: "2026-11-27T18:59:20.272Z",
      },
      iban: null,
      bic: null,
      lei: null,
      country_consistency: {
        expected_country: null,
        vat_country: "IE",
        iban_country: null,
        bic_country: null,
        all_aligned: true,
      },
      metadata: {
        fetched_at: "2026-12-02T12:00:00.000Z",
        sources: ["eu_vies"],
        attributions: getAttributionsForSources(["eu_vies"]),
        disclaimer: COMMERCE_DISCLAIMER,
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "identifier_check_status",
        "vies_registration_active",
        "fraud_flags",
        "vat",
        "iban",
        "bic",
        "lei",
        "country_consistency",
        "metadata",
      ],
      properties: {
        identifier_check_status: {
          type: "string",
          enum: ["CONSISTENT", "REVIEW_MISMATCH", "INVALID_IDENTIFIER"],
          description: "Overall cross-identifier consistency and validity verdict.",
        },
        vies_registration_active: {
          type: ["boolean", "null"],
          description: "Whether EU VIES confirmed an active VAT registration (null if vat was omitted).",
        },
        fraud_flags: {
          type: "array",
          items: { type: "string" },
          description: "Machine-readable mismatch or invalid-identifier warning codes.",
        },
        vat: {
          type: ["object", "null"],
          description: "Normalized EU VIES VAT lookup result, registered name, and address (null if omitted).",
        },
        iban: {
          type: ["object", "null"],
          description: "ISO 13616 IBAN MOD 97-10, length, country, and SEPA check result (null if omitted).",
        },
        bic: {
          type: ["object", "null"],
          description: "GLEIF SWIFT/BIC bank entity resolution result (null if omitted).",
        },
        lei: {
          type: ["object", "null"],
          description: "ISO 17442 LEI format and MOD 97-10 check-digit result (null if omitted).",
        },
        country_consistency: {
          type: "object",
          description: "Cross-check comparing expected country against VAT, IBAN, and BIC country prefixes.",
        },
        metadata: PAID_METADATA_OUTPUT_SCHEMA,
      },
    },
  },
  {
    id: "entity_company_verify",
    pack: "commerce",
    method: "GET",
    path: "/v1/entity/company-verify",
    routeKey: "GET /v1/entity/company-verify",
    summary:
      "Global corporate KYB: GLEIF LEI status & ownership tree, Wikidata domain/ticker, SEC EDGAR & U.S. federal awards",
    description: `Verify global corporate legal status, parent ownership, ticker/domain, SEC EDGAR filings, and U.S. federal contracts via GLEIF, Wikidata, SEC, and USAspending. Supply query, lei, cik, bic, or isin (add country to disambiguate name searches; returns 404 if unmatched). Do NOT use for sanctions, EU VAT (use exactjson_commerce_vat_verify), or DNS (use exactjson_net_domain_trust). ${COMMERCE_DISCLAIMER}`,
    tags: ["commerce", "kyb", "company", "lei", "gleif", "sec", "edgar", "usaspending"],
    priceAmount: "0.01",
    priceFormatted: "$0.01",
    priceUsd: 0.01,
    queryParamName: "query",
    queryParamDescription:
      "Company legal/brand name (e.g., Apple Inc., Google Ireland Limited). Optional when lei, cik, bic, or isin is supplied.",
    queryParamExample: "Apple Inc.",
    exampleQueryParams: {
      query: "Apple Inc.",
    },
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 2,
          maxLength: 120,
          description:
            "Company legal or brand name (e.g., Apple Inc., Google Ireland Limited, Palantir Technologies). Supply at least one of query, lei, cik, bic, or isin.",
          example: "Apple Inc.",
        },
        lei: {
          type: "string",
          pattern: "^[A-Za-z0-9]{20}$",
          minLength: 20,
          maxLength: 20,
          description:
            "Exact 20-character ISO 17442 Legal Entity Identifier (e.g., HWUPKR0MPOU8FGXBT394).",
          example: "HWUPKR0MPOU8FGXBT394",
        },
        cik: {
          type: "string",
          pattern: "^\\d{1,10}$",
          minLength: 1,
          maxLength: 10,
          description: "U.S. SEC EDGAR Central Index Key (1-10 digits, e.g., 320193 or 0000320193).",
          example: "0000320193",
        },
        bic: {
          type: "string",
          minLength: 8,
          maxLength: 11,
          description: "8- or 11-character ISO 9362 SWIFT/BIC code (e.g., DEUTDEFFXXX).",
          example: "DEUTDEFFXXX",
        },
        isin: {
          type: "string",
          minLength: 12,
          maxLength: 12,
          description:
            "12-character ISO 6166 securities ISIN mapped via GLEIF/ANNA (e.g., US0378331005).",
          example: "US0378331005",
        },
        country: {
          type: "string",
          minLength: 2,
          maxLength: 64,
          description:
            "Optional ISO country code filter (e.g., US, IE, DE, GB) to disambiguate subsidiaries.",
          example: "US",
        },
      },
      required: [],
    },
    outputExample: {
      kyb_status: "VERIFIED_ACTIVE",
      risk_flags: [],
      entity: {
        legal_name: "Apple Inc.",
        lei: "HWUPKR0MPOU8FGXBT394",
        entity_status: "ACTIVE",
        lei_registration_status: "ISSUED",
        jurisdiction: "US-CA",
        country: "US",
        registered_as: "C0806592",
        legal_address: {
          city: "Cupertino",
          region: "US-CA",
          country: "US",
          postal_code: "95014",
        },
        headquarters_address: {
          city: "Cupertino",
          region: "US-CA",
          country: "US",
          postal_code: "95014",
        },
        bics: [],
        official_website: "https://www.apple.com",
        official_domain: "apple.com",
        tickers: ["AAPL"],
        wikidata_id: "Q312",
      },
      ownership: {
        is_ultimate_parent: true,
        direct_parent: null,
        ultimate_parent: null,
      },
      sec_edgar: {
        cik: "0000320193",
        sic: "3571",
        sic_description: "Electronic Computers",
        state_of_incorporation: "CA",
        ein: "942404110",
        exchanges: ["Nasdaq"],
        recent_filings: [
          {
            form: "10-K",
            filing_date: "2026-10-30",
            accession_number: "0000320193-26-000106",
          },
        ],
      },
      us_federal_contracts: {
        matched_awards_returned: 0,
        top_awards_total_usd: 0,
        top_awards: [],
      },
      metadata: {
        fetched_at: "2026-12-02T12:00:00.000Z",
        sources: ["gleif_lei", "wikidata", "sec_edgar", "usaspending"],
        attributions: getAttributionsForSources([
          "gleif_lei",
          "wikidata",
          "sec_edgar",
          "usaspending",
        ]),
        disclaimer: COMMERCE_DISCLAIMER,
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "kyb_status",
        "risk_flags",
        "entity",
        "ownership",
        "sec_edgar",
        "us_federal_contracts",
        "metadata",
      ],
      properties: {
        kyb_status: {
          type: "string",
          enum: ["VERIFIED_ACTIVE", "ATTENTION_REQUIRED", "INACTIVE_OR_LAPSED"],
          description: "Normalized GLEIF legal-entity and registration standing.",
        },
        risk_flags: {
          type: "array",
          items: { type: "string" },
          description: "Machine-readable KYB anomalies such as lapsed LEI or inactive status.",
        },
        entity: {
          type: "object",
          description: "Legal name, LEI, jurisdiction, addresses, BICs, official domain, and tickers.",
        },
        ownership: {
          type: "object",
          description: "Direct and ultimate parent GLEIF ownership relationships.",
        },
        sec_edgar: {
          type: ["object", "null"],
          description: "U.S. SEC EDGAR CIK, SIC, exchanges, and recent filings (null for non-filers).",
        },
        us_federal_contracts: {
          type: "object",
          description: "USAspending matched federal award count, total USD value, and top awards.",
        },
        metadata: PAID_METADATA_OUTPUT_SCHEMA,
      },
    },
  },
  {
    id: "consumer_safety_recall",
    pack: "commerce",
    method: "GET",
    path: "/v1/consumer/safety-recall",
    routeKey: "GET /v1/consumer/safety-recall",
    summary:
      "U.S. CPSC + openFDA consumer product, toy, appliance, food, drug & medical device recall search",
    description: `Search U.S. CPSC consumer product recalls and openFDA Class I-III food, drug, and device enforcement actions with severity ranking. Filter by brand or category ('consumer' = CPSC; 'food'/'drug'/'device' = openFDA). U.S. feeds only; not a safety certification. Do NOT use for EU RAPEX, VIN recalls, rulemaking (use exactjson_gov_regulatory_pulse), or trials (use exactjson_bio_drug_trial_brief). ${COMMERCE_DISCLAIMER}`,
    tags: ["commerce", "consumer", "recall", "cpsc", "fda", "product-safety"],
    priceAmount: "0.01",
    priceFormatted: "$0.01",
    priceUsd: 0.01,
    queryParamName: "query",
    queryParamDescription:
      "Product, model, food, drug, or medical device keyword (e.g., stroller, lithium power bank, infant formula).",
    queryParamExample: "stroller",
    exampleQueryParams: {
      query: "stroller",
      category: "consumer",
    },
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 3,
          maxLength: 100,
          description:
            "Product, model, ingredient, food, drug, or medical device search phrase (3-100 chars, e.g., stroller, lithium power bank, infant formula).",
          example: "stroller",
        },
        brand: {
          type: "string",
          minLength: 2,
          maxLength: 80,
          description:
            "Optional manufacturer, recalling firm, or brand filter (e.g., Fisher-Price, Anker, Abbott).",
          example: "Mockingbird",
        },
        category: {
          type: "string",
          enum: ["all", "consumer", "food", "drug", "device"],
          description:
            "Agency vertical filter: 'consumer' (U.S. CPSC), 'food'/'drug'/'device' (openFDA Enforcement), or 'all' (default).",
          example: "consumer",
        },
      },
      required: ["query"],
    },
    outputExample: {
      query: {
        term: "stroller",
        brand: null,
        category: "consumer",
      },
      us_recall_match_status: "ACTIVE_OR_RECENT_MATCHES",
      highest_severity: "HIGH",
      flags: ["RECENT_12M_RECALL", "SEVERE_INJURY_OR_DEATH_HAZARD"],
      counts: {
        total_matched: 2,
        returned: 2,
        cpsc_consumer: 2,
        fda_food: 0,
        fda_drug: 0,
        fda_device: 0,
        ongoing_or_recent: 1,
        class_i_or_severe_hazard: 1,
      },
      recalls: [
        {
          agency: "US_CPSC",
          category: "consumer",
          recall_number: "26639",
          recall_date: "2026-07-23",
          status: "ACTIVE",
          severity: "HIGH",
          classification: null,
          firm: "Peony Design",
          title:
            "Peony Design Recalls Personalized Baby Bibs and Stroller Bags Due to Risk of Serious Injury or Death from Choking Hazard",
          hazard_or_reason: "Risk of serious injury or death from choking hazard",
          remedy: "Refund",
          url: "https://www.cpsc.gov/Recalls/2026/Peony-Design-Recalls-Personalized-Baby-Bibs-and-Stroller-Bags-Due-to-Risk-of-Serious-Injury-or-Death-from-Choking-Hazard",
        },
      ],
      metadata: {
        fetched_at: "2026-12-02T12:00:00.000Z",
        sources: ["us_cpsc_recalls"],
        attributions: getAttributionsForSources(["us_cpsc_recalls"]),
        disclaimer: COMMERCE_DISCLAIMER,
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "query",
        "us_recall_match_status",
        "highest_severity",
        "flags",
        "counts",
        "recalls",
        "metadata",
      ],
      properties: {
        query: {
          type: "object",
          description: "Echoed search phrase, optional brand filter, and selected agency category.",
        },
        us_recall_match_status: {
          type: "string",
          enum: ["NO_US_MATCHES_FOUND", "HISTORICAL_MATCHES", "ACTIVE_OR_RECENT_MATCHES"],
          description: "Summary status across matched U.S. CPSC and openFDA recall records.",
        },
        highest_severity: {
          type: "string",
          enum: ["NONE", "LOW", "MODERATE", "HIGH", "CRITICAL_CLASS_I"],
          description: "Highest hazard or FDA enforcement class observed in matched recalls.",
        },
        flags: {
          type: "array",
          items: { type: "string" },
          description: "Machine-readable severity and recency flags (e.g., RECENT_12M_RECALL).",
        },
        counts: {
          type: "object",
          description: "Per-agency match totals, ongoing/recent counts, and severe-hazard counts.",
        },
        recalls: {
          type: "array",
          items: { type: "object" },
          description: "Normalized recall notices sorted by severity and date with source URLs.",
        },
        metadata: PAID_METADATA_OUTPUT_SCHEMA,
      },
    },
  },
  {
    id: "gov_regulatory_pulse",
    pack: "commerce",
    method: "GET",
    path: "/v1/gov/regulatory-pulse",
    routeKey: "GET /v1/gov/regulatory-pulse",
    summary:
      "U.S. Federal Register final rules, proposed rulemakings, comment deadlines & effective-date tracker",
    description: `Track live U.S. Federal Register rules, proposed rulemakings, public comment countdowns, effective dates, and Executive Orders. Pass query, agency (alias or slug), or both to intersect filters, returned newest-first up to limit. Do NOT use for consumer recalls (use exactjson_consumer_safety_recall) or corporate KYB (use exactjson_entity_company_verify). ${COMMERCE_DISCLAIMER}`,
    tags: ["commerce", "regulation", "federal-register", "compliance", "policy"],
    priceAmount: "0.01",
    priceFormatted: "$0.01",
    priceUsd: 0.01,
    queryParamName: "query",
    queryParamDescription:
      "Regulatory topic or keyword (e.g., stablecoin, artificial intelligence, PFAS), or omit query and pass agency.",
    queryParamExample: "artificial intelligence",
    exampleQueryParams: {
      query: "artificial intelligence",
    },
    inputSchema: {
      type: "object",
      properties: {
        query: {
          type: "string",
          minLength: 2,
          maxLength: 120,
          description:
            "Topic, statute, or keyword to search across Federal Register filings (e.g., 'stablecoin', 'artificial intelligence', 'export controls').",
          example: "artificial intelligence",
        },
        agency: {
          type: "string",
          minLength: 2,
          maxLength: 80,
          description:
            "Optional U.S. agency alias (sec, cftc, fda, ftc, epa, faa, fed, treasury, bis, doj) or full Federal Register agency slug.",
          example: "sec",
        },
        type: {
          type: "string",
          enum: ["ALL", "RULE", "PRORULE", "NOTICE", "PRESDOCU"],
          description:
            "Document type filter: ALL (default), RULE (Final Rule), PRORULE (Proposed Rule), NOTICE, or PRESDOCU (Presidential Document).",
          example: "ALL",
        },
        significant_only: {
          type: "string",
          mcpType: "boolean",
          description:
            "When true, restrict to economically significant regulatory actions (default false).",
          example: "false",
        },
        limit: {
          type: "string",
          mcpType: "integer",
          minimum: 1,
          maximum: 20,
          description: "Maximum number of newest filings to return (1-20, default 10).",
          example: "10",
        },
      },
      required: [],
    },
    outputExample: {
      filters: {
        query: "artificial intelligence",
        agency_slug: null,
        type: "ALL",
        significant_only: false,
        limit: 10,
      },
      activity_regime: "HIGH_RULEMAKING_VELOCITY",
      flags: ["OPEN_PUBLIC_COMMENT_WINDOW"],
      summary: {
        total_matching_documents: 1639,
        returned_count: 1,
        published_last_30d_in_sample: 1,
        open_comment_window_count: 1,
        imminent_effective_30d_count: 0,
        economically_significant_count: 0,
      },
      documents: [
        {
          document_number: "2026-26104",
          type: "Notice",
          title: "Request for Information Regarding Information Technology Exams",
          abstract:
            "The FDIC recognizes and continues to take actions to respond to the rapidly evolving cyber and operational risk landscape...",
          publication_date: "2026-11-28",
          effective_on: null,
          days_until_effective: null,
          comments_close_on: "2027-01-27",
          comment_window_open: true,
          comment_days_remaining: 57,
          economically_significant: false,
          agencies: ["Federal Deposit Insurance Corporation"],
          docket_ids: ["FDIC-2026-0084"],
          cfr_titles: [12],
          url: "https://www.federalregister.gov/documents/2026/11/28/2026-26104/request-for-information",
        },
      ],
      metadata: {
        fetched_at: "2026-12-02T12:00:00.000Z",
        sources: ["us_federal_register"],
        attributions: getAttributionsForSources(["us_federal_register"]),
        disclaimer: COMMERCE_DISCLAIMER,
      },
    },
    outputSchema: {
      type: "object",
      required: ["filters", "activity_regime", "flags", "summary", "documents", "metadata"],
      properties: {
        filters: {
          type: "object",
          description: "Resolved query, agency slug, document type, significance flag, and limit.",
        },
        activity_regime: {
          type: "string",
          enum: ["HIGH_RULEMAKING_VELOCITY", "ACTIVE_DOCKETS", "QUIET"],
          description: "Recent Federal Register rulemaking velocity tier for the matched dockets.",
        },
        flags: {
          type: "array",
          items: { type: "string" },
          description: "Machine-readable alerts such as open comment windows or imminent effective dates.",
        },
        summary: {
          type: "object",
          description: "Total matching filings, 30-day activity, open comment counts, and significant actions.",
        },
        documents: {
          type: "array",
          items: { type: "object" },
          description: "Newest Federal Register filings with abstracts, comment countdowns, CFR titles, and URLs.",
        },
        metadata: PAID_METADATA_OUTPUT_SCHEMA,
      },
    },
  },
  {
    id: "macro_country_risk",
    pack: "commerce",
    method: "GET",
    path: "/v1/macro/country-risk",
    routeKey: "GET /v1/macro/country-risk",
    summary:
      "World Bank sovereign macro & Worldwide Governance Indicators (0-100) institutional risk brief",
    description: `Score any country's sovereign macro and institutional risk via World Bank WDI and Worldwide Governance Indicators: composite sovereign_risk_score (0-100), per-indicator 0-100 WGI scores (Rule of Law, Stability, Corruption), GDP growth, CPI inflation, current account, and FX reserve cover. Do NOT use for USD Treasury/Fed liquidity flows (use exactjson_macro_liquidity). ${COMMERCE_DISCLAIMER}`,
    tags: ["commerce", "macro", "country-risk", "sovereign", "governance", "worldbank"],
    priceAmount: "0.01",
    priceFormatted: "$0.01",
    priceUsd: 0.01,
    queryParamName: "country",
    queryParamDescription:
      "ISO-3166 alpha-2/alpha-3 code or English country name (e.g., NL, BRA, Japan, Germany).",
    queryParamExample: "NL",
    exampleQueryParams: {
      country: "NL",
    },
    inputSchema: {
      type: "object",
      properties: {
        country: {
          type: "string",
          minLength: 2,
          maxLength: 64,
          description:
            "Target country (ISO-3166 alpha-2/alpha-3 code or standard English name, e.g., NL, BRA, USA, Japan).",
          example: "NL",
        },
      },
      required: ["country"],
    },
    outputExample: {
      country: {
        alpha2: "NL",
        alpha3: "NLD",
        name: "Netherlands",
        currency: "EUR",
        region: "Europe & Central Asia",
        income_level: "High income",
        lending_type: "Not classified",
        capital_city: "Amsterdam",
      },
      sovereign_risk_score: 9,
      risk_tier: "LOW",
      flags: [],
      governance_wgi_0_100: {
        composite_score: 84.5,
        rule_of_law: { value: 86.2, year: 2025 },
        government_effectiveness: { value: 88.0, year: 2025 },
        political_stability: { value: 75.0, year: 2025 },
        regulatory_quality: { value: 87.4, year: 2025 },
        control_of_corruption: { value: 85.9, year: 2025 },
      },
      macro_fundamentals: {
        gdp_growth_annual_pct: { value: 1.78, year: 2025 },
        cpi_inflation_annual_pct: { value: 3.2, year: 2025 },
        inflation_regime: "ANCHORED",
        current_account_pct_gdp: { value: 7.58, year: 2025 },
        fx_reserves_months_imports: { value: 1.01, year: 2025 },
        external_buffer_adequacy: "RESERVE_CURRENCY_ISSUER",
        unemployment_pct: { value: 3.87, year: 2025 },
        gdp_per_capita_usd: { value: 68210, year: 2025 },
      },
      metadata: {
        fetched_at: "2026-12-02T12:00:00.000Z",
        sources: ["worldbank_wdi", "worldbank_wgi"],
        attributions: getAttributionsForSources(["worldbank_wdi", "worldbank_wgi"]),
        disclaimer: COMMERCE_DISCLAIMER,
      },
    },
    outputSchema: {
      type: "object",
      required: [
        "country",
        "sovereign_risk_score",
        "risk_tier",
        "flags",
        "governance_wgi_0_100",
        "macro_fundamentals",
        "metadata",
      ],
      properties: {
        country: {
          type: "object",
          description: "Normalized country codes, name, currency, World Bank region, and income tier.",
        },
        sovereign_risk_score: {
          type: "integer",
          minimum: 0,
          maximum: 100,
          description: "Composite sovereign risk score (0 = lowest risk, 100 = highest risk).",
        },
        risk_tier: {
          type: "string",
          enum: ["LOW", "MODERATE", "ELEVATED", "HIGH"],
          description: "Categorical sovereign risk tier derived from governance and macro fundamentals.",
        },
        flags: {
          type: "array",
          items: { type: "string" },
          description: "Machine-readable macro or governance stress indicators.",
        },
        governance_wgi_0_100: {
          type: "object",
          description: "Composite and per-pillar 0-100 World Bank WGI scores (higher = stronger governance).",
        },
        macro_fundamentals: {
          type: "object",
          description: "Latest WDI GDP growth, CPI inflation regime, current account, FX reserves, and unemployment.",
        },
        metadata: PAID_METADATA_OUTPUT_SCHEMA,
      },
    },
  },
];
