import { CATALOG, getActivePacks, getEndpointById, getPackEndpoints } from "../config/catalog";
import {
  CONTACT_EMAIL,
  escapeHtml,
  formatHumanNetwork,
  formatNetworkLabel,
  GLAMA_URL,
  highlightCode,
  MCP_REGISTRY_ID,
  NPM_URL,
  REPO_URL,
  renderCodeWell,
  SECURITY_EMAIL,
  X_HANDLE,
  X_URL,
  X402SCAN_URL,
} from "./escape";
import { renderEndpointRows } from "./homePage";
import { HUMAN_ENDPOINT_ONE_LINER, HUMAN_PACK_META, renderPackIcon } from "./humanCopy";
import type { OperatorImprint } from "./legalPages";
import { renderBrandJsonLd, renderSwissShell } from "./shell";

// IMPORTANT: Never import @x402/* or @coinbase/x402 in src/ui/* to keep GET / cold starts < 10ms.

export function renderDocsHtml(
  baseUrl: string,
  network: string,
  imprint?: OperatorImprint,
): string {
  const safeBase = escapeHtml(baseUrl);
  const networkLabel = formatNetworkLabel(network);
  const activePacks = getActivePacks();
  const totalTools = 2 + CATALOG.length;

  const packRouteLines = [
    "# Each pack exposes 2 free utility tools (exactjson_health, exactjson_catalog) + paid pack tools",
    ...activePacks.map((p) => {
      const paidCount = getPackEndpoints([p.id]).length;
      const totalPackTools = 2 + paidCount;
      const aliasNote = p.id === "markets" ? "; default alias: /mcp" : "";
      return `POST ${baseUrl}${p.mcpPath.padEnd(15, " ")}# ${p.id} pack (${paidCount} paid + 2 free = ${totalPackTools} tools${aliasNote})`;
    }),
    `POST ${baseUrl}/mcp/all        # All packs combined (${CATALOG.length} paid + 2 free = ${totalTools} tools)`,
  ].join("\n");

  const packTablesHtml = activePacks
    .map((pack) => {
      const entries = getPackEndpoints([pack.id]);
      const meta = HUMAN_PACK_META[pack.id];
      const secId = `docs-pack-${pack.id}`;
      const headingId = `${secId}-heading`;
      return `<section id="${escapeHtml(secId)}" data-pack-section="${escapeHtml(pack.id)}" class="swiss-section">
        <div class="subgroup-bar">
          <h3 id="${escapeHtml(headingId)}">${escapeHtml(meta.plainTitle)} (${entries.length})</h3>
          <p>MCP: <code>${escapeHtml(pack.mcpPath)}</code></p>
        </div>
        <div tabindex="0" role="region" aria-labelledby="${escapeHtml(headingId)}" class="table-wrap">
          <table>
            <caption class="visually-hidden">${escapeHtml(meta.plainTitle)} endpoint reference</caption>
            <thead>
              <tr>
                <th scope="col">Endpoint</th>
                <th scope="col">Price</th>
                <th scope="col">Summary, Constraints &amp; Sample</th>
              </tr>
            </thead>
            <tbody>
              ${renderEndpointRows(entries, baseUrl, "docs")}
            </tbody>
          </table>
        </div>
      </section>`;
    })
    .join("\n");

  const tocPackLinks = activePacks
    .map(
      (pack) =>
        `<a class="toc-link" href="#docs-pack-${escapeHtml(pack.id)}">${escapeHtml(HUMAN_PACK_META[pack.id].label)} (${getPackEndpoints([pack.id]).length})</a>`,
    )
    .join("\n          ");

  const mainHtml = `
    <div class="docs-layout">
      <aside class="docs-rail" aria-label="Documentation Sections">
        <div class="docs-rail-sticky">
          <span class="coord docs-rail-label">On this page</span>
          <a class="toc-link" href="#auth-flow">How payment works</a>
          <a class="toc-link" href="#mcp-packs">MCP &amp; Agent Prompt</a>
          ${tocPackLinks}
          <a class="toc-link" href="#errors">Errors &amp; retries</a>
          <a class="toc-link" href="#privacy">Privacy &amp; logs</a>
          <a class="toc-link" href="#versioning">Versioning</a>
        </div>
      </aside>

      <div class="docs-main">
        <section class="spec-cell swiss-section page-hero">
          <div class="eyebrow-row">
            <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>API &amp; MCP Docs</span>
            <span class="sig-badge">${escapeHtml(networkLabel)}</span>
          </div>
          <h1 class="page-title">ExactJSON API &amp; MCP Documentation</h1>
          <p class="lead">
            ${CATALOG.length} live, deterministic JSON endpoints over <strong>x402 V2</strong> (Base USDC) and <strong>Model Context Protocol (MCP)</strong>. Payment is authentication — no accounts, no API keys, and $0.00 on errors.
          </p>
          <div class="btn-row">
            <a class="swiss-btn primary" href="${safeBase}/setup">Quickstart →</a>
            <a class="swiss-btn" href="${safeBase}/samples">Browse Samples ($0)</a>
            <a class="swiss-btn" href="${safeBase}/openapi.json" target="_blank" rel="noopener noreferrer">OpenAPI 3.1 ↗</a>
            <a class="swiss-btn" href="${safeBase}/llms.txt" target="_blank" rel="noopener noreferrer">llms.txt ↗</a>
            <a class="swiss-btn" href="${safeBase}/pricing">Pricing</a>
            <a class="swiss-btn" href="${escapeHtml(X402SCAN_URL)}" target="_blank" rel="noopener noreferrer">x402scan ↗</a>
          </div>
        </section>

        <section id="auth-flow" class="swiss-section">
          <div class="section-bar">
            <h2 class="section-title">How x402 payment works</h2>
            <span class="coord ok">HTTP 200 or $0.00</span>
          </div>
          <div class="grid-2">
            <div class="spec-cell surface">
              <span class="coord">Step 1 · Free 402 quote</span>
              <h3>Inspect exact terms first</h3>
              <p>Send a standard <code>GET /v1/*</code> request to receive HTTP <code>402 Payment Required</code> with a base64-encoded <code>PAYMENT-REQUIRED</code> header quoting exact Base USDC terms ($0.005–$0.015).</p>
            </div>
            <div class="spec-cell surface">
              <span class="coord">Step 2 · Local EIP-3009 signing</span>
              <h3>Pay only on HTTP 200</h3>
              <p>Retry with <code>PAYMENT-SIGNATURE</code> signed locally via <code>@x402/fetch</code> or <code>exactjson-mcp</code>. Only HTTP <code>200</code> settles; <code>400</code>, <code>404</code>, <code>405</code>, <code>502</code>, and <code>503</code> never charge.</p>
            </div>
          </div>
        </section>

        <section id="mcp-packs" class="swiss-section">
          <div class="section-bar">
            <h2 class="section-title">Connect via MCP or Agent Prompt</h2>
            <span class="coord">${escapeHtml(MCP_REGISTRY_ID)}</span>
          </div>
          <div class="spec-cell surface">
            <div class="callout-box ok">
              <strong>Fastest way to wire a client:</strong> Use the <a href="${safeBase}/setup">Quickstart</a> for copy-paste MCP configs, TypeScript and Python SDK snippets, Coinbase Wallet MCP / AgentCash zero-key URLs, and Base USDC signing setup ($0 ETH gas).
            </div>
            <p>Connect x402-native MCP clients directly to our stateless Remote Streamable HTTP routes (each pack stays <code>≤ 15</code> tools for sharp tool selection), or run <code>npx -y exactjson-mcp</code> locally with <code>BUYER_PRIVATE_KEY</code> and <code>MAX_PAYMENT_USD="$0.05"</code>. Listed on <a href="${NPM_URL}" target="_blank" rel="noopener noreferrer">npm</a>, <a href="${GLAMA_URL}" target="_blank" rel="noopener noreferrer">Glama</a>, and <a href="${escapeHtml(X402SCAN_URL)}" target="_blank" rel="noopener noreferrer">x402scan</a>.</p>
            ${renderCodeWell({
              id: "docs-mcp-routes",
              label: "Remote Streamable HTTP MCP Endpoints",
              copyLabel: "Copy Remote MCP endpoint list",
              codeHtml: highlightCode(packRouteLines, "bash"),
            })}
          </div>
        </section>

        <section class="swiss-section">
          <div class="catalog-toolbar">
            <h2 class="section-title">All ${CATALOG.length} Endpoints</h2>
            <div class="search-cluster">
              <span id="endpoint-count-live" class="coord ok" role="status" aria-live="polite">${CATALOG.length} live endpoints</span>
              <label for="endpoint-search" class="visually-hidden">Filter documentation endpoints</label>
              <input type="search" id="endpoint-search" class="search-input" placeholder="Search endpoints..." autocomplete="off">
            </div>
          </div>
          ${packTablesHtml}
        </section>

        <section class="grid-3 no-bottom-border">
          <div id="errors" class="spec-cell">
            <span class="coord warn">Non-settling errors ($0.00)</span>
            <h2>Errors &amp; retries</h2>
            <p>Errors return clean JSON with machine-readable <code>error</code> and human-readable <code>message</code> fields. Fix inputs before retrying <code>400</code> (bad input), <code>404</code> (not found), or <code>405</code> (wrong method). Back off exponentially on <code>502</code> (fail-closed upstream outage) and <code>503</code> (maintenance pause).</p>
          </div>
          <div id="privacy" class="spec-cell">
            <span class="coord ok">Stateless &amp; scrubbed</span>
            <h2>Privacy &amp; data retention</h2>
            <p>Stateless <code>/v1/*</code> and <code>/mcp*</code> execution: zero response payloads, prompts, cookies, or raw IPs stored. Unpaid <code>402</code>/<code>400</code> calls log no raw query strings (auto-pruned in 7–30 days), sensitive inputs (<code>vat:&lt;CC&gt;</code>, <code>iban:&lt;CC&gt;</code>, addresses, exact coordinates) are scrubbed, and settled <code>200</code> calls retain only minimal statutory fiscal receipts — see <a href="${safeBase}/privacy">Privacy</a>.</p>
          </div>
          <div id="versioning" class="spec-cell">
            <span class="coord">Contract stability</span>
            <h2>API stability &amp; versioning</h2>
            <p>All paid routes are versioned under <code>/v1/*</code>, and additive fields are non-breaking. Planned breaking changes ship under <code>/v2/*</code> with 90 days advance notice via <code>Deprecation</code> and <code>Sunset</code> headers when practicable (urgent upstream, licensing, security, or legal updates may take effect sooner — see <a href="${safeBase}/terms">Terms</a>).</p>
          </div>
        </section>
      </div>
    </div>`;

  return renderSwissShell({
    baseUrl,
    title: "ExactJSON API Documentation — x402 V2 & MCP Guide",
    description:
      "ExactJSON API and MCP docs: x402 V2 Base USDC payment flow, Remote Streamable HTTP /mcp packs, stdio CLI, endpoint schemas, errors, and v1 versioning.",
    canonicalPath: "/docs",
    activeNav: "/docs",
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, false),
    mainHtml,
  });
}

export function renderPricingHtml(
  baseUrl: string,
  network: string,
  imprint?: OperatorImprint,
): string {
  const safeBase = escapeHtml(baseUrl);
  const humanNet = formatHumanNetwork(network);
  const activePacks = getActivePacks();
  const p = (id: Parameters<typeof getEndpointById>[0]) => getEndpointById(id).priceFormatted;
  const sumUsd = (...ids: Array<Parameters<typeof getEndpointById>[0]>) =>
    `$${ids.reduce((acc, id) => acc + getEndpointById(id).priceUsd, 0).toFixed(3)} total`;

  const offerCatalogJsonLd = JSON.stringify({
    "@context": "https://schema.org",
    "@type": "OfferCatalog",
    name: "ExactJSON Pay-Per-Call x402 API Pricing",
    url: `${baseUrl}/pricing`,
    numberOfItems: CATALOG.length,
    itemListElement: CATALOG.map((entry) => ({
      "@type": "Offer",
      name: `${entry.method} ${entry.path} — ${entry.summary}`,
      description: entry.description,
      price: entry.priceAmount,
      priceCurrency: "USD",
      availability: "https://schema.org/InStock",
      url: `${baseUrl}/pricing`,
    })),
  }).replace(/</g, "\\u003c");

  const packPricingTables = activePacks
    .map((pack) => {
      const entries = getPackEndpoints([pack.id]);
      const meta = HUMAN_PACK_META[pack.id];
      const secId = `pricing-${pack.id}`;
      const rows = entries
        .map(
          (entry) => `<tr>
            <th scope="row" class="ep-cell"><code>${escapeHtml(entry.method)} ${escapeHtml(entry.path)}</code></th>
            <td class="price">${escapeHtml(entry.priceFormatted)} USDC</td>
            <td>${escapeHtml(HUMAN_ENDPOINT_ONE_LINER[entry.id])}</td>
          </tr>`,
        )
        .join("\n");

      return `<section class="swiss-section">
        <div class="subgroup-bar">
          <h2 id="${escapeHtml(secId)}">${escapeHtml(meta.plainTitle)} (${entries.length})</h2>
          <p>MCP: <code>${escapeHtml(pack.mcpPath)}</code></p>
        </div>
        <div tabindex="0" role="region" aria-labelledby="${escapeHtml(secId)}" class="table-wrap">
          <table>
            <caption class="visually-hidden">${escapeHtml(meta.plainTitle)} USDC pricing</caption>
            <thead>
              <tr>
                <th scope="col">Endpoint</th>
                <th scope="col">Price</th>
                <th scope="col">What it checks</th>
              </tr>
            </thead>
            <tbody>
              ${rows}
            </tbody>
          </table>
        </div>
      </section>`;
    })
    .join("\n");

  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>HTTP 200 settlement</span>
        <span class="sig-badge">${escapeHtml(humanNet)} USDC · $0 ETH gas</span>
      </div>
      <h1 class="page-title">Half a cent to 1.5 cents — only when it works.</h1>
      <p class="lead">
        Flat per-call pricing ($5–$15 per 1,000 successful answers, excl. VAT where applicable) settled in <strong>${escapeHtml(humanNet)}</strong> USDC. No subscriptions, no minimums, no ETH gas, and $0.00 on every error.
      </p>
      <div class="btn-row">
        <a class="swiss-btn primary" href="${safeBase}/setup">Quickstart →</a>
        <a class="swiss-btn" href="${safeBase}/samples">Browse Samples ($0)</a>
        <a class="swiss-btn" href="${safeBase}/openapi.json" target="_blank" rel="noopener noreferrer">OpenAPI 3.1 ↗</a>
      </div>
    </section>

    <section class="swiss-section" aria-label="HTTP Status Settlement Matrix">
      <div class="section-bar">
        <h2 class="section-title">What settles — and what doesn't</h2>
        <span class="coord ok">Non-200 never settles</span>
      </div>
      <div class="status-matrix">
        <div class="spec-cell ok-tint">
          <span class="coord ok">HTTP 200 OK</span>
          <h3>$0.005–$0.015</h3>
          <p>Structured answer delivered with a receipt.</p>
        </div>
        <div class="spec-cell surface">
          <span class="coord">HTTP 400 / 404</span>
          <h3>$0.00</h3>
          <p>Invalid parameters or target not found.</p>
        </div>
        <div class="spec-cell surface">
          <span class="coord warn">HTTP 402</span>
          <h3>$0.00</h3>
          <p>Free price quote before your client signs.</p>
        </div>
        <div class="spec-cell surface">
          <span class="coord warn">HTTP 502</span>
          <h3>$0.00</h3>
          <p>Primary source offline; fails closed.</p>
        </div>
        <div class="spec-cell surface">
          <span class="coord">HTTP 503</span>
          <h3>$0.00</h3>
          <p>Service temporarily paused.</p>
        </div>
      </div>
    </section>

    <section class="swiss-section" aria-label="Typical Multi-Step Workflow Costs">
      <div class="section-bar">
        <h2 class="section-title">Typical multi-step workflow costs</h2>
        <span class="coord">Client cap: MAX_PAYMENT_USD="$0.05"</span>
      </div>
      <div class="grid-3">
        <div class="spec-cell">
          <span class="coord ok">${sumUsd("perps_snapshot", "execution_quote_check")}</span>
          <h3>Check perp funding &amp; L2 book slippage</h3>
          <p>Pair <code>/v1/perps/snapshot</code> (${p("perps_snapshot")}) + <code>/v1/execution/quote-check</code> (${p("execution_quote_check")}) to measure Hyperliquid funding APR, depth imbalance, and tier-by-tier slippage.</p>
        </div>
        <div class="spec-cell">
          <span class="coord ok">${sumUsd("macro_liquidity", "macro_country_risk")}</span>
          <h3>Track U.S. liquidity &amp; sovereign risk</h3>
          <p>Pair <code>/v1/macro/liquidity</code> (${p("macro_liquidity")}) + <code>/v1/macro/country-risk</code> (${p("macro_country_risk")}) for Treasury TGA/SOFR liquidity alongside World Bank macro and governance metrics.</p>
        </div>
        <div class="spec-cell">
          <span class="coord ok">${sumUsd("oss_package_audit", "oss_runtime_eol")}</span>
          <h3>Check an npm package before installing</h3>
          <p>Pair <code>/v1/oss/package-audit</code> (${p("oss_package_audit")}) + <code>/v1/oss/runtime-eol</code> (${p("oss_runtime_eol")}) to catch vulnerabilities, typosquats, and end-of-life runtimes.</p>
        </div>
        <div class="spec-cell">
          <span class="coord ok">${sumUsd("space_weather_gnss", "solar_site_window")}</span>
          <h3>Monitor space weather &amp; solar windows</h3>
          <p>Pair <code>/v1/space/weather-gnss</code> (${p("space_weather_gnss")}) + <code>/v1/solar/site-window</code> (${p("solar_site_window")}) to inspect NOAA geomagnetic Kp activity alongside hourly wind and PV forecasts.</p>
        </div>
        <div class="spec-cell">
          <span class="coord ok">${sumUsd("commerce_vat_verify", "entity_company_verify")}</span>
          <h3>Cross-check EU VAT &amp; entity registries</h3>
          <p>Pair <code>/v1/commerce/vat-verify</code> (${p("commerce_vat_verify")}) + <code>/v1/entity/company-verify</code> (${p("entity_company_verify")}) to query EU VIES registration, IBAN checksums, GLEIF LEIs, and SEC filings.</p>
        </div>
        <div class="spec-cell">
          <span class="coord ok">${sumUsd("science_citation_verify", "bio_drug_trial_brief")}</span>
          <h3>Check paper DOIs &amp; clinical trials</h3>
          <p>Pair <code>/v1/science/citation-verify</code> (${p("science_citation_verify")}) + <code>/v1/bio/drug-trial-brief</code> (${p("bio_drug_trial_brief")}) to flag retracted DOIs and pull ClinicalTrials.gov Phase 2/3 metadata.</p>
        </div>
      </div>
    </section>

    ${packPricingTables}

    <section class="grid-3 no-bottom-border">
      <div class="spec-cell surface">
        <span class="coord ok">Always $0.00</span>
        <h2>Free routes &amp; discovery</h2>
        <p><code>GET /health</code>, <code>/</code>, <code>/setup</code>, <code>/samples</code>, <code>/samples/*</code>, <code>/docs</code>, <code>/pricing</code>, <code>/about</code>, <code>/contact</code>, <code>/terms</code>, <code>/terms.md</code>, <code>/privacy</code>, <code>/attributions</code>, <code>/openapi.json</code>, <code>/llms.txt</code>, <code>/.well-known/*</code>, and MCP <code>initialize</code> / <code>tools/list</code> / <code>exactjson_health</code> / <code>exactjson_catalog</code> are always free.</p>
      </div>
      <div class="spec-cell surface">
        <span class="coord">Client-side spend protection</span>
        <h2>Hard client-side spend caps</h2>
        <p>Set hard limits before signing with <code>MAX_PAYMENT_USD="$0.05"</code> per call and <code>MAX_SESSION_SPEND_USD="$1.00"</code> per session in <code>exactjson-mcp</code>, or <code>.setSpendControls({ maxAmountPerPayment: "$0.05" })</code> in <code>@x402/fetch</code>.</p>
      </div>
      <div class="spec-cell surface">
        <span class="coord">B2B VAT &amp; fiscal receipts</span>
        <h2>Excl. VAT &amp; on-chain receipts</h2>
        <p>ExactJSON is offered for business, developer, and research integrations (B2B); prices are stated exclusive of VAT (excl. btw, where applicable). Every settled HTTP <code>200</code> call returns a verifiable Base on-chain receipt in <code>PAYMENT-RESPONSE</code> and retains minimal statutory fiscal metadata per Dutch bookkeeping rules (Art. 52(4) AWR) — see <a href="${safeBase}/terms">Terms</a> and <a href="${safeBase}/privacy">Privacy</a>.</p>
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: "ExactJSON Pricing — Pay-Per-Call Base USDC ($0.005–$0.015)",
    description: `Flat pay-per-call x402 V2 pricing for all ${CATALOG.length} ExactJSON endpoints on Base Mainnet USDC ($0.005–$0.015/call, $5–$15 per 1,000 calls). Pay only on HTTP 200.`,
    canonicalPath: "/pricing",
    activeNav: "/pricing",
    imprint,
    jsonLd: offerCatalogJsonLd,
    mainHtml,
  });
}

export function renderAboutHtml(
  baseUrl: string,
  network: string,
  imprint?: OperatorImprint,
): string {
  const safeBase = escapeHtml(baseUrl);
  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Open Source · MIT</span>
      </div>
      <h1 class="page-title">About ExactJSON</h1>
      <p class="lead">
        ExactJSON queries primary official sources at the edge, runs deterministic math in code, and delivers ~2 KB JSON answers for AI agents — with zero accounts or API keys.
      </p>
    </section>

    <section class="swiss-section grid-3">
      <div class="spec-cell surface">
        <span class="coord">Why we built it</span>
        <h2>Sharp answers, ~99% smaller payloads</h2>
        <p>Raw financial, security, and government APIs often return 200 KB of noise — burning context tokens and inviting LLM math errors. ExactJSON queries primary sources directly, computes the answer in code, and delivers ~2 KB JSON for $0.005–$0.015 per call.</p>
      </div>
      <div class="spec-cell surface">
        <span class="coord warn">Safety first</span>
        <h2>Fail-closed primary-source boundary</h2>
        <p>ExactJSON runs on Cloudflare Workers and D1 with gasless USDC settlement on ${escapeHtml(formatHumanNetwork(network))}. Every endpoint queries primary public registries and open feeds (such as OSV, CISA KEV, EU Commission VIES, FAA, NOAA, GLEIF, Crossref, and ClinicalTrials.gov), embeds required source notices in <code>metadata.attributions</code>, and fails closed with HTTP 502 ($0.00 charged) whenever a primary source is offline.</p>
      </div>
      <div class="spec-cell surface">
        <span class="coord ok">Stateless &amp; PII-scrubbed</span>
        <h2>Zero payloads, prompts, or raw IPs</h2>
        <p>Endpoints execute statelessly across <code>/v1/*</code> and <code>/mcp*</code> with zero cookies, response payload logs, or raw IP storage. Unpaid <code>402</code>/<code>400</code> calls log no raw query strings (auto-pruned in 7–30 days), sensitive inputs (<code>vat:&lt;CC&gt;</code>, <code>iban:&lt;CC&gt;</code>, addresses, exact coordinates) are scrubbed, and settled <code>200</code> calls retain only minimal statutory <a href="${safeBase}/privacy">fiscal receipts</a>.</p>
      </div>
    </section>

    <section class="swiss-section" aria-labelledby="sources-heading">
      <div class="section-bar">
        <h2 id="sources-heading" class="section-title">Primary data sources by pack</h2>
        <a class="coord ok" href="${safeBase}/attributions">Full licenses &amp; attributions →</a>
      </div>
      <div class="pack-matrix">
        <article class="pack-card" data-pack="markets">
          <header class="pack-card-head">
            <div class="pack-title-cluster">
              <span class="pack-icon-box" aria-hidden="true">${renderPackIcon("markets")}</span>
              <div class="pack-id-block">
                <span class="pack-kicker">Markets Pack</span>
                <h3>${escapeHtml(HUMAN_PACK_META.markets.plainTitle)}</h3>
              </div>
            </div>
          </header>
          <ul class="clean-list">
            <li><strong>Perpetuals &amp; L2 orderbooks:</strong> Hyperliquid Info API (funding, open interest, L2 depth ladders)</li>
            <li><strong>U.S. macro liquidity:</strong> U.S. Treasury Fiscal Data (TGA) and NY Fed Markets API (SOFR, EFFR, RRP)</li>
          </ul>
        </article>
        <article class="pack-card" data-pack="security">
          <header class="pack-card-head">
            <div class="pack-title-cluster">
              <span class="pack-icon-box" aria-hidden="true">${renderPackIcon("security")}</span>
              <div class="pack-id-block">
                <span class="pack-kicker">Security Pack</span>
                <h3>${escapeHtml(HUMAN_PACK_META.security.plainTitle)}</h3>
              </div>
            </div>
          </header>
          <ul class="clean-list">
            <li><strong>Packages &amp; CVEs:</strong> deps.dev, OSV.dev, npm, PyPI, crates.io, CISA KEV, FIRST EPSS, MITRE CVE</li>
            <li><strong>Domains &amp; DNS/TLS posture:</strong> Cloudflare DoH (1.1.1.1 / 1.1.1.2, DNSSEC, CAA, HTTPS/h3/ECH, DANE TLSA), IANA RDAP</li>
            <li><strong>Runtimes &amp; AI models:</strong> endoflife.date, Hugging Face Hub</li>
          </ul>
        </article>
        <article class="pack-card" data-pack="world">
          <header class="pack-card-head">
            <div class="pack-title-cluster">
              <span class="pack-icon-box" aria-hidden="true">${renderPackIcon("world")}</span>
              <div class="pack-id-block">
                <span class="pack-kicker">World Pack</span>
                <h3>${escapeHtml(HUMAN_PACK_META.world.plainTitle)}</h3>
              </div>
            </div>
          </header>
          <ul class="clean-list">
            <li><strong>Aviation, maritime &amp; space:</strong> NOAA AviationWeather, FAA NAS, MET Norway Oceanforecast, NOAA WaveWatch III / CO-OPS / NDBC, NOAA SWPC (Kp, 10.7 cm flux, X-ray)</li>
            <li><strong>Hazards, solar &amp; EU grid:</strong> UN/EU GDACS, USGS Seismic, NASA EONET, NASA POWER, MET Norway Locationforecast, Fraunhofer ISE Energy-Charts (27 EU grids), US Census &amp; EPA TRI</li>
            <li><strong>Travel advisories:</strong> GOV.UK FCDO foreign travel advice</li>
          </ul>
        </article>
        <article class="pack-card" data-pack="commerce">
          <header class="pack-card-head">
            <div class="pack-title-cluster">
              <span class="pack-icon-box" aria-hidden="true">${renderPackIcon("commerce")}</span>
              <div class="pack-id-block">
                <span class="pack-kicker">Commerce Pack</span>
                <h3>${escapeHtml(HUMAN_PACK_META.commerce.plainTitle)}</h3>
              </div>
            </div>
          </header>
          <ul class="clean-list">
            <li><strong>VAT &amp; sovereign risk:</strong> EU Commission VIES, World Bank WDI &amp; WGI</li>
            <li><strong>Entities &amp; regulation:</strong> GLEIF LEI, Wikidata, SEC EDGAR, USAspending, US Federal Register</li>
            <li><strong>Product recalls:</strong> US CPSC, openFDA</li>
          </ul>
        </article>
        <article class="pack-card" data-pack="research">
          <header class="pack-card-head">
            <div class="pack-title-cluster">
              <span class="pack-icon-box" aria-hidden="true">${renderPackIcon("research")}</span>
              <div class="pack-id-block">
                <span class="pack-kicker">Research Pack</span>
                <h3>${escapeHtml(HUMAN_PACK_META.research.plainTitle)}</h3>
              </div>
            </div>
          </header>
          <ul class="clean-list">
            <li><strong>Citations &amp; retractions:</strong> Crossref Polite Pool, DataCite, Crossref Retraction Watch</li>
            <li><strong>Chemistry:</strong> NIH PubChem (PUG-REST &amp; GHS/ECHA hazard metadata)</li>
            <li><strong>Clinical &amp; drugs:</strong> ClinicalTrials.gov v2, NIH RxNav / RxNorm</li>
          </ul>
        </article>
      </div>
    </section>

    <section class="spec-cell no-bottom-border">
      <span class="coord">Open source · MIT</span>
      <h2>Inspect the code &amp; public listings</h2>
      <p>The API worker, test suite, and <code>exactjson-mcp</code> package are open source under MIT (Official MCP Registry: <code>${escapeHtml(MCP_REGISTRY_ID)}</code>), with machine discovery via OpenAPI 3.1, RFC 9727 API Catalog, A2A Agent Card, and MCP Server Card.</p>
      <div class="btn-row">
        <a class="swiss-btn" href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub ↗</a>
        <a class="swiss-btn" href="${X_URL}" target="_blank" rel="noopener noreferrer">X (${X_HANDLE}) ↗</a>
        <a class="swiss-btn" href="${NPM_URL}" target="_blank" rel="noopener noreferrer">npm (exactjson-mcp) ↗</a>
        <a class="swiss-btn" href="${GLAMA_URL}" target="_blank" rel="noopener noreferrer">Glama ↗</a>
        <a class="swiss-btn" href="${escapeHtml(X402SCAN_URL)}" target="_blank" rel="noopener noreferrer">x402scan ↗</a>
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: "About — ExactJSON: Live, deterministic x402 APIs",
    description:
      "Learn how ExactJSON delivers compact, deterministic, fail-closed JSON endpoints and MCP tools for AI agents on Cloudflare Workers and Base Mainnet USDC.",
    canonicalPath: "/about",
    activeNav: "/about",
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, false),
    mainHtml,
  });
}

export function renderContactHtml(baseUrl: string, imprint?: OperatorImprint): string {
  const safeBase = escapeHtml(baseUrl);
  const legalLine = imprint?.isRegistered
    ? `<li><strong>Operator:</strong> ${escapeHtml(imprint.legalName)}${imprint.kvkNumber ? ` (KvK <code>${escapeHtml(imprint.kvkNumber)}</code>)` : ""} — <a href="${safeBase}/terms">Terms</a></li>`
    : `<li><strong>Legal &amp; privacy:</strong> <a href="${safeBase}/terms">Terms</a> · <a href="${safeBase}/privacy">Privacy</a> · <a href="${safeBase}/attributions">Data Sources</a></li>`;

  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Support &amp; Security</span>
      </div>
      <h1 class="page-title">Contact ExactJSON</h1>
      <p class="lead">
        Questions about x402 setup, MCP packs, higher throughput, privacy rights, or responsible security disclosure? Reach our engineering team directly.
      </p>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell surface">
        <span class="coord">Direct channels</span>
        <h2>Support &amp; live status</h2>
        <ul class="clean-list">
          <li><strong>General &amp; privacy contact:</strong> <a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></li>
          <li><strong>Security disclosures:</strong> <a href="mailto:${SECURITY_EMAIL}">${SECURITY_EMAIL}</a> (<a href="${safeBase}/.well-known/security.txt"><code>security.txt</code></a>)</li>
          <li><strong>Updates on X:</strong> <a href="${X_URL}" target="_blank" rel="noopener noreferrer">${X_HANDLE}</a></li>
          <li><strong>Canonical origin:</strong> <a href="${safeBase}/">${safeBase}</a></li>
          <li><strong>Live health gate:</strong> <a href="${safeBase}/health"><code>GET /health</code></a></li>
          ${legalLine}
        </ul>
      </div>
      <div class="spec-cell surface">
        <span class="coord">Open source &amp; registries</span>
        <h2>Issues &amp; package listings</h2>
        <p>Open technical issues on <a href="${REPO_URL}/issues" target="_blank" rel="noopener noreferrer">GitHub Issues</a>, inspect the CLI on <a href="${NPM_URL}" target="_blank" rel="noopener noreferrer">npm (exactjson-mcp)</a> (<code>${escapeHtml(MCP_REGISTRY_ID)}</code>), or view our <a href="${GLAMA_URL}" target="_blank" rel="noopener noreferrer">Glama MCP</a> and <a href="${escapeHtml(X402SCAN_URL)}" target="_blank" rel="noopener noreferrer">x402scan</a> profiles.</p>
        <div class="btn-row">
          <a class="swiss-btn" href="${REPO_URL}/issues" target="_blank" rel="noopener noreferrer">GitHub Issues ↗</a>
          <a class="swiss-btn" href="${NPM_URL}" target="_blank" rel="noopener noreferrer">npm ↗</a>
          <a class="swiss-btn" href="${escapeHtml(X402SCAN_URL)}" target="_blank" rel="noopener noreferrer">x402scan ↗</a>
        </div>
      </div>
    </section>

    <section class="spec-cell no-bottom-border">
      <div class="callout-box warn">
        <strong>Key safety:</strong> Never include private keys or seed phrases in emails or GitHub issues. ExactJSON signs Base USDC authorizations strictly on your device and never custodies funds.
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: "Contact ExactJSON — Support & Technical Inquiries",
    description:
      "Contact the ExactJSON team at hello@exactjson.com, report security issues to security@exactjson.com, or reach us on X (@exactjson) and GitHub Issues.",
    canonicalPath: "/contact",
    activeNav: "/contact",
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, false),
    mainHtml,
  });
}
