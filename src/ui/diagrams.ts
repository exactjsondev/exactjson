import { UPSTREAM_ATTRIBUTIONS } from "../config/attributions";
import { escapeHtml } from "./escape";

// IMPORTANT: Never import @x402/* or @coinbase/x402 in src/ui/* to keep GET / cold starts < 10ms.

const TRUST_STRIP_SOURCES: ReadonlyArray<{ name: string; domain: string }> = [
  { name: "OSV.dev & deps.dev", domain: "OSS Supply Chain" },
  { name: "CISA KEV & EPSS", domain: "CVE Triage" },
  { name: "EU Commission VIES", domain: "VAT Registry" },
  { name: "GLEIF LEI & SEC EDGAR", domain: "Entity KYB" },
  { name: "Hyperliquid L2", domain: "Perps & Orderbooks" },
  { name: "U.S. Treasury & NY Fed", domain: "USD Liquidity" },
  { name: "FAA NAS & NOAA", domain: "Aviation & Space" },
  { name: "Crossref & DataCite", domain: "Citations" },
  { name: "ClinicalTrials.gov", domain: "Biotech Trials" },
  { name: "NIH PubChem & ECHA", domain: "Chemical GHS" },
];

export function renderPrimarySourceStrip(baseUrl: string): string {
  const safeBase = escapeHtml(baseUrl);
  const items = TRUST_STRIP_SOURCES.map(
    (src) =>
      `<li class="source-pill"><span class="source-pill-name">${escapeHtml(src.name)}</span><span class="source-pill-domain">${escapeHtml(src.domain)}</span></li>`,
  ).join("");

  return `<section class="portal-band band-subtle" aria-labelledby="trust-strip-heading">
    <div class="portal-container">
      <div class="trust-strip">
        <div class="trust-strip-head">
          <h2 id="trust-strip-heading" class="trust-strip-title">Direct primary registries — zero scraped blogs</h2>
          <a class="inline-link" href="${safeBase}/attributions">All ${UPSTREAM_ATTRIBUTIONS.length} sources &amp; licenses →</a>
        </div>
        <ul class="source-pill-list" role="list">${items}</ul>
      </div>
    </div>
  </section>`;
}

export function renderProtocolFlowDiagram(networkLabel: string): string {
  const safeNet = escapeHtml(networkLabel);

  return `<div class="protocol-flow-card" role="region" aria-label="How x402 V2 pay-only-on-success settlement works">
    <div class="protocol-flow-head">
      <div>
        <span class="coord ok">x402 V2 · ${safeNet}</span>
        <h3 class="protocol-flow-title">How payment &amp; settlement flow on every call</h3>
      </div>
      <span class="sig-badge ok"><span class="sig-dot ok" aria-hidden="true"></span>No API keys · $0 ETH gas</span>
    </div>

    <ol class="flow-steps" aria-label="Settlement sequence">
      <li class="flow-step">
        <div class="flow-step-top">
          <span class="flow-step-num">01</span>
          <span class="flow-step-tag">Request</span>
        </div>
        <h4>Agent sends standard GET</h4>
        <p>Call any <code>/v1/*</code> route or MCP tool with zero signup, cookies, or bearer tokens.</p>
        <code class="flow-step-wire">GET /v1/oss/package-audit</code>
      </li>
      <li class="flow-arrow" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>
      </li>
      <li class="flow-step">
        <div class="flow-step-top">
          <span class="flow-step-num">02</span>
          <span class="flow-step-tag tag-quote">HTTP 402 · $0.00</span>
        </div>
        <h4>Edge quotes exact price</h4>
        <p>Cloudflare Worker returns <code>PAYMENT-REQUIRED</code> quoting Base USDC terms before signing.</p>
        <code class="flow-step-wire">$0.005–$0.015 · eip155:8453</code>
      </li>
      <li class="flow-arrow" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>
      </li>
      <li class="flow-step">
        <div class="flow-step-top">
          <span class="flow-step-num">03</span>
          <span class="flow-step-tag">Local EIP-3009</span>
        </div>
        <h4>Client signs under cap</h4>
        <p><code>@x402/fetch</code>, <code>x402</code> Python, or <code>exactjson-mcp</code> signs gaslessly under <code>$0.05</code>.</p>
        <code class="flow-step-wire">PAYMENT-SIGNATURE: base64</code>
      </li>
      <li class="flow-arrow" aria-hidden="true">
        <svg viewBox="0 0 24 24" width="18" height="18" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M5 12h14"/><path d="m13 6 6 6-6 6"/></svg>
      </li>
      <li class="flow-step flow-step-ok">
        <div class="flow-step-top">
          <span class="flow-step-num">04</span>
          <span class="flow-step-tag tag-ok">HTTP 200 · Settled</span>
        </div>
        <h4>~2 KB JSON + receipt</h4>
        <p>Primary registries queried, math computed in code, and on-chain receipt returned in header.</p>
        <code class="flow-step-wire">PAYMENT-RESPONSE: tx_hash</code>
      </li>
    </ol>

    <div class="flow-fail-closed" role="note">
      <div class="flow-fail-badge">
        <svg viewBox="0 0 24 24" width="16" height="16" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round" aria-hidden="true"><path d="M12 3l7 3v5c0 4.8-3 8.6-7 10-4-1.4-7-5.2-7-10V6l7-3z"/><path d="m9.5 12 1.8 1.8 3.7-3.8"/></svg>
        <span>Fail-closed guarantee</span>
      </div>
      <p>Invalid inputs (<code>400</code>), missing targets (<code>404</code>), wrong methods (<code>405</code>), offline primary sources (<code>502</code>), and pauses (<code>503</code>) bypass settlement and always charge <strong>$0.00</strong>.</p>
    </div>
  </div>`;
}
