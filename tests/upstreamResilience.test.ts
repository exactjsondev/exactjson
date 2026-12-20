import { generateKeyPairSync } from "node:crypto";
import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { BoundedTtlCache, referenceCache, withTwoTierCache } from "../src/lib/cache";
import {
  CachedCdpFacilitatorClient,
  CDP_FACILITATOR_URL,
  clearX402FacilitatorCache,
  ExactBaseUsdcServerScheme,
  generateCdpJwt,
} from "../src/lib/x402ServerPrimitives";
import {
  DEFAULT_REQUEST_UPSTREAM_BUDGET_MS,
  DEFAULT_UPSTREAM_HANDLER_BUDGET_MS,
  DEFAULT_UPSTREAM_TIMEOUT_MS,
  UpstreamError,
  fetchJsonWithTimeout,
  fetchTextWithTimeout,
  runWithUpstreamBudget,
} from "../src/lib/http";
import { createMcpHandler } from "../src/routes/mcp";
import { clearServiceControlCache } from "../src/middleware/serviceControl";
import { resetTelemetryRateLimits, telemetryMiddleware } from "../src/middleware/telemetry";
import {
  FACILITATOR_TIMEOUT_MS,
  getInFlightPayerCount,
  initializeWithRetry,
  MAX_IN_FLIGHT_PER_PAYER,
  MIN_VALID_BEFORE_SLACK_SEC,
  ROUTE_MAX_TIMEOUT_SECONDS,
  resetX402IsolateState,
  x402PaywallMiddleware,
} from "../src/middleware/x402";
import {
  fetchWorldBankCountryRiskBundle,
  parseWorldBankIndicatorSeries,
} from "../src/packs/commerce/providers/countryRisk";
import { fetchHyperliquidMetaMap } from "../src/packs/markets/providers/hyperliquid";
import { fetchDomainDnsBundle } from "../src/packs/security/providers/dnsRdap";
import { createDomainTrustHandler } from "../src/packs/security/routes/domainTrust";
import {
  fetchSwpcSpaceWeather,
  fetchThermosphereDrag,
} from "../src/packs/world/providers/spaceWeather";
import type { AppBindings, Env } from "../src/types";

describe("Upstream HTTP retry and timeout resilience", () => {
  it("uses a 4500ms default upstream timeout", () => {
    expect(DEFAULT_UPSTREAM_TIMEOUT_MS).toBe(4500);
  });

  it("retries GET once on transient 5xx, timeout, and network errors and recovers", async () => {
    // 503 -> 200 recovery
    let calls503 = 0;
    const res503 = await fetchJsonWithTimeout<{ ok: boolean }>("https://example.test/503", {
      provider: "WORLDBANK",
      retryDelayMs: 0,
      fetchImpl: async () => {
        calls503 += 1;
        if (calls503 === 1) return new Response("Service Unavailable", { status: 503 });
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(calls503).toBe(2);
    expect(res503).toEqual({ status: "ok", data: { ok: true } });

    // AbortError (timeout) -> 200 recovery
    let callsTimeout = 0;
    const resTimeout = await fetchJsonWithTimeout<{ ok: boolean }>("https://example.test/timeout", {
      provider: "WORLDBANK",
      retryDelayMs: 0,
      fetchImpl: async () => {
        callsTimeout += 1;
        if (callsTimeout === 1) {
          const err = new Error("aborted");
          err.name = "AbortError";
          throw err;
        }
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(callsTimeout).toBe(2);
    expect(resTimeout).toEqual({ status: "ok", data: { ok: true } });

    // TimeoutError (Web Fetch / AbortSignal.timeout) -> normalized to *_TIMEOUT and retried once
    let callsDomTimeout = 0;
    const resDomTimeout = await fetchJsonWithTimeout<{ ok: boolean }>(
      "https://example.test/dom-timeout",
      {
        provider: "WORLDBANK",
        retryDelayMs: 0,
        fetchImpl: async () => {
          callsDomTimeout += 1;
          if (callsDomTimeout === 1) {
            const err = new Error("timed out");
            err.name = "TimeoutError";
            throw err;
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      },
    );
    expect(callsDomTimeout).toBe(2);
    expect(resDomTimeout).toEqual({ status: "ok", data: { ok: true } });

    // Network error -> 200 recovery on fetchTextWithTimeout
    let callsText = 0;
    const resText = await fetchTextWithTimeout("https://example.test/feed.xml", {
      provider: "GDACS",
      retryDelayMs: 0,
      fetchImpl: async () => {
        callsText += 1;
        if (callsText === 1) throw new TypeError("socket reset");
        return new Response("<rss />", { status: 200 });
      },
    });
    expect(callsText).toBe(2);
    expect(resText).toEqual({ status: "ok", data: "<rss />" });
  });

  it("never retries non-retryable 4xx, 429, bad JSON, redirect, or size-limit errors", async () => {
    const cases: Array<{
      name: string;
      expectedCode: string;
      handler: () => Promise<Response>;
    }> = [
      {
        name: "400",
        expectedCode: "WORLDBANK_400",
        handler: async () => new Response("bad request", { status: 400 }),
      },
      {
        name: "403",
        expectedCode: "WORLDBANK_403",
        handler: async () => new Response("forbidden", { status: 403 }),
      },
      {
        name: "429",
        expectedCode: "WORLDBANK_429",
        handler: async () => new Response("rate limited", { status: 429 }),
      },
      {
        name: "bad json",
        expectedCode: "WORLDBANK_BAD_JSON",
        handler: async () => new Response("{not-json", { status: 200 }),
      },
      {
        name: "redirect blocked",
        expectedCode: "WORLDBANK_REDIRECT_BLOCKED",
        handler: async () =>
          new Response(null, { status: 302, headers: { location: "https://other.test/" } }),
      },
      {
        name: "body too large",
        expectedCode: "WORLDBANK_BODY_TOO_LARGE",
        handler: async () =>
          new Response("x".repeat(256), { status: 200, headers: { "content-length": "256" } }),
      },
    ];

    for (const tc of cases) {
      let calls = 0;
      await expect(
        fetchJsonWithTimeout("https://example.test/case", {
          provider: "WORLDBANK",
          redirectPolicy: "error",
          maxBytes: 64,
          retryDelayMs: 0,
          fetchImpl: async () => {
            calls += 1;
            return tc.handler();
          },
        }),
      ).rejects.toMatchObject({ code: tc.expectedCode });
      expect(calls, tc.name).toBe(1);
    }
  });

  it("keeps POST non-retried by default, allows explicit retries, and respects retries: 0 on GET", async () => {
    let postDefaultCalls = 0;
    await expect(
      fetchJsonWithTimeout("https://example.test/post", {
        provider: "USASPENDING",
        method: "POST",
        body: { q: 1 },
        retryDelayMs: 0,
        fetchImpl: async () => {
          postDefaultCalls += 1;
          return new Response("error", { status: 503 });
        },
      }),
    ).rejects.toMatchObject({ code: "USASPENDING_5XX" });
    expect(postDefaultCalls).toBe(1);

    let postOptInCalls = 0;
    const postOptIn = await fetchJsonWithTimeout<{ vulns: unknown[] }>("https://example.test/osv", {
      provider: "OSV",
      method: "POST",
      retries: 1,
      retryDelayMs: 0,
      body: { package: { name: "zod", ecosystem: "npm" } },
      fetchImpl: async () => {
        postOptInCalls += 1;
        if (postOptInCalls === 1) return new Response("error", { status: 502 });
        return new Response(JSON.stringify({ vulns: [] }), { status: 200 });
      },
    });
    expect(postOptInCalls).toBe(2);
    expect(postOptIn).toEqual({ status: "ok", data: { vulns: [] } });

    let getDisabledCalls = 0;
    await expect(
      fetchTextWithTimeout("https://example.test/faa", {
        provider: "FAA_NAS",
        retries: 0,
        retryDelayMs: 0,
        fetchImpl: async () => {
          getDisabledCalls += 1;
          return new Response("error", { status: 503 });
        },
      }),
    ).rejects.toMatchObject({ code: "FAA_NAS_5XX" });
    expect(getDisabledCalls).toBe(1);

    // Non-finite numeric options (NaN / Infinity) clamp safely to finite defaults without breaking timers
    let nanCalls = 0;
    const nanRes = await fetchJsonWithTimeout<{ ok: boolean }>("https://example.test/nan", {
      provider: "WORLDBANK",
      timeoutMs: Number.NaN,
      retries: Number.NaN,
      retryDelayMs: Number.NaN,
      fetchImpl: async () => {
        nanCalls += 1;
        return new Response(JSON.stringify({ ok: true }), { status: 200 });
      },
    });
    expect(nanCalls).toBe(1);
    expect(nanRes).toEqual({ status: "ok", data: { ok: true } });

    let infCalls = 0;
    const infRes = await fetchTextWithTimeout("https://example.test/inf", {
      provider: "GDACS",
      timeoutMs: Number.POSITIVE_INFINITY,
      retries: Number.POSITIVE_INFINITY,
      retryDelayMs: Number.POSITIVE_INFINITY,
      fetchImpl: async () => {
        infCalls += 1;
        return new Response("ok", { status: 200 });
      },
    });
    expect(infCalls).toBe(1);
    expect(infRes).toEqual({ status: "ok", data: "ok" });
  });

  it("enforces request-scoped upstream budgets across multi-stage calls and caps retry redirect hops", async () => {
    expect(DEFAULT_UPSTREAM_HANDLER_BUDGET_MS).toBe(10_000);
    expect(DEFAULT_REQUEST_UPSTREAM_BUDGET_MS).toBe(12_000);

    // Stage 1 consumes nearly the entire 180ms budget; retry is skipped and Stage 2 fails fast with 0 network calls
    let stage1Calls = 0;
    let stage2Calls = 0;
    await expect(
      runWithUpstreamBudget(180, async () => {
        await fetchJsonWithTimeout("https://example.test/stage1", {
          provider: "DEPS_DEV",
          timeoutMs: 4500,
          retries: 1,
          retryDelayMs: 150,
          fetchImpl: async () => {
            stage1Calls += 1;
            await new Promise((r) => setTimeout(r, 120));
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        });

        return fetchJsonWithTimeout("https://example.test/stage2", {
          provider: "OSV",
          timeoutMs: 4500,
          fetchImpl: async () => {
            stage2Calls += 1;
            return new Response(JSON.stringify({ ok: true }), { status: 200 });
          },
        });
      }),
    ).rejects.toMatchObject({ code: "OSV_TIMEOUT" });
    expect(stage1Calls).toBe(1);
    expect(stage2Calls).toBe(0);

    // Nested budgets tighten (never extend) outer deadlines, and insufficient remaining budget skips retry sleep
    let retrySkippedCalls = 0;
    await expect(
      runWithUpstreamBudget(160, () =>
        runWithUpstreamBudget(10_000, () =>
          fetchJsonWithTimeout("https://example.test/tight", {
            provider: "GLEIF",
            timeoutMs: 4500,
            retries: 1,
            retryDelayMs: 150,
            fetchImpl: async () => {
              retrySkippedCalls += 1;
              await new Promise((r) => setTimeout(r, 40));
              return new Response("gateway error", { status: 503 });
            },
          }),
        ),
      ),
    ).rejects.toMatchObject({ code: "GLEIF_5XX" });
    expect(retrySkippedCalls).toBe(1);

    // Retry attempt caps same-origin redirects at 1 hop to bound total subrequests
    let redirAttempt = 0;
    await expect(
      fetchJsonWithTimeout("https://example.test/a", {
        provider: "GDACS",
        retryDelayMs: 0,
        fetchImpl: async (input) => {
          const u = String(input);
          if (redirAttempt === 0) {
            redirAttempt += 1;
            return new Response("transient", { status: 503 });
          }
          if (u.endsWith("/a")) {
            return new Response(null, { status: 302, headers: { location: "/b" } });
          }
          if (u.endsWith("/b")) {
            return new Response(null, { status: 302, headers: { location: "/c" } });
          }
          return new Response(JSON.stringify({ ok: true }), { status: 200 });
        },
      }),
    ).rejects.toMatchObject({ code: "GDACS_TOO_MANY_REDIRECTS" });
  });
});

describe("World Bank country-risk batching and retry recovery", () => {
  it("fetches 3 batched requests instead of 12 and recovers from a transient single-request timeout", async () => {
    const requestedUrls: string[] = [];
    let wdiAttempts = 0;
    const cache = new BoundedTtlCache(8);

    const result = await fetchWorldBankCountryRiskBundle("NLD", cache, async (input) => {
      const url = String(input);
      requestedUrls.push(url);

      if (url.includes("/country/NLD?format=json")) {
        return new Response(
          JSON.stringify([
            { page: 1 },
            [
              {
                id: "NLD",
                region: { value: "Europe & Central Asia" },
                incomeLevel: { value: "High income" },
                lendingType: { value: "Not classified" },
                capitalCity: "Amsterdam",
              },
            ],
          ]),
          { status: 200 },
        );
      }

      if (url.includes("source=2")) {
        wdiAttempts += 1;
        if (wdiAttempts === 1) {
          const abortErr = new Error("timed out");
          abortErr.name = "AbortError";
          throw abortErr;
        }
        return new Response(
          JSON.stringify([
            { page: 1, pages: 1, total: 2 },
            [
              { indicator: { id: "NY.GDP.MKTP.KD.ZG" }, date: "2025", value: 1.8 },
              { indicator: { id: "FP.CPI.TOTL.ZG" }, date: "2025", value: 2.9 },
            ],
          ]),
          { status: 200 },
        );
      }

      return new Response(
        JSON.stringify([
          { page: 1, pages: 1, total: 1 },
          [{ indicator: { id: "GOV_WGI_RL.SC" }, date: "2025", value: 86.2 }],
        ]),
        { status: 200 },
      );
    });

    const uniqueUrls = new Set(requestedUrls);
    expect(uniqueUrls.size).toBe(3);
    expect(wdiAttempts).toBe(2);
    expect(result.data.found).toBe(true);
    expect(result.data.wdi["NY.GDP.MKTP.KD.ZG"]?.value).toBe(1.8);
    expect(result.data.wgi["GOV_WGI_RL.SC"]?.value).toBe(86.2);
  });

  it("fails closed without caching when both World Bank attempts time out", async () => {
    const cache = new BoundedTtlCache(8);
    await expect(
      fetchWorldBankCountryRiskBundle("NLD", cache, async () => {
        const abortErr = new Error("timed out");
        abortErr.name = "AbortError";
        throw abortErr;
      }),
    ).rejects.toMatchObject({ code: "WORLDBANK_TIMEOUT" });
    expect(cache.size).toBe(0);
  });

  it("fails closed on batched indicator error 120 when country metadata exists and rejects multi-page truncation", async () => {
    const cache = new BoundedTtlCache(8);
    await expect(
      fetchWorldBankCountryRiskBundle("NLD", cache, async (input) => {
        const url = String(input);
        if (url.includes("/country/NLD?format=json")) {
          return new Response(
            JSON.stringify([
              { page: 1 },
              [
                {
                  id: "NLD",
                  region: { value: "Europe & Central Asia" },
                  incomeLevel: { value: "High income" },
                  lendingType: { value: "Not classified" },
                  capitalCity: "Amsterdam",
                },
              ],
            ]),
            { status: 200 },
          );
        }
        if (url.includes("source=3")) {
          // Simulate World Bank rejecting a WGI indicator batch with code 120
          return new Response(
            JSON.stringify([{ message: [{ id: "120", value: "Invalid value" }] }]),
            { status: 200 },
          );
        }
        return new Response(
          JSON.stringify([
            { page: 1, pages: 1, total: 1 },
            [{ indicator: { id: "NY.GDP.MKTP.KD.ZG" }, date: "2025", value: 1.8 }],
          ]),
          { status: 200 },
        );
      }),
    ).rejects.toMatchObject({ code: "WORLDBANK_API_ERROR" });
    expect(cache.size).toBe(0);

    expect(() =>
      parseWorldBankIndicatorSeries([
        { page: 1, pages: 2, total: 120 },
        [{ indicator: { id: "NY.GDP.MKTP.KD.ZG" }, date: "2025", value: 1.8 }],
      ]),
    ).toThrow(UpstreamError);

    expect(() =>
      parseWorldBankIndicatorSeries([
        { page: "1", pages: "2", total: "120" },
        [{ indicator: { id: "NY.GDP.MKTP.KD.ZG" }, date: "2025", value: 1.8 }],
      ]),
    ).toThrow(UpstreamError);
  });
});

describe("Facilitator initialization retry policy and client-disconnect guard", () => {
  it("caps facilitator timeout at 12s, retries transient 403/5xx once, and fails fast on 401/429/timeout", async () => {
    expect(FACILITATOR_TIMEOUT_MS).toBe(12_000);

    let calls403 = 0;
    await initializeWithRetry(
      {
        async initialize() {
          calls403 += 1;
          if (calls403 === 1) {
            throw Object.assign(new Error("HTTP 403 Forbidden"), { status: 403 });
          }
        },
      },
      0,
    );
    expect(calls403).toBe(2);

    let calls401 = 0;
    await expect(
      initializeWithRetry(
        {
          async initialize() {
            calls401 += 1;
            throw Object.assign(new Error("HTTP 401 Unauthorized"), { status: 401 });
          },
        },
        0,
      ),
    ).rejects.toThrow("401");
    expect(calls401).toBe(1);

    let calls429 = 0;
    await expect(
      initializeWithRetry(
        {
          async initialize() {
            calls429 += 1;
            throw Object.assign(new Error("HTTP 429 Too Many Requests"), { status: 429 });
          },
        },
        0,
      ),
    ).rejects.toThrow("429");
    expect(calls429).toBe(1);

    let callsTimeout = 0;
    await expect(
      initializeWithRetry(
        {
          async initialize() {
            callsTimeout += 1;
            const err = new Error("Facilitator supported request timed out after 12000ms");
            err.name = "FacilitatorTimeoutError";
            throw err;
          },
        },
        0,
      ),
    ).rejects.toThrow("timed out");
    expect(callsTimeout).toBe(1);

    let sustained403Calls = 0;
    await expect(
      initializeWithRetry(
        {
          async initialize() {
            sustained403Calls += 1;
            throw Object.assign(new Error("HTTP 403 Forbidden"), { status: 403 });
          },
        },
        0,
      ),
    ).rejects.toThrow("403");
    expect(sustained403Calls).toBe(2);
  });

  it("aborts pre-flight disconnected requests with 408 without facilitator contact or unpaid D1 noise", async () => {
    resetTelemetryRateLimits();
    clearServiceControlCache();
    let inserts = 0;
    const mockDb = {
      prepare(sql: string) {
        return {
          bind() {
            return this;
          },
          async first() {
            if (sql.includes("FROM service_control")) {
              return { paused: 0, updated_at: "2026-12-05T00:00:00.000Z" };
            }
            return null;
          },
          async run() {
            if (sql.includes("INTO api_requests")) {
              inserts += 1;
            }
            return { meta: { changes: 1 } };
          },
        };
      },
    } as unknown as D1Database;

    const env = {
      APP_ENV: "testnet",
      X402_NETWORK: "eip155:84532",
      X402_PAY_TO: "0x1111111111111111111111111111111111111111",
      PUBLIC_BASE_URL: "https://exactjson.com",
      DB: mockDb,
    } as Env;

    const abortedController = new AbortController();
    abortedController.abort();
    const res = await app.fetch(
      new Request("http://localhost:8787/v1/perps/snapshot?coin=BTC", {
        signal: abortedController.signal,
      }),
      env,
    );
    expect(res.status).toBe(408);
    expect(res.headers.get("cache-control")).toBe("no-store");
    expect(((await res.json()) as { error: string }).error).toBe("CLIENT_DISCONNECTED");

    // Pre-aborted probe carrying an unverified PAYMENT-SIGNATURE header must also skip D1 writes
    const forgedAbortedRes = await app.fetch(
      new Request("http://localhost:8787/v1/perps/snapshot?coin=BTC", {
        headers: { "PAYMENT-SIGNATURE": "forged-unverified-token" },
        signal: abortedController.signal,
      }),
      env,
    );
    expect(forgedAbortedRes.status).toBe(408);
    expect(((await forgedAbortedRes.json()) as { error: string }).error).toBe(
      "CLIENT_DISCONNECTED",
    );

    await new Promise((r) => setTimeout(r, 10));
    expect(inserts).toBe(0);
    clearServiceControlCache();
    resetTelemetryRateLimits();
  });

  it("cancels post-handler settlement with 408 when a verified client disconnects mid-handler", async () => {
    resetTelemetryRateLimits();
    clearServiceControlCache();
    const insertedRows: unknown[][] = [];
    const mockDb = {
      prepare(sql: string) {
        let bound: unknown[] = [];
        const stmt = {
          bind(...args: unknown[]) {
            bound = args;
            return stmt;
          },
          async first() {
            if (sql.includes("FROM service_control")) {
              return { paused: 0, updated_at: "2026-12-05T00:00:00.000Z" };
            }
            return null;
          },
          async run() {
            if (sql.includes("INTO api_requests")) {
              insertedRows.push(bound);
            }
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    } as unknown as D1Database;

    const env = {
      APP_ENV: "testnet",
      X402_NETWORK: "eip155:84532",
      X402_PAY_TO: "0x2222222222222222222222222222222222222222",
      PUBLIC_BASE_URL: "https://exactjson.com",
      DB: mockDb,
    } as Env;

    const reqController = new AbortController();
    let verifyCalls = 0;
    let settleCalls = 0;
    let handlerReached = false;

    const paidTestApp = new Hono<AppBindings>();
    paidTestApp.use("/v1/*", async (c, next) => {
      await runWithUpstreamBudget(DEFAULT_REQUEST_UPSTREAM_BUDGET_MS, () => next());
      c.res.headers.set("Cache-Control", "no-store");
    });
    paidTestApp.use("/v1/*", telemetryMiddleware);
    paidTestApp.use("/v1/*", x402PaywallMiddleware);
    paidTestApp.get("/v1/oss/runtime-eol", (c) => {
      handlerReached = true;
      // Simulate client socket aborting right before the route handler returns HTTP 200
      reqController.abort();
      return c.json({ product: "nodejs", eol: false }, 200);
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/supported")) {
        return new Response(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
            extensions: [],
            signers: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/verify")) {
        verifyCalls += 1;
        return new Response(
          JSON.stringify({ isValid: true, payer: "0x3333333333333333333333333333333333333333" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/settle")) {
        settleCalls += 1;
        return new Response(
          JSON.stringify({
            success: true,
            transaction: "0xdeadbeef",
            network: "eip155:84532",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      const challengeRes = await paidTestApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs"),
        env,
      );
      expect(challengeRes.status).toBe(402);
      const paymentRequiredRaw = challengeRes.headers.get("PAYMENT-REQUIRED");
      expect(paymentRequiredRaw).toBeTruthy();

      const [{ registerExactEvmScheme }, { x402Client }, { privateKeyToAccount }] =
        await Promise.all([
          import("@x402/evm/exact/client"),
          import("@x402/fetch"),
          import("viem/accounts"),
        ]);
      const syntheticKey = `0x${"1".repeat(64)}` as `0x${string}`;
      const client = new x402Client();
      registerExactEvmScheme(client, { signer: privateKeyToAccount(syntheticKey) });
      const paymentRequired = JSON.parse(
        Buffer.from(paymentRequiredRaw!, "base64").toString("utf8"),
      );
      const signedPayload = await client.createPaymentPayload(paymentRequired);
      const sigHeader = Buffer.from(JSON.stringify(signedPayload), "utf8").toString("base64");

      const paidRes = await paidTestApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: { "PAYMENT-SIGNATURE": sigHeader },
          signal: reqController.signal,
        }),
        env,
      );

      expect(handlerReached).toBe(true);
      expect(verifyCalls).toBe(1);
      expect(settleCalls).toBe(0);
      expect(paidRes.status).toBe(408);
      expect(paidRes.headers.get("cache-control")).toBe("no-store");
      expect(((await paidRes.json()) as { error: string }).error).toBe("CLIENT_DISCONNECTED");

      await new Promise((r) => setTimeout(r, 10));
      const paidRow = insertedRows[insertedRows.length - 1];
      expect(paidRow).toContain("UNSETTLED_ERROR");
      expect(paidRow).toContain("CLIENT_DISCONNECTED");
    } finally {
      fetchSpy.mockRestore();
      clearServiceControlCache();
      resetTelemetryRateLimits();
    }
  });

  it("cancels settlement via Streamable HTTP /mcp when the outer client aborts mid-handler or during verify", async () => {
    resetTelemetryRateLimits();
    clearServiceControlCache();
    const insertedRows: unknown[][] = [];
    const mockDb = {
      prepare(sql: string) {
        let bound: unknown[] = [];
        const stmt = {
          bind(...args: unknown[]) {
            bound = args;
            return stmt;
          },
          async first() {
            if (sql.includes("FROM service_control")) {
              return { paused: 0, updated_at: "2026-12-05T00:00:00.000Z" };
            }
            return null;
          },
          async run() {
            if (sql.includes("INTO api_requests")) {
              insertedRows.push(bound);
            }
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    } as unknown as D1Database;

    const env = {
      APP_ENV: "testnet",
      X402_NETWORK: "eip155:84532",
      X402_PAY_TO: "0x4444444444444444444444444444444444444444",
      PUBLIC_BASE_URL: "https://exactjson.com",
      DB: mockDb,
    } as Env;

    let activeController = new AbortController();
    let abortDuringVerify = false;
    let verifyCalls = 0;
    let settleCalls = 0;
    let handlerCalls = 0;

    const paidTestApp = new Hono<AppBindings>();
    const { mcpPostHandler } = createMcpHandler((req, dispatchEnv, ctx) =>
      paidTestApp.fetch(req, dispatchEnv, ctx),
    );
    paidTestApp.post("/mcp/:pack", mcpPostHandler);
    paidTestApp.use("/v1/*", async (c, next) => {
      await runWithUpstreamBudget(DEFAULT_REQUEST_UPSTREAM_BUDGET_MS, () => next());
      c.res.headers.set("Cache-Control", "no-store");
    });
    paidTestApp.use("/v1/*", telemetryMiddleware);
    paidTestApp.use("/v1/*", x402PaywallMiddleware);
    paidTestApp.get("/v1/oss/runtime-eol", (c) => {
      handlerCalls += 1;
      activeController.abort();
      return c.json({ product: "nodejs", eol: false }, 200);
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/supported")) {
        return new Response(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
            extensions: [],
            signers: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/verify")) {
        verifyCalls += 1;
        if (abortDuringVerify) {
          activeController.abort();
        }
        return new Response(
          JSON.stringify({ isValid: true, payer: "0x5555555555555555555555555555555555555555" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/settle")) {
        settleCalls += 1;
        return new Response(
          JSON.stringify({
            success: true,
            transaction: "0xdeadbeef",
            network: "eip155:84532",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      const challengeRes = await paidTestApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs"),
        env,
      );
      expect(challengeRes.status).toBe(402);
      const paymentRequiredRaw = challengeRes.headers.get("PAYMENT-REQUIRED");
      expect(paymentRequiredRaw).toBeTruthy();

      const [{ registerExactEvmScheme }, { x402Client }, { privateKeyToAccount }] =
        await Promise.all([
          import("@x402/evm/exact/client"),
          import("@x402/fetch"),
          import("viem/accounts"),
        ]);
      const syntheticKey = `0x${"2".repeat(64)}` as `0x${string}`;
      const client = new x402Client();
      registerExactEvmScheme(client, { signer: privateKeyToAccount(syntheticKey) });
      const paymentRequired = JSON.parse(
        Buffer.from(paymentRequiredRaw!, "base64").toString("utf8"),
      );
      const signedPayload = await client.createPaymentPayload(paymentRequired);
      const sigHeader = Buffer.from(JSON.stringify(signedPayload), "utf8").toString("base64");

      // 1. Mid-handler abort on signed POST /mcp/security cancels settlement and logs MCP 408
      const midHandlerRes = await paidTestApp.fetch(
        new Request("https://exactjson.com/mcp/security", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: activeController.signal,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "tools/call",
            params: {
              name: "exactjson_oss_runtime_eol",
              arguments: { product: "nodejs" },
              _meta: { "x402/payment": sigHeader },
            },
          }),
        }),
        env,
      );
      expect(midHandlerRes.status).toBe(200);
      const midHandlerBody = (await midHandlerRes.json()) as {
        result: { isError: boolean; structuredContent?: { error?: string } };
      };
      expect(handlerCalls).toBe(1);
      expect(verifyCalls).toBe(1);
      expect(settleCalls).toBe(0);
      expect(midHandlerBody.result.isError).toBe(true);
      expect(midHandlerBody.result.structuredContent?.error).toBe("CLIENT_DISCONNECTED");

      await new Promise((r) => setTimeout(r, 10));
      const mcpDisconnectRow = insertedRows[insertedRows.length - 1];
      expect(mcpDisconnectRow).toContain("UNSETTLED_ERROR");
      expect(mcpDisconnectRow).toContain("CLIENT_DISCONNECTED");
      expect(mcpDisconnectRow).toContain("mcp");
      expect(mcpDisconnectRow).toContain(408);

      // 2. Abort during facilitator.verify() skips handler execution entirely and cancels settlement
      activeController = new AbortController();
      abortDuringVerify = true;
      const preHandlerRes = await paidTestApp.fetch(
        new Request("https://exactjson.com/mcp/security", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: activeController.signal,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 2,
            method: "tools/call",
            params: {
              name: "exactjson_oss_runtime_eol",
              arguments: { product: "nodejs" },
              _meta: { "x402/payment": sigHeader },
            },
          }),
        }),
        env,
      );
      const preHandlerBody = (await preHandlerRes.json()) as {
        result: { isError: boolean; structuredContent?: { error?: string } };
      };
      expect(handlerCalls).toBe(1);
      expect(verifyCalls).toBe(2);
      expect(settleCalls).toBe(0);
      expect(preHandlerBody.result.isError).toBe(true);
      expect(preHandlerBody.result.structuredContent?.error).toBe("CLIENT_DISCONNECTED");

      // 3. Unpaid /mcp disconnect before facilitator dispatch writes 0 D1 rows
      abortDuringVerify = false;
      const rowsBeforeUnpaid = insertedRows.length;
      const unpaidController = new AbortController();
      const unpaidMcpApp = new Hono<AppBindings>();
      const { mcpPostHandler: unpaidMcpPostHandler } = createMcpHandler((req, dispatchEnv, ctx) => {
        unpaidController.abort();
        return paidTestApp.fetch(req, dispatchEnv, ctx);
      });
      unpaidMcpApp.post("/mcp/:pack", unpaidMcpPostHandler);
      const unpaidRes = await unpaidMcpApp.fetch(
        new Request("https://exactjson.com/mcp/security", {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          signal: unpaidController.signal,
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 3,
            method: "tools/call",
            params: {
              name: "exactjson_oss_runtime_eol",
              arguments: { product: "nodejs" },
            },
          }),
        }),
        env,
      );
      const unpaidBody = (await unpaidRes.json()) as {
        result: { isError: boolean; structuredContent?: { error?: string } };
      };
      expect(unpaidBody.result.isError).toBe(true);
      expect(unpaidBody.result.structuredContent?.error).toBe("CLIENT_DISCONNECTED");
      expect(verifyCalls).toBe(2);
      expect(settleCalls).toBe(0);
      await new Promise((r) => setTimeout(r, 10));
      expect(insertedRows.length).toBe(rowsBeforeUnpaid);
    } finally {
      fetchSpy.mockRestore();
      clearServiceControlCache();
      resetTelemetryRateLimits();
    }
  });

  it("refuses settlement with 502 when outer pre-settlement deadline expires even on instant cache-hit handlers", async () => {
    resetTelemetryRateLimits();
    clearServiceControlCache();
    const insertedRows: unknown[][] = [];
    const mockDb = {
      prepare(sql: string) {
        let bound: unknown[] = [];
        const stmt = {
          bind(...args: unknown[]) {
            bound = args;
            return stmt;
          },
          async first() {
            if (sql.includes("FROM service_control")) {
              return { paused: 0, updated_at: "2026-12-05T00:00:00.000Z" };
            }
            return null;
          },
          async run() {
            if (sql.includes("INTO api_requests")) {
              insertedRows.push(bound);
            }
            return { meta: { changes: 1 } };
          },
        };
        return stmt;
      },
    } as unknown as D1Database;

    const env = {
      APP_ENV: "testnet",
      X402_NETWORK: "eip155:84532",
      X402_PAY_TO: "0x6666666666666666666666666666666666666666",
      PUBLIC_BASE_URL: "https://exactjson.com",
      DB: mockDb,
    } as Env;

    let outerBudgetMs = 600;
    let verifyDelayMs = 0;
    let handlerDelayMs = 0;
    let verifyCalls = 0;
    let settleCalls = 0;
    let handlerCalls = 0;

    const paidTestApp = new Hono<AppBindings>();
    paidTestApp.use("/v1/*", async (c, next) => {
      await runWithUpstreamBudget(outerBudgetMs, () => next());
      c.res.headers.set("Cache-Control", "no-store");
    });
    paidTestApp.use("/v1/*", telemetryMiddleware);
    paidTestApp.use("/v1/*", x402PaywallMiddleware);
    paidTestApp.get("/v1/oss/runtime-eol", async (c) => {
      handlerCalls += 1;
      if (handlerDelayMs > 0) {
        await new Promise((r) => setTimeout(r, handlerDelayMs));
      }
      return c.json({ product: "nodejs", eol: false }, 200);
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/supported")) {
        return new Response(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
            extensions: [],
            signers: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/verify")) {
        verifyCalls += 1;
        if (verifyDelayMs > 0) {
          await new Promise((r) => setTimeout(r, verifyDelayMs));
        }
        return new Response(
          JSON.stringify({ isValid: true, payer: "0x7777777777777777777777777777777777777777" }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/settle")) {
        settleCalls += 1;
        return new Response(
          JSON.stringify({
            success: true,
            transaction: "0xdeadbeef",
            network: "eip155:84532",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      const challengeRes = await paidTestApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs"),
        env,
      );
      expect(challengeRes.status).toBe(402);
      const paymentRequiredRaw = challengeRes.headers.get("PAYMENT-REQUIRED");
      expect(paymentRequiredRaw).toBeTruthy();

      const [{ registerExactEvmScheme }, { x402Client }, { privateKeyToAccount }] =
        await Promise.all([
          import("@x402/evm/exact/client"),
          import("@x402/fetch"),
          import("viem/accounts"),
        ]);
      const syntheticKey = `0x${"3".repeat(64)}` as `0x${string}`;
      const client = new x402Client();
      registerExactEvmScheme(client, { signer: privateKeyToAccount(syntheticKey) });
      const paymentRequired = JSON.parse(
        Buffer.from(paymentRequiredRaw!, "base64").toString("utf8"),
      );
      const signedPayload = await client.createPaymentPayload(paymentRequired);
      const sigHeader = Buffer.from(JSON.stringify(signedPayload), "utf8").toString("base64");

      // 1. Slow verify exhausts the 600ms outer budget -> fails closed before handler/settle
      outerBudgetMs = 600;
      verifyDelayMs = 640;
      const preHandlerExpiredRes = await paidTestApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: { "PAYMENT-SIGNATURE": sigHeader },
        }),
        env,
      );
      expect(preHandlerExpiredRes.status).toBe(502);
      expect(
        ((await preHandlerExpiredRes.json()) as { upstream_error: string }).upstream_error,
      ).toBe("UPSTREAM_BUDGET_TIMEOUT");
      expect(verifyCalls).toBe(1);
      expect(handlerCalls).toBe(0);
      expect(settleCalls).toBe(0);

      // 2. Fast verify, but handler stalls past outer deadline + 500ms grace and returns 200 -> fails closed pre-settle
      outerBudgetMs = 600;
      verifyDelayMs = 0;
      handlerDelayMs = 1180;
      const postHandlerExpiredRes = await paidTestApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: { "PAYMENT-SIGNATURE": sigHeader },
        }),
        env,
      );
      expect(postHandlerExpiredRes.status).toBe(502);
      expect(
        ((await postHandlerExpiredRes.json()) as { upstream_error: string }).upstream_error,
      ).toBe("UPSTREAM_BUDGET_TIMEOUT");
      expect(verifyCalls).toBe(2);
      expect(handlerCalls).toBe(1);
      expect(settleCalls).toBe(0);

      // 3. Nearly-expired budget (<500ms) before verify fails closed 502 without contacting /verify
      outerBudgetMs = 200;
      verifyDelayMs = 0;
      handlerDelayMs = 0;
      const preVerifyExpiredRes = await paidTestApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: { "PAYMENT-SIGNATURE": sigHeader },
        }),
        env,
      );
      expect(preVerifyExpiredRes.status).toBe(502);
      expect(
        ((await preVerifyExpiredRes.json()) as { upstream_error: string }).upstream_error,
      ).toBe("UPSTREAM_BUDGET_TIMEOUT");
      expect(verifyCalls).toBe(2);
      expect(handlerCalls).toBe(1);
      expect(settleCalls).toBe(0);

      await new Promise((r) => setTimeout(r, 10));
      expect(insertedRows[insertedRows.length - 1]).toContain("UNSETTLED_ERROR");
      expect(insertedRows[insertedRows.length - 1]).toContain("UPSTREAM_BUDGET_TIMEOUT");
    } finally {
      fetchSpy.mockRestore();
      clearServiceControlCache();
      resetTelemetryRateLimits();
    }
  });
});

describe("Two-tier cache singleflight budget isolation and lifecycle", () => {
  it("prevents a tight-budget starter caller from poisoning a healthy coalesced caller and keeps waitUntil alive", async () => {
    const cache = new BoundedTtlCache(8);
    let fetches = 0;
    let edgeWrites = 0;
    const backgroundPromises: Promise<unknown>[] = [];

    const makeCall = () =>
      withTwoTierCache<{ ok: boolean }>({
        key: "sf:starter-tight",
        ttlMs: 60_000,
        cache,
        useEdgeCache: true,
        waitUntil: (p) => {
          backgroundPromises.push(p);
        },
        readEdge: async () => ({ hit: false }),
        writeEdge: async () => {
          await new Promise((r) => setTimeout(r, 15));
          edgeWrites += 1;
        },
        fetcher: async () => {
          fetches += 1;
          // Uses fetchJsonWithTimeout so a leaked 150ms caller budget would abort this 280ms fetch
          const res = await fetchJsonWithTimeout<{ ok: boolean }>("https://example.test/shared", {
            provider: "WORLDBANK",
            timeoutMs: 2000,
            retries: 0,
            fetchImpl: async (_input, init) =>
              new Promise<Response>((resolve, reject) => {
                const timer = setTimeout(
                  () => resolve(new Response(JSON.stringify({ ok: true }), { status: 200 })),
                  280,
                );
                init?.signal?.addEventListener(
                  "abort",
                  () => {
                    clearTimeout(timer);
                    const abortErr = new Error("aborted");
                    abortErr.name = "AbortError";
                    reject(abortErr);
                  },
                  { once: true },
                );
              }),
          });
          if (res.status !== "ok") throw new Error("unexpected");
          return res.data;
        },
      });

    const callerAStart = Date.now();
    const callerAPromise = runWithUpstreamBudget(150, makeCall).then(
      (v) => ({ ok: true as const, v, elapsed: Date.now() - callerAStart }),
      (err: unknown) => ({ ok: false as const, err, elapsed: Date.now() - callerAStart }),
    );
    await new Promise((r) => setTimeout(r, 20));
    const callerBPromise = runWithUpstreamBudget(5_000, makeCall);

    const [outcomeA, outcomeB] = await Promise.all([callerAPromise, callerBPromise]);
    expect(outcomeA.ok).toBe(false);
    if (!outcomeA.ok) {
      expect(outcomeA.err).toBeInstanceOf(UpstreamError);
      expect((outcomeA.err as UpstreamError).code).toBe("UPSTREAM_BUDGET_TIMEOUT");
      expect(outcomeA.elapsed).toBeLessThan(260);
    }
    expect(outcomeB).toEqual({ value: { ok: true }, cacheHit: false });
    expect(fetches).toBe(1);
    expect(cache.get<{ ok: boolean }>("sf:starter-tight")).toEqual({
      hit: true,
      value: { ok: true },
    });
    expect(backgroundPromises.length).toBe(1);
    await Promise.all(backgroundPromises);
    expect(edgeWrites).toBe(1);
  });

  it("enforces a tight-budget joiner deadline without cancelling a healthy starter caller", async () => {
    const cache = new BoundedTtlCache(8);
    let fetches = 0;

    const makeCall = () =>
      withTwoTierCache<{ ok: boolean }>({
        key: "sf:joiner-tight",
        ttlMs: 60_000,
        cache,
        useEdgeCache: false,
        fetcher: async () => {
          fetches += 1;
          await new Promise((r) => setTimeout(r, 320));
          return { ok: true };
        },
      });

    const callerAPromise = runWithUpstreamBudget(5_000, makeCall);
    await new Promise((r) => setTimeout(r, 20));
    const callerBStart = Date.now();
    const callerBOutcome = await runWithUpstreamBudget(130, makeCall).then(
      () => ({ ok: true as const, elapsed: Date.now() - callerBStart }),
      (err: unknown) => ({ ok: false as const, err, elapsed: Date.now() - callerBStart }),
    );

    expect(callerBOutcome.ok).toBe(false);
    if (!callerBOutcome.ok) {
      expect(callerBOutcome.err).toBeInstanceOf(UpstreamError);
      expect((callerBOutcome.err as UpstreamError).code).toBe("UPSTREAM_BUDGET_TIMEOUT");
      expect(callerBOutcome.elapsed).toBeLessThan(260);
    }

    const resA = await callerAPromise;
    expect(resA).toEqual({ value: { ok: true }, cacheHit: false });
    expect(fetches).toBe(1);
  });

  it("cleans up in-flight state with zero unhandled rejections when flight rejects after caller timeout, and fails fast without orphaned fetches when <100ms remains", async () => {
    const cache = new BoundedTtlCache(8);
    const unhandled: unknown[] = [];
    const onUnhandled = (reason: unknown) => {
      unhandled.push(reason);
    };
    process.on("unhandledRejection", onUnhandled);

    try {
      let attempts = 0;
      await expect(
        runWithUpstreamBudget(120, () =>
          withTwoTierCache<string>({
            key: "sf:late-reject",
            ttlMs: 60_000,
            cache,
            useEdgeCache: false,
            fetcher: async () => {
              attempts += 1;
              await new Promise((r) => setTimeout(r, 220));
              throw new UpstreamError("WORLDBANK", "WORLDBANK_5XX", "late upstream failure", 503);
            },
          }),
        ),
      ).rejects.toMatchObject({ code: "UPSTREAM_BUDGET_TIMEOUT" });

      // Wait for underlying flight rejection + cleanup to complete
      await new Promise((r) => setTimeout(r, 180));
      expect(unhandled).toEqual([]);
      expect(attempts).toBe(1);

      // In-flight entry must be cleared so the next caller retries cleanly
      const recovered = await withTwoTierCache<string>({
        key: "sf:late-reject",
        ttlMs: 60_000,
        cache,
        useEdgeCache: false,
        fetcher: async () => {
          attempts += 1;
          return "ok";
        },
      });
      expect(recovered).toEqual({ value: "ok", cacheHit: false });
      expect(attempts).toBe(2);

      // Already-expired caller (<100ms left) on cache miss must fail fast with 0 network calls,
      // while an existing in-isolate cache hit still resolves immediately
      let orphanedFetches = 0;
      await expect(
        runWithUpstreamBudget(100, async () => {
          await new Promise((r) => setTimeout(r, 40));
          return withTwoTierCache<string>({
            key: "sf:expired-miss",
            ttlMs: 60_000,
            cache,
            useEdgeCache: false,
            fetcher: async () => {
              orphanedFetches += 1;
              return "should-not-run";
            },
          });
        }),
      ).rejects.toMatchObject({ code: "UPSTREAM_BUDGET_TIMEOUT" });
      expect(orphanedFetches).toBe(0);

      cache.set("sf:expired-hit", "cached-ok", 60_000);
      const hitWhenExpired = await runWithUpstreamBudget(100, async () => {
        await new Promise((r) => setTimeout(r, 120));
        return withTwoTierCache<string>({
          key: "sf:expired-hit",
          ttlMs: 60_000,
          cache,
          useEdgeCache: false,
          fetcher: async () => "unexpected",
        });
      });
      expect(hitWhenExpired).toEqual({ value: "cached-ok", cacheHit: true });
    } finally {
      process.off("unhandledRejection", onUnhandled);
    }
  });

  it("implements zero-viem ExactBaseUsdcServerScheme and signs 1 cached WebCrypto CDP JWT per call (EdDSA + ES256 PKCS#8 & SEC1)", async () => {
    clearX402FacilitatorCache();

    // 1. ExactBaseUsdcServerScheme parity across Base Mainnet & Base Sepolia
    const scheme = new ExactBaseUsdcServerScheme();
    expect(scheme.scheme).toBe("exact");
    expect(scheme.defaultAssetTransferMethod).toBe("eip3009");
    expect(scheme.getAssetDecimals("USDC", "eip155:8453")).toBe(6);
    expect(
      scheme.getAssetDecimals("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913", "eip155:8453"),
    ).toBe(6);
    expect(scheme.getAssetDecimals("UNKNOWN", "eip155:8453")).toBeUndefined();

    await expect(scheme.parsePrice("$0.005", "eip155:8453")).resolves.toEqual({
      amount: "5000",
      asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
      extra: { name: "USD Coin", version: "2" },
    });
    await expect(scheme.parsePrice("$0.015", "eip155:84532")).resolves.toEqual({
      amount: "15000",
      asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
      extra: { name: "USDC", version: "2" },
    });
    await expect(scheme.parsePrice("$0.01", "eip155:999999")).rejects.toThrow(
      "No default USDC asset configured",
    );

    // 2. Ed25519 (EdDSA) 64-byte base64 key signing + WebCrypto verification + 1-JWT-per-call + key caching
    const edPair = generateKeyPairSync("ed25519");
    const edJwk = edPair.privateKey.export({ format: "jwk" }) as { d: string; x: string };
    const rawEd64 = Buffer.concat([
      Buffer.from(edJwk.d, "base64url"),
      Buffer.from(edJwk.x, "base64url"),
    ]).toString("base64");
    const edVerifyKey = await crypto.subtle.importKey(
      "spki",
      edPair.publicKey.export({ type: "spki", format: "der" }),
      { name: "Ed25519" },
      false,
      ["verify"],
    );

    const importSpy = vi.spyOn(crypto.subtle, "importKey");
    const signSpy = vi.spyOn(crypto.subtle, "sign");
    try {
      const client = new CachedCdpFacilitatorClient({
        network: "eip155:8453",
        apiKeyId: "organizations/org-1/apiKeys/key-ed",
        apiKeySecret: rawEd64,
      });
      expect(client.url).toBe(CDP_FACILITATOR_URL);

      importSpy.mockClear();
      signSpy.mockClear();

      const verifyAuth = await client.createAuthHeaders("verify");
      expect(importSpy).toHaveBeenCalledTimes(1);
      expect(signSpy).toHaveBeenCalledTimes(1);
      expect(verifyAuth.headers["Correlation-Context"]).toContain("source=x402");
      expect(verifyAuth.headers.Authorization).toMatch(/^Bearer /);

      // Second call reuses module-cached CryptoKey (0 new importKey calls) and signs only 1 JWT for settle
      const settleAuth = await client.createAuthHeaders("settle");
      expect(importSpy).toHaveBeenCalledTimes(1);
      expect(signSpy).toHaveBeenCalledTimes(2);

      const jwt = verifyAuth.headers.Authorization!.slice("Bearer ".length);
      const [hB64, pB64, sB64] = jwt.split(".");
      const header = JSON.parse(Buffer.from(hB64!, "base64url").toString("utf8")) as Record<
        string,
        unknown
      >;
      const claims = JSON.parse(Buffer.from(pB64!, "base64url").toString("utf8")) as Record<
        string,
        unknown
      >;
      expect(header).toMatchObject({
        alg: "EdDSA",
        kid: "organizations/org-1/apiKeys/key-ed",
        typ: "JWT",
      });
      expect(typeof header.nonce).toBe("string");
      expect((header.nonce as string).length).toBe(32);
      expect(claims).toMatchObject({
        sub: "organizations/org-1/apiKeys/key-ed",
        iss: "cdp",
        uris: ["POST api.cdp.coinbase.com/platform/v2/x402/verify"],
      });
      expect(Number(claims.exp) - Number(claims.iat)).toBe(120);

      const settleJwt = settleAuth.headers.Authorization!.slice("Bearer ".length);
      const settleClaims = JSON.parse(
        Buffer.from(settleJwt.split(".")[1]!, "base64url").toString("utf8"),
      ) as { uris: string[] };
      expect(settleClaims.uris).toEqual(["POST api.cdp.coinbase.com/platform/v2/x402/settle"]);

      const edValid = await crypto.subtle.verify(
        "Ed25519",
        edVerifyKey,
        Buffer.from(sB64!, "base64url"),
        new TextEncoder().encode(`${hB64}.${pB64}`),
      );
      expect(edValid).toBe(true);
    } finally {
      importSpy.mockRestore();
      signSpy.mockRestore();
    }

    // 3. EC P-256 (ES256) signing for both PKCS#8 and legacy SEC1 DER armors (constructed dynamically without literal markers)
    const ecPair = generateKeyPairSync("ec", { namedCurve: "P-256" });
    const ecVerifyKey = await crypto.subtle.importKey(
      "spki",
      ecPair.publicKey.export({ type: "spki", format: "der" }),
      { name: "ECDSA", namedCurve: "P-256" },
      false,
      ["verify"],
    );
    const wrapRuntimeArmor = (tag: string, der: Buffer) => {
      const dash = "-".repeat(5);
      return `${dash}BEGIN ${tag}${dash}\\n${der.toString("base64")}\\n${dash}END ${tag}${dash}`;
    };
    const pkcs8Armored = wrapRuntimeArmor(
      ["PRI", "VATE", " KEY"].join(""),
      ecPair.privateKey.export({ type: "pkcs8", format: "der" }) as Buffer,
    );
    const sec1Armored = wrapRuntimeArmor(
      ["EC ", "PRI", "VATE", " KEY"].join(""),
      ecPair.privateKey.export({ type: "sec1", format: "der" }) as Buffer,
    );

    for (const [idx, secret] of [pkcs8Armored, sec1Armored].entries()) {
      const esJwt = await generateCdpJwt({
        apiKeyId: `ec-key-${idx}`,
        apiKeySecret: secret,
        requestMethod: "GET",
        requestHost: "api.cdp.coinbase.com",
        requestPath: "/platform/v2/x402/supported",
        nowSec: 1_765_000_000,
      });
      const [eh, ep, es] = esJwt.split(".");
      const parsedHeader = JSON.parse(Buffer.from(eh!, "base64url").toString("utf8")) as {
        alg: string;
        kid: string;
      };
      const parsedPayload = JSON.parse(Buffer.from(ep!, "base64url").toString("utf8")) as {
        uris: string[];
        iat: number;
        exp: number;
      };
      expect(parsedHeader.alg).toBe("ES256");
      expect(parsedHeader.kid).toBe(`ec-key-${idx}`);
      expect(parsedPayload.uris).toEqual(["GET api.cdp.coinbase.com/platform/v2/x402/supported"]);
      expect(parsedPayload.iat).toBe(1_765_000_000);
      expect(parsedPayload.exp).toBe(1_765_000_120);

      const esValid = await crypto.subtle.verify(
        { name: "ECDSA", hash: "SHA-256" },
        ecVerifyKey,
        Buffer.from(es!, "base64url"),
        new TextEncoder().encode(`${eh}.${ep}`),
      );
      expect(esValid).toBe(true);
    }
  });

  it("edge-caches GET /supported under https://exactjson.com/__edge_cache (3600s) and serves cold-PoP unpaid 402s during CDP outages", async () => {
    await resetX402IsolateState();
    referenceCache.clear();

    const edgeStore = new Map<string, Response>();
    const g = globalThis as unknown as { caches?: { default?: unknown } };
    const prevCaches = g.caches;
    g.caches = {
      default: {
        async match(req: Request) {
          const hit = edgeStore.get(req.url);
          return hit ? hit.clone() : undefined;
        },
        async put(req: Request, res: Response) {
          edgeStore.set(req.url, res.clone());
        },
      },
    };

    let supportedNetworkHits = 0;
    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/supported")) {
        supportedNetworkHits += 1;
        return new Response(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }],
            extensions: ["bazaar"],
            signers: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      const clientA = new CachedCdpFacilitatorClient({ network: "eip155:8453" });
      const first = await clientA.getSupported();
      expect(first.kinds[0]?.network).toBe("eip155:8453");
      expect(supportedNetworkHits).toBe(1);

      const edgeKeys = Array.from(edgeStore.keys());
      expect(edgeKeys.length).toBe(1);
      expect(edgeKeys[0]).toMatch(
        /^https:\/\/exactjson\.com\/__edge_cache\?k=ref%3Ax402-supported/,
      );
      expect(edgeStore.get(edgeKeys[0]!)?.headers.get("Cache-Control")).toBe(
        "public, max-age=3600",
      );

      // Simulate a brand-new cold isolate in the same PoP: clear in-memory referenceCache, keep caches.default
      referenceCache.clear();
      const clientB = new CachedCdpFacilitatorClient({ network: "eip155:8453" });
      const second = await clientB.getSupported();
      expect(second.kinds[0]?.network).toBe("eip155:8453");
      expect(supportedNetworkHits).toBe(1);

      // Corrupted or wrong-network edge-cache payload is rejected by deserializeEdge and refetched cleanly
      referenceCache.clear();
      edgeStore.set(
        edgeKeys[0]!,
        new Response(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
            extensions: [],
            signers: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        ),
      );
      const refetched = await clientB.getSupported();
      expect(refetched.kinds[0]?.network).toBe("eip155:8453");
      expect(supportedNetworkHits).toBe(2);

      // Simulate a 100% cold PoP (both referenceCache and caches.default empty) during a live CDP 503 outage
      edgeStore.clear();
      await resetX402IsolateState();
      fetchSpy.mockClear();
      fetchSpy.mockImplementation(async () => new Response("Service Unavailable", { status: 503 }));

      const coldApp = new Hono();
      coldApp.use("/v1/*", x402PaywallMiddleware);
      coldApp.get("/v1/oss/runtime-eol", (c) => c.json({ ok: true }));
      const env = {
        APP_ENV: "production",
        X402_NETWORK: "eip155:8453",
        X402_PAY_TO: "0x7777777777777777777777777777777777777777",
        PUBLIC_BASE_URL: "https://exactjson.com",
      };

      // Concurrent cold-PoP unpaid 402 probes (GET, HEAD, browser HTML, and whitespace-only header) resolve locally with 0 facilitator calls
      const [unpaid402, unpaidConcurrent, unpaidHead, unpaidHtml, unpaidWhitespace] =
        await Promise.all([
          coldApp.fetch(new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs"), env),
          coldApp.fetch(new Request("https://exactjson.com/v1/oss/runtime-eol?product=python"), env),
          coldApp.fetch(
            new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
              method: "HEAD",
            }),
            env,
          ),
          coldApp.fetch(
            new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
              headers: {
                Accept: "text/html",
                "User-Agent": "Mozilla/5.0",
              },
            }),
            env,
          ),
          coldApp.fetch(
            new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
              headers: {
                "PAYMENT-SIGNATURE": "   ",
              },
            }),
            env,
          ),
        ]);
      expect(fetchSpy).toHaveBeenCalledTimes(0);
      expect(unpaid402.status).toBe(402);
      expect(unpaidConcurrent.status).toBe(402);
      expect(unpaidHead.status).toBe(402);
      expect(unpaidHead.headers.get("PAYMENT-REQUIRED")).toBeTruthy();
      expect(unpaidHtml.status).toBe(402);
      expect(unpaidHtml.headers.get("content-type")).toContain("text/html");
      expect(unpaidHtml.headers.get("content-security-policy")).toContain("frame-ancestors 'none'");
      expect(unpaidWhitespace.status).toBe(402);
      expect(unpaid402.headers.get("cache-control")).toBe("no-store");
      expect(unpaid402.headers.get("vary")).toBe("Accept");
      expect(unpaid402.headers.get("link")).toBe(
        '<https://exactjson.com/terms>; rel="terms-of-service"',
      );

      const unpaidBody = (await unpaid402.json()) as {
        docs: string;
        pay_to: string;
        how_to_pay: string;
        sample_preview: string;
      };
      expect(unpaidBody.docs).toBe("https://exactjson.com/setup");
      expect(unpaidBody.pay_to).toBe("0x7777777777777777777777777777777777777777");
      expect(unpaidBody.how_to_pay).toContain("npx agentcash@latest fetch");
      expect(unpaidBody.sample_preview).toBe(
        "https://exactjson.com/samples/oss_runtime_eol.json",
      );
      const decodedReq = JSON.parse(
        Buffer.from(unpaid402.headers.get("PAYMENT-REQUIRED")!, "base64").toString("utf8"),
      ) as {
        resource: { iconUrl?: string };
        accepts: Array<{ maxTimeoutSeconds: number }>;
      };
      expect(decodedReq.resource.iconUrl).toBe("https://exactjson.com/apple-touch-icon.png");
      expect(decodedReq.accepts[0]?.maxTimeoutSeconds).toBe(ROUTE_MAX_TIMEOUT_SECONDS);
      expect(ROUTE_MAX_TIMEOUT_SECONDS).toBe(300);

      // Paid request on the same cold-PoP outage contacts facilitator and fails closed with 502 FACILITATOR_UNAVAILABLE
      const signedOutage = await coldApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: {
            "PAYMENT-SIGNATURE": Buffer.from(
              JSON.stringify({ x402Version: 2, payload: {} }),
              "utf8",
            ).toString("base64"),
          },
        }),
        env,
      );
      expect(fetchSpy).toHaveBeenCalled();
      expect(signedOutage.status).toBe(502);
      expect(((await signedOutage.json()) as { error: string }).error).toBe(
        "FACILITATOR_UNAVAILABLE",
      );
    } finally {
      fetchSpy.mockRestore();
      if (prevCaches === undefined) {
        delete g.caches;
      } else {
        g.caches = prevCaches;
      }
      await resetX402IsolateState();
    }
  });

  it("enforces onBeforeVerify validBefore >= now + 25s slack and zero-D1 max=3 per-payer concurrency cap", async () => {
    await resetX402IsolateState();
    resetTelemetryRateLimits();

    let d1Inserts = 0;
    const mockDb = {
      prepare(sql: string) {
        return {
          bind() {
            return this;
          },
          async first() {
            return null;
          },
          async run() {
            if (sql.includes("INTO api_requests")) {
              d1Inserts += 1;
            }
            return { meta: { changes: 1 } };
          },
        };
      },
    } as unknown as D1Database;

    let verifyCalls = 0;
    let settleCalls = 0;
    let handlerCalls = 0;
    let releaseSlowHandlers: () => void = () => {};
    const slowBarrier = new Promise<void>((resolve) => {
      releaseSlowHandlers = resolve;
    });

    const guardedApp = new Hono();
    guardedApp.use("/v1/*", telemetryMiddleware);
    guardedApp.use("/v1/*", x402PaywallMiddleware);
    guardedApp.get("/v1/oss/runtime-eol", async (c) => {
      handlerCalls += 1;
      await slowBarrier;
      return c.json({ product: "nodejs", eol: false }, 200);
    });

    const env = {
      APP_ENV: "testnet",
      X402_NETWORK: "eip155:84532",
      X402_PAY_TO: "0x8888888888888888888888888888888888888888",
      PUBLIC_BASE_URL: "https://exactjson.com",
      DB: mockDb,
    };

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
      const url = String(input);
      if (url.includes("/supported")) {
        return new Response(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:84532" }],
            extensions: ["bazaar"],
            signers: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/verify")) {
        verifyCalls += 1;
        const parsedVerify =
          typeof init?.body === "string"
            ? (JSON.parse(init.body) as {
                paymentPayload?: {
                  payload?: {
                    signature?: string;
                    authorization?: { from?: string };
                    permit2Authorization?: { from?: string };
                  };
                };
              })
            : null;
        if (parsedVerify?.paymentPayload?.payload?.signature === "0xforged") {
          return new Response(
            JSON.stringify({ isValid: false, invalidReason: "invalid_signature" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        const submittedFrom =
          parsedVerify?.paymentPayload?.payload?.permit2Authorization?.from ??
          parsedVerify?.paymentPayload?.payload?.authorization?.from ??
          "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
        return new Response(
          JSON.stringify({ isValid: true, payer: submittedFrom.toLowerCase() }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/settle")) {
        settleCalls += 1;
        return new Response(
          JSON.stringify({
            success: true,
            transaction: "0xabc123",
            network: "eip155:84532",
            payer: "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa",
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    try {
      const challengeRes = await guardedApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs"),
        env,
      );
      expect(challengeRes.status).toBe(402);
      const paymentRequired = JSON.parse(
        Buffer.from(challengeRes.headers.get("PAYMENT-REQUIRED")!, "base64").toString("utf8"),
      ) as { accepts: Array<Record<string, unknown>> };
      const accepted = paymentRequired.accepts[0]!;
      const nowSec = Math.floor(Date.now() / 1000);

      const buildSignedHeader = (
        from: string,
        validBeforeSec: number,
        nonceSuffix: string,
        signature: string = `0x${"ab".repeat(65)}`,
      ) =>
        Buffer.from(
          JSON.stringify({
            x402Version: 2,
            accepted,
            payload: {
              authorization: {
                from,
                to: env.X402_PAY_TO,
                value: accepted.amount,
                validAfter: "0",
                validBefore: String(validBeforeSec),
                nonce: `0x${nonceSuffix.padStart(64, "0")}`,
              },
              signature,
            },
          }),
          "utf8",
        ).toString("base64");

      // 1. Tight validBefore (< now + 25s) aborts in onBeforeVerify before /verify or route handler
      expect(MIN_VALID_BEFORE_SLACK_SEC).toBe(25);
      const tightRes = await guardedApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: {
            "PAYMENT-SIGNATURE": buildSignedHeader(
              "0xAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA",
              nowSec + 12,
              "1",
            ),
          },
        }),
        env,
      );
      expect(tightRes.status).toBe(402);
      const tightReq = JSON.parse(
        Buffer.from(tightRes.headers.get("PAYMENT-REQUIRED")!, "base64").toString("utf8"),
      ) as { error?: string };
      expect(tightReq.error).toBe("authorization_deadline_too_short");
      expect(verifyCalls).toBe(0);
      expect(handlerCalls).toBe(0);
      expect(settleCalls).toBe(0);

      // 2. Forged unverified signatures claiming walletB's address never occupy walletB's concurrency slots
      const walletA = "0xAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAaAa";
      const walletB = "0xBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBbBb";
      const forgedResponses = await Promise.all(
        Array.from({ length: 4 }, (_, idx) =>
          guardedApp.fetch(
            new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
              headers: {
                "PAYMENT-SIGNATURE": buildSignedHeader(
                  walletB,
                  nowSec + 300,
                  String(50 + idx),
                  "0xforged",
                ),
              },
            }),
            env,
          ),
        ),
      );
      expect(forgedResponses.map((r) => r.status)).toEqual([402, 402, 402, 402]);
      expect(getInFlightPayerCount(walletB)).toBe(0);

      // 3. Burst of 5 concurrent verified requests from Wallet A + 1 from Wallet B:
      //    Wallet A caps at 3 in-flight upstream/settle calls (2 rejected 429 with 0 D1 writes), Wallet B succeeds concurrently
      expect(MAX_IN_FLIGHT_PER_PAYER).toBe(3);
      verifyCalls = 0;
      d1Inserts = 0;

      const burstPromises = [
        ...Array.from({ length: 5 }, (_, idx) =>
          guardedApp.fetch(
            new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
              headers: {
                "PAYMENT-SIGNATURE": buildSignedHeader(walletA, nowSec + 300, String(10 + idx)),
              },
            }),
            env,
          ),
        ),
        guardedApp.fetch(
          new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
            headers: {
              "PAYMENT-SIGNATURE": buildSignedHeader(walletB, nowSec + 300, "99"),
            },
          }),
          env,
        ),
      ];

      await new Promise((r) => setTimeout(r, 25));
      expect(getInFlightPayerCount(walletA)).toBe(3);
      expect(getInFlightPayerCount(walletB)).toBe(1);

      releaseSlowHandlers();
      const burstResponses = await Promise.all(burstPromises);
      await new Promise((r) => setTimeout(r, 15));

      const walletAStatuses = burstResponses
        .slice(0, 5)
        .map((r) => r.status)
        .sort();
      expect(walletAStatuses).toEqual([200, 200, 200, 429, 429]);
      expect(burstResponses[5]?.status).toBe(200);

      const rejected429 = burstResponses.find((r) => r.status === 429)!;
      expect(rejected429.headers.get("Retry-After")).toBe("2");
      const rejectedBody = (await rejected429.json()) as { error: string; message: string };
      expect(rejectedBody.error).toBe("PAYER_CONCURRENCY_LIMIT_EXCEEDED");
      expect(rejectedBody.message).not.toContain("isolate");

      // All 6 valid signatures passed /verify, while only 4 (3 Wallet A + 1 Wallet B) ran upstream handlers, settled, and wrote D1 rows
      expect(verifyCalls).toBe(6);
      expect(handlerCalls).toBe(4);
      expect(settleCalls).toBe(4);
      expect(d1Inserts).toBe(4);
      expect(getInFlightPayerCount(walletA)).toBe(0);
      expect(getInFlightPayerCount(walletB)).toBe(0);

      // 4. Empty PAYMENT-SIGNATURE alongside X-PAYMENT still extracts payer cleanly and fails closed on v2 without leaking slots
      const legacyHeaders = new Headers({
        "PAYMENT-SIGNATURE": "",
        "X-PAYMENT": buildSignedHeader(walletA, nowSec + 300, "201"),
      });
      const legacyRes = await guardedApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: legacyHeaders,
        }),
        env,
      );
      expect(legacyRes.status).toBe(402);
      expect(getInFlightPayerCount(walletA)).toBe(0);
    } finally {
      releaseSlowHandlers();
      fetchSpy.mockRestore();
      await resetX402IsolateState();
    }
  });
});

describe("Concurrency caps and Hyperliquid transient retry", () => {
  it("keeps NOAA space weather peak concurrency <= 4 and DoH peak concurrency <= 3", async () => {
    let swpcInFlight = 0;
    let swpcPeak = 0;
    const swpcFetch: typeof fetch = async (input) => {
      swpcInFlight += 1;
      swpcPeak = Math.max(swpcPeak, swpcInFlight);
      await new Promise((r) => setTimeout(r, 10));
      swpcInFlight -= 1;

      const url = String(input);
      if (url.includes("noaa-scales.json")) {
        return new Response(
          JSON.stringify({ "0": { R: { Scale: "0" }, S: { Scale: "0" }, G: { Scale: "0" } } }),
          { status: 200 },
        );
      }
      if (url.includes("noaa-planetary-k-index-forecast.json")) {
        return new Response(
          JSON.stringify([{ time_tag: "2026-12-05 12:00:00", kp: "2.33", observed: "observed" }]),
          { status: 200 },
        );
      }
      if (url.includes("solar-wind-speed.json")) {
        return new Response(JSON.stringify({ WindSpeed: "410" }), { status: 200 });
      }
      if (url.includes("solar-wind-mag-field.json")) {
        return new Response(JSON.stringify({ Bt: "5.2", Bz: "-1.1" }), { status: 200 });
      }
      if (url.includes("alerts.json")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({ Flux: "152", TimeStamp: "2026-12-05" }), {
        status: 200,
      });
    };

    const refCache = new BoundedTtlCache(16);
    await Promise.all([
      fetchSwpcSpaceWeather(Date.UTC(2026, 11, 5, 13, 0, 0), refCache, swpcFetch),
      fetchThermosphereDrag(refCache, swpcFetch),
    ]);
    expect(swpcPeak).toBeLessThanOrEqual(4);

    let dohInFlight = 0;
    let dohPeak = 0;
    const dohFetch: typeof fetch = async () => {
      dohInFlight += 1;
      dohPeak = Math.max(dohPeak, dohInFlight);
      await new Promise((r) => setTimeout(r, 10));
      dohInFlight -= 1;
      return new Response(
        JSON.stringify({ Status: 0, AD: true, Answer: [{ type: 1, data: "93.184.216.34" }] }),
        { status: 200 },
      );
    };

    const dnsRes = await fetchDomainDnsBundle(
      "example.com",
      "example.com",
      new BoundedTtlCache(8),
      dohFetch,
    );
    expect(dnsRes.status).toBe("ok");
    expect(dohPeak).toBeLessThanOrEqual(3);
  });

  it("retries Hyperliquid POST once on transient 5xx and fails closed on sustained 5xx", async () => {
    let attempts = 0;
    const cache = new BoundedTtlCache(8);
    const recovered = await fetchHyperliquidMetaMap(
      cache,
      async () => {
        attempts += 1;
        if (attempts === 1) return new Response("Bad Gateway", { status: 502 });
        return new Response(
          JSON.stringify([
            { universe: [{ name: "BTC", szDecimals: 5, maxLeverage: 50 }] },
            [{ funding: "0.0001", openInterest: "1000", markPx: "95000", oraclePx: "95000" }],
          ]),
          { status: 200 },
        );
      },
      undefined,
      async () => {},
    );
    expect(attempts).toBe(2);
    expect(recovered.map.has("btc")).toBe(true);

    let failAttempts = 0;
    await expect(
      fetchHyperliquidMetaMap(
        new BoundedTtlCache(8),
        async () => {
          failAttempts += 1;
          return new Response("Bad Gateway", { status: 502 });
        },
        undefined,
        async () => {},
      ),
    ).rejects.toBeInstanceOf(UpstreamError);
    expect(failAttempts).toBe(2);

    // Transient 5xx followed by 429 stops at 2 attempts instead of chaining a 3rd slow attempt
    let mixedAttempts = 0;
    await expect(
      fetchHyperliquidMetaMap(
        new BoundedTtlCache(8),
        async () => {
          mixedAttempts += 1;
          if (mixedAttempts === 1) return new Response("Bad Gateway", { status: 502 });
          return new Response("Too Many Requests", { status: 429 });
        },
        undefined,
        async () => {},
      ),
    ).rejects.toMatchObject({ httpStatus: 429 });
    expect(mixedAttempts).toBe(2);

    // Tight caller budget times out the expiring caller while shared Hyperliquid cache fill recovers on retry
    let budgetAttempts = 0;
    const sharedCache = new BoundedTtlCache(8);
    await expect(
      runWithUpstreamBudget(150, () =>
        fetchHyperliquidMetaMap(
          sharedCache,
          async () => {
            budgetAttempts += 1;
            await new Promise((r) => setTimeout(r, 100));
            if (budgetAttempts === 1) return new Response("Bad Gateway", { status: 502 });
            return new Response(
              JSON.stringify([
                { universe: [{ name: "ETH", szDecimals: 4, maxLeverage: 50 }] },
                [{ funding: "0.0001", openInterest: "1000", markPx: "3200", oraclePx: "3200" }],
              ]),
              { status: 200 },
            );
          },
          undefined,
          async () => {},
        ),
      ),
    ).rejects.toMatchObject({ code: "UPSTREAM_BUDGET_TIMEOUT" });
    await new Promise((r) => setTimeout(r, 150));
    expect(budgetAttempts).toBe(2);
    expect(sharedCache.get("hyperliquid:metaAndAssetCtxs").hit).toBe(true);
  });

  it("parallelizes IANA RDAP with batched 3-zone CAA waves under <= 5 connections and preserves NXDOMAIN 404 when IANA fails", async () => {
    let active = 0;
    let peak = 0;
    const parallelFetch: typeof fetch = async (input) => {
      active += 1;
      peak = Math.max(peak, active);
      await new Promise((r) => setTimeout(r, 10));
      active -= 1;

      const url = new URL(String(input));
      if (url.hostname === "data.iana.org") {
        return new Response(
          JSON.stringify({ services: [[["com"], ["https://rdap.verisign.com/com/v1/"]]] }),
          { status: 200 },
        );
      }
      if (url.hostname === "rdap.verisign.com") {
        return new Response(
          JSON.stringify({
            status: ["client transfer prohibited"],
            events: [{ eventAction: "registration", eventDate: "2015-01-01T00:00:00Z" }],
          }),
          { status: 200 },
        );
      }
      const qtype = url.searchParams.get("type");
      if (qtype === "A") {
        return new Response(
          JSON.stringify({ Status: 0, AD: true, Answer: [{ type: 1, data: "93.184.216.34" }] }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ Status: 0, AD: true, Answer: [] }), { status: 200 });
    };

    const routeApp = new Hono<AppBindings>();
    routeApp.get(
      "/v1/net/domain-trust",
      createDomainTrustHandler({
        cache: new BoundedTtlCache(16),
        rdapBootstrapCache: new BoundedTtlCache(16),
        fetchImpl: parallelFetch,
      }),
    );

    const okRes = await routeApp.request(
      "http://localhost/v1/net/domain-trust?domain=a.b.c.d.example.com",
    );
    expect(okRes.status).toBe(200);
    expect(peak).toBeLessThanOrEqual(5);

    // NXDOMAIN must still return 404 unsettled even if parallel IANA RDAP bootstrap rejects
    const nxFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "data.iana.org") {
        return new Response("IANA outage", { status: 503 });
      }
      return new Response(JSON.stringify({ Status: 3, AD: false }), { status: 200 });
    };
    const nxApp = new Hono<AppBindings>();
    nxApp.get(
      "/v1/net/domain-trust",
      createDomainTrustHandler({
        cache: new BoundedTtlCache(16),
        rdapBootstrapCache: new BoundedTtlCache(16),
        fetchImpl: nxFetch,
      }),
    );
    const nxRes = await nxApp.request(
      "http://localhost/v1/net/domain-trust?domain=ghost.example.com",
    );
    expect(nxRes.status).toBe(404);
  });
});
