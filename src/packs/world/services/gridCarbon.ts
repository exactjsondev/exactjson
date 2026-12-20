import { getAttributionsForSources } from "../../../config/attributions";
import { WORLD_DISCLAIMER } from "../../../config/catalog/world";
import { lookupStaticCountry } from "../../../lib/countries";
import { UpstreamError } from "../../../lib/http";
import { roundTo } from "../../../lib/numbers";
import type { ValidationResult } from "../../../lib/validation";
import {
  ENERGY_CHARTS_CODE_BY_REGION,
  type GridCarbonUpstreamData,
} from "../providers/gridCarbon";

export type GridCarbonSignalTier = "LOW_CARBON_GREEN" | "MODERATE" | "HIGH_CARBON";
export type GridWindowComparison =
  | "CURRENT_WINDOW_OPTIMAL"
  | "HIGHER_RENEWABLE_WINDOW_UPCOMING";

export type ParsedGridCarbonInput =
  | {
      supported: true;
      regionCode: string;
      regionName: string;
      durationHours: number;
    }
  | {
      supported: false;
      regionCode: string;
      regionName: string;
    };

export function parseGridCarbonInput(query: {
  region?: string;
  country?: string;
  duration_hours?: string;
}): ValidationResult<ParsedGridCarbonInput> {
  const rawRegion = (query.region ?? query.country)?.trim();
  if (!rawRegion) {
    return {
      ok: false,
      error:
        "Query parameter 'region' is required (e.g., DE, NL, FR, ES, SE, NO, PL, IT).",
    };
  }
  if (rawRegion.length > 64) {
    return { ok: false, error: "Parameter 'region' must be <= 64 characters." };
  }

  let durationHours = 2;
  if (query.duration_hours !== undefined && query.duration_hours.trim().length > 0) {
    const trimmedDur = query.duration_hours.trim();
    if (!/^\d{1,2}$/.test(trimmedDur)) {
      return {
        ok: false,
        error: "Parameter 'duration_hours' must be an integer between 1 and 12.",
      };
    }
    const parsedDur = Number.parseInt(trimmedDur, 10);
    if (parsedDur < 1 || parsedDur > 12) {
      return {
        ok: false,
        error: "Parameter 'duration_hours' must be between 1 and 12.",
      };
    }
    durationHours = parsedDur;
  }

  const upper = rawRegion.toUpperCase();
  if (upper === "UK") {
    return {
      ok: true,
      value: { supported: false, regionCode: "GB", regionName: "United Kingdom" },
    };
  }

  const country = lookupStaticCountry(rawRegion);
  if (!country) {
    return {
      ok: false,
      error: `Invalid grid region '${rawRegion.slice(0, 32)}'. Provide a valid ISO-3166 country code (e.g., DE, NL, FR, SE, NO, PL).`,
    };
  }

  if (Object.hasOwn(ENERGY_CHARTS_CODE_BY_REGION, country.alpha2)) {
    return {
      ok: true,
      value: {
        supported: true,
        regionCode: country.alpha2,
        regionName: country.name,
        durationHours,
      },
    };
  }

  return {
    ok: true,
    value: {
      supported: false,
      regionCode: country.alpha2,
      regionName: country.name,
    },
  };
}

export function computeGridCarbon(
  input: Extract<ParsedGridCarbonInput, { supported: true }>,
  upstream: GridCarbonUpstreamData,
  nowMs: number,
) {
  const flags: string[] = [];
  const slotsNeeded = Math.max(1, Math.round((input.durationHours * 60) / upstream.slotMinutes));

  const futureSlots = upstream.slots.filter((s) => s.endMs > nowMs);
  if (futureSlots.length === 0) {
    throw new UpstreamError(
      "ENERGY_CHARTS",
      "GRID_FORECAST_STALE",
      "Grid forecast returned no upcoming intervals",
    );
  }

  const activeSlot =
    upstream.slots.find((s) => nowMs >= s.startMs && nowMs < s.endMs) ?? futureSlots[0]!;
  const liveRenewablePct = activeSlot.renewableSharePct ?? upstream.currentRenewableSharePct;
  const liveIndexLabel = activeSlot.indexLabel ?? upstream.officialIndexLabel;

  const windowSource = futureSlots;
  const n = windowSource.length;

  // Build O(N) prefix sums and slot-contiguity prefix counts so window selection stays linear and never stitches across timestamp gaps
  const prefixSum = new Float64Array(n + 1);
  const prefixCount = new Int32Array(n + 1);
  const gapPrefix = new Int32Array(n);
  let maxContiguousRun = 1;
  let currentRun = 1;

  for (let i = 0; i < n; i += 1) {
    const slot = windowSource[i]!;
    const ren = slot.renewableSharePct;
    prefixSum[i + 1] = prefixSum[i]! + (ren !== null ? ren : 0);
    prefixCount[i + 1] = prefixCount[i]! + (ren !== null ? 1 : 0);
    if (i > 0) {
      const prevSlot = windowSource[i - 1]!;
      if (slot.startMs === prevSlot.endMs) {
        gapPrefix[i] = gapPrefix[i - 1]!;
        currentRun += 1;
        if (currentRun > maxContiguousRun) maxContiguousRun = currentRun;
      } else {
        gapPrefix[i] = gapPrefix[i - 1]! + 1;
        currentRun = 1;
      }
    }
  }

  let effectiveSlots = Math.min(slotsNeeded, n);
  if (effectiveSlots > maxContiguousRun) {
    effectiveSlots = maxContiguousRun;
  }
  const evaluatedDurationHours = roundTo((effectiveSlots * upstream.slotMinutes) / 60, 2);
  if (effectiveSlots < slotsNeeded) {
    flags.push("TRUNCATED_FORECAST_HORIZON");
  }

  let bestStartIdx = 0;
  let bestMetric = Number.NEGATIVE_INFINITY;

  const maxStart = Math.max(0, n - effectiveSlots);
  for (let i = 0; i <= maxStart; i += 1) {
    const endIdx = i + effectiveSlots - 1;
    if (gapPrefix[endIdx]! - gapPrefix[i]! > 0) continue;
    const validCount = prefixCount[i + effectiveSlots]! - prefixCount[i]!;
    if (validCount === 0) continue;
    const avgRen = (prefixSum[i + effectiveSlots]! - prefixSum[i]!) / validCount;
    if (avgRen > bestMetric) {
      bestMetric = avgRen;
      bestStartIdx = i;
    }
  }

  const optStartMs = windowSource[bestStartIdx]?.startMs ?? nowMs;
  const optEndMs =
    windowSource[bestStartIdx + effectiveSlots - 1]?.endMs ??
    nowMs + evaluatedDurationHours * 3_600_000;
  const delayMinutes = Math.max(0, Math.round((optStartMs - nowMs) / 60_000));

  let signalTier: GridCarbonSignalTier = "MODERATE";
  let windowComparison: GridWindowComparison = "CURRENT_WINDOW_OPTIMAL";
  let gainPctPoints: number | null = null;

  const currRen = liveRenewablePct ?? 0;
  const immediateCount = prefixCount[effectiveSlots]! - prefixCount[0]!;
  const runNowAvgRen =
    immediateCount > 0 ? (prefixSum[effectiveSlots]! - prefixSum[0]!) / immediateCount : currRen;

  const idx = (liveIndexLabel ?? "").toLowerCase();
  if (idx === "low") {
    signalTier = "LOW_CARBON_GREEN";
  } else if (idx === "high") {
    signalTier = "HIGH_CARBON";
    flags.push("LOW_RENEWABLE_SHARE_NOW");
  } else if (idx === "moderate") {
    signalTier = "MODERATE";
  } else if (currRen >= 60) {
    signalTier = "LOW_CARBON_GREEN";
  } else if (currRen < 30) {
    signalTier = "HIGH_CARBON";
    flags.push("LOW_RENEWABLE_SHARE_NOW");
  }

  if (Number.isFinite(bestMetric)) {
    gainPctPoints = Math.max(0, roundTo(bestMetric - runNowAvgRen, 1));
    if (
      gainPctPoints >= 10 &&
      delayMinutes >= 30 &&
      (signalTier !== "LOW_CARBON_GREEN" || runNowAvgRen < 60)
    ) {
      windowComparison = "HIGHER_RENEWABLE_WINDOW_UPCOMING";
      flags.push("HIGHER_RENEWABLE_WINDOW_AVAILABLE");
    }
  }

  const sources = [upstream.provider];

  return {
    grid: {
      region_code: input.regionCode,
      region_name: input.regionName,
      resolution_minutes: upstream.slotMinutes,
      metric_basis: "renewable_share_pct_excludes_nuclear",
    },
    carbon_tier: signalTier,
    window_comparison: windowComparison,
    flags,
    current: {
      renewable_share_pct: liveRenewablePct,
      official_index: liveIndexLabel,
    },
    optimal_window: {
      duration_hours: input.durationHours,
      evaluated_duration_hours: evaluatedDurationHours,
      start_at: new Date(optStartMs).toISOString(),
      end_at: new Date(optEndMs).toISOString(),
      wait_minutes: delayMinutes,
      expected_avg_renewable_share_pct: Number.isFinite(bestMetric) ? roundTo(bestMetric, 1) : null,
      improvement_vs_now_pct_points: gainPctPoints,
    },
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources,
      attributions: getAttributionsForSources(sources),
      disclaimer: WORLD_DISCLAIMER,
    },
  };
}
