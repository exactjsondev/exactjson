import type { PaywallProvider, RoutesConfig, x402ResourceServer } from "@x402/core/server";
import type { Network, PaymentRequired } from "@x402/core/types";
import type { MiddlewareHandler } from "hono";
import { CATALOG, getEndpointByPath, SERVICE_NAME, toHttpInputSchema } from "../config/catalog";
import { hasPaymentSignatureHeader } from "../lib/headers";
import {
  DEFAULT_UPSTREAM_HANDLER_BUDGET_MS,
  getRemainingUpstreamBudgetMs,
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

interface MemoizedX402Instance {
  resourceServer: x402ResourceServer;
  middleware: MiddlewareHandler;
  initialized: boolean;
  initPromise: Promise<void> | null;
  imprint: OperatorImprint;
}

const MAX_ISOLATE_INSTANCES = 4;
export const MAX_PAYMENT_HEADER_BYTES = 16_384;
export const FACILITATOR_TIMEOUT_MS = 12_000;
const MIN_PRE_VERIFY_BUDGET_MS = 500;
const PRE_SETTLEMENT_DEADLINE_GRACE_MS = 500;
const EVM_NETWORK_RE = /^eip155:\d+$/;
const isolateInstances = new Map<string, MemoizedX402Instance>();
const isolateCreationPromises = new Map<string, Promise<MemoizedX402Instance>>();

async function buildX402Instance(
  network: Network,
  payTo: string,
  baseUrl: string,
  cdpApiKeyId: string | undefined,
  cdpApiKeySecret: string | undefined,
  initialImprint: OperatorImprint,
): Promise<MemoizedX402Instance> {
  // Dynamic imports keep free/discovery/dashboard routes near 0ms cold-start CPU
  const [
    { paymentMiddleware },
    { HTTPFacilitatorClient, x402ResourceServer },
    { ExactEvmScheme },
    { declareDiscoveryExtension, bazaarResourceServerExtension },
    { createFacilitatorConfig },
  ] = await Promise.all([
    import("@x402/hono"),
    import("@x402/core/server"),
    import("@x402/evm/exact/server"),
    import("@x402/extensions/bazaar"),
    import("@coinbase/x402"),
  ]);

  const facilitatorConfig = createFacilitatorConfig(cdpApiKeyId, cdpApiKeySecret);
  const facilitatorClient = new HTTPFacilitatorClient({
    ...facilitatorConfig,
    timeoutMs: FACILITATOR_TIMEOUT_MS,
  });

  const resourceServer = new x402ResourceServer(facilitatorClient)
    .register(network, new ExactEvmScheme())
    .registerExtension(bazaarResourceServerExtension);

  const routes: RoutesConfig = {};
  for (const entry of CATALOG) {
    routes[entry.routeKey] = {
      accepts: {
        scheme: "exact",
        price: entry.priceFormatted,
        network,
        payTo,
      },
      description: entry.description,
      mimeType: "application/json",
      serviceName: SERVICE_NAME,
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
          pay_only_on_success: true,
          how_to_pay:
            "Inspect the base64 PAYMENT-REQUIRED header (curl -i) and retry with PAYMENT-SIGNATURE via @x402/fetch, or connect via MCP: npx -y exactjson-mcp",
          docs: `${baseUrl}/#quickstart`,
          openapi: `${baseUrl}/openapi.json`,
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
      return renderPaywallHtml(matched, baseUrl, network, canonicalRequestedUrl, imprintRef.current);
    },
  };

  // Explicitly pass syncFacilitatorOnStart = false (5th arg) and manage initialize() safely below
  const middleware = paymentMiddleware(routes, resourceServer, undefined, paywallProvider, false);

  return {
    resourceServer,
    middleware,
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
  const cacheKey = `${network}:${payTo}:${baseUrl}`;
  const existing = isolateInstances.get(cacheKey);
  if (existing) {
    existing.imprint = imprint;
    return existing;
  }

  let creating = isolateCreationPromises.get(cacheKey);
  if (!creating) {
    creating = buildX402Instance(
      network,
      payTo,
      baseUrl,
      cdpApiKeyId,
      cdpApiKeySecret,
      imprint,
    )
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
    instance.initPromise = initializeWithRetry(instance.resourceServer)
      .then(() => {
        instance.initialized = true;
      })
      .catch((err) => {
        // Reset in-flight promise on rejection so transient network failures never poison the isolate
        instance.initPromise = null;
        throw err;
      });
  }
  await instance.initPromise;
}

/**
 * Lazy per-isolate x402 V2 paywall middleware mounted strictly on /v1/*.
 */
export const x402PaywallMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  // Never import @x402/* or contact facilitator for unmatched /v1/* paths or unsupported methods
  const endpoint = c.get("matched_endpoint") ?? getEndpointByPath(c.req.path);
  const methodMatches =
    endpoint !== undefined &&
    (c.req.method === endpoint.method || (endpoint.method === "GET" && c.req.method === "HEAD"));
  if (!endpoint || !methodMatches) {
    return next();
  }

  // Unpaid HEAD is permitted for 402 header discovery, but signed HEAD must never settle payment for an empty body
  if (c.req.method === "HEAD" && hasPaymentSignatureHeader(c.req.raw.headers)) {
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
    !/^0x[0-9a-fA-F]{40}$/.test(payTo) ||
    /^0x0{40}$/i.test(payTo)
  ) {
    c.set("upstream_error", "X402_MISCONFIGURED");
    return c.json(
      {
        error: "SERVER_MISCONFIGURED",
        message: "X402_NETWORK (eip155:<chainId>) and a non-zero EVM X402_PAY_TO address must be configured.",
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

  let instance: MemoizedX402Instance;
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
  if (
    hasPaymentSignatureHeader(c.req.raw.headers) &&
    preVerifyRemainingMs !== null &&
    preVerifyRemainingMs < MIN_PRE_VERIFY_BUDGET_MS
  ) {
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

  const response = await instance.middleware(c, async () => {
    c.set("payment_verified", true);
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

    if (c.res.status < 400 && isClientDisconnected(c.req.raw)) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "CLIENT_DISCONNECTED");
      c.res = c.json(
        {
          error: "CLIENT_DISCONNECTED",
          message:
            "Client disconnected before paid response delivery. Payment was not settled.",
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
  });
  const targetRes = response instanceof Response ? response : c.res;
  const contentType = targetRes.headers.get("content-type") || "";
  targetRes.headers.set("Cache-Control", "no-store");
  if (targetRes.status === 402) {
    targetRes.headers.set("Vary", "Accept");
    targetRes.headers.set("Link", `<${baseUrl}/terms>; rel="terms-of-service"`);
    if (contentType.includes("text/html")) {
      applyHtmlSecurityHeaders(targetRes.headers);
    }
  }
  return response;
};
