import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { roundTo, toFiniteNumber } from "../../../lib/numbers";
import type { EvmChainConfig } from "../../../types";

const DEFILLAMA_COINS_BASE_URL = "https://coins.llama.fi/prices/current";

interface RawDefiLlamaCoin {
  price?: unknown;
  symbol?: unknown;
  decimals?: unknown;
  confidence?: unknown;
}

interface RawDefiLlamaCoinsResponse {
  coins?: unknown;
}

export interface DefiLlamaCoinSpot {
  priceUsd: number;
  symbol: string | null;
  decimals: number | null;
}

function roundPriceUsd(value: number, standardDecimals: number = 8): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  if (Math.abs(value) >= 1e-4) {
    return roundTo(value, standardDecimals);
  }
  return Number(value.toPrecision(6));
}

export function parseDefiLlamaCoinPrice(
  coinKey: string,
  raw: unknown
): DefiLlamaCoinSpot | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    throw new UpstreamError(
      "DEFILLAMA_COINS",
      "DEFILLAMA_COINS_BAD_PAYLOAD",
      "Unexpected DeFiLlama Coins payload shape"
    );
  }
  const coins = (raw as RawDefiLlamaCoinsResponse).coins;
  if (!coins || typeof coins !== "object" || Array.isArray(coins)) {
    throw new UpstreamError(
      "DEFILLAMA_COINS",
      "DEFILLAMA_COINS_BAD_PAYLOAD",
      "DeFiLlama Coins response missing coins object"
    );
  }

  const record = coins as Record<string, unknown>;
  const direct = record[coinKey] as RawDefiLlamaCoin | undefined;
  let entry = direct;
  if (!entry) {
    const targetLower = coinKey.toLowerCase();
    for (const [k, v] of Object.entries(record)) {
      if (k.toLowerCase() === targetLower) {
        entry = v as RawDefiLlamaCoin;
        break;
      }
    }
  }

  if (!entry || typeof entry !== "object") {
    return null;
  }

  const price = toFiniteNumber(entry.price);
  if (price === null || price <= 0) {
    return null;
  }

  const decimalsRaw = toFiniteNumber(entry.decimals);
  return {
    priceUsd: roundPriceUsd(price, 8),
    symbol:
      typeof entry.symbol === "string" && entry.symbol.trim().length > 0
        ? entry.symbol.trim()
        : null,
    decimals:
      decimalsRaw !== null && Number.isInteger(decimalsRaw) && decimalsRaw >= 0 && decimalsRaw <= 36
        ? decimalsRaw
        : null,
  };
}

export async function fetchDefiLlamaCoinPrice(
  chain: EvmChainConfig,
  address: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ data: DefiLlamaCoinSpot | null; cacheHit: boolean }> {
  const normalizedAddr = address.toLowerCase();
  const coinKey = `${chain.key}:${normalizedAddr}`;
  const cacheKey = `defillama:coin:${coinKey}`;

  const { value, cacheHit } = await withTwoTierCache<DefiLlamaCoinSpot | null>({
    key: cacheKey,
    ttlMs: TTL_MS.DEXSCREENER_PAIRS,
    cache,
    useEdgeCache: cache === isolateCache,
    waitUntil,
    shouldCache: (v) => v !== null,
    fetcher: async () => {
      const res = await fetchJsonWithTimeout<unknown>(
        `${DEFILLAMA_COINS_BASE_URL}/${encodeURIComponent(coinKey)}`,
        {
          provider: "DEFILLAMA_COINS",
          method: "GET",
          allow404: true,
          fetchImpl,
        }
      );
      if (res.status === "not_found") {
        return null;
      }
      return parseDefiLlamaCoinPrice(coinKey, res.data);
    },
  });

  return { data: value, cacheHit };
}
