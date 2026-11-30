import type { MiddlewareHandler } from "hono";
import { getEndpointByPath } from "../config/catalog";
import { type BoundedTtlCache, isolateCache, TTL_MS } from "../lib/cache";
import type { AppBindings } from "../types";

const PAUSE_CACHE_KEY = "service_control:state";

export interface ServiceControlState {
  paused: boolean;
  updated_at: string | null;
}

export interface GetServiceControlOptions {
  bypassCache?: boolean;
  throwOnError?: boolean;
}

const lastKnownStateByCache = new WeakMap<BoundedTtlCache, ServiceControlState>();
const inFlightControlReads = new WeakMap<BoundedTtlCache, Promise<ServiceControlState>>();

export async function getServiceControlState(
  db: D1Database | undefined,
  cache: BoundedTtlCache = isolateCache,
  bypassCacheOrOptions: boolean | GetServiceControlOptions = false,
): Promise<ServiceControlState> {
  const bypassCache =
    typeof bypassCacheOrOptions === "boolean"
      ? bypassCacheOrOptions
      : Boolean(bypassCacheOrOptions.bypassCache);
  const throwOnError =
    typeof bypassCacheOrOptions === "boolean"
      ? false
      : Boolean(bypassCacheOrOptions.throwOnError);

  if (!bypassCache) {
    const cached = cache.get<ServiceControlState>(PAUSE_CACHE_KEY);
    if (cached.hit) {
      return cached.value;
    }
  }

  if (!db) {
    return { paused: false, updated_at: null };
  }

  if (!bypassCache) {
    const existingFlight = inFlightControlReads.get(cache);
    if (existingFlight) {
      try {
        return await existingFlight;
      } catch (err) {
        if (throwOnError) throw err;
        const lastKnown = lastKnownStateByCache.get(cache);
        return lastKnown?.paused ? lastKnown : { paused: false, updated_at: null };
      }
    }
  }

  const readPromise = (async (): Promise<ServiceControlState> => {
    const row = await db
      .prepare("SELECT paused, updated_at FROM service_control WHERE id = ?")
      .bind(1)
      .first<{ paused: number; updated_at: string }>();

    const state: ServiceControlState = {
      paused: row ? Number(row.paused) === 1 : false,
      updated_at: row?.updated_at ?? null,
    };

    cache.set(PAUSE_CACHE_KEY, state, TTL_MS.PAUSE_STATE);
    lastKnownStateByCache.set(cache, state);
    return state;
  })();

  if (!bypassCache) {
    inFlightControlReads.set(cache, readPromise);
  }

  try {
    return await readPromise;
  } catch (err) {
    if (throwOnError) {
      throw err;
    }
    // Preserve fail-closed paused state if D1 refresh fails while operator kill switch was active
    const lastKnown = lastKnownStateByCache.get(cache);
    if (lastKnown?.paused) {
      cache.set(PAUSE_CACHE_KEY, lastKnown, TTL_MS.PAUSE_STATE);
      return lastKnown;
    }
    return { paused: false, updated_at: null };
  } finally {
    if (!bypassCache && inFlightControlReads.get(cache) === readPromise) {
      inFlightControlReads.delete(cache);
    }
  }
}

export async function setServicePaused(
  db: D1Database,
  paused: boolean,
  cache: BoundedTtlCache = isolateCache,
): Promise<ServiceControlState> {
  const updatedAt = new Date().toISOString();
  const pausedInt = paused ? 1 : 0;

  await db
    .prepare(
      `INSERT INTO service_control (id, paused, updated_at)
       VALUES (?, ?, ?)
       ON CONFLICT(id) DO UPDATE SET paused = excluded.paused, updated_at = excluded.updated_at`,
    )
    .bind(1, pausedInt, updatedAt)
    .run();

  const nextState: ServiceControlState = { paused, updated_at: updatedAt };
  cache.set(PAUSE_CACHE_KEY, nextState, TTL_MS.PAUSE_STATE);
  lastKnownStateByCache.set(cache, nextState);
  return nextState;
}

export function clearServiceControlCache(cache: BoundedTtlCache = isolateCache): void {
  cache.delete(PAUSE_CACHE_KEY);
  lastKnownStateByCache.delete(cache);
}

/**
 * Runs on /v1/* BEFORE x402 payment middleware.
 * When operator switches API to Paused, returns 503 immediately so zero charges occur.
 */
export const serviceControlMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  const endpoint = c.get("matched_endpoint") ?? getEndpointByPath(c.req.path);
  const methodMatches =
    endpoint !== undefined &&
    (c.req.method === endpoint.method || (endpoint.method === "GET" && c.req.method === "HEAD"));
  if (!endpoint || !methodMatches) {
    return next();
  }

  const state = await getServiceControlState(c.env.DB);
  if (state.paused) {
    c.set("cache_status", "NONE");
    c.set("upstream_error", "SERVICE_PAUSED");
    return c.json(
      {
        error: "SERVICE_PAUSED",
        message:
          "ExactJSON paid endpoints are currently paused by the operator. No payment was charged.",
      },
      503,
    );
  }

  await next();
};
