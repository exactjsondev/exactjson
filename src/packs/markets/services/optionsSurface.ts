import { DISCLAIMER } from "../../../config/catalog";
import type {
  DeribitOptionContract,
  OptionsCurrency,
  OptionsExpirySlice,
  OptionsGammaStrike,
  OptionsGexSummary,
  OptionsStrikeWall,
  OptionsSurfaceResponse,
  SkewRegime,
  VolTermStructure,
} from "../../../types";

const MIN_BLACK76_DTE_DAYS = 0.25;
const DELTA_25_MIN = 0.15;
const DELTA_25_MAX = 0.38;

function round(val: number, decimals: number): number {
  const factor = 10 ** decimals;
  return Math.round(val * factor) / factor;
}

function erfApprox(x: number): number {
  const sign = x < 0 ? -1 : 1;
  const ax = Math.abs(x);
  const t = 1 / (1 + 0.3275911 * ax);
  const poly =
    ((((1.061405429 * t - 1.453152027) * t + 1.421413741) * t - 0.284496736) * t + 0.254829592) * t;
  const y = 1 - poly * Math.exp(-ax * ax);
  return sign * y;
}

export function normCdf(x: number): number {
  return 0.5 * (1 + erfApprox(x / Math.SQRT2));
}

export function normPdf(x: number): number {
  return Math.exp(-0.5 * x * x) / Math.sqrt(2 * Math.PI);
}

export function computeBlack76Greeks(
  forward: number,
  strike: number,
  ivPct: number,
  dteDays: number,
  optionType: "C" | "P"
): { delta: number; gamma: number } | null {
  if (
    !Number.isFinite(forward) ||
    !Number.isFinite(strike) ||
    !Number.isFinite(ivPct) ||
    !Number.isFinite(dteDays) ||
    forward <= 0 ||
    strike <= 0 ||
    ivPct <= 0 ||
    dteDays < MIN_BLACK76_DTE_DAYS
  ) {
    return null;
  }

  const timeYears = dteDays / 365;
  const sigma = ivPct / 100;
  const volSqrtT = sigma * Math.sqrt(timeYears);
  if (!Number.isFinite(volSqrtT) || volSqrtT <= 0) return null;

  const d1 = (Math.log(forward / strike) + 0.5 * sigma * sigma * timeYears) / volSqrtT;
  const cdf = normCdf(d1);
  const delta = optionType === "C" ? cdf : cdf - 1;
  const gamma = normPdf(d1) / (forward * volSqrtT);

  if (!Number.isFinite(delta) || !Number.isFinite(gamma)) return null;
  return { delta, gamma };
}

function median(values: number[]): number | null {
  if (values.length === 0) return null;
  const sorted = [...values].sort((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return sorted.length % 2 === 1
    ? sorted[mid]!
    : (sorted[mid - 1]! + sorted[mid]!) / 2;
}

function computeMaxPainStrike(contracts: DeribitOptionContract[], spot: number): number | null {
  const withOi = contracts.filter((c) => c.openInterest > 0);
  if (withOi.length === 0) return null;

  const strikes = Array.from(new Set(withOi.map((c) => c.strike))).sort((a, b) => a - b);
  let bestStrike: number | null = null;
  let bestPayout = Number.POSITIVE_INFINITY;

  for (const candidate of strikes) {
    let payout = 0;
    for (const c of withOi) {
      if (c.optionType === "C" && candidate > c.strike) {
        payout += (candidate - c.strike) * c.openInterest;
      } else if (c.optionType === "P" && c.strike > candidate) {
        payout += (c.strike - candidate) * c.openInterest;
      }
    }
    if (
      payout < bestPayout ||
      (payout === bestPayout &&
        bestStrike !== null &&
        Math.abs(candidate - spot) < Math.abs(bestStrike - spot))
    ) {
      bestPayout = payout;
      bestStrike = candidate;
    }
  }

  return bestStrike;
}

function computeTopWalls(
  contracts: DeribitOptionContract[],
  optionType: "C" | "P",
  spot: number,
  topN = 3
): OptionsStrikeWall[] {
  const byStrike = new Map<number, number>();
  for (const c of contracts) {
    if (c.optionType !== optionType || c.openInterest <= 0) continue;
    byStrike.set(c.strike, (byStrike.get(c.strike) ?? 0) + c.openInterest);
  }

  return Array.from(byStrike.entries())
    .sort((a, b) => b[1] - a[1] || a[0] - b[0])
    .slice(0, topN)
    .map(([strike, oi]) => ({
      strike,
      open_interest: round(oi, 2),
      open_interest_usd: round(oi * spot, 2),
      distance_from_spot_pct: spot > 0 ? round(((strike - spot) / spot) * 100, 2) : null,
    }));
}

function computeExpirySlice(
  expiryCode: string,
  expiryMs: number,
  expiryIso: string,
  contracts: DeribitOptionContract[],
  spot: number,
  nowMs: number
): OptionsExpirySlice {
  const dteDays = round(Math.max(0, (expiryMs - nowMs) / 86_400_000), 2);
  const expiryForwards = contracts
    .map((c) => c.underlyingPrice)
    .filter((v): v is number => v !== null && v > 0);
  const forwardPrice = median(expiryForwards) ?? spot;

  let callOi = 0;
  let putOi = 0;
  for (const c of contracts) {
    if (c.optionType === "C") callOi += c.openInterest;
    else putOi += c.openInterest;
  }

  // ATM strike & IV (closest strike to spot that has valid markIvPct)
  const ivContracts = contracts.filter((c) => c.markIvPct !== null);
  let atmStrike: number | null = null;
  let atmIvPct: number | null = null;

  if (ivContracts.length > 0) {
    let minDist = Number.POSITIVE_INFINITY;
    for (const c of ivContracts) {
      const dist = Math.abs(c.strike - spot);
      if (dist < minDist) {
        minDist = dist;
        atmStrike = c.strike;
      }
    }
    if (atmStrike !== null) {
      const atStrike = ivContracts.filter((c) => c.strike === atmStrike);
      const sumIv = atStrike.reduce((acc, c) => acc + (c.markIvPct ?? 0), 0);
      atmIvPct = round(sumIv / atStrike.length, 2);
    }
  }

  const impliedMovePct =
    atmIvPct !== null ? round((atmIvPct / 100) * Math.sqrt(dteDays / 365) * 100, 2) : null;

  // ~10% OTM Put minus ~10% OTM Call skew (classic fixed-moneyness proxy)
  const targetPutStrike = spot * 0.9;
  const targetCallStrike = spot * 1.1;

  let bestPut: DeribitOptionContract | null = null;
  let bestPutDist = Number.POSITIVE_INFINITY;
  let bestCall: DeribitOptionContract | null = null;
  let bestCallDist = Number.POSITIVE_INFINITY;

  for (const c of ivContracts) {
    if (c.optionType === "P" && c.strike >= spot * 0.8 && c.strike <= spot * 0.97) {
      const dist = Math.abs(c.strike - targetPutStrike);
      if (dist < bestPutDist) {
        bestPutDist = dist;
        bestPut = c;
      }
    } else if (c.optionType === "C" && c.strike >= spot * 1.03 && c.strike <= spot * 1.2) {
      const dist = Math.abs(c.strike - targetCallStrike);
      if (dist < bestCallDist) {
        bestCallDist = dist;
        bestCall = c;
      }
    }
  }

  const otmSkewIvPts =
    bestPut?.markIvPct != null && bestCall?.markIvPct != null
      ? round(bestPut.markIvPct - bestCall.markIvPct, 2)
      : null;

  // Black-76 25-delta risk reversal (iv_25p - iv_25c) and butterfly convexity
  let rr25IvPts: number | null = null;
  let bf25IvPts: number | null = null;

  if (dteDays >= MIN_BLACK76_DTE_DAYS && forwardPrice > 0) {
    let best25Put: { contract: DeribitOptionContract; absDelta: number; deltaDist: number } | null =
      null;
    let best25Call: {
      contract: DeribitOptionContract;
      absDelta: number;
      deltaDist: number;
    } | null = null;

    for (const c of ivContracts) {
      if (c.markIvPct === null || c.markIvPct <= 0) continue;
      const greeks = computeBlack76Greeks(forwardPrice, c.strike, c.markIvPct, dteDays, c.optionType);
      if (!greeks) continue;

      const absDelta = Math.abs(greeks.delta);
      const deltaDist = Math.abs(absDelta - 0.25);
      if (c.optionType === "P") {
        if (
          !best25Put ||
          deltaDist < best25Put.deltaDist ||
          (deltaDist === best25Put.deltaDist &&
            Math.abs(c.strike - forwardPrice) < Math.abs(best25Put.contract.strike - forwardPrice))
        ) {
          best25Put = { contract: c, absDelta, deltaDist };
        }
      } else {
        if (
          !best25Call ||
          deltaDist < best25Call.deltaDist ||
          (deltaDist === best25Call.deltaDist &&
            Math.abs(c.strike - forwardPrice) < Math.abs(best25Call.contract.strike - forwardPrice))
        ) {
          best25Call = { contract: c, absDelta, deltaDist };
        }
      }
    }

    const validPut25 =
      best25Put !== null &&
      best25Put.absDelta >= DELTA_25_MIN &&
      best25Put.absDelta <= DELTA_25_MAX &&
      best25Put.contract.markIvPct !== null;
    const validCall25 =
      best25Call !== null &&
      best25Call.absDelta >= DELTA_25_MIN &&
      best25Call.absDelta <= DELTA_25_MAX &&
      best25Call.contract.markIvPct !== null;

    if (validPut25 && validCall25) {
      const iv25P = best25Put!.contract.markIvPct!;
      const iv25C = best25Call!.contract.markIvPct!;
      rr25IvPts = round(iv25P - iv25C, 2);
      if (atmIvPct !== null) {
        bf25IvPts = round(0.5 * (iv25P + iv25C) - atmIvPct, 2);
      }
    }
  }

  return {
    expiry_code: expiryCode,
    expiry_iso: expiryIso,
    dte_days: dteDays,
    forward_price: round(forwardPrice, 2),
    contract_count: contracts.length,
    atm_strike: atmStrike,
    atm_iv_pct: atmIvPct,
    implied_move_pct: impliedMovePct,
    call_oi: round(callOi, 2),
    put_oi: round(putOi, 2),
    put_call_oi_ratio: callOi > 0 ? round(putOi / callOi, 4) : null,
    otm_skew_iv_pts: otmSkewIvPts,
    rr25_iv_pts: rr25IvPts,
    bf25_iv_pts: bf25IvPts,
  };
}

function compute30dVarianceInterpIv(ivSlices: readonly OptionsExpirySlice[]): number | null {
  const valid = ivSlices.filter(
    (s) => s.dte_days >= MIN_BLACK76_DTE_DAYS && s.atm_iv_pct !== null && s.atm_iv_pct > 0
  );
  let lower: OptionsExpirySlice | null = null;
  let upper: OptionsExpirySlice | null = null;

  for (const s of valid) {
    if (s.dte_days <= 30 && (!lower || s.dte_days > lower.dte_days)) {
      lower = s;
    }
    if (s.dte_days >= 30 && (!upper || s.dte_days < upper.dte_days)) {
      upper = s;
    }
  }

  if (!lower || !upper || lower.atm_iv_pct === null || upper.atm_iv_pct === null) {
    return null;
  }
  if (lower.dte_days === upper.dte_days) {
    return lower.atm_iv_pct;
  }

  const t1 = lower.dte_days / 365;
  const t2 = upper.dte_days / 365;
  const t30 = 30 / 365;
  const w1 = (lower.atm_iv_pct / 100) ** 2 * t1;
  const w2 = (upper.atm_iv_pct / 100) ** 2 * t2;
  const alpha = (t30 - t1) / (t2 - t1);
  const w30 = w1 + alpha * (w2 - w1);
  if (!Number.isFinite(w30) || w30 <= 0) return null;
  return round(Math.sqrt(w30 / t30) * 100, 2);
}

function computeExpiryGex(
  contracts: readonly DeribitOptionContract[],
  forward: number,
  spot: number,
  dteDays: number
): OptionsGexSummary | null {
  if (dteDays < MIN_BLACK76_DTE_DAYS || forward <= 0) return null;

  const byStrike = new Map<
    number,
    { callGammaUsd: number; putGammaUsd: number; callOi: number; putOi: number }
  >();
  let computedContracts = 0;

  for (const c of contracts) {
    if (c.openInterest <= 0 || c.markIvPct === null || c.markIvPct <= 0) continue;
    const greeks = computeBlack76Greeks(forward, c.strike, c.markIvPct, dteDays, c.optionType);
    if (!greeks) continue;

    computedContracts += 1;
    const dollarGamma = c.openInterest * greeks.gamma * forward * forward * 0.01;
    const acc = byStrike.get(c.strike) ?? {
      callGammaUsd: 0,
      putGammaUsd: 0,
      callOi: 0,
      putOi: 0,
    };
    if (c.optionType === "C") {
      acc.callGammaUsd += dollarGamma;
      acc.callOi += c.openInterest;
    } else {
      acc.putGammaUsd += dollarGamma;
      acc.putOi += c.openInterest;
    }
    byStrike.set(c.strike, acc);
  }

  if (computedContracts === 0) return null;

  let totalNet = 0;
  let totalGross = 0;
  const strikes: OptionsGammaStrike[] = [];

  for (const [strike, acc] of byStrike.entries()) {
    const net = acc.callGammaUsd - acc.putGammaUsd;
    const gross = acc.callGammaUsd + acc.putGammaUsd;
    totalNet += net;
    totalGross += gross;
    strikes.push({
      strike,
      net_gamma_usd_per_1pct: round(net, 2),
      gross_gamma_usd_per_1pct: round(gross, 2),
      call_oi: round(acc.callOi, 2),
      put_oi: round(acc.putOi, 2),
      distance_from_spot_pct: spot > 0 ? round(((strike - spot) / spot) * 100, 2) : null,
    });
  }

  strikes.sort(
    (a, b) => b.gross_gamma_usd_per_1pct - a.gross_gamma_usd_per_1pct || a.strike - b.strike
  );

  return {
    convention: "CALL_MINUS_PUT_OI_GAMMA",
    forward_price: round(forward, 2),
    net_call_minus_put_usd_per_1pct: round(totalNet, 2),
    gross_gamma_usd_per_1pct: round(totalGross, 2),
    top_gamma_strikes: strikes.slice(0, 3),
  };
}

export function computeOptionsSurface(
  currency: OptionsCurrency,
  rawContracts: DeribitOptionContract[],
  nowMs: number = Date.now(),
  fetchedAt?: string
): OptionsSurfaceResponse {
  const ts = fetchedAt ?? new Date(nowMs).toISOString();
  const activeContracts = rawContracts.filter((c) => c.expiryMs > nowMs);
  if (activeContracts.length === 0) {
    throw new Error(`No unexpired ${currency} options available`);
  }

  // Group contracts by expiryCode
  const byExpiry = new Map<
    string,
    { expiryMs: number; expiryIso: string; contracts: DeribitOptionContract[] }
  >();
  for (const c of activeContracts) {
    const existing = byExpiry.get(c.expiryCode);
    if (existing) {
      existing.contracts.push(c);
    } else {
      byExpiry.set(c.expiryCode, {
        expiryMs: c.expiryMs,
        expiryIso: c.expiryIso,
        contracts: [c],
      });
    }
  }

  const sortedExpiries = Array.from(byExpiry.entries()).sort(
    (a, b) => a[1].expiryMs - b[1].expiryMs
  );

  // Spot price: prefer median underlyingPrice from nearest expiry, fallback to all contracts
  const nearestSpots = sortedExpiries[0]![1].contracts
    .map((c) => c.underlyingPrice)
    .filter((v): v is number => v !== null && v > 0);
  const allSpots = activeContracts
    .map((c) => c.underlyingPrice)
    .filter((v): v is number => v !== null && v > 0);
  const spotPrice = median(nearestSpots) ?? median(allSpots);
  if (spotPrice === null || spotPrice <= 0) {
    throw new Error(`Unable to determine ${currency} underlying index price`);
  }

  let callOi = 0;
  let putOi = 0;
  let callVol = 0;
  let putVol = 0;

  for (const c of activeContracts) {
    if (c.optionType === "C") {
      callOi += c.openInterest;
      callVol += c.volume24h;
    } else {
      putOi += c.openInterest;
      putVol += c.volume24h;
    }
  }

  const totalOi = callOi + putOi;
  const totalVol = callVol + putVol;

  const allSlices: Array<{ slice: OptionsExpirySlice; contracts: DeribitOptionContract[] }> =
    sortedExpiries.map(([expiryCode, group]) => ({
      slice: computeExpirySlice(
        expiryCode,
        group.expiryMs,
        group.expiryIso,
        group.contracts,
        spotPrice,
        nowMs
      ),
      contracts: group.contracts,
    }));

  // Determine volatility term structure (front vs ~30d expiry)
  const ivSlices = allSlices.map((s) => s.slice).filter((s) => s.atm_iv_pct !== null);
  const frontSlice = ivSlices.find((s) => s.dte_days >= 1) ?? ivSlices[0] ?? null;

  let mid30dSlice: OptionsExpirySlice | null = null;
  if (frontSlice) {
    let bestDist = Number.POSITIVE_INFINITY;
    for (const s of ivSlices) {
      if (s.dte_days <= frontSlice.dte_days) continue;
      const dist = Math.abs(s.dte_days - 30);
      if (dist < bestDist) {
        bestDist = dist;
        mid30dSlice = s;
      }
    }
  }

  const frontIv = frontSlice?.atm_iv_pct ?? null;
  const mid30dIv = mid30dSlice?.atm_iv_pct ?? null;
  const iv30dVarianceInterpPct = compute30dVarianceInterpIv(ivSlices);
  const termSlope =
    frontIv !== null && mid30dIv !== null ? round(mid30dIv - frontIv, 2) : null;

  let structure: VolTermStructure = "FLAT";
  if (termSlope !== null) {
    if (termSlope > 1.5) structure = "CONTANGO";
    else if (termSlope < -1.5) structure = "BACKWARDATION";
  }

  const frontSkew = frontSlice?.otm_skew_iv_pts ?? null;
  const frontRr25 = frontSlice?.rr25_iv_pts ?? null;
  const frontBf25 = frontSlice?.bf25_iv_pts ?? null;
  let skewRegime: SkewRegime = "BALANCED";
  if (frontSkew !== null) {
    if (frontSkew > 1.5) skewRegime = "PUT_PREMIUM";
    else if (frontSkew < -1.5) skewRegime = "CALL_PREMIUM";
  }

  // Nearest major expiry: first expiry >= 0.5 DTE holding >= 5% of total OI (fallback: nearest >= 0.5 DTE with OI > 0)
  const majorThreshold = totalOi * 0.05;
  const majorCandidate =
    allSlices.find(
      (s) => s.slice.dte_days >= 0.5 && s.slice.call_oi + s.slice.put_oi >= majorThreshold && totalOi > 0
    ) ??
    allSlices.find((s) => s.slice.dte_days >= 0.5 && s.slice.call_oi + s.slice.put_oi > 0) ??
    allSlices.find((s) => s.slice.call_oi + s.slice.put_oi > 0) ??
    null;

  let nearestMajorExpiry: OptionsSurfaceResponse["nearest_major_expiry"] = null;
  if (majorCandidate) {
    const maxPainStrike = computeMaxPainStrike(majorCandidate.contracts, spotPrice);
    const majorGex = computeExpiryGex(
      majorCandidate.contracts,
      majorCandidate.slice.forward_price,
      spotPrice,
      majorCandidate.slice.dte_days
    );
    nearestMajorExpiry = {
      expiry_code: majorCandidate.slice.expiry_code,
      expiry_iso: majorCandidate.slice.expiry_iso,
      dte_days: majorCandidate.slice.dte_days,
      implied_move_pct: majorCandidate.slice.implied_move_pct,
      max_pain_strike: maxPainStrike,
      max_pain_distance_pct:
        maxPainStrike !== null
          ? round(((maxPainStrike - spotPrice) / spotPrice) * 100, 2)
          : null,
      top_call_walls: computeTopWalls(majorCandidate.contracts, "C", spotPrice, 3),
      top_put_walls: computeTopWalls(majorCandidate.contracts, "P", spotPrice, 3),
      gex: majorGex,
    };
  }

  return {
    venue: "deribit",
    currency,
    spot_index_price: round(spotPrice, 2),
    summary: {
      total_contracts: activeContracts.length,
      total_open_interest_contracts: round(totalOi, 2),
      total_open_interest_usd: round(totalOi * spotPrice, 2),
      call_open_interest_contracts: round(callOi, 2),
      put_open_interest_contracts: round(putOi, 2),
      put_call_oi_ratio: callOi > 0 ? round(putOi / callOi, 4) : null,
      volume_24h_contracts: round(totalVol, 2),
      volume_24h_usd: round(totalVol * spotPrice, 2),
      put_call_volume_ratio: callVol > 0 ? round(putVol / callVol, 4) : null,
    },
    vol_regime: {
      front_atm_iv_pct: frontIv,
      mid_30d_atm_iv_pct: mid30dIv,
      iv_30d_variance_interp_pct: iv30dVarianceInterpPct,
      term_slope_iv_pts: termSlope,
      structure,
      front_skew_iv_pts: frontSkew,
      front_rr25_iv_pts: frontRr25,
      front_bf25_iv_pts: frontBf25,
      skew_regime: skewRegime,
    },
    nearest_major_expiry: nearestMajorExpiry,
    term_structure: allSlices.slice(0, 8).map((s) => s.slice),
    metadata: {
      fetched_at: ts,
      sources: ["deribit"],
      disclaimer: DISCLAIMER,
    },
  };
}
