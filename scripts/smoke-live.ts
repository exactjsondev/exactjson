import { CATALOG, SERVICE_VERSION, getActivePacks, getPackEndpoints } from "../src/config/catalog";
import { decodeBase64Json } from "../src/lib/headers";

interface CheckResult {
  name: string;
  ok: boolean;
  detail: string;
}

function assert(cond: boolean, detail: string): void {
  if (!cond) {
    throw new Error(detail);
  }
}

async function runCheck(name: string, fn: () => Promise<string>): Promise<CheckResult> {
  try {
    const detail = await fn();
    return { name, ok: true, detail };
  } catch (err) {
    return {
      name,
      ok: false,
      detail: err instanceof Error ? err.message : String(err),
    };
  }
}

async function main() {
  const urlArg = process.argv
    .slice(2)
    .find((a: string) => a.startsWith("http://") || a.startsWith("https://"));
  const baseUrl = (urlArg ?? "https://exactjson.com").replace(/\/+$/, "");
  const results: CheckResult[] = [];

  results.push(
    await runCheck("GET /health", async () => {
      const res = await fetch(`${baseUrl}/health`, {
        headers: { Accept: "application/json" },
        signal: AbortSignal.timeout(10_000),
      });
      assert(res.status === 200, `Expected 200, got ${res.status}`);
      const json = (await res.json()) as { status?: string; version?: string; paused?: boolean };
      assert(json.status === "ok", `Unexpected status=${json.status}`);
      assert(json.version === SERVICE_VERSION, `Expected version=${SERVICE_VERSION}, got ${json.version}`);
      assert(json.paused === false, `Service is paused (${String(json.paused)})`);
      return `200 ok (v${json.version}, paused=false)`;
    })
  );

  results.push(
    await runCheck("GET / & /setup content negotiation & HTML security headers", async () => {
      const [htmlRes, mdRes, jsonRes, setupHtmlRes, setupMdRes] = await Promise.all([
        fetch(`${baseUrl}/`, { headers: { Accept: "text/html" }, signal: AbortSignal.timeout(10_000) }),
        fetch(`${baseUrl}/`, { headers: { Accept: "text/markdown" }, signal: AbortSignal.timeout(10_000) }),
        fetch(`${baseUrl}/`, { headers: { Accept: "application/json" }, signal: AbortSignal.timeout(10_000) }),
        fetch(`${baseUrl}/setup`, { headers: { Accept: "text/html" }, signal: AbortSignal.timeout(10_000) }),
        fetch(`${baseUrl}/setup`, { headers: { Accept: "text/markdown" }, signal: AbortSignal.timeout(10_000) }),
      ]);
      assert(htmlRes.status === 200, `HTML status=${htmlRes.status}`);
      assert((htmlRes.headers.get("content-type") ?? "").includes("text/html"), "Missing text/html");
      assert((htmlRes.headers.get("vary") ?? "").includes("Accept"), "Missing Vary: Accept");
      assert(
        Boolean(htmlRes.headers.get("strict-transport-security")),
        "Missing Strict-Transport-Security"
      );
      assert(Boolean(htmlRes.headers.get("permissions-policy")), "Missing Permissions-Policy");
      assert(htmlRes.headers.get("x-frame-options") === "DENY", "Missing X-Frame-Options: DENY");
      assert(
        (htmlRes.headers.get("content-security-policy") ?? "").includes("default-src 'none'"),
        "Missing strict CSP"
      );

      assert(mdRes.status === 200, `Markdown status=${mdRes.status}`);
      assert((mdRes.headers.get("content-type") ?? "").includes("text/markdown"), "Missing text/markdown");
      assert((mdRes.headers.get("vary") ?? "").includes("Accept"), "Missing Vary: Accept on markdown");

      assert(jsonRes.status === 200, `JSON status=${jsonRes.status}`);
      assert((jsonRes.headers.get("content-type") ?? "").includes("application/json"), "Missing application/json");

      assert(setupHtmlRes.status === 200, `/setup HTML status=${setupHtmlRes.status}`);
      assert((setupHtmlRes.headers.get("content-type") ?? "").includes("text/html"), "/setup missing text/html");
      assert((setupHtmlRes.headers.get("vary") ?? "").includes("Accept"), "/setup missing Vary: Accept");
      assert(
        (setupHtmlRes.headers.get("content-security-policy") ?? "").includes("default-src 'none'"),
        "/setup missing strict CSP"
      );
      assert(setupMdRes.status === 200, `/setup Markdown status=${setupMdRes.status}`);
      assert((setupMdRes.headers.get("content-type") ?? "").includes("text/markdown"), "/setup missing text/markdown");
      return "HTML + Markdown + JSON + /setup + Vary + HSTS + CSP ok";
    })
  );

  const discoveryPaths = [
    "/.well-known/x402",
    "/.well-known/x402.json",
    "/.well-known/api-catalog",
    "/.well-known/mcp/server-card.json",
    "/.well-known/agent-card.json",
    "/.well-known/security.txt",
    "/openapi.json",
    "/llms.txt",
    "/sitemap.xml",
    "/robots.txt",
    "/terms",
    "/terms.md",
    "/privacy",
    "/attributions",
  ];

  results.push(
    await runCheck(`Discovery endpoints (${discoveryPaths.length})`, async () => {
      const responses = await Promise.all(
        discoveryPaths.map(async (path) => {
          const res = await fetch(`${baseUrl}${path}`, { signal: AbortSignal.timeout(10_000) });
          return { path, status: res.status };
        })
      );
      const bad = responses.filter((r) => r.status !== 200);
      assert(bad.length === 0, `Non-200 discovery routes: ${JSON.stringify(bad)}`);
      return `${responses.length}/${responses.length} returned 200`;
    })
  );

  results.push(
    await runCheck("POST /mcp initialize, tools/list, and 413 body limit", async () => {
      const initRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: { protocolVersion: "2025-11-25", capabilities: {}, clientInfo: { name: "smoke", version: "1.0" } },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      assert(initRes.status === 200, `initialize status=${initRes.status}`);

      const listRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" }),
        signal: AbortSignal.timeout(10_000),
      });
      assert(listRes.status === 200, `tools/list status=${listRes.status}`);
      const expectedDefaultTools = getPackEndpoints(["markets"]).length + 2;
      const listJson = (await listRes.json()) as {
        result?: { tools?: Array<{ name?: string; outputSchema?: unknown }> };
      };
      const toolCount = listJson.result?.tools?.length ?? 0;
      assert(
        toolCount === expectedDefaultTools,
        `Expected ${expectedDefaultTools} default MCP tools on /mcp, got ${toolCount}`
      );
      assert(
        (listJson.result?.tools ?? []).every((t) => Boolean(t.outputSchema)),
        "Expected every default MCP tool on /mcp to expose outputSchema"
      );

      const allRes = await fetch(`${baseUrl}/mcp/all`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 4, method: "tools/list" }),
        signal: AbortSignal.timeout(10_000),
      });
      assert(allRes.status === 200, `/mcp/all tools/list status=${allRes.status}`);
      const allJson = (await allRes.json()) as {
        result?: { tools?: Array<{ name?: string; outputSchema?: unknown }> };
      };
      const allToolCount = allJson.result?.tools?.length ?? 0;
      assert(
        allToolCount === CATALOG.length + 2,
        `Expected ${CATALOG.length + 2} MCP tools on /mcp/all, got ${allToolCount}`
      );
      assert(
        (allJson.result?.tools ?? []).every((t) => Boolean(t.outputSchema)),
        "Expected every tool on /mcp/all to expose outputSchema"
      );

      const catalogRes = await fetch(`${baseUrl}/mcp/commerce`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({
          jsonrpc: "2.0",
          id: 5,
          method: "tools/call",
          params: { name: "exactjson_catalog", arguments: { pack: "commerce", query: "vat" } },
        }),
        signal: AbortSignal.timeout(10_000),
      });
      assert(catalogRes.status === 200, `exactjson_catalog status=${catalogRes.status}`);
      const catalogJson = (await catalogRes.json()) as {
        result?: { isError?: boolean; structuredContent?: { matched_count?: number } };
      };
      assert(
        catalogJson.result?.isError === false &&
          catalogJson.result?.structuredContent?.matched_count === 1,
        `Unexpected exactjson_catalog response: ${JSON.stringify(catalogJson)}`
      );

      for (const pack of getActivePacks()) {
        const packRes = await fetch(`${baseUrl}${pack.mcpPath}`, {
          method: "POST",
          headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 10, method: "tools/list" }),
          signal: AbortSignal.timeout(10_000),
        });
        assert(packRes.status === 200, `${pack.mcpPath} tools/list status=${packRes.status}`);
        const packJson = (await packRes.json()) as { result?: { tools?: unknown[] } };
        const expectedPackTools = getPackEndpoints([pack.id]).length + 2;
        const actualPackTools = packJson.result?.tools?.length ?? 0;
        assert(
          actualPackTools === expectedPackTools,
          `Expected ${expectedPackTools} tools on ${pack.mcpPath}, got ${actualPackTools}`
        );
      }

      const hugeRes = await fetch(`${baseUrl}/mcp`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 3, params: { pad: "x".repeat(18_000) }, method: "ping" }),
        signal: AbortSignal.timeout(10_000),
      });
      assert(hugeRes.status === 413, `Expected 413 on oversized MCP body, got ${hugeRes.status}`);
      return `${toolCount} default tools, ${getActivePacks().length} active packs, ${allToolCount} total tools, 413 limit enforced`;
    })
  );

  results.push(
    await runCheck(`All ${CATALOG.length} /v1/* endpoints return 402 + PAYMENT-REQUIRED`, async () => {
      const checks = await Promise.all(
        CATALOG.map(async (entry) => {
          const qs = new URLSearchParams(entry.exampleQueryParams).toString();
          const res = await fetch(`${baseUrl}${entry.path}?${qs}`, {
            headers: { Accept: "application/json" },
            signal: AbortSignal.timeout(10_000),
          });
          const header = res.headers.get("PAYMENT-REQUIRED");
          const decoded = decodeBase64Json<{ x402Version?: number; accepts?: unknown[] }>(header);
          return {
            path: entry.path,
            status: res.status,
            cacheControl: res.headers.get("cache-control"),
            validHeader: Boolean(decoded && decoded.x402Version === 2 && (decoded.accepts?.length ?? 0) > 0),
          };
        })
      );
      const failed = checks.filter(
        (c) => c.status !== 402 || c.cacheControl !== "no-store" || !c.validHeader
      );
      assert(failed.length === 0, `Invalid 402 responses: ${JSON.stringify(failed)}`);
      return `${checks.length}/${checks.length} returned 402 + x402 V2 terms`;
    })
  );

  results.push(
    await runCheck("Retired dashboard routes return 404", async () => {
      const apiRes = await fetch(`${baseUrl}/dashboard/api/overview`, {
        signal: AbortSignal.timeout(10_000),
      });
      assert(apiRes.status === 404, `Expected 404 on /dashboard/api/overview, got ${apiRes.status}`);

      const htmlRes = await fetch(`${baseUrl}/dashboard`, {
        signal: AbortSignal.timeout(10_000),
      });
      assert(htmlRes.status === 404, `Expected 404 on /dashboard, got ${htmlRes.status}`);
      return "404 on /dashboard and /dashboard/api/overview ok";
    })
  );

  let failures = 0;
  console.log(`\nExactJSON $0 Live Smoke Check -> ${baseUrl}\n`);
  for (const r of results) {
    const icon = r.ok ? "PASS" : "FAIL";
    console.log(`[${icon}] ${r.name}: ${r.detail}`);
    if (!r.ok) failures += 1;
  }
  console.log(`\nSummary: ${results.length - failures}/${results.length} checks passed ($0.00 spent).`);

  if (failures > 0) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Smoke check crashed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
