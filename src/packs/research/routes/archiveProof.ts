import type { Context } from "hono";
import { type BoundedTtlCache, isolateCache } from "../../../lib/cache";
import { UpstreamError } from "../../../lib/http";
import { createWaitUntil } from "../../../middleware/telemetry";
import type { AppBindings } from "../../../types";
import { fetchWaybackProofBundle } from "../providers/archiveProof";
import { computeArchiveProof, parseArchiveProofInput } from "../services/archiveProof";

export interface ArchiveProofDeps {
  cache?: BoundedTtlCache;
  fetchImpl?: typeof fetch;
  nowMs?: () => number;
}

export function createArchiveProofHandler(deps: ArchiveProofDeps = {}) {
  const cache = deps.cache ?? isolateCache;
  const fetchImpl = deps.fetchImpl ?? fetch;
  const nowProvider = deps.nowMs ?? (() => Date.now());

  return async (c: Context<AppBindings>) => {
    const parsed = parseArchiveProofInput({
      url: c.req.query("url"),
      timestamp: c.req.query("timestamp"),
    });

    if (!parsed.ok) {
      c.set("cache_status", "NONE");
      c.set("upstream_error", "INVALID_URL");
      return c.json({ error: "INVALID_URL", message: parsed.error }, 400);
    }

    const input = parsed.value;
    c.set("query_target", input.normalizedTargetUrl);
    const waitUntil = createWaitUntil(c);

    try {
      const { data, cacheHit } = await fetchWaybackProofBundle(
        input.normalizedTargetUrl,
        input.timestampCompact,
        cache,
        fetchImpl,
        waitUntil,
      );
      c.set("cache_status", cacheHit ? "HIT" : "MISS");
      const body = computeArchiveProof(input, data, nowProvider());
      c.set("upstream_source", body.metadata.sources.join(","));
      return c.json(body, 200);
    } catch (err) {
      const code = err instanceof UpstreamError ? err.code : "ARCHIVE_PROOF_ERROR";
      c.set("cache_status", "MISS");
      c.set("upstream_error", code);
      return c.json(
        {
          error: "UPSTREAM_UNAVAILABLE",
          upstream_error: code,
          message:
            "Internet Archive Wayback/CDX service is temporarily unavailable; refusing to report URL as unarchived. Payment was not settled.",
        },
        502,
      );
    }
  };
}

export const archiveProofHandler = createArchiveProofHandler();
