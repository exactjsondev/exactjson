import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings } from "../../../types";
import { fetchWorldBankCountryRiskBundle } from "../providers/countryRisk";
import { computeCountryRisk, parseCountryRiskInput } from "../services/countryRisk";

export interface CountryRiskDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createCountryRiskHandler(deps: CountryRiskDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowProvider = deps.nowMs ?? (() => Date.now());

  return async (c: Context<AppBindings>) => {
    const parsed = parseCountryRiskInput(c.req.query("country"));
    if (!parsed.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_COUNTRY");
      return c.json({ error: "INVALID_COUNTRY", message: parsed.error }, 400);
    }

    const country = parsed.value;
    c.set("query_target", country.alpha2);
    const waitUntil = createWaitUntil(c);

    try {
      const { data, cacheHit } = await fetchWorldBankCountryRiskBundle(
        country.alpha3,
        cache,
        fetchImpl,
        waitUntil,
      );
      c.set("cache_status", cacheHit ? "HIT" : "MISS");

      if (!data.found) {
        c.set("upstream_error", "COUNTRY_DATA_NOT_FOUND");
        return c.json(
          {
            error: "COUNTRY_DATA_NOT_FOUND",
            message: `World Bank sovereign macro/governance tables do not publish series for '${country.name}' (${country.alpha2}). Payment was not settled.`,
          },
          404,
        );
      }

      const body = computeCountryRisk(country, data, nowProvider());
      c.set("upstream_source", body.metadata.sources.join(","));
      return c.json(body, 200);
    } catch (err) {
      const code = err instanceof UpstreamError ? err.code : "COUNTRY_RISK_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message:
            "World Bank sovereign macro/governance feed is temporarily unavailable. Payment was not settled.",
        },
        502,
      );
    }
  };
}

export const countryRiskHandler = createCountryRiskHandler();
