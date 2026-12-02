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
export type WorkloadDispatchRecommendation = "RUN_NOW" | "DELAY_TO_OPTIMAL_WINDOW";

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
        "Query parameter 'region' is required (e.g., GB, DE, NL, FR, ES, SE, NO, PL, IT).",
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
      value: { supported: true, regionCode: "GB", regionName: "United Kingdom", durationHours },
    };
  }

  const country = lookupStaticCountry(rawRegion);
  if (!country) {
    return {
      ok: false,
      error: `Invalid grid region '${rawRegion.slice(0, 32)}'. Provide a valid ISO-3166 country code (e.g., GB, DE, NL, FR, SE, NO, PL).`,
    };
  }

  if (country.alpha2 === "GB" || Object.hasOwn(ENERGY_CHARTS_CODE_BY_REGION, country.alpha2)) {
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

  // Strictly evaluate upcoming slots whose end time is after nowMs; never fall back to elapsed past slots
  const futureSlots = upstream.slots.filter((s) => s.endMs > nowMs);
  if (futureSlots.length === 0) {
    throw new UpstreamError(
      upstream.provider === "uk_neso_carbon_intensity" ? "UK_CARBON" : "ENERGY_CHARTS",
      "GRID_FORECAST_STALE",
      "Grid forecast returned no upcoming intervals",
    );
  }
  // Resolve the active interval at live nowMs from cached slots so current & optimal_window never diverge across 15m/30m rollovers
  const activeSlot =
    upstream.slots.find((s) => nowMs >= s.startMs && nowMs < s.endMs) ?? futureSlots[0]!;
  const liveIntensityGco2 =
    upstream.provider === "uk_neso_carbon_intensity"
      ? (activeSlot.carbonIntensityGco2Kwh ?? upstream.currentIntensityGco2Kwh)
      : upstream.currentIntensityGco2Kwh;
  const liveRenewablePct =
    upstream.provider === "fraunhofer_energy_charts"
      ? (activeSlot.renewableSharePct ?? upstream.currentRenewableSharePct)
      : upstream.currentRenewableSharePct;
  const liveIndexLabel = activeSlot.indexLabel ?? upstream.officialIndexLabel;

  const windowSource = futureSlots;
  const effectiveSlots = Math.min(slotsNeeded, windowSource.length);
  const evaluatedDurationHours = roundTo((effectiveSlots * upstream.slotMinutes) / 60, 2);
  if (effectiveSlots < slotsNeeded) {
    flags.push("TRUNCATED_FORECAST_HORIZON");
  }

  let bestStartIdx = 0;
  let bestMetric =
    upstream.provider === "uk_neso_carbon_intensity"
      ? Number.POSITIVE_INFINITY
      : Number.NEGATIVE_INFINITY;

  const maxStart = Math.max(0, windowSource.length - effectiveSlots);
  for (let i = 0; i <= maxStart; i += 1) {
    const slice = windowSource.slice(i, i + effectiveSlots);
    if (slice.length === 0) continue;

    if (upstream.provider === "uk_neso_carbon_intensity") {
      const vals = slice
        .map((s) => s.carbonIntensityGco2Kwh)
        .filter((v): v is number => v !== null);
      if (vals.length === 0) continue;
      const avgGco2 = vals.reduce((a, b) => a + b, 0) / vals.length;
      if (avgGco2 < bestMetric) {
        bestMetric = avgGco2;
        bestStartIdx = i;
      }
    } else {
      const vals = slice
        .map((s) => s.renewableSharePct)
        .filter((v): v is number => v !== null);
      if (vals.length === 0) continue;
      const avgRen = vals.reduce((a, b) => a + b, 0) / vals.length;
      if (avgRen > bestMetric) {
        bestMetric = avgRen;
        bestStartIdx = i;
      }
    }
  }

  const optimalSlice = windowSource.slice(bestStartIdx, bestStartIdx + effectiveSlots);
  const immediateSlice = windowSource.slice(0, effectiveSlots);
  const optStartMs = optimalSlice[0]?.startMs ?? nowMs;
  const optEndMs =
    optimalSlice[optimalSlice.length - 1]?.endMs ?? nowMs + evaluatedDurationHours * 3_600_000;
  const delayMinutes = Math.max(0, Math.round((optStartMs - nowMs) / 60_000));

  let signalTier: GridCarbonSignalTier = "MODERATE";
  let dispatchRecommendation: WorkloadDispatchRecommendation = "RUN_NOW";
  let savingsPctOrGain: number | null = null;

  if (upstream.provider === "uk_neso_carbon_intensity") {
    const currGco2 = liveIntensityGco2 ?? 200;
    const immediateGco2Vals = immediateSlice
      .map((s) => s.carbonIntensityGco2Kwh)
      .filter((v): v is number => v !== null);
    const runNowAvgGco2 =
      immediateGco2Vals.length > 0
        ? immediateGco2Vals.reduce((a, b) => a + b, 0) / immediateGco2Vals.length
        : currGco2;

    const idx = (liveIndexLabel ?? "").toLowerCase();
    if (idx === "very low" || idx === "low" || currGco2 <= 120) {
      signalTier = "LOW_CARBON_GREEN";
    } else if (idx === "high" || idx === "very high" || currGco2 >= 240) {
      signalTier = "HIGH_CARBON";
      flags.push("HIGH_CARBON_FOSSIL_DISPATCH");
    }

    if (Number.isFinite(bestMetric) && runNowAvgGco2 > 0) {
      savingsPctOrGain = Math.max(
        0,
        roundTo(((runNowAvgGco2 - bestMetric) / runNowAvgGco2) * 100, 1),
      );
      if (savingsPctOrGain >= 12 && runNowAvgGco2 - bestMetric >= 15 && delayMinutes >= 30) {
        dispatchRecommendation = "DELAY_TO_OPTIMAL_WINDOW";
        flags.push("CLEANER_FORECAST_WINDOW_AVAILABLE");
      }
    }
  } else {
    const currRen = liveRenewablePct ?? 0;
    const immediateRenVals = immediateSlice
      .map((s) => s.renewableSharePct)
      .filter((v): v is number => v !== null);
    const runNowAvgRen =
      immediateRenVals.length > 0
        ? immediateRenVals.reduce((a, b) => a + b, 0) / immediateRenVals.length
        : currRen;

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
      savingsPctOrGain = Math.max(0, roundTo(bestMetric - runNowAvgRen, 1));
      if (
        savingsPctOrGain >= 10 &&
        delayMinutes >= 30 &&
        (signalTier !== "LOW_CARBON_GREEN" || runNowAvgRen < 60)
      ) {
        dispatchRecommendation = "DELAY_TO_OPTIMAL_WINDOW";
        flags.push("HIGHER_RENEWABLE_WINDOW_AVAILABLE");
      }
    }
  }

  const metricBasis =
    upstream.provider === "uk_neso_carbon_intensity"
      ? "carbon_intensity_gco2_kwh"
      : "renewable_share_pct_excludes_nuclear";

  return {
    grid: {
      region_code: input.regionCode,
      region_name: input.regionName,
      resolution_minutes: upstream.slotMinutes,
      metric_basis: metricBasis,
    },
    carbon_tier: signalTier,
    dispatch_recommendation: dispatchRecommendation,
    flags,
    current: {
      carbon_intensity_gco2_kwh:
        liveIntensityGco2 !== null ? Math.round(liveIntensityGco2) : null,
      low_carbon_or_renewable_share_pct: liveRenewablePct,
      official_index: liveIndexLabel,
      generation_mix: upstream.fuelMix.map((f) => ({ fuel: f.fuel, share_pct: f.perc })),
    },
    optimal_window: {
      duration_hours: input.durationHours,
      evaluated_duration_hours: evaluatedDurationHours,
      start_at: new Date(optStartMs).toISOString(),
      end_at: new Date(optEndMs).toISOString(),
      wait_minutes: delayMinutes,
      expected_avg_gco2_kwh:
        upstream.provider === "uk_neso_carbon_intensity" && Number.isFinite(bestMetric)
          ? Math.round(bestMetric)
          : null,
      expected_avg_renewable_share_pct:
        upstream.provider === "fraunhofer_energy_charts" && Number.isFinite(bestMetric)
          ? roundTo(bestMetric, 1)
          : null,
      improvement_vs_now_pct: savingsPctOrGain,
      improvement_unit:
        upstream.provider === "uk_neso_carbon_intensity"
          ? "pct_carbon_reduction"
          : "renewable_share_percentage_points",
    },
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources: [upstream.provider],
      disclaimer: WORLD_DISCLAIMER,
    },
  };
}
