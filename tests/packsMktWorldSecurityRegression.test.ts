import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache, isolateCache, referenceCache } from "../src/lib/cache";
import { UpstreamError } from "../src/lib/http";
import { indexMetaAndAssetCtxs, parseL2Book } from "../src/packs/markets/providers/hyperliquid";
import { createExecutionQuoteCheckHandler } from "../src/packs/markets/routes/executionQuoteCheck";
import { createMacroLiquidityHandler } from "../src/packs/markets/routes/macroLiquidity";
import { createPerpsScreenerHandler } from "../src/packs/markets/routes/perpsScreener";
import { createPerpsSnapshotHandler } from "../src/packs/markets/routes/perpsSnapshot";
import { computePerpsSnapshot } from "../src/packs/markets/services/perpMetrics";
import {
  clearAviationNegativeCache,
  fetchActiveSigmets,
  fetchAirportMetar,
  fetchAirportTaf,
} from "../src/packs/world/providers/aviation";
import { parseGdacsRssXml } from "../src/packs/world/providers/gdacs";
import {
  clearGeoHazardsNegativeCache,
  fetchCensusGeocode,
  fetchNasaEonetOpenEvents,
  fetchUsgsQuakes,
} from "../src/packs/world/providers/geoHazards";
import {
  fetchGridCarbonData,
  parseEnergyChartsSignalPayload,
} from "../src/packs/world/providers/gridCarbon";
import { fetchMetNorwayForecast } from "../src/packs/world/providers/metNorway";
import { fetchNasaPowerClimatology } from "../src/packs/world/providers/nasaPower";
import {
  clearPortConditionsNegativeCache,
  fetchMetMarineConditions,
  parseNdbcRealtimeText,
} from "../src/packs/world/providers/portConditions";
import { fetchSwpcSpaceWeather } from "../src/packs/world/providers/spaceWeather";
import { fetchFcdoTravelAdvice } from "../src/packs/world/providers/travelFeeds";
import { createAirportDelaysHandler } from "../src/packs/world/routes/airportDelays";
import { createDestinationBriefHandler } from "../src/packs/world/routes/destinationBrief";
import { createGridCarbonHandler } from "../src/packs/world/routes/gridCarbon";
import { createHazardBriefHandler } from "../src/packs/world/routes/hazardBrief";
import { createPortConditionsHandler } from "../src/packs/world/routes/portConditions";
import { createSiteWindowHandler } from "../src/packs/world/routes/siteWindow";
import { computeGridCarbon } from "../src/packs/world/services/gridCarbon";
import { computeHazardBrief } from "../src/packs/world/services/hazardBrief";
import { computeWeatherGnss } from "../src/packs/world/services/weatherGnss";
import type { AppBindings, HyperliquidAssetEntry, HyperliquidL2Book } from "../src/types";

const NOW_MS = Date.UTC(2026, 11, 1, 18, 0, 0);

describe("Markets & World packs defensive security and data-integrity regressions", () => {
  it("follows GOV.UK FCDO redirects carrying empty details objects and fails closed 502 on gone, placeholder, and malformed advisory schemas", async () => {
    // 1. Real GOV.UK redirect payload includes empty details: {}
    const redirectFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.pathname.endsWith("/bahamas")) {
        return new Response(
          JSON.stringify({
            schema_name: "redirect",
            details: {},
            redirects: [{ destination: "/foreign-travel-advice/the-bahamas" }],
          }),
          { status: 200 },
        );
      }
      if (url.pathname.endsWith("/the-bahamas")) {
        return new Response(
          JSON.stringify({
            schema_name: "travel_advice",
            public_updated_at: "2026-11-30T10:00:00Z",
            details: {
              alert_status: ["avoid_all_travel_to_whole_country"],
              parts: [{ slug: "warnings-and-insurance", body: "<p>Do not travel.</p>" }],
            },
          }),
          { status: 200 },
        );
      }
      return new Response("not found", { status: 404 });
    };

    const resolved = await fetchFcdoTravelAdvice(
      "bahamas",
      new BoundedTtlCache(16),
      redirectFetch,
    );
    expect(resolved.status).toBe("ok");
    if (resolved.status === "ok") {
      expect(resolved.data.slug).toBe("the-bahamas");
      expect(resolved.data.alertStatus).toEqual(["avoid_all_travel_to_whole_country"]);
    }

    // 2. Non-advisory or malformed schemas must throw FCDO_BAD_SCHEMA (never settle as STANDARD_PRECAUTIONS)
    const badPayloads: unknown[] = [
      { schema_name: "gone", details: {} },
      { schema_name: "placeholder", details: {} },
      {
        schema_name: "redirect",
        details: {},
        redirects: [{ destination: "https://attacker.example/foreign-travel-advice/japan" }],
      },
      {
        schema_name: "redirect",
        details: {},
        redirects: [{ destination: "/foreign-travel-advice/japan" }],
      },
      { schema_name: "travel_advice", details: [] },
      { schema_name: "travel_advice", details: {} },
      { schema_name: "travel_advice", details: { alert_status: [], parts: [] } },
      { schema_name: "travel_advice", details: { alert_status: [123], parts: [] } },
      { schema_name: "travel_advice", details: { alert_status: "none", parts: [{ slug: "summary", body: "ok" }] } },
    ];

    for (const payload of badPayloads) {
      const cache = new BoundedTtlCache(16);
      await expect(
        fetchFcdoTravelAdvice(
          "japan",
          cache,
          async () => new Response(JSON.stringify(payload), { status: 200 }),
        ),
      ).rejects.toMatchObject({ code: "FCDO_BAD_SCHEMA" });
      expect(cache.size).toBe(0);
    }

    // 3. End-to-end destination-brief route returns 502 (not 200 STANDARD_PRECAUTIONS) on gone stub
    const app = new Hono<AppBindings>();
    app.get(
      "/v1/travel/destination-brief",
      createDestinationBriefHandler({
        cache: new BoundedTtlCache(16),
        referenceCache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.hostname === "www.gov.uk") {
            return new Response(JSON.stringify({ schema_name: "gone", details: {} }), {
              status: 200,
            });
          }
          return new Response("<rss><channel></channel></rss>", { status: 200 });
        },
      }),
    );
    const res = await app.request("http://localhost/v1/travel/destination-brief?country=JP");
    expect(res.status).toBe(502);
    expect(((await res.json()) as { upstream_error: string }).upstream_error).toBe(
      "FCDO_BAD_SCHEMA",
    );
  });

  it("caches negative inland, missing METAR/TAF, and Census not_found results in dedicated bounded caches without evicting positive entries", async () => {
    clearPortConditionsNegativeCache();
    clearAviationNegativeCache();
    clearGeoHazardsNegativeCache();

    // 1. Maritime inland_not_marine negative cache quantized to 0.1 deg, separate from positive cache, and never poisons static ports
    let marineFetches = 0;
    const positivePortCache = new BoundedTtlCache(8);
    const negativePortCache = new BoundedTtlCache(16);
    const portApp = new Hono<AppBindings>();
    portApp.get(
      "/v1/maritime/port-conditions",
      createPortConditionsHandler({
        cache: positivePortCache,
        negativeCache: negativePortCache,
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          marineFetches += 1;
          const url = String(input);
          if (url.includes("oceanforecast")) {
            if (url.includes("lat=51.99&lon=4.05")) {
              return new Response(
                JSON.stringify({
                  properties: {
                    timeseries: [
                      {
                        time: "2026-12-01T18:00:00Z",
                        data: { instant: { details: { sea_surface_wave_height: 1.1 } } },
                      },
                    ],
                  },
                }),
                { status: 200 },
              );
            }
            if (url.includes("lat=52.02&lon=4.12")) {
              return new Response(JSON.stringify({ properties: { timeseries: [] } }), {
                status: 200,
              });
            }
            return new Response("Outside domain", { status: 422 });
          }
          if (url.includes("locationforecast")) {
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T18:00:00Z",
                      data: { instant: { details: { wind_speed: 6.0 } } },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("ww3_global.json")) {
            return new Response(
              JSON.stringify({
                table: { rows: [["2026-12-01T18:00:00Z", 0, 25, 0, null, null, null]] },
              }),
              { status: 200 },
            );
          }
          return new Response("Not Found", { status: 404 });
        },
      }),
    );

    const inland1 = await portApp.request(
      "http://localhost/v1/maritime/port-conditions?lat=25.01&lon=0.02",
    );
    expect(inland1.status).toBe(404);
    const fetchesAfterFirstInland = marineFetches;
    expect(fetchesAfterFirstInland).toBeGreaterThan(0);
    expect(positivePortCache.size).toBe(0);
    expect(negativePortCache.size).toBe(1);

    // Jittered coordinate in the same 0.1 deg cell (25.0, 0.0) hits negative cache with 0 upstream fetches
    const inland2 = await portApp.request(
      "http://localhost/v1/maritime/port-conditions?lat=25.04&lon=-0.03",
    );
    expect(inland2.status).toBe(404);
    expect(marineFetches).toBe(fetchesAfterFirstInland);

    // Inland probe adjacent to Rotterdam (52.02, 4.12 -> rounds to 52.0, 4.1) cannot poison static ?port=NLRTM (51.99, 4.05 -> also 52.0, 4.1)
    const nearPortInland = await portApp.request(
      "http://localhost/v1/maritime/port-conditions?lat=52.02&lon=4.12",
    );
    expect(nearPortInland.status).toBe(404);
    const rotterdamRes = await portApp.request(
      "http://localhost/v1/maritime/port-conditions?port=NLRTM",
    );
    expect(rotterdamRes.status).toBe(200);

    // 2. Aviation missing METAR/TAF negative cache
    let awcCalls = 0;
    const posAviationCache = new BoundedTtlCache(8);
    const negAviationCache = new BoundedTtlCache(16);
    const awcFetch: typeof fetch = async () => {
      awcCalls += 1;
      return new Response("[]", { status: 200 });
    };
    const m1 = await fetchAirportMetar("KZZZ", posAviationCache, awcFetch, undefined, negAviationCache);
    const t1 = await fetchAirportTaf("KZZZ", posAviationCache, awcFetch, undefined, negAviationCache);
    expect(m1).toEqual({ metar: null, cacheHit: false });
    expect(t1).toEqual({ taf: null, rawTaf: null, cacheHit: false });
    expect(awcCalls).toBe(2);
    expect(posAviationCache.size).toBe(0);
    expect(negAviationCache.size).toBe(2);

    const m2 = await fetchAirportMetar("KZZZ", posAviationCache, awcFetch, undefined, negAviationCache);
    const t2 = await fetchAirportTaf("KZZZ", posAviationCache, awcFetch, undefined, negAviationCache);
    expect(m2).toEqual({ metar: null, cacheHit: true });
    expect(t2).toEqual({ taf: null, rawTaf: null, cacheHit: true });
    expect(awcCalls).toBe(2);

    // 3. US Census not_found negative cache
    let censusCalls = 0;
    const posCensusCache = new BoundedTtlCache(8);
    const negCensusCache = new BoundedTtlCache(16);
    const censusFetch: typeof fetch = async () => {
      censusCalls += 1;
      return new Response(JSON.stringify({ result: { addressMatches: [] } }), { status: 200 });
    };
    const c1 = await fetchCensusGeocode(
      "9999 Nowhere Lane, TX",
      posCensusCache,
      censusFetch,
      undefined,
      negCensusCache,
    );
    expect(c1).toEqual({ status: "not_found", cacheHit: false });
    expect(censusCalls).toBe(1);
    expect(posCensusCache.size).toBe(0);
    expect(negCensusCache.size).toBe(1);

    const c2 = await fetchCensusGeocode(
      "  9999   NOWHERE lane, tx ",
      posCensusCache,
      censusFetch,
      undefined,
      negCensusCache,
    );
    expect(c2).toEqual({ status: "not_found", cacheHit: true });
    expect(censusCalls).toBe(1);
  });

  it("fails closed 502 on Hyperliquid empty or schema-drifted metaAndAssetCtxs and l2Book payloads", async () => {
    expect(() => indexMetaAndAssetCtxs([{ universe: [] }, []])).toThrow(UpstreamError);
    expect(() => indexMetaAndAssetCtxs([{ universe: [] }, []])).toThrow(/zero valid active markets/);

    expect(() =>
      indexMetaAndAssetCtxs([{ universe: [{ name: "BTC" }] }, []]),
    ).toThrow(/empty asset contexts/);

    expect(() =>
      indexMetaAndAssetCtxs([
        { universe: [{ name: "OLD", isDelisted: true }] },
        [{ markPx: "100" }],
      ]),
    ).toThrow(UpstreamError);

    expect(() =>
      parseL2Book("BTC", { coin: "BTC", time: 1000, levels: [[], []] }),
    ).toThrow(/zero valid orderbook levels/);

    expect(() =>
      parseL2Book("BTC", {
        coin: "BTC",
        time: 1000,
        levels: [[{ price: "95000", size: "1" }], [{ price: "95010", size: "1" }]],
      }),
    ).toThrow(/zero valid orderbook levels/);

    // Screener returns 502 HYPERLIQUID_EMPTY_META instead of 200 with 0 markets
    const screenerApp = new Hono<AppBindings>();
    screenerApp.get(
      "/v1/perps/screener",
      createPerpsScreenerHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => new Response(JSON.stringify([{ universe: [] }, []]), { status: 200 }),
      }),
    );
    const scrRes = await screenerApp.request("http://localhost/v1/perps/screener");
    expect(scrRes.status).toBe(502);
    expect(((await scrRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "HYPERLIQUID_EMPTY_META",
    );

    // Snapshot and quote-check return 502 HYPERLIQUID_EMPTY_BOOK on empty l2Book (not 200 ILLIQUID)
    const emptyBookFetch: typeof fetch = async (_input, init) => {
      const body = JSON.parse(String(init?.body ?? "{}")) as { type?: string };
      if (body.type === "metaAndAssetCtxs") {
        return new Response(
          JSON.stringify([
            { universe: [{ name: "BTC", maxLeverage: 50, szDecimals: 5 }] },
            [{ markPx: "95000", oraclePx: "95000", funding: "0.00001", openInterest: "1000" }],
          ]),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ coin: "BTC", time: 1000, levels: [[], []] }), {
        status: 200,
      });
    };

    const snapApp = new Hono<AppBindings>();
    snapApp.get(
      "/v1/perps/snapshot",
      createPerpsSnapshotHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: emptyBookFetch,
        sleepImpl: async () => {},
      }),
    );
    const snapRes = await snapApp.request("http://localhost/v1/perps/snapshot?coin=BTC");
    expect(snapRes.status).toBe(502);
    expect(((await snapRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "HYPERLIQUID_EMPTY_BOOK",
    );

    const quoteApp = new Hono<AppBindings>();
    quoteApp.get(
      "/v1/execution/quote-check",
      createExecutionQuoteCheckHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: emptyBookFetch,
      }),
    );
    const quoteRes = await quoteApp.request("http://localhost/v1/execution/quote-check?coin=BTC");
    expect(quoteRes.status).toBe(502);
    expect(((await quoteRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "HYPERLIQUID_EMPTY_BOOK",
    );
  });

  it("floors US airport delay score at 20 on transient FAA fallback, fails closed 502 on FAA_NAS_BAD_XML, and distinguishes unmapped non-K US ICAOs", async () => {
    const buildAviationApp = (faaResponder: () => Response) => {
      const app = new Hono<AppBindings>();
      const cache = new BoundedTtlCache(32);
      app.get(
        "/v1/aviation/airport-delays",
        createAirportDelaysHandler({
          cache,
          referenceCache: cache,
          nowMs: () => NOW_MS,
          fetchImpl: async (input) => {
            const url = new URL(String(input));
            if (url.hostname === "nasstatus.faa.gov") {
              return faaResponder();
            }
            if (url.pathname === "/api/data/metar") {
              const ids = url.searchParams.get("ids") ?? "KJFK";
              return new Response(
                JSON.stringify([
                  {
                    icaoId: ids,
                    reportTime: "2026-12-01T17:50:00Z",
                    temp: 15,
                    dewp: 8,
                    wdir: 180,
                    wspd: 6,
                    visib: "10+",
                    altim: 1015,
                    clouds: [{ cover: "FEW", base: 6000 }],
                    fltCat: "VFR",
                  },
                ]),
                { status: 200 },
              );
            }
            if (url.pathname === "/api/data/taf") {
              return new Response("[]", { status: 200 });
            }
            return new Response("[]", { status: 200 });
          },
        }),
      );
      return app;
    };

    // 1. Transient FAA 504 on clear VFR US airport floors delay_risk_score to 20 (MODERATE)
    const fallbackApp = buildAviationApp(() => new Response("timeout", { status: 504 }));
    const fallbackRes = await fallbackApp.request(
      "http://localhost/v1/aviation/airport-delays?airport=JFK",
    );
    expect(fallbackRes.status).toBe(200);
    const fallbackBody = (await fallbackRes.json()) as {
      delay_risk_score: number;
      delay_risk_tier: string;
      flags: string[];
      faa_nas: { source_status: string; ground_stop: boolean | null };
    };
    expect(fallbackBody.delay_risk_score).toBe(20);
    expect(fallbackBody.delay_risk_tier).toBe("MODERATE");
    expect(fallbackBody.flags).toContain("FAA_NAS_FALLBACK_METAR_ONLY");
    expect(fallbackBody.faa_nas.source_status).toBe("fallback_metar_only");
    expect(fallbackBody.faa_nas.ground_stop).toBeNull();

    // 2. Malformed FAA NAS XML schema fails closed 502 (FAA_NAS_BAD_XML)
    const badXmlApp = buildAviationApp(() => new Response("<html>Maintenance</html>", { status: 200 }));
    const badXmlRes = await badXmlApp.request(
      "http://localhost/v1/aviation/airport-delays?airport=JFK",
    );
    expect(badXmlRes.status).toBe(502);
    expect(((await badXmlRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "FAA_NAS_BAD_XML",
    );

    // 3. Unlisted non-K US ICAO (PAEN in Alaska) reports not_applicable_unmapped_us_icao instead of fallback_metar_only
    const unmappedRes = await badXmlApp.request(
      "http://localhost/v1/aviation/airport-delays?airport=PAEN",
    );
    expect(unmappedRes.status).toBe(200);
    const unmappedBody = (await unmappedRes.json()) as {
      delay_risk_score: number;
      delay_risk_tier: string;
      flags: string[];
      faa_nas: { source_status: string; ground_stop: boolean | null; airport_closed: boolean | null };
    };
    expect(unmappedBody.faa_nas.source_status).toBe("not_applicable_unmapped_us_icao");
    expect(unmappedBody.faa_nas.ground_stop).toBeNull();
    expect(unmappedBody.faa_nas.airport_closed).toBeNull();
    expect(unmappedBody.flags).not.toContain("FAA_NAS_FALLBACK_METAR_ONLY");
    expect(unmappedBody.delay_risk_score).toBe(0);
    expect(unmappedBody.delay_risk_tier).toBe("NORMAL");
  });

  it("rejects negative and physically impossible NDBC buoy and MET Norway marine values and slices oversized NDBC bodies", async () => {
    // 1. Faulty negative / out-of-range NDBC sentinels become null (waterTempC still allows cold negative seawater)
    const badBuoyText = [
      "#YY MM DD hh mm WDIR WSPD GST WVHT DPD APD MWD PRES ATMP WTMP DEWP VIS PTDY TIDE",
      "2026 12 01 17 50 180 -99.0 250.0 -5.0 99.0 5.0 180 0.0 10.0 -1.5 5.0 MM MM MM",
    ].join("\n");
    const parsedBad = parseNdbcRealtimeText("44065", badBuoyText);
    expect(parsedBad).toEqual({
      buoyId: "44065",
      observedAtUtc: "2026-12-01T17:50:00Z",
      waveHeightM: null,
      dominantWavePeriodSec: null,
      windSpeedMs: null,
      windGustMs: null,
      pressureHpa: null,
      waterTempC: -1.5,
    });

    // Oversized NDBC payload (> 500 KB) parses rapidly via 8192-byte pre-slice
    const fillerLine =
      "2026 12 01 17 40 180  5.0  7.0  1.2  8.0  5.0 180 1015.0  12.0  11.0  8.0 MM MM MM\n";
    const hugeBody = `${"2026 12 01 17 50 180 12.0 15.0 2.1 9.0 5.0 180 1014.0 12.0 11.0 8.0 MM MM MM\n"}${fillerLine.repeat(8000)}`;
    const start = performance.now();
    const hugeParsed = parseNdbcRealtimeText("44065", hugeBody);
    expect(performance.now() - start).toBeLessThan(100);
    expect(hugeParsed?.waveHeightM).toBe(2.1);

    // 2. Faulty negative NDBC buoy cannot override a live storm forecast; faulty MET Norway values trigger MISSING_* penalties
    const stormApp = new Hono<AppBindings>();
    stormApp.get(
      "/v1/maritime/port-conditions",
      createPortConditionsHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("oceanforecast")) {
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T18:00:00Z",
                      data: { instant: { details: { sea_surface_wave_height: 4.8 } } },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("locationforecast")) {
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T18:00:00Z",
                      data: {
                        instant: { details: { wind_speed: 20.0, wind_speed_of_gust: 26.0 } },
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("ndbc.noaa.gov")) {
            return new Response(badBuoyText, { status: 200 });
          }
          return new Response("Not Found", { status: 404 });
        },
      }),
    );

    const nyRes = await stormApp.request("http://localhost/v1/maritime/port-conditions?port=USNYC");
    expect(nyRes.status).toBe(200);
    const nyBody = (await nyRes.json()) as {
      sea_and_wind_condition: string;
      sea_state: { significant_wave_height_m: number };
    };
    expect(nyBody.sea_and_wind_condition).toBe("HIGH_SEAS_OR_GALE");
    expect(nyBody.sea_state.significant_wave_height_m).toBe(4.8);

    // Negative MET Norway ocean/wind sensors sanitize to null and trigger fail-safe penalties (not CALM)
    const badMetApp = new Hono<AppBindings>();
    badMetApp.get(
      "/v1/maritime/port-conditions",
      createPortConditionsHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("oceanforecast")) {
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T18:00:00Z",
                      data: { instant: { details: { sea_surface_wave_height: -99 } } },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("locationforecast")) {
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T18:00:00Z",
                      data: { instant: { details: { wind_speed: -12, wind_speed_of_gust: 250 } } },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          return new Response("Not Found", { status: 404 });
        },
      }),
    );
    const badMetRes = await badMetApp.request(
      "http://localhost/v1/maritime/port-conditions?port=NLRTM",
    );
    expect(badMetRes.status).toBe(200);
    const badMetBody = (await badMetRes.json()) as {
      port_risk_score: number;
      risk_tier: string;
      flags: string[];
      sea_state: { significant_wave_height_m: number | null };
      wind_and_visibility: { wind_speed_kt: number | null };
    };
    expect(badMetBody.sea_state.significant_wave_height_m).toBeNull();
    expect(badMetBody.wind_and_visibility.wind_speed_kt).toBeNull();
    expect(badMetBody.port_risk_score).toBeGreaterThanOrEqual(25);
    expect(badMetBody.flags).toContain("MISSING_WAVE_HEIGHT_TELEMETRY");
    expect(badMetBody.flags).toContain("MISSING_WIND_TELEMETRY");
  });

  it("fails closed 502 (MET_NORWAY_STALE) on elapsed or unparseable MET Norway timeseries across hazard-brief, site-window, and port-conditions", async () => {
    const staleMetPayload = {
      type: "Feature",
      properties: {
        timeseries: [
          {
            time: "2026-11-29T10:00:00Z",
            data: {
              instant: { details: { air_temperature: 10, wind_speed: 3.0, cloud_area_fraction: 10 } },
              next_1_hours: { details: { precipitation_amount: 0 } },
            },
          },
        ],
      },
    };

    // 1. Direct provider & service checks
    await expect(
      fetchMetNorwayForecast(
        52.37,
        4.9,
        new BoundedTtlCache(8),
        async () => new Response(JSON.stringify(staleMetPayload), { status: 200 }),
        undefined,
        NOW_MS,
      ),
    ).rejects.toMatchObject({ code: "MET_NORWAY_STALE" });

    expect(() =>
      computeHazardBrief(
        { inputMode: "coords", label: "52.37,4.9", lat: 52.37, lon: 4.9, radiusKm: 100, zip: null },
        [],
        { countM25Plus: 0, countM45Plus: 0, maxMagnitude: null, strongest: null },
        [],
        [
          {
            timeUtc: "2026-11-29T10:00:00Z",
            timeMs: Date.UTC(2026, 10, 29, 10, 0, 0),
            stepHours: 1,
            tempC: 10,
            windSpeedMs: 3,
            windGustMs: null,
            cloudPct: 10,
            precipMm: 0,
          },
        ],
        null,
        NOW_MS,
      ),
    ).toThrow(UpstreamError);

    // 2. hazard-brief route returns 502 MET_NORWAY_STALE
    const hazardApp = new Hono<AppBindings>();
    hazardApp.get(
      "/v1/geo/hazard-brief",
      createHazardBriefHandler({
        cache: new BoundedTtlCache(16),
        referenceCache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.hostname === "www.gdacs.org") {
            return new Response("<rss><channel></channel></rss>", { status: 200 });
          }
          if (url.hostname === "earthquake.usgs.gov") {
            return new Response(JSON.stringify({ features: [] }), { status: 200 });
          }
          if (url.hostname === "eonet.gsfc.nasa.gov") {
            return new Response(JSON.stringify({ events: [] }), { status: 200 });
          }
          if (url.hostname === "api.met.no") {
            return new Response(JSON.stringify(staleMetPayload), { status: 200 });
          }
          return new Response("err", { status: 500 });
        },
      }),
    );
    const hzRes = await hazardApp.request(
      "http://localhost/v1/geo/hazard-brief?lat=52.37&lon=4.90",
    );
    expect(hzRes.status).toBe(502);
    expect(((await hzRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "MET_NORWAY_STALE",
    );

    // 3. site-window route returns 502 MET_NORWAY_STALE
    const solarApp = new Hono<AppBindings>();
    solarApp.get(
      "/v1/solar/site-window",
      createSiteWindowHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = new URL(String(input));
          if (url.hostname === "power.larc.nasa.gov") {
            return new Response(
              JSON.stringify({
                properties: {
                  parameter: {
                    ALLSKY_SFC_SW_DWN: {
                      JAN: 1, FEB: 2, MAR: 3, APR: 4, MAY: 5, JUN: 6,
                      JUL: 6, AUG: 5, SEP: 4, OCT: 3, NOV: 2, DEC: 1, ANN: 3.5,
                    },
                  },
                },
              }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify(staleMetPayload), { status: 200 });
        },
      }),
    );
    const solarRes = await solarApp.request(
      "http://localhost/v1/solar/site-window?lat=52.37&lon=4.90",
    );
    expect(solarRes.status).toBe(502);
    expect(((await solarRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "MET_NORWAY_STALE",
    );

    // 4. port-conditions returns 502 MET_NORWAY_STALE on stale (>6h) or invalid timestamps
    for (const badTime of ["2026-11-30T00:00:00Z", "not-a-timestamp"]) {
      await expect(
        fetchMetMarineConditions(51.99, 4.05, NOW_MS, new BoundedTtlCache(8), async () =>
          new Response(
            JSON.stringify({
              properties: {
                timeseries: [
                  {
                    time: badTime,
                    data: {
                      instant: { details: { sea_surface_wave_height: 1.0, wind_speed: 5.0 } },
                    },
                  },
                ],
              },
            }),
            { status: 200 },
          ),
        ),
      ).rejects.toMatchObject({ code: "MET_NORWAY_STALE" });
    }
  });

  it("fails closed on silent empty-parse schema drift across GDACS, NASA EONET, NOAA SIGMET, and NOAA SWPC alerts", async () => {
    // 1. GDACS: matches <item ...> with attributes; throws GDACS_BAD_SCHEMA when items exist but 0 parse; caps >1000 items
    const attrItemXml = `<rss><channel>
      <item id="evt-1" rdf:about="https://www.gdacs.org/1">
        <title><![CDATA[Orange earthquake &amp; aftershocks]]></title>
        <gdacs:iscurrent>true</gdacs:iscurrent>
        <gdacs:eventtype>EQ</gdacs:eventtype>
        <gdacs:alertlevel>Orange</gdacs:alertlevel>
        <gdacs:iso3>JPN</gdacs:iso3>
        <geo:lat>35.6</geo:lat><geo:long>139.7</geo:long>
      </item>
    </channel></rss>`;
    const parsedAttr = parseGdacsRssXml(attrItemXml);
    expect(parsedAttr.length).toBe(1);
    expect(parsedAttr[0]?.title).toBe("Orange earthquake & aftershocks");

    const driftedGdacsXml = `<rss><channel>
      <item><headline>Drifted schema</headline><kind>EQ</kind></item>
    </channel></rss>`;
    expect(() => parseGdacsRssXml(driftedGdacsXml)).toThrow(UpstreamError);
    try {
      parseGdacsRssXml(driftedGdacsXml);
    } catch (err) {
      expect((err as UpstreamError).code).toBe("GDACS_BAD_SCHEMA");
    }

    // All-expired items (iscurrent=false) return [] without false error
    const expiredOnlyGdacs = `<rss><channel>
      <item><title>Old Flood</title><gdacs:iscurrent>false</gdacs:iscurrent><gdacs:eventtype>FL</gdacs:eventtype></item>
    </channel></rss>`;
    expect(parseGdacsRssXml(expiredOnlyGdacs)).toEqual([]);

    // 1200 non-current items followed by 1 valid item stops at 1000 iteration cap
    const expiredItem =
      "<item><title>Old</title><gdacs:iscurrent>false</gdacs:iscurrent><gdacs:eventtype>FL</gdacs:eventtype></item>";
    const validItem =
      "<item><title>Past Cap</title><gdacs:iscurrent>true</gdacs:iscurrent><gdacs:eventtype>EQ</gdacs:eventtype></item>";
    const cappedXml = `<rss><channel>${expiredItem.repeat(1005)}${validItem}</channel></rss>`;
    expect(parseGdacsRssXml(cappedXml)).toEqual([]);

    // 2. NASA EONET: non-empty events with 0 parsed throws EONET_BAD_SCHEMA
    await expect(
      fetchNasaEonetOpenEvents(
        new BoundedTtlCache(8),
        async () =>
          new Response(
            JSON.stringify({
              events: [{ id: "E1", geometry: [{ type: "MultiPolygon", coordinates: [] }] }],
            }),
            { status: 200 },
          ),
      ),
    ).rejects.toMatchObject({ code: "EONET_BAD_SCHEMA" });

    // 3. NOAA AWC SIGMET: non-empty array with 0 parsed throws AWC_SIGMET_BAD_SCHEMA
    await expect(
      fetchActiveSigmets(
        new BoundedTtlCache(8),
        async () =>
          new Response(JSON.stringify([{ firId: "KZNY", geometry_moved: [] }]), { status: 200 }),
      ),
    ).rejects.toMatchObject({ code: "AWC_SIGMET_BAD_SCHEMA" });

    // 4. NOAA SWPC: non-array alerts.json and schema-drifted alert records throw SWPC_BAD_SCHEMA; >48h valid alerts stay []
    const makeSwpcFetch = (alertsPayload: unknown): typeof fetch => async (input) => {
      const url = String(input);
      if (url.includes("noaa-scales.json")) {
        return new Response(
          JSON.stringify({ "0": { R: { Scale: "0" }, S: { Scale: "0" }, G: { Scale: "0" } } }),
          { status: 200 },
        );
      }
      if (url.includes("noaa-planetary-k-index-forecast.json")) {
        return new Response(
          JSON.stringify([{ time_tag: "2026-12-01 15:00:00", kp: 2.0, observed: "observed" }]),
          { status: 200 },
        );
      }
      if (url.includes("alerts.json")) {
        return new Response(JSON.stringify(alertsPayload), { status: 200 });
      }
      if (url.includes("solar-wind-speed.json")) {
        return new Response(JSON.stringify([{ proton_speed: 350 }]), { status: 200 });
      }
      return new Response(JSON.stringify([{ bt: 5, bz_gsm: 1 }]), { status: 200 });
    };

    await expect(
      fetchSwpcSpaceWeather(NOW_MS, new BoundedTtlCache(8), makeSwpcFetch({ error: "bad" })),
    ).rejects.toMatchObject({ code: "SWPC_BAD_SCHEMA" });

    await expect(
      fetchSwpcSpaceWeather(
        NOW_MS,
        new BoundedTtlCache(8),
        makeSwpcFetch([{ unexpected_key: "drifted" }]),
      ),
    ).rejects.toMatchObject({ code: "SWPC_BAD_SCHEMA" });

    const oldAlertsOk = await fetchSwpcSpaceWeather(
      NOW_MS,
      new BoundedTtlCache(8),
      makeSwpcFetch([
        {
          product_id: "K04W",
          issue_datetime: "2026-11-20 10:00:00.000",
          message: "WARNING: Old geomagnetic event",
        },
      ]),
    );
    expect(oldAlertsOk.data.recentAlerts).toEqual([]);
  });

  it("hardens gridCarbon caching (referenceCache), unix_seconds bounds, O(N) contiguous windowing, and geo cache cardinality", async () => {
    // 1. Default fetchGridCarbonData and gridCarbonHandler use referenceCache (not isolateCache)
    isolateCache.clear();
    referenceCache.clear();
    const baseSec = Math.floor(NOW_MS / 1000);
    const gridFetch: typeof fetch = async () =>
      new Response(
        JSON.stringify({
          unix_seconds: [baseSec, baseSec + 900, baseSec + 1800, baseSec + 2700],
          share: [50, 55, 60, 65],
          signal: [1, 1, 2, 2],
        }),
        { status: 200 },
      );

    await fetchGridCarbonData("DE", NOW_MS, undefined, gridFetch);
    expect(referenceCache.get("energy:gridcarbon:v4:DE").hit).toBe(true);
    expect(isolateCache.get("energy:gridcarbon:v4:DE").hit).toBe(false);

    referenceCache.clear();
    const gridApp = new Hono<AppBindings>();
    gridApp.get("/v1/energy/grid-carbon", createGridCarbonHandler({ fetchImpl: gridFetch, nowMs: () => NOW_MS }));
    expect((await gridApp.request("http://localhost/v1/energy/grid-carbon?region=NL&duration_hours=1")).status).toBe(200);
    expect(referenceCache.get("energy:gridcarbon:v4:NL").hit).toBe(true);
    expect(isolateCache.get("energy:gridcarbon:v4:NL").hit).toBe(false);
    referenceCache.clear();
    isolateCache.clear();

    // 2. Out-of-bounds unix_seconds fail closed instead of poisoning cache with Date RangeError
    expect(() =>
      parseEnergyChartsSignalPayload(
        { unix_seconds: [1e20, -500, 5_000_000_000], share: [50, 60, 70] },
        NOW_MS,
      ),
    ).toThrow(UpstreamError);

    // 3. Non-contiguous gap never gets stitched into a fake multi-hour window
    const gappedUpstream = parseEnergyChartsSignalPayload(
      {
        unix_seconds: [
          baseSec,
          baseSec + 900,
          baseSec + 7200, // 90-minute gap after 2 slots
          baseSec + 8100,
        ],
        share: [40, 42, 85, 87],
        signal: [1, 1, 2, 2],
      },
      NOW_MS,
    );
    const gappedResult = computeGridCarbon(
      { supported: true, regionCode: "DE", regionName: "Germany", durationHours: 1 },
      gappedUpstream,
      NOW_MS,
    );
    expect(gappedResult.flags).toContain("TRUNCATED_FORECAST_HORIZON");
    expect(gappedResult.optimal_window.evaluated_duration_hours).toBe(0.5);
    expect(gappedResult.optimal_window.expected_avg_renewable_share_pct).toBe(86);
    expect(
      (Date.parse(gappedResult.optimal_window.end_at) - Date.parse(gappedResult.optimal_window.start_at)) /
        3_600_000,
    ).toBe(0.5);

    // 4. Geo coordinate cache cardinality: 2-decimal MET Norway + WW3 0.5 deg sub-cache + USGS radius buckets + -0 normalization
    const seenUrls: string[] = [];
    const metCache = new BoundedTtlCache(16);
    const metFetch: typeof fetch = async (input) => {
      seenUrls.push(String(input));
      return new Response(
        JSON.stringify({
          properties: {
            timeseries: [
              {
                time: "2026-12-01T18:00:00Z",
                data: {
                  instant: { details: { air_temperature: 10, wind_speed: 4 } },
                  next_1_hours: { details: { precipitation_amount: 0 } },
                },
              },
            ],
          },
        }),
        { status: 200 },
      );
    };
    await fetchMetNorwayForecast(-0.00001, -0.00001, metCache, metFetch, undefined, NOW_MS);
    const secondMet = await fetchMetNorwayForecast(0.004, -0.004, metCache, metFetch, undefined, NOW_MS);
    expect(secondMet.cacheHit).toBe(true);
    expect(seenUrls.length).toBe(1);
    expect(seenUrls[0]).toContain("lat=0.00&lon=0.00");
    expect(seenUrls[0]).not.toContain("-0.00");

    // NASA POWER -0 normalization
    let nasaUrl = "";
    await fetchNasaPowerClimatology(-0.00001, -0.00001, new BoundedTtlCache(8), async (input) => {
      nasaUrl = String(input);
      return new Response(
        JSON.stringify({
          properties: {
            parameter: {
              ALLSKY_SFC_SW_DWN: {
                JAN: 4, FEB: 4, MAR: 4, APR: 4, MAY: 4, JUN: 4,
                JUL: 4, AUG: 4, SEP: 4, OCT: 4, NOV: 4, DEC: 4, ANN: 4,
              },
            },
          },
        }),
        { status: 200 },
      );
    });
    expect(nasaUrl).toContain("longitude=0.0&latitude=0.0");
    expect(nasaUrl).not.toContain("-0.0");

    // WW3 0.5 deg sub-cache shares one PacIOOS fetch across two distinct 2-decimal coords in same 0.5 deg cell
    let ww3Calls = 0;
    const marineCache = new BoundedTtlCache(16);
    const ww3Fetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("oceanforecast")) return new Response("Outside", { status: 422 });
      if (url.includes("locationforecast")) {
        return new Response(
          JSON.stringify({
            properties: {
              timeseries: [
                { time: "2026-12-01T18:00:00Z", data: { instant: { details: { wind_speed: 6 } } } },
              ],
            },
          }),
          { status: 200 },
        );
      }
      if (url.includes("ww3_global.json")) {
        ww3Calls += 1;
        return new Response(
          JSON.stringify({
            table: { rows: [["2026-12-01T18:00:00Z", 0, 32, 279.5, 1.4, 8.0, 150]] },
          }),
          { status: 200 },
        );
      }
      return new Response("err", { status: 500 });
    };
    await fetchMetMarineConditions(31.98, -80.82, NOW_MS, marineCache, ww3Fetch);
    await fetchMetMarineConditions(32.02, -80.78, NOW_MS, marineCache, ww3Fetch);
    expect(ww3Calls).toBe(1);

    // USGS radius_km bucketing shares one fetch for 60 km and 90 km (bucket 100) while filtering accurately per request
    let usgsCalls = 0;
    const usgsCache = new BoundedTtlCache(16);
    const usgsFetch: typeof fetch = async () => {
      usgsCalls += 1;
      return new Response(
        JSON.stringify({
          features: [
            {
              properties: { mag: 4.8, place: "Near", time: NOW_MS - 3_600_000 },
              geometry: { coordinates: [0.1, 0.0, 10] }, // ~11 km from (0, 0)
            },
            {
              properties: { mag: 5.9, place: "Far", time: NOW_MS - 3_600_000 },
              geometry: { coordinates: [0.75, 0.0, 10] }, // ~83 km from (0, 0)
            },
          ],
        }),
        { status: 200 },
      );
    };
    const q60 = await fetchUsgsQuakes(-0.00001, -0.00001, 60, NOW_MS, usgsCache, usgsFetch);
    const q90 = await fetchUsgsQuakes(0.0, 0.0, 90, NOW_MS, usgsCache, usgsFetch);
    expect(usgsCalls).toBe(1);
    expect(q90.cacheHit).toBe(true);
    expect(q60.data.maxMagnitude).toBe(4.8);
    expect(q90.data.maxMagnitude).toBe(5.9);
  });

  it("handles space-weather G4 flag separation, sub-microcent perp mid_price precision, and strict Markets numeric query parsing", async () => {
    // 1. G4 geomagnetic storm with S0 emits GEOMAGNETIC_STORM_G4_PLUS without false SOLAR_RADIATION_STORM_S3_PLUS
    const gnss = computeWeatherGnss(
      45,
      {
        rCurrent: 0,
        sCurrent: 0,
        gCurrent: 4,
        gNext24hMax: 4,
        rMinorProb24h: 0,
        rMajorProb24h: 0,
        sProb24h: 0,
        kpCurrent: 8,
        kpMaxNext24h: 8,
        solarWindSpeedKms: 700,
        imfBtNt: 25,
        imfBzGsmNt: -20,
        recentAlerts: [],
      },
      { obsDate: "2026-12-01", f107ObsSfu: 150, source: "noaa_swpc_10cm" },
      NOW_MS,
    );
    expect(gnss.disturbance_levels.satcom_impact).toBe("SEVERE");
    expect(gnss.flags).toContain("GEOMAGNETIC_STORM_G4_PLUS");
    expect(gnss.flags).not.toContain("SOLAR_RADIATION_STORM_S3_PLUS");

    // 2. Sub-$1e-6 perp computedMid fallback preserves precision instead of truncating to 0
    const microEntry: HyperliquidAssetEntry = {
      canonicalName: "MICRO",
      maxLeverage: 5,
      szDecimals: 0,
      ctx: {
        funding: 0.00001,
        openInterest: 100_000_000,
        prevDayPx: 4e-7,
        dayNtlVlm: 50_000,
        premium: 0,
        oraclePx: 4.3e-7,
        markPx: 4.3e-7,
        midPx: null,
      },
    };
    const microBook: HyperliquidL2Book = {
      coin: "MICRO",
      time: NOW_MS,
      bids: [{ px: 4.2e-7, sz: 1e10, n: 1 }],
      asks: [{ px: 4.4e-7, sz: 1e10, n: 1 }],
    };
    const microSnap = computePerpsSnapshot(microEntry, microBook);
    expect(microSnap.market.mid_price).toBeCloseTo(4.3e-7, 12);
    expect(microSnap.market.mid_price).toBeGreaterThan(0);

    // 3. Markets route numeric params reject hex, binary, scientific notation, and empty comma segments
    const macroApp = new Hono<AppBindings>();
    macroApp.get(
      "/v1/macro/liquidity",
      createMacroLiquidityHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => {
          throw new Error("should not call upstream on 400");
        },
      }),
    );
    for (const badLookback of ["0x5", "0b101", "5e0", "5.0", "+5", "-5"]) {
      expect(
        (await macroApp.request(`http://localhost/v1/macro/liquidity?lookback_obs=${encodeURIComponent(badLookback)}`)).status,
      ).toBe(400);
    }

    const screenerApp = new Hono<AppBindings>();
    screenerApp.get(
      "/v1/perps/screener",
      createPerpsScreenerHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => {
          throw new Error("should not call upstream on 400");
        },
      }),
    );
    for (const badMinOi of ["0x10", "0b101", "1e6", "-100", "+100"]) {
      expect(
        (await screenerApp.request(`http://localhost/v1/perps/screener?min_oi_usd=${encodeURIComponent(badMinOi)}`)).status,
      ).toBe(400);
    }

    const quoteApp = new Hono<AppBindings>();
    quoteApp.get(
      "/v1/execution/quote-check",
      createExecutionQuoteCheckHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => {
          throw new Error("should not call upstream on 400");
        },
      }),
    );
    for (const badSizes of ["1000,,2000", ",1000", "1000,", "0x1000", "0b1010000", "1e4"]) {
      expect(
        (await quoteApp.request(`http://localhost/v1/execution/quote-check?coin=BTC&sizes_usd=${encodeURIComponent(badSizes)}`)).status,
      ).toBe(400);
    }
  });
});
