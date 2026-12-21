import {
  CATALOG,
  type EndpointCatalogEntry,
  getActivePacks,
  getPackEndpoints,
} from "../config/catalog";
import { escapeHtml, REPO_URL } from "./escape";
import { HUMAN_ENDPOINT_ONE_LINER, HUMAN_PACK_META } from "./humanCopy";

// IMPORTANT: Never import @x402/* or @coinbase/x402 in src/ui/* to keep GET / cold starts < 10ms.

export interface SearchIndexItem {
  kind: "endpoint" | "pack" | "page" | "example";
  id: string;
  title: string;
  subtitle: string;
  href: string;
  pack?: string;
  price?: string;
  keywords: string;
}

const PORTAL_PAGES: ReadonlyArray<{
  id: string;
  title: string;
  subtitle: string;
  path: string;
  keywords: string;
}> = [
  {
    id: "page-quickstart",
    title: "Quickstart — Integration Studio",
    subtitle: "Connect MCP, TypeScript, Python, AgentCash, or Coinbase Wallet MCP",
    path: "/setup",
    keywords: "setup quickstart install mcp cursor claude desktop wallet usdc rabby metamask python",
  },
  {
    id: "page-docs",
    title: "API & MCP Documentation",
    subtitle: "3-column endpoint reference, x402 V2 protocol, errors, privacy & versioning",
    path: "/docs",
    keywords: "docs documentation reference openapi x402 headers errors retries versioning",
  },
  {
    id: "page-samples",
    title: "Static Sample Outputs ($0.00)",
    subtitle: "Interactive endpoint workbenches, parameter builders & live 402 probes",
    path: "/samples",
    keywords: "samples playground workbench preview json try free 402 quote",
  },
  {
    id: "page-pricing",
    title: "Pricing & Token-Savings Calculator",
    subtitle: "$0.005–$0.015 per 200 OK call, interactive ROI estimator & settlement matrix",
    path: "/pricing",
    keywords: "pricing cost calculator roi tokens usdc base vat billing",
  },
  {
    id: "page-about",
    title: "About ExactJSON",
    subtitle: "Architecture, primary sources, fail-closed safety & open-source MIT posture",
    path: "/about",
    keywords: "about architecture cloudflare workers primary sources open source mit",
  },
  {
    id: "page-attributions",
    title: "Data Sources & Attributions",
    subtitle: "Upstream registries, licenses & mandatory attribution notices",
    path: "/attributions",
    keywords: "attributions licenses data sources upstream osv cisa vies gleif faa noaa crossref",
  },
  {
    id: "page-privacy",
    title: "Privacy Policy",
    subtitle: "Zero cookies, scrubbed logs, automated retention pruning & GDPR rights",
    path: "/privacy",
    keywords: "privacy gdpr retention scrubbing logs cookies ip",
  },
  {
    id: "page-terms",
    title: "Terms of Service",
    subtitle: "B2B API scope, pay-only-on-success settlement & Dutch governing law",
    path: "/terms",
    keywords: "terms legal tos b2b liability dutch law",
  },
  {
    id: "page-contact",
    title: "Contact & Security Disclosure",
    subtitle: "hello@exactjson.com, security@exactjson.com & GitHub Issues",
    path: "/contact",
    keywords: "contact support email security disclosure github issues",
  },
];

export interface RunnableRecipe {
  id: string;
  file: string;
  runtime: string;
  title: string;
  summary: string;
  endpoints: readonly string[];
  liveCost: string;
  dryRunCmd: string;
  href: string;
}

export const RUNNABLE_RECIPES: readonly RunnableRecipe[] = [
  {
    id: "ci-security-gate",
    file: "examples/ci-security-gate.mjs",
    runtime: "Node.js 18+",
    title: "CI Supply-Chain Security Gate",
    summary:
      "Audits npm/PyPI/Cargo packages via OSV + OpenSSF Scorecard and triages CISA KEV + EPSS before merge.",
    endpoints: ["/v1/oss/package-audit", "/v1/sec/cve-triage"],
    liveCost: "$0.02",
    dryRunCmd: "node examples/ci-security-gate.mjs",
    href: `${REPO_URL}/blob/main/examples/ci-security-gate.mjs`,
  },
  {
    id: "python-security-agent",
    file: "examples/python-security-agent.py",
    runtime: "Python 3.10+",
    title: "Async Python Security Agent",
    summary:
      "Uses official x402[httpx,evm] to run package audits, CVE triage, and domain trust checks for LangGraph/CrewAI.",
    endpoints: ["/v1/oss/package-audit", "/v1/sec/cve-triage", "/v1/net/domain-trust"],
    liveCost: "$0.03",
    dryRunCmd: "python examples/python-security-agent.py",
    href: `${REPO_URL}/blob/main/examples/python-security-agent.py`,
  },
  {
    id: "b2b-invoice-verify",
    file: "examples/b2b-invoice-verify.py",
    runtime: "Python 3.10+",
    title: "B2B Invoice & KYB Pre-Check",
    summary:
      "Cross-checks EU VIES VAT + IBAN checksums, GLEIF/SEC corporate entities, and sender domain trust.",
    endpoints: ["/v1/commerce/vat-verify", "/v1/entity/company-verify", "/v1/net/domain-trust"],
    liveCost: "$0.03",
    dryRunCmd: "python examples/b2b-invoice-verify.py",
    href: `${REPO_URL}/blob/main/examples/b2b-invoice-verify.py`,
  },
  {
    id: "github-action-supply-chain",
    file: "examples/github-action-supply-chain.yml",
    runtime: "GitHub Actions",
    title: "Drop-In GitHub Actions Workflow",
    summary:
      "SHA-pinned workflow with $0 PR dry-run checks and environment-gated Base USDC settlement on main.",
    endpoints: ["/v1/oss/package-audit", "/v1/sec/cve-triage"],
    liveCost: "$0.02",
    dryRunCmd: "Copy into .github/workflows/",
    href: `${REPO_URL}/blob/main/examples/github-action-supply-chain.yml`,
  },
];

const payloadSizeCache = new Map<string, string>();
const topKeysCache = new Map<string, readonly string[]>();

export function formatPayloadBytes(entry: EndpointCatalogEntry): string {
  const cached = payloadSizeCache.get(entry.id);
  if (cached !== undefined) return cached;
  const bytes = new TextEncoder().encode(JSON.stringify(entry.outputExample)).byteLength;
  const formatted = bytes >= 1024 ? `${(bytes / 1024).toFixed(1)} KB` : `${bytes} B`;
  payloadSizeCache.set(entry.id, formatted);
  return formatted;
}

export function extractTopResponseKeys(entry: EndpointCatalogEntry, limit = 5): readonly string[] {
  const cacheKey = `${entry.id}:${limit}`;
  const cached = topKeysCache.get(cacheKey);
  if (cached !== undefined) return cached;
  const keys = Object.keys(entry.outputExample)
    .filter((k) => k !== "metadata")
    .slice(0, limit);
  topKeysCache.set(cacheKey, keys);
  return keys;
}

export function buildSearchIndexJson(baseUrl: string): string {
  const items: SearchIndexItem[] = [];

  for (const entry of CATALOG) {
    const packMeta = HUMAN_PACK_META[entry.pack];
    items.push({
      kind: "endpoint",
      id: entry.id,
      title: `GET ${entry.path}`,
      subtitle: HUMAN_ENDPOINT_ONE_LINER[entry.id],
      href: `${baseUrl}/samples/${entry.id}`,
      pack: entry.pack,
      price: entry.priceFormatted,
      keywords: `${entry.path} ${entry.id} ${entry.summary} ${packMeta.label} ${entry.tags.join(" ")}`,
    });
  }

  for (const pack of getActivePacks()) {
    const meta = HUMAN_PACK_META[pack.id];
    const count = getPackEndpoints([pack.id]).length;
    items.push({
      kind: "pack",
      id: `pack-${pack.id}`,
      title: `${meta.label} Pack — ${meta.plainTitle}`,
      subtitle: `${count} paid tools · Remote MCP ${pack.mcpPath}`,
      href: `${baseUrl}/docs#docs-pack-${pack.id}`,
      pack: pack.id,
      keywords: `${pack.id} ${meta.label} ${meta.plainTitle} ${meta.highlights.join(" ")} mcp`,
    });
  }

  for (const recipe of RUNNABLE_RECIPES) {
    items.push({
      kind: "example",
      id: recipe.id,
      title: recipe.title,
      subtitle: `${recipe.runtime} · ${recipe.file} (${recipe.liveCost} live, $0 dry-run)`,
      href: recipe.href,
      keywords: `${recipe.file} ${recipe.runtime} ${recipe.endpoints.join(" ")} example script`,
    });
  }

  for (const page of PORTAL_PAGES) {
    items.push({
      kind: "page",
      id: page.id,
      title: page.title,
      subtitle: page.subtitle,
      href: `${baseUrl}${page.path}`,
      keywords: page.keywords,
    });
  }

  return JSON.stringify(items).replace(/</g, "\\u003c");
}

export function renderCommandPalette(baseUrl: string): string {
  const indexJson = buildSearchIndexJson(baseUrl);
  const defaultRows = CATALOG.slice(0, 6)
    .map((entry, idx) => {
      const packLabel = HUMAN_PACK_META[entry.pack].label;
      return `<li>
        <a class="cmd-item" href="${escapeHtml(baseUrl)}/samples/${escapeHtml(entry.id)}" data-cmd-item aria-selected="${idx === 0 ? "true" : "false"}">
          <span class="cmd-item-main">
            <span class="cmd-item-title"><code>GET ${escapeHtml(entry.path)}</code></span>
            <span class="cmd-item-sub">${escapeHtml(HUMAN_ENDPOINT_ONE_LINER[entry.id])}</span>
          </span>
          <span class="cmd-item-meta">
            <span class="pack-chip" data-pack="${escapeHtml(entry.pack)}"><span class="pack-dot" aria-hidden="true"></span>${escapeHtml(packLabel)}</span>
            <span class="cmd-item-price">${escapeHtml(entry.priceFormatted)}</span>
          </span>
        </a>
      </li>`;
    })
    .join("");

  return `<script type="application/json" id="portal-search-index">${indexJson}</script>
  <dialog id="cmd-palette-dialog" class="cmd-dialog" closedby="any" aria-labelledby="cmd-palette-title">
    <div class="cmd-head">
      <h2 id="cmd-palette-title" class="visually-hidden">Search ExactJSON endpoints, packs, and documentation</h2>
      <svg class="cmd-search-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
      <input type="search" id="cmd-palette-input" class="cmd-input" placeholder="Search 24 endpoints, packs, recipes, or pages..." autocomplete="off" spellcheck="false" autofocus aria-label="Search ExactJSON portal">
      <button type="button" class="cmd-esc-btn" data-close-dialog aria-label="Close search">Esc</button>
    </div>
    <div class="cmd-body">
      <div id="cmd-palette-status" class="cmd-status" role="status" aria-live="polite">Popular endpoints — type to filter all ${CATALOG.length} tools &amp; docs</div>
      <ul id="cmd-palette-results" class="cmd-results" role="list">${defaultRows}</ul>
    </div>
    <div class="cmd-foot">
      <span class="cmd-hint"><kbd>↑</kbd><kbd>↓</kbd> Navigate</span>
      <span class="cmd-hint"><kbd>↵</kbd> Open</span>
      <span class="cmd-hint"><kbd>Esc</kbd> Close</span>
    </div>
  </dialog>`;
}
