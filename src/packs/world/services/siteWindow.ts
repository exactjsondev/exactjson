import { getAttributionsForSources } from "../../../config/attributions";
import { WORLD_DISCLAIMER } from "../../../config/catalog/world";
import { computeSolarTwilight, solarElevationDeg } from "../geoMath";
import type { MetNorwayStep } from "../providers/metNorway";
import { MONTH_KEYS, type MonthKey, type NasaPowerClimatology } from "../providers/nasaPower";

const DEG_TO_RAD = Math.PI / 180;
const CIVIL_TWILIGHT_MIN_ELEV_DEG = -6;

export interface OperatingWindowBlock {
  start_utc: string;
  end_utc: string;
  duration_hours: number;
  max_wind_ms: number;
  min_temp_c: number | null;
  avg_cloud_pct: number | null;
  all_civil_daylight: boolean;
  icing_risk: boolean;
}

interface SubSlicedSlot {
  startMs: number;
  endMs: number;
  hours: number;
  tempC: number | null;
  windSpeedMs: number;
  cloudPct: number | null;
  solarElevDeg: number;
  isCivilDaylight: boolean;
  weatherSafe: boolean;
}

interface ActiveWindowAccumulator {
  startMs: number;
  endMs: number;
  maxWind: number;
  minTemp: number | null;
  cloudWeightedSum: number;
  cloudHours: number;
  allCivilDaylight: boolean;
}

function finalizeWindow(acc: ActiveWindowAccumulator): OperatingWindowBlock {
  const minTempRounded =
    acc.minTemp !== null ? Math.round(acc.minTemp * 10) / 10 : null;
  const minTempNormalized = minTempRounded === 0 ? 0 : minTempRounded;
  const avgCloudPct =
    acc.cloudHours > 0
      ? Math.round((acc.cloudWeightedSum / acc.cloudHours) * 10) / 10
      : null;

  return {
    start_utc: new Date(acc.startMs).toISOString().replace(".000Z", "Z"),
    end_utc: new Date(acc.endMs).toISOString().replace(".000Z", "Z"),
    duration_hours: Math.round(((acc.endMs - acc.startMs) / 3_600_000) * 100) / 100,
    max_wind_ms: Math.round(acc.maxWind * 10) / 10,
    min_temp_c: minTempNormalized,
    avg_cloud_pct: avgCloudPct,
    all_civil_daylight: acc.allCivilDaylight,
    icing_risk: minTempNormalized !== null && minTempNormalized <= 2,
  };
}

function buildBestWindows(
  slots: readonly SubSlicedSlot[],
  predicate: (slot: SubSlicedSlot) => boolean
): OperatingWindowBlock[] {
  const windows: OperatingWindowBlock[] = [];
  let activeWin: ActiveWindowAccumulator | null = null;

  for (const slot of slots) {
    if (predicate(slot)) {
      if (activeWin && activeWin.endMs === slot.startMs) {
        activeWin.endMs = slot.endMs;
        if (slot.windSpeedMs > activeWin.maxWind) activeWin.maxWind = slot.windSpeedMs;
        if (slot.tempC !== null) {
          activeWin.minTemp =
            activeWin.minTemp === null ? slot.tempC : Math.min(activeWin.minTemp, slot.tempC);
        }
        if (slot.cloudPct !== null) {
          activeWin.cloudWeightedSum += slot.cloudPct * slot.hours;
          activeWin.cloudHours += slot.hours;
        }
        if (!slot.isCivilDaylight) activeWin.allCivilDaylight = false;
      } else {
        if (activeWin) {
          windows.push(finalizeWindow(activeWin));
        }
        activeWin = {
          startMs: slot.startMs,
          endMs: slot.endMs,
          maxWind: slot.windSpeedMs,
          minTemp: slot.tempC,
          cloudWeightedSum: slot.cloudPct !== null ? slot.cloudPct * slot.hours : 0,
          cloudHours: slot.cloudPct !== null ? slot.hours : 0,
          allCivilDaylight: slot.isCivilDaylight,
        };
      }
    } else if (activeWin) {
      windows.push(finalizeWindow(activeWin));
      activeWin = null;
    }
  }

  if (activeWin) {
    windows.push(finalizeWindow(activeWin));
  }

  return windows
    .sort((a, b) => b.duration_hours - a.duration_hours || a.start_utc.localeCompare(b.start_utc))
    .slice(0, 5);
}

export function computeSiteWindow(
  site: {
    lat: number;
    lon: number;
    iata: string | null;
    date: string;
    maxWindMs: number;
    daylightOnly?: boolean;
    minTempC?: number | null;
  },
  climatology: NasaPowerClimatology,
  metSteps: readonly MetNorwayStep[],
  nowMs: number
) {
  const daylightOnly = site.daylightOnly ?? false;
  const minTempC = site.minTempC ?? null;
  const twilight = computeSolarTwilight(site.lat, site.lon, site.date);

  const monthIdx = Number.parseInt(site.date.slice(5, 7), 10) - 1;
  const targetMonth: MonthKey = MONTH_KEYS[Math.max(0, Math.min(11, monthIdx))]!;
  const targetMonthGhi = climatology.monthlyGhi[targetMonth];
  const targetMonthClr = climatology.monthlyClearSkyGhi[targetMonth];
  const clearnessRatio =
    targetMonthGhi !== null && targetMonthClr !== null && targetMonthClr > 0
      ? Math.round(Math.min(1, targetMonthGhi / targetMonthClr) * 100) / 100
      : null;

  let peakMonth: { month: MonthKey; ghi_kwh_m2_day: number } | null = null;
  let lowestMonth: { month: MonthKey; ghi_kwh_m2_day: number } | null = null;

  for (const m of MONTH_KEYS) {
    const val = climatology.monthlyGhi[m];
    if (val === null) continue;
    if (!peakMonth || val > peakMonth.ghi_kwh_m2_day) {
      peakMonth = { month: m, ghi_kwh_m2_day: val };
    }
    if (!lowestMonth || val < lowestMonth.ghi_kwh_m2_day) {
      lowestMonth = { month: m, ghi_kwh_m2_day: val };
    }
  }

  // Standard 0.80 system performance ratio (derates inverter, wiring, and thermal losses)
  const annualYieldPerKwp =
    climatology.annualGhiKwhM2Day !== null
      ? Math.round(climatology.annualGhiKwhM2Day * 365 * 0.8 * 10) / 10
      : null;

  const horizon72hMs = nowMs + 72 * 3_600_000;
  const horizon7dMs = nowMs + 7 * 86_400_000;
  const maxGustMs = site.maxWindMs * 1.4;

  // Sub-slice 6-hour steps into 1-hour slots (<= 168 total over 7d) before evaluating civil daylight & PV weighting
  const slots: SubSlicedSlot[] = [];
  for (const st of metSteps) {
    const rawStepEndMs = st.timeMs + st.stepHours * 3_600_000;
    if (rawStepEndMs <= nowMs) continue;
    if (st.timeMs >= horizon7dMs) continue;

    const precipPerHour = st.precipMm / st.stepHours;
    const gustOk = st.windGustMs === null || st.windGustMs <= maxGustMs;
    const tempOk = minTempC === null || (st.tempC !== null && st.tempC >= minTempC);
    const weatherSafe =
      st.windSpeedMs <= site.maxWindMs && gustOk && precipPerHour <= 0.2 && tempOk;

    for (let offsetHr = 0; offsetHr < st.stepHours; offsetHr++) {
      const rawSlotStartMs = st.timeMs + offsetHr * 3_600_000;
      const rawSlotEndMs = rawSlotStartMs + 3_600_000;
      if (rawSlotEndMs <= nowMs) continue;
      const slotStartMs = Math.max(rawSlotStartMs, nowMs);
      if (slotStartMs >= horizon7dMs) continue;
      const slotEndMs = Math.min(rawSlotEndMs, horizon7dMs);
      const hours = (slotEndMs - slotStartMs) / 3_600_000;
      if (hours <= 0) continue;

      const midMs = (slotStartMs + slotEndMs) / 2;
      const elevDeg = solarElevationDeg(site.lat, site.lon, midMs);
      slots.push({
        startMs: slotStartMs,
        endMs: slotEndMs,
        hours,
        tempC: st.tempC,
        windSpeedMs: st.windSpeedMs,
        cloudPct: st.cloudPct,
        solarElevDeg: elevDeg,
        isCivilDaylight: elevDeg >= CIVIL_TWILIGHT_MIN_ELEV_DEG,
        weatherSafe,
      });
    }
  }

  let dispatchable72h = 0;
  let dispatchable7d = 0;
  let daylightDispatchable72h = 0;
  let daylightDispatchable7d = 0;
  let weightedCloudSum = 0;
  let totalSolarWeight = 0;

  for (const slot of slots) {
    const daylightSafe = slot.weatherSafe && slot.isCivilDaylight;
    const primarySafe = slot.weatherSafe && (!daylightOnly || slot.isCivilDaylight);

    if (primarySafe) {
      dispatchable7d += slot.hours;
      if (slot.startMs < horizon72hMs) {
        const end72h = Math.min(slot.endMs, horizon72hMs);
        dispatchable72h += Math.max(0, (end72h - slot.startMs) / 3_600_000);
      }
    }
    if (daylightSafe) {
      daylightDispatchable7d += slot.hours;
      if (slot.startMs < horizon72hMs) {
        const end72h = Math.min(slot.endMs, horizon72hMs);
        daylightDispatchable72h += Math.max(0, (end72h - slot.startMs) / 3_600_000);
      }
    }

    // Weight cloud cover strictly by daytime solar elevation (nighttime clouds receive zero weight)
    const solarWeight = Math.max(0, Math.sin(slot.solarElevDeg * DEG_TO_RAD)) * slot.hours;
    if (solarWeight > 0 && slot.cloudPct !== null) {
      const clampedCloud = Math.max(0, Math.min(100, slot.cloudPct));
      weightedCloudSum += clampedCloud * solarWeight;
      totalSolarWeight += solarWeight;
    }
  }

  dispatchable72h = Math.round(dispatchable72h * 100) / 100;
  dispatchable7d = Math.round(dispatchable7d * 100) / 100;
  daylightDispatchable72h = Math.round(daylightDispatchable72h * 100) / 100;
  daylightDispatchable7d = Math.round(daylightDispatchable7d * 100) / 100;

  const bestWindows = buildBestWindows(
    slots,
    (slot) => slot.weatherSafe && (!daylightOnly || slot.isCivilDaylight)
  );
  const bestDaylightWindows = buildBestWindows(
    slots,
    (slot) => slot.weatherSafe && slot.isCivilDaylight
  );

  // Anchor 7-day PV forecast to nowMs's UTC month (not site.date's calendar month)
  const forecastMonthIdx = new Date(nowMs).getUTCMonth();
  const forecastMonth: MonthKey = MONTH_KEYS[forecastMonthIdx]!;
  const forecastClearSkyGhi = climatology.monthlyClearSkyGhi[forecastMonth];
  const daytimeAvgCloudPct =
    totalSolarWeight > 0 ? Math.round((weightedCloudSum / totalSolarWeight) * 10) / 10 : null;
  const estimatedDailyYield7d =
    forecastClearSkyGhi !== null && daytimeAvgCloudPct !== null
      ? Math.round(
          forecastClearSkyGhi * (1 - 0.75 * (daytimeAvgCloudPct / 100) ** 3.4) * 0.8 * 100
        ) / 100
      : null;

  return {
    site: {
      latitude: site.lat,
      longitude: site.lon,
      iata: site.iata,
      target_date: site.date,
    },
    twilight_and_daylight: twilight,
    solar_pv_climatology: {
      annual_ghi_kwh_m2_day: climatology.annualGhiKwhM2Day,
      target_month: targetMonth,
      target_month_ghi_kwh_m2_day: targetMonthGhi,
      target_month_clearness_ratio: clearnessRatio,
      peak_month: peakMonth,
      lowest_month: lowestMonth,
      estimated_annual_yield_kwh_per_kwp: annualYieldPerKwp,
    },
    solar_pv_forecast_7d: {
      forecast_month: forecastMonth,
      clear_sky_ghi_kwh_m2_day: forecastClearSkyGhi,
      daytime_avg_cloud_pct: daytimeAvgCloudPct,
      estimated_daily_yield_kwh_per_kwp: estimatedDailyYield7d,
    },
    operating_window_7d: {
      max_wind_threshold_ms: site.maxWindMs,
      daylight_only_filter: daylightOnly,
      min_temp_c_filter: minTempC,
      favorable_weather_hours_next_72h: dispatchable72h,
      favorable_weather_hours_next_7d: dispatchable7d,
      daylight_favorable_weather_hours_next_72h: daylightDispatchable72h,
      daylight_favorable_weather_hours_next_7d: daylightDispatchable7d,
      best_windows: bestWindows,
      best_daylight_windows: bestDaylightWindows,
    },
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources: ["nasa_power", "met_norway"],
      attributions: getAttributionsForSources(["nasa_power", "met_norway"]),
      disclaimer: WORLD_DISCLAIMER,
    },
  };
}
