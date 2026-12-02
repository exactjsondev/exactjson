import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { roundTo, toFiniteNumber } from "../../../lib/numbers";

const UK_CARBON_BASE_URL = "https://api.carbonintensity.org.uk";
const ENERGY_CHARTS_SIGNAL_URL = "https://api.energy-charts.info/signal";

// Live-verified Fraunhofer ISE Energy-Charts CC BY 4.0 /signal grid codes mapped from ISO-2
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
  carbonIntensityGco2Kwh: number | null;
  renewableSharePct: number | null;
  trafficSignal: -1 | 0 | 1 | 2 | null;
  indexLabel: string | null;
}

export interface UkGenerationFuelShare {
  fuel: string;
  perc: number;
}

export interface GridCarbonUpstreamData {
  provider: "uk_neso_carbon_intensity" | "fraunhofer_energy_charts";
  slotMinutes: 15 | 30 | 60;
  currentIntensityGco2Kwh: number | null;
  currentRenewableSharePct: number | null;
  officialIndexLabel: string | null;
  fuelMix: readonly UkGenerationFuelShare[];
  slots: readonly GridForecastSlot[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

const LOW_CARBON_UK_FUELS = new Set(["wind", "solar", "nuclear", "hydro", "biomass"]);

export function parseUkCarbonPayload(
  fwRaw: unknown,
  genRaw: unknown,
): GridCarbonUpstreamData {
  if (!isPlainObject(fwRaw) || !Array.isArray(fwRaw.data) || fwRaw.data.length === 0) {
    throw new UpstreamError("UK_CARBON", "UK_CARBON_BAD_SCHEMA", "UK NESO Carbon Intensity empty data");
  }

  const slots: GridForecastSlot[] = [];
  let firstIndexLabel: string | null = null;

  for (const row of fwRaw.data) {
    if (!isPlainObject(row) || !isPlainObject(row.intensity)) continue;
    const fromMs = typeof row.from === "string" ? Date.parse(row.from) : Number.NaN;
    const toMs = typeof row.to === "string" ? Date.parse(row.to) : Number.NaN;
    if (!Number.isFinite(fromMs) || !Number.isFinite(toMs)) continue;

    const actual = toFiniteNumber(row.intensity.actual);
    const forecast = toFiniteNumber(row.intensity.forecast);
    const gco2 = actual ?? forecast;
    if (gco2 === null || gco2 < 0) continue;

    const slotIndexLabel =
      typeof row.intensity.index === "string" && row.intensity.index.trim().length > 0
        ? row.intensity.index.trim()
        : null;
    if (!firstIndexLabel && slotIndexLabel) {
      firstIndexLabel = slotIndexLabel;
    }

    slots.push({
      startMs: fromMs,
      endMs: toMs,
      carbonIntensityGco2Kwh: gco2,
      renewableSharePct: null,
      trafficSignal: null,
      indexLabel: slotIndexLabel,
    });
  }

  if (slots.length === 0) {
    throw new UpstreamError("UK_CARBON", "UK_CARBON_EMPTY_SLOTS", "UK NESO returned no valid slots");
  }
  slots.sort((a, b) => a.startMs - b.startMs);

  const fuelMix: UkGenerationFuelShare[] = [];
  let lowCarbonSum = 0;
  if (isPlainObject(genRaw) && isPlainObject(genRaw.data) && Array.isArray(genRaw.data.generationmix)) {
    for (const item of genRaw.data.generationmix) {
      if (!isPlainObject(item) || typeof item.fuel !== "string") continue;
      const perc = toFiniteNumber(item.perc);
      if (perc === null || perc < 0) continue;
      const fuel = item.fuel.trim().toLowerCase();
      fuelMix.push({ fuel, perc: roundTo(perc, 1) });
      if (LOW_CARBON_UK_FUELS.has(fuel)) {
        lowCarbonSum += perc;
      }
    }
  }

  return {
    provider: "uk_neso_carbon_intensity",
    slotMinutes: 30,
    currentIntensityGco2Kwh: slots[0]!.carbonIntensityGco2Kwh,
    currentRenewableSharePct: fuelMix.length > 0 ? Math.min(100, roundTo(lowCarbonSum, 1)) : null,
    officialIndexLabel: firstIndexLabel,
    fuelMix: fuelMix.sort((a, b) => b.perc - a.perc),
    slots,
  };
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
  if (
    !isPlainObject(raw) ||
    !Array.isArray(raw.unix_seconds) ||
    !Array.isArray(raw.share)
  ) {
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
    if (sec === null || share === null) continue;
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
  const slotMinutes = inferEnergyChartsSlotMinutes(rawPoints.map((p) => p.sec));
  const slotMs = slotMinutes * 60_000;

  const slots: GridForecastSlot[] = rawPoints.map((pt) => {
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
      carbonIntensityGco2Kwh: null,
      renewableSharePct: Math.max(0, Math.min(100, roundTo(pt.share, 1))),
      trafficSignal: pt.trafficSignal,
      indexLabel: slotSigLabel,
    };
  });

  // Locate slot containing nowMs (or closest slot)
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
    currentIntensityGco2Kwh: null,
    currentRenewableSharePct: currentSlot.renewableSharePct,
    officialIndexLabel: sigLabel,
    fuelMix: [],
    slots,
  };
}

export async function fetchGridCarbonData(
  regionCode: string,
  nowMs: number,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: GridCarbonUpstreamData; cacheHit: boolean }> {
  const upper = regionCode.toUpperCase();

  const { value, cacheHit } = await withTwoTierCache<GridCarbonUpstreamData>({
    key: `energy:gridcarbon:v3:${upper}`,
    ttlMs: TTL_MS.ENERGY_GRID_CARBON,
    cache,
    waitUntil,
    fetcher: async () => {
      if (upper === "GB") {
        // Round down to current half-hour UTC boundary; UK NESO router requires literal ':' in ISO timestamp
        const halfHourMs = Math.floor(nowMs / 1_800_000) * 1_800_000;
        const fromIso = `${new Date(halfHourMs).toISOString().slice(0, 16)}Z`;
        if (!/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}Z$/.test(fromIso)) {
          throw new UpstreamError("UK_CARBON", "UK_CARBON_INVALID_TIME", "Invalid UTC timestamp");
        }
        const [fwRes, genRes] = await Promise.all([
          fetchJsonWithTimeout<unknown>(`${UK_CARBON_BASE_URL}/intensity/${fromIso}/fw48h`, {
              provider: "UK_CARBON",
              timeoutMs: 4000,
              redirectPolicy: "error",
              maxBytes: 128 * 1024,
              fetchImpl,
            },
          ),
          fetchJsonWithTimeout<unknown>(`${UK_CARBON_BASE_URL}/generation`, {
            provider: "UK_CARBON",
            timeoutMs: 4000,
            redirectPolicy: "error",
            maxBytes: 64 * 1024,
            fetchImpl,
          }).catch(() => ({ status: "not_found" as const })),
        ]);
        if (fwRes.status !== "ok") {
          throw new UpstreamError("UK_CARBON", "UK_CARBON_UNAVAILABLE", "UK NESO API unavailable");
        }
        return parseUkCarbonPayload(fwRes.data, genRes.status === "ok" ? genRes.data : null);
      }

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
