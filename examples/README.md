# ExactJSON Runnable Examples

Copy-paste scripts and workflow templates for calling [ExactJSON](https://exactjson.com) over **x402 V2** (Base Mainnet USDC, `$0.005–$0.015` per successful call, `$0` on errors, `$0` ETH gas).

Every script is self-contained and defaults to **`$0` dry-run mode** when `BUYER_PRIVATE_KEY` is unset—so you can inspect live `402 Payment Required` terms and free [`/samples`](https://exactjson.com/samples) previews immediately with zero setup and zero spend.

| Example | Runtime | Endpoints Used | Live Cost | Use Case |
| --- | --- | --- | --- | --- |
| [`ci-security-gate.mjs`](./ci-security-gate.mjs) | Node.js 18+ | `GET /v1/oss/package-audit` + `GET /v1/sec/cve-triage` | `$0.02` | Zero-API-key supply-chain audit (OSV + OpenSSF) and CISA KEV + EPSS triage gate |
| [`python-security-agent.py`](./python-security-agent.py) | Python 3.10+ | `GET /v1/oss/package-audit` + `GET /v1/sec/cve-triage` + `GET /v1/net/domain-trust` | `$0.03` | Async Python `x402[httpx,evm]` security & domain trust pre-check for AI agents |
| [`b2b-invoice-verify.py`](./b2b-invoice-verify.py) | Python 3.10+ | `GET /v1/commerce/vat-verify` + `GET /v1/entity/company-verify` + `GET /v1/net/domain-trust` | `$0.03` | EU VIES VAT/IBAN, GLEIF/SEC corporate lookup, and sender domain trust signals |
| [`github-action-supply-chain.yml`](./github-action-supply-chain.yml) | GitHub Actions | `GET /v1/oss/package-audit` + `GET /v1/sec/cve-triage` | `$0.02` | Drop-in PR check (copy alongside `ci-security-gate.mjs`) with SHA-pinned actions and `$0` fork-PR dry-run fallback |

## 1. Try Immediately (`$0`, No Wallet or Extra Packages Needed)

Run any script without `BUYER_PRIVATE_KEY` to inspect live `402` payment terms and static sample links:

```bash
node examples/ci-security-gate.mjs
python examples/python-security-agent.py
python examples/b2b-invoice-verify.py
```

You can also inspect static illustrative JSON payloads directly at **`GET https://exactjson.com/samples`** or **`GET https://exactjson.com/samples/<endpoint_id>.json`** (`$0.00`, zero authentication).

## 2. Run Live Paid Calls (Base Mainnet USDC)

Pass a dedicated low-balance Base USDC wallet key. Every script enforces a built-in **`$0.05` per-call spend cap** (`MAX_PAYMENT_USD`), strict Base Mainnet (`eip155:8453`) network filtering, and HTTPS origin pinning.

### Node.js (`ci-security-gate.mjs`)

Install dependencies once (`npm install` in this repo, or `npm install @x402/fetch @x402/evm viem` in your own project):

```bash
export BUYER_PRIVATE_KEY="0xYOUR_LOW_BALANCE_BASE_WALLET_KEY"
export MAX_PAYMENT_USD='$0.05'

node examples/ci-security-gate.mjs lodash npm CVE-2024-3094
```

### Python (`python-security-agent.py` & `b2b-invoice-verify.py`)

Install the official x402 Python SDK once (`pip install "x402[httpx,evm]" eth-account`):

```bash
export BUYER_PRIVATE_KEY="0xYOUR_LOW_BALANCE_BASE_WALLET_KEY"
export MAX_PAYMENT_USD='$0.05'

python examples/python-security-agent.py lodash npm CVE-2024-3094 stripe.com
python examples/b2b-invoice-verify.py IE6388047V DE89370400440532013000 "Google Ireland" google.com
```

**PowerShell:**

```powershell
$env:BUYER_PRIVATE_KEY = "0xYOUR_LOW_BALANCE_BASE_WALLET_KEY"
$env:MAX_PAYMENT_USD = '$0.05'

node examples/ci-security-gate.mjs lodash npm CVE-2024-3094
python examples/python-security-agent.py lodash npm CVE-2024-3094 stripe.com
```

## Why Pay `$0.01` Instead of Calling Free Upstream APIs?

| Data Feed | Raw Upstream Payload | ExactJSON Output | Reduction |
| --- | --- | --- | --- |
| OSS package registry + OSV + Scorecard | ~430 KB | ~2.1 KB | -99.5% |
| UN/EU GDACS + USGS + EPA hazard brief | ~555 KB | ~2.2 KB | -99.6% |
| PubChem GHS chemical hazard tree | ~112 KB | ~1.5 KB | -98.7% |

For an LLM agent, feeding raw 100–500 KB API responses into context costs `$0.02–$0.15` in input tokens alone and risks math hallucinations. Distilled ~2 KB JSON with deterministic server-side math is cheaper and cleaner.

See **[exactjson.com/setup](https://exactjson.com/setup)** for MCP, Coinbase Wallet MCP, AgentCash, and SDK integrations, **[exactjson.com/samples](https://exactjson.com/samples)** for `$0` static previews, and **[exactjson.com/terms](https://exactjson.com/terms)** for API Terms of Service.
