import {
  CATALOG,
  type EndpointCatalogEntry,
  type EndpointId,
  getActivePacks,
  getEndpointById,
  getPackEndpoints,
  SERVICE_NAME,
} from "../config/catalog";
import { renderPrimarySourceStrip, renderProtocolFlowDiagram } from "./diagrams";
import {
  escapeHtml,
  formatHumanNetwork,
  formatNetworkLabel,
  highlightJson,
  REPO_URL,
  renderCodeWell,
} from "./escape";
import {
  buildMcpConfigSnippet,
  buildVibePrompt,
  HUMAN_ENDPOINT_ONE_LINER,
  HUMAN_FAQ,
  HUMAN_PACK_META,
  POPULAR_ENDPOINT_IDS,
  POPULAR_ENDPOINT_SET,
  renderDialog,
  renderPackIcon,
  renderPackSetupWidget,
} from "./humanCopy";
import type { OperatorImprint } from "./legalPages";
import {
  extractTopResponseKeys,
  formatPayloadBytes,
  RUNNABLE_RECIPES,
} from "./portalComponents";
import { renderBrandJsonLd, renderSwissShell } from "./shell";

// IMPORTANT: Never import @x402/* or @coinbase/x402 in src/ui/* to keep GET / cold starts < 10ms.

function formatPackPriceRange(entries: readonly EndpointCatalogEntry[]): string {
  const first = entries[0];
  if (!first) return "$0.01";
  let min = first;
  let max = first;
  for (const entry of entries) {
    if (entry.priceUsd < min.priceUsd) min = entry;
    if (entry.priceUsd > max.priceUsd) max = entry;
  }
  return min.priceUsd === max.priceUsd
    ? min.priceFormatted
    : `${min.priceFormatted}–${max.priceFormatted}`;
}

const highlightedSampleCache = new Map<EndpointId, string>();
const escapedSampleJsonCache = new Map<EndpointId, string>();

export function getHighlightedSample(entry: EndpointCatalogEntry): string {
  const cached = highlightedSampleCache.get(entry.id);
  if (cached !== undefined) {
    return cached;
  }
  const highlighted = highlightJson(JSON.stringify(entry.outputExample, null, 2));
  highlightedSampleCache.set(entry.id, highlighted);
  return highlighted;
}

export function getEscapedSampleJson(entry: EndpointCatalogEntry): string {
  const cached = escapedSampleJsonCache.get(entry.id);
  if (cached !== undefined) {
    return cached;
  }
  const escaped = escapeHtml(JSON.stringify(entry.outputExample, null, 2));
  escapedSampleJsonCache.set(entry.id, escaped);
  return escaped;
}

interface HeroFlagshipSpec {
  id: EndpointId;
  shortLabel: string;
  rawLabel: string;
  exactLabel: string;
}

const HERO_FLAGSHIP_SPECS: readonly HeroFlagshipSpec[] = [
  {
    id: "oss_package_audit",
    shortLabel: "Security",
    rawLabel: "~430 KB (~108,000 tokens)",
    exactLabel: "2.1 KB · -99.5% tokens",
  },
  {
    id: "perps_snapshot",
    shortLabel: "Markets",
    rawLabel: "Multi-endpoint raw L2 & funding feeds",
    exactLabel: "Deterministic ~2 KB JSON",
  },
  {
    id: "commerce_vat_verify",
    shortLabel: "Commerce",
    rawLabel: "SOAP XML + IBAN/LEI lookups",
    exactLabel: "Deterministic ~2 KB JSON",
  },
  {
    id: "geo_hazard_brief",
    shortLabel: "World",
    rawLabel: "~555 KB (GDACS + USGS + EPA)",
    exactLabel: "2.2 KB · -99.6% tokens",
  },
  {
    id: "chem_hazard_profile",
    shortLabel: "Research",
    rawLabel: "~112 KB (PubChem GHS tree)",
    exactLabel: "1.5 KB · -98.7% tokens",
  },
];

function renderCompactEndpointRows(
  entries: readonly EndpointCatalogEntry[],
  baseUrl: string,
): string {
  return entries
    .map((entry) => {
      const sampleQuery = `${entry.path}?${new URLSearchParams(entry.exampleQueryParams).toString()}`;
      const sampleUrl = `${baseUrl}${sampleQuery}`;
      const samplePageUrl = `${baseUrl}/samples/${entry.id}`;
      const isPopular = POPULAR_ENDPOINT_SET.has(entry.id);
      const packLabel = HUMAN_PACK_META[entry.pack].label;
      const oneLiner = HUMAN_ENDPOINT_ONE_LINER[entry.id];
      const searchBlob = `${entry.path} ${entry.summary} ${oneLiner} ${entry.pack} ${packLabel} ${entry.tags.join(" ")}`;
      const escapedJson = getEscapedSampleJson(entry);

      return `<tr data-endpoint-row data-pack="${escapeHtml(entry.pack)}" data-popular="${isPopular ? "true" : "false"}" data-search-text="${escapeHtml(searchBlob)}">
        <th scope="row" class="ep-cell"><a href="${escapeHtml(samplePageUrl)}"><code>GET ${escapeHtml(entry.path)}</code></a><span class="pack-chip" data-pack="${escapeHtml(entry.pack)}"><span class="pack-dot" aria-hidden="true"></span>${escapeHtml(packLabel)}</span></th>
        <td class="price">${escapeHtml(entry.priceFormatted)}</td>
        <td>${escapeHtml(oneLiner)}</td>
        <td class="action-cell"><button type="button" class="preview-btn" data-preview-tool="${escapeHtml(entry.id)}" data-preview-path="GET ${escapeHtml(entry.path)}" data-preview-price="${escapeHtml(entry.priceFormatted)} USDC" data-preview-summary="${escapeHtml(oneLiner)}" data-sample-url="${escapeHtml(sampleUrl)}" data-sample-page="${escapeHtml(samplePageUrl)}" data-preview-pack="${escapeHtml(entry.pack)}">Preview</button><template id="tpl-json-${escapeHtml(entry.id)}">${escapedJson}</template></td>
      </tr>`;
    })
    .join("\n");
}

export function renderLandingHtml(
  baseUrl: string,
  network: string,
  imprint?: OperatorImprint,
): string {
  const safeBase = escapeHtml(baseUrl);
  const networkLabel = formatNetworkLabel(network);
  const humanNet = formatHumanNetwork(network);
  const activePacks = getActivePacks();

  // Multi-endpoint Hero Playground (default: flagship oss_package_audit)
  const flagship = getEndpointById("oss_package_audit");
  const flagshipQuery = `${flagship.path}?${new URLSearchParams(flagship.exampleQueryParams).toString()}`;
  const heroEpButtons = HERO_FLAGSHIP_SPECS.map((spec, idx) => {
    const entry = getEndpointById(spec.id);
    const qs = new URLSearchParams(entry.exampleQueryParams).toString();
    const sizeText = formatPayloadBytes(entry);
    return `<button type="button" class="hero-ep-pill" data-hero-ep="${escapeHtml(entry.id)}" data-pack="${escapeHtml(entry.pack)}" data-hero-label="GET ${escapeHtml(entry.path)}?${escapeHtml(qs)}" data-hero-price="${escapeHtml(entry.priceFormatted)} USDC (${escapeHtml(networkLabel)})" data-hero-raw="${escapeHtml(spec.rawLabel)}" data-hero-exact="${escapeHtml(idx === 0 || idx >= 3 ? spec.exactLabel : `${sizeText} · Deterministic JSON`)}" data-hero-sample-url="${safeBase}/samples/${escapeHtml(entry.id)}" aria-pressed="${idx === 0 ? "true" : "false"}"><span class="pack-dot" aria-hidden="true"></span>${escapeHtml(spec.shortLabel)}</button>`;
  }).join("\n            ");

  const payloadWell = renderCodeWell({
    id: "hero-payload-json",
    label: `GET ${flagshipQuery}`,
    copyLabel: "Copy sample ExactJSON response",
    codeHtml: getHighlightedSample(flagship),
    receiptLeft: `HTTP 200 OK · ${flagship.priceFormatted} USDC (${networkLabel})`,
    receiptRight: "400 / 404 / 502 = $0.00",
    labelDataAttr: "data-hero-code-label",
  });

  const promptWell = renderCodeWell({
    id: "hero-prompt-code",
    label: `Agent Prompt · ${HUMAN_PACK_META.all.plainTitle}`,
    copyLabel: "Copy agent setup prompt",
    codeHtml: escapeHtml(buildVibePrompt(baseUrl, "all")),
    receiptLeft: "Reads /llms.txt · $0.05 spend cap",
    receiptRight: "400 / 404 / 502 = $0.00",
    wrap: true,
  });

  const mcpWell = renderCodeWell({
    id: "hero-mcp-json",
    label: "Local MCP · npx -y exactjson-mcp --pack all",
    copyLabel: "Copy MCP client configuration JSON",
    codeHtml: highlightJson(buildMcpConfigSnippet(baseUrl, "all")),
    receiptLeft: "Local EIP-3009 signing · MAX_PAYMENT_USD=$0.05",
    receiptRight: "$0 ETH gas",
  });

  const packMatrixHtml = activePacks
    .map((pack) => {
      const entries = getPackEndpoints([pack.id]);
      const count = entries.length;
      const meta = HUMAN_PACK_META[pack.id];
      const priceRange = formatPackPriceRange(entries);
      const tagsHtml = meta.highlights
        .map((tag) => `<li class="pack-tag">${escapeHtml(tag)}</li>`)
        .join("");
      const flagshipEntry = entries[0];
      const keyPreviewHtml = flagshipEntry
        ? extractTopResponseKeys(flagshipEntry, 4)
            .map((k) => `<code class="sample-key-chip">${escapeHtml(k)}</code>`)
            .join("")
        : "";

      return `<article class="pack-card" data-pack="${escapeHtml(pack.id)}">
        <header class="pack-card-head">
          <div class="pack-title-cluster">
            <span class="pack-icon-box" aria-hidden="true">${renderPackIcon(pack.id)}</span>
            <div class="pack-id-block">
              <span class="pack-kicker">${escapeHtml(meta.label)} Pack</span>
              <h3>${escapeHtml(meta.plainTitle)}</h3>
            </div>
          </div>
          <div class="pack-meta-stack">
            <span class="pack-count-pill">${count} tools</span>
            <span class="pack-price-range">${escapeHtml(priceRange)}</span>
          </div>
        </header>
        <p class="pack-summary">${escapeHtml(meta.plainSummary)}</p>
        <ul class="pack-tags" role="list" aria-label="${escapeHtml(meta.label)} capabilities">${tagsHtml}</ul>
        <div class="pack-example-q">
          <span class="pack-example-text">&ldquo;${escapeHtml(meta.exampleQuestion)}&rdquo;</span>
          <span class="pack-example-price">→ ${escapeHtml(meta.examplePrice)}</span>
        </div>
        ${keyPreviewHtml ? `<div class="sample-keys-inline" aria-label="Sample response fields">${keyPreviewHtml}</div>` : ""}
        <footer class="pack-card-foot">
          <code class="pack-mcp-route">${escapeHtml(pack.mcpPath)}</code>
          <div class="pack-foot-links">
            <a class="pack-browse-link" href="${safeBase}/setup?pack=${escapeHtml(pack.id)}">Connect</a>
            <a class="pack-browse-link" href="#endpoints" data-jump-pack="${escapeHtml(pack.id)}">Browse ${escapeHtml(meta.label)} →</a>
          </div>
        </footer>
      </article>`;
    })
    .join("\n");

  const packTabRadios = [
    `<input type="radio" name="pack-tab" id="pack-tab-popular" class="sr-control" checked>`,
    `<input type="radio" name="pack-tab" id="pack-tab-all" class="sr-control">`,
    ...activePacks.map(
      (pack) =>
        `<input type="radio" name="pack-tab" id="pack-tab-${escapeHtml(pack.id)}" class="sr-control">`,
    ),
  ].join("\n          ");

  const packTabLabels = [
    `<label class="pack-pill" for="pack-tab-popular">Popular (${POPULAR_ENDPOINT_IDS.length})</label>`,
    `<label class="pack-pill" for="pack-tab-all">All (${CATALOG.length})</label>`,
    ...activePacks.map(
      (pack) =>
        `<label class="pack-pill" for="pack-tab-${escapeHtml(pack.id)}">${escapeHtml(HUMAN_PACK_META[pack.id].label)} (${getPackEndpoints([pack.id]).length})</label>`,
    ),
  ].join("\n          ");

  const recipesHtml = RUNNABLE_RECIPES.map((recipe) => {
    const epPills = recipe.endpoints.map((ep) => `<code>${escapeHtml(ep)}</code>`).join("");
    return `<article class="recipe-card">
      <div class="recipe-head">
        <span class="recipe-runtime">${escapeHtml(recipe.runtime)}</span>
        <span class="recipe-cost">${escapeHtml(recipe.liveCost)} live · $0 dry-run</span>
      </div>
      <h3>${escapeHtml(recipe.title)}</h3>
      <p>${escapeHtml(recipe.summary)}</p>
      <div class="recipe-endpoints">${epPills}</div>
      <div class="recipe-foot">
        <code class="recipe-cmd">${escapeHtml(recipe.dryRunCmd)}</code>
        <a class="inline-link" href="${escapeHtml(recipe.href)}" target="_blank" rel="noopener noreferrer">View source ↗</a>
      </div>
    </article>`;
  }).join("\n");

  const faqHtml = HUMAN_FAQ.map(
    (item) => `<details class="faq-item" id="${escapeHtml(item.id)}">
        <summary>${escapeHtml(item.question)}</summary>
        <div class="faq-answer">${escapeHtml(item.answer)}</div>
      </details>`,
  ).join("\n      ");

  const toolPreviewModal = renderDialog({
    id: "tool-preview-dialog",
    eyebrow: "Illustrative sample ($0.00)",
    title: "Sample tool preview",
    bodyHtml: `
      <p id="preview-dialog-summary" class="modal-lead"></p>
      <div class="modal-url-bar">
        <div class="modal-url-scroll">
          <code id="preview-dialog-url"></code>
        </div>
        <span class="copy-wrap">
          <button type="button" class="copy-btn" command="--copy" commandfor="preview-dialog-url" aria-label="Copy live x402 request URL">
            <span class="copy-text-idle" aria-hidden="true">Copy URL</span>
            <span class="copy-text-done" aria-hidden="true">✓ Copied</span>
            <span class="copy-text-fail" aria-hidden="true">! Failed</span>
          </button>
          <span class="copy-tip" role="status"></span>
        </span>
      </div>
      <div class="code-well">
        <div class="code-well-bar">
          <span id="preview-dialog-code-label" class="code-well-label">Illustrative sample ($0.00) · HTTP 200 OK</span>
          <span class="copy-wrap">
            <button type="button" class="copy-btn" command="--copy" commandfor="preview-dialog-json" aria-label="Copy sample JSON response">
              <span class="copy-text-idle" aria-hidden="true">Copy</span>
              <span class="copy-text-done" aria-hidden="true">✓ Copied</span>
              <span class="copy-text-fail" aria-hidden="true">! Failed</span>
            </button>
            <span class="copy-tip" role="status"></span>
          </span>
        </div>
        <pre class="sample-json" tabindex="0"><code id="preview-dialog-json"></code></pre>
      </div>`,
    footerHtml: `
      <button type="button" class="swiss-btn primary" id="preview-dialog-connect" data-connect-pack="markets">Connect this pack →</button>
      <a class="swiss-btn" id="preview-dialog-sample-link" href="${safeBase}/samples">Open workbench ($0) →</a>`,
  });

  const mainHtml = `
    <section class="portal-band band-hero" aria-label="ExactJSON overview">
      <div class="portal-container">
        <div class="hero-split">
          <div class="hero-narrative">
            <div class="eyebrow-row">
              <span class="coord">Live, deterministic x402 APIs for AI agents</span>
              <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>HTTP 200 settlement</span>
            </div>

            <h1 class="display-title">Live facts and exact math, distilled to ~2 KB.</h1>

            <p class="lead">
              Raw financial, security, and government APIs dump hundreds of kilobytes of noise into your context window. <strong>${escapeHtml(SERVICE_NAME)}</strong> queries primary official sources, computes the math in code, and returns a clean ~2 KB answer on ${escapeHtml(humanNet)} USDC — no accounts, no API keys, and zero charge on errors.
            </p>

            <div class="hero-ctas">
              <a class="swiss-btn primary" href="${safeBase}/setup">Quickstart →</a>
              <a class="swiss-btn" href="#endpoints">Explore ${CATALOG.length} Tools</a>
              <span class="hero-inline-links">
                <a href="${safeBase}/samples">Samples ($0)</a>
                <span aria-hidden="true">·</span>
                <a href="${safeBase}/docs">API Docs</a>
                <span aria-hidden="true">·</span>
                <a href="${safeBase}/pricing">Pricing</a>
              </span>
            </div>

            <div class="kpi-strip" role="group" aria-label="Key service highlights">
              <div class="kpi-cell">
                <div class="kpi-val">${CATALOG.length}</div>
                <div class="kpi-lbl">Live endpoints</div>
              </div>
              <div class="kpi-cell">
                <div class="kpi-val">~99%</div>
                <div class="kpi-lbl">Smaller payloads</div>
              </div>
              <div class="kpi-cell">
                <div class="kpi-val">$0.005–$0.015</div>
                <div class="kpi-lbl">Per 200 OK call</div>
              </div>
              <div class="kpi-cell">
                <div class="kpi-val">$0.00</div>
                <div class="kpi-lbl">On errors &amp; gas</div>
              </div>
            </div>
          </div>

          <div class="hero-inspector" data-hero-playground role="region" aria-label="Sample output, agent prompt, and MCP inspector">
            <div class="inspector-tabs" role="radiogroup" aria-label="Inspector view">
              <input type="radio" name="hero-mode" id="hero-mode-payload" class="sr-control" checked>
              <label class="tab-trigger" for="hero-mode-payload">1. Sample Output</label>
              <input type="radio" name="hero-mode" id="hero-mode-prompt" class="sr-control">
              <label class="tab-trigger" for="hero-mode-prompt">2. Agent Prompt</label>
              <input type="radio" name="hero-mode" id="hero-mode-mcp" class="sr-control">
              <label class="tab-trigger" for="hero-mode-mcp">3. MCP Config</label>
            </div>

            <div class="inspector-pane" data-pane="payload">
              <div class="hero-ep-bar" role="group" aria-label="Switch sample endpoint">
                ${heroEpButtons}
              </div>
              <div class="compare-visual">
                <div class="compare-row">
                  <span class="compare-label">Raw upstream feeds</span>
                  <span class="compare-metric" data-hero-raw-metric>~430 KB (~108,000 tokens)</span>
                  <div class="compare-track" aria-hidden="true"><div class="compare-bar-raw"></div></div>
                </div>
                <div class="compare-row">
                  <span class="compare-label">ExactJSON answer</span>
                  <span class="compare-metric ok" data-hero-exact-metric>2.1 KB · -99.5% tokens</span>
                  <div class="compare-track" aria-hidden="true"><div class="compare-bar-exact"></div></div>
                </div>
              </div>
              <div class="compression-bar">
                <span>Illustrative sample ($0.00) · Live call fetches fresh data</span>
                <a class="inline-link" data-hero-sample-link href="${safeBase}/samples/${escapeHtml(flagship.id)}">Open workbench →</a>
              </div>
              ${payloadWell}
            </div>

            <div class="inspector-pane" data-pane="prompt">
              <div class="compression-bar">
                <span>Works in Cursor, Claude Code, Antigravity, Lovable &amp; Bolt</span>
                <span class="coord ok">1-click copy</span>
              </div>
              ${promptWell}
            </div>

            <div class="inspector-pane" data-pane="mcp">
              <div class="compression-bar">
                <span>Claude Desktop, Cursor &amp; Remote Streamable HTTP</span>
                <span class="coord ok">${CATALOG.length} paid + 2 free tools</span>
              </div>
              ${mcpWell}
            </div>
          </div>
        </div>
      </div>
    </section>

    ${renderPrimarySourceStrip(baseUrl)}

    <section class="portal-band" aria-labelledby="architecture-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Architecture</span>
            <h2 id="architecture-heading" class="section-heading">Built for autonomous reliability, not scraped guesses</h2>
          </div>
          <a class="inline-link" href="${safeBase}/docs">Read full API reference →</a>
        </div>

        ${renderProtocolFlowDiagram(networkLabel)}

        <div class="feature-grid-3 btn-row-sm" aria-label="Why ExactJSON">
          <div class="surface-card">
            <span class="coord">01 · Primary sources</span>
            <h3>Direct from the source</h3>
            <p>Every answer comes straight from live registries and exchanges — EU VIES, FAA, NOAA, OSV, Crossref, Hyperliquid — with exact math computed in code. If a primary source goes offline, we fail closed and charge $0.00.</p>
          </div>
          <div class="surface-card">
            <span class="coord">02 · Token economics</span>
            <h3>Cheaper than raw tokens</h3>
            <p>Feeding 200 KB of raw upstream JSON into an LLM costs $0.02–$0.15 in input tokens and invites math errors. Compressing it to ~2 KB usually pays for the API call itself.</p>
          </div>
          <div class="surface-card">
            <span class="coord">03 · Stateless &amp; private</span>
            <h3>Zero keys, minimal logs</h3>
            <p>Payment is authentication ($0.05 client cap). We never store response payloads, prompts, or raw IPs, scrub sensitive inputs (<code>vat:&lt;CC&gt;</code>, <code>iban:&lt;CC&gt;</code>), and retain only statutory <a href="${safeBase}/privacy">fiscal receipts</a> on settled 200 calls.</p>
          </div>
        </div>
      </div>
    </section>

    <section class="portal-band band-surface" aria-labelledby="packs-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">5 Focused Vertical Packs</span>
            <h2 id="packs-heading" class="section-heading">Sharp tool selection with ≤ 15 MCP tools per pack</h2>
            <p class="section-sub">Mount a single domain pack over Remote Streamable HTTP or local stdio so your agent picks the right tool on the first try.</p>
          </div>
          <a class="inline-link" href="${safeBase}/setup">Configure MCP pack →</a>
        </div>
        <div class="pack-matrix">
          ${packMatrixHtml}
        </div>
      </div>
    </section>

    <section id="endpoints" class="portal-band pack-filter-scope" aria-labelledby="endpoints-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Endpoint Catalog</span>
            <h2 id="endpoints-heading" class="section-heading">Explore all ${CATALOG.length} live endpoints</h2>
          </div>
          <span id="endpoint-count-live" class="coord ok" role="status" aria-live="polite">${POPULAR_ENDPOINT_IDS.length} popular tools (${CATALOG.length} total)</span>
        </div>

        <div class="catalog-card">
          <div class="catalog-toolbar">
            <div class="pack-tabs" role="radiogroup" aria-label="Filter tools by pack">
              ${packTabRadios}
              ${packTabLabels}
            </div>
            <div class="search-cluster">
              <label for="endpoint-search" class="visually-hidden">Search all ${CATALOG.length} tools</label>
              <input type="search" id="endpoint-search" class="search-input" placeholder="Search ${CATALOG.length} tools (vat, npm, airport...)" autocomplete="off">
            </div>
          </div>

          <div tabindex="0" role="region" aria-labelledby="endpoints-heading" class="table-wrap">
            <table>
              <caption class="visually-hidden">Live ExactJSON pay-per-call tools</caption>
              <thead>
                <tr>
                  <th scope="col">Tool</th>
                  <th scope="col">Price</th>
                  <th scope="col">What it checks</th>
                  <th scope="col" class="action-cell">Sample</th>
                </tr>
              </thead>
              <tbody>
                ${renderCompactEndpointRows(CATALOG, baseUrl)}
              </tbody>
            </table>
          </div>
        </div>
      </div>
    </section>

    <section class="portal-band band-surface band-deferred" aria-labelledby="recipes-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Production Recipes · $0 Dry-Run</span>
            <h2 id="recipes-heading" class="section-heading">Copy-paste workflows for CI, Python &amp; B2B pipelines</h2>
            <p class="section-sub">Every script runs in $0 dry-run mode without a wallet key so you can inspect live HTTP 402 terms before enabling settlement.</p>
          </div>
          <a class="inline-link" href="${REPO_URL}/tree/main/examples" target="_blank" rel="noopener noreferrer">Browse examples/ on GitHub ↗</a>
        </div>
        <div class="recipe-grid">
          ${recipesHtml}
        </div>
      </div>
    </section>

    <section id="quickstart" class="portal-band band-deferred" aria-labelledby="quickstart-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Integration Studio</span>
            <h2 id="quickstart-heading" class="section-heading">Connect in under a minute</h2>
          </div>
          <a class="swiss-btn primary" href="${safeBase}/setup">Full Quickstart →</a>
        </div>
        ${renderPackSetupWidget({ baseUrl, idPrefix: "home-gen", defaultPack: "all", networkLabel, network })}
      </div>
    </section>

    <section class="portal-band band-surface band-deferred" aria-labelledby="faq-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Pricing, Privacy &amp; Signing</span>
            <h2 id="faq-heading" class="section-heading">Common questions</h2>
          </div>
          <a class="inline-link" href="${safeBase}/pricing">Estimate monthly cost →</a>
        </div>
        <div class="faq-list">
          ${faqHtml}
        </div>
      </div>
    </section>

    <section id="discovery" class="portal-band band-deferred" aria-labelledby="discovery-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Machine Discovery · Vary: Accept · CORS</span>
            <h2 id="discovery-heading" class="section-heading">Built for browsers, crawlers, and autonomous clients</h2>
          </div>
          <a class="inline-link" href="${safeBase}/openapi.json" target="_blank" rel="noopener noreferrer">OpenAPI 3.1 ↗</a>
        </div>
        <div class="feature-grid-3">
          <div class="surface-card">
            <span class="coord ok">Accept: text/html</span>
            <h3>Interactive web portal</h3>
            <p>Endpoint workbenches, live $0.00 402 quote probes, and copy-paste MCP &amp; SDK configs.</p>
          </div>
          <div class="surface-card">
            <span class="coord">Accept: text/markdown</span>
            <h3>Clean Markdown</h3>
            <p>Serves compact Markdown directly from <code>/</code>, <code>/setup</code>, <code>/samples</code>, <code>/docs</code>, <code>/pricing</code>, <code>/about</code>, <code>/contact</code>, <code>/terms</code>, <code>/privacy</code>, and <code>/attributions</code>.</p>
          </div>
          <div class="surface-card">
            <span class="coord">Accept: application/json</span>
            <h3>JSON catalog in &lt;10ms</h3>
            <p>Default for <code>*/*</code> and agents: endpoint index, pack map, and RFC 9727 <code>Link</code> headers.</p>
          </div>
        </div>
        <div class="discovery-matrix btn-row-sm">
          <a class="disc-cell" href="${safeBase}/mcp" target="_blank" rel="noopener noreferrer"><span class="disc-path">/mcp ↗</span><span class="disc-note">Remote Streamable HTTP MCP (JSON-RPC 2.0)</span></a>
          <a class="disc-cell" href="${safeBase}/.well-known/x402" target="_blank" rel="noopener noreferrer"><span class="disc-path">/.well-known/x402 ↗</span><span class="disc-note">x402 Resource Discovery Manifest</span></a>
          <a class="disc-cell" href="${safeBase}/.well-known/x402.json" target="_blank" rel="noopener noreferrer"><span class="disc-path">/.well-known/x402.json ↗</span><span class="disc-note">x402 JSON Manifest Alias</span></a>
          <a class="disc-cell" href="${safeBase}/.well-known/api-catalog" target="_blank" rel="noopener noreferrer"><span class="disc-path">/.well-known/api-catalog ↗</span><span class="disc-note">RFC 9727 Linkset API Catalog</span></a>
          <a class="disc-cell" href="${safeBase}/.well-known/mcp/server-card.json" target="_blank" rel="noopener noreferrer"><span class="disc-path">/.well-known/mcp/server-card.json ↗</span><span class="disc-note">MCP Server Card &amp; Pack Remotes</span></a>
          <a class="disc-cell" href="${safeBase}/.well-known/agent-card.json" target="_blank" rel="noopener noreferrer"><span class="disc-path">/.well-known/agent-card.json ↗</span><span class="disc-note">A2A Autonomous Agent Card</span></a>
          <a class="disc-cell" href="${safeBase}/openapi.json" target="_blank" rel="noopener noreferrer"><span class="disc-path">/openapi.json ↗</span><span class="disc-note">OpenAPI 3.1 Specification + x-payment-info</span></a>
          <a class="disc-cell" href="${safeBase}/llms.txt" target="_blank" rel="noopener noreferrer"><span class="disc-path">/llms.txt ↗</span><span class="disc-note">LLM Context &amp; Workflow Guide</span></a>
          <a class="disc-cell" href="${safeBase}/health" target="_blank" rel="noopener noreferrer"><span class="disc-path">/health ↗</span><span class="disc-note">Live Uncached Service Health Gate</span></a>
        </div>
      </div>
    </section>

    ${toolPreviewModal}`;

  return renderSwissShell({
    baseUrl,
    title: `${SERVICE_NAME} — Live, deterministic x402 APIs for AI agents`,
    description: `Live facts and exact math, distilled to ~2 KB JSON. ${CATALOG.length} primary-source x402 APIs and MCP packs on Base USDC ($0.005–$0.015/call, $0 on errors).`,
    ogDescription: `${CATALOG.length} primary-source x402 APIs distilled to ~2 KB JSON on Base USDC ($0.005–$0.015/call) + native MCP. Pay only on success.`,
    twitterDescription: `${CATALOG.length} primary-source x402 APIs distilled to ~2 KB JSON ($0.005–$0.015 Base USDC, $0 on errors) + native MCP.`,
    canonicalPath: "/",
    activeNav: "/",
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, true),
    mainHtml,
  });
}
