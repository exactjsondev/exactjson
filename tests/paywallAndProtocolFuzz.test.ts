import fc from "fast-check";
import { describe, expect, it, vi } from "vitest";
import { CATALOG } from "../src/config/catalog";
import app from "../src/index";
import { negotiateContentType } from "../src/lib/contentNegotiation";
import {
  type DecodedPaymentResponse,
  decodeBase64Json,
  encodeBase64Json,
  extractPaymentResponse,
  hasPaymentSignatureHeader,
} from "../src/lib/headers";
import { clearServiceControlCache } from "../src/middleware/serviceControl";
import { classifyOutcome } from "../src/middleware/telemetry";
import { isUint256DecimalString } from "../src/lib/x402ServerPrimitives";
import {
  enforceAuthorizationDeadlineSlack,
  extractPayerAddressFromHeaders,
  MAX_PAYMENT_HEADER_BYTES,
  MIN_VALID_BEFORE_SLACK_SEC,
} from "../src/middleware/x402";
import type { Env } from "../src/types";

function createNoopDb(): D1Database {
  return {
    prepare() {
      const stmt = {
        bind() {
          return stmt;
        },
        async first<T>() {
          return { paused: 0, updated_at: "2026-12-01T00:00:00.000Z" } as T;
        },
        async all<T>() {
          return { results: [] as T[] };
        },
        async run() {
          return { success: true };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
}

function makeTestEnv(overrides: Partial<Env> = {}): Env {
  return {
    APP_ENV: "testnet",
    X402_NETWORK: "eip155:84532",
    X402_PAY_TO: "0x1111111111111111111111111111111111111111",
    PUBLIC_BASE_URL: "https://exactjson.com",
    DB: createNoopDb(),
    ...overrides,
  };
}

const decodedPaymentResponseArb: fc.Arbitrary<DecodedPaymentResponse | null> = fc.option(
  fc.record(
    {
      success: fc.boolean(),
      transaction: fc.string({ maxLength: 66 }),
      txHash: fc.string({ maxLength: 66 }),
      payer: fc.string({ maxLength: 42 }),
      network: fc.string({ maxLength: 24 }),
      errorReason: fc.string({ maxLength: 80 }),
    },
    { requiredKeys: [] },
  ),
  { nil: null },
);

const headerSafeTokenCharArb = fc.constantFrom(
  ..."ABCDEFGHIJKLMNOPQRSTUVWXYZabcdefghijklmnopqrstuvwxyz0123456789+/=_-.".split(""),
);

const headerSafeTokenArb = (minLength: number, maxLength: number) =>
  fc.string({ unit: headerSafeTokenCharArb, minLength, maxLength });

describe("x402 paywall, settlement classification, header codecs, and content negotiation fuzzing", () => {
  it("enforces Pay-Only-On-Success invariants across all status codes and payment responses", () => {
    fc.assert(
      fc.property(
        fc.integer({ min: 100, max: 599 }),
        fc.boolean(),
        decodedPaymentResponseArb,
        (status, hadPaymentHeader, paymentResponse) => {
          const outcome = classifyOutcome(status, hadPaymentHeader, paymentResponse);

          // Non-200 HTTP statuses must never be classified as SETTLED
          if (status !== 200) {
            expect(outcome).not.toBe("SETTLED");
          }

          // Explicit facilitator failure (success === false) must never settle even if status === 200
          if (paymentResponse !== null && paymentResponse.success === false) {
            expect(outcome).toBe("UNSETTLED_ERROR");
          }

          // Missing payment receipt must never be classified as SETTLED
          if (paymentResponse === null) {
            expect(outcome).not.toBe("SETTLED");
          }

          // 402 without explicit settlement failure splits cleanly by presence of payment header
          if (status === 402 && paymentResponse?.success !== false) {
            expect(outcome).toBe(hadPaymentHeader ? "VERIFY_FAILED" : "CHALLENGED_402");
          }
        },
      ),
      { numRuns: 400 },
    );
  });

  it("rejects oversized payment headers (400) and signed HEAD requests (405) before calling any external service", async () => {
    clearServiceControlCache();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    try {
      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 0, max: CATALOG.length - 1 }),
          fc.constantFrom("PAYMENT-SIGNATURE", "X-PAYMENT"),
          fc.integer({ min: MAX_PAYMENT_HEADER_BYTES + 1, max: MAX_PAYMENT_HEADER_BYTES + 512 }),
          headerSafeTokenCharArb,
          async (endpointIdx, headerName, byteLength, fillChar) => {
            fetchSpy.mockClear();
            const entry = CATALOG[endpointIdx]!;
            const oversizedValue = fillChar.repeat(byteLength);
            const res = await app.request(
              `https://exactjson.com${entry.path}`,
              {
                method: "GET",
                headers: { [headerName]: oversizedValue },
              },
              makeTestEnv(),
            );

            expect(res.status).toBe(400);
            expect(res.headers.get("cache-control")).toBe("no-store");
            const body = (await res.json()) as { error: string };
            expect(body.error).toBe("INVALID_PAYMENT_HEADER");
            expect(fetchSpy).not.toHaveBeenCalled();
          },
        ),
        { numRuns: 40 },
      );

      await fc.assert(
        fc.asyncProperty(
          fc.integer({ min: 0, max: CATALOG.length - 1 }),
          fc.constantFrom("PAYMENT-SIGNATURE", "X-PAYMENT"),
          headerSafeTokenArb(1, 256),
          async (endpointIdx, headerName, tokenValue) => {
            fetchSpy.mockClear();
            const entry = CATALOG[endpointIdx]!;
            const res = await app.request(
              `https://exactjson.com${entry.path}`,
              {
                method: "HEAD",
                headers: { [headerName]: tokenValue },
              },
              makeTestEnv(),
            );

            expect(res.status).toBe(405);
            expect(res.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
            expect(res.headers.get("cache-control")).toBe("no-store");
            expect(fetchSpy).not.toHaveBeenCalled();
          },
        ),
        { numRuns: 40 },
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("fails closed with 500 SERVER_MISCONFIGURED on invalid X402_NETWORK or zero/malformed X402_PAY_TO", async () => {
    clearServiceControlCache();
    const fetchSpy = vi.spyOn(globalThis, "fetch");

    const invalidNetworkArb = fc
      .string({ maxLength: 32 })
      .filter((s) => !/^eip155:\d+$/.test(s.trim()));
    const invalidPayToArb = fc.oneof(
      fc.constant("0x0000000000000000000000000000000000000000"),
      fc.string({ maxLength: 48 }).filter((s) => !/^0x[0-9a-fA-F]{40}$/.test(s.trim())),
    );

    try {
      await fc.assert(
        fc.asyncProperty(invalidNetworkArb, invalidPayToArb, async (badNet, badPayTo) => {
          fetchSpy.mockClear();
          const resNet = await app.request(
            "https://exactjson.com/v1/perps/snapshot?coin=BTC",
            { method: "GET" },
            makeTestEnv({ X402_NETWORK: badNet }),
          );
          expect(resNet.status).toBe(500);

          const resPay = await app.request(
            "https://exactjson.com/v1/perps/snapshot?coin=BTC",
            { method: "GET" },
            makeTestEnv({ X402_PAY_TO: badPayTo }),
          );
          expect(resPay.status).toBe(500);
          expect(fetchSpy).not.toHaveBeenCalled();
        }),
        { numRuns: 30 },
      );
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("round-trips UTF-8 JSON objects across Base64 and Base64URL and never throws on arbitrary header inputs", () => {
    fc.assert(
      fc.property(fc.dictionary(fc.string({ maxLength: 24 }), fc.jsonValue()), (payload) => {
        const expected = JSON.parse(JSON.stringify(payload)) as Record<string, unknown>;
        const encoded = encodeBase64Json(payload);
        expect(decodeBase64Json(encoded)).toEqual(expected);

        const base64Url = encoded.replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
        expect(decodeBase64Json(base64Url)).toEqual(expected);
      }),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(fc.option(fc.string({ maxLength: 512 }), { nil: null }), (arbitraryRaw) => {
        const decoded = decodeBase64Json(arbitraryRaw);
        if (decoded !== null) {
          expect(typeof decoded).toBe("object");
          expect(Array.isArray(decoded)).toBe(false);
        }
      }),
      { numRuns: 300 },
    );

    // Base64-encoded JSON arrays must be rejected cleanly
    expect(decodeBase64Json(encodeBase64Json([1, 2, 3]))).toBeNull();
    expect(decodeBase64Json(encodeBase64Json([]))).toBeNull();

    fc.assert(
      fc.property(headerSafeTokenArb(1, 64), (token) => {
        const h1 = new Headers({ "PAYMENT-SIGNATURE": token });
        const h2 = new Headers({ "X-PAYMENT": token });
        const hEmpty = new Headers({ "PAYMENT-SIGNATURE": "   " });
        expect(hasPaymentSignatureHeader(h1)).toBe(true);
        expect(hasPaymentSignatureHeader(h2)).toBe(true);
        expect(hasPaymentSignatureHeader(hEmpty)).toBe(false);
      }),
      { numRuns: 100 },
    );
  });

  it("keeps negotiateContentType total and deterministic across arbitrary Accept headers", () => {
    fc.assert(
      fc.property(fc.option(fc.string({ maxLength: 300 }), { nil: undefined }), (accept) => {
        const negotiated = negotiateContentType(accept);
        expect(["html", "markdown", "json"]).toContain(negotiated);

        if (!accept || accept.trim().length === 0) {
          expect(negotiated).toBe("json");
        }
      }),
      { numRuns: 300 },
    );

    // Equal quality between text/html and application/json must tie-break to machine-readable json
    fc.assert(
      fc.property(fc.integer({ min: 1, max: 10 }), (qTenths) => {
        const q = (qTenths / 10).toFixed(1);
        expect(negotiateContentType(`text/html;q=${q}, application/json;q=${q}`)).toBe("json");
        expect(negotiateContentType(`text/markdown;q=${q}, text/html;q=${q}`)).toBe("markdown");
      }),
      { numRuns: 20 },
    );
  });

  it("fuzzes uint256 decimal bounds, EIP-3009 validBefore slack guard, and payer header extraction", async () => {
    const maxUint256 = (1n << 256n) - 1n;
    fc.assert(
      fc.property(fc.bigInt({ min: 0n, max: maxUint256 }), (validAmount) => {
        expect(isUint256DecimalString(validAmount.toString(10))).toBe(true);
      }),
      { numRuns: 200 },
    );
    expect(isUint256DecimalString((maxUint256 + 1n).toString(10))).toBe(false);
    expect(isUint256DecimalString("-1")).toBe(false);
    expect(isUint256DecimalString("0x10")).toBe(false);
    expect(isUint256DecimalString("10.5")).toBe(false);
    expect(isUint256DecimalString("")).toBe(false);

    const samplePayTo = "0x1111111111111111111111111111111111111111";
    const sampleAsset = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
    const samplePayer = "0x2222222222222222222222222222222222222222";
    const sampleSpender = "0x3333333333333333333333333333333333333333";
    const sampleSig = `0x${"ab".repeat(65)}`;
    const sampleRequirements = {
      payTo: samplePayTo,
      asset: sampleAsset,
      amount: "5000",
    } as unknown as Parameters<typeof enforceAuthorizationDeadlineSlack>[0]["requirements"];

    await fc.assert(
      fc.asyncProperty(
        fc.integer({ min: -300, max: 600 }),
        fc.boolean(),
        async (offsetSec, usePermit2) => {
          const nowSec = Math.floor(Date.now() / 1000);
          const payload = usePermit2
            ? {
                permit2Authorization: {
                  from: samplePayer,
                  spender: sampleSpender,
                  nonce: "12345",
                  deadline: String(nowSec + offsetSec),
                  permitted: { token: sampleAsset, amount: "5000" },
                  witness: { to: samplePayTo, validAfter: "0" },
                },
                signature: sampleSig,
              }
            : {
                authorization: {
                  from: samplePayer,
                  to: samplePayTo,
                  value: "5000",
                  validAfter: "0",
                  validBefore: String(nowSec + offsetSec),
                  nonce: `0x${"11".repeat(32)}`,
                },
                signature: sampleSig,
              };

          const result = await enforceAuthorizationDeadlineSlack({
            paymentPayload: {
              x402Version: 2,
              payload,
            } as unknown as Parameters<
              typeof enforceAuthorizationDeadlineSlack
            >[0]["paymentPayload"],
            requirements: sampleRequirements,
            declaredExtensions: {},
          });

          if (offsetSec <= MIN_VALID_BEFORE_SLACK_SEC - 2) {
            expect(result).toMatchObject({
              abort: true,
              reason: "authorization_deadline_too_short",
            });
          } else if (offsetSec >= MIN_VALID_BEFORE_SLACK_SEC + 2) {
            expect(result).toBeUndefined();
          }
        },
      ),
      { numRuns: 150 },
    );

    // Dual EIP-3009 + Permit2 payloads must fail closed in both deadline guard and header extraction
    const dualResult = await enforceAuthorizationDeadlineSlack({
      paymentPayload: {
        x402Version: 2,
        payload: {
          authorization: {
            from: samplePayer,
            to: samplePayTo,
            value: "5000",
            validAfter: "0",
            validBefore: String(Math.floor(Date.now() / 1000) + 300),
            nonce: `0x${"11".repeat(32)}`,
          },
          permit2Authorization: {
            from: samplePayer,
            spender: sampleSpender,
            nonce: "1",
            deadline: String(Math.floor(Date.now() / 1000) + 300),
            permitted: { token: sampleAsset, amount: "5000" },
            witness: { to: samplePayTo, validAfter: "0" },
          },
          signature: sampleSig,
        },
      } as unknown as Parameters<typeof enforceAuthorizationDeadlineSlack>[0]["paymentPayload"],
      requirements: sampleRequirements,
      declaredExtensions: {},
    });
    expect(dualResult).toMatchObject({ abort: true, reason: "ambiguous_payment_payload" });
    expect(
      extractPayerAddressFromHeaders(
        new Headers({
          "PAYMENT-SIGNATURE": encodeBase64Json({
            x402Version: 2,
            payload: {
              authorization: { from: samplePayTo },
              permit2Authorization: { from: samplePayer },
            },
          }),
        }),
      ),
    ).toBeNull();

    const hexCharArb = fc.constantFrom(..."0123456789abcdefABCDEF".split(""));
    const evmAddressArb = fc
      .string({ unit: hexCharArb, minLength: 40, maxLength: 40 })
      .map((hex) => `0x${hex}`);

    fc.assert(
      fc.property(
        evmAddressArb,
        fc.constantFrom("PAYMENT-SIGNATURE", "X-PAYMENT"),
        fc.boolean(),
        (addr, headerName, usePermit2) => {
          const payload = usePermit2
            ? { permit2Authorization: { from: addr } }
            : { authorization: { from: addr } };
          const headers = new Headers({
            [headerName]: encodeBase64Json({ x402Version: 2, payload }),
          });
          expect(extractPayerAddressFromHeaders(headers)).toBe(addr.toLowerCase());
        },
      ),
      { numRuns: 120 },
    );

    // Empty or whitespace-only primary payment headers must fall back cleanly to legacy headers
    fc.assert(
      fc.property(
        evmAddressArb,
        fc.constantFrom("", " ", "\t", "   "),
        fc.boolean(),
        (addr, blankPrimary, usePermit2) => {
          const payload = usePermit2
            ? { permit2Authorization: { from: addr } }
            : { authorization: { from: addr } };
          const reqHeaders = new Headers({
            "PAYMENT-SIGNATURE": blankPrimary,
            "X-PAYMENT": encodeBase64Json({ x402Version: 2, payload }),
          });
          expect(extractPayerAddressFromHeaders(reqHeaders)).toBe(addr.toLowerCase());

          const resHeaders = new Headers({
            "PAYMENT-RESPONSE": blankPrimary,
            "X-PAYMENT-RESPONSE": encodeBase64Json({
              success: true,
              payer: addr,
              transaction: "0xabc123",
              network: "eip155:8453",
            }),
          });
          expect(extractPaymentResponse(resHeaders)).toEqual({
            success: true,
            payer: addr,
            transaction: "0xabc123",
            network: "eip155:8453",
          });
        },
      ),
      { numRuns: 80 },
    );
  });
});
