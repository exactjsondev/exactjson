import { BoundedTtlCache, isolateCache } from "../../../lib/cache";

export const NEGATIVE_CACHE_MAX_ENTRIES = 256;
export const NEGATIVE_CACHE_TTL_MS = 180_000; // 3 minutes

const negativeCaches = new WeakMap<BoundedTtlCache, BoundedTtlCache>();

export function getNegativeCache(primaryCache: BoundedTtlCache = isolateCache): BoundedTtlCache {
  let cache = negativeCaches.get(primaryCache);
  if (!cache) {
    cache = new BoundedTtlCache(NEGATIVE_CACHE_MAX_ENTRIES);
    negativeCaches.set(primaryCache, cache);
  }
  return cache;
}

export function clearSecurityNegativeCache(primaryCache: BoundedTtlCache = isolateCache): void {
  negativeCaches.get(primaryCache)?.clear();
}
