import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { parseEvmAddress, parseEvmChain } from "../../../lib/validation";
import { fetchDefiLlamaCoinPrice } from "../providers/defillamaCoins";
import { fetchDexScreenerEvmPairs } from "../providers/dexscreener";
import { fetchGoPlusTokenSecurity } from "../providers/goplus";
import {
  type HoneypotIsProviderResult,
  fetchHoneypotIsResult,
} from "../providers/honeypotIs";
import { createWaitUntil } from "../../../middleware/telemetry";
import { computeEvmSafety } from "../services/evmSafetyScoring";
import type {
  AppBindings,
  CacheStatus,
  DexScreenerAggregated,
  EvmEngineStatus,
  GoPlusTokenSecurity,
  HoneypotIsResult,
} from "../../../types";

export interface EvmSafetyDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
}

export function createEvmSafetyHandler(deps: EvmSafetyDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const fetchImpl = deps.fetchImpl ?? fetch;

  return async (c: Context<AppBindings>) => {
    const parsedAddress = parseEvmAddress(c.req.query("address"));
    if (!parsedAddress.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_ADDRESS");
      return c.json(
        {
          error: "INVALID_ADDRESS",
          message: parsedAddress.error,
        },
        400
      );
    }

    const parsedChain = parseEvmChain(c.req.query("chain"));
    if (!parsedChain.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_CHAIN");
      return c.json(
        {
          error: "INVALID_CHAIN",
          message: parsedChain.error,
        },
        400
      );
    }

    const address = parsedAddress.value;
    const chain = parsedChain.value;
    c.set("query_target", `${chain.key}:${address}`);
    c.set(
      "upstream_source",
      chain.honeypotSupported ? "goplus,honeypot_is,dexscreener" : "goplus,dexscreener"
    );

    const waitUntil = createWaitUntil(c);
    const [goplusSettled, honeypotSettled, dexSettled] = await Promise.allSettled([
      fetchGoPlusTokenSecurity(chain.chainId, address, cache, fetchImpl, waitUntil),
      chain.honeypotSupported
        ? fetchHoneypotIsResult(chain.chainId, address, cache, fetchImpl, waitUntil)
        : Promise.resolve<HoneypotIsProviderResult | null>(null),
      fetchDexScreenerEvmPairs(chain, address, cache, fetchImpl, waitUntil),
    ]);

    const cacheHits: boolean[] = [];

    let goplusData: GoPlusTokenSecurity | null = null;
    let goplusStatus: EvmEngineStatus = "unavailable";
    let goplusErrCode: string | null = null;

    if (goplusSettled.status === "fulfilled") {
      if (goplusSettled.value.status === "ok") {
        goplusData = goplusSettled.value.data;
        goplusStatus = "ok";
        cacheHits.push(goplusSettled.value.cacheHit);
      } else {
        goplusStatus = "not_found";
      }
    } else {
      goplusErrCode =
        goplusSettled.reason instanceof UpstreamError
          ? goplusSettled.reason.code
          : "GOPLUS_ERROR";
    }

    let honeypotData: HoneypotIsResult | null = null;
    let honeypotStatus: EvmEngineStatus = chain.honeypotSupported
      ? "unavailable"
      : "unsupported_chain";
    let honeypotErrCode: string | null = null;

    if (chain.honeypotSupported) {
      if (honeypotSettled.status === "fulfilled" && honeypotSettled.value !== null) {
        if (honeypotSettled.value.status === "ok") {
          honeypotData = honeypotSettled.value.data;
          honeypotStatus = "ok";
          cacheHits.push(honeypotSettled.value.cacheHit);
        } else {
          honeypotStatus = "not_found";
        }
      } else if (honeypotSettled.status === "rejected") {
        honeypotErrCode =
          honeypotSettled.reason instanceof UpstreamError
            ? honeypotSettled.reason.code
            : "HONEYPOT_IS_ERROR";
      }
    }

    let dexData: DexScreenerAggregated;
    let marketSource: "dexscreener" | "geckoterminal" | "honeypot_is" | "goplus";
    const extraMarketSources: string[] = [];

    if (dexSettled.status === "fulfilled") {
      dexData = dexSettled.value.data;
      marketSource =
        dexSettled.value.source === "geckoterminal" ? "geckoterminal" : "dexscreener";
      cacheHits.push(dexSettled.value.cacheHit);
    } else {
      const dexErrCode =
        dexSettled.reason instanceof UpstreamError
          ? dexSettled.reason.code
          : "DEXSCREENER_ERROR";

      // Fallback when DEX Screener & GeckoTerminal are rate-limited/unavailable:
      // synthesize real DEX liquidity from Honeypot.is pair / GoPlus dex[] + optional DeFiLlama spot price.
      // Strictly fail closed (502) if neither security engine reports positive DEX liquidity.
      const honeypotLiq =
        typeof honeypotData?.pairLiquidityUsd === "number" &&
        Number.isFinite(honeypotData.pairLiquidityUsd) &&
        honeypotData.pairLiquidityUsd > 0
          ? honeypotData.pairLiquidityUsd
          : null;
      const goplusLiq =
        typeof goplusData?.dexTotalLiquidityUsd === "number" &&
        Number.isFinite(goplusData.dexTotalLiquidityUsd) &&
        goplusData.dexTotalLiquidityUsd > 0 &&
        (goplusData.dexPoolCount ?? 0) > 0
          ? goplusData.dexTotalLiquidityUsd
          : null;

      if ((goplusData === null && honeypotData === null) || (honeypotLiq === null && goplusLiq === null)) {
        c.set("cache_status", "MISS");
        c.set("upstream_error", dexErrCode);
        return c.json(
          {
            error: "UPSTREAM_UNAVAILABLE",
            upstream_error: dexErrCode,
            message: "EVM DEX market data is temporarily unavailable. Payment was not settled.",
          },
          502
        );
      }

      const preferHoneypot = honeypotLiq !== null && (goplusLiq === null || honeypotLiq >= goplusLiq);
      const totalLiquidityUsd = Math.max(honeypotLiq ?? 0, goplusLiq ?? 0);
      const pairCount = Math.max(goplusData?.dexPoolCount ?? 0, honeypotLiq !== null ? 1 : 0);
      const primaryDex = preferHoneypot
        ? (honeypotData?.primaryDex ?? goplusData?.primaryDex ?? null)
        : (goplusData?.primaryDex ?? honeypotData?.primaryDex ?? null);
      const primaryPairAddress = preferHoneypot
        ? (honeypotData?.primaryPairAddress ?? goplusData?.primaryPairAddress ?? null)
        : (goplusData?.primaryPairAddress ?? honeypotData?.primaryPairAddress ?? null);

      let spotPriceUsd: number | null = null;
      let spotSymbol: string | null = null;
      try {
        const llama = await fetchDefiLlamaCoinPrice(chain, address, cache, fetchImpl, waitUntil);
        if (llama.data) {
          spotPriceUsd = llama.data.priceUsd;
          spotSymbol = llama.data.symbol;
          cacheHits.push(llama.cacheHit);
          extraMarketSources.push("defillama");
        }
      } catch {
        // Best-effort spot price enrichment; keep price_usd null if DeFiLlama fails
      }

      dexData = {
        pairCount,
        totalLiquidityUsd,
        volume24hUsd: null,
        priceUsd: spotPriceUsd,
        priceChange24hPct: null,
        fdvUsd: null,
        primaryDex,
        primaryPairAddress,
        symbol: goplusData?.tokenSymbol ?? honeypotData?.tokenSymbol ?? spotSymbol,
        name: goplusData?.tokenName ?? honeypotData?.tokenName ?? null,
        earliestPairCreatedAt: honeypotData?.pairCreatedAt ?? null,
      };
      marketSource = preferHoneypot ? "honeypot_is" : "goplus";
    }

    // Fail-closed invariant: never score or settle without at least one security engine
    if (goplusData === null && honeypotData === null) {
      const anyUpstreamError = goplusErrCode !== null || honeypotErrCode !== null;
      c.set("cache_status", cacheHits.some(Boolean) ? "PARTIAL" : "MISS");

      if (!anyUpstreamError && dexData.pairCount === 0) {
        c.set("upstream_error", "TOKEN_NOT_FOUND");
        return c.json(
          {
            error: "TOKEN_NOT_FOUND",
            message: `No security report or ${chain.key} DEX pairs found for ${address}. Payment was not settled.`,
          },
          404
        );
      }

      const errorCode =
        goplusErrCode ??
        honeypotErrCode ??
        (chain.honeypotSupported ? "EVM_SECURITY_NOT_FOUND" : "GOPLUS_NOT_FOUND");

      c.set("upstream_error", errorCode);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: errorCode,
          message:
            "EVM security engines are unavailable for this token; refusing to score without risk data. Payment was not settled.",
        },
        502
      );
    }

    const allHit = cacheHits.length > 0 && cacheHits.every(Boolean);
    const anyHit = cacheHits.some(Boolean);
    const cacheStatus: CacheStatus = allHit ? "HIT" : anyHit ? "PARTIAL" : "MISS";

    const activeSourceSet = new Set<string>();
    if (goplusData !== null) activeSourceSet.add("goplus");
    if (honeypotData !== null) activeSourceSet.add("honeypot_is");
    activeSourceSet.add(marketSource);
    for (const s of extraMarketSources) activeSourceSet.add(s);

    c.set("cache_status", cacheStatus);
    c.set("upstream_source", Array.from(activeSourceSet).join(","));

    const payload = computeEvmSafety(address, chain, goplusData, honeypotData, dexData, {
      fetchedAtIso: new Date().toISOString(),
      marketSource,
      extraMarketSources,
      goplusStatus,
      honeypotStatus,
    });

    return c.json(payload, 200);
  };
}

export const evmSafetyHandler = createEvmSafetyHandler();
