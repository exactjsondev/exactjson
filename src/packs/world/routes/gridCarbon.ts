import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings } from "../../../types";
import { fetchGridCarbonData } from "../providers/gridCarbon";
import { computeGridCarbon, parseGridCarbonInput } from "../services/gridCarbon";

export interface GridCarbonDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createGridCarbonHandler(deps: GridCarbonDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowProvider = deps.nowMs ?? (() => Date.now());

  return async (c: Context<AppBindings>) => {
    const parsed = parseGridCarbonInput({
      region: c.req.query("region"),
      country: c.req.query("country"),
      duration_hours: c.req.query("duration_hours"),
    });

    if (!parsed.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_GRID_REGION");
      return c.json({ error: "INVALID_GRID_REGION", message: parsed.error }, 400);
    }

    const input = parsed.value;
    c.set("query_target", input.regionCode);

    if (!input.supported) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "GRID_REGION_UNSUPPORTED");
      return c.json(
        {
          error: "GRID_REGION_UNSUPPORTED",
          message: `Open CC BY 4.0 grid telemetry currently covers GB (UK NESO) and 36 European grids + EU aggregate (Fraunhofer Energy-Charts); '${input.regionName}' (${input.regionCode}) is not yet covered without keyed commercial feeds. Payment was not settled.`,
        },
        404,
      );
    }

    const waitUntil = createWaitUntil(c);
    const nowMs = nowProvider();

    try {
      const { data, cacheHit } = await fetchGridCarbonData(
        input.regionCode,
        nowMs,
        cache,
        fetchImpl,
        waitUntil,
      );
      c.set("cache_status", cacheHit ? "HIT" : "MISS");
      const body = computeGridCarbon(input, data, nowMs);
      c.set("upstream_source", body.metadata.sources.join(","));
      return c.json(body, 200);
    } catch (err) {
      const code = err instanceof UpstreamError ? err.code : "GRID_CARBON_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message:
            "Primary electricity grid carbon/renewable telemetry feed is temporarily unavailable. Payment was not settled.",
        },
        502,
      );
    }
  };
}

export const gridCarbonHandler = createGridCarbonHandler();
