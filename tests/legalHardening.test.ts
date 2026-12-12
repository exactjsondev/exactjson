import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import { type Context, Hono } from "hono";
import { beforeEach, describe, expect, it, vi } from "vitest";
import { getAttributionsForSources, UPSTREAM_ATTRIBUTIONS } from "../src/config/attributions";
import { CATALOG, getEndpointById, SERVICE_VERSION } from "../src/config/catalog";
import { app } from "../src/index";
import { BoundedTtlCache } from "../src/lib/cache";
import { markMcpInternalRequest } from "../src/lib/transport";
import { clearServiceControlCache } from "../src/middleware/serviceControl";
import {
  extractPayerCountry,
  resetTelemetryRateLimits,
  telemetryMiddleware,
} from "../src/middleware/telemetry";
import { createCompanyVerifyHandler } from "../src/packs/commerce/routes/companyVerify";
import { createRegulatoryPulseHandler } from "../src/packs/commerce/routes/regulatoryPulse";
import { createSafetyRecallHandler } from "../src/packs/commerce/routes/safetyRecall";
import { createVatVerifyHandler } from "../src/packs/commerce/routes/vatVerify";
import { createChemHazardProfileHandler } from "../src/packs/research/routes/chemHazardProfile";
import { createCitationVerifyHandler } from "../src/packs/research/routes/citationVerify";
import { createDrugTrialBriefHandler } from "../src/packs/research/routes/drugTrialBrief";
import { createHazardBriefHandler } from "../src/packs/world/routes/hazardBrief";
import { createWeatherGnssHandler } from "../src/packs/world/routes/weatherGnss";
import { renderPaywallHtml, resolveOperatorImprint } from "../src/routes/landingHtml";
import type { AppBindings, Env } from "../src/types";

function createMockDb() {
  const insertedRows: unknown[][] = [];
  const db = {
    prepare(sql: string) {
      let boundArgs: unknown[] = [];
      const stmt = {
        bind(...args: unknown[]) {
          boundArgs = args;
          return stmt;
        },
        async first<T>() {
          if (sql.includes("FROM service_control")) {
            return { paused: 0, updated_at: "2026-12-03T00:00:00.000Z" } as T;
          }
          return null as T;
        },
        async run() {
          if (sql.includes("INTO api_requests")) {
            insertedRows.push(boundArgs);
          }
          return { meta: { changes: 1 } };
        },
      };
      return stmt;
    },
  } as unknown as D1Database;
  return { db, insertedRows };
}

function makeEnv(db: D1Database, overrides: Partial<Env> = {}): Env {
  return {
    APP_ENV: "testnet",
    X402_NETWORK: "eip155:84532",
    X402_PAY_TO: "0x1111111111111111111111111111111111111111",
    PUBLIC_BASE_URL: "https://exactjson.com",
    DB: db,
    ...overrides,
  };
}

function collectObjectKeys(value: unknown, out: Set<string> = new Set()): Set<string> {
  if (Array.isArray(value)) {
    for (const item of value) {
      collectObjectKeys(item, out);
    }
    return out;
  }
  if (value && typeof value === "object") {
    for (const [k, v] of Object.entries(value)) {
      out.add(k);
      collectObjectKeys(v, out);
    }
  }
  return out;
}

describe("legal, licensing, attribution, and privacy compliance", () => {
  beforeEach(() => {
    clearServiceControlCache();
    resetTelemetryRateLimits();
  });

  it("serves /terms, /privacy, and /attributions with HTML + downloadable Markdown, strict headers, and env-driven imprint", async () => {
    const { db } = createMockDb();
    const env = makeEnv(db, {
      OPERATOR_LEGAL_NAME: "ExactJSON Test B.V.",
      OPERATOR_TRADE_NAME: "ExactJSON",
      OPERATOR_KVK: "12345678",
      OPERATOR_VAT_ID: "NL123456789B01",
      OPERATOR_ADDRESS: "Postbus 100, 1000 AA Amsterdam, Netherlands",
    });

    for (const path of ["/terms", "/privacy", "/attributions"]) {
      const htmlRes = await app.request(
        `https://exactjson.com${path}`,
        { headers: { Accept: "text/html" } },
        env,
      );
      expect(htmlRes.status).toBe(200);
      expect(htmlRes.headers.get("content-type")).toContain("text/html");
      expect(htmlRes.headers.get("vary")).toContain("Accept");
      expect(htmlRes.headers.get("cache-control")).toBe("public, max-age=300");
      expect(htmlRes.headers.get("content-security-policy")).toContain("default-src 'none'");
      expect(htmlRes.headers.get("permissions-policy")).toBe(
        "camera=(), microphone=(), geolocation=(), payment=()",
      );
      const html = await htmlRes.text();
      expect(html).not.toContain('style="');

      const mdRes = await app.request(
        `https://exactjson.com${path}`,
        { headers: { Accept: "text/markdown" } },
        env,
      );
      expect(mdRes.status).toBe(200);
      expect(mdRes.headers.get("content-type")).toContain("text/markdown");
      expect(mdRes.headers.get("vary")).toContain("Accept");
    }

    const termsHtml = await (
      await app.request("https://exactjson.com/terms", { headers: { Accept: "text/html" } }, env)
    ).text();
    expect(termsHtml).toContain("ExactJSON Test B.V.");
    expect(termsHtml).toContain("12345678");
    expect(termsHtml).toContain("NL123456789B01");
    expect(termsHtml).toContain("Postbus 100, 1000 AA Amsterdam, Netherlands");
    expect(termsHtml).toContain("Art. 6:234(2)");
    expect(termsHtml).toContain("Art. 12(2)");
    expect(termsHtml).toContain("Rechtbank Amsterdam");
    expect(termsHtml).toContain('href="https://exactjson.com/terms.md"');
    expect(termsHtml).toContain("exclusive of VAT");
    expect(termsHtml).toContain("<code>408</code>");
    expect(termsHtml).toContain(
      "confirmed on-chain transfers are final even if a client-side timeout or network drop interrupts response delivery",
    );

    const termsDownloadRes = await app.request(
      "https://exactjson.com/terms.md",
      { headers: { Origin: "https://agent.example.com" } },
      env,
    );
    expect(termsDownloadRes.status).toBe(200);
    expect(termsDownloadRes.headers.get("content-type")).toContain("text/markdown");
    expect(termsDownloadRes.headers.get("access-control-allow-origin")).toBe("*");
    expect(termsDownloadRes.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(termsDownloadRes.headers.get("x-frame-options")).toBe("DENY");
    expect(termsDownloadRes.headers.get("content-disposition")).toBe(
      `attachment; filename="exactjson-terms-v${SERVICE_VERSION}.md"`,
    );
    const termsDownloadText = await termsDownloadRes.text();
    expect(termsDownloadText).toContain("# ExactJSON Terms of Service");
    expect(termsDownloadText).toContain("ExactJSON Test B.V.");

    const termsMd = await (
      await app.request(
        "https://exactjson.com/terms",
        { headers: { Accept: "text/markdown" } },
        env,
      )
    ).text();
    expect(termsMd).toContain("# ExactJSON Terms of Service");
    expect(termsMd).toContain("ExactJSON Test B.V.");
    expect(termsMd).toContain("`408`");
    expect(termsMd).toContain(
      "confirmed on-chain transfers are final even if a client-side timeout or network drop interrupts response delivery",
    );

    const notFoundMdRes = await app.request(
      "https://exactjson.com/does-not-exist",
      { headers: { Accept: "text/markdown" } },
      env,
    );
    expect(notFoundMdRes.status).toBe(404);
    expect(notFoundMdRes.headers.get("content-type")).toContain("text/markdown");
    expect(notFoundMdRes.headers.get("content-security-policy")).toBe(
      "default-src 'none'; sandbox",
    );
    expect(notFoundMdRes.headers.get("x-frame-options")).toBe("DENY");

    // Unset env renders a clean unregistered operator block without fabricating KvK or showing pending banners
    const unregisteredTerms = await (
      await app.request(
        "https://exactjson.com/terms",
        { headers: { Accept: "text/html" } },
        makeEnv(db),
      )
    ).text();
    expect(unregisteredTerms).toContain("Netherlands");
    expect(unregisteredTerms).toContain('aria-label="Legal"');
    expect(unregisteredTerms).toContain("In plain English");
    expect(unregisteredTerms).not.toContain("Pending commercial registration");
    expect(unregisteredTerms).not.toContain("Chamber of Commerce (KvK)");

    const unregisteredContact = await (
      await app.request(
        "https://exactjson.com/contact",
        { headers: { Accept: "text/html" } },
        makeEnv(db),
      )
    ).text();
    expect(unregisteredContact).not.toContain("commercial registration pending");

    const privacyHtml = await (
      await app.request("https://exactjson.com/privacy", { headers: { Accept: "text/html" } }, env)
    ).text();
    expect(privacyHtml).toContain('aria-label="Legal"');
    expect(privacyHtml).toContain("GDPR Articles 15–22");
    expect(privacyHtml).toContain("Autoriteit Persoonsgegevens");
    expect(privacyHtml).toContain("Cloudflare, Inc.");
    expect(privacyHtml).toContain("Coinbase");
    expect(privacyHtml).toContain("EDPB Guidelines 02/2025 v2.0");
    expect(privacyHtml).toContain("90 days");
    expect(privacyHtml).toContain("408/500/502");
    expect(privacyHtml).toContain("pre-verify disconnects log zero rows");
    expect(privacyHtml).toContain("7 years");
    expect(privacyHtml).toContain("Art. 52(4) AWR");

    const privacyMd = await (
      await app.request(
        "https://exactjson.com/privacy",
        { headers: { Accept: "text/markdown" } },
        env,
      )
    ).text();
    expect(privacyMd).toContain("`408` post-verification client disconnects");
    expect(privacyMd).toContain("pre-verification disconnects log zero rows");

    const uiJs = readFileSync(resolve(process.cwd(), "public/ui.js"), "utf8");
    expect(uiJs).toContain('plainTitle: "Papers, Chemicals & Trials"');
    expect(uiJs).not.toContain("Papers, Chemistry & Trials");
    expect(uiJs).toContain("getBoundingClientRect()");
    const uiHexCast = ["process.env.BUYER_PRIVATE_KEY as \\`0x\\$", "{string}\\`"].join("");
    expect(uiJs).toContain(uiHexCast);

    const attrHtml = await (
      await app.request(
        "https://exactjson.com/attributions",
        { headers: { Accept: "text/html" } },
        env,
      )
    ).text();
    expect(attrHtml).toContain('<cite class="legal-cite">');
    for (const entry of UPSTREAM_ATTRIBUTIONS) {
      expect(attrHtml).toContain(entry.provider.replace(/&/g, "&amp;"));
    }
  });

  it("exposes Terms of Service in OpenAPI, sitemap, and 402 paywall HTML", async () => {
    const { db } = createMockDb();
    const env = makeEnv(db, {
      OPERATOR_LEGAL_NAME: "ExactJSON Test B.V.",
      OPERATOR_KVK: "12345678",
      OPERATOR_ADDRESS: "Postbus 100, 1000 AA Amsterdam, Netherlands",
    });

    const oaRes = await app.request("https://exactjson.com/openapi.json", {}, env);
    const oa = (await oaRes.json()) as {
      info: { termsOfService?: string };
      components: { schemas: { PaymentRequiredResponse: { properties: Record<string, unknown> } } };
    };
    expect(oa.info.termsOfService).toBe("https://exactjson.com/terms");
    expect(oa.components.schemas.PaymentRequiredResponse.properties.terms_of_service).toBeDefined();

    const sitemap = await (await app.request("https://exactjson.com/sitemap.xml", {}, env)).text();
    expect(sitemap).toContain("<loc>https://exactjson.com/samples</loc>");
    expect(sitemap).toContain("<loc>https://exactjson.com/terms</loc>");
    expect(sitemap).toContain("<loc>https://exactjson.com/attributions</loc>");

    // Reject non-http(s)/mailto schemes in OPERATOR_CONTACT_CHANNEL
    const unsafeImprint = resolveOperatorImprint({
      OPERATOR_CONTACT_CHANNEL: "javascript:alert(1)",
    });
    expect(unsafeImprint.secondContactUrl).toBe("https://github.com/exactjsondev/exactjson/issues");
    expect(unsafeImprint.secondContactUrl).not.toContain("javascript:");

    // Verify zero inline style="..." attributes across all SSR HTML pages and 404/405/402 pages
    for (const pagePath of [
      "/",
      "/setup",
      "/samples",
      "/samples/oss_package_audit",
      "/docs",
      "/pricing",
      "/about",
      "/contact",
      "/does-not-exist",
      "/mcp",
    ]) {
      const pageRes = await app.request(
        `https://exactjson.com${pagePath}`,
        { headers: { Accept: "text/html" } },
        env,
      );
      const pageHtml = await pageRes.text();
      expect(pageHtml, `Unexpected inline style on ${pagePath}`).not.toContain('style="');
      expect(pageHtml, `Missing KvK imprint on ${pagePath}`).toContain("12345678");
    }

    const paywallHtml = renderPaywallHtml(
      getEndpointById("oss_package_audit"),
      "https://exactjson.com",
      "eip155:8453",
      "https://exactjson.com/v1/oss/package-audit?package=lodash&ecosystem=npm",
      resolveOperatorImprint(env),
    );
    expect(paywallHtml).not.toContain('style="');
    expect(paywallHtml).toContain("12345678");
    expect(paywallHtml).toContain("excl. VAT");
    expect(paywallHtml).toContain("https://exactjson.com/terms");
    expect(paywallHtml).toContain("https://exactjson.com/attributions");

    const pricingHtml = await (
      await app.request("https://exactjson.com/pricing", { headers: { Accept: "text/html" } }, env)
    ).text();
    expect(pricingHtml).toContain("excl. VAT");
  });

  it("allows signed mainnet requests through x402 verification regardless of OPERATOR_* imprint vars while keeping unpaid 402 free", async () => {
    const { db } = createMockDb();
    const unsetImprintMainnetEnv = makeEnv(db, {
      APP_ENV: "mainnet",
      X402_NETWORK: "eip155:8453",
      X402_PAY_TO: "0x9999999999999999999999999999999999999999",
    });

    const fetchSpy = vi.spyOn(globalThis, "fetch").mockImplementation(async (input) => {
      const url = String(input);
      if (url.includes("/supported")) {
        return new Response(
          JSON.stringify({
            kinds: [{ x402Version: 2, scheme: "exact", network: "eip155:8453" }],
            extensions: [],
            signers: {},
          }),
          { status: 200, headers: { "Content-Type": "application/json" } },
        );
      }
      return new Response(JSON.stringify({ error: "unexpected" }), { status: 500 });
    });

    try {
      // Unpaid mainnet discovery probe returns 402 ($0.00)
      const unpaidRes = await app.request(
        "https://exactjson.com/v1/perps/snapshot?coin=BTC",
        {},
        unsetImprintMainnetEnv,
      );
      expect(unpaidRes.status).toBe(402);

      // Signed mainnet request reaches x402 verification without a 503 imprint gate
      const signedUnsetRes = await app.request(
        "https://exactjson.com/v1/perps/snapshot?coin=BTC",
        { headers: { "PAYMENT-SIGNATURE": "not-valid-base64-json" } },
        unsetImprintMainnetEnv,
      );
      expect(signedUnsetRes.status).toBe(402);

      // With OPERATOR_* statutory fields present, signed request also reaches x402 verification
      const registeredMainnetEnv = makeEnv(db, {
        APP_ENV: "mainnet",
        X402_NETWORK: "eip155:8453",
        X402_PAY_TO: "0x9999999999999999999999999999999999999999",
        OPERATOR_LEGAL_NAME: "ExactJSON Test B.V.",
        OPERATOR_KVK: "12345678",
        OPERATOR_ADDRESS: "Postbus 100, 1000 AA Amsterdam, Netherlands",
      });
      const signedAfterRegRes = await app.request(
        "https://exactjson.com/v1/perps/snapshot?coin=BTC",
        { headers: { "PAYMENT-SIGNATURE": "not-valid-base64-json" } },
        registeredMainnetEnv,
      );
      expect(signedAfterRegRes.status).toBe(402);
    } finally {
      fetchSpy.mockRestore();
    }
  });

  it("scrubs PII from D1 telemetry, logs payer_country strictly on SETTLED rows, and ships append-only migration 0004", async () => {
    const migration0004 = readFileSync(
      resolve(process.cwd(), "migrations/0004_payer_country.sql"),
      "utf8",
    );
    expect(migration0004).toContain("ALTER TABLE api_requests ADD COLUMN payer_country TEXT;");
    expect(migration0004).toContain("idx_api_requests_server_error_prune");

    // extractPayerCountry filters reserved Cloudflare sentinel codes and reads outer MCP requests
    const makeReqWithCf = (country: unknown) => {
      const req = new Request("https://exactjson.com/v1/perps/snapshot?coin=BTC");
      Object.defineProperty(req, "cf", { value: { country } });
      return req;
    };
    expect(extractPayerCountry(makeReqWithCf("NL"))).toBe("NL");
    expect(extractPayerCountry(makeReqWithCf("de"))).toBe("DE");
    expect(extractPayerCountry(makeReqWithCf("XX"))).toBeNull();
    expect(extractPayerCountry(makeReqWithCf("T1"))).toBeNull();
    expect(extractPayerCountry(new Request("https://exactjson.com/v1/perps/snapshot"))).toBeNull();

    const outerMcpReq = makeReqWithCf("FR");
    const internalMcpReq = markMcpInternalRequest(
      new Request("https://exactjson.com/v1/commerce/vat-verify?vat=IE6388047V&settle=1"),
      outerMcpReq,
    );
    expect(extractPayerCountry(internalMcpReq)).toBe("FR");

    // Unpaid 402 never stores raw query strings or payer_country; SETTLED stores payer_country
    const { db, insertedRows } = createMockDb();
    const env = makeEnv(db);
    const telemetryApp = new Hono<AppBindings>();
    telemetryApp.use("/v1/*", telemetryMiddleware);
    telemetryApp.get("/v1/commerce/vat-verify", (c) => {
      if (c.req.query("settle") === "1") {
        c.set("query_target", "vat:IE");
        const payResp = btoa(
          JSON.stringify({
            success: true,
            transaction: "0xabc",
            payer: "0x2222222222222222222222222222222222222222",
            network: "eip155:8453",
          }),
        );
        return c.json({ ok: true }, 200, { "PAYMENT-RESPONSE": payResp });
      }
      return c.json({ error: "Payment required" }, 402);
    });

    const unpaidReq = new Request(
      "https://exactjson.com/v1/commerce/vat-verify?vat=IE6388047V&iban=DE89370400440532013000",
    );
    Object.defineProperty(unpaidReq, "cf", { value: { country: "NL" } });
    await telemetryApp.fetch(unpaidReq, env);

    const paidReq = new Request(
      "https://exactjson.com/v1/commerce/vat-verify?vat=IE6388047V&settle=1",
    );
    Object.defineProperty(paidReq, "cf", { value: { country: "NL" } });
    await telemetryApp.fetch(paidReq, env);
    await telemetryApp.fetch(internalMcpReq, env);

    await new Promise((r) => setTimeout(r, 15));
    expect(insertedRows.length).toBe(3);
    // Index 3 = query_target, index 5 = outcome, index 9 = payer_country, index 16 = transport
    expect(insertedRows[0]?.[5]).toBe("CHALLENGED_402");
    expect(insertedRows[0]?.[3]).toBeNull();
    expect(insertedRows[0]?.[9]).toBeNull();

    expect(insertedRows[1]?.[5]).toBe("SETTLED");
    expect(insertedRows[1]?.[3]).toBe("vat:IE");
    expect(insertedRows[1]?.[9]).toBe("NL");

    expect(insertedRows[2]?.[5]).toBe("SETTLED");
    expect(insertedRows[2]?.[9]).toBe("FR");
    expect(insertedRows[2]?.[16]).toBe("mcp");

    // Verify route-level PII scrubbing in vatVerify & hazardBrief
    let vatQueryTarget: string | undefined;
    const vatApp = new Hono<AppBindings>();
    vatApp.get("/v1/commerce/vat-verify", async (c, next) => {
      await next();
      vatQueryTarget = c.get("query_target");
    });
    vatApp.get(
      "/v1/commerce/vat-verify",
      createVatVerifyHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () =>
          new Response(
            JSON.stringify({
              isValid: true,
              requestDate: "2026-12-03T00:00:00Z",
              userError: "VALID",
              name: "GOOGLE IRELAND LIMITED",
              address: "DUBLIN",
            }),
            { status: 200 },
          ),
      }),
    );
    await vatApp.request(
      "http://localhost/v1/commerce/vat-verify?vat=IE6388047V&iban=DE89370400440532013000",
    );
    expect(vatQueryTarget).toBe("vat:IE");
    expect(vatQueryTarget).not.toContain("6388047");
    expect(vatQueryTarget).not.toContain("37040044");

    let hazardQueryTarget: string | undefined;
    const hazardApp = new Hono<AppBindings>();
    hazardApp.get("/v1/geo/hazard-brief", async (c, next) => {
      await next();
      hazardQueryTarget = c.get("query_target");
    });
    hazardApp.get(
      "/v1/geo/hazard-brief",
      createHazardBriefHandler({
        cache: new BoundedTtlCache(8),
        referenceCache: new BoundedTtlCache(8),
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("geocoding.geo.census.gov")) {
            return new Response(
              JSON.stringify({
                result: {
                  addressMatches: [
                    {
                      matchedAddress: "1600 PENNSYLVANIA AVE NW, WASHINGTON, DC, 20500",
                      coordinates: { x: -77.0365, y: 38.8977 },
                      addressComponents: { zip: "20500" },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("gdacs.org")) {
            return new Response("<rss><channel></channel></rss>", { status: 200 });
          }
          if (url.includes("earthquake.usgs.gov")) {
            return new Response(JSON.stringify({ features: [] }), { status: 200 });
          }
          if (url.includes("eonet.gsfc.nasa.gov")) {
            return new Response(JSON.stringify({ events: [] }), { status: 200 });
          }
          if (url.includes("api.met.no")) {
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: new Date(Date.now() + 3_600_000).toISOString(),
                      data: {
                        instant: {
                          details: {
                            air_temperature: 15.0,
                            wind_speed: 3.0,
                            cloud_area_fraction: 20,
                          },
                        },
                        next_1_hours: { details: { precipitation_amount: 0 } },
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("data.epa.gov")) {
            return new Response(JSON.stringify([]), { status: 200 });
          }
          return new Response("Not Found", { status: 404 });
        },
      }),
    );
    await hazardApp.request(
      "http://localhost/v1/geo/hazard-brief?address=1600+Pennsylvania+Ave+NW,+Washington,+DC",
    );
    expect(hazardQueryTarget).toBe("addr:us_redacted");
    expect(hazardQueryTarget).not.toContain("Pennsylvania");

    // Coarsen raw coordinates to 1 decimal place in telemetry while keeping exact coordinates in response
    const coordRes = await hazardApp.request(
      "http://localhost/v1/geo/hazard-brief?lat=37.774929&lon=-122.419416",
    );
    expect(coordRes.status).toBe(200);
    expect(hazardQueryTarget).toBe("coords:37.8,-122.4");
    expect(hazardQueryTarget).not.toContain("37.774929");

    // Scrub raw free-text company names from companyVerify telemetry target
    let companyQueryTarget: string | undefined;
    const companyApp = new Hono<AppBindings>();
    companyApp.get("/v1/entity/company-verify", async (c, next) => {
      await next();
      companyQueryTarget = c.get("query_target");
    });
    companyApp.get(
      "/v1/entity/company-verify",
      createCompanyVerifyHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("api.gleif.org")) {
            return new Response(JSON.stringify({ data: [] }), { status: 200 });
          }
          if (url.includes("wikidata.org")) {
            return new Response(JSON.stringify({ search: [] }), { status: 200 });
          }
          return new Response(JSON.stringify({}), { status: 404 });
        },
      }),
    );
    const notFoundCompany = await companyApp.request(
      "http://localhost/v1/entity/company-verify?query=Jane+Doe+Sole+Proprietorship",
    );
    expect(notFoundCompany.status).toBe(404);
    expect(companyQueryTarget).toBe("entity:query");
    expect(companyQueryTarget).not.toContain("Jane");

    // Coarsen weatherGnss latitude to 0.1 degree in telemetry target
    let gnssQueryTarget: string | undefined;
    const gnssApp = new Hono<AppBindings>();
    gnssApp.get("/v1/space/weather-gnss", async (c, next) => {
      await next();
      gnssQueryTarget = c.get("query_target");
    });
    gnssApp.get(
      "/v1/space/weather-gnss",
      createWeatherGnssHandler({
        referenceCache: new BoundedTtlCache(8),
        fetchImpl: async () => new Response("down", { status: 503 }),
      }),
    );
    await gnssApp.request("http://localhost/v1/space/weather-gnss?lat=52.367573");
    expect(gnssQueryTarget).toBe("lat:52.4");
    expect(gnssQueryTarget).not.toContain("52.367573");

    // Scrub free-text queries in drugTrialBrief, citationVerify, safetyRecall, and regulatoryPulse
    const freeTextChecks: Array<{
      path: string;
      url: string;
      handler: (c: Context<AppBindings>) => Promise<Response>;
      expectedTarget: string;
      forbidden: string;
    }> = [
      {
        path: "/v1/bio/drug-trial-brief",
        url: "http://localhost/v1/bio/drug-trial-brief?condition=SensitiveRareConditionName",
        handler: createDrugTrialBriefHandler({
          cache: new BoundedTtlCache(4),
          referenceCache: new BoundedTtlCache(4),
          fetchImpl: async () => new Response("down", { status: 503 }),
        }),
        expectedTarget: "trial:query",
        forbidden: "SensitiveRareConditionName",
      },
      {
        path: "/v1/science/citation-verify",
        url: "http://localhost/v1/science/citation-verify?query=UnpublishedPrivateDraftTitle",
        handler: createCitationVerifyHandler({
          cache: new BoundedTtlCache(4),
          fetchImpl: async () => new Response("down", { status: 503 }),
        }),
        expectedTarget: "citation:query",
        forbidden: "UnpublishedPrivateDraftTitle",
      },
      {
        path: "/v1/consumer/safety-recall",
        url: "http://localhost/v1/consumer/safety-recall?category=drug&query=SensitiveMedicationQuery",
        handler: createSafetyRecallHandler({
          cache: new BoundedTtlCache(4),
          fetchImpl: async () => new Response("down", { status: 503 }),
        }),
        expectedTarget: "recall:drug",
        forbidden: "SensitiveMedicationQuery",
      },
      {
        path: "/v1/gov/regulatory-pulse",
        url: "http://localhost/v1/gov/regulatory-pulse?agency=sec&query=PrivateEnforcementKeyword",
        handler: createRegulatoryPulseHandler({
          cache: new BoundedTtlCache(4),
          fetchImpl: async () => new Response("down", { status: 503 }),
        }),
        expectedTarget: "securities-and-exchange-commission:filtered",
        forbidden: "PrivateEnforcementKeyword",
      },
      {
        path: "/v1/gov/regulatory-pulse",
        url: "http://localhost/v1/gov/regulatory-pulse?agency=unverified-private-slug&query=SecretTopic",
        handler: createRegulatoryPulseHandler({
          cache: new BoundedTtlCache(4),
          fetchImpl: async () => new Response("down", { status: 503 }),
        }),
        expectedTarget: "custom-agency:filtered",
        forbidden: "unverified-private-slug",
      },
      {
        path: "/v1/chem/hazard-profile",
        url: "http://localhost/v1/chem/hazard-profile?query=PrivateCompoundName",
        handler: createChemHazardProfileHandler({
          cache: new BoundedTtlCache(4),
          fetchImpl: async () => new Response("down", { status: 503 }),
        }),
        expectedTarget: "chem:name",
        forbidden: "PrivateCompoundName",
      },
    ];

    for (const chk of freeTextChecks) {
      let seenTarget: string | undefined;
      const subApp = new Hono<AppBindings>();
      subApp.get(chk.path, async (c, next) => {
        await next();
        seenTarget = c.get("query_target");
      });
      subApp.get(chk.path, chk.handler);
      await subApp.request(chk.url);
      expect(seenTarget).toBe(chk.expectedTarget);
      expect(seenTarget).not.toContain(chk.forbidden);
    }

    // Emit sanitized diagnostic log when D1 telemetry insert fails without breaking HTTP 200 response
    const errSpy = vi.spyOn(console, "error").mockImplementation(() => {});
    try {
      const failingDb = {
        prepare() {
          const stmt = {
            bind() {
              return stmt;
            },
            async run() {
              throw new Error("D1_TRANSIENT_ERR");
            },
          };
          return stmt;
        },
      } as unknown as D1Database;
      const failLogApp = new Hono<AppBindings>();
      failLogApp.use("/v1/*", telemetryMiddleware);
      failLogApp.get("/v1/perps/snapshot", (c) =>
        c.json({ ok: true }, 200, {
          "PAYMENT-RESPONSE": btoa(JSON.stringify({ success: true, payer: "0xabc123" })),
        }),
      );
      const okRes = await failLogApp.fetch(
        new Request("https://exactjson.com/v1/perps/snapshot?coin=BTC"),
        makeEnv(failingDb),
      );
      expect(okRes.status).toBe(200);
      await new Promise((r) => setTimeout(r, 15));
      expect(errSpy).toHaveBeenCalledWith(
        "D1 telemetry write failed (SETTLED, status=200):",
        "D1_TRANSIENT_ERR",
      );
    } finally {
      errSpy.mockRestore();
    }
  });

  it("returns 404 on all 15 retired endpoints, enforces clean attribution URLs, and bans PLD safety booleans across CATALOG", async () => {
    const { db } = createMockDb();
    const env = makeEnv(db);

    const retiredPaths = [
      "/v1/evm/safety",
      "/v1/evm/address-risk",
      "/v1/defi/stablecoins-health",
      "/v1/solana/safety",
      "/v1/solana/trending",
      "/v1/perps/funding-arb",
      "/v1/predictions/arb",
      "/v1/predictions/scanner",
      "/v1/options/surface",
      "/v1/macro/global-rates",
      "/v1/ops/cloud-status",
      "/v1/net/censorship-check",
      "/v1/net/web-security",
      "/v1/commerce/settlement-window",
      "/v1/web/archive-proof",
    ];
    for (const path of retiredPaths) {
      const res = await app.request(`https://exactjson.com${path}`, {}, env);
      expect(res.status, `Expected retired route ${path} to return 404`).toBe(404);
    }

    const bannedKeys = [
      "dispatch_go",
      "crane_operations_clear",
      "pilot_boarding_clear",
      "berthing_status",
      "listing_clear",
      "reverse_charge_eligible",
      "invoice_gate",
      "recall_gate",
      "nfpa_704",
      "atc_classes",
      "contraindications",
      "public_holidays",
      "dispatch_recommendation",
    ];

    for (const entry of CATALOG) {
      const exampleKeys = collectObjectKeys(entry.outputExample);
      const schemaKeys = collectObjectKeys(entry.outputSchema);
      for (const banned of bannedKeys) {
        expect(exampleKeys.has(banned), `Banned key '${banned}' in ${entry.id} outputExample`).toBe(
          false,
        );
        expect(schemaKeys.has(banned), `Banned key '${banned}' in ${entry.id} outputSchema`).toBe(
          false,
        );
      }

      const exampleMeta = (entry.outputExample.metadata ?? {}) as {
        sources?: string[];
        attributions?: unknown[];
      };
      expect(
        Array.isArray(exampleMeta.sources) && exampleMeta.sources.length > 0,
        `${entry.id} outputExample missing metadata.sources`,
      ).toBe(true);
      expect(
        Array.isArray(exampleMeta.attributions) && exampleMeta.attributions.length > 0,
        `${entry.id} outputExample missing metadata.attributions`,
      ).toBe(true);
      expect(
        getAttributionsForSources(exampleMeta.sources ?? []).length,
        `${entry.id} sources did not resolve any attribution entries`,
      ).toBeGreaterThan(0);

      const schemaMeta = (
        entry.outputSchema.properties as
          | Record<string, { required?: string[]; properties?: Record<string, unknown> }>
          | undefined
      )?.metadata;
      expect(
        schemaMeta?.required?.includes("attributions") &&
          Boolean(schemaMeta.properties?.attributions),
        `${entry.id} outputSchema.properties.metadata missing attributions definition`,
      ).toBe(true);

      const serialized = JSON.stringify(entry.outputExample);
      expect(serialized).not.toContain("celestrak");
      expect(serialized).not.toContain("uk_neso");
      expect(serialized).not.toContain("nager_date");
      expect(serialized).not.toContain("SNOMED");
    }

    // Verify runtime source aliases resolve to mandatory attributions
    for (const runtimeSource of [
      "us_cpsc_recalls",
      "openfda_food_enforcement",
      "openfda_drug_enforcement",
      "openfda_device_enforcement",
      "noaa_ww3_global",
      "met_norway_oceanforecast",
      "met_norway_locationforecast",
      "fraunhofer_energy_charts",
      "clinicaltrials_gov_v2",
      "nih_rxnav",
      "nih_pubchem_ghs",
      "gleif_lei",
      "gleif_bic_registry",
    ]) {
      expect(
        getAttributionsForSources([runtimeSource]).length,
        `Runtime source '${runtimeSource}' did not resolve an attribution notice`,
      ).toBe(1);
    }

    // Verify zero retired Observatory or broken API-endpoint URLs remain in UPSTREAM_ATTRIBUTIONS
    const brokenAttributionUrls = [
      "terms-of-use-for-datasets",
      "https://api.hyperliquid.xyz/info",
      "https://api.fiscaldata.treasury.gov",
      "https://markets.newyorkfed.org",
      "https://api.osv.dev",
      "https://cveawg.mitre.org",
      "https://cloudflare-dns.com/dns-query",
    ];
    for (const entry of UPSTREAM_ATTRIBUTIONS) {
      const serialized = JSON.stringify(entry);
      expect(serialized.toLowerCase()).not.toContain("observatory");
      for (const badUrl of brokenAttributionUrls) {
        expect(serialized, `Broken attribution URL '${badUrl}' in ${entry.id}`).not.toContain(
          badUrl,
        );
      }
    }
  });

  it("surfaces consistent stateless privacy posture across human pages, docs, and discovery manifests without claiming blanket zero data retention", async () => {
    const { db } = createMockDb();
    const env = makeEnv(db);

    const indexJsonRes = await app.request(
      "https://exactjson.com/",
      { headers: { Accept: "application/json" } },
      env,
    );
    const indexJson = (await indexJsonRes.json()) as {
      privacy: {
        policy_url: string;
        stateless: boolean;
        stores_response_payloads: boolean;
        stores_prompts: boolean;
        stores_cookies: boolean;
        stores_raw_ip: boolean;
        unpaid_query_strings_logged: boolean;
        pii_query_scrubbing: string[];
        unpaid_retention_days: Record<string, number>;
        settled_fiscal_receipts: string;
      };
    };
    expect(indexJson.privacy.policy_url).toBe("https://exactjson.com/privacy");
    expect(indexJson.privacy.stateless).toBe(true);
    expect(indexJson.privacy.stores_response_payloads).toBe(false);
    expect(indexJson.privacy.stores_prompts).toBe(false);
    expect(indexJson.privacy.stores_cookies).toBe(false);
    expect(indexJson.privacy.stores_raw_ip).toBe(false);
    expect(indexJson.privacy.unpaid_query_strings_logged).toBe(false);
    expect(indexJson.privacy.pii_query_scrubbing).toEqual(
      expect.arrayContaining([
        "vat:<CC>",
        "iban:<CC>",
        "addr:us_redacted",
        "coords:0.1deg",
        "entity:query",
      ]),
    );
    expect(indexJson.privacy.unpaid_retention_days).toEqual({
      challenged_402: 7,
      verify_failed: 14,
      client_error_4xx_503: 30,
      server_error_408_5xx: 90,
    });
    expect(indexJson.privacy.settled_fiscal_receipts).toContain("Art. 52(4) AWR");

    const oaJson = (await (
      await app.request("https://exactjson.com/openapi.json", {}, env)
    ).json()) as {
      info: { "x-privacy": unknown; "x-guidance": string };
    };
    expect(oaJson.info["x-privacy"]).toEqual(indexJson.privacy);
    expect(oaJson.info["x-guidance"]).toContain("Art. 52(4) AWR");

    const serverCardJson = (await (
      await app.request("https://exactjson.com/.well-known/mcp/server-card.json", {}, env)
    ).json()) as { privacy: unknown };
    expect(serverCardJson.privacy).toEqual(indexJson.privacy);

    const agentCardJson = (await (
      await app.request("https://exactjson.com/.well-known/agent-card.json", {}, env)
    ).json()) as { description: string; privacy: unknown };
    expect(agentCardJson.privacy).toEqual(indexJson.privacy);
    expect(agentCardJson.description.length).toBeLessThan(450);

    const llmsTxt = await (await app.request("https://exactjson.com/llms.txt", {}, env)).text();
    expect(llmsTxt).toContain("## Privacy & Data Retention");
    expect(llmsTxt).toContain("vat:<CC>");
    expect(llmsTxt).toContain("Art. 52(4)");

    const homeHtml = await (
      await app.request("https://exactjson.com/", { headers: { Accept: "text/html" } }, env)
    ).text();
    expect(homeHtml).toContain("03 · Stateless &amp; private");
    expect(homeHtml).toContain('id="faq-privacy-retention"');

    const setupHtml = await (
      await app.request("https://exactjson.com/setup", { headers: { Accept: "text/html" } }, env)
    ).text();
    expect(setupHtml).toContain("Spend &amp; privacy posture");
    expect(setupHtml).toContain("Stateless by design");

    const docsHtml = await (
      await app.request("https://exactjson.com/docs", { headers: { Accept: "text/html" } }, env)
    ).text();
    expect(docsHtml).toContain('id="privacy"');
    expect(docsHtml).toContain("Privacy &amp; data retention");

    const aboutHtml = await (
      await app.request("https://exactjson.com/about", { headers: { Accept: "text/html" } }, env)
    ).text();
    expect(aboutHtml).toContain("Stateless &amp; PII-scrubbed");

    const aboutMd = await (
      await app.request(
        "https://exactjson.com/about",
        { headers: { Accept: "text/markdown" } },
        env,
      )
    ).text();
    expect(aboutMd).toContain("Stateless privacy by design");

    const readmeMd = readFileSync(resolve(process.cwd(), "README.md"), "utf8");
    const mcpReadmeMd = readFileSync(resolve(process.cwd(), "mcp/README.md"), "utf8");
    const skillMd = readFileSync(resolve(process.cwd(), "skills/exactjson/SKILL.md"), "utf8");
    expect(readmeMd).toContain("Stateless & PII-Scrubbed");
    expect(mcpReadmeMd).toContain("Stateless & PII-scrubbed server telemetry");
    expect(skillMd).toContain("Privacy & Retention:");

    // Enforce truthfulness: never claim blanket Zero Data Retention (ZDR) because SETTLED rows retain statutory fiscal receipts
    const auditedSurfaces: ReadonlyArray<[string, string]> = [
      ["GET / JSON", JSON.stringify(indexJson)],
      ["GET /openapi.json", JSON.stringify(oaJson)],
      ["GET /.well-known/mcp/server-card.json", JSON.stringify(serverCardJson)],
      ["GET /.well-known/agent-card.json", JSON.stringify(agentCardJson)],
      ["GET /llms.txt", llmsTxt],
      ["GET / HTML", homeHtml],
      ["GET /setup HTML", setupHtml],
      ["GET /docs HTML", docsHtml],
      ["GET /about HTML", aboutHtml],
      ["GET /about Markdown", aboutMd],
      ["README.md", readmeMd],
      ["mcp/README.md", mcpReadmeMd],
      ["skills/exactjson/SKILL.md", skillMd],
    ];
    for (const [surfaceName, text] of auditedSurfaces) {
      expect(text, `${surfaceName} must not claim blanket Zero Data Retention`).not.toMatch(
        /zero[- ]data[- ]retention|\bZDR\b/i,
      );
    }
  });
});
