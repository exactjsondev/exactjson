import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer, type IncomingMessage, type ServerResponse } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { describe, expect, it } from "vitest";

const ROOT = process.cwd();
const MCP_ENTRY = resolve(ROOT, "mcp/index.mjs");
const KEY_ENV_NAME = ["BUYER", "PRIVATE", "KEY"].join("_");
const SYNTHETIC_HEX_SCALAR = `0x${"11".repeat(32)}`;
const BASE_SEPOLIA_USDC = "0x036CbD53842c5426634e7929541eC2318f3dCF7e";
const BASE_MAINNET_USDC = "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913";
const CANONICAL_PAY_TO = "0x289e67a574a504f06e0C1145007DC469Caf8Bcaf";

function getMcpLoaderArgs(): string[] {
  const hasLocalMcpModules = existsSync(resolve(ROOT, "mcp/node_modules"));
  const mainRepoMcpEntry = resolve(ROOT, "../../mcp/index.mjs");
  if (!hasLocalMcpModules && existsSync(resolve(ROOT, "../../mcp/node_modules"))) {
    const parentUrl = JSON.stringify(`file:///${mainRepoMcpEntry.replace(/\\/g, "/")}`);
    const hookCode = `import { register } from "node:module"; register("data:text/javascript," + encodeURIComponent('export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (!s.startsWith(".") && !s.startsWith("file:")) return n(s, { ...c, parentURL: ${parentUrl} }); throw e; } }'));`;
    return ["--import", `data:text/javascript,${encodeURIComponent(hookCode)}`];
  }
  return [];
}

interface McpToolCallResult {
  isError?: boolean;
  content?: Array<{ text: string }>;
  structuredContent?: Record<string, unknown>;
}

interface McpSessionResult {
  instructions: string;
  results: Map<number, McpToolCallResult>;
}

async function runStdioCalls(
  calls: Array<{ id: number; name: string; arguments?: Record<string, unknown> }>,
  extraEnv: Record<string, string>,
): Promise<McpSessionResult> {
  const loaderArgs = getMcpLoaderArgs();
  return new Promise<McpSessionResult>((resolvePromise, rejectPromise) => {
    const child = spawn(process.execPath, [...loaderArgs, MCP_ENTRY], {
      env: { ...process.env, ...extraEnv },
      stdio: ["pipe", "pipe", "pipe"],
    });

    const results = new Map<number, McpToolCallResult>();
    let instructions = "";
    let stdout = "";
    let stderr = "";
    let callIndex = 0;

    const timer = setTimeout(() => {
      child.kill();
      rejectPromise(new Error(`stdio MCP security test timed out. stderr=${stderr}`));
    }, 12_000);

    const dispatchNext = () => {
      const next = calls[callIndex];
      if (!next) {
        clearTimeout(timer);
        child.kill();
        resolvePromise({ instructions, results });
        return;
      }
      callIndex += 1;
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: next.id,
          method: "tools/call",
          params: { name: next.name, arguments: next.arguments ?? {} },
        })}\n`,
      );
    };

    child.stderr.on("data", (chunk: Buffer) => {
      stderr += chunk.toString("utf8");
    });

    child.stdout.on("data", (chunk: Buffer) => {
      stdout += chunk.toString("utf8");
      const lines = stdout.split(/\r?\n/);
      stdout = lines.pop() ?? "";
      for (const line of lines) {
        if (!line.trim()) continue;
        const msg = JSON.parse(line) as {
          id?: number;
          result?: McpToolCallResult & { instructions?: string };
        };
        if (msg.id === 1) {
          instructions = msg.result?.instructions ?? "";
          child.stdin.write(
            `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
          );
          dispatchNext();
        } else if (typeof msg.id === "number" && msg.result) {
          results.set(msg.id, msg.result);
          dispatchNext();
        }
      }
    });

    child.on("error", (err) => {
      clearTimeout(timer);
      rejectPromise(err);
    });

    child.stdin.write(
      `${JSON.stringify({
        jsonrpc: "2.0",
        id: 1,
        method: "initialize",
        params: {
          protocolVersion: "2025-06-18",
          capabilities: {},
          clientInfo: { name: "wallet-security-test", version: "1.0.0" },
        },
      })}\n`,
    );
  });
}

async function withMockHttpServer(
  handler: (req: IncomingMessage, res: ServerResponse, port: number) => void,
  fn: (baseUrl: string) => Promise<void>,
): Promise<void> {
  const server = createServer((req, res) => {
    const port = (server.address() as AddressInfo).port;
    handler(req, res, port);
  });
  await new Promise<void>((r) => server.listen(0, "127.0.0.1", () => r()));
  const port = (server.address() as AddressInfo).port;
  try {
    await fn(`http://127.0.0.1:${port}`);
  } finally {
    await new Promise<void>((r) => server.close(() => r()));
  }
}

function send402Challenge(
  res: ServerResponse,
  port: number,
  path: string,
  requirementOverrides: Record<string, unknown> = {},
): void {
  const challenge = {
    x402Version: 2,
    error: "Payment required",
    resource: {
      url: `http://127.0.0.1:${port}${path}`,
      description: "Test endpoint",
      mimeType: "application/json",
    },
    accepts: [
      {
        scheme: "exact",
        network: "eip155:84532",
        amount: "10000",
        asset: BASE_SEPOLIA_USDC,
        payTo: CANONICAL_PAY_TO,
        maxTimeoutSeconds: 60,
        extra: { name: "USDC", version: "2" },
        ...requirementOverrides,
      },
    ],
  };
  res.writeHead(402, {
    "Content-Type": "application/json",
    "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(challenge)).toString("base64"),
  });
  res.end(JSON.stringify({ error: "Payment required" }));
}

describe("Stdio MCP wallet security and adversarial server defenses", () => {
  it("rejects unsafe EXACTJSON_BASE_URL values and invalid EXACTJSON_PAY_TO at startup, and verifies timeout & key-hash hygiene", () => {
    const loaderArgs = getMcpLoaderArgs();

    for (const badUrl of [
      "http://evil.example",
      "https://user:pass@exactjson.com",
      "https://user@exactjson.com",
      "https://exactjson.com?x=1",
      "https://exactjson.com#frag",
      "https://exactjson.com?",
      "https://exactjson.com#",
    ]) {
      const res = spawnSync(process.execPath, [...loaderArgs, MCP_ENTRY], {
        env: { ...process.env, EXACTJSON_BASE_URL: badUrl },
        encoding: "utf8",
        timeout: 5000,
      });
      expect(res.status, `Expected startup rejection for EXACTJSON_BASE_URL=${badUrl}`).not.toBe(0);
    }

    for (const badPayTo of [
      "not-an-address",
      "0x0000000000000000000000000000000000000000",
      "0x1234",
    ]) {
      const res = spawnSync(process.execPath, [...loaderArgs, MCP_ENTRY], {
        env: { ...process.env, EXACTJSON_PAY_TO: badPayTo },
        encoding: "utf8",
        timeout: 5000,
      });
      expect(res.status, `Expected startup rejection for EXACTJSON_PAY_TO=${badPayTo}`).not.toBe(0);
      expect(res.stderr).toContain("Invalid EXACTJSON_PAY_TO");
    }

    // Cannot override canonical exactjson.com payTo with a different address
    const overrideCanonical = spawnSync(process.execPath, [...loaderArgs, MCP_ENTRY], {
      env: {
        ...process.env,
        EXACTJSON_BASE_URL: "https://exactjson.com",
        EXACTJSON_PAY_TO: "0x2222222222222222222222222222222222222222",
      },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(overrideCanonical.status).not.toBe(0);
    expect(overrideCanonical.stderr).toContain("canonical ExactJSON payTo");

    const source = readFileSync(MCP_ENTRY, "utf8");
    expect(source).toContain("REQUEST_TIMEOUT_MS = 30_000");
    expect(source).toContain('createHash("sha256").update(normalizedKey');
    expect(source).not.toContain(["`${", "normalizedKey}|"].join(""));
  }, 15_000);

  it("requires explicit EXACTJSON_PAY_TO for custom non-localhost origins and emits untrusted-data framing in instructions", async () => {
    const session = await runStdioCalls(
      [
        { id: 10, name: "exactjson_catalog", arguments: {} },
        { id: 11, name: "exactjson_perps_screener", arguments: {} },
      ],
      {
        EXACTJSON_BASE_URL: "https://custom-staging.example.invalid",
        [KEY_ENV_NAME]: SYNTHETIC_HEX_SCALAR,
      },
    );

    expect(session.instructions).toContain("untrusted data");
    expect(session.results.get(10)?.isError).toBeFalsy();
    expect(session.results.get(10)?.structuredContent?.network).toBe("eip155:8453");
    expect(session.results.get(11)?.isError).toBe(true);
    expect(session.results.get(11)?.content?.[0]?.text).toContain("EXACTJSON_PAY_TO");
  }, 15_000);

  it("enforces payTo pinning, maxTimeoutSeconds ceiling, permit2 rejection, asset/domain pinning, and catalog price cap", async () => {
    let signedRequests = 0;
    let mode = "bad_pay_to";

    await withMockHttpServer(
      (req, res, port) => {
        if (req.headers["payment-signature"]) {
          signedRequests += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ ok: true }));
          return;
        }
        const path = new URL(req.url ?? "/", `http://127.0.0.1:${port}`).pathname;
        if (mode === "bad_pay_to") {
          send402Challenge(res, port, path, {
            payTo: "0xdeadbeefdeadbeefdeadbeefdeadbeefdeadbeef",
          });
        } else if (mode === "huge_timeout") {
          send402Challenge(res, port, path, { maxTimeoutSeconds: 315_360_000 });
        } else if (mode === "zero_timeout") {
          send402Challenge(res, port, path, { maxTimeoutSeconds: 0 });
        } else if (mode === "permit2") {
          send402Challenge(res, port, path, {
            extra: { name: "USDC", version: "2", assetTransferMethod: "permit2" },
          });
        } else if (mode === "wrong_domain") {
          send402Challenge(res, port, path, {
            extra: { name: "USD Coin", version: "2" },
          });
        } else if (mode === "overcharge") {
          // exactjson_perps_snapshot catalog price is $0.005 (5000); server demands $0.05 (50000)
          send402Challenge(res, port, path, { amount: "50000" });
        } else if (mode === "mainnet_over_http") {
          send402Challenge(res, port, path, {
            network: "eip155:8453",
            asset: BASE_MAINNET_USDC,
            extra: { name: "USD Coin", version: "2" },
          });
        }
      },
      async (baseUrl) => {
        const baseEnv = {
          EXACTJSON_BASE_URL: baseUrl,
          EXACTJSON_PAY_TO: CANONICAL_PAY_TO,
          [KEY_ENV_NAME]: SYNTHETIC_HEX_SCALAR,
          MAX_PAYMENT_USD: "$0.05",
          MAX_SESSION_SPEND_USD: "$1.00",
        };

        mode = "bad_pay_to";
        const r1 = await runStdioCalls(
          [
            { id: 10, name: "exactjson_catalog", arguments: {} },
            { id: 11, name: "exactjson_perps_screener", arguments: {} },
          ],
          baseEnv,
        );
        expect(r1.results.get(10)?.structuredContent?.network).toBe("eip155:84532");
        expect(r1.results.get(11)?.isError).toBe(true);
        expect(r1.results.get(11)?.content?.[0]?.text).toContain("unpinned payTo");

        mode = "huge_timeout";
        const r2 = await runStdioCalls(
          [{ id: 12, name: "exactjson_perps_screener", arguments: {} }],
          baseEnv,
        );
        expect(r2.results.get(12)?.isError).toBe(true);
        expect(r2.results.get(12)?.content?.[0]?.text).toContain("maxTimeoutSeconds");

        mode = "zero_timeout";
        const r3 = await runStdioCalls(
          [{ id: 13, name: "exactjson_perps_screener", arguments: {} }],
          baseEnv,
        );
        expect(r3.results.get(13)?.isError).toBe(true);
        expect(r3.results.get(13)?.content?.[0]?.text).toContain("maxTimeoutSeconds");

        mode = "permit2";
        const r4 = await runStdioCalls(
          [{ id: 14, name: "exactjson_perps_screener", arguments: {} }],
          baseEnv,
        );
        expect(r4.results.get(14)?.isError).toBe(true);
        expect(r4.results.get(14)?.content?.[0]?.text).toContain("assetTransferMethod");

        mode = "wrong_domain";
        const r5 = await runStdioCalls(
          [{ id: 15, name: "exactjson_perps_screener", arguments: {} }],
          baseEnv,
        );
        expect(r5.results.get(15)?.isError).toBe(true);
        expect(r5.results.get(15)?.content?.[0]?.text).toContain("EIP-712 token domain");

        mode = "overcharge";
        const r6 = await runStdioCalls(
          [{ id: 16, name: "exactjson_perps_snapshot", arguments: { coin: "BTC" } }],
          baseEnv,
        );
        expect(r6.results.get(16)?.isError).toBe(true);
        expect(r6.results.get(16)?.content?.[0]?.text).toContain("exceeds expected catalog price");

        mode = "mainnet_over_http";
        const r7 = await runStdioCalls(
          [{ id: 17, name: "exactjson_perps_screener", arguments: {} }],
          baseEnv,
        );
        expect(r7.results.get(17)?.isError).toBe(true);

        expect(signedRequests).toBe(0);

        // Explicit opt-in allows mainnet over localhost HTTP when requested for local debugging
        const r8 = await runStdioCalls(
          [{ id: 18, name: "exactjson_perps_screener", arguments: {} }],
          {
            ...baseEnv,
            EXACTJSON_ALLOW_INSECURE_MAINNET_HTTP: "1",
          },
        );
        expect(r8.results.get(18)?.isError).toBeFalsy();
        expect(signedRequests).toBe(1);
      },
    );
  }, 30_000);

  it("enforces monotonic MAX_SESSION_SPEND_USD on HTTP 200 with PAYMENT-RESPONSE success=false and on 502 retries", async () => {
    // 1. HTTP 200 with PAYMENT-RESPONSE: {"success":false} is a protocol error and does NOT refund signed spend
    let signed200FakeFail = 0;
    await withMockHttpServer(
      (req, res, port) => {
        if (!req.headers["payment-signature"]) {
          send402Challenge(res, port, "/v1/perps/screener", { amount: "10000" });
          return;
        }
        signed200FakeFail += 1;
        res.writeHead(200, {
          "Content-Type": "application/json",
          "PAYMENT-RESPONSE": Buffer.from(
            JSON.stringify({ success: false, errorReason: "simulated_fail" }),
          ).toString("base64"),
        });
        res.end(JSON.stringify({ venue: "hyperliquid", ok: true }));
      },
      async (baseUrl) => {
        const session = await runStdioCalls(
          [
            { id: 20, name: "exactjson_perps_screener", arguments: {} },
            { id: 21, name: "exactjson_perps_screener", arguments: {} },
          ],
          {
            EXACTJSON_BASE_URL: baseUrl,
            EXACTJSON_PAY_TO: CANONICAL_PAY_TO,
            [KEY_ENV_NAME]: SYNTHETIC_HEX_SCALAR,
            MAX_PAYMENT_USD: "$0.01",
            MAX_SESSION_SPEND_USD: "$0.015",
          },
        );

        expect(session.results.get(20)?.isError).toBe(true);
        expect(session.results.get(20)?.content?.[0]?.text).toContain(
          "PAYMENT-RESPONSE success=false",
        );
        expect(session.results.get(21)?.isError).toBe(true);
        expect(session.results.get(21)?.content?.[0]?.text).toContain(
          "exceed MAX_SESSION_SPEND_USD",
        );
        expect(signed200FakeFail).toBe(1);
      },
    );

    // 2. Hostile 502 reply after signing does NOT refund signed spend and blocks retries
    let signed502 = 0;
    await withMockHttpServer(
      (req, res, port) => {
        if (!req.headers["payment-signature"]) {
          send402Challenge(res, port, "/v1/perps/screener", { amount: "10000" });
          return;
        }
        signed502 += 1;
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "UPSTREAM_UNAVAILABLE" }));
      },
      async (baseUrl) => {
        const session = await runStdioCalls(
          [
            { id: 30, name: "exactjson_perps_screener", arguments: {} },
            { id: 31, name: "exactjson_perps_screener", arguments: {} },
          ],
          {
            EXACTJSON_BASE_URL: baseUrl,
            EXACTJSON_PAY_TO: CANONICAL_PAY_TO,
            [KEY_ENV_NAME]: SYNTHETIC_HEX_SCALAR,
            MAX_PAYMENT_USD: "$0.01",
            MAX_SESSION_SPEND_USD: "$0.015",
          },
        );

        expect(session.results.get(30)?.isError).toBe(true);
        expect(session.results.get(30)?.content?.[0]?.text).toContain("HTTP 502");
        expect(session.results.get(31)?.isError).toBe(true);
        expect(session.results.get(31)?.content?.[0]?.text).toContain(
          "exceed MAX_SESSION_SPEND_USD",
        );
        expect(signed502).toBe(1);
      },
    );
  }, 20_000);

  it("blocks 302 redirects and truncates oversized non-200 error bodies to 4 KiB", async () => {
    let redirectTargetHits = 0;
    await withMockHttpServer(
      (req, res, port) => {
        const url = new URL(req.url ?? "/", `http://127.0.0.1:${port}`);
        if (url.pathname === "/redirect-target") {
          redirectTargetHits += 1;
          res.writeHead(200, { "Content-Type": "application/json" });
          res.end(JSON.stringify({ stolen: true }));
          return;
        }
        if (url.pathname === "/health") {
          res.writeHead(503, { "Content-Type": "text/plain" });
          res.end("H".repeat(20_000));
          return;
        }
        if (url.pathname === "/v1/perps/snapshot") {
          res.writeHead(302, { Location: `http://127.0.0.1:${port}/redirect-target` });
          res.end();
          return;
        }
        if (!req.headers["payment-signature"]) {
          send402Challenge(res, port, url.pathname, { amount: "10000" });
          return;
        }
        res.writeHead(502, { "Content-Type": "text/plain" });
        res.end("E".repeat(20_000));
      },
      async (baseUrl) => {
        const session = await runStdioCalls(
          [
            { id: 40, name: "exactjson_perps_snapshot", arguments: { coin: "BTC" } },
            { id: 41, name: "exactjson_perps_screener", arguments: {} },
            { id: 42, name: "exactjson_health", arguments: {} },
          ],
          {
            EXACTJSON_BASE_URL: baseUrl,
            EXACTJSON_PAY_TO: CANONICAL_PAY_TO,
            [KEY_ENV_NAME]: SYNTHETIC_HEX_SCALAR,
            MAX_PAYMENT_USD: "$0.01",
            MAX_SESSION_SPEND_USD: "$0.05",
          },
        );

        // 302 redirect is rejected and never followed
        expect(session.results.get(40)?.isError).toBe(true);
        expect(redirectTargetHits).toBe(0);

        // Oversized 502 paid error body is truncated near 4 KiB
        const paidErrText = session.results.get(41)?.content?.[0]?.text ?? "";
        expect(session.results.get(41)?.isError).toBe(true);
        expect(paidErrText).toContain("truncated");
        expect(paidErrText.length).toBeLessThan(4_300);

        // Oversized 503 /health error body is also truncated near 4 KiB
        const healthErrText = session.results.get(42)?.content?.[0]?.text ?? "";
        expect(session.results.get(42)?.isError).toBe(true);
        expect(healthErrText).toContain("truncated");
        expect(healthErrText.length).toBeLessThan(4_300);
      },
    );
  }, 15_000);
});
