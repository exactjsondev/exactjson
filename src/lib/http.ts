import { AsyncLocalStorage } from "node:async_hooks";
import { USER_AGENT } from "../config/catalog";

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 4500;
export const DEFAULT_UPSTREAM_RETRY_DELAY_MS = 150;
export const MAX_RETRY_TIMEOUT_MS = 4000;
export const DEFAULT_UPSTREAM_HANDLER_BUDGET_MS = 10_000;
export const DEFAULT_REQUEST_UPSTREAM_BUDGET_MS = 12_000;
export const MIN_UPSTREAM_TIMEOUT_MS = 100;
const MAX_UPSTREAM_TIMEOUT_MS = 30_000;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export type RedirectPolicy = "error" | "same-origin" | "validated";

const upstreamDeadlineStorage = new AsyncLocalStorage<number>();

/**
 * Bounds cumulative upstream wall-clock time within the async call tree.
 * Nested budgets tighten (never extend) any outer deadline.
 */
export function runWithUpstreamBudget<T>(budgetMs: number, fn: () => Promise<T>): Promise<T> {
  const clampedBudgetMs = clampFiniteInt(
    budgetMs,
    DEFAULT_UPSTREAM_HANDLER_BUDGET_MS,
    MIN_UPSTREAM_TIMEOUT_MS,
    MAX_UPSTREAM_TIMEOUT_MS,
  );
  const candidateDeadlineMs = Date.now() + clampedBudgetMs;
  const outerDeadlineMs = upstreamDeadlineStorage.getStore();
  const effectiveDeadlineMs =
    outerDeadlineMs !== undefined
      ? Math.min(outerDeadlineMs, candidateDeadlineMs)
      : candidateDeadlineMs;
  return upstreamDeadlineStorage.run(effectiveDeadlineMs, fn);
}

/**
 * Runs an async operation under a fresh standalone upstream deadline, ignoring
 * any narrower outer caller deadline so shared singleflight cache fills are
 * not aborted by one expiring caller while still staying bounded.
 */
export function runWithStandaloneUpstreamBudget<T>(
  budgetMs: number,
  fn: () => Promise<T>,
): Promise<T> {
  const clampedBudgetMs = clampFiniteInt(
    budgetMs,
    DEFAULT_UPSTREAM_HANDLER_BUDGET_MS,
    MIN_UPSTREAM_TIMEOUT_MS,
    MAX_UPSTREAM_TIMEOUT_MS,
  );
  return upstreamDeadlineStorage.run(Date.now() + clampedBudgetMs, fn);
}

export function getRemainingUpstreamBudgetMs(): number | null {
  const deadlineMs = upstreamDeadlineStorage.getStore();
  if (deadlineMs === undefined) {
    return null;
  }
  return deadlineMs - Date.now();
}

export function hasRemainingUpstreamBudget(minRequiredMs: number): boolean {
  const remainingMs = getRemainingUpstreamBudgetMs();
  if (remainingMs === null) {
    return true;
  }
  return remainingMs >= minRequiredMs;
}

/**
 * Races an awaited promise (such as a shared singleflight cache fill) against
 * the current caller's own upstream deadline without cancelling the shared
 * underlying promise for other callers.
 */
export function raceWithCallerUpstreamBudget<T>(promise: Promise<T>): Promise<T> {
  const remainingMs = getRemainingUpstreamBudgetMs();
  if (remainingMs === null) {
    return promise;
  }
  if (remainingMs < 1) {
    void promise.catch(() => {});
    return Promise.reject(
      new UpstreamError(
        "UPSTREAM",
        "UPSTREAM_BUDGET_TIMEOUT",
        "Request upstream deadline exceeded",
        null,
      ),
    );
  }
  let timer: ReturnType<typeof setTimeout> | undefined;
  const timeoutPromise = new Promise<never>((_resolve, reject) => {
    timer = setTimeout(() => {
      reject(
        new UpstreamError(
          "UPSTREAM",
          "UPSTREAM_BUDGET_TIMEOUT",
          "Request upstream deadline exceeded",
          null,
        ),
      );
    }, Math.trunc(remainingMs));
  });
  return Promise.race([promise, timeoutPromise]).finally(() => {
    if (timer !== undefined) {
      clearTimeout(timer);
    }
  });
}

function resolveAttemptBudgetMs(desiredTimeoutMs: number, provider: UpstreamProviderId): number {
  const deadlineMs = upstreamDeadlineStorage.getStore();
  if (deadlineMs === undefined) {
    return desiredTimeoutMs;
  }
  const remainingMs = deadlineMs - Date.now();
  if (remainingMs < MIN_UPSTREAM_TIMEOUT_MS) {
    throw new UpstreamError(
      provider,
      `${provider}_TIMEOUT`,
      `${provider} exceeded request upstream deadline`,
      null,
    );
  }
  return Math.max(MIN_UPSTREAM_TIMEOUT_MS, Math.min(desiredTimeoutMs, Math.trunc(remainingMs)));
}

function hasRemainingRetryBudget(retryDelayMs: number): boolean {
  const deadlineMs = upstreamDeadlineStorage.getStore();
  if (deadlineMs === undefined) {
    return true;
  }
  return deadlineMs - Date.now() >= retryDelayMs + MIN_UPSTREAM_TIMEOUT_MS;
}

function isAbortLikeError(err: unknown): boolean {
  return err instanceof Error && (err.name === "AbortError" || err.name === "TimeoutError");
}

function clampFiniteInt(
  value: number | undefined,
  fallback: number,
  min: number,
  max: number,
): number {
  const base = value !== undefined && Number.isFinite(value) ? value : fallback;
  return Math.max(min, Math.min(max, Math.trunc(base)));
}

function isRetryableUpstreamError(err: UpstreamError): boolean {
  return (
    err.code.endsWith("_TIMEOUT") ||
    err.code.endsWith("_5XX") ||
    err.code.endsWith("_NETWORK_ERROR")
  );
}

function sleepMs(ms: number): Promise<void> {
  if (!Number.isFinite(ms) || ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const POST_DOWNGRADE_STATUSES = new Set([301, 302, 303]);
const CROSS_ORIGIN_SENSITIVE_HEADERS = new Set([
  "authorization",
  "cookie",
  "proxy-authorization",
]);

function stripSensitiveRedirectHeaders(headers: Record<string, string>): Record<string, string> {
  const sanitized: Record<string, string> = {};
  for (const [key, value] of Object.entries(headers)) {
    if (!CROSS_ORIGIN_SENSITIVE_HEADERS.has(key.toLowerCase())) {
      sanitized[key] = value;
    }
  }
  return sanitized;
}

function cancelResponseBody(response: Response): void {
  try {
    void response.body?.cancel().catch(() => {});
  } catch {
    // Ignore cancellation errors on already-closed or synthetic streams
  }
}

async function fetchWithRedirectPolicy(
  url: string,
  options: {
    provider: UpstreamProviderId;
    method: "GET" | "POST";
    headers: Record<string, string>;
    body?: string;
    signal: AbortSignal;
    redirectPolicy: RedirectPolicy;
    maxRedirects?: number;
    validateRedirectUrl?: (url: string) => string | null;
    fetchImpl: typeof fetch;
  },
): Promise<Response> {
  const {
    provider,
    method,
    headers,
    body,
    signal,
    redirectPolicy,
    validateRedirectUrl,
    fetchImpl,
  } = options;
  const maxRedirects =
    options.maxRedirects ?? (redirectPolicy === "validated" ? 3 : 2);

  let currentUrl = url;
  let currentHeaders = headers;
  for (let hop = 0; ; hop += 1) {
    const response = await fetchImpl(currentUrl, {
      method,
      headers: currentHeaders,
      body,
      signal,
      redirect: "manual",
    });

    if (!REDIRECT_STATUSES.has(response.status)) {
      return response;
    }

    cancelResponseBody(response);

    if (redirectPolicy === "error") {
      throw new UpstreamError(
        provider,
        `${provider}_REDIRECT_BLOCKED`,
        `${provider} redirect blocked (HTTP ${response.status})`,
        response.status,
      );
    }

    if (method === "POST" && POST_DOWNGRADE_STATUSES.has(response.status)) {
      throw new UpstreamError(
        provider,
        `${provider}_REDIRECT_BLOCKED`,
        `${provider} POST redirect downgrade blocked (HTTP ${response.status})`,
        response.status,
      );
    }

    if (hop >= maxRedirects) {
      throw new UpstreamError(
        provider,
        `${provider}_TOO_MANY_REDIRECTS`,
        `${provider} exceeded maximum redirect hops (${maxRedirects})`,
        response.status,
      );
    }

    const location = response.headers.get("location")?.trim();
    if (!location) {
      throw new UpstreamError(
        provider,
        `${provider}_BAD_REDIRECT`,
        `${provider} returned HTTP ${response.status} without Location header`,
        response.status,
      );
    }

    let currentParsed: URL;
    let nextParsed: URL;
    try {
      currentParsed = new URL(currentUrl);
      nextParsed = new URL(location, currentParsed);
    } catch {
      throw new UpstreamError(
        provider,
        `${provider}_BAD_REDIRECT`,
        `${provider} returned an invalid redirect URL`,
        response.status,
      );
    }

    if (nextParsed.protocol !== "https:" || nextParsed.username || nextParsed.password) {
      throw new UpstreamError(
        provider,
        `${provider}_REDIRECT_BLOCKED`,
        `${provider} redirect to non-HTTPS or credentialed URL blocked`,
        response.status,
      );
    }

    if (redirectPolicy === "same-origin") {
      if (nextParsed.origin !== currentParsed.origin) {
        throw new UpstreamError(
          provider,
          `${provider}_REDIRECT_BLOCKED`,
          `${provider} cross-origin redirect blocked`,
          response.status,
        );
      }
      currentUrl = nextParsed.toString();
      continue;
    }

    const validated = validateRedirectUrl ? validateRedirectUrl(nextParsed.toString()) : null;
    if (!validated) {
      throw new UpstreamError(
        provider,
        `${provider}_REDIRECT_BLOCKED`,
        `${provider} redirect target failed URL validation`,
        response.status,
      );
    }
    let validatedOrigin: string;
    try {
      validatedOrigin = new URL(validated).origin;
    } catch {
      throw new UpstreamError(
        provider,
        `${provider}_REDIRECT_BLOCKED`,
        `${provider} redirect target failed URL validation`,
        response.status,
      );
    }
    if (validatedOrigin !== currentParsed.origin) {
      currentHeaders = stripSensitiveRedirectHeaders(currentHeaders);
    }
    currentUrl = validated;
  }
}

async function readResponseTextWithLimit(
  response: Response,
  maxBytes: number,
  provider: UpstreamProviderId,
): Promise<string> {
  const contentLengthHeader = response.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredBytes = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredBytes) && declaredBytes > maxBytes) {
      cancelResponseBody(response);
      throw new UpstreamError(
        provider,
        `${provider}_BODY_TOO_LARGE`,
        `${provider} response exceeded ${maxBytes} byte limit`,
        response.status,
      );
    }
  }

  if (response.body) {
    const reader = response.body.getReader();
    const chunks: Uint8Array[] = [];
    let totalBytes = 0;

    while (true) {
      const { done, value } = await reader.read();
      if (done) break;
      if (!value || value.byteLength === 0) continue;

      totalBytes += value.byteLength;
      if (totalBytes > maxBytes) {
        await reader.cancel().catch(() => {});
        throw new UpstreamError(
          provider,
          `${provider}_BODY_TOO_LARGE`,
          `${provider} response exceeded ${maxBytes} byte limit`,
          response.status,
        );
      }
      chunks.push(value);
    }

    const combined = new Uint8Array(totalBytes);
    let offset = 0;
    for (const chunk of chunks) {
      combined.set(chunk, offset);
      offset += chunk.byteLength;
    }
    return new TextDecoder().decode(combined);
  }

  const text = await response.text();
  if (new TextEncoder().encode(text).byteLength > maxBytes) {
    throw new UpstreamError(
      provider,
      `${provider}_BODY_TOO_LARGE`,
      `${provider} response exceeded ${maxBytes} byte limit`,
      response.status,
    );
  }
  return text;
}

export class UpstreamError extends Error {
  readonly code: string;
  readonly httpStatus: number | null;
  readonly provider: string;

  constructor(provider: string, code: string, message: string, httpStatus: number | null = null) {
    super(message);
    this.name = "UpstreamError";
    this.provider = provider;
    this.code = code;
    this.httpStatus = httpStatus;
  }
}

export type UpstreamProviderId =
  | "HYPERLIQUID"
  | "TREASURY"
  | "NYFED"
  | "DEPS_DEV"
  | "OSV"
  | "NPM_REGISTRY"
  | "PYPI"
  | "CRATES_IO"
  | "FIRST_EPSS"
  | "CISA_KEV"
  | "MITRE_CVE"
  | "CF_DOH"
  | "CF_SECURITY_DOH"
  | "IANA_RDAP"
  | "RDAP"
  | "ENDOFLIFE"
  | "HF_HUB"
  | "AWC"
  | "FAA_NAS"
  | "NOAA_SWPC"
  | "GDACS"
  | "USGS"
  | "NASA_EONET"
  | "MET_NORWAY"
  | "US_CENSUS"
  | "EPA_TRI"
  | "GOVUK_FCDO"
  | "NASA_POWER"
  | "NOAA_COOPS"
  | "NOAA_NDBC"
  | "NOAA_WW3"
  | "MET_NORWAY_OCEAN"
  | "ENERGY_CHARTS"
  | "WORLDBANK"
  | "EU_VIES"
  | "GLEIF"
  | "WIKIDATA"
  | "SEC_EDGAR"
  | "USASPENDING"
  | "US_CPSC"
  | "OPENFDA"
  | "FEDERAL_REGISTER"
  | "CROSSREF"
  | "DATACITE"
  | "PUBCHEM"
  | "CLINICALTRIALS"
  | "RXNAV";

export interface FetchJsonOptions<T = unknown> {
  provider: UpstreamProviderId;
  method?: "GET" | "POST";
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  allow404?: boolean;
  empty204Value?: T;
  redirectPolicy?: RedirectPolicy;
  maxRedirects?: number;
  validateRedirectUrl?: (url: string) => string | null;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}

export type FetchJsonResult<T> =
  | { status: "ok"; data: T }
  | { status: "not_found" };

export async function fetchJsonWithTimeout<T>(
  url: string,
  options: FetchJsonOptions<T>
): Promise<FetchJsonResult<T>> {
  const {
    provider,
    method = "GET",
    body,
    headers: customHeaders,
    timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
    retries,
    retryDelayMs = DEFAULT_UPSTREAM_RETRY_DELAY_MS,
    allow404 = false,
    empty204Value,
    redirectPolicy = "same-origin",
    maxRedirects,
    validateRedirectUrl,
    maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
    fetchImpl = fetch,
  } = options;

  // Retry idempotent GET once on transient timeouts, 5xx, or socket resets; POST stays opt-in.
  const resolvedTimeoutMs = clampFiniteInt(
    timeoutMs,
    DEFAULT_UPSTREAM_TIMEOUT_MS,
    MIN_UPSTREAM_TIMEOUT_MS,
    MAX_UPSTREAM_TIMEOUT_MS,
  );
  const maxRetries = clampFiniteInt(retries, method === "GET" ? 1 : 0, 0, 2);
  const resolvedRetryDelayMs = clampFiniteInt(
    retryDelayMs,
    DEFAULT_UPSTREAM_RETRY_DELAY_MS,
    0,
    2000,
  );

  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Accept: "application/json",
    ...(customHeaders ?? {}),
  };

  let serializedBody: string | undefined;
  if (method === "POST" && body !== undefined) {
    headers["Content-Type"] = "application/json";
    serializedBody = JSON.stringify(body);
  }

  for (let attempt = 0; ; attempt += 1) {
    const baseAttemptTimeoutMs =
      attempt === 0 ? resolvedTimeoutMs : Math.min(resolvedTimeoutMs, MAX_RETRY_TIMEOUT_MS);
    const attemptTimeoutMs = resolveAttemptBudgetMs(baseAttemptTimeoutMs, provider);
    const attemptMaxRedirects =
      maxRedirects ?? (redirectPolicy === "validated" ? 3 : attempt === 0 ? 2 : 1);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);

    try {
      const response = await fetchWithRedirectPolicy(url, {
        provider,
        method,
        headers,
        body: serializedBody,
        signal: controller.signal,
        redirectPolicy,
        maxRedirects: attemptMaxRedirects,
        validateRedirectUrl,
        fetchImpl,
      });

      if (response.status === 404 && allow404) {
        cancelResponseBody(response);
        return { status: "not_found" };
      }

      if (response.status === 204 && empty204Value !== undefined) {
        cancelResponseBody(response);
        return { status: "ok", data: empty204Value };
      }

      if (!response.ok) {
        cancelResponseBody(response);
        const code =
          response.status === 403
            ? `${provider}_403`
            : response.status === 429
              ? `${provider}_429`
              : response.status >= 500
                ? `${provider}_5XX`
                : `${provider}_${response.status}`;

        throw new UpstreamError(
          provider,
          code,
          `${provider} returned HTTP ${response.status}`,
          response.status
        );
      }

      const rawText = await readResponseTextWithLimit(response, maxBytes, provider);
      try {
        const data = JSON.parse(rawText) as T;
        return { status: "ok", data };
      } catch {
        throw new UpstreamError(
          provider,
          `${provider}_BAD_JSON`,
          `${provider} returned invalid JSON`,
          response.status
        );
      }
    } catch (err) {
      const normalizedErr =
        err instanceof UpstreamError
          ? err
          : isAbortLikeError(err)
            ? new UpstreamError(
                provider,
                `${provider}_TIMEOUT`,
                `${provider} timed out after ${attemptTimeoutMs}ms`,
                null
              )
            : new UpstreamError(
                provider,
                `${provider}_NETWORK_ERROR`,
                `${provider} request failed`,
                null
              );

      if (
        attempt < maxRetries &&
        isRetryableUpstreamError(normalizedErr) &&
        hasRemainingRetryBudget(resolvedRetryDelayMs)
      ) {
        clearTimeout(timer);
        await sleepMs(resolvedRetryDelayMs);
        continue;
      }
      throw normalizedErr;
    } finally {
      clearTimeout(timer);
    }
  }
}

export interface FetchTextOptions {
  provider: UpstreamProviderId;
  headers?: Record<string, string>;
  timeoutMs?: number;
  retries?: number;
  retryDelayMs?: number;
  allow404?: boolean;
  allow204?: boolean;
  redirectPolicy?: RedirectPolicy;
  maxRedirects?: number;
  validateRedirectUrl?: (url: string) => string | null;
  maxBytes?: number;
  fetchImpl?: typeof fetch;
}

export async function fetchTextWithTimeout(
  url: string,
  options: FetchTextOptions
): Promise<FetchJsonResult<string>> {
  const {
    provider,
    headers: customHeaders,
    timeoutMs = DEFAULT_UPSTREAM_TIMEOUT_MS,
    retries = 1,
    retryDelayMs = DEFAULT_UPSTREAM_RETRY_DELAY_MS,
    allow404 = false,
    allow204 = false,
    redirectPolicy = "same-origin",
    maxRedirects,
    validateRedirectUrl,
    maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
    fetchImpl = fetch,
  } = options;

  const resolvedTimeoutMs = clampFiniteInt(
    timeoutMs,
    DEFAULT_UPSTREAM_TIMEOUT_MS,
    MIN_UPSTREAM_TIMEOUT_MS,
    MAX_UPSTREAM_TIMEOUT_MS,
  );
  const maxRetries = clampFiniteInt(retries, 1, 0, 2);
  const resolvedRetryDelayMs = clampFiniteInt(
    retryDelayMs,
    DEFAULT_UPSTREAM_RETRY_DELAY_MS,
    0,
    2000,
  );

  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Accept: "application/xml, text/xml, text/csv, text/plain, */*",
    ...(customHeaders ?? {}),
  };

  for (let attempt = 0; ; attempt += 1) {
    const baseAttemptTimeoutMs =
      attempt === 0 ? resolvedTimeoutMs : Math.min(resolvedTimeoutMs, MAX_RETRY_TIMEOUT_MS);
    const attemptTimeoutMs = resolveAttemptBudgetMs(baseAttemptTimeoutMs, provider);
    const attemptMaxRedirects =
      maxRedirects ?? (redirectPolicy === "validated" ? 3 : attempt === 0 ? 2 : 1);
    const controller = new AbortController();
    const timer = setTimeout(() => controller.abort(), attemptTimeoutMs);

    try {
      const response = await fetchWithRedirectPolicy(url, {
        provider,
        method: "GET",
        headers,
        signal: controller.signal,
        redirectPolicy,
        maxRedirects: attemptMaxRedirects,
        validateRedirectUrl,
        fetchImpl,
      });

      if (response.status === 404 && allow404) {
        cancelResponseBody(response);
        return { status: "not_found" };
      }

      if (response.status === 204 && allow204) {
        cancelResponseBody(response);
        return { status: "ok", data: "" };
      }

      if (!response.ok) {
        cancelResponseBody(response);
        const code =
          response.status === 403
            ? `${provider}_403`
            : response.status === 429
              ? `${provider}_429`
              : response.status >= 500
                ? `${provider}_5XX`
                : `${provider}_${response.status}`;

        throw new UpstreamError(
          provider,
          code,
          `${provider} returned HTTP ${response.status}`,
          response.status
        );
      }

      const data = await readResponseTextWithLimit(response, maxBytes, provider);
      return { status: "ok", data };
    } catch (err) {
      const normalizedErr =
        err instanceof UpstreamError
          ? err
          : isAbortLikeError(err)
            ? new UpstreamError(
                provider,
                `${provider}_TIMEOUT`,
                `${provider} timed out after ${attemptTimeoutMs}ms`,
                null
              )
            : new UpstreamError(
                provider,
                `${provider}_NETWORK_ERROR`,
                `${provider} request failed`,
                null
              );

      if (
        attempt < maxRetries &&
        isRetryableUpstreamError(normalizedErr) &&
        hasRemainingRetryBudget(resolvedRetryDelayMs)
      ) {
        clearTimeout(timer);
        await sleepMs(resolvedRetryDelayMs);
        continue;
      }
      throw normalizedErr;
    } finally {
      clearTimeout(timer);
    }
  }
}
