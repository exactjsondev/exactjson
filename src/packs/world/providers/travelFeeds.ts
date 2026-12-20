import { type BoundedTtlCache, TTL_MS, isolateCache, withTwoTierCache } from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";

export interface SlimFcdoAdvisory {
  slug: string;
  alertStatus: string[];
  updatedAt: string | null;
  latestUpdateNote: string | null;
  highlights: {
    warnings_and_insurance: string | null;
    entry_requirements: string | null;
    safety_and_security: string | null;
    health: string | null;
  };
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function stripHtmlSnippet(html: unknown, maxLen: number = 220): string | null {
  if (typeof html !== "string" || html.trim().length === 0) return null;
  // Linear tag stripper (avoids catastrophic regex backtracking on 95 KB GOV.UK HTML bodies)
  let out = "";
  let inTag = false;
  const limit = Math.min(html.length, 6000);
  for (let i = 0; i < limit; i++) {
    const ch = html[i]!;
    if (ch === "<") {
      inTag = true;
      out += " ";
    } else if (ch === ">") {
      inTag = false;
    } else if (!inTag) {
      out += ch;
      if (out.length >= maxLen * 3) break;
    }
  }

  const cleaned = out
    .replace(/&nbsp;/gi, " ")
    .replace(/&quot;/gi, '"')
    .replace(/&#39;|&apos;|&rsquo;|&lsquo;/gi, "'")
    .replace(/&ndash;|&mdash;/gi, "-")
    .replace(/&pound;/gi, "GBP ")
    .replace(/&lt;/gi, "<")
    .replace(/&gt;/gi, ">")
    .replace(/&amp;/gi, "&")
    .replace(/\s+/g, " ")
    .trim();

  if (!cleaned) return null;
  if (cleaned.length <= maxLen) return cleaned;
  return `${cleaned.slice(0, maxLen - 1).trimEnd()}…`;
}

export async function fetchFcdoTravelAdvice(
  slug: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<
  | { status: "not_found"; cacheHit: boolean }
  | { status: "ok"; data: SlimFcdoAdvisory; cacheHit: boolean }
> {
  const { value, cacheHit } = await withTwoTierCache<
    { status: "not_found" } | { status: "ok"; data: SlimFcdoAdvisory }
  >({
    key: `world:fcdo:${slug}`,
    ttlMs: TTL_MS.TRAVEL_FCDO,
    cache,
    waitUntil,
    shouldCache: (v) => v.status === "ok",
    fetcher: async () => {
      let resolvedSlug = slug;
      let res = await fetchJsonWithTimeout<Record<string, unknown>>(
        `https://www.gov.uk/api/content/foreign-travel-advice/${encodeURIComponent(resolvedSlug)}`,
        {
          provider: "GOVUK_FCDO",
          timeoutMs: 4500,
          allow404: true,
          fetchImpl,
        },
      );

      if (res.status === "not_found") {
        return { status: "not_found" };
      }

      if (!isPlainObject(res.data)) {
        throw new UpstreamError(
          "GOVUK_FCDO",
          "FCDO_BAD_SCHEMA",
          "Invalid GOV.UK FCDO Content API payload",
        );
      }

      if (res.data.schema_name === "redirect" && Array.isArray(res.data.redirects)) {
        const dest = (res.data.redirects[0] as { destination?: unknown } | undefined)?.destination;
        const m =
          typeof dest === "string" ? /^\/foreign-travel-advice\/([a-z0-9-]+)\/?$/.exec(dest) : null;
        if (m?.[1] && m[1] !== resolvedSlug) {
          resolvedSlug = m[1];
          res = await fetchJsonWithTimeout<Record<string, unknown>>(
            `https://www.gov.uk/api/content/foreign-travel-advice/${encodeURIComponent(resolvedSlug)}`,
            {
              provider: "GOVUK_FCDO",
              timeoutMs: 4500,
              retries: 0,
              allow404: true,
              fetchImpl,
            },
          );
          if (res.status === "not_found") {
            return { status: "not_found" };
          }
          if (!isPlainObject(res.data)) {
            throw new UpstreamError(
              "GOVUK_FCDO",
              "FCDO_BAD_SCHEMA",
              "Invalid GOV.UK FCDO Content API payload after redirect",
            );
          }
        }
      }

      if (res.data.schema_name !== undefined && res.data.schema_name !== "travel_advice") {
        throw new UpstreamError(
          "GOVUK_FCDO",
          "FCDO_BAD_SCHEMA",
          `Unexpected GOV.UK FCDO schema_name '${String(res.data.schema_name)}'`,
        );
      }

      const details = isPlainObject(res.data.details) ? res.data.details : null;
      if (
        !details ||
        !Array.isArray(details.alert_status) ||
        !Array.isArray(details.parts)
      ) {
        throw new UpstreamError(
          "GOVUK_FCDO",
          "FCDO_BAD_SCHEMA",
          "Invalid GOV.UK FCDO Content API payload",
        );
      }

      const alertStatus = details.alert_status.filter(
        (s): s is string => typeof s === "string" && s.trim().length > 0,
      );
      if (details.alert_status.length > 0 && alertStatus.length === 0) {
        throw new UpstreamError(
          "GOVUK_FCDO",
          "FCDO_BAD_SCHEMA",
          "Invalid GOV.UK FCDO alert_status entries",
        );
      }

      const parts = details.parts as Array<{ slug?: unknown; body?: unknown }>;
      const partMap = new Map<string, string | null>();
      for (const p of parts) {
        if (typeof p?.slug === "string" && p.slug.trim().length > 0) {
          partMap.set(p.slug, stripHtmlSnippet(p.body, 220));
        }
      }
      if (partMap.size === 0 && alertStatus.length === 0) {
        throw new UpstreamError(
          "GOVUK_FCDO",
          "FCDO_BAD_SCHEMA",
          "GOV.UK FCDO payload missing both advisory parts and alert status",
        );
      }

      const updatedAt =
        typeof details.updated_at === "string"
          ? details.updated_at
          : typeof res.data.public_updated_at === "string"
            ? res.data.public_updated_at
            : null;

      const latestUpdateNote =
        typeof details.change_description === "string" && details.change_description.trim()
          ? details.change_description.trim().replace(/\s+/g, " ").slice(0, 260)
          : null;

      return {
        status: "ok",
        data: {
          slug: resolvedSlug,
          alertStatus,
          updatedAt,
          latestUpdateNote,
          highlights: {
            warnings_and_insurance:
              partMap.get("warnings-and-insurance") ?? partMap.get("summary") ?? null,
            entry_requirements: partMap.get("entry-requirements") ?? null,
            safety_and_security: partMap.get("safety-and-security") ?? null,
            health: partMap.get("health") ?? null,
          },
        },
      };
    },
  });

  if (value.status === "not_found") {
    return { status: "not_found", cacheHit };
  }
  return { status: "ok", data: value.data, cacheHit };
}
