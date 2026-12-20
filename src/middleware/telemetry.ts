import type { Context, MiddlewareHandler } from "hono";
import { getEndpointByStrictPath } from "../config/catalog";
import {
  extractExtensionResponses,
  extractPaymentRequired,
  extractPaymentResponse,
  hasPaymentSignatureHeader,
} from "../lib/headers";
import { detectRequestTransport, getMcpOuterRequest } from "../lib/transport";
import type { AppBindings, RequestOutcome, RequestTransport } from "../types";

export function classifyOutcome(
  httpStatus: number,
  hadPaymentHeader: boolean,
  paymentResponse: ReturnType<typeof extractPaymentResponse>,
): RequestOutcome {
  if (paymentResponse !== null && paymentResponse.success === false) {
    return "UNSETTLED_ERROR";
  }
  if (httpStatus === 402) {
    return hadPaymentHeader ? "VERIFY_FAILED" : "CHALLENGED_402";
  }
  if (httpStatus === 412 && hadPaymentHeader) {
    return "VERIFY_FAILED";
  }
  if (httpStatus === 200 && paymentResponse !== null) {
    return "SETTLED";
  }
  return "UNSETTLED_ERROR";
}

export function safeWaitUntil(c: Context<AppBindings>, promise: Promise<unknown>): void {
  try {
    const ctx = c.executionCtx;
    if (ctx && typeof ctx.waitUntil === "function") {
      ctx.waitUntil(promise);
      return;
    }
  } catch {
    // ExecutionContext is absent in unit tests (Vitest / app.request)
  }

  void promise.catch(() => {
    // Swallow background telemetry errors
  });
}

export function createWaitUntil(c: Context<AppBindings>): (promise: Promise<unknown>) => void {
  return (promise) => safeWaitUntil(c, promise);
}

function generateRequestId(): string {
  try {
    return crypto.randomUUID();
  } catch {
    return `req_${Date.now()}_${Math.random().toString(36).slice(2, 10)}`;
  }
}

function truncate(val: string | null | undefined, maxLen: number): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  if (!trimmed) return null;
  return trimmed.length <= maxLen ? trimmed : trimmed.slice(0, maxLen);
}

const ISO_COUNTRY_CODE_RE = /^[A-Z]{2}$/;
const NON_GEO_CF_COUNTRIES = new Set(["XX", "T1"]);

function parseIsoCountryCode(raw: unknown): string | null {
  if (typeof raw !== "string") return null;
  const upper = raw.trim().toUpperCase();
  if (!ISO_COUNTRY_CODE_RE.test(upper) || NON_GEO_CF_COUNTRIES.has(upper)) {
    return null;
  }
  return upper;
}

/**
 * Extracts coarse ISO-3166 alpha-2 country code from Cloudflare `request.cf.country`,
 * falling back to the outer HTTP Request for internally dispatched MCP tool calls.
 * Stored strictly on SETTLED rows as minimal EU VAT location evidence (no raw IPs).
 */
export function extractPayerCountry(req: Request): string | null {
  const direct = parseIsoCountryCode((req as Request & { cf?: { country?: unknown } }).cf?.country);
  if (direct) return direct;
  const outer = getMcpOuterRequest(req);
  if (!outer) return null;
  return parseIsoCountryCode((outer as Request & { cf?: { country?: unknown } }).cf?.country);
}

/**
 * Resolves the most specific failure reason for telemetry logging without
 * touching normal CHALLENGED_402 or SETTLED rows.
 */
export function extractTelemetryError(
  explicitError: string | null | undefined,
  outcome: RequestOutcome,
  paymentResponse: ReturnType<typeof extractPaymentResponse>,
  paymentRequired: ReturnType<typeof extractPaymentRequired>,
): string | null {
  const explicit = truncate(explicitError, 64);
  if (explicit) {
    return explicit;
  }

  if (paymentResponse && typeof paymentResponse.errorReason === "string") {
    const reason = truncate(paymentResponse.errorReason, 64);
    if (reason) return reason;
  }

  if (outcome === "VERIFY_FAILED" && paymentRequired && typeof paymentRequired.error === "string") {
    const rawErr = paymentRequired.error.trim();
    if (rawErr === "Payment required") {
      return "MALFORMED_PAYMENT_HEADER";
    }
    return truncate(rawErr, 64);
  }

  return null;
}

export const NON_SETTLED_WINDOW_MS = 60_000;
export const NON_SETTLED_MAX_PER_WINDOW = 12;
export const CHALLENGED_402_HTTP_MAX_PER_WINDOW = 6;
const CHALLENGED_402_HTTP_FULL_BURST = 2;
const CHALLENGED_402_HTTP_SAMPLE_EVERY = 10;
export const CHALLENGED_402_MCP_MAX_PER_WINDOW = 8;
export const VERIFY_FAILED_MAX_PER_WINDOW = 8;
export const UNSETTLED_ERROR_MAX_PER_WINDOW = 6;
export const CLIENT_400_MAX_PER_WINDOW = 2;
export const MAX_DAILY_PRUNE_ROWS = 8_000;

let nonSettledWindowStartMs = 0;
let nonSettledWrittenCount = 0;
let challenged402HttpWindowStartMs = 0;
let challenged402HttpSeenCount = 0;
let challenged402HttpWrittenCount = 0;
let challenged402McpWindowStartMs = 0;
let challenged402McpWrittenCount = 0;
let verifyFailedWindowStartMs = 0;
let verifyFailedWindowCount = 0;
let unsettledErrorWindowStartMs = 0;
let unsettledErrorWrittenCount = 0;
let client400WindowStartMs = 0;
let client400WrittenCount = 0;

export function resetTelemetryRateLimits(): void {
  nonSettledWindowStartMs = 0;
  nonSettledWrittenCount = 0;
  challenged402HttpWindowStartMs = 0;
  challenged402HttpSeenCount = 0;
  challenged402HttpWrittenCount = 0;
  challenged402McpWindowStartMs = 0;
  challenged402McpWrittenCount = 0;
  verifyFailedWindowStartMs = 0;
  verifyFailedWindowCount = 0;
  unsettledErrorWindowStartMs = 0;
  unsettledErrorWrittenCount = 0;
  client400WindowStartMs = 0;
  client400WrittenCount = 0;
}

function allowChallenged402SubBucket(transport: RequestTransport, nowMs: number): boolean {
  if (transport === "mcp") {
    if (nowMs - challenged402McpWindowStartMs >= NON_SETTLED_WINDOW_MS) {
      challenged402McpWindowStartMs = nowMs;
      challenged402McpWrittenCount = 1;
      return true;
    }
    if (challenged402McpWrittenCount >= CHALLENGED_402_MCP_MAX_PER_WINDOW) {
      return false;
    }
    challenged402McpWrittenCount += 1;
    return true;
  }

  if (nowMs - challenged402HttpWindowStartMs >= NON_SETTLED_WINDOW_MS) {
    challenged402HttpWindowStartMs = nowMs;
    challenged402HttpSeenCount = 1;
    challenged402HttpWrittenCount = 1;
    return true;
  }

  challenged402HttpSeenCount += 1;
  if (challenged402HttpWrittenCount >= CHALLENGED_402_HTTP_MAX_PER_WINDOW) {
    return false;
  }
  if (challenged402HttpSeenCount <= CHALLENGED_402_HTTP_FULL_BURST) {
    challenged402HttpWrittenCount += 1;
    return true;
  }
  if (
    (challenged402HttpSeenCount - CHALLENGED_402_HTTP_FULL_BURST) %
      CHALLENGED_402_HTTP_SAMPLE_EVERY ===
    0
  ) {
    challenged402HttpWrittenCount += 1;
    return true;
  }
  return false;
}

function allowVerifyFailedSubBucket(nowMs: number): boolean {
  if (nowMs - verifyFailedWindowStartMs >= NON_SETTLED_WINDOW_MS) {
    verifyFailedWindowStartMs = nowMs;
    verifyFailedWindowCount = 1;
    return true;
  }
  if (verifyFailedWindowCount >= VERIFY_FAILED_MAX_PER_WINDOW) {
    return false;
  }
  verifyFailedWindowCount += 1;
  return true;
}

function allowUnsettledErrorSubBucket(httpStatus: number, nowMs: number): boolean {
  if (nowMs - unsettledErrorWindowStartMs >= NON_SETTLED_WINDOW_MS) {
    unsettledErrorWindowStartMs = nowMs;
    unsettledErrorWrittenCount = 0;
  }
  if (unsettledErrorWrittenCount >= UNSETTLED_ERROR_MAX_PER_WINDOW) {
    return false;
  }

  if (httpStatus === 400) {
    if (nowMs - client400WindowStartMs >= NON_SETTLED_WINDOW_MS) {
      client400WindowStartMs = nowMs;
      client400WrittenCount = 0;
    }
    if (client400WrittenCount >= CLIENT_400_MAX_PER_WINDOW) {
      return false;
    }
    client400WrittenCount += 1;
  }

  unsettledErrorWrittenCount += 1;
  return true;
}

function allowNonSettledWrite(
  outcome: Exclude<RequestOutcome, "SETTLED">,
  transport: RequestTransport,
  httpStatus: number,
  nowMs: number = Date.now(),
): boolean {
  if (nowMs - nonSettledWindowStartMs >= NON_SETTLED_WINDOW_MS) {
    nonSettledWindowStartMs = nowMs;
    nonSettledWrittenCount = 0;
  }
  if (nonSettledWrittenCount >= NON_SETTLED_MAX_PER_WINDOW) {
    return false;
  }

  let subAllowed = false;
  if (outcome === "CHALLENGED_402") {
    subAllowed = allowChallenged402SubBucket(transport, nowMs);
  } else if (outcome === "VERIFY_FAILED") {
    subAllowed = allowVerifyFailedSubBucket(nowMs);
  } else {
    subAllowed = allowUnsettledErrorSubBucket(httpStatus, nowMs);
  }

  if (!subAllowed) {
    return false;
  }
  nonSettledWrittenCount += 1;
  return true;
}

/**
 * Mounted BEFORE x402 paymentMiddleware on /v1/*.
 * Logs paid endpoint outcomes asynchronously via safeWaitUntil() while protecting D1 write ceilings.
 */
export const telemetryMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  const endpoint = c.get("matched_endpoint") ?? getEndpointByStrictPath(c.req.path);
  const methodMatches =
    endpoint !== undefined &&
    (c.req.method === endpoint.method || (endpoint.method === "GET" && c.req.method === "HEAD"));
  if (!endpoint || !methodMatches) {
    await next();
    return;
  }
  c.set("matched_endpoint", endpoint);

  const startMs = Date.now();
  const transport = detectRequestTransport(c.req.raw);
  const hadPaymentHeader = hasPaymentSignatureHeader(c.req.raw.headers);

  await next();

  const latencyMs = Math.max(0, Date.now() - startMs);
  const res = c.res;
  const httpStatus = res.status;
  const paymentResponse = extractPaymentResponse(res.headers);
  const outcome = classifyOutcome(httpStatus, hadPaymentHeader, paymentResponse);
  const explicitError = c.get("upstream_error");

  // Skip D1 writes for unauthenticated/pre-verify rejections and burst/backoff caps so zero-spend probes cannot exhaust daily write quotas
  if (
    httpStatus === 405 ||
    explicitError === "PAYMENT_HEADER_TOO_LARGE" ||
    explicitError === "PAYER_CONCURRENCY_LIMIT" ||
    explicitError === "PAYER_UNSETTLED_BACKOFF" ||
    explicitError === "PRE_VERIFY_CONCURRENCY_LIMIT" ||
    (httpStatus === 400 && !c.get("payment_verified")) ||
    (!c.get("payment_verified") && explicitError === "CLIENT_DISCONNECTED") ||
    (httpStatus === 503 &&
      (explicitError === "SERVICE_PAUSED" || explicitError === "SERVICE_CONTROL_UNAVAILABLE"))
  ) {
    return;
  }

  // Keep SETTLED fiscal receipts 100% unthrottled while bounding all non-SETTLED D1 writes under one combined per-isolate budget
  if (outcome !== "SETTLED" && !allowNonSettledWrite(outcome, transport, httpStatus)) {
    return;
  }

  const extensionResponses = truncate(extractExtensionResponses(res.headers), 2048);

  // Only persist route-validated, PII-scrubbed query targets (never raw unpaid 402/400 query strings)
  const queryTarget = truncate(c.get("query_target"), 128);
  const cacheStatus = c.get("cache_status") ?? null;
  const upstreamSource = truncate(c.get("upstream_source"), 64);
  const paymentRequired =
    outcome === "VERIFY_FAILED" && !explicitError ? extractPaymentRequired(res.headers) : null;
  const upstreamError = extractTelemetryError(
    explicitError,
    outcome,
    paymentResponse,
    paymentRequired,
  );

  const priceUsd = outcome === "SETTLED" ? endpoint.priceUsd : 0;
  const payerAddress = paymentResponse?.payer ?? null;
  const payerCountry = outcome === "SETTLED" ? extractPayerCountry(c.req.raw) : null;
  const txHash = paymentResponse?.transaction ?? paymentResponse?.txHash ?? null;
  const network = paymentResponse?.network ?? c.env.X402_NETWORK ?? "unknown";

  const db = c.env.DB;
  if (!db) {
    return;
  }

  const writePromise = (async () => {
    try {
      await db
        .prepare(
          `INSERT INTO api_requests (
            id, created_at, endpoint, query_target, http_status, outcome,
            price_usd, network, payer_address, payer_country, tx_hash, cache_status,
            upstream_source, upstream_error, extension_responses, latency_ms, transport
          ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`,
        )
        .bind(
          generateRequestId(),
          new Date().toISOString(),
          endpoint.path,
          queryTarget,
          httpStatus,
          outcome,
          priceUsd,
          network,
          payerAddress,
          payerCountry,
          txHash,
          cacheStatus,
          upstreamSource,
          upstreamError,
          extensionResponses,
          latencyMs,
          transport,
        )
        .run();
    } catch (err) {
      // Never let D1 logging errors impact API responses, while surfacing sanitized diagnostics
      console.error(
        `D1 telemetry write failed (${outcome}, status=${httpStatus}):`,
        err instanceof Error ? err.message : "unknown D1 error",
      );
    }
  })();

  safeWaitUntil(c, writePromise);
};
