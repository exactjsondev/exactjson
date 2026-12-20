import type { Context } from "hono";
import {
  CATALOG,
  CATALOG_BY_ID,
  DISCLAIMER,
  getActivePacks,
  getEndpointById,
  SERVICE_NAME,
  SERVICE_VERSION,
  toHttpInputSchema,
} from "../config/catalog";
import { isolateCache } from "../lib/cache";
import { negotiateContentType } from "../lib/contentNegotiation";
import { buildMcpTools } from "../lib/mcpTools";
import { applyHtmlSecurityHeaders, resolveBaseUrl } from "../lib/securityHeaders";
import { getServiceControlState } from "../middleware/serviceControl";
import { createWaitUntil } from "../middleware/telemetry";
import type { AppBindings } from "../types";
import { buildSetupMarkdown } from "../ui/setupPage";
import {
  buildAttributionsMarkdown,
  buildNotFoundMarkdown,
  buildPrivacyMarkdown,
  buildSampleDetailMarkdown,
  buildSamplesIndexMarkdown,
  buildTermsMarkdown,
  renderAboutHtml,
  renderAttributionsHtml,
  renderContactHtml,
  renderDocsHtml,
  renderLandingHtml,
  renderNotFoundHtml,
  renderPricingHtml,
  renderPrivacyHtml,
  renderSampleDetailHtml,
  renderSamplesIndexHtml,
  renderSetupHtml,
  renderTermsHtml,
  resolveOperatorImprint,
} from "./landingHtml";

// IMPORTANT: Never import @x402/hono or @coinbase/x402 in this file to keep discovery cold starts < 10ms.

const REPO_URL = "https://github.com/exactjsondev/exactjson";
const X_URL = "https://x.com/exactjson";
const CONTACT_EMAIL = "hello@exactjson.com";
const SECURITY_EMAIL = "security@exactjson.com";
const SECURITY_TXT_EXPIRES = "2027-11-28T00:00:00Z";
const MCP_PACKAGE = "exactjson-mcp";
const MCP_REGISTRY_NAME = "io.github.exactjsondev/exactjson";
const GLAMA_URL = "https://glama.ai/mcp/servers/exactjsondev/exactjson";
const X402SCAN_URL = "https://www.x402scan.com/server/fd682ffe-1911-48a2-9fee-1c7ac6eed7bc";
const BRAND_HEADLINE = "ExactJSON — Live, deterministic x402 APIs for AI agents";
const EVM_OWNERSHIP_PROOF_RE = /^0x[0-9a-fA-F]{130}$/;

/**
 * Parses optional comma-separated EIP-191 ownership proof hex signatures from env.
 * Ignores blank or malformed tokens so misconfiguration never breaks discovery routes.
 */
export function parseOwnershipProofs(raw: string | undefined): string[] {
  if (!raw) return [];
  const seen = new Set<string>();
  const proofs: string[] = [];
  for (const token of raw.split(",")) {
    const trimmed = token.trim();
    const normalized = trimmed.toLowerCase();
    if (EVM_OWNERSHIP_PROOF_RE.test(trimmed) && !seen.has(normalized)) {
      seen.add(normalized);
      proofs.push(trimmed);
    }
  }
  return proofs;
}

export { resolveBaseUrl };

export function buildPrivacyPosture(baseUrl: string) {
  return {
    policy_url: `${baseUrl}/privacy`,
    stateless: true,
    stores_response_payloads: false,
    stores_prompts: false,
    stores_cookies: false,
    stores_raw_ip: false,
    unpaid_query_strings_logged: false,
    pii_query_scrubbing: [
      "vat:<CC>",
      "iban:<CC>",
      "addr:us_redacted",
      "coords:0.1deg",
      "lat:0.1deg",
      "entity:query",
      "citation:query",
      "trial:query",
      "chem:name",
      "recall:<category>",
      "<agency>:filtered",
    ],
    unpaid_retention_days: {
      challenged_402: 7,
      verify_failed: 14,
      client_error_4xx_503: 30,
      server_error_408_5xx: 90,
    },
    settled_fiscal_receipts:
      "Only settled HTTP 200 calls retain minimal statutory fiscal metadata (endpoint, scrubbed non-PII target, USD price, public Base payer address, tx hash, transport, latency, coarse ISO-2 payer_country) for 7 years per Dutch Art. 52(4) AWR (10 years where EU OSS Art. 369k applies).",
  } as const;
}

export async function indexHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";
  const format = negotiateContentType(c.req.header("accept"));

  c.header("Cache-Control", "public, max-age=300");
  c.header("Vary", "Accept");
  c.header("X-Content-Type-Options", "nosniff");
  c.header(
    "Link",
    [
      `<${baseUrl}/.well-known/api-catalog>; rel="api-catalog"`,
      `<${baseUrl}/openapi.json>; rel="service-desc"; type="application/openapi+json"`,
      `<${baseUrl}/llms.txt>; rel="service-doc"; type="text/plain"`,
      `<${baseUrl}/.well-known/x402>; rel="describedby"; type="application/json"`,
      `<${baseUrl}/.well-known/x402.json>; rel="describedby"; type="application/json"`,
      `<${baseUrl}/.well-known/mcp/server-card.json>; rel="describedby"; type="application/json"`,
    ].join(", "),
  );

  if (format === "html") {
    applyHtmlSecurityHeaders(c);
    return c.html(renderLandingHtml(baseUrl, network, resolveOperatorImprint(c.env)));
  }

  if (format === "markdown") {
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    return c.text(buildLlmsTxt(baseUrl, network), 200, {
      "Content-Type": "text/markdown; charset=utf-8",
    });
  }

  return c.json({
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    headline: BRAND_HEADLINE,
    description: `${BRAND_HEADLINE}. ${CATALOG.length} pay-per-call endpoints across 5 vertical MCP packs (markets, security, world, commerce, research), distilling primary-source registry and exchange feeds into ~2 KB deterministic JSON for $0.005–$0.015 Base USDC. Pay only on HTTP 200; errors settle $0.00.`,
    disclaimer: DISCLAIMER,
    privacy: buildPrivacyPosture(baseUrl),
    contact: CONTACT_EMAIL,
    security_contact: SECURITY_EMAIL,
    social: {
      x: X_URL,
      github: REPO_URL,
    },
    mcp: {
      package: MCP_PACKAGE,
      registry_name: MCP_REGISTRY_NAME,
      command: `npx -y ${MCP_PACKAGE}`,
      remote_url: `${baseUrl}/mcp`,
      transport: "streamable-http",
      server_card: `${baseUrl}/.well-known/mcp/server-card.json`,
      packs: {
        default: "markets",
        active: getActivePacks().map((p) => p.id),
        all_url: `${baseUrl}/mcp/all`,
        endpoints: Object.fromEntries(
          getActivePacks().map((p) => [p.id, `${baseUrl}${p.mcpPath}`]),
        ),
      },
    },
    discovery: {
      setup: `${baseUrl}/setup`,
      docs: `${baseUrl}/docs`,
      pricing: `${baseUrl}/pricing`,
      about: `${baseUrl}/about`,
      contact: `${baseUrl}/contact`,
      terms: `${baseUrl}/terms`,
      privacy: `${baseUrl}/privacy`,
      attributions: `${baseUrl}/attributions`,
      x402: `${baseUrl}/.well-known/x402`,
      x402_json: `${baseUrl}/.well-known/x402.json`,
      api_catalog: `${baseUrl}/.well-known/api-catalog`,
      mcp: `${baseUrl}/mcp`,
      mcp_server_card: `${baseUrl}/.well-known/mcp/server-card.json`,
      agent_card: `${baseUrl}/.well-known/agent-card.json`,
      openapi: `${baseUrl}/openapi.json`,
      samples: `${baseUrl}/samples`,
      llms: `${baseUrl}/llms.txt`,
      sitemap: `${baseUrl}/sitemap.xml`,
      security_txt: `${baseUrl}/.well-known/security.txt`,
      health: `${baseUrl}/health`,
    },
    endpoints: CATALOG.map((entry) => ({
      method: entry.method,
      path: entry.path,
      price_usd: entry.priceAmount,
      summary: entry.summary,
    })),
  });
}

export async function healthHandler(c: Context<AppBindings>) {
  const mainnetMissingDb = c.env.APP_ENV === "mainnet" && !c.env.DB;
  const control = mainnetMissingDb
    ? { paused: true, updated_at: null, unavailable: true }
    : await getServiceControlState(c.env.DB, isolateCache, {
        waitUntil: createWaitUntil(c),
      });
  const isUnavailable = Boolean(control.unavailable);
  c.header("Cache-Control", "no-store");
  return c.json(
    {
      status: isUnavailable ? "degraded" : "ok",
      service: SERVICE_NAME,
      env: c.env.APP_ENV || "testnet",
      network: c.env.X402_NETWORK || "eip155:84532",
      version: SERVICE_VERSION,
      paused: control.paused,
      ...(isUnavailable ? { unavailable: true } : {}),
    },
    isUnavailable ? 503 : 200,
  );
}

export function wellKnownX402Handler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const ownershipProofs = parseOwnershipProofs(c.env.X402_OWNERSHIP_PROOFS);
  c.header("Cache-Control", "public, max-age=300");
  return c.json({
    version: 1,
    resources: CATALOG.map((entry) => `${entry.method} ${baseUrl}${entry.path}`),
    ...(ownershipProofs.length > 0 ? { ownershipProofs } : {}),
  });
}

export function samplesIndexHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";
  const format = negotiateContentType(c.req.header("accept"));

  c.header("Vary", "Accept");
  c.header("X-Content-Type-Options", "nosniff");

  if (format === "html") {
    c.header("Cache-Control", "public, max-age=300");
    applyHtmlSecurityHeaders(c);
    return c.html(renderSamplesIndexHtml(baseUrl, network, resolveOperatorImprint(c.env)));
  }

  if (format === "markdown") {
    c.header("Cache-Control", "public, max-age=300");
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    return c.text(buildSamplesIndexMarkdown(baseUrl), 200, {
      "Content-Type": "text/markdown; charset=utf-8",
    });
  }

  c.header("Cache-Control", "public, max-age=86400");

  return c.json({
    sample: true,
    notice:
      "Static illustrative responses ($0.00). Call the live /v1/* endpoints with x402 for real-time data.",
    service: SERVICE_NAME,
    version: SERVICE_VERSION,
    count: CATALOG.length,
    samples: CATALOG.map((entry) => ({
      id: entry.id,
      pack: entry.pack,
      endpoint: entry.path,
      price_usd: entry.priceAmount,
      sample_url: `${baseUrl}/samples/${entry.id}.json`,
      live_example_url: `${baseUrl}${entry.path}?${new URLSearchParams(entry.exampleQueryParams).toString()}`,
    })),
  });
}

export function sampleByIdHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";
  const rawId = (c.req.param("id") ?? "").trim();
  const forceJson = rawId.endsWith(".json");
  const normalizedId = forceJson ? rawId.slice(0, -5) : rawId;
  const format = forceJson ? "json" : negotiateContentType(c.req.header("accept"));

  c.header("Vary", "Accept");
  c.header("X-Content-Type-Options", "nosniff");

  if (!normalizedId || !Object.hasOwn(CATALOG_BY_ID, normalizedId)) {
    c.header("Cache-Control", "no-store");
    if (format === "html") {
      applyHtmlSecurityHeaders(c);
      return c.html(renderNotFoundHtml(baseUrl, c.req.path, resolveOperatorImprint(c.env)), 404);
    }
    if (format === "markdown") {
      c.header("X-Frame-Options", "DENY");
      c.header("Content-Security-Policy", "default-src 'none'; sandbox");
      return c.text(buildNotFoundMarkdown(baseUrl, c.req.path), 404, {
        "Content-Type": "text/markdown; charset=utf-8",
      });
    }
    return c.json(
      {
        error: "SAMPLE_NOT_FOUND",
        message: "No static sample exists for that endpoint ID.",
        samples_index: `${baseUrl}/samples`,
      },
      404,
    );
  }

  const entry = CATALOG_BY_ID[normalizedId as keyof typeof CATALOG_BY_ID];
  const liveExampleUrl = `${baseUrl}${entry.path}?${new URLSearchParams(entry.exampleQueryParams).toString()}`;

  if (format === "html") {
    c.header("Cache-Control", "public, max-age=300");
    applyHtmlSecurityHeaders(c);
    return c.html(renderSampleDetailHtml(entry, baseUrl, network, resolveOperatorImprint(c.env)));
  }

  if (format === "markdown") {
    c.header("Cache-Control", "public, max-age=300");
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    return c.text(buildSampleDetailMarkdown(entry, baseUrl), 200, {
      "Content-Type": "text/markdown; charset=utf-8",
    });
  }

  c.header("Cache-Control", "public, max-age=86400");

  return c.json({
    sample: true,
    notice:
      "Static illustrative response ($0.00). Call the live endpoint with x402 for real-time data.",
    id: entry.id,
    pack: entry.pack,
    endpoint: entry.path,
    price_usd: entry.priceAmount,
    live_example_url: liveExampleUrl,
    sample_response: entry.outputExample,
  });
}

export function openApiHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  c.header("Cache-Control", "public, max-age=300");

  const p = (id: Parameters<typeof getEndpointById>[0]) => getEndpointById(id).priceFormatted;

  const paths: Record<string, unknown> = {};
  for (const entry of CATALOG) {
    const cleanInputSchema = toHttpInputSchema(entry.inputSchema);
    const requiredSet = new Set(cleanInputSchema.required);
    const parameters = Object.entries(cleanInputSchema.properties).map(
      ([paramName, propSchema]) => ({
        name: paramName,
        in: "query",
        required: requiredSet.has(paramName),
        description:
          typeof propSchema.description === "string"
            ? propSchema.description
            : entry.queryParamDescription,
        schema: propSchema,
        ...(propSchema.example !== undefined ? { example: propSchema.example } : {}),
      }),
    );

    paths[entry.path] = {
      get: {
        operationId: entry.id,
        summary: entry.summary,
        description: entry.description,
        security: [],
        "x-payment-info": {
          protocols: [{ x402: {} }],
          price: {
            mode: "fixed",
            currency: "USD",
            amount: entry.priceAmount,
          },
        },
        parameters,
        responses: {
          "200": {
            description: "Successful paid response (payment settled).",
            headers: {
              "PAYMENT-RESPONSE": {
                description: "Base64-encoded x402 V2 settlement receipt.",
                schema: { type: "string" },
              },
            },
            content: {
              "application/json": {
                schema: entry.outputSchema,
                example: entry.outputExample,
              },
            },
          },
          "400": {
            description: "Invalid query parameter (payment NOT settled).",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "402": {
            description:
              "Payment Required - x402 V2 payment terms returned in PAYMENT-REQUIRED header.",
            headers: {
              "PAYMENT-REQUIRED": {
                description: "Base64-encoded x402 V2 PaymentRequired payload.",
                schema: { type: "string" },
              },
            },
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/PaymentRequiredResponse" },
              },
            },
          },
          "404": {
            description:
              "Requested resource (market, package, domain, CVE, airport, port, grid region, country, entity, DOI, chemical, or trial) not found (payment NOT settled).",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "405": {
            description: "Method not allowed; use HTTP GET (payment NOT settled).",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "502": {
            description: "Upstream data provider unavailable (payment NOT settled).",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
          "503": {
            description: "Service temporarily paused by operator (payment NOT charged).",
            content: {
              "application/json": {
                schema: { $ref: "#/components/schemas/ErrorResponse" },
              },
            },
          },
        },
      },
    };
  }

  const ownershipProofs = parseOwnershipProofs(c.env.X402_OWNERSHIP_PROOFS);

  return c.json({
    openapi: "3.1.0",
    ...(ownershipProofs.length > 0 ? { "x-discovery": { ownershipProofs } } : {}),
    info: {
      title: `${BRAND_HEADLINE}`,
      version: SERVICE_VERSION,
      termsOfService: `${baseUrl}/terms`,
      description: `${BRAND_HEADLINE}. ${CATALOG.length} pay-per-call endpoints across 5 vertical MCP packs (markets, security, world, commerce, research), distilling primary-source registry and exchange feeds into ~2 KB deterministic JSON for $0.005–$0.015 Base USDC. Pay only on HTTP 200; errors settle $0.00. ${DISCLAIMER}`,
      "x-guidance": `Pay per request via x402 V2 (exact EVM USDC in PAYMENT-SIGNATURE header via @x402/fetch, Python x402[httpx,evm], Coinbase Wallet MCP at https://wallet-mcp.coinbase.com, or npx agentcash@latest fetch against /v1/*), Remote Streamable HTTP MCP (${baseUrl}/mcp for markets, ${baseUrl}/mcp/security for security, ${baseUrl}/mcp/world for world, ${baseUrl}/mcp/commerce for commerce, ${baseUrl}/mcp/research for research, ${baseUrl}/mcp/all for all packs), or stdio MCP (\`npx -y ${MCP_PACKAGE}\` / \`--pack security\` / \`--pack world\` / \`--pack commerce\` / \`--pack research\`). Unpaid probes return HTTP 402 with PAYMENT-REQUIRED terms and a terms-of-service link (${baseUrl}/terms). Only HTTP 200 settles; 400/404/502/503 never settle. Recommended chains: call /v1/perps/snapshot (${p("perps_snapshot")}) + /v1/execution/quote-check (${p("execution_quote_check")}) for Hyperliquid funding and multi-tier L2 slippage, /v1/perps/screener (${p("perps_screener")}) to rank perp carry/OI, and /v1/macro/liquidity (${p("macro_liquidity")}) for U.S. Treasury TGA and NY Fed SOFR/RRP liquidity; call /v1/oss/package-audit (${p("oss_package_audit")}) + /v1/oss/runtime-eol (${p("oss_runtime_eol")}) before installing dependencies; call /v1/net/domain-trust (${p("net_domain_trust")}) for malware sinkhole, SPF/DMARC, RFC 8659 CAA, HTTP/3 ECH, DANE TLSA, and RDAP age; call /v1/sec/cve-triage (${p("sec_cve_triage")}) for CISA KEV + EPSS triage and /v1/ai/model-audit (${p("ai_model_audit")}) for Hugging Face weight/license checks; call /v1/entity/company-verify (${p("entity_company_verify")}) + /v1/commerce/vat-verify (${p("commerce_vat_verify")}) + /v1/macro/country-risk (${p("macro_country_risk")}) for B2B entity/VAT/sovereign data; track U.S. rulemaking via /v1/gov/regulatory-pulse (${p("gov_regulatory_pulse")}) and U.S. CPSC/openFDA recalls via /v1/consumer/safety-recall (${p("consumer_safety_recall")}); check citations via /v1/science/citation-verify (${p("science_citation_verify")}), clinical trials via /v1/bio/drug-trial-brief (${p("bio_drug_trial_brief")}), and PubChem GHS metadata via /v1/chem/hazard-profile (${p("chem_hazard_profile")}); monitor physical telemetry via /v1/aviation/airport-delays (${p("aviation_airport_delays")}), /v1/maritime/port-conditions (${p("maritime_port_conditions")}), /v1/travel/destination-brief (${p("travel_destination_brief")}), /v1/space/weather-gnss (${p("space_weather_gnss")}), /v1/solar/site-window (${p("solar_site_window")}), /v1/energy/grid-carbon (${p("energy_grid_carbon")}), and /v1/geo/hazard-brief (${p("geo_hazard_brief")}). Stateless privacy posture (${baseUrl}/privacy): zero response payloads, prompts, cookies, or raw IPs stored; unpaid 402/400 calls log zero raw query strings (auto-pruned in 7–30d); sensitive inputs (vat:<CC>, iban:<CC>, addresses, exact coordinates, free-text queries) are scrubbed; only settled HTTP 200 calls retain minimal statutory fiscal metadata per Dutch Art. 52(4) AWR. Data attributions: ${baseUrl}/attributions. ${DISCLAIMER}`,
      "x-privacy": buildPrivacyPosture(baseUrl),
      contact: {
        name: `${SERVICE_NAME} Support`,
        url: `${baseUrl}/contact`,
        email: CONTACT_EMAIL,
      },
      license: {
        name: "MIT",
        identifier: "MIT",
        url: `${REPO_URL}/blob/main/LICENSE`,
      },
    },
    externalDocs: {
      description: "ExactJSON API Documentation & Versioning Policy",
      url: `${baseUrl}/docs`,
    },
    servers: [{ url: baseUrl }],
    security: [],
    paths,
    components: {
      schemas: {
        ErrorResponse: {
          type: "object",
          required: ["error", "message"],
          properties: {
            error: {
              type: "string",
              description: "Machine-readable error code",
            },
            message: {
              type: "string",
              description: "Human-readable error explanation",
            },
          },
        },
        PaymentRequiredResponse: {
          type: "object",
          required: ["error", "protocol", "endpoint", "price_usd", "network", "asset"],
          properties: {
            error: { type: "string" },
            protocol: { type: "string" },
            endpoint: { type: "string" },
            price_usd: { type: "string" },
            network: { type: "string" },
            asset: { type: "string" },
            pay_to: { type: "string" },
            pay_only_on_success: { type: "boolean" },
            how_to_pay: { type: "string" },
            docs: { type: "string" },
            openapi: { type: "string" },
            sample_preview: { type: "string" },
            terms_of_service: { type: "string" },
          },
        },
      },
    },
  });
}

export function buildLlmsTxt(baseUrl: string, network: string): string {
  const p = (id: Parameters<typeof getEndpointById>[0]) => getEndpointById(id).priceFormatted;

  const lines = [
    `# ${BRAND_HEADLINE} (v${SERVICE_VERSION})`,
    "",
    `> ${BRAND_HEADLINE}. ${CATALOG.length} pay-per-call x402 V2 endpoints across 5 vertical MCP packs (\`markets\`, \`security\`, \`world\`, \`commerce\`, \`research\`), distilling primary-source registry and exchange feeds into ~2 KB deterministic JSON for $0.005–$0.015 Base USDC. Pay only on HTTP 200; errors settle $0.00. ${DISCLAIMER}`,
    "",
    "## When to Use ExactJSON",
    "- **Use ExactJSON when** an AI agent needs pre-computed, deterministic, ~2 KB JSON answers for Hyperliquid perpetuals funding/orderbooks/slippage, U.S. Treasury + NY Fed USD liquidity, pre-install OSS package audits, domain phishing/SPF/DMARC/CAA/HTTP3-ECH/TLSA/RDAP trust checks, CVE exploitation urgency (CISA KEV + EPSS), runtime EOL lifecycles, Hugging Face model weight/license checks, airport METAR/FAA delays, maritime port wave/wind telemetry, NOAA space weather & GNSS disturbance levels, physical site hazards (GDACS/USGS/EPA TRI), GOV.UK FCDO destination advisories, NASA POWER + MET Norway solar/wind windows, 27-country EU Fraunhofer grid renewables, EU VIES VAT/IBAN/BIC checks, GLEIF/SEC corporate lookup, World Bank sovereign indicators, U.S. Federal Register rulemaking dockets, U.S. CPSC/openFDA product recalls, academic DOI/Retraction Watch citation checks, PubChem/ECHA GHS chemical metadata, or ClinicalTrials.gov Phase 2/3 trial catalysts — without managing API keys or burning context tokens on raw 200 KB dumps.",
    "- **Do NOT use ExactJSON for** executing trades directly (ExactJSON is read-only informational data), life-safety or aviation/maritime dispatch clearance, clinical or legal certification, high-risk EU AI Act systems, private wallet portfolio balances, or historical multi-year OHLCV backtests.",
    "",
    "## Quickstart for AI Agents",
    `- Remote Streamable HTTP MCP (x402 V2 native clients): \`${baseUrl}/mcp\` (\`markets\` pack, <=15 tools), \`${baseUrl}/mcp/security\` (\`security\` pack, <=15 tools), \`${baseUrl}/mcp/world\` (\`world\` pack, <=15 tools), \`${baseUrl}/mcp/commerce\` (\`commerce\` pack, <=15 tools), \`${baseUrl}/mcp/research\` (\`research\` pack, <=15 tools), or \`${baseUrl}/mcp/all\``,
    `- Local Stdio MCP (Claude Desktop / Cursor / OpenClaw): \`npx -y ${MCP_PACKAGE}\` (default \`markets\`; pass \`--pack security\`, \`--pack world\`, \`--pack commerce\`, \`--pack research\`, or \`--pack all\`; set \`BUYER_PRIVATE_KEY\` and \`MAX_PAYMENT_USD=$0.05\`)`,
    `- Zero-Key & SDK Clients: Coinbase Wallet MCP (\`https://wallet-mcp.coinbase.com\`, docs: \`https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/wallet-mcp\`), AgentCash (\`npx agentcash@latest fetch\`), TypeScript \`@x402/fetch\`, or Python \`x402[httpx,evm]\` (\`x402HttpxClient\` with \`x402Client().set_spend_controls({"max_amount_per_payment": "$0.05"})\`).`,
    `- Free Health Check: \`GET ${baseUrl}/health\``,
    `- Paid HTTP Protocol: x402 V2 (\`exact\` EVM scheme, USDC on \`${network}\`). Send payment via \`PAYMENT-SIGNATURE\`; inspect \`PAYMENT-REQUIRED\` on \`402\` and \`PAYMENT-RESPONSE\` on \`200\`.`,
    `- Pay-Only-On-Success: \`400\`, \`404\`, \`502\`, and \`503\` responses are never settled. Submitting a signed authorization constitutes acceptance of ${baseUrl}/terms.`,
    "",
    "## Recommended Agent Workflows (Cost-Optimized)",
    `- **Perps Book & Slippage Check (${p("perps_snapshot")}-${p("execution_quote_check")}):** Use \`/v1/perps/snapshot?coin=BTC\` (${p("perps_snapshot")}) for funding/OI/spread, \`/v1/execution/quote-check?coin=BTC\` (${p("execution_quote_check")}) for multi-tier L2 VWAP slippage, or \`/v1/perps/screener\` (${p("perps_screener")}) to rank markets by funding APR and OI.`,
    `- **U.S. Macro & Sovereign Brief ($0.02):** Pair \`/v1/macro/liquidity\` (${p("macro_liquidity")}) for Treasury TGA/SOFR/RRP liquidity with \`/v1/macro/country-risk?country=NL\` (${p("macro_country_risk")}) for World Bank macro and governance metrics.`,
    `- **Pre-Install Supply-Chain & EOL Check ($0.015):** Call \`/v1/oss/package-audit?package=lodash&ecosystem=npm\` (${p("oss_package_audit")}) + \`/v1/oss/runtime-eol?product=nodejs&cycle=20\` (${p("oss_runtime_eol")}) before adding dependencies or upgrading stacks.`,
    `- **Domain, TLS, CVE & Model Checks ($0.005-$0.01):** Call \`/v1/net/domain-trust?domain=stripe.com\` (${p("net_domain_trust")}) for malware sinkhole, SPF/DMARC, CAA/HTTP3-ECH/TLSA & RDAP age, \`/v1/sec/cve-triage?cve=CVE-2024-3094\` (${p("sec_cve_triage")}) for KEV+EPSS urgency, and \`/v1/ai/model-audit?model=Qwen/Qwen2.5-7B-Instruct\` (${p("ai_model_audit")}) before loading Hugging Face weights.`,
    `- **Physical Telemetry, Energy & Hazard Briefs ($0.005-$0.015):** Pair \`/v1/aviation/airport-delays?airport=JFK\` (${p("aviation_airport_delays")}) + \`/v1/maritime/port-conditions?port=NLRTM\` (${p("maritime_port_conditions")}) + \`/v1/travel/destination-brief?country=JP\` (${p("travel_destination_brief")}) for transport & advisory context, \`/v1/space/weather-gnss?lat=37.77\` (${p("space_weather_gnss")}) + \`/v1/solar/site-window?lat=52.3676&lon=4.9041\` (${p("solar_site_window")}) + \`/v1/energy/grid-carbon?region=DE\` (${p("energy_grid_carbon")}) for space/weather & EU grid renewables, and \`/v1/geo/hazard-brief?lat=37.7749&lon=-122.4194\` (${p("geo_hazard_brief")}) for site hazards.`,
    `- **B2B Registry, Policy & Recall Checks ($0.01-$0.02):** Pair \`/v1/entity/company-verify?query=Apple%20Inc.\` (${p("entity_company_verify")}) + \`/v1/commerce/vat-verify?vat=IE6388047V\` (${p("commerce_vat_verify")}) for GLEIF/SEC/VIES registry lookups, \`/v1/gov/regulatory-pulse?agency=sec\` (${p("gov_regulatory_pulse")}) for U.S. Federal Register rulemaking, and \`/v1/consumer/safety-recall?query=stroller\` (${p("consumer_safety_recall")}) for U.S. CPSC/openFDA recall matching.`,
    `- **Citation, Biotech & Chemical Checks ($0.005-$0.015):** Pair \`/v1/science/citation-verify?doi=10.1038/s41586-021-03819-2\` (${p("science_citation_verify")}) to detect retracted DOIs, \`/v1/bio/drug-trial-brief?drug=semaglutide\` (${p("bio_drug_trial_brief")}) for Phase 2/3 ClinicalTrials.gov catalysts, and \`/v1/chem/hazard-profile?query=71-43-2\` (${p("chem_hazard_profile")}) for PubChem/ECHA GHS chemical metadata.`,
    "",
    "## Retry & Spend Discipline",
    '- Set a client spend cap (e.g. `maxAmountPerPayment: "$0.05"`).',
    "- Do not retry `400` or `404` without fixing query parameters; back off on `502`/`503`. None of `400`/`404`/`502`/`503` settle payment.",
    "",
    "## Privacy & Data Retention",
    "- **Stateless & zero payload logging:** `/v1/*` and `/mcp*` are stateless and set zero cookies. ExactJSON never stores response JSON bodies, LLM prompts, or raw client IP addresses.",
    "- **PII input scrubbing & auto-pruning:** Unpaid `402` and rejected `400` calls log no raw query strings (`CHALLENGED_402` auto-pruned after 7d, `VERIFY_FAILED` after 14d, `4xx/503` after 30d, `408/5xx` after 90d). Sensitive query targets are scrubbed before logging (`vat:<CC>`, `iban:<CC>`, `addr:us_redacted`, `0.1°` coarsened coordinates, and free-text entity/research/recall/regulatory queries).",
    `- **Statutory fiscal receipts (\`HTTP 200\` only):** Only settled paid calls retain minimal fiscal metadata (endpoint, scrubbed non-PII target, USD price, public Base payer address, tx hash, transport, latency, coarse ISO-2 \`payer_country\`) for 7 years per Dutch \`Art. 52(4)\` AWR (10 years if EU OSS applies). Full policy: ${baseUrl}/privacy.`,
    "",
    "## Versioning & Deprecation Policy",
    "- Paid endpoints are path-versioned (`/v1/*`). Additive fields within `v1` are non-breaking; planned breaking changes ship under `/v2/*` with 90 days notice via HTTP `Deprecation` and `Sunset` headers where practicable, excluding urgent changes or removals required by upstream outages, third-party terms/licensing changes, security advisories, or legal obligations.",
    "",
    "## Paid Endpoints",
    ...CATALOG.map(
      (entry) =>
        `- \`${entry.method} ${baseUrl}${entry.path}?${new URLSearchParams(entry.exampleQueryParams).toString()}\` (${entry.priceFormatted} USD): ${entry.description}`,
    ),
    "",
    "## Discovery & Metadata",
    `- Quickstart (MCP, Agent Prompt & SDK): ${baseUrl}/setup`,
    `- API Documentation: ${baseUrl}/docs`,
    `- Pricing Table: ${baseUrl}/pricing`,
    `- About ExactJSON: ${baseUrl}/about`,
    `- Contact & Support: ${baseUrl}/contact`,
    `- Terms of Service (HTML & Accept: text/markdown): ${baseUrl}/terms`,
    `- Privacy Policy (GDPR Art. 13): ${baseUrl}/privacy`,
    `- Data Sources & Attributions: ${baseUrl}/attributions`,
    `- Remote Streamable HTTP MCP: ${baseUrl}/mcp`,
    `- x402 Manifest: ${baseUrl}/.well-known/x402`,
    `- x402 Manifest (JSON alias): ${baseUrl}/.well-known/x402.json`,
    `- RFC 9727 API Catalog: ${baseUrl}/.well-known/api-catalog`,
    `- MCP Server Card: ${baseUrl}/.well-known/mcp/server-card.json`,
    `- A2A Agent Card: ${baseUrl}/.well-known/agent-card.json`,
    `- OpenAPI 3.1 Spec: ${baseUrl}/openapi.json`,
    `- Static Sample Outputs ($0.00): ${baseUrl}/samples`,
    `- Sitemap: ${baseUrl}/sitemap.xml`,
    `- Security Policy (RFC 9116): ${baseUrl}/.well-known/security.txt`,
    `- Health Check: ${baseUrl}/health`,
    `- GitHub & Docs: ${REPO_URL}`,
    `- X (Twitter): ${X_URL}`,
    `- npm MCP Package: https://www.npmjs.com/package/${MCP_PACKAGE}`,
    `- Official MCP Registry: ${MCP_REGISTRY_NAME}`,
    `- Glama MCP Listing: ${GLAMA_URL}`,
    `- x402scan Listing: ${X402SCAN_URL}`,
    `- Contact: ${CONTACT_EMAIL}`,
    `- Security Disclosures: ${SECURITY_EMAIL}`,
    "",
    "## Disclaimer",
    DISCLAIMER,
    "",
  ];

  return lines.join("\n");
}

export function llmsTxtHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";

  return c.text(buildLlmsTxt(baseUrl, network), 200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "public, max-age=300",
  });
}

export function agentCardHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";
  c.header("Cache-Control", "public, max-age=300");

  return c.json({
    name: SERVICE_NAME,
    description: `${BRAND_HEADLINE}. ${CATALOG.length} pay-per-call x402 V2 endpoints across 5 vertical MCP packs (markets, security, world, commerce, research), distilling primary-source registry and exchange feeds into ~2 KB deterministic JSON for $0.005–$0.015 Base USDC. Pay only on HTTP 200; errors settle $0.00. ${DISCLAIMER}`,
    url: baseUrl,
    version: SERVICE_VERSION,
    documentationUrl: `${baseUrl}/llms.txt`,
    provider: {
      organization: SERVICE_NAME,
      url: baseUrl,
    },
    capabilities: {
      streaming: false,
      pushNotifications: false,
      stateTransitionHistory: false,
    },
    defaultInputModes: ["application/json"],
    defaultOutputModes: ["application/json"],
    authentication: {
      schemes: ["x402"],
      network,
    },
    skills: CATALOG.map((entry) => ({
      id: entry.id,
      name: entry.summary,
      description: `${entry.description} (${entry.method} ${baseUrl}${entry.path}, ${entry.priceFormatted} USD via x402 V2)`,
      tags: [...entry.tags, "x402"],
      examples: [
        `${entry.method} ${baseUrl}${entry.path}?${new URLSearchParams(entry.exampleQueryParams).toString()}`,
      ],
    })),
    privacy: buildPrivacyPosture(baseUrl),
    links: {
      terms: `${baseUrl}/terms`,
      privacy: `${baseUrl}/privacy`,
      attributions: `${baseUrl}/attributions`,
      x402: `${baseUrl}/.well-known/x402`,
      x402_json: `${baseUrl}/.well-known/x402.json`,
      api_catalog: `${baseUrl}/.well-known/api-catalog`,
      mcp: `${baseUrl}/mcp`,
      mcp_server_card: `${baseUrl}/.well-known/mcp/server-card.json`,
      openapi: `${baseUrl}/openapi.json`,
      samples: `${baseUrl}/samples`,
      llms: `${baseUrl}/llms.txt`,
      health: `${baseUrl}/health`,
    },
  });
}

export function apiCatalogHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const body = JSON.stringify({
    linkset: [
      {
        anchor: baseUrl,
        "service-desc": [
          {
            href: `${baseUrl}/openapi.json`,
            type: "application/openapi+json",
          },
        ],
        "service-doc": [
          {
            href: `${baseUrl}/llms.txt`,
            type: "text/plain",
          },
          {
            href: REPO_URL,
            type: "text/html",
          },
        ],
        status: [
          {
            href: `${baseUrl}/health`,
            type: "application/json",
          },
        ],
        describedby: [
          {
            href: `${baseUrl}/.well-known/x402`,
            type: "application/json",
          },
          {
            href: `${baseUrl}/.well-known/x402.json`,
            type: "application/json",
          },
          {
            href: `${baseUrl}/.well-known/agent-card.json`,
            type: "application/json",
          },
          {
            href: `${baseUrl}/.well-known/mcp/server-card.json`,
            type: "application/json",
          },
        ],
      },
    ],
  });

  return c.body(body, 200, {
    "Content-Type": 'application/linkset+json; profile="https://www.rfc-editor.org/info/rfc9727"',
    "Cache-Control": "public, max-age=300",
  });
}

export function mcpServerCardHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";
  c.header("Cache-Control", "public, max-age=300");

  return c.json({
    serverInfo: {
      name: MCP_REGISTRY_NAME,
      title: BRAND_HEADLINE,
      version: SERVICE_VERSION,
    },
    description: `${BRAND_HEADLINE}. ${CATALOG.length} pay-per-call x402 V2 endpoints across 5 vertical MCP packs (markets, security, world, commerce, research), distilling primary-source registry and exchange feeds into ~2 KB deterministic JSON for $0.005–$0.015 Base USDC. ${DISCLAIMER}`,
    websiteUrl: baseUrl,
    documentationUrl: `${baseUrl}/llms.txt`,
    repository: {
      url: REPO_URL,
      source: "github",
      subfolder: "mcp",
    },
    transport: {
      type: "streamable-http",
      endpoint: `${baseUrl}/mcp`,
    },
    remotes: [
      {
        type: "streamable-http",
        url: `${baseUrl}/mcp`,
      },
      ...getActivePacks().map((pack) => ({
        type: "streamable-http",
        url: `${baseUrl}${pack.mcpPath}`,
      })),
      {
        type: "streamable-http",
        url: `${baseUrl}/mcp/all`,
      },
    ],
    packages: [
      {
        registryType: "npm",
        identifier: MCP_PACKAGE,
        version: SERVICE_VERSION,
        transport: { type: "stdio" },
      },
    ],
    authentication: {
      schemes: ["x402"],
      network,
      asset: "USDC",
    },
    capabilities: {
      tools: true,
      resources: false,
      prompts: false,
    },
    tools: buildMcpTools(),
    privacy: buildPrivacyPosture(baseUrl),
    links: {
      docs: `${baseUrl}/docs`,
      pricing: `${baseUrl}/pricing`,
      terms: `${baseUrl}/terms`,
      privacy: `${baseUrl}/privacy`,
      attributions: `${baseUrl}/attributions`,
      mcp: `${baseUrl}/mcp`,
      x402: `${baseUrl}/.well-known/x402`,
      x402_json: `${baseUrl}/.well-known/x402.json`,
      api_catalog: `${baseUrl}/.well-known/api-catalog`,
      agent_card: `${baseUrl}/.well-known/agent-card.json`,
      openapi: `${baseUrl}/openapi.json`,
      samples: `${baseUrl}/samples`,
      llms: `${baseUrl}/llms.txt`,
    },
  });
}

export function escapeXml(value: string): string {
  return value
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

function respondHtmlOrMarkdown(c: Context<AppBindings>, htmlBody: string, markdownBody: string) {
  c.header("Cache-Control", "public, max-age=300");
  c.header("Vary", "Accept");
  c.header("X-Content-Type-Options", "nosniff");

  if (negotiateContentType(c.req.header("accept")) === "markdown") {
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    return c.text(markdownBody, 200, {
      "Content-Type": "text/markdown; charset=utf-8",
    });
  }

  applyHtmlSecurityHeaders(c);
  return c.html(htmlBody);
}

export function setupPageHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";
  return respondHtmlOrMarkdown(
    c,
    renderSetupHtml(baseUrl, network, resolveOperatorImprint(c.env)),
    buildSetupMarkdown(baseUrl, network),
  );
}

export function docsPageHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";
  return respondHtmlOrMarkdown(
    c,
    renderDocsHtml(baseUrl, network, resolveOperatorImprint(c.env)),
    buildLlmsTxt(baseUrl, network),
  );
}

export function pricingPageHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";
  const markdown = [
    `# ExactJSON Pricing — Pay-Per-Call Base USDC (${network})`,
    "",
    "Zero subscriptions, zero API keys. ExactJSON is offered for business, developer, and research integrations (B2B); prices are stated exclusive of VAT (excl. btw, where applicable). Only HTTP 200 responses settle payment.",
    "",
    "Every settled HTTP 200 call returns a verifiable Base on-chain receipt in `PAYMENT-RESPONSE` and retains minimal statutory fiscal metadata per Dutch bookkeeping rules (Art. 52(4) AWR) — see `/terms` and `/privacy`.",
    "",
    "| Endpoint | Price (USDC) | Summary |",
    "| --- | --- | --- |",
    ...CATALOG.map((e) => `| \`${e.method} ${e.path}\` | ${e.priceFormatted} | ${e.summary} |`),
    "",
    `Full documentation: ${baseUrl}/docs · OpenAPI: ${baseUrl}/openapi.json · Terms: ${baseUrl}/terms`,
    "",
  ].join("\n");
  return respondHtmlOrMarkdown(
    c,
    renderPricingHtml(baseUrl, network, resolveOperatorImprint(c.env)),
    markdown,
  );
}

export function aboutPageHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const network = c.env.X402_NETWORK || "eip155:8453";
  const markdown = [
    `# About ExactJSON (v${SERVICE_VERSION})`,
    "",
    `ExactJSON provides ${CATALOG.length} live, deterministic, compact JSON APIs and MCP tools for AI agents on Base USDC (${network}) via Cloudflare Workers + D1.`,
    "",
    `- Fail-closed primary sources: endpoints query live public registries and open feeds (OSV, CISA KEV, EU Commission VIES, FAA, NOAA, GLEIF, Crossref, ClinicalTrials.gov) and fail closed with HTTP 502 ($0.00 charged) whenever a primary upstream is unavailable.`,
    `- Stateless privacy by design: never stores response payloads, prompts, cookies, or raw IPs; unpaid 402/400 calls log zero raw query strings (auto-pruned in 7–30 days), sensitive inputs (vat:<CC>, iban:<CC>, street addresses, exact coordinates, free-text queries) are scrubbed, and only settled HTTP 200 calls retain minimal statutory fiscal metadata per Dutch Art. 52(4) AWR (${baseUrl}/privacy).`,
    `- Data Sources & Attributions: ${baseUrl}/attributions`,
    `- Terms of Service: ${baseUrl}/terms`,
    `- Privacy Policy: ${baseUrl}/privacy`,
    `- Open source (MIT): ${REPO_URL}`,
    `- X: ${X_URL}`,
    `- npm MCP Package: https://www.npmjs.com/package/${MCP_PACKAGE} (${MCP_REGISTRY_NAME})`,
    `- Glama MCP Listing: ${GLAMA_URL}`,
    `- x402scan Listing: ${X402SCAN_URL}`,
    `- Contact: ${CONTACT_EMAIL}`,
    `- Security Disclosures: ${SECURITY_EMAIL} (${baseUrl}/.well-known/security.txt)`,
    "",
    DISCLAIMER,
    "",
  ].join("\n");
  return respondHtmlOrMarkdown(
    c,
    renderAboutHtml(baseUrl, network, resolveOperatorImprint(c.env)),
    markdown,
  );
}

export function contactPageHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const imprint = resolveOperatorImprint(c.env);
  const markdown = [
    "# Contact ExactJSON",
    "",
    `- Support & Privacy Email: ${CONTACT_EMAIL}`,
    `- Security Disclosures: ${SECURITY_EMAIL} (${baseUrl}/.well-known/security.txt)`,
    ...(imprint.isRegistered
      ? [
          `- Operator: ${imprint.legalName}${imprint.kvkNumber ? ` (KvK ${imprint.kvkNumber})` : ""}`,
        ]
      : ["- Location: Netherlands"]),
    `- Terms: ${baseUrl}/terms`,
    `- Privacy: ${baseUrl}/privacy`,
    `- Data Sources: ${baseUrl}/attributions`,
    `- X: ${X_URL}`,
    `- GitHub Issues: ${REPO_URL}/issues`,
    `- npm MCP Package: https://www.npmjs.com/package/${MCP_PACKAGE} (${MCP_REGISTRY_NAME})`,
    `- Glama MCP Listing: ${GLAMA_URL}`,
    `- x402scan Listing: ${X402SCAN_URL}`,
    `- Live Status: ${baseUrl}/health`,
    "",
    "Never send private keys or seed phrases; EIP-3009 signing happens strictly client-side.",
    "",
  ].join("\n");
  return respondHtmlOrMarkdown(c, renderContactHtml(baseUrl, imprint), markdown);
}

export function termsPageHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const imprint = resolveOperatorImprint(c.env);
  return respondHtmlOrMarkdown(
    c,
    renderTermsHtml(baseUrl, imprint),
    buildTermsMarkdown(baseUrl, imprint),
  );
}

export function termsMarkdownFileHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const imprint = resolveOperatorImprint(c.env);
  c.header("Cache-Control", "public, max-age=300");
  c.header("X-Content-Type-Options", "nosniff");
  c.header("X-Frame-Options", "DENY");
  c.header("Content-Security-Policy", "default-src 'none'; sandbox");
  c.header("Content-Disposition", `attachment; filename="exactjson-terms-v${SERVICE_VERSION}.md"`);
  return c.text(buildTermsMarkdown(baseUrl, imprint), 200, {
    "Content-Type": "text/markdown; charset=utf-8",
  });
}

export function privacyPageHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const imprint = resolveOperatorImprint(c.env);
  return respondHtmlOrMarkdown(
    c,
    renderPrivacyHtml(baseUrl, imprint),
    buildPrivacyMarkdown(baseUrl, imprint),
  );
}

export function attributionsPageHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const imprint = resolveOperatorImprint(c.env);
  return respondHtmlOrMarkdown(
    c,
    renderAttributionsHtml(baseUrl, imprint),
    buildAttributionsMarkdown(baseUrl),
  );
}

export function buildSitemapXml(baseUrl: string): string {
  const safeBaseUrl = escapeXml(baseUrl);
  return [
    '<?xml version="1.0" encoding="UTF-8"?>',
    '<urlset xmlns="http://www.sitemaps.org/schemas/sitemap/0.9">',
    `  <url><loc>${safeBaseUrl}/</loc><changefreq>weekly</changefreq><priority>1.0</priority></url>`,
    `  <url><loc>${safeBaseUrl}/setup</loc><changefreq>weekly</changefreq><priority>0.95</priority></url>`,
    `  <url><loc>${safeBaseUrl}/samples</loc><changefreq>weekly</changefreq><priority>0.85</priority></url>`,
    `  <url><loc>${safeBaseUrl}/docs</loc><changefreq>weekly</changefreq><priority>0.9</priority></url>`,
    `  <url><loc>${safeBaseUrl}/pricing</loc><changefreq>weekly</changefreq><priority>0.9</priority></url>`,
    `  <url><loc>${safeBaseUrl}/about</loc><changefreq>monthly</changefreq><priority>0.7</priority></url>`,
    `  <url><loc>${safeBaseUrl}/contact</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>`,
    `  <url><loc>${safeBaseUrl}/terms</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>`,
    `  <url><loc>${safeBaseUrl}/privacy</loc><changefreq>monthly</changefreq><priority>0.5</priority></url>`,
    `  <url><loc>${safeBaseUrl}/attributions</loc><changefreq>monthly</changefreq><priority>0.6</priority></url>`,
    `  <url><loc>${safeBaseUrl}/llms.txt</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>`,
    `  <url><loc>${safeBaseUrl}/openapi.json</loc><changefreq>weekly</changefreq><priority>0.8</priority></url>`,
    "</urlset>",
    "",
  ].join("\n");
}

export function sitemapXmlHandler(c: Context<AppBindings>) {
  return c.body(buildSitemapXml(resolveBaseUrl(c)), 200, {
    "Content-Type": "application/xml; charset=utf-8",
    "Cache-Control": "public, max-age=300",
  });
}

export function robotsTxtHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const body = [
    "# ExactJSON AI agent & search discovery policy",
    "User-agent: *",
    "Content-Signal: search=yes, ai-input=yes",
    "Allow: /",
    "Allow: /.well-known/",
    "Allow: /openapi.json",
    "Allow: /llms.txt",
    "Allow: /sitemap.xml",
    "",
    `Sitemap: ${baseUrl}/sitemap.xml`,
    `# Agent discovery: ${baseUrl}/.well-known/x402 | ${baseUrl}/.well-known/x402.json | ${baseUrl}/.well-known/api-catalog | ${baseUrl}/.well-known/mcp/server-card.json | ${baseUrl}/.well-known/agent-card.json | ${baseUrl}/openapi.json`,
    "",
  ].join("\n");

  return c.text(body, 200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "public, max-age=300",
  });
}

export function securityTxtHandler(c: Context<AppBindings>) {
  const baseUrl = resolveBaseUrl(c);
  const body = [
    `Contact: mailto:${SECURITY_EMAIL}`,
    `Contact: ${baseUrl}/contact`,
    `Expires: ${SECURITY_TXT_EXPIRES}`,
    "Preferred-Languages: en",
    `Canonical: ${baseUrl}/.well-known/security.txt`,
    `Policy: ${REPO_URL}/blob/main/SECURITY.md`,
    "",
  ].join("\n");

  return c.text(body, 200, {
    "Content-Type": "text/plain; charset=utf-8",
    "Cache-Control": "public, max-age=3600",
    "X-Content-Type-Options": "nosniff",
  });
}
