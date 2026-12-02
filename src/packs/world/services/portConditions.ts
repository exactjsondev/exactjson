import { getAttributionsForSources } from "../../../config/attributions";
import { WORLD_DISCLAIMER } from "../../../config/catalog/world";
import { roundTo } from "../../../lib/numbers";
import type { ValidationResult } from "../../../lib/validation";
import { lookupStaticPort, type StaticPort } from "../data/ports";
import type {
  MarineOceanWeatherData,
  NoaaBuoyTelemetry,
  NoaaTideTelemetry,
} from "../providers/portConditions";

export type SeaAndWindCondition =
  | "CALM_TO_MODERATE"
  | "ELEVATED_SWELL_OR_WIND"
  | "HIGH_SEAS_OR_GALE";
export type PortRiskTier = "LOW" | "MODERATE" | "HIGH" | "SEVERE";

export type ParsedPortInput =
  | {
      mode: "port";
      port: StaticPort;
      lat: number;
      lon: number;
    }
  | {
      mode: "coords";
      port: null;
      lat: number;
      lon: number;
    }
  | {
      mode: "unknown_port";
      rawPort: string;
    };

function parseCoord(raw: string, min: number, max: number, name: string): ValidationResult<number> {
  const trimmed = raw.trim();
  if (!/^-?\d+(?:\.\d+)?$/.test(trimmed)) {
    return { ok: false, error: `Invalid '${name}' parameter (expected finite decimal in ${min}..${max}).` };
  }
  const num = Number(trimmed);
  if (!Number.isFinite(num) || num < min || num > max) {
    return { ok: false, error: `Parameter '${name}' must be between ${min} and ${max}.` };
  }
  return { ok: true, value: num === 0 ? 0 : num };
}

export function parsePortConditionsInput(query: {
  port?: string;
  lat?: string;
  lon?: string;
}): ValidationResult<ParsedPortInput> {
  const hasPort = Boolean(query.port?.trim());
  const hasLat = Boolean(query.lat?.trim());
  const hasLon = Boolean(query.lon?.trim());

  if (hasPort && (hasLat || hasLon)) {
    return {
      ok: false,
      error: "Specify either 'port' (UN/LOCODE or port name, e.g., NLRTM, SGSIN, USLAX) or ('lat' and 'lon'), not both.",
    };
  }
  if (!hasPort && !hasLat && !hasLon) {
    return {
      ok: false,
      error: "Provide either 'port' (e.g., NLRTM, SGSIN, USNYC, USLAX, CNSHA) or offshore coordinates ('lat' and 'lon').",
    };
  }

  if (hasPort) {
    const rawPort = query.port!.trim();
    if (rawPort.length < 2 || rawPort.length > 64 || !/^[A-Za-z0-9\s._-]+$/.test(rawPort)) {
      return {
        ok: false,
        error: "Invalid 'port' identifier (expected 5-letter UN/LOCODE like NLRTM/USLAX or major port name like Rotterdam/Singapore).",
      };
    }
    const matched = lookupStaticPort(rawPort);
    if (!matched) {
      return { ok: true, value: { mode: "unknown_port", rawPort } };
    }
    return {
      ok: true,
      value: {
        mode: "port",
        port: matched,
        lat: matched.lat,
        lon: matched.lon,
      },
    };
  }

  if (!hasLat || !hasLon) {
    return { ok: false, error: "Both 'lat' and 'lon' are required when querying by marine coordinates." };
  }
  const latRes = parseCoord(query.lat!, -85, 85, "lat");
  if (!latRes.ok) return latRes;
  const lonRes = parseCoord(query.lon!, -180, 180, "lon");
  if (!lonRes.ok) return lonRes;

  return {
    ok: true,
    value: {
      mode: "coords",
      port: null,
      lat: latRes.value,
      lon: lonRes.value,
    },
  };
}

const MS_TO_KNOTS = 1.943844;
const MAX_HARBOR_TELEMETRY_AGE_MS = 3 * 3_600_000;
const MAX_CLOCK_SKEW_MS = 10 * 60_000;

function isTelemetryFresh(observedIso: string, nowMs: number): boolean {
  const obsMs = Date.parse(observedIso);
  if (!Number.isFinite(obsMs)) return false;
  const ageMs = nowMs - obsMs;
  return ageMs >= -MAX_CLOCK_SKEW_MS && ageMs <= MAX_HARBOR_TELEMETRY_AGE_MS;
}

function msToKnots(ms: number | null): number | null {
  if (ms === null) return null;
  return roundTo(ms * MS_TO_KNOTS, 1);
}

/**
 * WMO Code 3700 Douglas Sea Scale (0..9) from significant wave height (m).
 */
function classifyDouglasSeaState(waveM: number | null): { code: number | null; label: string } {
  if (waveM === null) return { code: null, label: "UNKNOWN" };
  if (waveM === 0) return { code: 0, label: "CALM_GLASSY" };
  if (waveM <= 0.1) return { code: 1, label: "CALM_RIPPLED" };
  if (waveM <= 0.5) return { code: 2, label: "SMOOTH" };
  if (waveM <= 1.25) return { code: 3, label: "SLIGHT" };
  if (waveM <= 2.5) return { code: 4, label: "MODERATE" };
  if (waveM <= 4.0) return { code: 5, label: "ROUGH" };
  if (waveM <= 6.0) return { code: 6, label: "VERY_ROUGH" };
  if (waveM <= 9.0) return { code: 7, label: "HIGH" };
  if (waveM <= 14.0) return { code: 8, label: "VERY_HIGH" };
  return { code: 9, label: "PHENOMENAL" };
}

function classifyBeaufortNumber(windKnots: number | null): number | null {
  if (windKnots === null) return null;
  if (windKnots < 1) return 0;
  if (windKnots < 4) return 1;
  if (windKnots < 7) return 2;
  if (windKnots < 11) return 3;
  if (windKnots < 17) return 4;
  if (windKnots < 22) return 5;
  if (windKnots < 28) return 6;
  if (windKnots < 34) return 7;
  if (windKnots < 41) return 8;
  if (windKnots < 48) return 9;
  if (windKnots < 56) return 10;
  if (windKnots < 64) return 11;
  return 12;
}

export function computePortConditions(
  target: Extract<ParsedPortInput, { mode: "port" | "coords" }>,
  marine: MarineOceanWeatherData,
  tide: NoaaTideTelemetry | null,
  buoy: NoaaBuoyTelemetry | null,
  nowMs: number,
) {
  let risk = 0;
  const flags: string[] = [];

  // Enforce 3-hour freshness ceiling so stalled NDBC buoys or tide gauges never mask live storm forecasts
  const freshBuoy = buoy && isTelemetryFresh(buoy.observedAtUtc, nowMs) ? buoy : null;
  if (buoy !== null && freshBuoy === null) {
    flags.push("STALE_BUOY_TELEMETRY_IGNORED");
  }
  const freshTide = tide && isTelemetryFresh(tide.observedAtUtc, nowMs) ? tide : null;
  if (tide !== null && freshTide === null) {
    flags.push("STALE_TIDE_TELEMETRY_IGNORED");
  }

  // Prefer live buoy wave height when fresh, else MET Norway / NOAA WW3 ocean forecast
  const effectiveWaveM = freshBuoy?.waveHeightM ?? marine.waveHeightM;
  const maxWave24hM =
    marine.maxWaveHeight24hM !== null && effectiveWaveM !== null
      ? Math.max(marine.maxWaveHeight24hM, effectiveWaveM)
      : (marine.maxWaveHeight24hM ?? effectiveWaveM);

  const windSpeedKt = msToKnots(freshBuoy?.windSpeedMs ?? marine.windSpeedMs);
  const windGustKt = msToKnots(freshBuoy?.windGustMs ?? marine.windGustMs);
  const maxGust24hKt = msToKnots(marine.maxWindGust24hMs);
  const currentSpeedKt = msToKnots(marine.currentSpeedMs);

  const seaState = classifyDouglasSeaState(effectiveWaveM);
  const beaufort = classifyBeaufortNumber(windSpeedKt);

  // Pilot boarding & tug assistance wave thresholds (fail closed if wave height is missing)
  if (effectiveWaveM === null) {
    risk = Math.max(risk, 25);
    flags.push("MISSING_WAVE_HEIGHT_TELEMETRY");
  } else if (effectiveWaveM >= 4.0) {
    risk += 60;
    flags.push("ROUGH_SEAS_PILOT_BOARDING_HAZARD");
  } else if (effectiveWaveM >= 2.5) {
    risk += 30;
    flags.push("ELEVATED_SWELL_PILOT_CAUTION");
  }

  // Container gantry crane & harbor gale thresholds (fail closed if wind telemetry is missing)
  const checkGust = windGustKt ?? windSpeedKt;
  if (checkGust === null) {
    risk = Math.max(risk, 25);
    flags.push("MISSING_WIND_TELEMETRY");
  } else if (checkGust >= 45) {
    risk += 55;
    flags.push("GALE_GUSTS_CRANE_SUSPENSION_RISK");
  } else if (checkGust >= 34) {
    risk += 28;
    flags.push("STRONG_GUSTS_CRANE_CAUTION");
  }

  if (maxWave24hM !== null && maxWave24hM >= 3.5 && (effectiveWaveM ?? 0) < 3.5) {
    risk += 12;
    flags.push("DETERIORATING_24H_SEA_STATE");
  }
  if (maxGust24hKt !== null && maxGust24hKt >= 40 && (checkGust ?? 0) < 40) {
    risk += 12;
    flags.push("GALE_GUSTS_FORECAST_24H");
  }

  if (currentSpeedKt !== null && currentSpeedKt >= 2.5) {
    risk += 12;
    flags.push("STRONG_TIDAL_OR_OCEAN_CURRENT");
  }

  if (marine.fogAreaFractionPct !== null && marine.fogAreaFractionPct >= 50) {
    risk += 18;
    flags.push("MARINE_FOG_REDUCED_VISIBILITY");
  }

  const riskScore = Math.max(0, Math.min(100, Math.round(risk)));

  let seaAndWindCondition: SeaAndWindCondition = "CALM_TO_MODERATE";
  let riskTier: PortRiskTier = "LOW";

  if (
    riskScore >= 65 ||
    (effectiveWaveM !== null && effectiveWaveM >= 4.0) ||
    (checkGust !== null && checkGust >= 45)
  ) {
    seaAndWindCondition = "HIGH_SEAS_OR_GALE";
    riskTier = riskScore >= 80 ? "SEVERE" : "HIGH";
  } else if (riskScore >= 25) {
    seaAndWindCondition = "ELEVATED_SWELL_OR_WIND";
    riskTier = riskScore >= 45 ? "HIGH" : "MODERATE";
  }

  const sources = [marine.waveModelSource, "met_norway_locationforecast"];
  if (freshTide !== null) sources.push("noaa_coops_tides");
  if (freshBuoy !== null) sources.push("noaa_ndbc_buoy");

  return {
    port: target.port
      ? {
          locode: target.port.locode,
          name: target.port.name,
          country: target.port.country,
          approach_latitude: target.lat,
          approach_longitude: target.lon,
        }
      : {
          locode: null,
          name: "Custom Marine Approach Coordinates",
          country: null,
          approach_latitude: target.lat,
          approach_longitude: target.lon,
        },
    sea_and_wind_condition: seaAndWindCondition,
    port_risk_score: riskScore,
    risk_tier: riskTier,
    flags,
    sea_state: {
      significant_wave_height_m: effectiveWaveM !== null ? roundTo(effectiveWaveM, 2) : null,
      max_wave_height_24h_m: maxWave24hM !== null ? roundTo(maxWave24hM, 2) : null,
      swell_period_sec:
        (freshBuoy?.dominantWavePeriodSec ?? marine.swellMeanPeriodSec) !== null
          ? roundTo((freshBuoy?.dominantWavePeriodSec ?? marine.swellMeanPeriodSec)!, 1)
          : null,
      wave_from_direction_deg:
        marine.waveFromDirectionDeg !== null ? roundTo(marine.waveFromDirectionDeg, 0) : null,
      douglas_scale_code: seaState.code,
      douglas_scale_label: seaState.label,
      current_speed_kt: currentSpeedKt,
      current_to_direction_deg:
        marine.currentToDirectionDeg !== null ? roundTo(marine.currentToDirectionDeg, 0) : null,
      sea_surface_temp_c:
        (freshBuoy?.waterTempC ?? marine.seaTemperatureC) !== null
          ? roundTo((freshBuoy?.waterTempC ?? marine.seaTemperatureC)!, 1)
          : null,
    },
    wind_and_visibility: {
      wind_speed_kt: windSpeedKt,
      wind_gust_kt: windGustKt,
      max_wind_gust_24h_kt: maxGust24hKt,
      wind_from_direction_deg:
        marine.windFromDirectionDeg !== null ? roundTo(marine.windFromDirectionDeg, 0) : null,
      beaufort_number: beaufort,
      sea_level_pressure_hpa:
        (freshBuoy?.pressureHpa ?? marine.airPressureHpa) !== null
          ? roundTo((freshBuoy?.pressureHpa ?? marine.airPressureHpa)!, 1)
          : null,
      fog_area_fraction_pct:
        marine.fogAreaFractionPct !== null ? roundTo(marine.fogAreaFractionPct, 1) : null,
    },
    us_noaa_harbor_telemetry:
      freshTide !== null || freshBuoy !== null
        ? {
            coops_tide: freshTide
              ? {
                  station_id: freshTide.stationId,
                  station_name: freshTide.stationName,
                  observed_at: freshTide.observedAtUtc,
                  water_level_mllw_m: freshTide.waterLevelMllwMeters,
                }
              : null,
            ndbc_buoy: freshBuoy
              ? {
                  buoy_id: freshBuoy.buoyId,
                  observed_at: freshBuoy.observedAtUtc,
                  wave_height_m: freshBuoy.waveHeightM,
                  dominant_period_sec: freshBuoy.dominantWavePeriodSec,
                }
              : null,
          }
        : null,
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources,
      attributions: getAttributionsForSources(sources),
      disclaimer: WORLD_DISCLAIMER,
    },
  };
}
