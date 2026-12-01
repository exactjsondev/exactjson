import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache } from "../src/lib/cache";
import { createEvmAddressRiskHandler } from "../src/packs/markets/routes/evmAddressRisk";
import { createStablecoinsHealthHandler } from "../src/packs/markets/routes/stablecoinsHealth";
import type { AppBindings } from "../src/types";

const NOW_MS = Date.UTC(2026, 11, 1, 21, 30, 0);

const SAMPLE_STABLECOINS = {
  peggedAssets: [
    {
      id: "2",
      name: "USD Coin",
      symbol: "USDC",
      gecko_id: "usd-coin",
      pegType: "peggedUSD",
      pegMechanism: "fiat-backed",
      price: 0.9999,
      circulating: { peggedUSD: 72_000_000_000 },
      circulatingPrevDay: { peggedUSD: 71_800_000_000 },
      circulatingPrevWeek: { peggedUSD: 71_000_000_000 },
      circulatingPrevMonth: { peggedUSD: 68_000_000_000 },
      chainCirculating: {
        Ethereum: { current: { peggedUSD: 45_000_000_000 } },
        Solana: { current: { peggedUSD: 15_000_000_000 } },
        Base: { current: { peggedUSD: 12_000_000_000 } },
      },
    },
    {
      id: "99",
      name: "Synthetic Broken Dollar",
      symbol: "SBUSD",
      gecko_id: "sbusd",
      pegType: "peggedUSD",
      pegMechanism: "algorithmic",
      price: 0.962,
      circulating: { peggedUSD: 85_000_000 },
      circulatingPrevDay: { peggedUSD: 95_000_000 },
      circulatingPrevWeek: { peggedUSD: 120_000_000 },
      circulatingPrevMonth: { peggedUSD: 150_000_000 },
      chainCirculating: {
        Ethereum: { current: { peggedUSD: 85_000_000 } },
      },
    },
    {
      id: "50",
      name: "Euro Coin",
      symbol: "EURC",
      gecko_id: "euro-coin",
      pegType: "peggedEUR",
      pegMechanism: "fiat-backed",
      price: 1.054,
      circulating: { peggedEUR: 90_000_000 },
      circulatingPrevDay: { peggedEUR: 89_500_000 },
      circulatingPrevWeek: { peggedEUR: 88_000_000 },
      circulatingPrevMonth: { peggedEUR: 85_000_000 },
      chainCirculating: {
        Base: { current: { peggedEUR: 50_000_000 } },
        Ethereum: { current: { peggedEUR: 40_000_000 } },
      },
    },
  ],
};

describe("markets pack — /v1/defi/stablecoins-health & /v1/evm/address-risk", () => {
  it("screens stablecoins, flags active depegs & redemption runs, and avoids false $1.00 bps drift on EURC (200/400/404/502)", async () => {
    const app = new Hono<AppBindings>();
    app.get(
      "/v1/defi/stablecoins-health",
      createStablecoinsHealthHandler({
        cache: new BoundedTtlCache(16),
        fetchImpl: async () => new Response(JSON.stringify(SAMPLE_STABLECOINS), { status: 200 }),
        nowMs: () => NOW_MS,
      }),
    );

    // 1. Market screen default USD
    const screenRes = await app.request("http://localhost/v1/defi/stablecoins-health?limit=5");
    expect(screenRes.status).toBe(200);
    const screenBody = (await screenRes.json()) as {
      mode: string;
      stablecoins: Array<Record<string, unknown>>;
      depeg_watchlist: Array<Record<string, unknown>>;
    };
    expect(screenBody.mode).toBe("market_screen");
    expect(screenBody.stablecoins.length).toBe(2);
    expect(screenBody.stablecoins[0]?.symbol).toBe("USDC");
    expect(screenBody.stablecoins[0]?.health_status).toBe("HEALTHY");
    expect(screenBody.stablecoins[0]?.peg_deviation_bps).toBe(-1);
    expect(screenBody.depeg_watchlist.length).toBe(1);
    expect(screenBody.depeg_watchlist[0]?.symbol).toBe("SBUSD");
    expect(screenBody.depeg_watchlist[0]?.health_status).toBe("CRITICAL_DEPEG");

    // 2. Single EURC lookup does not falsely compare EURUSD spot ($1.054) against $1.00
    const eurcRes = await app.request("http://localhost/v1/defi/stablecoins-health?symbol=eurc");
    expect(eurcRes.status).toBe(200);
    const eurcBody = (await eurcRes.json()) as {
      stablecoins: Array<{ symbol: string; peg_target_usd: number | null; peg_deviation_bps: number | null; health_status: string }>;
    };
    expect(eurcBody.stablecoins[0]?.symbol).toBe("EURC");
    expect(eurcBody.stablecoins[0]?.peg_target_usd).toBeNull();
    expect(eurcBody.stablecoins[0]?.peg_deviation_bps).toBeNull();
    expect(eurcBody.stablecoins[0]?.health_status).toBe("HEALTHY");

    // 3. 404 unknown symbol & 400 invalid params
    expect(
      (await app.request("http://localhost/v1/defi/stablecoins-health?symbol=NONEXISTENT")).status,
    ).toBe(404);
    expect(
      (await app.request("http://localhost/v1/defi/stablecoins-health?peg=JPY")).status,
    ).toBe(400);
    expect(
      (await app.request("http://localhost/v1/defi/stablecoins-health?limit=99")).status,
    ).toBe(400);

    // 4. 502 fail-closed on upstream failure
    const errApp = new Hono<AppBindings>();
    errApp.get(
      "/v1/defi/stablecoins-health",
      createStablecoinsHealthHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => new Response("Gateway Timeout", { status: 504 }),
      }),
    );
    expect((await errApp.request("http://localhost/v1/defi/stablecoins-health")).status).toBe(502);
  });

  it("audits EVM counterparty addresses, detects sanctions/phishing, EIP-7702 delegations, EIP-1167 proxies, and enforces MODERATE floor on RPC outage (200/400/502)", async () => {
    const cleanGoPlus = {
      code: 1,
      message: "ok",
      result: {
        sanctioned: "0",
        phishing_activities: "0",
        stealing_attack: "0",
        cybercrime: "0",
        money_laundering: "0",
        mixer: "0",
        darkweb_transactions: "0",
        financial_crime: "0",
        blackmail_activities: "0",
        malicious_mining_activities: "0",
        honeypot_related_address: "0",
        fake_token: "0",
        fake_kyc: "0",
        fake_standard_interface: "0",
        gas_abuse: "0",
        reinit: "0",
        blacklist_doubt: "0",
        number_of_malicious_contracts_created: "0",
        contract_address: "0",
        data_source: "",
      },
    };

    // 1. EIP-7702 code-delegated EOA detection
    const delegateTarget = "1111111111111111111111111111111111111111";
    const app7702 = new Hono<AppBindings>();
    app7702.get(
      "/v1/evm/address-risk",
      createEvmAddressRiskHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("gopluslabs.io")) {
            return new Response(JSON.stringify(cleanGoPlus), { status: 200 });
          }
          return new Response(
            JSON.stringify([
              { jsonrpc: "2.0", id: 1, result: `0xef0100${delegateTarget}` },
              { jsonrpc: "2.0", id: 2, result: "0xc" },
            ]),
            { status: 200 },
          );
        },
      }),
    );

    const r7702 = await app7702.request(
      "http://localhost/v1/evm/address-risk?address=0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045&chain=base",
    );
    expect(r7702.status).toBe(200);
    const b7702 = (await r7702.json()) as {
      risk_tier: string;
      safe_to_interact: boolean;
      entity_kind: string;
      flags: string[];
      onchain_account: { eip7702_delegate_address: string | null; outgoing_tx_count: number };
    };
    expect(b7702.entity_kind).toBe("EIP_7702_DELEGATED_EOA");
    expect(b7702.risk_tier).toBe("MODERATE");
    expect(b7702.safe_to_interact).toBe(false);
    expect(b7702.flags).toContain("EIP_7702_CODE_DELEGATION_ACTIVE");
    expect(b7702.onchain_account.eip7702_delegate_address).toBe(`0x${delegateTarget}`);
    expect(b7702.onchain_account.outgoing_tx_count).toBe(12);

    // 2. Sanctioned + phishing attacker -> CRITICAL 100
    const sanctionedApp = new Hono<AppBindings>();
    sanctionedApp.get(
      "/v1/evm/address-risk",
      createEvmAddressRiskHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("gopluslabs.io")) {
            return new Response(
              JSON.stringify({
                code: 1,
                message: "ok",
                result: {
                  ...cleanGoPlus.result,
                  sanctioned: "1",
                  phishing_activities: "1",
                  data_source: "OFAC, SlowMist",
                },
              }),
              { status: 200 },
            );
          }
          // Simulate RPC down -> partial visibility floor still works while GoPlus reports CRITICAL
          return new Response("RPC error", { status: 502 });
        },
      }),
    );

    const rSanc = await sanctionedApp.request(
      "http://localhost/v1/evm/address-risk?address=0x098B716B8Aaf21512996dC57EB0615e2383E2f96&chain=ethereum",
    );
    expect(rSanc.status).toBe(200);
    const bSanc = (await rSanc.json()) as {
      risk_score: number;
      risk_tier: string;
      safe_to_interact: boolean;
      flags: string[];
    };
    expect(bSanc.risk_score).toBe(100);
    expect(bSanc.risk_tier).toBe("CRITICAL");
    expect(bSanc.safe_to_interact).toBe(false);
    expect(bSanc.flags).toEqual(
      expect.arrayContaining(["SANCTIONED_ADDRESS", "PHISHING_ADDRESS", "ONCHAIN_RPC_UNAVAILABLE"]),
    );

    // 3. 400 validation & 502 fail-closed when GoPlus fails
    expect((await app7702.request("http://localhost/v1/evm/address-risk?address=bad")).status).toBe(
      400,
    );
    expect(
      (
        await app7702.request(
          "http://localhost/v1/evm/address-risk?address=0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045&chain=solana",
        )
      ).status,
    ).toBe(400);

    const failGoPlusApp = new Hono<AppBindings>();
    failGoPlusApp.get(
      "/v1/evm/address-risk",
      createEvmAddressRiskHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () =>
          new Response(JSON.stringify({ code: 4029, message: "rate limit" }), { status: 200 }),
      }),
    );
    const rFail = await failGoPlusApp.request(
      "http://localhost/v1/evm/address-risk?address=0xd8dA6BF26964aF9D7eEd9e03E53415D37aA96045",
    );
    expect(rFail.status).toBe(502);
  });
});
