import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache } from "../src/lib/cache";
import { parseDeribitExpiryMs, parseDeribitOptions } from "../src/packs/markets/providers/deribit";
import { createOptionsSurfaceHandler } from "../src/packs/markets/routes/optionsSurface";
import {
  computeBlack76Greeks,
  computeOptionsSurface,
} from "../src/packs/markets/services/optionsSurface";
import type { AppBindings } from "../src/types";

const SAMPLE_DERIBIT = {
  result: [
    // Front expiry: 27NOV26 (5 DTE from 22NOV26 08:00Z), Spot = 100,000
    {
      instrument_name: "BTC-27NOV26-90000-P",
      mark_iv: 58,
      open_interest: 400,
      volume: 80,
      underlying_price: 100000,
    },
    {
      instrument_name: "BTC-27NOV26-100000-C",
      mark_iv: 50,
      open_interest: 500,
      volume: 100,
      underlying_price: 100000,
    },
    {
      instrument_name: "BTC-27NOV26-100000-P",
      mark_iv: 52,
      open_interest: 300,
      volume: 60,
      underlying_price: 100000,
    },
    {
      instrument_name: "BTC-27NOV26-110000-C",
      mark_iv: 54,
      open_interest: 900,
      volume: 150,
      underlying_price: 100000,
    },
    // 30d expiry: 25DEC26 (33 DTE)
    {
      instrument_name: "BTC-25DEC26-100000-C",
      mark_iv: 57,
      open_interest: 1200,
      volume: 200,
      underlying_price: 100000,
    },
    {
      instrument_name: "BTC-25DEC26-100000-P",
      mark_iv: 59,
      open_interest: 800,
      volume: 120,
      underlying_price: 100000,
    },
    // Non-option or wrong currency ignored
    {
      instrument_name: "BTC-PERPETUAL",
      open_interest: 99999,
      underlying_price: 100000,
    },
  ],
};

describe("Deribit options volatility surface", () => {
  it("parses Deribit expiry timestamps at 08:00 UTC and rejects invalid calendar dates", () => {
    expect(parseDeribitExpiryMs("27", "NOV", "26")).toBe(Date.UTC(2026, 10, 27, 8, 0, 0));
    expect(parseDeribitExpiryMs("31", "FEB", "26")).toBeNull();
  });

  it("computes deterministic ATM IV term structure, contango, OTM skew, max pain, and OI walls", () => {
    const nowMs = Date.UTC(2026, 10, 22, 8, 0, 0);
    const contracts = parseDeribitOptions(SAMPLE_DERIBIT, "BTC");
    expect(contracts.length).toBe(6);

    const surface = computeOptionsSurface("BTC", contracts, nowMs);
    expect(surface.spot_index_price).toBe(100000);
    expect(surface.summary.call_open_interest_contracts).toBe(2600);
    expect(surface.summary.put_open_interest_contracts).toBe(1500);
    expect(surface.summary.put_call_oi_ratio).toBeCloseTo(1500 / 2600, 4);

    // Front ATM IV = avg(50, 52) = 51; 30d ATM IV = avg(57, 59) = 58 -> slope = +7 -> CONTANGO
    expect(surface.vol_regime.front_atm_iv_pct).toBe(51);
    expect(surface.vol_regime.mid_30d_atm_iv_pct).toBe(58);
    expect(surface.vol_regime.term_slope_iv_pts).toBe(7);
    expect(surface.vol_regime.structure).toBe("CONTANGO");

    // Front OTM skew = 90k Put (58) - 110k Call (54) = +4 -> PUT_PREMIUM
    expect(surface.vol_regime.front_skew_iv_pts).toBe(4);
    expect(surface.vol_regime.skew_regime).toBe("PUT_PREMIUM");

    // Nearest major expiry (27NOV26):
    // Payout at 90k = 300*10k = 3M; at 100k = 0; at 110k = 500*10k = 5M -> Max pain = 100,000!
    expect(surface.nearest_major_expiry?.expiry_code).toBe("27NOV26");
    expect(surface.nearest_major_expiry?.max_pain_strike).toBe(100000);
    expect(surface.nearest_major_expiry?.max_pain_distance_pct).toBe(0);
    expect(surface.nearest_major_expiry?.top_call_walls[0]?.strike).toBe(110000);
    expect(surface.nearest_major_expiry?.top_put_walls[0]?.strike).toBe(90000);
  });

  it("never picks a <1 DTE expiry as mid_30d_atm_iv_pct when computing term slope", () => {
    const nowMs = Date.UTC(2026, 10, 22, 0, 0, 0); // 22NOV26 00:00Z -> 22NOV26 08:00Z is 0.33 DTE
    const contracts = parseDeribitOptions(
      {
        result: [
          {
            instrument_name: "BTC-22NOV26-100000-C",
            mark_iv: 90,
            open_interest: 100,
            volume: 10,
            underlying_price: 100000,
          },
          {
            instrument_name: "BTC-20DEC26-100000-C",
            mark_iv: 50,
            open_interest: 1000,
            volume: 100,
            underlying_price: 100000,
          },
          {
            instrument_name: "BTC-22JAN27-100000-C",
            mark_iv: 60,
            open_interest: 1000,
            volume: 100,
            underlying_price: 100000,
          },
        ],
      },
      "BTC"
    );

    const surface = computeOptionsSurface("BTC", contracts, nowMs);
    expect(surface.vol_regime.front_atm_iv_pct).toBe(50);
    expect(surface.vol_regime.mid_30d_atm_iv_pct).toBe(60);
    expect(surface.vol_regime.term_slope_iv_pts).toBe(10);
    expect(surface.vol_regime.structure).toBe("CONTANGO");
  });

  it("handles route validation (400), live 200, and upstream failure (502)", async () => {
    const mockFetch: typeof fetch = async (input) => {
      if (String(input).includes("currency=BTC")) {
        return new Response(JSON.stringify(SAMPLE_DERIBIT), { status: 200 });
      }
      return new Response("upstream error", { status: 503 });
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/options/surface",
      createOptionsSurfaceHandler({ cache: new BoundedTtlCache(), fetchImpl: mockFetch })
    );

    const bad = await app.request("http://localhost/v1/options/surface?currency=DOGE");
    expect(bad.status).toBe(400);

    const ok = await app.request("http://localhost/v1/options/surface?currency=btc");
    expect(ok.status).toBe(200);
    const body = (await ok.json()) as { currency: string; spot_index_price: number };
    expect(body.currency).toBe("BTC");
    expect(body.spot_index_price).toBe(100000);

    const fail = await app.request("http://localhost/v1/options/surface?currency=ETH");
    expect(fail.status).toBe(502);
  });

  it("computes Black-76 delta and gamma accurately and returns null below 0.25 DTE", () => {
    const call = computeBlack76Greeks(100_000, 100_000, 50, 30, "C");
    const put = computeBlack76Greeks(100_000, 100_000, 50, 30, "P");
    expect(call).not.toBeNull();
    expect(put).not.toBeNull();
    expect(call!.delta).toBeCloseTo(0.52857, 4);
    expect(put!.delta).toBeCloseTo(-0.47143, 4);
    expect(call!.delta - put!.delta).toBeCloseTo(1, 6);
    expect(call!.gamma).toBeCloseTo(put!.gamma, 9);
    expect(call!.gamma).toBeGreaterThan(0);

    expect(computeBlack76Greeks(100_000, 100_000, 50, 0.24, "C")).toBeNull();
    expect(computeBlack76Greeks(0, 100_000, 50, 30, "C")).toBeNull();
    expect(computeBlack76Greeks(100_000, 100_000, 0, 30, "C")).toBeNull();
  });

  it("computes 25-delta rr25/bf25 with per-expiry forward basis, rejects out-of-band wings, and computes implied move", () => {
    const nowMs = Date.UTC(2026, 10, 22, 8, 0, 0);
    // SAMPLE_DERIBIT has 5 DTE 90k/110k wings (~6 delta < 0.15) -> rr25/bf25 must be null, variance 30d IV = 57.88%
    const sampleSurface = computeOptionsSurface(
      "BTC",
      parseDeribitOptions(SAMPLE_DERIBIT, "BTC"),
      nowMs
    );
    expect(sampleSurface.term_structure[0]?.forward_price).toBe(100_000);
    expect(sampleSurface.term_structure[0]?.implied_move_pct).toBe(5.97);
    expect(sampleSurface.term_structure[0]?.rr25_iv_pts).toBeNull();
    expect(sampleSurface.term_structure[0]?.bf25_iv_pts).toBeNull();
    expect(sampleSurface.vol_regime.front_rr25_iv_pts).toBeNull();
    expect(sampleSurface.vol_regime.front_bf25_iv_pts).toBeNull();
    expect(sampleSurface.vol_regime.iv_30d_variance_interp_pct).toBe(57.88);
    expect(sampleSurface.nearest_major_expiry?.implied_move_pct).toBe(5.97);

    // 30-DTE chain with +2% forward contango (F=102,000 vs spot=100,000) and valid 25-delta strikes
    const chain = parseDeribitOptions(
      {
        result: [
          { instrument_name: "BTC-29NOV26-100000-C", mark_iv: 50, open_interest: 100, volume: 10, underlying_price: 100_000 },
          { instrument_name: "BTC-22DEC26-92000-P", mark_iv: 60, open_interest: 400, volume: 50, underlying_price: 102_000 },
          { instrument_name: "BTC-22DEC26-100000-C", mark_iv: 55, open_interest: 600, volume: 80, underlying_price: 102_000 },
          { instrument_name: "BTC-22DEC26-100000-P", mark_iv: 55, open_interest: 400, volume: 60, underlying_price: 102_000 },
          { instrument_name: "BTC-22DEC26-114000-C", mark_iv: 54, open_interest: 500, volume: 70, underlying_price: 102_000 },
        ],
      },
      "BTC"
    );
    const surface = computeOptionsSurface("BTC", chain, nowMs);
    const decSlice = surface.term_structure.find((s) => s.expiry_code === "22DEC26");
    expect(decSlice?.forward_price).toBe(102_000);
    expect(decSlice?.rr25_iv_pts).toBe(6);
    expect(decSlice?.bf25_iv_pts).toBe(2);
    // Exact 30.00 DTE slice returns its exact ATM IV (55%)
    expect(surface.vol_regime.iv_30d_variance_interp_pct).toBe(55);
  });

  it("returns null for iv_30d_variance_interp_pct when 30 DTE is unbracketed or lower leg is <0.25 DTE", () => {
    const nowMs = Date.UTC(2026, 10, 22, 6, 0, 0); // 22NOV26 08:00Z is 0.08 DTE (< 0.25)
    const unbracketed = parseDeribitOptions(
      {
        result: [
          { instrument_name: "BTC-22NOV26-100000-C", mark_iv: 90, open_interest: 50, volume: 5, underlying_price: 100_000 },
          { instrument_name: "BTC-05JAN27-100000-C", mark_iv: 58, open_interest: 500, volume: 50, underlying_price: 100_000 },
        ],
      },
      "BTC"
    );
    const surface = computeOptionsSurface("BTC", unbracketed, nowMs);
    expect(surface.vol_regime.iv_30d_variance_interp_pct).toBeNull();
    expect(surface.term_structure[0]?.rr25_iv_pts).toBeNull();
    expect(surface.term_structure[0]?.bf25_iv_pts).toBeNull();
  });

  it("computes nearest_major_expiry GEX (OI * gamma * F^2 * 0.01) and returns null for <0.25 DTE or missing IVs", () => {
    const nowMs = Date.UTC(2026, 10, 22, 8, 0, 0);
    const surface = computeOptionsSurface(
      "BTC",
      parseDeribitOptions(SAMPLE_DERIBIT, "BTC"),
      nowMs
    );
    const gex = surface.nearest_major_expiry?.gex;
    expect(gex).not.toBeNull();
    expect(gex?.convention).toBe("CALL_MINUS_PUT_OI_GAMMA");
    expect(gex?.forward_price).toBe(100_000);
    // 27NOV26 has larger call OI (500 @ 100k + 900 @ 110k) than put OI (300 @ 100k + 400 @ 90k) -> positive net GEX
    expect(gex!.net_call_minus_put_usd_per_1pct).toBeGreaterThan(0);
    expect(gex!.gross_gamma_usd_per_1pct).toBeGreaterThan(gex!.net_call_minus_put_usd_per_1pct);
    expect(gex!.top_gamma_strikes.length).toBeLessThanOrEqual(3);
    expect(gex!.top_gamma_strikes[0]?.strike).toBe(100_000);

    // <0.25 DTE only expiry -> gex is null
    const dyingNow = Date.UTC(2026, 10, 27, 4, 0, 0); // 4 hours = 0.17 DTE
    const dying = computeOptionsSurface(
      "BTC",
      parseDeribitOptions(
        {
          result: [
            { instrument_name: "BTC-27NOV26-100000-C", mark_iv: 80, open_interest: 500, volume: 10, underlying_price: 100_000 },
          ],
        },
        "BTC"
      ),
      dyingNow
    );
    expect(dying.nearest_major_expiry?.gex).toBeNull();

    // Positive OI but missing mark_iv -> gex must be null (never synthetic $0)
    const noIv = computeOptionsSurface(
      "BTC",
      parseDeribitOptions(
        {
          result: [
            { instrument_name: "BTC-27NOV26-100000-C", mark_iv: null, open_interest: 500, volume: 10, underlying_price: 100_000 },
          ],
        },
        "BTC"
      ),
      nowMs
    );
    expect(noIv.nearest_major_expiry?.gex).toBeNull();
  });

  it("filters 25-delta candidates to strictly OTM in-band strikes before choosing closest delta", () => {
    const nowMs = Date.UTC(2026, 10, 22, 8, 0, 0);

    // 30-DTE chain: 86800P has |delta|≈0.145 (dist 0.105, out of [0.15, 0.38]) while 96000P has |delta|≈0.361 (dist 0.111, in band)
    const asymmetric = computeOptionsSurface(
      "BTC",
      parseDeribitOptions(
        {
          result: [
            { instrument_name: "BTC-22DEC26-86800-P", mark_iv: 50, open_interest: 100, volume: 10, underlying_price: 100_000 },
            { instrument_name: "BTC-22DEC26-96000-P", mark_iv: 58, open_interest: 200, volume: 20, underlying_price: 100_000 },
            { instrument_name: "BTC-22DEC26-100000-C", mark_iv: 55, open_interest: 300, volume: 30, underlying_price: 100_000 },
            { instrument_name: "BTC-22DEC26-112000-C", mark_iv: 52, open_interest: 200, volume: 20, underlying_price: 100_000 },
          ],
        },
        "BTC"
      ),
      nowMs
    );
    expect(asymmetric.term_structure[0]?.rr25_iv_pts).toBe(6);
    expect(asymmetric.term_structure[0]?.bf25_iv_pts).toBe(0);

    // 365-DTE 70%-IV chain: ATM put (K=F) has |delta|≈0.363 (inside [0.15, 0.38]) but must NOT substitute as an OTM 25d put
    const atmPutOnly = computeOptionsSurface(
      "BTC",
      parseDeribitOptions(
        {
          result: [
            { instrument_name: "BTC-22NOV27-100000-P", mark_iv: 70, open_interest: 200, volume: 20, underlying_price: 100_000 },
            { instrument_name: "BTC-22NOV27-100000-C", mark_iv: 70, open_interest: 200, volume: 20, underlying_price: 100_000 },
            { instrument_name: "BTC-22NOV27-190000-C", mark_iv: 72, open_interest: 200, volume: 20, underlying_price: 100_000 },
          ],
        },
        "BTC"
      ),
      nowMs
    );
    expect(atmPutOnly.term_structure[0]?.rr25_iv_pts).toBeNull();
    expect(atmPutOnly.term_structure[0]?.bf25_iv_pts).toBeNull();
  });
});
