import { afterEach, describe, expect, it, vi } from "vitest";
import { app } from "../src/index";
import { BoundedTtlCache, isolateCache, referenceCache, TTL_MS } from "../src/lib/cache";
import {
  clearServiceControlCache,
  EDGE_PAUSE_CACHE_KEY,
  type EdgeServiceControlEntry,
  getServiceControlState,
  MAX_UNPAUSED_STALE_MS,
  PAUSE_PROACTIVE_REFRESH_MS,
  setServicePaused,
} from "../src/middleware/serviceControl";
import type { Env } from "../src/types";

function createControllableDb(
  handler: () => Promise<{ paused: number; updated_at: string } | null>,
): D1Database {
  return {
    prepare() {
      return {
        bind() {
          return this;
        },
        async run() {
          return { meta: { changes: 1 } };
        },
        first: handler,
      };
    },
  } as unknown as D1Database;
}

describe("serviceControl resilience (bounded timeout, PoP edge cache, SWR)", () => {
  afterEach(() => {
    clearServiceControlCache();
    vi.restoreAllMocks();
  });

  it("times out stalled D1 reads on cold isolates, unblocks concurrent callers together, and fails closed", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const cache = new BoundedTtlCache(10);
    let readCalls = 0;

    const hangingDb = createControllableDb(() => {
      readCalls += 1;
      return new Promise(() => {
        // Intentionally never resolves to simulate a stalled remote D1 RPC
      });
    });

    const startedAt = Date.now();
    const [first, second] = await Promise.all([
      getServiceControlState(hangingDb, cache, { readTimeoutMs: 40 }),
      getServiceControlState(hangingDb, cache, { readTimeoutMs: 40 }),
    ]);
    const elapsedMs = Date.now() - startedAt;

    expect(readCalls).toBe(1);
    expect(elapsedMs).toBeLessThan(500);
    expect(first).toEqual({ paused: true, updated_at: null, unavailable: true });
    expect(second).toEqual({ paused: true, updated_at: null, unavailable: true });

    // Subsequent call within backoff window returns cached unavailable state without hammering D1
    const backedOff = await getServiceControlState(hangingDb, cache, { readTimeoutMs: 40 });
    expect(backedOff).toEqual({ paused: true, updated_at: null, unavailable: true });
    expect(readCalls).toBe(1);

    // Admin/diagnostic callers with throwOnError receive the timeout error cleanly
    await expect(
      getServiceControlState(hangingDb, cache, {
        bypassCache: true,
        throwOnError: true,
        readTimeoutMs: 30,
      }),
    ).rejects.toThrow(/timed out/i);
    expect(readCalls).toBe(2);
  });

  it("bounds warm-isolate timeout fallback strictly to MAX_UNPAUSED_STALE_MS", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const cache = new BoundedTtlCache(10);
    const t0 = 1_760_000_000_000;
    let stallReads = false;
    let readCalls = 0;

    const db = createControllableDb(() => {
      readCalls += 1;
      if (stallReads) {
        return new Promise(() => {});
      }
      return Promise.resolve({ paused: 0, updated_at: "2026-12-18T00:00:00.000Z" });
    });

    const initial = await getServiceControlState(db, cache, { nowMs: t0, readTimeoutMs: 40 });
    expect(initial.paused).toBe(false);
    expect(readCalls).toBe(1);

    // At t0 + 55s (5s left in MAX_UNPAUSED_STALE_MS), stalled D1 returns unpaused fallback capped to 5s
    stallReads = true;
    const nearEdge = await getServiceControlState(db, cache, {
      nowMs: t0 + 55_000,
      readTimeoutMs: 35,
    });
    expect(nearEdge.paused).toBe(false);
    expect(nearEdge.unavailable).toBeUndefined();
    expect(readCalls).toBe(2);

    // At t0 + 58s (within capped 5s backoff), cache serves without hitting stalled D1 again
    const withinCappedBackoff = await getServiceControlState(db, cache, {
      nowMs: t0 + 58_000,
      readTimeoutMs: 35,
    });
    expect(withinCappedBackoff.paused).toBe(false);
    expect(readCalls).toBe(2);

    // At t0 + MAX_UNPAUSED_STALE_MS + 1, capped backoff has expired and isolate fails closed
    const expired = await getServiceControlState(db, cache, {
      nowMs: t0 + MAX_UNPAUSED_STALE_MS + 1,
      readTimeoutMs: 35,
    });
    expect(expired).toEqual({ paused: true, updated_at: null, unavailable: true });
    expect(readCalls).toBe(3);
  });

  it("shares pause state across cold isolates via edge cache without stretching the 15s SLA or caching failures", async () => {
    vi.spyOn(console, "warn").mockImplementation(() => {});
    const t0 = 1_760_000_000_000;
    const edgeStore = new Map<string, EdgeServiceControlEntry>();
    let d1Reads = 0;
    let dbPaused = 0;
    let failD1 = false;

    const db = createControllableDb(() => {
      d1Reads += 1;
      if (failD1) {
        return Promise.reject(new Error("D1 unreachable"));
      }
      return Promise.resolve({ paused: dbPaused, updated_at: "2026-12-18T12:00:00.000Z" });
    });

    const readEdge = async (key: string) => {
      const val = edgeStore.get(key);
      return val ? ({ hit: true as const, value: val }) : ({ hit: false as const });
    };
    const writeEdge = async (key: string, value: EdgeServiceControlEntry) => {
      edgeStore.set(key, value);
    };

    // Isolate A populates edge cache from D1 at t0
    const cacheA = new BoundedTtlCache(10);
    const stateA = await getServiceControlState(db, cacheA, {
      nowMs: t0,
      useEdgeCache: true,
      readEdge,
      writeEdge,
    });
    expect(stateA.paused).toBe(false);
    expect(d1Reads).toBe(1);
    expect(edgeStore.get(EDGE_PAUSE_CACHE_KEY)).toEqual({
      paused: false,
      updated_at: "2026-12-18T12:00:00.000Z",
      recordedAtMs: t0,
    });

    // Cold Isolate B at t0 + 10s hits edge cache (0 D1 calls) and only keeps the remaining 5s TTL
    const cacheB = new BoundedTtlCache(10);
    const stateB = await getServiceControlState(db, cacheB, {
      nowMs: t0 + 10_000,
      useEdgeCache: true,
      readEdge,
      writeEdge,
    });
    expect(stateB.paused).toBe(false);
    expect(d1Reads).toBe(1);

    // At t0 + 14.5s, Isolate B still serves from its own isolate cache
    const stateBStillFresh = await getServiceControlState(db, cacheB, {
      nowMs: t0 + 14_500,
      useEdgeCache: true,
      readEdge,
      writeEdge,
    });
    expect(stateBStillFresh.paused).toBe(false);
    expect(d1Reads).toBe(1);

    // At t0 + 15.001s (exact 15s SLA from t0), both Isolate B and stale edge entry expire -> authoritative D1 read sees paused=1
    dbPaused = 1;
    const stateBAfterSla = await getServiceControlState(db, cacheB, {
      nowMs: t0 + TTL_MS.PAUSE_STATE + 1,
      useEdgeCache: true,
      readEdge,
      writeEdge,
    });
    expect(stateBAfterSla.paused).toBe(true);
    expect(d1Reads).toBe(2);

    // Malformed or future-skewed edge entries are rejected and fall through to D1
    const cacheC = new BoundedTtlCache(10);
    edgeStore.set(EDGE_PAUSE_CACHE_KEY, {
      paused: false,
      updated_at: null,
      recordedAtMs: t0 + 1_000_000,
    });
    const stateC = await getServiceControlState(db, cacheC, {
      nowMs: t0 + 20_000,
      useEdgeCache: true,
      readEdge,
      writeEdge,
    });
    expect(stateC.paused).toBe(true);
    expect(d1Reads).toBe(3);

    // Failed D1 reads never overwrite the edge cache with unavailable state
    const cacheD = new BoundedTtlCache(10);
    edgeStore.clear();
    failD1 = true;
    const failedCold = await getServiceControlState(db, cacheD, {
      nowMs: t0 + 40_000,
      useEdgeCache: true,
      readEdge,
      writeEdge,
    });
    expect(failedCold.unavailable).toBe(true);
    expect(edgeStore.has(EDGE_PAUSE_CACHE_KEY)).toBe(false);
  });

  it("proactively refreshes near TTL expiry and serves unpaid SWR without delaying paid pause enforcement", async () => {
    const cache = new BoundedTtlCache(10);
    const t0 = 1_760_000_000_000;
    let dbPaused = 0;
    let d1Reads = 0;
    const backgroundTasks: Promise<unknown>[] = [];
    const waitUntil = (p: Promise<unknown>) => {
      backgroundTasks.push(p);
    };

    const db = createControllableDb(() => {
      d1Reads += 1;
      return Promise.resolve({ paused: dbPaused, updated_at: "2026-12-18T12:00:00.000Z" });
    });

    // Initial load at t0
    await getServiceControlState(db, cache, { nowMs: t0, waitUntil });
    expect(d1Reads).toBe(1);

    // Proactive refresh inside [10s, 15s) returns cached state immediately and refreshes via waitUntil
    dbPaused = 1;
    const proactive = await getServiceControlState(db, cache, {
      nowMs: t0 + PAUSE_PROACTIVE_REFRESH_MS,
      waitUntil,
    });
    expect(proactive.paused).toBe(false);
    expect(backgroundTasks.length).toBe(1);
    await Promise.all(backgroundTasks.splice(0));
    expect(d1Reads).toBe(2);

    // Very next request immediately observes paused=true from background refresh
    const afterProactive = await getServiceControlState(db, cache, {
      nowMs: t0 + PAUSE_PROACTIVE_REFRESH_MS + 100,
      waitUntil,
    });
    expect(afterProactive.paused).toBe(true);

    // Active operator pause is NEVER SWR-skipped past TTL (un-pausing takes effect synchronously)
    dbPaused = 0;
    const unpausedSync = await getServiceControlState(db, cache, {
      nowMs: t0 + PAUSE_PROACTIVE_REFRESH_MS + TTL_MS.PAUSE_STATE + 1,
      waitUntil,
      allowStaleWhileRevalidate: true,
    });
    expect(unpausedSync.paused).toBe(false);
    expect(d1Reads).toBe(3);

    // Unpaid SWR between 15s and 60s returns unpaused immediately and triggers background refresh
    const tUnpaused = t0 + PAUSE_PROACTIVE_REFRESH_MS + TTL_MS.PAUSE_STATE + 1;
    dbPaused = 1;
    const unpaidSwr = await getServiceControlState(db, cache, {
      nowMs: tUnpaused + TTL_MS.PAUSE_STATE + 5_000,
      waitUntil,
      allowStaleWhileRevalidate: true,
    });
    expect(unpaidSwr.paused).toBe(false);
    expect(backgroundTasks.length).toBe(1);
    await Promise.all(backgroundTasks.splice(0));
    expect(d1Reads).toBe(4);

    // After background refresh finishes, paused=true is enforced immediately
    const nowPaused = await getServiceControlState(db, cache, {
      nowMs: tUnpaused + TTL_MS.PAUSE_STATE + 5_100,
      waitUntil,
      allowStaleWhileRevalidate: true,
    });
    expect(nowPaused.paused).toBe(true);
  });

  it("enforces synchronous pause checks for signed paid requests while allowing unpaid 402 SWR in middleware", async () => {
    clearServiceControlCache();
    let dbPaused = 0;
    let d1Reads = 0;
    const db = createControllableDb(() => {
      d1Reads += 1;
      return Promise.resolve({ paused: dbPaused, updated_at: "2026-12-18T12:00:00.000Z" });
    });

    const env = {
      APP_ENV: "mainnet",
      X402_NETWORK: "eip155:8453",
      X402_PAY_TO: "0x1111111111111111111111111111111111111111",
      PUBLIC_BASE_URL: "https://exactjson.com",
      DB: db,
    } as Env;

    // Warm reference cache with unpaused state, then expire only the 15s cache key while keeping lastKnown
    const warmed = await getServiceControlState(db, referenceCache, false);
    expect(warmed.paused).toBe(false);
    expect(d1Reads).toBe(1);

    // Flip D1 to paused and expire the 15s reference cache entry
    dbPaused = 1;
    referenceCache.delete("service_control:state");

    // Signed paid request MUST NOT use SWR — it queries D1 synchronously and fails closed 503 SERVICE_PAUSED
    const paidRes = await app.request(
      "https://exactjson.com/v1/macro/liquidity",
      {
        headers: {
          "PAYMENT-SIGNATURE": "eyJ0ZXN0IjoxfQ==",
        },
      },
      env,
    );
    expect(paidRes.status).toBe(503);
    expect(((await paidRes.json()) as { error: string }).error).toBe("SERVICE_PAUSED");
    expect(d1Reads).toBe(2);

    // Reset to unpaused warm state and warm lazy @x402/* module imports before timing SWR
    clearServiceControlCache();
    dbPaused = 0;
    let stallD1 = false;
    let releaseStalledD1:
      | ((val: { paused: number; updated_at: string } | null) => void)
      | undefined;
    const stallableDb = createControllableDb(() => {
      d1Reads += 1;
      if (stallD1) {
        return new Promise((resolve) => {
          releaseStalledD1 = resolve;
        });
      }
      return Promise.resolve({ paused: dbPaused, updated_at: "2026-12-18T12:00:00.000Z" });
    });
    const stallEnv = { ...env, DB: stallableDb } as Env;
    const warmUnpaidRes = await app.request(
      "https://exactjson.com/v1/macro/liquidity",
      {},
      stallEnv,
    );
    expect(warmUnpaidRes.status).toBe(402);

    // Expire the 15s cache entry while keeping lastKnown, then stall D1 completely
    referenceCache.delete("service_control:state");
    stallD1 = true;

    try {
      // Unpaid 402 probe returns 402 immediately via SWR instead of waiting on stalled D1
      const startedAt = Date.now();
      const unpaidRes = await app.request("https://exactjson.com/v1/macro/liquidity", {}, stallEnv);
      const elapsedMs = Date.now() - startedAt;
      expect(unpaidRes.status).toBe(402);
      expect(unpaidRes.headers.get("PAYMENT-REQUIRED")).toBeTruthy();
      expect(elapsedMs).toBeLessThan(250);
    } finally {
      releaseStalledD1?.({ paused: 0, updated_at: "2026-12-18T12:00:00.000Z" });
    }
  });

  it("isolates service_control:state in referenceCache under distinct control edge key and fails closed on non-testnet or mainnet-network missing DB", async () => {
    clearServiceControlCache();
    expect(EDGE_PAUSE_CACHE_KEY).toBe("control:service_control:state");

    let d1Reads = 0;
    const db = createControllableDb(() => {
      d1Reads += 1;
      return Promise.resolve({ paused: 1, updated_at: "2026-12-20T00:00:00.000Z" });
    });

    const initial = await getServiceControlState(db);
    expect(initial.paused).toBe(true);
    expect(d1Reads).toBe(1);

    // Heavy entity churn in isolateCache (> 1000 keys) must never evict service_control:state
    for (let i = 0; i < 1200; i += 1) {
      isolateCache.set(`entity:churn:${i}`, { ok: true }, 60_000);
    }
    const afterChurn = await getServiceControlState(db);
    expect(afterChurn.paused).toBe(true);
    expect(d1Reads).toBe(1);

    // Non-testnet APP_ENV variants and Base Mainnet network without DB binding all fail closed with 503
    const failClosedEnvs: Array<Partial<Env>> = [
      { APP_ENV: "MAINNET", X402_NETWORK: "eip155:8453" },
      { APP_ENV: "production", X402_NETWORK: "eip155:84532" },
      { APP_ENV: "", X402_NETWORK: "eip155:84532" },
      { APP_ENV: "testnet", X402_NETWORK: "eip155:8453" },
    ];
    for (const overrides of failClosedEnvs) {
      clearServiceControlCache();
      const res = await app.request(
        "https://exactjson.com/v1/perps/snapshot?coin=BTC",
        {},
        {
          X402_PAY_TO: "0x1111111111111111111111111111111111111111",
          PUBLIC_BASE_URL: "https://exactjson.com",
          ...overrides,
        } as Env,
      );
      expect(res.status).toBe(503);
      expect(((await res.json()) as { error: string }).error).toBe("SERVICE_CONTROL_UNAVAILABLE");
    }
    isolateCache.clear();
  });

  it("prevents a slow in-flight D1 read from overwriting a newer setServicePaused update", async () => {
    const cache = new BoundedTtlCache(10);
    let resolveSlowRead: ((val: { paused: number; updated_at: string } | null) => void) | undefined;

    const db = createControllableDb(
      () =>
        new Promise((resolve) => {
          resolveSlowRead = resolve;
        }),
    );

    const inFlight = getServiceControlState(db, cache, { readTimeoutMs: 5_000 });
    await setServicePaused(db, true, cache);

    // Resolve the older read with stale paused=0
    resolveSlowRead?.({ paused: 0, updated_at: "2026-12-18T11:00:00.000Z" });
    await inFlight;

    // Cache must retain paused=true from setServicePaused
    const current = await getServiceControlState(db, cache, false);
    expect(current.paused).toBe(true);
  });

  it("forwards explicit nowMs to edge cache reads, writes, and setServicePaused", async () => {
    const t0 = 1_760_000_000_000;
    const readArgs: Array<{ key: string; ttlMs?: number; nowMs?: number }> = [];
    const writeArgs: Array<{ key: string; ttlMs: number; nowMs?: number }> = [];
    const db = createControllableDb(() =>
      Promise.resolve({ paused: 0, updated_at: "2026-12-20T00:00:00.000Z" }),
    );

    await getServiceControlState(db, new BoundedTtlCache(4), {
      nowMs: t0,
      useEdgeCache: true,
      readEdge: async (key, ttlMs, nowMs) => {
        readArgs.push({ key, ttlMs, nowMs });
        return { hit: false };
      },
      writeEdge: async (key, _value, ttlMs, nowMs) => {
        writeArgs.push({ key, ttlMs, nowMs });
      },
    });
    expect(readArgs).toEqual([{ key: EDGE_PAUSE_CACHE_KEY, ttlMs: TTL_MS.PAUSE_STATE, nowMs: t0 }]);
    expect(writeArgs).toEqual([
      { key: EDGE_PAUSE_CACHE_KEY, ttlMs: TTL_MS.PAUSE_STATE, nowMs: t0 },
    ]);

    // End-to-end caches.default test: setServicePaused stamps X-Cached-At=nowMs and cold readEdgeCache uses explicit nowMs
    const edgeBacking = new Map<string, Response>();
    const fakeEdgeCache = {
      async match(req: RequestInfo | URL) {
        const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
        return edgeBacking.get(key)?.clone();
      },
      async put(req: RequestInfo | URL, res: Response) {
        const key = typeof req === "string" ? req : req instanceof URL ? req.toString() : req.url;
        edgeBacking.set(key, res.clone());
      },
    } as unknown as Cache;

    const globalRef = globalThis as unknown as { caches?: { default?: Cache } };
    const originalCaches = globalRef.caches;
    globalRef.caches = { default: fakeEdgeCache };
    try {
      clearServiceControlCache();
      await setServicePaused(db, true, referenceCache, t0);
      const storedRes = Array.from(edgeBacking.values())[0];
      expect(storedRes?.headers.get("X-Cached-At")).toBe(String(t0));

      let coldD1Reads = 0;
      const coldDb = createControllableDb(() => {
        coldD1Reads += 1;
        return Promise.resolve({ paused: 0, updated_at: "2026-12-20T00:00:00.000Z" });
      });
      const fromEdge = await getServiceControlState(coldDb, new BoundedTtlCache(4), {
        nowMs: t0 + 5_000,
        useEdgeCache: true,
      });
      expect(fromEdge.paused).toBe(true);
      expect(coldD1Reads).toBe(0);
    } finally {
      globalRef.caches = originalCaches;
      clearServiceControlCache();
    }
  });
});
