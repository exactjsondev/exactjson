import type { EndpointId } from "../config/catalog";
import { parseOptionalInteger, parsePerpCoin, type ValidationResult } from "../lib/validation";
import { parseCountryRiskInput } from "../packs/commerce/services/countryRisk";
import { parseRegulatoryPulseInput } from "../packs/commerce/services/regulatoryPulse";
import {
  parseCompanyVerifyInput,
  parseSafetyRecallInput,
  parseVatVerifyInput,
} from "../packs/commerce/validation";
import {
  parseChemHazardInput,
  parseCitationVerifyInput,
  parseDrugTrialInput,
} from "../packs/research/validation";
import {
  parseCveId,
  parseDomainInput,
  parseHfModelId,
  parsePackageInput,
  parseRuntimeInput,
} from "../packs/security/validation";
import { parseGridCarbonInput } from "../packs/world/services/gridCarbon";
import { parsePortConditionsInput } from "../packs/world/services/portConditions";
import {
  parseAirportInput,
  parseDestinationCountry,
  parseGeoHazardInput,
  parseSolarSiteInput,
  parseSpaceWeatherInput,
} from "../packs/world/validation";

export interface PreVerifyQueryError {
  error: string;
  message: string;
}

export type QueryParamGetter = (name: string) => string | undefined;

const STRICT_NON_NEGATIVE_DECIMAL_RE = /^(?:\d+(?:\.\d+)?|\.\d+)(?:[eE][+-]?\d+)?$/;
const STRICT_POSITIVE_INT_RE = /^\d+$/;
const MIN_QUOTE_SIZE_USD = 10;
const MAX_PERPS_QUOTE_SIZE_USD = 50_000_000;
const MAX_PERPS_QUOTE_TIERS = 4;

function parseStrictOptionalDecimal(
  raw: string | undefined,
  defaultVal: number,
  min: number,
  max: number,
): ValidationResult<number> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: defaultVal };
  }
  if (raw.length > 32) {
    return { ok: false, error: "Numeric query parameter too long." };
  }
  const trimmed = raw.trim();
  if (!STRICT_NON_NEGATIVE_DECIMAL_RE.test(trimmed)) {
    return { ok: false, error: `Expected a finite number between ${min} and ${max}.` };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < min || num > max) {
    return { ok: false, error: `Expected a finite number between ${min} and ${max}.` };
  }
  return { ok: true, value: num };
}

function parseQuoteCheckMode(raw: string | undefined): ValidationResult<"perps"> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: "perps" };
  }
  if (raw.length > 32) {
    return { ok: false, error: "Invalid mode. Only 'perps' (Hyperliquid L2) is supported." };
  }
  const norm = raw.trim().toLowerCase();
  if (norm === "perps") {
    return { ok: true, value: "perps" };
  }
  return {
    ok: false,
    error: `Unsupported mode '${norm.slice(0, 32)}'. Only 'perps' (Hyperliquid L2) is supported.`,
  };
}

function parseQuoteCheckSide(raw: string | undefined): ValidationResult<"buy" | "sell" | "both"> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: "both" };
  }
  if (raw.length > 32) {
    return { ok: false, error: "Invalid side. Expected 'buy', 'sell', or 'both'." };
  }
  const norm = raw.trim().toLowerCase();
  if (norm === "buy" || norm === "sell" || norm === "both") {
    return { ok: true, value: norm };
  }
  return {
    ok: false,
    error: `Invalid side '${norm.slice(0, 32)}'. Expected 'buy', 'sell', or 'both'.`,
  };
}

function parseQuoteCheckSizes(raw: string | undefined): ValidationResult<number[]> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: [1_000, 10_000, 50_000, 100_000] };
  }
  if (raw.length > 128) {
    return { ok: false, error: "Query parameter 'sizes_usd' is too long." };
  }

  const rawParts = raw.split(",");
  if (rawParts.length === 0 || rawParts.length > MAX_PERPS_QUOTE_TIERS) {
    return {
      ok: false,
      error: `Query parameter 'sizes_usd' accepts between 1 and ${MAX_PERPS_QUOTE_TIERS} comma-separated USD tiers.`,
    };
  }

  const deduped = new Set<number>();
  for (const rawPart of rawParts) {
    const part = rawPart.trim();
    if (part.length === 0 || !STRICT_NON_NEGATIVE_DECIMAL_RE.test(part)) {
      return {
        ok: false,
        error: `Each tier in 'sizes_usd' must be between ${MIN_QUOTE_SIZE_USD} and ${MAX_PERPS_QUOTE_SIZE_USD}.`,
      };
    }
    const num = Number(part);
    if (!Number.isFinite(num) || num < MIN_QUOTE_SIZE_USD || num > MAX_PERPS_QUOTE_SIZE_USD) {
      return {
        ok: false,
        error: `Each tier in 'sizes_usd' must be between ${MIN_QUOTE_SIZE_USD} and ${MAX_PERPS_QUOTE_SIZE_USD}.`,
      };
    }
    deduped.add(Math.round(num * 100) / 100);
  }

  return { ok: true, value: Array.from(deduped).sort((a, b) => a - b) };
}

function parseLookbackObs(raw: string | undefined): ValidationResult<number> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: 5 };
  }
  if (raw.length > 16) {
    return { ok: false, error: "Parameter 'lookback_obs' is too long." };
  }
  const trimmed = raw.trim();
  if (!STRICT_POSITIVE_INT_RE.test(trimmed)) {
    return { ok: false, error: "Parameter 'lookback_obs' must be an integer between 2 and 20." };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < 2 || num > 20) {
    return { ok: false, error: "Parameter 'lookback_obs' must be an integer between 2 and 20." };
  }
  return { ok: true, value: num };
}

/**
 * Pure query-parameter validation run strictly on signed requests BEFORE contacting the x402
 * facilitator, returning the route's exact HTTP 400 error envelope with zero facilitator calls.
 * Never invoked for unpaid discovery requests (which must always return HTTP 402).
 */
export function validateEndpointQueryBeforeVerify(
  endpointId: EndpointId,
  query: QueryParamGetter,
): PreVerifyQueryError | null {
  switch (endpointId) {
    case "perps_snapshot": {
      const parsed = parsePerpCoin(query("coin"));
      return parsed.ok ? null : { error: "INVALID_COIN", message: parsed.error };
    }
    case "perps_screener": {
      const parsedMinOi = parseStrictOptionalDecimal(query("min_oi_usd"), 1_000_000, 0, 1e12);
      if (!parsedMinOi.ok) {
        return { error: "INVALID_MIN_OI", message: parsedMinOi.error };
      }
      const parsedLimit = parseOptionalInteger(query("limit"), 10, 1, 25);
      return parsedLimit.ok ? null : { error: "INVALID_LIMIT", message: parsedLimit.error };
    }
    case "execution_quote_check": {
      const parsedMode = parseQuoteCheckMode(query("mode"));
      if (!parsedMode.ok) {
        return { error: "INVALID_MODE", message: parsedMode.error };
      }
      const parsedCoin = parsePerpCoin(query("coin"));
      if (!parsedCoin.ok) {
        return { error: "INVALID_COIN", message: parsedCoin.error };
      }
      const parsedSide = parseQuoteCheckSide(query("side"));
      if (!parsedSide.ok) {
        return { error: "INVALID_SIDE", message: parsedSide.error };
      }
      const parsedSizes = parseQuoteCheckSizes(query("sizes_usd"));
      return parsedSizes.ok ? null : { error: "INVALID_SIZES", message: parsedSizes.error };
    }
    case "macro_liquidity": {
      const parsed = parseLookbackObs(query("lookback_obs"));
      return parsed.ok ? null : { error: "INVALID_LOOKBACK", message: parsed.error };
    }
    case "oss_package_audit": {
      const parsed = parsePackageInput(query("package"), query("ecosystem"), query("version"));
      return parsed.ok ? null : { error: "INVALID_PACKAGE_INPUT", message: parsed.error };
    }
    case "net_domain_trust": {
      const parsed = parseDomainInput(query("domain"));
      return parsed.ok ? null : { error: "INVALID_DOMAIN", message: parsed.error };
    }
    case "sec_cve_triage": {
      const parsed = parseCveId(query("cve"));
      return parsed.ok ? null : { error: "INVALID_CVE", message: parsed.error };
    }
    case "oss_runtime_eol": {
      const parsed = parseRuntimeInput(query("product"), query("cycle"));
      return parsed.ok ? null : { error: "INVALID_RUNTIME_INPUT", message: parsed.error };
    }
    case "ai_model_audit": {
      const parsed = parseHfModelId(query("model"));
      return parsed.ok ? null : { error: "INVALID_MODEL_ID", message: parsed.error };
    }
    case "aviation_airport_delays": {
      const parsed = parseAirportInput(query("airport"));
      return parsed.ok ? null : { error: "INVALID_AIRPORT", message: parsed.error };
    }
    case "maritime_port_conditions": {
      const parsed = parsePortConditionsInput({
        port: query("port"),
        lat: query("lat"),
        lon: query("lon"),
      });
      return parsed.ok ? null : { error: "INVALID_PORT_QUERY", message: parsed.error };
    }
    case "space_weather_gnss": {
      const parsed = parseSpaceWeatherInput(query("lat"));
      return parsed.ok ? null : { error: "INVALID_COORDINATES", message: parsed.error };
    }
    case "geo_hazard_brief": {
      const parsed = parseGeoHazardInput({
        lat: query("lat"),
        lon: query("lon"),
        iata: query("iata"),
        address: query("address"),
        radius_km: query("radius_km"),
        zip: query("zip"),
      });
      return parsed.ok ? null : { error: "INVALID_LOCATION", message: parsed.error };
    }
    case "travel_destination_brief": {
      const parsed = parseDestinationCountry(query("country"));
      return parsed.ok ? null : { error: "INVALID_COUNTRY", message: parsed.error };
    }
    case "solar_site_window": {
      const parsed = parseSolarSiteInput({
        lat: query("lat"),
        lon: query("lon"),
        iata: query("iata"),
        date: query("date"),
        max_wind_ms: query("max_wind_ms"),
        daylight_only: query("daylight_only"),
        min_temp_c: query("min_temp_c"),
      });
      return parsed.ok ? null : { error: "INVALID_SITE_INPUT", message: parsed.error };
    }
    case "energy_grid_carbon": {
      const parsed = parseGridCarbonInput({
        region: query("region"),
        country: query("country"),
        duration_hours: query("duration_hours"),
      });
      return parsed.ok ? null : { error: "INVALID_GRID_REGION", message: parsed.error };
    }
    case "commerce_vat_verify": {
      const parsed = parseVatVerifyInput({
        vat: query("vat"),
        iban: query("iban"),
        bic: query("bic"),
        lei: query("lei"),
        country: query("country"),
      });
      return parsed.ok ? null : { error: "INVALID_VAT_VERIFY_QUERY", message: parsed.error };
    }
    case "entity_company_verify": {
      const parsed = parseCompanyVerifyInput({
        query: query("query"),
        lei: query("lei"),
        cik: query("cik"),
        bic: query("bic"),
        isin: query("isin"),
        country: query("country"),
      });
      return parsed.ok ? null : { error: "INVALID_COMPANY_QUERY", message: parsed.error };
    }
    case "consumer_safety_recall": {
      const parsed = parseSafetyRecallInput({
        query: query("query"),
        brand: query("brand"),
        category: query("category"),
      });
      return parsed.ok ? null : { error: "INVALID_RECALL_QUERY", message: parsed.error };
    }
    case "gov_regulatory_pulse": {
      const parsed = parseRegulatoryPulseInput({
        query: query("query"),
        agency: query("agency"),
        type: query("type"),
        significant_only: query("significant_only"),
        limit: query("limit"),
      });
      return parsed.ok ? null : { error: "INVALID_REGULATORY_QUERY", message: parsed.error };
    }
    case "macro_country_risk": {
      const parsed = parseCountryRiskInput(query("country"));
      return parsed.ok ? null : { error: "INVALID_COUNTRY", message: parsed.error };
    }
    case "science_citation_verify": {
      const parsed = parseCitationVerifyInput({
        doi: query("doi"),
        query: query("query"),
        expected_title: query("expected_title"),
        expected_author: query("expected_author"),
        expected_year: query("expected_year"),
      });
      return parsed.ok ? null : { error: "INVALID_CITATION_QUERY", message: parsed.error };
    }
    case "chem_hazard_profile": {
      const parsed = parseChemHazardInput(query("query"));
      return parsed.ok ? null : { error: "INVALID_CHEM_QUERY", message: parsed.error };
    }
    case "bio_drug_trial_brief": {
      const parsed = parseDrugTrialInput({
        drug: query("drug"),
        nct: query("nct"),
        condition: query("condition"),
        phase: query("phase"),
        limit: query("limit"),
      });
      return parsed.ok ? null : { error: "INVALID_TRIAL_QUERY", message: parsed.error };
    }
    default: {
      const exhaustive: never = endpointId;
      return exhaustive;
    }
  }
}
