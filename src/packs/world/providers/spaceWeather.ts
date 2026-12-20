import {
  type BoundedTtlCache,
  TTL_MS,
  referenceCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { toFiniteNumber } from "../../../lib/numbers";

export interface SwpcSpaceWeatherBundle {
  rCurrent: number;
  sCurrent: number;
  gCurrent: number;
  gNext24hMax: number;
  rMinorProb24h: number | null;
  rMajorProb24h: number | null;
  sProb24h: number | null;
  kpCurrent: number;
  kpMaxNext24h: number;
  solarWindSpeedKms: number | null;
  imfBtNt: number | null;
  imfBzGsmNt: number | null;
  recentAlerts: Array<{
    productId: string;
    issuedAt: string;
    headline: string;
  }>;
}

export interface ThermosphereDragData {
  obsDate: string | null;
  f107ObsSfu: number;
  source: "noaa_swpc_10cm";
}

function clampScale(raw: unknown): number {
  const n = toFiniteNumber(raw);
  if (n === null) return 0;
  return Math.max(0, Math.min(5, Math.round(n)));
}

function unwrapSummaryRow(raw: unknown): Record<string, unknown> | null {
  if (Array.isArray(raw)) {
    const first = raw[0];
    return first && typeof first === "object" ? (first as Record<string, unknown>) : null;
  }
  return raw && typeof raw === "object" ? (raw as Record<string, unknown>) : null;
}

export async function fetchSwpcSpaceWeather(
  nowMs: number,
  cache: BoundedTtlCache = referenceCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: SwpcSpaceWeatherBundle; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<SwpcSpaceWeatherBundle>({
    key: "world:swpc:bundle:v1",
    ttlMs: TTL_MS.SPACE_SWPC,
    cache,
    waitUntil,
    fetcher: async () => {
      // Split into two compact waves (3 + 2) so total concurrency with 10cm-flux stays <= 4 under CF's 6-connection cap
      const [scalesRes, kpRes, alertsRes] = await Promise.all([
        fetchJsonWithTimeout<Record<string, unknown>>(
          "https://services.swpc.noaa.gov/products/noaa-scales.json",
          { provider: "NOAA_SWPC", timeoutMs: 3500, redirectPolicy: "error", fetchImpl },
        ),
        fetchJsonWithTimeout<unknown[]>(
          "https://services.swpc.noaa.gov/products/noaa-planetary-k-index-forecast.json",
          { provider: "NOAA_SWPC", timeoutMs: 3500, redirectPolicy: "error", fetchImpl },
        ),
        fetchJsonWithTimeout<unknown[]>(
          "https://services.swpc.noaa.gov/products/alerts.json",
          { provider: "NOAA_SWPC", timeoutMs: 3500, redirectPolicy: "error", fetchImpl },
        ),
      ]);
      const [speedRes, magRes] = await Promise.all([
        fetchJsonWithTimeout<unknown>(
          "https://services.swpc.noaa.gov/products/summary/solar-wind-speed.json",
          { provider: "NOAA_SWPC", timeoutMs: 3000, redirectPolicy: "error", fetchImpl },
        ),
        fetchJsonWithTimeout<unknown>(
          "https://services.swpc.noaa.gov/products/summary/solar-wind-mag-field.json",
          { provider: "NOAA_SWPC", timeoutMs: 3000, redirectPolicy: "error", fetchImpl },
        ),
      ]);

      if (
        scalesRes.status !== "ok" ||
        kpRes.status !== "ok" ||
        speedRes.status !== "ok" ||
        magRes.status !== "ok" ||
        alertsRes.status !== "ok" ||
        !scalesRes.data ||
        typeof scalesRes.data !== "object" ||
        Array.isArray(scalesRes.data) ||
        !Array.isArray(kpRes.data) ||
        !Array.isArray(alertsRes.data)
      ) {
        throw new UpstreamError("NOAA_SWPC", "SWPC_BAD_SCHEMA", "Invalid NOAA SWPC payload");
      }

      const curScales = scalesRes.data["0"] as Record<string, Record<string, unknown> | undefined> | undefined;
      const day1Scales = (scalesRes.data["1"] ?? {}) as Record<string, Record<string, unknown> | undefined>;

      const rawR = toFiniteNumber(curScales?.R?.Scale);
      const rawS = toFiniteNumber(curScales?.S?.Scale);
      const rawG = toFiniteNumber(curScales?.G?.Scale);
      if (rawR === null || rawS === null || rawG === null) {
        throw new UpstreamError(
          "NOAA_SWPC",
          "SWPC_BAD_SCHEMA",
          "Missing current R/S/G scale values in NOAA SWPC payload",
        );
      }

      const rCurrent = clampScale(rawR);
      const sCurrent = clampScale(rawS);
      const gCurrent = clampScale(rawG);
      const gNext24hMax = Math.max(gCurrent, clampScale(day1Scales.G?.Scale));

      const rMinorProb24h = toFiniteNumber(day1Scales.R?.MinorProb);
      const rMajorProb24h = toFiniteNumber(day1Scales.R?.MajorProb);
      const sProb24h = toFiniteNumber(day1Scales.S?.Prob);

      let kpCurrent: number | null = null;
      let kpMaxNext24h = 0;
      const horizonMs = nowMs + 24 * 3_600_000;

      for (const item of kpRes.data) {
        if (!item || typeof item !== "object") continue;
        const row = item as Record<string, unknown>;
        const kpVal = toFiniteNumber(row.kp);
        if (kpVal === null) continue;
        const obsType = typeof row.observed === "string" ? row.observed.toLowerCase() : "";
        const tsRaw =
          typeof row.time_tag === "string"
            ? `${row.time_tag.trim().replace(" ", "T").replace(/Z$/, "")}Z`
            : "";
        const tsMs = Date.parse(tsRaw);

        if (obsType === "observed" || (obsType === "estimated" && Number.isFinite(tsMs) && tsMs <= nowMs)) {
          kpCurrent = kpVal;
        } else if (!Number.isFinite(tsMs) || (tsMs >= nowMs - 3 * 3_600_000 && tsMs <= horizonMs)) {
          if (kpVal > kpMaxNext24h) kpMaxNext24h = kpVal;
        }
      }

      if (kpCurrent === null) {
        throw new UpstreamError("NOAA_SWPC", "SWPC_KP_MISSING", "Missing observed Kp index in NOAA SWPC feed");
      }
      kpMaxNext24h = Math.max(kpCurrent, kpMaxNext24h);

      const speedRow = unwrapSummaryRow(speedRes.data);
      const magRow = unwrapSummaryRow(magRes.data);

      const solarWindSpeedKms =
        toFiniteNumber(speedRow?.proton_speed) ?? toFiniteNumber(speedRow?.WindSpeed);
      const imfBtNt = toFiniteNumber(magRow?.bt) ?? toFiniteNumber(magRow?.Bt);
      const imfBzGsmNt = toFiniteNumber(magRow?.bz_gsm) ?? toFiniteNumber(magRow?.Bz);

      const recentCutoffMs = nowMs - 48 * 3_600_000;
      const recentAlerts: SwpcSpaceWeatherBundle["recentAlerts"] = [];
      let validAlertRecords = 0;
      for (const al of alertsRes.data) {
        if (!al || typeof al !== "object" || Array.isArray(al)) continue;
        const rec = al as Record<string, unknown>;
        const hasIssueDatetime =
          typeof rec.issue_datetime === "string" && rec.issue_datetime.trim().length > 0;
        const hasMessage = typeof rec.message === "string" && rec.message.trim().length > 0;
        if (!hasIssueDatetime && !hasMessage) continue;
        validAlertRecords += 1;

        const issuedAt = typeof rec.issue_datetime === "string" ? rec.issue_datetime.trim() : "";
        const parsedIssueMs = Date.parse(`${issuedAt.replace(" ", "T")}Z`);
        if (Number.isFinite(parsedIssueMs) && parsedIssueMs < recentCutoffMs) {
          continue;
        }
        if (recentAlerts.length >= 5) continue;

        const msg = typeof rec.message === "string" ? rec.message : "";
        const headlineLine =
          msg
            .split(/\r?\n/)
            .map((l) => l.trim())
            .find((l) => /^(?:ALERT|WATCH|WARNING|SUMMARY):/i.test(l)) ??
          msg.split(/\r?\n/).map((l) => l.trim()).find(Boolean) ??
          "Space weather advisory";

        recentAlerts.push({
          productId: typeof rec.product_id === "string" ? rec.product_id : "SWPC",
          issuedAt,
          headline: headlineLine.slice(0, 160),
        });
      }
      if (alertsRes.data.length > 0 && validAlertRecords === 0) {
        throw new UpstreamError(
          "NOAA_SWPC",
          "SWPC_BAD_SCHEMA",
          "NOAA SWPC alerts feed returned items but zero valid alert records parsed",
        );
      }

      return {
        rCurrent,
        sCurrent,
        gCurrent,
        gNext24hMax,
        rMinorProb24h,
        rMajorProb24h,
        sProb24h,
        kpCurrent: Math.round(kpCurrent * 100) / 100,
        kpMaxNext24h: Math.round(kpMaxNext24h * 100) / 100,
        solarWindSpeedKms,
        imfBtNt,
        imfBzGsmNt,
        recentAlerts,
      };
    },
  });

  return { data: value, cacheHit };
}

export async function fetchThermosphereDrag(
  cache: BoundedTtlCache = referenceCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: ThermosphereDragData; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<ThermosphereDragData>({
    key: "world:space:thermosphere:v2",
    ttlMs: TTL_MS.SPACE_SWPC_FLUX,
    cache,
    waitUntil,
    fetcher: async () => {
      const fluxRes = await fetchJsonWithTimeout<unknown>(
        "https://services.swpc.noaa.gov/products/summary/10cm-flux.json",
        {
          provider: "NOAA_SWPC",
          timeoutMs: 3500,
          redirectPolicy: "error",
          fetchImpl,
        },
      );
      if (fluxRes.status !== "ok") {
        throw new UpstreamError("NOAA_SWPC", "SWPC_FLUX_UNAVAILABLE", "NOAA F10.7 solar flux feed unavailable");
      }
      const row = unwrapSummaryRow(fluxRes.data);
      const flux = toFiniteNumber(row?.flux) ?? toFiniteNumber(row?.Flux);
      if (flux === null || flux <= 0) {
        throw new UpstreamError("NOAA_SWPC", "SWPC_FLUX_BAD_SCHEMA", "Invalid NOAA 10cm solar flux payload");
      }
      const rawTs =
        typeof row?.time_tag === "string"
          ? row.time_tag
          : typeof row?.TimeStamp === "string"
            ? row.TimeStamp
            : null;
      const ts = rawTs ? rawTs.trim().slice(0, 10) : null;
      return {
        obsDate: ts,
        f107ObsSfu: flux,
        source: "noaa_swpc_10cm",
      };
    },
  });

  return { data: value, cacheHit };
}
