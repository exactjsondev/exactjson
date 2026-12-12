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
      const hintParts: string[] = [];
      if (isReq) {
        hintParts.push("required");
      } else {
        hintParts.push("optional");
      }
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
          return `<tr data-endpoint-row data-pack="${escapeHtml(entry.pack)}" data-search-text="${escapeHtml(searchBlob)}">
            <th scope="row" class="ep-cell"><a href="${safeBase}/samples/${escapeHtml(entry.id)}"><code>GET ${escapeHtml(entry.path)}</code></a></th>
            <td class="price">${escapeHtml(entry.priceFormatted)} USDC</td>
            <td>${escapeHtml(oneLiner)}</td>
            <td class="action-cell">
              <div class="sample-row-actions">
                <a class="preview-btn" href="${safeBase}/samples/${escapeHtml(entry.id)}">View sample →</a>
                <a class="sample-json-link" href="${safeBase}/samples/${escapeHtml(entry.id)}.json">Raw JSON</a>
              </div>
            </td>
          </tr>`;
        })
        .join("\n");

      return `<div class="pack-section-group" data-pack-section="${escapeHtml(pack.id)}">
        <div class="subgroup-bar">
          <h2 id="${escapeHtml(headingId)}">${escapeHtml(meta.plainTitle)} (${entries.length})</h2>
          <p>MCP: <code>${escapeHtml(pack.mcpPath)}</code></p>
        </div>
        <div tabindex="0" role="region" aria-labelledby="${escapeHtml(headingId)}" class="table-wrap">
          <table>
            <caption class="visually-hidden">${escapeHtml(meta.plainTitle)} static sample outputs</caption>
            <thead>
              <tr>
                <th scope="col">Endpoint</th>
                <th scope="col">Live price</th>
                <th scope="col">What it checks</th>
                <th scope="col" class="action-cell">Sample ($0.00)</th>
              </tr>
            </thead>
            <tbody>
              ${rowsHtml}
            </tbody>
          </table>
        </div>
      </div>`;
    })
    .join("\n");

  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Illustrative samples · $0.00</span>
        <span class="sig-badge">${CATALOG.length} endpoints · Zero wallet needed</span>
      </div>
      <h1 class="page-title">Static sample outputs</h1>
      <p class="lead">
        Inspect real-shaped ~2 KB JSON payloads, query parameters, and upstream attributions across all ${CATALOG.length} endpoints before connecting a wallet. Live calls settle ${escapeHtml(humanNet)} USDC only on HTTP 200.
      </p>
      <div class="btn-row">
        <a class="swiss-btn primary" href="${safeBase}/setup">Quickstart →</a>
        <a class="swiss-btn" href="${safeBase}/docs">API Docs</a>
        <a class="swiss-btn" href="${safeBase}/pricing">Pricing</a>
      </div>
    </section>

    <section id="samples-explorer" class="swiss-section pack-filter-scope no-bottom-border" aria-labelledby="samples-explorer-heading">
      <div class="section-bar">
        <h2 id="samples-explorer-heading" class="section-title">Browse all ${CATALOG.length} samples</h2>
        <span id="endpoint-count-live" class="coord ok" role="status" aria-live="polite">${CATALOG.length} live tools</span>
      </div>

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
  const sampleJson = JSON.stringify(entry.outputExample, null, 2);
  const attributions = extractSampleAttributions(entry);
  const zeroKeyCmd = `npx agentcash@latest fetch "${liveExampleUrl}"`;

  const rawDesc = `Sample ($0.00) for ${entry.path} (${entry.priceFormatted} live): ${HUMAN_ENDPOINT_ONE_LINER[entry.id]}`;
  const description = rawDesc.length <= 155 ? rawDesc : `${rawDesc.slice(0, 152).trimEnd()}...`;

  const attributionsSection =
    attributions.length > 0
      ? `<section class="spec-cell no-bottom-border" aria-labelledby="sample-attributions-heading">
          <div class="eyebrow-row">
            <span class="coord">metadata.attributions</span>
            <a class="coord ok" href="${safeBase}/attributions">All Data Sources →</a>
          </div>
          <h2 id="sample-attributions-heading">Primary source notices</h2>
          <ul class="clean-list">
            ${attributions.map((notice) => `<li>${escapeHtml(notice)}</li>`).join("\n            ")}
          </ul>
        </section>`
      : "";

  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Illustrative sample ($0.00)</span>
        <span class="sig-badge">${escapeHtml(entry.priceFormatted)} USDC live · ${escapeHtml(networkLabel)}</span>
        <span class="sig-badge">${escapeHtml(packMeta.label)} Pack</span>
      </div>
      <h1 class="page-title"><code>GET ${escapeHtml(entry.path)}</code></h1>
      <p class="lead">${escapeHtml(HUMAN_ENDPOINT_ONE_LINER[entry.id])}</p>
      <div class="callout-box ok">
        <strong>Static illustrative response ($0.00).</strong> Schema and field structure match the live <code>GET ${escapeHtml(entry.path)}</code> route; values and timestamps below are static examples. Call the live x402 route for fresh primary-source data.
      </div>
      <div class="btn-row btn-row-xs">
        <a class="swiss-btn primary" href="${safeBase}/setup">Connect ${escapeHtml(packMeta.label)} pack →</a>
        <a class="swiss-btn" href="${safeBase}/samples">← All ${CATALOG.length} samples</a>
        <a class="swiss-btn" href="${safeBase}/samples/${escapeHtml(entry.id)}.json">Raw JSON</a>
      </div>
    </section>

    <section class="swiss-section" aria-labelledby="sample-payload-heading">
      <div class="section-bar">
        <h2 id="sample-payload-heading" class="section-title">Illustrative JSON output</h2>
        <span class="coord ok">Static schema preview · $0.00</span>
      </div>
      <div class="spec-cell surface">
        ${renderCodeWell({
          id: "sample-detail-json",
          label: `Illustrative sample ($0.00) · GET ${entry.path}`,
          copyLabel: `Copy illustrative JSON sample for ${entry.path}`,
          codeHtml: highlightJson(sampleJson),
          receiptLeft: "Static schema preview ($0.00)",
          receiptRight: `${entry.priceFormatted} USDC on live HTTP 200`,
        })}
      </div>
    </section>

    <section class="swiss-section grid-2" aria-labelledby="sample-live-heading">
      <div class="spec-cell surface">
        <span class="coord">Live x402 endpoint</span>
        <h2 id="sample-live-heading">Copy live request URL</h2>
        <p>Unpaid probes return HTTP <code>402</code> with exact Base USDC terms ($0.00 charged). Signed HTTP <code>200</code> calls settle <strong>${escapeHtml(entry.priceFormatted)} USDC</strong>.</p>
        ${renderCodeWell({
          id: "sample-live-url",
          label: `GET ${entry.path} · Live x402 URL`,
          copyLabel: `Copy live x402 URL for ${entry.path}`,
          codeHtml: escapeHtml(liveExampleUrl),
          receiptLeft: "Pay only on HTTP 200",
          receiptRight: "400 / 404 / 502 = $0.00",
          wrap: true,
        })}
        ${renderParamChips(entry)}
      </div>
      <div class="spec-cell surface">
        <span class="coord ok">Zero exported private keys</span>
        <h2>Run with AgentCash or MCP</h2>
        <p>Test the live route directly from your terminal with zero exported private keys, or wire <code>exactjson_${escapeHtml(entry.id)}</code> via <a href="${safeBase}/setup">Quickstart</a>.</p>
        ${renderCodeWell({
          id: "sample-zerokey-cmd",
          label: "bash · zero-key live call",
          copyLabel: `Copy AgentCash fetch command for ${entry.path}`,
          codeHtml: highlightCode(zeroKeyCmd, "bash"),
          receiptLeft: "$0 ETH gas · Client-side spend cap",
          receiptRight: `MCP: ${packMeta.mcpRemotePath}`,
          wrap: true,
        })}
      </div>
    </section>

    <section class="swiss-section" aria-labelledby="sample-params-heading">
      <div class="section-bar">
        <h2 id="sample-params-heading" class="section-title">Query parameters (${Object.keys(entry.inputSchema.properties).length})</h2>
        <span class="coord">INPUT SCHEMA · ${escapeHtml(entry.pack)}</span>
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
    </section>

    ${attributionsSection}`;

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
