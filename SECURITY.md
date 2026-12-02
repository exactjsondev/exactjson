# Security Policy

## Reporting a Vulnerability

If you discover a security vulnerability in ExactJSON (`exactjson.com`, the Cloudflare Worker API, or the `exactjson-mcp` npm package), please report it privately to **[security@exactjson.com](mailto:security@exactjson.com)** (also published at `https://exactjson.com/.well-known/security.txt`). For general non-security support, use [hello@exactjson.com](mailto:hello@exactjson.com).

- **Do not** open public GitHub issues for unpatched vulnerabilities.
- **Never** send private keys, seed phrases, or signing secrets in emails or issue reports.
- Include reproduction steps, affected endpoint or file paths, and observed vs. expected behavior so we can triage quickly.

## Security Architecture

- **Non-custodial client-side signing:** Both direct x402 HTTP callers and local `exactjson-mcp` stdio users sign EIP-3009 USDC authorizations strictly client-side with client-enforced spend caps (`MAX_PAYMENT_USD`). ExactJSON never receives or custodies user private keys.
- **Pay-Only-On-Success settlement:** Only `HTTP 200` responses settle x402 payments. Unpaid probes (`402`), invalid inputs (`400`/`404`/`405`), fail-closed upstream failures (`502`), and operator pauses (`503`) never settle.
- **Fail-closed safety & compliance checks:** Security and compliance routes such as `/v1/oss/package-audit` (deps.dev + OSV + registries), `/v1/sec/cve-triage` (OSV/MITRE + CISA KEV + FIRST EPSS), `/v1/net/domain-trust` (Cloudflare DoH + IANA RDAP), `/v1/commerce/vat-verify` (EU VIES), and `/v1/geo/hazard-brief` fail closed with `HTTP 502` when primary upstream feeds error or return malformed payloads instead of reporting an unverified target as safe.
- **Hardened web headers:** Public HTML pages enforce `Content-Security-Policy: default-src 'none'`, `X-Frame-Options: DENY`, `X-Content-Type-Options: nosniff`, `Referrer-Policy: strict-origin-when-cross-origin`, `Permissions-Policy: camera=(), microphone=(), geolocation=(), payment=()`, and zero third-party tracking scripts or cookies.
