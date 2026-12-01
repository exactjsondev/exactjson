import type { Context } from "hono";
import { type BoundedTtlCache, referenceCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings } from "../../../types";
import { fetchStablecoinsUniverse } from "../providers/stablecoinsHealth";
import {
  computeStablecoinsHealth,
  parseStablecoinsHealthInput,
} from "../services/stablecoinsHealth";

export interface StablecoinsHealthDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createStablecoinsHealthHandler(deps: StablecoinsHealthDeps = {}) {
  const cache = deps.cache ?? referenceCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowProvider = deps.nowMs ?? (() => Date.now());

  return async (c: Context<AppBindings>) => {
    const parsed = parseStablecoinsHealthInput({
      symbol: c.req.query("symbol"),
      peg: c.req.query("peg"),
      limit: c.req.query("limit"),
    });

    if (!parsed.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_STABLECOIN_QUERY");
      return c.json({ error: "INVALID_STABLECOIN_QUERY", message: parsed.error }, 400);
    }

    const input = parsed.value;
    c.set("query_target", input.symbol ? input.symbol.toUpperCase() : `peg:${input.peg}`);
    const waitUntil = createWaitUntil(c);

    try {
      const { entries, cacheHit } = await fetchStablecoinsUniverse(cache, fetchImpl, waitUntil);
      c.set("cache_status", cacheHit ? "HIT" : "MISS");

      const result = computeStablecoinsHealth(input, entries, nowProvider());
      if (result.status === "not_found") {
        c.set("upstream_error", "STABLECOIN_NOT_FOUND");
        return c.json(
          {
            error: "STABLECOIN_NOT_FOUND",
            message: `No tracked stablecoin matched symbol '${input.symbol}'. Payment was not settled.`,
          },
          404,
        );
      }

      c.set("upstream_source", "defillama_stablecoins");
      return c.json(result.data, 200);
    } catch (err) {
      const code = err instanceof UpstreamError ? err.code : "STABLECOINS_HEALTH_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message:
            "Primary stablecoin market feed is temporarily unavailable; refusing to report peg health without live data. Payment was not settled.",
        },
        502,
      );
    }
  };
}

export const stablecoinsHealthHandler = createStablecoinsHealthHandler();
