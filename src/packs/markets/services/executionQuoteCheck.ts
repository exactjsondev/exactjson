import { getAttributionsForSources } from "../../../config/attributions";
import { DISCLAIMER } from "../../../config/catalog";
import { roundTo } from "../../../lib/numbers";
import type {
  ExecutionQuoteCheckPerpsResponse,
  HyperliquidAssetEntry,
  HyperliquidBookLevel,
  HyperliquidL2Book,
  LiquidityGrade,
  PerpQuoteSideSummary,
  PerpQuoteTierResult,
  QuoteCheckPerpSide,
} from "../../../types";

const MAX_SLIPPAGE_THRESHOLD_BPS = 100;
const WIDE_SPREAD_THRESHOLD_BPS = 25;

export function roundPriceUsd(value: number, standardDecimals: number = 8): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  if (Math.abs(value) >= 1e-4) {
    return roundTo(value, standardDecimals);
  }
  return Number(value.toPrecision(6));
}

export function classifyLiquidityGrade(
  maxSizeUnder100BpsUsd: number,
  anyExecutable: boolean,
): LiquidityGrade {
  if (!anyExecutable || !Number.isFinite(maxSizeUnder100BpsUsd) || maxSizeUnder100BpsUsd < 1_000) {
    return "ILLIQUID";
  }
  if (maxSizeUnder100BpsUsd < 10_000) return "THIN";
  if (maxSizeUnder100BpsUsd < 50_000) return "ADEQUATE";
  return "DEEP";
}

function sumBookDepthUsd(levels: readonly HyperliquidBookLevel[]): number {
  let total = 0;
  for (const level of levels) {
    if (!Number.isFinite(level.px) || !Number.isFinite(level.sz) || level.px <= 0 || level.sz <= 0) {
      continue;
    }
    total += level.px * level.sz;
  }
  return roundTo(total, 2);
}

export function simulateL2TierFill(
  levels: readonly HyperliquidBookLevel[],
  midPrice: number | null,
  sizeUsd: number,
  side: "buy" | "sell",
): PerpQuoteTierResult {
  if (
    midPrice === null ||
    !Number.isFinite(midPrice) ||
    midPrice <= 0 ||
    !Number.isFinite(sizeUsd) ||
    sizeUsd <= 0 ||
    levels.length === 0
  ) {
    return {
      size_usd: sizeUsd,
      executable: false,
      fill_pct: 0,
      effective_price: null,
      worst_fill_price: null,
      vwap_slippage_bps: null,
      price_impact_bps: null,
    };
  }

  let remainingUsd = sizeUsd;
  let filledUsd = 0;
  let totalBaseQty = 0;
  let worstPx: number | null = null;

  for (const level of levels) {
    if (!Number.isFinite(level.px) || !Number.isFinite(level.sz) || level.px <= 0 || level.sz <= 0) {
      continue;
    }
    const levelUsd = level.px * level.sz;
    if (levelUsd >= remainingUsd) {
      totalBaseQty += remainingUsd / level.px;
      filledUsd += remainingUsd;
      worstPx = level.px;
      remainingUsd = 0;
      break;
    }
    totalBaseQty += level.sz;
    filledUsd += levelUsd;
    worstPx = level.px;
    remainingUsd -= levelUsd;
  }

  if (remainingUsd > 1e-6 || totalBaseQty <= 0 || worstPx === null) {
    const fillPct = roundTo(Math.min(100, Math.max(0, (filledUsd / sizeUsd) * 100)), 2);
    return {
      size_usd: sizeUsd,
      executable: false,
      fill_pct: fillPct,
      effective_price: null,
      worst_fill_price: null,
      vwap_slippage_bps: null,
      price_impact_bps: null,
    };
  }

  const vwap = sizeUsd / totalBaseQty;
  const rawVwapSlippage =
    side === "buy"
      ? ((vwap - midPrice) / midPrice) * 10_000
      : ((midPrice - vwap) / midPrice) * 10_000;
  const rawMarginalImpact =
    side === "buy"
      ? ((worstPx - midPrice) / midPrice) * 10_000
      : ((midPrice - worstPx) / midPrice) * 10_000;

  return {
    size_usd: sizeUsd,
    executable: true,
    fill_pct: 100,
    effective_price: roundPriceUsd(vwap, 6),
    worst_fill_price: roundPriceUsd(worstPx, 6),
    vwap_slippage_bps: roundTo(Math.max(0, rawVwapSlippage), 2),
    price_impact_bps: roundTo(Math.max(0, rawMarginalImpact), 2),
  };
}

export function computeMaxSizeUnderSlippageL2(
  levels: readonly HyperliquidBookLevel[],
  midPrice: number | null,
  side: "buy" | "sell",
  maxSlippageBps: number = MAX_SLIPPAGE_THRESHOLD_BPS,
): { maxSizeUsd: number; cappedByVisibleBook: boolean } {
  if (
    midPrice === null ||
    !Number.isFinite(midPrice) ||
    midPrice <= 0 ||
    levels.length === 0
  ) {
    return { maxSizeUsd: 0, cappedByVisibleBook: false };
  }

  const limitFactor = maxSlippageBps / 10_000;
  const targetPx =
    side === "buy" ? midPrice * (1 + limitFactor) : midPrice * (1 - limitFactor);

  if (targetPx <= 0) {
    return { maxSizeUsd: 0, cappedByVisibleBook: false };
  }

  let totalUsd = 0;
  let totalQty = 0;
  let validLevels = 0;

  for (const level of levels) {
    if (!Number.isFinite(level.px) || !Number.isFinite(level.sz) || level.px <= 0 || level.sz <= 0) {
      continue;
    }
    validLevels += 1;

    const px = level.px;
    const sz = level.sz;
    const nextUsd = totalUsd + px * sz;
    const nextQty = totalQty + sz;

    const withinLimit =
      side === "buy" ? nextUsd <= targetPx * nextQty + 1e-9 : nextUsd >= targetPx * nextQty - 1e-9;

    if (withinLimit) {
      totalUsd = nextUsd;
      totalQty = nextQty;
      continue;
    }

    const denom = side === "buy" ? px - targetPx : targetPx - px;
    if (denom > 0) {
      const numerator =
        side === "buy" ? targetPx * totalQty - totalUsd : totalUsd - targetPx * totalQty;
      const partialQty = Math.min(sz, Math.max(0, numerator / denom));
      if (partialQty > 0) {
        totalUsd += px * partialQty;
        totalQty += partialQty;
      }
    }

    return {
      maxSizeUsd: roundTo(Math.max(0, totalUsd), 2),
      cappedByVisibleBook: false,
    };
  }

  return {
    maxSizeUsd: roundTo(Math.max(0, totalUsd), 2),
    cappedByVisibleBook: validLevels > 0 && totalUsd > 0,
  };
}

function buildPerpSideSummary(
  levels: readonly HyperliquidBookLevel[],
  midPrice: number | null,
  sizesUsd: readonly number[],
  side: "buy" | "sell",
): PerpQuoteSideSummary {
  const tiers = sizesUsd.map((sizeUsd) => simulateL2TierFill(levels, midPrice, sizeUsd, side));
  const { maxSizeUsd, cappedByVisibleBook } = computeMaxSizeUnderSlippageL2(
    levels,
    midPrice,
    side,
    MAX_SLIPPAGE_THRESHOLD_BPS,
  );

  return {
    side,
    executable_all_tiers: tiers.length > 0 && tiers.every((t) => t.executable),
    visible_depth_usd: sumBookDepthUsd(levels),
    max_size_under_100bps_usd: maxSizeUsd,
    capped_by_visible_book: cappedByVisibleBook,
    tiers,
  };
}

export function computePerpsQuoteCheck(
  entry: HyperliquidAssetEntry,
  book: HyperliquidL2Book,
  options: {
    side: QuoteCheckPerpSide;
    sizesUsd: readonly number[];
    fetchedAtIso?: string;
  },
): ExecutionQuoteCheckPerpsResponse {
  const fetchedAt = options.fetchedAtIso ?? new Date().toISOString();
  const { ctx } = entry;

  const bestBid = book.bids[0]?.px ?? null;
  const bestAsk = book.asks[0]?.px ?? null;
  const bookMid =
    bestBid !== null && bestAsk !== null && bestBid > 0 && bestAsk >= bestBid
      ? (bestBid + bestAsk) / 2
      : null;
  const midPrice = bookMid ?? ctx.midPx ?? ctx.markPx;

  const spreadBps =
    bestBid !== null && bestAsk !== null && bookMid !== null && bookMid > 0
      ? roundTo(((bestAsk - bestBid) / bookMid) * 10_000, 2)
      : null;

  const openInterestUsd =
    ctx.openInterest !== null && ctx.markPx !== null && ctx.markPx > 0
      ? roundTo(ctx.openInterest * ctx.markPx, 2)
      : null;
  const volume24hUsd = ctx.dayNtlVlm !== null ? roundTo(ctx.dayNtlVlm, 2) : null;

  const buySummary =
    options.side === "buy" || options.side === "both"
      ? buildPerpSideSummary(book.asks, midPrice, options.sizesUsd, "buy")
      : null;
  const sellSummary =
    options.side === "sell" || options.side === "both"
      ? buildPerpSideSummary(book.bids, midPrice, options.sizesUsd, "sell")
      : null;

  const activeSides = [buySummary, sellSummary].filter(
    (s): s is PerpQuoteSideSummary => s !== null,
  );
  const allTiers = activeSides.flatMap((s) => s.tiers);
  const anyExecutable = allTiers.some((t) => t.executable);
  const allExecutable = allTiers.length > 0 && allTiers.every((t) => t.executable);

  const maxSizeUnder100BpsUsd =
    activeSides.length > 0
      ? roundTo(Math.min(...activeSides.map((s) => s.max_size_under_100bps_usd)), 2)
      : 0;
  const bottleneckSides = activeSides.filter(
    (s) => Math.abs(s.max_size_under_100bps_usd - maxSizeUnder100BpsUsd) <= 0.01,
  );
  const cappedByVisibleBook =
    bottleneckSides.length > 0 && bottleneckSides.some((s) => s.capped_by_visible_book);

  const liquidityGrade = classifyLiquidityGrade(maxSizeUnder100BpsUsd, anyExecutable);

  const flags: string[] = [];
  if (!anyExecutable) {
    flags.push("NO_EXECUTABLE_ROUTE");
  } else if (!allExecutable) {
    flags.push("PARTIAL_TIERS_UNEXECUTABLE");
  }
  if (liquidityGrade === "ILLIQUID") flags.push("ILLIQUID_MARKET");
  else if (liquidityGrade === "THIN") flags.push("THIN_LIQUIDITY");

  if (spreadBps !== null && spreadBps > WIDE_SPREAD_THRESHOLD_BPS) {
    flags.push("WIDE_SPREAD");
  }
  if (
    allTiers.some(
      (t) =>
        t.executable &&
        t.size_usd <= 10_000 &&
        t.vwap_slippage_bps !== null &&
        t.vwap_slippage_bps > MAX_SLIPPAGE_THRESHOLD_BPS,
    )
  ) {
    flags.push("HIGH_SLIPPAGE_10K");
  }
  if (cappedByVisibleBook) {
    flags.push("VISIBLE_BOOK_DEPTH_CAP");
  }

  const sources = ["hyperliquid"];

  return {
    mode: "perps",
    venue: "hyperliquid",
    coin: entry.canonicalName,
    side: options.side,
    market: {
      mid_price: midPrice !== null ? roundPriceUsd(midPrice, 6) : null,
      mark_price: ctx.markPx,
      oracle_price: ctx.oraclePx,
      best_bid: bestBid,
      best_ask: bestAsk,
      spread_bps: spreadBps,
      open_interest_usd: openInterestUsd,
      volume_24h_usd: volume24hUsd,
      levels_sampled: {
        bids: book.bids.length,
        asks: book.asks.length,
      },
    },
    summary: {
      executable: allExecutable,
      liquidity_grade: liquidityGrade,
      max_size_under_100bps_usd: maxSizeUnder100BpsUsd,
      capped_by_visible_book: cappedByVisibleBook,
      flags,
    },
    buy: buySummary,
    sell: sellSummary,
    metadata: {
      fetched_at: fetchedAt,
      sources,
      attributions: getAttributionsForSources(sources),
      disclaimer: DISCLAIMER,
    },
  };
}
