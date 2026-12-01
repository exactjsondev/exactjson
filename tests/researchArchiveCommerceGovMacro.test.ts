import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache } from "../src/lib/cache";
import { createCountryRiskHandler } from "../src/packs/commerce/routes/countryRisk";
import { createRegulatoryPulseHandler } from "../src/packs/commerce/routes/regulatoryPulse";
import { createArchiveProofHandler } from "../src/packs/research/routes/archiveProof";
import type { AppBindings } from "../src/types";

const NOW_MS = Date.UTC(2026, 11, 1, 12, 0, 0);

describe("research & commerce — /v1/web/archive-proof, /v1/gov/regulatory-pulse & /v1/macro/country-risk", () => {
  it("verifies Wayback/CDX history, detects multi-year dormancy gaps, rejects SSRF hosts (400), and fails closed (502)", async () => {
    const app = new Hono<AppBindings>();
    app.get(
      "/v1/web/archive-proof",
      createArchiveProofHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.hostname === "archive.org") {
            return new Response(
              JSON.stringify({
                archived_snapshots: {
                  closest: {
                    available: true,
                    status: "200",
                    timestamp: "20261115100000",
                    url: "http://web.archive.org/web/20261115100000/https://resurrected.org/",
                  },
                },
              }),
              { status: 200 },
            );
          }
          if (url.searchParams.get("limit") === "5") {
            return new Response(
              JSON.stringify([
                ["urlkey", "timestamp", "original", "mimetype", "statuscode", "digest", "length"],
                ["org,resurrected)/", "20180501000000", "https://resurrected.org/", "text/html", "200", "DIGEST_OLD", "1200"],
              ]),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify([
              ["urlkey", "timestamp", "original", "mimetype", "statuscode", "digest", "length"],
              ["org,resurrected)/", "20190101000000", "https://resurrected.org/", "text/html", "200", "DIGEST_OLD", "1200"],
              ["org,resurrected)/", "20261115100000", "https://resurrected.org/", "text/html", "200", "DIGEST_NEW", "8400"],
            ]),
            { status: 200 },
          );
        },
      }),
    );

    const okRes = await app.request(
      "http://localhost/v1/web/archive-proof?url=https://resurrected.org&timestamp=2025-01-01",
    );
    expect(okRes.status).toBe(200);
    const okBody = (await okRes.json()) as {
      archived: boolean;
      continuity_verdict: string;
      flags: string[];
      closest_snapshot: { archive_url: string };
    };
    expect(okBody.archived).toBe(true);
    expect(okBody.continuity_verdict).toBe("DORMANT_GAP_DETECTED");
    expect(okBody.flags).toContain("MULTI_YEAR_CAPTURE_GAP_RESURRECTION_RISK");
    expect(okBody.flags).toContain("CONTENT_DIGEST_CHANGED_SINCE_FIRST_CAPTURE");
    expect(okBody.closest_snapshot.archive_url).toMatch(/^https:\/\/web\.archive\.org\//);

    // Reject private/IP/port URLs with 400
    expect((await app.request("http://localhost/v1/web/archive-proof?url=http://127.0.0.1")).status).toBe(400);
    expect((await app.request("http://localhost/v1/web/archive-proof?url=https://corp.internal")).status).toBe(400);
    expect((await app.request("http://localhost/v1/web/archive-proof?url=stripe.com&timestamp=1990-01-01")).status).toBe(400);

    // 502 on Wayback CDX failure
    const failApp = new Hono<AppBindings>();
    failApp.get(
      "/v1/web/archive-proof",
      createArchiveProofHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => new Response("Bad Gateway", { status: 502 }),
      }),
    );
    expect((await failApp.request("http://localhost/v1/web/archive-proof?url=stripe.com")).status).toBe(502);
  });

  it("tracks Federal Register rulemakings, open comment windows, and agency aliases (200/400/502)", async () => {
    const app = new Hono<AppBindings>();
    app.get(
      "/v1/gov/regulatory-pulse",
      createRegulatoryPulseHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          expect(url.searchParams.getAll("conditions[agencies][]")).toEqual([
            "securities-and-exchange-commission",
          ]);
          return new Response(
            JSON.stringify({
              count: 42,
              results: [
                {
                  document_number: "2026-25900",
                  type: "Proposed Rule",
                  title: "Custody of Digital Asset Securities",
                  abstract: "Proposed amendments to broker-dealer custody standards.",
                  publication_date: "2026-11-20",
                  effective_on: null,
                  comments_close_on: "2027-01-15",
                  significant: true,
                  agencies: [{ name: "Securities and Exchange Commission" }],
                  docket_ids: ["Release No. 34-99999"],
                  cfr_references: [{ title: 17 }],
                  html_url: "https://www.federalregister.gov/d/2026-25900",
                },
              ],
            }),
            { status: 200 },
          );
        },
      }),
    );

    const res = await app.request(
      "http://localhost/v1/gov/regulatory-pulse?agency=sec&query=custody&type=PRORULE",
    );
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      activity_regime: string;
      flags: string[];
      summary: { open_comment_window_count: number; economically_significant_count: number };
      documents: Array<{ comment_window_open: boolean; comment_days_remaining: number }>;
    };
    expect(body.activity_regime).toBe("HIGH_RULEMAKING_VELOCITY");
    expect(body.flags).toEqual(
      expect.arrayContaining([
        "OPEN_PUBLIC_COMMENT_WINDOW",
        "ECONOMICALLY_SIGNIFICANT_ACTION_PRESENT",
      ]),
    );
    expect(body.summary.open_comment_window_count).toBe(1);
    expect(body.documents[0]?.comment_window_open).toBe(true);
    expect(body.documents[0]?.comment_days_remaining).toBe(45);

    // 400 when completely unfiltered or invalid doc type
    expect((await app.request("http://localhost/v1/gov/regulatory-pulse")).status).toBe(400);
    expect(
      (await app.request("http://localhost/v1/gov/regulatory-pulse?query=ai&type=LAW")).status,
    ).toBe(400);

    // 502 on upstream failure
    const errApp = new Hono<AppBindings>();
    errApp.get(
      "/v1/gov/regulatory-pulse",
      createRegulatoryPulseHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => new Response("Service Unavailable", { status: 503 }),
      }),
    );
    expect(
      (await errApp.request("http://localhost/v1/gov/regulatory-pulse?query=stablecoin")).status,
    ).toBe(502);
  });

  it("scores sovereign macro & WGI governance risk across reserve issuers and stressed emerging markets (200/400/404/502)", async () => {
    const app = new Hono<AppBindings>();
    app.get(
      "/v1/macro/country-risk",
      createCountryRiskHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("/country/NLD?format=json")) {
            return new Response(
              JSON.stringify([
                { page: 1 },
                [
                  {
                    id: "NLD",
                    name: "Netherlands",
                    region: { value: "Europe & Central Asia" },
                    incomeLevel: { value: "High income" },
                    lendingType: { value: "Not classified" },
                    capitalCity: "Amsterdam",
                  },
                ],
              ]),
              { status: 200 },
            );
          }
          if (!url.includes("source=3")) {
            return new Response(
              JSON.stringify([
                { page: 1 },
                [
                  { indicator: { id: "NY.GDP.MKTP.KD.ZG" }, date: "2025", value: 1.8 },
                  { indicator: { id: "FP.CPI.TOTL.ZG" }, date: "2025", value: 2.9 },
                  { indicator: { id: "BN.CAB.XOKA.GD.ZS" }, date: "2025", value: 7.5 },
                  { indicator: { id: "FI.RES.TOTL.MO" }, date: "2025", value: 1.1 },
                ],
              ]),
              { status: 200 },
            );
          }
          return new Response(
            JSON.stringify([
              { page: 1 },
              [
                { indicator: { id: "GOV_WGI_RL.SC" }, date: "2025", value: 86.2 },
                { indicator: { id: "GOV_WGI_GE.SC" }, date: "2025", value: 88.0 },
                { indicator: { id: "GOV_WGI_PV.SC" }, date: "2025", value: 75.0 },
                { indicator: { id: "GOV_WGI_CC.SC" }, date: "2025", value: 86.0 },
                { indicator: { id: "GOV_WGI_RQ.SC" }, date: "2025", value: 87.3 },
              ],
            ]),
            { status: 200 },
          );
        },
      }),
    );

    const nlRes = await app.request("http://localhost/v1/macro/country-risk?country=Netherlands");
    expect(nlRes.status).toBe(200);
    const nlBody = (await nlRes.json()) as {
      sovereign_risk_score: number;
      risk_tier: string;
      macro_fundamentals: { external_buffer_adequacy: string };
      governance_wgi_0_100: { composite_score: number };
    };
    expect(nlBody.risk_tier).toBe("LOW");
    expect(nlBody.sovereign_risk_score).toBeLessThan(15);
    // Eurozone reserve currency issuer is not penalized for <3m FX import cover
    expect(nlBody.macro_fundamentals.external_buffer_adequacy).toBe("RESERVE_CURRENCY_ISSUER");
    expect(nlBody.governance_wgi_0_100.composite_score).toBe(84.5);

    // 400 unknown country
    expect((await app.request("http://localhost/v1/macro/country-risk?country=Atlantis")).status).toBe(400);

    // 404 territory missing from World Bank tables
    const missingWbApp = new Hono<AppBindings>();
    missingWbApp.get(
      "/v1/macro/country-risk",
      createCountryRiskHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () =>
          new Response(JSON.stringify([{ message: [{ id: "120", value: "Invalid value" }] }]), {
            status: 200,
          }),
      }),
    );
    expect((await missingWbApp.request("http://localhost/v1/macro/country-risk?country=AI")).status).toBe(404);

    // 502 fail-closed on World Bank outage
    const errWbApp = new Hono<AppBindings>();
    errWbApp.get(
      "/v1/macro/country-risk",
      createCountryRiskHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => new Response("Internal Error", { status: 500 }),
      }),
    );
    expect((await errWbApp.request("http://localhost/v1/macro/country-risk?country=NL")).status).toBe(502);
  });
});
