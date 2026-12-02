import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings, CacheStatus } from "../../../types";
import {
  fetchMdnObservatoryAnalyze,
  fetchWebSecurityDnsPosture,
} from "../providers/webSecurity";
import { computeWebSecurityPosture } from "../services/webSecurity";
import { parseDomainInput } from "../validation";

export interface WebSecurityDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createWebSecurityHandler(deps: WebSecurityDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowProvider = deps.nowMs ?? (() => Date.now());

  return async (c: Context<AppBindings>) => {
    const rawDomain = c.req.query("domain") ?? c.req.query("host");
    const parsed = parseDomainInput(rawDomain);
    if (!parsed.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_DOMAIN");
      return c.json({ error: "INVALID_DOMAIN", message: parsed.error }, 400);
    }

    const target = parsed.value;
    c.set("query_target", target.domain);
    const waitUntil = createWaitUntil(c);

    try {
      const [dnsSettled, mdnSettled] = await Promise.allSettled([
        fetchWebSecurityDnsPosture(
          target.domain,
          target.registrableDomain,
          cache,
          fetchImpl,
          waitUntil,
        ),
        fetchMdnObservatoryAnalyze(target.domain, cache, fetchImpl, waitUntil),
      ]);

      // Fail closed with explicit DNSSEC diagnostic whenever DoH proves BOGUS and MDN could not scan
      if (
        dnsSettled.status === "fulfilled" &&
        dnsSettled.value.status === "ok" &&
        dnsSettled.value.data.dnssecBogus &&
        (mdnSettled.status === "rejected" || mdnSettled.value.status !== "ok")
      ) {
        c.set("cache_status", "MISS");
        c.set("upstream_error", "DNSSEC_BOGUS_RESOLUTION_FAILURE");
        return c.json(
          {
            error: "UPSTREAM_UNAVAILABLE",
            upstream_error: "DNSSEC_BOGUS_RESOLUTION_FAILURE",
            message: `Domain '${target.domain}' failed DNSSEC cryptographic validation (BOGUS), blocking HTTP header inspection. Do not trust this host. Payment was not settled.`,
          },
          502,
        );
      }

      if (dnsSettled.status === "rejected") {
        throw dnsSettled.reason;
      }
      if (mdnSettled.status === "rejected") {
        throw mdnSettled.reason;
      }

      const dnsRes = dnsSettled.value;
      const mdnRes = mdnSettled.value;

      const hits = [dnsRes.cacheHit, mdnRes.cacheHit];
      const cacheStatus: CacheStatus = hits.every(Boolean)
        ? "HIT"
        : hits.some(Boolean)
          ? "PARTIAL"
          : "MISS";

      if (dnsRes.status === "not_found" || mdnRes.status === "not_found") {
        c.set("cache_status", cacheStatus);
        c.set("upstream_error", "DOMAIN_NOT_FOUND");
        return c.json(
          {
            error: "DOMAIN_NOT_FOUND",
            message: `Domain '${target.domain}' does not resolve in global DNS (NXDOMAIN). Payment was not settled.`,
          },
          404,
        );
      }

      if (mdnRes.status === "unreachable") {
        c.set("cache_status", cacheStatus);
        c.set("upstream_error", "WEB_ORIGIN_UNREACHABLE");
        return c.json(
          {
            error: "WEB_ORIGIN_UNREACHABLE",
            message: `Host '${target.domain}' exists in DNS but did not accept an HTTP/HTTPS web scan (${mdnRes.detail}). Payment was not settled.`,
          },
          404,
        );
      }

      c.set("cache_status", cacheStatus);
      const body = computeWebSecurityPosture(target, mdnRes.data, dnsRes.data, nowProvider());
      c.set("upstream_source", body.metadata.sources.join(","));
      return c.json(body, 200);
    } catch (err) {
      const code = err instanceof UpstreamError ? err.code : "WEB_SECURITY_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message:
            "Primary web security observatory or DNS feed unavailable; refusing to report host posture as safe. Payment was not settled.",
        },
        502,
      );
    }
  };
}

export const webSecurityHandler = createWebSecurityHandler();
