import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings } from "../../../types";
import { fetchFederalRegisterPulse } from "../providers/regulatoryPulse";
import {
  computeRegulatoryPulse,
  parseRegulatoryPulseInput,
} from "../services/regulatoryPulse";

export interface RegulatoryPulseDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createRegulatoryPulseHandler(deps: RegulatoryPulseDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowProvider = deps.nowMs ?? (() => Date.now());

  return async (c: Context<AppBindings>) => {
    const parsed = parseRegulatoryPulseInput({
      query: c.req.query("query"),
      agency: c.req.query("agency"),
      type: c.req.query("type"),
      significant_only: c.req.query("significant_only"),
      limit: c.req.query("limit"),
    });

    if (!parsed.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_REGULATORY_QUERY");
      return c.json({ error: "INVALID_REGULATORY_QUERY", message: parsed.error }, 400);
    }

    const input = parsed.value;
    const initialAgencyTarget = input.agencySlug
      ? input.agencyIsKnownAlias
        ? input.agencySlug
        : "custom-agency"
      : "all-agencies";
    const termTag = input.query ? "filtered" : "all-terms";
    c.set("query_target", `${initialAgencyTarget}:${termTag}`);
    const waitUntil = createWaitUntil(c);

    try {
      const { data, cacheHit } = await fetchFederalRegisterPulse(
        input,
        cache,
        fetchImpl,
        waitUntil,
      );
      c.set("cache_status", cacheHit ? "HIT" : "MISS");
      if (input.agencySlug && !input.agencyIsKnownAlias && data.totalCount > 0) {
        c.set("query_target", `${input.agencySlug}:${termTag}`);
      }
      const body = computeRegulatoryPulse(input, data, nowProvider());
      c.set("upstream_source", "us_federal_register");
      return c.json(body, 200);
    } catch (err) {
      if (err instanceof UpstreamError && err.code === "FEDERAL_REGISTER_400") {
        c.set("cache_status", "NONE");
        c.set("query_target", undefined);
        if (input.agencySlug !== null && !input.agencyIsKnownAlias && input.query === null) {
          c.set("upstream_error", "INVALID_AGENCY_SLUG");
          return c.json(
            {
              error: "INVALID_AGENCY_SLUG",
              message: `Unrecognized Federal Register agency slug '${input.agencySlug}'. Use a valid alias (e.g., sec, cftc, fda, epa, ftc, treasury) or official Federal Register agency slug. Payment was not settled.`,
            },
            400,
          );
        }
        c.set("upstream_error", "INVALID_REGULATORY_QUERY");
        return c.json(
          {
            error: "INVALID_REGULATORY_QUERY",
            message:
              "US Federal Register rejected the supplied query filters or agency slug. Check query syntax and agency slug. Payment was not settled.",
          },
          400,
        );
      }
      const code = err instanceof UpstreamError ? err.code : "REGULATORY_PULSE_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message:
            "US Federal Register API is temporarily unavailable; refusing to return incomplete regulatory status. Payment was not settled.",
        },
        502,
      );
    }
  };
}

export const regulatoryPulseHandler = createRegulatoryPulseHandler();
