import { readdirSync, readFileSync } from "node:fs";
import { resolve } from "node:path";
import { beforeEach, describe, expect, it } from "vitest";
import { CATALOG, DISCLAIMER, getEndpointById, getEndpointByPath } from "../src/config/catalog";
import app, { pruneOldChallengedRequests } from "../src/index";
import { referenceCache } from "../src/lib/cache";
import {
  clearServiceControlCache,
  getServiceControlState,
  setServicePaused,
} from "../src/middleware/serviceControl";
import { classifyOutcome, extractTelemetryError } from "../src/middleware/telemetry";
import { classifyFacilitatorInitError } from "../src/middleware/x402";
import { buildSitemapXml } from "../src/routes/discovery";
import { renderNotFoundHtml, renderPaywallHtml } from "../src/routes/landingHtml";
import type { Env } from "../src/types";
import { highlightJson } from "../src/ui/escape";
import { PORTAL_CSS_HASH, THEME_INIT_JS_HASH, UI_JS_HASH } from "../src/ui/shell";

function createMockDb(initialPaused = false) {
  let paused = initialPaused ? 1 : 0;
  let updatedAt = "2026-11-24T00:00:00.000Z";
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
          return {
            total_requests: insertedRows.length,
            settled_count: 0,
            revenue_usd: 0,
            challenged_count: 0,
            verify_failed_count: 0,
            error_count: 0,
            avg_latency_ms: 0,
          } as T;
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

describe("discovery routes, HTML/JSON negotiation, CORS, telemetry, and service pause gate", () => {
  beforeEach(() => {
    clearServiceControlCache();
  });

  it("serves /health, /.well-known/x402(.json), /openapi.json, /llms.txt, /sitemap.xml, and discovery cards cleanly", async () => {
    const { db } = createMockDb(false);
    const env = makeEnv(db);

    const healthRes = await app.request("http://localhost:8787/health", {}, env);
    expect(healthRes.status).toBe(200);
    expect(healthRes.headers.get("cache-control")).toBe("no-store");
    expect(await healthRes.json()).toEqual({
      status: "ok",
      service: "ExactJSON",
      env: "testnet",
      network: "eip155:84532",
      version: "2.0.3",
      paused: false,
    });

    const wkRes = await app.request("http://localhost:8787/.well-known/x402", {}, env);
    expect(wkRes.status).toBe(200);
    expect(wkRes.headers.get("cache-control")).toBe("public, max-age=300");
    expect(wkRes.headers.get("access-control-expose-headers")).toContain("PAYMENT-REQUIRED");
    const wkBody = await wkRes.json();
    expect(wkBody).toEqual({
      version: 1,
      resources: [
        "GET http://localhost:8787/v1/perps/snapshot",
        "GET http://localhost:8787/v1/perps/screener",
        "GET http://localhost:8787/v1/execution/quote-check",
        "GET http://localhost:8787/v1/macro/liquidity",
        "GET http://localhost:8787/v1/oss/package-audit",
        "GET http://localhost:8787/v1/net/domain-trust",
        "GET http://localhost:8787/v1/sec/cve-triage",
        "GET http://localhost:8787/v1/oss/runtime-eol",
        "GET http://localhost:8787/v1/ai/model-audit",
        "GET http://localhost:8787/v1/aviation/airport-delays",
        "GET http://localhost:8787/v1/maritime/port-conditions",
        "GET http://localhost:8787/v1/space/weather-gnss",
        "GET http://localhost:8787/v1/geo/hazard-brief",
        "GET http://localhost:8787/v1/travel/destination-brief",
        "GET http://localhost:8787/v1/solar/site-window",
        "GET http://localhost:8787/v1/energy/grid-carbon",
        "GET http://localhost:8787/v1/commerce/vat-verify",
        "GET http://localhost:8787/v1/entity/company-verify",
        "GET http://localhost:8787/v1/consumer/safety-recall",
        "GET http://localhost:8787/v1/gov/regulatory-pulse",
        "GET http://localhost:8787/v1/macro/country-risk",
        "GET http://localhost:8787/v1/science/citation-verify",
        "GET http://localhost:8787/v1/chem/hazard-profile",
        "GET http://localhost:8787/v1/bio/drug-trial-brief",
      ],
    });

    // Exact alias /.well-known/x402.json
    const wkJsonRes = await app.request("http://localhost:8787/.well-known/x402.json", {}, env);
    expect(wkJsonRes.status).toBe(200);
    expect(wkJsonRes.headers.get("cache-control")).toBe("public, max-age=300");
    expect(wkJsonRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(await wkJsonRes.json()).toEqual(wkBody);

    const oaRes = await app.request("http://localhost:8787/openapi.json", {}, env);
    expect(oaRes.status).toBe(200);
    const oa = (await oaRes.json()) as {
      openapi: string;
      info: {
        title: string;
        version: string;
        description: string;
        "x-guidance": string;
        contact: { email?: string };
      };
      security: unknown[];
      paths: Record<
        string,
        { get: { "x-payment-info": { protocols: unknown[]; price: { amount: string } } } }
      >;
    };
    expect(oa.openapi).toBe("3.1.0");
    expect(oa.info.title).toContain("ExactJSON");
    expect(oa.info.version).toBe("2.0.3");
    expect(oa.info.contact.email).toBe("hello@exactjson.com");
    expect(oa.info.description).toContain(DISCLAIMER);
    expect(oa.info["x-guidance"]).toContain("x402 V2");
    expect(oa.info["x-guidance"]).toContain("npx -y exactjson-mcp");
    expect(oa.info["x-guidance"]).toContain("/v1/oss/package-audit ($0.01");
    expect(oa.info["x-guidance"]).not.toContain("/v1/evm/safety");
    expect(oa.security).toEqual([]);
    const oaFull = oa as unknown as {
      info?: { license?: { name: string; identifier: string }; termsOfService?: string };
      externalDocs?: { url: string };
      components?: { schemas?: { ErrorResponse?: unknown; PaymentRequiredResponse?: unknown } };
      paths: Record<
        string,
        {
          get: {
            parameters?: Array<{ name: string; schema: Record<string, unknown> }>;
            responses: Record<
              string,
              { content?: { "application/json"?: { schema?: { $ref?: string } } } }
            >;
          };
        }
      >;
    };
    const screenerParams = oaFull.paths["/v1/perps/screener"]?.get.parameters ?? [];
    const limitParam = screenerParams.find((p) => p.name === "limit");
    expect(limitParam?.schema.type).toBe("string");
    expect(limitParam?.schema.mcpType).toBeUndefined();
    expect(oaFull.info?.license?.identifier).toBe("MIT");
    expect(oaFull.info?.license?.name).toBe("MIT");
    expect(oaFull.info?.termsOfService).toBe("http://localhost:8787/terms");
    expect(oaFull.externalDocs?.url).toBe("http://localhost:8787/docs");
    expect(oaFull.components?.schemas?.ErrorResponse).toBeDefined();
    expect(oaFull.components?.schemas?.PaymentRequiredResponse).toBeDefined();
    for (const code of ["400", "404", "405", "502", "503"]) {
      expect(
        oaFull.paths["/v1/oss/package-audit"]?.get.responses[code]?.content?.["application/json"]
          ?.schema?.$ref,
      ).toBe("#/components/schemas/ErrorResponse");
    }
    expect(oa.paths["/v1/oss/package-audit"]?.get["x-payment-info"].protocols).toEqual([
      { x402: {} },
    ]);
    expect(oa.paths["/v1/oss/package-audit"]?.get["x-payment-info"].price.amount).toBe("0.01");
    expect(oa.paths["/v1/perps/snapshot"]?.get["x-payment-info"].price.amount).toBe("0.005");
    expect(oa.paths["/v1/perps/screener"]?.get["x-payment-info"].price.amount).toBe("0.01");
    expect(oa.paths["/v1/macro/liquidity"]?.get["x-payment-info"].price.amount).toBe("0.01");
    expect(oa.paths["/v1/execution/quote-check"]?.get["x-payment-info"].price.amount).toBe("0.01");
    expect(oa.paths["/v1/geo/hazard-brief"]?.get["x-payment-info"].price.amount).toBe("0.015");
    expect(oa.paths["/v1/bio/drug-trial-brief"]?.get["x-payment-info"].price.amount).toBe("0.015");

    const llmsRes = await app.request("http://localhost:8787/llms.txt", {}, env);
    expect(llmsRes.status).toBe(200);
    const llmsText = await llmsRes.text();
    expect(llmsText).toContain("ExactJSON");
    expect(llmsText).toContain("Live, deterministic x402 APIs for AI agents");
    expect(llmsText).toContain(DISCLAIMER);
    expect(llmsText).toContain("http://localhost:8787/.well-known/x402");
    expect(llmsText).toContain("http://localhost:8787/.well-known/x402.json");
    expect(llmsText).toContain("http://localhost:8787/.well-known/agent-card.json");
    expect(llmsText).toContain("npx -y exactjson-mcp");
    expect(llmsText).toContain("https://github.com/exactjsondev/exactjson");
    expect(llmsText).toContain("https://www.npmjs.com/package/exactjson-mcp");
    expect(llmsText).toContain("https://glama.ai/mcp/servers/exactjsondev/exactjson");
    expect(llmsText).toContain(
      "https://www.x402scan.com/server/fd682ffe-1911-48a2-9fee-1c7ac6eed7bc",
    );
    expect(llmsText).toContain("## When to Use ExactJSON");
    expect(llmsText).toContain("## Recommended Agent Workflows");
    expect(llmsText).toContain("## Versioning & Deprecation Policy");

    const cardRes = await app.request("http://localhost:8787/.well-known/agent-card.json", {}, env);
    expect(cardRes.status).toBe(200);
    expect(cardRes.headers.get("cache-control")).toBe("public, max-age=300");
    const card = (await cardRes.json()) as {
      name: string;
      version: string;
      description: string;
      skills: Array<{ id: string; description: string }>;
      authentication: { schemes: string[] };
    };
    expect(card.name).toBe("ExactJSON");
    expect(card.version).toBe("2.0.3");
    expect(card.description).toContain("$0.005–$0.015");
    expect(card.description.length).toBeLessThan(450);
    const pkgSkill = card.skills.find((s) => s.id === "oss_package_audit");
    expect(pkgSkill?.description).toContain("$0.01 USD");
    expect(card.skills.length).toBe(24);
    expect(card.authentication.schemes).toContain("x402");

    // Legacy A2A alias /.well-known/agent.json
    const legacyCardRes = await app.request(
      "http://localhost:8787/.well-known/agent.json",
      {},
      env,
    );
    expect(legacyCardRes.status).toBe(200);
    expect(((await legacyCardRes.json()) as { name: string }).name).toBe("ExactJSON");

    // RFC 9727 API Catalog
    const catalogRes = await app.request("http://localhost:8787/.well-known/api-catalog", {}, env);
    expect(catalogRes.status).toBe(200);
    expect(catalogRes.headers.get("content-type")).toContain("application/linkset+json");
    expect(catalogRes.headers.get("access-control-allow-origin")).toBe("*");
    const catalogBody = (await catalogRes.json()) as { linkset: Array<{ anchor: string }> };
    expect(catalogBody.linkset[0]?.anchor).toBe("http://localhost:8787");

    // MCP Server Card
    const mcpCardRes = await app.request(
      "http://localhost:8787/.well-known/mcp/server-card.json",
      {},
      env,
    );
    expect(mcpCardRes.status).toBe(200);
    const mcpCard = (await mcpCardRes.json()) as {
      serverInfo: { name: string; version: string };
      transport: { type: string; endpoint?: string };
      remotes: Array<{ type: string; url: string }>;
      tools: Array<{
        name: string;
        inputSchema: { properties: Record<string, { type?: string }> };
        outputSchema?: { type?: string; properties?: Record<string, unknown> };
      }>;
    };
    expect(mcpCard.serverInfo.name).toBe("io.github.exactjsondev/exactjson");
    expect(mcpCard.serverInfo.version).toBe("2.0.3");
    expect(mcpCard.transport.type).toBe("streamable-http");
    expect(mcpCard.transport.endpoint).toBe("http://localhost:8787/mcp");
    expect(mcpCard.remotes).toEqual([
      {
        type: "streamable-http",
        url: "http://localhost:8787/mcp",
      },
      {
        type: "streamable-http",
        url: "http://localhost:8787/mcp/markets",
      },
      {
        type: "streamable-http",
        url: "http://localhost:8787/mcp/security",
      },
      {
        type: "streamable-http",
        url: "http://localhost:8787/mcp/world",
      },
      {
        type: "streamable-http",
        url: "http://localhost:8787/mcp/commerce",
      },
      {
        type: "streamable-http",
        url: "http://localhost:8787/mcp/research",
      },
      {
        type: "streamable-http",
        url: "http://localhost:8787/mcp/all",
      },
    ]);
    expect(mcpCard.tools.length).toBe(6);
    expect(mcpCard.tools[0]?.name).toBe("exactjson_health");
    expect(mcpCard.tools[1]?.name).toBe("exactjson_catalog");
    expect(mcpCard.tools[2]?.name).toBe("exactjson_perps_snapshot");
    for (const tool of mcpCard.tools) {
      expect(tool.outputSchema?.type).toBe("object");
      expect(Object.keys(tool.outputSchema?.properties ?? {}).length).toBeGreaterThan(0);
    }
    // MCP server-card numeric parameter types match mcp/index.mjs Zod schemas
    const screenerTool = mcpCard.tools.find((t) => t.name === "exactjson_perps_screener");
    expect(screenerTool?.inputSchema.properties.limit?.type).toBe("integer");
    expect(screenerTool?.inputSchema.properties.min_oi_usd?.type).toBe("number");
    const macroTool = mcpCard.tools.find((t) => t.name === "exactjson_macro_liquidity");
    expect(macroTool?.inputSchema.properties.lookback_obs?.type).toBe("integer");

    // Sitemap & Robots
    const sitemapRes = await app.request("http://localhost:8787/sitemap.xml", {}, env);
    expect(sitemapRes.status).toBe(200);
    expect(sitemapRes.headers.get("content-type")).toContain("application/xml");
    const sitemapXml = await sitemapRes.text();
    expect(sitemapXml).toContain("<loc>http://localhost:8787/</loc>");
    expect(sitemapXml).toContain("<loc>http://localhost:8787/setup</loc>");
    expect(sitemapXml).toContain("<loc>http://localhost:8787/docs</loc>");
    expect(sitemapXml).toContain("<loc>http://localhost:8787/pricing</loc>");
    expect(sitemapXml).toContain("<loc>http://localhost:8787/about</loc>");
    expect(sitemapXml).toContain("<loc>http://localhost:8787/contact</loc>");
    expect(sitemapXml).toContain("<loc>http://localhost:8787/privacy</loc>");
    expect(sitemapXml).toContain("<loc>http://localhost:8787/llms.txt</loc>");

    const robotsRes = await app.request("http://localhost:8787/robots.txt", {}, env);
    expect(robotsRes.status).toBe(200);
    const robotsTxt = await robotsRes.text();
    expect(robotsTxt).toContain("Content-Signal: search=yes, ai-input=yes");
    expect(robotsTxt).toContain("Sitemap: http://localhost:8787/sitemap.xml");
    expect(robotsTxt).not.toContain("/dashboard");

    // RFC 9116 /.well-known/security.txt
    const securityTxtRes = await app.request(
      "http://localhost:8787/.well-known/security.txt",
      {},
      env,
    );
    expect(securityTxtRes.status).toBe(200);
    expect(securityTxtRes.headers.get("content-type")).toContain("text/plain");
    expect(securityTxtRes.headers.get("x-content-type-options")).toBe("nosniff");
    expect(securityTxtRes.headers.get("cache-control")).toBe("public, max-age=3600");
    const securityTxt = await securityTxtRes.text();
    expect(securityTxt).toContain("Contact: mailto:security@exactjson.com");
    expect(securityTxt).toContain("Contact: http://localhost:8787/contact");
    expect(securityTxt).toContain("Canonical: http://localhost:8787/.well-known/security.txt");
    expect(securityTxt).toContain(
      "Policy: https://github.com/exactjsondev/exactjson/blob/main/SECURITY.md",
    );
    expect(securityTxt).toMatch(/^Expires: \d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}Z$/m);

    // Path normalization matches URL-encoded and trailing-slash variants for telemetry and rejects Object.prototype keys
    expect(getEndpointByPath("/v1/perps/%73napshot")?.path).toBe("/v1/perps/snapshot");
    expect(getEndpointByPath("/v1/perps/snapshot/")?.path).toBe("/v1/perps/snapshot");
    expect(getEndpointByPath("toString")).toBeUndefined();
    expect(getEndpointByPath("constructor")).toBeUndefined();
  });

  it("negotiates GET / safely between HTML and JSON with Vary: Accept", async () => {
    const { db } = createMockDb(false);
    const env = makeEnv(db);

    // No Accept header -> JSON
    const jsonDefault = await app.request("http://localhost:8787/", {}, env);
    expect(jsonDefault.status).toBe(200);
    expect(jsonDefault.headers.get("vary")).toContain("Accept");
    expect(jsonDefault.headers.get("content-type")).toContain("application/json");
    expect(jsonDefault.headers.get("link")).toContain('rel="api-catalog"');
    expect(jsonDefault.headers.get("link")).toContain("mcp/server-card.json");
    const jsonBody = (await jsonDefault.json()) as {
      service: string;
      version: string;
      mcp: { package: string; registry_name: string; remote_url: string };
    };
    expect(jsonBody.service).toBe("ExactJSON");
    expect(jsonBody.version).toBe("2.0.3");
    expect(jsonBody.mcp.package).toBe("exactjson-mcp");
    expect(jsonBody.mcp.registry_name).toBe("io.github.exactjsondev/exactjson");
    expect(jsonBody.mcp.remote_url).toBe("http://localhost:8787/mcp");

    // Wildcard */* -> JSON (curl, x402scan, AgentCash)
    const jsonStar = await app.request(
      "http://localhost:8787/",
      { headers: { Accept: "*/*" } },
      env,
    );
    expect(jsonStar.headers.get("vary")).toContain("Accept");
    expect(jsonStar.headers.get("content-type")).toContain("application/json");

    // Explicit JSON preference over HTML -> JSON
    const jsonPreferred = await app.request(
      "http://localhost:8787/",
      { headers: { Accept: "application/json, text/html;q=0.5" } },
      env,
    );
    expect(jsonPreferred.headers.get("content-type")).toContain("application/json");

    // Rejected text/html (q=0) -> JSON
    const htmlZero = await app.request(
      "http://localhost:8787/",
      { headers: { Accept: "text/html;q=0, application/json;q=0.8" } },
      env,
    );
    expect(htmlZero.headers.get("content-type")).toContain("application/json");

    // Browser / Googlebot Accept -> HTML docs
    const htmlBrowser = await app.request(
      "http://localhost:8787/",
      {
        headers: {
          Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8",
        },
      },
      env,
    );
    expect(htmlBrowser.status).toBe(200);
    expect(htmlBrowser.headers.get("vary")).toContain("Accept");
    expect(htmlBrowser.headers.get("cache-control")).toBe("public, max-age=300");
    expect(htmlBrowser.headers.get("content-type")).toContain("text/html");
    expect(htmlBrowser.headers.get("x-content-type-options")).toBe("nosniff");
    expect(htmlBrowser.headers.get("x-frame-options")).toBe("DENY");
    expect(htmlBrowser.headers.get("referrer-policy")).toBe("strict-origin-when-cross-origin");
    expect(htmlBrowser.headers.get("permissions-policy")).toBe(
      "camera=(), microphone=(), geolocation=(), payment=()",
    );
    expect(htmlBrowser.headers.get("strict-transport-security")).toBe(
      "max-age=31536000; includeSubDomains",
    );
    expect(htmlBrowser.headers.get("content-security-policy")).toContain("default-src 'none'");
    expect(htmlBrowser.headers.get("link")).toContain('rel="api-catalog"');
    const html = await htmlBrowser.text();
    expect(html).toContain("ExactJSON");
    expect(html).toContain("Live, deterministic x402 APIs for AI agents");
    expect(html).toContain("/v1/oss/package-audit");
    expect(html).toContain("/v1/execution/quote-check?coin=BTC&amp;mode=perps");
    expect(html).toContain("$0.01");
    expect(html).toContain("npx -y exactjson-mcp");
    expect(html).toContain("Local MCP · npx -y exactjson-mcp --pack all");
    expect(html).toContain('closedby="any"');
    expect(html).toContain(`<link rel="stylesheet" href="/portal.css?v=${PORTAL_CSS_HASH}">`);
    expect(html).toContain(`<script src="/theme-init.js?v=${THEME_INIT_JS_HASH}"></script>`);
    expect(html).not.toContain("<style>");
    expect(html).toContain('id="cmd-palette-dialog"');
    expect(html).toContain("data-hero-playground");
    expect(html).toContain("protocol-flow-card");
    const portalCss = readFileSync(resolve(process.cwd(), "public/portal.css"), "utf8");
    expect(portalCss).toContain("overflow-wrap: anywhere;");
    expect(portalCss).toContain("scroll-padding-top:");
    expect(portalCss).toContain("position: sticky;");
    expect(portalCss).toContain("minmax(0,");
    expect(portalCss).toContain("scrollbar-color:");
    const hexTypeSpan = ['as <span class="tok-str">`0x$', "{string}`</span>"].join("");
    expect(html).toContain(hexTypeSpan);
    expect(html).toContain("hello@exactjson.com");
    expect(html).toContain(DISCLAIMER);
    expect(html).toContain('<main id="main-content">');
    expect(html).toContain('class="skip-link visually-hidden"');
    expect(html).toContain('id="quickstart"');
    expect(html).toContain('id="discovery"');
    expect(html).toContain("@x402/fetch");
    expect(html).toContain('<meta name="color-scheme" content="light">');
    expect(html).toContain("1. Sample Output");
    expect(html).toContain("Illustrative sample ($0.00)");
    expect(html).toContain('id="site-nav-menu"');
    expect(html).toContain('popover="auto"');
    expect(html).toContain('class="nav-menu-btn"');
    expect(html).toContain('href="http://localhost:8787/samples/oss_package_audit"');
    expect(html).toContain('id="preview-dialog-sample-link"');
    expect(html).not.toContain('id="preview-dialog-url-link"');
    expect(html).not.toContain('id="wallet-quick-dialog"');
    expect(html).not.toContain('id="disclaimer-dialog"');
    expect(html).toContain("data-setup-generator");
    expect(html).toContain('class="faq-item"');
    expect(html).toContain('class="compare-visual"');
    expect(html).toContain("$0.005–$0.015");
    expect(html).not.toContain("$0.005–.015");
    expect(html).toContain("HTTP 200 settlement");
    expect(html).toContain("Per 200 OK call");
    expect(html).toContain('class="pack-card"');
    expect(html).toContain('aria-labelledby="footer-nav-product"');
    expect(html).toContain('aria-labelledby="footer-nav-developers"');
    expect(html).toContain('aria-labelledby="footer-nav-trust"');
    expect(html).toContain("Live facts and exact math, distilled to ~2 KB.");
    expect(html).toContain("AgentCash");
    expect(html).not.toContain('<span class="meta-tag">v1.');
    expect(html).not.toContain("https://www.base.org/");
    expect(html).toContain("og-image.jpg");
    expect(html).toContain("apple-touch-icon.png");
    expect(html).toContain('"@type":"Organization"');
    expect(html).toContain('"@type":"ContactPoint"');
    expect(html).toContain('"sameAs"');
    expect(html).toContain("https://x.com/exactjson");
    expect(html).toContain('name="twitter:site" content="@exactjson"');
    expect(html).toContain("security@exactjson.com");
    expect(html).toContain('"@type":"Offer"');
    expect(html).toContain("Base Sepolia (eip155:84532)");

    // Markdown negotiation on GET / -> text/markdown with Vary: Accept
    const mdRoot = await app.request(
      "http://localhost:8787/",
      { headers: { Accept: "text/markdown" } },
      env,
    );
    expect(mdRoot.status).toBe(200);
    expect(mdRoot.headers.get("content-type")).toContain("text/markdown");
    expect(mdRoot.headers.get("vary")).toContain("Accept");
    const mdRootText = await mdRoot.text();
    expect(mdRootText.startsWith("# ExactJSON")).toBe(true);
    expect(mdRootText).toContain("## When to Use ExactJSON");

    const mdOverHtml = await app.request(
      "http://localhost:8787/",
      { headers: { Accept: "text/markdown, text/html;q=0.9" } },
      env,
    );
    expect(mdOverHtml.headers.get("content-type")).toContain("text/markdown");

    const htmlOverMd = await app.request(
      "http://localhost:8787/",
      { headers: { Accept: "text/html, text/markdown;q=0.5" } },
      env,
    );
    expect(htmlOverMd.headers.get("content-type")).toContain("text/html");

    const jsonOverMd = await app.request(
      "http://localhost:8787/",
      { headers: { Accept: "application/json, text/markdown;q=0.5" } },
      env,
    );
    expect(jsonOverMd.headers.get("content-type")).toContain("application/json");

    // Dedicated setup, samples, docs, pricing, and trust pages (HTML + Markdown negotiation)
    for (const pagePath of [
      "/setup",
      "/samples",
      "/samples/oss_package_audit",
      "/docs",
      "/pricing",
      "/about",
      "/contact",
      "/privacy",
    ]) {
      const htmlPage = await app.request(
        `http://localhost:8787${pagePath}`,
        { headers: { Accept: "text/html" } },
        env,
      );
      expect(htmlPage.status, pagePath).toBe(200);
      expect(htmlPage.headers.get("content-type")).toContain("text/html");
      expect(htmlPage.headers.get("vary")).toContain("Accept");
      expect(htmlPage.headers.get("access-control-allow-origin")).toBe("*");
      expect(htmlPage.headers.get("content-security-policy")).toContain("default-src 'none'");
      const body = await htmlPage.text();
      expect(body.length, pagePath).toBeGreaterThan(500);
      const rawTitle = body.match(/<title>([^<]+)<\/title>/)?.[1] ?? "";
      const decodedTitle = rawTitle.replace(/&amp;/g, "&");
      expect(decodedTitle.length, `${pagePath} <title> length`).toBeGreaterThan(0);
      expect(decodedTitle.length, `${pagePath} <title> length`).toBeLessThanOrEqual(60);
      expect(body).toContain("apple-touch-icon.png");
      expect(body).toContain('property="og:title"');
      expect(body).toContain('property="og:image"');
      expect(body).toContain('name="twitter:card"');
      if (pagePath === "/docs") {
        expect(body).toContain(
          "https://www.x402scan.com/server/fd682ffe-1911-48a2-9fee-1c7ac6eed7bc",
        );
        expect(body).toContain('<details class="sample-details">');
        expect(body).toContain("4 paid + 2 free = 6 tools");
        expect(body).toContain('class="param-chip-list"');
        expect(body).toContain("View sample ($0) →");
        expect(body).not.toMatch(/<a[^>]+href="[^"]*\/v1\//);
      }
      if (pagePath === "/pricing") {
        expect(body).toContain("PAYMENT-RESPONSE");
        expect(body).toContain("Art. 52(4) AWR");
      }
      if (pagePath === "/samples") {
        expect(body).toContain("Static sample outputs");
        expect(body).toContain("Illustrative samples · $0.00");
        expect(body).toContain("pack-filter-scope");
        expect(body).toContain("/samples/oss_package_audit.json");
        expect(body).toContain("sample-key-chip");
      }
      if (pagePath === "/samples/oss_package_audit") {
        expect(body).toContain("Illustrative sample ($0.00)");
        expect(body).toContain('<span class="tok-kw">npx</span> agentcash@latest fetch');
        expect(body).toContain("Primary source notices");
        expect(body).toContain("not a substitute for full code review");
      }
      if (pagePath === "/setup") {
        expect(body).toContain("3-Step Quickstart Pipeline");
        expect(body).not.toContain("Try it free (no wallet needed)");
        expect(body).toContain("Settings → Developer → Edit Config");
        expect(body).toContain("Prefer raw file paths?");
        expect(body).not.toContain("exactjson-remote");
        expect(body).toContain("guide-rabby-dialog");
        expect(body).toContain("guide-metamask-dialog");
        expect(body).toContain("guide-usdc-dialog");
        expect(body).toContain("guide-mcp-paths-dialog");
        expect(body).toContain("0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913");
        expect(body).toContain("$0 ETH");
        expect(body).toContain("Passkey-only smart wallets");
        expect(body).toContain("AgentCash");
        expect(body).toContain("https://rabby.io/");
        expect(body).toContain("https://metamask.io/");
        expect(body).toContain("https://docs.base.org/");
        expect(body).toContain("https://x402.org");
        expect(body).toContain("https://nodejs.org/");
        expect(body).toContain("data-setup-generator");
        expect(body).toContain('data-gen-pack="security" aria-pressed="true"');
        expect(body).toContain(
          "Selected: Security (Code, Domain &amp; MLOps Safety) · Remote MCP: /mcp/security",
        );
        expect(body).toContain("4. Python SDK");
        expect(body).toContain("5. Zero-Key (AgentCash)");
        expect(body).toContain("npx agentcash@latest fetch");
        expect(body).toContain("x402HttpxClient(client)");
        expect(body).toContain("set_spend_controls");
        expect(body).toContain("register_policy");
        expect(body).not.toContain("x402Client(spend_controls=");
        expect(body).not.toContain("client.add_policy(");
        expect(body).toContain(
          "https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/wallet-mcp",
        );
        expect(body).toContain("https://wallet-mcp.coinbase.com");
        expect(body).toContain("https://agentcash.dev");
        expect(body).toContain("MAX_PAYMENT_USD");
        expect(body).toContain("MAX_SESSION_SPEND_USD");
      }

      if (pagePath === "/contact") {
        expect(body).toContain("hello@exactjson.com");
        expect(body).toContain("security@exactjson.com");
        expect(body).toContain("/.well-known/security.txt");
        expect(body).toContain("https://x.com/exactjson");
      }

      const mdPage = await app.request(
        `http://localhost:8787${pagePath}`,
        { headers: { Accept: "text/markdown" } },
        env,
      );
      expect(mdPage.status, `${pagePath} md`).toBe(200);
      expect(mdPage.headers.get("content-type")).toContain("text/markdown");
      expect(mdPage.headers.get("access-control-allow-origin")).toBe("*");
      const mdText = await mdPage.text();
      expect(mdText.startsWith("# ")).toBe(true);
      if (pagePath === "/setup") {
        expect(mdText).toContain("Point directly to `http://localhost:8787/mcp`");
        expect(mdText).toContain("Option E: Zero-Key");
        expect(mdText).toContain("npx agentcash@latest fetch");
        expect(mdText).toContain("http://localhost:8787/mcp/markets");
        expect(mdText).toContain("MAX_SESSION_SPEND_USD");
        const hexKeyCast = ["process.env.BUYER_PRIVATE_KEY as `0x$", "{string}`"].join("");
        expect(mdText).toContain(hexKeyCast);
        expect(mdText).toContain(".registerPolicy(");
        expect(mdText).toContain("x402HttpxClient(client)");
        expect(mdText).toContain(".set_spend_controls(");
        expect(mdText).toContain(".register_policy(");
        expect(mdText).toContain(
          "https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/wallet-mcp",
        );
        expect(mdText).toContain("https://wallet-mcp.coinbase.com");
        expect(mdText).toContain("https://agentcash.dev");
      }
    }

    // CORS on / (JSON), /health, and /llms-full.txt alias
    expect(jsonDefault.headers.get("access-control-allow-origin")).toBe("*");
    const healthCors = await app.request("http://localhost:8787/health", {}, env);
    expect(healthCors.headers.get("access-control-allow-origin")).toBe("*");
    const llmsFull = await app.request("http://localhost:8787/llms-full.txt", {}, env);
    expect(llmsFull.status).toBe(200);
    expect(llmsFull.headers.get("access-control-allow-origin")).toBe("*");
    expect(await llmsFull.text()).toContain("## Paid Endpoints");
  });

  it("returns 405 Method Not Allowed on wrong HTTP method for known /v1/* routes and branded 404s for unknown paths", async () => {
    const { db } = createMockDb(false);
    const env = makeEnv(db);

    const postRes = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      { method: "POST" },
      env,
    );
    expect(postRes.status).toBe(405);
    expect(postRes.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
    const postBody = (await postRes.json()) as { error: string; endpoint: string };
    expect(postBody.error).toBe("METHOD_NOT_ALLOWED");
    expect(postBody.endpoint).toBe("/v1/perps/snapshot");

    // Browser unknown path -> branded HTML 404 with strict CSP
    const html404 = await app.request(
      "http://localhost:8787/this-route-does-not-exist",
      { headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" } },
      env,
    );
    expect(html404.status).toBe(404);
    expect(html404.headers.get("content-type")).toContain("text/html");
    expect(html404.headers.get("content-security-policy")).toContain("default-src 'none'");
    const html404Body = await html404.text();
    expect(html404Body).toContain("Page not found");
    expect(html404Body).toContain("Go to ExactJSON Docs");

    // Agent Markdown unknown path -> 404 text/markdown with docs/llms/sitemap links
    const md404 = await app.request(
      "http://localhost:8787/this-route-does-not-exist",
      { headers: { Accept: "text/markdown" } },
      env,
    );
    expect(md404.status).toBe(404);
    expect(md404.headers.get("content-type")).toContain("text/markdown");
    expect(md404.headers.get("vary")).toContain("Accept");
    const md404Body = await md404.text();
    expect(md404Body).toContain("http://localhost:8787/docs");
    expect(md404Body).toContain("http://localhost:8787/llms.txt");
    expect(md404Body).toContain("http://localhost:8787/sitemap.xml");

    // API/agent unknown path -> structured JSON 404 with discovery links
    const json404 = await app.request("http://localhost:8787/v1/does-not-exist", {}, env);
    expect(json404.status).toBe(404);
    expect(json404.headers.get("content-type")).toContain("application/json");
    const json404Body = (await json404.json()) as {
      error: string;
      discovery: { openapi: string; x402: string };
    };
    expect(json404Body.error).toBe("NOT_FOUND");
    expect(json404Body.discovery.openapi).toBe("http://localhost:8787/openapi.json");
    expect(json404Body.discovery.x402).toBe("http://localhost:8787/.well-known/x402");
  });

  it("rejects query-bearing PUBLIC_BASE_URL in /sitemap.xml, escapes sitemap XML characters, and rejects zero burn-address X402_PAY_TO", async () => {
    const { db } = createMockDb(false);
    const invalidBaseUrl = "https://exactjson.com/?a=1&b=<tag>";

    // Query-bearing PUBLIC_BASE_URL is rejected by resolveBaseUrl() and falls back safely
    const testnetSitemapRes = await app.request(
      "http://localhost:8787/sitemap.xml",
      {},
      makeEnv(db, { PUBLIC_BASE_URL: invalidBaseUrl }),
    );
    expect(testnetSitemapRes.status).toBe(200);
    const testnetSitemapXml = await testnetSitemapRes.text();
    expect(testnetSitemapXml).toContain("<loc>http://localhost:8787/</loc>");
    expect(testnetSitemapXml).not.toContain("<tag>");
    expect(testnetSitemapXml).not.toContain("?a=1");

    const mainnetSitemapRes = await app.request(
      "http://localhost:8787/sitemap.xml",
      {},
      makeEnv(db, { APP_ENV: "mainnet", PUBLIC_BASE_URL: invalidBaseUrl }),
    );
    expect(mainnetSitemapRes.status).toBe(200);
    const mainnetSitemapXml = await mainnetSitemapRes.text();
    expect(mainnetSitemapXml).toContain("<loc>https://exactjson.com/</loc>");
    expect(mainnetSitemapXml).not.toContain("<tag>");
    expect(mainnetSitemapXml).not.toContain("?a=1");

    // Defense-in-depth XML escaping in sitemap rendering
    const escapedSitemap = buildSitemapXml(`https://exactjson.com/?a=1&b=<tag>"'`);
    expect(escapedSitemap).toContain("&amp;b=&lt;tag&gt;&quot;&apos;/");
    expect(escapedSitemap).not.toContain("<tag>");

    const burnEnv = makeEnv(db, {
      X402_PAY_TO: "0x0000000000000000000000000000000000000000",
    });
    const burnRes = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      {},
      burnEnv,
    );
    expect(burnRes.status).toBe(500);
    expect(((await burnRes.json()) as { error: string }).error).toBe("SERVER_MISCONFIGURED");

    // Unmatched /v1/* path must return 404 cleanly without invoking x402 paywall or facilitator
    const notFoundRes = await app.request("http://localhost:8787/v1/does-not-exist", {}, burnEnv);
    expect(notFoundRes.status).toBe(404);
  });

  it("never imports @x402/* or @coinbase/x402 in free discovery modules", () => {
    const uiDir = resolve(process.cwd(), "src/ui");
    const uiFiles = readdirSync(uiDir)
      .filter((name) => name.endsWith(".ts"))
      .map((name) => resolve(uiDir, name));

    const files = [
      resolve(process.cwd(), "src/routes/discovery.ts"),
      resolve(process.cwd(), "src/routes/landingHtml.ts"),
      resolve(process.cwd(), "src/routes/mcp.ts"),
      resolve(process.cwd(), "src/lib/mcpTools.ts"),
      resolve(process.cwd(), "src/lib/contentNegotiation.ts"),
      ...uiFiles,
    ];
    expect(uiFiles.length).toBeGreaterThanOrEqual(8);
    for (const file of files) {
      const content = readFileSync(file, "utf8");
      expect(content).not.toMatch(/from\s+["']@x402\//);
      expect(content).not.toMatch(/from\s+["']@coinbase\/x402/);
      expect(content).not.toMatch(/x402ServerPrimitives/);
    }
  });

  it("renders Swiss Grid dual-polarity controls, 3-mode inspector, XSS-safe JSON art, and 402 schema sheets", async () => {
    const { db } = createMockDb(false);
    const env = makeEnv(db);

    const htmlRes = await app.request(
      "http://localhost:8787/",
      { headers: { Accept: "text/html" } },
      env,
    );
    const csp = htmlRes.headers.get("content-security-policy") ?? "";
    expect(csp).toContain("default-src 'none'");
    expect(csp).toContain("script-src 'self'");
    expect(csp).toContain("style-src 'self'");
    expect(csp).toContain("connect-src 'self'");
    expect(csp).toContain("font-src 'self'");
    expect(csp).toContain("base-uri 'none'");
    expect(csp).toContain("form-action 'none'");
    expect(csp).toContain("frame-ancestors 'none'");
    expect(csp).not.toContain("'unsafe-inline'");

    const html = await htmlRes.text();
    expect(html).toContain('id="polarity-toggle"');
    expect(html).toContain('id="hero-mode-payload"');
    expect(html).toContain('id="hero-mode-prompt"');
    expect(html).toContain('id="hero-mode-mcp"');
    expect(html).toContain('id="pack-tab-popular"');
    expect(html).toContain('id="pack-tab-all"');
    expect(html).toContain('id="pack-tab-markets"');
    expect(html).toContain('id="pack-tab-security"');
    expect(html).toContain('id="pack-tab-world"');
    expect(html).toContain('id="pack-tab-commerce"');
    expect(html).toContain('id="pack-tab-research"');
    expect(html).toContain('command="--copy"');
    expect(html).toContain("/fonts/inter-latin.woff2");
    expect(html).toContain("/fonts/jetbrains-mono-latin.woff2");
    expect(PORTAL_CSS_HASH).toMatch(/^[0-9a-f]{8}$/);
    expect(THEME_INIT_JS_HASH).toMatch(/^[0-9a-f]{8}$/);
    expect(UI_JS_HASH).toMatch(/^[0-9a-f]{8}$/);
    expect(html).toContain(`<script src="/ui.js?v=${UI_JS_HASH}" defer></script>`);

    // Verify public/ui.js portal hooks stay strictly XSS-safe (zero innerHTML, zero inline style writes)
    const uiJs = readFileSync(resolve(process.cwd(), "public/ui.js"), "utf8");
    expect(uiJs).toContain("initDialogs");
    expect(uiJs).toContain("initCommandPalette");
    expect(uiJs).toContain("initHeroPlayground");
    expect(uiJs).toContain("initToolPreviewDialog");
    expect(uiJs).toContain("initSetupGenerator");
    expect(uiJs).toContain("initDocsConsole");
    expect(uiJs).toContain("initWorkbench");
    expect(uiJs).toContain("initLive402Probes");
    expect(uiJs).toContain("initPricingCalculator");
    expect(uiJs).not.toMatch(/\.innerHTML\b|\.outerHTML\b|insertAdjacentHTML\b|\.style\.cssText\b/);

    // Verify wrangler.jsonc routes /setup through Worker before static assets
    const wranglerCfg = JSON.parse(
      readFileSync(resolve(process.cwd(), "wrangler.jsonc"), "utf8"),
    ) as {
      assets?: { run_worker_first?: string[] };
    };
    expect(wranglerCfg.assets?.run_worker_first).toContain("/setup");

    // XSS-safe JSON syntax highlighting keeps raw text intact when stripped of span tags
    const hostilePayload = JSON.stringify(
      { tag: "</script><img src=x onerror=alert(1)>", ok: true, count: 42 },
      null,
      2,
    );
    const highlighted = highlightJson(hostilePayload);
    expect(highlighted).not.toContain("</script>");
    expect(highlighted).not.toContain("<img");
    expect(highlighted).toContain("&lt;/script&gt;&lt;img src=x onerror=alert(1)&gt;");
    expect(highlighted).toContain('class="tok-key"');
    expect(highlighted).toContain('class="tok-str"');
    expect(highlighted).toContain('class="tok-num"');

    // 404 escapes reflected path characters cleanly
    const xss404 = renderNotFoundHtml("https://exactjson.com", "/<script>alert(1)</script>");
    expect(xss404).not.toContain("<script>alert(1)</script>");
    expect(xss404).toContain("&lt;script&gt;alert(1)&lt;/script&gt;");

    // 402 Paywall sheet renders inputSchema parameter table and pack-specific MCP args
    const cveEntry = getEndpointById("sec_cve_triage");
    const paywallHtml = renderPaywallHtml(
      cveEntry,
      "https://exactjson.com",
      "eip155:8453",
      "https://exactjson.com/v1/sec/cve-triage?cve=CVE-2024-3094",
    );
    expect(paywallHtml).toContain("HTTP 402 · Payment Required");
    expect(paywallHtml).toContain("$0.00 charged.");
    expect(paywallHtml).toContain("https://exactjson.com/setup");
    expect(paywallHtml).not.toContain("wallet-quick-dialog");
    expect(paywallHtml).toContain("QUERY PARAMETER SCHEMA");
    expect(paywallHtml).toContain("<code>cve</code>");
    expect(paywallHtml).toContain("REQUIRED");
    expect(paywallHtml).toContain("exactjson_sec_cve_triage");
    expect(paywallHtml).toContain("&quot;--pack&quot;");
    expect(paywallHtml).toContain("&quot;security&quot;");

    // Shell-active characters in reflected 402 URLs are percent-encoded while keeping '&' query delimiters intact
    const hostilePaywallHtml = renderPaywallHtml(
      cveEntry,
      "https://exactjson.com",
      "eip155:8453",
      "https://exactjson.com/v1/sec/cve-triage?cve=$(whoami)&x=`id`",
    );
    expect(hostilePaywallHtml).not.toContain("$(whoami)");
    expect(hostilePaywallHtml).not.toContain("`id`");
    expect(hostilePaywallHtml).toContain("%24%28whoami%29&amp;x=");
    expect(hostilePaywallHtml).not.toContain("%26x=");

    // Percent-encoded slashes must never match getEndpointByPath or trigger false 402s
    expect(getEndpointByPath("/v1/sec%2Fcve-triage")).toBeUndefined();
    const encodedSlashRes = await app.request(
      "http://localhost:8787/v1/sec%2Fcve-triage?cve=CVE-2024-3094",
      {},
      env,
    );
    expect(encodedSlashRes.status).toBe(404);

    // Signed HEAD /v1/* is rejected with 405 before facilitator verification so HEAD never settles USDC for a null body
    const signedHeadRes = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      {
        method: "HEAD",
        headers: { "PAYMENT-SIGNATURE": "eyJ4NDAyVmVyc2lvbiI6Mn0=" },
      },
      env,
    );
    expect(signedHeadRes.status).toBe(405);
    expect(signedHeadRes.headers.get("allow")).toBe("GET, HEAD, OPTIONS");
  });

  it("returns 404 on retired /dashboard routes and enforces 503 pause gate before x402", async () => {
    const { db, insertedRows } = createMockDb(false);
    const env = makeEnv(db);

    const retiredHtml = await app.request("http://localhost:8787/dashboard", {}, env);
    expect(retiredHtml.status).toBe(404);
    expect(retiredHtml.headers.get("cache-control")).toBe("no-store");
    expect(retiredHtml.headers.get("x-content-type-options")).toBe("nosniff");

    const retiredApi = await app.request("http://localhost:8787/dashboard/api/overview", {}, env);
    expect(retiredApi.status).toBe(404);
    expect(retiredApi.headers.get("access-control-allow-origin")).toBeNull();
    expect(retiredApi.headers.get("cache-control")).toBe("no-store");
    expect(retiredApi.headers.get("x-content-type-options")).toBe("nosniff");

    const pausedState = await setServicePaused(db, true);
    expect(pausedState.paused).toBe(true);

    const blocked = await app.request("http://localhost:8787/v1/perps/snapshot?coin=BTC", {}, env);
    expect(blocked.status).toBe(503);
    expect(blocked.headers.get("cache-control")).toBe("no-store");
    const blockedBody = (await blocked.json()) as { error: string; message: string };
    expect(blockedBody.error).toBe("SERVICE_PAUSED");
    expect(blockedBody.message).toContain("ExactJSON");

    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(0);

    // Paused HEAD /v1/* also skips D1 telemetry writes to protect free-tier ceilings
    const blockedHead = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      { method: "HEAD" },
      env,
    );
    expect(blockedHead.status).toBe(503);
    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(0);

    // Signed HEAD /v1/* while live returns 405 HEAD_PAYMENT_NOT_ALLOWED without writing to D1
    await setServicePaused(db, false);
    const signedHead = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      {
        method: "HEAD",
        headers: { "PAYMENT-SIGNATURE": "fake-sig" },
      },
      env,
    );
    expect(signedHead.status).toBe(405);
    await new Promise((r) => setTimeout(r, 10));
    expect(insertedRows.length).toBe(0);

    // Re-pause for the remaining health & trailing-slash checks below
    await setServicePaused(db, true);

    const healthPaused = await app.request("http://localhost:8787/health", {}, env);
    expect(healthPaused.status).toBe(200);
    expect(((await healthPaused.json()) as { paused: boolean }).paused).toBe(true);

    // Trailing slash matches Hono route cleanly (strict: false parity with x402 & getEndpointByPath)
    const healthSlash = await app.request("http://localhost:8787/health/", {}, env);
    expect(healthSlash.status).toBe(200);
    const pausedSlash = await app.request(
      "http://localhost:8787/v1/perps/snapshot/?coin=BTC",
      {},
      env,
    );
    expect(pausedSlash.status).toBe(503);
  });

  it("classifies telemetry outcomes deterministically", () => {
    expect(classifyOutcome(402, false, null)).toBe("CHALLENGED_402");
    expect(classifyOutcome(402, true, null)).toBe("VERIFY_FAILED");
    expect(classifyOutcome(402, true, { success: false, errorReason: "insufficient_funds" })).toBe(
      "UNSETTLED_ERROR",
    );
    expect(classifyOutcome(200, true, { success: true, transaction: "0xabc" })).toBe("SETTLED");
    expect(classifyOutcome(200, true, { success: false })).toBe("UNSETTLED_ERROR");
    expect(classifyOutcome(400, true, null)).toBe("UNSETTLED_ERROR");
    expect(classifyOutcome(502, true, null)).toBe("UNSETTLED_ERROR");
    expect(classifyOutcome(503, false, null)).toBe("UNSETTLED_ERROR");
  });

  it("extracts telemetry error reasons and classifies facilitator init failures", () => {
    expect(extractTelemetryError("FACILITATOR_INIT_429", "UNSETTLED_ERROR", null, null)).toBe(
      "FACILITATOR_INIT_429",
    );
    expect(
      extractTelemetryError(
        null,
        "UNSETTLED_ERROR",
        { success: false, errorReason: "insufficient_balance" },
        null,
      ),
    ).toBe("insufficient_balance");
    expect(extractTelemetryError(null, "VERIFY_FAILED", null, { error: "Payment required" })).toBe(
      "MALFORMED_PAYMENT_HEADER",
    );
    expect(extractTelemetryError(null, "VERIFY_FAILED", null, { error: "invalid_signature" })).toBe(
      "invalid_signature",
    );
    expect(
      extractTelemetryError(null, "CHALLENGED_402", null, { error: "Payment required" }),
    ).toBeNull();

    expect(classifyFacilitatorInitError(new Error("Request timed out after 5000ms"))).toBe(
      "FACILITATOR_INIT_TIMEOUT",
    );
    expect(
      classifyFacilitatorInitError(Object.assign(new Error("Auth failed"), { status: 401 })),
    ).toBe("FACILITATOR_INIT_401");
    expect(classifyFacilitatorInitError(new Error("HTTP 403 Forbidden"))).toBe(
      "FACILITATOR_INIT_403",
    );
    expect(classifyFacilitatorInitError(new Error("429 Too Many Requests"))).toBe(
      "FACILITATOR_INIT_429",
    );
    expect(classifyFacilitatorInitError(new Error("Facilitator returned 503"))).toBe(
      "FACILITATOR_INIT_5XX",
    );
    expect(classifyFacilitatorInitError(new Error("unexpected socket reset"))).toBe(
      "FACILITATOR_INIT_ERROR",
    );
    expect(
      classifyFacilitatorInitError(
        new Error("Failed to initialize: no supported payment kinds loaded from any facilitator.", {
          cause: new Error("HTTP 401 Unauthorized"),
        }),
      ),
    ).toBe("FACILITATOR_INIT_401");
    expect(
      classifyFacilitatorInitError(
        new Error("Failed to initialize: no supported payment kinds loaded from any facilitator.", {
          cause: Object.assign(new Error("boom"), { status: 429 }),
        }),
      ),
    ).toBe("FACILITATOR_INIT_429");
    expect(
      classifyFacilitatorInitError(
        new Error("Failed to initialize: no supported payment kinds loaded from any facilitator.", {
          cause: new Error("fetch timed out"),
        }),
      ),
    ).toBe("FACILITATOR_INIT_TIMEOUT");
  });

  it("bypasses stale service_control cache when bypassCache is requested", async () => {
    clearServiceControlCache();
    let dbPaused = 0;
    const controlDb = {
      prepare(sql: string) {
        return {
          bind() {
            return this;
          },
          async first<T>() {
            if (sql.includes("FROM service_control")) {
              return { paused: dbPaused, updated_at: "2026-11-26T00:00:00.000Z" } as T;
            }
            return null as T;
          },
        };
      },
    } as unknown as D1Database;

    const initial = await getServiceControlState(controlDb, referenceCache, false);
    expect(initial.paused).toBe(false);

    // Simulate external D1 update while this isolate's 15s cache still holds paused=false
    dbPaused = 1;
    const cached = await getServiceControlState(controlDb, referenceCache, false);
    expect(cached.paused).toBe(false);

    const refreshed = await getServiceControlState(controlDb, referenceCache, {
      bypassCache: true,
      throwOnError: true,
    });
    expect(refreshed.paused).toBe(true);
  });

  it("prunes CHALLENGED_402, VERIFY_FAILED, and non-revenue UNSETTLED_ERROR rows without touching SETTLED", async () => {
    const boundCalls: Array<{ sql: string; params: unknown[] }> = [];
    const mockDb = {
      prepare(sql: string) {
        let args: unknown[] = [];
        return {
          bind(...params: unknown[]) {
            args = params;
            boundCalls.push({ sql, params });
            return this;
          },
          async run() {
            expect(sql).toContain("DELETE FROM api_requests");
            if (sql.includes("outcome = 'UNSETTLED_ERROR'")) {
              if (sql.includes("NOT IN (400, 404, 405, 503)")) {
                return { meta: { changes: 3 } };
              }
              expect(sql).toContain("http_status IN (400, 404, 405, 503)");
              return { meta: { changes: 5 } };
            }
            expect(sql).toContain("WHERE outcome = ? AND created_at < ?");
            return { meta: { changes: args[0] === "CHALLENGED_402" ? 42 : 7 } };
          },
        };
      },
    } as unknown as D1Database;

    const totalDeleted = await pruneOldChallengedRequests(mockDb);
    expect(totalDeleted).toBe(57);
    expect(
      boundCalls.map((c) => {
        if (c.sql.includes("NOT IN (400, 404, 405, 503)")) return "UNSETTLED_ERROR_5XX";
        if (c.sql.includes("outcome = 'UNSETTLED_ERROR'")) return "UNSETTLED_ERROR_4XX";
        return c.params[0];
      }),
    ).toEqual(["CHALLENGED_402", "VERIFY_FAILED", "UNSETTLED_ERROR_4XX", "UNSETTLED_ERROR_5XX"]);
  });

  it("sets strict static security headers on public/_headers and omits retired /dashboard assets", () => {
    const headersFile = readFileSync(resolve(process.cwd(), "public/_headers"), "utf8");
    expect(headersFile).not.toContain("/dashboard");
    expect(headersFile).toContain("Strict-Transport-Security: max-age=31536000; includeSubDomains");
    expect(headersFile).toContain("Content-Security-Policy: default-src 'none'; sandbox");
    expect(headersFile).toMatch(
      /\/apple-touch-icon\.png\r?\n\s+Cache-Control:\s*public, max-age=86400/,
    );

    const appleIcon = readFileSync(resolve(process.cwd(), "public/apple-touch-icon.png"));
    expect(Array.from(appleIcon.subarray(0, 4))).toEqual([0x89, 0x50, 0x4e, 0x47]);
  });

  it("serves static /samples index and per-endpoint previews with strict 404 no-store and dynamic base URL", async () => {
    const { db, insertedRows } = createMockDb(false);
    const env = makeEnv(db, { PUBLIC_BASE_URL: "https://preview.exactjson.example" });

    const indexRes = await app.request("https://preview.exactjson.example/samples", {}, env);
    expect(indexRes.status).toBe(200);
    expect(indexRes.headers.get("cache-control")).toBe("public, max-age=86400");
    expect(indexRes.headers.get("access-control-allow-origin")).toBe("*");
    const indexBody = (await indexRes.json()) as {
      sample: boolean;
      count: number;
      samples: Array<{ id: string; sample_url: string; live_example_url: string }>;
    };
    expect(indexBody.sample).toBe(true);
    expect(indexBody.count).toBe(CATALOG.length);
    expect(indexBody.samples.length).toBe(CATALOG.length);

    for (const entry of CATALOG) {
      const res = await app.request(
        `https://preview.exactjson.example/samples/${entry.id}.json`,
        {},
        env,
      );
      expect(res.status, `Sample route failed for ${entry.id}`).toBe(200);
      expect(res.headers.get("cache-control")).toBe("public, max-age=86400");
      const body = (await res.json()) as {
        sample: boolean;
        id: string;
        endpoint: string;
        price_usd: string;
        live_example_url: string;
        sample_response: { metadata?: { attributions?: unknown[] } };
      };
      expect(body.sample).toBe(true);
      expect(body.id).toBe(entry.id);
      expect(body.endpoint).toBe(entry.path);
      expect(body.price_usd).toBe(entry.priceAmount);
      expect(body.live_example_url.startsWith(`https://preview.exactjson.example${entry.path}?`)).toBe(
        true,
      );
      expect(Array.isArray(body.sample_response.metadata?.attributions)).toBe(true);
      expect((body.sample_response.metadata?.attributions ?? []).length).toBeGreaterThan(0);
    }

    // Also supports bare ID without .json extension
    const bareRes = await app.request(
      "https://preview.exactjson.example/samples/oss_package_audit",
      {},
      env,
    );
    expect(bareRes.status).toBe(200);
    expect(bareRes.headers.get("cache-control")).toBe("public, max-age=86400");

    // Unknown and prototype keys return 404 with Cache-Control: no-store and Vary: Accept across JSON, HTML, and Markdown
    for (const badId of ["does_not_exist", "__proto__", "constructor.json", "toString"]) {
      const badRes = await app.request(
        `https://preview.exactjson.example/samples/${badId}`,
        {},
        env,
      );
      expect(badRes.status, `Expected 404 for sample '${badId}'`).toBe(404);
      expect(badRes.headers.get("cache-control")).toBe("no-store");
      expect(badRes.headers.get("vary")).toContain("Accept");
    }

    // Explicit .json suffix always returns JSON 404 even when browser Accept: text/html is sent
    const badJsonHtmlAccept = await app.request(
      "https://preview.exactjson.example/samples/unknown_id.json",
      { headers: { Accept: "text/html,application/xhtml+xml,*/*;q=0.8" } },
      env,
    );
    expect(badJsonHtmlAccept.status).toBe(404);
    expect(badJsonHtmlAccept.headers.get("cache-control")).toBe("no-store");
    expect(badJsonHtmlAccept.headers.get("vary")).toContain("Accept");
    expect(badJsonHtmlAccept.headers.get("content-type")).toContain("application/json");
    expect(((await badJsonHtmlAccept.json()) as { error: string }).error).toBe("SAMPLE_NOT_FOUND");

    // Browser HTML 404 and agent Markdown 404 escape untrusted :id cleanly
    const badHtmlSample = await app.request(
      "https://preview.exactjson.example/samples/does_not_exist",
      { headers: { Accept: "text/html" } },
      env,
    );
    expect(badHtmlSample.status).toBe(404);
    expect(badHtmlSample.headers.get("cache-control")).toBe("no-store");
    expect(badHtmlSample.headers.get("vary")).toContain("Accept");
    expect(badHtmlSample.headers.get("content-type")).toContain("text/html");
    expect(badHtmlSample.headers.get("content-security-policy")).toContain("default-src 'none'");

    const badMdSample = await app.request(
      "https://preview.exactjson.example/samples/%5Bbad%5D%60id%60",
      { headers: { Accept: "text/markdown" } },
      env,
    );
    expect(badMdSample.status).toBe(404);
    expect(badMdSample.headers.get("cache-control")).toBe("no-store");
    expect(badMdSample.headers.get("vary")).toContain("Accept");
    expect(badMdSample.headers.get("content-type")).toContain("text/markdown");
    const badMdText = await badMdSample.text();
    expect(badMdText).toContain("# 404 Not Found");
    expect(badMdText).not.toContain("[bad]`id`");

    // Verify /samples HTML and Markdown 200 responses emit Vary: Accept + Cache-Control
    const htmlSamplesRes = await app.request(
      "https://preview.exactjson.example/samples",
      { headers: { Accept: "text/html" } },
      env,
    );
    expect(htmlSamplesRes.status).toBe(200);
    expect(htmlSamplesRes.headers.get("vary")).toContain("Accept");
    expect(htmlSamplesRes.headers.get("cache-control")).toBe("public, max-age=300");
    expect(htmlSamplesRes.headers.get("content-security-policy")).toContain("default-src 'none'");

    const mdSampleRes = await app.request(
      "https://preview.exactjson.example/samples/oss_package_audit",
      { headers: { Accept: "text/markdown" } },
      env,
    );
    expect(mdSampleRes.status).toBe(200);
    expect(mdSampleRes.headers.get("vary")).toContain("Accept");
    expect(mdSampleRes.headers.get("cache-control")).toBe("public, max-age=300");
    expect(mdSampleRes.headers.get("content-type")).toContain("text/markdown");
    expect(await mdSampleRes.text()).toContain("# Static Sample — GET /v1/oss/package-audit");

    // Zero D1 writes from /samples traffic
    expect(insertedRows.length).toBe(0);
  });

  it("emits env-driven EIP-191 ownershipProofs in /openapi.json and /.well-known/x402 while ignoring malformed entries", async () => {
    const { db } = createMockDb(false);
    const validProof1 = `0x${"ab".repeat(65)}`;
    const validProof2 = `0x${"cd".repeat(65)}`;

    // Malformed / blank env omits ownershipProofs cleanly
    const badEnv = makeEnv(db, {
      X402_OWNERSHIP_PROOFS: "not-a-sig, 0x1234, , 0xzzzz",
    });
    const badOa = (await (
      await app.request("http://localhost:8787/openapi.json", {}, badEnv)
    ).json()) as { "x-discovery"?: unknown };
    const badWk = (await (
      await app.request("http://localhost:8787/.well-known/x402", {}, badEnv)
    ).json()) as { ownershipProofs?: unknown };
    expect(badOa["x-discovery"]).toBeUndefined();
    expect(badWk.ownershipProofs).toBeUndefined();

    // Valid proofs deduplicate case-insensitively and filter out malformed neighbors
    const goodEnv = makeEnv(db, {
      X402_OWNERSHIP_PROOFS: ` ${validProof1}, invalid, ${validProof2}, ${validProof1.toUpperCase().replace(/^0X/, "0x")} `,
    });
    const goodOa = (await (
      await app.request("http://localhost:8787/openapi.json", {}, goodEnv)
    ).json()) as {
      "x-discovery"?: { ownershipProofs?: string[] };
      components: {
        schemas: { PaymentRequiredResponse: { properties: Record<string, unknown> } };
      };
    };
    const goodWk = (await (
      await app.request("http://localhost:8787/.well-known/x402", {}, goodEnv)
    ).json()) as { ownershipProofs?: string[] };

    expect(goodOa["x-discovery"]).toEqual({ ownershipProofs: [validProof1, validProof2] });
    expect(goodWk.ownershipProofs).toEqual([validProof1, validProof2]);
    expect(goodOa.components.schemas.PaymentRequiredResponse.properties.sample_preview).toBeDefined();
    expect(goodOa.components.schemas.PaymentRequiredResponse.properties.pay_to).toBeDefined();
  });
});
