import type { MiddlewareHandler } from "hono";
import { getEndpointByStrictPath } from "../config/catalog";
import {
  type BoundedTtlCache,
  isolateCache,
  readEdgeCache,
  referenceCache,
  TTL_MS,
  writeEdgeCache,
} from "../lib/cache";
import { hasPaymentSignatureHeader } from "../lib/headers";
import type { AppBindings } from "../types";
import { createWaitUntil } from "./telemetry";

const PAUSE_CACHE_KEY = "service_control:state";
export const EDGE_PAUSE_CACHE_KEY = "control:service_control:state";
export const MAX_UNPAUSED_STALE_MS = 60_000;
export const SERVICE_CONTROL_READ_TIMEOUT_MS = 2_000;
export const PAUSE_PROACTIVE_REFRESH_MS = 10_000;
const MAX_EDGE_CLOCK_SKEW_MS = 5_000;

function resolveControlCache(cache: BoundedTtlCache): BoundedTtlCache {
  // Keep operator pause state in referenceCache so high-churn entity lookups in isolateCache cannot evict it
  return cache === isolateCache ? referenceCache : cache;
}

export function requiresServiceControlDb(
  env: Pick<AppBindings["Bindings"], "APP_ENV" | "X402_NETWORK">,
): boolean {
  const normalizedEnv = env.APP_ENV?.trim().toLowerCase();
  const normalizedNetwork = env.X402_NETWORK?.trim().toLowerCase();
  return normalizedEnv !== "testnet" || normalizedNetwork === "eip155:8453";
}

export interface ServiceControlState {
  paused: boolean;
  updated_at: string | null;
  unavailable?: boolean;
}

export interface EdgeServiceControlEntry {
  paused: boolean;
  updated_at: string | null;
  recordedAtMs: number;
}

export interface GetServiceControlOptions {
  bypassCache?: boolean;
  throwOnError?: boolean;
  nowMs?: number;
  waitUntil?: (promise: Promise<unknown>) => void;
  allowStaleWhileRevalidate?: boolean;
  readTimeoutMs?: number;
  useEdgeCache?: boolean;
  readEdge?: (
    key: string,
    ttlMs?: number,
    nowMs?: number,
  ) => Promise<{ hit: true; value: EdgeServiceControlEntry } | { hit: false }>;
  writeEdge?: (
    key: string,
    value: EdgeServiceControlEntry,
    ttlMs: number,
    nowMs?: number,
  ) => Promise<void>;
}

interface LastKnownControlEntry {
  state: ServiceControlState;
  recordedAtMs: number;
}

interface ControlCacheMeta {
  lastKnown: LastKnownControlEntry | null;
  backoffUntilMs: number;
  generation: number;
}

const cacheMetaByCache = new WeakMap<BoundedTtlCache, ControlCacheMeta>();
const inFlightControlReads = new WeakMap<BoundedTtlCache, Promise<ServiceControlState>>();

function getOrCreateCacheMeta(cache: BoundedTtlCache): ControlCacheMeta {
  let meta = cacheMetaByCache.get(cache);
  if (!meta) {
    meta = { lastKnown: null, backoffUntilMs: 0, generation: 0 };
    cacheMetaByCache.set(cache, meta);
  }
  return meta;
}

function parseEdgeServiceControlEntry(
  raw: unknown,
  nowMs: number,
): { state: ServiceControlState; recordedAtMs: number; remainingFreshMs: number } | null {
  if (!raw || typeof raw !== "object" || Array.isArray(raw)) {
    return null;
  }
  const record = raw as Record<string, unknown>;
  if (typeof record.paused !== "boolean") {
    return null;
  }
  if (record.updated_at !== null && typeof record.updated_at !== "string") {
    return null;
  }
  if (typeof record.recordedAtMs !== "number" || !Number.isFinite(record.recordedAtMs)) {
    return null;
  }
  // Reject future-dated entries beyond minor clock skew so edge cache can never stretch TTL
  if (record.recordedAtMs > nowMs + MAX_EDGE_CLOCK_SKEW_MS) {
    return null;
  }
  const ageMs = Math.max(0, nowMs - record.recordedAtMs);
  const remainingFreshMs = TTL_MS.PAUSE_STATE - ageMs;
  if (remainingFreshMs <= 0) {
    return null;
  }
  return {
    state: {
      paused: record.paused,
      updated_at: record.updated_at,
    },
    recordedAtMs: Math.min(record.recordedAtMs, nowMs),
    remainingFreshMs,
  };
}

function queryServiceControlWithTimeout(
  db: D1Database,
  timeoutMs: number,
): Promise<{ paused: number; updated_at: string } | null> {
  const queryPromise = db
    .prepare("SELECT paused, updated_at FROM service_control WHERE id = ?")
    .bind(1)
    .first<{ paused: number; updated_at: string }>();

  if (!Number.isFinite(timeoutMs) || timeoutMs <= 0) {
    return queryPromise;
  }

  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(new Error(`D1 service_control read timed out after ${Math.trunc(timeoutMs)}ms`));
    }, Math.trunc(timeoutMs));
  });

  // Prevent unhandled rejection if the underlying D1 query rejects after timeout
  void queryPromise.catch(() => {});

  return Promise.race([queryPromise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function resolveFallbackControlState(
  cache: BoundedTtlCache,
  nowMs: number,
): { state: ServiceControlState; backoffTtlMs: number } {
  const lastKnown = cacheMetaByCache.get(cache)?.lastKnown;
  if (lastKnown) {
    // Keep active operator pauses fail-closed indefinitely; cap unpaused fallback to MAX_UNPAUSED_STALE_MS
    if (lastKnown.state.paused) {
      return { state: lastKnown.state, backoffTtlMs: TTL_MS.PAUSE_STATE };
    }
    const ageMs = nowMs - lastKnown.recordedAtMs;
    if (ageMs <= MAX_UNPAUSED_STALE_MS) {
      const remainingStaleMs = Math.max(0, MAX_UNPAUSED_STALE_MS - ageMs);
      return {
        state: lastKnown.state,
        // Never allow cached unpaused fallback to outlive MAX_UNPAUSED_STALE_MS
        backoffTtlMs: Math.min(TTL_MS.PAUSE_STATE, remainingStaleMs),
      };
    }
  }
  return {
    state: { paused: true, updated_at: null, unavailable: true },
    backoffTtlMs: TTL_MS.PAUSE_STATE,
  };
}

export async function getServiceControlState(
  db: D1Database | undefined,
  cache: BoundedTtlCache = referenceCache,
  bypassCacheOrOptions: boolean | GetServiceControlOptions = false,
): Promise<ServiceControlState> {
  const targetCache = resolveControlCache(cache);
  const options: GetServiceControlOptions =
    typeof bypassCacheOrOptions === "boolean"
      ? { bypassCache: bypassCacheOrOptions }
      : bypassCacheOrOptions;

  const bypassCache = Boolean(options.bypassCache);
  const throwOnError = Boolean(options.throwOnError);
  const nowMs = options.nowMs !== undefined ? options.nowMs : Date.now();
  const waitUntil = options.waitUntil;
  const allowStaleWhileRevalidate = Boolean(options.allowStaleWhileRevalidate);
  const readTimeoutMs = options.readTimeoutMs ?? SERVICE_CONTROL_READ_TIMEOUT_MS;
  const useEdgeCache = options.useEdgeCache ?? targetCache === referenceCache;
  const readEdge = options.readEdge ?? readEdgeCache<EdgeServiceControlEntry>;
  const writeEdge = options.writeEdge ?? writeEdgeCache<EdgeServiceControlEntry>;

  const persistEdgeState = async (entry: EdgeServiceControlEntry): Promise<void> => {
    if (!useEdgeCache) return;
    const writePromise = Promise.resolve()
      .then(() => writeEdge(EDGE_PAUSE_CACHE_KEY, entry, TTL_MS.PAUSE_STATE, nowMs))
      .catch(() => {});
    if (waitUntil) {
      waitUntil(writePromise);
      return;
    }
    await writePromise;
  };

  const startControlRefresh = (
    skipEdgeRead: boolean,
    rethrowOnError: boolean,
  ): Promise<ServiceControlState> => {
    if (!db) {
      return Promise.resolve({ paused: false, updated_at: null });
    }

    const startMeta = getOrCreateCacheMeta(targetCache);
    const startGeneration = startMeta.generation;

    const readPromise = (async (): Promise<ServiceControlState> => {
      if (!bypassCache && !skipEdgeRead && useEdgeCache) {
        try {
          const edge = await readEdge(EDGE_PAUSE_CACHE_KEY, TTL_MS.PAUSE_STATE, nowMs);
          if (edge.hit) {
            const parsed = parseEdgeServiceControlEntry(edge.value, nowMs);
            if (parsed) {
              const currentMeta = cacheMetaByCache.get(targetCache);
              if (currentMeta === startMeta && currentMeta.generation === startGeneration) {
                targetCache.set(PAUSE_CACHE_KEY, parsed.state, parsed.remainingFreshMs, nowMs);
                currentMeta.lastKnown = {
                  state: parsed.state,
                  recordedAtMs: parsed.recordedAtMs,
                };
                currentMeta.backoffUntilMs = 0;
              }
              return parsed.state;
            }
          }
        } catch {
          // Non-fatal: fall through to authoritative D1 read
        }
      }

      const row = await queryServiceControlWithTimeout(db, readTimeoutMs);
      const state: ServiceControlState = {
        paused: row ? Number(row.paused) === 1 : false,
        updated_at: row?.updated_at ?? null,
      };

      const currentMeta = cacheMetaByCache.get(targetCache);
      if (currentMeta === startMeta && currentMeta.generation === startGeneration) {
        targetCache.set(PAUSE_CACHE_KEY, state, TTL_MS.PAUSE_STATE, nowMs);
        currentMeta.lastKnown = { state, recordedAtMs: nowMs };
        currentMeta.backoffUntilMs = 0;
        await persistEdgeState({
          paused: state.paused,
          updated_at: state.updated_at,
          recordedAtMs: nowMs,
        });
      }

      return state;
    })();

    if (!bypassCache) {
      inFlightControlReads.set(targetCache, readPromise);
    }

    return readPromise
      .catch((err) => {
        if (rethrowOnError) {
          throw err;
        }
        const detail = err instanceof Error ? err.message : "unknown D1 error";
        console.warn("D1 service_control read failed:", detail);

        // Preserve recent last-known state on transient D1 blips; fail closed once stale or on cold isolates
        const errNowMs = options.nowMs !== undefined ? options.nowMs : Date.now();
        const fallback = resolveFallbackControlState(targetCache, errNowMs);
        const currentMeta = cacheMetaByCache.get(targetCache);
        if (currentMeta === startMeta && currentMeta.generation === startGeneration) {
          targetCache.set(PAUSE_CACHE_KEY, fallback.state, fallback.backoffTtlMs, errNowMs);
          currentMeta.backoffUntilMs = errNowMs + fallback.backoffTtlMs;
        }
        return fallback.state;
      })
      .finally(() => {
        if (!bypassCache && inFlightControlReads.get(targetCache) === readPromise) {
          inFlightControlReads.delete(targetCache);
        }
      });
  };

  if (!bypassCache) {
    const cached = targetCache.get<ServiceControlState>(PAUSE_CACHE_KEY, nowMs);
    if (cached.hit) {
      // Proactive background refresh near TTL expiry keeps warm isolates at 0ms foreground latency
      if (db && waitUntil && !cached.value.paused && !cached.value.unavailable) {
        const meta = cacheMetaByCache.get(targetCache);
        if (
          meta?.lastKnown &&
          !meta.lastKnown.state.paused &&
          nowMs >= meta.backoffUntilMs &&
          !inFlightControlReads.has(targetCache)
        ) {
          const ageMs = nowMs - meta.lastKnown.recordedAtMs;
          if (ageMs >= PAUSE_PROACTIVE_REFRESH_MS && ageMs < TTL_MS.PAUSE_STATE) {
            waitUntil(startControlRefresh(true, false));
          }
        }
      }
      return cached.value;
    }
  }

  if (!db) {
    return { paused: false, updated_at: null };
  }

  // Unpaid 402 probes can never settle funds; serve recent unpaused state immediately and refresh in background
  if (!bypassCache && allowStaleWhileRevalidate && waitUntil) {
    const meta = cacheMetaByCache.get(targetCache);
    if (
      meta?.lastKnown &&
      !meta.lastKnown.state.paused &&
      nowMs - meta.lastKnown.recordedAtMs <= MAX_UNPAUSED_STALE_MS
    ) {
      if (nowMs >= meta.backoffUntilMs && !inFlightControlReads.has(targetCache)) {
        waitUntil(startControlRefresh(false, false));
      }
      return meta.lastKnown.state;
    }
  }

  if (!bypassCache) {
    const existingFlight = inFlightControlReads.get(targetCache);
    if (existingFlight) {
      try {
        return await existingFlight;
      } catch (err) {
        if (throwOnError) throw err;
        const errNowMs = options.nowMs !== undefined ? options.nowMs : Date.now();
        return resolveFallbackControlState(targetCache, errNowMs).state;
      }
    }
  }

  return startControlRefresh(false, throwOnError);
}

export async function setServicePaused(
  db: D1Database,
  paused: boolean,
  cache: BoundedTtlCache = referenceCache,
  nowMs: number = Date.now(),
): Promise<ServiceControlState> {
  const targetCache = resolveControlCache(cache);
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
  const meta = getOrCreateCacheMeta(targetCache);
  meta.generation += 1;
  meta.lastKnown = { state: nextState, recordedAtMs: nowMs };
  meta.backoffUntilMs = 0;
  targetCache.set(PAUSE_CACHE_KEY, nextState, TTL_MS.PAUSE_STATE, nowMs);
  if (targetCache === referenceCache) {
    await writeEdgeCache<EdgeServiceControlEntry>(
      EDGE_PAUSE_CACHE_KEY,
      { paused, updated_at: updatedAt, recordedAtMs: nowMs },
      TTL_MS.PAUSE_STATE,
      nowMs,
    );
  }
  return nextState;
}

export function clearServiceControlCache(cache: BoundedTtlCache = referenceCache): void {
  const targetCache = resolveControlCache(cache);
  targetCache.delete(PAUSE_CACHE_KEY);
  inFlightControlReads.delete(targetCache);
  const meta = cacheMetaByCache.get(targetCache);
  if (meta) {
    meta.generation += 1;
    meta.lastKnown = null;
    meta.backoffUntilMs = 0;
  }
  if (targetCache === referenceCache) {
    isolateCache.delete(PAUSE_CACHE_KEY);
  }
}

/**
 * Runs on /v1/* BEFORE x402 payment middleware.
 * When operator switches API to Paused, returns 503 immediately so zero charges occur.
 */
export const serviceControlMiddleware: MiddlewareHandler<AppBindings> = async (c, next) => {
  const endpoint = c.get("matched_endpoint") ?? getEndpointByStrictPath(c.req.path);
  const methodMatches =
    endpoint !== undefined &&
    (c.req.method === endpoint.method || (endpoint.method === "GET" && c.req.method === "HEAD"));
  if (!endpoint || !methodMatches) {
    return next();
  }

  if (requiresServiceControlDb(c.env) && !c.env.DB) {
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

  const hasPaymentHeader = hasPaymentSignatureHeader(c.req.raw.headers);
  const state = await getServiceControlState(c.env.DB, referenceCache, {
    waitUntil: createWaitUntil(c),
    allowStaleWhileRevalidate: !hasPaymentHeader,
  });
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
