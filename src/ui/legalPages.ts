import { UPSTREAM_ATTRIBUTIONS } from "../config/attributions";
import { SERVICE_NAME, SERVICE_VERSION } from "../config/catalog";
import type { Env } from "../types";
import { CONTACT_EMAIL, escapeHtml, REPO_URL, SECURITY_EMAIL } from "./escape";
import { renderBrandJsonLd, renderSwissShell } from "./shell";

// IMPORTANT: Never import @x402/* or @coinbase/x402 in src/ui/* to keep cold starts < 10ms.

export interface OperatorImprint {
  readonly tradeName: string;
  readonly legalName: string;
  readonly address: string;
  readonly kvkNumber: string | null;
  readonly vatId: string | null;
  readonly email: string;
  readonly securityEmail: string;
  readonly secondContactLabel: string;
  readonly secondContactUrl: string;
  readonly isRegistered: boolean;
}

type LegalHubPath = "/terms" | "/privacy" | "/attributions";

function cleanOptionalEnv(val: string | undefined): string | null {
  if (!val) return null;
  const trimmed = val.trim();
  return trimmed.length > 0 ? trimmed : null;
}

function sanitizeContactChannelUrl(raw: string | undefined): string {
  const fallback = `${REPO_URL}/issues`;
  const cleaned = cleanOptionalEnv(raw);
  if (!cleaned) return fallback;
  try {
    const parsed = new URL(cleaned);
    if (parsed.protocol === "https:" || parsed.protocol === "http:" || parsed.protocol === "mailto:") {
      return parsed.toString();
    }
    return fallback;
  } catch {
    return fallback;
  }
}

export function resolveOperatorImprint(env?: Partial<Env>): OperatorImprint {
  const legalName = cleanOptionalEnv(env?.OPERATOR_LEGAL_NAME);
  const tradeName = cleanOptionalEnv(env?.OPERATOR_TRADE_NAME) ?? SERVICE_NAME;
  const address = cleanOptionalEnv(env?.OPERATOR_ADDRESS);
  const kvkNumber = cleanOptionalEnv(env?.OPERATOR_KVK);
  const vatId = cleanOptionalEnv(env?.OPERATOR_VAT_ID);
  const secondContactUrl = sanitizeContactChannelUrl(env?.OPERATOR_CONTACT_CHANNEL);

  return {
    tradeName,
    legalName: legalName ?? SERVICE_NAME,
    address: address ?? "Netherlands",
    kvkNumber,
    vatId,
    email: CONTACT_EMAIL,
    securityEmail: SECURITY_EMAIL,
    secondContactLabel: secondContactUrl.includes("github.com")
      ? "GitHub Issues"
      : secondContactUrl,
    secondContactUrl,
    isRegistered: Boolean(legalName && kvkNumber && address),
  };
}

function renderLegalHubNav(
  baseUrl: string,
  activePath: LegalHubPath,
  showTermsDownload = false,
): string {
  const safeBase = escapeHtml(baseUrl);
  const cur = (path: LegalHubPath) => (activePath === path ? ' aria-current="page"' : "");
  const downloadHtml = showTermsDownload
    ? `<a class="legal-download-link" href="${safeBase}/terms.md" download="exactjson-terms-v${escapeHtml(SERVICE_VERSION)}.md">Download Terms (.md) ↓</a>`
    : "";

  return `<div class="legal-hub-bar">
      <nav aria-label="Legal">
        <ul class="legal-hub-list">
          <li><a href="${safeBase}/terms"${cur("/terms")}>Terms</a></li>
          <li><a href="${safeBase}/privacy"${cur("/privacy")}>Privacy</a></li>
          <li><a href="${safeBase}/attributions"${cur("/attributions")}>Data Sources</a></li>
        </ul>
      </nav>
      ${downloadHtml}
    </div>`;
}

function renderImprintDlHtml(imprint: OperatorImprint): string {
  const tradeRow =
    imprint.tradeName !== imprint.legalName
      ? `<dt>Trade Name</dt><dd>${escapeHtml(imprint.tradeName)}</dd>`
      : "";
  const entityLabel = imprint.isRegistered ? "Legal Entity" : "Operator";
  const addressLabel = imprint.isRegistered ? "Address" : "Location";
  const kvkRow = imprint.kvkNumber
    ? `<dt>Chamber of Commerce (KvK)</dt><dd><code>${escapeHtml(imprint.kvkNumber)}</code></dd>`
    : "";
  const vatRow = imprint.vatId
    ? `<dt>VAT ID (btw-id)</dt><dd><code>${escapeHtml(imprint.vatId)}</code></dd>`
    : "";

  return `<dl class="legal-dl">
    ${tradeRow}
    <dt>${entityLabel}</dt><dd>${escapeHtml(imprint.legalName)}</dd>
    <dt>${addressLabel}</dt><dd>${escapeHtml(imprint.address)}</dd>
    ${kvkRow}
    ${vatRow}
    <dt>Contact</dt><dd><a href="mailto:${escapeHtml(imprint.email)}">${escapeHtml(imprint.email)}</a></dd>
    <dt>Security</dt><dd><a href="mailto:${escapeHtml(imprint.securityEmail)}">${escapeHtml(imprint.securityEmail)}</a></dd>
    <dt>Direct Channel</dt><dd><a href="${escapeHtml(imprint.secondContactUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(imprint.secondContactLabel)} ↗</a></dd>
  </dl>`;
}

function buildImprintMarkdownLines(imprint: OperatorImprint): string[] {
  const lines: string[] = [];
  if (imprint.tradeName !== imprint.legalName) {
    lines.push(`- **Trade Name:** ${imprint.tradeName}`);
  }
  lines.push(`- **${imprint.isRegistered ? "Legal Entity" : "Operator"}:** ${imprint.legalName}`);
  lines.push(`- **${imprint.isRegistered ? "Address" : "Location"}:** ${imprint.address}`);
  if (imprint.kvkNumber) {
    lines.push(`- **KvK Number:** ${imprint.kvkNumber}`);
  }
  if (imprint.vatId) {
    lines.push(`- **VAT ID (btw-id):** ${imprint.vatId}`);
  }
  lines.push(`- **Email:** ${imprint.email} · **Security:** ${imprint.securityEmail}`);
  lines.push(`- **Direct Electronic Channel:** ${imprint.secondContactUrl}`);
  return lines;
}

export function buildTermsMarkdown(baseUrl: string, imprint: OperatorImprint): string {
  return [
    `# ${SERVICE_NAME} Terms of Service (v${SERVICE_VERSION})`,
    "",
    `Canonical URL: ${baseUrl}/terms · Durable plain-text copy (Art. 6:234(2) Dutch Civil Code): ${baseUrl}/terms.md (or request \`${baseUrl}/terms\` with \`Accept: text/markdown\`).`,
    "",
    "## At a Glance",
    "- **Business & developer API:** Offered for professional, commercial, and research integrations (B2B).",
    "- **Pay only on HTTP 200:** Calls settle `$0.005–$0.015` Base USDC (exclusive of VAT where applicable); errors and outages always settle `$0.00`.",
    "- **Informational data only:** Outputs distill third-party public registries and APIs—never aviation, maritime, medical, legal, tax, or safety clearance.",
    "- **Dutch law & fair limits:** Governed by Dutch law with a 12-month liability cap and mandatory Dutch/EU statutory carve-outs.",
    "",
    "## 1. Scope & Acceptance (B2B & Immediate Digital Delivery)",
    "- ExactJSON is offered strictly to businesses, developers, researchers, and automated software systems acting in a professional or commercial capacity (B2B).",
    "- By submitting a signed x402 payment authorization (`PAYMENT-SIGNATURE`) to any `/v1/*` endpoint or MCP tool, you represent that you act in a professional capacity and accept these Terms.",
    "- Where mandatory consumer protection law nevertheless applies, submitting a signed x402 payment authorization constitutes express consent to immediate digital delivery and acknowledgement that any statutory 14-day right of withdrawal expires upon delivery of an HTTP `200` JSON payload (`Art. 6:230p(d)` & `(g)` Dutch Civil Code, with durable Terms at `/terms.md` and verifiable settlement receipts on Base).",
    "",
    "## 2. Pricing, Settlement, VAT & Spend Controls",
    "- Paid endpoints quote exact per-call prices (`$0.005–$0.015` USDC on Base Mainnet `eip155:8453`, **exclusive of VAT / excl. btw where applicable**, per `Art. 3:15d(2)` Dutch Civil Code) in HTTP `402` responses (`PAYMENT-REQUIRED` header).",
    "- **Pay-only-on-success:** ExactJSON submits payment settlement strictly after generating an HTTP `200` response; HTTP `400`, `402`, `404`, `405`, `408`, `502`, and `503` responses settle `$0.00`. Once an HTTP `200` settlement is broadcast to Base via the x402 facilitator, confirmed on-chain transfers are final even if a client-side timeout or network drop interrupts response delivery.",
    "- Payments are signed locally via gasless EIP-3009 authorizations. ExactJSON never custodies user funds or private keys. You are solely responsible for securing your signing keys and enforcing client-side spend caps (such as `MAX_PAYMENT_USD`).",
    "",
    "## 3. Informational Scope & Prohibited High-Risk Uses",
    "- All ExactJSON endpoints provide read-only, distilled informational metadata derived from third-party public registries, scientific databases, and public APIs.",
    "- Outputs are **not** financial, investment, legal, tax, VAT reverse-charge, medical, clinical, aviation, maritime, or safety advice or certification.",
    "- **Prohibited Uses:** You must NOT use ExactJSON as a sole, primary, or unverified operational trigger for: (a) flight dispatch, aviation navigation, drone BVLOS clearance, or maritime pilot/berthing/crane decisions; (b) clinical, medical, diagnostic, or prescribing decisions; (c) legal, tax, or product-safety certification; or (d) high-risk AI systems or safety components under `Art. 6(1)-(2)`, `Annex I`, or `Annex III` of the EU AI Act (`Regulation (EU) 2024/1689`), any integration triggering third-party supplier agreement obligations under `Art. 25(4)` of the EU AI Act without a separate written agreement, or automated decisions producing legal effects on natural persons.",
    "",
    "## 4. Third-Party Data Sources & Attribution Flowdown",
    `- Upstream licenses and mandatory attributions are published at ${baseUrl}/attributions and returned in every paid response under \`metadata.attributions\`.`,
    "- **Attribution Flowdown:** If you store, display, or redistribute ExactJSON outputs, preserve all upstream copyright notices, license links, and non-endorsement statements in `metadata.attributions`.",
    "- **Open-Data Carve-Out:** ExactJSON imposes no additional proprietary restrictions on underlying U.S. public-domain, CC0, CC BY 4.0, OGL v3.0, or Federal Reserve Bank of New York upstream content beyond those respective source terms.",
    "- **World Bank Datasets:** Downstream use of World Bank indicators returned by `/v1/macro/country-risk` is governed by the World Bank Terms of Use for Datasets (https://www.worldbank.org/ext/en/legal/terms-conditions/datasets).",
    "",
    "## 5. Availability, Versioning & Qualified Deprecation",
    "- ExactJSON is provided on an 'as-is' and 'as-available' basis without uptime or completeness guarantees. When primary upstreams fail, ExactJSON fails closed with HTTP `502` (`$0.00` charged).",
    "- Additive fields under `/v1/*` are non-breaking. For planned breaking schema changes, ExactJSON targets 90 days advance notice under a new major prefix (`/v2/*`) with `Deprecation` and `Sunset` headers—except where urgent modification, suspension, or retirement is required due to upstream outages, third-party terms/licensing changes, security advisories, or legal obligations.",
    "",
    "## 6. Limitation of Liability & Statutory Carve-Outs",
    "- To the maximum extent permitted by law, ExactJSON's aggregate liability arising out of or relating to the service over any 12-month period is capped at the greater of (i) total fees actually paid by you to ExactJSON in that 12-month period or (ii) EUR 100.",
    "- ExactJSON is not liable for indirect, incidental, consequential, or lost-profit damages, or for inaccuracies, delays, or omissions in third-party upstream feeds.",
    "- **Mandatory Law Carve-Outs:** Nothing in these Terms limits or excludes liability that cannot lawfully be excluded under Dutch or EU law, including intent (*opzet*) or deliberate recklessness (*bewuste roekeloosheid*) under `Art. 6:248(2)` Dutch Civil Code, or mandatory statutory liability toward injured natural persons under `Art. 15` of Directive `(EU) 2024/2853`.",
    "- **Micro/Small-Enterprise Software Component Recourse Waiver (`Art. 12(2)` Directive `(EU) 2024/2853`):** For products placed on the market or put into service after 8 December 2026, where ExactJSON qualifies as a microenterprise or small enterprise under `Art. 12(2)` of Directive `(EU) 2024/2853`, commercial manufacturers and integrators embedding ExactJSON into downstream products contractually waive their **statutory right of recourse** under `Art. 12(1)` and `Art. 14` against ExactJSON to the fullest extent permitted by applicable law.",
    "",
    "## 7. Governing Law & Jurisdiction",
    "- These Terms and any non-contractual obligations arising from them are governed exclusively by the laws of the Netherlands, excluding the UN Convention on Contracts for the International Sale of Goods (CISG).",
    "- Any dispute shall be submitted exclusively to the competent court in Amsterdam, the Netherlands (`Rechtbank Amsterdam`), subject to any mandatory statutory venue rules.",
    "",
    "## 8. Operator Details",
    ...buildImprintMarkdownLines(imprint),
    "",
    `Privacy: ${baseUrl}/privacy · Data Sources: ${baseUrl}/attributions`,
    "",
  ].join("\n");
}

export function renderTermsHtml(baseUrl: string, imprint: OperatorImprint): string {
  const safeBase = escapeHtml(baseUrl);
  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Legal · v${escapeHtml(SERVICE_VERSION)}</span>
      </div>
      <h1 class="page-title">Terms of Service</h1>
      <p class="lead">
        Clear, practical terms governing ${escapeHtml(SERVICE_NAME)} HTTP APIs, Remote Streamable HTTP MCP endpoints, and client tooling. Download a durable plain-text copy at <a href="${safeBase}/terms.md" download="exactjson-terms-v${escapeHtml(SERVICE_VERSION)}.md"><code>/terms.md</code></a> (or request <code>/terms</code> with <code>Accept: text/markdown</code>).
      </p>
      ${renderLegalHubNav(baseUrl, "/terms", true)}
    </section>

    <section class="spec-cell swiss-section legal-summary">
      <span class="coord ok">In plain English</span>
      <h2>Key points at a glance</h2>
      <div class="legal-summary-grid">
        <div class="legal-summary-item">
          <strong>Business &amp; developer API</strong>
          <p>Built for professional, commercial, and research integrations (B2B). Signing a payment accepts these terms.</p>
        </div>
        <div class="legal-summary-item">
          <strong>Pay only on HTTP 200</strong>
          <p>Calls settle $0.005–$0.015 Base USDC (excl. VAT where applicable). Invalid requests and outages always settle $0.00.</p>
        </div>
        <div class="legal-summary-item">
          <strong>Informational data only</strong>
          <p>Distilled from public registries and APIs—never flight, maritime, medical, legal, tax, or safety clearance.</p>
        </div>
        <div class="legal-summary-item">
          <strong>Dutch law &amp; fair limits</strong>
          <p>Governed by Dutch law with a 12-month liability cap and mandatory Dutch/EU statutory carve-outs.</p>
        </div>
      </div>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell legal-prose">
        <span class="coord">01 · Scope &amp; acceptance</span>
        <h2>Business use &amp; immediate delivery</h2>
        <p>${escapeHtml(SERVICE_NAME)} is offered strictly for professional, commercial, developer, and research integrations (B2B). Submitting a signed x402 payment authorization (<code>PAYMENT-SIGNATURE</code>) confirms you act in a professional capacity and accept these Terms.</p>
        <p>Where mandatory consumer law nevertheless applies, submitting a signed payment authorization constitutes express consent to immediate digital delivery and acknowledgement that any statutory 14-day withdrawal right expires upon HTTP <code>200</code> delivery (Dutch Civil Code Art. 6:230p(d) &amp; (g), with durable Terms at <a href="${safeBase}/terms.md">/terms.md</a> per Art. 6:234(2) and verifiable settlement receipts on Base).</p>
      </div>
      <div class="spec-cell legal-prose">
        <span class="coord ok">02 · Pricing &amp; settlement</span>
        <h2>Pay-only-on-success, VAT &amp; spend caps</h2>
        <ul class="clean-list">
          <li><strong>Upfront pricing (excl. VAT):</strong> Paid <code>/v1/*</code> routes quote exact Base Mainnet USDC terms ($0.005–$0.015, <strong>exclusive of VAT / excl. btw where applicable</strong>) in HTTP <code>402</code> headers before signing.</li>
          <li><strong>HTTP 200 settlement only:</strong> ${escapeHtml(SERVICE_NAME)} submits settlement strictly after generating an HTTP <code>200</code> response; <code>400</code>, <code>402</code>, <code>404</code>, <code>405</code>, <code>408</code>, <code>502</code>, and <code>503</code> responses never settle ($0.00 charged). Once broadcast to Base via the facilitator, confirmed on-chain transfers are final even if a client-side timeout or network drop interrupts response delivery.</li>
          <li><strong>Non-custodial signing:</strong> EIP-3009 authorizations sign locally on your machine. You are responsible for securing signing keys and enforcing client spend caps (such as <code>MAX_PAYMENT_USD</code>).</li>
        </ul>
      </div>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell surface legal-prose">
        <span class="coord warn">03 · Acceptable &amp; prohibited uses</span>
        <h2>Informational data — not operational clearance</h2>
        <p>Responses are read-only summaries of third-party public registries and APIs, not financial, investment, legal, tax, VAT reverse-charge, medical, aviation, maritime, or safety advice.</p>
        <ul class="clean-list">
          <li><strong>No life-safety or navigation triggers:</strong> Never use outputs as a sole or primary gate for flight dispatch, drone BVLOS, maritime pilot/berthing/crane operations, or laboratory safety.</li>
          <li><strong>No clinical or compliance certification:</strong> Always verify against primary agencies, official Safety Data Sheets (SDS), and qualified counsel or clinicians.</li>
          <li><strong>No high-risk AI integration:</strong> Prohibited in high-risk AI systems or safety components under the EU AI Act (Regulation (EU) 2024/1689, Art. 6 / Annex I / Annex III), any integration triggering Art. 25(4) supplier obligations without a separate written agreement, or automated decisions producing legal effects on individuals.</li>
        </ul>
      </div>
      <div class="spec-cell surface legal-prose">
        <span class="coord">04 · Data sources &amp; open data</span>
        <h2>Third-party attributions &amp; flowdown</h2>
        <ul class="clean-list">
          <li><strong>Attribution flowdown:</strong> Every paid response lists required source notices in <code>metadata.attributions</code> (full directory under <a href="${safeBase}/attributions">Data Sources</a>). Preserve these notices if you display or redistribute derived outputs.</li>
          <li><strong>Open-data carve-out:</strong> ${escapeHtml(SERVICE_NAME)} imposes no additional proprietary restrictions on underlying U.S. public-domain, CC0, CC BY 4.0, OGL v3.0, or New York Fed upstream content beyond their source terms.</li>
          <li><strong>World Bank Dataset Terms:</strong> Downstream use of World Bank indicators is governed by the <a href="https://www.worldbank.org/ext/en/legal/terms-conditions/datasets" target="_blank" rel="noopener noreferrer">World Bank Terms of Use for Datasets ↗</a>.</li>
        </ul>
      </div>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell legal-prose">
        <span class="coord">05 · Availability &amp; versioning</span>
        <h2>As-is service &amp; qualified deprecation</h2>
        <p>${escapeHtml(SERVICE_NAME)} is provided on an &ldquo;as-is&rdquo; and &ldquo;as-available&rdquo; basis without uptime or completeness guarantees. When a primary upstream fails, endpoints fail closed with HTTP <code>502</code> ($0.00 charged).</p>
        <p>Additive fields under <code>/v1/*</code> are non-breaking. Planned breaking changes ship under <code>/v2/*</code> with 90 days advance notice where reasonably practicable—excluding urgent changes or removals driven by upstream outages, third-party terms/licensing changes, security advisories, or legal requirements.</p>
      </div>
      <div class="spec-cell legal-prose">
        <span class="coord">06 · Liability</span>
        <h2>Liability cap &amp; statutory carve-outs</h2>
        <p>Aggregate liability over any 12-month period is capped at the greater of fees you paid to ${escapeHtml(SERVICE_NAME)} in that 12-month period or EUR 100. Indirect, consequential, and lost-profit damages are excluded to the maximum extent permitted by law.</p>
        <p><strong>Mandatory law carve-outs:</strong> Nothing here excludes or limits liability that cannot legally be excluded under Dutch or EU law, including intent (<em lang="nl">opzet</em>) or deliberate recklessness (<em lang="nl">bewuste roekeloosheid</em>, Art. 6:248(2) Dutch Civil Code), or mandatory statutory liability toward injured natural persons (Art. 15, Directive (EU) 2024/2853). For products placed on the market after 8 December 2026, where ${escapeHtml(SERVICE_NAME)} qualifies as a microenterprise or small enterprise under Art. 12(2) of Directive (EU) 2024/2853, commercial manufacturers and integrators embedding ${escapeHtml(SERVICE_NAME)} into downstream products contractually waive their statutory right of recourse under Art. 12(1) and Art. 14 against ${escapeHtml(SERVICE_NAME)}.</p>
      </div>
    </section>

    <section class="grid-2 no-bottom-border">
      <div class="spec-cell surface legal-prose">
        <span class="coord">07 · Governing law</span>
        <h2>Dutch law &amp; forum</h2>
        <p>These Terms and any non-contractual obligations arising from use of ${escapeHtml(SERVICE_NAME)} are governed exclusively by the laws of the Netherlands, excluding the UN CISG.</p>
        <p>Disputes shall be submitted exclusively to the competent court in Amsterdam, the Netherlands (<em lang="nl">Rechtbank Amsterdam</em>), subject to any mandatory statutory venue rules.</p>
      </div>
      <div class="spec-cell surface legal-prose">
        <span class="coord">08 · Operator details</span>
        <h2>Operator &amp; legal contact</h2>
        ${renderImprintDlHtml(imprint)}
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: `Terms of Service — ${SERVICE_NAME}`,
    description:
      "ExactJSON Terms of Service: B2B x402 API scope, pay-only-on-success settlement, upstream attribution flowdown, liability limits, and Dutch governing law.",
    canonicalPath: "/terms",
    activeNav: "/terms",
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, false),
    mainHtml,
  });
}

export function buildPrivacyMarkdown(baseUrl: string, imprint: OperatorImprint): string {
  return [
    `# Privacy Policy — ${SERVICE_NAME}`,
    "",
    `Canonical URL: ${baseUrl}/privacy`,
    "",
    "## At a Glance",
    "- **Zero accounts or tracking:** No user signups, cookies, analytics scripts, or raw IP addresses stored in D1.",
    "- **Automatic scrubbing & pruning:** Sensitive query inputs are scrubbed before logging; unpaid quotes delete after 7 days and errors after 14–90 days.",
    "- **Minimal fiscal receipts:** Only settled paid calls retain wallet address, tx hash, price, and coarse country code for Dutch bookkeeping law.",
    "",
    "## 1. Privacy by Design",
    "- ExactJSON requires no user accounts, login credentials, API keys, or billing profiles.",
    "- Public pages set zero cookies, load zero third-party analytics or ad scripts, serve all assets same-origin under `Content-Security-Policy: default-src 'none'`, and emit `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`.",
    "- Optional Stark Paper (light) vs Carbon (dark) theme preference is saved strictly in local browser storage on your device.",
    "",
    "## 2. Data Processed, Purposes & Legal Bases (GDPR Art. 13)",
    "- **Settled x402 API transactions (`SETTLED` rows in Cloudflare D1):** Endpoint path, scrubbed non-PII target label, HTTP status, USD price, public Base payer wallet address (`payer_address`), Base settlement transaction hash (`tx_hash`), transport (`http` or `mcp`), latency, and coarse Cloudflare edge ISO-2 country indicator (`payer_country` derived from `request.cf.country`; raw IP addresses are never stored in D1). **Bases:** contract performance (`Art. 6(1)(b)` GDPR) and Dutch statutory fiscal accounting / EU VAT threshold tracking (`Art. 6(1)(c)` GDPR; `Art. 52(4)` Dutch AWR & `Art. 59c` Directive `2006/112/EC`).",
    "- **Unpaid quotes & error diagnostics (`402`, `VERIFY_FAILED`, `4xx`/`5xx`):** Endpoint path, HTTP status, error code, latency, and transport. Raw query strings are never stored on unpaid `402` or rejected `400` requests. Street addresses (`addr:us_redacted`), coordinates (coarsened to `0.1°` / ~11 km), free-text entity queries (`entity:query`), and EU VAT/IBAN numbers (`vat:<CC>`, `iban:<CC>`) are scrubbed before logging. **Basis:** legitimate interest (`Art. 6(1)(f)` GDPR) in abuse prevention and reliability.",
    "",
    "## 3. Sub-Processors & International Transfers",
    "- **Cloudflare, Inc.** (Workers edge compute, D1 database, network edge): certified active participant under the EU-U.S. Data Privacy Framework (DPF), supplemented by Cloudflare's Data Processing Addendum and EU Standard Contractual Clauses.",
    "- **Coinbase, Inc. / Coinbase Developer Platform (CDP)** (x402 facilitator verifying and settling EIP-3009 Base USDC authorizations): transfers governed by Coinbase's Data Processing Addendum and EU Standard Contractual Clauses (`Art. 46(2)(c)` GDPR).",
    "- **Public Base Blockchain (`eip155:8453`):** Settled USDC transfers are written publicly to the Base ledger by protocol design.",
    "",
    "## 4. Retention Schedule",
    "- `CHALLENGED_402` (unpaid price quotes; high-frequency HTTP probes are sampled and rate-limited): automatically pruned daily after **7 days**.",
    "- `VERIFY_FAILED` (invalid signatures): automatically pruned daily after **14 days**.",
    "- `UNSETTLED_ERROR` (`400`, `404`, `405`, `503`): automatically pruned daily after **30 days**.",
    "- `UNSETTLED_ERROR` (`408` post-verification client disconnects and `500`/`502` server or upstream outages; pre-verification disconnects log zero rows): automatically pruned daily after **90 days**.",
    "- `SETTLED` (paid fiscal receipts): retained **7 years** under Dutch fiscal recordkeeping law (`Art. 52(4)` AWR), or **10 years** under `Art. 369k` Directive `2006/112/EC` where EU One-Stop Shop (OSS) rules apply.",
    "",
    "## 5. Your Rights, On-Chain Limits & Supervisory Authority",
    `- Under GDPR Articles 15-22 you may request access, rectification, erasure, restriction, portability, or object to legitimate-interest processing by emailing ${imprint.email}.`,
    "- **Blockchain & statutory retention (EDPB Guidelines 02/2025 v2.0):** Off-chain D1 fiscal rows (`payer_address`, `tx_hash`, `payer_country`) are retained strictly under statutory fiscal duties (`Art. 52(4)` AWR / `Art. 369k` VAT Directive) and are exempt from early erasure under `Art. 17(3)(b)` GDPR. ExactJSON does not operate or control public Base L2 validators and cannot alter or erase confirmed on-chain transactions.",
    "- **Automated decision-making:** ExactJSON does not conduct automated decision-making or profiling producing legal or similarly significant effects on individuals (`Art. 22` GDPR).",
    "- **Supervisory Authority:** You have the right to lodge a complaint with the Dutch Data Protection Authority (**Autoriteit Persoonsgegevens**, https://www.autoriteitpersoonsgegevens.nl).",
    "",
    "## 6. Data Controller",
    ...buildImprintMarkdownLines(imprint),
    "",
    `Terms: ${baseUrl}/terms · Data Sources: ${baseUrl}/attributions`,
    "",
  ].join("\n");
}

export function renderPrivacyHtml(baseUrl: string, imprint: OperatorImprint): string {
  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Legal · Zero Accounts · Zero Cookies</span>
      </div>
      <h1 class="page-title">Privacy Policy</h1>
      <p class="lead">
        ${escapeHtml(SERVICE_NAME)} requires no accounts, sets no cookies, and logs only the minimum transaction metadata required to settle paid requests and meet Dutch bookkeeping law.
      </p>
      ${renderLegalHubNav(baseUrl, "/privacy")}
    </section>

    <section class="spec-cell swiss-section legal-summary">
      <span class="coord ok">In plain English</span>
      <h2>Privacy at a glance</h2>
      <div class="legal-summary-grid">
        <div class="legal-summary-item">
          <strong>No tracking or raw IPs</strong>
          <p>Zero user accounts, zero cookies, zero third-party analytics, and zero raw IP addresses stored in D1.</p>
        </div>
        <div class="legal-summary-item">
          <strong>Scrubbed &amp; auto-pruned</strong>
          <p>Sensitive query inputs are scrubbed before logging; unpaid quotes delete in 7 days and errors in 14–90 days.</p>
        </div>
        <div class="legal-summary-item">
          <strong>Minimal fiscal records</strong>
          <p>Settled paid calls keep only wallet address, tx hash, price, and coarse country code for statutory bookkeeping.</p>
        </div>
        <div class="legal-summary-item">
          <strong>EU GDPR rights</strong>
          <p>Email <a href="mailto:${escapeHtml(imprint.email)}">${escapeHtml(imprint.email)}</a> anytime for access, correction, erasure, or privacy questions.</p>
        </div>
      </div>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell legal-prose">
        <span class="coord ok">01 · Privacy by design</span>
        <h2>Zero cookies &amp; strict browser isolation</h2>
        <p>${escapeHtml(SERVICE_NAME)} requires no signups, passwords, API keys, or billing profiles. Public pages set zero cookies, load zero third-party analytics or ad scripts, enforce <code>Content-Security-Policy: default-src 'none'</code>, and disable powerful browser APIs via <code>Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()</code>.</p>
        <p>Your optional Stark Paper / Carbon theme selection is stored solely in local browser storage on your device.</p>
      </div>
      <div class="spec-cell legal-prose">
        <span class="coord">02 · Data processed &amp; legal bases</span>
        <h2>What we store — and why</h2>
        <ul class="clean-list">
          <li><strong>Settled x402 transactions (<code>SETTLED</code> rows):</strong> Endpoint path, scrubbed non-PII target label, HTTP status, USD price, public Base wallet address (<code>payer_address</code>), Base tx hash (<code>tx_hash</code>), transport (<code>http</code>/<code>mcp</code>), latency, and coarse Cloudflare edge ISO-2 country indicator (<code>payer_country</code>; raw IPs are never saved to D1). Processed for contract performance and Dutch fiscal accounting / EU VAT threshold tracking (GDPR Art. 6(1)(b)–(c), Art. 52(4) AWR, Art. 59c Directive 2006/112/EC).</li>
          <li><strong>Unpaid quotes &amp; error diagnostics:</strong> Endpoint path, HTTP status, error code, latency, and transport. Raw query parameters are never logged on unpaid <code>402</code> or rejected <code>400</code> requests; street addresses (<code>addr:us_redacted</code>), coordinates (coarsened to <code>0.1°</code> / ~11 km), free-text entity queries (<code>entity:query</code>), and EU VAT/IBAN numbers (<code>vat:&lt;CC&gt;</code>, <code>iban:&lt;CC&gt;</code>) are scrubbed before writing. Processed under legitimate interest in abuse prevention and reliability (GDPR Art. 6(1)(f)).</li>
        </ul>
      </div>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell surface legal-prose">
        <span class="coord">03 · Sub-processors &amp; transfers</span>
        <h2>Infrastructure &amp; settlement partners</h2>
        <ul class="clean-list">
          <li><strong>Cloudflare, Inc.</strong> (Workers edge compute &amp; D1 database): certified active participant in the EU-U.S. Data Privacy Framework (DPF), supplemented by Cloudflare's DPA and EU Standard Contractual Clauses.</li>
          <li><strong>Coinbase, Inc. / Coinbase Developer Platform (CDP)</strong> (x402 facilitator verifying and settling EIP-3009 Base USDC transfers): governed by Coinbase's DPA and EU Standard Contractual Clauses (GDPR Art. 46(2)(c)).</li>
          <li><strong>Public Base Blockchain (<code>eip155:8453</code>):</strong> Settled USDC authorizations are recorded publicly on Base by protocol design.</li>
        </ul>
      </div>
      <div class="spec-cell surface legal-prose">
        <span class="coord ok">04 · Retention schedule</span>
        <h2>Automated daily deletion</h2>
        <dl class="legal-dl">
          <dt>Unpaid <code>402</code> quotes</dt><dd>Deleted daily after <strong>7 days</strong> (high-frequency HTTP probes are sampled and rate-limited)</dd>
          <dt><code>VERIFY_FAILED</code> rows</dt><dd>Deleted daily after <strong>14 days</strong></dd>
          <dt>Client / pause errors (<code>400/404/405/503</code>)</dt><dd>Deleted daily after <strong>30 days</strong></dd>
          <dt>Post-verify disconnects &amp; server errors (<code>408/500/502</code>)</dt><dd>Deleted daily after <strong>90 days</strong> (pre-verify disconnects log zero rows)</dd>
          <dt>Paid fiscal records (<code>SETTLED</code>)</dt><dd>Retained <strong>7 years</strong> (Dutch Art. 52(4) AWR; or <strong>10 years</strong> under Art. 369k VAT Directive if EU OSS applies)</dd>
        </dl>
      </div>
    </section>

    <section class="grid-2 no-bottom-border">
      <div class="spec-cell legal-prose">
        <span class="coord">05 · Your rights &amp; on-chain limits</span>
        <h2>GDPR rights &amp; supervisory authority</h2>
        <p>Under GDPR Articles 15–22 you may request access, rectification, erasure, restriction, portability, or object to legitimate-interest processing via <a href="mailto:${escapeHtml(imprint.email)}">${escapeHtml(imprint.email)}</a>. ${escapeHtml(SERVICE_NAME)} performs no automated profiling (Art. 22).</p>
        <p><strong>Blockchain &amp; statutory retention:</strong> Off-chain D1 fiscal rows required by Dutch Art. 52(4) AWR / Art. 369k VAT Directive are exempt from early erasure under GDPR Art. 17(3)(b) (consistent with EDPB Guidelines 02/2025 v2.0). ${escapeHtml(SERVICE_NAME)} does not operate public Base L2 validators and cannot alter or erase confirmed on-chain transactions.</p>
        <p><strong>Supervisory authority:</strong> You may lodge a complaint with the Dutch Data Protection Authority — <a href="https://www.autoriteitpersoonsgegevens.nl" target="_blank" rel="noopener noreferrer"><span lang="nl">Autoriteit Persoonsgegevens</span> (AP) ↗</a>.</p>
      </div>
      <div class="spec-cell legal-prose">
        <span class="coord">06 · Data controller</span>
        <h2>Controller &amp; privacy contact</h2>
        ${renderImprintDlHtml(imprint)}
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: `Privacy Policy — ${SERVICE_NAME}`,
    description:
      "ExactJSON Privacy Policy: zero accounts or cookies, scrubbed D1 logs, Cloudflare & CDP safeguards, automated retention pruning, and EU GDPR rights.",
    canonicalPath: "/privacy",
    activeNav: "/privacy",
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, false),
    mainHtml,
  });
}

export function buildAttributionsMarkdown(baseUrl: string): string {
  const rows = UPSTREAM_ATTRIBUTIONS.map(
    (entry) =>
      `### ${entry.provider}\n- **Packs:** ${entry.packs.join(", ")}\n- **License:** [${entry.license}](${entry.licenseUrl})\n- **Source:** ${entry.sourceUrl}\n- **Required Notice:** ${entry.notice}\n`,
  );

  return [
    `# Data Sources & Attributions — ${SERVICE_NAME} (v${SERVICE_VERSION})`,
    "",
    `Canonical URL: ${baseUrl}/attributions`,
    "",
    "ExactJSON queries primary public registries, government agencies, scientific indexes, and public protocol APIs. Every paid response includes the exact applicable upstream notices inside `metadata.attributions`. ExactJSON is an independent software service and is not affiliated with, endorsed by, or certified by any upstream agency or provider listed below.",
    "",
    ...rows,
    `Terms: ${baseUrl}/terms · Privacy: ${baseUrl}/privacy`,
    "",
  ].join("\n");
}

export function renderAttributionsHtml(baseUrl: string, imprint: OperatorImprint): string {
  const rowsHtml = UPSTREAM_ATTRIBUTIONS.map((entry) => {
    const packsHtml = entry.packs
      .map(
        (pack) =>
          `<span class="pack-chip" data-pack="${escapeHtml(pack)}"><span class="pack-dot" aria-hidden="true"></span>${escapeHtml(pack)}</span>`,
      )
      .join(" ");

    return `<tr>
      <th scope="row" class="ep-cell">
        <cite class="legal-cite"><a href="${escapeHtml(entry.sourceUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(entry.provider)} ↗</a></cite>
        <div>${packsHtml}</div>
      </th>
      <td><a href="${escapeHtml(entry.licenseUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(entry.license)} ↗</a></td>
      <td>${escapeHtml(entry.notice)}</td>
    </tr>`;
  }).join("\n");

  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>Legal · ${UPSTREAM_ATTRIBUTIONS.length} Primary Sources</span>
        <span class="sig-badge">Returned in metadata.attributions</span>
      </div>
      <h1 class="page-title">Data Sources &amp; Attributions</h1>
      <p class="lead">
        Every ${escapeHtml(SERVICE_NAME)} endpoint distills live primary registries, scientific databases, and open-data feeds. Required source notices are also included dynamically in each paid response under <code>metadata.attributions</code>.
      </p>
      ${renderLegalHubNav(baseUrl, "/attributions")}
    </section>

    <section class="swiss-section no-bottom-border" aria-labelledby="attributions-table-heading">
      <div class="section-bar">
        <h2 id="attributions-table-heading" class="section-title">Upstream licenses &amp; required notices</h2>
        <span class="coord">Independent service · No upstream endorsement</span>
      </div>
      <div tabindex="0" role="region" aria-labelledby="attributions-table-heading" class="table-wrap">
        <table>
          <caption class="visually-hidden">ExactJSON upstream open-data providers, licenses, and attribution notices</caption>
          <thead>
            <tr>
              <th scope="col">Upstream Provider &amp; Pack</th>
              <th scope="col">License / Terms</th>
              <th scope="col">Attribution &amp; Non-Endorsement Notice</th>
            </tr>
          </thead>
          <tbody>
            ${rowsHtml}
          </tbody>
        </table>
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: `Data Sources & Attributions — ${SERVICE_NAME}`,
    description:
      "Complete open-data licenses, copyright notices, and non-endorsement attributions for all upstream registries and scientific databases powering ExactJSON.",
    canonicalPath: "/attributions",
    activeNav: "/attributions",
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, false),
    mainHtml,
  });
}
