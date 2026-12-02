import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache } from "../src/lib/cache";
import { parseNdbcRealtimeText } from "../src/packs/world/providers/portConditions";
import { createGridCarbonHandler } from "../src/packs/world/routes/gridCarbon";
import { createPortConditionsHandler } from "../src/packs/world/routes/portConditions";
import type { AppBindings } from "../src/types";

const NOW_MS = Date.UTC(2026, 11, 1, 21, 0, 0);

describe("world pack — /v1/maritime/port-conditions & /v1/energy/grid-carbon", () => {
  it("scans staggered NDBC buoy rows, fuses MET Norway + US NOAA harbor telemetry, and handles inland 404 & 502", async () => {
    const sampleNdbc = [
      "#YY  MM DD hh mm WDIR WSPD GST  WVHT   DPD   APD MWD   PRES  ATMP  WTMP  DEWP  VIS PTDY  TIDE",
      "#yr  mo dy hr mn degT m/s  m/s     m   sec   sec degT   hPa  degC  degC  degC  nmi  hPa    ft",
      "2026 12 01 20 50 290  6.0  8.5    MM    MM    MM  MM 1021.4   9.2  13.1  -1.0   MM   MM    MM",
      "2026 12 01 20 40 290  5.8  8.0   1.4   9.0   5.2 150 1021.2   9.1  13.1  -1.1   MM   MM    MM",
    ].join("\n");

    const parsedBuoy = parseNdbcRealtimeText("44065", sampleNdbc);
    expect(parsedBuoy).toEqual({
      buoyId: "44065",
      observedAtUtc: "2026-12-01T20:50:00Z",
      waveHeightM: 1.4,
      dominantWavePeriodSec: 9,
      windSpeedMs: 6,
      windGustMs: 8.5,
      pressureHpa: 1021.4,
      waterTempC: 13.1,
    });

    // Rejects splicing wave height from a row >60 minutes older than the newest wind observation
    const gappedNdbc = [
      "2026 12 01 20 50 290  6.0  8.5    MM    MM    MM  MM 1021.4   9.2  13.1  -1.0   MM   MM    MM",
      "2026 12 01 18 10 290  5.8  8.0   0.4   9.0   5.2 150 1021.2   9.1  13.1  -1.1   MM   MM    MM",
    ].join("\n");
    expect(parseNdbcRealtimeText("44065", gappedNdbc)?.waveHeightM).toBeNull();

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/maritime/port-conditions",
      createPortConditionsHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("oceanforecast")) {
            // Simulate outside-Nordic 422 -> falls back to NOAA WW3 global
            if (url.includes("lat=50&lon=10")) {
              return new Response("Unprocessable Entity", { status: 422 });
            }
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T21:00:00Z",
                      data: {
                        instant: {
                          details: {
                            sea_surface_wave_height: 1.2,
                            sea_surface_wave_mean_period: 7.5,
                            sea_surface_wave_from_direction: 165,
                            sea_water_speed: 0.5,
                            sea_water_to_direction: 15,
                            sea_water_temperature: 12.8,
                          },
                        },
                      },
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
                      time: "2026-12-01T21:00:00Z",
                      data: {
                        instant: {
                          details: {
                            wind_speed: 7.0,
                            wind_speed_of_gust: 10.0,
                            wind_from_direction: 280,
                            air_pressure_at_sea_level: 1021.0,
                            fog_area_fraction: 0,
                          },
                        },
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("tidesandcurrents.noaa.gov")) {
            return new Response(
              JSON.stringify({
                metadata: { id: "8518750", name: "The Battery" },
                data: [{ t: "2026-12-01 20:54", v: "1.120" }],
              }),
              { status: 200 },
            );
          }
          if (url.includes("ndbc.noaa.gov")) {
            return new Response(sampleNdbc, { status: 200 });
          }
          if (url.includes("ww3_global.json")) {
            // Land-masked cell in central Europe returns null Thgt
            return new Response(
              JSON.stringify({
                table: {
                  rows: [["2026-12-01T21:00:00Z", 0, 50, 10, null, null, null]],
                },
              }),
              { status: 200 },
            );
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      }),
    );

    const nyRes = await app.request("http://localhost/v1/maritime/port-conditions?port=USNYC");
    expect(nyRes.status).toBe(200);
    const nyBody = (await nyRes.json()) as {
      berthing_status: string;
      crane_operations_clear: boolean;
      pilot_boarding_clear: boolean;
      sea_state: { significant_wave_height_m: number; douglas_scale_label: string };
      us_noaa_harbor_telemetry: { coops_tide: { water_level_mllw_m: number } };
    };
    expect(nyBody.berthing_status).toBe("OPEN");
    expect(nyBody.crane_operations_clear).toBe(true);
    expect(nyBody.pilot_boarding_clear).toBe(true);
    expect(nyBody.sea_state.significant_wave_height_m).toBe(1.4);
    expect(nyBody.sea_state.douglas_scale_label).toBe("MODERATE");
    expect(nyBody.us_noaa_harbor_telemetry.coops_tide.water_level_mllw_m).toBe(1.12);

    // 404 inland coordinates & unknown port; 400 mixed params
    expect(
      (await app.request("http://localhost/v1/maritime/port-conditions?lat=50&lon=10")).status,
    ).toBe(404);
    expect(
      (await app.request("http://localhost/v1/maritime/port-conditions?port=ATLANTIS")).status,
    ).toBe(404);
    expect(
      (
        await app.request(
          "http://localhost/v1/maritime/port-conditions?port=NLRTM&lat=51.99&lon=4.05",
        )
      ).status,
    ).toBe(400);

    // 502 fail-closed on MET Norway outage
    const errApp = new Hono<AppBindings>();
    errApp.get(
      "/v1/maritime/port-conditions",
      createPortConditionsHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => new Response("Service Unavailable", { status: 503 }),
      }),
    );
    expect(
      (await errApp.request("http://localhost/v1/maritime/port-conditions?port=NLRTM")).status,
    ).toBe(502);

    // Stale (>3h) calm NDBC buoy or CO-OPS tide rows never mask an active gale/high-seas forecast
    const staleHarborApp = new Hono<AppBindings>();
    staleHarborApp.get(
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
                      time: "2026-12-01T21:00:00Z",
                      data: {
                        instant: {
                          details: {
                            sea_surface_wave_height: 4.6,
                            sea_surface_wave_mean_period: 11.0,
                          },
                        },
                      },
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
                      time: "2026-12-01T21:00:00Z",
                      data: {
                        instant: {
                          details: {
                            wind_speed: 19.5,
                            wind_speed_of_gust: 25.5,
                          },
                        },
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("tidesandcurrents.noaa.gov")) {
            return new Response(
              JSON.stringify({
                metadata: { id: "8518750", name: "The Battery" },
                data: [{ t: "2026-11-25 12:00", v: "0.950" }],
              }),
              { status: 200 },
            );
          }
          return new Response(
            "2026 11 25 12 00 180  2.0  3.0   0.3   5.0   4.0 180 1018.0  15.0  14.0  10.0   MM   MM    MM\n",
            { status: 200 },
          );
        },
      }),
    );
    const stormRes = await staleHarborApp.request(
      "http://localhost/v1/maritime/port-conditions?port=USNYC",
    );
    expect(stormRes.status).toBe(200);
    const stormBody = (await stormRes.json()) as {
      berthing_status: string;
      crane_operations_clear: boolean;
      pilot_boarding_clear: boolean;
      flags: string[];
      sea_state: { significant_wave_height_m: number };
      us_noaa_harbor_telemetry: unknown;
    };
    expect(stormBody.berthing_status).toBe("RESTRICTED_HIGH_SEAS_OR_GALE");
    expect(stormBody.crane_operations_clear).toBe(false);
    expect(stormBody.pilot_boarding_clear).toBe(false);
    expect(stormBody.sea_state.significant_wave_height_m).toBe(4.6);
    expect(stormBody.us_noaa_harbor_telemetry).toBeNull();
    expect(stormBody.flags).toEqual(
      expect.arrayContaining(["STALE_BUOY_TELEMETRY_IGNORED", "STALE_TIDE_TELEMETRY_IGNORED"]),
    );

    // WW3 3x3 neighborhood selects nearest wet marine cell when snapped center cell is land-masked,
    // and rejects polar |lat| > 77.5 outside WW3 grid with 404 instead of clamping 830 km
    const ww3StencilApp = new Hono<AppBindings>();
    ww3StencilApp.get(
      "/v1/maritime/port-conditions",
      createPortConditionsHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("oceanforecast")) {
            return new Response("Unprocessable Entity", { status: 422 });
          }
          if (url.includes("locationforecast")) {
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T21:00:00Z",
                      data: { instant: { details: { wind_speed: 5.0, wind_speed_of_gust: 7.0 } } },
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
                table: {
                  rows: [
                    // Snapped center cell (32, 279) is land-masked; adjacent offshore cell (32, 279.5) is wet
                    ["2026-12-01T21:00:00Z", 0, 32, 279, null, null, null],
                    ["2026-12-01T21:00:00Z", 0, 32, 279.5, 1.35, 8.2, 140],
                    ["2026-12-01T22:00:00Z", 0, 32, 279.5, 1.55, 8.4, 142],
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
    const coastalRes = await ww3StencilApp.request(
      "http://localhost/v1/maritime/port-conditions?lat=31.98&lon=-80.82",
    );
    expect(coastalRes.status).toBe(200);
    const coastalBody = (await coastalRes.json()) as {
      sea_state: { significant_wave_height_m: number; max_wave_height_24h_m: number };
    };
    expect(coastalBody.sea_state.significant_wave_height_m).toBe(1.35);
    expect(coastalBody.sea_state.max_wave_height_24h_m).toBe(1.55);

    const polarRes = await ww3StencilApp.request(
      "http://localhost/v1/maritime/port-conditions?lat=82.5&lon=-150.0",
    );
    expect(polarRes.status).toBe(404);

    // Prime Meridian seam wrap (lon = -0.30 Valencia -> lonHalf = 359.5): queries both [359..359.5] and [0..0]
    const seenWw3Urls: string[] = [];
    const meridianApp = new Hono<AppBindings>();
    meridianApp.get(
      "/v1/maritime/port-conditions",
      createPortConditionsHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("oceanforecast")) {
            return new Response("Unprocessable Entity", { status: 422 });
          }
          if (url.includes("locationforecast")) {
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T21:00:00Z",
                      data: { instant: { details: { wind_speed: 6.0, wind_speed_of_gust: 8.5 } } },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("ww3_global.json")) {
            seenWw3Urls.push(url);
            if (url.includes("[(0):(0)]")) {
              // Offshore Mediterranean cell at 0.0 deg E is wet
              return new Response(
                JSON.stringify({
                  table: {
                    rows: [["2026-12-01T21:00:00Z", 0, 39.5, 0, 1.15, 7.4, 95]],
                  },
                }),
                { status: 200 },
              );
            }
            // Western cells [359..359.5] are inland Spain (land-masked)
            return new Response(
              JSON.stringify({
                table: {
                  rows: [
                    ["2026-12-01T21:00:00Z", 0, 39.5, 359, null, null, null],
                    ["2026-12-01T21:00:00Z", 0, 39.5, 359.5, null, null, null],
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
    const valenciaRes = await meridianApp.request(
      "http://localhost/v1/maritime/port-conditions?lat=39.44&lon=-0.30",
    );
    expect(valenciaRes.status).toBe(200);
    expect(seenWw3Urls.some((u) => u.includes("[(359):(359.5)]"))).toBe(true);
    expect(seenWw3Urls.some((u) => u.includes("[(0):(0)]"))).toBe(true);
    const valenciaBody = (await valenciaRes.json()) as {
      sea_state: { significant_wave_height_m: number };
    };
    expect(valenciaBody.sea_state.significant_wave_height_m).toBe(1.15);

    // MET Norway /complete URL used, empty oceanforecast timeseries returns 404 (not 502),
    // PABLB resolves separately from PAONX, and gale winds (>=38 kt) block pilot boarding even in low waves
    const seenLocUrls: string[] = [];
    const completeAndInlandApp = new Hono<AppBindings>();
    completeAndInlandApp.get(
      "/v1/maritime/port-conditions",
      createPortConditionsHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("locationforecast")) {
            seenLocUrls.push(url);
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T21:00:00Z",
                      data: {
                        instant: {
                          details: {
                            wind_speed: 22.0, // ~42.8 kt gale
                            fog_area_fraction: 75,
                          },
                        },
                      },
                    },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("oceanforecast")) {
            if (url.includes("lat=52.09&lon=5.12")) {
              // Inland European point inside MET Norway domain returns HTTP 200 with empty timeseries
              return new Response(
                JSON.stringify({ type: "Feature", properties: { timeseries: [] } }),
                { status: 200 },
              );
            }
            if (url.includes("lat=8.85")) {
              return new Response("Outside domain", { status: 422 });
            }
            return new Response(
              JSON.stringify({
                properties: {
                  timeseries: [
                    {
                      time: "2026-12-01T21:00:00Z",
                      data: { instant: { details: { sea_surface_wave_height: 0.9 } } },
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
                table: { rows: [["2026-12-01T21:00:00Z", 0, 9.0, 280.5, 1.0, 12.0, 195]] },
              }),
              { status: 200 },
            );
          }
          return new Response("Not Found", { status: 404 });
        },
      }),
    );

    const inlandEuRes = await completeAndInlandApp.request(
      "http://localhost/v1/maritime/port-conditions?lat=52.09&lon=5.12",
    );
    expect(inlandEuRes.status).toBe(404);
    expect(((await inlandEuRes.json()) as { error: string }).error).toBe("INLAND_COORDINATES");
    expect(seenLocUrls.every((u) => u.includes("/locationforecast/2.0/complete"))).toBe(true);

    const galeCalmSeaRes = await completeAndInlandApp.request(
      "http://localhost/v1/maritime/port-conditions?port=NLRTM",
    );
    expect(galeCalmSeaRes.status).toBe(200);
    const galeCalmSeaBody = (await galeCalmSeaRes.json()) as {
      pilot_boarding_clear: boolean;
      crane_operations_clear: boolean;
      flags: string[];
    };
    expect(galeCalmSeaBody.crane_operations_clear).toBe(false);
    expect(galeCalmSeaBody.pilot_boarding_clear).toBe(false);
    expect(galeCalmSeaBody.flags).toContain("MARINE_FOG_REDUCED_VISIBILITY");

    const balboaRes = await completeAndInlandApp.request(
      "http://localhost/v1/maritime/port-conditions?port=PABLB",
    );
    expect(balboaRes.status).toBe(200);
    const balboaBody = (await balboaRes.json()) as {
      port: { locode: string; approach_latitude: number };
    };
    expect(balboaBody.port.locode).toBe("PABLB");
    expect(balboaBody.port.approach_latitude).toBe(8.85);
  });

  it("computes optimal green batch-compute windows for UK NESO and European Fraunhofer Energy-Charts grids (200/400/404/502)", async () => {
    const app = new Hono<AppBindings>();
    app.get(
      "/v1/energy/grid-carbon",
      createGridCarbonHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("carbonintensity.org.uk/intensity/")) {
            return new Response(
              JSON.stringify({
                data: [
                  {
                    from: "2026-12-01T21:00Z",
                    to: "2026-12-01T21:30Z",
                    intensity: { forecast: 210, actual: 215, index: "high" },
                  },
                  {
                    from: "2026-12-01T21:30Z",
                    to: "2026-12-01T22:00Z",
                    intensity: { forecast: 205, actual: null, index: "moderate" },
                  },
                  {
                    from: "2026-12-02T02:00Z",
                    to: "2026-12-02T02:30Z",
                    intensity: { forecast: 80, actual: null, index: "very low" },
                  },
                  {
                    from: "2026-12-02T02:30Z",
                    to: "2026-12-02T03:00Z",
                    intensity: { forecast: 84, actual: null, index: "very low" },
                  },
                ],
              }),
              { status: 200 },
            );
          }
          if (url.includes("carbonintensity.org.uk/generation")) {
            return new Response(
              JSON.stringify({
                data: {
                  generationmix: [
                    { fuel: "gas", perc: 52.0 },
                    { fuel: "wind", perc: 30.0 },
                    { fuel: "nuclear", perc: 18.0 },
                  ],
                },
              }),
              { status: 200 },
            );
          }
          if (url.includes("api.energy-charts.info/signal?country=nl")) {
            const baseSec = Math.floor(NOW_MS / 1000);
            return new Response(
              JSON.stringify({
                unix_seconds: [
                  baseSec,
                  baseSec + 900,
                  baseSec + 1800,
                  baseSec + 2700,
                  baseSec + 7200,
                  baseSec + 8100,
                  baseSec + 9000,
                  baseSec + 9900,
                ],
                share: [35.0, 36.0, 38.0, 40.0, 74.0, 76.0, 78.0, 75.0],
                signal: [1, 1, 1, 1, 2, 2, 2, 2],
              }),
              { status: 200 },
            );
          }
          throw new Error(`Unexpected URL: ${url}`);
        },
      }),
    );

    // 1. UK NESO 1h job -> recommends delaying to 02:00Z (82 gCO2/kWh vs 215 gCO2/kWh now)
    const gbRes = await app.request(
      "http://localhost/v1/energy/grid-carbon?region=UK&duration_hours=1",
    );
    expect(gbRes.status).toBe(200);
    const gbBody = (await gbRes.json()) as {
      carbon_tier: string;
      dispatch_recommendation: string;
      optimal_window: { expected_avg_gco2_kwh: number; wait_minutes: number };
    };
    expect(gbBody.carbon_tier).toBe("HIGH_CARBON");
    expect(gbBody.dispatch_recommendation).toBe("DELAY_TO_OPTIMAL_WINDOW");
    expect(gbBody.optimal_window.expected_avg_gco2_kwh).toBe(82);
    expect(gbBody.optimal_window.wait_minutes).toBe(300);

    // 2. Netherlands Energy-Charts 1h job -> recommends delaying to 75.8% renewable window
    const nlRes = await app.request(
      "http://localhost/v1/energy/grid-carbon?region=NL&duration_hours=1",
    );
    expect(nlRes.status).toBe(200);
    const nlBody = (await nlRes.json()) as {
      dispatch_recommendation: string;
      optimal_window: { expected_avg_renewable_share_pct: number };
    };
    expect(nlBody.dispatch_recommendation).toBe("DELAY_TO_OPTIMAL_WINDOW");
    expect(nlBody.optimal_window.expected_avg_renewable_share_pct).toBe(75.8);

    // 3. 404 unsupported non-European grid (JP) & 400 invalid params
    expect((await app.request("http://localhost/v1/energy/grid-carbon?region=JP")).status).toBe(404);
    expect((await app.request("http://localhost/v1/energy/grid-carbon?region=NL&duration_hours=24")).status).toBe(400);

    // 4. 502 fail-closed on upstream outage
    const errApp = new Hono<AppBindings>();
    errApp.get(
      "/v1/energy/grid-carbon",
      createGridCarbonHandler({
        cache: new BoundedTtlCache(8),
        fetchImpl: async () => new Response("Gateway Timeout", { status: 504 }),
      }),
    );
    expect((await errApp.request("http://localhost/v1/energy/grid-carbon?region=DE")).status).toBe(502);

    // 5. Equal-duration window baseline: never negative when optimal window starts immediately,
    // and catches multi-slot fossil spikes after a clean initial 30m slot
    const spikeApp = new Hono<AppBindings>();
    spikeApp.get(
      "/v1/energy/grid-carbon",
      createGridCarbonHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("carbonintensity.org.uk/generation")) {
            return new Response(JSON.stringify({ data: { generationmix: [] } }), { status: 200 });
          }
          return new Response(
            JSON.stringify({
              data: [
                {
                  from: "2026-12-01T21:00Z",
                  to: "2026-12-01T21:30Z",
                  intensity: { forecast: 100, actual: 100, index: "low" },
                },
                {
                  from: "2026-12-01T21:30Z",
                  to: "2026-12-01T22:00Z",
                  intensity: { forecast: 260, actual: null, index: "high" },
                },
                {
                  from: "2026-12-01T22:00Z",
                  to: "2026-12-01T22:30Z",
                  intensity: { forecast: 270, actual: null, index: "high" },
                },
                {
                  from: "2026-12-01T22:30Z",
                  to: "2026-12-01T23:00Z",
                  intensity: { forecast: 270, actual: null, index: "high" },
                },
              ],
            }),
            { status: 200 },
          );
        },
      }),
    );
    const immediateOptRes = await spikeApp.request(
      "http://localhost/v1/energy/grid-carbon?region=GB&duration_hours=1",
    );
    const immediateOptBody = (await immediateOptRes.json()) as {
      dispatch_recommendation: string;
      optimal_window: { wait_minutes: number; improvement_vs_now_pct: number };
    };
    expect(immediateOptBody.optimal_window.wait_minutes).toBe(0);
    expect(immediateOptBody.optimal_window.improvement_vs_now_pct).toBe(0);

    // 6. Late-day horizon shorter than requested duration_hours never falls back to past slots
    const lateDayApp = new Hono<AppBindings>();
    lateDayApp.get(
      "/v1/energy/grid-carbon",
      createGridCarbonHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async () => {
          const baseSec = Math.floor(NOW_MS / 1000);
          return new Response(
            JSON.stringify({
              unix_seconds: [
                baseSec - 14400, // 4h ago (95% renewable past peak - must NEVER be selected)
                baseSec - 13500,
                baseSec - 12600,
                baseSec - 11700,
                baseSec, // now (future slots only cover 1h, less than requested 4h)
                baseSec + 900,
                baseSec + 1800,
                baseSec + 2700,
              ],
              share: [95.0, 95.0, 95.0, 95.0, 40.0, 42.0, 44.0, 46.0],
              signal: [2, 2, 2, 2, 1, 1, 1, 1],
            }),
            { status: 200 },
          );
        },
      }),
    );
    const lateRes = await lateDayApp.request(
      "http://localhost/v1/energy/grid-carbon?region=DE&duration_hours=4",
    );
    expect(lateRes.status).toBe(200);
    const lateBody = (await lateRes.json()) as {
      grid: { metric_basis: string };
      flags: string[];
      optimal_window: {
        duration_hours: number;
        evaluated_duration_hours: number;
        start_at: string;
        expected_avg_renewable_share_pct: number;
      };
    };
    expect(lateBody.grid.metric_basis).toBe("renewable_share_pct_excludes_nuclear");
    expect(lateBody.flags).toContain("TRUNCATED_FORECAST_HORIZON");
    expect(lateBody.optimal_window.duration_hours).toBe(4);
    expect(lateBody.optimal_window.evaluated_duration_hours).toBe(1);
    expect(Date.parse(lateBody.optimal_window.start_at)).toBeGreaterThanOrEqual(NOW_MS);
    expect(lateBody.optimal_window.expected_avg_renewable_share_pct).toBe(43);

    // 7. Unsupported Energy-Charts region (IE) returns 404 unsettled
    expect((await app.request("http://localhost/v1/energy/grid-carbon?region=IE")).status).toBe(404);

    // 8. Cache hit across a 15m Fraunhofer slot rollover updates current & carbon_tier to the live active interval
    let rollingNowMs = NOW_MS;
    let fetchCalls = 0;
    const rolloverApp = new Hono<AppBindings>();
    rolloverApp.get(
      "/v1/energy/grid-carbon",
      createGridCarbonHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => rollingNowMs,
        fetchImpl: async () => {
          fetchCalls += 1;
          const baseSec = Math.floor(NOW_MS / 1000);
          return new Response(
            JSON.stringify({
              unix_seconds: [baseSec, baseSec + 900, baseSec + 1800, baseSec + 2700],
              share: [24.0, 68.0, 70.0, 72.0],
              signal: [0, 2, 2, 2],
            }),
            { status: 200 },
          );
        },
      }),
    );
    const firstSlotRes = await rolloverApp.request(
      "http://localhost/v1/energy/grid-carbon?region=NL&duration_hours=1",
    );
    expect(firstSlotRes.status).toBe(200);
    const firstSlotBody = (await firstSlotRes.json()) as {
      carbon_tier: string;
      current: { low_carbon_or_renewable_share_pct: number; official_index: string };
    };
    expect(firstSlotBody.carbon_tier).toBe("HIGH_CARBON");
    expect(firstSlotBody.current.low_carbon_or_renewable_share_pct).toBe(24);
    expect(firstSlotBody.current.official_index).toBe("high");

    // Advance 20 minutes into the second 15m slot while cached entry remains hot in BoundedTtlCache
    rollingNowMs = NOW_MS + 20 * 60_000;
    const secondSlotRes = await rolloverApp.request(
      "http://localhost/v1/energy/grid-carbon?region=NL&duration_hours=1",
    );
    expect(secondSlotRes.status).toBe(200);
    expect(fetchCalls).toBe(1);
    const secondSlotBody = (await secondSlotRes.json()) as {
      carbon_tier: string;
      current: { low_carbon_or_renewable_share_pct: number; official_index: string };
    };
    expect(secondSlotBody.carbon_tier).toBe("LOW_CARBON_GREEN");
    expect(secondSlotBody.current.low_carbon_or_renewable_share_pct).toBe(68);
    expect(secondSlotBody.current.official_index).toBe("low");

    // 9. Hourly (3600s) Energy-Charts countries (e.g., GR, CH, BE) infer resolution_minutes=60,
    // keep the active hour at HH:35, and size a 2h window to 2 hourly slots (not 8 hours)
    const hourlyNowMs = Date.UTC(2026, 11, 1, 21, 35, 0);
    const hourlyBaseSec = Math.floor(Date.UTC(2026, 11, 1, 21, 0, 0) / 1000);
    const hourlyApp = new Hono<AppBindings>();
    hourlyApp.get(
      "/v1/energy/grid-carbon",
      createGridCarbonHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => hourlyNowMs,
        fetchImpl: async (input) => {
          const url = String(input);
          if (url.includes("country=gr")) {
            return new Response(
              JSON.stringify({
                unix_seconds: [
                  hourlyBaseSec,
                  hourlyBaseSec + 3600,
                  hourlyBaseSec + 7200,
                  hourlyBaseSec + 10800,
                  hourlyBaseSec + 14400,
                ],
                share: [32.0, 35.0, 72.0, 76.0, 50.0],
                signal: [1, 1, 2, 2, 1],
              }),
              { status: 200 },
            );
          }
          // Nuclear-heavy France (share=20%, official signal=1 moderate) must not be mislabeled HIGH_CARBON
          return new Response(
            JSON.stringify({
              unix_seconds: [
                hourlyBaseSec,
                hourlyBaseSec + 900,
                hourlyBaseSec + 1800,
                hourlyBaseSec + 2700,
              ],
              share: [20.0, 21.0, 22.0, 23.0],
              signal: [1, 1, 1, 1],
            }),
            { status: 200 },
          );
        },
      }),
    );

    const grRes = await hourlyApp.request(
      "http://localhost/v1/energy/grid-carbon?region=GR&duration_hours=2",
    );
    expect(grRes.status).toBe(200);
    const grBody = (await grRes.json()) as {
      grid: { resolution_minutes: number };
      current: { low_carbon_or_renewable_share_pct: number };
      optimal_window: {
        start_at: string;
        end_at: string;
        evaluated_duration_hours: number;
        expected_avg_renewable_share_pct: number;
        improvement_unit: string;
      };
    };
    expect(grBody.grid.resolution_minutes).toBe(60);
    expect(grBody.current.low_carbon_or_renewable_share_pct).toBe(32);
    expect(grBody.optimal_window.evaluated_duration_hours).toBe(2);
    expect(
      (Date.parse(grBody.optimal_window.end_at) - Date.parse(grBody.optimal_window.start_at)) /
        3_600_000,
    ).toBe(2);
    expect(grBody.optimal_window.expected_avg_renewable_share_pct).toBe(74);
    expect(grBody.optimal_window.improvement_unit).toBe("renewable_share_percentage_points");

    const frRes = await hourlyApp.request(
      "http://localhost/v1/energy/grid-carbon?region=FR&duration_hours=1",
    );
    expect(frRes.status).toBe(200);
    const frBody = (await frRes.json()) as { carbon_tier: string; flags: string[] };
    expect(frBody.carbon_tier).toBe("MODERATE");
    expect(frBody.flags).not.toContain("LOW_RENEWABLE_SHARE_NOW");
  });
});
