import {
  type BoundedTtlCache,
  TTL_MS,
  referenceCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { roundTo, toFiniteNumber } from "../../../lib/numbers";

const DEFILLAMA_STABLECOINS_URL = "https://stablecoins.llama.fi/stablecoins?includePrices=true";
const MAX_STABLECOINS_BYTES = 2 * 1024 * 1024;

export interface StablecoinChainShare {
  chain: string;
  circulatingSupply: number;
  sharePct: number;
}

export interface SlimStablecoinEntry {
  id: string;
  symbol: string;
  name: string;
  geckoId: string | null;
  pegType: string;
  pegMechanism: string;
  priceUsd: number | null;
  circulatingCurrent: number;
  circulatingPrevDay: number | null;
  circulatingPrevWeek: number | null;
  circulatingPrevMonth: number | null;
  chainCount: number;
  hhiIndex: number;
  topChains: readonly StablecoinChainShare[];
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

function extractPegBucketValue(bucket: unknown, pegType: string): number | null {
  if (!isPlainObject(bucket)) return null;
  const direct = toFiniteNumber(bucket[pegType]);
  if (direct !== null && direct >= 0) return direct;
  for (const val of Object.values(bucket)) {
    const num = toFiniteNumber(val);
    if (num !== null && num >= 0) return num;
  }
  return null;
}

export function parseDefiLlamaStablecoins(raw: unknown): SlimStablecoinEntry[] {
  if (!isPlainObject(raw) || !Array.isArray(raw.peggedAssets)) {
    throw new UpstreamError(
      "DEFILLAMA_STABLES",
      "DEFILLAMA_STABLES_BAD_SCHEMA",
      "DeFiLlama stablecoins response missing peggedAssets array",
    );
  }

  const parsed: SlimStablecoinEntry[] = [];

  for (const item of raw.peggedAssets) {
    if (!isPlainObject(item)) continue;
    const symbol = typeof item.symbol === "string" ? item.symbol.trim() : "";
    const name = typeof item.name === "string" ? item.name.trim() : "";
    const pegType = typeof item.pegType === "string" ? item.pegType.trim() : "";
    if (!symbol || !name || !pegType) continue;

    const circulatingCurrent = extractPegBucketValue(item.circulating, pegType);
    if (circulatingCurrent === null || circulatingCurrent <= 0) continue;

    const priceRaw = toFiniteNumber(item.price);
    const priceUsd = priceRaw !== null && priceRaw > 0 ? priceRaw : null;

    const circulatingPrevDay = extractPegBucketValue(item.circulatingPrevDay, pegType);
    const circulatingPrevWeek = extractPegBucketValue(item.circulatingPrevWeek, pegType);
    const circulatingPrevMonth = extractPegBucketValue(item.circulatingPrevMonth, pegType);

    const chainTotals: Array<{ chain: string; amount: number }> = [];
    if (isPlainObject(item.chainCirculating)) {
      for (const [chainName, chainObj] of Object.entries(item.chainCirculating)) {
        if (!isPlainObject(chainObj)) continue;
        const amt = extractPegBucketValue(chainObj.current, pegType);
        if (amt !== null && amt > 0) {
          chainTotals.push({ chain: chainName, amount: amt });
        }
      }
    }

    chainTotals.sort((a, b) => b.amount - a.amount);
    const sumChains = chainTotals.reduce((acc, c) => acc + c.amount, 0);
    const denom = sumChains > 0 ? sumChains : circulatingCurrent;

    let hhiFloat = 0;
    for (const c of chainTotals) {
      const pct = (c.amount / denom) * 100;
      hhiFloat += pct * pct;
    }
    const hhiIndex = chainTotals.length > 0 ? Math.min(10000, Math.round(hhiFloat)) : 10000;

    const topChains: StablecoinChainShare[] = chainTotals.slice(0, 4).map((c) => ({
      chain: c.chain,
      circulatingSupply: roundTo(c.amount, 2),
      sharePct: Math.min(100, roundTo((c.amount / denom) * 100, 2)),
    }));

    parsed.push({
      id: typeof item.id === "string" ? item.id : symbol.toLowerCase(),
      symbol,
      name,
      geckoId: typeof item.gecko_id === "string" && item.gecko_id.trim() ? item.gecko_id.trim() : null,
      pegType,
      pegMechanism:
        typeof item.pegMechanism === "string" && item.pegMechanism.trim()
          ? item.pegMechanism.trim().toLowerCase()
          : "unknown",
      priceUsd,
      circulatingCurrent: roundTo(circulatingCurrent, 2),
      circulatingPrevDay: circulatingPrevDay !== null ? roundTo(circulatingPrevDay, 2) : null,
      circulatingPrevWeek: circulatingPrevWeek !== null ? roundTo(circulatingPrevWeek, 2) : null,
      circulatingPrevMonth: circulatingPrevMonth !== null ? roundTo(circulatingPrevMonth, 2) : null,
      chainCount: chainTotals.length,
      hhiIndex,
      topChains,
    });
  }

  if (parsed.length === 0) {
    throw new UpstreamError(
      "DEFILLAMA_STABLES",
      "DEFILLAMA_STABLES_EMPTY",
      "DeFiLlama stablecoins returned zero valid pegged assets",
    );
  }

  parsed.sort((a, b) => {
    const aUsdApprox = a.pegType === "peggedUSD" ? a.circulatingCurrent : a.circulatingCurrent * (a.priceUsd ?? 1);
    const bUsdApprox = b.pegType === "peggedUSD" ? b.circulatingCurrent : b.circulatingCurrent * (b.priceUsd ?? 1);
    return bUsdApprox - aUsdApprox;
  });

  return parsed;
}

export async function fetchStablecoinsUniverse(
  cache: BoundedTtlCache = referenceCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ entries: readonly SlimStablecoinEntry[]; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<SlimStablecoinEntry[]>({
    key: "defillama:stablecoins:slim:v1",
    ttlMs: TTL_MS.DEFI_STABLECOINS,
    cache,
    waitUntil,
    shouldCache: (arr) => Array.isArray(arr) && arr.length > 0,
    fetcher: async () => {
      const res = await fetchJsonWithTimeout<unknown>(DEFILLAMA_STABLECOINS_URL, {
        provider: "DEFILLAMA_STABLES",
        timeoutMs: 4500,
        redirectPolicy: "error",
        maxBytes: MAX_STABLECOINS_BYTES,
        fetchImpl,
      });
      if (res.status !== "ok") {
        throw new UpstreamError(
          "DEFILLAMA_STABLES",
          "DEFILLAMA_STABLES_UNAVAILABLE",
          "DeFiLlama stablecoins feed unavailable",
        );
      }
      return parseDefiLlamaStablecoins(res.data);
    },
  });

  return { entries: value, cacheHit };
}
