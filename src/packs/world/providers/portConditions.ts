import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout, fetchTextWithTimeout } from "../../../lib/http";
import { roundTo, toFiniteNumber } from "../../../lib/numbers";

const MET_OCEAN_URL = "https://api.met.no/weatherapi/oceanforecast/2.0/complete";
const MET_LOC_URL = "https://api.met.no/weatherapi/locationforecast/2.0/complete";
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
  // NOAA WW3 global 0.5-deg grid spans [-77.5, 77.5] latitude; do not silently clamp polar coords
  if (Math.abs(lat) > 77.5) {
    return { status: "inland_not_marine" };
  }

  const hourMs = Math.floor(nowMs / 3_600_000) * 3_600_000;
  const isoStart = `${new Date(hourMs).toISOString().slice(0, 13)}:00:00Z`;
  const isoEnd = `${new Date(hourMs + 24 * 3_600_000).toISOString().slice(0, 13)}:00:00Z`;
  const latHalf = Math.round(lat * 2) / 2;
  const lon360 = ((lon % 360) + 360) % 360;
  const lonHalf = (Math.round(lon360 * 2) / 2) % 360;

  // Query a 3x3 neighborhood (~55km radius) so coastal harbor approaches are not rejected by coarse 0.5-deg land masks;
  // wrap across the Prime Meridian seam (359.5 <-> 0.0) so harbors near 0 deg E/W include both eastern and western cells.
  const latMin = Math.max(-77.5, latHalf - 0.5);
  const latMax = Math.min(77.5, latHalf + 0.5);
  const lonRanges: ReadonlyArray<readonly [number, number]> =
    lonHalf === 0
      ? [
          [359.5, 359.5],
          [0, 0.5],
        ]
      : lonHalf === 359.5
        ? [
            [359.0, 359.5],
            [0, 0],
          ]
        : [[lonHalf - 0.5, lonHalf + 0.5]];

  const sliceResponses = await Promise.all(
    lonRanges.map(([lonMin, lonMax]) => {
      const sliceExpr = `[(${isoStart}):(${isoEnd})][(0.0)][(${latMin}):(${latMax})][(${lonMin}):(${lonMax})]`;
      const url = `${NOAA_WW3_ERDDAP_URL}?Thgt${sliceExpr},Tper${sliceExpr},Tdir${sliceExpr}`;
      return fetchJsonWithTimeout<unknown>(url, {
        provider: "NOAA_WW3",
        timeoutMs: 5500,
        retries: 0,
        redirectPolicy: "error",
        maxBytes: 256 * 1024,
        fetchImpl,
      });
    }),
  );

  const mergedRows: unknown[] = [];
  for (const res of sliceResponses) {
    if (
      res.status !== "ok" ||
      !isPlainObject(res.data) ||
      !isPlainObject(res.data.table) ||
      !Array.isArray(res.data.table.rows) ||
      res.data.table.rows.length === 0
    ) {
      throw new UpstreamError("NOAA_WW3", "NOAA_WW3_BAD_SCHEMA", "NOAA WW3 ERDDAP invalid response");
    }
    for (const row of res.data.table.rows) {
      mergedRows.push(row);
    }
  }

  interface CellAgg {
    cellLat: number;
    cellLon360: number;
    firstTime: string;
    firstWave: number;
    maxWave: number;
    firstPer: number | null;
    firstDir: number | null;
  }

  const cells = new Map<string, CellAgg>();
  for (const row of mergedRows) {
    if (!Array.isArray(row) || row.length < 7) continue;
    const cellLat = toFiniteNumber(row[2]);
    const cellLon = toFiniteNumber(row[3]);
    const hgt = toFiniteNumber(row[4]);
    if (cellLat === null || cellLon === null || hgt === null || hgt < 0) continue;

    const cellKey = `${cellLat}:${cellLon}`;
    const existing = cells.get(cellKey);
    if (!existing) {
      cells.set(cellKey, {
        cellLat,
        cellLon360: ((cellLon % 360) + 360) % 360,
        firstTime: typeof row[0] === "string" ? row[0] : isoStart,
        firstWave: hgt,
        maxWave: hgt,
        firstPer: toFiniteNumber(row[5]),
        firstDir: toFiniteNumber(row[6]),
      });
    } else if (hgt > existing.maxWave) {
      existing.maxWave = hgt;
    }
  }

  // Land-masked grid cells across the entire 3x3 neighborhood -> true inland coordinates
  if (cells.size === 0) {
    return { status: "inland_not_marine" };
  }

  const cosLat = Math.cos((lat * Math.PI) / 180);
  let bestCell: CellAgg | null = null;
  let bestDistSq = Number.POSITIVE_INFINITY;
  for (const cell of cells.values()) {
    const dLat = cell.cellLat - lat;
    let dLon = Math.abs(cell.cellLon360 - lon360);
    if (dLon > 180) dLon = 360 - dLon;
    const distSq = dLat * dLat + (dLon * cosLat) * (dLon * cosLat);
    if (distSq < bestDistSq) {
      bestDistSq = distSq;
      bestCell = cell;
    }
  }

  if (!bestCell) {
    return { status: "inland_not_marine" };
  }

  return {
    status: "ok",
    data: {
      timeIso: bestCell.firstTime,
      waveHeightM: bestCell.firstWave,
      maxWaveHeight24hM: Math.max(bestCell.firstWave, bestCell.maxWave),
      swellPeriodSec: bestCell.firstPer,
      waveDirDeg: bestCell.firstDir,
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
    key: `met:marine:v3:${lat4}:${lon4}`,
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
          timeoutMs: 3500,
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
          timeoutMs: 3500,
          redirectPolicy: "error",
          maxBytes: 384 * 1024,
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
        // MET Norway Oceanforecast returns HTTP 200 with valid GeoJSON & empty timeseries: [] for land cells inside its box
        if (
          isPlainObject(oceanSettled.data) &&
          isPlainObject(oceanSettled.data.properties) &&
          Array.isArray(oceanSettled.data.properties.timeseries) &&
          oceanSettled.data.properties.timeseries.length === 0
        ) {
          return { status: "inland_not_marine" };
        }
        const oceanParsed = selectCurrentAnd24hSteps(oceanSettled.data, nowMs);
        if (!oceanParsed) {
          throw new UpstreamError(
            "MET_NORWAY_OCEAN",
            "MET_NORWAY_OCEAN_BAD_SCHEMA",
            "MET Norway Oceanforecast returned malformed timeseries",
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
        retries: 0,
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
      if (!Number.isFinite(Date.parse(isoUtc))) return null;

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

const MAX_NDBC_ROW_SPREAD_MS = 60 * 60_000;

function parseNdbcRowTimestamp(cols: readonly string[]): { iso: string; ms: number } | null {
  const yr = cols[0];
  const mo = cols[1];
  const dy = cols[2];
  const hr = cols[3];
  const mn = cols[4];
  if (
    !yr ||
    !mo ||
    !dy ||
    !hr ||
    !mn ||
    !/^\d{4}$/.test(yr) ||
    !/^\d{2}$/.test(mo) ||
    !/^\d{2}$/.test(dy) ||
    !/^\d{2}$/.test(hr) ||
    !/^\d{2}$/.test(mn)
  ) {
    return null;
  }
  const iso = `${yr}-${mo}-${dy}T${hr}:${mn}:00Z`;
  const ms = Date.parse(iso);
  if (!Number.isFinite(ms)) return null;
  return { iso, ms };
}

/**
 * Parses NOAA NDBC realtime2 `.txt` standard meteorological table, merging staggered
 * 30-min wave spectra (`WVHT`/`DPD`) with 10-min wind observations only within a 60-minute window.
 */
export function parseNdbcRealtimeText(buoyId: string, rawText: string): NoaaBuoyTelemetry | null {
  const lines = rawText
    .split(/\r?\n/)
    .map((l) => l.trim())
    .filter((l) => l.length > 0 && !l.startsWith("#"));
  if (lines.length === 0) return null;

  const sample = lines.slice(0, 12);
  let observedAtUtc: string | null = null;
  let newestRowMs: number | null = null;
  let waveHeightM: number | null = null;
  let dominantWavePeriodSec: number | null = null;
  let windSpeedMs: number | null = null;
  let windGustMs: number | null = null;
  let pressureHpa: number | null = null;
  let waterTempC: number | null = null;

  for (const line of sample) {
    const cols = line.split(/\s+/);
    if (cols.length < 15) continue;
    const rowTime = parseNdbcRowTimestamp(cols);
    if (!rowTime) continue;

    if (newestRowMs === null) {
      newestRowMs = rowTime.ms;
      observedAtUtc = rowTime.iso;
    } else {
      const deltaMs = newestRowMs - rowTime.ms;
      if (deltaMs < 0 || deltaMs > MAX_NDBC_ROW_SPREAD_MS) {
        continue;
      }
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
        retries: 0,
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
