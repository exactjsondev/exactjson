import { registerExactEvmScheme } from "@x402/evm/exact/client";
import {
  decodePaymentResponseHeader,
  type Network,
  wrapFetchWithPayment,
  x402Client,
} from "@x402/fetch";
import { generatePrivateKey, privateKeyToAccount } from "viem/accounts";

const MAX_SPEND_USD = "$0.05";
const MAX_USDC_ATOMIC = 50_000n; // $0.05 in 6-decimal USDC
const MAX_SESSION_SANITY_MICRO = 5_000_000n; // $5.00 hard ceiling for MAX_SESSION_SPEND_USD
const REQUEST_TIMEOUT_MS = 20_000;
const BASE_SEPOLIA: Network = "eip155:84532";
const BASE_MAINNET: Network = "eip155:8453";
const PRIVATE_KEY_RE = /^0x[0-9a-fA-F]{64}$/;
const DEFAULT_BASE_URL = "http://127.0.0.1:8787";
const TEST_PERP_COIN = "BTC";

function formatMicroUsdc(microUsdc: bigint): string {
  const whole = microUsdc / 1_000_000n;
  const frac = (microUsdc % 1_000_000n).toString().padStart(6, "0").replace(/0+$/, "");
  return frac.length >= 2
    ? `$${whole}.${frac}`
    : `$${whole}.${(microUsdc % 1_000_000n).toString().padStart(6, "0").slice(0, 2)}`;
}

function parseUsdLimit(
  rawValue: string | undefined,
  envName: string,
  defaultFormatted: string,
  maxMicroUsdc: bigint,
): { microUsdc: bigint; formatted: string } {
  const raw = rawValue?.trim() || defaultFormatted;
  const match = /^\$?(?:(\d+)(?:\.(\d{1,6}))?|\.(\d{1,6}))$/.exec(raw);
  if (!match) {
    throw new Error(
      `Invalid ${envName} value '${raw}': expected a positive USD amount such as '${defaultFormatted}'.`,
    );
  }
  const whole = match[1] ?? "0";
  const frac = (match[2] ?? match[3] ?? "").padEnd(6, "0");
  const microUsdc = BigInt(whole) * 1_000_000n + BigInt(frac);
  if (microUsdc <= 0n || microUsdc > maxMicroUsdc) {
    throw new Error(
      `Invalid ${envName} value '${raw}': amount must be greater than $0.00 and at most ${formatMicroUsdc(maxMicroUsdc)}.`,
    );
  }
  return { microUsdc, formatted: formatMicroUsdc(microUsdc) };
}

function resolveTargetBaseUrl(rawUrl: string, allowMainnet: boolean): string {
  const trimmed = rawUrl.replace(/\/+$/, "");
  const parsed = new URL(trimmed);
  if (parsed.username || parsed.password) {
    throw new Error("Target URL must not contain embedded credentials.");
  }
  if (parsed.search || parsed.hash) {
    throw new Error("Target URL must not contain a query string or fragment.");
  }
  if (parsed.pathname !== "" && parsed.pathname !== "/") {
    throw new Error("Target URL must be an origin without a base path.");
  }
  const isLocalHttp =
    parsed.protocol === "http:" &&
    (parsed.hostname === "localhost" || parsed.hostname === "127.0.0.1");
  if (allowMainnet && parsed.protocol !== "https:") {
    throw new Error(
      `Refusing to run --allow-mainnet against non-HTTPS target '${trimmed}'. HTTPS is required for mainnet payments.`,
    );
  }
  if (parsed.protocol !== "https:" && !isLocalHttp) {
    throw new Error(
      `Unsafe target URL '${trimmed}': HTTPS is required (http://localhost and http://127.0.0.1 allowed for local testnet only).`,
    );
  }
  return parsed.origin;
}

function getExplorerTxUrl(network: string | undefined, txHash: string | undefined): string | null {
  if (!txHash) return null;
  if (network === "eip155:8453") {
    return `https://basescan.org/tx/${txHash}`;
  }
  return `https://sepolia.basescan.org/tx/${txHash}`;
}

async function runPaidProbe(
  fetchWithPay: (input: RequestInfo | URL, init?: RequestInit) => Promise<Response>,
  label: string,
  url: string,
): Promise<boolean> {
  console.log(`\n--- [${label}] GET ${url} ---`);
  const started = Date.now();
  const res = await fetchWithPay(url, {
    method: "GET",
    headers: { Accept: "application/json" },
    redirect: "error",
    signal: AbortSignal.timeout(REQUEST_TIMEOUT_MS),
  });
  const elapsed = Date.now() - started;

  const paymentResponseRaw =
    res.headers.get("PAYMENT-RESPONSE") ?? res.headers.get("X-PAYMENT-RESPONSE");
  const extensionResponses = res.headers.get("EXTENSION-RESPONSES");

  console.log(`HTTP Status: ${res.status} (${elapsed}ms)`);
  console.log(`EXTENSION-RESPONSES: ${extensionResponses ? extensionResponses : "Not emitted"}`);

  if (paymentResponseRaw) {
    try {
      const decoded = decodePaymentResponseHeader(paymentResponseRaw);
      const txUrl = getExplorerTxUrl(decoded.network, decoded.transaction);
      console.log(`Settlement Success: ${decoded.success}`);
      console.log(`Network: ${decoded.network}`);
      console.log(`Payer: ${decoded.payer ?? "unknown"}`);
      console.log(`Tx Hash: ${decoded.transaction || "none"}`);
      if (txUrl) console.log(`Explorer: ${txUrl}`);
    } catch {
      console.log("PAYMENT-RESPONSE present (raw decode failed).");
    }
  } else {
    console.log("PAYMENT-RESPONSE: Not present (not settled)");
  }

  const text = await res.text();
  try {
    const parsed = JSON.parse(text) as Record<string, unknown>;
    console.log("Response preview:", JSON.stringify(parsed, null, 2).slice(0, 700));
  } catch {
    console.log("Response body:", text.slice(0, 400));
  }

  return res.status === 200 && Boolean(paymentResponseRaw);
}

async function main() {
  const args: string[] = process.argv.slice(2);
  const allowMainnet = args.includes("--allow-mainnet");
  const onlyArg = args.find((arg: string) => arg.startsWith("--only="));
  const onlyTarget = onlyArg ? onlyArg.slice("--only=".length).trim().toLowerCase() : null;
  const urlArg = args.find(
    (arg: string) => arg.startsWith("http://") || arg.startsWith("https://"),
  );
  const baseUrl = resolveTargetBaseUrl(
    urlArg ?? process.env.TARGET_BASE_URL ?? DEFAULT_BASE_URL,
    allowMainnet,
  );
  const defaultSessionSpendUsd = onlyTarget === "all" ? "$1.50" : "$1.00";
  const maxSessionSpend = parseUsdLimit(
    process.env.MAX_SESSION_SPEND_USD,
    "MAX_SESSION_SPEND_USD",
    defaultSessionSpendUsd,
    MAX_SESSION_SANITY_MICRO,
  );
  const allowedNetworksList: Network[] = allowMainnet
    ? [BASE_SEPOLIA, BASE_MAINNET]
    : [BASE_SEPOLIA];
  const allowedNetworks = new Set<string>(allowedNetworksList);

  const rawKey = process.env.TEST_BUYER_PRIVATE_KEY?.trim();

  if (!rawKey) {
    const freshKey = generatePrivateKey();
    const account = privateKeyToAccount(freshKey);

    console.log("==============================================================");
    console.log("No TEST_BUYER_PRIVATE_KEY set.");
    console.log("Generated a fresh throwaway Base Sepolia testnet wallet:");
    console.log("");
    console.log(`  Testnet Address:     ${account.address}`);
    console.log(`  Throwaway Key (hex): ${freshKey}`);
    console.log("");
    console.log("Next steps (100% free testnet USDC):");
    console.log("  1. Go to https://faucet.circle.com");
    console.log("  2. Select Network: 'Base Sepolia' and Token: 'USDC'");
    console.log(`  3. Paste address ${account.address} and request free test USDC`);
    console.log("  4. Load the key without persisting it in shell history:");
    console.log("     PowerShell:");
    console.log('       $sec = Read-Host -Prompt "TEST_BUYER_PRIVATE_KEY" -AsSecureString');
    console.log(
      '       $env:TEST_BUYER_PRIVATE_KEY = [System.Net.NetworkCredential]::new("", $sec).Password',
    );
    console.log(`       npm run test:payment -- ${baseUrl}`);
    console.log("     Bash / Zsh:");
    console.log(
      '       read -r -s -p "TEST_BUYER_PRIVATE_KEY: " TEST_BUYER_PRIVATE_KEY && echo && export TEST_BUYER_PRIVATE_KEY',
    );
    console.log(`       npm run test:payment -- ${baseUrl}`);
    console.log("     Or load via a gitignored chmod-600 .env file / secret manager.");
    console.log("==============================================================");
    console.log("Note: Throwaway testnet key ONLY. Never fund this key with real mainnet funds.");
    return;
  }

  const normalizedKey = /^0x/i.test(rawKey) ? `0x${rawKey.slice(2)}` : `0x${rawKey}`;
  if (!PRIVATE_KEY_RE.test(normalizedKey)) {
    throw new Error("Invalid TEST_BUYER_PRIVATE_KEY: expected 64 hex chars (with or without 0x).");
  }
  const account = privateKeyToAccount(normalizedKey as `0x${string}`);

  console.log(`Buyer Address: ${account.address}`);
  console.log(`Target Server: ${baseUrl}`);
  console.log(
    `Hard Spend Cap: ${MAX_SPEND_USD} per payment (${MAX_USDC_ATOMIC.toString()} atomic USDC)`,
  );
  console.log(
    `Session Spend Cap: ${maxSessionSpend.formatted} (${maxSessionSpend.microUsdc.toString()} atomic USDC)`,
  );
  console.log(
    `Allowed Networks: ${allowedNetworksList.join(", ")} (${allowMainnet ? "MAINNET ALLOWED via --allow-mainnet" : "Base Sepolia testnet only"})`,
  );

  const client = new x402Client();
  registerExactEvmScheme(client, { signer: account, networks: allowedNetworksList });
  client.registerPolicy((_version, reqs) => reqs.filter((r) => allowedNetworks.has(r.network)));

  // Layer 1: Built-in SDK spendControls cap ($0.05 max per payment)
  client.setSpendControls({
    maxAmountPerPayment: MAX_SPEND_USD,
  });

  // Layer 2: Explicit onBeforePaymentCreation hook enforcing network allowlist, per-payment cap, and monotonic session cap
  let sessionCommittedMicroUsdc = 0n;
  let inFlightReservedMicroUsdc = 0n;

  client.onBeforePaymentCreation(async ({ selectedRequirements }) => {
    if (!allowedNetworks.has(selectedRequirements.network)) {
      return {
        abort: true,
        reason: `Blocked disallowed network ${selectedRequirements.network}. Allowed: ${allowedNetworksList.join(", ")}.`,
      };
    }

    let atomicAmount: bigint;
    try {
      atomicAmount = BigInt(selectedRequirements.amount);
    } catch {
      return {
        abort: true,
        reason: "Blocked payment with invalid atomic amount.",
      };
    }
    if (atomicAmount <= 0n || atomicAmount > MAX_USDC_ATOMIC) {
      return {
        abort: true,
        reason: `Requested payment ${atomicAmount.toString()} atomic units is outside allowed bounds (1..${MAX_USDC_ATOMIC.toString()}).`,
      };
    }
    const projectedSessionMicro = sessionCommittedMicroUsdc + atomicAmount;
    if (projectedSessionMicro > maxSessionSpend.microUsdc) {
      return {
        abort: true,
        reason: `Cumulative session spend (${formatMicroUsdc(projectedSessionMicro)}) would exceed MAX_SESSION_SPEND_USD (${maxSessionSpend.formatted}).`,
      };
    }
    sessionCommittedMicroUsdc = projectedSessionMicro;
    inFlightReservedMicroUsdc = atomicAmount;
    return undefined;
  });

  client.onAfterPaymentCreation(async () => {
    inFlightReservedMicroUsdc = 0n;
  });

  client.onPaymentCreationFailure(async () => {
    if (inFlightReservedMicroUsdc > 0n) {
      sessionCommittedMicroUsdc =
        sessionCommittedMicroUsdc >= inFlightReservedMicroUsdc
          ? sessionCommittedMicroUsdc - inFlightReservedMicroUsdc
          : 0n;
      inFlightReservedMicroUsdc = 0n;
    }
  });

  const noRedirectFetch = ((input: RequestInfo | URL, init?: RequestInit) =>
    fetch(input, { ...init, redirect: "error" })) as typeof fetch;
  const fetchWithPay = wrapFetchWithPayment(noRedirectFetch, client);

  const targets: Array<{ key: string; label: string; url: string }> = [
    {
      key: "perps",
      label: "Hyperliquid Perps Snapshot ($0.005)",
      url: `${baseUrl}/v1/perps/snapshot?coin=${TEST_PERP_COIN}`,
    },
    {
      key: "screener",
      label: "Hyperliquid Perps Screener ($0.01)",
      url: `${baseUrl}/v1/perps/screener?limit=5`,
    },
    {
      key: "quote_check",
      label: "Execution Quote-Check Perps BTC ($0.01)",
      url: `${baseUrl}/v1/execution/quote-check?coin=${TEST_PERP_COIN}`,
    },
    {
      key: "macro",
      label: "US Macro Liquidity ($0.01)",
      url: `${baseUrl}/v1/macro/liquidity?lookback_obs=5`,
    },
    {
      key: "oss_package_audit",
      label: "OSS Package Audit npm lodash ($0.01)",
      url: `${baseUrl}/v1/oss/package-audit?package=lodash&ecosystem=npm`,
    },
    {
      key: "net_domain_trust",
      label: "Domain Trust stripe.com ($0.01)",
      url: `${baseUrl}/v1/net/domain-trust?domain=stripe.com`,
    },
    {
      key: "sec_cve_triage",
      label: "CVE Triage CVE-2024-3094 ($0.01)",
      url: `${baseUrl}/v1/sec/cve-triage?cve=CVE-2024-3094`,
    },
    {
      key: "oss_runtime_eol",
      label: "Runtime EOL Node.js 20 ($0.005)",
      url: `${baseUrl}/v1/oss/runtime-eol?product=nodejs&cycle=20`,
    },
    {
      key: "ai_model_audit",
      label: "AI Model Audit Qwen2.5-7B ($0.01)",
      url: `${baseUrl}/v1/ai/model-audit?model=Qwen/Qwen2.5-7B-Instruct`,
    },
    {
      key: "aviation_airport_delays",
      label: "Aviation Airport Delays JFK ($0.01)",
      url: `${baseUrl}/v1/aviation/airport-delays?airport=JFK`,
    },
    {
      key: "maritime_port_conditions",
      label: "Maritime Port Conditions Rotterdam ($0.01)",
      url: `${baseUrl}/v1/maritime/port-conditions?port=NLRTM`,
    },
    {
      key: "space_weather_gnss",
      label: "Space Weather GNSS & LEO Drag ($0.01)",
      url: `${baseUrl}/v1/space/weather-gnss?lat=37.77`,
    },
    {
      key: "geo_hazard_brief",
      label: "Geo Hazard Brief SF Coordinates ($0.015)",
      url: `${baseUrl}/v1/geo/hazard-brief?lat=37.7749&lon=-122.4194&radius_km=100`,
    },
    {
      key: "travel_destination_brief",
      label: "Travel Destination Brief Japan ($0.01)",
      url: `${baseUrl}/v1/travel/destination-brief?country=JP`,
    },
    {
      key: "solar_site_window",
      label: "Solar & Wind Site Window Amsterdam ($0.01)",
      url: `${baseUrl}/v1/solar/site-window?lat=52.3676&lon=4.9041`,
    },
    {
      key: "energy_grid_carbon",
      label: "EU Grid Carbon & Renewables DE ($0.005)",
      url: `${baseUrl}/v1/energy/grid-carbon?region=DE`,
    },
    {
      key: "commerce_vat_verify",
      label: "EU VIES VAT Verify Google Ireland ($0.01)",
      url: `${baseUrl}/v1/commerce/vat-verify?vat=IE6388047V`,
    },
    {
      key: "entity_company_verify",
      label: "Corporate KYB Verify Apple Inc. ($0.01)",
      url: `${baseUrl}/v1/entity/company-verify?query=Apple%20Inc.`,
    },
    {
      key: "consumer_safety_recall",
      label: "Consumer Safety Recall Stroller ($0.01)",
      url: `${baseUrl}/v1/consumer/safety-recall?query=stroller&category=consumer`,
    },
    {
      key: "gov_regulatory_pulse",
      label: "Federal Register Regulatory Pulse AI ($0.01)",
      url: `${baseUrl}/v1/gov/regulatory-pulse?query=artificial%20intelligence`,
    },
    {
      key: "macro_country_risk",
      label: "Sovereign Country Risk Netherlands ($0.01)",
      url: `${baseUrl}/v1/macro/country-risk?country=NL`,
    },
    {
      key: "science_citation_verify",
      label: "Science Citation Verify AlphaFold ($0.005)",
      url: `${baseUrl}/v1/science/citation-verify?doi=10.1038%2Fs41586-021-03819-2`,
    },
    {
      key: "chem_hazard_profile",
      label: "Chem Hazard Profile Benzene ($0.01)",
      url: `${baseUrl}/v1/chem/hazard-profile?query=71-43-2`,
    },
    {
      key: "bio_drug_trial_brief",
      label: "Bio Drug Trial Brief Semaglutide ($0.015)",
      url: `${baseUrl}/v1/bio/drug-trial-brief?drug=semaglutide`,
    },
  ];

  const marketsKeys = new Set(["perps", "screener", "quote_check", "macro"]);
  const securityKeys = new Set([
    "oss_package_audit",
    "net_domain_trust",
    "sec_cve_triage",
    "oss_runtime_eol",
    "ai_model_audit",
  ]);
  const worldKeys = new Set([
    "aviation_airport_delays",
    "maritime_port_conditions",
    "space_weather_gnss",
    "geo_hazard_brief",
    "travel_destination_brief",
    "solar_site_window",
    "energy_grid_carbon",
  ]);
  const commerceKeys = new Set([
    "commerce_vat_verify",
    "entity_company_verify",
    "consumer_safety_recall",
    "gov_regulatory_pulse",
    "macro_country_risk",
  ]);
  const researchKeys = new Set([
    "science_citation_verify",
    "chem_hazard_profile",
    "bio_drug_trial_brief",
  ]);
  const selected =
    onlyTarget === "all"
      ? targets
      : onlyTarget === "markets"
        ? targets.filter((t) => marketsKeys.has(t.key))
        : onlyTarget === "security"
          ? targets.filter((t) => securityKeys.has(t.key))
          : onlyTarget === "world"
            ? targets.filter((t) => worldKeys.has(t.key))
            : onlyTarget === "commerce"
              ? targets.filter((t) => commerceKeys.has(t.key))
              : onlyTarget === "research"
                ? targets.filter((t) => researchKeys.has(t.key))
                : onlyTarget
                  ? targets.filter((t) => t.key === onlyTarget)
                  : targets.filter((t) => t.key === "oss_package_audit" || t.key === "perps");

  if (selected.length === 0) {
    throw new Error(
      `Unknown --only=${onlyTarget}. Valid values: all, markets, security, world, commerce, research, ${targets.map((t) => t.key).join(", ")}`,
    );
  }

  const results: Array<{ key: string; ok: boolean }> = [];
  for (const target of selected) {
    const ok = await runPaidProbe(fetchWithPay, target.label, target.url);
    results.push({ key: target.key, ok });
  }

  console.log("\n==============================================================");
  console.log("Summary:", results.map((r) => `${r.key}=${r.ok ? "SETTLED" : "FAILED"}`).join(", "));
  console.log(
    `Session Signed Spend: ${formatMicroUsdc(sessionCommittedMicroUsdc)} / ${maxSessionSpend.formatted}`,
  );
  console.log("==============================================================");

  if (results.some((r) => !r.ok)) {
    process.exitCode = 1;
  }
}

main().catch((err) => {
  console.error("Payment test failed:", err instanceof Error ? err.message : err);
  process.exitCode = 1;
});
