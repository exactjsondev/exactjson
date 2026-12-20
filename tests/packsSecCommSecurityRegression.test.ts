import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { COMMERCE_CATALOG } from "../src/config/catalog/commerce";
import { BoundedTtlCache } from "../src/lib/cache";
import {
  fetchSecEdgarSubmissions,
  fetchWikidataCorporateMeta,
} from "../src/packs/commerce/providers/companyFeeds";
import { fetchCpscRecalls, fetchOpenFdaRecalls } from "../src/packs/commerce/providers/recallFeeds";
import { fetchGleifByFilter, fetchGleifParent } from "../src/packs/commerce/providers/viesAndGleif";
import { createCompanyVerifyHandler } from "../src/packs/commerce/routes/companyVerify";
import { createSafetyRecallHandler } from "../src/packs/commerce/routes/safetyRecall";
import { createVatVerifyHandler } from "../src/packs/commerce/routes/vatVerify";
import {
  parseCompanyVerifyInput,
  parseSafetyRecallInput,
  parseVatVerifyInput,
} from "../src/packs/commerce/validation";
import {
  fetchCitationByDoi,
  parseCrossrefWork,
  parseDataCiteWork,
  stripHtmlTags,
} from "../src/packs/research/providers/citationFeeds";
import {
  fetchPubChemHazardBundle,
  parsePubChemGhsView,
  stripTrailingBracketNote,
} from "../src/packs/research/providers/pubchemFeeds";
import {
  fetchClinicalTrials,
  fetchRxNormDrugSummary,
  parseClinicalStudy,
} from "../src/packs/research/providers/trialFeeds";
import { createDrugTrialBriefHandler } from "../src/packs/research/routes/drugTrialBrief";
import { fetchOsvCveDetail } from "../src/packs/security/providers/cveFeeds";
import {
  createRdapRedirectValidator,
  fetchDomainDnsBundle,
  fetchDomainRdapInfo,
  sanitizeRdapUrl,
} from "../src/packs/security/providers/dnsRdap";
import { fetchPackageAuditBundle } from "../src/packs/security/providers/ossSupplyChain";
import { createCveTriageHandler } from "../src/packs/security/routes/cveTriage";
import { createPackageAuditHandler } from "../src/packs/security/routes/packageAudit";
import { parsePackageInput } from "../src/packs/security/validation";
import type { AppBindings } from "../src/types";

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "Content-Type": "application/json" },
  });
}

const SHELL_LEI = "5493001KJTIIGC8Y1R12";
const APPLE_LEI = "HWUPKR0MPOU8FGXBT394";

function makeGleifRecord(opts: {
  lei: string;
  legalName: string;
  country: string;
  bics?: string[];
}) {
  return {
    id: opts.lei,
    attributes: {
      lei: opts.lei,
      bic: opts.bics ?? [],
      entity: {
        legalName: { name: opts.legalName },
        jurisdiction: opts.country,
        status: "ACTIVE",
        legalAddress: { city: "City", country: opts.country },
        headquartersAddress: { city: "City", country: opts.country },
      },
      registration: { status: "ISSUED" },
    },
    relationships: {
      "direct-parent": { links: { "reporting-exception": "https://api.gleif.org/ex" } },
      "ultimate-parent": { links: { "reporting-exception": "https://api.gleif.org/ex" } },
    },
  };
}

describe("KYB cross-identifier reconciliation in /v1/entity/company-verify", () => {
  it("prevents blending Apple Wikidata/SEC records onto an unrelated LEI when combined with query, cik, or bic", async () => {
    const wikidataQueries: string[] = [];
    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes(`api.gleif.org/api/v1/lei-records/${SHELL_LEI}`)) {
        return jsonResponse({
          data: makeGleifRecord({
            lei: SHELL_LEI,
            legalName: "Northwind Shell Holdings Ltd",
            country: "CY",
            bics: [],
          }),
        });
      }
      if (url.includes("api.gleif.org/api/v1/lei-records?")) {
        const parsed = new URL(url);
        const filterName =
          parsed.searchParams.get("filter[entity.legalName]") ??
          parsed.searchParams.get("filter[fulltext]") ??
          "";
        if (filterName.toLowerCase().includes("apple")) {
          return jsonResponse({
            data: [
              makeGleifRecord({
                lei: APPLE_LEI,
                legalName: "Apple Inc.",
                country: "US",
              }),
            ],
          });
        }
        return jsonResponse({ data: [] });
      }
      if (url.includes("wikidata.org/w/api.php")) {
        const q = new URL(url).searchParams.get("search") ?? "";
        wikidataQueries.push(q);
        if (q.toLowerCase().includes("apple")) {
          return jsonResponse({
            search: [
              { id: "Q312", label: "Apple Inc.", description: "American technology company" },
            ],
          });
        }
        return jsonResponse({ search: [] });
      }
      if (url.includes("query.wikidata.org/sparql")) {
        return jsonResponse({
          results: {
            bindings: [
              {
                lei: { value: APPLE_LEI },
                cik: { value: "0000320193" },
                website: { value: "https://www.apple.com/" },
                ticker: { value: "AAPL" },
                country: { value: "US" },
              },
            ],
          },
        });
      }
      if (url.includes("data.sec.gov/submissions/CIK0000320193.json")) {
        return jsonResponse({
          cik: "320193",
          name: "Apple Inc.",
          sic: "3571",
          stateOfIncorporation: "CA",
          tickers: ["AAPL"],
          exchanges: ["Nasdaq"],
          filings: {
            recent: {
              form: ["10-K"],
              filingDate: ["2026-10-30"],
              accessionNumber: ["0000320193-26-000106"],
            },
          },
        });
      }
      if (url.includes("api.usaspending.gov")) {
        return jsonResponse({ results: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/entity/company-verify",
      createCompanyVerifyHandler({ cache: new BoundedTtlCache(32), fetchImpl: mockFetch }),
    );

    // 1. ?lei=<SHELL>&query=Apple%20Inc. must NOT run free-text Wikidata lookup on Apple or graft its domain/ticker/SEC filings
    const leiQueryRes = await app.request(
      `http://localhost/v1/entity/company-verify?lei=${SHELL_LEI}&query=Apple%20Inc.`,
    );
    expect(leiQueryRes.status).toBe(200);
    const leiQueryBody = (await leiQueryRes.json()) as {
      kyb_status: string;
      risk_flags: string[];
      entity: { legal_name: string; lei: string; official_domain: string | null; tickers: string[] };
      sec_edgar: unknown;
    };
    expect(wikidataQueries.some((q) => q.toLowerCase().includes("apple"))).toBe(false);
    expect(leiQueryBody.entity.lei).toBe(SHELL_LEI);
    expect(leiQueryBody.entity.official_domain).toBeNull();
    expect(leiQueryBody.entity.tickers).toEqual([]);
    expect(leiQueryBody.sec_edgar).toBeNull();
    expect(leiQueryBody.risk_flags).toContain("ENTITY_IDENTIFIER_MISMATCH");
    expect(leiQueryBody.kyb_status).toBe("ATTENTION_REQUIRED");

    // 2. ?lei=<SHELL>&cik=0000320193 must flag mismatch, downgrade status, and discard Apple's SEC profile
    const leiCikRes = await app.request(
      `http://localhost/v1/entity/company-verify?lei=${SHELL_LEI}&cik=0000320193`,
    );
    expect(leiCikRes.status).toBe(200);
    const leiCikBody = (await leiCikRes.json()) as {
      kyb_status: string;
      risk_flags: string[];
      entity: { tickers: string[] };
      sec_edgar: unknown;
    };
    expect(leiCikBody.sec_edgar).toBeNull();
    expect(leiCikBody.entity.tickers).toEqual([]);
    expect(leiCikBody.risk_flags).toContain("ENTITY_IDENTIFIER_MISMATCH");
    expect(leiCikBody.kyb_status).toBe("ATTENTION_REQUIRED");

    // 3. ?lei=<SHELL>&bic=DEUTDEFFXXX must cross-check BIC against gleifEntity.bics and flag mismatch
    const leiBicRes = await app.request(
      `http://localhost/v1/entity/company-verify?lei=${SHELL_LEI}&bic=DEUTDEFFXXX`,
    );
    expect(leiBicRes.status).toBe(200);
    const leiBicBody = (await leiBicRes.json()) as { kyb_status: string; risk_flags: string[] };
    expect(leiBicBody.risk_flags).toContain("ENTITY_IDENTIFIER_MISMATCH");
    expect(leiBicBody.kyb_status).toBe("ATTENTION_REQUIRED");

    // 4. ?cik=0000320193&query=Unrelated%20Shell%20Corp cross-links GLEIF via SEC profile and still emits ENTITY_IDENTIFIER_MISMATCH
    const cikQueryRes = await app.request(
      "http://localhost/v1/entity/company-verify?cik=0000320193&query=Unrelated%20Shell%20Corp",
    );
    expect(cikQueryRes.status).toBe(200);
    const cikQueryBody = (await cikQueryRes.json()) as {
      kyb_status: string;
      risk_flags: string[];
      entity: { lei: string; legal_name: string };
    };
    expect(cikQueryBody.entity.lei).toBe(APPLE_LEI);
    expect(cikQueryBody.risk_flags).toContain("ENTITY_IDENTIFIER_MISMATCH");
    expect(cikQueryBody.kyb_status).toBe("ATTENTION_REQUIRED");
  });

  it("discards mismatched Wikidata records when LEI differs or when query+country lacks name/country alignment", async () => {
    const DE_SUB_LEI = "529900T8BM49AURSDO55";
    let secFetched = false;

    const mockFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("api.gleif.org/api/v1/lei-records?")) {
        return jsonResponse({
          data: [
            makeGleifRecord({
              lei: DE_SUB_LEI,
              legalName: "Acme Retail Germany GmbH",
              country: "DE",
            }),
          ],
        });
      }
      if (url.includes("wikidata.org/w/api.php")) {
        const search = new URL(url).searchParams.get("search") ?? "";
        if (search === "AcmeDifferentLei") {
          return jsonResponse({
            search: [{ id: "Q100", label: "Acme Corp", description: "American company" }],
          });
        }
        return jsonResponse({
          search: [{ id: "Q200", label: "Acme Retail Germany", description: "American technology company" }],
        });
      }
      if (url.includes("query.wikidata.org/sparql")) {
        if (url.includes("Q100")) {
          return jsonResponse({
            results: {
              bindings: [
                {
                  lei: { value: APPLE_LEI },
                  cik: { value: "0000320193" },
                  website: { value: "https://acme-us.example/" },
                  ticker: { value: "ACME" },
                  country: { value: "US" },
                },
              ],
            },
          });
        }
        // Q200 lacks LEI and is US-based while caller requested country=DE
        return jsonResponse({
          results: {
            bindings: [
              {
                cik: { value: "0000320193" },
                website: { value: "https://acme-us.example/" },
                ticker: { value: "ACME" },
                country: { value: "US" },
              },
            ],
          },
        });
      }
      if (url.includes("data.sec.gov")) {
        secFetched = true;
        return jsonResponse({ cik: "320193", name: "Acme US" });
      }
      if (url.includes("api.usaspending.gov")) {
        return jsonResponse({ results: [] });
      }
      throw new Error(`Unexpected URL: ${url}`);
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/entity/company-verify",
      createCompanyVerifyHandler({ cache: new BoundedTtlCache(32), fetchImpl: mockFetch }),
    );

    // Case A: Wikidata returns a different LEI than GLEIF -> discard Wikidata and never fetch opportunistic CIK
    const diffLeiRes = await app.request(
      "http://localhost/v1/entity/company-verify?query=AcmeDifferentLei&country=DE",
    );
    expect(diffLeiRes.status).toBe(200);
    const diffLeiBody = (await diffLeiRes.json()) as {
      entity: { lei: string; official_domain: string | null; tickers: string[] };
      sec_edgar: unknown;
    };
    expect(diffLeiBody.entity.lei).toBe(DE_SUB_LEI);
    expect(diffLeiBody.entity.official_domain).toBeNull();
    expect(diffLeiBody.entity.tickers).toEqual([]);
    expect(diffLeiBody.sec_edgar).toBeNull();
    expect(secFetched).toBe(false);

    // Case B: Wikidata has no LEI, name matches, but country is US while country=DE was requested -> discard Wikidata
    const countryMismatchRes = await app.request(
      "http://localhost/v1/entity/company-verify?query=Acme%20Retail%20Germany&country=DE",
    );
    expect(countryMismatchRes.status).toBe(200);
    const countryBody = (await countryMismatchRes.json()) as {
      entity: { lei: string; official_domain: string | null; tickers: string[] };
      sec_edgar: unknown;
    };
    expect(countryBody.entity.lei).toBe(DE_SUB_LEI);
    expect(countryBody.entity.official_domain).toBeNull();
    expect(countryBody.entity.tickers).toEqual([]);
    expect(countryBody.sec_edgar).toBeNull();
    expect(secFetched).toBe(false);
  });
});

describe("RDAP redirect hardening and domain allowlist enforcement", () => {
  it("blocks self-origin, workers.dev, special-use TLDs, query strings, non-/domain/ paths, and non-bootstrapped hosts", async () => {
    const ianaMap = new Map<string, string>([
      ["com", "https://rdap.verisign.com/com/v1/"],
      ["org", "https://rdap.publicinterestregistry.org/rdap/"],
    ]);
    const validate = createRdapRedirectValidator("https://rdap.verisign.com/com/v1/", ianaMap);

    // Allowed: same registrable domain or IANA bootstrap host with /domain/ path and no query
    expect(validate("https://rdap2.verisign.com/com/v1/domain/stripe.com")).toBe(
      "https://rdap2.verisign.com/com/v1/domain/stripe.com",
    );
    expect(validate("https://rdap.publicinterestregistry.org/rdap/domain/example.org")).toBe(
      "https://rdap.publicinterestregistry.org/rdap/domain/example.org",
    );

    // Blocked targets
    const blockedUrls = [
      "https://exactjson.com/domain/stripe.com",
      "https://sub.exactjson.com/domain/stripe.com",
      "https://exactjson.workers.dev/domain/stripe.com",
      "https://rdap.alt/domain/stripe.com",
      "https://rdap.corp/domain/stripe.com",
      "https://rdap.home/domain/stripe.com",
      "https://rdap.lan/domain/stripe.com",
      "https://rdap.intranet/domain/stripe.com",
      "https://rdap.private/domain/stripe.com",
      "https://rdap.verisign.com/com/v1/domain/stripe.com?foo=1",
      "https://rdap.verisign.com/com/v1/entity/VRSN",
      "https://rdap.random-untrusted-host.com/rdap/domain/stripe.com",
    ];
    for (const url of blockedUrls) {
      expect(validate(url), `Expected ${url} to be blocked`).toBeNull();
    }

    // Standalone sanitizeRdapUrl blocks self-origin, workers.dev, special TLDs, query strings, and non-/domain/ paths
    expect(sanitizeRdapUrl("https://exactjson.com/domain/stripe.com")).toBeNull();
    expect(sanitizeRdapUrl("https://api.workers.dev/domain/stripe.com")).toBeNull();
    expect(sanitizeRdapUrl("https://rdap.private/domain/stripe.com")).toBeNull();
    expect(sanitizeRdapUrl("https://rdap.verisign.com/com/v1/domain/stripe.com?x=1")).toBeNull();
    expect(sanitizeRdapUrl("https://rdap.verisign.com/com/v1/ip/1.1.1.1")).toBeNull();

    // End-to-end fetchDomainRdapInfo blocks cross-origin redirect to arbitrary external HTTPS host
    const visited: string[] = [];
    await expect(
      fetchDomainRdapInfo(
        "stripe.com",
        "com",
        ianaMap,
        new BoundedTtlCache(8),
        async (input) => {
          visited.push(String(input));
          return new Response(null, {
            status: 302,
            headers: { Location: "https://attacker.net/rdap/domain/stripe.com" },
          });
        },
      ),
    ).rejects.toMatchObject({ code: "RDAP_REDIRECT_BLOCKED" });
    expect(visited).toEqual(["https://rdap.verisign.com/com/v1/domain/stripe.com"]);
  });
});

describe("Linear-time text sanitization and CPSC cache/sort/URL hardening", () => {
  it("runs stripHtmlTags and stripTrailingBracketNote in linear time on adversarial inputs", () => {
    const startHtml = performance.now();
    const htmlCleaned = stripHtmlTags("<".repeat(50_000));
    const htmlElapsed = performance.now() - startHtml;
    expect(htmlCleaned.length).toBeLessThanOrEqual(2000);
    expect(htmlElapsed).toBeLessThan(25);

    expect(stripHtmlTags("<b>Alpha</b> <i>Fold</i>")).toBe("Alpha Fold");

    const startGhs = performance.now();
    const ghsCleaned = stripTrailingBracketNote(`${" ".repeat(40_000)}x`);
    const ghsElapsed = performance.now() - startGhs;
    expect(ghsCleaned).toBe("x");
    expect(ghsElapsed).toBeLessThan(25);

    expect(
      stripTrailingBracketNote("Highly flammable liquid [Danger Flammable liquids]"),
    ).toBe("Highly flammable liquid");

    const parsedGhs = parsePubChemGhsView({
      Record: {
        Section: [
          {
            Information: [
              {
                Name: "GHS Hazard Statements",
                Value: {
                  StringWithMarkup: [{ String: `H225: ${" ".repeat(25_000)}Flammable` }],
                },
              },
            ],
          },
        ],
      },
    });
    expect(parsedGhs.hazardStatements).toEqual([{ code: "H225", statement: "Flammable" }]);
  });

  it("caches CPSC feeds by query alone across brand variations, validates CPSC URLs, and fails closed on CPSC/openFDA 404 anomalies", async () => {
    const cache = new BoundedTtlCache(32);
    let productFetches = 0;
    let titleFetches = 0;

    const cpscFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.searchParams.has("ProductName")) {
        productFetches += 1;
        return jsonResponse([
          {
            RecallID: 1,
            RecallNumber: "OLD-1",
            RecallDate: "2001-01-01T00:00:00",
            Title: "Old Battery Pack",
            URL: "http-evil:javascript:alert(1)",
            Manufacturers: [{ Name: "LegacyCo" }],
            Products: [{ Name: "Battery" }],
          },
          {
            RecallID: 2,
            RecallNumber: "NEW-2",
            RecallDate: "2026-08-15T00:00:00",
            Title: "Anker Recalls Lithium Battery Pack",
            URL: "https://www.cpsc.gov/Recalls/2026/Anker-Battery",
            Manufacturers: [{ Name: "Anker" }],
            Products: [{ Name: "Battery Pack" }],
          },
          {
            RecallID: 3,
            RecallNumber: "CTL-3",
            RecallDate: "2025-05-01T00:00:00",
            Title: "Bad URL Battery",
            URL: "https://www.cpsc.gov/bad\r\nheader",
            Manufacturers: [{ Name: "BadUrlCo" }],
            Products: [{ Name: "Battery" }],
          },
        ]);
      }
      if (url.searchParams.has("RecallTitle")) {
        titleFetches += 1;
        return jsonResponse([]);
      }
      throw new Error(`Unexpected URL: ${url.toString()}`);
    };

    // Varying brand parameters must reuse the cached query-only CPSC response
    const first = await fetchCpscRecalls("battery", "Anker", cache, cpscFetch);
    expect(first.items.map((i) => i.recall_number)).toEqual(["NEW-2"]);
    expect(first.items[0]?.url).toBe("https://www.cpsc.gov/Recalls/2026/Anker-Battery");
    expect(productFetches).toBe(1);

    const second = await fetchCpscRecalls("battery", null, cache, cpscFetch);
    expect(second.cacheHit).toBe(true);
    expect(productFetches).toBe(1);
    expect(second.items.map((i) => i.recall_number)).toEqual(["NEW-2", "CTL-3", "OLD-1"]);
    // Invalid scheme and control-char URLs must be stripped to null
    expect(second.items.find((i) => i.recall_number === "OLD-1")?.url).toBeNull();
    expect(second.items.find((i) => i.recall_number === "CTL-3")?.url).toBeNull();

    // Repeated non-matching brands must only trigger RecallTitle once (cached by query alone)
    await fetchCpscRecalls("battery", "BrandMissA", cache, cpscFetch);
    const missB = await fetchCpscRecalls("battery", "BrandMissB", cache, cpscFetch);
    expect(missB.cacheHit).toBe(true);
    expect(productFetches).toBe(1);
    expect(titleFetches).toBe(1);

    // CPSC HTTP 404 and HTTP 200 null must fail closed (never treated as zero recalls)
    await expect(
      fetchCpscRecalls("stroller", null, new BoundedTtlCache(8), async () => new Response("Not Found", { status: 404 })),
    ).rejects.toMatchObject({ code: "US_CPSC_404" });

    await expect(
      fetchCpscRecalls("stroller", null, new BoundedTtlCache(8), async () => jsonResponse(null, 200)),
    ).rejects.toMatchObject({ code: "CPSC_BAD_SCHEMA" });

    // openFDA HTML 404 or non-NOT_FOUND JSON 404 must fail closed with 502 via handler
    const fdaBad404App = new Hono<AppBindings>();
    fdaBad404App.get(
      "/v1/consumer/safety-recall",
      createSafetyRecallHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => new Response("<html>404 Gateway Route Missing</html>", { status: 404 }),
      }),
    );
    expect(
      (await fdaBad404App.request("http://localhost/v1/consumer/safety-recall?query=stroller&category=food")).status,
    ).toBe(502);

    await expect(
      fetchOpenFdaRecalls(
        "drug",
        "aspirin",
        null,
        new BoundedTtlCache(8),
        async () => jsonResponse({ error: { code: "BAD_REQUEST" } }, 404),
      ),
    ).rejects.toMatchObject({ code: "OPENFDA_404" });
  });
});

describe("Fail-closed upstream schema validation across GLEIF, registries, RxNav, Wikidata, and MITRE CVE", () => {
  it("fails closed on GLEIF error envelopes and malformed parent records", async () => {
    await expect(
      fetchGleifByFilter(
        "bic",
        "DEUTDEFFXXX",
        null,
        new BoundedTtlCache(8),
        async () => jsonResponse({ errors: [{ status: "500", title: "Internal Error" }] }),
      ),
    ).rejects.toMatchObject({ code: "GLEIF_BAD_SCHEMA" });

    await expect(
      fetchGleifByFilter(
        "legalName",
        "Apple",
        null,
        new BoundedTtlCache(8),
        async () => jsonResponse({ data: "not-an-array" }),
      ),
    ).rejects.toMatchObject({ code: "GLEIF_BAD_SCHEMA" });

    await expect(
      fetchGleifParent(
        APPLE_LEI,
        "direct-parent",
        new BoundedTtlCache(8),
        async () => jsonResponse({ errors: [{ title: "Upstream Error" }] }),
      ),
    ).rejects.toMatchObject({ code: "GLEIF_BAD_SCHEMA" });

    await expect(
      fetchGleifParent(
        APPLE_LEI,
        "direct-parent",
        new BoundedTtlCache(8),
        async () => jsonResponse({ data: { invalid: true } }),
      ),
    ).rejects.toMatchObject({ code: "GLEIF_BAD_SCHEMA" });

    // Legitimate JSON:API null relationship still resolves to null parent
    const nullParent = await fetchGleifParent(
      APPLE_LEI,
      "direct-parent",
      new BoundedTtlCache(8),
      async () => jsonResponse({ data: null }),
    );
    expect(nullParent.parent).toBeNull();
  });

  it("fails closed on malformed npm, PyPI, and crates.io HTTP 200 envelopes and invalid upstream versions", async () => {
    const baseDepsFetch = (system: string, ver: string): typeof fetch => async (input) => {
      const url = String(input);
      if (url.includes(`/systems/${system}/packages/`) && !url.includes("/versions/")) {
        return jsonResponse({ versions: [{ versionKey: { version: ver }, isDefault: true }] });
      }
      if (url.includes("/versions/")) {
        return jsonResponse({ versionKey: { version: ver }, licenses: ["MIT"] });
      }
      if (url === "https://api.osv.dev/v1/query") {
        return jsonResponse({});
      }
      // Malformed registry response
      if (url.includes("registry.npmjs.org")) return jsonResponse([]);
      if (url.includes("pypi.org")) return jsonResponse({});
      if (url.includes("crates.io")) return jsonResponse({ errors: [{ detail: "oops" }] });
      return new Response("not found", { status: 404 });
    };

    const npmParsed = parsePackageInput("lodash", "npm", "4.17.21");
    expect(npmParsed.ok).toBe(true);
    if (npmParsed.ok) {
      await expect(
        fetchPackageAuditBundle(npmParsed.value, baseDepsFetch("npm", "4.17.21")),
      ).rejects.toMatchObject({ code: "NPM_REGISTRY_BAD_SCHEMA" });
    }

    const scopedParsed = parsePackageInput("@scope/pkg", "npm", "1.0.0");
    expect(scopedParsed.ok).toBe(true);
    if (scopedParsed.ok) {
      await expect(
        fetchPackageAuditBundle(scopedParsed.value, baseDepsFetch("npm", "1.0.0")),
      ).rejects.toMatchObject({ code: "NPM_REGISTRY_BAD_SCHEMA" });
    }

    const pypiParsed = parsePackageInput("requests", "pypi", "2.32.0");
    expect(pypiParsed.ok).toBe(true);
    if (pypiParsed.ok) {
      await expect(
        fetchPackageAuditBundle(pypiParsed.value, baseDepsFetch("pypi", "2.32.0")),
      ).rejects.toMatchObject({ code: "PYPI_BAD_SCHEMA" });
    }

    const cargoParsed = parsePackageInput("serde", "cargo", "1.0.0");
    expect(cargoParsed.ok).toBe(true);
    if (cargoParsed.ok) {
      await expect(
        fetchPackageAuditBundle(cargoParsed.value, baseDepsFetch("cargo", "1.0.0")),
      ).rejects.toMatchObject({ code: "CRATES_IO_BAD_SCHEMA" });
    }

    // Upstream deps.dev returning path-traversal default version ".." must throw DEPS_DEV_BAD_SCHEMA
    const unversioned = parsePackageInput("lodash", "npm", undefined);
    expect(unversioned.ok).toBe(true);
    if (unversioned.ok) {
      await expect(
        fetchPackageAuditBundle(unversioned.value, async () =>
          jsonResponse({ versions: [{ versionKey: { version: ".." }, isDefault: true }] }),
        ),
      ).rejects.toMatchObject({ code: "DEPS_DEV_BAD_SCHEMA" });
    }
  });

  it("fails closed on malformed RxNav, Wikidata MediaWiki errors, invalid CIK/RxCUI/DOI/NCT, and MITRE RESERVED/unknown CVE states", async () => {
    // RxNav missing idGroup
    await expect(
      fetchRxNormDrugSummary("semaglutide", new BoundedTtlCache(8), async () => jsonResponse({})),
    ).rejects.toMatchObject({ code: "RXNAV_BAD_SCHEMA" });

    // RxNav path-traversal rxcui ".."
    await expect(
      fetchRxNormDrugSummary("semaglutide", new BoundedTtlCache(8), async () =>
        jsonResponse({ idGroup: { rxnormId: ["../admin"] } }),
      ),
    ).rejects.toMatchObject({ code: "RXNAV_BAD_SCHEMA" });

    // Wikidata MediaWiki HTTP 200 { error } envelope and malformed SPARQL payload throw WIKIDATA_BAD_SCHEMA
    await expect(
      fetchWikidataCorporateMeta("Apple", new BoundedTtlCache(8), async () =>
        jsonResponse({ error: { code: "maxlag", info: "Waiting for lag" } }),
      ),
    ).rejects.toMatchObject({ code: "WIKIDATA_BAD_SCHEMA" });

    await expect(
      fetchWikidataCorporateMeta("Apple", new BoundedTtlCache(8), async (input) => {
        if (String(input).includes("wbsearchentities")) {
          return jsonResponse({
            search: [{ id: "Q312", label: "Apple Inc.", description: "American technology company" }],
          });
        }
        return jsonResponse({ results: "invalid" });
      }),
    ).rejects.toMatchObject({ code: "WIKIDATA_BAD_SCHEMA" });

    // fetchSecEdgarSubmissions enforces strict 10-digit CIK before URL interpolation
    await expect(
      fetchSecEdgarSubmissions("../../etc/passwd", new BoundedTtlCache(8)),
    ).rejects.toMatchObject({ code: "SEC_EDGAR_INVALID_CIK" });

    // Invalid upstream DOI and NCT IDs are rejected before URL construction
    expect(parseCrossrefWork({ DOI: "../../evil", title: ["Bad"] })).toBeNull();
    expect(parseDataCiteWork({ doi: "10.1038/bad?x=1", titles: [{ title: "Bad" }] })).toBeNull();
    expect(
      parseClinicalStudy({
        protocolSection: {
          identificationModule: { nctId: "../evil", briefTitle: "Bad Trial" },
        },
      }),
    ).toBeNull();

    // MITRE CVE RESERVED -> 404 (not paid LOW_URGENCY); unexpected state -> 502 MITRE_CVE_BAD_SCHEMA
    const cveApp = new Hono<AppBindings>();
    cveApp.get(
      "/v1/sec/cve-triage",
      createCveTriageHandler({
        cache: new BoundedTtlCache(16),
        kevCache: new BoundedTtlCache(16),
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("api.osv.dev")) return new Response("not found", { status: 404 });
          if (url.includes("CVE-2026-11111")) {
            return jsonResponse({ dataType: "CVE_RECORD", cveMetadata: { state: "RESERVED" } });
          }
          if (url.includes("CVE-2026-22222")) {
            return jsonResponse({ dataType: "CVE_RECORD", cveMetadata: { state: "DRAFT" } });
          }
          return new Response("not found", { status: 404 });
        },
      }),
    );

    expect((await cveApp.request("http://localhost/v1/sec/cve-triage?cve=CVE-2026-11111")).status).toBe(404);
    const badStateRes = await cveApp.request("http://localhost/v1/sec/cve-triage?cve=CVE-2026-22222");
    expect(badStateRes.status).toBe(502);
    expect(((await badStateRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "MITRE_CVE_BAD_SCHEMA",
    );
  });
});

describe("Validator hygiene, telemetry sanitization, PEP 503 normalization, catalog sync, and negative caching", () => {
  it("enforces pre-trim caps, control-char rejection, sanitized vat-verify query_target, PEP 503 PyPI names, and catalog CPSC source", async () => {
    expect(parseVatVerifyInput({ vat: " ".repeat(80) }).ok).toBe(false);
    expect(parseVatVerifyInput({ vat: "IE6388047V\r\n" }).ok).toBe(false);
    expect(parseVatVerifyInput({ iban: "DE89\u0000370400440532013000" }).ok).toBe(false);
    expect(parseCompanyVerifyInput({ query: "Apple\u0007Inc" }).ok).toBe(false);
    expect(parseCompanyVerifyInput({ query: " ".repeat(200) }).ok).toBe(false);
    expect(parseSafetyRecallInput({ query: "stroller\n", brand: "Anker" }).ok).toBe(false);
    expect(parseSafetyRecallInput({ query: "stroller", brand: " ".repeat(140) }).ok).toBe(false);

    // PEP 503 PyPI normalization collapses runs of -, _, and . into a single hyphen
    const p1 = parsePackageInput("My__Pkg--Name.Test", "pypi", undefined);
    const p2 = parsePackageInput("my-pkg-name-test", "pypi", undefined);
    expect(p1.ok && p2.ok).toBe(true);
    if (p1.ok && p2.ok) {
      expect(p1.value.packageName).toBe("my-pkg-name-test");
      expect(p1.value.packageName).toBe(p2.value.packageName);
    }

    // Catalog outputExample uses canonical runtime source ID us_cpsc_recalls
    const recallCatalog = COMMERCE_CATALOG.find((e) => e.id === "consumer_safety_recall")!;
    const meta = recallCatalog.outputExample.metadata as { sources: string[] };
    expect(meta.sources).toEqual(["us_cpsc_recalls"]);

    // vat-verify sanitizes query_target on malformed IBAN / BIC
    const seenTargets: string[] = [];
    const vatApp = new Hono<AppBindings>();
    vatApp.use("*", async (c, next) => {
      await next();
      seenTargets.push(String(c.get("query_target") ?? ""));
    });
    vatApp.get(
      "/v1/commerce/vat-verify",
      createVatVerifyHandler({ cache: new BoundedTtlCache(8) }),
    );
    await vatApp.request("http://localhost/v1/commerce/vat-verify?iban=1234!@");
    await vatApp.request("http://localhost/v1/commerce/vat-verify?bic=BAD!BIC!");
    expect(seenTargets).toEqual(["iban:invalid", "bic:invalid"]);
  });

  it("negatively caches repeated 404 lookups without evicting positive entries in the primary cache", async () => {
    const primaryCache = new BoundedTtlCache(2);
    primaryCache.set("positive:key1", { ok: true }, 60_000);
    primaryCache.set("positive:key2", { ok: true }, 60_000);

    // 1. PubChem 404 negative cache
    let pubchemCalls = 0;
    const pcInput = { kind: "name" as const, rawQuery: "no-such-chem", normalizedValue: "no-such-chem" };
    const pcFetch: typeof fetch = async () => {
      pubchemCalls += 1;
      return new Response("Not Found", { status: 404 });
    };
    const pc1 = await fetchPubChemHazardBundle(pcInput, primaryCache, pcFetch);
    const pc2 = await fetchPubChemHazardBundle(pcInput, primaryCache, pcFetch);
    expect(pc1.data.found).toBe(false);
    expect(pc2.data.found).toBe(false);
    expect(pc2.cacheHit).toBe(true);
    expect(pubchemCalls).toBe(1);

    // 2. DNS NXDOMAIN negative cache
    let dohCalls = 0;
    const dohFetch: typeof fetch = async () => {
      dohCalls += 1;
      return jsonResponse({ Status: 3, AD: false });
    };
    const dns1 = await fetchDomainDnsBundle("ghost-nx.example", "ghost-nx.example", primaryCache, dohFetch);
    const dns2 = await fetchDomainDnsBundle("ghost-nx.example", "ghost-nx.example", primaryCache, dohFetch);
    expect(dns1.status).toBe("not_found");
    expect(dns2).toEqual({ status: "not_found", cacheHit: true });
    expect(dohCalls).toBe(6); // Only the first call queried DoH

    // 2b. RDAP 404 negative cache
    let rdapCalls = 0;
    const ianaMap = new Map<string, string>([["com", "https://rdap.verisign.com/com/v1/"]]);
    const rdapFetch: typeof fetch = async () => {
      rdapCalls += 1;
      return new Response("Not Found", { status: 404 });
    };
    const r1 = await fetchDomainRdapInfo("missing-rdap.com", "com", ianaMap, primaryCache, rdapFetch);
    const r2 = await fetchDomainRdapInfo("missing-rdap.com", "com", ianaMap, primaryCache, rdapFetch);
    expect(r1.info.recordFound).toBe(false);
    expect(r2.info.recordFound).toBe(false);
    expect(r2.cacheHit).toBe(true);
    expect(rdapCalls).toBe(1);

    // 3. CVE 404 negative cache
    let cveCalls = 0;
    const cveFetch: typeof fetch = async () => {
      cveCalls += 1;
      return new Response("Not Found", { status: 404 });
    };
    const cve1 = await fetchOsvCveDetail("CVE-2099-0001", primaryCache, cveFetch);
    const cve2 = await fetchOsvCveDetail("CVE-2099-0001", primaryCache, cveFetch);
    expect(cve1.status).toBe("not_found");
    expect(cve2).toEqual({ status: "not_found", cacheHit: true });
    expect(cveCalls).toBe(2); // OSV + MITRE once

    // 4. GLEIF, Wikidata, SEC, ClinicalTrials, RxNav negative caches
    let gleifCalls = 0;
    const g1 = await fetchGleifByFilter("legalName", "GhostCo", null, primaryCache, async () => {
      gleifCalls += 1;
      return jsonResponse({ data: [] });
    });
    const g2 = await fetchGleifByFilter("legalName", "GhostCo", null, primaryCache, async () => {
      gleifCalls += 1;
      return jsonResponse({ data: [] });
    });
    expect(g1.entity).toBeNull();
    expect(g2).toEqual({ entity: null, cacheHit: true });
    expect(gleifCalls).toBe(2); // legalName + fulltext once

    let wdCalls = 0;
    const w1 = await fetchWikidataCorporateMeta("GhostCo", primaryCache, async () => {
      wdCalls += 1;
      return jsonResponse({ search: [] });
    });
    const w2 = await fetchWikidataCorporateMeta("GhostCo", primaryCache, async () => {
      wdCalls += 1;
      return jsonResponse({ search: [] });
    });
    expect(w1.data).toBeNull();
    expect(w2).toEqual({ data: null, cacheHit: true });
    expect(wdCalls).toBe(1);

    let secCalls = 0;
    const s1 = await fetchSecEdgarSubmissions("0000999999", primaryCache, async () => {
      secCalls += 1;
      return new Response("Not Found", { status: 404 });
    });
    const s2 = await fetchSecEdgarSubmissions("0000999999", primaryCache, async () => {
      secCalls += 1;
      return new Response("Not Found", { status: 404 });
    });
    expect(s1.data).toBeNull();
    expect(s2).toEqual({ data: null, cacheHit: true });
    expect(secCalls).toBe(1);

    let ctCalls = 0;
    const ctInput = { drug: null, nct: "NCT00000001", condition: null, phaseScope: "ALL" as const, limit: 5 };
    const ct1 = await fetchClinicalTrials(ctInput, primaryCache, async () => {
      ctCalls += 1;
      return new Response("Not Found", { status: 404 });
    });
    const ct2 = await fetchClinicalTrials(ctInput, primaryCache, async () => {
      ctCalls += 1;
      return new Response("Not Found", { status: 404 });
    });
    expect(ct1.data.notFound).toBe(true);
    expect(ct2.cacheHit).toBe(true);
    expect(ctCalls).toBe(1);

    let rxCalls = 0;
    const rx1 = await fetchRxNormDrugSummary("unknown-mol-xyz", primaryCache, async () => {
      rxCalls += 1;
      return jsonResponse({ idGroup: { name: "unknown-mol-xyz" } });
    });
    const rx2 = await fetchRxNormDrugSummary("unknown-mol-xyz", primaryCache, async () => {
      rxCalls += 1;
      return jsonResponse({ idGroup: { name: "unknown-mol-xyz" } });
    });
    expect(rx1.data.rxcui).toBeNull();
    expect(rx2.cacheHit).toBe(true);
    expect(rxCalls).toBe(1);

    // 5. Package audit 404 negative cache
    let pkgCalls = 0;
    const pkgApp = new Hono<AppBindings>();
    pkgApp.get(
      "/v1/oss/package-audit",
      createPackageAuditHandler({
        cache: primaryCache,
        fetchImpl: async () => {
          pkgCalls += 1;
          return new Response("Not Found", { status: 404 });
        },
      }),
    );
    expect((await pkgApp.request("http://localhost/v1/oss/package-audit?package=ghost-pkg")).status).toBe(404);
    expect((await pkgApp.request("http://localhost/v1/oss/package-audit?package=ghost-pkg")).status).toBe(404);
    expect(pkgCalls).toBe(1);

    // 6. Drug trial brief route verifies negative caching and safe telemetry
    let briefCalls = 0;
    const briefApp = new Hono<AppBindings>();
    briefApp.get(
      "/v1/bio/drug-trial-brief",
      createDrugTrialBriefHandler({
        cache: primaryCache,
        referenceCache: new BoundedTtlCache(4),
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("/version")) return jsonResponse({ dataTimestamp: "2026-12-01T00:00:00Z" });
          briefCalls += 1;
          return new Response("Not Found", { status: 404 });
        },
      }),
    );
    expect((await briefApp.request("http://localhost/v1/bio/drug-trial-brief?nct=NCT00000002")).status).toBe(404);
    expect((await briefApp.request("http://localhost/v1/bio/drug-trial-brief?nct=NCT00000002")).status).toBe(404);
    expect(briefCalls).toBe(1);

    // 7. Citation DOI 404 negative cache keeps primary cache clean and avoids 24h negative pinning
    let doiCalls = 0;
    const doiFetch: typeof fetch = async () => {
      doiCalls += 1;
      return new Response("Not Found", { status: 404 });
    };
    const doi1 = await fetchCitationByDoi("10.1038/no-such-doi-9999", primaryCache, doiFetch);
    const doi2 = await fetchCitationByDoi("10.1038/no-such-doi-9999", primaryCache, doiFetch);
    expect(doi1.data.work).toBeNull();
    expect(doi2.data.work).toBeNull();
    expect(doi2.cacheHit).toBe(true);
    expect(doiCalls).toBe(2); // Crossref + DataCite once
    expect(primaryCache.get("science:citation:doi:10.1038/no-such-doi-9999").hit).toBe(false);

    // Critical invariant: none of the negative cache entries evicted either entry from the 2-slot primaryCache!
    expect(primaryCache.get("positive:key1")).toEqual({ hit: true, value: { ok: true } });
    expect(primaryCache.get("positive:key2")).toEqual({ hit: true, value: { ok: true } });
    expect(primaryCache.size).toBe(2);
  });
});
