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
    legalName:
      legalName ??
      `${SERVICE_NAME} (Dutch sole proprietorship registration pending; paid mainnet settlement is disabled via HTTP 503 until statutory entity details are published)`,
    address:
      address ??
      `Netherlands (registered business establishment address published upon KvK registration; paid mainnet settlement disabled until configured — contact ${CONTACT_EMAIL})`,
    kvkNumber,
    vatId,
    email: CONTACT_EMAIL,
    securityEmail: SECURITY_EMAIL,
    secondContactLabel: secondContactUrl.includes("github.com")
      ? "GitHub Issues (direct electronic channel)"
      : secondContactUrl,
    secondContactUrl,
    isRegistered: Boolean(legalName && kvkNumber && address),
  };
}

function renderImprintDlHtml(imprint: OperatorImprint): string {
  const kvkRow = imprint.kvkNumber
    ? `<dt>Chamber of Commerce (KvK)</dt><dd><code>${escapeHtml(imprint.kvkNumber)}</code></dd>`
    : `<dt>Chamber of Commerce (KvK)</dt><dd>Pending commercial registration (paid mainnet settlement is technically disabled via HTTP <code>503</code> until configured; free <code>$0.00</code> discovery &amp; unpaid <code>402</code> dry-runs remain open)</dd>`;
  const vatRow = imprint.vatId
    ? `<dt>VAT ID (btw-id)</dt><dd><code>${escapeHtml(imprint.vatId)}</code></dd>`
    : "";

  return `<dl class="legal-dl">
    <dt>Trade Name</dt><dd>${escapeHtml(imprint.tradeName)}</dd>
    <dt>Operator / Legal Entity</dt><dd>${escapeHtml(imprint.legalName)}</dd>
    <dt>Establishment &amp; Address</dt><dd>${escapeHtml(imprint.address)}</dd>
    ${kvkRow}
    ${vatRow}
    <dt>Primary Contact</dt><dd><a href="mailto:${escapeHtml(imprint.email)}">${escapeHtml(imprint.email)}</a></dd>
    <dt>Security Disclosures</dt><dd><a href="mailto:${escapeHtml(imprint.securityEmail)}">${escapeHtml(imprint.securityEmail)}</a></dd>
    <dt>Second Electronic Channel</dt><dd><a href="${escapeHtml(imprint.secondContactUrl)}" target="_blank" rel="noopener noreferrer">${escapeHtml(imprint.secondContactLabel)} ↗</a></dd>
  </dl>`;
}

export function buildTermsMarkdown(baseUrl: string, imprint: OperatorImprint): string {
  return [
    `# ${SERVICE_NAME} Terms of Service (v${SERVICE_VERSION})`,
    "",
    `Canonical URL: ${baseUrl}/terms · Downloadable durable copy (Art. 6:234(2) Dutch Civil Code): ${baseUrl}/terms.md (or request \`${baseUrl}/terms\` with \`Accept: text/markdown\`).`,
    "",
    "## 1. Operator Information (Art. 3:15d Dutch Civil Code)",
    `- **Trade Name:** ${imprint.tradeName}`,
    `- **Operator / Legal Entity:** ${imprint.legalName}`,
    `- **Establishment / Postal Address:** ${imprint.address}`,
    `- **KvK Number:** ${imprint.kvkNumber ?? "Pending commercial registration (paid mainnet settlement disabled via HTTP 503 until configured)"}`,
    ...(imprint.vatId ? [`- **VAT ID (btw-id):** ${imprint.vatId}`] : []),
    `- **Email:** ${imprint.email} · **Security:** ${imprint.securityEmail}`,
    `- **Second Rapid Electronic Channel:** ${imprint.secondContactUrl}`,
    "",
    "## 2. Commercial B2B Scope & Immediate Digital Performance",
    "- ExactJSON is offered strictly to businesses, developers, researchers, and automated software systems acting in a professional or commercial capacity (B2B).",
    "- By submitting an x402 payment authorization (`PAYMENT-SIGNATURE`) to any `/v1/*` endpoint or MCP tool, you represent that you are acting in a professional capacity and accept these Terms.",
    "- If mandatory consumer protection law nevertheless applies in a specific jurisdiction, you expressly consent to immediate digital delivery upon submitting a signed x402 payment authorization and acknowledge that any statutory 14-day right of withdrawal expires upon delivery of an HTTP `200` JSON payload (`Art. 6:230p(d)` & `(g)` Dutch Civil Code, with durable Terms available at `/terms.md` and verifiable settlement receipts on Base).",
    "",
    "## 3. Pay-Per-Call Settlement, VAT & Client Spend Controls",
    "- Paid endpoints quote exact per-call prices ($0.005–$0.015 USDC on Base Mainnet `eip155:8453`, **exclusive of VAT / excl. btw where applicable**, per `Art. 3:15d(2)` Dutch Civil Code) in HTTP `402` responses (`PAYMENT-REQUIRED` header).",
    "- **Pay-only-on-success:** Only HTTP `200` responses settle payment. HTTP `400`, `402`, `404`, `405`, `502`, and `503` responses settle `$0.00`.",
    "- Payments are signed locally via gasless EIP-3009 authorizations. ExactJSON never custodies user funds or private keys. You are solely responsible for securing your signing keys and setting client-side spend caps (such as `MAX_PAYMENT_USD`).",
    "",
    "## 4. Informational Nature & Prohibited High-Risk Uses",
    "- All ExactJSON endpoints provide read-only, distilled informational metadata derived from third-party public registries, scientific databases, and public APIs.",
    "- ExactJSON outputs are **not** financial, investment, legal, tax, VAT reverse-charge, medical, clinical, aviation, maritime, or safety advice or certification.",
    "- **Prohibited Uses:** You must NOT use ExactJSON as a sole, primary, or unverified operational trigger for: (a) flight dispatch, aviation navigation, drone BVLOS clearance, or maritime pilot/berthing/crane decisions; (b) clinical, medical, diagnostic, or prescribing decisions; (c) legal, tax, or product-safety certification; or (d) high-risk AI systems or safety components under `Art. 6(1)-(2)`, `Annex I`, or `Annex III` of the EU AI Act (`Regulation (EU) 2024/1689`), any integration triggering third-party supplier agreement obligations under `Art. 25(4)` of the EU AI Act without a separate written agreement, or automated decisions producing legal effects on natural persons.",
    "",
    "## 5. Third-Party Data Sources, Open-Data Carve-Out & Attribution Flowdown",
    `- Third-party upstream licenses and mandatory attributions are published at ${baseUrl}/attributions and returned in every paid response under \`metadata.attributions\`.`,
    "- **Attribution Flowdown:** If you store, display, or redistribute ExactJSON outputs, you must preserve all upstream copyright notices, license links, and non-endorsement statements in `metadata.attributions`.",
    "- **Open-Data Carve-Out:** ExactJSON imposes no additional proprietary restrictions on underlying U.S. public-domain, CC0, CC BY 4.0, OGL v3.0, or Federal Reserve Bank of New York upstream content beyond those respective upstream terms.",
    "- **World Bank Datasets:** Downstream use of World Bank indicators returned by `/v1/macro/country-risk` is subject to the World Bank Terms of Use for Datasets (https://www.worldbank.org/ext/en/legal/terms-conditions/datasets).",
    "",
    "## 6. Availability, Versioning & Qualified Deprecation",
    "- ExactJSON is provided on an 'as-is' and 'as-available' basis without uptime or completeness guarantees. When primary upstreams fail, ExactJSON fails closed with HTTP `502` (`$0.00` charged).",
    "- Additive fields under `/v1/*` are non-breaking. For planned breaking schema changes, ExactJSON targets 90 days advance notice under a new major prefix (`/v2/*`) with `Deprecation` and `Sunset` headers — except where immediate modification, suspension, or retirement is required due to upstream outages, third-party terms/licensing changes, security vulnerabilities, or legal/regulatory obligations.",
    "",
    "## 7. Limitation of Liability & Mandatory Statutory Carve-Outs",
    "- To the maximum extent permitted by law, ExactJSON's aggregate liability arising out of or relating to the service over any 12-month period is capped at the greater of (i) total fees actually paid by you to ExactJSON in that 12-month period or (ii) EUR 100.",
    "- ExactJSON is not liable for indirect, incidental, consequential, or lost-profit damages, or for inaccuracies, delays, or omissions in third-party upstream feeds.",
    "- **Mandatory Law Carve-Outs:** Nothing in these Terms limits or excludes liability that cannot lawfully be excluded under Dutch or EU law, including intent (*opzet*) or deliberate recklessness (*bewuste roekeloosheid*) under `Art. 6:248(2)` Dutch Civil Code, or mandatory statutory liability toward injured natural persons under `Art. 15` of Directive `(EU) 2024/2853`.",
    "- **Micro/Small-Enterprise Software Component Recourse Waiver (`Art. 12(2)` Directive `(EU) 2024/2853`):** For products placed on the market or put into service after 8 December 2026, where ExactJSON qualifies as a microenterprise or small enterprise under `Art. 12(2)` of Directive `(EU) 2024/2853`, commercial manufacturers and integrators embedding ExactJSON into downstream products contractually waive their **statutory right of recourse** under `Art. 12(1)` and `Art. 14` against ExactJSON to the fullest extent permitted by applicable law.",
    "",
    "## 8. Governing Law & Jurisdiction",
    "- These Terms and any non-contractual obligations arising from them are governed exclusively by the laws of the Netherlands, excluding the UN Convention on Contracts for the International Sale of Goods (CISG).",
    "- Any dispute shall be submitted exclusively to the competent court in Amsterdam, the Netherlands (`Rechtbank Amsterdam`), subject to any mandatory statutory venue rules.",
    "",
    `Privacy Policy: ${baseUrl}/privacy · Data Attributions: ${baseUrl}/attributions`,
    "",
  ].join("\n");
}

export function renderTermsHtml(baseUrl: string, imprint: OperatorImprint): string {
  const safeBase = escapeHtml(baseUrl);
  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>B2B API Terms · v${escapeHtml(SERVICE_VERSION)}</span>
        <span class="sig-badge">Dutch Law · Downloadable Markdown</span>
      </div>
      <h1 class="page-title">Terms of Service</h1>
      <p class="lead">
        These Terms govern access to ${escapeHtml(SERVICE_NAME)} HTTP APIs, Remote Streamable HTTP MCP endpoints, and client tooling. Download a durable plain-text copy at <a href="${safeBase}/terms.md" download="exactjson-terms-v${escapeHtml(SERVICE_VERSION)}.md"><code>/terms.md</code></a> (or request <code>${safeBase}/terms</code> with <code>Accept: text/markdown</code>, Art. 6:234(2) Dutch Civil Code).
      </p>
      <div class="btn-row">
        <a class="swiss-btn primary" href="${safeBase}/terms.md" download="exactjson-terms-v${escapeHtml(SERVICE_VERSION)}.md">Download Terms (.md)</a>
        <a class="swiss-btn" href="${safeBase}/privacy">Privacy Policy</a>
        <a class="swiss-btn" href="${safeBase}/attributions">Data Attributions</a>
        <a class="swiss-btn" href="${safeBase}/contact">Contact</a>
      </div>
    </section>

    <section class="swiss-section grid-2" aria-labelledby="terms-imprint-heading">
      <div class="spec-cell surface legal-prose">
        <span class="coord">01 · Art. 3:15d Dutch Civil Code</span>
        <h2 id="terms-imprint-heading">Operator identity</h2>
        ${renderImprintDlHtml(imprint)}
      </div>
      <div class="spec-cell surface legal-prose">
        <span class="coord">02 · Commercial B2B scope</span>
        <h2>Business use &amp; immediate performance</h2>
        <p>${escapeHtml(SERVICE_NAME)} is offered strictly for professional, commercial, developer, and research integrations (B2B). By submitting a signed x402 payment authorization (<code>PAYMENT-SIGNATURE</code>), you confirm that you act in a professional capacity and accept these Terms.</p>
        <p>Where mandatory consumer law applies despite this restriction, submitting a signed x402 payment authorization constitutes express consent to immediate digital delivery and acknowledgement that any statutory 14-day withdrawal right expires upon HTTP <code>200</code> delivery (Art. 6:230p(d) &amp; (g) Dutch Civil Code, with durable Terms at <a href="${safeBase}/terms.md">/terms.md</a> and verifiable Base settlement receipts).</p>
      </div>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell legal-prose">
        <span class="coord ok">03 · Settlement rules</span>
        <h2>Pay-only-on-success, VAT &amp; spend caps</h2>
        <ul class="clean-list">
          <li><strong>Transparent pricing (excl. VAT):</strong> Every paid <code>/v1/*</code> route quotes exact Base Mainnet USDC terms ($0.005–$0.015, <strong>exclusive of VAT / excl. btw where applicable</strong>, Art. 3:15d(2) BW) in HTTP <code>402</code> headers before signing.</li>
          <li><strong>HTTP 200 settlement only:</strong> <code>400</code>, <code>402</code>, <code>404</code>, <code>405</code>, <code>502</code>, and <code>503</code> responses never settle ($0.00 charged).</li>
          <li><strong>Non-custodial signing:</strong> EIP-3009 authorizations sign locally on your machine. You are responsible for key security and client spend caps (e.g., <code>MAX_PAYMENT_USD</code>).</li>
        </ul>
      </div>
      <div class="spec-cell legal-prose">
        <span class="coord warn">04 · Prohibited uses</span>
        <h2>Informational data — not operational clearance</h2>
        <p>Responses are read-only summaries of third-party public registries and APIs, not financial, legal, tax, medical, aviation, maritime, or safety advice.</p>
        <ul class="clean-list">
          <li><strong>No life-safety or navigation clearance:</strong> Never use outputs as a sole or primary gate for flight dispatch, drone BVLOS, maritime berthing/pilot/crane ops, or lab safety.</li>
          <li><strong>No clinical or compliance certification:</strong> Always verify with primary agencies, official Safety Data Sheets (SDS), and qualified counsel or clinicians.</li>
          <li><strong>No EU AI Act high-risk use:</strong> Prohibited in Art. 6 / Annex I / Annex III EU AI Act high-risk systems or safety components, any integration triggering Art. 25(4) supplier obligations without a separate written agreement, or automated decisions producing legal effects on individuals.</li>
        </ul>
      </div>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell surface legal-prose">
        <span class="coord">05 · Upstream terms &amp; open data</span>
        <h2>Third-party attributions &amp; flowdown</h2>
        <ul class="clean-list">
          <li><strong>Attribution flowdown:</strong> Every paid response lists required upstream notices in <code>metadata.attributions</code> (full directory at <a href="${safeBase}/attributions">/attributions</a>). Preserve these notices if you display or redistribute derived outputs.</li>
          <li><strong>Open-data carve-out:</strong> ${escapeHtml(SERVICE_NAME)} imposes no additional proprietary restrictions on underlying U.S. public-domain, CC0, CC BY 4.0, OGL v3.0, or New York Fed upstream content beyond their respective source terms.</li>
          <li><strong>World Bank Dataset Terms:</strong> Downstream use of World Bank WDI/WGI metrics is governed by the <a href="https://www.worldbank.org/ext/en/legal/terms-conditions/datasets" target="_blank" rel="noopener noreferrer">World Bank Terms of Use for Datasets ↗</a>.</li>
        </ul>
      </div>
      <div class="spec-cell surface legal-prose">
        <span class="coord">06 · Availability &amp; versioning</span>
        <h2>Best-effort SLA &amp; qualified deprecation</h2>
        <p>${escapeHtml(SERVICE_NAME)} is provided on an &ldquo;as-is&rdquo; and &ldquo;as-available&rdquo; basis. When a primary upstream fails, endpoints fail closed with HTTP <code>502</code> ($0.00 charged).</p>
        <p>Additive fields under <code>/v1/*</code> are non-breaking. Planned breaking changes ship under a new major prefix (<code>/v2/*</code>) with 90 days advance notice where reasonably practicable — excluding urgent changes or removals driven by upstream outages, third-party terms/licensing changes, security advisories, or legal requirements.</p>
      </div>
    </section>

    <section class="grid-2 no-bottom-border">
      <div class="spec-cell legal-prose">
        <span class="coord">07 · Liability &amp; statutory carve-outs</span>
        <h2>Limitation of liability</h2>
        <p>Aggregate liability over any 12-month period is capped at the greater of fees you paid to ${escapeHtml(SERVICE_NAME)} in that 12-month period or EUR 100. Indirect, consequential, and lost-profit damages are excluded to the maximum extent permitted by law.</p>
        <p><strong>Statutory carve-outs:</strong> Nothing here excludes or limits liability that cannot legally be excluded under Dutch or EU law, including intent (<em>opzet</em>) or deliberate recklessness (<em>bewuste roekeloosheid</em>, Art. 6:248(2) Dutch Civil Code), or mandatory statutory liability toward injured natural persons under Art. 15 of Directive (EU) 2024/2853. For products placed on the market after 8 December 2026, where ${escapeHtml(SERVICE_NAME)} qualifies as a microenterprise or small enterprise under Art. 12(2) of Directive (EU) 2024/2853, commercial manufacturers and integrators contractually waive their statutory right of recourse under Art. 12(1) and Art. 14 against ${escapeHtml(SERVICE_NAME)}.</p>
      </div>
      <div class="spec-cell legal-prose">
        <span class="coord">08 · Governing law</span>
        <h2>Dutch law &amp; forum</h2>
        <p>These Terms and any non-contractual obligations arising from use of ${escapeHtml(SERVICE_NAME)} are governed exclusively by the laws of the Netherlands, excluding the UN CISG.</p>
        <p>Disputes shall be brought exclusively before the competent court in Amsterdam, the Netherlands (<em>Rechtbank Amsterdam</em>), without prejudice to mandatory statutory venue rules.</p>
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: `Terms of Service — ${SERVICE_NAME}`,
    description:
      "ExactJSON Terms of Service: B2B x402 API scope, pay-only-on-success settlement, prohibited high-risk uses, upstream attribution flowdown, liability cap with Dutch/EU statutory carve-outs, and Dutch governing law.",
    canonicalPath: "/terms",
    activeNav: "/terms",
    imprint,
    jsonLd: renderBrandJsonLd(baseUrl, false),
    mainHtml,
  });
}

export function buildPrivacyMarkdown(baseUrl: string, imprint: OperatorImprint): string {
  return [
    `# Privacy Policy — ${SERVICE_NAME} (GDPR Art. 13)`,
    "",
    `Canonical URL: ${baseUrl}/privacy`,
    "",
    "## 1. Data Controller Identity (GDPR Art. 13(1)(a))",
    `- **Controller:** ${imprint.legalName}`,
    `- **Trade Name:** ${imprint.tradeName}`,
    `- **Address:** ${imprint.address}`,
    ...(imprint.kvkNumber ? [`- **KvK Number:** ${imprint.kvkNumber}`] : []),
    ...(imprint.vatId ? [`- **VAT ID (btw-id):** ${imprint.vatId}`] : []),
    `- **Privacy Contact:** ${imprint.email}`,
    "",
    "## 2. Zero Accounts, Zero Tracking Cookies, Strict Browser Privacy",
    "- ExactJSON requires no user accounts, login credentials, API keys, or billing profiles.",
    "- Public pages set zero cookies, load zero third-party analytics or ad scripts, serve all assets same-origin under `Content-Security-Policy: default-src 'none'`, and emit `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`.",
    "- Optional Stark Paper (light) vs Carbon (dark) theme preference is saved strictly in local browser storage on your device.",
    "",
    "## 3. Data Processed, Purposes & Legal Bases (GDPR Art. 13(1)(c)-(d))",
    "- **Settled x402 API transactions (`SETTLED` rows in Cloudflare D1):** Endpoint path, scrubbed non-PII target label, HTTP status, USD price, public Base payer wallet address (`payer_address`), Base settlement transaction hash (`tx_hash`), transport (`http` or `mcp`), latency, and coarse Cloudflare edge ISO-2 country indicator (`payer_country` derived from `request.cf.country`; raw IP addresses are never stored in D1). **Purposes & Bases:** contract performance (`Art. 6(1)(b)` GDPR) and Dutch statutory fiscal accounting & EU VAT threshold tracking (`Art. 6(1)(c)` GDPR; `Art. 52(4)` Dutch AWR & `Art. 59c` Directive `2006/112/EC`).",
    "- **Unpaid challenges & error diagnostics (`402`, `VERIFY_FAILED`, `4xx`/`5xx`):** Endpoint path, HTTP status, error code, latency, and transport. Raw unsanitized query strings are never stored on unpaid `402` or rejected `400` requests. Street addresses (`addr:us_redacted`), coordinates (coarsened to `0.1°` / ~11 km), free-text entity queries (`entity:query`), and EU VAT/IBAN numbers (`vat:<CC>`, `iban:<CC>`) are scrubbed before logging. **Legal Basis:** legitimate interest (`Art. 6(1)(f)` GDPR) in abuse prevention, rate limiting, and service reliability.",
    "",
    "## 4. Recipients & International Data Transfers (GDPR Art. 13(1)(e)-(f))",
    "- **Cloudflare, Inc.** (Workers compute, D1 database, network edge): certified active participant under the EU-U.S. Data Privacy Framework (DPF), supplemented by Cloudflare's Data Processing Addendum and EU Standard Contractual Clauses.",
    "- **Coinbase, Inc. / Coinbase Developer Platform (CDP)** (x402 payment facilitator verifying and settling EIP-3009 Base USDC authorizations): transfers governed by Coinbase's Data Processing Addendum and EU Standard Contractual Clauses (`Art. 46(2)(c)` GDPR).",
    "- **Public Base Blockchain (`eip155:8453`):** Settled USDC transfers are written publicly to the Base ledger by protocol design.",
    "",
    "## 5. Retention Schedule (GDPR Art. 13(2)(a))",
    "- `CHALLENGED_402` (unpaid price quotes): automatically pruned daily after **7 days**.",
    "- `VERIFY_FAILED` (invalid signatures): automatically pruned daily after **14 days**.",
    "- `UNSETTLED_ERROR` (`400`, `404`, `405`, `503`): automatically pruned daily after **30 days**.",
    "- `UNSETTLED_ERROR` (`500`, `502` server/upstream outages): automatically pruned daily after **90 days**.",
    "- `SETTLED` (paid fiscal receipts): retained **7 years** under Dutch fiscal recordkeeping law (`Art. 52(4)` AWR), or **10 years** under `Art. 369k` Directive `2006/112/EC` where EU One-Stop Shop (OSS) rules apply.",
    "",
    "## 6. Your Rights, On-Chain Limits & Supervisory Authority (GDPR Art. 13(2)(b)-(f))",
    `- Under GDPR Articles 15-22 you may request access, rectification, erasure, restriction, portability, or object to legitimate-interest processing by emailing ${imprint.email}.`,
    "- **Blockchain & statutory retention (EDPB Guidelines 02/2025 v2.0):** Off-chain D1 fiscal rows (`payer_address`, `tx_hash`, `payer_country`) are retained strictly under statutory fiscal duties (`Art. 52(4)` AWR / `Art. 369k` VAT Directive) and are exempt from early erasure under `Art. 17(3)(b)` GDPR. ExactJSON does not operate or control public Base L2 validators and cannot alter or erase confirmed on-chain transactions.",
    "- **Automated decision-making:** ExactJSON does not conduct automated decision-making or profiling producing legal or similarly significant effects on individuals (`Art. 22` GDPR).",
    "- **Supervisory Authority:** You have the right to lodge a complaint with the Dutch Data Protection Authority (**Autoriteit Persoonsgegevens**, https://www.autoriteitpersoonsgegevens.nl).",
    "",
    `Terms of Service: ${baseUrl}/terms · Data Attributions: ${baseUrl}/attributions`,
    "",
  ].join("\n");
}

export function renderPrivacyHtml(baseUrl: string, imprint: OperatorImprint): string {
  const safeBase = escapeHtml(baseUrl);
  const mainHtml = `
    <section class="spec-cell swiss-section page-hero">
      <div class="eyebrow-row">
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>GDPR Art. 13 · Zero Accounts · Zero Cookies</span>
      </div>
      <h1 class="page-title">Privacy Policy</h1>
      <p class="lead">
        ${escapeHtml(SERVICE_NAME)} collects the minimum data required to settle pay-per-call API requests and comply with Dutch fiscal law. No user accounts, no tracking cookies, no raw IP logs in D1, and automated daily pruning.
      </p>
      <div class="btn-row">
        <a class="swiss-btn" href="${safeBase}/terms">Terms of Service</a>
        <a class="swiss-btn" href="${safeBase}/attributions">Data Attributions</a>
      </div>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell surface legal-prose">
        <span class="coord">01 · GDPR Art. 13(1)(a)</span>
        <h2>Data controller</h2>
        ${renderImprintDlHtml(imprint)}
      </div>
      <div class="spec-cell surface legal-prose">
        <span class="coord ok">02 · Privacy by design</span>
        <h2>Zero cookies &amp; strict browser isolation</h2>
        <p>${escapeHtml(SERVICE_NAME)} requires no signups, passwords, API keys, or billing profiles. Public pages set zero cookies, load zero third-party analytics or ad scripts, enforce <code>Content-Security-Policy: default-src 'none'</code>, and disable powerful browser APIs via <code>Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()</code>.</p>
        <p>Your optional Stark Paper / Carbon theme selection is stored solely in local browser storage on your device.</p>
      </div>
    </section>

    <section class="swiss-section grid-2">
      <div class="spec-cell legal-prose">
        <span class="coord">03 · GDPR Art. 13(1)(c)–(d)</span>
        <h2>Data processed &amp; legal bases</h2>
        <ul class="clean-list">
          <li><strong>Settled x402 transactions (<code>SETTLED</code> rows):</strong> Endpoint path, scrubbed non-PII target label, HTTP status, USD price, public Base wallet address (<code>payer_address</code>), Base tx hash (<code>tx_hash</code>), transport (<code>http</code>/<code>mcp</code>), latency, and coarse Cloudflare edge ISO-2 country indicator (<code>payer_country</code>; raw IPs are never saved to D1). <strong>Bases:</strong> contract performance (Art. 6(1)(b) GDPR) and Dutch statutory accounting / EU VAT threshold tracking (Art. 6(1)(c) GDPR; Art. 52(4) AWR &amp; Art. 59c Directive 2006/112/EC).</li>
          <li><strong>Unpaid probes &amp; error diagnostics:</strong> Endpoint path, HTTP status, error code, latency, and transport. Raw query parameters are never logged on unpaid <code>402</code> or rejected <code>400</code> requests; street addresses (<code>addr:us_redacted</code>), coordinates (coarsened to <code>0.1°</code> / ~11 km), free-text entity queries (<code>entity:query</code>), and EU VAT/IBAN numbers (<code>vat:&lt;CC&gt;</code>, <code>iban:&lt;CC&gt;</code>) are scrubbed before writing. <strong>Basis:</strong> legitimate interest (Art. 6(1)(f) GDPR) in abuse prevention and reliability.</li>
        </ul>
      </div>
      <div class="spec-cell legal-prose">
        <span class="coord">04 · GDPR Art. 13(1)(e)–(f)</span>
        <h2>Sub-processors &amp; international transfers</h2>
        <ul class="clean-list">
          <li><strong>Cloudflare, Inc.</strong> (Workers edge compute &amp; D1 database): certified active participant in the EU-U.S. Data Privacy Framework (DPF), supplemented by Cloudflare's DPA and EU Standard Contractual Clauses.</li>
          <li><strong>Coinbase, Inc. / Coinbase Developer Platform (CDP)</strong> (x402 facilitator verifying and settling EIP-3009 Base USDC transfers): governed by Coinbase's DPA and EU Standard Contractual Clauses (Art. 46(2)(c) GDPR).</li>
          <li><strong>Public Base Blockchain (<code>eip155:8453</code>):</strong> Settled USDC authorizations are recorded publicly on Base by protocol design.</li>
        </ul>
      </div>
    </section>

    <section class="grid-2 no-bottom-border">
      <div class="spec-cell surface legal-prose">
        <span class="coord ok">05 · GDPR Art. 13(2)(a)</span>
        <h2>Automated retention schedule</h2>
        <dl class="legal-dl">
          <dt>Unpaid <code>402</code> challenges</dt><dd>Deleted daily after <strong>7 days</strong></dd>
          <dt><code>VERIFY_FAILED</code> rows</dt><dd>Deleted daily after <strong>14 days</strong></dd>
          <dt>Client / pause errors (<code>400/404/405/503</code>)</dt><dd>Deleted daily after <strong>30 days</strong></dd>
          <dt>Server / upstream errors (<code>500/502</code>)</dt><dd>Deleted daily after <strong>90 days</strong></dd>
          <dt>Paid fiscal records (<code>SETTLED</code>)</dt><dd>Retained <strong>7 years</strong> (Dutch Art. 52(4) AWR; or <strong>10 years</strong> under Art. 369k VAT Directive if EU OSS applies)</dd>
        </dl>
      </div>
      <div class="spec-cell surface legal-prose">
        <span class="coord">06 · GDPR Art. 13(2)(b)–(f)</span>
        <h2>Your rights &amp; on-chain immutability</h2>
        <p>Under GDPR Articles 15–22 you may request access, rectification, erasure, restriction, portability, or object to legitimate-interest processing via <a href="mailto:${escapeHtml(imprint.email)}">${escapeHtml(imprint.email)}</a>. ${escapeHtml(SERVICE_NAME)} performs no Art. 22 automated profiling.</p>
        <p><strong>Blockchain &amp; statutory retention (EDPB Guidelines 02/2025 v2.0):</strong> Off-chain D1 fiscal rows required by Dutch Art. 52(4) AWR / Art. 369k VAT Directive are exempt from early erasure under Art. 17(3)(b) GDPR. ${escapeHtml(SERVICE_NAME)} does not operate or control public Base L2 validators and cannot alter or erase confirmed on-chain transactions.</p>
        <p><strong>Supervisory authority:</strong> You may lodge a complaint with the Dutch Data Protection Authority — <a href="https://www.autoriteitpersoonsgegevens.nl" target="_blank" rel="noopener noreferrer">Autoriteit Persoonsgegevens (AP) ↗</a>.</p>
      </div>
    </section>`;

  return renderSwissShell({
    baseUrl,
    title: `Privacy Policy — ${SERVICE_NAME}`,
    description:
      "ExactJSON GDPR Art. 13 privacy policy: controller identity, zero cookies, scrubbed D1 telemetry, Cloudflare & Coinbase CDP transfer safeguards, 7d/14d/30d/90d/7yr retention schedule, and Autoriteit Persoonsgegevens rights.",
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
    `Terms of Service: ${baseUrl}/terms · Privacy Policy: ${baseUrl}/privacy`,
    "",
  ].join("\n");
}

export function renderAttributionsHtml(baseUrl: string, imprint: OperatorImprint): string {
  const safeBase = escapeHtml(baseUrl);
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
        <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>${UPSTREAM_ATTRIBUTIONS.length} Primary Sources</span>
        <span class="sig-badge">Emitted in metadata.attributions</span>
      </div>
      <h1 class="page-title">Data Sources &amp; Attributions</h1>
      <p class="lead">
        Every ${escapeHtml(SERVICE_NAME)} endpoint distills live primary registries, scientific databases, and open-data feeds. Applicable copyright, open-data license, and non-endorsement notices are also returned dynamically in each paid response under <code>metadata.attributions</code>.
      </p>
      <div class="btn-row">
        <a class="swiss-btn" href="${safeBase}/terms">Terms of Service</a>
        <a class="swiss-btn" href="${safeBase}/privacy">Privacy Policy</a>
        <a class="swiss-btn" href="${safeBase}/docs">API Docs</a>
      </div>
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
