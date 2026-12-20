import { type Context, Hono } from "hono";
import { cors } from "hono/cors";
import { getEndpointByStrictPath } from "./config/catalog";
import { negotiateContentType } from "./lib/contentNegotiation";
import { DEFAULT_REQUEST_UPSTREAM_BUDGET_MS, runWithUpstreamBudget } from "./lib/http";
import { applyHtmlSecurityHeaders, HSTS_HEADER } from "./lib/securityHeaders";
import { serviceControlMiddleware } from "./middleware/serviceControl";
import { telemetryMiddleware } from "./middleware/telemetry";
import { x402PaywallMiddleware } from "./middleware/x402";
import { registerCommercePackRoutes } from "./packs/commerce";
import { registerMarketsPackRoutes } from "./packs/markets";
import { registerResearchPackRoutes } from "./packs/research";
import { registerSecurityPackRoutes } from "./packs/security";
import { registerWorldPackRoutes } from "./packs/world";
import {
  aboutPageHandler,
  agentCardHandler,
  apiCatalogHandler,
  attributionsPageHandler,
  contactPageHandler,
  docsPageHandler,
  healthHandler,
  indexHandler,
  llmsTxtHandler,
  mcpServerCardHandler,
  openApiHandler,
  pricingPageHandler,
  privacyPageHandler,
  resolveBaseUrl,
  robotsTxtHandler,
  sampleByIdHandler,
  samplesIndexHandler,
  securityTxtHandler,
  setupPageHandler,
  sitemapXmlHandler,
  termsMarkdownFileHandler,
  termsPageHandler,
  wellKnownX402Handler,
} from "./routes/discovery";
import {
  buildNotFoundMarkdown,
  renderNotFoundHtml,
  resolveOperatorImprint,
} from "./routes/landingHtml";
import { createMcpHandler } from "./routes/mcp";
import type { AppBindings, Env } from "./types";

const app = new Hono<AppBindings>({ strict: false });

// Global baseline security headers across all Worker-rendered routes
app.use("*", async (c, next) => {
  await next();
  c.res.headers.set("X-Content-Type-Options", "nosniff");
  c.res.headers.set("Strict-Transport-Security", HSTS_HEADER);
  if (!c.res.headers.has("Referrer-Policy")) {
    c.res.headers.set("Referrer-Policy", "strict-origin-when-cross-origin");
  }
});

const x402Cors = cors({
  origin: "*",
  allowMethods: ["GET", "HEAD", "OPTIONS"],
  allowHeaders: ["Content-Type", "PAYMENT-SIGNATURE", "X-PAYMENT"],
  exposeHeaders: [
    "PAYMENT-REQUIRED",
    "PAYMENT-RESPONSE",
    "X-PAYMENT-RESPONSE",
    "EXTENSION-RESPONSES",
    "Link",
  ],
  maxAge: 86400,
});

const mcpCors = cors({
  origin: "*",
  allowMethods: ["POST", "GET", "DELETE", "OPTIONS"],
  allowHeaders: [
    "Content-Type",
    "Accept",
    "Mcp-Protocol-Version",
    "Mcp-Session-Id",
    "PAYMENT-SIGNATURE",
    "X-PAYMENT",
  ],
  exposeHeaders: [
    "Mcp-Protocol-Version",
    "Mcp-Session-Id",
    "PAYMENT-REQUIRED",
    "PAYMENT-RESPONSE",
    "X-PAYMENT-RESPONSE",
    "EXTENSION-RESPONSES",
  ],
  maxAge: 86400,
});

// CORS strictly on paid, MCP, legal, and discovery/content-negotiated routes
app.use("/", x402Cors);
app.use("/setup", x402Cors);
app.use("/docs", x402Cors);
app.use("/pricing", x402Cors);
app.use("/about", x402Cors);
app.use("/contact", x402Cors);
app.use("/health", x402Cors);
app.use("/terms", x402Cors);
app.use("/terms.md", x402Cors);
app.use("/privacy", x402Cors);
app.use("/attributions", x402Cors);
app.use("/v1/*", x402Cors);
app.use("/mcp", mcpCors);
app.use("/mcp/*", mcpCors);
app.use("/.well-known/*", x402Cors);
app.use("/openapi.json", x402Cors);
app.use("/samples", x402Cors);
app.use("/samples/*", x402Cors);
app.use("/llms.txt", x402Cors);
app.use("/llms-full.txt", x402Cors);

const { mcpPostHandler, mcpMethodNotAllowedHandler } = createMcpHandler((req, env, ctx) =>
  app.fetch(req, env, ctx),
);

// Free discovery & health routes (never load x402 middleware)
app.get("/", indexHandler);
app.get("/setup", setupPageHandler);
app.get("/docs", docsPageHandler);
app.get("/pricing", pricingPageHandler);
app.get("/about", aboutPageHandler);
app.get("/contact", contactPageHandler);
app.get("/terms", termsPageHandler);
app.get("/terms.md", termsMarkdownFileHandler);
app.get("/privacy", privacyPageHandler);
app.get("/attributions", attributionsPageHandler);
app.get("/health", healthHandler);
app.get("/robots.txt", robotsTxtHandler);
app.get("/sitemap.xml", sitemapXmlHandler);
app.get("/.well-known/x402", wellKnownX402Handler);
app.get("/.well-known/x402.json", wellKnownX402Handler);
app.get("/.well-known/api-catalog", apiCatalogHandler);
app.get("/.well-known/mcp/server-card.json", mcpServerCardHandler);
app.get("/.well-known/agent-card.json", agentCardHandler);
app.get("/.well-known/agent.json", agentCardHandler);
app.get("/.well-known/security.txt", securityTxtHandler);
app.get("/openapi.json", openApiHandler);
app.get("/samples", samplesIndexHandler);
app.get("/samples/:id", sampleByIdHandler);
app.get("/llms.txt", llmsTxtHandler);

// Remote Streamable HTTP MCP (stateless JSON-RPC 2.0; free discovery + paid /v1/* bridge)
app.post("/mcp", mcpPostHandler);
app.post("/mcp/:pack", mcpPostHandler);
app.all("/mcp", mcpMethodNotAllowedHandler);
app.all("/mcp/:pack", mcpMethodNotAllowedHandler);
app.get("/llms-full.txt", llmsTxtHandler);

const NOT_FOUND_CONTROL_AND_BIDI_RE =
  /[\u0000-\u001F\u007F-\u009F\u202A-\u202E\u2066-\u2069\u200E\u200F\u061C]/g;
const MAX_NOT_FOUND_PATH_LEN = 200;

function sanitizeNotFoundPath(rawPath: string): string {
  const cleaned = rawPath.replace(NOT_FOUND_CONTROL_AND_BIDI_RE, "");
  return cleaned.length <= MAX_NOT_FOUND_PATH_LEN
    ? cleaned
    : cleaned.slice(0, MAX_NOT_FOUND_PATH_LEN);
}

function renderNotFoundResponse(c: Context<AppBindings>): Response {
  const baseUrl = resolveBaseUrl(c);
  const rawPath = c.req.path;
  const format = negotiateContentType(c.req.header("accept"));
  c.header("Cache-Control", "no-store");
  c.header("Vary", "Accept");
  c.header("X-Content-Type-Options", "nosniff");

  if (format === "html") {
    applyHtmlSecurityHeaders(c);
    return c.html(renderNotFoundHtml(baseUrl, rawPath, resolveOperatorImprint(c.env)), 404);
  }

  if (format === "markdown") {
    c.header("X-Frame-Options", "DENY");
    c.header("Content-Security-Policy", "default-src 'none'; sandbox");
    return c.text(buildNotFoundMarkdown(baseUrl, rawPath), 404, {
      "Content-Type": "text/markdown; charset=utf-8",
    });
  }

  const safePath = sanitizeNotFoundPath(rawPath);
  return c.json(
    {
      error: "NOT_FOUND",
      message: `No ExactJSON route matches ${safePath}.`,
      path: safePath,
      discovery: {
        index: `${baseUrl}/`,
        setup: `${baseUrl}/setup`,
        samples: `${baseUrl}/samples`,
        docs: `${baseUrl}/docs`,
        pricing: `${baseUrl}/pricing`,
        terms: `${baseUrl}/terms`,
        privacy: `${baseUrl}/privacy`,
        attributions: `${baseUrl}/attributions`,
        x402: `${baseUrl}/.well-known/x402`,
        openapi: `${baseUrl}/openapi.json`,
        llms: `${baseUrl}/llms.txt`,
        health: `${baseUrl}/health`,
      },
    },
    404,
  );
}

// Paid /v1/* pipeline: double-slash 404 guard -> no-store header -> request deadline -> telemetry -> operator pause gate -> lazy x402 V2 paywall -> pack route handlers
app.use("/v1/*", async (c, next) => {
  // Hono strict:false already strips one trailing slash; a remaining trailing slash means raw URL had //
  if (c.req.path.length > 1 && c.req.path.endsWith("/")) {
    return renderNotFoundResponse(c);
  }
  await runWithUpstreamBudget(DEFAULT_REQUEST_UPSTREAM_BUDGET_MS, () => next());
  c.res.headers.set("Cache-Control", "no-store");
  return undefined;
});
app.use("/v1/*", telemetryMiddleware);
app.use("/v1/*", serviceControlMiddleware);
app.use("/v1/*", x402PaywallMiddleware);
registerMarketsPackRoutes(app);
registerSecurityPackRoutes(app);
registerWorldPackRoutes(app);
registerCommercePackRoutes(app);
registerResearchPackRoutes(app);

// Return 405 Method Not Allowed when a known /v1/* endpoint is called with a non-GET/HEAD method
app.all("/v1/*", (c, next) => {
  const endpoint = c.get("matched_endpoint") ?? getEndpointByStrictPath(c.req.path);
  if (endpoint && c.req.method !== "GET" && c.req.method !== "HEAD" && c.req.method !== "OPTIONS") {
    c.header("Allow", "GET, HEAD, OPTIONS");
    return c.json(
      {
        error: "METHOD_NOT_ALLOWED",
        message: `All ExactJSON endpoints use HTTP GET. Use GET ${endpoint.path} instead.`,
        allowed_methods: ["GET", "HEAD", "OPTIONS"],
        endpoint: endpoint.path,
      },
      405,
    );
  }
  return next();
});

// Branded HTML/Markdown/JSON 404 with discovery links for browsers and agents
app.notFound((c) => renderNotFoundResponse(c));

app.onError((err, c) => {
  console.error("Unhandled Worker error:", err instanceof Error ? err.message : err);
  c.header("Cache-Control", "no-store");
  c.header("X-Content-Type-Options", "nosniff");
  return c.json(
    {
      error: "INTERNAL_ERROR",
      message: "Unexpected internal server error. Payment was not settled.",
    },
    500,
  );
});

const RETENTION_DAYS_402 = 7;
const RETENTION_DAYS_VERIFY_FAILED = 14;
const RETENTION_DAYS_NON_REVENUE_ERROR = 30;
const RETENTION_DAYS_SERVER_ERROR = 90;
export const MAX_DAILY_PRUNE_ROWS = 8_000;
const PRUNE_BATCH_LIMIT = 2_000;
const MAX_PRUNE_ITERATIONS = 4;

export async function pruneOldChallengedRequests(db: Env["DB"]): Promise<number> {
  const cutoff402 = new Date(Date.now() - RETENTION_DAYS_402 * 24 * 60 * 60 * 1000).toISOString();
  const cutoffVerifyFailed = new Date(
    Date.now() - RETENTION_DAYS_VERIFY_FAILED * 24 * 60 * 60 * 1000,
  ).toISOString();
  const cutoffNonRevenueError = new Date(
    Date.now() - RETENTION_DAYS_NON_REVENUE_ERROR * 24 * 60 * 60 * 1000,
  ).toISOString();
  const cutoffServerError = new Date(
    Date.now() - RETENTION_DAYS_SERVER_ERROR * 24 * 60 * 60 * 1000,
  ).toISOString();

  // Covering index scan on idx_api_requests_outcome_created via rowid; SETTLED fiscal rows are retained per Art. 52(4) AWR
  const deleteOutcomeSql = `DELETE FROM api_requests
       WHERE rowid IN (
         SELECT rowid FROM api_requests
         WHERE outcome = ? AND created_at < ?
         ORDER BY created_at ASC
         LIMIT ?
       )`;

  // Uses partial covering index idx_api_requests_unsettled_prune for 4xx/503 non-revenue rows (> 30d)
  const deleteNonRevenueErrorSql = `DELETE FROM api_requests
       WHERE rowid IN (
         SELECT rowid FROM api_requests
         WHERE outcome = 'UNSETTLED_ERROR' AND http_status IN (400, 404, 405, 503) AND created_at < ?
         ORDER BY created_at ASC
         LIMIT ?
       )`;

  // Prunes 408 post-verify disconnect and 500/502 outage diagnostic rows after 90 days via idx_api_requests_server_error_prune
  const deleteServerErrorSql = `DELETE FROM api_requests
       WHERE rowid IN (
         SELECT rowid FROM api_requests
         WHERE outcome = 'UNSETTLED_ERROR' AND http_status NOT IN (400, 404, 405, 503) AND created_at < ?
         ORDER BY created_at ASC
         LIMIT ?
       )`;

  const categories = [
    {
      drained: false,
      run: (limit: number) =>
        db.prepare(deleteOutcomeSql).bind("CHALLENGED_402", cutoff402, limit).run(),
    },
    {
      drained: false,
      run: (limit: number) =>
        db.prepare(deleteOutcomeSql).bind("VERIFY_FAILED", cutoffVerifyFailed, limit).run(),
    },
    {
      drained: false,
      run: (limit: number) =>
        db.prepare(deleteNonRevenueErrorSql).bind(cutoffNonRevenueError, limit).run(),
    },
    {
      drained: false,
      run: (limit: number) =>
        db.prepare(deleteServerErrorSql).bind(cutoffServerError, limit).run(),
    },
  ];

  // Cap total daily deletions <= MAX_DAILY_PRUNE_ROWS (~40k-48k rows_written) so cron never breaches D1 daily write ceilings
  let totalDeleted = 0;
  let remainingBudget = MAX_DAILY_PRUNE_ROWS;

  for (let i = 0; i < MAX_PRUNE_ITERATIONS && remainingBudget > 0; i += 1) {
    let anyActive = false;
    for (const category of categories) {
      if (category.drained || remainingBudget <= 0) {
        continue;
      }
      anyActive = true;
      const batchLimit = Math.min(PRUNE_BATCH_LIMIT, remainingBudget);
      const res = await category.run(batchLimit);
      const deleted = Math.max(0, Number(res.meta?.changes ?? 0));
      totalDeleted += deleted;
      remainingBudget = Math.max(0, remainingBudget - deleted);
      if (deleted < batchLimit) {
        category.drained = true;
      }
    }
    if (!anyActive || categories.every((cat) => cat.drained)) {
      break;
    }
  }

  return totalDeleted;
}

export { app };

export default {
  fetch: app.fetch,
  request: app.request.bind(app),
  async scheduled(
    _controller: ScheduledController,
    env: Env,
    ctx: ExecutionContext,
  ): Promise<void> {
    ctx.waitUntil(
      pruneOldChallengedRequests(env.DB)
        .then((deleted) => {
          if (deleted > 0) {
            console.log(
              `Pruned ${deleted} unpaid rows (CHALLENGED_402 > ${RETENTION_DAYS_402}d, VERIFY_FAILED > ${RETENTION_DAYS_VERIFY_FAILED}d, 4xx/503 > ${RETENTION_DAYS_NON_REVENUE_ERROR}d, 408/5xx > ${RETENTION_DAYS_SERVER_ERROR}d)`,
            );
          }
        })
        .catch((err) => {
          console.error("Daily D1 unpaid telemetry prune failed:", err);
        }),
    );
  },
};
