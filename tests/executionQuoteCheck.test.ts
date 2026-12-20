import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache, isolateCache, referenceCache } from "../src/lib/cache";
import { createExecutionQuoteCheckHandler } from "../src/packs/markets/routes/executionQuoteCheck";
import {
  classifyLiquidityGrade,
  computeMaxSizeUnderSlippageL2,
  computePerpsQuoteCheck,
  simulateL2TierFill,
} from "../src/packs/markets/services/executionQuoteCheck";
import type {
  AppBindings,
  ExecutionQuoteCheckPerpsResponse,
  HyperliquidAssetEntry,
  HyperliquidL2Book,
} from "../src/types";

function makeHlEntry(overrides: Partial<HyperliquidAssetEntry> = {}): HyperliquidAssetEntry {
  return {
    canonicalName: "BTC",
    maxLeverage: 40,
    szDecimals: 5,
    ctx: {
      funding: 0.0000125,
      openInterest: 5000,
      prevDayPx: 98000,
      dayNtlVlm: 1_200_000_000,
      premium: 0.0001,
      oraclePx: 100000,
      markPx: 100000,
      midPx: 100000,
    },
    ...overrides,
  };
}

describe("execution quote-check engine & route (Hyperliquid L2 perps)", () => {
  it("computes exact closed-form L2 max_size_under_100bps_usd, liquidity grades, and multi-tier VWAP slippage", () => {
    // Mid = 100. Target buy VWAP @ 100bps = 101.00.
    // Ask 1: px=100.5, sz=10 ($1,005). Ask 2: px=102.0, sz=10 ($1,020).
    // Analytic exact partial at Ask 2: q = (101*10 - 1005)/(102 - 101) = 5 -> total USD = 1005 + 510 = 1515.
    const asks = [
      { px: 100.5, sz: 10, n: 2 },
      { px: 102.0, sz: 10, n: 3 },
    ];
    const maxBuy = computeMaxSizeUnderSlippageL2(asks, 100, "buy", 100);
    expect(maxBuy.maxSizeUsd).toBeCloseTo(1515, 2);
    expect(maxBuy.cappedByVisibleBook).toBe(false);

    // Partial fill when requested size ($5,000) exceeds total depth ($2,025)
    const partial = simulateL2TierFill(asks, 100, 5_000, "buy");
    expect(partial.executable).toBe(false);
    expect(partial.fill_pct).toBeCloseTo(40.5, 1);
    expect(partial.effective_price).toBeNull();

    // Spread > 200bps (best ask = 102 vs mid 100 -> 200bps half-spread) => 0 capacity under 100bps
    const wideBook = [{ px: 102, sz: 100, n: 1 }];
    expect(computeMaxSizeUnderSlippageL2(wideBook, 100, "buy", 100).maxSizeUsd).toBe(0);

    expect(classifyLiquidityGrade(500, true)).toBe("ILLIQUID");
    expect(classifyLiquidityGrade(5_000, true)).toBe("THIN");
    expect(classifyLiquidityGrade(25_000, true)).toBe("ADEQUATE");
    expect(classifyLiquidityGrade(75_000, true)).toBe("DEEP");
  });

  it("synthesizes perps quote-check for DEEP and THIN books with conservative both-side bottleneck", () => {
    const deepBook: HyperliquidL2Book = {
      coin: "BTC",
      time: 1730000000000,
      bids: [
        { px: 99_995, sz: 2, n: 5 },
        { px: 99_980, sz: 5, n: 10 },
      ],
      asks: [
        { px: 100_005, sz: 2, n: 5 },
        { px: 100_020, sz: 5, n: 10 },
      ],
    };

    const deep = computePerpsQuoteCheck(makeHlEntry(), deepBook, {
      side: "both",
      sizesUsd: [1_000, 10_000, 50_000, 100_000],
      fetchedAtIso: "2026-11-22T12:00:00.000Z",
    });

    expect(deep.summary.executable).toBe(true);
    expect(deep.summary.liquidity_grade).toBe("DEEP");
    expect(deep.summary.capped_by_visible_book).toBe(true);
    expect(deep.summary.flags).toContain("VISIBLE_BOOK_DEPTH_CAP");
    expect(deep.buy?.executable_all_tiers).toBe(true);
    expect(deep.sell?.executable_all_tiers).toBe(true);
    expect(deep.market.spread_bps).toBeCloseTo(1, 2);
    expect(deep.metadata.attributions.length).toBeGreaterThan(0);

    // Thin book: asks deep, bids only $2,500 -> "both" bottleneck is THIN
    const asymmetricBook: HyperliquidL2Book = {
      coin: "MEME",
      time: 1730000000000,
      bids: [
        { px: 0.999, sz: 2_500, n: 2 },
        { px: 0.95, sz: 10_000, n: 1 },
      ],
      asks: [{ px: 1.001, sz: 100_000, n: 10 }],
    };
    const thin = computePerpsQuoteCheck(
      makeHlEntry({
        canonicalName: "MEME",
        ctx: { ...makeHlEntry().ctx, markPx: 1, oraclePx: 1, midPx: 1 },
      }),
      asymmetricBook,
      {
        side: "both",
        sizesUsd: [1_000, 10_000],
      },
    );
    expect(thin.summary.liquidity_grade).toBe("THIN");
    expect(thin.summary.max_size_under_100bps_usd).toBeGreaterThan(2_000);
    expect(thin.summary.max_size_under_100bps_usd).toBeLessThan(10_000);
    expect(thin.buy?.capped_by_visible_book).toBe(true);
    expect(thin.sell?.capped_by_visible_book).toBe(false);
    expect(thin.summary.capped_by_visible_book).toBe(false);
    expect(thin.summary.flags).toContain("THIN_LIQUIDITY");
    expect(thin.summary.flags).toContain("HIGH_SLIPPAGE_10K");
    expect(thin.summary.flags).not.toContain("VISIBLE_BOOK_DEPTH_CAP");
    expect(thin.summary.executable).toBe(true);

    // When a larger requested tier exceeds visible depth on either side, summary.executable is false
    const partialTierCheck = computePerpsQuoteCheck(
      makeHlEntry({
        canonicalName: "MEME",
        ctx: { ...makeHlEntry().ctx, markPx: 1, oraclePx: 1, midPx: 1 },
      }),
      asymmetricBook,
      {
        side: "both",
        sizesUsd: [1_000, 50_000],
      },
    );
    expect(partialTierCheck.buy?.executable_all_tiers).toBe(true);
    expect(partialTierCheck.sell?.executable_all_tiers).toBe(false);
    expect(partialTierCheck.summary.executable).toBe(false);
    expect(partialTierCheck.summary.flags).toContain("PARTIAL_TIERS_UNEXECUTABLE");
  });

  it("route handler validates inputs (400) without touching upstreams", async () => {
    let fetchCalls = 0;
    const neverFetch: typeof fetch = async () => {
      fetchCalls += 1;
      throw new Error("should not be called");
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/execution/quote-check",
      createExecutionQuoteCheckHandler({ cache: new BoundedTtlCache(), fetchImpl: neverFetch }),
    );

    expect((await app.request("http://localhost/v1/execution/quote-check")).status).toBe(400);
    expect((await app.request("http://localhost/v1/execution/quote-check?mode=evm&coin=BTC")).status).toBe(400);
    expect((await app.request("http://localhost/v1/execution/quote-check?mode=solana&coin=BTC")).status).toBe(400);
    expect((await app.request("http://localhost/v1/execution/quote-check?mode=perps")).status).toBe(400);
    expect(
      (await app.request("http://localhost/v1/execution/quote-check?coin=BTC&side=long")).status,
    ).toBe(400);
    expect(
      (
        await app.request(
          "http://localhost/v1/execution/quote-check?coin=BTC&sizes_usd=100,200,300,400,500",
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(
          "http://localhost/v1/execution/quote-check?coin=BTC&sizes_usd=1000,,2000",
        )
      ).status,
    ).toBe(400);
    expect(
      (
        await app.request(
          "http://localhost/v1/execution/quote-check?coin=BTC&sizes_usd=0x1000",
        )
      ).status,
    ).toBe(400);
    expect(fetchCalls).toBe(0);
  });

  it("route handler executes Hyperliquid perps quote-check (with or without mode=perps), caches responses, and returns 404 / 502 cleanly", async () => {
    let fetchCount = 0;
    const hlFetch: typeof fetch = async (_input, init) => {
      fetchCount += 1;
      const body = JSON.parse(String(init?.body ?? "{}")) as { type?: string };
      if (body.type === "metaAndAssetCtxs") {
        return new Response(
          JSON.stringify([
            { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 40 }] },
            [
              {
                funding: "0.00001",
                openInterest: "2000",
                prevDayPx: "99000",
                dayNtlVlm: "800000000",
                premium: "0.0001",
                oraclePx: "100000",
                markPx: "100000",
                midPx: "100000",
              },
            ],
          ]),
          { status: 200 },
        );
      }
      return new Response(
        JSON.stringify({
          coin: "BTC",
          time: 1730000000000,
          levels: [
            [{ px: "99990", sz: "3", n: 4 }],
            [{ px: "100010", sz: "3", n: 4 }],
          ],
        }),
        { status: 200 },
      );
    };

    const cache = new BoundedTtlCache();
    const app = new Hono<AppBindings>();
    app.get(
      "/v1/execution/quote-check",
      createExecutionQuoteCheckHandler({ cache, fetchImpl: hlFetch }),
    );

    const r1 = await app.request(
      "http://localhost/v1/execution/quote-check?coin=btc-perp&side=buy&sizes_usd=1000,50000",
    );
    expect(r1.status).toBe(200);
    const data1 = (await r1.json()) as ExecutionQuoteCheckPerpsResponse;
    expect(data1.coin).toBe("BTC");
    expect(data1.buy?.tiers.length).toBe(2);
    expect(data1.sell).toBeNull();
    expect(data1.summary.liquidity_grade).toBe("DEEP");
    expect(fetchCount).toBe(2);

    // Second request uses cached meta + book (zero new upstream calls)
    const r2 = await app.request(
      "http://localhost/v1/execution/quote-check?mode=perps&coin=BTC&side=both",
    );
    expect(r2.status).toBe(200);
    expect(fetchCount).toBe(2);

    // Unknown coin -> 404 unsettled
    const r404 = await app.request(
      "http://localhost/v1/execution/quote-check?coin=NOTACOIN",
    );
    expect(r404.status).toBe(404);

    // Hyperliquid outage -> 502 unsettled
    const downApp = new Hono<AppBindings>();
    downApp.get(
      "/v1/execution/quote-check",
      createExecutionQuoteCheckHandler({
        cache: new BoundedTtlCache(),
        fetchImpl: async () => new Response("err", { status: 503 }),
      }),
    );
    expect(
      (await downApp.request("http://localhost/v1/execution/quote-check?coin=BTC")).status,
    ).toBe(502);

    // Default handler shares hyperliquid:metaAndAssetCtxs via referenceCache
    isolateCache.clear();
    referenceCache.clear();
    const defaultApp = new Hono<AppBindings>();
    defaultApp.get(
      "/v1/execution/quote-check",
      createExecutionQuoteCheckHandler({ fetchImpl: hlFetch }),
    );
    const defRes = await defaultApp.request(
      "http://localhost/v1/execution/quote-check?coin=BTC&side=buy",
    );
    expect(defRes.status).toBe(200);
    expect(referenceCache.get("hyperliquid:metaAndAssetCtxs").hit).toBe(true);
    expect(isolateCache.get("hyperliquid:metaAndAssetCtxs").hit).toBe(false);
    expect(isolateCache.get("hyperliquid:l2book:BTC").hit).toBe(true);
    isolateCache.clear();
    referenceCache.clear();
  });
});
