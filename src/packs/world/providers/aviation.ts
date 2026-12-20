import {
  BoundedTtlCache,
  TTL_MS,
  isolateCache,
  referenceCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout, fetchTextWithTimeout } from "../../../lib/http";
import { toFiniteNumber } from "../../../lib/numbers";

const NEGATIVE_AVIATION_CACHE_MAX_ENTRIES = 256;
const NEGATIVE_AVIATION_TTL_MS = 5 * 60_000;
const defaultAviationNegativeCache = new BoundedTtlCache(NEGATIVE_AVIATION_CACHE_MAX_ENTRIES);
const scopedAviationNegativeCaches = new WeakMap<BoundedTtlCache, BoundedTtlCache>();

function resolveAviationNegativeCache(
  primaryCache: BoundedTtlCache,
  explicitNegativeCache?: BoundedTtlCache,
): BoundedTtlCache {
  if (explicitNegativeCache) return explicitNegativeCache;
  if (primaryCache === isolateCache) return defaultAviationNegativeCache;
  let scoped = scopedAviationNegativeCaches.get(primaryCache);
  if (!scoped) {
    scoped = new BoundedTtlCache(NEGATIVE_AVIATION_CACHE_MAX_ENTRIES);
    scopedAviationNegativeCaches.set(primaryCache, scoped);
  }
  return scoped;
}

export function clearAviationNegativeCache(): void {
  defaultAviationNegativeCache.clear();
}

export type FlightCategory = "VFR" | "MVFR" | "IFR" | "LIFR" | "UNKNOWN";
export type TafChangeIndicator = "FM" | "BECMG" | "TEMPO" | "PROB" | null;

export interface SlimTafForecastPeriod {
  timeFromMs: number;
  timeToMs: number;
  fcstChange: TafChangeIndicator;
  probability: number | null;
  windSpeedKt: number | null;
  windGustKt: number | null;
  visibilitySm: number | null;
  ceilingFtAgl: number | null;
  wxString: string | null;
  wshearHgt: number | null;
  wshearDirDeg: number | null;
  wshearSpdKt: number | null;
}

export interface SlimTafObservation {
  rawTaf: string | null;
  fcsts: SlimTafForecastPeriod[];
}

export interface SlimMetarObservation {
  icaoId: string;
  stationName: string | null;
  lat: number | null;
  lon: number | null;
  observedAt: string | null;
  tempC: number | null;
  dewpointC: number | null;
  windDirDeg: number | null;
  windSpeedKt: number | null;
  windGustKt: number | null;
  visibilitySm: number | null;
  ceilingFtAgl: number | null;
  altimeterHpa: number | null;
  wxString: string | null;
  rawMetar: string | null;
  reportedFlightCategory: FlightCategory | null;
}

export interface SlimSigmet {
  firId: string;
  hazard: string;
  qualifier: string | null;
  baseFt: number | null;
  topFt: number | null;
  centroidLat: number;
  centroidLon: number;
}

export interface FaaAirportDisruption {
  category: "AIRPORT_CLOSURE" | "GROUND_STOP" | "GROUND_DELAY_PROGRAM" | "ARRIVAL_DEPARTURE_DELAY";
  reason: string | null;
  avgDelay: string | null;
  maxDelay: string | null;
  endOrReopen: string | null;
}

const VALID_FLT_CATS = new Set(["VFR", "MVFR", "IFR", "LIFR"]);
const CEILING_COVERS = new Set(["BKN", "OVC", "VV", "OVX"]);
const VALID_TAF_CHANGES = new Set(["FM", "BECMG", "TEMPO", "PROB"]);

function extractCeilingFtAgl(clouds: unknown, vertVis: unknown): number | null {
  let ceilingFtAgl: number | null = null;
  if (Array.isArray(clouds)) {
    for (const cl of clouds as Array<{ cover?: unknown; base?: unknown }>) {
      const cover = typeof cl?.cover === "string" ? cl.cover.toUpperCase() : "";
      const base = toFiniteNumber(cl?.base);
      if (CEILING_COVERS.has(cover) && base !== null && base >= 0) {
        if (ceilingFtAgl === null || base < ceilingFtAgl) {
          ceilingFtAgl = Math.round(base);
        }
      }
    }
  }
  const vv = toFiniteNumber(vertVis);
  if (vv !== null && vv >= 0) {
    if (ceilingFtAgl === null || vv < ceilingFtAgl) {
      ceilingFtAgl = Math.round(vv);
    }
  }
  return ceilingFtAgl;
}

function parseTafEpochMs(raw: unknown): number | null {
  if (typeof raw === "string") {
    const trimmed = raw.trim();
    if (/^\d{4}-\d{2}-\d{2}/.test(trimmed)) {
      const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
        ? `${trimmed.replace(" ", "T")}Z`
        : trimmed;
      const ms = Date.parse(normalized);
      return Number.isFinite(ms) ? ms : null;
    }
  }
  const num = toFiniteNumber(raw);
  if (num === null || num <= 0) return null;
  return num >= 1e12 ? Math.round(num) : Math.round(num * 1000);
}

function parseTafFcstChange(raw: unknown): TafChangeIndicator {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  return VALID_TAF_CHANGES.has(upper) ? (upper as TafChangeIndicator) : null;
}

export function parseVisibilityStatuteMiles(raw: unknown): number | null {
  if (typeof raw === "number" && Number.isFinite(raw) && raw >= 0) {
    return Math.round(raw * 100) / 100;
  }
  if (typeof raw !== "string") return null;
  const cleaned = raw
    .trim()
    .replace(/^[MP<>]\s*/i, "")
    .replace(/\+$/, "")
    .replace(/SM$/i, "")
    .trim();
  if (!cleaned) return null;

  // Mixed fraction e.g. "1 1/2"
  const mixed = /^(\d+)\s+(\d+)\/(\d+)$/.exec(cleaned);
  if (mixed) {
    const whole = Number.parseInt(mixed[1]!, 10);
    const num = Number.parseInt(mixed[2]!, 10);
    const den = Number.parseInt(mixed[3]!, 10);
    if (den > 0) return Math.round((whole + num / den) * 100) / 100;
  }

  // Simple fraction e.g. "1/2" or "3/4"
  const frac = /^(\d+)\/(\d+)$/.exec(cleaned);
  if (frac) {
    const num = Number.parseInt(frac[1]!, 10);
    const den = Number.parseInt(frac[2]!, 10);
    if (den > 0) return Math.round((num / den) * 100) / 100;
  }

  const dec = Number(cleaned);
  if (Number.isFinite(dec) && dec >= 0) {
    return Math.round(dec * 100) / 100;
  }
  return null;
}

export function deriveFlightCategory(
  reported: FlightCategory | null,
  ceilingFt: number | null,
  visibSm: number | null
): FlightCategory {
  if (reported && reported !== "UNKNOWN") {
    return reported;
  }
  if (ceilingFt === null && visibSm === null) {
    return "UNKNOWN";
  }
  if ((ceilingFt !== null && ceilingFt < 500) || (visibSm !== null && visibSm < 1)) {
    return "LIFR";
  }
  if ((ceilingFt !== null && ceilingFt < 1000) || (visibSm !== null && visibSm < 3)) {
    return "IFR";
  }
  if ((ceilingFt !== null && ceilingFt <= 3000) || (visibSm !== null && visibSm <= 5)) {
    return "MVFR";
  }
  return "VFR";
}

export async function fetchAirportMetar(
  icao: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
  negativeCache?: BoundedTtlCache,
): Promise<{ metar: SlimMetarObservation | null; cacheHit: boolean }> {
  const key = `world:awc:metar:${icao}`;
  const negCache = resolveAviationNegativeCache(cache, negativeCache);
  if (!cache.get(key).hit && negCache.get<true>(key).hit) {
    return { metar: null, cacheHit: true };
  }

  const { value, cacheHit } = await withTwoTierCache<SlimMetarObservation | null>({
    key,
    ttlMs: TTL_MS.AVIATION_METAR,
    cache,
    waitUntil,
    shouldCache: (v) => v !== null,
    fetcher: async () => {
      const res = await fetchJsonWithTimeout<unknown[]>(
        `https://aviationweather.gov/api/data/metar?ids=${encodeURIComponent(icao)}&format=json`,
        {
          provider: "AWC",
          timeoutMs: 5000,
          empty204Value: [],
          fetchImpl,
        }
      );
      if (res.status !== "ok" || !Array.isArray(res.data)) {
        throw new UpstreamError("AWC", "AWC_METAR_BAD_SCHEMA", "Invalid NOAA AWC METAR payload");
      }
      if (res.data.length === 0) return null;

      const row = res.data[0] as Record<string, unknown>;
      if (!row || typeof row !== "object") {
        throw new UpstreamError("AWC", "AWC_METAR_BAD_SCHEMA", "Invalid NOAA AWC METAR row");
      }

      const ceilingFtAgl = extractCeilingFtAgl(row.clouds, row.vertVis);

      const fltCatRaw = typeof row.fltCat === "string" ? row.fltCat.trim().toUpperCase() : "";
      const reportedFlightCategory: FlightCategory | null = VALID_FLT_CATS.has(fltCatRaw)
        ? (fltCatRaw as FlightCategory)
        : null;

      const lat = toFiniteNumber(row.lat);
      const lon = toFiniteNumber(row.lon);

      return {
        icaoId: typeof row.icaoId === "string" ? row.icaoId.toUpperCase() : icao,
        stationName: typeof row.name === "string" && row.name.trim() ? row.name.trim() : null,
        lat: lat !== null && lat >= -90 && lat <= 90 ? lat : null,
        lon: lon !== null && lon >= -180 && lon <= 180 ? lon : null,
        observedAt:
          typeof row.reportTime === "string"
            ? row.reportTime
            : typeof row.receiptTime === "string"
              ? row.receiptTime
              : null,
        tempC: toFiniteNumber(row.temp),
        dewpointC: toFiniteNumber(row.dewp),
        windDirDeg: toFiniteNumber(row.wdir),
        windSpeedKt: toFiniteNumber(row.wspd),
        windGustKt: toFiniteNumber(row.wgst),
        visibilitySm: parseVisibilityStatuteMiles(row.visib),
        ceilingFtAgl,
        altimeterHpa: toFiniteNumber(row.altim),
        wxString: typeof row.wxString === "string" && row.wxString.trim() ? row.wxString.trim() : null,
        rawMetar: typeof row.rawOb === "string" && row.rawOb.trim() ? row.rawOb.trim() : null,
        reportedFlightCategory,
      };
    },
  });

  if (value === null) {
    negCache.set(key, true, NEGATIVE_AVIATION_TTL_MS);
  } else {
    negCache.delete(key);
  }

  return { metar: value, cacheHit };
}

export async function fetchAirportTaf(
  icao: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
  negativeCache?: BoundedTtlCache,
): Promise<{ taf: SlimTafObservation | null; rawTaf: string | null; cacheHit: boolean }> {
  const key = `world:awc:taf:v2:${icao}`;
  const negCache = resolveAviationNegativeCache(cache, negativeCache);
  if (!cache.get(key).hit && negCache.get<true>(key).hit) {
    return { taf: null, rawTaf: null, cacheHit: true };
  }

  const { value, cacheHit } = await withTwoTierCache<SlimTafObservation | null>({
    key,
    ttlMs: TTL_MS.AVIATION_TAF,
    cache,
    waitUntil,
    shouldCache: (v) => v !== null,
    fetcher: async () => {
      const res = await fetchJsonWithTimeout<unknown[]>(
        `https://aviationweather.gov/api/data/taf?ids=${encodeURIComponent(icao)}&format=json`,
        {
          provider: "AWC",
          timeoutMs: 6000,
          empty204Value: [],
          fetchImpl,
        }
      );
      if (res.status !== "ok" || !Array.isArray(res.data)) {
        throw new UpstreamError("AWC", "AWC_TAF_BAD_SCHEMA", "Invalid NOAA AWC TAF payload");
      }
      if (res.data.length === 0) return null;
      const row = res.data[0] as Record<string, unknown>;
      if (!row || typeof row !== "object") {
        throw new UpstreamError("AWC", "AWC_TAF_BAD_SCHEMA", "Invalid NOAA AWC TAF row");
      }

      const rawTaf =
        typeof row.rawTAF === "string" && row.rawTAF.trim()
          ? row.rawTAF.trim().slice(0, 600)
          : null;

      const fcsts: SlimTafForecastPeriod[] = [];
      if (Array.isArray(row.fcsts)) {
        for (const item of row.fcsts) {
          if (!item || typeof item !== "object") continue;
          const rec = item as Record<string, unknown>;
          const timeFromMs = parseTafEpochMs(rec.timeFrom);
          const timeToMs = parseTafEpochMs(rec.timeTo);
          if (timeFromMs === null || timeToMs === null || timeToMs <= timeFromMs) continue;

          const prob = toFiniteNumber(rec.probability);
          const wspd = toFiniteNumber(rec.wspd);
          const wgst = toFiniteNumber(rec.wgst);
          const wshearHgt = toFiniteNumber(rec.wshearHgt);
          const wshearDirDeg = toFiniteNumber(rec.wshearDir);
          const wshearSpdKt = toFiniteNumber(rec.wshearSpd);

          fcsts.push({
            timeFromMs,
            timeToMs,
            fcstChange: parseTafFcstChange(rec.fcstChange),
            probability: prob !== null && prob >= 0 && prob <= 100 ? prob : null,
            windSpeedKt: wspd !== null && wspd >= 0 ? wspd : null,
            windGustKt: wgst !== null && wgst >= 0 ? wgst : null,
            visibilitySm: parseVisibilityStatuteMiles(rec.visib),
            ceilingFtAgl: extractCeilingFtAgl(rec.clouds, rec.vertVis),
            wxString:
              typeof rec.wxString === "string" && rec.wxString.trim()
                ? rec.wxString.trim()
                : null,
            wshearHgt: wshearHgt !== null && wshearHgt >= 0 ? wshearHgt : null,
            wshearDirDeg:
              wshearDirDeg !== null && wshearDirDeg >= 0 && wshearDirDeg <= 360
                ? wshearDirDeg
                : null,
            wshearSpdKt: wshearSpdKt !== null && wshearSpdKt >= 0 ? wshearSpdKt : null,
          });
          if (fcsts.length >= 64) break;
        }
      }

      if (rawTaf === null && fcsts.length === 0) return null;
      return { rawTaf, fcsts };
    },
  });

  if (value === null) {
    negCache.set(key, true, NEGATIVE_AVIATION_TTL_MS);
  } else {
    negCache.delete(key);
  }

  return { taf: value, rawTaf: value?.rawTaf ?? null, cacheHit };
}

export async function fetchActiveSigmets(
  cache: BoundedTtlCache = referenceCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ sigmets: SlimSigmet[]; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<SlimSigmet[]>({
    key: "world:awc:isigmet:v1",
    ttlMs: TTL_MS.AVIATION_SIGMET,
    cache,
    waitUntil,
    fetcher: async () => {
      const res = await fetchJsonWithTimeout<unknown[]>(
        "https://aviationweather.gov/api/data/isigmet?format=json",
        {
          provider: "AWC",
          timeoutMs: 5000,
          empty204Value: [],
          fetchImpl,
        }
      );
      if (res.status !== "ok" || !Array.isArray(res.data)) {
        throw new UpstreamError("AWC", "AWC_SIGMET_BAD_SCHEMA", "Invalid NOAA AWC SIGMET payload");
      }

      const slimmed: SlimSigmet[] = [];
      for (const raw of res.data) {
        if (!raw || typeof raw !== "object") continue;
        const rec = raw as Record<string, unknown>;
        const coords = Array.isArray(rec.coords)
          ? (rec.coords as Array<{ lat?: unknown; lon?: unknown }>)
          : [];
        let latSum = 0;
        let lonSum = 0;
        let validPts = 0;
        for (const pt of coords) {
          const la = toFiniteNumber(pt?.lat);
          const lo = toFiniteNumber(pt?.lon);
          if (la !== null && lo !== null && la >= -90 && la <= 90 && lo >= -180 && lo <= 180) {
            latSum += la;
            lonSum += lo;
            validPts += 1;
          }
        }
        if (validPts === 0) continue;

        slimmed.push({
          firId: typeof rec.firId === "string" ? rec.firId : "UNKNOWN",
          hazard: typeof rec.hazard === "string" ? rec.hazard.toUpperCase() : "SIGMET",
          qualifier: typeof rec.qualifier === "string" && rec.qualifier.trim() ? rec.qualifier.trim() : null,
          baseFt: toFiniteNumber(rec.base),
          topFt: toFiniteNumber(rec.top),
          centroidLat: Math.round((latSum / validPts) * 1000) / 1000,
          centroidLon: Math.round((lonSum / validPts) * 1000) / 1000,
        });
        if (slimmed.length >= 250) break;
      }
      if (res.data.length > 0 && slimmed.length === 0) {
        throw new UpstreamError(
          "AWC",
          "AWC_SIGMET_BAD_SCHEMA",
          "NOAA AWC SIGMET feed returned items but zero valid records parsed",
        );
      }
      return slimmed;
    },
  });

  return { sigmets: value, cacheHit };
}

function extractXmlTag(block: string, tag: string): string | null {
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  const start = block.indexOf(open);
  if (start === -1) return null;
  const contentStart = start + open.length;
  const end = block.indexOf(close, contentStart);
  if (end === -1) return null;
  const val = block
    .slice(contentStart, end)
    .replace(/&lt;/g, "<")
    .replace(/&gt;/g, ">")
    .replace(/&amp;/g, "&")
    .replace(/\s+/g, " ")
    .trim();
  return val.length > 0 ? val : null;
}

function extractXmlBlocks(xml: string, tag: string): string[] {
  const blocks: string[] = [];
  const open = `<${tag}>`;
  const close = `</${tag}>`;
  let cursor = 0;
  while (cursor < xml.length) {
    const start = xml.indexOf(open, cursor);
    if (start === -1) break;
    const end = xml.indexOf(close, start + open.length);
    if (end === -1) break;
    blocks.push(xml.slice(start + open.length, end));
    cursor = end + close.length;
  }
  return blocks;
}

export function parseFaaNasXml(xml: string): Record<string, FaaAirportDisruption[]> {
  if (!xml.includes("<AIRPORT_STATUS_INFORMATION")) {
    throw new UpstreamError("FAA_NAS", "FAA_NAS_BAD_XML", "Invalid FAA NAS XML document");
  }

  const byAirport: Record<string, FaaAirportDisruption[]> = Object.create(null);

  function pushDisruption(code: string | null, item: FaaAirportDisruption): void {
    if (!code) return;
    const key = code.trim().toUpperCase();
    if (!/^[A-Z0-9]{3,4}$/.test(key)) return;
    if (!byAirport[key]) byAirport[key] = [];
    byAirport[key]!.push(item);
  }

  for (const delayBlock of extractXmlBlocks(xml, "Delay_type")) {
    const name = (extractXmlTag(delayBlock, "Name") ?? "").toLowerCase();

    if (name.includes("closure")) {
      for (const ap of extractXmlBlocks(delayBlock, "Airport")) {
        pushDisruption(extractXmlTag(ap, "ARPT"), {
          category: "AIRPORT_CLOSURE",
          reason: extractXmlTag(ap, "Reason")?.slice(0, 180) ?? null,
          avgDelay: null,
          maxDelay: null,
          endOrReopen: extractXmlTag(ap, "Reopen"),
        });
      }
    } else if (name.includes("ground stop")) {
      for (const gs of extractXmlBlocks(delayBlock, "Program")) {
        pushDisruption(extractXmlTag(gs, "ARPT"), {
          category: "GROUND_STOP",
          reason: extractXmlTag(gs, "Reason")?.slice(0, 180) ?? null,
          avgDelay: null,
          maxDelay: null,
          endOrReopen: extractXmlTag(gs, "End_Time"),
        });
      }
      for (const gsAp of extractXmlBlocks(delayBlock, "Airport")) {
        pushDisruption(extractXmlTag(gsAp, "ARPT"), {
          category: "GROUND_STOP",
          reason: extractXmlTag(gsAp, "Reason")?.slice(0, 180) ?? null,
          avgDelay: null,
          maxDelay: null,
          endOrReopen: extractXmlTag(gsAp, "End_Time"),
        });
      }
    } else if (name.includes("ground delay")) {
      for (const gd of extractXmlBlocks(delayBlock, "Ground_Delay")) {
        pushDisruption(extractXmlTag(gd, "ARPT"), {
          category: "GROUND_DELAY_PROGRAM",
          reason: extractXmlTag(gd, "Reason")?.slice(0, 180) ?? null,
          avgDelay: extractXmlTag(gd, "Avg") ?? extractXmlTag(gd, "Average_Delay"),
          maxDelay: extractXmlTag(gd, "Max") ?? extractXmlTag(gd, "Maximum_Delay"),
          endOrReopen: null,
        });
      }
    } else if (name.includes("arrival") || name.includes("departure")) {
      for (const ad of extractXmlBlocks(delayBlock, "Delay")) {
        pushDisruption(extractXmlTag(ad, "ARPT"), {
          category: "ARRIVAL_DEPARTURE_DELAY",
          reason: extractXmlTag(ad, "Reason")?.slice(0, 180) ?? null,
          avgDelay: extractXmlTag(ad, "Min") ?? extractXmlTag(ad, "Avg"),
          maxDelay: extractXmlTag(ad, "Max"),
          endOrReopen: null,
        });
      }
    }
  }

  return byAirport;
}

export async function fetchFaaNasMap(
  cache: BoundedTtlCache = referenceCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ map: Record<string, FaaAirportDisruption[]>; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<Record<string, FaaAirportDisruption[]>>({
    key: "world:faa:nas:v1",
    ttlMs: TTL_MS.AVIATION_FAA_NAS,
    cache,
    waitUntil,
    fetcher: async () => {
      // Strictly cap US FAA NAS XML to 3.5s per guardrail so slow cold responses fallback cleanly to METAR
      const res = await fetchTextWithTimeout(
        "https://nasstatus.faa.gov/api/airport-status-information",
        {
          provider: "FAA_NAS",
          timeoutMs: 3500,
          retries: 0,
          fetchImpl,
        }
      );
      if (res.status !== "ok") {
        throw new UpstreamError("FAA_NAS", "FAA_NAS_UNAVAILABLE", "FAA NAS XML unavailable");
      }
      return parseFaaNasXml(res.data);
    },
  });

  return { map: value, cacheHit };
}
