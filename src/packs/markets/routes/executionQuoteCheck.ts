import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache, referenceCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { parsePerpCoin, type ValidationResult } from "../../../lib/validation";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings, CacheStatus, QuoteCheckPerpSide } from "../../../types";
import { fetchHyperliquidL2Book, fetchHyperliquidMetaMap } from "../providers/hyperliquid";
import { computePerpsQuoteCheck } from "../services/executionQuoteCheck";

export interface ExecutionQuoteCheckDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
}

const DEFAULT_PERPS_SIZES_USD = [1_000, 10_000, 50_000, 100_000] as const;
const MIN_SIZE_USD = 10;
const MAX_PERPS_SIZE_USD = 50_000_000;

function parseMode(raw: string | undefined): ValidationResult<"perps"> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: "perps" };
  }
  if (raw.length > 32) {
    return { ok: false, error: "Invalid mode. Only 'perps' (Hyperliquid L2) is supported." };
  }
  const norm = raw.trim().toLowerCase();
  if (norm === "perps") {
    return { ok: true, value: "perps" };
  }
  return {
    ok: false,
    error: `Unsupported mode '${norm.slice(0, 32)}'. Only 'perps' (Hyperliquid L2) is supported.`,
  };
}

function parsePerpSide(raw: string | undefined): ValidationResult<QuoteCheckPerpSide> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: "both" };
  }
  if (raw.length > 32) {
    return { ok: false, error: "Invalid side. Expected 'buy', 'sell', or 'both'." };
  }
  const norm = raw.trim().toLowerCase();
  if (norm === "buy" || norm === "sell" || norm === "both") {
    return { ok: true, value: norm };
  }
  return { ok: false, error: `Invalid side '${norm.slice(0, 32)}'. Expected 'buy', 'sell', or 'both'.` };
}

function parseSizesUsd(
  raw: string | undefined,
  defaults: readonly number[],
  maxTiers: number,
  maxSizeUsd: number,
): ValidationResult<number[]> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: [...defaults] };
  }
  if (raw.length > 128) {
    return { ok: false, error: "Query parameter 'sizes_usd' is too long." };
  }

  const parts = raw.split(",").map((p) => p.trim());

  if (parts.length === 0 || parts.length > maxTiers || parts.some((p) => p.length === 0)) {
    return {
      ok: false,
      error: `Query parameter 'sizes_usd' accepts between 1 and ${maxTiers} comma-separated USD tiers.`,
    };
  }

  const deduped = new Set<number>();
  for (const part of parts) {
    if (!/^\d+(?:\.\d+)?$/.test(part)) {
      return {
        ok: false,
        error: `Each tier in 'sizes_usd' must be a decimal number between ${MIN_SIZE_USD} and ${maxSizeUsd}.`,
      };
    }
    const num = Number(part);
    if (!Number.isFinite(num) || Number.isNaN(num) || num < MIN_SIZE_USD || num > maxSizeUsd) {
      return {
        ok: false,
        error: `Each tier in 'sizes_usd' must be between ${MIN_SIZE_USD} and ${maxSizeUsd}.`,
      };
    }
    deduped.add(Math.round(num * 100) / 100);
  }

  return { ok: true, value: Array.from(deduped).sort((a, b) => a - b) };
}

export function createExecutionQuoteCheckHandler(deps: ExecutionQuoteCheckDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const metaCache = deps.cache ?? referenceCache;
  const fetchImpl = deps.fetchImpl ?? fetch;

  return async (c: Context<AppBindings>) => {
    const parsedMode = parseMode(c.req.query("mode"));
    if (!parsedMode.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_MODE");
      return c.json({ error: "INVALID_MODE", message: parsedMode.error }, 400);
    }

    const parsedCoin = parsePerpCoin(c.req.query("coin"));
    if (!parsedCoin.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_COIN");
      return c.json({ error: "INVALID_COIN", message: parsedCoin.error }, 400);
    }

    const parsedSide = parsePerpSide(c.req.query("side"));
    if (!parsedSide.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_SIDE");
      return c.json({ error: "INVALID_SIDE", message: parsedSide.error }, 400);
    }

    const parsedSizes = parseSizesUsd(
      c.req.query("sizes_usd"),
      DEFAULT_PERPS_SIZES_USD,
      4,
      MAX_PERPS_SIZE_USD,
    );
    if (!parsedSizes.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_SIZES");
      return c.json({ error: "INVALID_SIZES", message: parsedSizes.error }, 400);
    }

    const waitUntil = createWaitUntil(c);
    const { lookupKey, stripped } = parsedCoin.value;
    c.set("query_target", `perps:${stripped}:${parsedSide.value}`);
    c.set("upstream_source", "hyperliquid");

    try {
      const { map, cacheHit: metaHit } = await fetchHyperliquidMetaMap(
        metaCache,
        fetchImpl,
        waitUntil,
      );
      const entry = map.get(lookupKey);

      if (!entry) {
        c.set("cache_status", metaHit ? "HIT" : "MISS");
        c.set("upstream_error", "COIN_NOT_FOUND");
        return c.json(
          {
            error: "COIN_NOT_FOUND",
            message: `Perpetual market '${stripped}' was not found on Hyperliquid. Payment was not settled.`,
          },
          404,
        );
      }

      c.set("query_target", `perps:${entry.canonicalName}:${parsedSide.value}`);

      const { book, cacheHit: bookHit } = await fetchHyperliquidL2Book(
        entry.canonicalName,
        cache,
        fetchImpl,
        waitUntil,
      );

      const cacheStatus: CacheStatus =
        metaHit && bookHit ? "HIT" : metaHit || bookHit ? "PARTIAL" : "MISS";
      c.set("cache_status", cacheStatus);

      const payload = computePerpsQuoteCheck(entry, book, {
        side: parsedSide.value,
        sizesUsd: parsedSizes.value,
      });
      return c.json(payload, 200);
    } catch (err) {
      const code = err instanceof UpstreamError ? err.code : "HYPERLIQUID_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message: "Hyperliquid orderbook data is temporarily unavailable. Payment was not settled.",
        },
        502,
      );
    }
  };
}

export const executionQuoteCheckHandler = createExecutionQuoteCheckHandler();
