#!/usr/bin/env python3
"""ExactJSON Example — Python Security & Supply-Chain Pre-Check (x402 V2).

Calls:
  - GET /v1/oss/package-audit ($0.01)
  - GET /v1/sec/cve-triage ($0.01)
  - GET /v1/net/domain-trust ($0.01)

Defaults to $0 dry-run mode (stdlib only, no pip install needed) when
BUYER_PRIVATE_KEY is unset, printing live HTTP 402 payment terms and the
free /samples/<id>.json preview URL for each endpoint.

Live paid mode:
  pip install "x402[httpx,evm]" eth-account
  read -r -s -p "BUYER_PRIVATE_KEY: " BUYER_PRIVATE_KEY && echo && export BUYER_PRIVATE_KEY
  export MAX_PAYMENT_USD='$0.05'
  python examples/python-security-agent.py lodash npm CVE-2024-3094 stripe.com
"""

from __future__ import annotations

import asyncio
import base64
import json
import os
import re
import sys
import time
import urllib.error
import urllib.parse
import urllib.request
from typing import Any

BASE_MAINNET = "eip155:8453"
TIMEOUT_SECONDS = 20.0
MAX_ALLOWED_PAYMENT_MICRO = 1_000_000  # $1.00 hard sanity ceiling
PRIVATE_KEY_RE = re.compile(r"^0x[0-9a-fA-F]{64}$")
USD_AMOUNT_RE = re.compile(r"^\$?(?:(\d+)(?:\.(\d{1,6}))?|\.(\d{1,6}))$")


class _NoRedirectHandler(urllib.request.HTTPRedirectHandler):
    def http_error_302(self, req, fp, code, msg, headers):
        if fp is not None:
            fp.close()
        raise RuntimeError(
            f"Blocked unexpected HTTP {code} redirect while previewing {req.full_url}."
        )

    http_error_301 = http_error_303 = http_error_307 = http_error_308 = http_error_302


_NO_REDIRECT_OPENER = urllib.request.build_opener(_NoRedirectHandler())


def resolve_base_url() -> str:
    raw = os.environ.get("EXACTJSON_BASE_URL", "https://exactjson.com").strip().rstrip("/")
    parsed = urllib.parse.urlparse(raw)
    is_local_http = parsed.scheme == "http" and parsed.hostname in {"localhost", "127.0.0.1"}
    if not parsed.hostname or (parsed.scheme != "https" and not is_local_http):
        raise ValueError(
            "EXACTJSON_BASE_URL must use https:// (or http://localhost / http://127.0.0.1 for local dev)."
        )
    if parsed.username is not None or parsed.password is not None:
        raise ValueError("EXACTJSON_BASE_URL must not contain embedded credentials.")
    if parsed.query or parsed.fragment:
        raise ValueError("EXACTJSON_BASE_URL must not contain a query string or fragment.")
    if parsed.path not in ("", "/"):
        raise ValueError("EXACTJSON_BASE_URL must be an origin without a base path.")
    return f"{parsed.scheme}://{parsed.netloc}"


def parse_max_payment_usd(raw_value: str | None) -> str:
    raw = (raw_value or "").strip() or "$0.05"
    match = USD_AMOUNT_RE.match(raw)
    if not match:
        raise ValueError(
            f"Invalid MAX_PAYMENT_USD '{raw}': expected a positive USD amount such as '$0.05' (max $1.00)."
        )
    whole = int(match.group(1) or "0")
    frac_raw = (match.group(2) or match.group(3) or "").ljust(6, "0")
    micro_usdc = whole * 1_000_000 + int(frac_raw)
    if micro_usdc <= 0 or micro_usdc > MAX_ALLOWED_PAYMENT_MICRO:
        raise ValueError(
            f"Invalid MAX_PAYMENT_USD '{raw}': amount must be greater than $0.00 and at most $1.00."
        )
    frac_trimmed = frac_raw.rstrip("0")
    frac_display = frac_trimmed if len(frac_trimmed) >= 2 else frac_raw[:2]
    return f"${whole}.{frac_display}"


def normalize_private_key(raw: str) -> str:
    trimmed = raw.strip()
    normalized = f"0x{trimmed[2:]}" if trimmed.lower().startswith("0x") else f"0x{trimmed}"
    if not PRIVATE_KEY_RE.match(normalized):
        raise ValueError("Invalid BUYER_PRIVATE_KEY: expected 64 hex chars (with or without 0x).")
    return normalized


def decode_b64_json(raw: str | None) -> dict[str, Any] | None:
    if not raw:
        return None
    try:
        padded = raw + "=" * (-len(raw) % 4)
        parsed = json.loads(base64.b64decode(padded).decode("utf-8"))
        return parsed if isinstance(parsed, dict) else None
    except Exception:
        return None


def preview_402(label: str, url: str) -> None:
    started = time.perf_counter()
    req = urllib.request.Request(
        url,
        headers={"Accept": "application/json", "User-Agent": "exactjson-python-example/1.0"},
    )
    status = 0
    payment_header: str | None = None
    body_json: dict[str, Any] | None = None

    try:
        with _NO_REDIRECT_OPENER.open(req, timeout=TIMEOUT_SECONDS) as resp:
            status = resp.status
            payment_header = resp.headers.get("PAYMENT-REQUIRED")
            raw_body = resp.read().decode("utf-8", errors="replace")
            try:
                parsed = json.loads(raw_body)
                body_json = parsed if isinstance(parsed, dict) else None
            except json.JSONDecodeError:
                body_json = None
    except urllib.error.HTTPError as err:
        status = err.code
        payment_header = err.headers.get("PAYMENT-REQUIRED")
        raw_body = err.read().decode("utf-8", errors="replace")
        try:
            parsed = json.loads(raw_body)
            body_json = parsed if isinstance(parsed, dict) else None
        except json.JSONDecodeError:
            body_json = None

    elapsed_ms = int((time.perf_counter() - started) * 1000)
    terms = decode_b64_json(payment_header)
    accepts = terms.get("accepts") if isinstance(terms, dict) else None
    first = accepts[0] if isinstance(accepts, list) and accepts else None

    print(f"[DRY-RUN] {label}")
    print(f"  URL:     {url}")
    print(f"  Status:  HTTP {status} ({elapsed_ms}ms)")
    if status == 402 and isinstance(first, dict):
        amount_atomic = first.get("amount")
        price_str = (
            f"${int(amount_atomic) / 1_000_000:.4f}"
            if isinstance(amount_atomic, (int, str)) and str(amount_atomic).isdigit()
            else "unknown"
        )
        print(f"  Terms:   {price_str} USDC on {first.get('network')} -> {first.get('payTo')}")
        if isinstance(body_json, dict) and isinstance(body_json.get("sample_preview"), str):
            print(f"  Preview: {body_json['sample_preview']}")
    else:
        print("  Terms:   no 402 payment terms returned")


async def run_paid_audit(
    base_url: str,
    raw_key: str,
    max_payment_usd: str,
    pkg_name: str,
    ecosystem: str,
    cve_id: str,
    domain: str,
) -> int:
    from eth_account import Account
    from x402 import x402Client
    from x402.http.clients import x402HttpxClient
    from x402.mechanisms.evm import EthAccountSigner
    from x402.mechanisms.evm.exact.register import register_exact_evm_client

    signer = EthAccountSigner(Account.from_key(normalize_private_key(raw_key)))
    client = (
        x402Client()
        .set_spend_controls({"max_amount_per_payment": max_payment_usd})
        .register_policy(lambda _v, reqs: [r for r in reqs if r.network == BASE_MAINNET])
    )
    register_exact_evm_client(client, signer, networks=BASE_MAINNET)

    pkg_url = f"{base_url}/v1/oss/package-audit?{urllib.parse.urlencode({'package': pkg_name, 'ecosystem': ecosystem})}"
    cve_url = f"{base_url}/v1/sec/cve-triage?{urllib.parse.urlencode({'cve': cve_id})}"
    dom_url = f"{base_url}/v1/net/domain-trust?{urllib.parse.urlencode({'domain': domain})}"

    async with x402HttpxClient(client, timeout=TIMEOUT_SECONDS, follow_redirects=False) as http:
        pkg_res, cve_res, dom_res = await asyncio.gather(
            http.get(pkg_url, headers={"Accept": "application/json"}),
            http.get(cve_url, headers={"Accept": "application/json"}),
            http.get(dom_url, headers={"Accept": "application/json"}),
        )

    for label, res in (("package-audit", pkg_res), ("cve-triage", cve_res), ("domain-trust", dom_res)):
        if res.status_code != 200:
            raise RuntimeError(f"{label} returned HTTP {res.status_code}: {res.text[:160]}")

    pkg = pkg_res.json()
    cve = cve_res.json()
    dom = dom_res.json()

    vulns = pkg.get("vulnerabilities", {})
    supply = pkg.get("supply_chain", {})
    exploit = cve.get("exploitation", {})
    sec = dom.get("security", {})

    print(
        f"Package: {pkg.get('ecosystem')}/{pkg.get('package')}@{pkg.get('version') or 'latest'} "
        f"-> tier={pkg.get('risk_tier')} score={pkg.get('risk_score')}/100 "
        f"vulns={vulns.get('total_count')} (crit/high={vulns.get('critical_or_high_count')}) "
        f"install_hooks={supply.get('has_install_scripts')}"
    )
    print(
        f"CVE:     {cve.get('cve')} -> urgency={cve.get('urgency_tier')} "
        f"priority={cve.get('priority_score')}/100 kev={exploit.get('in_cisa_kev')} "
        f"epss={exploit.get('epss_30d_probability')}"
    )
    print(
        f"Domain:  {dom.get('domain')} -> trust_tier={dom.get('trust_tier')} "
        f"age_days={dom.get('registration', {}).get('domain_age_days')} "
        f"malware_sinkholed={sec.get('malware_sinkholed')} "
        f"dmarc={sec.get('dmarc_effective_policy')}"
    )

    flagged = (
        pkg.get("risk_tier") == "CRITICAL"
        or (vulns.get("critical_or_high_count") or 0) > 0
        or cve.get("urgency_tier") == "ACT_IMMEDIATELY"
        or bool(sec.get("malware_sinkholed"))
    )
    if flagged:
        print("\nSecurity pre-check flagged critical risk signals (informational; review before proceeding).", file=sys.stderr)
        return 1

    print("\nSecurity pre-check completed with no critical risk flags.")
    return 0


def main() -> int:
    args = sys.argv[1:]
    dry_run = "--dry-run" in args
    positional = [arg for arg in args if not arg.startswith("--")]

    pkg_name = positional[0] if len(positional) > 0 else "lodash"
    ecosystem = positional[1] if len(positional) > 1 else "npm"
    cve_id = positional[2] if len(positional) > 2 else "CVE-2024-3094"
    domain = positional[3] if len(positional) > 3 else "stripe.com"

    base_url = resolve_base_url()
    max_payment_usd = parse_max_payment_usd(os.environ.get("MAX_PAYMENT_USD"))
    raw_key = os.environ.get("BUYER_PRIVATE_KEY", "").strip()

    if dry_run or not raw_key:
        preview_402(
            "OSS Package Audit",
            f"{base_url}/v1/oss/package-audit?{urllib.parse.urlencode({'package': pkg_name, 'ecosystem': ecosystem})}",
        )
        preview_402(
            "CVE Triage",
            f"{base_url}/v1/sec/cve-triage?{urllib.parse.urlencode({'cve': cve_id})}",
        )
        preview_402(
            "Domain Trust",
            f"{base_url}/v1/net/domain-trust?{urllib.parse.urlencode({'domain': domain})}",
        )
        print("\nDry-run complete ($0.00 spent). Set BUYER_PRIVATE_KEY to run live paid calls.")
        return 0

    return asyncio.run(
        run_paid_audit(base_url, raw_key, max_payment_usd, pkg_name, ecosystem, cve_id, domain)
    )


if __name__ == "__main__":
    try:
        raise SystemExit(main())
    except Exception as exc:
        print(f"python-security-agent failed: {exc}", file=sys.stderr)
        raise SystemExit(1)
