import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout, fetchTextWithTimeout } from "../../../lib/http";
import { roundTo, toFiniteNumber } from "../../../lib/numbers";

const MET_OCEAN_URL = "https://api.met.no/weatherapi/oceanforecast/2.0/complete";
const MET_LOC_URL = "https://api.met.no/weatherapi/locationforecast/2.0/compact";
const NOAA_WW3_ERDDAP_URL = "https://pae-paha.pacioos.hawaii.edu/erddap/griddap/ww3_global.json";
const NOAA_COOPS_URL = "https://api.tidesandcurrents.noaa.gov/api/prod/datagetter";
const NOAA_NDBC_BASE_URL = "https://www.ndbc.noaa.gov/data/realtime2";

export interface MarineOceanWeatherData {
  waveModelSource: "met_norway_oceanforecast" | "noaa_ww3_global";
  observedOrModelTime: string;
  waveHeightM: number | null;
  maxWaveHeight24hM: number | null;
  waveFromDirectionDeg: number | null;
  swellMeanPeriodSec: number | null;
  currentSpeedMs: number | null;
  currentToDirectionDeg: number | null;
  seaTemperatureC: number | null;
  windSpeedMs: number | null;
  windGustMs: number | null;
  maxWindSpeed24hMs: number | null;
  maxWindGust24hMs: number | null;
  windFromDirectionDeg: number | null;
  airPressureHpa: number | null;
  fogAreaFractionPct: number | null;
}

export interface NoaaTideTelemetry {
  stationId: string;
  stationName: string | null;
  observedAtUtc: string;
  waterLevelMllwMeters: number;
}

export interface NoaaBuoyTelemetry {
  buoyId: string;
  observedAtUtc: string;
  waveHeightM: number | null;
  dominantWavePeriodSec: number | null;
  windSpeedMs: number | null;
  windGustMs: number | null;
  pressureHpa: number | null;
  waterTempC: number | null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

interface MetTimeseriesStep {
  time?: unknown;
  data?: {
    instant?: { details?: Record<string, unknown> };
  };
}

function selectCurrentAnd24hSteps(
  raw: unknown,
  nowMs: number,
): { current: Record<string, unknown>; next24h: Record<string, unknown>[]; timeIso: string } | null {
  if (!isPlainObject(raw) || !isPlainObject(raw.properties)) return null;
  const ts = raw.properties.timeseries;
  if (!Array.isArray(ts) || ts.length === 0) return null;

  let bestIdx = 0;
  let bestDiff = Number.POSITIVE_INFINITY;
  for (let i = 0; i < ts.length; i += 1) {
    const step = ts[i] as MetTimeseriesStep | undefined;
    const tMs = typeof step?.time === "string" ? Date.parse(step.time) : Number.NaN;
    if (!Number.isFinite(tMs)) continue;
    const diff = Math.abs(tMs - nowMs);
    if (diff < bestDiff) {
      bestDiff = diff;
      bestIdx = i;
    }
  }

  const chosen = ts[bestIdx] as MetTimeseriesStep | undefined;
  const currentDetails = chosen?.data?.instant?.details;
  const chosenTime = typeof chosen?.time === "string" ? chosen.time : new Date(nowMs).toISOString();
  if (!isPlainObject(currentDetails)) return null;

  const endMs = nowMs + 24 * 3_600_000;
  const next24h: Record<string, unknown>[] = [];
  for (let i = bestIdx; i < ts.length; i += 1) {
    const step = ts[i] as MetTimeseriesStep | undefined;
    const tMs = typeof step?.time === "string" ? Date.parse(step.time) : Number.NaN;
    if (Number.isFinite(tMs) && tMs > endMs) break;
    const det = step?.data?.instant?.details;
    if (isPlainObject(det)) {
      next24h.push(det);
    }
  }

  return { current: currentDetails, next24h, timeIso: chosenTime };
}

function maxMetric(steps: readonly Record<string, unknown>[], key: string): number | null {
  let maxVal: number | null = null;
  for (const s of steps) {
    const v = toFiniteNumber(s[key]);
    if (v !== null && (maxVal === null || v > maxVal)) {
      maxVal = v;
    }
  }
  return maxVal;
}

interface Ww3WaveSlice {
  timeIso: string;
  waveHeightM: number;
  maxWaveHeight24hM: number;
  swellPeriodSec: number | null;
  waveDirDeg: number | null;
}

/**
 * Fetches global 0.5-degree NOAA NCEP WaveWatch III (`ww3_global` via NOAA IOOS PacIOOS ERDDAP)
 * for ports outside MET Norway's Northern/Western European ocean domain.
 */
async function fetchNoaaWw3GlobalWaves(
  lat: number,
  lon: number,
  nowMs: number,
  fetchImpl: typeof fetch,
): Promise<{ status: "ok"; data: Ww3WaveSlice } | { status: "inland_not_marine" }> {
  const hourMs = Math.floor(nowMs / 3_600_000) * 3_600_000;
  const isoStart = `${new Date(hourMs).toISOString().slice(0, 13)}:00:00Z`;
  const isoEnd = `${new Date(hourMs + 24 * 3_600_000).toISOString().slice(0, 13)}:00:00Z`;
  const latHalf = Math.max(-77.5, Math.min(77.5, Math.round(lat * 2) / 2));
  const lon360 = ((lon % 360) + 360) % 360;
  const lonHalf = (Math.round(lon360 * 2) / 2) % 360;

  const sliceExpr = `[(${isoStart}):(${isoEnd})][(0.0)][(${latHalf})][(${lonHalf})]`;
  const url = `${NOAA_WW3_ERDDAP_URL}?Thgt${sliceExpr},Tper${sliceExpr},Tdir${sliceExpr}`;

  const res = await fetchJsonWithTimeout<unknown>(url, {
    provider: "NOAA_WW3",
    timeoutMs: 5500,
    redirectPolicy: "error",
    maxBytes: 128 * 1024,
    fetchImpl,
  });

  if (
    res.status !== "ok" ||
    !isPlainObject(res.data) ||
    !isPlainObject(res.data.table) ||
    !Array.isArray(res.data.table.rows) ||
    res.data.table.rows.length === 0
  ) {
    throw new UpstreamError("NOAA_WW3", "NOAA_WW3_BAD_SCHEMA", "NOAA WW3 ERDDAP invalid response");
  }

  const rows = res.data.table.rows;
  let firstTime: string | null = null;
  let firstWave: number | null = null;
  let firstPer: number | null = null;
  let firstDir: number | null = null;
  let maxWave = 0;

  for (const row of rows) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const hgt = toFiniteNumber(row[4]);
    if (hgt === null || hgt < 0) continue;
    if (firstWave === null) {
      firstWave = hgt;
      firstTime = typeof row[0] === "string" ? row[0] : isoStart;
      firstPer = toFiniteNumber(row[5]);
      firstDir = toFiniteNumber(row[6]);
    }
    if (hgt > maxWave) {
      maxWave = hgt;
    }
  }

  // Land-masked grid cells in WW3 return null across all Thgt rows
  if (firstWave === null || firstTime === null) {
    return { status: "inland_not_marine" };
  }

  return {
    status: "ok",
    data: {
      timeIso: firstTime,
      waveHeightM: firstWave,
      maxWaveHeight24hM: Math.max(firstWave, maxWave),
      swellPeriodSec: firstPer,
      waveDirDeg: firstDir,
    },
  };
}

export async function fetchMetMarineConditions(
  lat: number,
  lon: number,
  nowMs: number,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<
  | { status: "ok"; data: MarineOceanWeatherData; cacheHit: boolean }
  | { status: "inland_not_marine"; cacheHit: boolean }
> {
  const lat4 = roundTo(lat, 4);
  const lon4 = roundTo(lon, 4);

  type CachedMarine =
    | { status: "ok"; data: MarineOceanWeatherData }
    | { status: "inland_not_marine" };

  const { value, cacheHit } = await withTwoTierCache<CachedMarine>({
    key: `met:marine:v1:${lat4}:${lon4}`,
    ttlMs: TTL_MS.MARITIME_PORT_OCEAN,
    cache,
    waitUntil,
    shouldCache: (v) => v.status === "ok",
    fetcher: async (): Promise<CachedMarine> => {
      const oceanUrl = `${MET_OCEAN_URL}?lat=${encodeURIComponent(String(lat4))}&lon=${encodeURIComponent(String(lon4))}`;
      const locUrl = `${MET_LOC_URL}?lat=${encodeURIComponent(String(lat4))}&lon=${encodeURIComponent(String(lon4))}`;

      const [oceanSettled, locRes] = await Promise.all([
        fetchJsonWithTimeout<unknown>(oceanUrl, {
          provider: "MET_NORWAY_OCEAN",
          timeoutMs: 4500,
          redirectPolicy: "error",
          maxBytes: 256 * 1024,
          fetchImpl,
        }).catch((err: unknown) => {
          // MET Norway Oceanforecast returns HTTP 422 when coordinates lie outside its Nordic/NW-Europe grid
          if (err instanceof UpstreamError && err.httpStatus === 422) {
            return { status: "not_found" as const };
          }
          throw err;
        }),
        fetchJsonWithTimeout<unknown>(locUrl, {
          provider: "MET_NORWAY",
          timeoutMs: 4500,
          redirectPolicy: "error",
          maxBytes: 256 * 1024,
          fetchImpl,
        }),
      ]);

      if (locRes.status !== "ok") {
        throw new UpstreamError("MET_NORWAY", "MET_NORWAY_UNAVAILABLE", "MET Norway forecast unavailable");
      }
      const locParsed = selectCurrentAnd24hSteps(locRes.data, nowMs);
      if (!locParsed) {
        throw new UpstreamError("MET_NORWAY", "MET_NORWAY_BAD_SCHEMA", "MET Norway empty timeseries");
      }
      const lc = locParsed.current;

      if (oceanSettled.status === "ok") {
        const oceanParsed = selectCurrentAnd24hSteps(oceanSettled.data, nowMs);
        if (!oceanParsed) {
          throw new UpstreamError(
            "MET_NORWAY_OCEAN",
            "MET_NORWAY_OCEAN_BAD_SCHEMA",
            "MET Norway Oceanforecast returned empty or malformed timeseries",
          );
        }
        const oc = oceanParsed.current;
        const waveHeightM = toFiniteNumber(oc.sea_surface_wave_height);
        const waterSpeed = toFiniteNumber(oc.sea_water_speed);

        if (waveHeightM !== null || waterSpeed !== null) {
          const swellPeriod =
            toFiniteNumber(oc.sea_surface_wave_mean_period) ??
            toFiniteNumber(oc.sea_surface_swell_wave_period);

          return {
            status: "ok",
            data: {
              waveModelSource: "met_norway_oceanforecast",
              observedOrModelTime: oceanParsed.timeIso,
              waveHeightM,
              maxWaveHeight24hM: maxMetric(oceanParsed.next24h, "sea_surface_wave_height"),
              waveFromDirectionDeg: toFiniteNumber(oc.sea_surface_wave_from_direction),
              swellMeanPeriodSec: swellPeriod,
              currentSpeedMs: waterSpeed,
              currentToDirectionDeg: toFiniteNumber(oc.sea_water_to_direction),
              seaTemperatureC: toFiniteNumber(oc.sea_water_temperature),
              windSpeedMs: toFiniteNumber(lc.wind_speed),
              windGustMs: toFiniteNumber(lc.wind_speed_of_gust),
              maxWindSpeed24hMs: maxMetric(locParsed.next24h, "wind_speed"),
              maxWindGust24hMs: maxMetric(locParsed.next24h, "wind_speed_of_gust"),
              windFromDirectionDeg: toFiniteNumber(lc.wind_from_direction),
              airPressureHpa: toFiniteNumber(lc.air_pressure_at_sea_level),
              fogAreaFractionPct: toFiniteNumber(lc.fog_area_fraction),
            },
          };
        }

        // Inside MET Norway's Nordic/European box with empty ocean details -> true inland cell
        return { status: "inland_not_marine" };
      }

      // Outside MET Norway's Nordic/European box (HTTP 422): query global NOAA WaveWatch III
      const ww3 = await fetchNoaaWw3GlobalWaves(lat4, lon4, nowMs, fetchImpl);
      if (ww3.status === "inland_not_marine") {
        return { status: "inland_not_marine" };
      }

      return {
        status: "ok",
        data: {
          waveModelSource: "noaa_ww3_global",
          observedOrModelTime: ww3.data.timeIso,
          waveHeightM: ww3.data.waveHeightM,
          maxWaveHeight24hM: ww3.data.maxWaveHeight24hM,
          waveFromDirectionDeg: ww3.data.waveDirDeg,
          swellMeanPeriodSec: ww3.data.swellPeriodSec,
          currentSpeedMs: null,
          currentToDirectionDeg: null,
          seaTemperatureC: null,
          windSpeedMs: toFiniteNumber(lc.wind_speed),
          windGustMs: toFiniteNumber(lc.wind_speed_of_gust),
          maxWindSpeed24hMs: maxMetric(locParsed.next24h, "wind_speed"),
          maxWindGust24hMs: maxMetric(locParsed.next24h, "wind_speed_of_gust"),
          windFromDirectionDeg: toFiniteNumber(lc.wind_from_direction),
          airPressureHpa: toFiniteNumber(lc.air_pressure_at_sea_level),
          fogAreaFractionPct: toFiniteNumber(lc.fog_area_fraction),
        },
      };
    },
  });

  if (value.status === "inland_not_marine") {
    return { status: "inland_not_marine", cacheHit };
  }
  return { status: "ok", data: value.data, cacheHit };
}

export async function fetchNoaaCoopsWaterLevel(
  stationId: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: NoaaTideTelemetry | null; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<NoaaTideTelemetry | null>({
    key: `noaa:coops:v1:${stationId}`,
    ttlMs: TTL_MS.MARITIME_NOAA_COOPS,
    cache,
    waitUntil,
    shouldCache: (v) => v !== null,
    fetcher: async () => {
      const params = new URLSearchParams({
        date: "latest",
        station: stationId,
        product: "water_level",
        datum: "MLLW",
        units: "metric",
        time_zone: "gmt",
        application: "exactjson",
        format: "json",
      });
      const res = await fetchJsonWithTimeout<unknown>(`${NOAA_COOPS_URL}?${params.toString()}`, {
        provider: "NOAA_COOPS",
        timeoutMs: 3500,
        redirectPolicy: "error",
        maxBytes: 64 * 1024,
        fetchImpl,
      });
      if (res.status !== "ok" || !isPlainObject(res.data)) return null;
      const rows = Array.isArray(res.data.data) ? res.data.data : [];
      const first = isPlainObject(rows[0]) ? rows[0] : null;
      if (!first) return null;
      const level = toFiniteNumber(first.v);
      const rawTime = typeof first.t === "string" ? first.t.trim() : "";
      if (level === null || !rawTime) return null;

      const meta = isPlainObject(res.data.metadata) ? res.data.metadata : null;
      const isoUtc = `${rawTime.replace(" ", "T")}:00Z`;

      return {
        stationId,
        stationName: typeof meta?.name === "string" ? meta.name.trim() : null,
        observedAtUtc: isoUtc,
        waterLevelMllwMeters: roundTo(level, 3),
      };
    },
  });

  return { data: value, cacheHit };
}

function parseNdbcVal(token: string | undefined): number | null {
  if (!token || token === "MM") return null;
  return toFiniteNumber(token);
}

/**
 * Parses NOAA NDBC realtime2 `.txt` standard meteorological table, scanning recent rows
 * so staggered 30-min wave spectra (`WVHT`/`DPD`) are paired with 10-min wind observations.
 */
export function parseNdbcRealtimeText(buoyId: string, rawText: string): NoaaBuoyTelemetry | null {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length === 0) return null;

  const sample = lines.slice(0, 12);
  let observedAtUtc: string | null = null;
  let waveHeightM: number | null = null;
  let dominantWavePeriodSec: number | null = null;
  let windSpeedMs: number | null = null;
  let windGustMs: number | null = null;
  let pressureHpa: number | null = null;
  let waterTempC: number | null = null;

  for (const line of sample) {
    const cols = line.split(/\s+/);
    if (cols.length < 15) continue;
    if (!observedAtUtc) {
      observedAtUtc = `${cols[0]!}-${cols[1]!}-${cols[2]!}T${cols[3]!}:${cols[4]!}:00Z`;
    }
    if (windSpeedMs === null) windSpeedMs = parseNdbcVal(cols[6]);
    if (windGustMs === null) windGustMs = parseNdbcVal(cols[7]);
    if (waveHeightM === null) waveHeightM = parseNdbcVal(cols[8]);
    if (dominantWavePeriodSec === null) dominantWavePeriodSec = parseNdbcVal(cols[9]);
    if (pressureHpa === null) pressureHpa = parseNdbcVal(cols[12]);
    if (waterTempC === null) waterTempC = parseNdbcVal(cols[14]);
  }

  if (!observedAtUtc) return null;

  return {
    buoyId,
    observedAtUtc,
    waveHeightM,
    dominantWavePeriodSec,
    windSpeedMs,
    windGustMs,
    pressureHpa,
    waterTempC,
  };
}

export async function fetchNoaaNdbcBuoy(
  buoyId: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: NoaaBuoyTelemetry | null; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<NoaaBuoyTelemetry | null>({
    key: `noaa:ndbc:v1:${buoyId}`,
    ttlMs: TTL_MS.MARITIME_NDBC_BUOY,
    cache,
    waitUntil,
    shouldCache: (v) => v !== null,
    fetcher: async () => {
      const url = `${NOAA_NDBC_BASE_URL}/${encodeURIComponent(buoyId)}.txt`;
      const res = await fetchTextWithTimeout(url, {
        provider: "NOAA_NDBC",
        headers: { Range: "bytes=0-8191", Accept: "text/plain" },
        allow404: true,
        timeoutMs: 3500,
        redirectPolicy: "error",
        maxBytes: 1024 * 1024,
        fetchImpl,
      });
      if (res.status !== "ok") return null;
      return parseNdbcRealtimeText(buoyId, res.data);
    },
  });

  return { data: value, cacheHit };
}
