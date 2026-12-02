---
name: exactjson
description: ExactJSON — Live, deterministic x402 APIs for AI agents. Query 39 pay-per-call endpoints across markets (token & counterparty safety, stablecoin peg health, slippage, perps, predictions, options, US & global macro), security (OSS package audit, domain trust, web header/TLS posture, CVE triage, cloud status, runtime EOL, AI model audit, censorship check), world (airport delays, maritime port conditions, space weather GNSS, physical hazard briefs, travel advisories, solar/wind site windows, grid carbon), commerce (cross-border settlement windows, EU VIES VAT + IBAN/BIC, GLEIF/SEC corporate KYB, World Bank country risk, US Federal Register rules, US CPSC + openFDA recalls), and research (Crossref/DataCite/Retraction Watch citation verify, Wayback archive proof, NIH PubChem GHS chemical hazards, ClinicalTrials.gov + RxNorm catalysts) via x402 V2 on Base Mainnet (USDC), Remote Streamable HTTP MCP (`https://exactjson.com/mcp`, `/mcp/security`, `/mcp/world`, `/mcp/commerce`, `/mcp/research`, `/mcp/all`), or stdio MCP (`npx -y exactjson-mcp`).
---

# ExactJSON (`v1.7.0`) — Live, Deterministic x402 APIs for AI Agents

Use **ExactJSON** (`https://exactjson.com`) whenever an autonomous agent needs compact, deterministic, pre-computed JSON for pre-trade token & counterparty wallet safety, stablecoin peg health, multi-tier slippage quotes, cross-venue arbitrage, options volatility, US & global central bank macro rates, OSS supply-chain audits, domain phishing/RDAP trust, website HTTP header/TLS/CAA posture, CVE KEV+EPSS triage, cloud outage gates, runtime EOL checks, AI model license/safetensors safety, country censorship checks, airport METAR/FAA delays, maritime port wave/berthing gates, space weather GNSS/compass risk, physical hazard briefs, foreign travel advisories, PV solar/wind dispatch windows, UK/EU grid carbon scheduling, cross-border banking settlement dates, EU VAT/IBAN/BIC invoice verification, GLEIF/SEC corporate KYB, World Bank sovereign country risk, US Federal Register rulemaking dockets, US CPSC/openFDA product safety recalls, academic DOI/arXiv/Retraction Watch citation checks, Wayback archive provenance, NIH PubChem GHS chemical profiles, or Phase 2/3 clinical trial catalysts via **x402 V2 on Base Mainnet (`eip155:8453`, USDC)** — zero API keys, zero subscriptions.

> **Disclaimer:** Informational market, security, weather/hazard, compliance, and scientific/clinical metadata only; not financial, legal, tax, accounting, medical, or sole life-safety/flight-navigation advice.

## Native MCP Quickstart (Pack-Scoped `<= 15` Tools/Pack — Remote HTTP or Stdio)

- **Remote Streamable HTTP:** `https://exactjson.com/mcp` (`markets`, 15 tools), `https://exactjson.com/mcp/security` (`security`, 9 tools), `https://exactjson.com/mcp/world` (`world`, 8 tools), `https://exactjson.com/mcp/commerce` (`commerce`, 7 tools), `https://exactjson.com/mcp/research` (`research`, 5 tools), or `https://exactjson.com/mcp/all` (all 40 tools)
- **Local Stdio (`npx -y exactjson-mcp`, optional `--pack <markets|security|world|commerce|research|all>` or `EXACTJSON_PACK`):**

```json
{
  "mcpServers": {
    "exactjson": {
      "command": "npx",
      "args": ["-y", "exactjson-mcp"],
      "env": {
        "BUYER_PRIVATE_KEY": "0xYOUR_LOW_BALANCE_AGENT_WALLET_KEY",
        "MAX_PAYMENT_USD": "$0.05"
      }
    }
  }
}
```

Official MCP Registry ID: `io.github.exactjsondev/exactjson` (`exactjson-mcp@1.7.0`).

## Endpoints (39 Paid Resources — Base Mainnet USDC)

### Markets Pack (`/mcp` / `--pack markets`)

| Endpoint | Price (USDC) | Query Params | Best Used For |
| --- | --- | --- | --- |
| `GET /v1/evm/safety` | `$0.01` | `address` (req, `0x...`), `chain` (`base` default, `ethereum`, `arbitrum`, `optimism`, `polygon`, `bsc`) | Pre-swap honeypot simulation, buy/sell tax audit, GoPlus + Honeypot.is disagreement flags & DEX liquidity ratios |
| `GET /v1/execution/quote-check` | `$0.01` | `mode` (`perps`/`evm`, req), `coin`/`side` (perps) or `token_out`/`chain`/`token_in` (evm), `sizes_usd` | Multi-tier slippage (`$1k/$10k/$50k+`) via KyberSwap Aggregator or Hyperliquid L2, `max_size_under_100bps_usd`, and `liquidity_grade` |
| `GET /v1/solana/safety` | `$0.01` | `mint` (req, 32–44 Base58) | Deep-dive Solana SPL & Token-2022 safety, extension risk flags, RugCheck breakdown, authority booleans & liquidity/FDV ratios |
| `GET /v1/solana/trending` | `$0.015` | `limit` (1–8, opt), `max_risk_score` (0–100, opt) | Discovering trending Solana tokens already pre-screened with RugCheck safety & authority flags |
| `GET /v1/perps/snapshot` | `$0.005` | `coin` (req, e.g. `BTC`, `kPEPE`) | Checking single-coin Hyperliquid funding, basis, impact prices, 20-level L2 span, 10bps depth & `$10k` VWAP slippage |
| `GET /v1/perps/screener` | `$0.01` | `min_oi_usd` (opt), `limit` (1–25, opt) | Scanning all ~180+ Hyperliquid perps for OI-weighted funding, top-3 OI share, funding extremes, basis, turnover & 24h gainers/losers |
| `GET /v1/perps/funding-arb` | `$0.015` | `min_oi_usd` (opt), `limit` (1–25, opt), `coin` (opt) | Comparing live annualized funding spreads across Hyperliquid, dYdX v4 & Kraken Futures with entry basis edge, roundtrip fees, breakeven hours & 7d net carry |
| `GET /v1/predictions/arb` | `$0.02` | `min_spread_bps` (default `150`), `min_liquidity_usd` (`5000`), `query`, `limit` (`1-30`) | Matching up to 200 overlapping Polymarket vs. Kalshi markets (72h expiry window) for fee-adjusted net edge (bps) & APY |
| `GET /v1/predictions/scanner` | `$0.01` | `venue` (`all`/`polymarket`/`kalshi`), `query` (opt), `min_volume_24h_usd` (opt), `limit` (1–25) | Scanning Polymarket + Kalshi implied probabilities, bid-ask spreads, topic search & gross/fee-adjusted annualized carry |
| `GET /v1/options/surface` | `$0.015` | `currency` (`BTC` default, or `ETH`) | Deribit ATM IV term structure, 30d variance-interpolated IV, Black-76 25Δ skew/convexity, implied moves, nearest-expiry GEX, Max Pain & Call/Put OI walls |
| `GET /v1/macro/liquidity` | `$0.01` | `lookback_obs` (2–20, default 5) | Official US Treasury Debt + TGA cash flows, NY Fed ON RRP, EFFR/SOFR spread (bps) & net USD liquidity impulse (`-ΔTGA - ΔRRP`) |
| `GET /v1/macro/global-rates` | `$0.01` | `base` (`USD` default, or `EUR`/`JPY`/`CHF`/ISO-2), `group` (`all`/`g10`/`em`/`hiking`/`cutting`), `countries` (opt) | 38-country BIS policy rates + ECB DFR/MRR/ESTR + Bank of Canada CORRA + NY Fed EFFR/SOFR hike/cut cycles & FX carry matrix |
| `GET /v1/defi/stablecoins-health` | `$0.01` | `symbol` (opt, e.g. `USDC`, `USDT`, `USDe`, `EURC`), `peg` (`USD`/`EUR`/`ALL`), `limit` (1–25) | Stablecoin peg deviation (bps), 1d/7d/30d supply redemption velocity, backing design & multi-chain HHI concentration |
| `GET /v1/evm/address-risk` | `$0.01` | `address` (req, `0x...`), `chain` (`base` default, `ethereum`, `arbitrum`, `optimism`, `polygon`, `bsc`) | Counterparty sanctions, phishing/drainer/mixer threat intel + RPC bytecode, nonce, EIP-7702 delegation & EIP-1167 proxy gate |

### Security Pack (`/mcp/security` / `--pack security`)

| Endpoint | Price (USDC) | Query Params | Best Used For |
| --- | --- | --- | --- |
| `GET /v1/oss/package-audit` | `$0.01` | `package` (req), `ecosystem` (`npm`/`pypi`/`cargo`), `version` (opt) | Pre-install npm/PyPI/Cargo OSV vulnerability scan, OpenSSF Scorecard, package age (slopsquatting gate), SLSA & install hooks |
| `GET /v1/net/domain-trust` | `$0.01` | `domain` (req, domain or IDN e.g. `stripe.com`) | Cloudflare 1.1.1.2 malware sinkhole, DNSSEC, SPF lookup/PermError, RFC 7489 subdomain DMARC (`sp=`/`pct=`), Punycode IDN homograph flags & RDAP age/expiry/holds |
| `GET /v1/sec/cve-triage` | `$0.01` | `cve` (req, e.g. `CVE-2024-3094`) | Active exploitation urgency combining CISA KEV status, FIRST.org 30-day EPSS probability, CVSS & OSV fixed versions |
| `GET /v1/ops/cloud-status` | `$0.005` | `providers` (`all` default, or comma-separated `github,cloudflare,openai,anthropic,vercel,npm`) | Live outage & incident gate across 6 core developer/AI clouds before deploying or debugging phantom failures |
| `GET /v1/oss/runtime-eol` | `$0.005` | `product` (req, e.g. `nodejs`, `python`, `postgresql`), `cycle` (opt, e.g. `20`) | Deterministic End-of-Life (EOL), active support, LTS status, latest patch & recommended upgrade cycle |
| `GET /v1/ai/model-audit` | `$0.01` | `model` (req, e.g. `Qwen/Qwen2.5-7B-Instruct`) | Hugging Face commercial & conditional license terms, safetensors/GGUF vs unsafe pickle & `trust_remote_code` gates, GGUF quants/context & native/quantized VRAM GB |
| `GET /v1/net/censorship-check` | `$0.01` | `domain` (req), `country` (req, ISO-2 e.g. `IR`), `days` (1–14, default 7) | Country-specific blocking & network anomaly detection via live OONI `web_connectivity` + global Cloudflare DoH |
| `GET /v1/net/web-security` | `$0.01` | `domain` (req, public hostname e.g. `stripe.com`) | Website HTTP security posture via Mozilla HTTP Observatory v2 + Cloudflare DoH: CSP, HSTS, framing, cookies, SRI, CORS, RFC 8659 CAA, HTTP/3 ECH, DANE TLSA & grade trajectory |

### World Pack (`/mcp/world` / `--pack world`)

| Endpoint | Price (USDC) | Query Params | Best Used For |
| --- | --- | --- | --- |
| `GET /v1/aviation/airport-delays` | `$0.01` | `airport` (req, IATA e.g. `JFK`/`LHR` or ICAO e.g. `KJFK`/`EGLL`) | NOAA AviationWeather METAR/TAF/SIGMET flight category, 6h/12h TAF trend, LLWS, fog/icing, staleness + US FAA NAS Ground Stops & Closures |
| `GET /v1/space/weather-gnss` | `$0.01` | `lat` (opt, `-90..90`) | NOAA SWPC R/S/G scales, Kp forecast, solar wind `Bz` & CelesTrak `F10.7` flux -> RTK-GPS, drone compass, HF/SATCOM & LEO drag Go/No-Go |
| `GET /v1/geo/hazard-brief` | `$0.015` | `lat`+`lon`, `iata`, or US `address`, plus `radius_km` (25–500) & opt `zip` | Multi-agency physical hazard brief: UN/EU GDACS alerts, USGS seismic 30d, NASA EONET wildfires/storms, MET Norway & US EPA TRI |
| `GET /v1/travel/destination-brief` | `$0.01` | `country` (req, ISO-2/3 or name e.g. `JP`, `UA`, `Japan`) | GOV.UK FCDO foreign travel advisory compression (`95 KB -> ~1.5 KB`), active GDACS disasters & Nager.Date public holidays |
| `GET /v1/solar/site-window` | `$0.01` | `lat`+`lon` or `iata`, opt `date` (`YYYY-MM-DD`), `max_wind_ms` (`1..25`), `daylight_only` (`true`/`false`), `min_temp_c` (`-40..40`) | NASA POWER PV climatology & daytime-weighted 7d yield, 1h-sliced wind/daylight/icing drone or ag spray windows (MET Norway) & exact UTC civil twilight |
| `GET /v1/maritime/port-conditions` | `$0.01` | `port` (UN/LOCODE or name e.g. `NLRTM`, `SGSIN`, `USLAX`) or `lat`+`lon` | Harbor-approach wave height, swell period, current speed, wind gusts, WMO Douglas sea state, crane/pilot gates + US NOAA tides/buoys |
| `GET /v1/energy/grid-carbon` | `$0.005` | `region` (req, `GB` or 27 European ISO-2 codes e.g. `DE`, `NL`, `FR`), `duration_hours` (1–12, default 2) | Live electricity grid carbon intensity (`gCO2/kWh` or renewable share %) & greenest upcoming batch-compute execution window |

### Commerce Pack (`/mcp/commerce` / `--pack commerce`)

| Endpoint | Price (USDC) | Query Params | Best Used For |
| --- | --- | --- | --- |
| `GET /v1/commerce/settlement-window` | `$0.01` | `from` (req), `to` (req), `date` (opt `YYYY-MM-DD`), `tenor` (`T+0`/`T+1`/`T+2`), `amount` (opt) | Exact mutual banking open dates across Fri-Sat/Sat-Sun weekends + Nager.Date holidays, ISO 4217 minor units, SEPA/CLS rails & horizon-scaled `p95` FX buffer |
| `GET /v1/commerce/vat-verify` | `$0.01` | At least one of `vat` (`EU-27 + XI`), `iban`, `bic`, `lei`, plus opt `country` | Live EU Commission VIES B2B VAT check (`502` fail-closed on `MS_UNAVAILABLE`), 90-country IBAN `MOD 97-10` + SEPA, GLEIF BIC bank resolution & country-mismatch fraud flags |
| `GET /v1/entity/company-verify` | `$0.01` | At least one of `query`, `lei`, `cik`, `bic`, `isin`, plus opt `country` | Global corporate KYB combining GLEIF LEI status & direct/ultimate parents, Wikidata domain/ticker, SEC EDGAR submissions & USAspending federal awards |
| `GET /v1/consumer/safety-recall` | `$0.01` | `query` (req), `brand` (opt), `category` (`all`/`consumer`/`food`/`drug`/`device`) | US CPSC product/toy/appliance recalls + openFDA Class I–III food/drug/device enforcement with ongoing-status & injury severity ranking |
| `GET /v1/gov/regulatory-pulse` | `$0.01` | At least one of `query`, `agency` (`sec`, `fda`, `epa`, etc.), or `significant_only=true`, plus opt `type` & `limit` | US Federal Register final rules, proposed rulemakings, open public comment countdowns & effective-date deadlines |
| `GET /v1/macro/country-risk` | `$0.01` | `country` (req, ISO-2/3 or name e.g. `NL`, `BRA`, `Japan`) | World Bank sovereign macro resilience + Worldwide Governance Indicators (`0–100` Rule of Law, Political Stability, Corruption Control) & FX reserve cover |

### Research Pack (`/mcp/research` / `--pack research`)

| Endpoint | Price (USDC) | Query Params | Best Used For |
| --- | --- | --- | --- |
| `GET /v1/science/citation-verify` | `$0.005` | `doi` (or `arXiv:...`) or `query`, plus opt `expected_title`, `expected_author`, `expected_year` | Verifying academic DOIs & arXiv preprints via Crossref Polite Pool + DataCite + Retraction Watch (`exists`, `is_retracted`, swapped-DOI mismatch flags) |
| `GET /v1/chem/hazard-profile` | `$0.01` | `query` (req, chemical name, CAS RN e.g. `71-43-2`, CID, or InChIKey) | NIH PubChem compound properties + GHS hazard pictograms, H/P-codes, Signal word, CMR/flammability flags & NFPA 704 ratings (`112 KB -> ~1.5 KB`) |
| `GET /v1/bio/drug-trial-brief` | `$0.015` | At least one of `drug`, `nct`, `condition`, plus opt `phase` (`PHASE2_3` default) & `limit` | ClinicalTrials.gov v2 active Phase 2/3 primary completion catalysts + NIH RxNav/RxNorm normalized ingredients, brands & ATC/pharmacologic classes |
| `GET /v1/web/archive-proof` | `$0.005` | `url` (req, public domain or URL e.g. `stripe.com`), `timestamp` (opt `YYYY-MM-DD`) | Internet Archive Wayback + CDX earliest capture age, snapshot continuity, multi-year dormancy/resurrection gaps & SHA-1 digest drift |

*All endpoints live under `https://exactjson.com`.*

## Discovery & Health (Free)

- x402 Manifest: `GET https://exactjson.com/.well-known/x402` (alias: `/.well-known/x402.json`)
- RFC 9727 API Catalog: `GET https://exactjson.com/.well-known/api-catalog`
- MCP Server Card: `GET https://exactjson.com/.well-known/mcp/server-card.json`
- A2A Agent Card: `GET https://exactjson.com/.well-known/agent-card.json` (alias: `/.well-known/agent.json`)
- OpenAPI 3.1: `GET https://exactjson.com/openapi.json`
- Agent Guide: `GET https://exactjson.com/llms.txt`
- Health: `GET https://exactjson.com/health` (check `paused: false` before batch jobs)
