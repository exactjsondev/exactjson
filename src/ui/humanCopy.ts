import {
  CATALOG,
  type EndpointId,
  getActivePacks,
  getPackEndpoints,
  type PackId,
} from "../config/catalog";
import { escapeHtml, highlightCode, highlightJson, renderCodeWell } from "./escape";

// IMPORTANT: Never import @x402/* or @coinbase/x402 in src/ui/* to keep GET / cold starts < 10ms.

export type SetupPackChoice = "all" | PackId;

export const POPULAR_ENDPOINT_IDS: readonly EndpointId[] = [
  "oss_package_audit",
  "perps_snapshot",
  "aviation_airport_delays",
  "commerce_vat_verify",
  "science_citation_verify",
];

export const POPULAR_ENDPOINT_SET: ReadonlySet<EndpointId> = new Set(POPULAR_ENDPOINT_IDS);

export const WALLET_LINKS = {
  rabby: "https://rabby.io/",
  metamask: "https://metamask.io/",
  baseDocs: "https://docs.base.org/",
  x402: "https://x402.org",
  nodejs: "https://nodejs.org/",
  walletMcpDocs: "https://docs.cdp.coinbase.com/ai-agents/coinbase-for-agents/wallet-mcp",
  walletMcpEndpoint: "https://wallet-mcp.coinbase.com",
  agentCash: "https://agentcash.dev",
  baseUsdcContract: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
} as const;

export interface HumanPackMeta {
  id: SetupPackChoice;
  label: string;
  plainTitle: string;
  plainSummary: string;
  highlights: readonly string[];
  exampleQuestion: string;
  exampleAnswer: string;
  examplePrice: string;
  samplePathWithQuery: string;
  mcpRemotePath: string;
  stdioArgs: readonly string[];
}

export function renderPackIcon(pack: PackId): string {
  switch (pack) {
    case "markets":
      return `<svg class="pack-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M3 17l5-5 4 3 6-7 3 2"/><path d="M18 8h3v3"/><path d="M3 21h18"/></svg>`;
    case "security":
      return `<svg class="pack-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.8-3 8.6-7 10-4-1.4-7-5.2-7-10V6l7-3z"/><path d="M9.5 12l1.8 1.8 3.7-3.8"/></svg>`;
    case "world":
      return `<svg class="pack-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="12" cy="12" r="9"/><path d="M3.6 9h16.8M3.6 15h16.8"/><path d="M12 3a13.5 13.5 0 0 1 0 18M12 3a13.5 13.5 0 0 0 0 18"/></svg>`;
    case "commerce":
      return `<svg class="pack-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M6 3h12v18l-3-2-3 2-3-2-3 2V3z"/><path d="M9.5 8h5M9.5 12h5M9.5 16h3"/></svg>`;
    case "research":
      return `<svg class="pack-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M9 3h6"/><path d="M10 3v5.2L5.5 16.5A3 3 0 0 0 8.1 21h7.8a3 3 0 0 0 2.6-4.5L14 8.2V3"/><path d="M8 15h8"/></svg>`;
  }
}

export const HUMAN_PACK_META: Readonly<Record<SetupPackChoice, HumanPackMeta>> = {
  all: {
    id: "all",
    label: "All packs",
    plainTitle: `All ${CATALOG.length} live tools`,
    plainSummary:
      "Every market, security, physical-world, business, and research check in one setup.",
    highlights: ["5 Packs", "Base USDC", "MCP + HTTP"],
    exampleQuestion: "Check an npm package, Hyperliquid book depth, an EU VAT ID, or a paper DOI.",
    exampleAnswer: "Clean ~2 KB JSON from official live sources.",
    examplePrice: "$0.005–$0.015",
    samplePathWithQuery: "/v1/oss/package-audit?package=lodash&ecosystem=npm",
    mcpRemotePath: "/mcp/all",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "all"],
  },
  markets: {
    id: "markets",
    label: "Markets",
    plainTitle: "Perpetuals & U.S. Macro",
    plainSummary:
      "Inspect Hyperliquid L2 orderbook depth, funding APR, multi-tier slippage ladders, and U.S. Treasury + NY Fed USD liquidity.",
    highlights: ["L2 Orderbooks", "Funding Screener", "Slippage Ladders", "U.S. Macro Liquidity"],
    exampleQuestion: "What is live BTC perp funding and $50k L2 slippage right now?",
    exampleAnswer:
      "Mark/oracle basis, funding APR, depth imbalance, and tier-by-tier VWAP slippage.",
    examplePrice: "$0.005–$0.01",
    samplePathWithQuery: "/v1/perps/snapshot?coin=BTC",
    mcpRemotePath: "/mcp/markets",
    stdioArgs: ["-y", "exactjson-mcp"],
  },
  security: {
    id: "security",
    label: "Security",
    plainTitle: "Code, Domain & MLOps Safety",
    plainSummary:
      "Vet npm, PyPI, and Rust packages, audit domain trust and DNS/TLS posture, triage CISA KEV CVEs, check runtime EOL, and inspect AI models.",
    highlights: ["OSS Packages", "CVE Triage", "Domain & TLS Trust", "Runtime & AI Models"],
    exampleQuestion: "Is this npm or Python package safe to install?",
    exampleAnswer: "Known vulnerabilities, package age, install-hook flags, and OpenSSF score.",
    examplePrice: "$0.01",
    samplePathWithQuery: "/v1/oss/package-audit?package=lodash&ecosystem=npm",
    mcpRemotePath: "/mcp/security",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "security"],
  },
  world: {
    id: "world",
    label: "World",
    plainTitle: "Transport, Energy & Hazards",
    plainSummary:
      "Live airport delays, maritime port sea/wind telemetry, seismic and travel briefs, NOAA space weather, solar windows, and 27 European grid renewable signals.",
    highlights: ["Airports & Ports", "Seismic & Travel", "Space & Solar", "European Grids"],
    exampleQuestion: "Are flights delayed at JFK right now?",
    exampleAnswer: "Decoded airport weather, flight category, and active FAA ground stops.",
    examplePrice: "$0.01",
    samplePathWithQuery: "/v1/aviation/airport-delays?airport=JFK",
    mcpRemotePath: "/mcp/world",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "world"],
  },
  commerce: {
    id: "commerce",
    label: "Commerce",
    plainTitle: "Entities, VAT & Regulation",
    plainSummary:
      "Look up EU VAT IDs, IBAN/BIC consistency, GLEIF + SEC corporate registries, World Bank sovereign risk, Federal Register dockets, and U.S. recalls.",
    highlights: ["EU VAT & IBAN", "Entity KYB", "Country Risk", "Rules & Recalls"],
    exampleQuestion: "Is this EU VAT number registered in VIES?",
    exampleAnswer: "Live EU VIES registration lookup plus IBAN and country-mismatch flags.",
    examplePrice: "$0.01",
    samplePathWithQuery: "/v1/commerce/vat-verify?vat=IE6388047V",
    mcpRemotePath: "/mcp/commerce",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "commerce"],
  },
  research: {
    id: "research",
    label: "Research",
    plainTitle: "Papers, Chemicals & Trials",
    plainSummary:
      "Verify DOIs and catch retractions, pull PubChem + ECHA GHS hazard metadata, and track Phase 2/3 ClinicalTrials.gov milestones.",
    highlights: ["DOI & Retractions", "PubChem + ECHA GHS", "Clinical Trials", "NIH RxNorm"],
    exampleQuestion: "Was this paper retracted or mis-cited?",
    exampleAnswer: "Live Crossref/DataCite verification plus Retraction Watch flags.",
    examplePrice: "$0.005",
    samplePathWithQuery: "/v1/science/citation-verify?doi=10.1038/s41586-021-03819-2",
    mcpRemotePath: "/mcp/research",
    stdioArgs: ["-y", "exactjson-mcp", "--pack", "research"],
  },
};

export const HUMAN_ENDPOINT_ONE_LINER: Readonly<Record<EndpointId, string>> = {
  perps_snapshot: "Live snapshot of Hyperliquid funding, spread, and orderbook depth.",
  perps_screener: "Scan 180+ Hyperliquid perpetual markets for extreme funding or volume.",
  execution_quote_check: "Measure Hyperliquid L2 perp price impact across custom USD size tiers.",
  macro_liquidity: "Track live U.S. Treasury cash, NY Fed reverse repo, and net USD liquidity.",
  oss_package_audit:
    "Check an npm, PyPI, or Rust package for vulnerabilities, hooks, or typosquats.",
  net_domain_trust:
    "Check malware sinkholes, DNSSEC, SPF/DMARC, CAA/HTTP3/DANE TLS, and domain age.",
  sec_cve_triage: "See if a CVE is in CISA KEV, its EPSS score, and which version fixes it.",
  oss_runtime_eol: "Check if a Node, Python, Postgres, or OS version is past end-of-life.",
  ai_model_audit: "Inspect Hugging Face model licenses, safetensors/GGUF format, and VRAM sizing.",
  aviation_airport_delays:
    "Check live airport METAR/TAF weather, flight category, and FAA ground stops.",
  maritime_port_conditions:
    "Check harbor wave height, swell, wind gusts, and U.S. NOAA tide/buoy data.",
  space_weather_gnss:
    "Check NOAA SWPC solar storms, Kp forecast, GNSS disturbance, and F10.7 flux.",
  geo_hazard_brief:
    "Get active earthquakes, GDACS alerts, weather, and site hazards for coordinates.",
  travel_destination_brief:
    "Get official GOV.UK FCDO travel advisories and active regional GDACS alerts.",
  solar_site_window: "Check NASA POWER solar irradiance and 7-day low-wind weather windows.",
  energy_grid_carbon:
    "Check 27-country European grid renewable share and optimal upcoming compute window.",
  commerce_vat_verify:
    "Check EU VIES VAT registration and validate IBAN, BIC, and LEI consistency.",
  entity_company_verify: "Verify a company's GLEIF LEI status, ownership tree, and SEC filings.",
  consumer_safety_recall:
    "Search official U.S. CPSC and openFDA consumer, food, drug, and device recalls.",
  gov_regulatory_pulse:
    "Track live U.S. Federal Register rules, comment deadlines, and effective dates.",
  macro_country_risk: "Score sovereign macro resilience and World Bank governance indicators.",
  science_citation_verify:
    "Verify a paper DOI or arXiv link and catch hallucinations or retractions.",
  chem_hazard_profile: "Look up NIH PubChem properties and ECHA GHS hazard classifications.",
  bio_drug_trial_brief:
    "Track active Phase 2/3 ClinicalTrials.gov milestones and NIH RxNorm records.",
};

export interface HumanFaqItem {
  id: string;
  question: string;
  answer: string;
}

export const HUMAN_FAQ: readonly HumanFaqItem[] = [
  {
    id: "faq-web-search",
    question: "Why not just use web search or call upstream APIs directly?",
    answer:
      "Web search scrapes bulky pages and misses live registries like EU VIES, FAA ground stops, Retraction Watch, and L2 orderbooks. Calling upstream APIs directly means managing dozens of formats and burning context tokens on 200 KB responses. ExactJSON gives your agent the computed answer in one ~2 KB call.",
  },
  {
    id: "faq-pricing-roi",
    question: "How does pricing compare to raw LLM tokens?",
    answer:
      "Every endpoint is $0.005–$0.015 ($5–$15 per 1,000 calls) — typically cheaper than the input tokens an LLM spends parsing 200 KB of raw upstream JSON, with primary-source math already computed.",
  },
  {
    id: "faq-errors-free",
    question: "What happens if a lookup fails or a primary source is down?",
    answer:
      "You pay $0.00. Payment settles only on HTTP 200. Invalid parameters (400), missing targets (404), upstream outages (502), and pauses (503) never charge — and primary checks fail closed instead of guessing.",
  },
  {
    id: "faq-keys-limits",
    question: "How do signing keys, gas fees, and spend limits work?",
    answer:
      "Payments sign locally on your machine via gasless Base USDC (EIP-3009), so no ETH is required for gas and ExactJSON never sees your key. Use a dedicated low-balance address with MAX_PAYMENT_USD set to $0.05, or connect via Coinbase Wallet MCP or AgentCash if you prefer zero exported private keys.",
  },
  {
    id: "faq-privacy-retention",
    question: "What request data or logs does ExactJSON retain?",
    answer:
      "ExactJSON is stateless across /v1/* and /mcp* and never stores response payloads, LLM prompts, cookies, or raw IP addresses. Unpaid 402 and rejected 400 calls log no raw query strings and auto-delete after 7–30 days, while sensitive inputs (EU VAT, IBAN, U.S. street addresses, exact coordinates, and free-text queries) are scrubbed before logging. Only settled HTTP 200 calls retain minimal statutory fiscal metadata (endpoint, scrubbed non-PII target, price, public Base payer address, tx hash, and coarse ISO-2 country) under Dutch bookkeeping law — see exactjson.com/privacy.",
  },
];

const X402_FETCH_PKG = ["@x402", "fetch"].join("/");
const X402_EVM_PKG = ["@x402", "evm/exact/client"].join("/");

export function buildVibePrompt(baseUrl: string, pack: SetupPackChoice): string {
  const meta = HUMAN_PACK_META[pack];
  const scopeNote =
    pack === "all"
      ? `all 5 ExactJSON packs (${baseUrl}/mcp/all or any /v1/* endpoint)`
      : `the ExactJSON ${meta.label} pack (${meta.plainTitle} — ${baseUrl}${meta.mcpRemotePath})`;

  return `Read ${baseUrl}/llms.txt and connect my app to ${scopeNote}.

Requirements:
1. Use ${X402_FETCH_PKG} with ${X402_EVM_PKG} in TypeScript, x402[httpx,evm] (x402HttpxClient) in Python, or exactjson-mcp if wiring an MCP client.
2. Read BUYER_PRIVATE_KEY from environment variables (.env only, add .env to .gitignore, never hardcode keys).
3. Enforce a hard spend limit of maxAmountPerPayment: "$0.05" (or max_amount_per_payment: "$0.05" in Python).
4. Handle non-200 responses cleanly (400/404/502/503 cost $0.00 — never treat 502 as safe).
5. Start by testing ${baseUrl}${meta.samplePathWithQuery} and show me the parsed JSON result.`;
}

export function buildMcpConfigSnippet(_baseUrl: string, pack: SetupPackChoice): string {
  const meta = HUMAN_PACK_META[pack];
  const serverKey = pack === "all" ? "exactjson" : `exactjson-${pack}`;
  return JSON.stringify(
    {
      mcpServers: {
        [serverKey]: {
          command: "npx",
          args: [...meta.stdioArgs],
          env: {
            BUYER_PRIVATE_KEY: "0xYOUR_BASE_WALLET_PRIVATE_KEY",
            MAX_PAYMENT_USD: "$0.05",
          },
        },
      },
    },
    null,
    2,
  );
}

export function buildSdkSnippet(
  baseUrl: string,
  pack: SetupPackChoice,
  network = "eip155:8453",
): string {
  const meta = HUMAN_PACK_META[pack];
  return `import { wrapFetchWithPayment, x402Client } from "${X402_FETCH_PKG}";
import { registerExactEvmScheme } from "${X402_EVM_PKG}";
import { privateKeyToAccount } from "viem/accounts";

const key = process.env.BUYER_PRIVATE_KEY as \`0x\${string}\`;
const client = new x402Client()
  .setSpendControls({ maxAmountPerPayment: "$0.05" })
  .registerPolicy((_v, reqs) => reqs.filter((r) => r.network === "${network}"));
registerExactEvmScheme(client, { signer: privateKeyToAccount(key) });

const payFetch = wrapFetchWithPayment(fetch, client);
const res = await payFetch("${baseUrl}${meta.samplePathWithQuery}");
console.log(await res.json());`;
}

export function buildPythonSdkSnippet(
  baseUrl: string,
  pack: SetupPackChoice,
  network = "eip155:8453",
): string {
  const meta = HUMAN_PACK_META[pack];
  return `import asyncio, os
from eth_account import Account
from x402 import x402Client
from x402.http.clients import x402HttpxClient
from x402.mechanisms.evm import EthAccountSigner
from x402.mechanisms.evm.exact.register import register_exact_evm_client

signer = EthAccountSigner(Account.from_key(os.environ["BUYER_PRIVATE_KEY"]))
client = (
    x402Client()
    .set_spend_controls({"max_amount_per_payment": "$0.05"})
    .register_policy(lambda _v, reqs: [r for r in reqs if r.network == "${network}"])
)
register_exact_evm_client(client, signer, networks="${network}")

async def main() -> None:
    async with x402HttpxClient(client) as http:
        res = await http.get("${baseUrl}${meta.samplePathWithQuery}")
        print(res.json())

asyncio.run(main())`;
}

export function buildZeroKeySnippet(baseUrl: string, pack: SetupPackChoice): string {
  const meta = HUMAN_PACK_META[pack];
  const liveUrl = `${baseUrl}${meta.samplePathWithQuery}`;
  return `# Option A — AgentCash CLI (zero exported private keys; pays /v1/* over HTTP)
npx agentcash@latest fetch "${liveUrl}"

# Option B — Coinbase Wallet MCP (zero exported private keys; call HTTP /v1/* via Wallet MCP)
# Connect ${WALLET_LINKS.walletMcpEndpoint} in your MCP host, then ask your agent to fetch:
# ${liveUrl}

# Note: x402-native MCP clients can connect directly to:
# ${baseUrl}${meta.mcpRemotePath}`;
}

export interface DialogOptions {
  id: string;
  title: string;
  eyebrow?: string;
  bodyHtml: string;
  footerHtml?: string;
}

export function renderDialog(opts: DialogOptions): string {
  const safeId = escapeHtml(opts.id);
  const titleId = `${safeId}-title`;
  const eyebrowHtml = opts.eyebrow
    ? `<span class="modal-eyebrow">${escapeHtml(opts.eyebrow)}</span>`
    : "";
  const footerHtml = opts.footerHtml ? `<div class="modal-foot">${opts.footerHtml}</div>` : "";

  return `<dialog id="${safeId}" class="modal-dialog" closedby="any" aria-labelledby="${titleId}">
    <div class="modal-head">
      <div class="modal-head-copy">
        ${eyebrowHtml}
        <h2 id="${titleId}" class="modal-title">${escapeHtml(opts.title)}</h2>
      </div>
      <button type="button" class="modal-close" data-close-dialog aria-label="Close window">Close ✕</button>
    </div>
    <div class="modal-body">
      ${opts.bodyHtml}
    </div>
    ${footerHtml}
  </dialog>`;
}

export interface PackSetupWidgetOptions {
  baseUrl: string;
  idPrefix: string;
  defaultPack?: SetupPackChoice;
  networkLabel: string;
  network?: string;
}

export function renderPackSetupWidget(opts: PackSetupWidgetOptions): string {
  const pack: SetupPackChoice = opts.defaultPack ?? "all";
  const network = opts.network ?? "eip155:8453";
  const safeId = escapeHtml(opts.idPrefix);
  const activePacks = getActivePacks();

  const packButtons = [
    `<button type="button" class="pack-pill" data-gen-pack="all" aria-pressed="${pack === "all" ? "true" : "false"}">All tools (${CATALOG.length})</button>`,
    ...activePacks.map((p) => {
      const count = getPackEndpoints([p.id]).length;
      const meta = HUMAN_PACK_META[p.id];
      const pressed = pack === p.id ? "true" : "false";
      return `<button type="button" class="pack-pill" data-gen-pack="${escapeHtml(p.id)}" aria-pressed="${pressed}">${escapeHtml(meta.label)} (${count})</button>`;
    }),
  ].join("\n        ");

  const promptRaw = buildVibePrompt(opts.baseUrl, pack);
  const mcpRaw = buildMcpConfigSnippet(opts.baseUrl, pack);
  const sdkRaw = buildSdkSnippet(opts.baseUrl, pack, network);
  const pythonRaw = buildPythonSdkSnippet(opts.baseUrl, pack, network);
  const zeroKeyRaw = buildZeroKeySnippet(opts.baseUrl, pack);
  const packMeta = HUMAN_PACK_META[pack];
  const statusText =
    pack === "all"
      ? `Selected: ${packMeta.plainTitle} · Single packs (≤ 15 tools) give sharpest MCP tool selection`
      : `Selected: ${packMeta.label} (${packMeta.plainTitle}) · Remote MCP: ${packMeta.mcpRemotePath}`;

  return `<div class="setup-generator" data-setup-generator data-base-url="${escapeHtml(opts.baseUrl)}" data-network="${escapeHtml(network)}" data-network-label="${escapeHtml(opts.networkLabel)}">
    <div class="gen-pack-bar">
      <div class="gen-pack-group" role="group" aria-label="Choose a tool pack">
        <span class="gen-pack-label">Pack:</span>
        ${packButtons}
      </div>
      <span class="gen-status" data-gen-status role="status" aria-live="polite">${escapeHtml(statusText)}</span>
    </div>

    <div class="gen-tabs" role="radiogroup" aria-label="Choose integration method">
      <input type="radio" name="${safeId}-mode" id="${safeId}-mode-prompt" data-gen-radio="prompt" class="sr-control" checked>
      <label class="tab-trigger" for="${safeId}-mode-prompt">1. Agent Prompt</label>
      <input type="radio" name="${safeId}-mode" id="${safeId}-mode-mcp" data-gen-radio="mcp" class="sr-control">
      <label class="tab-trigger" for="${safeId}-mode-mcp">2. MCP Config</label>
      <input type="radio" name="${safeId}-mode" id="${safeId}-mode-sdk" data-gen-radio="sdk" class="sr-control">
      <label class="tab-trigger" for="${safeId}-mode-sdk">3. TypeScript SDK</label>
      <input type="radio" name="${safeId}-mode" id="${safeId}-mode-python" data-gen-radio="python" class="sr-control">
      <label class="tab-trigger" for="${safeId}-mode-python">4. Python SDK</label>
      <input type="radio" name="${safeId}-mode" id="${safeId}-mode-zerokey" data-gen-radio="zerokey" class="sr-control">
      <label class="tab-trigger" for="${safeId}-mode-zerokey">5. Zero-Key (AgentCash)</label>
    </div>

    <div class="gen-pane" data-gen-pane="prompt">
      <p class="gen-note">Paste into <strong>Cursor, Claude Code, Antigravity, Lovable, Bolt, or Replit</strong> — your coding agent reads <code>/llms.txt</code> and wires the client safely.</p>
      ${renderCodeWell({
        id: `${opts.idPrefix}-code-prompt`,
        label: `Agent Prompt · ${packMeta.plainTitle}`,
        copyLabel: "Copy agent setup prompt",
        codeHtml: escapeHtml(promptRaw),
        receiptLeft: "Reads /llms.txt · Enforces $0.05 spend cap",
        receiptRight: "400 / 404 / 502 = $0.00",
        codeDataAttr: 'data-gen-code="prompt"',
        labelDataAttr: 'data-gen-label="prompt"',
        wrap: true,
      })}
    </div>

    <div class="gen-pane" data-gen-pane="mcp">
      <p class="gen-note">Paste into Claude Desktop, Cursor, or Windsurf. Signing stays local on your machine, and <strong>only HTTP 200 answers charge</strong>.</p>
      ${renderCodeWell({
        id: `${opts.idPrefix}-code-mcp`,
        label: `Local MCP · npx ${packMeta.stdioArgs.join(" ")}`,
        copyLabel: "Copy MCP configuration JSON",
        codeHtml: highlightJson(mcpRaw),
        receiptLeft: "Local EIP-3009 signing · MAX_PAYMENT_USD=$0.05",
        receiptRight: "$0 ETH gas",
        codeDataAttr: 'data-gen-code="mcp"',
        labelDataAttr: 'data-gen-label="mcp"',
      })}
      <p class="gen-remote-note">Prefer zero exported private keys? Pair with <strong><a href="${WALLET_LINKS.walletMcpDocs}" target="_blank" rel="noopener noreferrer">Coinbase Wallet MCP ↗</a></strong> (<code>${WALLET_LINKS.walletMcpEndpoint}</code>) or <strong><a href="${WALLET_LINKS.agentCash}" target="_blank" rel="noopener noreferrer">AgentCash ↗</a></strong> (<code>npx agentcash@latest fetch</code>) to call <code>/v1/*</code> directly, or point any x402-native MCP client directly to <code data-gen-remote-url>${escapeHtml(opts.baseUrl)}${escapeHtml(packMeta.mcpRemotePath)}</code> — no local bridge needed.</p>
    </div>

    <div class="gen-pane" data-gen-pane="sdk">
      <p class="gen-note">Drop into Node.js or TypeScript with <code>@x402/fetch</code> and <code>viem</code>. Swap the URL for any of our ${CATALOG.length} endpoints.</p>
      ${renderCodeWell({
        id: `${opts.idPrefix}-code-sdk`,
        label: `TypeScript · ${packMeta.plainTitle}`,
        copyLabel: "Copy TypeScript SDK quickstart",
        codeHtml: highlightCode(sdkRaw, "ts"),
        receiptLeft: "Client cap: maxAmountPerPayment = $0.05",
        receiptRight: "Payment is authentication",
        codeDataAttr: 'data-gen-code="sdk"',
        labelDataAttr: 'data-gen-label="sdk"',
      })}
    </div>

    <div class="gen-pane" data-gen-pane="python">
      <p class="gen-note">Install <code>pip install "x402[httpx,evm]"</code> for LangGraph, CrewAI, PydanticAI, or OpenAI Agents SDK pipelines.</p>
      ${renderCodeWell({
        id: `${opts.idPrefix}-code-python`,
        label: `Python · ${packMeta.plainTitle}`,
        copyLabel: "Copy Python SDK quickstart",
        codeHtml: highlightCode(pythonRaw, "py"),
        receiptLeft: "Client cap: max_amount_per_payment = $0.05",
        receiptRight: "Payment is authentication",
        codeDataAttr: 'data-gen-code="python"',
        labelDataAttr: 'data-gen-label="python"',
      })}
    </div>

    <div class="gen-pane" data-gen-pane="zerokey">
      <p class="gen-note">Prefer zero exported private keys? Call <code>/v1/*</code> directly over HTTP via <strong><a href="${WALLET_LINKS.agentCash}" target="_blank" rel="noopener noreferrer">AgentCash ↗</a></strong> or <strong><a href="${WALLET_LINKS.walletMcpDocs}" target="_blank" rel="noopener noreferrer">Coinbase Wallet MCP ↗</a></strong> (passkey-friendly; no raw <code>0x...</code> key required).</p>
      ${renderCodeWell({
        id: `${opts.idPrefix}-code-zerokey`,
        label: `Zero-Key · ${packMeta.plainTitle}`,
        copyLabel: "Copy zero-key AgentCash and Coinbase Wallet MCP snippet",
        codeHtml: highlightCode(zeroKeyRaw, "bash"),
        receiptLeft: "Zero exported private keys · $0 ETH gas",
        receiptRight: "400 / 404 / 502 = $0.00",
        codeDataAttr: 'data-gen-code="zerokey"',
        labelDataAttr: 'data-gen-label="zerokey"',
        wrap: true,
      })}
    </div>
  </div>`;
}
