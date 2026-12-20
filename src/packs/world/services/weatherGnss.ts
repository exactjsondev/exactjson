import { getAttributionsForSources } from "../../../config/attributions";
import { WORLD_DISCLAIMER } from "../../../config/catalog/world";
import type { SwpcSpaceWeatherBundle, ThermosphereDragData } from "../providers/spaceWeather";

export type DisturbanceLevel = "NOMINAL" | "ELEVATED" | "SEVERE";
export type LeoDragRegime = "LOW" | "MODERATE" | "ELEVATED" | "EXTREME";
export type MagneticZone =
  | "AURORAL_HIGH_LAT"
  | "MID_LATITUDE"
  | "EQUATORIAL_SCINTILLATION"
  | "GLOBAL_DEFAULT";

export function computeWeatherGnss(
  lat: number | null,
  swpc: SwpcSpaceWeatherBundle,
  drag: ThermosphereDragData,
  nowMs: number,
) {
  const absLat = lat !== null ? Math.abs(lat) : null;
  const magneticZone: MagneticZone =
    absLat === null
      ? "GLOBAL_DEFAULT"
      : absLat >= 55
        ? "AURORAL_HIGH_LAT"
        : absLat <= 20
          ? "EQUATORIAL_SCINTILLATION"
          : "MID_LATITUDE";

  const flags: string[] = [];
  let risk = 0;

  // High-latitude auroral zones suffer ionospheric RTK phase lock loss at lower Kp thresholds
  const kpElevated = magneticZone === "AURORAL_HIGH_LAT" ? 4.0 : 5.0;
  const kpSevere = magneticZone === "AURORAL_HIGH_LAT" ? 5.5 : 7.0;

  let rtkGnssImpact: DisturbanceLevel = "NOMINAL";
  if (swpc.kpCurrent >= kpSevere || swpc.gCurrent >= 3 || swpc.sCurrent >= 3) {
    rtkGnssImpact = "SEVERE";
    risk += 60;
    flags.push("SEVERE_GNSS_IONOSPHERIC_STORM");
  } else if (
    swpc.kpCurrent >= kpElevated ||
    swpc.gCurrent >= 1 ||
    swpc.sCurrent >= 2 ||
    (magneticZone === "EQUATORIAL_SCINTILLATION" && (swpc.kpCurrent >= 4.5 || swpc.rCurrent >= 2))
  ) {
    rtkGnssImpact = "ELEVATED";
    risk += 30;
    flags.push("ELEVATED_RTK_GPS_DRIFT_RISK");
  }

  let compassImpact: DisturbanceLevel = "NOMINAL";
  const bz = swpc.imfBzGsmNt ?? 0;
  if (swpc.kpCurrent >= 6.5 || swpc.gCurrent >= 3 || (bz <= -15 && swpc.kpCurrent >= 5)) {
    compassImpact = "SEVERE";
    risk += 30;
    flags.push("GEOMAGNETIC_COMPASS_INTERFERENCE");
  } else if (swpc.kpCurrent >= 5.0 || swpc.gCurrent >= 1 || bz <= -10) {
    compassImpact = "ELEVATED";
    risk += 15;
    flags.push("SOUTHWARD_IMF_OR_MINOR_STORM");
  }

  let hfCommsImpact: DisturbanceLevel = "NOMINAL";
  if (swpc.rCurrent >= 3) {
    hfCommsImpact = "SEVERE";
    risk += 25;
    flags.push("HF_RADIO_BLACKOUT_R3_PLUS");
  } else if (swpc.rCurrent >= 1 || (swpc.rMajorProb24h ?? 0) >= 25) {
    hfCommsImpact = "ELEVATED";
    risk += 10;
    flags.push("RADIO_BLACKOUT_WATCH");
  }

  let satcomImpact: DisturbanceLevel = "NOMINAL";
  if (swpc.sCurrent >= 3 || swpc.gCurrent >= 4) {
    satcomImpact = "SEVERE";
    risk += 20;
    if (swpc.sCurrent >= 3) {
      flags.push("SOLAR_RADIATION_STORM_S3_PLUS");
    }
    if (swpc.gCurrent >= 4) {
      flags.push("GEOMAGNETIC_STORM_G4_PLUS");
    }
  } else if (swpc.sCurrent >= 1 || swpc.rCurrent >= 2 || swpc.gCurrent >= 2) {
    satcomImpact = "ELEVATED";
    risk += 10;
  }

  let leoDragRegime: LeoDragRegime = "LOW";
  const f107 = drag.f107ObsSfu;
  if (f107 >= 200 || swpc.gCurrent >= 3) {
    leoDragRegime = "EXTREME";
  } else if (f107 >= 145 || swpc.gCurrent >= 2) {
    leoDragRegime = "ELEVATED";
  } else if (f107 >= 95 || swpc.gCurrent >= 1) {
    leoDragRegime = "MODERATE";
  }

  const riskScore = Math.max(5, Math.min(100, Math.round(risk || 8)));
  const sources = ["noaa_swpc", drag.source];

  return {
    latitude_context: {
      latitude: lat,
      magnetic_zone: magneticZone,
    },
    disturbance_levels: {
      rtk_gnss_impact: rtkGnssImpact,
      magnetometer_compass_impact: compassImpact,
      hf_comms_impact: hfCommsImpact,
      satcom_impact: satcomImpact,
      leo_drag_regime: leoDragRegime,
    },
    risk_score: riskScore,
    flags,
    noaa_scales: {
      current: {
        r_radio_blackout: swpc.rCurrent,
        s_solar_radiation: swpc.sCurrent,
        g_geomagnetic_storm: swpc.gCurrent,
      },
      next_24h_forecast: {
        g_geomagnetic_max: swpc.gNext24hMax,
        r_minor_prob_pct: swpc.rMinorProb24h,
        r_major_prob_pct: swpc.rMajorProb24h,
        s_prob_pct: swpc.sProb24h,
      },
    },
    geomagnetic_and_solar_wind: {
      kp_current: swpc.kpCurrent,
      kp_max_next_24h: swpc.kpMaxNext24h,
      solar_wind_speed_kms: swpc.solarWindSpeedKms,
      imf_bt_nt: swpc.imfBtNt,
      imf_bz_gsm_nt: swpc.imfBzGsmNt,
    },
    thermosphere_drag: {
      obs_date: drag.obsDate,
      f107_obs_sfu: drag.f107ObsSfu,
    },
    recent_alerts: swpc.recentAlerts.map((a) => ({
      product_id: a.productId,
      issued_at: a.issuedAt,
      headline: a.headline,
    })),
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources,
      attributions: getAttributionsForSources(sources),
      disclaimer: WORLD_DISCLAIMER,
    },
  };
}
