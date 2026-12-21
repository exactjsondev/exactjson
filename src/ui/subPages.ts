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
  stripPackDisclaimer,
  X_HANDLE,
  X_URL,
  X402SCAN_URL,
} from "./escape";
import { getHighlightedSample } from "./homePage";
import { HUMAN_ENDPOINT_ONE_LINER, HUMAN_PACK_META, renderPackIcon } from "./humanCopy";
import type { OperatorImprint } from "./legalPages";
import { formatPayloadBytes } from "./portalComponents";
import { renderParamChips } from "./samplesPage";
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
  const flagship = getEndpointById("oss_package_audit");
  const flagshipQuery = new URLSearchParams(flagship.exampleQueryParams).toString();
  const flagshipCurl = `# Inspect live base64 x402 V2 PAYMENT-REQUIRED header ($0.00)\ncurl -i "${baseUrl}${flagship.path}?${flagshipQuery}"`;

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

  const consoleDataJson = JSON.stringify({
    baseUrl,
    network,
    endpoints: CATALOG.map((entry) => ({
      id: entry.id,
      pack: entry.pack,
      path: entry.path,
      priceFormatted: entry.priceFormatted,
      query: new URLSearchParams(entry.exampleQueryParams).toString(),
      summary: entry.summary,
    })),
  }).replace(/</g, "\\u003c");

  const packBlocksHtml = activePacks
    .map((pack) => {
      const entries = getPackEndpoints([pack.id]);
      const meta = HUMAN_PACK_META[pack.id];
      const secId = `docs-pack-${pack.id}`;
      const headingId = `${secId}-heading`;

      const cardsHtml = entries
        .map((entry) => {
          const sampleQuery = `${entry.path}?${new URLSearchParams(entry.exampleQueryParams).toString()}`;
          const sampleUrl = `${baseUrl}${sampleQuery}`;
          const samplePageUrl = `${baseUrl}/samples/${entry.id}`;
          const highlightedJson = getHighlightedSample(entry);
          const snippetId = `docs-json-${entry.id}`;
          const urlSnippetId = `docs-url-${entry.id}`;
          const oneLiner = HUMAN_ENDPOINT_ONE_LINER[entry.id];
          const searchBlob = `${entry.path} ${entry.summary} ${oneLiner} ${entry.pack} ${entry.tags.join(" ")}`;
          const isDefaultConsole = entry.id === flagship.id;

          return `<article id="docs-ep-${escapeHtml(entry.id)}" class="docs-ep-card" data-endpoint-row data-pack="${escapeHtml(entry.pack)}" data-search-text="${escapeHtml(searchBlob)}" data-active-console="${isDefaultConsole ? "true" : "false"}">
            <div class="docs-ep-head">
              <div class="docs-ep-route">
                <span class="method-pill">GET</span>
                <code class="docs-ep-path">${escapeHtml(entry.path)}</code>
                <span class="sample-size-badge">${escapeHtml(formatPayloadBytes(entry))}</span>
              </div>
              <span class="price">${escapeHtml(entry.priceFormatted)} USDC</span>
            </div>
            <strong>${escapeHtml(entry.summary)}</strong>
            <div class="desc">${escapeHtml(stripPackDisclaimer(entry))}</div>
            ${renderParamChips(entry)}
            <div class="sample-url-row">
              <code id="${escapeHtml(urlSnippetId)}" class="sample-url-code">${escapeHtml(sampleUrl)}</code>
              <span class="sample-url-actions">
                <span class="copy-wrap">
                  <button type="button" class="copy-btn copy-btn-light" command="--copy" commandfor="${escapeHtml(urlSnippetId)}" aria-label="Copy live x402 URL for ${escapeHtml(entry.path)}">
                    <span class="copy-text-idle" aria-hidden="true">Copy URL</span>
                    <span class="copy-text-done" aria-hidden="true">✓ Copied</span>
                    <span class="copy-text-fail" aria-hidden="true">! Failed</span>
                  </button>
                  <span class="copy-tip" role="status"></span>
                </span>
                <button type="button" class="docs-ep-inspect-btn" data-docs-select-ep="${escapeHtml(entry.id)}">Load in console</button>
                <a class="sample-link" href="${escapeHtml(samplePageUrl)}">View sample ($0) →</a>
              </span>
            </div>
            <details class="sample-details">
              <summary>Sample JSON response (${escapeHtml(entry.path)})</summary>
              <div class="sample-json-wrap">
                <div class="code-well-bar">
                  <span class="code-well-label">Illustrative sample ($0.00) · ${escapeHtml(entry.method)} ${escapeHtml(entry.path)}</span>
                  <span class="copy-wrap">
                    <button type="button" class="copy-btn" command="--copy" commandfor="${escapeHtml(snippetId)}" aria-label="Copy sample JSON for ${escapeHtml(entry.path)}">
                      <span class="copy-text-idle" aria-hidden="true">Copy</span>
                      <span class="copy-text-done" aria-hidden="true">✓ Copied</span>
                      <span class="copy-text-fail" aria-hidden="true">! Failed</span>
                    </button>
                    <span class="copy-tip" role="status"></span>
                  </span>
                </div>
                <pre class="sample-json" tabindex="0"><code id="${escapeHtml(snippetId)}">${highlightedJson}</code></pre>
              </div>
            </details>
          </article>`;
        })
        .join("\n");

      return `<section id="${escapeHtml(secId)}" data-pack-section="${escapeHtml(pack.id)}" class="docs-pack-block">
        <div class="docs-pack-header">
          <h3 id="${escapeHtml(headingId)}">${escapeHtml(meta.plainTitle)} (${entries.length})</h3>
          <span class="coord">MCP: <code>${escapeHtml(pack.mcpPath)}</code></span>
        </div>
        ${cardsHtml}
      </section>`;
    })
    .join("\n");

  const tocPackLinks = activePacks
    .map(
      (pack) =>
        `<a class="docs-nav-link toc-link" href="#docs-pack-${escapeHtml(pack.id)}"><span>${escapeHtml(HUMAN_PACK_META[pack.id].label)}</span><span class="docs-nav-count">${getPackEndpoints([pack.id]).length}</span></a>`,
    )
    .join("\n          ");

  const mobileTocLinks = activePacks
    .map(
      (pack) =>
        `<a class="toc-link" href="#docs-pack-${escapeHtml(pack.id)}">${escapeHtml(HUMAN_PACK_META[pack.id].label)} (${getPackEndpoints([pack.id]).length})</a>`,
    )
    .join("");

  const mainHtml = `
    <script type="application/json" id="docs-console-data">${consoleDataJson}</script>
    <div class="docs-shell">
      <aside class="docs-sidebar" aria-label="Documentation Sections">
        <div class="docs-sidebar-sticky">
          <div class="docs-nav-group">
            <span class="docs-nav-heading">Overview</span>
            <a class="docs-nav-link toc-link" href="#auth-flow">How payment works</a>
            <a class="docs-nav-link toc-link" href="#mcp-packs">MCP &amp; Agent Prompt</a>
            <a class="docs-nav-link toc-link" href="#all-endpoints">All ${CATALOG.length} Endpoints</a>
          </div>
          <div class="docs-nav-group">
            <span class="docs-nav-heading">Vertical Packs</span>
            ${tocPackLinks}
          </div>
          <div class="docs-nav-group">
            <span class="docs-nav-heading">Operations</span>
            <a class="docs-nav-link toc-link" href="#errors">Errors &amp; retries</a>
            <a class="docs-nav-link toc-link" href="#privacy">Privacy &amp; retention</a>
            <a class="docs-nav-link toc-link" href="#versioning">Versioning</a>
          </div>
        </div>
      </aside>

      <div class="docs-center">
        <section aria-label="Documentation overview">
          <div class="eyebrow-row">
            <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>API &amp; MCP Docs</span>
            <span class="sig-badge">${escapeHtml(networkLabel)}</span>
          </div>
          <h1 class="page-title btn-row-xs">ExactJSON API &amp; MCP Documentation</h1>
          <p class="lead btn-row-xs">
            ${CATALOG.length} live, deterministic JSON endpoints over <strong>x402 V2</strong> (Base USDC) and <strong>Model Context Protocol (MCP)</strong>. Payment is authentication — no accounts, no API keys, and $0.00 on errors.
          </p>
          <div class="hero-ctas btn-row-sm">
            <a class="swiss-btn primary" href="${safeBase}/setup">Quickstart →</a>
            <a class="swiss-btn" href="${safeBase}/samples">Workbenches ($0)</a>
            <span class="hero-inline-links">
              <a href="${safeBase}/openapi.json" target="_blank" rel="noopener noreferrer">OpenAPI 3.1&nbsp;↗</a>
              <a href="${safeBase}/llms.txt" target="_blank" rel="noopener noreferrer">llms.txt&nbsp;↗</a>
              <a href="${safeBase}/pricing">Pricing</a>
              <a href="${escapeHtml(X402SCAN_URL)}" target="_blank" rel="noopener noreferrer">x402scan&nbsp;↗</a>
            </span>
          </div>

          <details class="docs-mobile-toc btn-row-sm">
            <summary>On this page · Jump to section ▾</summary>
            <div class="docs-mobile-toc-links">
              <a href="#auth-flow">Payment flow</a>
              <a href="#mcp-packs">MCP packs</a>
              ${mobileTocLinks}
              <a href="#errors">Errors</a>
              <a href="#privacy">Privacy</a>
              <a href="#versioning">Versioning</a>
            </div>
          </details>
        </section>

        <section id="auth-flow">
          <div class="section-head">
            <div class="section-head-copy">
              <span class="section-kicker">x402 V2 · HTTP 200 or $0.00</span>
              <h2 class="section-heading">How x402 payment works</h2>
            </div>
          </div>
          <div class="feature-grid-2">
            <div class="surface-card">
              <span class="coord">Step 1 · Free 402 quote</span>
              <h3>Inspect exact terms first</h3>
              <p>Send a standard <code>GET /v1/*</code> request to receive HTTP <code>402 Payment Required</code> with a base64-encoded <code>PAYMENT-REQUIRED</code> header quoting exact Base USDC terms ($0.005–$0.015).</p>
            </div>
            <div class="surface-card">
              <span class="coord">Step 2 · Local EIP-3009 signing</span>
              <h3>Pay only on HTTP 200</h3>
              <p>Retry with <code>PAYMENT-SIGNATURE</code> signed locally via <code>@x402/fetch</code> or <code>exactjson-mcp</code>. Only HTTP <code>200</code> settles; <code>400</code>, <code>404</code>, <code>405</code>, <code>502</code>, and <code>503</code> never charge.</p>
            </div>
          </div>
        </section>

        <section id="mcp-packs">
          <div class="section-head">
            <div class="section-head-copy">
              <span class="section-kicker">${escapeHtml(MCP_REGISTRY_ID)}</span>
              <h2 class="section-heading">Connect via MCP or Agent Prompt</h2>
            </div>
          </div>
          <div class="surface-card">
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

        <section id="all-endpoints">
          <div class="section-head">
            <div class="section-head-copy">
              <span class="section-kicker">Reference · Click "Load in console" to switch live snippets</span>
              <h2 class="section-heading">All ${CATALOG.length} Endpoints</h2>
            </div>
            <div class="search-cluster">
              <span id="endpoint-count-live" class="coord ok" role="status" aria-live="polite">${CATALOG.length} live endpoints</span>
              <label for="endpoint-search" class="visually-hidden">Filter documentation endpoints</label>
              <input type="search" id="endpoint-search" class="search-input" placeholder="Search endpoints..." autocomplete="off">
            </div>
          </div>
          <div class="docs-pack-block">
            ${packBlocksHtml}
          </div>
        </section>

        <section class="feature-grid-3" aria-label="Operational policies">
          <div id="errors" class="surface-card">
            <span class="coord warn">Non-settling errors ($0.00)</span>
            <h3>Errors &amp; retries</h3>
            <p>Errors return clean JSON with machine-readable <code>error</code> and human-readable <code>message</code> fields. Fix inputs before retrying <code>400</code> (bad input), <code>404</code> (not found), or <code>405</code> (wrong method). Back off exponentially on <code>502</code> (fail-closed upstream outage) and <code>503</code> (maintenance pause).</p>
          </div>
          <div id="privacy" class="surface-card">
            <span class="coord ok">Stateless &amp; scrubbed</span>
            <h3>Privacy &amp; data retention</h3>
            <p>Stateless <code>/v1/*</code> and <code>/mcp*</code> execution: zero response payloads, prompts, cookies, or raw IPs stored. Unpaid <code>402</code>/<code>400</code> calls log no raw query strings (auto-pruned in 7–30 days), sensitive inputs (<code>vat:&lt;CC&gt;</code>, <code>iban:&lt;CC&gt;</code>, addresses, exact coordinates) are scrubbed, and settled <code>200</code> calls retain only minimal statutory fiscal receipts — see <a href="${safeBase}/privacy">Privacy</a>.</p>
          </div>
          <div id="versioning" class="surface-card">
            <span class="coord">Contract stability</span>
            <h3>API stability &amp; versioning</h3>
            <p>All paid routes are versioned under <code>/v1/*</code>, and additive fields are non-breaking. Planned breaking changes ship under <code>/v2/*</code> with 90 days advance notice via <code>Deprecation</code> and <code>Sunset</code> headers when practicable (urgent upstream, licensing, security, or legal updates may take effect sooner — see <a href="${safeBase}/terms">Terms</a>).</p>
          </div>
        </section>
      </div>

      <aside class="docs-console" aria-label="Interactive API request console">
        <div class="docs-console-sticky">
          <div class="console-card" data-docs-console data-active-ep="${escapeHtml(flagship.id)}">
            <div class="console-head">
              <div class="console-head-top">
                <span class="coord ok">Interactive Console</span>
                <span class="price" data-console-price>${escapeHtml(flagship.priceFormatted)} USDC</span>
              </div>
              <code class="console-ep-label" data-console-path>GET ${escapeHtml(flagship.path)}</code>
            </div>

            <div class="lang-tabs" role="group" aria-label="Request snippet language">
              <button type="button" class="lang-tab" data-console-lang="curl" aria-pressed="true">curl</button>
              <button type="button" class="lang-tab" data-console-lang="agentcash" aria-pressed="false">AgentCash</button>
              <button type="button" class="lang-tab" data-console-lang="ts" aria-pressed="false">TypeScript</button>
              <button type="button" class="lang-tab" data-console-lang="py" aria-pressed="false">Python</button>
              <button type="button" class="lang-tab" data-console-lang="mcp" aria-pressed="false">MCP</button>
            </div>

            ${renderCodeWell({
              id: "docs-console-code",
              label: `curl · GET ${flagship.path}`,
              copyLabel: "Copy API request snippet",
              codeHtml: highlightCode(flagshipCurl, "bash"),
              receiptLeft: "Pay only on HTTP 200",
              receiptRight: "400 / 404 / 502 = $0.00",
              labelDataAttr: "data-console-code-label",
              wrap: true,
            })}

            <div class="probe-card in-console" data-probe-402 data-probe-path="${escapeHtml(flagship.path)}?${escapeHtml(flagshipQuery)}">
              <div class="probe-head">
                <div class="probe-head-copy">
                  <strong>Live Edge 402 Quote Probe</strong>
                  <span>Same-origin unpaid check · $0.00 charged</span>
                </div>
                <button type="button" class="probe-btn" data-probe-trigger>Probe 402 ($0.00)</button>
              </div>
              <div class="probe-output" data-probe-output hidden>
                <div class="probe-meta-row" data-probe-meta></div>
                <pre class="probe-pre" tabindex="0"><code data-probe-json></code></pre>
              </div>
            </div>
          </div>
          <a class="swiss-btn" data-console-workbench-link href="${safeBase}/samples/${escapeHtml(flagship.id)}">Open parameter builder workbench →</a>
        </div>
      </aside>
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

  const count005 = CATALOG.filter((e) => e.priceUsd === 0.005).length;
  const count010 = CATALOG.filter((e) => e.priceUsd === 0.01).length;
  const count015 = CATALOG.filter((e) => e.priceUsd === 0.015).length;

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

  const packTabRadios = [
    `<input type="radio" name="pack-tab" id="pack-tab-all" class="sr-control" checked>`,
    ...activePacks.map(
      (pack) =>
        `<input type="radio" name="pack-tab" id="pack-tab-${escapeHtml(pack.id)}" class="sr-control">`,
    ),
  ].join("\n            ");

  const packTabLabels = [
    `<label class="pack-pill" for="pack-tab-all">All (${CATALOG.length})</label>`,
    ...activePacks.map(
      (pack) =>
        `<label class="pack-pill" for="pack-tab-${escapeHtml(pack.id)}">${escapeHtml(HUMAN_PACK_META[pack.id].label)} (${getPackEndpoints([pack.id]).length})</label>`,
    ),
  ].join("\n            ");

  const unifiedPricingRows = CATALOG.map((entry) => {
    const packLabel = HUMAN_PACK_META[entry.pack].label;
    const oneLiner = HUMAN_ENDPOINT_ONE_LINER[entry.id];
    const searchBlob = `${entry.path} ${entry.summary} ${oneLiner} ${entry.pack} ${packLabel} ${entry.priceFormatted}`;
    return `<tr data-endpoint-row data-pack="${escapeHtml(entry.pack)}" data-search-text="${escapeHtml(searchBlob)}">
      <th scope="row" class="ep-cell"><a href="${safeBase}/samples/${escapeHtml(entry.id)}"><code>${escapeHtml(entry.method)} ${escapeHtml(entry.path)}</code></a><span class="pack-chip" data-pack="${escapeHtml(entry.pack)}"><span class="pack-dot" aria-hidden="true"></span>${escapeHtml(packLabel)}</span></th>
      <td class="price">${escapeHtml(entry.priceFormatted)} USDC</td>
      <td>${escapeHtml(oneLiner)}</td>
      <td class="action-cell"><a class="preview-btn" href="${safeBase}/samples/${escapeHtml(entry.id)}">Sample ($0) →</a></td>
    </tr>`;
  }).join("\n");

  const mainHtml = `
    <section class="portal-band band-hero">
      <div class="portal-container">
        <div class="eyebrow-row">
          <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>HTTP 200 settlement</span>
          <span class="sig-badge">${escapeHtml(humanNet)} USDC · $0 ETH gas</span>
        </div>
        <h1 class="page-title btn-row-xs">Half a cent to 1.5 cents — only when it works.</h1>
        <p class="lead btn-row-xs">
          Flat per-call pricing ($5–$15 per 1,000 successful answers, excl. VAT where applicable) settled in <strong>${escapeHtml(humanNet)}</strong> USDC. No subscriptions, no minimums, no ETH gas, and $0.00 on every error.
        </p>
        <div class="hero-ctas btn-row-sm">
          <a class="swiss-btn primary" href="${safeBase}/setup">Quickstart →</a>
          <a class="swiss-btn" href="${safeBase}/samples">Browse Samples ($0)</a>
          <span class="hero-inline-links">
            <a href="${safeBase}/openapi.json" target="_blank" rel="noopener noreferrer">OpenAPI 3.1 ↗</a>
            <span aria-hidden="true">·</span>
            <a href="#pricing-table">Full rate table</a>
          </span>
        </div>

        <div class="tier-grid btn-row-sm" aria-label="Three flat pricing tiers">
          <div class="tier-card">
            <span class="coord">Fast Checks · ${count005} endpoints</span>
            <div class="tier-price">$0.005</div>
            <div class="tier-unit">$5.00 per 1,000 calls</div>
            <p>Single-registry and fast telemetry lookups: perp snapshots, runtime EOL, European grid carbon, and DOI citation verification.</p>
          </div>
          <div class="tier-card featured">
            <span class="coord ok">Core Audits · ${count010} endpoints</span>
            <div class="tier-price">$0.010</div>
            <div class="tier-unit">$10.00 per 1,000 calls</div>
            <p>Multi-source audits and math synthesis: OSS supply chain, CVE triage, domain DNS/TLS trust, EU VAT/KYB, aviation/maritime, and PubChem GHS.</p>
          </div>
          <div class="tier-card">
            <span class="coord">Deep Multi-Source Briefs · ${count015} endpoints</span>
            <div class="tier-price">$0.015</div>
            <div class="tier-unit">$15.00 per 1,000 calls</div>
            <p>Heavy multi-agency dossiers: physical site hazard briefs (GDACS + USGS + EPA) and Phase 2/3 ClinicalTrials.gov + RxNorm pipelines.</p>
          </div>
        </div>
      </div>
    </section>

    <section class="portal-band band-surface" aria-labelledby="calculator-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Interactive Unit Economics</span>
            <h2 id="calculator-heading" class="section-heading">Estimate monthly spend vs. raw LLM context tokens</h2>
          </div>
        </div>

        <div class="calc-card" data-pricing-calculator>
          <div class="calc-grid">
            <div class="calc-controls">
              <div class="calc-field">
                <div class="calc-field-top">
                  <label for="calc-calls-slider">Successful calls per day</label>
                  <output id="calc-calls-readout" class="calc-val-pill" for="calc-calls-slider">500 / day</output>
                </div>
                <input type="range" id="calc-calls-slider" class="calc-slider" min="10" max="10000" step="10" value="500" aria-valuetext="500 calls per day">
                <div class="calc-presets" role="group" aria-label="Daily call presets">
                  <button type="button" class="calc-preset-btn" data-calc-preset="100" aria-pressed="false">100/d</button>
                  <button type="button" class="calc-preset-btn" data-calc-preset="500" aria-pressed="true">500/d</button>
                  <button type="button" class="calc-preset-btn" data-calc-preset="2500" aria-pressed="false">2,500/d</button>
                  <button type="button" class="calc-preset-btn" data-calc-preset="10000" aria-pressed="false">10,000/d</button>
                </div>
              </div>

              <div class="calc-field">
                <span class="calc-field-top">Average endpoint tier</span>
                <div class="calc-seg-group" role="group" aria-label="Select endpoint price tier">
                  <button type="button" class="calc-seg-btn" data-calc-price="0.005" aria-pressed="false">$0.005</button>
                  <button type="button" class="calc-seg-btn" data-calc-price="0.01" aria-pressed="true">$0.010</button>
                  <button type="button" class="calc-seg-btn" data-calc-price="0.015" aria-pressed="false">$0.015</button>
                </div>
              </div>

              <div class="calc-field">
                <span class="calc-field-top">Measured raw payload baseline &amp; LLM input rate</span>
                <div class="calc-seg-group" role="group" aria-label="Select measured raw payload size">
                  <button type="button" class="calc-seg-btn" data-calc-raw-kb="112" aria-pressed="false">112 KB (PubChem)</button>
                  <button type="button" class="calc-seg-btn" data-calc-raw-kb="430" aria-pressed="true">430 KB (OSS Audit)</button>
                  <button type="button" class="calc-seg-btn" data-calc-raw-kb="555" aria-pressed="false">555 KB (Hazard)</button>
                </div>
                <div class="calc-seg-group" role="group" aria-label="Select illustrative LLM input token rate">
                  <button type="button" class="calc-seg-btn" data-calc-llm-rate="3" aria-pressed="true">$3 / 1M input tokens</button>
                  <button type="button" class="calc-seg-btn" data-calc-llm-rate="15" aria-pressed="false">$15 / 1M input tokens</button>
                </div>
              </div>
            </div>

            <div class="calc-results" aria-live="polite">
              <div class="calc-metric calc-metric-primary">
                <span class="calc-metric-label">ExactJSON monthly spend (30 days, excl. VAT)</span>
                <output id="calc-out-exact" class="calc-metric-value">$150.00</output>
                <span id="calc-out-exact-sub" class="calc-metric-sub">15,000 calls/mo · $10.00 per 1,000 calls</span>
              </div>
              <div class="calc-metric">
                <span class="calc-metric-label">Est. raw-JSON LLM token cost</span>
                <output id="calc-out-raw" class="calc-metric-value">$4,953.60</output>
                <span id="calc-out-raw-sub" class="calc-metric-sub">~110,080 tokens/call raw</span>
              </div>
              <div class="calc-metric">
                <span class="calc-metric-label">Est. monthly token cost avoided</span>
                <output id="calc-out-saved" class="calc-metric-value">$4,779.39</output>
                <span id="calc-out-saved-sub" class="calc-metric-sub">After ExactJSON + ~2 KB JSON</span>
              </div>
            </div>
          </div>
          <p class="calc-footnote">
            Illustrative estimate assuming ~4 characters per token and ~2.1 KB ExactJSON output vs. measured raw upstream feeds (<code>examples/README.md</code>). Actual LLM input pricing varies by model and caching.
          </p>
        </div>
      </div>
    </section>

    <section class="portal-band" aria-label="HTTP Status Settlement Matrix">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Non-200 Never Settles</span>
            <h2 class="section-heading">What settles — and what doesn't</h2>
          </div>
        </div>
        <div class="status-matrix">
          <div class="surface-card status-card ok-tint">
            <span class="coord ok">HTTP 200 OK</span>
            <h3>$0.005–$0.015</h3>
            <p>Structured answer delivered with an on-chain receipt.</p>
          </div>
          <div class="surface-card status-card">
            <span class="coord">HTTP 400 / 404</span>
            <h3>$0.00</h3>
            <p>Invalid parameters or target not found.</p>
          </div>
          <div class="surface-card status-card">
            <span class="coord warn">HTTP 402</span>
            <h3>$0.00</h3>
            <p>Free price quote before your client signs.</p>
          </div>
          <div class="surface-card status-card">
            <span class="coord warn">HTTP 502</span>
            <h3>$0.00</h3>
            <p>Primary source offline; fails closed.</p>
          </div>
          <div class="surface-card status-card">
            <span class="coord">HTTP 503</span>
            <h3>$0.00</h3>
            <p>Service temporarily paused.</p>
          </div>
        </div>
      </div>
    </section>

    <section class="portal-band band-surface" aria-label="Typical Multi-Step Workflow Costs">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Client Cap: MAX_PAYMENT_USD="$0.05"</span>
            <h2 class="section-heading">Typical multi-step workflow costs</h2>
          </div>
        </div>
        <div class="feature-grid-3">
          <div class="surface-card">
            <span class="coord ok">${sumUsd("perps_snapshot", "execution_quote_check")}</span>
            <h3>Check perp funding &amp; L2 book slippage</h3>
            <p>Pair <code>/v1/perps/snapshot</code> (${p("perps_snapshot")}) + <code>/v1/execution/quote-check</code> (${p("execution_quote_check")}) to measure Hyperliquid funding APR, depth imbalance, and tier-by-tier slippage.</p>
          </div>
          <div class="surface-card">
            <span class="coord ok">${sumUsd("macro_liquidity", "macro_country_risk")}</span>
            <h3>Track U.S. liquidity &amp; sovereign risk</h3>
            <p>Pair <code>/v1/macro/liquidity</code> (${p("macro_liquidity")}) + <code>/v1/macro/country-risk</code> (${p("macro_country_risk")}) for Treasury TGA/SOFR liquidity alongside World Bank macro and governance metrics.</p>
          </div>
          <div class="surface-card">
            <span class="coord ok">${sumUsd("oss_package_audit", "oss_runtime_eol")}</span>
            <h3>Check an npm package before installing</h3>
            <p>Pair <code>/v1/oss/package-audit</code> (${p("oss_package_audit")}) + <code>/v1/oss/runtime-eol</code> (${p("oss_runtime_eol")}) to catch vulnerabilities, typosquats, and end-of-life runtimes.</p>
          </div>
          <div class="surface-card">
            <span class="coord ok">${sumUsd("space_weather_gnss", "solar_site_window")}</span>
            <h3>Monitor space weather &amp; solar windows</h3>
            <p>Pair <code>/v1/space/weather-gnss</code> (${p("space_weather_gnss")}) + <code>/v1/solar/site-window</code> (${p("solar_site_window")}) to inspect NOAA geomagnetic Kp activity alongside hourly wind and PV forecasts.</p>
          </div>
          <div class="surface-card">
            <span class="coord ok">${sumUsd("commerce_vat_verify", "entity_company_verify")}</span>
            <h3>Cross-check EU VAT &amp; entity registries</h3>
            <p>Pair <code>/v1/commerce/vat-verify</code> (${p("commerce_vat_verify")}) + <code>/v1/entity/company-verify</code> (${p("entity_company_verify")}) to query EU VIES registration, IBAN checksums, GLEIF LEIs, and SEC filings.</p>
          </div>
          <div class="surface-card">
            <span class="coord ok">${sumUsd("science_citation_verify", "bio_drug_trial_brief")}</span>
            <h3>Check paper DOIs &amp; clinical trials</h3>
            <p>Pair <code>/v1/science/citation-verify</code> (${p("science_citation_verify")}) + <code>/v1/bio/drug-trial-brief</code> (${p("bio_drug_trial_brief")}) to flag retracted DOIs and pull ClinicalTrials.gov Phase 2/3 metadata.</p>
          </div>
        </div>
      </div>
    </section>

    <section id="pricing-table" class="portal-band pack-filter-scope" aria-labelledby="pricing-table-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">All ${CATALOG.length} Paid Endpoints</span>
            <h2 id="pricing-table-heading" class="section-heading">Unified rate table</h2>
          </div>
          <span id="endpoint-count-live" class="coord ok" role="status" aria-live="polite">${CATALOG.length} live tools</span>
        </div>

        <div class="catalog-card">
          <div class="catalog-toolbar">
            <div class="pack-tabs" role="radiogroup" aria-label="Filter pricing by pack">
              ${packTabRadios}
              ${packTabLabels}
            </div>
            <div class="search-cluster">
              <label for="endpoint-search" class="visually-hidden">Search endpoint prices</label>
              <input type="search" id="endpoint-search" class="search-input" placeholder="Search endpoints or prices..." autocomplete="off">
            </div>
          </div>

          <div tabindex="0" role="region" aria-labelledby="pricing-table-heading" class="table-wrap">
            <table>
              <caption class="visually-hidden">All ${CATALOG.length} ExactJSON Base USDC endpoint prices</caption>
              <thead>
                <tr>
                  <th scope="col">Endpoint</th>
                  <th scope="col">Price</th>
                  <th scope="col">What it checks</th>
                  <th scope="col" class="action-cell">Preview</th>
                </tr>
              </thead>
              <tbody>
                ${unifiedPricingRows}
              </tbody>
            </table>
          </div>
        </div>

        <div class="feature-grid-3 btn-row-sm">
          <div class="surface-card">
            <span class="coord ok">Always $0.00</span>
            <h3>Free routes &amp; discovery</h3>
            <p><code>GET /health</code>, <code>/</code>, <code>/setup</code>, <code>/samples</code>, <code>/samples/*</code>, <code>/docs</code>, <code>/pricing</code>, <code>/about</code>, <code>/contact</code>, <code>/terms</code>, <code>/terms.md</code>, <code>/privacy</code>, <code>/attributions</code>, <code>/openapi.json</code>, <code>/llms.txt</code>, <code>/.well-known/*</code>, and MCP <code>initialize</code> / <code>tools/list</code> / <code>exactjson_health</code> / <code>exactjson_catalog</code> are always free.</p>
          </div>
          <div class="surface-card">
            <span class="coord">Client-side spend protection</span>
            <h3>Hard client-side spend caps</h3>
            <p>Set hard limits before signing with <code>MAX_PAYMENT_USD="$0.05"</code> per call and <code>MAX_SESSION_SPEND_USD="$1.00"</code> per session in <code>exactjson-mcp</code>, or <code>.setSpendControls({ maxAmountPerPayment: "$0.05" })</code> in <code>@x402/fetch</code>.</p>
          </div>
          <div class="surface-card">
            <span class="coord">B2B VAT &amp; fiscal receipts</span>
            <h3>Excl. VAT &amp; on-chain receipts</h3>
            <p>ExactJSON is offered for business, developer, and research integrations (B2B); prices are stated exclusive of VAT (excl. btw, where applicable). Every settled HTTP <code>200</code> call returns a verifiable Base on-chain receipt in <code>PAYMENT-RESPONSE</code> and retains minimal statutory fiscal metadata per Dutch bookkeeping rules (Art. 52(4) AWR) — see <a href="${safeBase}/terms">Terms</a> and <a href="${safeBase}/privacy">Privacy</a>.</p>
          </div>
        </div>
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
    <section class="portal-band band-hero">
      <div class="portal-container">
        <div class="eyebrow-row">
          <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Open Source · MIT</span>
        </div>
        <h1 class="page-title btn-row-xs">About ExactJSON</h1>
        <p class="lead btn-row-xs">
          ExactJSON queries primary official sources at the edge, runs deterministic math in code, and delivers ~2 KB JSON answers for AI agents — with zero accounts or API keys.
        </p>

        <div class="feature-grid-3 btn-row-sm">
          <div class="surface-card">
            <span class="coord">Why we built it</span>
            <h2>Sharp answers, ~99% smaller payloads</h2>
            <p>Raw financial, security, and government APIs often return 200 KB of noise — burning context tokens and inviting LLM math errors. ExactJSON queries primary sources directly, computes the answer in code, and delivers ~2 KB JSON for $0.005–$0.015 per call.</p>
          </div>
          <div class="surface-card">
            <span class="coord warn">Safety first</span>
            <h2>Fail-closed primary-source boundary</h2>
            <p>ExactJSON runs on Cloudflare Workers and D1 with gasless USDC settlement on ${escapeHtml(formatHumanNetwork(network))}. Every endpoint queries primary public registries and open feeds (such as OSV, CISA KEV, EU Commission VIES, FAA, NOAA, GLEIF, Crossref, and ClinicalTrials.gov), embeds required source notices in <code>metadata.attributions</code>, and fails closed with HTTP 502 ($0.00 charged) whenever a primary source is offline.</p>
          </div>
          <div class="surface-card">
            <span class="coord ok">Stateless &amp; PII-scrubbed</span>
            <h2>Zero payloads, prompts, or raw IPs</h2>
            <p>Endpoints execute statelessly across <code>/v1/*</code> and <code>/mcp*</code> with zero cookies, response payload logs, or raw IP storage. Unpaid <code>402</code>/<code>400</code> calls log no raw query strings (auto-pruned in 7–30 days), sensitive inputs (<code>vat:&lt;CC&gt;</code>, <code>iban:&lt;CC&gt;</code>, addresses, exact coordinates) are scrubbed, and settled <code>200</code> calls retain only minimal statutory <a href="${safeBase}/privacy">fiscal receipts</a>.</p>
          </div>
        </div>
      </div>
    </section>

    <section class="portal-band band-surface" aria-labelledby="sources-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Primary Registries</span>
            <h2 id="sources-heading" class="section-heading">Primary data sources by pack</h2>
          </div>
          <a class="inline-link" href="${safeBase}/attributions">Full licenses &amp; attributions →</a>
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
      </div>
    </section>

    <section class="portal-band">
      <div class="portal-container">
        <div class="surface-card">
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
        </div>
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
    <section class="portal-band band-hero">
      <div class="portal-container">
        <div class="eyebrow-row">
          <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Support &amp; Security</span>
        </div>
        <h1 class="page-title btn-row-xs">Contact ExactJSON</h1>
        <p class="lead btn-row-xs">
          Questions about x402 setup, MCP packs, higher throughput, privacy rights, or responsible security disclosure? Reach our engineering team directly.
        </p>

        <div class="feature-grid-2 btn-row-sm">
          <div class="surface-card">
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
          <div class="surface-card">
            <span class="coord">Open source &amp; registries</span>
            <h2>Issues &amp; package listings</h2>
            <p>Open technical issues on <a href="${REPO_URL}/issues" target="_blank" rel="noopener noreferrer">GitHub Issues</a>, inspect the CLI on <a href="${NPM_URL}" target="_blank" rel="noopener noreferrer">npm (exactjson-mcp)</a> (<code>${escapeHtml(MCP_REGISTRY_ID)}</code>), or view our <a href="${GLAMA_URL}" target="_blank" rel="noopener noreferrer">Glama MCP</a> and <a href="${escapeHtml(X402SCAN_URL)}" target="_blank" rel="noopener noreferrer">x402scan</a> profiles.</p>
            <div class="btn-row">
              <a class="swiss-btn" href="${REPO_URL}/issues" target="_blank" rel="noopener noreferrer">GitHub Issues ↗</a>
              <a class="swiss-btn" href="${NPM_URL}" target="_blank" rel="noopener noreferrer">npm ↗</a>
              <a class="swiss-btn" href="${escapeHtml(X402SCAN_URL)}" target="_blank" rel="noopener noreferrer">x402scan ↗</a>
            </div>
          </div>
        </div>

        <div class="callout-box warn btn-row-sm">
          <strong>Key safety:</strong> Never include private keys or seed phrases in emails or GitHub issues. ExactJSON signs Base USDC authorizations strictly on your device and never custodies funds.
        </div>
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
