#!/usr/bin/env node
import { AsyncLocalStorage } from "node:async_hooks";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  CATALOG_OUTPUT_SCHEMA,
  CATALOG_TOOL_DESCRIPTION,
  CATALOG_TOOL_INPUT_SCHEMA,
  ENDPOINTS,
  HEALTH_OUTPUT_SCHEMA,
  HEALTH_TOOL_DESCRIPTION,
  PACK_IDS,
  PACKS,
  SERVICE_VERSION,
} from "./catalog.generated.mjs";

const BASE_URL = (process.env.EXACTJSON_BASE_URL?.trim() || "https://exactjson.com").replace(
  /\/+$/,
  "",
);
const parsedBaseUrl = new URL(BASE_URL);
const isLocalHost =
  parsedBaseUrl.hostname === "localhost" ||
  parsedBaseUrl.hostname === "127.0.0.1" ||
  parsedBaseUrl.hostname === "::1" ||
  parsedBaseUrl.hostname === "[::1]";
if (parsedBaseUrl.protocol !== "https:" && !(parsedBaseUrl.protocol === "http:" && isLocalHost)) {
  throw new Error(
    `Unsafe EXACTJSON_BASE_URL protocol '${parsedBaseUrl.protocol}': HTTPS is required for non-localhost hosts.`,
  );
}
const REQUEST_TIMEOUT_MS = 20_000;
const MAX_PAID_RESPONSE_BYTES = 2 * 1024 * 1024;
const MAX_HEALTH_RESPONSE_BYTES = 64 * 1024;
const MAX_ALLOWED_USD_MICRO = 1_000_000_000n; // $1,000 hard sanity ceiling
const VALID_PACK_SET = new Set(PACK_IDS);
const ALLOWED_NETWORKS = new Set(
  isLocalHost || process.env.EXACTJSON_ALLOW_TESTNET?.trim() === "1"
    ? ["eip155:8453", "eip155:84532"]
    : ["eip155:8453"],
);

function parseUsdLimit(rawValue, envName, defaultFormatted) {
  const raw =
    rawValue === undefined || rawValue.trim().length === 0 ? defaultFormatted : rawValue.trim();
  const match = /^\$?(?:(\d+)(?:\.(\d{1,6}))?|\.(\d{1,6}))$/.exec(raw);
  if (!match) {
    throw new Error(
      `Invalid ${envName} value '${raw}': expected a positive USD amount such as '$0.05' or '1.00'.`,
    );
  }
  const wholePart = match[1] ?? "0";
  const fracPart = (match[2] ?? match[3] ?? "").padEnd(6, "0");
  const microUsdc = BigInt(wholePart) * 1_000_000n + BigInt(fracPart);
  if (microUsdc <= 0n || microUsdc > MAX_ALLOWED_USD_MICRO) {
    throw new Error(
      `Invalid ${envName} value '${raw}': amount must be greater than $0.00 and at most $1000.00.`,
    );
  }
  const fracTrimmed = fracPart.replace(/0+$/, "");
  const formatted = fracTrimmed.length > 0 ? `$${wholePart}.${fracTrimmed}` : `$${wholePart}`;
  return { microUsdc, formatted };
}

function formatMicroUsdc(microUsdc) {
  const whole = microUsdc / 1_000_000n;
  const frac = (microUsdc % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac.length > 0 ? `$${whole}.${frac}` : `$${whole}.00`;
}

const MAX_PAYMENT_LIMIT = parseUsdLimit(process.env.MAX_PAYMENT_USD, "MAX_PAYMENT_USD", "$0.05");
const MAX_SESSION_SPEND_LIMIT = parseUsdLimit(
  process.env.MAX_SESSION_SPEND_USD,
  "MAX_SESSION_SPEND_USD",
  "$1.00",
);
const MAX_PAYMENT = MAX_PAYMENT_LIMIT.formatted;

function extractCliPackArg(argv) {
  let cliPack;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === "--pack") {
      const next = argv[i + 1];
      if (!next || next.trim().length === 0 || next.startsWith("--")) {
        throw new Error(`Missing value after --pack. Valid packs: ${PACK_IDS.join(", ")}, all.`);
      }
      cliPack = next;
      i += 1;
    } else if (typeof arg === "string" && arg.startsWith("--pack=")) {
      const val = arg.slice("--pack=".length);
      if (val.trim().length === 0) {
        throw new Error(`Missing value in --pack=. Valid packs: ${PACK_IDS.join(", ")}, all.`);
      }
      cliPack = val;
    }
  }
  return cliPack;
}

function resolveActivePackContext(argv, envPack) {
  const cliPack = extractCliPackArg(argv);
  const rawSelector = cliPack !== undefined ? cliPack : envPack;
  const activePackIds = PACK_IDS.filter((id) => ENDPOINTS.some((e) => e.pack === id));
  const activeLabels = [...activePackIds, "all"].join(", ");

  if (rawSelector === undefined || rawSelector.trim().length === 0) {
    return {
      packs: ["markets"],
      isAll: false,
      canonical: "markets",
    };
  }

  const parts = rawSelector.split(",").map((part) => part.trim().toLowerCase());
  if (parts.length === 1 && parts[0] === "all") {
    return {
      packs: activePackIds.length > 0 ? activePackIds : ["markets"],
      isAll: true,
      canonical: "all",
    };
  }

  const seen = new Set();
  const ordered = [];
  for (const part of parts) {
    if (!VALID_PACK_SET.has(part)) {
      throw new Error(
        `Unknown MCP pack '${part}'. Valid packs: ${PACK_IDS.join(", ")}, all (active: ${activeLabels}).`,
      );
    }
    if (!activePackIds.includes(part)) {
      throw new Error(
        `MCP pack '${part}' currently has 0 active endpoints. Active packs: ${activeLabels}.`,
      );
    }
    if (!seen.has(part)) {
      seen.add(part);
      ordered.push(part);
    }
  }

  return {
    packs: ordered,
    isAll: false,
    canonical: ordered.join(","),
  };
}

function formatMcpPaidToolDescription(entry) {
  return `${entry.description} Billing (x402 Base USDC, eip155:8453): ${entry.priceFormatted} on HTTP 200 only; read-only lookup (no external state modified); unpaid 402 quote and 400/404/502/503 errors settle $0.00; repeat calls re-bill.`;
}

function buildInstructions(packs, isAll) {
  const workflows = packs.flatMap((id) => PACKS[id]?.workflows ?? []);
  const disclaimers = Array.from(new Set(packs.map((id) => PACKS[id]?.disclaimer).filter(Boolean)));
  const scopeLabel = isAll ? "all" : packs.join(",");

  return [
    "ExactJSON provides live, deterministic x402 V2 APIs for AI agents paid per call in Base USDC ($0.005-$0.015/call; exactjson_health and exactjson_catalog are free) via stdio (npx -y exactjson-mcp) or Remote Streamable HTTP (https://exactjson.com/mcp).",
    `Active MCP pack scope: '${scopeLabel}'. Call exactjson_catalog ($0.00) to search endpoints, inspect prices/parameters, or discover other vertical packs (pass --pack <pack|all> or set EXACTJSON_PACK; HTTP: /mcp/<pack> or /mcp/all).`,
    "Pay-only-on-success: HTTP 400/404/502/503 responses are never settled. Do not blindly retry invalid inputs or 502 upstream errors.",
    "Terms of Service: https://exactjson.com/terms · Privacy (stateless, zero response/prompt/IP storage, PII-scrubbed logs, 200-only statutory fiscal receipts): https://exactjson.com/privacy · Data Attributions: https://exactjson.com/attributions.",
    workflows.length > 0
      ? `Recommended workflows: ${workflows.map((w, idx) => `(${idx + 1}) ${w}`).join(" ")}`
      : "",
    disclaimers.join(" "),
  ]
    .filter((line) => line.length > 0)
    .join(" ");
}

function buildZodShape(inputSchema) {
  const requiredSet = new Set(inputSchema.required ?? []);
  const shape = {};

  for (const [paramName, prop] of Object.entries(inputSchema.properties)) {
    let validator;
    if (Array.isArray(prop.enum) && prop.enum.length > 0) {
      validator = z.enum(prop.enum);
    } else if (prop.mcpType === "integer") {
      let num = z.number().int();
      if (typeof prop.minimum === "number") num = num.min(prop.minimum);
      if (typeof prop.maximum === "number") num = num.max(prop.maximum);
      validator = num;
    } else if (prop.mcpType === "number") {
      let num = z.number();
      if (typeof prop.minimum === "number") num = num.min(prop.minimum);
      if (typeof prop.maximum === "number") num = num.max(prop.maximum);
      validator = num;
    } else if (prop.mcpType === "boolean") {
      validator = z.boolean();
    } else {
      let str = z.string();
      if (typeof prop.pattern === "string") str = str.regex(new RegExp(prop.pattern));
      if (typeof prop.minLength === "number") str = str.min(prop.minLength);
      if (typeof prop.maxLength === "number") str = str.max(prop.maxLength);
      validator = str;
    }

    if (!requiredSet.has(paramName)) {
      validator = validator.optional();
    }
    if (typeof prop.description === "string") {
      validator = validator.describe(prop.description);
    }
    shape[paramName] = validator;
  }

  return shape;
}

function jsonSchemaToZod(schema) {
  if (!schema || typeof schema !== "object") {
    return z.unknown();
  }

  const rawTypes = Array.isArray(schema.type) ? schema.type : [schema.type];
  const isNullable = rawTypes.includes("null");
  const primaryType = rawTypes.find((t) => t !== "null");

  let validator;
  if (Array.isArray(schema.enum) && schema.enum.length > 0) {
    const stringValues = schema.enum.filter((v) => typeof v === "string");
    validator = stringValues.length > 0 ? z.enum(stringValues) : z.string();
  } else if (primaryType === "string") {
    validator = z.string();
  } else if (primaryType === "integer") {
    let num = z.number().int();
    if (typeof schema.minimum === "number") num = num.min(schema.minimum);
    if (typeof schema.maximum === "number") num = num.max(schema.maximum);
    validator = num;
  } else if (primaryType === "number") {
    let num = z.number();
    if (typeof schema.minimum === "number") num = num.min(schema.minimum);
    if (typeof schema.maximum === "number") num = num.max(schema.maximum);
    validator = num;
  } else if (primaryType === "boolean") {
    validator = z.boolean();
  } else if (primaryType === "array") {
    validator = z.array(schema.items ? jsonSchemaToZod(schema.items) : z.unknown());
  } else if (primaryType === "object") {
    if (schema.properties && Object.keys(schema.properties).length > 0) {
      validator = buildZodOutputSchema(schema);
    } else {
      validator = z.record(z.string(), z.unknown());
    }
  } else {
    validator = z.unknown();
  }

  if (isNullable) {
    validator = validator.nullable();
  }
  if (typeof schema.description === "string" && schema.description.length > 0) {
    validator = validator.describe(schema.description);
  }
  return validator;
}

const PAID_MCP_OUTPUT_SCHEMA_DESCRIPTION =
  "Structured JSON payload returned on HTTP 200 (all documented fields present on success). Unpaid HTTP 402 calls return x402 PaymentRequired terms and 400/404/502/503 errors return { error, message } ($0.00 charged).";

function buildZodOutputSchema(outputSchema, { omitTopLevelRequired = false, description } = {}) {
  const requiredSet = omitTopLevelRequired ? new Set() : new Set(outputSchema?.required ?? []);
  const shape = {};
  for (const [key, propSchema] of Object.entries(outputSchema?.properties ?? {})) {
    let field = jsonSchemaToZod(propSchema);
    if (!requiredSet.has(key)) {
      field = field.optional();
    }
    shape[key] = field;
  }
  let obj = z.looseObject(shape);
  const resolvedDescription =
    typeof description === "string" && description.length > 0
      ? description
      : typeof outputSchema?.description === "string" && outputSchema.description.length > 0
        ? outputSchema.description
        : undefined;
  if (resolvedDescription) {
    obj = obj.describe(resolvedDescription);
  }
  return obj;
}

function formatPriceRangeUsd(entries) {
  if (entries.length === 0) return "$0.00";
  let minEntry = entries[0];
  let maxEntry = entries[0];
  for (const entry of entries) {
    if (entry.priceUsd < minEntry.priceUsd) minEntry = entry;
    if (entry.priceUsd > maxEntry.priceUsd) maxEntry = entry;
  }
  return minEntry.priceUsd === maxEntry.priceUsd
    ? minEntry.priceFormatted
    : `${minEntry.priceFormatted}-${maxEntry.priceFormatted}`;
}

function queryLocalCatalog(args, activePacks, isAll) {
  const allowedSet = new Set(activePacks);
  const scopeLabel = isAll ? "all" : activePacks.join(",");

  const packFilter =
    typeof args?.pack === "string" && args.pack.trim().length > 0
      ? args.pack.trim().toLowerCase()
      : null;
  const queryFilter =
    typeof args?.query === "string" && args.query.trim().length > 0
      ? args.query.trim().toLowerCase()
      : null;
  const toolFilter =
    typeof args?.tool === "string" && args.tool.trim().length > 0
      ? args.tool.trim().toLowerCase()
      : null;
  const maxPriceFilter =
    typeof args?.max_price_usd === "number" && Number.isFinite(args.max_price_usd)
      ? args.max_price_usd
      : null;

  const matched = ENDPOINTS.filter((entry) => {
    if (packFilter !== null && entry.pack !== packFilter) return false;
    if (maxPriceFilter !== null && entry.priceUsd > maxPriceFilter + 1e-9) return false;
    if (toolFilter !== null) {
      const fullName = `exactjson_${entry.id}`;
      if (entry.id !== toolFilter && fullName !== toolFilter) return false;
    }
    if (queryFilter !== null) {
      const positiveDescription = (entry.description ?? "").split(/\bDo NOT use for\b/i)[0] ?? "";
      const haystack = [
        `exactjson_${entry.id}`,
        entry.id,
        entry.pack,
        entry.path,
        entry.summary,
        positiveDescription,
        ...(entry.tags ?? []),
        ...(entry.sources ?? []),
      ]
        .join(" ")
        .toLowerCase();
      if (!haystack.includes(queryFilter)) return false;
    }
    return true;
  });

  const activePackSummaries = PACK_IDS.filter((id) => ENDPOINTS.some((e) => e.pack === id)).map(
    (id) => {
      const pack = PACKS[id];
      const packEntries = ENDPOINTS.filter((e) => e.pack === id);
      return {
        id: pack.id,
        title: pack.title,
        mcp_url: `${BASE_URL}${pack.mcpPath}`,
        tool_count: 2 + packEntries.length,
        price_range_usd: formatPriceRangeUsd(packEntries),
      };
    },
  );

  const endpoints = matched.map((entry) => {
    const requiredSet = new Set(entry.inputSchema.required ?? []);
    const allParams = Object.keys(entry.inputSchema.properties ?? {});
    return {
      tool: `exactjson_${entry.id}`,
      id: entry.id,
      pack: entry.pack,
      callable_in_current_scope: allowedSet.has(entry.pack),
      method: entry.method,
      path: entry.path,
      price_usd: entry.priceUsd,
      price_formatted: entry.priceFormatted,
      summary: entry.summary,
      required_params: [...(entry.inputSchema.required ?? [])],
      optional_params: allParams.filter((p) => !requiredSet.has(p)),
      example_query_params: { ...(entry.exampleQueryParams ?? {}) },
      sources: [...(entry.sources ?? [])],
      disclaimer: PACKS[entry.pack]?.disclaimer ?? "",
    };
  });

  return {
    service: "ExactJSON",
    version: SERVICE_VERSION,
    network: isLocalHost || process.env.EXACTJSON_ALLOW_TESTNET?.trim() === "1" ? "eip155:84532" : "eip155:8453",
    active_pack_scope: scopeLabel,
    total_catalog_endpoints: ENDPOINTS.length,
    matched_count: endpoints.length,
    packs: activePackSummaries,
    endpoints,
  };
}

function safeParseJsonObject(text) {
  try {
    const parsed = JSON.parse(text);
    return parsed !== null && typeof parsed === "object" && !Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

let paidFetchKey = null;
let paidFetchPromise = null;
let sessionSpentMicroUsdc = 0n;
let sessionPendingMicroUsdc = 0n;
const pendingReservations = new WeakMap();
const callSpendContext = new AsyncLocalStorage();

function extractAtomicRequirementAmount(requirements) {
  const raw = requirements?.amount ?? requirements?.maxAmountRequired;
  if (typeof raw === "number" && Number.isSafeInteger(raw) && raw >= 0) {
    return BigInt(raw);
  }
  if (typeof raw === "string" && /^\d+$/.test(raw.trim())) {
    return BigInt(raw.trim());
  }
  return null;
}

async function readResponseTextLimited(res, maxBytes) {
  const contentLengthHeader = res.headers.get("content-length");
  if (contentLengthHeader) {
    const declared = Number(contentLengthHeader.trim());
    if (Number.isFinite(declared) && declared > maxBytes) {
      try {
        await res.body?.cancel();
      } catch {
        // ignore cancel errors
      }
      throw new Error(`Response exceeded ${maxBytes} byte safety limit.`);
    }
  }

  if (res.body && typeof res.body.getReader === "function") {
    const reader = res.body.getReader();
    const chunks = [];
    let totalBytes = 0;
    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;
      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new Error(`Response exceeded ${maxBytes} byte safety limit.`);
      }
      chunks.push(value);
    }
    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(combined);
  }

  const text = await res.text();
  if (Buffer.byteLength(text, "utf8") > maxBytes) {
    throw new Error(`Response exceeded ${maxBytes} byte safety limit.`);
  }
  return text;
}

async function getPaidFetch() {
  const rawKey = process.env.BUYER_PRIVATE_KEY?.trim();
  if (!rawKey) {
    throw new Error(
      "BUYER_PRIVATE_KEY environment variable is required to call paid ExactJSON endpoints (Base Mainnet USDC). Set BUYER_PRIVATE_KEY to a dedicated low-balance Base wallet key (and MAX_PAYMENT_USD, e.g. $0.05) — or call exactjson_health / exactjson_catalog for free. Docs: https://exactjson.com/setup",
    );
  }
  const normalizedKey = /^0x/i.test(rawKey) ? `0x${rawKey.slice(2)}` : `0x${rawKey}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalizedKey)) {
    throw new Error(
      "Invalid BUYER_PRIVATE_KEY format: expected a 64-character hex EVM private key (with or without 0x prefix) for a low-balance Base Mainnet USDC wallet. Replace any placeholder value in your MCP config. Docs: https://exactjson.com/setup",
    );
  }

  const cacheIdentity = `${normalizedKey}|${MAX_PAYMENT}|${MAX_SESSION_SPEND_LIMIT.formatted}`;
  if (paidFetchPromise && paidFetchKey === cacheIdentity) {
    return paidFetchPromise;
  }

  paidFetchKey = cacheIdentity;
  paidFetchPromise = Promise.all([
    import("@x402/evm/exact/client"),
    import("@x402/fetch"),
    import("viem/accounts"),
  ])
    .then(
      ([
        { registerExactEvmScheme },
        { wrapFetchWithPayment, x402Client },
        { privateKeyToAccount },
      ]) => {
        const account = privateKeyToAccount(normalizedKey);
        const client = new x402Client()
          .setSpendControls({ maxAmountPerPayment: MAX_PAYMENT })
          .registerPolicy((_version, reqs) =>
            reqs.filter((r) => typeof r?.network === "string" && ALLOWED_NETWORKS.has(r.network)),
          )
          .onBeforePaymentCreation(async ({ paymentRequired, selectedRequirements }) => {
            const ctx = callSpendContext.getStore();
            if (ctx) {
              ctx.paymentSigned = false;
            }
            const network = selectedRequirements?.network;
            if (typeof network !== "string" || !ALLOWED_NETWORKS.has(network)) {
              return {
                abort: true,
                reason: `Blocked payment on disallowed network '${String(network)}'. Allowed: ${Array.from(ALLOWED_NETWORKS).join(", ")}.`,
              };
            }
            const amountMicro = extractAtomicRequirementAmount(selectedRequirements);
            if (amountMicro === null) {
              return {
                abort: true,
                reason: "Blocked payment with invalid or missing atomic amount.",
              };
            }
            if (amountMicro > MAX_PAYMENT_LIMIT.microUsdc) {
              return {
                abort: true,
                reason: `Payment ${formatMicroUsdc(amountMicro)} exceeds MAX_PAYMENT_USD (${MAX_PAYMENT_LIMIT.formatted}).`,
              };
            }
            const priorCallReserved = ctx ? ctx.reservedMicroUsdc : 0n;
            const basePending =
              sessionPendingMicroUsdc >= priorCallReserved
                ? sessionPendingMicroUsdc - priorCallReserved
                : 0n;
            const projectedMicro = sessionSpentMicroUsdc + basePending + amountMicro;
            if (projectedMicro > MAX_SESSION_SPEND_LIMIT.microUsdc) {
              return {
                abort: true,
                reason: `Cumulative session spend (${formatMicroUsdc(projectedMicro)}) would exceed MAX_SESSION_SPEND_USD (${MAX_SESSION_SPEND_LIMIT.formatted}).`,
              };
            }
            sessionPendingMicroUsdc = basePending + amountMicro;
            if (ctx) {
              ctx.reservedMicroUsdc = amountMicro;
            }
            if (paymentRequired && typeof paymentRequired === "object") {
              pendingReservations.set(paymentRequired, amountMicro);
            }
          })
          .onAfterPaymentCreation(async () => {
            const ctx = callSpendContext.getStore();
            if (ctx && ctx.reservedMicroUsdc > 0n) {
              ctx.paymentSigned = true;
            }
          })
          .onPaymentCreationFailure(async ({ paymentRequired }) => {
            const ctx = callSpendContext.getStore();
            const reserved =
              (paymentRequired && typeof paymentRequired === "object"
                ? pendingReservations.get(paymentRequired)
                : undefined) ??
              (ctx && ctx.reservedMicroUsdc > 0n ? ctx.reservedMicroUsdc : undefined);
            if (paymentRequired && typeof paymentRequired === "object") {
              pendingReservations.delete(paymentRequired);
            }
            if (reserved !== undefined && reserved > 0n) {
              sessionPendingMicroUsdc =
                sessionPendingMicroUsdc >= reserved ? sessionPendingMicroUsdc - reserved : 0n;
              if (ctx && ctx.reservedMicroUsdc >= reserved) {
                ctx.reservedMicroUsdc -= reserved;
              }
            }
            if (ctx) {
              ctx.paymentSigned = false;
            }
          });
        registerExactEvmScheme(client, { signer: account });
        return wrapFetchWithPayment(fetch, client);
      },
    )
    .catch((err) => {
      paidFetchPromise = null;
      paidFetchKey = null;
      throw err;
    });

  return paidFetchPromise;
}

function buildUrl(path, params) {
  const url = new URL(`${BASE_URL}${path}`);
  for (const [k, v] of Object.entries(params)) {
    if (v === undefined || v === null) continue;
    if (typeof v === "number" && !Number.isFinite(v)) continue;
    const str = String(v).trim();
    if (str.length > 0) {
      url.searchParams.set(k, str);
    }
  }
  return url.toString();
}

function decodeBase64JsonHeader(raw) {
  if (!raw || typeof raw !== "string") return null;
  try {
    const normalized = raw.trim().replace(/-/g, "+").replace(/_/g, "/");
    return JSON.parse(Buffer.from(normalized, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

async function callPaidEndpoint(path, params = {}) {
  const spendCtx = { reservedMicroUsdc: 0n, paymentSigned: false };
  let receivedHttpResponse = false;
  let settled = false;
  return callSpendContext.run(spendCtx, async () => {
    try {
      const fetchWithPay = await getPaidFetch();
      const res = await fetchWithPay(buildUrl(path, params), {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      receivedHttpResponse = true;
      const payResp = decodeBase64JsonHeader(
        res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE"),
      );
      if (payResp?.success === true || (res.status === 200 && payResp?.success !== false)) {
        settled = true;
      }
      const text = await readResponseTextLimited(res, MAX_PAID_RESPONSE_BYTES);
      if (!res.ok) {
        let detail = text;
        if (res.status === 402 && (!detail || detail.trim() === "{}")) {
          if (payResp?.errorReason) {
            detail = JSON.stringify({
              error: payResp.errorReason,
              payment_response: payResp,
            });
          }
        }
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `ExactJSON returned HTTP ${res.status} (${settled ? "settled" : "unsettled"}): ${detail}`,
            },
          ],
        };
      }
      const parsedObj = safeParseJsonObject(text);
      if (!parsedObj) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `ExactJSON returned HTTP ${res.status} with non-JSON object body: ${text.slice(0, 500)}`,
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text }],
        structuredContent: parsedObj,
      };
    } catch (err) {
      const suffix =
        !receivedHttpResponse && spendCtx.paymentSigned
          ? " (signed payment was transmitted before the transport error and is conservatively counted toward MAX_SESSION_SPEND_USD)"
          : "";
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `ExactJSON request failed${suffix}: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    } finally {
      const reserved = spendCtx.reservedMicroUsdc;
      if (reserved > 0n) {
        sessionPendingMicroUsdc =
          sessionPendingMicroUsdc >= reserved ? sessionPendingMicroUsdc - reserved : 0n;
        if (settled || (!receivedHttpResponse && spendCtx.paymentSigned)) {
          sessionSpentMicroUsdc += reserved;
        }
        spendCtx.reservedMicroUsdc = 0n;
        spendCtx.paymentSigned = false;
      }
    }
  });
}

let packCtx;
try {
  packCtx = resolveActivePackContext(process.argv.slice(2), process.env.EXACTJSON_PACK);
} catch (err) {
  console.error(err instanceof Error ? err.message : String(err));
  process.exit(1);
}

const server = new McpServer(
  {
    name: "exactjson",
    version: SERVICE_VERSION,
  },
  {
    instructions: buildInstructions(packCtx.packs, packCtx.isAll),
  },
);

const FREE_READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: true,
};

const STATIC_LOCAL_READ_ONLY_ANNOTATIONS = {
  readOnlyHint: true,
  destructiveHint: false,
  idempotentHint: true,
  openWorldHint: false,
};

const PAID_TOOL_ANNOTATIONS = {
  readOnlyHint: false,
  destructiveHint: false,
  idempotentHint: false,
  openWorldHint: true,
};

server.registerTool(
  "exactjson_health",
  {
    title: "ExactJSON Service Health",
    description: HEALTH_TOOL_DESCRIPTION,
    inputSchema: {},
    outputSchema: buildZodOutputSchema(HEALTH_OUTPUT_SCHEMA),
    annotations: FREE_READ_ONLY_ANNOTATIONS,
  },
  async () => {
    try {
      const res = await fetch(`${BASE_URL}/health`, {
        headers: { Accept: "application/json" },
        redirect: "error",
        signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
      });
      const text = await readResponseTextLimited(res, MAX_HEALTH_RESPONSE_BYTES);
      if (!res.ok) {
        return {
          isError: true,
          content: [
            { type: "text", text: `ExactJSON /health returned HTTP ${res.status}: ${text}` },
          ],
        };
      }
      const parsedObj = safeParseJsonObject(text);
      if (!parsedObj) {
        return {
          isError: true,
          content: [
            {
              type: "text",
              text: `ExactJSON /health returned HTTP ${res.status} with non-JSON object body: ${text.slice(0, 500)}`,
            },
          ],
        };
      }
      return {
        content: [{ type: "text", text }],
        structuredContent: parsedObj,
      };
    } catch (err) {
      return {
        isError: true,
        content: [
          {
            type: "text",
            text: `ExactJSON /health failed: ${err instanceof Error ? err.message : String(err)}`,
          },
        ],
      };
    }
  },
);

server.registerTool(
  "exactjson_catalog",
  {
    title: "ExactJSON Catalog, Pricing & Pack Discovery",
    description: CATALOG_TOOL_DESCRIPTION,
    inputSchema: buildZodShape(CATALOG_TOOL_INPUT_SCHEMA),
    outputSchema: buildZodOutputSchema(CATALOG_OUTPUT_SCHEMA),
    annotations: STATIC_LOCAL_READ_ONLY_ANNOTATIONS,
  },
  async (args) => {
    const result = queryLocalCatalog(args, packCtx.packs, packCtx.isAll);
    return {
      content: [{ type: "text", text: JSON.stringify(result) }],
      structuredContent: result,
    };
  },
);

const allowedPackSet = new Set(packCtx.packs);
for (const entry of ENDPOINTS) {
  if (!allowedPackSet.has(entry.pack)) continue;
  server.registerTool(
    `exactjson_${entry.id}`,
    {
      title: entry.summary,
      description: formatMcpPaidToolDescription(entry),
      inputSchema: buildZodShape(entry.inputSchema),
      outputSchema: buildZodOutputSchema(entry.outputSchema, {
        omitTopLevelRequired: true,
        description: PAID_MCP_OUTPUT_SCHEMA_DESCRIPTION,
      }),
      annotations: PAID_TOOL_ANNOTATIONS,
    },
    async (args) => callPaidEndpoint(entry.path, args),
  );
}

const transport = new StdioServerTransport();
await server.connect(transport);
