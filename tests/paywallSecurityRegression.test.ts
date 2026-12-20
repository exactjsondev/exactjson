import { FacilitatorResponseError, FacilitatorTimeoutError } from "@x402/core/types";
import { Hono } from "hono";
import { afterEach, describe, expect, it, vi } from "vitest";
import { CATALOG } from "../src/config/catalog";
import app, { pruneOldChallengedRequests } from "../src/index";
import { decodeBase64Json, encodeBase64Json } from "../src/lib/headers";
import { markMcpInternalRequest } from "../src/lib/transport";
import {
  CachedCdpFacilitatorClient,
  SanitizedFacilitatorError,
} from "../src/lib/x402ServerPrimitives";
import { validateEndpointQueryBeforeVerify } from "../src/middleware/preVerifyValidation";
import { clearServiceControlCache } from "../src/middleware/serviceControl";
import {
  CHALLENGED_402_HTTP_MAX_PER_WINDOW,
  CHALLENGED_402_MCP_MAX_PER_WINDOW,
  CLIENT_400_MAX_PER_WINDOW,
  MAX_DAILY_PRUNE_ROWS,
  NON_SETTLED_MAX_PER_WINDOW,
  resetTelemetryRateLimits,
  telemetryMiddleware,
  UNSETTLED_ERROR_MAX_PER_WINDOW,
  VERIFY_FAILED_MAX_PER_WINDOW,
} from "../src/middleware/telemetry";
import {
  enforceAuthorizationDeadlineSlack,
  extractPayerAddressFromHeaders,
  getInFlightPayerCount,
  getPreVerifyInFlightCount,
  MAX_IN_FLIGHT_PER_PAYER,
  MAX_PRE_VERIFY_IN_FLIGHT,
  MAX_UNSETTLED_ERRORS_PER_PAYER,
  resetX402IsolateState,
  x402PaywallMiddleware,
} from "../src/middleware/x402";
import type { AppBindings, Env } from "../src/types";

const TEST_PAY_TO = "0x1111111111111111111111111111111111111111";
const TEST_USDC_SEPOLIA = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const TEST_SPENDER = "0x4020615294c913F045dc10f0a5cdEbd86c280001";
const TEST_WALLET_A = "0xaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaaa";
const TEST_WALLET_B = "0xbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbbb";
const TEST_SIG = `0x${"ab".repeat(65)}`;

function createTrackedDb() {
  const insertedRows: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      let bound: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          bound = args;
          return stmt;
        },
        async first<T>() {
          if (sql.includes("FROM service_control")) {
            return { paused: 0, updated_at: "2026-12-20T00:00:00.000Z" } as T;
          }
          return null as T;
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
  return { db, insertedRows };
}

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    APP_ENV: "testnet",
    X402_NETWORK: "eip155:84532",
    X402_PAY_TO: TEST_PAY_TO,
    PUBLIC_BASE_URL: "https://exactjson.com",
    DB: db,
    ...overrides,
  };
}

function makeEip3009Header(
  accepted: Record<string, unknown>,
  overrides: {
    from?: string;
    to?: string;
    value?: string;
    validAfter?: string;
    validBefore?: string;
    nonce?: string;
    signature?: string;
  } = {},
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  return encodeBase64Json({
    x402Version: 2,
    accepted,
    payload: {
      authorization: {
        from: overrides.from ?? TEST_WALLET_A,
        to: overrides.to ?? TEST_PAY_TO,
        value: overrides.value ?? String(accepted.amount ?? "5000"),
        validAfter: overrides.validAfter ?? "0",
        validBefore: overrides.validBefore ?? String(nowSec + 300),
        nonce: overrides.nonce ?? `0x${"12".repeat(32)}`,
      },
      signature: overrides.signature ?? TEST_SIG,
    },
  });
}

function makePermit2Header(
  accepted: Record<string, unknown>,
  overrides: {
    from?: string;
    to?: string;
    token?: string;
    amount?: string;
    validAfter?: string;
    deadline?: string;
    nonce?: string;
    signature?: string;
    extraAuthorization?: Record<string, unknown>;
  } = {},
): string {
  const nowSec = Math.floor(Date.now() / 1000);
  const payload: Record<string, unknown> = {
    permit2Authorization: {
      from: overrides.from ?? TEST_WALLET_A,
      spender: TEST_SPENDER,
      nonce: overrides.nonce ?? "42",
      deadline: overrides.deadline ?? String(nowSec + 300),
      permitted: {
        token: overrides.token ?? String(accepted.asset ?? TEST_USDC_SEPOLIA),
        amount: overrides.amount ?? String(accepted.amount ?? "5000"),
      },
      witness: {
        to: overrides.to ?? TEST_PAY_TO,
        validAfter: overrides.validAfter ?? "0",
      },
    },
    signature: overrides.signature ?? TEST_SIG,
  };
  if (overrides.extraAuthorization) {
    payload.authorization = overrides.extraAuthorization;
  }
  return encodeBase64Json({
    x402Version: 2,
    accepted,
    payload,
  });
}

async function getAcceptedRequirement(
  targetApp: { fetch: (req: Request, env: Env) => Response | Promise<Response> },
  url: string,
  env: Env,
): Promise<Record<string, unknown>> {
  const res = await targetApp.fetch(new Request(url), env);
  expect(res.status).toBe(402);
  const decoded = decodeBase64Json<{ accepts: Array<Record<string, unknown>> }>(
    res.headers.get("PAYMENT-REQUIRED"),
  );
  expect(decoded?.accepts?.[0]).toBeDefined();
  return decoded!.accepts[0]!;
}

describe("Paywall, telemetry, routing, and facilitator security regressions", () => {
  afterEach(async () => {
    vi.restoreAllMocks();
    clearServiceControlCache();
    resetTelemetryRateLimits();
    await resetX402IsolateState();
  });

  it("enforces full-stack path-normalization, double-slash 404, method-override, and capped 404 path hygiene", async () => {
    const { db, insertedRows } = createTrackedDb();
    const env = makeEnv(db);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    // Leading double slash, internal double slash, and uppercase never bypass paywall -> 404
    for (const badPath of [
      "//v1/perps/snapshot?coin=BTC",
      "/v1//perps/snapshot?coin=BTC",
      "/v1/perps/SNAPSHOT?coin=BTC",
    ]) {
      const res = await app.fetch(new Request(`https://exactjson.com${badPath}`), env);
      expect(res.status, badPath).toBe(404);
      expect(res.headers.get("cache-control")).toBe("no-store");
    }

    // Double trailing slash returns clean 404 for unpaid GET, signed GET (zero /verify, zero D1), and POST (never 405)
    const unpaidDoubleSlash = await app.fetch(
      new Request("https://exactjson.com/v1/perps/snapshot//?coin=BTC"),
      env,
    );
    expect(unpaidDoubleSlash.status).toBe(404);
    expect(unpaidDoubleSlash.headers.get("PAYMENT-REQUIRED")).toBeNull();

    const signedDoubleSlash = await app.fetch(
      new Request("https://exactjson.com/v1/perps/snapshot//?coin=BTC", {
        headers: { "PAYMENT-SIGNATURE": encodeBase64Json({ x402Version: 2, payload: {} }) },
      }),
      env,
    );
    expect(signedDoubleSlash.status).toBe(404);
    expect(fetchSpy).not.toHaveBeenCalled();

    const postDoubleSlash = await app.fetch(
      new Request("https://exactjson.com/v1/perps/snapshot//?coin=BTC", { method: "POST" }),
      env,
    );
    expect(postDoubleSlash.status).toBe(404);

    // Single trailing slash, percent-encoded unreserved char, and dot-segment resolution all enforce 402 paywall (never free 200)
    for (const paywalledPath of [
      "/v1/perps/snapshot/?coin=BTC",
      "/v1/perps/%73napshot?coin=BTC",
      "/v1/perps/../perps/snapshot?coin=BTC",
    ]) {
      const res = await app.fetch(new Request(`https://exactjson.com${paywalledPath}`), env);
      expect(res.status, paywalledPath).toBe(402);
      expect(res.headers.get("PAYMENT-REQUIRED")).toBeTruthy();
    }

    // Method-override header on POST never bypasses method check or paywall -> 405
    const overrideRes = await app.fetch(
      new Request("https://exactjson.com/v1/perps/snapshot?coin=BTC", {
        method: "POST",
        headers: { "X-HTTP-Method-Override": "GET" },
      }),
      env,
    );
    expect(overrideRes.status).toBe(405);
    expect(overrideRes.headers.get("allow")).toBe("GET, HEAD, OPTIONS");

    // JSON 404 caps path to 200 chars and strips control & bidi override characters
    const longHostilePath = `/v1/missing/${"a".repeat(260)}/%00%0d%0a%E2%80%AEbidi`;
    const json404 = await app.fetch(new Request(`https://exactjson.com${longHostilePath}`), env);
    expect(json404.status).toBe(404);
    const json404Body = (await json404.json()) as { error: string; path: string; message: string };
    expect(json404Body.error).toBe("NOT_FOUND");
    expect(json404Body.path.length).toBeLessThanOrEqual(200);
    expect(json404Body.path).not.toMatch(/[\u0000-\u001F\u007F\u202A-\u202E\u2066-\u2069]/);

    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.filter((row) => row.includes("UNSETTLED_ERROR")).length).toBe(0);
  });

  it("rejects empty payload {}, dual EIP-3009+Permit2, and malformed fields locally with zero CDP /verify calls", async () => {
    const { db } = createTrackedDb();
    const env = makeEnv(db);
    let verifyCalls = 0;

    const testApp = new Hono<AppBindings>();
    testApp.use("/v1/*", telemetryMiddleware);
    testApp.use("/v1/*", x402PaywallMiddleware);
    testApp.get("/v1/oss/runtime-eol", (c) => c.json({ ok: true }, 200));

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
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
        return new Response(JSON.stringify({ isValid: true, payer: TEST_WALLET_A }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const accepted = await getAcceptedRequirement(
      testApp,
      "https://exactjson.com/v1/oss/runtime-eol?product=nodejs",
      env,
    );
    const nowSec = Math.floor(Date.now() / 1000);

    const rejectedCases: Array<{ label: string; header: string; expectedReason: string }> = [
      {
        label: "empty payload {}",
        header: encodeBase64Json({ x402Version: 2, accepted, payload: {} }),
        expectedReason: "invalid_payment_payload",
      },
      {
        label: "dual authorization + permit2Authorization",
        header: makePermit2Header(accepted, {
          from: TEST_WALLET_A,
          extraAuthorization: {
            from: TEST_WALLET_B,
            to: TEST_PAY_TO,
            value: String(accepted.amount),
            validAfter: "0",
            validBefore: String(nowSec + 600),
            nonce: `0x${"33".repeat(32)}`,
          },
        }),
        expectedReason: "ambiguous_payment_payload",
      },
      {
        label: "short non-65-byte signature",
        header: makeEip3009Header(accepted, { signature: "0xdeadbeef" }),
        expectedReason: "invalid_payment_signature",
      },
      {
        label: "recipient payTo mismatch",
        header: makeEip3009Header(accepted, {
          to: "0x9999999999999999999999999999999999999999",
        }),
        expectedReason: "recipient_mismatch",
      },
      {
        label: "amount mismatch",
        header: makeEip3009Header(accepted, { value: "1" }),
        expectedReason: "amount_mismatch",
      },
      {
        label: "validAfter in future",
        header: makeEip3009Header(accepted, { validAfter: String(nowSec + 600) }),
        expectedReason: "authorization_not_yet_valid",
      },
      {
        label: "invalid EIP-3009 nonce",
        header: makeEip3009Header(accepted, { nonce: "0x1234" }),
        expectedReason: "invalid_payment_payload",
      },
      {
        label: "Permit2 short deadline",
        header: makePermit2Header(accepted, { deadline: String(nowSec + 10) }),
        expectedReason: "authorization_deadline_too_short",
      },
      {
        label: "Permit2 wrong token asset",
        header: makePermit2Header(accepted, {
          token: "0x9999999999999999999999999999999999999999",
        }),
        expectedReason: "asset_mismatch",
      },
    ];

    for (const tc of rejectedCases) {
      const res = await testApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: { "PAYMENT-SIGNATURE": tc.header },
        }),
        env,
      );
      expect(res.status, tc.label).toBe(402);
      const paymentReq = decodeBase64Json<{ error?: string }>(res.headers.get("PAYMENT-REQUIRED"));
      expect(paymentReq?.error, tc.label).toBe(tc.expectedReason);
    }

    expect(verifyCalls).toBe(0);
    expect(getPreVerifyInFlightCount()).toBe(0);

    // Direct header extraction enforces Permit2 precedence and rejects dual payloads
    expect(
      extractPayerAddressFromHeaders(
        new Headers({ "PAYMENT-SIGNATURE": makePermit2Header(accepted, { from: TEST_WALLET_B }) }),
      ),
    ).toBe(TEST_WALLET_B);
    expect(
      extractPayerAddressFromHeaders(
        new Headers({
          "PAYMENT-SIGNATURE": makePermit2Header(accepted, {
            from: TEST_WALLET_A,
            extraAuthorization: { from: TEST_WALLET_B },
          }),
        }),
      ),
    ).toBeNull();
  });

  it("keys inFlightByPayer strictly off facilitator-verified verifyResult.payer and releases slots on all outcomes", async () => {
    const { db } = createTrackedDb();
    const env = makeEnv(db);
    let releaseHandler: () => void = () => {};
    let handlerBarrier = new Promise<void>((resolve) => {
      releaseHandler = resolve;
    });
    let mode: "ok" | "not_found" | "throw" = "ok";

    const testApp = new Hono<AppBindings>();
    testApp.use("/v1/*", telemetryMiddleware);
    testApp.use("/v1/*", x402PaywallMiddleware);
    testApp.get("/v1/oss/runtime-eol", async (c) => {
      await handlerBarrier;
      if (mode === "not_found") {
        return c.json({ error: "PRODUCT_NOT_FOUND" }, 404);
      }
      if (mode === "throw") {
        throw new Error("handler boom");
      }
      return c.json({ ok: true }, 200);
    });
    testApp.onError((_err, c) => c.json({ error: "INTERNAL_ERROR" }, 500));

    // Facilitator returns verified payer walletB even when the client header claimed walletA
    const verifiedPayerFromFacilitator = TEST_WALLET_B;
    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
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
        return new Response(
          JSON.stringify({ isValid: true, payer: verifiedPayerFromFacilitator }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      if (url.includes("/settle")) {
        return new Response(
          JSON.stringify({
            success: true,
            transaction: "0xabc123",
            network: "eip155:84532",
            payer: verifiedPayerFromFacilitator,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    const accepted = await getAcceptedRequirement(
      testApp,
      "https://exactjson.com/v1/oss/runtime-eol?product=nodejs",
      env,
    );
    const permit2Header = makePermit2Header(accepted, { from: TEST_WALLET_A });

    // Launch 4 concurrent requests; slots must be tracked against facilitator-verified walletB (cap 3), NOT header walletA
    const inflightReqs = Array.from({ length: MAX_IN_FLIGHT_PER_PAYER + 1 }, () =>
      testApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: { "PAYMENT-SIGNATURE": permit2Header },
        }),
        env,
      ),
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(getInFlightPayerCount(TEST_WALLET_A)).toBe(0);
    expect(getInFlightPayerCount(TEST_WALLET_B)).toBe(MAX_IN_FLIGHT_PER_PAYER);

    releaseHandler();
    const results = await Promise.all(inflightReqs);
    expect(results.map((r) => r.status).sort()).toEqual([200, 200, 200, 429]);
    expect(getInFlightPayerCount(TEST_WALLET_B)).toBe(0);

    // Verify slots always release cleanly on 404 and unhandled handler throw
    for (const nextMode of ["not_found", "throw"] as const) {
      mode = nextMode;
      handlerBarrier = Promise.resolve();
      const res = await testApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: { "PAYMENT-SIGNATURE": permit2Header },
        }),
        env,
      );
      expect(res.status).toBe(nextMode === "not_found" ? 404 : 500);
      expect(getInFlightPayerCount(TEST_WALLET_B)).toBe(0);
      expect(getPreVerifyInFlightCount()).toBe(0);
    }
  });

  it("caps pre-verify concurrency per isolate and releases slots cleanly after /verify completes", async () => {
    const { db, insertedRows } = createTrackedDb();
    const env = makeEnv(db);
    let verifyCalls = 0;
    let releaseVerify: () => void = () => {};
    const verifyBarrier = new Promise<void>((resolve) => {
      releaseVerify = resolve;
    });

    const testApp = new Hono<AppBindings>();
    testApp.use("/v1/*", telemetryMiddleware);
    testApp.use("/v1/*", x402PaywallMiddleware);
    testApp.get("/v1/oss/runtime-eol", (c) => c.json({ ok: true }, 200));

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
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
        await verifyBarrier;
        return new Response(JSON.stringify({ isValid: false, invalidReason: "invalid_signature" }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      return new Response("unexpected", { status: 500 });
    });

    const accepted = await getAcceptedRequirement(
      testApp,
      "https://exactjson.com/v1/oss/runtime-eol?product=nodejs",
      env,
    );
    const validShapedHeader = makeEip3009Header(accepted);

    // Warm /supported once cleanly
    const warmRes = await testApp.fetch(
      new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
        headers: { "PAYMENT-SIGNATURE": encodeBase64Json({ x402Version: 2, accepted, payload: {} }) },
      }),
      env,
    );
    expect(warmRes.status).toBe(402);

    // Launch MAX_PRE_VERIFY_IN_FLIGHT + 2 concurrent unverified requests stalling in /verify
    const flood = Array.from({ length: MAX_PRE_VERIFY_IN_FLIGHT + 2 }, () =>
      testApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: { "PAYMENT-SIGNATURE": validShapedHeader },
        }),
        env,
      ),
    );

    await new Promise((r) => setTimeout(r, 30));
    expect(getPreVerifyInFlightCount()).toBe(MAX_PRE_VERIFY_IN_FLIGHT);
    expect(verifyCalls).toBe(MAX_PRE_VERIFY_IN_FLIGHT);

    releaseVerify();
    const responses = await Promise.all(flood);
    expect(getPreVerifyInFlightCount()).toBe(0);
    const busyResponses = responses.filter((r) => r.status === 429);
    expect(busyResponses.length).toBe(2);
    expect(busyResponses[0]?.headers.get("retry-after")).toBe("1");
    expect(((await busyResponses[0]!.json()) as { error: string }).error).toBe("FACILITATOR_BUSY");

    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.some((row) => row.includes("PRE_VERIFY_CONCURRENCY_LIMIT"))).toBe(false);
  });

  it("sanitizes CDP 401/429/500 and invalid-JSON facilitator errors on /verify and /settle without leaking raw excerpts", async () => {
    vi.spyOn(console, "error").mockImplementation(() => {});
    const secretSentinel = "INTERNAL_CDP_SECRET_TRACE_TOKEN_999";

    // 1. Direct CachedCdpFacilitatorClient unit verification
    const client = new CachedCdpFacilitatorClient({
      network: "eip155:84532",
      timeoutMs: 5_000,
    });
    const dummyPayload = { x402Version: 2, payload: {} } as unknown as Parameters<
      CachedCdpFacilitatorClient["verify"]
    >[0];
    const dummyReqs = {
      scheme: "exact",
      network: "eip155:84532",
      amount: "5000",
      asset: TEST_USDC_SEPOLIA,
      payTo: TEST_PAY_TO,
      maxTimeoutSeconds: 300,
      extra: {},
    } as Parameters<CachedCdpFacilitatorClient["verify"]>[1];

    for (const scenario of [
      {
        label: "HTTP 401",
        res: () => new Response(`Unauthorized: ${secretSentinel}`, { status: 401 }),
        expectedCode: "FACILITATOR_VERIFY_401",
      },
      {
        label: "HTTP 429",
        res: () => new Response(`Rate limit exceeded: ${secretSentinel}`, { status: 429 }),
        expectedCode: "FACILITATOR_VERIFY_429",
      },
      {
        label: "HTTP 500",
        res: () => new Response(`Internal failure: ${secretSentinel}`, { status: 500 }),
        expectedCode: "FACILITATOR_VERIFY_5XX",
      },
      {
        label: "malformed JSON 200",
        res: () => new Response(`<html>${secretSentinel}</html>`, { status: 200 }),
        expectedCode: "FACILITATOR_VERIFY_INVALID_RESPONSE",
      },
    ]) {
      vi.spyOn(globalThis, "fetch").mockResolvedValueOnce(scenario.res());
      let thrown: unknown;
      try {
        await client.verify(dummyPayload, dummyReqs);
      } catch (err) {
        thrown = err;
      }
      expect(thrown, scenario.label).toBeInstanceOf(FacilitatorResponseError);
      expect(thrown, scenario.label).toBeInstanceOf(SanitizedFacilitatorError);
      expect((thrown as SanitizedFacilitatorError).telemetryCode, scenario.label).toBe(
        scenario.expectedCode,
      );
      expect((thrown as Error).message, scenario.label).not.toContain(secretSentinel);
      expect((thrown as Error).message, scenario.label).not.toMatch(/401|429|500|<html>/);
    }

    // Timeout produces FacilitatorTimeoutError without leaking upstream body
    vi.spyOn(globalThis, "fetch").mockRejectedValueOnce(
      Object.assign(new Error(`Abort: ${secretSentinel}`), { name: "TimeoutError" }),
    );
    await expect(client.settle(dummyPayload, dummyReqs)).rejects.toBeInstanceOf(
      FacilitatorTimeoutError,
    );

    // 2. Full-stack x402PaywallMiddleware normalizes both /verify and /settle facilitator failures to generic 502 FACILITATOR_UNAVAILABLE
    const { db, insertedRows } = createTrackedDb();
    const env = makeEnv(db);
    let failPhase: "verify_401" | "verify_invalid_json" | "settle_500" = "verify_401";

    const testApp = new Hono<AppBindings>();
    testApp.use("/v1/*", telemetryMiddleware);
    testApp.use("/v1/*", x402PaywallMiddleware);
    testApp.get("/v1/oss/runtime-eol", (c) => c.json({ ok: true }, 200));

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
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
        if (failPhase === "verify_401") {
          return new Response(`Invalid CDP JWT: ${secretSentinel}`, { status: 401 });
        }
        if (failPhase === "verify_invalid_json") {
          return new Response(`<html>${secretSentinel}</html>`, { status: 200 });
        }
        return new Response(JSON.stringify({ isValid: true, payer: TEST_WALLET_A }), {
          status: 200,
          headers: { "Content-Type": "application/json" },
        });
      }
      if (url.includes("/settle")) {
        return new Response(`CDP settle backend crash: ${secretSentinel}`, { status: 500 });
      }
      return new Response("unexpected", { status: 500 });
    });

    const accepted = await getAcceptedRequirement(
      testApp,
      "https://exactjson.com/v1/oss/runtime-eol?product=nodejs",
      env,
    );
    const sigHeader = makeEip3009Header(accepted);

    for (const [phase, expectedTelemetry] of [
      ["verify_401", "FACILITATOR_VERIFY_401"],
      ["verify_invalid_json", "FACILITATOR_VERIFY_INVALID_RESPONSE"],
      ["settle_500", "FACILITATOR_SETTLE_5XX"],
    ] as const) {
      failPhase = phase;
      const res = await testApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=nodejs", {
          headers: { "PAYMENT-SIGNATURE": sigHeader },
        }),
        env,
      );
      expect(res.status, phase).toBe(502);
      expect(res.headers.get("cache-control")).toBe("no-store");
      const rawText = await res.text();
      expect(rawText, phase).not.toContain(secretSentinel);
      expect(rawText, phase).not.toContain("401");
      expect(rawText, phase).not.toContain("500");
      expect(JSON.parse(rawText)).toEqual({
        error: "FACILITATOR_UNAVAILABLE",
        message: "x402 facilitator temporarily unavailable. No payment was charged.",
      });

      await new Promise((r) => setTimeout(r, 10));
      const latestRow = insertedRows[insertedRows.length - 1];
      expect(latestRow, phase).toContain("UNSETTLED_ERROR");
      expect(latestRow, phase).toContain(expectedTelemetry);
    }
  });

  it("short-circuits invalid queries with 400 on signed requests before CDP while preserving unpaid 402 discovery", async () => {
    // All 24 catalog example queries must pass pre-verify validation cleanly
    for (const entry of CATALOG) {
      const err = validateEndpointQueryBeforeVerify(
        entry.id,
        (key) => entry.exampleQueryParams[key],
      );
      expect(err, `Example query failed pre-verify validation for ${entry.id}`).toBeNull();
    }

    const { db, insertedRows } = createTrackedDb();
    const env = makeEnv(db);
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const invalidCases = [
      { path: "/v1/perps/snapshot", expectedError: "INVALID_COIN" },
      { path: "/v1/perps/screener?min_oi_usd=0x10", expectedError: "INVALID_MIN_OI" },
      { path: "/v1/perps/screener?min_oi_usd=0b101", expectedError: "INVALID_MIN_OI" },
      { path: "/v1/perps/screener?min_oi_usd=1e5", expectedError: "INVALID_MIN_OI" },
      {
        path: "/v1/execution/quote-check?coin=BTC&sizes_usd=1000,,2000",
        expectedError: "INVALID_SIZES",
      },
      {
        path: "/v1/execution/quote-check?coin=BTC&sizes_usd=0x10",
        expectedError: "INVALID_SIZES",
      },
      { path: "/v1/macro/liquidity?lookback_obs=0x5", expectedError: "INVALID_LOOKBACK" },
      { path: "/v1/oss/package-audit", expectedError: "INVALID_PACKAGE_INPUT" },
      { path: "/v1/aviation/airport-delays?airport=12345", expectedError: "INVALID_AIRPORT" },
      {
        path: "/v1/geo/hazard-brief?address=1600+Pennsylvania+Ave+NW+Washington+DC&zip=20500",
        expectedError: "INVALID_LOCATION",
      },
      { path: "/v1/commerce/vat-verify", expectedError: "INVALID_VAT_VERIFY_QUERY" },
      { path: "/v1/chem/hazard-profile", expectedError: "INVALID_CHEM_QUERY" },
    ];

    for (const tc of invalidCases) {
      // Unpaid discovery MUST still return HTTP 402 even when query parameters are missing or invalid
      const unpaidRes = await app.fetch(new Request(`https://exactjson.com${tc.path}`), env);
      expect(unpaidRes.status, `unpaid ${tc.path}`).toBe(402);
      expect(unpaidRes.headers.get("PAYMENT-REQUIRED")).toBeTruthy();

      // Signed request with invalid query MUST return 400 immediately with zero facilitator fetches
      const signedRes = await app.fetch(
        new Request(`https://exactjson.com${tc.path}`, {
          headers: { "PAYMENT-SIGNATURE": encodeBase64Json({ x402Version: 2, payload: {} }) },
        }),
        env,
      );
      expect(signedRes.status, `signed ${tc.path}`).toBe(400);
      expect(signedRes.headers.get("cache-control")).toBe("no-store");
      const body = (await signedRes.json()) as { error: string; message: string };
      expect(body.error, tc.path).toBe(tc.expectedError);
      expect(body.message.length).toBeGreaterThan(0);
    }

    expect(fetchSpy).not.toHaveBeenCalled();
    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.some((row) => row.includes(400))).toBe(false);
  });

  it("enforces per-payer unsettled-error rate backoff (429 + Retry-After) only for verified payers", async () => {
    const { db, insertedRows } = createTrackedDb();
    const env = makeEnv(db);
    let verifyCalls = 0;
    let handlerCalls = 0;

    const testApp = new Hono<AppBindings>();
    testApp.use("/v1/*", telemetryMiddleware);
    testApp.use("/v1/*", x402PaywallMiddleware);
    testApp.get("/v1/oss/runtime-eol", (c) => {
      handlerCalls += 1;
      return c.json({ error: "PRODUCT_NOT_FOUND" }, 404);
    });

    vi.spyOn(globalThis, "fetch").mockImplementation(async (input, init) => {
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
        const body = JSON.parse(String(init?.body ?? "{}")) as {
          paymentPayload?: { payload?: { authorization?: { from?: string }; signature?: string } };
        };
        if (body.paymentPayload?.payload?.signature === `0x${"ff".repeat(65)}`) {
          return new Response(
            JSON.stringify({ isValid: false, invalidReason: "invalid_signature" }),
            { status: 200, headers: { "Content-Type": "application/json" } },
          );
        }
        return new Response(
          JSON.stringify({
            isValid: true,
            payer: body.paymentPayload?.payload?.authorization?.from?.toLowerCase() ?? TEST_WALLET_A,
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response("unexpected", { status: 500 });
    });

    const accepted = await getAcceptedRequirement(
      testApp,
      "https://exactjson.com/v1/oss/runtime-eol?product=missing-pkg",
      env,
    );

    // Forged signatures claiming walletB fail /verify and must NEVER trigger backoff for walletB
    const forgedWalletB = makeEip3009Header(accepted, {
      from: TEST_WALLET_B,
      signature: `0x${"ff".repeat(65)}`,
    });
    for (let i = 0; i < MAX_UNSETTLED_ERRORS_PER_PAYER + 2; i += 1) {
      const res = await testApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=missing-pkg", {
          headers: { "PAYMENT-SIGNATURE": forgedWalletB },
        }),
        env,
      );
      expect(res.status).toBe(402);
    }

    // Honest walletB is unaffected and reaches the handler
    const validWalletB = makeEip3009Header(accepted, { from: TEST_WALLET_B });
    const firstB = await testApp.fetch(
      new Request("https://exactjson.com/v1/oss/runtime-eol?product=missing-pkg", {
        headers: { "PAYMENT-SIGNATURE": validWalletB },
      }),
      env,
    );
    expect(firstB.status).toBe(404);

    // Repeated verified 404s from walletA trip backoff on the (MAX + 1)th call -> 429 with Retry-After and 0 /verify / handler / D1 calls
    verifyCalls = 0;
    handlerCalls = 0;
    const validWalletA = makeEip3009Header(accepted, { from: TEST_WALLET_A });
    for (let i = 0; i < MAX_UNSETTLED_ERRORS_PER_PAYER; i += 1) {
      const res = await testApp.fetch(
        new Request("https://exactjson.com/v1/oss/runtime-eol?product=missing-pkg", {
          headers: { "PAYMENT-SIGNATURE": validWalletA },
        }),
        env,
      );
      expect(res.status).toBe(404);
    }
    expect(verifyCalls).toBe(MAX_UNSETTLED_ERRORS_PER_PAYER);
    expect(handlerCalls).toBe(MAX_UNSETTLED_ERRORS_PER_PAYER);

    const rowsBeforeBackoff = insertedRows.length;
    const throttled = await testApp.fetch(
      new Request("https://exactjson.com/v1/oss/runtime-eol?product=missing-pkg", {
        headers: { "PAYMENT-SIGNATURE": validWalletA },
      }),
      env,
    );
    expect(throttled.status).toBe(429);
    expect(Number(throttled.headers.get("retry-after"))).toBeGreaterThanOrEqual(1);
    expect(((await throttled.json()) as { error: string }).error).toBe("PAYER_UNSETTLED_BACKOFF");
    expect(verifyCalls).toBe(MAX_UNSETTLED_ERRORS_PER_PAYER);
    expect(handlerCalls).toBe(MAX_UNSETTLED_ERRORS_PER_PAYER);

    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(rowsBeforeBackoff);
  });

  it("caps combined non-SETTLED D1 writes across all sub-buckets and enforces tight verified-400 cap", async () => {
    resetTelemetryRateLimits();
    const { db, insertedRows } = createTrackedDb();
    const env = makeEnv(db);

    const testApp = new Hono<AppBindings>();
    testApp.use("/v1/*", telemetryMiddleware);
    testApp.get("/v1/perps/snapshot", (c) => {
      const kind = c.req.query("kind");
      if (kind === "settled") {
        return c.json({ ok: true }, 200, {
          "PAYMENT-RESPONSE": encodeBase64Json({
            success: true,
            transaction: "0xabc",
            network: "eip155:84532",
          }),
        });
      }
      if (kind === "verified400") {
        c.set("payment_verified", true);
        c.set("upstream_error", "INVALID_AGENCY_SLUG");
        return c.json({ error: "INVALID_AGENCY_SLUG" }, 400);
      }
      if (kind === "err502") {
        c.set("upstream_error", "FACILITATOR_VERIFY_5XX");
        return c.json({ error: "FACILITATOR_UNAVAILABLE" }, 502);
      }
      return c.json({ error: "Payment required" }, 402);
    });

    // Verified 400 errors obey tight CLIENT_400_MAX_PER_WINDOW (2)
    for (let i = 0; i < 6; i += 1) {
      await testApp.fetch(
        new Request("https://exactjson.com/v1/perps/snapshot?coin=BTC&kind=verified400"),
        env,
      );
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(CLIENT_400_MAX_PER_WINDOW);
    expect(CLIENT_400_MAX_PER_WINDOW).toBe(2);

    // Remaining UNSETTLED_ERROR budget fills up to UNSETTLED_ERROR_MAX_PER_WINDOW (6 total)
    for (let i = 0; i < 10; i += 1) {
      await testApp.fetch(
        new Request("https://exactjson.com/v1/perps/snapshot?coin=BTC&kind=err502"),
        env,
      );
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(UNSETTLED_ERROR_MAX_PER_WINDOW);

    // Mixing VERIFY_FAILED + MCP 402 + HTTP 402 never exceeds combined NON_SETTLED_MAX_PER_WINDOW (12)
    for (let i = 0; i < 20; i += 1) {
      await testApp.fetch(
        new Request("https://exactjson.com/v1/perps/snapshot?coin=BTC", {
          headers: { "PAYMENT-SIGNATURE": "bad" },
        }),
        env,
      );
      await testApp.fetch(
        markMcpInternalRequest(
          new Request("https://exactjson.com/v1/perps/snapshot?coin=BTC"),
          new Request("https://exactjson.com/mcp"),
        ),
        env,
      );
      await testApp.fetch(new Request("https://exactjson.com/v1/perps/snapshot?coin=BTC"), env);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(NON_SETTLED_MAX_PER_WINDOW);
    expect(NON_SETTLED_MAX_PER_WINDOW).toBe(12);
    expect(CHALLENGED_402_HTTP_MAX_PER_WINDOW).toBeLessThanOrEqual(6);
    expect(CHALLENGED_402_MCP_MAX_PER_WINDOW).toBeLessThanOrEqual(8);
    expect(VERIFY_FAILED_MAX_PER_WINDOW).toBeLessThanOrEqual(8);

    // SETTLED remains 100% unthrottled after combined budget exhaustion
    for (let i = 0; i < 3; i += 1) {
      await testApp.fetch(
        new Request("https://exactjson.com/v1/perps/snapshot?coin=BTC&kind=settled"),
        env,
      );
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(NON_SETTLED_MAX_PER_WINDOW + 3);
  });

  it("caps daily cron prune total deletions at <= 8,000 rows and stops querying drained categories", async () => {
    expect(MAX_DAILY_PRUNE_ROWS).toBe(8_000);

    // Case 1: Massive backlog across all 4 categories never deletes more than 8,000 rows in one daily run
    const backlogCounts = {
      CHALLENGED_402: 50_000,
      VERIFY_FAILED: 50_000,
      UNSETTLED_4XX: 50_000,
      UNSETTLED_5XX: 50_000,
    };
    const makePruneDb = (counts: typeof backlogCounts) => {
      const queriesByCategory: Record<keyof typeof backlogCounts, number> = {
        CHALLENGED_402: 0,
        VERIFY_FAILED: 0,
        UNSETTLED_4XX: 0,
        UNSETTLED_5XX: 0,
      };
      const db = {
        prepare(sql: string) {
          let params: unknown[] = [];
          return {
            bind(...args: unknown[]) {
              params = args;
              return this;
            },
            async run() {
              const limit = Number(params[params.length - 1] ?? 0);
              let key: keyof typeof backlogCounts;
              if (sql.includes("NOT IN (400, 404, 405, 503)")) {
                key = "UNSETTLED_5XX";
              } else if (sql.includes("outcome = 'UNSETTLED_ERROR'")) {
                key = "UNSETTLED_4XX";
              } else {
                key = params[0] === "CHALLENGED_402" ? "CHALLENGED_402" : "VERIFY_FAILED";
              }
              queriesByCategory[key] += 1;
              const removed = Math.min(counts[key], limit);
              counts[key] -= removed;
              return { meta: { changes: removed } };
            },
          };
        },
      } as unknown as D1Database;
      return { db, queriesByCategory };
    };

    const fullBacklog = makePruneDb({ ...backlogCounts });
    const totalFull = await pruneOldChallengedRequests(fullBacklog.db);
    expect(totalFull).toBe(MAX_DAILY_PRUNE_ROWS);

    // Case 2: Backlog in only CHALLENGED_402 drains up to 8,000 rows while querying empty categories only once
    const singleBacklog = makePruneDb({
      CHALLENGED_402: 12_000,
      VERIFY_FAILED: 0,
      UNSETTLED_4XX: 0,
      UNSETTLED_5XX: 0,
    });
    const totalSingle = await pruneOldChallengedRequests(singleBacklog.db);
    expect(totalSingle).toBe(MAX_DAILY_PRUNE_ROWS);
    expect(singleBacklog.queriesByCategory.CHALLENGED_402).toBe(4);
    expect(singleBacklog.queriesByCategory.VERIFY_FAILED).toBe(1);
    expect(singleBacklog.queriesByCategory.UNSETTLED_4XX).toBe(1);
    expect(singleBacklog.queriesByCategory.UNSETTLED_5XX).toBe(1);
  });

  it("rejects empty and non-object payloads cleanly in enforceAuthorizationDeadlineSlack", async () => {
    const res = await enforceAuthorizationDeadlineSlack({
      paymentPayload: {
        x402Version: 2,
        payload: [],
      } as unknown as Parameters<typeof enforceAuthorizationDeadlineSlack>[0]["paymentPayload"],
      requirements: {
        payTo: TEST_PAY_TO,
        asset: TEST_USDC_SEPOLIA,
        amount: "5000",
      } as unknown as Parameters<typeof enforceAuthorizationDeadlineSlack>[0]["requirements"],
      declaredExtensions: {},
    });
    expect(res).toMatchObject({ abort: true, reason: "invalid_payment_payload" });
  });
});
