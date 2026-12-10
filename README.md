# ExactJSON — Live, deterministic x402 APIs for AI agents

[![CI](https://github.com/exactjsondev/exactjson/actions/workflows/ci.yml/badge.svg)](https://github.com/exactjsondev/exactjson/actions/workflows/ci.yml)
[![npm version](https://img.shields.io/npm/v/exactjson-mcp)](https://www.npmjs.com/package/exactjson-mcp)
[![License: MIT](https://img.shields.io/badge/License-MIT-blue.svg)](https://github.com/exactjsondev/exactjson/blob/main/LICENSE)
[![ExactJSON MCP server](https://glama.ai/mcp/servers/exactjsondev/exactjson/badge)](https://glama.ai/mcp/servers/exactjsondev/exactjson)

**Website:** https://exactjson.com ([Quickstart](https://exactjson.com/setup) · [Docs](https://exactjson.com/docs) · [Pricing](https://exactjson.com/pricing) · [Terms](https://exactjson.com/terms) · [Privacy](https://exactjson.com/privacy) · [Attributions](https://exactjson.com/attributions)) · **Remote MCP:** `https://exactjson.com/mcp` · **Security MCP:** `https://exactjson.com/mcp/security` · **World MCP:** `https://exactjson.com/mcp/world` · **Commerce MCP:** `https://exactjson.com/mcp/commerce` · **Research MCP:** `https://exactjson.com/mcp/research` · **Stdio MCP:** `npx -y exactjson-mcp` · **x402scan:** [Listing](https://www.x402scan.com/server/fd682ffe-1911-48a2-9fee-1c7ac6eed7bc) · **X:** [@exactjson](https://x.com/exactjson) · **Security:** [SECURITY.md](SECURITY.md) (`security@exactjson.com`) · **Contact:** hello@exactjson.com

**Live facts and exact math, distilled to ~2 KB.** **ExactJSON** queries primary official sources, runs deterministic math in code, and returns compact ~2 KB JSON across **24 pay-per-call endpoints** and **5 vertical MCP packs** on **Base Mainnet (`eip155:8453`, USDC)**. Calls settle **`$0.005–$0.015`** on HTTP `200` only — no accounts, no API keys, **`$0` ETH gas**, and **`$0.00` on every error**.

> **Quickstart:** Connect via MCP, `@x402/fetch`, Python `x402[httpx,evm]`, Coinbase Wallet MCP, AgentCash, or a paste-ready agent prompt at **[exactjson.com/setup](https://exactjson.com/setup)**.

> **Disclaimer:** Informational market, security, weather/hazard, entity/compliance, and scientific/clinical metadata only; not financial, legal, tax, accounting, medical, or operational safety/navigation advice. Every paid response embeds applicable upstream notices in `metadata.attributions` (full directory at [exactjson.com/attributions](https://exactjson.com/attributions)).

## Why ExactJSON

- **Direct from the source:** Queries live public registries, government agencies, and open APIs (EU VIES, FAA/NOAA, Crossref/Retraction Watch, OSV/CISA KEV, Hyperliquid, U.S. Treasury/NY Fed, ClinicalTrials.gov, GLEIF, World Bank) and computes exact math in code.
- **Cheaper than raw tokens:** Feeding 180+ Hyperliquid assets, 430 KB package manifests, 555 KB GDACS feeds, 313 KB CPSC dumps, or 112 KB PubChem trees into an LLM costs `$0.02–$0.15` in input tokens and invites math errors. ExactJSON distills that noise to ~2 KB for `$0.005–$0.015`.
- **Pay-Only-On-Success (`$0` ETH gas):** Unpaid probes return `402` with `PAYMENT-REQUIRED` terms and a `Link` header pointing to `/terms`. Invalid inputs (`400`/`404`), upstream outages (`502`), and pauses (`503`) always cost `$0.00`.
- **Fail-Closed Primary Boundary:** Missing primary registries or upstream feeds return `502` instead of fabricating safe or valid defaults.
- **Stateless & PII-Scrubbed:** Never stores response JSON bodies, LLM prompts, cookies, or raw IPs. Unpaid `402` and rejected `400` calls log zero raw query strings (auto-pruned in 7–30 days), sensitive targets (`vat:<CC>`, `iban:<CC>`, U.S. street addresses, exact coordinates, free-text queries) are scrubbed before logging, and only settled HTTP `200` calls retain minimal statutory fiscal metadata per Dutch bookkeeping law ([Privacy Policy](https://exactjson.com/privacy)).

## Live Endpoints (24 Paid Resources — Base Mainnet USDC)

### Markets Pack (`/mcp` / `--pack markets` — 4 Paid Tools)

| Category | Endpoint | Price (USDC) | What It Returns |
| --- | --- | --- | --- |
| Perps | `GET /v1/perps/snapshot` | `$0.005` | Single-coin Hyperliquid funding, basis, spread, depth imbalance & `$10k` L2 VWAP slippage |
| Perps | `GET /v1/perps/screener` | `$0.01` | Full ~180+ Hyperliquid perp scan for extreme funding APRs, basis dislocations & turnover |
| Execution | `GET /v1/execution/quote-check` | `$0.01` | Multi-tier `$1k/$10k/$50k+` Hyperliquid L2 slippage ladder, `max_size_under_100bps_usd`, `liquidity_grade` |
| Macro | `GET /v1/macro/liquidity` | `$0.01` | Official U.S. Treasury Debt + TGA flows, NY Fed ON RRP, EFFR/SOFR spread & net USD liquidity impulse |

### Security Pack (`/mcp/security` / `--pack security` — 5 Paid Tools)

| Category | Endpoint | Price (USDC) | What It Returns |
| --- | --- | --- | --- |
| Supply Chain | `GET /v1/oss/package-audit` | `$0.01` | Pre-install npm/PyPI/Cargo OSV vulns, OpenSSF Scorecard, package age (slopsquatting risk), SLSA & install hooks |
| Network & TLS | `GET /v1/net/domain-trust` | `$0.01` | Cloudflare 1.1.1.2 malware sinkhole check, DNSSEC, SPF/DMARC spoofing posture, RFC 8659 CAA, HTTP/3 ECH, DANE TLSA & IANA RDAP age |
| AppSec | `GET /v1/sec/cve-triage` | `$0.01` | Active exploitation urgency combining CISA KEV status, FIRST.org 30d EPSS probability, CVSS & OSV fixed versions |
| Compliance | `GET /v1/oss/runtime-eol` | `$0.005` | Deterministic End-of-Life (EOL), LTS status, latest patch & recommended upgrade cycle across 350+ runtimes/OSes |
| MLOps | `GET /v1/ai/model-audit` | `$0.01` | Hugging Face commercial license check, safetensors vs pickle code-exec flags & `fp16`/`int8`/`int4` VRAM sizing |

### World Pack (`/mcp/world` / `--pack world` — 7 Paid Tools)

| Category | Endpoint | Price (USDC) | What It Returns |
| --- | --- | --- | --- |
| Aviation | `GET /v1/aviation/airport-delays` | `$0.01` | Global NOAA METAR/TAF/SIGMET flight category (`VFR`/`MVFR`/`IFR`/`LIFR`) + U.S. FAA NAS Ground Stops & Closures |
| Maritime | `GET /v1/maritime/port-conditions` | `$0.01` | Harbor-approach wave height, swell, current speed, wind gusts & WMO sea state (MET Norway Oceanforecast + NOAA WaveWatch III) + U.S. NOAA tides & buoys |
| Space Weather | `GET /v1/space/weather-gnss` | `$0.01` | NOAA SWPC R/S/G scales, Kp forecast, solar wind `Bz` & NOAA 10.7 cm flux (`F10.7`) -> GNSS, compass & LEO drag disturbance levels |
| Hazards | `GET /v1/geo/hazard-brief` | `$0.015` | Worldwide site hazard brief combining UN/EU GDACS, USGS seismic, NASA EONET, MET Norway & U.S. Census/EPA TRI |
| Travel | `GET /v1/travel/destination-brief` | `$0.01` | GOV.UK FCDO foreign travel advisory compression (`95 KB -> ~1.5 KB`) + active regional GDACS disasters |
| Solar & Wind | `GET /v1/solar/site-window` | `$0.01` | NASA POWER PV irradiance climatology, 7-day MET Norway low-wind weather windows & UTC sunrise/civil twilight |
| Grid Carbon | `GET /v1/energy/grid-carbon` | `$0.005` | Live 27-country European Fraunhofer ISE Energy-Charts renewable share % & highest-renewable upcoming window |

### Commerce Pack (`/mcp/commerce` / `--pack commerce` — 5 Paid Tools)

| Category | Endpoint | Price (USDC) | What It Returns |
| --- | --- | --- | --- |
| VAT & IBAN | `GET /v1/commerce/vat-verify` | `$0.01` | Live EU-27 + `XI` VIES VAT lookup (`502` fail-closed on `MS_UNAVAILABLE`), 90-country IBAN `MOD 97-10` + SEPA, GLEIF BIC lookup & country-mismatch flags |
| Corporate KYB | `GET /v1/entity/company-verify` | `$0.01` | GLEIF LEI status & direct/ultimate parents, Wikidata domain/ticker, SEC EDGAR submissions & USAspending federal awards |
| Sovereign Risk | `GET /v1/macro/country-risk` | `$0.01` | World Bank WDI macro fundamentals + Worldwide Governance Indicators (`0–100` Rule of Law, Political Stability, Corruption Control) |
| Regulation | `GET /v1/gov/regulatory-pulse` | `$0.01` | U.S. Federal Register final rules, proposed rulemakings, open public comment countdowns & effective-date deadlines |
| Product Safety | `GET /v1/consumer/safety-recall` | `$0.01` | U.S. CPSC consumer product recalls + openFDA Class I–III food/drug/device enforcement with ongoing-status & injury severity ranking |

### Research Pack (`/mcp/research` / `--pack research` — 3 Paid Tools)

| Category | Endpoint | Price (USDC) | What It Returns |
| --- | --- | --- | --- |
| Citations | `GET /v1/science/citation-verify` | `$0.005` | Crossref Polite Pool + DataCite (arXiv/Zenodo) + Retraction Watch DOI existence, retraction/concern flags & swapped-DOI checks |
| Chemistry | `GET /v1/chem/hazard-profile` | `$0.01` | NIH PubChem properties + GHS/ECHA hazard pictograms, H/P-codes, Signal word, CAS RN & CMR/flammability flags |
| Clinical Trials | `GET /v1/bio/drug-trial-brief` | `$0.015` | ClinicalTrials.gov v2 active Phase 2/3 primary completion catalysts (with `upstream_data_timestamp`) + NIH RxNav/RxNorm normalized ingredients & FDA EPC classes |

## Native MCP Quickstart (Pack-Scoped `<= 15` Tools/Pack)

- **Remote Streamable HTTP:** `https://exactjson.com/mcp` (`markets`), `https://exactjson.com/mcp/security` (`security`), `https://exactjson.com/mcp/world` (`world`), `https://exactjson.com/mcp/commerce` (`commerce`), `https://exactjson.com/mcp/research` (`research`), or `https://exactjson.com/mcp/all` (`all`) — every pack includes free `exactjson_health` and `exactjson_catalog` discovery tools plus documented `outputSchema` contracts
- **Local Stdio (`exactjson-mcp@2.0.3`):**

```json
{
  "mcpServers": {
    "exactjson": {
      "command": "npx",
      "args": ["-y", "exactjson-mcp"],
      "env": {
        "BUYER_PRIVATE_KEY": "0xYOUR_LOW_BALANCE_BASE_WALLET_KEY",
        "MAX_PAYMENT_USD": "$0.05"
      }
    }
  }
}
```

Official MCP Registry IDs: `io.github.exactjsondev/exactjson` (`markets` + stdio) and remote packs `io.github.exactjsondev/exactjson-{security,commerce,world,research}`.

## Runnable Examples

Self-contained scripts with `$0` unpaid `402` dry-run mode (no wallet needed) and a built-in `$0.05` spend cap when live:

- [`examples/ci-security-gate.mjs`](examples/ci-security-gate.mjs) — OSS supply-chain audit + CISA KEV/EPSS triage gate (see [`examples/README.md`](examples/README.md))

## Machine Discovery & Legal (Free, 0ms x402 Overhead)

- `GET https://exactjson.com/` (`Accept: text/html` for docs; `Accept: application/json` for JSON index, `Vary: Accept`)
- `GET https://exactjson.com/terms` (B2B Terms of Service — HTML & downloadable `GET /terms.md` / `Accept: text/markdown`)
- `GET https://exactjson.com/privacy` (GDPR Art. 13 Privacy Policy)
- `GET https://exactjson.com/attributions` (Upstream Open-Data Licenses & Attributions)
- `GET https://exactjson.com/.well-known/x402` (alias: `/.well-known/x402.json`)
- `GET https://exactjson.com/.well-known/api-catalog` (RFC 9727)
- `GET https://exactjson.com/.well-known/mcp/server-card.json`
- `GET https://exactjson.com/.well-known/agent-card.json` (alias: `/.well-known/agent.json`)
- `GET https://exactjson.com/openapi.json`
- `GET https://exactjson.com/llms.txt`
- `GET https://exactjson.com/sitemap.xml`
- `GET https://exactjson.com/health`

## Local Development

```powershell
npm install
npm run verify
npm run dev
```

## License

MIT
