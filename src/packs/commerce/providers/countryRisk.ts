import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { toFiniteNumber } from "../../../lib/numbers";

const WORLDBANK_BASE_URL = "https://api.worldbank.org/v2";

const WDI_INDICATORS = [
  "NY.GDP.MKTP.KD.ZG",
  "FP.CPI.TOTL.ZG",
  "BN.CAB.XOKA.GD.ZS",
  "FI.RES.TOTL.MO",
  "SL.UEM.TOTL.ZS",
  "NY.GDP.PCAP.CD",
] as const;

const WGI_INDICATORS = [
  "GOV_WGI_RL.SC",
  "GOV_WGI_GE.SC",
  "GOV_WGI_PV.SC",
  "GOV_WGI_CC.SC",
  "GOV_WGI_RQ.SC",
] as const;

const ALLOWED_WB_INDICATOR_IDS = new Set<string>([...WDI_INDICATORS, ...WGI_INDICATORS]);

export interface IndicatorPoint {
  value: number;
  year: number;
}

export interface WorldBankCountryRiskBundle {
  found: boolean;
  region: string | null;
  incomeLevel: string | null;
  lendingType: string | null;
  capitalCity: string | null;
  wdi: Readonly<Record<string, IndicatorPoint>>;
  wgi: Readonly<Record<string, IndicatorPoint>>;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function checkWorldBankErrorEnvelope(raw: unknown): "ok" | "not_found" {
  if (!Array.isArray(raw) || raw.length === 0) {
    throw new UpstreamError("WORLDBANK", "WORLDBANK_BAD_SCHEMA", "World Bank returned non-array JSON");
  }
  const meta = raw[0];
  if (isPlainObject(meta) && Array.isArray(meta.message)) {
    const firstMsg = isPlainObject(meta.message[0]) ? meta.message[0] : null;
    const id = typeof firstMsg?.id === "string" ? firstMsg.id : "";
    // Code 120 on country code indicates territory not tracked in World Bank macro tables
    if (id === "120") {
      return "not_found";
    }
    throw new UpstreamError(
      "WORLDBANK",
      "WORLDBANK_API_ERROR",
      `World Bank returned API error ${id || "unknown"}`,
    );
  }
  return "ok";
}

function isWorldBankEmptyResult(raw: unknown[]): boolean {
  if (raw.length < 2 || raw[1] !== null) {
    return false;
  }
  const header = raw[0];
  return (
    isPlainObject(header) &&
    typeof header.total === "number" &&
    header.total === 0
  );
}

export function parseWorldBankIndicatorSeries(raw: unknown): Record<string, IndicatorPoint> {
  const status = checkWorldBankErrorEnvelope(raw);
  if (status === "not_found") {
    return {};
  }
  if (!Array.isArray(raw)) {
    throw new UpstreamError("WORLDBANK", "WORLDBANK_BAD_SCHEMA", "World Bank returned non-array JSON");
  }
  if (isWorldBankEmptyResult(raw)) {
    return {};
  }
  if (!Array.isArray(raw[1])) {
    throw new UpstreamError(
      "WORLDBANK",
      "WORLDBANK_BAD_SCHEMA",
      "World Bank indicator response missing records array",
    );
  }

  const bestById: Record<string, IndicatorPoint> = {};
  for (const row of raw[1] as unknown[]) {
    if (!isPlainObject(row) || !isPlainObject(row.indicator)) continue;
    const id = typeof row.indicator.id === "string" ? row.indicator.id.trim() : "";
    if (!id || !ALLOWED_WB_INDICATOR_IDS.has(id)) continue;
    const val = toFiniteNumber(row.value);
    if (val === null) continue;
    const yearStr = typeof row.date === "string" ? row.date.trim() : "";
    const year = /^\d{4}$/.test(yearStr) ? Number.parseInt(yearStr, 10) : null;
    if (year === null) continue;

    const existing = Object.hasOwn(bestById, id) ? bestById[id] : undefined;
    if (!existing || year > existing.year) {
      bestById[id] = { value: val, year };
    }
  }

  return bestById;
}

function parseWorldBankCountryMeta(raw: unknown): {
  found: boolean;
  region: string | null;
  incomeLevel: string | null;
  lendingType: string | null;
  capitalCity: string | null;
} {
  const status = checkWorldBankErrorEnvelope(raw);
  if (status === "not_found") {
    return {
      found: false,
      region: null,
      incomeLevel: null,
      lendingType: null,
      capitalCity: null,
    };
  }
  if (!Array.isArray(raw)) {
    throw new UpstreamError("WORLDBANK", "WORLDBANK_BAD_SCHEMA", "World Bank returned non-array JSON");
  }
  if (isWorldBankEmptyResult(raw)) {
    return {
      found: false,
      region: null,
      incomeLevel: null,
      lendingType: null,
      capitalCity: null,
    };
  }
  if (!Array.isArray(raw[1])) {
    throw new UpstreamError(
      "WORLDBANK",
      "WORLDBANK_BAD_SCHEMA",
      "World Bank country metadata response missing records array",
    );
  }
  if (raw[1].length === 0) {
    return {
      found: false,
      region: null,
      incomeLevel: null,
      lendingType: null,
      capitalCity: null,
    };
  }

  const c = isPlainObject(raw[1][0]) ? raw[1][0] : null;
  if (!c) {
    return {
      found: false,
      region: null,
      incomeLevel: null,
      lendingType: null,
      capitalCity: null,
    };
  }

  const regionObj = isPlainObject(c.region) ? c.region : null;
  const incomeObj = isPlainObject(c.incomeLevel) ? c.incomeLevel : null;
  const lendingObj = isPlainObject(c.lendingType) ? c.lendingType : null;

  return {
    found: true,
    region: typeof regionObj?.value === "string" && regionObj.value.trim() ? regionObj.value.trim() : null,
    incomeLevel:
      typeof incomeObj?.value === "string" && incomeObj.value.trim() ? incomeObj.value.trim() : null,
    lendingType:
      typeof lendingObj?.value === "string" && lendingObj.value.trim() ? lendingObj.value.trim() : null,
    capitalCity:
      typeof c.capitalCity === "string" && c.capitalCity.trim() ? c.capitalCity.trim() : null,
  };
}

export async function fetchWorldBankCountryRiskBundle(
  alpha3: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: WorldBankCountryRiskBundle; cacheHit: boolean }> {
  const upper3 = alpha3.toUpperCase();

  const { value, cacheHit } = await withTwoTierCache<WorldBankCountryRiskBundle>({
    key: `wb:countryrisk:v1:${upper3}`,
    ttlMs: TTL_MS.MACRO_COUNTRY_RISK,
    cache,
    waitUntil,
    shouldCache: (v) => v.found,
    fetcher: async () => {
      const metaUrl = `${WORLDBANK_BASE_URL}/country/${encodeURIComponent(upper3)}?format=json`;

      // Query single indicators without per_page overrides so World Bank CDN serves cached responses (~300ms total)
      const [metaRes, ...seriesResponses] = await Promise.all([
        fetchJsonWithTimeout<unknown>(metaUrl, {
          provider: "WORLDBANK",
          timeoutMs: 5000,
          redirectPolicy: "error",
          maxBytes: 64 * 1024,
          fetchImpl,
        }),
        ...WDI_INDICATORS.map((indId) =>
          fetchJsonWithTimeout<unknown>(
            `${WORLDBANK_BASE_URL}/country/${encodeURIComponent(upper3)}/indicator/${indId}?format=json&mrv=3`,
            {
              provider: "WORLDBANK",
              timeoutMs: 5000,
              redirectPolicy: "error",
              maxBytes: 64 * 1024,
              fetchImpl,
            },
          ),
        ),
        ...WGI_INDICATORS.map((indId) =>
          fetchJsonWithTimeout<unknown>(
            `${WORLDBANK_BASE_URL}/country/${encodeURIComponent(upper3)}/indicator/${indId}?source=3&format=json&mrv=2`,
            {
              provider: "WORLDBANK",
              timeoutMs: 5000,
              redirectPolicy: "error",
              maxBytes: 64 * 1024,
              fetchImpl,
            },
          ),
        ),
      ]);

      if (metaRes.status !== "ok" || seriesResponses.some((r) => r.status !== "ok")) {
        throw new UpstreamError("WORLDBANK", "WORLDBANK_UNAVAILABLE", "World Bank API unavailable");
      }

      const meta = parseWorldBankCountryMeta(metaRes.data);
      const wdi: Record<string, IndicatorPoint> = {};
      for (const res of seriesResponses.slice(0, WDI_INDICATORS.length)) {
        if (res.status === "ok") {
          Object.assign(wdi, parseWorldBankIndicatorSeries(res.data));
        }
      }
      const wgi: Record<string, IndicatorPoint> = {};
      for (const res of seriesResponses.slice(WDI_INDICATORS.length)) {
        if (res.status === "ok") {
          Object.assign(wgi, parseWorldBankIndicatorSeries(res.data));
        }
      }

      const hasAnyData =
        meta.found && (Object.keys(wdi).length > 0 || Object.keys(wgi).length > 0);

      return {
        found: hasAnyData,
        region: meta.region,
        incomeLevel: meta.incomeLevel,
        lendingType: meta.lendingType,
        capitalCity: meta.capitalCity,
        wdi,
        wgi,
      };
    },
  });

  return { data: value, cacheHit };
}
