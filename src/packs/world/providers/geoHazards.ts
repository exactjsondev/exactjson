import {
  BoundedTtlCache,
  TTL_MS,
  isolateCache,
  referenceCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { roundTo, toFiniteNumber } from "../../../lib/numbers";
import { haversineKm } from "../geoMath";

const NEGATIVE_CENSUS_CACHE_MAX_ENTRIES = 256;
const NEGATIVE_CENSUS_TTL_MS = 10 * 60_000;
const USGS_RADIUS_BUCKETS_KM = [25, 50, 100, 150, 200, 300, 400, 500] as const;

const defaultCensusNegativeCache = new BoundedTtlCache(NEGATIVE_CENSUS_CACHE_MAX_ENTRIES);
const scopedCensusNegativeCaches = new WeakMap<BoundedTtlCache, BoundedTtlCache>();

function resolveCensusNegativeCache(
  primaryCache: BoundedTtlCache,
  explicitNegativeCache?: BoundedTtlCache,
): BoundedTtlCache {
  if (explicitNegativeCache) return explicitNegativeCache;
  if (primaryCache === isolateCache) return defaultCensusNegativeCache;
  let scoped = scopedCensusNegativeCaches.get(primaryCache);
  if (!scoped) {
    scoped = new BoundedTtlCache(NEGATIVE_CENSUS_CACHE_MAX_ENTRIES);
    scopedCensusNegativeCaches.set(primaryCache, scoped);
  }
  return scoped;
}

export function clearGeoHazardsNegativeCache(): void {
  defaultCensusNegativeCache.clear();
}

function normalizeZero(value: number): number {
  return value === 0 ? 0 : value;
}

function formatCoord(value: number, decimals: number): string {
  return normalizeZero(roundTo(value, decimals)).toFixed(decimals);
}

function bucketUsgsRadiusKm(radiusKm: number): number {
  for (const bucket of USGS_RADIUS_BUCKETS_KM) {
    if (radiusKm <= bucket) return bucket;
  }
  return 500;
}

export interface CensusGeocodeMatch {
  lat: number;
  lon: number;
  matchedAddress: string;
  zip: string | null;
  state: string | null;
}

export interface UsgsQuakeSummary {
  countM25Plus: number;
  countM45Plus: number;
  maxMagnitude: number | null;
  strongest: {
    magnitude: number;
    place: string | null;
    timeUtc: string | null;
    depthKm: number | null;
    lat: number;
    lon: number;
  } | null;
}

export interface SlimEonetEvent {
  id: string;
  title: string;
  category: string;
  dateUtc: string | null;
  lat: number;
  lon: number;
}

export interface EpaTriSummary {
  zip: string;
  totalCount: number;
  activeCount: number;
  sampleFacilities: Array<{
    triId: string;
    name: string;
    city: string | null;
    state: string | null;
    active: boolean;
  }>;
}

export async function fetchCensusGeocode(
  address: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
  negativeCache?: BoundedTtlCache,
): Promise<
  | { status: "not_found"; cacheHit: boolean }
  | { status: "ok"; data: CensusGeocodeMatch; cacheHit: boolean }
> {
  const normKey = address.trim().toLowerCase().replace(/\s+/g, " ");
  const key = `world:census:geo:${normKey}`;
  const negCache = resolveCensusNegativeCache(cache, negativeCache);
  if (!cache.get(key).hit && negCache.get<true>(key).hit) {
    return { status: "not_found", cacheHit: true };
  }

  const { value, cacheHit } = await withTwoTierCache<
    { status: "not_found" } | { status: "ok"; data: CensusGeocodeMatch }
  >({
    key,
    ttlMs: TTL_MS.GEO_CENSUS_GEOCODE,
    cache,
    waitUntil,
    shouldCache: (v) => v.status === "ok",
    fetcher: async () => {
      const url =
        `https://geocoding.geo.census.gov/geocoder/locations/onelineaddress` +
        `?address=${encodeURIComponent(address)}&benchmark=Public_AR_Current&format=json`;
      const res = await fetchJsonWithTimeout<{
        result?: { addressMatches?: Array<Record<string, unknown>> };
      }>(url, {
        provider: "US_CENSUS",
        timeoutMs: 4500,
        retries: 0,
        redirectPolicy: "error",
        fetchImpl,
      });

      if (res.status !== "ok" || !res.data?.result || !Array.isArray(res.data.result.addressMatches)) {
        throw new UpstreamError("US_CENSUS", "CENSUS_BAD_SCHEMA", "Invalid US Census geocoder payload");
      }

      const first = res.data.result.addressMatches[0];
      if (!first) {
        return { status: "not_found" };
      }

      const coords =
        first.coordinates && typeof first.coordinates === "object"
          ? (first.coordinates as { x?: unknown; y?: unknown })
          : null;
      const lon = toFiniteNumber(coords?.x);
      const lat = toFiniteNumber(coords?.y);
      if (lat === null || lon === null || lat < -90 || lat > 90 || lon < -180 || lon > 180) {
        throw new UpstreamError("US_CENSUS", "CENSUS_BAD_COORDS", "Missing coordinates in US Census match");
      }

      const comps =
        first.addressComponents && typeof first.addressComponents === "object"
          ? (first.addressComponents as { zip?: unknown; state?: unknown })
          : null;
      const rawZip = typeof comps?.zip === "string" ? comps.zip.trim() : "";
      const zip = /^\d{5}$/.test(rawZip) ? rawZip : null;
      const state = typeof comps?.state === "string" && comps.state.trim() ? comps.state.trim() : null;

      return {
        status: "ok",
        data: {
          lat: normalizeZero(Math.round(lat * 100_000) / 100_000),
          lon: normalizeZero(Math.round(lon * 100_000) / 100_000),
          matchedAddress:
            typeof first.matchedAddress === "string" ? first.matchedAddress : address.trim(),
          zip,
          state,
        },
      };
    },
  });

  if (value.status === "not_found") {
    negCache.set(key, true, NEGATIVE_CENSUS_TTL_MS);
    return { status: "not_found", cacheHit };
  }
  negCache.delete(key);
  return { status: "ok", data: value.data, cacheHit };
}

interface SlimUsgsQuake {
  mag: number;
  place: string | null;
  timeUtc: string | null;
  depthKm: number | null;
  lat: number | null;
  lon: number | null;
}

export async function fetchUsgsQuakes(
  lat: number,
  lon: number,
  radiusKm: number,
  nowMs: number,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ data: UsgsQuakeSummary; cacheHit: boolean }> {
  const latKey = formatCoord(lat, 2);
  const lonKey = formatCoord(lon, 2);
  const bucketRadiusKm = bucketUsgsRadiusKm(radiusKm);
  const startDate = new Date(nowMs - 30 * 86_400_000).toISOString().slice(0, 10);

  const { value: quakes, cacheHit } = await withTwoTierCache<SlimUsgsQuake[]>({
    key: `world:usgs:v2:${latKey}:${lonKey}:${bucketRadiusKm}:${startDate}`,
    ttlMs: TTL_MS.GEO_USGS_QUAKE,
    cache,
    waitUntil,
    fetcher: async () => {
      const url =
        `https://earthquake.usgs.gov/fdsnws/event/1/query?format=geojson` +
        `&latitude=${latKey}&longitude=${lonKey}&maxradiuskm=${bucketRadiusKm}` +
        `&starttime=${startDate}&minmagnitude=2.5&orderby=magnitude&limit=250`;

      const res = await fetchJsonWithTimeout<{
        features?: Array<{
          properties?: { mag?: unknown; place?: unknown; time?: unknown };
          geometry?: { coordinates?: unknown[] };
        }>;
      }>(url, {
        provider: "USGS",
        timeoutMs: 4500,
        redirectPolicy: "error",
        fetchImpl,
      });

      if (res.status !== "ok" || !res.data || !Array.isArray(res.data.features)) {
        throw new UpstreamError("USGS", "USGS_BAD_SCHEMA", "Invalid USGS GeoJSON payload");
      }

      const parsedQuakes: SlimUsgsQuake[] = [];
      for (const feat of res.data.features) {
        const mag = toFiniteNumber(feat?.properties?.mag);
        if (mag === null) continue;

        const coords = Array.isArray(feat?.geometry?.coordinates) ? feat.geometry.coordinates : [];
        const qLon = toFiniteNumber(coords[0]);
        const qLat = toFiniteNumber(coords[1]);
        const depthKm = toFiniteNumber(coords[2]);
        const timeMs = toFiniteNumber(feat?.properties?.time);
        const safeTimeUtc =
          timeMs !== null && Math.abs(timeMs) <= 8.64e15
            ? new Date(timeMs).toISOString()
            : null;

        parsedQuakes.push({
          mag,
          place: typeof feat?.properties?.place === "string" ? feat.properties.place : null,
          timeUtc: safeTimeUtc,
          depthKm: depthKm !== null ? Math.round(depthKm * 10) / 10 : null,
          lat: qLat,
          lon: qLon,
        });
      }

      return parsedQuakes;
    },
  });

  const centerLat = Number(latKey);
  const centerLon = Number(lonKey);
  const shouldFilterRadius = radiusKm < bucketRadiusKm;

  let countM25Plus = 0;
  let countM45Plus = 0;
  let maxMagnitude: number | null = null;
  let strongest: UsgsQuakeSummary["strongest"] = null;

  for (const q of quakes) {
    if (
      shouldFilterRadius &&
      q.lat !== null &&
      q.lon !== null &&
      haversineKm(centerLat, centerLon, q.lat, q.lon) > radiusKm
    ) {
      continue;
    }

    if (q.mag >= 2.5) countM25Plus += 1;
    if (q.mag >= 4.5) countM45Plus += 1;

    if (maxMagnitude === null || q.mag > maxMagnitude) {
      maxMagnitude = Math.round(q.mag * 100) / 100;
      if (q.lat !== null && q.lon !== null) {
        strongest = {
          magnitude: Math.round(q.mag * 100) / 100,
          place: q.place,
          timeUtc: q.timeUtc,
          depthKm: q.depthKm,
          lat: q.lat,
          lon: q.lon,
        };
      }
    }
  }

  return {
    data: {
      countM25Plus,
      countM45Plus,
      maxMagnitude,
      strongest,
    },
    cacheHit,
  };
}

function extractEonetCoords(geom: Record<string, unknown>): { lat: number; lon: number } | null {
  const gType = typeof geom.type === "string" ? geom.type : "";
  const coords = geom.coordinates;
  if (gType === "Point" && Array.isArray(coords)) {
    const lon = toFiniteNumber(coords[0]);
    const lat = toFiniteNumber(coords[1]);
    if (lat !== null && lon !== null && lat >= -90 && lat <= 90 && lon >= -180 && lon <= 180) {
      return { lat, lon };
    }
  } else if (gType === "Polygon" && Array.isArray(coords) && Array.isArray(coords[0])) {
    const ring = coords[0] as unknown[];
    let latSum = 0;
    let lonSum = 0;
    let count = 0;
    for (const pt of ring) {
      if (Array.isArray(pt)) {
        const lo = toFiniteNumber(pt[0]);
        const la = toFiniteNumber(pt[1]);
        if (la !== null && lo !== null && la >= -90 && la <= 90 && lo >= -180 && lo <= 180) {
          latSum += la;
          lonSum += lo;
          count += 1;
        }
      }
    }
    if (count > 0) {
      return { lat: latSum / count, lon: lonSum / count };
    }
  }
  return null;
}

export async function fetchNasaEonetOpenEvents(
  cache: BoundedTtlCache = referenceCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ events: SlimEonetEvent[]; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<SlimEonetEvent[]>({
    key: "world:eonet:open:v1",
    ttlMs: TTL_MS.GEO_NASA_EONET,
    cache,
    waitUntil,
    fetcher: async () => {
      const res = await fetchJsonWithTimeout<{ events?: Array<Record<string, unknown>> }>(
        "https://eonet.gsfc.nasa.gov/api/v3/events?status=open&limit=100",
        {
          provider: "NASA_EONET",
          timeoutMs: 4500,
          fetchImpl,
        }
      );
      if (res.status !== "ok" || !res.data || !Array.isArray(res.data.events)) {
        throw new UpstreamError("NASA_EONET", "EONET_BAD_SCHEMA", "Invalid NASA EONET payload");
      }

      const slimmed: SlimEonetEvent[] = [];
      for (const ev of res.data.events) {
        if (!ev || typeof ev !== "object") continue;
        const geomArr = Array.isArray(ev.geometry)
          ? (ev.geometry as Array<Record<string, unknown>>)
          : [];
        if (geomArr.length === 0) continue;
        const latestGeom = geomArr[geomArr.length - 1]!;
        const pt = extractEonetCoords(latestGeom);
        if (!pt) continue;

        const cats = Array.isArray(ev.categories)
          ? (ev.categories as Array<{ id?: unknown; title?: unknown }>)
          : [];
        const category =
          typeof cats[0]?.id === "string"
            ? cats[0].id
            : typeof cats[0]?.title === "string"
              ? cats[0].title
              : "natural_event";

        slimmed.push({
          id: typeof ev.id === "string" ? ev.id : "EONET",
          title: typeof ev.title === "string" ? ev.title.slice(0, 160) : "Natural Event",
          category,
          dateUtc: typeof latestGeom.date === "string" ? latestGeom.date : null,
          lat: normalizeZero(Math.round(pt.lat * 10_000) / 10_000),
          lon: normalizeZero(Math.round(pt.lon * 10_000) / 10_000),
        });
      }
      if (res.data.events.length > 0 && slimmed.length === 0) {
        throw new UpstreamError(
          "NASA_EONET",
          "EONET_BAD_SCHEMA",
          "NASA EONET returned events but zero valid records parsed",
        );
      }
      return slimmed;
    },
  });

  return { events: value, cacheHit };
}

export async function fetchEpaTriByZip(
  zip: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ data: EpaTriSummary; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<EpaTriSummary>({
    key: `world:epatri:zip:${zip}`,
    ttlMs: TTL_MS.GEO_EPA_TRI,
    cache,
    waitUntil,
    fetcher: async () => {
      const res = await fetchJsonWithTimeout<unknown[]>(
        `https://data.epa.gov/efservice/tri_facility/zip_code/${encodeURIComponent(zip)}/rows/0:99/JSON`,
        {
          provider: "EPA_TRI",
          timeoutMs: 4500,
          redirectPolicy: "error",
          empty204Value: [],
          fetchImpl,
        }
      );
      if (res.status !== "ok" || !Array.isArray(res.data)) {
        throw new UpstreamError("EPA_TRI", "EPA_TRI_BAD_SCHEMA", "Invalid US EPA TRI payload");
      }

      let activeCount = 0;
      const sampleFacilities: EpaTriSummary["sampleFacilities"] = [];
      for (const raw of res.data) {
        if (!raw || typeof raw !== "object") continue;
        const row = raw as Record<string, unknown>;
        const closedVal = String(row.fac_closed_ind ?? row.FAC_CLOSED_IND ?? "0").trim();
        const active = closedVal !== "1" && closedVal.toUpperCase() !== "Y";
        if (active) activeCount += 1;

        const nameRaw = row.facility_name ?? row.FACILITY_NAME;
        const idRaw = row.tri_facility_id ?? row.TRI_FACILITY_ID;
        const cityRaw = row.city_name ?? row.CITY_NAME;
        const stateRaw = row.state_abbr ?? row.STATE_ABBR;

        if (sampleFacilities.length < 5 && typeof nameRaw === "string" && nameRaw.trim()) {
          sampleFacilities.push({
            triId: typeof idRaw === "string" ? idRaw : "TRI",
            name: nameRaw.trim().slice(0, 120),
            city: typeof cityRaw === "string" ? cityRaw.trim() : null,
            state: typeof stateRaw === "string" ? stateRaw.trim() : null,
            active,
          });
        }
      }

      return {
        zip,
        totalCount: res.data.length,
        activeCount,
        sampleFacilities,
      };
    },
  });

  return { data: value, cacheHit };
}
