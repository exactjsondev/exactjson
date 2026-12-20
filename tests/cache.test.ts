import { Hono } from "hono";
import { describe, expect, it, vi } from "vitest";
import {
  BoundedTtlCache,
  CACHE_MAX_ENTRIES,
  EDGE_CACHE_MAX_FUTURE_SKEW_MS,
  isolateCache,
  REFERENCE_CACHE_MAX_ENTRIES,
  readEdgeCache,
  referenceCache,
  withTwoTierCache,
  writeEdgeCache,
} from "../src/lib/cache";
import { fetchJsonWithTimeout } from "../src/lib/http";
import { normalizeValidatedPublicBaseUrl, resolveBaseUrl } from "../src/lib/securityHeaders";
import type { AppBindings, Env } from "../src/types";
import { buildNotFoundMarkdown, renderNotFoundHtml } from "../src/ui/protocolPages";

describe("withTwoTierCache", () => {
  it("returns isolate cache hits without touching edge cache or fetcher", async () => {
    const cache = new BoundedTtlCache(10);
    cache.set("k:hit", { price: 42 }, 60_000);

    let edgeReads = 0;
    let fetches = 0;

    const res = await withTwoTierCache<{ price: number }>({
      key: "k:hit",
      ttlMs: 60_000,
      cache,
      useEdgeCache: true,
      readEdge: async () => {
        edgeReads += 1;
        return { hit: false };
      },
      fetcher: async () => {
        fetches += 1;
        return { price: 99 };
      },
    });

    expect(res).toEqual({ value: { price: 42 }, cacheHit: true });
    expect(edgeReads).toBe(0);
    expect(fetches).toBe(0);
  });

  it("populates isolate cache on edge cache hit using deserializeEdge", async () => {
    const cache = new BoundedTtlCache(10);
    let fetches = 0;

    const res = await withTwoTierCache<Map<string, number>, Array<[string, number]>>({
      key: "k:edge",
      ttlMs: 60_000,
      cache,
      useEdgeCache: true,
      readEdge: async () => ({
        hit: true,
        value: [["btc", 95_000]],
      }),
      deserializeEdge: (entries) => new Map(entries),
      fetcher: async () => {
        fetches += 1;
        return new Map();
      },
    });

    expect(res.cacheHit).toBe(true);
    expect(res.value.get("btc")).toBe(95_000);
    expect(fetches).toBe(0);
    expect(cache.get<Map<string, number>>("k:edge").hit).toBe(true);
  });

  it("coalesces concurrent misses via singleflight and schedules non-blocking waitUntil edge writes", async () => {
    const cache = new BoundedTtlCache(10);
    let fetches = 0;
    let edgeWrites = 0;
    const backgroundPromises: Promise<unknown>[] = [];

    const runCall = () =>
      withTwoTierCache<{ ok: boolean }>({
        key: "k:sf",
        ttlMs: 60_000,
        cache,
        useEdgeCache: true,
        waitUntil: (p) => {
          backgroundPromises.push(p);
        },
        readEdge: async () => ({ hit: false }),
        writeEdge: async () => {
          await new Promise((r) => setTimeout(r, 5));
          edgeWrites += 1;
        },
        fetcher: async () => {
          fetches += 1;
          await new Promise((r) => setTimeout(r, 10));
          return { ok: true };
        },
      });

    const [a, b, c] = await Promise.all([runCall(), runCall(), runCall()]);
    expect(a).toEqual({ value: { ok: true }, cacheHit: false });
    expect(b).toEqual({ value: { ok: true }, cacheHit: false });
    expect(c).toEqual({ value: { ok: true }, cacheHit: false });
    expect(fetches).toBe(1);
    expect(backgroundPromises.length).toBe(1);
    await Promise.all(backgroundPromises);
    expect(edgeWrites).toBe(1);
  });

  it("respects shouldCache=false and cleans up in-flight entry on rejection", async () => {
    const cache = new BoundedTtlCache(10);
    let edgeWrites = 0;

    const notFound = await withTwoTierCache<{ status: string }>({
      key: "k:nf",
      ttlMs: 60_000,
      cache,
      useEdgeCache: true,
      shouldCache: (v) => v.status === "ok",
      readEdge: async () => ({ hit: false }),
      writeEdge: async () => {
        edgeWrites += 1;
      },
      fetcher: async () => ({ status: "not_found" }),
    });
    expect(notFound).toEqual({ value: { status: "not_found" }, cacheHit: false });
    expect(cache.get("k:nf").hit).toBe(false);
    expect(edgeWrites).toBe(0);

    let attempts = 0;
    await expect(
      withTwoTierCache<string>({
        key: "k:err",
        ttlMs: 60_000,
        cache,
        useEdgeCache: false,
        fetcher: async () => {
          attempts += 1;
          throw new Error("boom");
        },
      })
    ).rejects.toThrow("boom");

    const recovered = await withTwoTierCache<string>({
      key: "k:err",
      ttlMs: 60_000,
      cache,
      useEdgeCache: false,
      fetcher: async () => {
        attempts += 1;
        return "recovered";
      },
    });
    expect(recovered).toEqual({ value: "recovered", cacheHit: false });
    expect(attempts).toBe(2);
  });

  it("isolates shared referenceCache from isolateCache churn while keeping edge caching enabled by default", async () => {
    expect(CACHE_MAX_ENTRIES).toBe(1000);
    expect(REFERENCE_CACHE_MAX_ENTRIES).toBe(128);
    expect(referenceCache).toBeInstanceOf(BoundedTtlCache);
    expect(referenceCache).not.toBe(isolateCache);

    referenceCache.clear();
    isolateCache.clear();

    let edgeWrites = 0;
    await withTwoTierCache<{ version: number }>({
      key: "ref:test-feed",
      ttlMs: 60_000,
      cache: referenceCache,
      readEdge: async () => ({ hit: false }),
      writeEdge: async () => {
        edgeWrites += 1;
      },
      fetcher: async () => ({ version: 1 }),
    });

    // Edge cache must still default to true for referenceCache (unlike ad-hoc test BoundedTtlCache instances)
    expect(edgeWrites).toBe(1);

    // Overflowing isolateCache must never evict referenceCache entries
    for (let i = 0; i < CACHE_MAX_ENTRIES + 20; i += 1) {
      isolateCache.set(`entity:${i}`, i, 60_000);
    }
    expect(referenceCache.get<{ version: number }>("ref:test-feed")).toEqual({
      hit: true,
      value: { version: 1 },
    });

    referenceCache.clear();
    isolateCache.clear();
  });

  it("evicts least-recently-used entries in BoundedTtlCache when get() refreshes recency", () => {
    const cache = new BoundedTtlCache(2);
    const t0 = 1_760_000_000_000;

    cache.set("a", 1, 60_000, t0);
    cache.set("b", 2, 60_000, t0 + 1);

    // Accessing "a" promotes it ahead of "b" so "b" is evicted when "c" is inserted
    expect(cache.get<number>("a", t0 + 2)).toEqual({ hit: true, value: 1 });
    cache.set("c", 3, 60_000, t0 + 3);

    expect(cache.get<number>("a", t0 + 4)).toEqual({ hit: true, value: 1 });
    expect(cache.get<number>("b", t0 + 4)).toEqual({ hit: false });
    expect(cache.get<number>("c", t0 + 4)).toEqual({ hit: true, value: 3 });
  });

  it("preserves remaining edge-cache TTL via X-Cached-At and rejects future clock skew", async () => {
    const store = new Map<string, Response>();
    const mockEdgeCache = {
      async put(req: Request, res: Response) {
        store.set(req.url, res.clone());
      },
      async match(req: Request) {
        const stored = store.get(req.url);
        return stored ? stored.clone() : undefined;
      },
    } as unknown as Cache;

    const globalAny = globalThis as unknown as { caches?: { default?: Cache } };
    const hadCaches = Object.hasOwn(globalAny, "caches");
    const prevCaches = globalAny.caches;
    globalAny.caches = { default: mockEdgeCache };

    const t0 = 1_760_000_000_000;
    const ttlMs = 60_000;

    try {
      await writeEdgeCache("isolate:k:ttl", { v: 1 }, ttlMs, t0);
      const storedRes = Array.from(store.values())[0];
      expect(storedRes?.headers.get("X-Cached-At")).toBe(String(t0));

      // At t0 + 45s, edge cache returns only the remaining 15s TTL
      const midRead = await readEdgeCache<{ v: number }>("isolate:k:ttl", ttlMs, t0 + 45_000);
      expect(midRead).toEqual({ hit: true, value: { v: 1 }, remainingMs: 15_000 });

      // At t0 + 60.001s, expired edge entry returns miss
      const expiredRead = await readEdgeCache<{ v: number }>("isolate:k:ttl", ttlMs, t0 + 60_001);
      expect(expiredRead).toEqual({ hit: false });

      // Slight negative skew within tolerance hits with clamped TTL (never > ttlMs)
      const mildSkew = await readEdgeCache<{ v: number }>(
        "isolate:k:ttl",
        ttlMs,
        t0 - (EDGE_CACHE_MAX_FUTURE_SKEW_MS - 1_000),
      );
      expect(mildSkew).toEqual({ hit: true, value: { v: 1 }, remainingMs: ttlMs });

      // Future clock skew beyond 5s is rejected as a miss
      const excessSkew = await readEdgeCache<{ v: number }>(
        "isolate:k:ttl",
        ttlMs,
        t0 - (EDGE_CACHE_MAX_FUTURE_SKEW_MS + 1),
      );
      expect(excessSkew).toEqual({ hit: false });

      // Missing X-Cached-At header is rejected fail-closed
      store.set(
        "https://exactjson.com/__edge_cache?k=isolate%3Ak%3Anotimestamp",
        new Response(JSON.stringify({ v: 2 }), {
          headers: { "Content-Type": "application/json", "Cache-Control": "public, max-age=60" },
        }),
      );
      expect(await readEdgeCache("isolate:k:notimestamp", ttlMs, t0)).toEqual({ hit: false });

      // withTwoTierCache populates isolate cache with remainingMs (not full ttlMs)
      const nowSpy = vi.spyOn(Date, "now");
      try {
        const localCache = new BoundedTtlCache(10);
        let fetches = 0;

        nowSpy.mockReturnValue(t0 + 45_000);
        const edgeHit = await withTwoTierCache<{ v: number }>({
          key: "k:ttl",
          ttlMs,
          cache: localCache,
          useEdgeCache: true,
          fetcher: async () => {
            fetches += 1;
            return { v: 99 };
          },
        });
        expect(edgeHit).toEqual({ value: { v: 1 }, cacheHit: true });
        expect(fetches).toBe(0);

        // Still fresh at t0 + 59.5s (within remaining 15s window)
        expect(localCache.get<{ v: number }>("k:ttl", t0 + 59_500)).toEqual({
          hit: true,
          value: { v: 1 },
        });
        // Expired at t0 + 60.001s (never stretched to t0 + 105s)
        expect(localCache.get<{ v: number }>("k:ttl", t0 + 60_001)).toEqual({ hit: false });
      } finally {
        nowSpy.mockRestore();
      }
    } finally {
      if (hadCaches) {
        globalAny.caches = prevCaches;
      } else {
        delete globalAny.caches;
      }
    }
  });
});

describe("Cross-origin redirect header stripping, PUBLIC_BASE_URL validation, and 404 path capping", () => {
  it("strips Authorization, Cookie, and Proxy-Authorization on cross-origin validated redirects while preserving same-origin headers", async () => {
    const seenHops: Array<{ url: string; headers: Record<string, string> }> = [];
    const mockFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      seenHops.push({ url, headers: { ...((init?.headers as Record<string, string>) ?? {}) } });
      if (url === "https://rdap.origin-a.example/domain/example.com") {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://rdap.origin-a.example/domain/v2/example.com" },
        });
      }
      if (url === "https://rdap.origin-a.example/domain/v2/example.com") {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://rdap.origin-b.example/domain/example.com" },
        });
      }
      return new Response(JSON.stringify({ ok: true }), {
        status: 200,
        headers: { "Content-Type": "application/json" },
      });
    };

    const customHeaders = {
      Authorization: "Bearer top-secret",
      Cookie: "session=abc",
      "Proxy-Authorization": "Basic dXNlcjpwYXNz",
      "X-Trace": "keep-me",
    };

    const res = await fetchJsonWithTimeout<{ ok: boolean }>(
      "https://rdap.origin-a.example/domain/example.com",
      {
        provider: "RDAP",
        headers: customHeaders,
        redirectPolicy: "validated",
        validateRedirectUrl: (candidate) => candidate,
        retries: 0,
        fetchImpl: mockFetch,
      },
    );

    expect(res).toEqual({ status: "ok", data: { ok: true } });
    expect(seenHops.length).toBe(3);

    // Same-origin hop keeps headers
    expect(seenHops[1]?.headers.Authorization).toBe("Bearer top-secret");
    expect(seenHops[1]?.headers.Cookie).toBe("session=abc");
    expect(seenHops[1]?.headers["Proxy-Authorization"]).toBe("Basic dXNlcjpwYXNz");

    // Cross-origin hop strips all sensitive credential headers while keeping non-sensitive headers
    expect(seenHops[2]?.headers.Authorization).toBeUndefined();
    expect(seenHops[2]?.headers.Cookie).toBeUndefined();
    expect(seenHops[2]?.headers["Proxy-Authorization"]).toBeUndefined();
    expect(seenHops[2]?.headers["X-Trace"]).toBe("keep-me");
    // Caller headers object was never mutated
    expect(customHeaders.Authorization).toBe("Bearer top-secret");
  });

  it("validates PUBLIC_BASE_URL strictly and falls back to https://exactjson.com on mainnet", async () => {
    expect(normalizeValidatedPublicBaseUrl("https://exactjson.com/")).toBe("https://exactjson.com");
    expect(normalizeValidatedPublicBaseUrl("http://localhost:8787")).toBe("http://localhost:8787");
    expect(normalizeValidatedPublicBaseUrl("http://127.0.0.1:8788")).toBe("http://127.0.0.1:8788");
    expect(normalizeValidatedPublicBaseUrl("http://evil.example")).toBeNull();
    expect(normalizeValidatedPublicBaseUrl("https://user:pass@exactjson.com")).toBeNull();
    expect(normalizeValidatedPublicBaseUrl("https://exactjson.com/?a=1")).toBeNull();
    expect(normalizeValidatedPublicBaseUrl("https://exactjson.com/#frag")).toBeNull();
    expect(normalizeValidatedPublicBaseUrl("https://exactjson.com/subpath")).toBeNull();
    expect(normalizeValidatedPublicBaseUrl("javascript:alert(1)")).toBeNull();

    const baseApp = new Hono<AppBindings>();
    baseApp.get("/base", (c) => c.json({ baseUrl: resolveBaseUrl(c) }));

    const baseEnv = {
      X402_NETWORK: "eip155:8453",
      X402_PAY_TO: "0x289e67a574a504f06e0C1145007DC469Caf8Bcaf",
      DB: {} as D1Database,
    };

    // Mainnet missing or invalid PUBLIC_BASE_URL ignores spoofed Host and falls back to canonical origin
    const mainnetMissing = await baseApp.request(
      "https://spoofed.attacker.example/base",
      {},
      { ...baseEnv, APP_ENV: "mainnet", PUBLIC_BASE_URL: "" } as Env,
    );
    expect(await mainnetMissing.json()).toEqual({ baseUrl: "https://exactjson.com" });

    const mainnetInvalid = await baseApp.request(
      "https://spoofed.attacker.example/base",
      {},
      { ...baseEnv, APP_ENV: "MAINNET", PUBLIC_BASE_URL: "https://user:pass@evil.example" } as Env,
    );
    expect(await mainnetInvalid.json()).toEqual({ baseUrl: "https://exactjson.com" });

    // Non-mainnet falls back to request origin when PUBLIC_BASE_URL is omitted/invalid
    const testnetFallback = await baseApp.request(
      "http://localhost:8787/base",
      {},
      { ...baseEnv, APP_ENV: "testnet", PUBLIC_BASE_URL: "http://not-localhost.example" } as Env,
    );
    expect(await testnetFallback.json()).toEqual({ baseUrl: "http://localhost:8787" });
  });

  it("caps 404 HTML and Markdown requested paths to 200 chars and strips control/bidi characters", () => {
    const hostilePath = `/bad\r\n\x00\u202e\u2066path/${"x".repeat(300)}`;
    const html = renderNotFoundHtml("https://exactjson.com", hostilePath);
    const md = buildNotFoundMarkdown("https://exactjson.com", hostilePath);

    expect(html).not.toContain("\u202e");
    expect(html).not.toContain("\u2066");
    expect(html).not.toContain("\x00");
    expect(md).not.toContain("\u202e");
    expect(md).not.toContain("\x00");

    const codeMatch = /exists at <code>([^<]+)<\/code>/.exec(html);
    expect(codeMatch?.[1]).toBeTruthy();
    expect((codeMatch?.[1] ?? "").length).toBeLessThanOrEqual(200);

    const descMatch = /<meta name="description" content="([^"]+)">/.exec(html);
    expect(descMatch?.[1]).toBeTruthy();
    expect((descMatch?.[1] ?? "").length).toBeLessThanOrEqual(235);
  });
});
