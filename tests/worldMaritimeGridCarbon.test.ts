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
  });
});
