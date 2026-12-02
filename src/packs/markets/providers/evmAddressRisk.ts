import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { toFiniteNumber } from "../../../lib/numbers";
import type { EvmChainKey } from "../../../types";

const GOPLUS_ADDRESS_URL = "https://api.gopluslabs.io/api/v1/address_security";

const PUBLIC_EVM_RPC_BY_CHAIN: Readonly<Record<EvmChainKey, string>> = {
  base: "https://mainnet.base.org",
  ethereum: "https://ethereum-rpc.publicnode.com",
  arbitrum: "https://arb1.arbitrum.io/rpc",
  optimism: "https://mainnet.optimism.io",
  polygon: "https://polygon-bor-rpc.publicnode.com",
  bsc: "https://bsc-dataseed.binance.org",
};

export interface GoPlusAddressSecurityData {
  sanctioned: boolean;
  phishingActivities: boolean;
  stealingAttack: boolean;
  cybercrime: boolean;
  moneyLaundering: boolean;
  mixer: boolean;
  darkwebTransactions: boolean;
  financialCrime: boolean;
  blackmailActivities: boolean;
  maliciousMiningActivities: boolean;
  honeypotRelatedAddress: boolean;
  fakeToken: boolean;
  fakeKyc: boolean;
  fakeStandardInterface: boolean;
  gasAbuse: boolean;
  reinit: boolean;
  blacklistDoubt: boolean;
  maliciousContractsCreated: number;
  reportedContractAddress: boolean | null;
  dataSources: readonly string[];
}

export interface EvmOnchainAccountData {
  bytecodeHex: string;
  bytecodeBytes: number;
  transactionCount: number;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function toFlagBool(value: unknown): boolean {
  return value === true || value === 1 || value === "1";
}

function toTriBool(value: unknown): boolean | null {
  if (value === true || value === 1 || value === "1") return true;
  if (value === false || value === 0 || value === "0") return false;
  return null;
}

export function parseGoPlusAddressSecurity(raw: unknown): GoPlusAddressSecurityData {
  if (!isPlainObject(raw)) {
    throw new UpstreamError("GOPLUS", "GOPLUS_BAD_PAYLOAD", "GoPlus returned unexpected payload");
  }
  const code = toFiniteNumber(raw.code);
  if (code === null) {
    throw new UpstreamError("GOPLUS", "GOPLUS_BAD_PAYLOAD", "GoPlus response missing code");
  }
  if (code !== 1) {
    const msg = typeof raw.message === "string" ? raw.message : `code ${code}`;
    const errCode =
      code === 4029 || /rate\s*limit|too\s*many/i.test(msg) ? "GOPLUS_429" : "GOPLUS_API_ERROR";
    throw new UpstreamError("GOPLUS", errCode, `GoPlus returned code ${code}: ${msg}`, null);
  }
  if (!isPlainObject(raw.result)) {
    throw new UpstreamError("GOPLUS", "GOPLUS_BAD_PAYLOAD", "GoPlus response missing result object");
  }

  const r = raw.result;
  const malCreated = toFiniteNumber(r.number_of_malicious_contracts_created);
  const rawSources = typeof r.data_source === "string" ? r.data_source : "";
  const dataSources = rawSources
    .split(",")
    .map((s) => s.trim())
    .filter((s) => s.length > 0);

  return {
    sanctioned: toFlagBool(r.sanctioned),
    phishingActivities: toFlagBool(r.phishing_activities),
    stealingAttack: toFlagBool(r.stealing_attack),
    cybercrime: toFlagBool(r.cybercrime),
    moneyLaundering: toFlagBool(r.money_laundering),
    mixer: toFlagBool(r.mixer),
    darkwebTransactions: toFlagBool(r.darkweb_transactions),
    financialCrime: toFlagBool(r.financial_crime),
    blackmailActivities: toFlagBool(r.blackmail_activities),
    maliciousMiningActivities: toFlagBool(r.malicious_mining_activities),
    honeypotRelatedAddress: toFlagBool(r.honeypot_related_address),
    fakeToken: toFlagBool(r.fake_token),
    fakeKyc: toFlagBool(r.fake_kyc),
    fakeStandardInterface: toFlagBool(r.fake_standard_interface),
    gasAbuse: toFlagBool(r.gas_abuse),
    reinit: toFlagBool(r.reinit),
    blacklistDoubt: toFlagBool(r.blacklist_doubt),
    maliciousContractsCreated:
      malCreated !== null && malCreated > 0 ? Math.round(malCreated) : 0,
    reportedContractAddress: toTriBool(r.contract_address),
    dataSources,
  };
}

export async function fetchGoPlusAddressSecurity(
  chainId: number,
  address: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: GoPlusAddressSecurityData; cacheHit: boolean }> {
  const normalized = address.toLowerCase();
  const { value, cacheHit } = await withTwoTierCache<GoPlusAddressSecurityData>({
    key: `goplus:addr:v1:${chainId}:${normalized}`,
    ttlMs: TTL_MS.EVM_ADDRESS_RISK,
    cache,
    waitUntil,
    fetcher: async () => {
      const url = `${GOPLUS_ADDRESS_URL}/${encodeURIComponent(normalized)}?chain_id=${encodeURIComponent(String(chainId))}`;
      const res = await fetchJsonWithTimeout<unknown>(url, {
        provider: "GOPLUS",
        redirectPolicy: "error",
        maxBytes: 128 * 1024,
        fetchImpl,
      });
      if (res.status !== "ok") {
        throw new UpstreamError("GOPLUS", "GOPLUS_UNAVAILABLE", "GoPlus address security unavailable");
      }
      return parseGoPlusAddressSecurity(res.data);
    },
  });

  return { data: value, cacheHit };
}

interface JsonRpcResponseItem {
  id?: unknown;
  result?: unknown;
  error?: unknown;
}

export async function fetchEvmOnchainAccount(
  chainKey: EvmChainKey,
  address: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: EvmOnchainAccountData; cacheHit: boolean }> {
  const normalized = address.toLowerCase();
  const rpcUrl = PUBLIC_EVM_RPC_BY_CHAIN[chainKey];

  const { value, cacheHit } = await withTwoTierCache<EvmOnchainAccountData>({
    key: `evmrpc:acct:v2:${chainKey}:${normalized}`,
    ttlMs: TTL_MS.EVM_ADDRESS_RISK,
    cache,
    waitUntil,
    fetcher: async () => {
      const batchBody = [
        { jsonrpc: "2.0", id: 1, method: "eth_getCode", params: [normalized, "latest"] },
        {
          jsonrpc: "2.0",
          id: 2,
          method: "eth_getTransactionCount",
          params: [normalized, "latest"],
        },
      ];
      const res = await fetchJsonWithTimeout<unknown>(rpcUrl, {
        provider: "EVM_RPC",
        method: "POST",
        body: batchBody,
        timeoutMs: 3000,
        redirectPolicy: "error",
        maxBytes: 256 * 1024,
        fetchImpl,
      });
      if (res.status !== "ok" || !Array.isArray(res.data)) {
        throw new UpstreamError("EVM_RPC", "EVM_RPC_BAD_PAYLOAD", "EVM RPC batch returned invalid response");
      }

      const items = res.data as JsonRpcResponseItem[];
      const codeItem = items.find((i) => i?.id === 1);
      const nonceItem = items.find((i) => i?.id === 2);

      if (
        !codeItem ||
        codeItem.error ||
        typeof codeItem.result !== "string" ||
        !/^0x[0-9a-fA-F]*$/.test(codeItem.result) ||
        !nonceItem ||
        nonceItem.error ||
        typeof nonceItem.result !== "string" ||
        !/^0x[0-9a-fA-F]+$/.test(nonceItem.result)
      ) {
        throw new UpstreamError("EVM_RPC", "EVM_RPC_CALL_ERROR", "EVM RPC eth_getCode/getTransactionCount error");
      }

      const rawCode = codeItem.result.toLowerCase();
      const hexPayload = rawCode.slice(2);
      const bytecodeBytes = Math.floor(hexPayload.length / 2);
      const txCount = Number.parseInt(nonceItem.result.slice(2), 16);
      // Cap cached hex to <=98 chars: preserves exact EIP-7702 (48) & EIP-1167 (92) matching without 50 KB cache bloat
      const boundedBytecodeHex = rawCode.length <= 96 ? rawCode : rawCode.slice(0, 98);

      return {
        bytecodeHex: boundedBytecodeHex,
        bytecodeBytes: Number.isFinite(bytecodeBytes) && bytecodeBytes >= 0 ? bytecodeBytes : 0,
        transactionCount: Number.isFinite(txCount) && txCount >= 0 ? txCount : 0,
      };
    },
  });

  return { data: value, cacheHit };
}
