import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { parseEvmAddress, parseEvmChain } from "../../../lib/validation";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings, CacheStatus } from "../../../types";
import {
  fetchEvmOnchainAccount,
  fetchGoPlusAddressSecurity,
} from "../providers/evmAddressRisk";
import { computeEvmAddressRisk } from "../services/evmAddressRisk";

export interface EvmAddressRiskDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createEvmAddressRiskHandler(deps: EvmAddressRiskDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowProvider = deps.nowMs ?? (() => Date.now());

  return async (c: Context<AppBindings>) => {
    const parsedAddr = parseEvmAddress(c.req.query("address"));
    if (!parsedAddr.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_ADDRESS");
      return c.json({ error: "INVALID_ADDRESS", message: parsedAddr.error }, 400);
    }

    const parsedChain = parseEvmChain(c.req.query("chain"));
    if (!parsedChain.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_CHAIN");
      return c.json({ error: "INVALID_CHAIN", message: parsedChain.error }, 400);
    }

    const address = parsedAddr.value;
    const chain = parsedChain.value;
    c.set("query_target", `${chain.key}:${address}`);
    const waitUntil = createWaitUntil(c);

    const [goplusSettled, rpcSettled] = await Promise.allSettled([
      fetchGoPlusAddressSecurity(chain.chainId, address, cache, fetchImpl, waitUntil),
      fetchEvmOnchainAccount(chain.key, address, cache, fetchImpl, waitUntil),
    ]);

    // Fail closed whenever primary GoPlus address threat engine fails
    if (goplusSettled.status === "rejected") {
      const code =
        goplusSettled.reason instanceof UpstreamError
          ? goplusSettled.reason.code
          : "GOPLUS_ADDRESS_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message:
            "Primary EVM address threat-intelligence engine is unavailable; refusing to clear counterparty address. Payment was not settled.",
        },
        502,
      );
    }

    const goplusRes = goplusSettled.value;
    const onchainRes = rpcSettled.status === "fulfilled" ? rpcSettled.value : null;

    const hits = onchainRes !== null ? [goplusRes.cacheHit, onchainRes.cacheHit] : [goplusRes.cacheHit];
    const cacheStatus: CacheStatus = hits.every(Boolean)
      ? "HIT"
      : hits.some(Boolean)
        ? "PARTIAL"
        : "MISS";

    c.set("cache_status", cacheStatus);
    const body = computeEvmAddressRisk(
      address,
      chain,
      goplusRes.data,
      onchainRes?.data ?? null,
      nowProvider(),
    );
    c.set("upstream_source", body.metadata.sources.join(","));
    return c.json(body, 200);
  };
}

export const evmAddressRiskHandler = createEvmAddressRiskHandler();
