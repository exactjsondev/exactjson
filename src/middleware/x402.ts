import { AsyncLocalStorage } from "node:async_hooks";
import type {
  BeforeVerifyHook,
  FacilitatorClient,
  PaywallConfig,
  PaywallProvider,
  RoutesConfig,
  x402ResourceServer,
} from "@x402/core/server";
import type { Network, PaymentRequired, ResourceServerExtension } from "@x402/core/types";
import type { MiddlewareHandler } from "hono";
import {
  CATALOG,
  getEndpointByPath,
  getEndpointByStrictPath,
  SERVICE_NAME,
  toHttpInputSchema,
} from "../config/catalog";
import { decodeBase64Json, hasPaymentSignatureHeader } from "../lib/headers";
import {
  DEFAULT_UPSTREAM_HANDLER_BUDGET_MS,
  getRemainingUpstreamBudgetMs,
  raceWithCallerUpstreamBudget,
  runWithStandaloneUpstreamBudget,
  runWithUpstreamBudget,
} from "../lib/http";
import { applyHtmlSecurityHeaders, resolveBaseUrl } from "../lib/securityHeaders";
import { isClientDisconnected } from "../lib/transport";
import {
  type OperatorImprint,
  renderPaywallHtml,
  resolveOperatorImprint,
} from "../routes/landingHtml";
import type { AppBindings } from "../types";
import { validateEndpointQueryBeforeVerify } from "./preVerifyValidation";

type PaymentMiddlewareFactory = (
  routes: RoutesConfig,
  server: x402ResourceServer,
  paywallConfig?: PaywallConfig,
  paywall?: PaywallProvider,
  syncFacilitatorOnStart?: boolean,
) => MiddlewareHandler;

interface MemoizedX402Instance {
  network: Network;
  routes: RoutesConfig;
  paywallProvider: PaywallProvider;
  resourceServer: x402ResourceServer;
  middleware: MiddlewareHandler;
  unpaidFallbackMiddleware: MiddlewareHandler | null;
  unpaidFallbackPromise: Promise<MiddlewareHandler> | null;
  buildUnpaidFallbackMiddleware: () => Promise<MiddlewareHandler>;
  initialized: boolean;
  initPromise: Promise<void> | null;
  imprint: OperatorImprint;
}

const MAX_ISOLATE_INSTANCES = 4;
export const MAX_PAYMENT_HEADER_BYTES = 16_384;
export const FACILITATOR_TIMEOUT_MS = 12_000;
export const ROUTE_MAX_TIMEOUT_SECONDS = 300;
export const MIN_VALID_BEFORE_SLACK_SEC = 25;
export const MAX_IN_FLIGHT_PER_PAYER = 3;
export const MAX_PRE_VERIFY_IN_FLIGHT = 12;
export const UNSETTLED_ERROR_WINDOW_MS = 60_000;
export const MAX_UNSETTLED_ERRORS_PER_PAYER = 6;
export const UNSETTLED_BACKOFF_MS = 30_000;
const MAX_TRACKED_IN_FLIGHT_PAYERS = 1_024;
const MAX_TRACKED_UNSETTLED_PAYERS = 1_024;
const MIN_PRE_VERIFY_BUDGET_MS = 500;
const PRE_SETTLEMENT_DEADLINE_GRACE_MS = 500;
const EVM_NETWORK_RE = /^eip155:\d+$/;
const EVM_ADDRESS_RE = /^0x[0-9a-fA-F]{40}$/;
const ZERO_ADDRESS_RE = /^0x0{40}$/i;
const UINT_DECIMAL_RE = /^[0-9]{1,78}$/;
const BYTES32_HEX_RE = /^(?:0x)?[0-9a-fA-F]{64}$/;
const EVM_SIGNATURE_HEX_RE = /^0x[0-9a-fA-F]{130,4096}$/;
const UINT256_MAX = (1n << 256n) - 1n;

interface RequestVerifyContext {
  verifiedPayer: string | null;
  facilitatorErrorCode: string | null;
}

interface UnsettledPayerEntry {
  windowStartMs: number;
  count: number;
  blockedUntilMs: number;
}

const isolateInstances = new Map<string, MemoizedX402Instance>();
const isolateCreationPromises = new Map<string, Promise<MemoizedX402Instance>>();
const inFlightByPayer = new Map<string, number>();
const unsettledErrorsByPayer = new Map<string, UnsettledPayerEntry>();
const verifyContextStorage = new AsyncLocalStorage<RequestVerifyContext>();
let preVerifyInFlight = 0;

function isPlainRecord(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function isNonZeroEvmAddress(raw: unknown): raw is string {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return EVM_ADDRESS_RE.test(trimmed) && !ZERO_ADDRESS_RE.test(trimmed);
}

function parseUint256Decimal(raw: unknown): bigint | null {
  if (typeof raw !== "string") return null;
  const trimmed = raw.trim();
  if (!UINT_DECIMAL_RE.test(trimmed)) return null;
  const value = BigInt(trimmed);
  return value <= UINT256_MAX ? value : null;
}

function parseUnixSeconds(raw: unknown): bigint | null {
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return BigInt(raw);
  }
  if (typeof raw === "string") {
    return parseUint256Decimal(raw);
  }
  return null;
}

function isValidEvmSignature(raw: unknown): boolean {
  if (typeof raw !== "string") return false;
  const trimmed = raw.trim();
  return trimmed.length % 2 === 0 && EVM_SIGNATURE_HEX_RE.test(trimmed);
}

function abortBeforeVerify(reason: string, message: string) {
  return {
    abort: true as const,
    reason,
    message,
  };
}

/**
 * Fail-closed pre-verify structural and deadline guard.
 * Validates EIP-3009 and Permit2 payloads locally (checking Permit2 first and rejecting dual
 * payloads) before WebCrypto JWT signing or outbound facilitator `/verify` requests.
 */
export const enforceAuthorizationDeadlineSlack: BeforeVerifyHook = async ({
  paymentPayload,
  requirements,
}) => {
  const payload = paymentPayload?.payload;
  if (!isPlainRecord(payload)) {
    return abortBeforeVerify("invalid_payment_payload", "Payment payload must be a JSON object.");
  }

  const hasPermit2 = "permit2Authorization" in payload;
  const hasEip3009 = "authorization" in payload;
  if (hasPermit2 && hasEip3009) {
    return abortBeforeVerify(
      "ambiguous_payment_payload",
      "Payment payload must not contain both authorization and permit2Authorization.",
    );
  }
  if (!hasPermit2 && !hasEip3009) {
    return abortBeforeVerify(
      "invalid_payment_payload",
      "Payment payload must include a valid authorization or permit2Authorization object.",
    );
  }

  if (!isValidEvmSignature(payload.signature)) {
    return abortBeforeVerify(
      "invalid_payment_signature",
      "Payment payload signature must be a valid hex EVM signature (>= 65 bytes).",
    );
  }

  const reqPayTo =
    typeof requirements?.payTo === "string" && EVM_ADDRESS_RE.test(requirements.payTo.trim())
      ? requirements.payTo.trim().toLowerCase()
      : null;
  const reqAsset =
    typeof requirements?.asset === "string" && EVM_ADDRESS_RE.test(requirements.asset.trim())
      ? requirements.asset.trim().toLowerCase()
      : null;
  const reqAmount =
    typeof requirements?.amount === "string" ? parseUint256Decimal(requirements.amount) : null;

  const nowSec = BigInt(Math.floor(Date.now() / 1000));
  const minAllowedSec = nowSec + BigInt(MIN_VALID_BEFORE_SLACK_SEC);

  // Match @x402/evm's isPermit2Payload() precedence: inspect permit2Authorization before authorization
  if (hasPermit2) {
    const auth = payload.permit2Authorization;
    if (!isPlainRecord(auth) || !isPlainRecord(auth.permitted) || !isPlainRecord(auth.witness)) {
      return abortBeforeVerify(
        "invalid_payment_payload",
        "Permit2 authorization must include valid permitted and witness objects.",
      );
    }

    if (
      !isNonZeroEvmAddress(auth.from) ||
      !isNonZeroEvmAddress(auth.spender) ||
      !isNonZeroEvmAddress(auth.permitted.token) ||
      !isNonZeroEvmAddress(auth.witness.to)
    ) {
      return abortBeforeVerify(
        "invalid_payment_payload",
        "Permit2 authorization contains an invalid or zero EVM address.",
      );
    }

    if (reqPayTo !== null && auth.witness.to.trim().toLowerCase() !== reqPayTo) {
      return abortBeforeVerify(
        "recipient_mismatch",
        "Permit2 authorization recipient does not match required payTo address.",
      );
    }
    if (reqAsset !== null && auth.permitted.token.trim().toLowerCase() !== reqAsset) {
      return abortBeforeVerify(
        "asset_mismatch",
        "Permit2 authorization token does not match required settlement asset.",
      );
    }

    const permittedAmount = parseUint256Decimal(auth.permitted.amount);
    if (permittedAmount === null) {
      return abortBeforeVerify(
        "invalid_payment_payload",
        "Permit2 authorization permitted.amount must be a uint256 decimal string.",
      );
    }
    if (reqAmount !== null && permittedAmount !== reqAmount) {
      return abortBeforeVerify(
        "amount_mismatch",
        "Permit2 authorization amount does not match required payment amount.",
      );
    }

    if (parseUint256Decimal(auth.nonce) === null) {
      return abortBeforeVerify(
        "invalid_payment_payload",
        "Permit2 authorization nonce must be a uint256 decimal string.",
      );
    }

    const validAfterSec = parseUnixSeconds(auth.witness.validAfter);
    if (validAfterSec === null) {
      return abortBeforeVerify(
        "invalid_payment_payload",
        "Permit2 authorization witness.validAfter must be a valid unix timestamp.",
      );
    }
    if (validAfterSec > nowSec) {
      return abortBeforeVerify(
        "authorization_not_yet_valid",
        "Payment authorization validAfter cannot be in the future.",
      );
    }

    const deadlineSec = parseUnixSeconds(auth.deadline);
    if (deadlineSec === null || deadlineSec < minAllowedSec) {
      return abortBeforeVerify(
        "authorization_deadline_too_short",
        `Payment authorization deadline must allow at least ${MIN_VALID_BEFORE_SLACK_SEC} seconds before expiration.`,
      );
    }
    return undefined;
  }

  const auth = payload.authorization;
  if (!isPlainRecord(auth)) {
    return abortBeforeVerify(
      "invalid_payment_payload",
      "EIP-3009 authorization must be a JSON object.",
    );
  }
  if (!isNonZeroEvmAddress(auth.from) || !isNonZeroEvmAddress(auth.to)) {
    return abortBeforeVerify(
      "invalid_payment_payload",
      "EIP-3009 authorization contains an invalid or zero EVM address.",
    );
  }
  if (reqPayTo !== null && auth.to.trim().toLowerCase() !== reqPayTo) {
    return abortBeforeVerify(
      "recipient_mismatch",
      "EIP-3009 authorization recipient does not match required payTo address.",
    );
  }

  const authValue = parseUint256Decimal(auth.value);
  if (authValue === null) {
    return abortBeforeVerify(
      "invalid_payment_payload",
      "EIP-3009 authorization value must be a uint256 decimal string.",
    );
  }
  if (reqAmount !== null && authValue !== reqAmount) {
    return abortBeforeVerify(
      "amount_mismatch",
      "EIP-3009 authorization value does not match required payment amount.",
    );
  }

  if (typeof auth.nonce !== "string" || !BYTES32_HEX_RE.test(auth.nonce.trim())) {
    return abortBeforeVerify(
      "invalid_payment_payload",
      "EIP-3009 authorization nonce must be a 32-byte hex string.",
    );
  }

  if (auth.validAfter !== undefined) {
    const validAfterSec = parseUnixSeconds(auth.validAfter);
    if (validAfterSec === null) {
      return abortBeforeVerify(
        "invalid_payment_payload",
        "EIP-3009 authorization validAfter must be a valid unix timestamp.",
      );
    }
    if (validAfterSec > nowSec) {
      return abortBeforeVerify(
        "authorization_not_yet_valid",
        "Payment authorization validAfter cannot be in the future.",
      );
    }
  } else {
    return abortBeforeVerify(
      "invalid_payment_payload",
      "EIP-3009 authorization validAfter is required.",
    );
  }

  const deadlineSec = parseUnixSeconds(auth.validBefore);
  if (deadlineSec === null || deadlineSec < minAllowedSec) {
    return abortBeforeVerify(
      "authorization_deadline_too_short",
      `Payment authorization validBefore must allow at least ${MIN_VALID_BEFORE_SLACK_SEC} seconds before expiration.`,
    );
  }
  return undefined;
};

export function extractPayerAddressFromHeaders(headers: Headers): string | null {
  const raw = headers.get("PAYMENT-SIGNATURE")?.trim() || headers.get("X-PAYMENT")?.trim();
  if (!raw) return null;
  const decoded = decodeBase64Json<Record<string, unknown>>(raw);
  if (!decoded || !isPlainRecord(decoded.payload)) {
    return null;
  }
  const inner = decoded.payload;
  const hasPermit2 = "permit2Authorization" in inner;
  const hasEip3009 = "authorization" in inner;
  if (hasPermit2 && hasEip3009) {
    return null;
  }
  let rawFrom: unknown;
  if (hasPermit2 && isPlainRecord(inner.permit2Authorization)) {
    rawFrom = inner.permit2Authorization.from;
  } else if (hasEip3009 && isPlainRecord(inner.authorization)) {
    rawFrom = inner.authorization.from;
  }
  if (typeof rawFrom !== "string") {
    return null;
  }
  const trimmed = rawFrom.trim();
  return EVM_ADDRESS_RE.test(trimmed) ? trimmed.toLowerCase() : null;
}

function pruneUnsettledPayerMap(nowMs: number): void {
  for (const [payer, entry] of unsettledErrorsByPayer.entries()) {
    if (entry.blockedUntilMs <= nowMs && nowMs - entry.windowStartMs >= UNSETTLED_ERROR_WINDOW_MS) {
      unsettledErrorsByPayer.delete(payer);
    }
  }
  while (unsettledErrorsByPayer.size >= MAX_TRACKED_UNSETTLED_PAYERS) {
    const oldest = unsettledErrorsByPayer.keys().next().value;
    if (oldest === undefined) break;
    unsettledErrorsByPayer.delete(oldest);
  }
}

function getUnsettledBackoffRemainingSec(
  payerAddress: string,
  nowMs: number = Date.now(),
): number | null {
  const entry = unsettledErrorsByPayer.get(payerAddress);
  if (!entry) return null;
  if (entry.blockedUntilMs > nowMs) {
    return Math.max(1, Math.ceil((entry.blockedUntilMs - nowMs) / 1000));
  }
  if (nowMs - entry.windowStartMs >= UNSETTLED_ERROR_WINDOW_MS) {
    unsettledErrorsByPayer.delete(payerAddress);
  }
  return null;
}

function recordVerifiedPayerUnsettledError(payerAddress: string, nowMs: number = Date.now()): void {
  const existing = unsettledErrorsByPayer.get(payerAddress);
  if (!existing || nowMs - existing.windowStartMs >= UNSETTLED_ERROR_WINDOW_MS) {
    if (!existing && unsettledErrorsByPayer.size >= MAX_TRACKED_UNSETTLED_PAYERS) {
      pruneUnsettledPayerMap(nowMs);
    }
    unsettledErrorsByPayer.set(payerAddress, {
      windowStartMs: nowMs,
      count: 1,
      blockedUntilMs: 0,
    });
    return;
  }
  const nextCount = existing.count + 1;
  const blockedUntilMs =
    nextCount >= MAX_UNSETTLED_ERRORS_PER_PAYER
      ? Math.max(existing.blockedUntilMs, nowMs + UNSETTLED_BACKOFF_MS)
      : existing.blockedUntilMs;
  unsettledErrorsByPayer.set(payerAddress, {
    windowStartMs: existing.windowStartMs,
    count: nextCount,
    blockedUntilMs,
  });
}

function tryAcquireInFlightPayerSlot(payerAddress: string): "acquired" | "untracked" | "rejected" {
  const active = inFlightByPayer.get(payerAddress) ?? 0;
  if (active >= MAX_IN_FLIGHT_PER_PAYER) {
    return "rejected";
  }
  if (active === 0 && inFlightByPayer.size >= MAX_TRACKED_IN_FLIGHT_PAYERS) {
    // Table-full safety valve: skip burst tracking rather than locking new honest wallets out with 429
    return "untracked";
  }
  inFlightByPayer.set(payerAddress, active + 1);
  return "acquired";
}

function releaseInFlightPayerSlot(payerAddress: string): void {
  const active = inFlightByPayer.get(payerAddress);
  if (active === undefined || active <= 1) {
    inFlightByPayer.delete(payerAddress);
  } else {
    inFlightByPayer.set(payerAddress, active - 1);
  }
}

export function getInFlightPayerCount(payerAddress: string): number {
  return inFlightByPayer.get(payerAddress.trim().toLowerCase()) ?? 0;
}

export function getPreVerifyInFlightCount(): number {
  return preVerifyInFlight;
}

async function buildX402Instance(
  network: Network,
  payTo: string,
  baseUrl: string,
  cdpApiKeyId: string | undefined,
  cdpApiKeySecret: string | undefined,
  initialImprint: OperatorImprint,
): Promise<MemoizedX402Instance> {
  // Dynamic imports keep free/discovery/MCP routes near 0ms cold-start CPU
  const [
    { paymentMiddleware },
    { x402ResourceServer },
    { declareDiscoveryExtension, bazaarResourceServerExtension },
    {
      CachedCdpFacilitatorClient,
      classifyFacilitatorOperationError,
      ExactBaseUsdcServerScheme,
    },
  ] = await Promise.all([
    import("@x402/hono"),
    import("@x402/core/server"),
    import("@x402/extensions/bazaar"),
    import("../lib/x402ServerPrimitives"),
  ]);

  const facilitatorClient = new CachedCdpFacilitatorClient({
    network,
    timeoutMs: FACILITATOR_TIMEOUT_MS,
    apiKeyId: cdpApiKeyId,
    apiKeySecret: cdpApiKeySecret,
  });

  const resourceServer = new x402ResourceServer(facilitatorClient)
    .register(network, new ExactBaseUsdcServerScheme())
    .registerExtension(bazaarResourceServerExtension)
    .onBeforeVerify(enforceAuthorizationDeadlineSlack)
    .onAfterVerify(async ({ result }) => {
      const verifyCtx = verifyContextStorage.getStore();
      if (verifyCtx && result.isValid && typeof result.payer === "string") {
        const trimmed = result.payer.trim();
        if (EVM_ADDRESS_RE.test(trimmed)) {
          verifyCtx.verifiedPayer = trimmed.toLowerCase();
        }
      }
    })
    .onVerifyFailure(async ({ error }) => {
      const verifyCtx = verifyContextStorage.getStore();
      if (verifyCtx && !verifyCtx.facilitatorErrorCode) {
        verifyCtx.facilitatorErrorCode = classifyFacilitatorOperationError("verify", error);
      }
    })
    .onSettleFailure(async ({ error }) => {
      const verifyCtx = verifyContextStorage.getStore();
      if (verifyCtx && !verifyCtx.facilitatorErrorCode) {
        verifyCtx.facilitatorErrorCode = classifyFacilitatorOperationError("settle", error);
      }
    });

  const iconUrl = `${baseUrl}/apple-touch-icon.png`;
  const routes: RoutesConfig = {};
  for (const entry of CATALOG) {
    routes[entry.routeKey] = {
      accepts: {
        scheme: "exact",
        price: entry.priceFormatted,
        network,
        payTo,
        maxTimeoutSeconds: ROUTE_MAX_TIMEOUT_SECONDS,
      },
      description: entry.description,
      mimeType: "application/json",
      serviceName: SERVICE_NAME,
      iconUrl,
      tags: [...entry.tags],
      unpaidResponseBody: () => ({
        contentType: "application/json",
        body: {
          error: "Payment required",
          protocol: "x402-v2",
          endpoint: entry.path,
          price_usd: entry.priceAmount,
          network,
          asset: "USDC",
          pay_to: payTo,
          pay_only_on_success: true,
          how_to_pay:
            "Inspect the base64 PAYMENT-REQUIRED header (curl -i) and retry with PAYMENT-SIGNATURE via @x402/fetch, run `npx agentcash@latest fetch`, or connect via MCP: `npx -y exactjson-mcp`.",
          docs: `${baseUrl}/setup`,
          openapi: `${baseUrl}/openapi.json`,
          sample_preview: `${baseUrl}/samples/${entry.id}.json`,
          terms_of_service: `${baseUrl}/terms`,
        },
      }),
      extensions: {
        ...declareDiscoveryExtension({
          input: entry.exampleQueryParams,
          inputSchema: toHttpInputSchema(entry.inputSchema),
          output: {
            example: entry.outputExample,
            schema: entry.outputSchema,
          },
        }),
      },
    };
  }

  const imprintRef = { current: initialImprint };

  const paywallProvider: PaywallProvider = {
    generateHtml(paymentRequired: PaymentRequired): string {
      const rawRequestedUrl = paymentRequired.resource?.url || baseUrl;
      let pathname = "/";
      let canonicalRequestedUrl = baseUrl;
      try {
        const parsed = new URL(rawRequestedUrl, baseUrl);
        pathname = parsed.pathname;
        canonicalRequestedUrl = `${baseUrl}${parsed.pathname}${parsed.search}`;
      } catch {
        pathname = "/";
        canonicalRequestedUrl = baseUrl;
      }
      const matched = getEndpointByPath(pathname) ?? CATALOG[0]!;
      return renderPaywallHtml(
        matched,
        baseUrl,
        network,
        canonicalRequestedUrl,
        imprintRef.current,
      );
    },
  };

  const paymentMiddlewareFn = paymentMiddleware as PaymentMiddlewareFactory;

  // Explicitly pass syncFacilitatorOnStart = false (5th arg) and manage initialize() safely below
  const middleware = paymentMiddlewareFn(routes, resourceServer, undefined, paywallProvider, false);

  const buildUnpaidFallbackMiddleware = async (): Promise<MiddlewareHandler> => {
    const staticFacilitator: FacilitatorClient = {
      verify: async () => ({ isValid: false, invalidReason: "facilitator_unavailable" }),
      settle: async () => ({
        success: false,
        errorReason: "facilitator_unavailable",
        transaction: "",
        network,
      }),
      getSupported: async () => ({
        kinds: [{ x402Version: 2, scheme: "exact", network }],
        extensions: ["bazaar"],
        signers: {},
      }),
    };
    const fallbackServer = new x402ResourceServer(staticFacilitator)
      .register(network, new ExactBaseUsdcServerScheme())
      .registerExtension(bazaarResourceServerExtension as ResourceServerExtension);
    await fallbackServer.initialize();
    return paymentMiddlewareFn(routes, fallbackServer, undefined, paywallProvider, false);
  };

  return {
    network,
    routes,
    paywallProvider,
    resourceServer,
    middleware,
    unpaidFallbackMiddleware: null,
    unpaidFallbackPromise: null,
    buildUnpaidFallbackMiddleware,
    initialized: false,
    initPromise: null,
    get imprint() {
      return imprintRef.current;
    },
    set imprint(nextImprint: OperatorImprint) {
      imprintRef.current = nextImprint;
    },
  };
}

async function getOrCreateInstance(
  network: Network,
  payTo: string,
  baseUrl: string,
  cdpApiKeyId: string | undefined,
  cdpApiKeySecret: string | undefined,
  imprint: OperatorImprint,
): Promise<MemoizedX402Instance> {
  const cacheKey = `${network}:${payTo}:${baseUrl}:${cdpApiKeyId?.trim() ?? ""}`;
  const existing = isolateInstances.get(cacheKey);
  if (existing) {
    existing.imprint = imprint;
    return existing;
  }

  let creating = isolateCreationPromises.get(cacheKey);
  if (!creating) {
    creating = buildX402Instance(network, payTo, baseUrl, cdpApiKeyId, cdpApiKeySecret, imprint)
      .then((instance) => {
        while (isolateInstances.size >= MAX_ISOLATE_INSTANCES) {
          const oldestKey = isolateInstances.keys().next().value;
          if (oldestKey === undefined) break;
          isolateInstances.delete(oldestKey);
        }
        isolateInstances.set(cacheKey, instance);
        isolateCreationPromises.delete(cacheKey);
        return instance;
      })
      .catch((err) => {
        isolateCreationPromises.delete(cacheKey);
        throw err;
      });
    isolateCreationPromises.set(cacheKey, creating);
  }

  return creating;
}

const FACILITATOR_RETRY_DELAY_MS = 150;

export function classifyFacilitatorInitError(err: unknown): string {
  const seen = new Set<unknown>();
  const messages: string[] = [];
  const names: string[] = [];
  const statuses: number[] = [];

  let current: unknown = err;
  for (let depth = 0; depth < 4 && current !== null && current !== undefined; depth++) {
    if (seen.has(current)) break;
    seen.add(current);

    if (current instanceof Error) {
      names.push(current.name);
      messages.push(current.message);
    } else if (typeof current === "string") {
      messages.push(current);
    }

    if (typeof current === "object") {
      const obj = current as { status?: unknown; statusCode?: unknown; cause?: unknown };
      if (typeof obj.status === "number") statuses.push(obj.status);
      if (typeof obj.statusCode === "number") statuses.push(obj.statusCode);
      current = obj.cause;
    } else {
      break;
    }
  }

  const combinedMsg = messages.join(" ");
  if (
    names.includes("AbortError") ||
    names.includes("TimeoutError") ||
    names.includes("FacilitatorTimeoutError") ||
    /timeout|timed out|abort/i.test(combinedMsg)
  ) {
    return "FACILITATOR_INIT_TIMEOUT";
  }
  if (statuses.includes(401) || /\b401\b|unauthorized/i.test(combinedMsg)) {
    return "FACILITATOR_INIT_401";
  }
  if (statuses.includes(403) || /\b403\b|forbidden/i.test(combinedMsg)) {
    return "FACILITATOR_INIT_403";
  }
  if (statuses.includes(429) || /\b429\b|rate limit|too many requests/i.test(combinedMsg)) {
    return "FACILITATOR_INIT_429";
  }
  if (statuses.some((s) => s >= 500 && s <= 599) || /\b5\d{2}\b/.test(combinedMsg)) {
    return "FACILITATOR_INIT_5XX";
  }
  return "FACILITATOR_INIT_ERROR";
}

export async function initializeWithRetry(
  resourceServer: Pick<x402ResourceServer, "initialize">,
  retryDelayMs: number = FACILITATOR_RETRY_DELAY_MS,
): Promise<void> {
  try {
    await resourceServer.initialize();
  } catch (firstErr) {
    const kind = classifyFacilitatorInitError(firstErr);
    // Skip retry on invalid credentials (401), timeouts, and 429s (HTTPFacilitatorClient already retries 429 3x)
    if (
      kind === "FACILITATOR_INIT_401" ||
      kind === "FACILITATOR_INIT_429" ||
      kind === "FACILITATOR_INIT_TIMEOUT"
    ) {
      throw firstErr;
    }
    if (retryDelayMs > 0) {
      await new Promise((resolve) => setTimeout(resolve, retryDelayMs));
    }
    await resourceServer.initialize();
  }
}

async function ensureInitialized(instance: MemoizedX402Instance): Promise<void> {
  if (instance.initialized) {
    return;
  }
  if (!instance.initPromise) {
    instance.initPromise = runWithStandaloneUpstreamBudget(FACILITATOR_TIMEOUT_MS * 2, () =>
      initializeWithRetry(instance.resourceServer),
    )
      .then(() => {
        instance.initialized = true;
      })
      .catch((err) => {
        // Reset in-flight promise on rejection so transient network failures never poison the isolate
        instance.initPromise = null;
        throw err;
      });
  }
  await raceWithCallerUpstreamBudget(instance.initPromise);
}

async function getUnpaidFallbackMiddleware(
  instance: MemoizedX402Instance,
): Promise<MiddlewareHandler> {
  if (instance.unpaidFallbackMiddleware) {
    return instance.unpaidFallbackMiddleware;
  }
  if (!instance.unpaidFallbackPromise) {
    instance.unpaidFallbackPromise = instance
      .buildUnpaidFallbackMiddleware()
      .then((mw) => {
        instance.unpaidFallbackMiddleware = mw;
        return mw;
      })
      .catch((err) => {
        instance.unpaidFallbackPromise = null;
        throw err;
      });
  }
  return instance.unpaidFallbackPromise;
}

export async function resetX402IsolateState(): Promise<void> {
  isolateInstances.clear();
  isolateCreationPromises.clear();
  inFlightByPayer.clear();
  unsettledErrorsByPayer.clear();
  preVerifyInFlight = 0;
  const { clearX402FacilitatorCache } = await import("../lib/x402ServerPrimitives");
  clearX402FacilitatorCache();
}

function finalizePaywallHeaders(targetRes: Response, baseUrl: string): void {
  const contentType = targetRes.headers.get("content-type") || "";
  targetRes.headers.set("Cache-Control", "no-store");
  if (targetRes.status === 402) {
    targetRes.headers.set("Vary", "Accept");
    targetRes.headers.set("Link", `<${baseUrl}/terms>; rel="terms-of-service"`);
    if (contentType.includes("text/html")) {
      applyHtmlSecurityHeaders(targetRes.headers);
    }
  }
}

/**
 * Lazy per-isolate x402 V2 paywall middleware mounted strictly on /v1/*.
 */
export const x402PaywallMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  // Never import @x402/* or contact facilitator for unmatched /v1/* paths or unsupported methods
  const endpoint = c.get("matched_endpoint") ?? getEndpointByStrictPath(c.req.path);
  const methodMatches =
    endpoint !== undefined &&
    (c.req.method === endpoint.method || (endpoint.method === "GET" && c.req.method === "HEAD"));
  if (!endpoint || !methodMatches) {
    return next();
  }

  const hasPaymentHeader = hasPaymentSignatureHeader(c.req.raw.headers);

  // Unpaid HEAD is permitted for 402 header discovery, but signed HEAD must never settle payment for an empty body
  if (c.req.method === "HEAD" && hasPaymentHeader) {
    c.set("cache_status", "NONE");
    c.set("upstream_error", "HEAD_PAYMENT_NOT_ALLOWED");
    c.header("Allow", "GET, HEAD, OPTIONS");
    return c.json(
      {
        error: "HEAD_PAYMENT_NOT_ALLOWED",
        message:
          "Signed x402 payment requires HTTP GET so the paid JSON body is delivered; unpaid HEAD is for 402 header discovery only. Payment was not settled.",
      },
      405,
    );
  }

  // Reject oversized payment headers before loading x402 parsers or touching the facilitator
  const rawPaymentSig = c.req.raw.headers.get("PAYMENT-SIGNATURE");
  const rawLegacyPayment = c.req.raw.headers.get("X-PAYMENT");
  if (
    (rawPaymentSig !== null && rawPaymentSig.length > MAX_PAYMENT_HEADER_BYTES) ||
    (rawLegacyPayment !== null && rawLegacyPayment.length > MAX_PAYMENT_HEADER_BYTES)
  ) {
    c.set("cache_status", "NONE");
    c.set("upstream_error", "PAYMENT_HEADER_TOO_LARGE");
    return c.json(
      {
        error: "INVALID_PAYMENT_HEADER",
        message: `Payment header exceeds maximum allowed size of ${MAX_PAYMENT_HEADER_BYTES} bytes. Payment was not settled.`,
      },
      400,
    );
  }

  const networkRaw = c.env.X402_NETWORK?.trim();
  const payTo = c.env.X402_PAY_TO?.trim();

  if (
    !networkRaw ||
    !EVM_NETWORK_RE.test(networkRaw) ||
    !payTo ||
    !EVM_ADDRESS_RE.test(payTo) ||
    /^0x0{40}$/i.test(payTo)
  ) {
    c.set("upstream_error", "X402_MISCONFIGURED");
    return c.json(
      {
        error: "SERVER_MISCONFIGURED",
        message:
          "X402_NETWORK (eip155:<chainId>) and a non-zero EVM X402_PAY_TO address must be configured.",
      },
      500,
    );
  }
  const network = networkRaw as Network;

  const baseUrl = resolveBaseUrl(c);
  const imprint = resolveOperatorImprint(c.env);

  if (isClientDisconnected(c.req.raw)) {
    c.set("cache_status", "NONE");
    c.set("upstream_error", "CLIENT_DISCONNECTED");
    return c.json(
      {
        error: "CLIENT_DISCONNECTED",
        message: "Client disconnected before request verification. Payment was not settled.",
      },
      408,
    );
  }

  // Unpaid 402 discovery/uptime probes never validate query inputs or contact CDP /supported
  if (!hasPaymentHeader) {
    try {
      const unpaidInstance = await getOrCreateInstance(
        network,
        payTo,
        baseUrl,
        c.env.CDP_API_KEY_ID,
        c.env.CDP_API_KEY_SECRET,
        imprint,
      );
      unpaidInstance.imprint = imprint;
      const unpaidMiddleware = await getUnpaidFallbackMiddleware(unpaidInstance);
      const unpaidRes = await unpaidMiddleware(c, async () => {
        throw new Error("Unpaid challenge middleware must never invoke paid route handler");
      });
      const targetRes = unpaidRes instanceof Response ? unpaidRes : c.res;
      finalizePaywallHeaders(targetRes, baseUrl);
      return unpaidRes;
    } catch (err) {
      const detail = err instanceof Error ? err.message : "Facilitator initialization failed";
      console.error("x402 facilitator error:", detail);
      c.set("upstream_error", classifyFacilitatorInitError(err));
      return c.json(
        {
          error: "FACILITATOR_UNAVAILABLE",
          message: "x402 facilitator temporarily unavailable. No payment was charged.",
        },
        502,
      );
    }
  }

  // Reject invalid query parameters on signed requests locally before calling CDP /supported or /verify
  const preVerifyQueryError = validateEndpointQueryBeforeVerify(endpoint.id, (key) =>
    c.req.query(key),
  );
  if (preVerifyQueryError !== null) {
    c.set("cache_status", "NONE");
    c.set("upstream_error", preVerifyQueryError.error);
    c.header("Cache-Control", "no-store");
    return c.json(preVerifyQueryError, 400);
  }

  // Enforce unsettled-error cooldown before /verify for wallets that already tripped verified 400/404 limits
  const headerPayer = extractPayerAddressFromHeaders(c.req.raw.headers);
  if (headerPayer !== null) {
    const retryAfterSec = getUnsettledBackoffRemainingSec(headerPayer);
    if (retryAfterSec !== null) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "PAYER_UNSETTLED_BACKOFF");
      c.header("Cache-Control", "no-store");
      c.header("Retry-After", String(retryAfterSec));
      return c.json(
        {
          error: "PAYER_UNSETTLED_BACKOFF",
          message:
            "Too many recent unsettled client errors from this wallet; retry after cooldown. Payment was not settled.",
        },
        429,
      );
    }
  }

  // Bound unauthenticated /verify fan-out per isolate
  if (preVerifyInFlight >= MAX_PRE_VERIFY_IN_FLIGHT) {
    c.set("cache_status", "NONE");
    c.set("upstream_error", "PRE_VERIFY_CONCURRENCY_LIMIT");
    c.header("Cache-Control", "no-store");
    c.header("Retry-After", "1");
    return c.json(
      {
        error: "FACILITATOR_BUSY",
        message:
          "Payment verification capacity temporarily saturated; retry shortly. Payment was not settled.",
      },
      429,
    );
  }

  preVerifyInFlight += 1;
  let preVerifySlotHeld = true;
  const releasePreVerifySlot = () => {
    if (preVerifySlotHeld) {
      preVerifySlotHeld = false;
      preVerifyInFlight = Math.max(0, preVerifyInFlight - 1);
    }
  };

  let trackedVerifiedPayer: string | null = null;

  try {
    let instance: MemoizedX402Instance;
    let activeMiddleware: MiddlewareHandler;
    try {
      instance = await getOrCreateInstance(
        network,
        payTo,
        baseUrl,
        c.env.CDP_API_KEY_ID,
        c.env.CDP_API_KEY_SECRET,
        imprint,
      );
      instance.imprint = imprint;
      await ensureInitialized(instance);
      activeMiddleware = instance.middleware;
    } catch (err) {
      const detail = err instanceof Error ? err.message : "Facilitator initialization failed";
      console.error("x402 facilitator error:", detail);
      c.set("upstream_error", classifyFacilitatorInitError(err));
      return c.json(
        {
          error: "FACILITATOR_UNAVAILABLE",
          message: "x402 facilitator temporarily unavailable. No payment was charged.",
        },
        502,
      );
    }

    if (isClientDisconnected(c.req.raw)) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "CLIENT_DISCONNECTED");
      return c.json(
        {
          error: "CLIENT_DISCONNECTED",
          message: "Client disconnected before request verification. Payment was not settled.",
        },
        408,
      );
    }

    const preVerifyRemainingMs = getRemainingUpstreamBudgetMs();
    if (preVerifyRemainingMs !== null && preVerifyRemainingMs < MIN_PRE_VERIFY_BUDGET_MS) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "UPSTREAM_BUDGET_TIMEOUT");
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: "UPSTREAM_BUDGET_TIMEOUT",
          message:
            "Request exceeded pre-settlement deadline before payment verification. Payment was not settled.",
        },
        502,
      );
    }

    const verifyCtx: RequestVerifyContext = {
      verifiedPayer: null,
      facilitatorErrorCode: null,
    };

    const response = await verifyContextStorage.run(verifyCtx, () =>
      activeMiddleware(c, async () => {
        releasePreVerifySlot();
        c.set("payment_verified", true);

        const verifiedPayer = verifyCtx.verifiedPayer;
        if (verifiedPayer !== null) {
          const retryAfterSec = getUnsettledBackoffRemainingSec(verifiedPayer);
          if (retryAfterSec !== null) {
            c.set("cache_status", "NONE");
            c.set("upstream_error", "PAYER_UNSETTLED_BACKOFF");
            c.header("Retry-After", String(retryAfterSec));
            c.res = c.json(
              {
                error: "PAYER_UNSETTLED_BACKOFF",
                message:
                  "Too many recent unsettled client errors from this wallet; retry after cooldown. Payment was not settled.",
              },
              429,
            );
            return;
          }

          // Acquire concurrency slot strictly against the facilitator-verified payer
          const slot = tryAcquireInFlightPayerSlot(verifiedPayer);
          if (slot === "rejected") {
            c.set("cache_status", "NONE");
            c.set("upstream_error", "PAYER_CONCURRENCY_LIMIT");
            c.header("Retry-After", "2");
            c.res = c.json(
              {
                error: "PAYER_CONCURRENCY_LIMIT_EXCEEDED",
                message:
                  "Too many concurrent paid requests from this wallet; retry shortly. Payment was not settled.",
              },
              429,
            );
            return;
          }
          if (slot === "acquired") {
            trackedVerifiedPayer = verifiedPayer;
          }
        }

        if (isClientDisconnected(c.req.raw)) {
          c.set("cache_status", "NONE");
          c.set("upstream_error", "CLIENT_DISCONNECTED");
          c.res = c.json(
            {
              error: "CLIENT_DISCONNECTED",
              message: "Client disconnected before paid route execution. Payment was not settled.",
            },
            408,
          );
          return;
        }

        const preHandlerRemainingMs = getRemainingUpstreamBudgetMs();
        if (preHandlerRemainingMs !== null && preHandlerRemainingMs <= 0) {
          c.set("cache_status", "NONE");
          c.set("upstream_error", "UPSTREAM_BUDGET_TIMEOUT");
          c.res = c.json(
            {
              error: "UPSTREAM_UNAVAILABLE",
              upstream_error: "UPSTREAM_BUDGET_TIMEOUT",
              message:
                "Request exceeded pre-settlement deadline before route execution. Payment was not settled.",
            },
            502,
          );
          return;
        }

        await runWithUpstreamBudget(DEFAULT_UPSTREAM_HANDLER_BUDGET_MS, () => next());

        if (verifiedPayer !== null && (c.res.status === 400 || c.res.status === 404)) {
          recordVerifiedPayerUnsettledError(verifiedPayer);
        }

        if (c.res.status < 400 && isClientDisconnected(c.req.raw)) {
          c.set("cache_status", "NONE");
          c.set("upstream_error", "CLIENT_DISCONNECTED");
          c.res = c.json(
            {
              error: "CLIENT_DISCONNECTED",
              message: "Client disconnected before paid response delivery. Payment was not settled.",
            },
            408,
          );
          return;
        }

        const postHandlerRemainingMs = getRemainingUpstreamBudgetMs();
        if (
          c.res.status < 400 &&
          postHandlerRemainingMs !== null &&
          postHandlerRemainingMs < -PRE_SETTLEMENT_DEADLINE_GRACE_MS
        ) {
          c.set("cache_status", "NONE");
          c.set("upstream_error", "UPSTREAM_BUDGET_TIMEOUT");
          c.res = c.json(
            {
              error: "UPSTREAM_UNAVAILABLE",
              upstream_error: "UPSTREAM_BUDGET_TIMEOUT",
              message:
                "Request exceeded pre-settlement deadline before paid response delivery. Payment was not settled.",
            },
            502,
          );
        }
      }),
    );

    releasePreVerifySlot();
    const targetRes = response instanceof Response ? response : c.res;
    if (targetRes.status === 502 && !c.get("upstream_error")) {
      const errCode = verifyCtx.facilitatorErrorCode ?? "FACILITATOR_UNAVAILABLE";
      c.set("cache_status", "NONE");
      c.set("upstream_error", errCode);
      const normalized = c.json(
        {
          error: "FACILITATOR_UNAVAILABLE",
          message: "x402 facilitator temporarily unavailable. No payment was charged.",
        },
        502,
      );
      finalizePaywallHeaders(normalized, baseUrl);
      c.res = normalized;
      return normalized;
    }

    finalizePaywallHeaders(targetRes, baseUrl);
    return response;
  } finally {
    releasePreVerifySlot();
    if (trackedVerifiedPayer !== null) {
      releaseInFlightPayerSlot(trackedVerifiedPayer);
    }
  }
};
