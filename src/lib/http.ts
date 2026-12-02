import { USER_AGENT } from "../config/catalog";

export const DEFAULT_UPSTREAM_TIMEOUT_MS = 3500;
export const DEFAULT_MAX_RESPONSE_BYTES = 2 * 1024 * 1024;
export type RedirectPolicy = "error" | "same-origin" | "validated";

const REDIRECT_STATUSES = new Set([301, 302, 303, 307, 308]);
const POST_DOWNGRADE_STATUSES = new Set([301, 302, 303]);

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
  for (let hop = 0; ; hop += 1) {
    const response = await fetchImpl(currentUrl, {
      method,
      headers,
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
  | "RUGCHECK"
  | "GOPLUS"
  | "HONEYPOT_IS"
  | "DEXSCREENER"
  | "GECKOTERMINAL"
  | "JUPITER"
  | "DEFILLAMA_COINS"
  | "KYBERSWAP"
  | "HYPERLIQUID"
  | "DYDX"
  | "KRAKEN"
  | "POLYMARKET"
  | "KALSHI"
  | "DERIBIT"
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
  | "STATUSPAGE"
  | "ENDOFLIFE"
  | "HF_HUB"
  | "OONI"
  | "AWC"
  | "FAA_NAS"
  | "NOAA_SWPC"
  | "CELESTRAK"
  | "GDACS"
  | "USGS"
  | "NASA_EONET"
  | "MET_NORWAY"
  | "US_CENSUS"
  | "EPA_TRI"
  | "GOVUK_FCDO"
  | "NAGER_DATE"
  | "NASA_POWER"
  | "FRANKFURTER"
  | "WORLDBANK"
  | "EU_VIES"
  | "GLEIF"
  | "WIKIDATA"
  | "SEC_EDGAR"
  | "USASPENDING"
  | "US_CPSC"
  | "OPENFDA"
  | "CROSSREF"
  | "DATACITE"
  | "PUBCHEM"
  | "CLINICALTRIALS"
  | "RXNAV"
  | "BIS"
  | "ECB"
  | "BOC"
  | "MDN_OBSERVATORY"
  | "DEFILLAMA_STABLES"
  | "EVM_RPC"
  | "WAYBACK"
  | "FEDERAL_REGISTER"
  | "NOAA_COOPS"
  | "NOAA_NDBC"
  | "NOAA_WW3"
  | "MET_NORWAY_OCEAN"
  | "UK_CARBON"
  | "ENERGY_CHARTS";

export interface FetchJsonOptions<T = unknown> {
  provider: UpstreamProviderId;
  method?: "GET" | "POST";
  body?: unknown;
  headers?: Record<string, string>;
  timeoutMs?: number;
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
    allow404 = false,
    empty204Value,
    redirectPolicy = "same-origin",
    maxRedirects,
    validateRedirectUrl,
    maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
    fetchImpl = fetch,
  } = options;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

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

  try {
    const response = await fetchWithRedirectPolicy(url, {
      provider,
      method,
      headers,
      body: serializedBody,
      signal: controller.signal,
      redirectPolicy,
      maxRedirects,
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
    if (err instanceof UpstreamError) {
      throw err;
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new UpstreamError(
        provider,
        `${provider}_TIMEOUT`,
        `${provider} timed out after ${timeoutMs}ms`,
        null
      );
    }
    throw new UpstreamError(
      provider,
      `${provider}_NETWORK_ERROR`,
      `${provider} request failed`,
      null
    );
  } finally {
    clearTimeout(timer);
  }
}

export interface FetchTextOptions {
  provider: UpstreamProviderId;
  headers?: Record<string, string>;
  timeoutMs?: number;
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
    allow404 = false,
    allow204 = false,
    redirectPolicy = "same-origin",
    maxRedirects,
    validateRedirectUrl,
    maxBytes = DEFAULT_MAX_RESPONSE_BYTES,
    fetchImpl = fetch,
  } = options;

  const controller = new AbortController();
  const timer = setTimeout(() => controller.abort(), timeoutMs);

  const headers: Record<string, string> = {
    "User-Agent": USER_AGENT,
    Accept: "application/xml, text/xml, text/csv, text/plain, */*",
    ...(customHeaders ?? {}),
  };

  try {
    const response = await fetchWithRedirectPolicy(url, {
      provider,
      method: "GET",
      headers,
      signal: controller.signal,
      redirectPolicy,
      maxRedirects,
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
    if (err instanceof UpstreamError) {
      throw err;
    }
    if (err instanceof Error && err.name === "AbortError") {
      throw new UpstreamError(
        provider,
        `${provider}_TIMEOUT`,
        `${provider} timed out after ${timeoutMs}ms`,
        null
      );
    }
    throw new UpstreamError(
      provider,
      `${provider}_NETWORK_ERROR`,
      `${provider} request failed`,
      null
    );
  } finally {
    clearTimeout(timer);
  }
}
