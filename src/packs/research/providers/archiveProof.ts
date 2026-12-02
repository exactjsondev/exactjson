import {
  type BoundedTtlCache,
  TTL_MS,
  isolateCache,
  withTwoTierCache,
} from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";

const WAYBACK_AVAILABLE_URL = "https://archive.org/wayback/available";
const WAYBACK_CDX_URL = "https://web.archive.org/cdx/search/cdx";
export const WAYBACK_EARLIEST_CDX_LIMIT = 5;
export const WAYBACK_RECENT_CDX_LIMIT = 10;

export interface WaybackClosestSnapshot {
  available: boolean;
  timestamp: string;
  isoTimestamp: string | null;
  status: number | null;
  archiveUrl: string;
}

export interface CdxCaptureRow {
  timestamp: string;
  isoTimestamp: string;
  originalUrl: string;
  mimeType: string;
  statusCode: number | null;
  digest: string;
  byteLength: number | null;
}

export interface WaybackProofBundle {
  closest: WaybackClosestSnapshot | null;
  earliestCaptures: readonly CdxCaptureRow[];
  recentCaptures: readonly CdxCaptureRow[];
}

const WAYBACK_TS_RE = /^(\d{4})(\d{2})(\d{2})(\d{2})(\d{2})(\d{2})$/;

export function parseWaybackTimestampToIso(rawTs: string): string | null {
  const m = WAYBACK_TS_RE.exec(rawTs.trim());
  if (!m) return null;
  const iso = `${m[1]!}-${m[2]!}-${m[3]!}T${m[4]!}:${m[5]!}:${m[6]!}Z`;
  const ms = Date.parse(iso);
  return Number.isFinite(ms) ? new Date(ms).toISOString() : null;
}

function isPlainObject(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === "object" && !Array.isArray(value);
}

export function parseCdxJsonRows(raw: unknown): CdxCaptureRow[] {
  if (!Array.isArray(raw)) {
    throw new UpstreamError("WAYBACK", "WAYBACK_CDX_BAD_SCHEMA", "Wayback CDX returned non-array JSON");
  }
  if (raw.length <= 1) {
    return [];
  }

  const header = raw[0];
  if (!Array.isArray(header)) {
    throw new UpstreamError("WAYBACK", "WAYBACK_CDX_BAD_SCHEMA", "Wayback CDX missing header row");
  }

  const colIndex = new Map<string, number>();
  header.forEach((col, idx) => {
    if (typeof col === "string") {
      colIndex.set(col.toLowerCase(), idx);
    }
  });

  const tsIdx = colIndex.get("timestamp") ?? 1;
  const origIdx = colIndex.get("original") ?? 2;
  const mimeIdx = colIndex.get("mimetype") ?? 3;
  const statusIdx = colIndex.get("statuscode") ?? 4;
  const digestIdx = colIndex.get("digest") ?? 5;
  const lenIdx = colIndex.get("length") ?? 6;

  const rows: CdxCaptureRow[] = [];
  for (let i = 1; i < raw.length; i += 1) {
    const item = raw[i];
    if (!Array.isArray(item)) continue;
    const rawTs = typeof item[tsIdx] === "string" ? item[tsIdx]!.trim() : "";
    const isoTs = parseWaybackTimestampToIso(rawTs);
    if (!isoTs) continue;

    const rawStatus = typeof item[statusIdx] === "string" ? item[statusIdx]!.trim() : "";
    const parsedStatus = /^\d{3}$/.test(rawStatus) ? Number.parseInt(rawStatus, 10) : null;
    const rawLen = typeof item[lenIdx] === "string" ? item[lenIdx]!.trim() : "";
    const parsedLen = /^\d+$/.test(rawLen) ? Number.parseInt(rawLen, 10) : null;

    rows.push({
      timestamp: rawTs,
      isoTimestamp: isoTs,
      originalUrl: typeof item[origIdx] === "string" ? item[origIdx]! : "",
      mimeType: typeof item[mimeIdx] === "string" ? item[mimeIdx]! : "unknown",
      statusCode: parsedStatus,
      digest: typeof item[digestIdx] === "string" ? item[digestIdx]! : "",
      byteLength: parsedLen,
    });
  }

  return rows;
}

function parseWaybackAvailable(
  raw: unknown,
  normalizedTargetUrl: string,
): WaybackClosestSnapshot | null {
  if (!isPlainObject(raw) || !isPlainObject(raw.archived_snapshots)) {
    throw new UpstreamError(
      "WAYBACK",
      "WAYBACK_AVAIL_BAD_SCHEMA",
      "Wayback availability missing archived_snapshots object",
    );
  }
  const snapshots = raw.archived_snapshots;
  const closest = isPlainObject(snapshots.closest) ? snapshots.closest : null;
  if (closest?.available !== true || typeof closest.timestamp !== "string") {
    return null;
  }

  const ts = closest.timestamp.trim();
  const isoTimestamp = parseWaybackTimestampToIso(ts);
  if (!isoTimestamp) {
    return null;
  }

  const rawStatus = typeof closest.status === "string" ? closest.status.trim() : "";
  const status = /^\d{3}$/.test(rawStatus) ? Number.parseInt(rawStatus, 10) : null;
  const rawArchiveUrl = typeof closest.url === "string" ? closest.url.trim() : "";
  const httpsCandidate = rawArchiveUrl.replace(
    /^http:\/\/web\.archive\.org\/web\//i,
    "https://web.archive.org/web/",
  );
  const safeArchiveUrl =
    /^https:\/\/web\.archive\.org\/web\/\d{8,14}/.test(httpsCandidate) &&
    !/[\u0000-\u0020\u007f]/.test(httpsCandidate)
      ? httpsCandidate
      : `https://web.archive.org/web/${ts}/https://${normalizedTargetUrl}`;

  return {
    available: true,
    timestamp: ts,
    isoTimestamp,
    status,
    archiveUrl: safeArchiveUrl,
  };
}

export async function fetchWaybackProofBundle(
  normalizedTargetUrl: string,
  targetTimestampCompact: string | null,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void,
): Promise<{ data: WaybackProofBundle; cacheHit: boolean }> {
  const cacheKey = `wayback:proof:v4:${normalizedTargetUrl}:${targetTimestampCompact ?? "latest"}`;

  const { value, cacheHit } = await withTwoTierCache<WaybackProofBundle>({
    key: cacheKey,
    ttlMs: TTL_MS.WEB_ARCHIVE_PROOF,
    cache,
    waitUntil,
    fetcher: async () => {
      const availParams = new URLSearchParams({ url: normalizedTargetUrl });
      if (targetTimestampCompact) {
        availParams.set("timestamp", targetTimestampCompact);
      }

      const cdxEarliestParams = new URLSearchParams({
        url: normalizedTargetUrl,
        output: "json",
        limit: String(WAYBACK_EARLIEST_CDX_LIMIT),
        collapse: "timestamp:6",
      });

      const cdxRecentParams = new URLSearchParams({
        url: normalizedTargetUrl,
        output: "json",
        limit: `-${WAYBACK_RECENT_CDX_LIMIT}`,
        collapse: "timestamp:6",
      });

      const [availRes, earliestRes, recentRes] = await Promise.all([
        fetchJsonWithTimeout<unknown>(`${WAYBACK_AVAILABLE_URL}?${availParams.toString()}`, {
          provider: "WAYBACK",
          timeoutMs: 4500,
          redirectPolicy: "same-origin",
          maxBytes: 64 * 1024,
          fetchImpl,
        }),
        fetchJsonWithTimeout<unknown>(`${WAYBACK_CDX_URL}?${cdxEarliestParams.toString()}`, {
          provider: "WAYBACK",
          timeoutMs: 4500,
          redirectPolicy: "same-origin",
          maxBytes: 128 * 1024,
          fetchImpl,
        }),
        fetchJsonWithTimeout<unknown>(`${WAYBACK_CDX_URL}?${cdxRecentParams.toString()}`, {
          provider: "WAYBACK",
          timeoutMs: 4500,
          redirectPolicy: "same-origin",
          maxBytes: 128 * 1024,
          fetchImpl,
        }),
      ]);

      if (
        availRes.status !== "ok" ||
        earliestRes.status !== "ok" ||
        recentRes.status !== "ok"
      ) {
        throw new UpstreamError("WAYBACK", "WAYBACK_UNAVAILABLE", "Wayback Machine API unavailable");
      }

      return {
        closest: parseWaybackAvailable(availRes.data, normalizedTargetUrl),
        earliestCaptures: parseCdxJsonRows(earliestRes.data),
        recentCaptures: parseCdxJsonRows(recentRes.data),
      };
    },
  });

  return { data: value, cacheHit };
}
