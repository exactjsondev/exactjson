import {
  CATALOG,
  type EndpointCatalogEntry,
  getActivePacks,
  getPackEndpoints,
  PACKS,
  SERVICE_NAME,
} from "../config/catalog";
import {
  escapeHtml,
  formatHumanNetwork,
  formatNetworkLabel,
  highlightCode,
  highlightJson,
  renderCodeWell,
} from "./escape";
import { HUMAN_ENDPOINT_ONE_LINER, HUMAN_PACK_META } from "./humanCopy";
import type { OperatorImprint } from "./legalPages";
import { extractTopResponseKeys, formatPayloadBytes } from "./portalComponents";
import { renderParamRows } from "./protocolPages";
import { renderBrandJsonLd, renderSwissShell } from "./shell";

// IMPORTANT: Never import @x402/* or @coinbase/x402 in src/ui/* to keep GET / cold starts < 10ms.

function extractSampleAttributions(entry: EndpointCatalogEntry): string[] {
  const example = entry.outputExample as { metadata?: { attributions?: unknown } };
  const raw = example.metadata?.attributions;
  if (!Array.isArray(raw)) return [];
  return raw.filter((item): item is string => typeof item === "string" && item.trim().length > 0);
}

function buildLiveExampleUrl(baseUrl: string, entry: EndpointCatalogEntry): string {
  const qs = new URLSearchParams(entry.exampleQueryParams).toString();
  return qs ? `${baseUrl}${entry.path}?${qs}` : `${baseUrl}${entry.path}`;
}

export function renderParamChips(entry: EndpointCatalogEntry): string {
  const requiredSet = new Set(entry.inputSchema.required ?? []);
  const entries = Object.entries(entry.inputSchema.properties);
  if (entries.length === 0) return "";

  const items = entries
    .map(([name, prop]) => {
      const isReq = requiredSet.has(name);
      const hintParts: string[] = [isReq ? "required" : "optional"];
      if (prop.enum && prop.enum.length > 0 && prop.enum.length <= 4) {
        hintParts.push(prop.enum.join("|"));
      }
      return `<li class="param-chip${isReq ? " is-required" : ""}"><code>${escapeHtml(name)}</code><span class="param-chip-meta">${escapeHtml(hintParts.join(" · "))}</span></li>`;
    })
    .join("");

  return `<ul class="param-chip-list" aria-label="Query parameters">${items}</ul>`;
}

export function renderSamplesIndexHtml(
  baseUrl: string,
  network: string,
  imprint?: OperatorImprint,
): string {
  const safeBase = escapeHtml(baseUrl);
  const humanNet = formatHumanNetwork(network);
  const activePacks = getActivePacks();

  const packTabRadios = [
    `<input type="radio" name="pack-tab" id="pack-tab-all" class="sr-control" checked>`,
    ...activePacks.map(
      (pack) =>
        `<input type="radio" name="pack-tab" id="pack-tab-${escapeHtml(pack.id)}" class="sr-control">`,
    ),
  ].join("\n          ");

  const packTabLabels = [
    `<label class="pack-pill" for="pack-tab-all">All (${CATALOG.length})</label>`,
    ...activePacks.map(
      (pack) =>
        `<label class="pack-pill" for="pack-tab-${escapeHtml(pack.id)}">${escapeHtml(HUMAN_PACK_META[pack.id].label)} (${getPackEndpoints([pack.id]).length})</label>`,
    ),
  ].join("\n          ");

  const packSectionsHtml = activePacks
    .map((pack) => {
      const entries = getPackEndpoints([pack.id]);
      const meta = HUMAN_PACK_META[pack.id];
      const headingId = `samples-pack-${pack.id}-heading`;

      const rowsHtml = entries
        .map((entry) => {
          const oneLiner = HUMAN_ENDPOINT_ONE_LINER[entry.id];
          const searchBlob = `${entry.path} ${entry.summary} ${oneLiner} ${entry.pack} ${meta.label} ${entry.tags.join(" ")}`;
          const keysHtml = extractTopResponseKeys(entry, 5)
            .map((key) => `<code class="sample-key-chip">${escapeHtml(key)}</code>`)
            .join("");

          return `<div class="sample-explorer-row" data-endpoint-row data-pack="${escapeHtml(entry.pack)}" data-search-text="${escapeHtml(searchBlob)}">
            <div class="sample-row-main">
              <div class="sample-row-top">
                <span class="method-pill">GET</span>
                <a class="sample-row-path" href="${safeBase}/samples/${escapeHtml(entry.id)}">${escapeHtml(entry.path)}</a>
                <span class="pack-chip flush" data-pack="${escapeHtml(entry.pack)}"><span class="pack-dot" aria-hidden="true"></span>${escapeHtml(meta.label)}</span>
                <span class="sample-size-badge">${escapeHtml(formatPayloadBytes(entry))}</span>
              </div>
              <div class="sample-row-desc">${escapeHtml(oneLiner)}</div>
              <div class="sample-keys-inline" aria-label="Top response fields">${keysHtml}</div>
            </div>
            <div class="sample-row-cta">
              <span class="price">${escapeHtml(entry.priceFormatted)} USDC</span>
              <a class="preview-btn" href="${safeBase}/samples/${escapeHtml(entry.id)}">Open workbench →</a>
              <a class="sample-json-link" href="${safeBase}/samples/${escapeHtml(entry.id)}.json">Raw JSON</a>
            </div>
          </div>`;
        })
        .join("\n");

      return `<div class="pack-section-group" data-pack-section="${escapeHtml(pack.id)}">
        <div class="section-bar">
          <h2 id="${escapeHtml(headingId)}" class="section-title">${escapeHtml(meta.plainTitle)} (${entries.length})</h2>
          <span class="coord">MCP: <code>${escapeHtml(pack.mcpPath)}</code></span>
        </div>
        <div class="sample-card-list" role="region" aria-labelledby="${escapeHtml(headingId)}">
          ${rowsHtml}
        </div>
      </div>`;
    })
    .join("\n");

  const mainHtml = `
    <section class="portal-band band-hero">
      <div class="portal-container">
        <div class="eyebrow-row">
          <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Illustrative samples · $0.00</span>
          <span class="sig-badge">${CATALOG.length} interactive workbenches · Zero wallet needed</span>
        </div>
        <h1 class="page-title btn-row-xs">Static sample outputs</h1>
        <p class="lead btn-row-xs">
          Inspect real-shaped ~2 KB JSON payloads, response keys, interactive query builders, and live $0.00 HTTP 402 quote probes across all ${CATALOG.length} endpoints before connecting a wallet. Live calls settle ${escapeHtml(humanNet)} USDC only on HTTP 200.
        </p>
        <div class="hero-ctas btn-row-sm">
          <a class="swiss-btn primary" href="${safeBase}/setup">Quickstart →</a>
          <a class="swiss-btn" href="${safeBase}/docs">API Docs</a>
          <span class="hero-inline-links">
            <a href="${safeBase}/pricing">Pricing</a>
          </span>
        </div>
      </div>
    </section>

    <section id="samples-explorer" class="portal-band swiss-section pack-filter-scope no-bottom-border" aria-labelledby="samples-explorer-heading">
      <div class="portal-container">
        <div class="section-head">
          <div class="section-head-copy">
            <span class="section-kicker">Schema &amp; Payload Explorer</span>
            <h2 id="samples-explorer-heading" class="section-heading">Browse all ${CATALOG.length} samples</h2>
          </div>
          <span id="endpoint-count-live" class="coord ok" role="status" aria-live="polite">${CATALOG.length} live tools</span>
        </div>

        <div class="catalog-card">
          <div class="catalog-toolbar">
            <div class="pack-tabs" role="radiogroup" aria-label="Filter samples by pack">
              ${packTabRadios}
              ${packTabLabels}
            </div>
            <div class="search-cluster">
              <label for="endpoint-search" class="visually-hidden">Search all ${CATALOG.length} sample outputs</label>
              <input type="search" id="endpoint-search" class="search-input" placeholder="Search ${CATALOG.length} samples (vat, npm, airport...)" autocomplete="off">
            </div>
          </div>

          ${packSectionsHtml}
        </div>
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: `Static Sample Outputs ($0.00) — ${SERVICE_NAME}`,
    description: `Browse illustrative $0.00 JSON sample outputs for all ${CATALOG.length} ${SERVICE_NAME} endpoints before connecting a Base USDC wallet or MCP client.`,
    canonicalPath: "/samples",
    activeNav: "/samples",
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, false),
    mainHtml,
  });
}

export function renderSampleDetailHtml(
  entry: EndpointCatalogEntry,
  baseUrl: string,
  network: string,
  imprint?: OperatorImprint,
): string {
  const safeBase = escapeHtml(baseUrl);
  const networkLabel = formatNetworkLabel(network);
  const packMeta = HUMAN_PACK_META[entry.pack];
  const packDisclaimer = PACKS[entry.pack].disclaimer;
  const liveExampleUrl = buildLiveExampleUrl(baseUrl, entry);
  const defaultQuery = new URLSearchParams(entry.exampleQueryParams).toString();
  const sampleJson = JSON.stringify(entry.outputExample, null, 2);
  const payloadSize = formatPayloadBytes(entry);
  const attributions = extractSampleAttributions(entry);
  const zeroKeyCmd = `npx agentcash@latest fetch "${liveExampleUrl}"`;

  const rawDesc = `Sample ($0.00) for ${entry.path} (${entry.priceFormatted} live): ${HUMAN_ENDPOINT_ONE_LINER[entry.id]}`;
  const description = rawDesc.length <= 155 ? rawDesc : `${rawDesc.slice(0, 152).trimEnd()}...`;

  const requiredSet = new Set(entry.inputSchema.required ?? []);
  const builderFieldsHtml = Object.entries(entry.inputSchema.properties)
    .map(([name, prop]) => {
      const isReq = requiredSet.has(name);
      const defaultVal = entry.exampleQueryParams[name] ?? "";
      const inputId = `wb-param-${name}`;
      const controlHtml =
        prop.enum && prop.enum.length > 0
          ? `<select id="${escapeHtml(inputId)}" class="param-select" data-wb-param="${escapeHtml(name)}" data-wb-default="${escapeHtml(defaultVal)}">
              ${!isReq ? `<option value=""${defaultVal === "" ? " selected" : ""}>(default / omitted)</option>` : ""}
              ${prop.enum
                .map(
                  (opt) =>
                    `<option value="${escapeHtml(opt)}"${opt === defaultVal ? " selected" : ""}>${escapeHtml(opt)}</option>`,
                )
                .join("")}
            </select>`
          : `<input type="text" id="${escapeHtml(inputId)}" class="param-input" data-wb-param="${escapeHtml(name)}" data-wb-default="${escapeHtml(defaultVal)}" value="${escapeHtml(defaultVal)}" placeholder="${escapeHtml(prop.example ?? "")}" autocomplete="off" spellcheck="false">`;

      return `<div class="param-field">
        <div class="param-field-head">
          <label for="${escapeHtml(inputId)}" class="param-field-name">${escapeHtml(name)}</label>
          <span class="${isReq ? "param-req-badge" : "param-opt-badge"}">${isReq ? "REQUIRED" : "OPTIONAL"}</span>
        </div>
        ${controlHtml}
        <span class="param-help">${escapeHtml(prop.description)}</span>
      </div>`;
    })
    .join("\n");

  const workbenchSpecJson = JSON.stringify({
    id: entry.id,
    pack: entry.pack,
    path: entry.path,
    baseUrl,
    network,
    priceFormatted: entry.priceFormatted,
    exampleQueryParams: entry.exampleQueryParams,
  }).replace(/</g, "\\u003c");

  const attributionsSection =
    attributions.length > 0
      ? `<div class="surface-card" aria-labelledby="sample-attributions-heading">
          <div class="eyebrow-row">
            <span class="coord">metadata.attributions</span>
            <a class="inline-link" href="${safeBase}/attributions">All Data Sources →</a>
          </div>
          <h2 id="sample-attributions-heading">Primary source notices</h2>
          <ul class="clean-list">
            ${attributions.map((notice) => `<li>${escapeHtml(notice)}</li>`).join("\n            ")}
          </ul>
        </div>`
      : "";

  const mainHtml = `
    <script type="application/json" id="workbench-spec">${workbenchSpecJson}</script>
    <section class="portal-band band-hero band-compact">
      <div class="portal-container">
        <nav class="breadcrumb" aria-label="Breadcrumb">
          <a href="${safeBase}/samples">Samples</a>
          <span aria-hidden="true">/</span>
          <span>${escapeHtml(packMeta.label)} Pack</span>
          <span aria-hidden="true">/</span>
          <code>${escapeHtml(entry.path)}</code>
        </nav>

        <div class="eyebrow-row">
          <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Illustrative sample ($0.00)</span>
          <span class="sig-badge">${escapeHtml(entry.priceFormatted)} USDC live · ${escapeHtml(networkLabel)}</span>
          <span class="sig-badge">${escapeHtml(payloadSize)} JSON</span>
        </div>

        <h1 class="page-title btn-row-xs"><code>GET ${escapeHtml(entry.path)}</code></h1>
        <p class="lead btn-row-xs">${escapeHtml(HUMAN_ENDPOINT_ONE_LINER[entry.id])}</p>

        <div class="callout-box ok btn-row-sm">
          <strong>Static illustrative response ($0.00).</strong> Schema and field structure match the live <code>GET ${escapeHtml(entry.path)}</code> route; edit parameters below or run a free live HTTP 402 quote probe to verify real edge pricing.
        </div>

        <div class="btn-row btn-row-sm">
          <a class="swiss-btn primary" href="${safeBase}/setup?pack=${escapeHtml(entry.pack)}">Connect ${escapeHtml(packMeta.label)} pack →</a>
          <a class="swiss-btn" href="${safeBase}/samples">← All ${CATALOG.length} samples</a>
          <a class="swiss-btn" href="${safeBase}/samples/${escapeHtml(entry.id)}.json">Raw JSON</a>
        </div>
      </div>
    </section>

    <section class="portal-band" aria-label="Interactive endpoint workbench">
      <div class="portal-container">
        <div class="workbench-grid" data-workbench>
          <div class="workbench-left">
            <div class="param-builder-card" data-param-builder>
              <div class="param-builder-head">
                <h2>Query parameter builder</h2>
                <button type="button" class="param-reset-btn" data-wb-reset>Reset defaults</button>
              </div>
              <div class="param-form-grid">
                ${builderFieldsHtml}
              </div>
            </div>

            <div class="catalog-card" aria-labelledby="sample-params-heading">
              <div class="section-bar">
                <h2 id="sample-params-heading" class="section-title">Input schema (${Object.keys(entry.inputSchema.properties).length})</h2>
                <span class="coord">${escapeHtml(entry.pack)} · MCP: exactjson_${escapeHtml(entry.id)}</span>
              </div>
              <div tabindex="0" role="region" aria-labelledby="sample-params-heading" class="table-wrap">
                <table class="param-table">
                  <caption class="visually-hidden">Query parameters for ${escapeHtml(entry.path)}</caption>
                  <thead>
                    <tr>
                      <th scope="col">Parameter</th>
                      <th scope="col">Requirement</th>
                      <th scope="col">Constraints &amp; Description</th>
                    </tr>
                  </thead>
                  <tbody>
                    ${renderParamRows(entry)}
                  </tbody>
                </table>
              </div>
            </div>

            ${attributionsSection}
          </div>

          <div class="workbench-right">
            <div class="workbench-sticky">
              <div class="console-card" data-wb-console>
                <div class="console-head">
                  <div class="console-head-top">
                    <span class="coord ok">Live Request Builder</span>
                    <span class="price">${escapeHtml(entry.priceFormatted)} USDC on HTTP 200</span>
                  </div>
                  <code class="console-ep-label" data-wb-url-preview>${escapeHtml(liveExampleUrl)}</code>
                </div>

                <div class="lang-tabs" role="group" aria-label="Code language">
                  <button type="button" class="lang-tab" data-wb-lang="agentcash" aria-pressed="true">AgentCash</button>
                  <button type="button" class="lang-tab" data-wb-lang="curl" aria-pressed="false">curl</button>
                  <button type="button" class="lang-tab" data-wb-lang="url" aria-pressed="false">Live URL</button>
                  <button type="button" class="lang-tab" data-wb-lang="ts" aria-pressed="false">TypeScript</button>
                  <button type="button" class="lang-tab" data-wb-lang="py" aria-pressed="false">Python</button>
                </div>

                ${renderCodeWell({
                  id: "sample-zerokey-cmd",
                  label: "bash · zero-key live call (AgentCash)",
                  copyLabel: `Copy live request snippet for ${entry.path}`,
                  codeHtml: highlightCode(zeroKeyCmd, "bash"),
                  receiptLeft: "$0 ETH gas · Client-side spend cap",
                  receiptRight: `MCP: ${packMeta.mcpRemotePath}`,
                  labelDataAttr: "data-wb-code-label",
                  wrap: true,
                })}

                <div class="probe-card in-console" data-probe-402 data-probe-path="${escapeHtml(entry.path)}${defaultQuery ? `?${escapeHtml(defaultQuery)}` : ""}">
                  <div class="probe-head">
                    <div class="probe-head-copy">
                      <strong>Probe Live HTTP 402 Quote</strong>
                      <span>Fetches real edge headers &amp; PAYMENT-REQUIRED · $0.00</span>
                    </div>
                    <button type="button" class="probe-btn" data-probe-trigger>Probe 402 ($0.00)</button>
                  </div>
                  <div class="probe-output" data-probe-output hidden>
                    <div class="probe-meta-row" data-probe-meta></div>
                    <pre class="probe-pre" tabindex="0"><code data-probe-json></code></pre>
                  </div>
                </div>
              </div>

              <div aria-labelledby="sample-payload-heading">
                <h2 id="sample-payload-heading" class="visually-hidden">Illustrative JSON output</h2>
                ${renderCodeWell({
                  id: "sample-detail-json",
                  label: `Illustrative sample ($0.00) · ${payloadSize} · GET ${entry.path}`,
                  copyLabel: `Copy illustrative JSON sample for ${entry.path}`,
                  codeHtml: highlightJson(sampleJson),
                  receiptLeft: "Static schema preview ($0.00)",
                  receiptRight: `${entry.priceFormatted} USDC on live HTTP 200`,
                })}
              </div>
            </div>
          </div>
        </div>
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: `${entry.path} Sample — ${SERVICE_NAME}`,
    description,
    canonicalPath: `/samples/${entry.id}`,
    activeNav: "/samples",
    footerDisclaimer: packDisclaimer,
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, false),
    mainHtml,
  });
}

export function buildSamplesIndexMarkdown(baseUrl: string): string {
  const lines = [
    `# ${SERVICE_NAME} Static Sample Outputs ($0.00)`,
    "",
    `Static illustrative JSON responses for all ${CATALOG.length} paid endpoints. Append \`.json\` to any sample URL (or send \`Accept: application/json\`) for machine-readable JSON.`,
    "",
    "| Endpoint | Pack | Live Price | Sample Page | Raw JSON |",
    "| --- | --- | --- | --- | --- |",
    ...CATALOG.map(
      (entry) =>
        `| \`GET ${entry.path}\` | ${entry.pack} | ${entry.priceFormatted} | ${baseUrl}/samples/${entry.id} | ${baseUrl}/samples/${entry.id}.json |`,
    ),
    "",
    `Quickstart: ${baseUrl}/setup · API Docs: ${baseUrl}/docs · OpenAPI 3.1: ${baseUrl}/openapi.json`,
    "",
  ];
  return lines.join("\n");
}

export function buildSampleDetailMarkdown(entry: EndpointCatalogEntry, baseUrl: string): string {
  const liveExampleUrl = buildLiveExampleUrl(baseUrl, entry);
  const requiredSet = new Set(entry.inputSchema.required ?? []);
  const paramLines = Object.entries(entry.inputSchema.properties).map(([name, prop]) => {
    const req = requiredSet.has(name) ? "required" : "optional";
    return `- \`${name}\` (${req}): ${prop.description}`;
  });
  const attributions = extractSampleAttributions(entry);

  const lines = [
    `# Static Sample — GET ${entry.path} ($0.00)`,
    "",
    `> Illustrative static sample response ($0.00). Live calls settle **${entry.priceFormatted} Base USDC** on HTTP \`200\` only; errors always settle \`$0.00\`.`,
    "",
    `- **Summary:** ${HUMAN_ENDPOINT_ONE_LINER[entry.id]}`,
    `- **Pack:** \`${entry.pack}\` (MCP tool: \`exactjson_${entry.id}\`)`,
    `- **Live x402 URL:** \`${liveExampleUrl}\``,
    `- **Raw Sample JSON:** ${baseUrl}/samples/${entry.id}.json`,
    `- **Zero-Key CLI:** \`npx agentcash@latest fetch "${liveExampleUrl}"\``,
    "",
    "## Query Parameters",
    ...paramLines,
    "",
    "## Illustrative Sample JSON",
    "```json",
    JSON.stringify(entry.outputExample, null, 2),
    "```",
    "",
    ...(attributions.length > 0
      ? ["## Source Attributions", ...attributions.map((n) => `- ${n}`), ""]
      : []),
    `All samples: ${baseUrl}/samples · Quickstart: ${baseUrl}/setup · Terms: ${baseUrl}/terms`,
    "",
  ];
  return lines.join("\n");
}
