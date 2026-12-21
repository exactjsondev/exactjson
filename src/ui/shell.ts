import { CATALOG, DISCLAIMER, SERVICE_NAME } from "../config/catalog";
import {
  CONTACT_EMAIL,
  escapeHtml,
  GLAMA_URL,
  NPM_URL,
  REPO_URL,
  SECURITY_EMAIL,
  X_HANDLE,
  X_URL,
  X402SCAN_URL,
} from "./escape";
import type { OperatorImprint } from "./legalPages";
import { renderCommandPalette } from "./portalComponents";

// IMPORTANT: Never import @x402/* or @coinbase/x402 in src/ui/* to keep GET / cold starts < 10ms.
// 8-char SHA-256 prefixes of LF-normalized public assets (enforced by scripts/sync-check.ts)
export const PORTAL_CSS_HASH = "a0c96046" as const;
export const THEME_INIT_JS_HASH = "e0c50482" as const;
export const UI_JS_HASH = "9066a1fb" as const;

export function renderBrandJsonLd(baseUrl: string, includeOffers = false): string {
  const organization = {
    "@type": "Organization",
    "@id": `${baseUrl}/#organization`,
    name: SERVICE_NAME,
    url: baseUrl,
    logo: `${baseUrl}/favicon.svg`,
    description:
      "ExactJSON builds live, deterministic, token-optimized x402 V2 pay-per-call JSON APIs and MCP servers for AI agents on Base Mainnet USDC.",
    email: CONTACT_EMAIL,
    sameAs: [REPO_URL, X_URL, NPM_URL, GLAMA_URL, X402SCAN_URL],
    contactPoint: [
      {
        "@type": "ContactPoint",
        contactType: "technical support",
        email: CONTACT_EMAIL,
        url: `${baseUrl}/contact`,
        availableLanguage: "English",
      },
      {
        "@type": "ContactPoint",
        contactType: "security",
        email: SECURITY_EMAIL,
        url: `${baseUrl}/.well-known/security.txt`,
        availableLanguage: "English",
      },
    ],
  };

  const webApi: Record<string, unknown> = {
    "@type": "WebAPI",
    "@id": `${baseUrl}/#api`,
    name: "ExactJSON x402 API",
    serviceType:
      "x402 pay-per-call perpetuals, macro liquidity, supply-chain security, physical-world, B2B commerce, and scientific research JSON API",
    url: baseUrl,
    documentation: `${baseUrl}/docs`,
    termsOfService: `${baseUrl}/terms`,
    keywords:
      "x402 API, AI agent API, MCP server, Base USDC micropayments, Hyperliquid perpetuals, US Treasury NY Fed macro liquidity, OSS package audit, CVE triage, domain trust DNSSEC CAA DANE TLSA, runtime EOL, Hugging Face model audit, airport delays METAR, maritime port conditions, space weather GNSS, GDACS hazard brief, GOV.UK FCDO travel advisories, NASA POWER solar, European grid renewables, EU VIES VAT verify, IBAN checksum, GLEIF LEI KYB, World Bank sovereign risk, US Federal Register, CPSC openFDA recall, Crossref DataCite DOI citation verify, PubChem ECHA GHS chemical metadata, ClinicalTrials.gov RxNorm",
    description:
      "Pre-computed, deterministic ~2 KB JSON endpoints for AI agents via x402 V2 Base Mainnet USDC ($0.005–$0.015/call). Pay only on HTTP 200; no API keys or subscriptions.",
    provider: { "@id": `${baseUrl}/#organization` },
  };

  if (includeOffers) {
    webApi.offers = CATALOG.map((entry) => ({
      "@type": "Offer",
      name: `${entry.method} ${entry.path} — ${entry.summary}`,
      description: entry.summary,
      price: entry.priceAmount,
      priceCurrency: "USD",
      url: `${baseUrl}/pricing`,
    }));
  }

  return JSON.stringify({
    "@context": "https://schema.org",
    "@graph": [organization, webApi],
  }).replace(/</g, "\\u003c");
}

export interface SwissShellOptions {
  baseUrl: string;
  title: string;
  description: string;
  ogTitle?: string;
  ogDescription?: string;
  twitterDescription?: string;
  canonicalPath?: string;
  activeNav?:
    | "/"
    | "/setup"
    | "/samples"
    | "/docs"
    | "/pricing"
    | "/about"
    | "/contact"
    | "/terms"
    | "/privacy"
    | "/attributions";
  headerMetaHtml?: string;
  jsonLd?: string;
  noindex?: boolean;
  footerDisclaimer?: string;
  imprint?: OperatorImprint;
  mainHtml: string;
}

export function renderSwissShell(opts: SwissShellOptions): string {
  const safeBase = escapeHtml(opts.baseUrl);
  const canonicalUrl =
    opts.canonicalPath !== undefined ? `${opts.baseUrl}${opts.canonicalPath}` : null;
  const robotsMeta = opts.noindex ? '\n  <meta name="robots" content="noindex, nofollow">' : "";
  const canonicalLink = canonicalUrl
    ? `\n  <link rel="canonical" href="${escapeHtml(canonicalUrl)}">`
    : "";
  const ogTitle = opts.ogTitle ?? opts.title;
  const ogDesc = opts.ogDescription ?? opts.description;
  const twDesc = opts.twitterDescription ?? ogDesc;
  const ogUrl = canonicalUrl ?? `${opts.baseUrl}/`;
  const jsonLdScript = opts.jsonLd
    ? `\n  <script type="application/ld+json">${opts.jsonLd.replace(/</g, "\\u003c")}</script>`
    : "";

  const cur = (route: SwissShellOptions["activeNav"]) =>
    opts.activeNav === route ? ' aria-current="page"' : "";

  const toolsHref = opts.activeNav === "/" ? "#endpoints" : `${safeBase}/#endpoints`;
  const disclaimerText = opts.footerDisclaimer ?? DISCLAIMER;
  const imprintParts = [
    opts.imprint?.isRegistered ? opts.imprint.legalName : "ExactJSON · Netherlands",
    ...(opts.imprint?.kvkNumber ? [`KvK ${opts.imprint.kvkNumber}`] : []),
    ...(opts.imprint?.vatId ? [`VAT ${opts.imprint.vatId}`] : []),
  ];

  return `<!doctype html>
<html lang="en">
<head>
  <meta charset="utf-8">
  <meta name="viewport" content="width=device-width, initial-scale=1">
  <meta name="color-scheme" content="light">${robotsMeta}
  <script src="/theme-init.js?v=${THEME_INIT_JS_HASH}"></script>
  <title>${escapeHtml(opts.title)}</title>
  <meta name="description" content="${escapeHtml(opts.description)}">${canonicalLink}
  <link rel="preload" href="/fonts/inter-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="preload" href="/fonts/jetbrains-mono-latin.woff2" as="font" type="font/woff2" crossorigin>
  <link rel="stylesheet" href="/portal.css?v=${PORTAL_CSS_HASH}">
  <link rel="icon" href="/favicon.svg" type="image/svg+xml">
  <link rel="icon" href="/favicon.ico" sizes="32x32">
  <link rel="apple-touch-icon" sizes="180x180" href="/apple-touch-icon.png">
  <meta property="og:type" content="website">
  <meta property="og:title" content="${escapeHtml(ogTitle)}">
  <meta property="og:description" content="${escapeHtml(ogDesc)}">
  <meta property="og:url" content="${escapeHtml(ogUrl)}">
  <meta property="og:image" content="${safeBase}/og-image.jpg">
  <meta property="og:image:type" content="image/jpeg">
  <meta property="og:image:width" content="1200">
  <meta property="og:image:height" content="630">
  <meta name="twitter:card" content="summary_large_image">
  <meta name="twitter:site" content="${X_HANDLE}">
  <meta name="twitter:creator" content="${X_HANDLE}">
  <meta name="twitter:title" content="${escapeHtml(ogTitle)}">
  <meta name="twitter:description" content="${escapeHtml(twDesc)}">
  <meta name="twitter:image" content="${safeBase}/og-image.jpg">${jsonLdScript}
</head>
<body>
  <a href="#main-content" class="skip-link visually-hidden">Skip to main content</a>

  <header class="header-band">
    <div class="header-inner">
      <div class="brand-cluster">
        <a class="brand-link" href="${safeBase}/">
          <span class="brand-mark" aria-hidden="true">{:}</span>
          <span>${escapeHtml(SERVICE_NAME)}</span>
        </a>
        ${opts.headerMetaHtml ?? ""}
      </div>

      <nav class="site-nav" aria-label="Primary">
        <ul id="site-nav-menu" class="nav-cluster" popover="auto">
          <li><a href="${safeBase}/docs"${cur("/docs")}>Docs</a></li>
          <li><a href="${safeBase}/samples"${cur("/samples")}>Samples</a></li>
          <li><a href="${safeBase}/pricing"${cur("/pricing")}>Pricing</a></li>
          <li><a href="${toolsHref}">Tools</a></li>
          <li><a href="${safeBase}/about"${cur("/about")}>About</a></li>
          <li><a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub<span class="ext-arrow" aria-hidden="true">↗</span></a></li>
          <li class="nav-mobile-cta"><a href="${safeBase}/setup"${cur("/setup")}>Quickstart →</a></li>
        </ul>
      </nav>

      <div class="header-actions">
        <button type="button" class="cmd-trigger" data-open-dialog="cmd-palette-dialog" aria-label="Search endpoints and documentation (Command K)">
          <svg viewBox="0 0 24 24" width="15" height="15" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><circle cx="11" cy="11" r="7"/><path d="m20 20-3.5-3.5"/></svg>
          <span class="cmd-trigger-label">Search</span>
          <kbd class="cmd-trigger-kbd" aria-hidden="true">⌘K</kbd>
        </button>

        <label class="polarity-switch" for="polarity-toggle" title="Switch between Stark Paper (Light) and Carbon (Dark) theme">
          <input type="checkbox" id="polarity-toggle" class="sr-control" aria-label="Carbon dark theme">
          <span class="pol-dark" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M21 12.8A9 9 0 1 1 11.2 3a7 7 0 0 0 9.8 9.8Z"/></svg>
          </span>
          <span class="pol-light" aria-hidden="true">
            <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="4"/><path d="M12 2v2m0 16v2M4.93 4.93l1.41 1.41m11.32 11.32 1.41 1.41M2 12h2m16 0h2M6.34 17.66l-1.41 1.41M19.07 4.93l-1.41 1.41"/></svg>
          </span>
        </label>

        <a class="header-cta" href="${safeBase}/setup"${cur("/setup")}>Quickstart →</a>

        <button type="button" class="nav-menu-btn" popovertarget="site-nav-menu" popovertargetaction="toggle" aria-controls="site-nav-menu">
          <svg class="nav-menu-icon" viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" aria-hidden="true"><path d="M4 7h16M4 12h16M4 17h16"/></svg>
          <span>Menu</span>
        </button>
      </div>
    </div>
  </header>

  <main id="main-content">
    ${opts.mainHtml}
  </main>

  <footer class="footer-band">
    <div class="footer-inner">
      <div class="footer-grid">
        <div class="footer-brand">
          <a class="brand-link" href="${safeBase}/">
            <span class="brand-mark" aria-hidden="true">{:}</span>
            <span>${escapeHtml(SERVICE_NAME)}</span>
          </a>
          <p class="footer-tagline">Live, deterministic x402 APIs for AI agents.</p>
          <p class="footer-meta">Base Mainnet USDC · MIT Open Source</p>
        </div>
        <nav class="footer-col" aria-labelledby="footer-nav-product">
          <h2 id="footer-nav-product" class="footer-col-title">Product</h2>
          <ul class="footer-links">
            <li><a href="${safeBase}/setup"${cur("/setup")}>Quickstart</a></li>
            <li><a href="${toolsHref}">Tools</a></li>
            <li><a href="${safeBase}/samples"${cur("/samples")}>Samples</a></li>
            <li><a href="${safeBase}/pricing"${cur("/pricing")}>Pricing</a></li>
            <li><a href="${safeBase}/docs"${cur("/docs")}>Docs</a></li>
          </ul>
        </nav>
        <nav class="footer-col" aria-labelledby="footer-nav-developers">
          <h2 id="footer-nav-developers" class="footer-col-title">Developers</h2>
          <ul class="footer-links">
            <li><a href="${safeBase}/openapi.json" target="_blank" rel="noopener noreferrer">OpenAPI 3.1<span class="ext-arrow" aria-hidden="true">↗</span></a></li>
            <li><a href="${safeBase}/llms.txt" target="_blank" rel="noopener noreferrer">llms.txt<span class="ext-arrow" aria-hidden="true">↗</span></a></li>
            <li><a href="${REPO_URL}" target="_blank" rel="noopener noreferrer">GitHub<span class="ext-arrow" aria-hidden="true">↗</span></a></li>
            <li><a href="${NPM_URL}" target="_blank" rel="noopener noreferrer">npm<span class="ext-arrow" aria-hidden="true">↗</span></a></li>
            <li><a href="${GLAMA_URL}" target="_blank" rel="noopener noreferrer">Glama<span class="ext-arrow" aria-hidden="true">↗</span></a></li>
            <li><a href="${X402SCAN_URL}" target="_blank" rel="noopener noreferrer">x402scan<span class="ext-arrow" aria-hidden="true">↗</span></a></li>
          </ul>
        </nav>
        <nav class="footer-col" aria-labelledby="footer-nav-trust">
          <h2 id="footer-nav-trust" class="footer-col-title">Legal &amp; Trust</h2>
          <ul class="footer-links">
            <li><a href="${safeBase}/about"${cur("/about")}>About</a></li>
            <li><a href="${safeBase}/contact"${cur("/contact")}>Contact</a></li>
            <li><a href="${safeBase}/terms"${cur("/terms")}>Terms</a></li>
            <li><a href="${safeBase}/privacy"${cur("/privacy")}>Privacy</a></li>
            <li><a href="${safeBase}/attributions"${cur("/attributions")}>Data Sources</a></li>
            <li><a href="${X_URL}" target="_blank" rel="noopener noreferrer">X (${X_HANDLE})<span class="ext-arrow" aria-hidden="true">↗</span></a></li>
            <li><a href="mailto:${CONTACT_EMAIL}">${CONTACT_EMAIL}</a></li>
          </ul>
        </nav>
      </div>
      <div class="footer-bottom">
        <div>
          <div class="footer-disclaimer">${escapeHtml(disclaimerText)}</div>
          <div class="footer-imprint">${escapeHtml(imprintParts.join(" · "))}</div>
        </div>
        <a class="footer-status-link" href="${safeBase}/health" target="_blank" rel="noopener noreferrer">
          <span class="sig-dot ok" aria-hidden="true"></span>
          <span>GET /health</span>
        </a>
      </div>
    </div>
  </footer>

  ${renderCommandPalette(opts.baseUrl)}
  <script src="/ui.js?v=${UI_JS_HASH}" defer></script>
</body>
</html>`;
}
