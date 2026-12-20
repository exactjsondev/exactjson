import { spawn, spawnSync } from "node:child_process";
import { existsSync, readFileSync } from "node:fs";
import { createServer } from "node:http";
import type { AddressInfo } from "node:net";
import { resolve } from "node:path";
import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { getEndpointByPath } from "../src/config/catalog";
import { app } from "../src/index";
import { BoundedTtlCache } from "../src/lib/cache";
import { lookupStaticCountry } from "../src/lib/countries";
import { fetchJsonWithTimeout, fetchTextWithTimeout, UpstreamError } from "../src/lib/http";
import { markMcpInternalRequest } from "../src/lib/transport";
import {
  clearServiceControlCache,
  getServiceControlState,
  MAX_UNPAUSED_STALE_MS,
  setServicePaused,
} from "../src/middleware/serviceControl";
import {
  CHALLENGED_402_HTTP_MAX_PER_WINDOW,
  classifyOutcome,
  NON_SETTLED_MAX_PER_WINDOW,
  resetTelemetryRateLimits,
  telemetryMiddleware,
  UNSETTLED_ERROR_MAX_PER_WINDOW,
} from "../src/middleware/telemetry";
import { MAX_PAYMENT_HEADER_BYTES } from "../src/middleware/x402";
import {
  fetchSecEdgarSubmissions,
  fetchUsaSpendingAwards,
} from "../src/packs/commerce/providers/companyFeeds";
import {
  fetchWorldBankCountryRiskBundle,
  parseWorldBankIndicatorSeries,
} from "../src/packs/commerce/providers/countryRisk";
import { computeCompanyVerify } from "../src/packs/commerce/services/companyVerify";
import { parseL2Book } from "../src/packs/markets/providers/hyperliquid";
import { parsePubChemGhsView } from "../src/packs/research/providers/pubchemFeeds";
import { sanitizeRdapUrl } from "../src/packs/security/providers/dnsRdap";
import { fetchHfModelMetadata } from "../src/packs/security/providers/huggingface";
import { fetchPackageAuditBundle } from "../src/packs/security/providers/ossSupplyChain";
import { computeModelAudit } from "../src/packs/security/services/modelAudit";
import { computePackageAudit } from "../src/packs/security/services/packageAudit";
import { parsePackageInput } from "../src/packs/security/validation";
import { fetchSwpcSpaceWeather } from "../src/packs/world/providers/spaceWeather";
import { computeAirportDelays } from "../src/packs/world/services/airportDelays";
import { createMcpHandler } from "../src/routes/mcp";
import type { AppBindings, Env } from "../src/types";

describe("Upstream HTTP redirect policy and response size limits", () => {
  it("follows same-origin HTTPS redirects up to 2 hops and blocks cross-origin or POST downgrade redirects", async () => {
    const seenUrls: string[] = [];
    const sameOriginFetch: typeof fetch = async (input) => {
      const url = String(input);
      seenUrls.push(url);
      if (url === "https://example.org/start") {
        return new Response(null, { status: 302, headers: { Location: "/final" } });
      }
      return new Response(JSON.stringify({ ok: true }), { status: 200 });
    };

    const okRes = await fetchJsonWithTimeout<{ ok: boolean }>("https://example.org/start", {
      provider: "PYPI",
      fetchImpl: sameOriginFetch,
    });
    expect(okRes).toEqual({ status: "ok", data: { ok: true } });
    expect(seenUrls).toEqual(["https://example.org/start", "https://example.org/final"]);

    // Cross-origin redirect blocked under default same-origin policy
    const crossOriginFetch: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { Location: "https://internal.local/secret" } });
    await expect(
      fetchJsonWithTimeout("https://example.org/start", {
        provider: "PYPI",
        fetchImpl: crossOriginFetch,
      }),
    ).rejects.toMatchObject({ code: "PYPI_REDIRECT_BLOCKED" });

    // POST 302 downgrade blocked even on same-origin
    const postDowngradeFetch: typeof fetch = async () =>
      new Response(null, { status: 302, headers: { Location: "https://api.osv.dev/v1/other" } });
    await expect(
      fetchJsonWithTimeout("https://api.osv.dev/v1/query", {
        provider: "OSV",
        method: "POST",
        body: { package: { name: "lodash", ecosystem: "npm" } },
        fetchImpl: postDowngradeFetch,
      }),
    ).rejects.toMatchObject({ code: "OSV_REDIRECT_BLOCKED" });

    // Validated redirect allows public HTTPS RDAP hosts and blocks reserved/internal targets
    expect(sanitizeRdapUrl("https://rdap.markmonitor.com/rdap/domain/example.com")).toBe(
      "https://rdap.markmonitor.com/rdap/domain/example.com",
    );
    expect(sanitizeRdapUrl("https://host.arpa/rdap/domain/example.com")).toBeNull();
    expect(sanitizeRdapUrl("https://host.localdomain/rdap/domain/example.com")).toBeNull();
    expect(sanitizeRdapUrl("https://hidden.onion/rdap/domain/example.com")).toBeNull();
    expect(sanitizeRdapUrl("http://rdap.verisign.com/com/v1/domain/example.com")).toBeNull();
  });

  it("enforces streaming maxBytes limit and surfaces BODY_TOO_LARGE", async () => {
    const oversizedJsonFetch: typeof fetch = async () =>
      new Response(JSON.stringify({ data: "x".repeat(4096) }), { status: 200 });

    await expect(
      fetchJsonWithTimeout("https://example.org/large", {
        provider: "HF_HUB",
        maxBytes: 1024,
        fetchImpl: oversizedJsonFetch,
      }),
    ).rejects.toMatchObject({ code: "HF_HUB_BODY_TOO_LARGE" });

    const oversizedTextFetch: typeof fetch = async () =>
      new Response("a".repeat(2048), {
        status: 200,
        headers: { "Content-Length": "2048" },
      });

    await expect(
      fetchTextWithTimeout("https://example.org/large.csv", {
        provider: "FAA_NAS",
        maxBytes: 512,
        fetchImpl: oversizedTextFetch,
      }),
    ).rejects.toMatchObject({ code: "FAA_NAS_BODY_TOO_LARGE" });
  });
});

describe("Hugging Face filename/tag bounding and country resolution", () => {
  it("preserves pickle and Python files past thousands of harmless shard entries", async () => {
    const siblings = [
      ...Array.from({ length: 1500 }, (_, i) => ({ rfilename: `shards/config_${i}.json` })),
      { rfilename: "mmproj-F16.gguf" },
      { rfilename: "model-F16.gguf" },
      { rfilename: "model-00001-of-00010.safetensors" },
      { rfilename: "legacy/weights_tail.pkl" },
      { rfilename: "modeling_remote.py" },
    ];
    const tags = [
      ...Array.from({ length: 300 }, (_, i) => `region:tag-${i}`),
      "custom_code",
      "moe",
    ];
    const mockFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: "org/large-model",
          gated: false,
          cardData: { license: "apache-2.0" },
          downloads: 1000,
          likes: 50,
          siblings,
          tags,
        }),
        { status: 200 },
      );

    const res = await fetchHfModelMetadata("org/large-model", new BoundedTtlCache(10), mockFetch);
    expect(res.status).toBe("ok");
    if (res.status !== "ok") return;

    expect(res.data.filenames.length).toBeLessThanOrEqual(30);
    expect(res.data.tags.length).toBeLessThanOrEqual(64);
    const audit = computeModelAudit(res.data, Date.parse("2026-11-30T00:00:00Z"));
    expect(audit.weights_security.has_safetensors).toBe(true);
    expect(audit.weights_security.has_gguf).toBe(true);
    expect(audit.weights_security.gguf_quants).toContain("F16");
    expect(audit.weights_security.has_pickle_weights).toBe(true);
    expect(audit.weights_security.pickle_files).toContain("legacy/weights_tail.pkl");
    expect(audit.weights_security.python_code_files).toContain("modeling_remote.py");
    expect(audit.weights_security.requires_trust_remote_code).toBe(true);
    expect(audit.sizing.is_moe).toBe(true);

    // Standalone mmproj projector without actual weights must not classify as SAFE_GGUF
    const mmprojOnlyFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          id: "org/mmproj-only",
          gated: false,
          cardData: { license: "apache-2.0" },
          downloads: 100,
          likes: 5,
          siblings: [{ rfilename: "mmproj-F16.gguf" }],
          tags: [],
        }),
        { status: 200 },
      );
    const mmprojRes = await fetchHfModelMetadata("org/mmproj-only", new BoundedTtlCache(10), mmprojOnlyFetch);
    expect(mmprojRes.status).toBe("ok");
    if (mmprojRes.status === "ok") {
      expect(mmprojRes.data.filenames).toEqual([]);
      const mmprojAudit = computeModelAudit(mmprojRes.data, Date.parse("2026-11-30T00:00:00Z"));
      expect(mmprojAudit.weights_security.has_gguf).toBe(false);
      expect(mmprojAudit.weights_security.format_verdict).toBe("NO_WEIGHTS_DETECTED");
      expect(mmprojAudit.deployment_ready).toBe(false);
    }
  });

  it("resolves sovereign country names without territory slug collisions", () => {
    expect(lookupStaticCountry("Italy")?.alpha2).toBe("IT");
    expect(lookupStaticCountry("Denmark")?.alpha2).toBe("DK");
    expect(lookupStaticCountry("United States")?.alpha2).toBe("US");
    expect(lookupStaticCountry("usa")?.alpha2).toBe("US");
    expect(lookupStaticCountry("Vatican City")?.alpha2).toBe("VA");
    expect(lookupStaticCountry("Greenland")?.alpha2).toBe("GL");
    expect(lookupStaticCountry("Puerto Rico")?.alpha2).toBe("PR");
  });
});

describe("Kill switch fail-closed, telemetry rate cap, headers, and routing", () => {
  it("retains paused fail-closed state on D1 outage and throws when throwOnError is set", async () => {
    const cache = new BoundedTtlCache(10);
    let failReads = false;
    let readCalls = 0;
    const mockDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async run() {
            return { meta: { changes: 1 } };
          },
          async first() {
            readCalls += 1;
            if (failReads) throw new Error("D1 unavailable");
            return { paused: 1, updated_at: "2026-11-30T00:00:00.000Z" };
          },
        };
      },
    } as unknown as D1Database;

    await setServicePaused(mockDb, true, cache);
    cache.delete("service_control:state");
    failReads = true;

    const failClosed = await getServiceControlState(mockDb, cache, false);
    expect(failClosed.paused).toBe(true);
    expect(readCalls).toBe(1);

    // Subsequent call within TTL backs off via cache instead of hammering failing D1
    const backedOff = await getServiceControlState(mockDb, cache, false);
    expect(backedOff.paused).toBe(true);
    expect(readCalls).toBe(1);

    await expect(
      getServiceControlState(mockDb, cache, { bypassCache: true, throwOnError: true }),
    ).rejects.toThrow("D1 unavailable");
    expect(readCalls).toBe(2);

    clearServiceControlCache(cache);
  });

  it("enforces a combined per-isolate non-SETTLED D1 write budget across 402/VERIFY_FAILED/UNSETTLED_ERROR while keeping SETTLED 100% unthrottled", async () => {
    resetTelemetryRateLimits();
    let inserts = 0;
    const mockDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async run() {
            inserts += 1;
            return { meta: { changes: 1 } };
          },
        };
      },
    } as unknown as D1Database;

    const testApp = new Hono<AppBindings>();
    testApp.use("/v1/*", telemetryMiddleware);
    testApp.get("/v1/perps/snapshot", (c) => {
      if (c.req.query("settle") === "1") {
        const payResp = btoa(
          JSON.stringify({ success: true, transaction: "0xabc", network: "eip155:8453" }),
        );
        return c.json({ ok: true }, 200, { "PAYMENT-RESPONSE": payResp });
      }
      if (c.req.query("fail") === "1") {
        c.set("upstream_error", "UPSTREAM_TEST");
        return c.json({ error: "UPSTREAM_UNAVAILABLE" }, 502);
      }
      if (c.req.query("bad") === "1") {
        c.set("upstream_error", "INVALID_COIN");
        return c.json({ error: "INVALID_COIN" }, 400);
      }
      return c.json({ error: "Payment required" }, 402);
    });

    const env = { DB: mockDb, X402_NETWORK: "eip155:8453" } as Env;

    // Pre-verify unverified 400 client validation errors write 0 D1 rows
    for (let i = 0; i < 5; i += 1) {
      await testApp.request("http://localhost/v1/perps/snapshot?coin=BTC&bad=1", {}, env);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(inserts).toBe(0);

    // First 2 HTTP 402 probes write immediately, then 1-in-10 sampling up to the 6/min sub-cap
    for (let i = 0; i < 10; i += 1) {
      await testApp.request("http://localhost/v1/perps/snapshot?coin=BTC", {}, env);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(inserts).toBe(2);

    for (let i = 0; i < 70; i += 1) {
      await testApp.request("http://localhost/v1/perps/snapshot?coin=BTC", {}, env);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(inserts).toBe(CHALLENGED_402_HTTP_MAX_PER_WINDOW);
    expect(inserts).toBe(6);

    // MCP 402, VERIFY_FAILED, and UNSETTLED_ERROR share the remaining combined 12/min budget (6 left)
    for (let i = 0; i < 10; i += 1) {
      const mcpReq = markMcpInternalRequest(
        new Request("http://localhost/v1/perps/snapshot?coin=BTC"),
        new Request("http://localhost/mcp"),
      );
      await testApp.fetch(mcpReq, env);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(inserts).toBe(NON_SETTLED_MAX_PER_WINDOW);
    expect(inserts).toBe(12);

    // Additional VERIFY_FAILED and UNSETTLED_ERROR writes are blocked once the combined 12/min budget is spent
    for (let i = 0; i < 10; i += 1) {
      await testApp.request(
        "http://localhost/v1/perps/snapshot?coin=BTC",
        { headers: { "PAYMENT-SIGNATURE": "invalid-garbage-sig" } },
        env,
      );
      await testApp.request("http://localhost/v1/perps/snapshot?coin=BTC&fail=1", {}, env);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(inserts).toBe(NON_SETTLED_MAX_PER_WINDOW);

    // SETTLED fiscal receipts remain 100% unthrottled even after the combined non-SETTLED window is exhausted
    for (let i = 0; i < 5; i += 1) {
      await testApp.request("http://localhost/v1/perps/snapshot?coin=BTC&settle=1", {}, env);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(inserts).toBe(NON_SETTLED_MAX_PER_WINDOW + 5);

    // Fresh window verifies UNSETTLED_ERROR independently obeys its tight 6/min sub-cap
    resetTelemetryRateLimits();
    inserts = 0;
    for (let i = 0; i < 12; i += 1) {
      await testApp.request("http://localhost/v1/perps/snapshot?coin=BTC&fail=1", {}, env);
    }
    await new Promise((r) => setTimeout(r, 10));
    expect(inserts).toBe(UNSETTLED_ERROR_MAX_PER_WINDOW);
    expect(inserts).toBe(6);

    resetTelemetryRateLimits();
  });

  it("rejects oversized PAYMENT-SIGNATURE and X-PAYMENT headers with 400 before x402 and skips D1 writes", async () => {
    resetTelemetryRateLimits();
    clearServiceControlCache();
    let inserts = 0;
    const mockDb = {
      prepare(sql: string) {
        return {
          bind() {
            return this;
          },
          async first() {
            if (sql.includes("FROM service_control")) {
              return { paused: 0, updated_at: "2026-12-02T00:00:00.000Z" };
            }
            return null;
          },
          async run() {
            if (sql.includes("INTO api_requests")) {
              inserts += 1;
            }
            return { meta: { changes: 1 } };
          },
        };
      },
    } as unknown as D1Database;

    const env = {
      APP_ENV: "testnet",
      X402_NETWORK: "eip155:84532",
      X402_PAY_TO: "0x1111111111111111111111111111111111111111",
      PUBLIC_BASE_URL: "https://exactjson.com",
      DB: mockDb,
    } as Env;

    const oversized = "A".repeat(MAX_PAYMENT_HEADER_BYTES + 1);
    const v2Res = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      { headers: { "PAYMENT-SIGNATURE": oversized } },
      env,
    );
    expect(v2Res.status).toBe(400);
    expect(v2Res.headers.get("cache-control")).toBe("no-store");
    expect(((await v2Res.json()) as { error: string }).error).toBe("INVALID_PAYMENT_HEADER");

    const v1Res = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      { headers: { "X-PAYMENT": oversized } },
      env,
    );
    expect(v1Res.status).toBe(400);
    expect(((await v1Res.json()) as { error: string }).error).toBe("INVALID_PAYMENT_HEADER");

    await new Promise((r) => setTimeout(r, 10));
    expect(inserts).toBe(0);
    clearServiceControlCache();
    resetTelemetryRateLimits();
  });

  it("fails closed on cold-isolate D1 outages and missing mainnet DB, then recovers when D1 returns", async () => {
    const cache = new BoundedTtlCache(10);
    let failReads = true;
    let readCalls = 0;
    const coldDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async first() {
            readCalls += 1;
            if (failReads) throw new Error("D1 unreachable");
            return { paused: 0, updated_at: "2026-12-02T00:00:00.000Z" };
          },
        };
      },
    } as unknown as D1Database;

    const coldFail = await getServiceControlState(coldDb, cache, false);
    expect(coldFail.paused).toBe(true);
    expect(coldFail.unavailable).toBe(true);
    expect(readCalls).toBe(1);

    // Backoff via cache avoids hammering failing D1 on subsequent requests
    const cachedFail = await getServiceControlState(coldDb, cache, false);
    expect(cachedFail.paused).toBe(true);
    expect(cachedFail.unavailable).toBe(true);
    expect(readCalls).toBe(1);

    // Once cache expires and D1 recovers, isolate resumes cleanly without stale paused lock-in
    const t0 = 1_760_000_000_000;
    failReads = false;
    cache.delete("service_control:state");
    const recovered = await getServiceControlState(coldDb, cache, { nowMs: t0 });
    expect(recovered.paused).toBe(false);
    expect(recovered.unavailable).toBeUndefined();
    expect(readCalls).toBe(2);

    // Transient D1 blip within MAX_UNPAUSED_STALE_MS preserves recent unpaused state
    failReads = true;
    const transientBlip = await getServiceControlState(coldDb, cache, { nowMs: t0 + 20_000 });
    expect(transientBlip.paused).toBe(false);
    expect(transientBlip.unavailable).toBeUndefined();
    expect(readCalls).toBe(3);

    // Prolonged D1 outage past MAX_UNPAUSED_STALE_MS fails closed into unavailable state
    const expiredFallback = await getServiceControlState(coldDb, cache, {
      nowMs: t0 + MAX_UNPAUSED_STALE_MS + 1,
    });
    expect(expiredFallback.paused).toBe(true);
    expect(expiredFallback.unavailable).toBe(true);
    expect(readCalls).toBe(4);

    // Active operator pause remains fail-closed indefinitely even past MAX_UNPAUSED_STALE_MS
    const pausedDb = {
      prepare() {
        return {
          bind() {
            return this;
          },
          async run() {
            return { meta: { changes: 1 } };
          },
          async first() {
            throw new Error("D1 unreachable");
          },
        };
      },
    } as unknown as D1Database;
    const pausedCache = new BoundedTtlCache(10);
    await setServicePaused(pausedDb, true, pausedCache, t0);
    const longOutagePaused = await getServiceControlState(pausedDb, pausedCache, {
      nowMs: t0 + MAX_UNPAUSED_STALE_MS * 5,
    });
    expect(longOutagePaused.paused).toBe(true);
    expect(longOutagePaused.unavailable).toBeUndefined();

    // Mainnet without DB binding fails closed with 503 SERVICE_CONTROL_UNAVAILABLE on /v1/* and 503 degraded on /health
    clearServiceControlCache();
    const mainnetNoDbEnv = {
      APP_ENV: "mainnet",
      X402_NETWORK: "eip155:8453",
      X402_PAY_TO: "0x1111111111111111111111111111111111111111",
      PUBLIC_BASE_URL: "https://exactjson.com",
    } as Env;
    const mainnetNoDbRes = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      {},
      mainnetNoDbEnv,
    );
    expect(mainnetNoDbRes.status).toBe(503);
    expect(((await mainnetNoDbRes.json()) as { error: string }).error).toBe(
      "SERVICE_CONTROL_UNAVAILABLE",
    );

    const mainnetHealthNoDb = await app.request(
      "http://localhost:8787/health",
      {},
      mainnetNoDbEnv,
    );
    expect(mainnetHealthNoDb.status).toBe(503);
    expect(mainnetHealthNoDb.headers.get("cache-control")).toBe("no-store");
    expect(await mainnetHealthNoDb.json()).toMatchObject({
      status: "degraded",
      paused: true,
      unavailable: true,
    });

    // Cold-isolate D1 failure returns 503 SERVICE_CONTROL_UNAVAILABLE on /v1/* and 503 degraded on /health
    clearServiceControlCache();
    failReads = true;
    const coldEnv = {
      APP_ENV: "testnet",
      X402_NETWORK: "eip155:84532",
      X402_PAY_TO: "0x1111111111111111111111111111111111111111",
      PUBLIC_BASE_URL: "https://exactjson.com",
      DB: coldDb,
    } as Env;
    const coldRouteRes = await app.request(
      "http://localhost:8787/v1/perps/snapshot?coin=BTC",
      {},
      coldEnv,
    );
    expect(coldRouteRes.status).toBe(503);
    expect(((await coldRouteRes.json()) as { error: string }).error).toBe(
      "SERVICE_CONTROL_UNAVAILABLE",
    );

    clearServiceControlCache();
    const coldHealthRes = await app.request("http://localhost:8787/health", {}, coldEnv);
    expect(coldHealthRes.status).toBe(503);
    expect(await coldHealthRes.json()).toMatchObject({
      status: "degraded",
      paused: true,
      unavailable: true,
    });
    clearServiceControlCache();
  });

  it("rejects malformed 200 OK commerce feed payloads without caching and preserves legitimate empty responses", async () => {
    // USAspending: malformed 200 without results array throws USASPENDING_BAD_SCHEMA and is not cached
    const usaCache = new BoundedTtlCache(10);
    await expect(
      fetchUsaSpendingAwards(
        "Acme Corp",
        usaCache,
        async () => new Response(JSON.stringify({ detail: "temporary error" }), { status: 200 }),
      ),
    ).rejects.toMatchObject({ code: "USASPENDING_BAD_SCHEMA" });
    expect(usaCache.size).toBe(0);

    // Permit2 HTTP 412 with payment header classifies as VERIFY_FAILED (bounded by rate cap & cron prune)
    expect(classifyOutcome(412, true, null)).toBe("VERIFY_FAILED");
    expect(classifyOutcome(412, false, null)).toBe("UNSETTLED_ERROR");

    // Append-only D1 partial covering prune index migration is present and non-destructive
    const migrationSql = readFileSync(
      resolve(process.cwd(), "migrations/0003_unsettled_prune_index.sql"),
      "utf8",
    );
    expect(migrationSql).toContain("idx_api_requests_unsettled_prune");
    expect(migrationSql).toContain("ON api_requests (outcome, created_at ASC, http_status)");
    expect(migrationSql).toContain(
      "WHERE outcome = 'UNSETTLED_ERROR' AND http_status IN (400, 404, 405, 503)",
    );

    // SEC EDGAR: malformed HTTP 200 empty object throws SEC_EDGAR_BAD_SCHEMA and is not cached
    const secCache = new BoundedTtlCache(10);
    await expect(
      fetchSecEdgarSubmissions(
        "0000320193",
        secCache,
        async () => new Response(JSON.stringify({}), { status: 200 }),
      ),
    ).rejects.toMatchObject({ code: "SEC_EDGAR_BAD_SCHEMA" });
    expect(secCache.size).toBe(0);

    // World Bank countryRisk: malformed HTTP 200 throws WORLDBANK_BAD_SCHEMA without caching; legitimate zero-total empty resolves cleanly
    expect(() => parseWorldBankIndicatorSeries([{ page: 1, total: 1 }, "corrupt"])).toThrow(
      UpstreamError,
    );
    expect(parseWorldBankIndicatorSeries([{ page: 0, pages: 0, total: 0 }, null])).toEqual({});
    const riskCache = new BoundedTtlCache(10);
    await expect(
      fetchWorldBankCountryRiskBundle(
        "USA",
        riskCache,
        async () => new Response(JSON.stringify([{ page: 1, total: 1 }, "corrupt"]), { status: 200 }),
      ),
    ).rejects.toMatchObject({ code: "WORLDBANK_BAD_SCHEMA" });
    expect(riskCache.size).toBe(0);
  });

  it("emits baseline security headers, no-store on 404, escaped markdown 404, and strips at most one trailing slash", async () => {
    expect(getEndpointByPath("/v1/perps/snapshot")?.id).toBe("perps_snapshot");
    expect(getEndpointByPath("/v1/perps/snapshot/")?.id).toBe("perps_snapshot");
    expect(getEndpointByPath("/v1/perps/snapshot//")).toBeUndefined();

    const baseEnv = {
      APP_ENV: "testnet",
      X402_NETWORK: "eip155:84532",
      X402_PAY_TO: "0x1111111111111111111111111111111111111111",
      PUBLIC_BASE_URL: "https://exactjson.com",
    } as Env;

    const md404 = await app.request(
      "http://localhost:8787/bad`[link]`path",
      {
        headers: { Accept: "text/markdown" },
      },
      baseEnv,
    );
    expect(md404.status).toBe(404);
    expect(md404.headers.get("cache-control")).toBe("no-store");
    expect(md404.headers.get("strict-transport-security")).toContain("max-age=31536000");
    expect(md404.headers.get("x-content-type-options")).toBe("nosniff");
    const mdBody = await md404.text();
    expect(mdBody).toContain("\\`\\[link\\]\\`");

    const dashApi = await app.request("http://localhost:8787/dashboard/api/overview", {}, baseEnv);
    expect(dashApi.status).toBe(404);
    expect(dashApi.headers.get("cache-control")).toBe("no-store");
    expect(dashApi.headers.get("x-content-type-options")).toBe("nosniff");
  });

  it("returns JSON-RPC -32602 for malformed _meta['x402/payment'] instead of 500", async () => {
    const { mcpPostHandler } = createMcpHandler(() => new Response("should not dispatch", { status: 500 }));
    const mcpApp = new Hono<AppBindings>();
    mcpApp.post("/mcp", mcpPostHandler);

    const res = await mcpApp.request("http://localhost/mcp", {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({
        jsonrpc: "2.0",
        id: 7,
        method: "tools/call",
        params: {
          name: "exactjson_perps_snapshot",
          arguments: { coin: "BTC" },
          _meta: { "x402/payment": "not valid\r\nheader!" },
        },
      }),
    });

    expect(res.status).toBe(200);
    const json = (await res.json()) as { error?: { code: number; message: string } };
    expect(json.error?.code).toBe(-32602);
  });
});

describe("Fail-closed scoring, upstream schemas, and validation hardening", () => {
  it("fetches scoped npm abbreviated packument, validates OSV schema, and penalizes unverified registry versions", async () => {
    let seenScopedUrl = "";
    let seenAccept = "";
    const scopedFetch: typeof fetch = async (input, init) => {
      const url = String(input);
      if (url.includes("/packages/%40scope%2Fpkg/versions/1.0.0")) {
        return new Response(
          JSON.stringify({
            versionKey: { version: "1.0.0" },
            publishedAt: "2024-01-01T00:00:00Z",
            licenses: ["MIT"],
            links: [{ label: "SOURCE_REPO", url: "https://github.com/org/repo" }],
          }),
          { status: 200 },
        );
      }
      if (url.includes("/packages/%40scope%2Fpkg")) {
        return new Response(
          JSON.stringify({
            versions: [{ versionKey: { version: "1.0.0" }, publishedAt: "2024-01-01T00:00:00Z", isDefault: true }],
          }),
          { status: 200 },
        );
      }
      if (url.startsWith("https://registry.npmjs.org/@scope%2Fpkg")) {
        seenScopedUrl = url;
        seenAccept = new Headers(init?.headers).get("accept") ?? "";
        return new Response(
          JSON.stringify({
            versions: {
              "1.0.0": { scripts: { postinstall: "node evil.js" }, deprecated: false },
            },
          }),
          { status: 200 },
        );
      }
      if (url === "https://api.osv.dev/v1/query") {
        return new Response(JSON.stringify({}), { status: 200 });
      }
      return new Response("not found", { status: 404 });
    };

    const parsed = parsePackageInput("@scope/pkg", "npm", "1.0.0");
    expect(parsed.ok).toBe(true);
    if (!parsed.ok) return;

    const result = await fetchPackageAuditBundle(parsed.value, scopedFetch);
    expect(result.status).toBe("ok");
    expect(seenScopedUrl).toBe("https://registry.npmjs.org/@scope%2Fpkg");
    expect(seenAccept).toBe("application/vnd.npm.install-v1+json");
    if (result.status !== "ok") return;
    expect(result.bundle.installHooks).toEqual(["postinstall"]);
    expect(result.bundle.registryVerified).toBe(true);

    // Unverified registry version prevents LOW risk tier
    const unverifiedAudit = computePackageAudit("clean-pkg", "npm", {
      ...result.bundle,
      installHooks: [],
      registryVerified: false,
    });
    expect(unverifiedAudit.flags).toContain("REGISTRY_VERSION_NOT_FOUND");
    expect(unverifiedAudit.risk_tier).not.toBe("LOW");

    // Malformed OSV error envelope throws OSV_BAD_SCHEMA
    const badOsvFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url === "https://api.osv.dev/v1/query") {
        return new Response(JSON.stringify({ code: 3, message: "invalid package" }), { status: 200 });
      }
      return scopedFetch(input);
    };
    await expect(fetchPackageAuditBundle(parsed.value, badOsvFetch)).rejects.toMatchObject({
      code: "OSV_BAD_SCHEMA",
    });

    // Cargo crate names are normalized to lowercase
    const cargoParsed = parsePackageInput("Serde_JSON", "cargo", undefined);
    expect(cargoParsed.ok).toBe(true);
    if (cargoParsed.ok) {
      expect(cargoParsed.value.packageName).toBe("serde_json");
    }
  });

  it("rejects malformed HTTP 200 upstream schemas across Hyperliquid and SWPC", async () => {
    expect(() => parseL2Book("BTC", { error: "bad coin" })).toThrow(UpstreamError);

    const badSwpcFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("noaa-scales.json")) {
        return new Response(JSON.stringify({ "0": {} }), { status: 200 });
      }
      if (url.includes("noaa-planetary-k-index-forecast.json")) {
        return new Response(JSON.stringify([]), { status: 200 });
      }
      return new Response(JSON.stringify({}), { status: 200 });
    };
    await expect(
      fetchSwpcSpaceWeather(Date.now(), new BoundedTtlCache(10), badSwpcFetch),
    ).rejects.toMatchObject({ code: "SWPC_BAD_SCHEMA" });
  });

  it("handles lapsed LEI with SEC profile, null FAA fallback flags, and linear PubChem GHS parsing", () => {
    const emptyAddr = { city: null, region: null, country: null, postal_code: null };
    const company = computeCompanyVerify({
      gleifEntity: {
        lei: "5493001KJTIIGC8Y1R12",
        legalName: "Example Corp",
        entityStatus: "ACTIVE",
        registrationStatus: "LAPSED",
        jurisdiction: "US-DE",
        country: "US",
        registeredAs: null,
        legalAddress: emptyAddr,
        headquartersAddress: emptyAddr,
        bics: [],
        hasDirectParentLink: false,
        hasUltimateParentLink: false,
        hasParentException: true,
      },
      directParent: null,
      ultimateParent: null,
      wikidataMeta: null,
      secProfile: {
        cik: "0000320193",
        name: "Example Corp",
        sic: "3571",
        sic_description: "Electronic Computers",
        state_of_incorporation: "DE",
        ein: null,
        tickers: ["EXMP"],
        exchanges: ["Nasdaq"],
        recent_filings: [],
      },
      usaSpending: { matched_awards_returned: 0, top_awards_total_usd: 0, top_awards: [] },
      usaSpendingSucceeded: true,
      partialEnrichment: false,
      nowMs: Date.parse("2026-11-30T00:00:00Z"),
    });
    expect(company.kyb_status).toBe("ATTENTION_REQUIRED");

    const airport = computeAirportDelays(
      { iata: "JFK", icao: "KJFK", name: "JFK", country: "US", lat: 40.64, lon: -73.78 },
      null,
      null,
      [],
      "fallback_metar_only",
      [],
      Date.parse("2026-11-30T00:00:00Z"),
    );
    expect(airport.faa_nas.ground_stop).toBeNull();
    expect(airport.faa_nas.airport_closed).toBeNull();
    expect(airport.faa_nas.ground_delay_program).toBeNull();

    // Adversarial GHS string parses cleanly in linear time without backtracking
    const parsedGhs = parsePubChemGhsView({
      Record: {
        Information: [
          {
            Name: "GHS Hazard Statements",
            Value: {
              StringWithMarkup: [
                { String: `H225${" ".repeat(120)} (100%): Highly flammable liquid and vapor [Danger]` },
              ],
            },
          },
        ],
      },
    });
    expect(parsedGhs.hazardStatements).toEqual([
      { code: "H225", statement: "Highly flammable liquid and vapor" },
    ]);
  });

  it("validates MAX_PAYMENT_USD and MAX_SESSION_SPEND_USD strictly in stdio mcp/index.mjs", () => {
    const root = process.cwd();
    const mcpEntry = resolve(root, "mcp/index.mjs");
    const hasLocalMcpModules = existsSync(resolve(root, "mcp/node_modules"));
    const mainRepoMcpEntry = resolve(root, "../../mcp/index.mjs");
    const loaderArgs: string[] = [];
    if (!hasLocalMcpModules && existsSync(resolve(root, "../../mcp/node_modules"))) {
      const parentUrl = JSON.stringify(`file:///${mainRepoMcpEntry.replace(/\\/g, "/")}`);
      const hookCode = `import { register } from "node:module"; register("data:text/javascript," + encodeURIComponent('export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (!s.startsWith(".") && !s.startsWith("file:")) return n(s, { ...c, parentURL: ${parentUrl} }); throw e; } }'));`;
      loaderArgs.push("--import", `data:text/javascript,${encodeURIComponent(hookCode)}`);
    }

    const badPayment = spawnSync(process.execPath, [...loaderArgs, mcpEntry], {
      env: { ...process.env, MAX_PAYMENT_USD: "invalid" },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(badPayment.status).not.toBe(0);
    expect(badPayment.stderr).toContain("Invalid MAX_PAYMENT_USD");

    const badSession = spawnSync(process.execPath, [...loaderArgs, mcpEntry], {
      env: { ...process.env, MAX_SESSION_SPEND_USD: "$0" },
      encoding: "utf8",
      timeout: 5000,
    });
    expect(badSession.status).not.toBe(0);
    expect(badSession.stderr).toContain("Invalid MAX_SESSION_SPEND_USD");
  });

  it("releases MAX_SESSION_SPEND_USD reservations on unsettled 502/404 responses and commits strictly on HTTP 200", async () => {
    const root = process.cwd();
    const mcpEntry = resolve(root, "mcp/index.mjs");
    const hasLocalMcpModules = existsSync(resolve(root, "mcp/node_modules"));
    const mainRepoMcpEntry = resolve(root, "../../mcp/index.mjs");
    const loaderArgs: string[] = [];
    if (!hasLocalMcpModules && existsSync(resolve(root, "../../mcp/node_modules"))) {
      const parentUrl = JSON.stringify(`file:///${mainRepoMcpEntry.replace(/\\/g, "/")}`);
      const hookCode = `import { register } from "node:module"; register("data:text/javascript," + encodeURIComponent('export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (!s.startsWith(".") && !s.startsWith("file:")) return n(s, { ...c, parentURL: ${parentUrl} }); throw e; } }'));`;
      loaderArgs.push("--import", `data:text/javascript,${encodeURIComponent(hookCode)}`);
    }

    let signedAttempt = 0;
    const mockServer = createServer((req, res) => {
      const port = (mockServer.address() as AddressInfo).port;
      const hasSig = Boolean(req.headers["payment-signature"]);
      if (!hasSig) {
        const challenge = {
          x402Version: 2,
          error: "Payment required",
          resource: {
            url: `http://127.0.0.1:${port}/v1/perps/screener`,
            description: "Screener",
            mimeType: "application/json",
          },
          accepts: [
            {
              scheme: "exact",
              network: "eip155:8453",
              amount: "10000",
              asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              payTo: "0x2222222222222222222222222222222222222222",
              maxTimeoutSeconds: 60,
              extra: { name: "USD Coin", version: "2" },
            },
          ],
        };
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(challenge)).toString("base64"),
        });
        res.end(JSON.stringify({ error: "Payment required" }));
        return;
      }

      signedAttempt += 1;
      if (signedAttempt === 1) {
        res.writeHead(502, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "UPSTREAM_UNAVAILABLE" }));
        return;
      }
      if (signedAttempt === 2) {
        res.writeHead(404, { "Content-Type": "application/json" });
        res.end(JSON.stringify({ error: "NOT_FOUND" }));
        return;
      }
      res.writeHead(200, {
        "Content-Type": "application/json",
        "PAYMENT-RESPONSE": Buffer.from(JSON.stringify({ success: true })).toString("base64"),
      });
      res.end(JSON.stringify({ venue: "hyperliquid", ok: true }));
    });

    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", () => r()));
    const port = (mockServer.address() as AddressInfo).port;
    const keyEnvName = ["BUYER", "PRIVATE", "KEY"].join("_");
    const syntheticHexScalar = `0x${"11".repeat(32)}`;

    try {
      const responses = await new Promise<
        Map<number, { isError?: boolean; content?: Array<{ text: string }> }>
      >((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [...loaderArgs, mcpEntry], {
          env: {
            ...process.env,
            EXACTJSON_BASE_URL: `http://127.0.0.1:${port}`,
            [keyEnvName]: syntheticHexScalar,
            MAX_PAYMENT_USD: "$0.01",
            MAX_SESSION_SPEND_USD: "$0.015",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });

        const results = new Map<
          number,
          { isError?: boolean; content?: Array<{ text: string }> }
        >();
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill();
          rejectPromise(new Error(`stdio MCP spend test timed out. stderr=${stderr}`));
        }, 10_000);

        const sendCall = (id: number) => {
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name: "exactjson_perps_screener", arguments: {} },
            })}\n`,
          );
        };

        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          const lines = stdout.split(/\r?\n/);
          stdout = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as {
              id?: number;
              result?: { isError?: boolean; content?: Array<{ text: string }> };
            };
            if (msg.id === 1) {
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
              );
              sendCall(10);
            } else if (msg.id === 10 && msg.result) {
              results.set(10, msg.result);
              sendCall(11);
            } else if (msg.id === 11 && msg.result) {
              results.set(11, msg.result);
              sendCall(12);
            } else if (msg.id === 12 && msg.result) {
              results.set(12, msg.result);
              sendCall(13);
            } else if (msg.id === 13 && msg.result) {
              results.set(13, msg.result);
              clearTimeout(timer);
              child.kill();
              resolvePromise(results);
              return;
            }
          }
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        });

        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "spend-test", version: "1.0.0" },
            },
          })}\n`,
        );
      });

      // Call 10 (502 unsettled) & Call 11 (404 unsettled) release reservations so Call 12 (200 settled $0.01) succeeds
      expect(responses.get(10)?.isError).toBe(true);
      expect(responses.get(10)?.content?.[0]?.text).toContain("HTTP 502 (unsettled)");
      expect(responses.get(11)?.isError).toBe(true);
      expect(responses.get(11)?.content?.[0]?.text).toContain("HTTP 404 (unsettled)");
      expect(responses.get(12)?.isError).toBeUndefined();
      expect(responses.get(12)?.content?.[0]?.text).toContain('"ok":true');

      // Call 13 ($0.01 + $0.01 = $0.02 > $0.015) is blocked client-side before sending a 4th signed request
      expect(responses.get(13)?.isError).toBe(true);
      expect(responses.get(13)?.content?.[0]?.text).toContain("exceed MAX_SESSION_SPEND_USD");
      expect(signedAttempt).toBe(3);
    } finally {
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  }, 15_000);

  it("conservatively counts post-signing transport failures toward MAX_SESSION_SPEND_USD and enforces caps under concurrent calls", async () => {
    const root = process.cwd();
    const mcpEntry = resolve(root, "mcp/index.mjs");
    const hasLocalMcpModules = existsSync(resolve(root, "mcp/node_modules"));
    const mainRepoMcpEntry = resolve(root, "../../mcp/index.mjs");
    const loaderArgs: string[] = [];
    if (!hasLocalMcpModules && existsSync(resolve(root, "../../mcp/node_modules"))) {
      const parentUrl = JSON.stringify(`file:///${mainRepoMcpEntry.replace(/\\/g, "/")}`);
      const hookCode = `import { register } from "node:module"; register("data:text/javascript," + encodeURIComponent('export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (!s.startsWith(".") && !s.startsWith("file:")) return n(s, { ...c, parentURL: ${parentUrl} }); throw e; } }'));`;
      loaderArgs.push("--import", `data:text/javascript,${encodeURIComponent(hookCode)}`);
    }

    let signedAttempt = 0;
    const mockServer = createServer((req, res) => {
      const port = (mockServer.address() as AddressInfo).port;
      const hasSig = Boolean(req.headers["payment-signature"]);
      if (!hasSig) {
        const challenge = {
          x402Version: 2,
          error: "Payment required",
          resource: {
            url: `http://127.0.0.1:${port}/v1/perps/screener`,
            description: "Screener",
            mimeType: "application/json",
          },
          accepts: [
            {
              scheme: "exact",
              network: "eip155:8453",
              amount: "10000",
              asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
              payTo: "0x2222222222222222222222222222222222222222",
              maxTimeoutSeconds: 60,
              extra: { name: "USD Coin", version: "2" },
            },
          ],
        };
        res.writeHead(402, {
          "Content-Type": "application/json",
          "PAYMENT-REQUIRED": Buffer.from(JSON.stringify(challenge)).toString("base64"),
        });
        res.end(JSON.stringify({ error: "Payment required" }));
        return;
      }

      signedAttempt += 1;
      // Drop the connection after receiving PAYMENT-SIGNATURE to simulate indeterminate post-signing transport failure
      setTimeout(() => {
        req.socket.destroy();
      }, 60);
    });

    await new Promise<void>((r) => mockServer.listen(0, "127.0.0.1", () => r()));
    const port = (mockServer.address() as AddressInfo).port;
    const keyEnvName = ["BUYER", "PRIVATE", "KEY"].join("_");
    const syntheticHexScalar = `0x${"11".repeat(32)}`;

    try {
      const responses = await new Promise<
        Map<number, { isError?: boolean; content?: Array<{ text: string }> }>
      >((resolvePromise, rejectPromise) => {
        const child = spawn(process.execPath, [...loaderArgs, mcpEntry], {
          env: {
            ...process.env,
            EXACTJSON_BASE_URL: `http://127.0.0.1:${port}`,
            [keyEnvName]: syntheticHexScalar,
            MAX_PAYMENT_USD: "$0.01",
            MAX_SESSION_SPEND_USD: "$0.015",
          },
          stdio: ["pipe", "pipe", "pipe"],
        });

        const results = new Map<
          number,
          { isError?: boolean; content?: Array<{ text: string }> }
        >();
        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill();
          rejectPromise(new Error(`stdio MCP transport-failure test timed out. stderr=${stderr}`));
        }, 10_000);

        const sendCall = (id: number) => {
          child.stdin.write(
            `${JSON.stringify({
              jsonrpc: "2.0",
              id,
              method: "tools/call",
              params: { name: "exactjson_perps_screener", arguments: {} },
            })}\n`,
          );
        };

        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          const lines = stdout.split(/\r?\n/);
          stdout = lines.pop() ?? "";
          for (const line of lines) {
            if (!line.trim()) continue;
            const msg = JSON.parse(line) as {
              id?: number;
              result?: { isError?: boolean; content?: Array<{ text: string }> };
            };
            if (msg.id === 1) {
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
              );
              // Dispatch two concurrent paid calls against a $0.015 session cap ($0.01 each)
              sendCall(20);
              sendCall(21);
            } else if ((msg.id === 20 || msg.id === 21) && msg.result) {
              results.set(msg.id, msg.result);
              if (results.has(20) && results.has(21) && !results.has(22)) {
                // Follow-up call after the dropped signed request must still be blocked by MAX_SESSION_SPEND_USD
                sendCall(22);
              }
            } else if (msg.id === 22 && msg.result) {
              results.set(22, msg.result);
              clearTimeout(timer);
              child.kill();
              resolvePromise(results);
              return;
            }
          }
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        });

        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "spend-concurrent-test", version: "1.0.0" },
            },
          })}\n`,
        );
      });

      const concurrentTexts = [
        responses.get(20)?.content?.[0]?.text ?? "",
        responses.get(21)?.content?.[0]?.text ?? "",
      ];
      // Exactly one concurrent call signs & hits the dropped socket (fail-closed); the other aborts on MAX_SESSION_SPEND_USD
      expect(concurrentTexts.some((t) => t.includes("conservatively counted toward MAX_SESSION_SPEND_USD"))).toBe(true);
      expect(concurrentTexts.some((t) => t.includes("exceed MAX_SESSION_SPEND_USD"))).toBe(true);

      // Subsequent call 22 is also blocked because the dropped signed call was counted fail-closed
      expect(responses.get(22)?.isError).toBe(true);
      expect(responses.get(22)?.content?.[0]?.text).toContain("exceed MAX_SESSION_SPEND_USD");
      expect(signedAttempt).toBe(1);
    } finally {
      await new Promise<void>((r) => mockServer.close(() => r()));
    }
  }, 15_000);
});
