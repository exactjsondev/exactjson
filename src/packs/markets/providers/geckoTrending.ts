import { type BoundedTtlCache, TTL_MS, referenceCache, withTwoTierCache } from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { roundTo, toFiniteNumber } from "../../../lib/numbers";
import type { TrendingSolanaPool } from "../../../types";

const GECKO_TRENDING_URL =
  "https://api.geckoterminal.com/api/v2/networks/solana/trending_pools?page=1";
const JUPITER_TRENDING_URL =
  "https://api.jup.ag/tokens/v2/toptrending/24h?limit=20";
const CACHE_KEY = "solana:trending:v2";

export type SolanaTrendingSource = "geckoterminal" | "jupiter";

// Skip wrapped SOL and top stablecoins when surfacing trending Solana tokens
const EXCLUDED_BASE_MINTS = new Set([
  "So11111111111111111111111111111111111111112",
  "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v",
  "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB",
]);

interface RawTrendingPool {
  attributes?: {
    address?: unknown;
    name?: unknown;
    pool_created_at?: unknown;
    base_token_price_usd?: unknown;
    fdv_usd?: unknown;
    reserve_in_usd?: unknown;
    volume_usd?: { h24?: unknown };
    price_change_percentage?: { h24?: unknown };
    transactions?: {
      h24?: {
        buys?: unknown;
        sells?: unknown;
        unique_traders?: unknown;
      };
    };
  };
  relationships?: {
    base_token?: { data?: { id?: unknown } };
    dex?: { data?: { id?: unknown } };
  };
}

function roundPriceUsd(value: number, standardDecimals: number = 10): number {
  if (!Number.isFinite(value) || value === 0) return 0;
  if (Math.abs(value) >= 1e-4) {
    return roundTo(value, standardDecimals);
  }
  return Number(value.toPrecision(6));
}

export function parseTrendingSolanaPools(raw: unknown): TrendingSolanaPool[] {
  if (!raw || typeof raw !== "object" || !("data" in raw)) {
    throw new UpstreamError("GECKOTERMINAL", "GECKOTERMINAL_BAD_PAYLOAD", "Missing data array");
  }
  const items = (raw as { data?: unknown }).data;
  if (!Array.isArray(items)) {
    throw new UpstreamError("GECKOTERMINAL", "GECKOTERMINAL_BAD_PAYLOAD", "Invalid data array");
  }

  const seenMints = new Set<string>();
  const pools: TrendingSolanaPool[] = [];

  for (const item of items as RawTrendingPool[]) {
    if (!item || typeof item !== "object") continue;
    const baseTokenId = item.relationships?.base_token?.data?.id;
    if (typeof baseTokenId !== "string" || !baseTokenId.startsWith("solana_")) continue;

    const mint = baseTokenId.slice("solana_".length).trim();
    if (!mint || EXCLUDED_BASE_MINTS.has(mint) || seenMints.has(mint)) continue;
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;

    seenMints.add(mint);

    const attrs = item.attributes ?? {};
    const poolName = typeof attrs.name === "string" ? attrs.name.trim() : mint;
    const slashIdx = poolName.indexOf("/");
    const symbol = slashIdx > 0 ? poolName.slice(0, slashIdx).trim() : null;

    const priceRaw = toFiniteNumber(attrs.base_token_price_usd);
    const liqRaw = toFiniteNumber(attrs.reserve_in_usd) ?? 0;
    const volRaw = toFiniteNumber(attrs.volume_usd?.h24) ?? 0;
    const fdvRaw = toFiniteNumber(attrs.fdv_usd);
    const tx24 = attrs.transactions?.h24;

    const buysRaw = toFiniteNumber(tx24?.buys);
    const sellsRaw = toFiniteNumber(tx24?.sells);
    const tradersRaw = toFiniteNumber(tx24?.unique_traders);

    pools.push({
      mint,
      symbol: symbol && symbol.length > 0 ? symbol : null,
      poolName,
      poolAddress: typeof attrs.address === "string" ? attrs.address : null,
      dex: typeof item.relationships?.dex?.data?.id === "string" ? item.relationships.dex.data.id : null,
      priceUsd: priceRaw !== null && priceRaw >= 0 ? roundPriceUsd(priceRaw, 10) : null,
      liquidityUsd: roundTo(Math.max(0, liqRaw), 2),
      volume24hUsd: roundTo(Math.max(0, volRaw), 2),
      fdvUsd: fdvRaw !== null && fdvRaw >= 0 ? roundTo(fdvRaw, 2) : null,
      priceChange24hPct: toFiniteNumber(attrs.price_change_percentage?.h24),
      buys24h: buysRaw !== null && buysRaw >= 0 ? buysRaw : null,
      sells24h: sellsRaw !== null && sellsRaw >= 0 ? sellsRaw : null,
      uniqueTraders24h: tradersRaw !== null && tradersRaw >= 0 ? tradersRaw : null,
      poolCreatedAt: typeof attrs.pool_created_at === "string" ? attrs.pool_created_at : null,
    });
  }

  return pools;
}

interface RawJupiterTrendingToken {
  id?: unknown;
  name?: unknown;
  symbol?: unknown;
  usdPrice?: unknown;
  liquidity?: unknown;
  fdv?: unknown;
  firstPool?: {
    id?: unknown;
    createdAt?: unknown;
  };
  stats24h?: {
    priceChange?: unknown;
    buyVolume?: unknown;
    sellVolume?: unknown;
    numBuys?: unknown;
    numSells?: unknown;
    numTraders?: unknown;
  };
}

export function parseJupiterTrendingSolanaPools(raw: unknown): TrendingSolanaPool[] {
  if (!Array.isArray(raw)) {
    throw new UpstreamError("JUPITER", "JUPITER_BAD_PAYLOAD", "Invalid Jupiter trending array");
  }

  const seenMints = new Set<string>();
  const pools: TrendingSolanaPool[] = [];

  for (const item of raw as RawJupiterTrendingToken[]) {
    if (!item || typeof item !== "object") continue;
    const mint = typeof item.id === "string" ? item.id.trim() : "";
    if (!mint || EXCLUDED_BASE_MINTS.has(mint) || seenMints.has(mint)) continue;
    if (!/^[1-9A-HJ-NP-Za-km-z]{32,44}$/.test(mint)) continue;

    seenMints.add(mint);

    const symbol =
      typeof item.symbol === "string" && item.symbol.trim().length > 0
        ? item.symbol.trim()
        : null;
    const tokenName =
      typeof item.name === "string" && item.name.trim().length > 0 ? item.name.trim() : null;
    const poolName = tokenName ?? symbol ?? mint;

    const priceRaw = toFiniteNumber(item.usdPrice);
    const liqRaw = toFiniteNumber(item.liquidity) ?? 0;
    const buyVol = toFiniteNumber(item.stats24h?.buyVolume);
    const sellVol = toFiniteNumber(item.stats24h?.sellVolume);
    const volRaw =
      (buyVol !== null && buyVol > 0 ? buyVol : 0) +
      (sellVol !== null && sellVol > 0 ? sellVol : 0);
    const fdvRaw = toFiniteNumber(item.fdv);
    const buysRaw = toFiniteNumber(item.stats24h?.numBuys);
    const sellsRaw = toFiniteNumber(item.stats24h?.numSells);
    const tradersRaw = toFiniteNumber(item.stats24h?.numTraders);

    pools.push({
      mint,
      symbol,
      poolName,
      poolAddress:
        typeof item.firstPool?.id === "string" && item.firstPool.id.trim().length > 0
          ? item.firstPool.id.trim()
          : null,
      dex: null,
      priceUsd: priceRaw !== null && priceRaw >= 0 ? roundPriceUsd(priceRaw, 10) : null,
      liquidityUsd: roundTo(Math.max(0, liqRaw), 2),
      volume24hUsd: roundTo(Math.max(0, volRaw), 2),
      fdvUsd: fdvRaw !== null && fdvRaw >= 0 ? roundTo(fdvRaw, 2) : null,
      priceChange24hPct: toFiniteNumber(item.stats24h?.priceChange),
      buys24h: buysRaw !== null && buysRaw >= 0 ? buysRaw : null,
      sells24h: sellsRaw !== null && sellsRaw >= 0 ? sellsRaw : null,
      uniqueTraders24h: tradersRaw !== null && tradersRaw >= 0 ? tradersRaw : null,
      poolCreatedAt:
        typeof item.firstPool?.createdAt === "string" && item.firstPool.createdAt.trim().length > 0
          ? item.firstPool.createdAt.trim()
          : null,
    });
  }

  return pools;
}

function isRetryableTrendingFailure(err: unknown): boolean {
  if (!(err instanceof UpstreamError)) return false;
  return (
    err.httpStatus === 429 ||
    err.httpStatus === 403 ||
    (err.httpStatus !== null && err.httpStatus >= 500) ||
    err.code === "GECKOTERMINAL_EMPTY" ||
    err.code.endsWith("_TIMEOUT") ||
    err.code.endsWith("_NETWORK_ERROR")
  );
}

interface CachedTrendingResult {
  pools: TrendingSolanaPool[];
  source: SolanaTrendingSource;
}

export async function fetchTrendingSolanaPools(
  cache: BoundedTtlCache = referenceCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ pools: TrendingSolanaPool[]; source: SolanaTrendingSource; cacheHit: boolean }> {
  const { value, cacheHit } = await withTwoTierCache<CachedTrendingResult>({
    key: CACHE_KEY,
    ttlMs: TTL_MS.GECKO_TRENDING,
    cache,
    waitUntil,
    fetcher: async () => {
      try {
        const result = await fetchJsonWithTimeout<unknown>(GECKO_TRENDING_URL, {
          provider: "GECKOTERMINAL",
          method: "GET",
          fetchImpl,
        });

        if (result.status !== "ok") {
          throw new UpstreamError(
            "GECKOTERMINAL",
            "GECKOTERMINAL_EMPTY",
            "Empty trending pools response"
          );
        }

        const pools = parseTrendingSolanaPools(result.data);
        if (pools.length === 0) {
          throw new UpstreamError(
            "GECKOTERMINAL",
            "GECKOTERMINAL_EMPTY",
            "No eligible trending pools returned"
          );
        }

        return { pools, source: "geckoterminal" };
      } catch (primaryErr) {
        if (!isRetryableTrendingFailure(primaryErr)) {
          throw primaryErr;
        }

        // Fallback: Jupiter Token API v2 trending (AWS CloudFront — resilient to CF shared-IP 429s)
        try {
          const jupRes = await fetchJsonWithTimeout<unknown>(JUPITER_TRENDING_URL, {
            provider: "JUPITER",
            method: "GET",
            fetchImpl,
          });
          if (jupRes.status !== "ok") {
            throw primaryErr;
          }
          const pools = parseJupiterTrendingSolanaPools(jupRes.data);
          if (pools.length === 0) {
            throw primaryErr;
          }
          return { pools, source: "jupiter" };
        } catch {
          throw primaryErr;
        }
      }
    },
  });

  return { pools: value.pools, source: value.source, cacheHit };
}
