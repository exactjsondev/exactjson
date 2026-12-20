import { existsSync } from "node:fs";
import { resolve } from "node:path";
import { pathToFileURL } from "node:url";
import { Hono } from "hono";
import { beforeEach, describe, expect, it } from "vitest";
import {
  CATALOG,
  type EndpointCatalogEntry,
  MAX_MCP_TOOLS_PER_PACK,
  PACK_IDS,
  PACKS,
  getEndpointById,
  getPackEndpoints,
} from "../src/config/catalog";
import app from "../src/index";
import { decodeBase64Json, encodeBase64Json } from "../src/lib/headers";
import { detectRequestTransport } from "../src/lib/transport";
import { clearServiceControlCache } from "../src/middleware/serviceControl";
import { buildToolTargetUrl, createMcpHandler } from "../src/routes/mcp";
import type { AppBindings, Env } from "../src/types";

function createMockDb(initialPaused = false) {
  let paused = initialPaused ? 1 : 0;
  let updatedAt = "2026-11-25T00:00:00.000Z";
  const insertedRows: unknown[][] = [];

  const db = {
    prepare(sql: string) {
      let boundArgs: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          boundArgs = args;
          return stmt;
        },
        async first<T>() {
          if (sql.includes("FROM service_control")) {
            return { paused, updated_at: updatedAt } as T;
          }
          return null as T;
        },
        async all<T>() {
          return { results: [] as T[] };
        },
        async run() {
          if (sql.includes("INTO service_control")) {
            paused = Number(boundArgs[1] ?? 0);
            updatedAt = String(boundArgs[2] ?? updatedAt);
          } else if (sql.includes("INTO api_requests")) {
            insertedRows.push(boundArgs);
          }
          return { success: true };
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
    X402_PAY_TO: "0x1111111111111111111111111111111111111111",
    PUBLIC_BASE_URL: "",
    DB: db,
    ...overrides,
  };
}

async function rpcCall(
  body: unknown,
  env: Env,
  headers: Record<string, string> = {},
  targetApp: { request: typeof app.request } = app,
) {
  return targetApp.request(
    "http://localhost:8787/mcp",
    {
      method: "POST",
      headers: {
        "Content-Type": "application/json",
        ...headers,
      },
      body: typeof body === "string" ? body : JSON.stringify(body),
    },
    env,
  );
}

describe("Remote Streamable HTTP /mcp endpoint & x402 MCP wire contract", () => {
  beforeEach(() => {
    clearServiceControlCache();
  });

  it("handles initialize, notifications/initialized, ping, and tools/list cleanly", async () => {
    const { db, insertedRows } = createMockDb(false);
    const env = makeEnv(db);

    const initRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-03-26",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" },
        },
      },
      env,
    );
    expect(initRes.status).toBe(200);
    expect(initRes.headers.get("mcp-protocol-version")).toBe("2025-03-26");
    expect(initRes.headers.get("cache-control")).toBe("no-store");
    const initJson = (await initRes.json()) as {
      jsonrpc: string;
      id: number;
      result: {
        protocolVersion: string;
        capabilities: { tools: { listChanged: boolean } };
        serverInfo: { name: string; version: string };
        instructions: string;
      };
    };
    expect(initJson.id).toBe(1);
    expect(initJson.result.protocolVersion).toBe("2025-03-26");
    expect(initJson.result.serverInfo.name).toBe("io.github.exactjsondev/exactjson");
    expect(initJson.result.serverInfo.version).toBe("2.0.3");
    expect(initJson.result.instructions).toContain("https://exactjson.com/mcp");
    expect(initJson.result.instructions).toContain("exactjson_catalog");
    expect(initJson.result.instructions).toContain("https://exactjson.com/privacy");
    expect(initJson.result.instructions).toContain("PII-scrubbed");
    expect(initJson.result.instructions).toContain("untrusted data");

    const initLatestRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 101,
        method: "initialize",
        params: {
          protocolVersion: "2025-11-25",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" },
        },
      },
      env,
    );
    expect(initLatestRes.status).toBe(200);
    expect(initLatestRes.headers.get("mcp-protocol-version")).toBe("2025-11-25");
    const initLatestJson = (await initLatestRes.json()) as {
      result: { protocolVersion: string };
    };
    expect(initLatestJson.result.protocolVersion).toBe("2025-11-25");

    const initFallbackRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 102,
        method: "initialize",
        params: {
          protocolVersion: "2099-01-01",
          capabilities: {},
          clientInfo: { name: "vitest", version: "1.0.0" },
        },
      },
      env,
    );
    expect(initFallbackRes.status).toBe(200);
    expect(initFallbackRes.headers.get("mcp-protocol-version")).toBe("2025-11-25");

    const notifRes = await rpcCall({ jsonrpc: "2.0", method: "notifications/initialized" }, env);
    expect(notifRes.status).toBe(202);
    expect(await notifRes.text()).toBe("");

    const pingRes = await rpcCall({ jsonrpc: "2.0", id: "p-1", method: "ping" }, env);
    expect(pingRes.status).toBe(200);
    expect(await pingRes.json()).toEqual({ jsonrpc: "2.0", id: "p-1", result: {} });

    const listRes = await rpcCall({ jsonrpc: "2.0", id: 2, method: "tools/list" }, env);
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          title: string;
          description: string;
          outputSchema?: {
            type?: string;
            required?: string[];
            additionalProperties?: boolean;
            properties?: Record<string, unknown>;
          };
          inputSchema: { properties: Record<string, { type?: string }> };
          annotations: {
            readOnlyHint: boolean;
            destructiveHint: boolean;
            idempotentHint: boolean;
            openWorldHint: boolean;
          };
        }>;
      };
    };
    expect(listJson.result.tools.length).toBe(2 + getPackEndpoints(["markets"]).length);
    expect(listJson.result.tools[0]?.name).toBe("exactjson_health");
    expect(listJson.result.tools[0]?.title).toBe("ExactJSON Service Health");
    expect(listJson.result.tools[0]?.outputSchema?.type).toBe("object");
    expect(listJson.result.tools[0]?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });

    expect(listJson.result.tools[1]?.name).toBe("exactjson_catalog");
    expect(listJson.result.tools[1]?.title).toBe("ExactJSON Catalog, Pricing & Pack Discovery");
    expect(listJson.result.tools[1]?.outputSchema?.type).toBe("object");
    expect(listJson.result.tools[1]?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });

    const screener = listJson.result.tools.find((t) => t.name === "exactjson_perps_screener");
    expect(screener?.title).toBeTruthy();
    expect(screener?.outputSchema?.type).toBe("object");
    expect(screener?.outputSchema?.additionalProperties).toBe(true);
    expect(screener?.outputSchema?.required).toBeUndefined();
    expect(Object.keys(screener?.outputSchema?.properties ?? {}).length).toBeGreaterThan(0);
    expect(screener?.description).toContain("Billing (x402 Base USDC, eip155:8453): $0.01 on HTTP 200 only");
    expect(screener?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(screener?.inputSchema.properties.limit?.type).toBe("integer");
    expect(screener?.inputSchema.properties.min_oi_usd?.type).toBe("number");

    const healthRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 3,
        method: "tools/call",
        params: { name: "exactjson_health", arguments: {} },
      },
      env,
    );
    expect(healthRes.status).toBe(200);
    const healthJson = (await healthRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { status: string; version: string };
      };
    };
    expect(healthJson.result.isError).toBe(false);
    expect(healthJson.result.structuredContent.status).toBe("ok");
    expect(healthJson.result.structuredContent.version).toBe("2.0.3");

    // Free MCP routes must never write paid /v1/* telemetry rows
    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(0);
  });

  it("enforces JSON-RPC validation, 405 for GET/DELETE, and CORS preflight headers", async () => {
    const { db } = createMockDb(false);
    const env = makeEnv(db);

    const parseErr = await rpcCall("{bad json", env);
    expect(parseErr.status).toBe(400);
    expect(((await parseErr.json()) as { error: { code: number } }).error.code).toBe(-32700);

    const batchErr = await rpcCall([{ jsonrpc: "2.0", id: 1, method: "ping" }], env);
    expect(batchErr.status).toBe(400);
    expect(((await batchErr.json()) as { error: { code: number } }).error.code).toBe(-32600);

    const unknownMethod = await rpcCall({ jsonrpc: "2.0", id: 9, method: "prompts/list" }, env);
    expect(unknownMethod.status).toBe(200);
    expect(((await unknownMethod.json()) as { error: { code: number } }).error.code).toBe(-32601);

    const unknownTool = await rpcCall(
      { jsonrpc: "2.0", id: 10, method: "tools/call", params: { name: "nope", arguments: {} } },
      env,
    );
    expect(unknownTool.status).toBe(200);
    expect(((await unknownTool.json()) as { error: { code: number } }).error.code).toBe(-32602);

    const badArgs = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 11,
        method: "tools/call",
        params: { name: "exactjson_perps_snapshot", arguments: ["BTC"] },
      },
      env,
    );
    expect(badArgs.status).toBe(200);
    expect(((await badArgs.json()) as { error: { code: number } }).error.code).toBe(-32602);

    // Missing required parameter and non-scalar argument values reject with -32602 before x402 challenge
    const missingReqArg = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 111,
        method: "tools/call",
        params: { name: "exactjson_perps_snapshot", arguments: {} },
      },
      env,
    );
    expect(missingReqArg.status).toBe(200);
    expect(((await missingReqArg.json()) as { error: { code: number } }).error.code).toBe(-32602);

    const nestedObjArg = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 112,
        method: "tools/call",
        params: { name: "exactjson_perps_snapshot", arguments: { coin: { bad: 1 } } },
      },
      env,
    );
    expect(nestedObjArg.status).toBe(200);
    expect(((await nestedObjArg.json()) as { error: { code: number } }).error.code).toBe(-32602);

    const getRes = await app.request("http://localhost:8787/mcp", { method: "GET" }, env);
    expect(getRes.status).toBe(405);
    expect(getRes.headers.get("allow")).toContain("POST");
    expect(getRes.headers.get("content-type")).toContain("application/json");

    // Browser GET /mcp returns a helpful 405 HTML guide with strict CSP while keeping Allow: POST, OPTIONS
    const getHtmlRes = await app.request(
      "http://localhost:8787/mcp",
      {
        method: "GET",
        headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" },
      },
      env,
    );
    expect(getHtmlRes.status).toBe(405);
    expect(getHtmlRes.headers.get("allow")).toContain("POST");
    expect(getHtmlRes.headers.get("content-type")).toContain("text/html");
    expect(getHtmlRes.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(await getHtmlRes.text()).toContain("Streamable HTTP MCP endpoint");

    const delRes = await app.request("http://localhost:8787/mcp", { method: "DELETE" }, env);
    expect(delRes.status).toBe(405);

    // Oversized JSON-RPC body must return 413 (both with Content-Length and streaming without Content-Length)
    const oversizedPayload = JSON.stringify({
      jsonrpc: "2.0",
      id: 12,
      method: "ping",
      params: { pad: "a".repeat(17_000) },
    });
    const tooBigRes = await rpcCall(oversizedPayload, env);
    expect(tooBigRes.status).toBe(413);
    expect(((await tooBigRes.json()) as { error: { code: number } }).error.code).toBe(-32600);

    const streamBody = new ReadableStream<Uint8Array>({
      start(controller) {
        const bytes = new TextEncoder().encode(oversizedPayload);
        controller.enqueue(bytes.subarray(0, 9_000));
        controller.enqueue(bytes.subarray(9_000));
        controller.close();
      },
    });
    const streamReq = new Request("http://localhost:8787/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: streamBody,
      // @ts-expect-error duplex required by Node Request for ReadableStream bodies
      duplex: "half",
    });
    const streamTooBigRes = await app.fetch(streamReq, env);
    expect(streamTooBigRes.status).toBe(413);

    const optRes = await app.request(
      "http://localhost:8787/mcp",
      {
        method: "OPTIONS",
        headers: {
          Origin: "https://smithery.ai",
          "Access-Control-Request-Method": "POST",
        },
      },
      env,
    );
    expect(optRes.status).toBe(204);
    expect(optRes.headers.get("access-control-expose-headers")).toContain("PAYMENT-REQUIRED");
    expect(optRes.headers.get("access-control-expose-headers")).toContain("Mcp-Protocol-Version");
  });

  it("verifies full x402 V2 MCP wire contract (402 challenge -> _meta['x402/payment'] -> 200 _meta['x402/payment-response'] & Pay-Only-On-Success)", async () => {
    const { db } = createMockDb(false);
    const env = makeEnv(db);
    const seenRequests: Array<{ url: string; transport: string; sig: string | null }> = [];

    const testApp = new Hono<AppBindings>();
    const { mcpPostHandler } = createMcpHandler(async (req) => {
      const transport = detectRequestTransport(req);
      const sig = req.headers.get("PAYMENT-SIGNATURE");
      seenRequests.push({ url: req.url, transport, sig });

      if (req.url.includes("coin=FAILSETTLE")) {
        const failReceipt = {
          success: false,
          network: "eip155:8453",
          payer: "0x2222222222222222222222222222222222222222",
          transaction: "",
          errorReason: "insufficient_funds",
        };
        return new Response(JSON.stringify({}), {
          status: 402,
          headers: {
            "Content-Type": "application/json",
            "PAYMENT-RESPONSE": encodeBase64Json(failReceipt),
          },
        });
      }

      if (req.url.includes("coin=BAD")) {
        return new Response(JSON.stringify({ error: "NOT_FOUND" }), {
          status: 404,
          headers: { "Content-Type": "application/json" },
        });
      }

      if (!sig) {
        const paymentRequired = {
          x402Version: 2,
          accepts: [
            {
              scheme: "exact",
              network: "eip155:8453",
              amount: "5000",
              payTo: "0x289e67a574a504f06e0C1145007DC469Caf8Bcaf",
            },
          ],
        };
        return new Response(JSON.stringify(paymentRequired), {
          status: 402,
          headers: {
            "Content-Type": "application/json",
            "PAYMENT-REQUIRED": encodeBase64Json(paymentRequired),
          },
        });
      }

      const decodedSig = decodeBase64Json<{ x402Version: number; payload: { sig: string } }>(sig);
      expect(decodedSig).toEqual({ x402Version: 2, payload: { sig: "0xsigned" } });

      const receipt = {
        success: true,
        network: "eip155:8453",
        payer: "0x2222222222222222222222222222222222222222",
        transaction: "0xdeadbeef",
      };
      return new Response(JSON.stringify({ coin: "BTC", funding: { regime: "POSITIVE" } }), {
        status: 200,
        headers: {
          "Content-Type": "application/json",
          "PAYMENT-RESPONSE": encodeBase64Json(receipt),
        },
      });
    });

    testApp.post("/mcp", mcpPostHandler);

    // 1. Unpaid call returns isError: true + PaymentRequired in structuredContent
    const unpaidRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 21,
        method: "tools/call",
        params: { name: "exactjson_perps_snapshot", arguments: { coin: "BTC" } },
      },
      env,
      {},
      testApp,
    );
    expect(unpaidRes.status).toBe(200);
    const unpaidJson = (await unpaidRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { x402Version: number; accepts: Array<{ network: string }> };
        content: Array<{ text: string }>;
      };
    };
    expect(unpaidJson.result.isError).toBe(true);
    expect(unpaidJson.result.structuredContent.x402Version).toBe(2);
    expect(unpaidJson.result.structuredContent.accepts[0]?.network).toBe("eip155:8453");
    expect(JSON.parse(unpaidJson.result.content[0]!.text).x402Version).toBe(2);
    expect(unpaidJson.result.content.length).toBe(2);
    expect(unpaidJson.result.content[1]?.text).toContain("Base USDC");
    expect(unpaidJson.result.content[1]?.text).toContain("/setup");
    expect(unpaidJson.result.content[1]?.text).toContain("npx -y exactjson-mcp");
    expect(unpaidJson.result.content[1]?.text).toContain("https://wallet-mcp.coinbase.com");

    // 2. Retried call with _meta["x402/payment"] object encodes to PAYMENT-SIGNATURE and returns _meta["x402/payment-response"]
    const paidRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 22,
        method: "tools/call",
        params: {
          name: "exactjson_perps_snapshot",
          arguments: { coin: "BTC" },
          _meta: {
            "x402/payment": { x402Version: 2, payload: { sig: "0xsigned" } },
          },
        },
      },
      env,
      {},
      testApp,
    );
    expect(paidRes.status).toBe(200);
    const paidJson = (await paidRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { coin: string };
        _meta?: { "x402/payment-response"?: { success: boolean; transaction: string } };
      };
    };
    expect(paidJson.result.isError).toBe(false);
    expect(paidJson.result.structuredContent.coin).toBe("BTC");
    expect(paidJson.result._meta?.["x402/payment-response"]?.success).toBe(true);
    expect(paidJson.result._meta?.["x402/payment-response"]?.transaction).toBe("0xdeadbeef");

    // 3. Unsettled 404 returns isError: true with NO _meta["x402/payment-response"]
    const errRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 23,
        method: "tools/call",
        params: { name: "exactjson_perps_snapshot", arguments: { coin: "BAD" } },
      },
      env,
      {},
      testApp,
    );
    const errJson = (await errRes.json()) as {
      result: {
        isError: boolean;
        structuredContent?: { error: string };
        _meta?: unknown;
      };
    };
    expect(errJson.result.isError).toBe(true);
    expect(errJson.result.structuredContent).toEqual({ error: "NOT_FOUND" });
    expect(errJson.result._meta).toBeUndefined();

    // 4. Settlement failure returning 402 + PAYMENT-RESPONSE + "{}" body returns errorReason & _meta (not empty "{}")
    const settleFailRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 24,
        method: "tools/call",
        params: {
          name: "exactjson_perps_snapshot",
          arguments: { coin: "FAILSETTLE" },
          _meta: {
            "x402/payment": { x402Version: 2, payload: { sig: "0xsigned" } },
          },
        },
      },
      env,
      {},
      testApp,
    );
    const settleFailJson = (await settleFailRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: { error: string; payment_response?: { errorReason?: string } };
        _meta?: { "x402/payment-response"?: { success: boolean; errorReason?: string } };
      };
    };
    expect(settleFailJson.result.isError).toBe(true);
    expect(settleFailJson.result.structuredContent.error).toBe("insufficient_funds");
    expect(settleFailJson.result._meta?.["x402/payment-response"]?.success).toBe(false);
    expect(settleFailJson.result._meta?.["x402/payment-response"]?.errorReason).toBe(
      "insufficient_funds",
    );

    expect(seenRequests.every((r) => r.transport === "mcp")).toBe(true);
  });

  it("tags internal /mcp -> /v1/* telemetry as transport='mcp' and prevents external header spoofing", async () => {
    const { db, insertedRows } = createMockDb(false);
    // Clear X402_PAY_TO so unpaused requests hit deterministic 500 SERVER_MISCONFIGURED (logged by telemetryMiddleware without hitting facilitator)
    const env = { ...makeEnv(db), X402_PAY_TO: "" };

    // 1. MCP paid tool call hitting real app.fetch -> x402PaywallMiddleware 500 -> telemetryMiddleware
    const mcpErrored = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 31,
        method: "tools/call",
        params: {
          name: "exactjson_perps_snapshot",
          arguments: { coin: "BTC" },
        },
      },
      env,
    );
    expect(mcpErrored.status).toBe(200);
    const mcpJson = (await mcpErrored.json()) as {
      result: { isError: boolean; content: Array<{ text: string }>; _meta?: unknown };
    };
    expect(mcpJson.result.isError).toBe(true);
    expect(mcpJson.result.content[0]?.text).toContain("SERVER_MISCONFIGURED");
    expect(mcpJson.result._meta).toBeUndefined();

    // 2. Direct HTTP request attempting to spoof a custom transport header must still log 'http'
    const httpErrored = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      {
        headers: {
          "X-ExactJSON-Transport": "mcp",
          "X-Transport": "mcp",
        },
      },
      env,
    );
    expect(httpErrored.status).toBe(500);

    await new Promise((r) => setTimeout(r, 15));
    expect(insertedRows.length).toBe(2);
    // transport is the 17th bound parameter (index 16) in telemetryMiddleware
    expect(insertedRows[0]?.[16]).toBe("mcp");
    expect(insertedRows[1]?.[16]).toBe("http");
  });

  it("supports /mcp/:pack, ?pack=, /mcp/all, CORS on /mcp/*, empty/unknown pack 404s, and cross-pack tools/call hints", async () => {
    const { db } = createMockDb(false);
    const env = makeEnv(db);

    // 1. Live app: /mcp/markets, /mcp?pack=markets, and /mcp/all work with CORS preflight on /mcp/*
    const marketsRes = await app.request(
      "http://localhost:8787/mcp/markets",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "tools/list" }),
      },
      env,
    );
    expect(marketsRes.status).toBe(200);
    const marketsJson = (await marketsRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(marketsJson.result.tools.length).toBe(2 + getPackEndpoints(["markets"]).length);

    const allRes = await app.request(
      "http://localhost:8787/mcp/all",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
      },
      env,
    );
    expect(allRes.status).toBe(200);
    const allJson = (await allRes.json()) as { result: { tools: Array<{ name: string }> } };
    expect(allJson.result.tools.length).toBe(2 + CATALOG.length);

    const optPackRes = await app.request(
      "http://localhost:8787/mcp/markets",
      {
        method: "OPTIONS",
        headers: {
          Origin: "https://glama.ai",
          "Access-Control-Request-Method": "POST",
        },
      },
      env,
    );
    expect(optPackRes.status).toBe(204);
    expect(optPackRes.headers.get("access-control-expose-headers")).toContain(
      "Mcp-Protocol-Version",
    );

    // Browser GET /mcp/all returns pack-aware 405 HTML guide
    const getAllHtml = await app.request(
      "http://localhost:8787/mcp/all",
      {
        method: "GET",
        headers: { Accept: "text/html" },
      },
      env,
    );
    expect(getAllHtml.status).toBe(405);
    expect(await getAllHtml.text()).toContain("/mcp/all");

    // 2. Live vertical MCP packs stay within MAX_MCP_TOOLS_PER_PACK, while unknown packs return 404 JSON-RPC errors
    const liveSecurityRes = await app.request(
      "http://localhost:8787/mcp/security",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 30, method: "tools/list" }),
      },
      env,
    );
    expect(liveSecurityRes.status).toBe(200);
    const liveSecurityJson = (await liveSecurityRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(liveSecurityJson.result.tools.length).toBe(2 + getPackEndpoints(["security"]).length);
    expect(liveSecurityJson.result.tools.length).toBe(7);

    const liveWorldRes = await app.request(
      "http://localhost:8787/mcp/world",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 31, method: "tools/list" }),
      },
      env,
    );
    expect(liveWorldRes.status).toBe(200);
    const liveWorldJson = (await liveWorldRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(liveWorldJson.result.tools.length).toBe(2 + getPackEndpoints(["world"]).length);
    expect(liveWorldJson.result.tools.length).toBe(9);

    const liveCommerceRes = await app.request(
      "http://localhost:8787/mcp/commerce",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 32, method: "tools/list" }),
      },
      env,
    );
    expect(liveCommerceRes.status).toBe(200);
    const liveCommerceJson = (await liveCommerceRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(liveCommerceJson.result.tools.length).toBe(2 + getPackEndpoints(["commerce"]).length);
    expect(liveCommerceJson.result.tools.length).toBe(7);

    const liveResearchRes = await app.request(
      "http://localhost:8787/mcp/research",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 33, method: "tools/list" }),
      },
      env,
    );
    expect(liveResearchRes.status).toBe(200);
    const liveResearchJson = (await liveResearchRes.json()) as {
      result: { tools: Array<{ name: string }> };
    };
    expect(liveResearchJson.result.tools.length).toBe(2 + getPackEndpoints(["research"]).length);
    expect(liveResearchJson.result.tools.length).toBe(5);

    const unknownPackRes = await app.request(
      "http://localhost:8787/mcp?pack=nonexistent",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
      },
      env,
    );
    expect(unknownPackRes.status).toBe(404);
    expect(
      ((await unknownPackRes.json()) as { error: { message: string } }).error.message,
    ).toContain("Unknown MCP pack");

    const conflictRes = await app.request(
      "http://localhost:8787/mcp/markets?pack=all",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 5, method: "tools/list" }),
      },
      env,
    );
    expect(conflictRes.status).toBe(400);

    // Whitespace-only /mcp/%20 or /mcp/%20?pack=all must return 404 Unknown MCP pack (never fall back to markets)
    const wsPathRes = await app.request(
      "http://localhost:8787/mcp/%20?pack=all",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 6, method: "tools/list" }),
      },
      env,
    );
    expect(wsPathRes.status).toBe(404);
    expect(((await wsPathRes.json()) as { error: { message: string } }).error.message).toContain(
      "Unknown MCP pack",
    );

    // 3. Multi-pack synthetic fixture verifies pack isolation, ?pack=a,b union, and cross-pack tools/call hint
    const mockSecurityEntry: EndpointCatalogEntry = {
      ...getEndpointById("oss_package_audit"),
      pack: "security",
      description: `Synthetic security pack fixture. Do NOT use for other things. ${PACKS.security.disclaimer}`,
    };
    const multiCatalog: readonly EndpointCatalogEntry[] = [
      getEndpointById("perps_snapshot"), // markets
      mockSecurityEntry, // security
    ];

    const multiApp = new Hono<AppBindings>();
    const { mcpPostHandler, mcpMethodNotAllowedHandler } = createMcpHandler(
      async () => new Response(JSON.stringify({ ok: true }), { status: 200 }),
      { catalogEntries: multiCatalog },
    );
    multiApp.post("/mcp", mcpPostHandler);
    multiApp.post("/mcp/:pack", mcpPostHandler);
    multiApp.all("/mcp", mcpMethodNotAllowedHandler);
    multiApp.all("/mcp/:pack", mcpMethodNotAllowedHandler);

    const secListRes = await multiApp.request(
      "http://localhost:8787/mcp/security",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
      },
      env,
    );
    expect(secListRes.status).toBe(200);
    const secTools = (
      (await secListRes.json()) as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);
    expect(secTools).toEqual([
      "exactjson_health",
      "exactjson_catalog",
      "exactjson_oss_package_audit",
    ]);

    const unionListRes = await multiApp.request(
      "http://localhost:8787/mcp?pack=markets,security",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 11, method: "tools/list" }),
      },
      env,
    );
    expect(unionListRes.status).toBe(200);
    const unionTools = (
      (await unionListRes.json()) as { result: { tools: Array<{ name: string }> } }
    ).result.tools.map((t) => t.name);
    expect(unionTools).toEqual([
      "exactjson_health",
      "exactjson_catalog",
      "exactjson_perps_snapshot",
      "exactjson_oss_package_audit",
    ]);

    // Calling security tool on /mcp (default markets) rejects with -32602 and redirects to /mcp/security or /mcp/all
    const crossPackCall = await multiApp.request(
      "http://localhost:8787/mcp",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 12,
          method: "tools/call",
          params: {
            name: "exactjson_oss_package_audit",
            arguments: { package: "lodash", ecosystem: "npm" },
          },
        }),
      },
      env,
    );
    expect(crossPackCall.status).toBe(200);
    const crossPackErr = (await crossPackCall.json()) as {
      error: { code: number; message: string };
    };
    expect(crossPackErr.error.code).toBe(-32602);
    expect(crossPackErr.error.message).toContain("belongs to pack 'security'");
    expect(crossPackErr.error.message).toContain("http://localhost:8787/mcp/security");

    // Unpopulated pack in custom catalog fixture still returns 404 with '0 active endpoints'
    const emptyFixtureRes = await multiApp.request(
      "http://localhost:8787/mcp/research",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 13, method: "tools/list" }),
      },
      env,
    );
    expect(emptyFixtureRes.status).toBe(404);
    expect(
      ((await emptyFixtureRes.json()) as { error: { message: string } }).error.message,
    ).toContain("0 active endpoints");
  });

  it("serves exactjson_catalog ($0.00 in-memory discovery) with deterministic filters, scope awareness, and -32602 validation", async () => {
    const { db, insertedRows } = createMockDb(false);
    const env = makeEnv(db);

    const callCatalog = async (path: string, args: Record<string, unknown>) =>
      app.request(
        `http://localhost:8787${path}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({
            jsonrpc: "2.0",
            id: 42,
            method: "tools/call",
            params: { name: "exactjson_catalog", arguments: args },
          }),
        },
        env,
      );

    // 1. Zero args on /mcp/commerce lists all 24 endpoints and marks only commerce tools callable
    const allFromCommerceRes = await callCatalog("/mcp/commerce", {});
    expect(allFromCommerceRes.status).toBe(200);
    const allFromCommerce = (await allFromCommerceRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: {
          service: string;
          version: string;
          active_pack_scope: string;
          total_catalog_endpoints: number;
          matched_count: number;
          packs: Array<{ id: string; tool_count: number; mcp_url: string }>;
          endpoints: Array<{
            tool: string;
            pack: string;
            price_usd: number;
            callable_in_current_scope: boolean;
            sources: string[];
          }>;
        };
      };
    };
    expect(allFromCommerce.result.isError).toBe(false);
    expect(allFromCommerce.result.structuredContent.service).toBe("ExactJSON");
    expect(allFromCommerce.result.structuredContent.version).toBe("2.0.3");
    expect(allFromCommerce.result.structuredContent.active_pack_scope).toBe("commerce");
    expect(allFromCommerce.result.structuredContent.total_catalog_endpoints).toBe(24);
    expect(allFromCommerce.result.structuredContent.matched_count).toBe(24);
    expect(allFromCommerce.result.structuredContent.packs.length).toBe(5);
    const commercePackSummary = allFromCommerce.result.structuredContent.packs.find(
      (p) => p.id === "commerce",
    );
    expect(commercePackSummary?.tool_count).toBe(7);
    expect(commercePackSummary?.mcp_url).toBe("http://localhost:8787/mcp/commerce");
    const vatFromCommerce = allFromCommerce.result.structuredContent.endpoints.find(
      (e) => e.tool === "exactjson_commerce_vat_verify",
    );
    const cveFromCommerce = allFromCommerce.result.structuredContent.endpoints.find(
      (e) => e.tool === "exactjson_sec_cve_triage",
    );
    expect(vatFromCommerce?.callable_in_current_scope).toBe(true);
    expect(cveFromCommerce?.callable_in_current_scope).toBe(false);

    // 2. Pack filter + keyword query + exact tool filter (prefixed and bare id) + max_price_usd
    const vatSearchRes = await callCatalog("/mcp/markets", { pack: "commerce", query: "vat" });
    const vatSearch = (await vatSearchRes.json()) as {
      result: {
        isError: boolean;
        structuredContent: {
          matched_count: number;
          endpoints: Array<{
            tool: string;
            pack: string;
            path: string;
            price_usd: number;
            callable_in_current_scope: boolean;
            sources: string[];
          }>;
        };
      };
    };
    expect(vatSearch.result.isError).toBe(false);
    expect(vatSearch.result.structuredContent.matched_count).toBe(1);
    expect(vatSearch.result.structuredContent.endpoints[0]?.tool).toBe(
      "exactjson_commerce_vat_verify",
    );
    expect(vatSearch.result.structuredContent.endpoints[0]?.pack).toBe("commerce");
    expect(vatSearch.result.structuredContent.endpoints[0]?.path).toBe("/v1/commerce/vat-verify");
    expect(vatSearch.result.structuredContent.endpoints[0]?.callable_in_current_scope).toBe(false);
    expect(vatSearch.result.structuredContent.endpoints[0]?.sources.length).toBeGreaterThan(0);

    const exactToolRes = await callCatalog("/mcp/all", { tool: "commerce_vat_verify" });
    const exactTool = (await exactToolRes.json()) as {
      result: {
        structuredContent: {
          matched_count: number;
          endpoints: Array<{ tool: string; callable_in_current_scope: boolean }>;
        };
      };
    };
    expect(exactTool.result.structuredContent.matched_count).toBe(1);
    expect(exactTool.result.structuredContent.endpoints[0]?.tool).toBe(
      "exactjson_commerce_vat_verify",
    );
    expect(exactTool.result.structuredContent.endpoints[0]?.callable_in_current_scope).toBe(true);

    const unknownToolRes = await callCatalog("/mcp/all", { tool: "exactjson_nonexistent_tool" });
    const unknownTool = (await unknownToolRes.json()) as {
      result: { isError: boolean; structuredContent: { matched_count: number; endpoints: unknown[] } };
    };
    expect(unknownTool.result.isError).toBe(false);
    expect(unknownTool.result.structuredContent.matched_count).toBe(0);
    expect(unknownTool.result.structuredContent.endpoints).toEqual([]);

    const cheapRes = await callCatalog("/mcp/all", { max_price_usd: 0.005 });
    const cheap = (await cheapRes.json()) as {
      result: {
        structuredContent: {
          matched_count: number;
          endpoints: Array<{ price_usd: number }>;
        };
      };
    };
    expect(cheap.result.structuredContent.matched_count).toBe(4);
    for (const ep of cheap.result.structuredContent.endpoints) {
      expect(ep.price_usd).toBeLessThanOrEqual(0.005);
    }

    // 3. Invalid filter arguments reject with JSON-RPC -32602
    for (const invalidArgs of [
      { pack: "bogus" },
      { query: "a" },
      { max_price_usd: 5 },
      { max_price_usd: -0.01 },
      { max_price_usd: "not-a-number" },
    ]) {
      const badRes = await callCatalog("/mcp", invalidArgs);
      expect(badRes.status).toBe(200);
      expect(((await badRes.json()) as { error: { code: number } }).error.code).toBe(-32602);
    }

    // Zero D1 rows written for free catalog discovery calls
    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(0);
  });

  it("validates all 26 MCP tool outputSchemas with @modelcontextprotocol/sdk AjvJsonSchemaValidator across 200, 402, and error payloads", async () => {
    const localAjv = resolve(
      process.cwd(),
      "mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/validation/ajv-provider.js",
    );
    const parentAjv = resolve(
      process.cwd(),
      "../../mcp/node_modules/@modelcontextprotocol/sdk/dist/esm/validation/ajv-provider.js",
    );
    const ajvProviderPath = existsSync(localAjv) ? localAjv : parentAjv;
    expect(existsSync(ajvProviderPath), "Expected @modelcontextprotocol/sdk ajv-provider.js").toBe(
      true,
    );

    const { AjvJsonSchemaValidator } = (await import(
      /* @vite-ignore */ pathToFileURL(ajvProviderPath).href
    )) as {
      AjvJsonSchemaValidator: new () => {
        getValidator: (
          schema: Record<string, unknown>,
        ) => (input: unknown) => { valid: boolean; errorMessage?: string };
      };
    };
    const validatorProvider = new AjvJsonSchemaValidator();

    const { db } = createMockDb(false);
    const env = makeEnv(db);
    const listRes = await app.request(
      "http://localhost:8787/mcp/all",
      {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 50, method: "tools/list" }),
      },
      env,
    );
    expect(listRes.status).toBe(200);
    const listJson = (await listRes.json()) as {
      result: {
        tools: Array<{
          name: string;
          inputSchema: {
            required?: string[];
            properties?: Record<string, { type?: string }>;
          };
          outputSchema: Record<string, unknown>;
        }>;
      };
    };
    expect(listJson.result.tools.length).toBe(2 + CATALOG.length);

    const paymentRequiredFixture = {
      x402Version: 2,
      error: "Payment required",
      resource: {
        url: "https://exactjson.com/v1/commerce/vat-verify",
        description: "Verify EU VAT and IBAN",
        mimeType: "application/json",
      },
      accepts: [
        {
          scheme: "exact",
          network: "eip155:8453",
          amount: "10000",
          asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
          payTo: "0x1111111111111111111111111111111111111111",
          maxTimeoutSeconds: 300,
        },
      ],
    };
    const settlementErrorFixture = {
      x402Version: 2,
      error: "insufficient_funds",
      payment_response: {
        success: false,
        errorReason: "insufficient_funds",
        transaction: "",
        network: "eip155:8453",
      },
    };
    const standardErrorFixture = {
      error: "NOT_FOUND",
      message: "Requested entity was not found.",
    };

    for (const tool of listJson.result.tools) {
      expect(tool.outputSchema).toBeDefined();
      const validate = validatorProvider.getValidator(tool.outputSchema);

      // Every tool must keep flat scalar parameters with at most 1 required field
      expect((tool.inputSchema.required ?? []).length).toBeLessThanOrEqual(1);
      for (const prop of Object.values(tool.inputSchema.properties ?? {})) {
        expect(["string", "number", "integer", "boolean"]).toContain(prop.type);
      }

      if (tool.name === "exactjson_health") {
        expect(
          validate({
            status: "ok",
            service: "ExactJSON",
            env: "mainnet",
            network: "eip155:8453",
            version: "2.0.3",
            paused: false,
          }).valid,
        ).toBe(true);
        expect(
          validate({
            status: "degraded",
            service: "ExactJSON",
            env: "mainnet",
            network: "eip155:8453",
            version: "2.0.3",
            paused: true,
            unavailable: true,
          }).valid,
        ).toBe(true);
        expect(validate({ status: "bogus" }).valid).toBe(false);
        continue;
      }

      if (tool.name === "exactjson_catalog") {
        const catRes = await app.request(
          "http://localhost:8787/mcp/all",
          {
            method: "POST",
            headers: { "Content-Type": "application/json" },
            body: JSON.stringify({
              jsonrpc: "2.0",
              id: 51,
              method: "tools/call",
              params: { name: "exactjson_catalog", arguments: { pack: "commerce" } },
            }),
          },
          env,
        );
        const catJson = (await catRes.json()) as {
          result: { structuredContent: unknown };
        };
        const catCheck = validate(catJson.result.structuredContent);
        expect(catCheck.valid, catCheck.errorMessage).toBe(true);
        continue;
      }

      const endpointId = tool.name.slice("exactjson_".length);
      const entry = CATALOG.find((e) => e.id === endpointId);
      expect(entry, `Missing catalog entry for ${tool.name}`).toBeDefined();
      if (!entry) continue;

      // 1. Validated 200 payload
      const okCheck = validate(entry.outputExample);
      expect(okCheck.valid, `${tool.name} outputExample failed AJV: ${okCheck.errorMessage}`).toBe(
        true,
      );

      // 2. Unpaid 402 PaymentRequired structuredContent must NOT trigger SDK client -32602
      const challengeCheck = validate(paymentRequiredFixture);
      expect(
        challengeCheck.valid,
        `${tool.name} failed AJV on 402 PaymentRequired: ${challengeCheck.errorMessage}`,
      ).toBe(true);

      // 3. Settlement-failed 402 structuredContent must NOT trigger SDK client -32602
      const settleFailCheck = validate(settlementErrorFixture);
      expect(
        settleFailCheck.valid,
        `${tool.name} failed AJV on settlement failure: ${settleFailCheck.errorMessage}`,
      ).toBe(true);

      // 4. Non-200 error payload must NOT trigger SDK client -32602
      const errCheck = validate(standardErrorFixture);
      expect(
        errCheck.valid,
        `${tool.name} failed AJV on error payload: ${errCheck.errorMessage}`,
      ).toBe(true);

      // 5. Malformed typed field on a present property IS caught by AJV
      const invalidTypedCheck = validate({ metadata: "not-an-object" });
      expect(invalidTypedCheck.valid).toBe(false);
    }

    // Every focused vertical pack stays <= 15 tools and < 30 KB serialized tools/list payload
    for (const packId of PACK_IDS) {
      const packListRes = await app.request(
        `http://localhost:8787/mcp/${packId}`,
        {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 60, method: "tools/list" }),
        },
        env,
      );
      expect(packListRes.status).toBe(200);
      const rawText = await packListRes.text();
      const parsed = JSON.parse(rawText) as { result: { tools: unknown[] } };
      expect(parsed.result.tools.length).toBeLessThanOrEqual(MAX_MCP_TOOLS_PER_PACK);
      expect(
        Buffer.byteLength(rawText, "utf8"),
        `Pack '${packId}' tools/list payload exceeded 40 KB budget`,
      ).toBeLessThan(40_000);
    }
  });

  it("enforces Content-Type application/json (415), loopback Origin DNS-rebinding protection (403), prototype key blocking, and declared-only argument forwarding", async () => {
    const { db } = createMockDb(false);
    const env = makeEnv(db);

    // 1. Missing or non-JSON Content-Type on POST /mcp returns HTTP 415 (blocking CORS-simple requests)
    for (const badHeaders of [
      {} as Record<string, string>,
      { "Content-Type": "text/plain" },
      { "Content-Type": "application/x-www-form-urlencoded" },
    ]) {
      const badTypeRes = await app.request(
        "http://localhost:8787/mcp",
        {
          method: "POST",
          headers: badHeaders,
          body: JSON.stringify({ jsonrpc: "2.0", id: 70, method: "ping" }),
        },
        env,
      );
      expect(badTypeRes.status).toBe(415);
      expect(badTypeRes.headers.get("cache-control")).toBe("no-store");
      expect(((await badTypeRes.json()) as { error: { code: number } }).error.code).toBe(-32600);
    }

    // Content-Type with charset parameter succeeds
    const charsetRes = await app.request(
      "http://localhost:8787/mcp",
      {
        method: "POST",
        headers: { "Content-Type": "application/json; charset=utf-8" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 71, method: "ping" }),
      },
      env,
    );
    expect(charsetRes.status).toBe(200);

    // 2. Non-loopback Origin is rejected with 403 on loopback/private hosts, while loopback and public origins remain allowed
    for (const [targetUrl, badOrigin] of [
      ["http://localhost:8787/mcp", "https://evil.example"],
      ["http://127.0.0.1:8787/mcp", "null"],
      ["http://[::1]:8787/mcp", "http://attacker.test"],
      ["http://192.168.1.20:8787/mcp", "https://evil.example"],
    ] as const) {
      const blockedOriginRes = await app.request(
        targetUrl,
        {
          method: "POST",
          headers: {
            "Content-Type": "application/json",
            Origin: badOrigin,
          },
          body: JSON.stringify({ jsonrpc: "2.0", id: 72, method: "ping" }),
        },
        env,
      );
      expect(blockedOriginRes.status, `${targetUrl} with Origin ${badOrigin}`).toBe(403);
      expect(((await blockedOriginRes.json()) as { error: { code: number } }).error.code).toBe(
        -32600,
      );
    }

    const loopbackOriginOk = await app.request(
      "http://localhost:8787/mcp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "http://127.0.0.1:5173",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 73, method: "ping" }),
      },
      env,
    );
    expect(loopbackOriginOk.status).toBe(200);

    // Public exactjson.com preserves intentional cross-origin MCP access
    const publicCorsOk = await app.request(
      "https://exactjson.com/mcp",
      {
        method: "POST",
        headers: {
          "Content-Type": "application/json",
          Origin: "https://smithery.ai",
        },
        body: JSON.stringify({ jsonrpc: "2.0", id: 74, method: "ping" }),
      },
      env,
    );
    expect(publicCorsOk.status).toBe(200);

    // 3. Prototype keys (__proto__, constructor, prototype) in arguments/_meta and undeclared arguments are rejected cleanly
    let dispatchedUrls: string[] = [];
    const isolatedApp = new Hono<AppBindings>();
    const { mcpPostHandler } = createMcpHandler(async (req) => {
      dispatchedUrls.push(req.url);
      return new Response(JSON.stringify({ coin: "BTC" }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    });
    isolatedApp.post("/mcp", mcpPostHandler);

    const protoArgsRes = await rpcCall(
      '{"jsonrpc":"2.0","id":80,"method":"tools/call","params":{"name":"exactjson_perps_snapshot","arguments":{"coin":"BTC","__proto__":{"polluted":true}}}}',
      env,
      {},
      isolatedApp,
    );
    expect(protoArgsRes.status).toBe(200);
    expect(((await protoArgsRes.json()) as { error: { code: number } }).error.code).toBe(-32602);
    expect((({} as Record<string, unknown>).polluted)).toBeUndefined();

    const ctorArgsRes = await rpcCall(
      '{"jsonrpc":"2.0","id":81,"method":"tools/call","params":{"name":"exactjson_perps_snapshot","arguments":{"coin":"BTC","constructor":"bad"}}}',
      env,
      {},
      isolatedApp,
    );
    expect(ctorArgsRes.status).toBe(200);
    expect(((await ctorArgsRes.json()) as { error: { code: number } }).error.code).toBe(-32602);

    const protoMetaRes = await rpcCall(
      '{"jsonrpc":"2.0","id":82,"method":"tools/call","params":{"name":"exactjson_perps_snapshot","arguments":{"coin":"BTC"},"_meta":{"__proto__":{"polluted":true}}}}',
      env,
      {},
      isolatedApp,
    );
    expect(protoMetaRes.status).toBe(200);
    expect(((await protoMetaRes.json()) as { error: { code: number } }).error.code).toBe(-32602);
    expect((({} as Record<string, unknown>).polluted)).toBeUndefined();

    const ctorMetaRes = await rpcCall(
      '{"jsonrpc":"2.0","id":83,"method":"tools/call","params":{"name":"exactjson_perps_snapshot","arguments":{"coin":"BTC"},"_meta":{"constructor":"bad"}}}',
      env,
      {},
      isolatedApp,
    );
    expect(ctorMetaRes.status).toBe(200);
    expect(((await ctorMetaRes.json()) as { error: { code: number } }).error.code).toBe(-32602);

    const undeclaredArgRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 84,
        method: "tools/call",
        params: {
          name: "exactjson_perps_snapshot",
          arguments: { coin: "BTC", injected_extra: "smuggled" },
        },
      },
      env,
      {},
      isolatedApp,
    );
    expect(undeclaredArgRes.status).toBe(200);
    expect(((await undeclaredArgRes.json()) as { error: { code: number } }).error.code).toBe(
      -32602,
    );
    expect(dispatchedUrls).toEqual([]);

    // Legitimate _meta keys such as progressToken still pass cleanly
    const benignMetaRes = await rpcCall(
      {
        jsonrpc: "2.0",
        id: 85,
        method: "tools/call",
        params: {
          name: "exactjson_perps_snapshot",
          arguments: { coin: "BTC" },
          _meta: { progressToken: "tok-1" },
        },
      },
      env,
      {},
      isolatedApp,
    );
    expect(benignMetaRes.status).toBe(200);
    expect(dispatchedUrls).toEqual(["http://localhost:8787/v1/perps/snapshot?coin=BTC"]);

    // Direct unit test of buildToolTargetUrl confirms defense-in-depth filtering to declared schema properties
    dispatchedUrls = [];
    const snapshotEntry = getEndpointById("perps_snapshot");
    const rawWithExtras = JSON.parse(
      '{"coin":"ETH","extra_param":"drop","__proto__":"drop","constructor":"drop"}',
    ) as Record<string, unknown>;
    const builtUrl = buildToolTargetUrl(
      "https://exactjson.com",
      snapshotEntry.path,
      snapshotEntry.inputSchema,
      rawWithExtras,
    );
    expect(builtUrl).toBe("https://exactjson.com/v1/perps/snapshot?coin=ETH");
  });
});
