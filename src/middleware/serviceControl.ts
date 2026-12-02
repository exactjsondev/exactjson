import type { MiddlewareHandler } from "hono";
import { getEndpointByPath } from "../config/catalog";
import { type BoundedTtlCache, isolateCache, TTL_MS } from "../lib/cache";
import type { AppBindings } from "../types";

const PAUSE_CACHE_KEY = "service_control:state";
export const MAX_UNPAUSED_STALE_MS = 60_000;

export interface ServiceControlState {
  paused: boolean;
  updated_at: string | null;
  unavailable?: boolean;
}

export interface GetServiceControlOptions {
  bypassCache?: boolean;
  throwOnError?: boolean;
  nowMs?: number;
}

interface LastKnownControlEntry {
  state: ServiceControlState;
  recordedAtMs: number;
}

const lastKnownStateByCache = new WeakMap<BoundedTtlCache, LastKnownControlEntry>();
const inFlightControlReads = new WeakMap<BoundedTtlCache, Promise<ServiceControlState>>();

function resolveFallbackControlState(
  cache: BoundedTtlCache,
  nowMs: number,
): ServiceControlState {
  const lastKnown = lastKnownStateByCache.get(cache);
  if (lastKnown) {
    // Keep active operator pauses fail-closed indefinitely; cap unpaused fallback to MAX_UNPAUSED_STALE_MS
    if (lastKnown.state.paused || nowMs - lastKnown.recordedAtMs <= MAX_UNPAUSED_STALE_MS) {
      return lastKnown.state;
    }
  }
  return { paused: true, updated_at: null, unavailable: true };
}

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
  const nowMs =
    typeof bypassCacheOrOptions === "object" && bypassCacheOrOptions.nowMs !== undefined
      ? bypassCacheOrOptions.nowMs
      : Date.now();

  if (!bypassCache) {
    const cached = cache.get<ServiceControlState>(PAUSE_CACHE_KEY, nowMs);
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
        return resolveFallbackControlState(cache, nowMs);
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

    cache.set(PAUSE_CACHE_KEY, state, TTL_MS.PAUSE_STATE, nowMs);
    lastKnownStateByCache.set(cache, { state, recordedAtMs: nowMs });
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
    // Preserve recent last-known state on transient D1 blips; fail closed once stale or on cold isolates
    const fallbackState = resolveFallbackControlState(cache, nowMs);
    cache.set(PAUSE_CACHE_KEY, fallbackState, TTL_MS.PAUSE_STATE, nowMs);
    return fallbackState;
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
  nowMs: number = Date.now(),
): Promise<ServiceControlState> {
  const updatedAt = new Date(nowMs).toISOString();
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
  cache.set(PAUSE_CACHE_KEY, nextState, TTL_MS.PAUSE_STATE, nowMs);
  lastKnownStateByCache.set(cache, { state: nextState, recordedAtMs: nowMs });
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

  if (c.env.APP_ENV === "mainnet" && !c.env.DB) {
    c.set("cache_status", "NONE");
    c.set("upstream_error", "SERVICE_CONTROL_UNAVAILABLE");
    return c.json(
      {
        error: "SERVICE_CONTROL_UNAVAILABLE",
        message:
          "Service control database is temporarily unavailable. Refusing to settle payment while pause state cannot be verified.",
      },
      503,
    );
  }

  const state = await getServiceControlState(c.env.DB);
  if (state.unavailable) {
    c.set("cache_status", "NONE");
    c.set("upstream_error", "SERVICE_CONTROL_UNAVAILABLE");
    return c.json(
      {
        error: "SERVICE_CONTROL_UNAVAILABLE",
        message:
          "Service control state is temporarily unavailable. No payment was charged.",
      },
      503,
    );
  }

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
