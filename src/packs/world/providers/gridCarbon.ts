import {
  type BoundedTtlCache,
  TTL_MS,
  referenceCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { roundTo, toFiniteNumber } from "../../../lib/numbers";

const ENERGY_CHARTS_SIGNAL_URL = "https://api.energy-charts.info/signal";
const MIN_VALID_UNIX_SEC = 946_684_800; // 2000-01-01T00:00:00Z
const MAX_VALID_UNIX_SEC = 4_102_444_800; // 2100-01-01T00:00:00Z

// Fraunhofer ISE Energy-Charts CC BY 4.0 /signal grid codes mapped from ISO-2
export const ENERGY_CHARTS_CODE_BY_REGION: Readonly<Record<string, string>> = {
  AT: "at",
  BE: "be",
  BG: "bg",
  CH: "ch",
  CZ: "cz",
  DE: "de",
  DK: "dk",
  EE: "ee",
  ES: "es",
  FI: "fi",
  FR: "fr",
  GR: "gr",
  HR: "hr",
  HU: "hu",
  IT: "it",
  LT: "lt",
  LU: "lu",
  LV: "lv",
  ME: "me",
  MK: "mk",
  NL: "nl",
  NO: "no",
  PL: "pl",
  PT: "pt",
  RO: "ro",
  SE: "se",
  SK: "sk",
};

export interface GridForecastSlot {
  startMs: number;
  endMs: number;
  renewableSharePct: number | null;
  trafficSignal: -1 | 0 | 1 | 2 | null;
  indexLabel: string | null;
}

export interface GridCarbonUpstreamData {
  provider: "fraunhofer_energy_charts";
  slotMinutes: 15 | 30 | 60;
  currentRenewableSharePct: number | null;
  officialIndexLabel: string | null;
  slots: readonly GridForecastSlot[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function inferEnergyChartsSlotMinutes(unixSeconds: readonly number[]): 15 | 30 | 60 {
  const counts = new Map<15 | 30 | 60, number>();
  for (let i = 1; i < unixSeconds.length; i += 1) {
    const deltaSec = unixSeconds[i]! - unixSeconds[i - 1]!;
    if (deltaSec <= 0) continue;
    const mins = Math.round(deltaSec / 60);
    if (mins === 15 || mins === 30 || mins === 60) {
      counts.set(mins, (counts.get(mins) ?? 0) + 1);
    }
  }
  let bestStep: 15 | 30 | 60 = 15;
  let bestCount = 0;
  for (const [step, count] of counts.entries()) {
    if (count > bestCount) {
      bestCount = count;
      bestStep = step;
    }
  }
  return bestStep;
}

export function parseEnergyChartsSignalPayload(
  raw: unknown,
  nowMs: number,
): GridCarbonUpstreamData {
  if (!isPlainObject(raw) || !Array.isArray(raw.unix_seconds) || !Array.isArray(raw.share)) {
    throw new UpstreamError(
      "ENERGY_CHARTS",
      "ENERGY_CHARTS_BAD_SCHEMA",
      "Energy-Charts signal response missing unix_seconds/share arrays",
    );
  }

  const tsArr = raw.unix_seconds;
  const shareArr = raw.share;
  const sigArr = Array.isArray(raw.signal) ? raw.signal : [];
  const len = Math.min(tsArr.length, shareArr.length);

  const rawPoints: Array<{
    sec: number;
    share: number;
    trafficSignal: -1 | 0 | 1 | 2 | null;
  }> = [];
  for (let i = 0; i < len; i += 1) {
    const sec = toFiniteNumber(tsArr[i]);
    const share = toFiniteNumber(shareArr[i]);
    if (
      sec === null ||
      share === null ||
      sec < MIN_VALID_UNIX_SEC ||
      sec > MAX_VALID_UNIX_SEC
    ) {
      continue;
    }
    const rawSig = toFiniteNumber(sigArr[i]);
    const trafficSignal: -1 | 0 | 1 | 2 | null =
      rawSig === -1 || rawSig === 0 || rawSig === 1 || rawSig === 2 ? rawSig : null;
    rawPoints.push({ sec, share, trafficSignal });
  }

  if (rawPoints.length === 0) {
    throw new UpstreamError(
      "ENERGY_CHARTS",
      "ENERGY_CHARTS_EMPTY_SLOTS",
      "Energy-Charts returned zero valid grid intervals",
    );
  }

  rawPoints.sort((a, b) => a.sec - b.sec);
  const dedupedPoints: typeof rawPoints = [];
  for (const pt of rawPoints) {
    const prev = dedupedPoints[dedupedPoints.length - 1];
    if (prev && prev.sec === pt.sec) {
      dedupedPoints[dedupedPoints.length - 1] = pt;
    } else {
      dedupedPoints.push(pt);
    }
  }
  const slotMinutes = inferEnergyChartsSlotMinutes(dedupedPoints.map((p) => p.sec));
  const slotMs = slotMinutes * 60_000;

  const slots: GridForecastSlot[] = dedupedPoints.map((pt) => {
    const startMs = pt.sec * 1000;
    const endMs = startMs + slotMs;
    const slotSigLabel =
      pt.trafficSignal === 2
        ? "low"
        : pt.trafficSignal === 1
          ? "moderate"
          : pt.trafficSignal === 0 || pt.trafficSignal === -1
            ? "high"
            : null;

    return {
      startMs,
      endMs,
      renewableSharePct: Math.max(0, Math.min(100, roundTo(pt.share, 1))),
      trafficSignal: pt.trafficSignal,
      indexLabel: slotSigLabel,
    };
  });

  let currentSlot = slots[0]!;
  let minDist = Number.POSITIVE_INFINITY;
  for (const s of slots) {
    if (nowMs >= s.startMs && nowMs < s.endMs) {
      currentSlot = s;
      break;
    }
    const dist = Math.abs(s.startMs - nowMs);
    if (dist < minDist) {
      minDist = dist;
      currentSlot = s;
    }
  }

  const sigLabel =
    currentSlot.trafficSignal === 2
      ? "low"
      : currentSlot.trafficSignal === 1
        ? "moderate"
        : currentSlot.trafficSignal === 0 || currentSlot.trafficSignal === -1
          ? "high"
          : null;

  return {
    provider: "fraunhofer_energy_charts",
    slotMinutes,
    currentRenewableSharePct: currentSlot.renewableSharePct,
    officialIndexLabel: sigLabel,
    slots,
  };
}

export async function fetchGridCarbonData(
  regionCode: string,
  nowMs: number,
  cache: BoundedTtlCache = referenceCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: GridCarbonUpstreamData; cacheHit: boolean }> {
  const upper = regionCode.toUpperCase();

  const { value, cacheHit } = await withTwoTierCache<GridCarbonUpstreamData>({
    key: `energy:gridcarbon:v4:${upper}`,
    ttlMs: TTL_MS.ENERGY_GRID_CARBON,
    cache,
    waitUntil,
    fetcher: async () => {
      const ecCountry = ENERGY_CHARTS_CODE_BY_REGION[upper];
      if (!ecCountry) {
        throw new UpstreamError(
          "ENERGY_CHARTS",
          "ENERGY_CHARTS_UNSUPPORTED_REGION",
          `Unsupported grid region ${upper}`,
        );
      }

      const res = await fetchJsonWithTimeout<unknown>(
        `${ENERGY_CHARTS_SIGNAL_URL}?country=${encodeURIComponent(ecCountry)}`,
        {
          provider: "ENERGY_CHARTS",
          timeoutMs: 4000,
          redirectPolicy: "error",
          maxBytes: 128 * 1024,
          fetchImpl,
        },
      );
      if (res.status !== "ok") {
        throw new UpstreamError(
          "ENERGY_CHARTS",
          "ENERGY_CHARTS_UNAVAILABLE",
          "Fraunhofer Energy-Charts API unavailable",
        );
      }
      return parseEnergyChartsSignalPayload(res.data, nowMs);
    },
  });

  return { data: value, cacheHit };
}
