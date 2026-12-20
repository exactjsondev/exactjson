#!/usr/bin/env node
/**
 * ExactJSON Example — Zero-API-Key CI & Agent Security Gate
 *
 * Calls GET /v1/oss/package-audit ($0.01) and GET /v1/sec/cve-triage ($0.01)
 * to check OSV vulnerabilities, OpenSSF Scorecard, package age, CISA KEV,
 * and FIRST.org EPSS probability. Exits non-zero on critical findings.
 *
 * Usage:
 *   node examples/ci-security-gate.mjs [package] [ecosystem] [cveId] [--dry-run]
 *
 * Defaults to $0 dry-run mode (inspects live 402 terms) if BUYER_PRIVATE_KEY is unset.
 */

const BASE_MAINNET = "eip155:8453";
const TIMEOUT_MS = 20_000;
const MAX_ALLOWED_PAYMENT_MICRO = 1_000_000n; // $1.00 hard sanity ceiling

const args = process.argv.slice(2);
const dryRunFlag = args.includes("--dry-run");
const positional = args.filter((arg) => !arg.startsWith("--"));
const pkgName = positional[0] || "lodash";
const ecosystem = positional[1] || "npm";
const cveId = positional[2] || "CVE-2024-3094";

function resolveBaseUrl(rawValue) {
  const raw = (rawValue?.trim() || "https://exactjson.com").replace(/\/+$/, "");
  let parsed;
  try {
    parsed = new URL(raw);
  } catch {
    throw new Error(`Invalid EXACTJSON_BASE_URL '${raw}': expected a valid URL.`);
  }
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (parsed.protocol !== "https:" && !isLocalHttp) {
    throw new Error(
      `Unsafe EXACTJSON_BASE_URL '${raw}': HTTPS is required (http://localhost and http://127.0.0.1 allowed for local dev only).`,
    );
  }
  if (parsed.username || parsed.password) {
    throw new Error("EXACTJSON_BASE_URL must not contain embedded credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("EXACTJSON_BASE_URL must not contain a query string or fragment.");
  }
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    throw new Error("EXACTJSON_BASE_URL must be an origin without a base path.");
  }
  return parsed.origin;
}

function parseMaxPaymentUsd(rawValue) {
  const raw = rawValue?.trim() || "$0.05";
  const match = /^\$?(?:(\d+)(?:\.(\d{1,6}))?|\.(\d{1,6}))$/.exec(raw);
  if (!match) {
    throw new Error(
      `Invalid MAX_PAYMENT_USD '${raw}': expected a positive USD amount such as '$0.05' (max $1.00).`,
    );
  }
  const whole = match[1] ?? "0";
  const frac = (match[2] ?? match[3] ?? "").padEnd(6, "0");
  const microUsdc = BigInt(whole) * 1_000_000n + BigInt(frac);
  if (microUsdc <= 0n || microUsdc > MAX_ALLOWED_PAYMENT_MICRO) {
    throw new Error(
      `Invalid MAX_PAYMENT_USD '${raw}': amount must be greater than $0.00 and at most $1.00.`,
    );
  }
  const fracTrimmed = frac.replace(/0+$/, "");
  const fracDisplay = fracTrimmed.length >= 2 ? fracTrimmed : frac.slice(0, 2);
  return `$${whole}.${fracDisplay}`;
}

function decodeHeaderJson(raw) {
  if (!raw) return null;
  try {
    return JSON.parse(Buffer.from(raw, "base64").toString("utf8"));
  } catch {
    return null;
  }
}

async function preview402(label, url) {
  const started = Date.now();
  const res = await fetch(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const ms = Date.now() - started;
  const terms = decodeHeaderJson(res.headers.get("PAYMENT-REQUIRED"));
  const accept = Array.isArray(terms?.accepts) ? terms.accepts[0] : null;
  const priceUsdc = accept?.amount ? (Number(accept.amount) / 1e6).toFixed(4) : "unknown";

  console.log(`[DRY-RUN] ${label}`);
  console.log(`  URL:    ${url}`);
  console.log(`  Status: HTTP ${res.status} (${ms}ms)`);
  if (res.status === 402 && accept) {
    console.log(`  Terms:  $${priceUsdc} USDC on ${accept.network} -> ${accept.payTo}`);
  } else {
    console.log("  Terms:  no 402 payment terms returned");
  }
}

async function createPaidFetch(rawKey, maxPaymentUsd) {
  const normalizedKey = /^0x/i.test(rawKey) ? `0x${rawKey.slice(2)}` : `0x${rawKey}`;
  if (!/^0x[0-9a-fA-F]{64}$/.test(normalizedKey)) {
    throw new Error("Invalid BUYER_PRIVATE_KEY: expected 64 hex chars (with or without 0x).");
  }

  const [
    { registerExactEvmScheme },
    { wrapFetchWithPayment, x402Client },
    { privateKeyToAccount },
  ] = await Promise.all([
    import("@x402/evm/exact/client"),
    import("@x402/fetch"),
    import("viem/accounts"),
  ]);

  const client = new x402Client()
    .setSpendControls({ maxAmountPerPayment: maxPaymentUsd })
    .registerPolicy((_version, reqs) => reqs.filter((r) => r.network === BASE_MAINNET));
  registerExactEvmScheme(client, {
    signer: privateKeyToAccount(normalizedKey),
    networks: [BASE_MAINNET],
  });

  const noRedirectFetch = (input, init) => fetch(input, { ...init, redirect: "error" });
  return wrapFetchWithPayment(noRedirectFetch, client);
}

async function fetchJson(fetchImpl, url) {
  const res = await fetchImpl(url, {
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(TIMEOUT_MS),
  });
  const text = await res.text();
  let body = null;
  try {
    body = JSON.parse(text);
  } catch {
    body = null;
  }
  if (!res.ok || body === null) {
    throw new Error(
      `HTTP ${res.status} from ${url}: ${body?.message || body?.error || text.slice(0, 160) || "failed"}`,
    );
  }
  return body;
}

async function main() {
  const baseUrl = resolveBaseUrl(process.env.EXACTJSON_BASE_URL);
  const maxPaymentUsd = parseMaxPaymentUsd(process.env.MAX_PAYMENT_USD);
  const pkgUrl = `${baseUrl}/v1/oss/package-audit?package=${encodeURIComponent(pkgName)}&ecosystem=${encodeURIComponent(ecosystem)}`;
  const cveUrl = `${baseUrl}/v1/sec/cve-triage?cve=${encodeURIComponent(cveId)}`;

  const rawKey = process.env.BUYER_PRIVATE_KEY?.trim();
  if (dryRunFlag || !rawKey) {
    await preview402("OSS Package Audit", pkgUrl);
    await preview402("CVE Triage", cveUrl);
    console.log("\nDry-run complete ($0.00 spent). Set BUYER_PRIVATE_KEY to run live paid calls.");
    return;
  }

  const paidFetch = await createPaidFetch(rawKey, maxPaymentUsd);
  const [audit, cve] = await Promise.all([
    fetchJson(paidFetch, pkgUrl),
    fetchJson(paidFetch, cveUrl),
  ]);

  console.log(
    `Package: ${audit.ecosystem}/${audit.package}@${audit.version ?? "latest"} -> ${audit.risk_tier} (${audit.risk_score}/100)`,
  );
  console.log(
    `  Vulns: ${audit.vulnerabilities.total_count} total (${audit.vulnerabilities.critical_or_high_count} critical/high) | Age: ${audit.supply_chain.package_age_days ?? "n/a"}d | Install hooks: ${audit.supply_chain.has_install_scripts}`,
  );
  console.log(
    `CVE:     ${cve.cve} -> ${cve.urgency_tier} (score ${cve.priority_score}/100, KEV=${cve.exploitation.in_cisa_kev}, EPSS=${cve.exploitation.epss_30d_probability ?? "n/a"})`,
  );

  const shouldBlock =
    audit.risk_tier === "CRITICAL" ||
    audit.vulnerabilities.critical_or_high_count > 0 ||
    cve.urgency_tier === "ACT_IMMEDIATELY";

  if (shouldBlock) {
    console.error("\nCI Gate: BLOCKED (critical package or active KEV/high-EPSS CVE detected).");
    process.exitCode = 1;
  } else {
    console.log("\nCI Gate: PASS");
  }
}

main().catch((err) => {
  console.error("ci-security-gate failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
