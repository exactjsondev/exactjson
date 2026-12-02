import { DISCLAIMER } from "../../../config/catalog/types";
import { roundTo } from "../../../lib/numbers";
import type { ValidationResult } from "../../../lib/validation";
import type { SlimStablecoinEntry } from "../providers/stablecoinsHealth";

export type PegFilter = "USD" | "EUR" | "ALL";
export type BackingCategory = "FIAT_BACKED" | "CRYPTO_BACKED" | "ALGORITHMIC_OR_SYNTHETIC" | "UNKNOWN";
export type StablecoinHealthStatus = "HEALTHY" | "WATCH" | "DEPEGGING" | "CRITICAL_DEPEG";

export interface ParsedStablecoinsInput {
  symbol: string | null;
  peg: PegFilter;
  pegExplicit: boolean;
  limit: number;
}

const SYMBOL_RE = /^[A-Za-z0-9._-]{2,24}$/;

export function parseStablecoinsHealthInput(query: {
  symbol?: string;
  peg?: string;
  limit?: string;
}): ValidationResult<ParsedStablecoinsInput> {
  let symbol: string | null = null;
  if (query.symbol !== undefined && query.symbol.trim().length > 0) {
    const trimmed = query.symbol.trim();
    if (!SYMBOL_RE.test(trimmed)) {
      return {
        ok: false,
        error: "Invalid 'symbol' parameter (expected 2-24 alphanumeric characters, e.g., USDC, USDT, USDe, EURC).",
      };
    }
    symbol = trimmed;
  }

  let peg: PegFilter = "USD";
  let pegExplicit = false;
  if (query.peg !== undefined && query.peg.trim().length > 0) {
    const upper = query.peg.trim().toUpperCase();
    if (upper !== "USD" && upper !== "EUR" && upper !== "ALL") {
      return {
        ok: false,
        error: "Invalid 'peg' parameter (expected USD, EUR, or ALL).",
      };
    }
    peg = upper;
    pegExplicit = true;
  }

  let limit = 10;
  if (query.limit !== undefined && query.limit.trim().length > 0) {
    const trimmedLim = query.limit.trim();
    if (!/^\d{1,2}$/.test(trimmedLim)) {
      return { ok: false, error: "Invalid 'limit' parameter (expected integer between 1 and 25)." };
    }
    const parsedLim = Number.parseInt(trimmedLim, 10);
    if (parsedLim < 1 || parsedLim > 25) {
      return { ok: false, error: "Parameter 'limit' must be between 1 and 25." };
    }
    limit = parsedLim;
  }

  return { ok: true, value: { symbol, peg, pegExplicit, limit } };
}

function classifyBacking(rawMechanism: string): BackingCategory {
  if (rawMechanism === "fiat-backed") return "FIAT_BACKED";
  if (rawMechanism === "crypto-backed") return "CRYPTO_BACKED";
  if (rawMechanism.includes("algorithmic") || rawMechanism.includes("synthetic")) {
    return "ALGORITHMIC_OR_SYNTHETIC";
  }
  return "UNKNOWN";
}

function pctChange(current: number, prev: number | null): number | null {
  if (prev === null || prev <= 0) return null;
  return roundTo(((current - prev) / prev) * 100, 2);
}

function evaluateStablecoin(entry: SlimStablecoinEntry) {
  let risk = 0;
  const flags: string[] = [];

  const backing = classifyBacking(entry.pegMechanism);
  if (backing === "ALGORITHMIC_OR_SYNTHETIC") {
    risk += 22;
    flags.push("ALGORITHMIC_OR_SYNTHETIC_DESIGN");
  } else if (backing === "CRYPTO_BACKED") {
    risk += 8;
  } else if (backing === "UNKNOWN") {
    risk += 12;
    flags.push("UNSPECIFIED_BACKING_MECHANISM");
  }

  // Exact $1.00 parity bps applies strictly to USD-pegged assets
  const isUsdPeg = entry.pegType === "peggedUSD";
  const pegTargetUsd = isUsdPeg ? 1.0 : null;
  const pegDeviationBps =
    isUsdPeg && entry.priceUsd !== null
      ? roundTo((entry.priceUsd - 1.0) * 10_000, 1)
      : null;
  const absDepegBps = pegDeviationBps !== null ? Math.abs(pegDeviationBps) : null;

  if (entry.priceUsd === null) {
    risk += 25;
    flags.push("MISSING_LIVE_SPOT_PRICE");
  } else if (!isUsdPeg) {
    flags.push("NON_USD_PEG_DEVIATION_UNVERIFIED");
  } else if (absDepegBps !== null) {
    if (absDepegBps >= 300) {
      risk += 75;
      flags.push("CRITICAL_PEG_BREAK_OVER_300BPS");
    } else if (absDepegBps >= 100) {
      risk += 50;
      flags.push("ACTIVE_DEPEG_OVER_100BPS");
    } else if (absDepegBps >= 35) {
      risk += 22;
      flags.push("PEG_DRIFT_OVER_35BPS");
    }
  }

  const change1dPct = pctChange(entry.circulatingCurrent, entry.circulatingPrevDay);
  const change7dPct = pctChange(entry.circulatingCurrent, entry.circulatingPrevWeek);
  const change30dPct = pctChange(entry.circulatingCurrent, entry.circulatingPrevMonth);
  const netFlow7d =
    entry.circulatingPrevWeek !== null
      ? roundTo(entry.circulatingCurrent - entry.circulatingPrevWeek, 2)
      : null;

  if (change7dPct !== null) {
    if (change7dPct <= -15) {
      risk += 35;
      flags.push("SEVERE_7D_REDEMPTION_RUN");
    } else if (change7dPct <= -5) {
      risk += 16;
      flags.push("ELEVATED_7D_SUPPLY_OUTFLOW");
    }
  }
  if (change1dPct !== null && change1dPct <= -5) {
    risk += 20;
    flags.push("RAPID_24H_SUPPLY_CONTRACTION");
  }

  // DeFiLlama /stablecoins?includePrices=true already converts circulating.<pegType> to USD for all peg types
  const approxMarketCapUsd = entry.circulatingCurrent;

  if (approxMarketCapUsd < 25_000_000) {
    risk += 15;
    flags.push("SMALL_CAP_UNDER_25M_USD");
  }

  const topChain = entry.topChains[0] ?? null;
  if (entry.chainCount > 0 && entry.hhiIndex !== null && entry.hhiIndex >= 8500) {
    risk += 6;
    flags.push("SINGLE_CHAIN_CONCENTRATION");
  }

  const riskScore = Math.max(0, Math.min(100, Math.round(risk)));

  const hasActiveStress =
    (absDepegBps !== null && absDepegBps >= 35) ||
    (change7dPct !== null && change7dPct <= -5) ||
    (change1dPct !== null && change1dPct <= -5);

  let healthStatus: StablecoinHealthStatus;
  if ((absDepegBps !== null && absDepegBps >= 300) || (hasActiveStress && riskScore >= 75)) {
    healthStatus = "CRITICAL_DEPEG";
  } else if (
    (absDepegBps !== null && absDepegBps >= 100) ||
    (change7dPct !== null && change7dPct <= -15) ||
    (hasActiveStress && riskScore >= 45)
  ) {
    healthStatus = "DEPEGGING";
  } else if (
    (absDepegBps !== null && absDepegBps >= 35) ||
    riskScore >= 20 ||
    entry.priceUsd === null ||
    !isUsdPeg
  ) {
    healthStatus = "WATCH";
  } else {
    healthStatus = "HEALTHY";
  }

  return {
    symbol: entry.symbol,
    name: entry.name,
    peg_type: entry.pegType,
    backing_mechanism: backing,
    raw_mechanism: entry.pegMechanism,
    price_usd: entry.priceUsd !== null ? roundTo(entry.priceUsd, 6) : null,
    peg_target_usd: pegTargetUsd,
    peg_deviation_bps: pegDeviationBps,
    circulating_supply: entry.circulatingCurrent,
    approx_market_cap_usd: approxMarketCapUsd,
    risk_score: riskScore,
    health_status: healthStatus,
    flags,
    supply_velocity: {
      change_1d_pct: change1dPct,
      change_7d_pct: change7dPct,
      change_30d_pct: change30dPct,
      net_flow_7d_units: netFlow7d,
    },
    chain_concentration: {
      chain_count: entry.chainCount,
      top_chain: topChain?.chain ?? null,
      top_chain_share_pct: topChain?.sharePct ?? null,
      hhi_index: entry.hhiIndex,
      top_chains: entry.topChains.map((c) => ({
        chain: c.chain,
        circulating_supply: c.circulatingSupply,
        share_pct: c.sharePct,
      })),
    },
  };
}

export function computeStablecoinsHealth(
  input: ParsedStablecoinsInput,
  universe: readonly SlimStablecoinEntry[],
  nowMs: number,
):
  | { status: "not_found" }
  | {
      status: "ok";
      data: Record<string, unknown>;
    } {
  let pool = universe;
  if (input.peg !== "ALL" && (input.symbol === null || input.pegExplicit)) {
    const wantedPeg = input.peg === "USD" ? "peggedUSD" : "peggedEUR";
    pool = pool.filter((e) => e.pegType === wantedPeg);
  }

  if (input.symbol !== null) {
    const needle = input.symbol.toLowerCase();
    const matches = pool.filter(
      (e) =>
        e.symbol.toLowerCase() === needle ||
        (e.geckoId !== null && e.geckoId.toLowerCase() === needle),
    );
    if (matches.length === 0) {
      return { status: "not_found" };
    }
    const evaluated = matches.slice(0, input.limit).map(evaluateStablecoin);
    return {
      status: "ok",
      data: {
        mode: "single_asset",
        filters: {
          symbol: input.symbol.toUpperCase(),
          peg: input.pegExplicit ? input.peg : "ALL",
          limit: input.limit,
        },
        market_summary: {
          matched_count: evaluated.length,
          total_circulating_usd: roundTo(
            evaluated.reduce((acc, s) => acc + s.approx_market_cap_usd, 0),
            2,
          ),
          active_depeg_count: evaluated.filter(
            (s) => s.health_status === "DEPEGGING" || s.health_status === "CRITICAL_DEPEG",
          ).length,
          watch_count: evaluated.filter((s) => s.health_status === "WATCH").length,
        },
        stablecoins: evaluated,
        depeg_watchlist: evaluated.filter(
          (s) => s.health_status === "DEPEGGING" || s.health_status === "CRITICAL_DEPEG",
        ),
        metadata: {
          fetched_at: new Date(nowMs).toISOString(),
          sources: ["defillama_stablecoins"],
          disclaimer: DISCLAIMER,
        },
      },
    };
  }

  const evaluatedAll = pool.map(evaluateStablecoin);
  const topSlice = evaluatedAll.slice(0, input.limit);
  const topSliceSet = new Set(topSlice);
  // Surface any >= $10M USD-cap depegging stablecoins across the broader universe (plus any depegs in topSlice)
  const activeDepegs = evaluatedAll.filter(
    (s) =>
      (s.approx_market_cap_usd >= 10_000_000 || topSliceSet.has(s)) &&
      (s.health_status === "DEPEGGING" || s.health_status === "CRITICAL_DEPEG"),
  );
  const depegWatchlist = activeDepegs.slice(0, 5);

  return {
    status: "ok",
    data: {
      mode: "market_screen",
      filters: {
        symbol: null,
        peg: input.peg,
        limit: input.limit,
      },
      market_summary: {
        matched_count: evaluatedAll.length,
        total_circulating_usd: roundTo(
          evaluatedAll.reduce((acc, s) => acc + s.approx_market_cap_usd, 0),
          2,
        ),
        active_depeg_count: activeDepegs.length,
        watch_count: evaluatedAll.filter((s) => s.health_status === "WATCH").length,
      },
      stablecoins: topSlice,
      depeg_watchlist: depegWatchlist,
      metadata: {
        fetched_at: new Date(nowMs).toISOString(),
        sources: ["defillama_stablecoins"],
        disclaimer: DISCLAIMER,
      },
    },
  };
}
