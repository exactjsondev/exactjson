import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings, CacheStatus } from "../../../types";
import {
  fetchMetMarineConditions,
  fetchNoaaCoopsWaterLevel,
  fetchNoaaNdbcBuoy,
} from "../providers/portConditions";
import {
  computePortConditions,
  parsePortConditionsInput,
} from "../services/portConditions";

export interface PortConditionsDeps {
  cache?: BoundedTtlCache;
  negativeCache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

function formatTenths(value: number): string {
  const rounded = Math.round(value * 10) / 10;
  return (rounded === 0 ? 0 : rounded).toFixed(1);
}

export function createPortConditionsHandler(deps: PortConditionsDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const negCache = deps.negativeCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowProvider = deps.nowMs ?? (() => Date.now());

  return async (c: Context<AppBindings>) => {
    const parsed = parsePortConditionsInput({
      port: c.req.query("port"),
      lat: c.req.query("lat"),
      lon: c.req.query("lon"),
    });

    if (!parsed.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_PORT_QUERY");
      return c.json({ error: "INVALID_PORT_QUERY", message: parsed.error }, 400);
    }

    const input = parsed.value;
    if (input.mode === "unknown_port") {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "PORT_NOT_FOUND");
      return c.json(
        {
          error: "PORT_NOT_FOUND",
          message: `Unrecognized port '${input.rawPort}'. Pass a supported 5-letter UN/LOCODE (e.g., NLRTM, SGSIN, CNSHA, USNYC, USLAX, DEHAM, KRPUS) or pass explicit marine approach coordinates ('lat' and 'lon'). Payment was not settled.`,
        },
        404,
      );
    }

    c.set(
      "query_target",
      input.port
        ? input.port.locode
        : `coords:${formatTenths(input.lat)},${formatTenths(input.lon)}`,
    );
    const waitUntil = createWaitUntil(c);
    const nowMs = nowProvider();

    try {
      const coopsId = input.port?.noaaCoopsStationId ?? null;
      const buoyId = input.port?.noaaNdbcBuoyId ?? null;

      const [marineRes, tideSettled, buoySettled] = await Promise.all([
        fetchMetMarineConditions(input.lat, input.lon, nowMs, cache, fetchImpl, waitUntil, {
          negativeCache: negCache,
          useNegativeCache: input.mode === "coords",
        }),
        coopsId
          ? fetchNoaaCoopsWaterLevel(coopsId, cache, fetchImpl, waitUntil).catch(() => null)
          : Promise.resolve(null),
        buoyId
          ? fetchNoaaNdbcBuoy(buoyId, cache, fetchImpl, waitUntil).catch(() => null)
          : Promise.resolve(null),
      ]);

      if (marineRes.status === "inland_not_marine") {
        c.set("cache_status", marineRes.cacheHit ? "HIT" : "MISS");
        c.set("upstream_error", "INLAND_COORDINATES");
        return c.json(
          {
            error: "INLAND_COORDINATES",
            message: `Coordinates (${input.lat}, ${input.lon}) lie on land outside the ocean wave model grid. Provide offshore harbor-approach coordinates or a UN/LOCODE port code. Payment was not settled.`,
          },
          404,
        );
      }

      const hits: boolean[] = [marineRes.cacheHit];
      if (tideSettled) hits.push(tideSettled.cacheHit);
      if (buoySettled) hits.push(buoySettled.cacheHit);
      const cacheStatus: CacheStatus = hits.every(Boolean)
        ? "HIT"
        : hits.some(Boolean)
          ? "PARTIAL"
          : "MISS";

      c.set("cache_status", cacheStatus);
      const body = computePortConditions(
        input,
        marineRes.data,
        tideSettled?.data ?? null,
        buoySettled?.data ?? null,
        nowMs,
      );
      c.set("upstream_source", body.metadata.sources.join(","));
      return c.json(body, 200);
    } catch (err) {
      const code = err instanceof UpstreamError ? err.code : "PORT_CONDITIONS_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message:
            "Primary marine ocean/wind forecast feed is temporarily unavailable. Payment was not settled.",
        },
        502,
      );
    }
  };
}

export const portConditionsHandler = createPortConditionsHandler();
