import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache } from "../src/lib/cache";
import { MARKETS_PACK } from "../src/config/catalog";
import { createPerpsScreenerHandler } from "../src/packs/markets/routes/perpsScreener";
import { computePerpsScreener } from "../src/packs/markets/services/perpScreener";
import type { AppBindings, HyperliquidAssetEntry } from "../src/types";

describe("perpsScreener", () => {
  it("ranks funding extremes, basis dislocations, turnover, and computes market breadth", () => {
    const map = new Map<string, HyperliquidAssetEntry>([
      [
        "btc",
        {
          canonicalName: "BTC",
          maxLeverage: 40,
          szDecimals: 5,
          ctx: {
            funding: 0.0000125, // 10.95% APR
            openInterest: 1000,
            prevDayPx: 59000,
            dayNtlVlm: 200_000_000,
            premium: 0.0001,
            oraclePx: 60000,
            markPx: 60060, // +10 bps
            midPx: 60050,
          },
        },
      ],
      [
        "sol",
        {
          canonicalName: "SOL",
          maxLeverage: 20,
          szDecimals: 2,
          ctx: {
            funding: -0.00003, // -26.28% APR
            openInterest: 500_000, // $35M OI
            prevDayPx: 68,
            dayNtlVlm: 350_000_000, // 10x turnover
            premium: -0.0005,
            oraclePx: 70,
            markPx: 69.65, // -50 bps
            midPx: 69.66,
          },
        },
      ],
      [
        "tiny",
        {
          canonicalName: "TINY",
          maxLeverage: 5,
          szDecimals: 0,
          ctx: {
            funding: 0.0005,
            openInterest: 1000, // $1,000 OI -> filtered out by minOiUsd=1M
            prevDayPx: 1,
            dayNtlVlm: 5000,
            premium: 0,
            oraclePx: 1,
            markPx: 1,
            midPx: 1,
          },
        },
      ],
    ]);

    const res = computePerpsScreener(map, { minOiUsd: 1_000_000, limit: 5 }, "2026-11-22T00:00:00Z");
    expect(res.market_summary.total_markets).toBe(3);
    expect(res.market_summary.qualifying_markets).toBe(2);
    expect(res.highest_funding[0]?.coin).toBe("BTC");
    expect(res.lowest_funding[0]?.coin).toBe("SOL");
    expect(res.widest_basis[0]?.coin).toBe("SOL");
    expect(res.highest_turnover[0]?.coin).toBe("SOL");
    expect(res.metadata.disclaimer).toBe(MARKETS_PACK.disclaimer);
    expect(res.metadata.attributions.length).toBeGreaterThan(0);

    // OI-weighted funding, top3 OI share, and sign-filtered 24h movers (all positive -> top_losers_24h empty)
    expect(res.market_summary.oi_weighted_funding_annualized_pct).not.toBeNull();
    expect(res.market_summary.top3_oi_share_pct).toBe(100);
    expect(res.top_gainers_24h.map((m) => m.coin)).toEqual(["SOL", "BTC"]);
    expect(res.top_losers_24h).toEqual([]);
  });

  it("caps top_gainers_24h and top_losers_24h at Math.min(limit, 5) and computes OI concentration", () => {
    const map = new Map<string, HyperliquidAssetEntry>();
    for (let i = 1; i <= 7; i += 1) {
      map.set(`gain${i}`, {
        canonicalName: `GAIN${i}`,
        maxLeverage: 10,
        szDecimals: 2,
        ctx: {
          funding: 0.00001,
          openInterest: i * 1_000_000,
          prevDayPx: 1,
          dayNtlVlm: 5_000_000,
          premium: 0,
          oraclePx: 1,
          markPx: 1 + i * 0.02,
          midPx: 1 + i * 0.02,
        },
      });
      map.set(`loss${i}`, {
        canonicalName: `LOSS${i}`,
        maxLeverage: 10,
        szDecimals: 2,
        ctx: {
          funding: -0.00001,
          openInterest: 1_000_000,
          prevDayPx: 1,
          dayNtlVlm: 5_000_000,
          premium: 0,
          oraclePx: 1,
          markPx: 1 - i * 0.02,
          midPx: 1 - i * 0.02,
        },
      });
    }

    const res = computePerpsScreener(map, { minOiUsd: 500_000, limit: 10 });
    expect(res.top_gainers_24h.length).toBe(5);
    expect(res.top_losers_24h.length).toBe(5);
    expect(res.top_gainers_24h[0]?.coin).toBe("GAIN7");
    expect(res.top_losers_24h[0]?.coin).toBe("LOSS7");
    expect(res.market_summary.top3_oi_share_pct).toBeLessThan(100);
    expect(res.market_summary.top3_oi_share_pct).toBeGreaterThan(40);
    expect(res.market_summary.oi_weighted_funding_annualized_pct).toBeGreaterThan(0);

    const smallLimit = computePerpsScreener(map, { minOiUsd: 500_000, limit: 2 });
    expect(smallLimit.top_gainers_24h.length).toBe(2);
    expect(smallLimit.top_losers_24h.length).toBe(2);
  });

  it("validates query bounds and returns 400 on bad limit", async () => {
    const app = new Hono<AppBindings>();
    app.get(
      "/v1/perps/screener",
      createPerpsScreenerHandler({
        cache: new BoundedTtlCache(),
        fetchImpl: async () => new Response("[]", { status: 200 }),
      }),
    );
    const bad = await app.request("/v1/perps/screener?limit=999");
    expect(bad.status).toBe(400);
  });
});
