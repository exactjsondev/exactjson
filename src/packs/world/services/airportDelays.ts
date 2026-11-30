import { WORLD_DISCLAIMER } from "../../../config/catalog/world";
import { haversineKm } from "../geoMath";
import {
  deriveFlightCategory,
  type FaaAirportDisruption,
  type FlightCategory,
  type SlimMetarObservation,
  type SlimSigmet,
  type SlimTafForecastPeriod,
  type SlimTafObservation,
} from "../providers/aviation";

export type DelayRiskTier = "NORMAL" | "MODERATE" | "HIGH" | "SEVERE";
export type FaaSourceStatus = "live" | "fallback_metar_only" | "not_applicable_non_us";
export type ForecastTrend6h = "IMPROVING" | "STABLE" | "DETERIORATING" | "UNKNOWN";

const SEVERE_WX_TOKEN_RE =
  /(?:^|\s)(?:[+-]?(?:TS(?:RA|SN|PL|GR|GS|DZ)?|FZRA|FZDZ|BLSN)|\+SN|SQ|FC|VA|DS|SS)(?=\s|$)/;
const METAR_HEADER_RE =
  /^(?:(?:METAR|SPECI)\s+)?[A-Z0-9]{4}\s+\d{6}Z(?:\s+(?:AUTO|COR))?\s+/;
const METAR_WX_TOKEN_RE =
  /^[+-]?(?:VC)?(?:(?:MI|PR|BC|DR|BL|SH|TS|FZ)*(?:DZ|RA|SN|SG|IC|PL|GR|GS|UP|FG))+$/;
const ICING_WX_RE = /(?:FZ|SN|PL|IC)/;

const FLIGHT_CAT_RANK: Record<FlightCategory, number> = {
  VFR: 0,
  MVFR: 1,
  IFR: 2,
  LIFR: 3,
  UNKNOWN: -1,
};

function parseObservedAtMs(raw: string | null | undefined): number | null {
  if (!raw) return null;
  const trimmed = raw.trim();
  if (!trimmed) return null;
  const normalized = /^\d{4}-\d{2}-\d{2} \d{2}:\d{2}:\d{2}(?:\.\d+)?$/.test(trimmed)
    ? `${trimmed.replace(" ", "T")}Z`
    : trimmed;
  const ms = Date.parse(normalized);
  return Number.isFinite(ms) ? ms : null;
}

function hasIcingWeather(wxString: string | null | undefined, rawPreRmk: string): boolean {
  if (wxString && wxString.trim().length > 0) {
    return ICING_WX_RE.test(wxString);
  }
  if (!rawPreRmk.trim()) return false;
  const body = rawPreRmk.trim().replace(METAR_HEADER_RE, "");
  for (const token of body.split(/\s+/)) {
    if (METAR_WX_TOKEN_RE.test(token) && ICING_WX_RE.test(token)) {
      return true;
    }
  }
  return false;
}

function pickWorseCategory(
  current: FlightCategory | null,
  candidate: FlightCategory
): FlightCategory | null {
  if (candidate === "UNKNOWN") return current;
  if (current === null || FLIGHT_CAT_RANK[candidate] > FLIGHT_CAT_RANK[current]) {
    return candidate;
  }
  return current;
}

interface DecodedTafSummary {
  available: boolean;
  trend_6h: ForecastTrend6h;
  worst_category_6h: FlightCategory | null;
  worst_category_12h: FlightCategory | null;
  prob30_worst_category_6h: FlightCategory | null;
  max_wind_gust_6h_kt: number | null;
  severe_wx_6h: string[];
  low_level_wind_shear_6h: boolean;
}

function summarizeTafForecast(
  fcsts: readonly SlimTafForecastPeriod[],
  currentFlightCategory: FlightCategory,
  nowMs: number
): DecodedTafSummary {
  const horizon6hMs = nowMs + 6 * 3_600_000;
  const horizon12hMs = nowMs + 12 * 3_600_000;

  const overlapping12h = fcsts.filter((p) => p.timeToMs > nowMs && p.timeFromMs < horizon12hMs);
  if (overlapping12h.length === 0) {
    return {
      available: false,
      trend_6h: "UNKNOWN",
      worst_category_6h: null,
      worst_category_12h: null,
      prob30_worst_category_6h: null,
      max_wind_gust_6h_kt: null,
      severe_wx_6h: [],
      low_level_wind_shear_6h: false,
    };
  }

  let worstCategory6h: FlightCategory | null = null;
  let worstCategory12h: FlightCategory | null = null;
  let prob30WorstCategory6h: FlightCategory | null = null;
  let maxWindGust6hKt: number | null = null;
  const severeWxSet = new Set<string>();
  let lowLevelWindShear6h = false;

  const highConf6h: Array<{ period: SlimTafForecastPeriod; cat: FlightCategory }> = [];

  for (const period of overlapping12h) {
    const in6h = period.timeFromMs < horizon6hMs;
    const isLowProb = period.probability !== null && period.probability < 40;
    const cat = deriveFlightCategory(null, period.ceilingFtAgl, period.visibilitySm);

    if (!isLowProb) {
      worstCategory12h = pickWorseCategory(worstCategory12h, cat);
      if (in6h) {
        highConf6h.push({ period, cat });
        worstCategory6h = pickWorseCategory(worstCategory6h, cat);
        if (period.windGustKt !== null) {
          maxWindGust6hKt =
            maxWindGust6hKt === null
              ? period.windGustKt
              : Math.max(maxWindGust6hKt, period.windGustKt);
        }
        if (period.wxString) {
          for (const tok of period.wxString.trim().split(/\s+/)) {
            if (tok && SEVERE_WX_TOKEN_RE.test(tok) && severeWxSet.size < 10) {
              severeWxSet.add(tok);
            }
          }
        }
        if (
          (period.wshearSpdKt !== null && period.wshearSpdKt > 0) ||
          (period.wshearHgt !== null && period.wshearHgt > 0)
        ) {
          lowLevelWindShear6h = true;
        }
      }
    } else if (in6h) {
      prob30WorstCategory6h = pickWorseCategory(prob30WorstCategory6h, cat);
    }
  }

  let trend6h: ForecastTrend6h = "UNKNOWN";
  if (currentFlightCategory !== "UNKNOWN" && worstCategory6h !== null) {
    const curRank = FLIGHT_CAT_RANK[currentFlightCategory];
    const worstRank = FLIGHT_CAT_RANK[worstCategory6h];
    if (worstRank > curRank) {
      trend6h = "DETERIORATING";
    } else if (worstRank < curRank) {
      trend6h = "IMPROVING";
    } else {
      // Worst 6h matches current category: check if prevailing conditions genuinely improve by end of 6h window
      let latestPrevailing: { period: SlimTafForecastPeriod; cat: FlightCategory } | null = null;
      for (const item of highConf6h) {
        if (
          item.cat !== "UNKNOWN" &&
          item.period.fcstChange !== "TEMPO" &&
          item.period.fcstChange !== "PROB"
        ) {
          if (
            !latestPrevailing ||
            item.period.timeFromMs >= latestPrevailing.period.timeFromMs
          ) {
            latestPrevailing = item;
          }
        }
      }

      if (latestPrevailing && FLIGHT_CAT_RANK[latestPrevailing.cat] < curRank) {
        const probeMs = Math.min(horizon6hMs, latestPrevailing.period.timeToMs) - 1;
        const stillDegradedAtEnd = highConf6h.some(
          (item) =>
            item.cat !== "UNKNOWN" &&
            item.period.timeFromMs <= probeMs &&
            item.period.timeToMs > probeMs &&
            FLIGHT_CAT_RANK[item.cat] >= curRank
        );
        trend6h = stillDegradedAtEnd ? "STABLE" : "IMPROVING";
      } else {
        trend6h = "STABLE";
      }
    }
  }

  return {
    available: true,
    trend_6h: trend6h,
    worst_category_6h: worstCategory6h,
    worst_category_12h: worstCategory12h,
    prob30_worst_category_6h: prob30WorstCategory6h,
    max_wind_gust_6h_kt: maxWindGust6hKt,
    severe_wx_6h: Array.from(severeWxSet),
    low_level_wind_shear_6h: lowLevelWindShear6h,
  };
}

export interface ResolvedAirportMeta {
  iata: string | null;
  icao: string;
  name: string | null;
  country: string | null;
  lat: number | null;
  lon: number | null;
}

export function computeAirportDelays(
  airport: ResolvedAirportMeta,
  metar: SlimMetarObservation | null,
  taf: SlimTafObservation | string | null,
  allSigmets: readonly SlimSigmet[],
  faaStatus: FaaSourceStatus,
  faaDisruptions: readonly FaaAirportDisruption[],
  nowMs: number
) {
  const tafObj: SlimTafObservation | null =
    typeof taf === "string" ? { rawTaf: taf, fcsts: [] } : taf;
  const rawTaf = tafObj?.rawTaf ?? null;

  const flightCategory = metar
    ? deriveFlightCategory(metar.reportedFlightCategory, metar.ceilingFtAgl, metar.visibilitySm)
    : "UNKNOWN";

  let score = 0;
  const flags: string[] = [];

  const hasClosure = faaDisruptions.some((d) => d.category === "AIRPORT_CLOSURE");
  const hasGroundStop = faaDisruptions.some((d) => d.category === "GROUND_STOP");
  const hasGdp = faaDisruptions.some((d) => d.category === "GROUND_DELAY_PROGRAM");
  const hasArrDepDelay = faaDisruptions.some((d) => d.category === "ARRIVAL_DEPARTURE_DELAY");

  // Note: LAX and other hubs often publish partial GA NOTAMs under "Airport Closures" ("CLSD TO NON SKED TRANSIENT GA");
  // distinguish full commercial closure from GA-only PPR notices.
  const isGaOnlyClosure =
    hasClosure &&
    faaDisruptions
      .filter((d) => d.category === "AIRPORT_CLOSURE")
      .every((d) => /NON\s*SKED|TRANSIENT\s*GA|PPR/i.test(d.reason ?? ""));

  if (hasClosure && !isGaOnlyClosure) {
    score += 95;
    flags.push("AIRPORT_CLOSED");
  } else if (isGaOnlyClosure) {
    score += 10;
    flags.push("FAA_GA_OR_PARTIAL_RESTRICTION");
  }

  if (hasGroundStop) {
    score += 85;
    flags.push("FAA_GROUND_STOP");
  }
  if (hasGdp) {
    score += 45;
    flags.push("FAA_GROUND_DELAY_PROGRAM");
  }
  if (hasArrDepDelay) {
    score += 35;
    flags.push("FAA_ARRIVAL_DEPARTURE_DELAY");
  }
  if (faaStatus === "fallback_metar_only") {
    flags.push("FAA_NAS_FALLBACK_METAR_ONLY");
  }

  if (flightCategory === "LIFR") {
    score += 55;
    flags.push("FLIGHT_CAT_LIFR");
  } else if (flightCategory === "IFR") {
    score += 35;
    flags.push("FLIGHT_CAT_IFR");
  } else if (flightCategory === "MVFR") {
    score += 15;
    flags.push("FLIGHT_CAT_MVFR");
  } else if (flightCategory === "UNKNOWN") {
    score += 25;
    flags.push("FLIGHT_CAT_UNKNOWN");
  }

  const wspd = metar?.windSpeedKt ?? 0;
  const wgst = metar?.windGustKt ?? 0;
  if (wgst >= 35 || wspd >= 28) {
    score += 25;
    flags.push("HIGH_SURFACE_WINDS");
  } else if (wgst >= 25 || wspd >= 20) {
    score += 10;
    flags.push("GUSTY_WINDS");
  }

  const rawPreRmk = metar?.rawMetar ? (metar.rawMetar.split(/\sRMK\s/)[0] ?? "") : "";
  const wxProbe = metar?.wxString ?? rawPreRmk;
  if (SEVERE_WX_TOKEN_RE.test(wxProbe)) {
    score += 25;
    flags.push("CONVECTIVE_OR_WINTER_WX");
  }

  const observedAtMs = parseObservedAtMs(metar?.observedAt);
  const observedAgeMinutes =
    observedAtMs !== null ? Math.max(0, Math.round((nowMs - observedAtMs) / 60_000)) : null;
  if (observedAgeMinutes !== null && observedAgeMinutes > 90) {
    flags.push("STALE_METAR_OVER_90M");
  }

  const rawSpread =
    metar && metar.tempC !== null && metar.dewpointC !== null
      ? Math.round((metar.tempC - metar.dewpointC) * 10) / 10
      : null;
  const dewpointSpreadC = rawSpread === 0 ? 0 : rawSpread;
  const fogRisk = dewpointSpreadC !== null ? dewpointSpreadC <= 2.0 : null;
  const icingWxPresent = hasIcingWeather(metar?.wxString, rawPreRmk);
  let surfaceIcingRisk: boolean | null = null;
  if (metar && metar.tempC !== null) {
    if (metar.tempC > 2.0) {
      surfaceIcingRisk = false;
    } else if (icingWxPresent) {
      surfaceIcingRisk = true;
    } else if (dewpointSpreadC !== null) {
      surfaceIcingRisk = dewpointSpreadC <= 3.0;
    }
  }

  const lat = airport.lat ?? metar?.lat ?? null;
  const lon = airport.lon ?? metar?.lon ?? null;
  const nearbySigmets: Array<{
    fir_id: string;
    hazard: string;
    qualifier: string | null;
    base_ft: number | null;
    top_ft: number | null;
    distance_km: number;
  }> = [];

  if (lat !== null && lon !== null) {
    for (const sig of allSigmets) {
      const dist = haversineKm(lat, lon, sig.centroidLat, sig.centroidLon);
      if (dist <= 250) {
        nearbySigmets.push({
          fir_id: sig.firId,
          hazard: sig.hazard,
          qualifier: sig.qualifier,
          base_ft: sig.baseFt,
          top_ft: sig.topFt,
          distance_km: Math.round(dist * 10) / 10,
        });
      }
    }
    nearbySigmets.sort((a, b) => a.distance_km - b.distance_km);
  }

  if (nearbySigmets.length > 0) {
    score += 15;
    flags.push("NEARBY_ACTIVE_SIGMET");
  }

  const currentDelayRiskScore = Math.max(0, Math.min(100, Math.round(score)));
  const currentSevere =
    (hasClosure && !isGaOnlyClosure) || hasGroundStop || currentDelayRiskScore >= 80;

  const forecastTaf = summarizeTafForecast(tafObj?.fcsts ?? [], flightCategory, nowMs);
  if (
    forecastTaf.trend_6h === "DETERIORATING" &&
    (forecastTaf.worst_category_6h === "IFR" || forecastTaf.worst_category_6h === "LIFR")
  ) {
    score += 12;
    flags.push("FORECAST_DETERIORATING_IFR");
  }
  if (forecastTaf.low_level_wind_shear_6h) {
    score += 10;
    flags.push("TAF_LOW_LEVEL_WIND_SHEAR");
  }

  const delayRiskScore = Math.max(0, Math.min(100, Math.round(score)));
  let delayRiskTier: DelayRiskTier;
  if ((hasClosure && !isGaOnlyClosure) || hasGroundStop || delayRiskScore >= 80) {
    delayRiskTier = "SEVERE";
  } else if (delayRiskScore >= 45) {
    delayRiskTier = "HIGH";
  } else if (delayRiskScore >= 20) {
    delayRiskTier = "MODERATE";
  } else {
    delayRiskTier = "NORMAL";
  }

  // Future TAF risk bumps score/flags, but never auto-flips dispatch_go solely on a future forecast.
  const dispatchGo =
    !currentSevere &&
    flightCategory !== "LIFR" &&
    flightCategory !== "UNKNOWN" &&
    !hasGroundStop &&
    !(hasClosure && !isGaOnlyClosure);

  const sources = ["noaa_awc_metar", "noaa_awc_taf", "noaa_awc_isigmet"];
  if (faaStatus === "live") {
    sources.push("faa_nas");
  }

  return {
    airport: {
      iata: airport.iata,
      icao: airport.icao,
      name: airport.name ?? metar?.stationName ?? airport.icao,
      country: airport.country,
      latitude: lat,
      longitude: lon,
    },
    flight_category: flightCategory,
    delay_risk_score: delayRiskScore,
    delay_risk_tier: delayRiskTier,
    dispatch_go: dispatchGo,
    flags,
    weather: {
      observed_at: metar?.observedAt ?? null,
      observed_age_minutes: observedAgeMinutes,
      temp_c: metar?.tempC ?? null,
      dewpoint_c: metar?.dewpointC ?? null,
      dewpoint_spread_c: dewpointSpreadC,
      fog_risk: fogRisk,
      surface_icing_risk: surfaceIcingRisk,
      wind_dir_deg: metar?.windDirDeg ?? null,
      wind_speed_kt: metar?.windSpeedKt ?? null,
      wind_gust_kt: metar?.windGustKt ?? null,
      visibility_sm: metar?.visibilitySm ?? null,
      ceiling_ft_agl: metar?.ceilingFtAgl ?? null,
      altimeter_hpa: metar?.altimeterHpa ?? null,
      wx_string: metar?.wxString ?? null,
      raw_metar: metar?.rawMetar ?? null,
      taf_available: rawTaf !== null,
      raw_taf: rawTaf,
    },
    forecast_taf: forecastTaf,
    faa_nas: {
      source_status: faaStatus,
      ground_stop: faaStatus === "fallback_metar_only" ? null : hasGroundStop,
      airport_closed:
        faaStatus === "fallback_metar_only" ? null : hasClosure && !isGaOnlyClosure,
      ground_delay_program: faaStatus === "fallback_metar_only" ? null : hasGdp,
      disruptions: faaDisruptions.map((d) => ({
        category: d.category,
        reason: d.reason,
        avg_delay: d.avgDelay,
        max_delay: d.maxDelay,
        end_or_reopen: d.endOrReopen,
      })),
    },
    nearby_sigmets: nearbySigmets.slice(0, 5),
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources,
      disclaimer: WORLD_DISCLAIMER,
    },
  };
}
