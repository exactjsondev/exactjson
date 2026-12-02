import { RESEARCH_DISCLAIMER } from "../../../config/catalog/research";
import type { ValidationResult } from "../../../lib/validation";
import {
  type CdxCaptureRow,
  WAYBACK_EARLIEST_CDX_LIMIT,
  WAYBACK_RECENT_CDX_LIMIT,
  type WaybackProofBundle,
} from "../providers/archiveProof";

export type ArchiveContinuityVerdict =
  | "ESTABLISHED_HISTORY"
  | "RECENT_FIRST_SEEN"
  | "DORMANT_GAP_DETECTED"
  | "UNARCHIVED";

export interface ParsedArchiveProofInput {
  normalizedTargetUrl: string;
  hostname: string;
  timestampCompact: string | null;
  requestedTimestamp: string | null;
}

const PUBLIC_HOSTNAME_RE =
  /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/;
const BLOCKED_TLDS = new Set([
  "localhost",
  "local",
  "internal",
  "onion",
  "invalid",
  "test",
  "example",
  "arpa",
]);
const COMPACT_TS_RE = /^(\d{4})(\d{2})(\d{2})(?:(\d{2})(\d{2})(\d{2}))?$/;
const ISO_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/;

export function parseArchiveProofInput(query: {
  url?: string;
  timestamp?: string;
}): ValidationResult<ParsedArchiveProofInput> {
  if (!query.url?.trim()) {
    return {
      ok: false,
      error: "Query parameter 'url' is required (public URL or domain, e.g., stripe.com or https://stripe.com/pricing).",
    };
  }
  const rawUrl = query.url.trim();
  if (rawUrl.length > 512 || /[\u0000-\u0020\u007f\\]/.test(rawUrl)) {
    return { ok: false, error: "Invalid 'url' parameter." };
  }

  const withScheme = /^[a-zA-Z][a-zA-Z0-9+.-]*:\/\//.test(rawUrl) ? rawUrl : `https://${rawUrl}`;
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(withScheme);
  } catch {
    return { ok: false, error: "Invalid 'url' format." };
  }

  if (parsedUrl.protocol !== "https:" && parsedUrl.protocol !== "http:") {
    return { ok: false, error: "Only http:// and https:// public URLs are supported." };
  }
  if (parsedUrl.username || parsedUrl.password || parsedUrl.port) {
    return {
      ok: false,
      error: "URL must not include credentials or non-standard ports.",
    };
  }

  const host = parsedUrl.hostname.toLowerCase().replace(/\.$/, "");
  if (!PUBLIC_HOSTNAME_RE.test(host)) {
    return {
      ok: false,
      error: "URL hostname must be a valid public domain name (IP literals and private hosts are rejected).",
    };
  }
  const tld = host.split(".").pop() ?? "";
  if (BLOCKED_TLDS.has(tld) || BLOCKED_TLDS.has(host)) {
    return { ok: false, error: `Reserved or internal hostname '${host}' cannot be queried.` };
  }

  let timestampCompact: string | null = null;
  let requestedTimestamp: string | null = null;
  if (query.timestamp !== undefined && query.timestamp.trim().length > 0) {
    const rawTs = query.timestamp.trim();
    const isoMatch = ISO_DATE_RE.exec(rawTs);
    const compactMatch = COMPACT_TS_RE.exec(rawTs);
    if (isoMatch) {
      const y = Number.parseInt(isoMatch[1]!, 10);
      const mo = Number.parseInt(isoMatch[2]!, 10);
      const d = Number.parseInt(isoMatch[3]!, 10);
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (
        y < 1996 ||
        y > 2100 ||
        dt.getUTCFullYear() !== y ||
        dt.getUTCMonth() !== mo - 1 ||
        dt.getUTCDate() !== d
      ) {
        return { ok: false, error: "Parameter 'timestamp' must be a valid date between 1996 and 2100." };
      }
      timestampCompact = `${isoMatch[1]!}${isoMatch[2]!}${isoMatch[3]!}120000`;
      requestedTimestamp = rawTs;
    } else if (compactMatch) {
      const y = Number.parseInt(compactMatch[1]!, 10);
      const mo = Number.parseInt(compactMatch[2]!, 10);
      const d = Number.parseInt(compactMatch[3]!, 10);
      const hh = compactMatch[4] !== undefined ? Number.parseInt(compactMatch[4], 10) : 12;
      const mi = compactMatch[5] !== undefined ? Number.parseInt(compactMatch[5], 10) : 0;
      const ss = compactMatch[6] !== undefined ? Number.parseInt(compactMatch[6], 10) : 0;
      const dt = new Date(Date.UTC(y, mo - 1, d));
      if (
        y < 1996 ||
        y > 2100 ||
        dt.getUTCFullYear() !== y ||
        dt.getUTCMonth() !== mo - 1 ||
        dt.getUTCDate() !== d ||
        hh > 23 ||
        mi > 59 ||
        ss > 59
      ) {
        return {
          ok: false,
          error:
            "Parameter 'timestamp' must be a valid UTC date/time between 1996 and 2100 (hh<=23, mm<=59, ss<=59).",
        };
      }
      timestampCompact = rawTs.length === 8 ? `${rawTs}120000` : rawTs;
      requestedTimestamp = rawTs;
    } else {
      return {
        ok: false,
        error: "Invalid 'timestamp' parameter (expected YYYY-MM-DD or YYYYMMDD[hhmmss], e.g., 2023-06-15).",
      };
    }
  }

  parsedUrl.hash = "";
  const normalizedPath = parsedUrl.pathname === "/" && !parsedUrl.search ? "" : `${parsedUrl.pathname}${parsedUrl.search}`;
  const normalizedTargetUrl = `${host}${normalizedPath}`;

  return {
    ok: true,
    value: {
      normalizedTargetUrl,
      hostname: host,
      timestampCompact,
      requestedTimestamp,
    },
  };
}

function dedupeCaptures(rows: readonly CdxCaptureRow[]): CdxCaptureRow[] {
  const map = new Map<string, CdxCaptureRow>();
  for (const r of rows) {
    if (!map.has(r.timestamp)) {
      map.set(r.timestamp, r);
    }
  }
  return Array.from(map.values()).sort(
    (a, b) => Date.parse(a.isoTimestamp) - Date.parse(b.isoTimestamp),
  );
}

function maxAdjacentGapDays(rows: readonly CdxCaptureRow[]): number | null {
  let maxGap: number | null = null;
  for (let i = 1; i < rows.length; i += 1) {
    const prevMs = Date.parse(rows[i - 1]!.isoTimestamp);
    const currMs = Date.parse(rows[i]!.isoTimestamp);
    if (Number.isFinite(prevMs) && Number.isFinite(currMs) && currMs >= prevMs) {
      const gap = Math.floor((currMs - prevMs) / 86_400_000);
      if (maxGap === null || gap > maxGap) {
        maxGap = gap;
      }
    }
  }
  return maxGap;
}

export function computeArchiveProof(
  input: ParsedArchiveProofInput,
  bundle: WaybackProofBundle,
  nowMs: number,
) {
  const combined = dedupeCaptures([...bundle.earliestCaptures, ...bundle.recentCaptures]);
  const hasCdx = combined.length > 0;
  const archived = hasCdx || bundle.closest !== null;

  const flags: string[] = [];

  if (!archived) {
    flags.push("NO_WAYBACK_CAPTURES_FOUND");
    return {
      query: {
        target_url: input.normalizedTargetUrl,
        hostname: input.hostname,
        requested_timestamp: input.requestedTimestamp,
      },
      archived: false,
      continuity_verdict: "UNARCHIVED" as ArchiveContinuityVerdict,
      flags,
      history_summary: {
        first_seen_at: null,
        last_seen_at: null,
        archive_age_days: null,
        days_since_last_capture: null,
        sampled_capture_count: 0,
        unique_content_digests: 0,
        content_changed_over_time: null,
        max_sampled_gap_days: null,
        http_200_count: 0,
        redirect_3xx_count: 0,
        error_4xx_5xx_count: 0,
      },
      closest_snapshot: null,
      earliest_capture: null,
      latest_capture: null,
      sampled_captures: [],
      metadata: {
        fetched_at: new Date(nowMs).toISOString(),
        sources: ["internet_archive_wayback", "wayback_cdx"],
        disclaimer: RESEARCH_DISCLAIMER,
      },
    };
  }

  const earliest = hasCdx ? combined[0]! : null;
  const latest = hasCdx ? combined[combined.length - 1]! : null;

  const firstSeenIso = earliest?.isoTimestamp ?? bundle.closest?.isoTimestamp ?? null;
  const lastSeenIso = latest?.isoTimestamp ?? bundle.closest?.isoTimestamp ?? null;

  const firstMs = firstSeenIso ? Date.parse(firstSeenIso) : Number.NaN;
  const lastMs = lastSeenIso ? Date.parse(lastSeenIso) : Number.NaN;

  const MAX_CLOCK_SKEW_MS = 10 * 60_000;
  const archiveAgeDays =
    Number.isFinite(firstMs) && firstMs <= nowMs + MAX_CLOCK_SKEW_MS
      ? Math.max(0, Math.floor((nowMs - firstMs) / 86_400_000))
      : null;
  const daysSinceLastCapture =
    Number.isFinite(lastMs) && lastMs <= nowMs + MAX_CLOCK_SKEW_MS
      ? Math.max(0, Math.floor((nowMs - lastMs) / 86_400_000))
      : null;

  const digests = new Set(combined.map((r) => r.digest).filter((d) => d.length > 0));
  const contentChanged =
    earliest && latest && earliest.digest && latest.digest
      ? earliest.digest !== latest.digest
      : null;

  // Detect multi-year dormancy / resurrection gaps across contiguous CDX windows without
  // confusing the pagination hole between capped earliest (limit=5) and recent (limit=-10) slices.
  const sortedEarliest = dedupeCaptures(bundle.earliestCaptures);
  const sortedRecent = dedupeCaptures(bundle.recentCaptures);
  const windowsMeetOrExhaust =
    bundle.earliestCaptures.length < WAYBACK_EARLIEST_CDX_LIMIT ||
    bundle.recentCaptures.length < WAYBACK_RECENT_CDX_LIMIT ||
    (sortedEarliest.length > 0 &&
      sortedRecent.length > 0 &&
      Date.parse(sortedEarliest[sortedEarliest.length - 1]!.isoTimestamp) >=
        Date.parse(sortedRecent[0]!.isoTimestamp));

  const candidateGaps = [
    maxAdjacentGapDays(sortedEarliest),
    maxAdjacentGapDays(sortedRecent),
    windowsMeetOrExhaust ? maxAdjacentGapDays(combined) : null,
  ].filter((g): g is number => g !== null);
  const maxRecentGapDays = candidateGaps.length > 0 ? Math.max(...candidateGaps) : null;

  let http200 = 0;
  let redirect3xx = 0;
  let err4xx5xx = 0;
  for (const r of combined) {
    if (r.statusCode !== null) {
      if (r.statusCode >= 200 && r.statusCode < 300) http200 += 1;
      else if (r.statusCode >= 300 && r.statusCode < 400) redirect3xx += 1;
      else if (r.statusCode >= 400) err4xx5xx += 1;
    }
  }

  let verdict: ArchiveContinuityVerdict = "ESTABLISHED_HISTORY";
  if (archiveAgeDays !== null && archiveAgeDays < 90) {
    verdict = "RECENT_FIRST_SEEN";
    flags.push("FIRST_ARCHIVED_UNDER_90D");
  } else if (maxRecentGapDays !== null && maxRecentGapDays >= 730) {
    verdict = "DORMANT_GAP_DETECTED";
    flags.push("MULTI_YEAR_CAPTURE_GAP_RESURRECTION_RISK");
  }

  if (daysSinceLastCapture !== null && daysSinceLastCapture > 365) {
    flags.push("STALE_LAST_CAPTURE_OVER_1Y");
  }
  if (contentChanged === true) {
    flags.push("CONTENT_DIGEST_CHANGED_SINCE_FIRST_CAPTURE");
  }

  const formatRow = (r: CdxCaptureRow) => {
    const safeOriginal =
      r.originalUrl &&
      /^https?:\/\//i.test(r.originalUrl) &&
      !/[\u0000-\u0020\u007f]/.test(r.originalUrl)
        ? r.originalUrl
        : `https://${input.normalizedTargetUrl}`;
    return {
      captured_at: r.isoTimestamp,
      status_code: r.statusCode,
      mime_type: r.mimeType,
      sha1_base32_digest: r.digest || null,
      byte_length: r.byteLength,
      archive_url: `https://web.archive.org/web/${r.timestamp}/${safeOriginal}`,
    };
  };

  return {
    query: {
      target_url: input.normalizedTargetUrl,
      hostname: input.hostname,
      requested_timestamp: input.requestedTimestamp,
    },
    archived: true,
    continuity_verdict: verdict,
    flags,
    history_summary: {
      first_seen_at: firstSeenIso,
      last_seen_at: lastSeenIso,
      archive_age_days: archiveAgeDays,
      days_since_last_capture: daysSinceLastCapture,
      sampled_capture_count: combined.length,
      unique_content_digests: digests.size,
      content_changed_over_time: contentChanged,
      max_sampled_gap_days: maxRecentGapDays,
      http_200_count: http200,
      redirect_3xx_count: redirect3xx,
      error_4xx_5xx_count: err4xx5xx,
    },
    closest_snapshot: bundle.closest
      ? {
          captured_at: bundle.closest.isoTimestamp,
          status_code: bundle.closest.status,
          archive_url: bundle.closest.archiveUrl,
        }
      : null,
    earliest_capture: earliest ? formatRow(earliest) : null,
    latest_capture: latest ? formatRow(latest) : null,
    sampled_captures: (combined.length <= 8
      ? combined
      : [...combined.slice(0, 4), ...combined.slice(-4)]
    ).map(formatRow),
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources: ["internet_archive_wayback", "wayback_cdx"],
      disclaimer: RESEARCH_DISCLAIMER,
    },
  };
}
