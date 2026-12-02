import { getAttributionsForSources } from "../../../config/attributions";
import { COMMERCE_DISCLAIMER } from "../../../config/catalog/commerce";
import { lookupStaticCountry, type StaticCountry } from "../../../lib/countries";
import { roundTo } from "../../../lib/numbers";
import type { ValidationResult } from "../../../lib/validation";
import type { IndicatorPoint, WorldBankCountryRiskBundle } from "../providers/countryRisk";

export type CountryRiskTier = "LOW" | "MODERATE" | "ELEVATED" | "HIGH";
export type ExternalBufferAdequacy =
  | "STRONG_OVER_6M"
  | "ADEQUATE_3M_TO_6M"
  | "THIN_UNDER_3M"
  | "RESERVE_CURRENCY_ISSUER"
  | "UNREPORTED";
export type InflationRegime =
  | "DEFLATIONARY"
  | "ANCHORED"
  | "ELEVATED"
  | "HIGH_STRESS"
  | "UNREPORTED";

// Sovereign central-bank issuers of global reserve currencies (US, JP, GB, CH + Eurozone member states);
// excludes dollarized/EUR-adopting territories (e.g., EC, SV, ME, XK) that cannot print their anchor currency.
const RESERVE_ISSUER_ALPHA2 = new Set([
  "US",
  "JP",
  "GB",
  "CH",
  "AT",
  "BE",
  "BG",
  "CY",
  "DE",
  "EE",
  "ES",
  "FI",
  "FR",
  "GR",
  "HR",
  "IE",
  "IT",
  "LT",
  "LU",
  "LV",
  "MT",
  "NL",
  "PT",
  "SI",
  "SK",
]);

export function parseCountryRiskInput(raw: string | undefined): ValidationResult<StaticCountry> {
  if (!raw?.trim()) {
    return {
      ok: false,
      error:
        "Query parameter 'country' is required (ISO-3166 alpha-2/alpha-3 or country name, e.g., NL, BRA, Japan).",
    };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 64) {
    return { ok: false, error: "Parameter 'country' must be <= 64 characters." };
  }
  const resolved = lookupStaticCountry(trimmed);
  if (!resolved) {
    return {
      ok: false,
      error: `Unknown country '${trimmed.slice(0, 32)}'. Provide a valid ISO-3166 alpha-2/alpha-3 code or English country name.`,
    };
  }
  return { ok: true, value: resolved };
}

function formatIndicator(pt: IndicatorPoint | undefined, decimals: number = 2) {
  if (!pt) return { value: null, year: null };
  return { value: roundTo(pt.value, decimals), year: pt.year };
}

export function computeCountryRisk(
  country: StaticCountry,
  bundle: WorldBankCountryRiskBundle,
  nowMs: number,
) {
  const flags: string[] = [];

  const rl = bundle.wgi["GOV_WGI_RL.SC"];
  const ge = bundle.wgi["GOV_WGI_GE.SC"];
  const pv = bundle.wgi["GOV_WGI_PV.SC"];
  const cc = bundle.wgi["GOV_WGI_CC.SC"];
  const rq = bundle.wgi["GOV_WGI_RQ.SC"];

  const wgiValues = [rl, ge, pv, cc, rq]
    .filter((p): p is IndicatorPoint => p !== undefined)
    .map((p) => Math.max(0, Math.min(100, p.value)));

  const governanceComposite =
    wgiValues.length > 0
      ? roundTo(wgiValues.reduce((a, b) => a + b, 0) / wgiValues.length, 1)
      : null;

  const gdpGrowth = bundle.wdi["NY.GDP.MKTP.KD.ZG"];
  const cpiInflation = bundle.wdi["FP.CPI.TOTL.ZG"];
  const currentAccountGdp = bundle.wdi["BN.CAB.XOKA.GD.ZS"];
  const reservesMonths = bundle.wdi["FI.RES.TOTL.MO"];
  const unemploymentPct = bundle.wdi["SL.UEM.TOTL.ZS"];
  const gdpPerCapitaUsd = bundle.wdi["NY.GDP.PCAP.CD"];

  // 1. Institutional governance risk component (0..60 points)
  let governanceRisk = 30;
  if (governanceComposite !== null) {
    governanceRisk = ((100 - governanceComposite) / 100) * 60;
    if (governanceComposite < 30) {
      flags.push("WEAK_INSTITUTIONAL_GOVERNANCE");
    }
  } else {
    flags.push("WGI_GOVERNANCE_UNREPORTED");
  }

  if (rl && rl.value < 35) {
    flags.push("WEAK_RULE_OF_LAW");
  }
  if (pv && pv.value < 25) {
    flags.push("POLITICAL_INSTABILITY_RISK");
  }

  // 2. Macro & external balance stress component (0..40 points)
  let macroStress = 0;

  let inflationRegime: InflationRegime = "UNREPORTED";
  if (cpiInflation) {
    if (cpiInflation.value < 0) {
      inflationRegime = "DEFLATIONARY";
      macroStress += 4;
    } else if (cpiInflation.value < 5) {
      inflationRegime = "ANCHORED";
    } else if (cpiInflation.value < 15) {
      inflationRegime = "ELEVATED";
      macroStress += 10;
      flags.push("ELEVATED_INFLATION_OVER_5PCT");
    } else {
      inflationRegime = "HIGH_STRESS";
      macroStress += 22;
      flags.push("HIGH_INFLATION_STRESS_OVER_15PCT");
    }
  }

  if (gdpGrowth && gdpGrowth.value < 0) {
    macroStress += Math.min(12, Math.abs(gdpGrowth.value) * 2.5);
    flags.push("REAL_GDP_CONTRACTION");
  }

  if (currentAccountGdp && currentAccountGdp.value <= -5) {
    macroStress += 8;
    flags.push("WIDE_CURRENT_ACCOUNT_DEFICIT");
  }

  const isReserveIssuer = RESERVE_ISSUER_ALPHA2.has(country.alpha2);
  let bufferAdequacy: ExternalBufferAdequacy = "UNREPORTED";
  if (isReserveIssuer) {
    bufferAdequacy = "RESERVE_CURRENCY_ISSUER";
  } else if (reservesMonths) {
    if (reservesMonths.value >= 6) {
      bufferAdequacy = "STRONG_OVER_6M";
    } else if (reservesMonths.value >= 3) {
      bufferAdequacy = "ADEQUATE_3M_TO_6M";
    } else {
      bufferAdequacy = "THIN_UNDER_3M";
      macroStress += 12;
      flags.push("LOW_FX_RESERVE_IMPORT_COVER_UNDER_3M");
    }
  }

  const totalRisk = Math.max(0, Math.min(100, Math.round(governanceRisk + Math.min(40, macroStress))));

  let riskTier: CountryRiskTier;
  if (totalRisk >= 65) {
    riskTier = "HIGH";
  } else if (totalRisk >= 42) {
    riskTier = "ELEVATED";
  } else if (totalRisk >= 22 || governanceComposite === null) {
    riskTier = "MODERATE";
  } else {
    riskTier = "LOW";
  }

  return {
    country: {
      alpha2: country.alpha2,
      alpha3: country.alpha3,
      name: country.name,
      currency: country.currencyCode,
      region: bundle.region ?? country.region,
      income_level: bundle.incomeLevel,
      lending_type: bundle.lendingType,
      capital_city: bundle.capitalCity,
    },
    sovereign_risk_score: totalRisk,
    risk_tier: riskTier,
    flags,
    governance_wgi_0_100: {
      composite_score: governanceComposite,
      rule_of_law: formatIndicator(rl, 1),
      government_effectiveness: formatIndicator(ge, 1),
      political_stability: formatIndicator(pv, 1),
      regulatory_quality: formatIndicator(rq, 1),
      control_of_corruption: formatIndicator(cc, 1),
    },
    macro_fundamentals: {
      gdp_growth_annual_pct: formatIndicator(gdpGrowth, 2),
      cpi_inflation_annual_pct: formatIndicator(cpiInflation, 2),
      inflation_regime: inflationRegime,
      current_account_pct_gdp: formatIndicator(currentAccountGdp, 2),
      fx_reserves_months_imports: formatIndicator(reservesMonths, 2),
      external_buffer_adequacy: bufferAdequacy,
      unemployment_pct: formatIndicator(unemploymentPct, 2),
      gdp_per_capita_usd: formatIndicator(gdpPerCapitaUsd, 0),
    },
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources: ["worldbank_wdi", "worldbank_wgi"],
      attributions: getAttributionsForSources(["worldbank_wdi", "worldbank_wgi"]),
      disclaimer: COMMERCE_DISCLAIMER,
    },
  };
}
