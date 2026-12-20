import { HTTPFacilitatorClient } from "@x402/core/server";
import {
  type AssetAmount,
  FacilitatorResponseError,
  FacilitatorTimeoutError,
  type MoneyParser,
  type Network,
  type PaymentFlowConfig,
  type PaymentPayload,
  type PaymentRequirements,
  type Price,
  type SchemeNetworkServer,
  SettleError,
  type SettleResponse,
  type SupportedKind,
  type SupportedResponse,
  VerifyError,
  type VerifyResponse,
} from "@x402/core/types";
import { convertToTokenAmount, parseMoney } from "@x402/core/utils";
import { referenceCache, TTL_MS, withTwoTierCache } from "./cache";

export const CDP_FACILITATOR_BASE_URL = "https://api.cdp.coinbase.com" as const;
export const CDP_FACILITATOR_V2_ROUTE = "/platform/v2/x402" as const;
export const CDP_FACILITATOR_URL =
  `${CDP_FACILITATOR_BASE_URL}${CDP_FACILITATOR_V2_ROUTE}` as const;

const CDP_CORRELATION_CONTEXT =
  "sdk_version=1.64.0,sdk_language=typescript,source=x402,source_version=2.32.0";
const DEFAULT_JWT_TTL_SEC = 120;
const MAX_CACHED_SIGNING_KEYS = 4;

interface DefaultUsdcAsset {
  readonly asset: `0x${string}`;
  readonly name: string;
  readonly version: string;
  readonly decimals: number;
  readonly symbol: "USDC";
}

const BASE_USDC_ASSETS: Readonly<Record<string, DefaultUsdcAsset>> = {
  "eip155:8453": {
    asset: "0x833589fCD6eDb6E08f4c7C32D4f71b54bdA02913",
    name: "USD Coin",
    version: "2",
    decimals: 6,
    symbol: "USDC",
  },
  "eip155:84532": {
    asset: "0x036CbD53842c5426634e7929541eC2318f3dCF7e",
    name: "USDC",
    version: "2",
    decimals: 6,
    symbol: "USDC",
  },
};

const UINT256_MAX = (1n << 256n) - 1n;
const UINT256_DECIMAL_RE = /^[0-9]{1,78}$/;

export function isUint256DecimalString(value: string): boolean {
  return UINT256_DECIMAL_RE.test(value) && BigInt(value) <= UINT256_MAX;
}

function requireUint256Amount(amount: string): void {
  if (!isUint256DecimalString(amount)) {
    throw new Error(`amount must be a uint256 decimal string, got ${JSON.stringify(amount)}`);
  }
}

function lookupBaseUsdcAsset(network: Network, symbol?: string): DefaultUsdcAsset {
  const configured = Object.hasOwn(BASE_USDC_ASSETS, network)
    ? BASE_USDC_ASSETS[network]
    : undefined;
  if (!configured) {
    throw new Error(`No default USDC asset configured for network ${network}`);
  }
  if (symbol && symbol.toUpperCase() !== configured.symbol) {
    throw new Error(`No ${symbol} default asset configured for network ${network}`);
  }
  return configured;
}

function matchRegisteredUsdcAsset(
  assetOrSymbol: string,
  network: Network,
): DefaultUsdcAsset | undefined {
  const configured = Object.hasOwn(BASE_USDC_ASSETS, network)
    ? BASE_USDC_ASSETS[network]
    : undefined;
  if (!configured) {
    return undefined;
  }
  const normalized = assetOrSymbol.trim().toLowerCase();
  if (
    normalized === configured.asset.toLowerCase() ||
    normalized === configured.symbol.toLowerCase()
  ) {
    return configured;
  }
  return undefined;
}

/**
 * Zero-viem EVM `exact` scheme server for Base Mainnet (`eip155:8453`) and Base Sepolia (`eip155:84532`) USDC.
 * Eliminates ~1.78 MB of `viem` / `ox` / `@noble/*` cold-start input weight while preserving
 * identical EIP-3009 payment requirements (`USD Coin` / `USDC`, version `"2"`, 6 decimals).
 */
export class ExactBaseUsdcServerScheme implements SchemeNetworkServer {
  readonly scheme = "exact";
  readonly defaultAssetTransferMethod = "eip3009";
  readonly paymentFlows: Readonly<Record<string, PaymentFlowConfig>> = {
    eip3009: { supported: ["authorization", "upfront"], default: "authorization" },
    permit2: { supported: ["authorization", "upfront"], default: "authorization" },
  };
  private readonly moneyParsers: MoneyParser[] = [];

  registerMoneyParser(parser: MoneyParser): this {
    this.moneyParsers.push(parser);
    return this;
  }

  getAssetDecimals(asset: string, network: Network): number | undefined {
    return matchRegisteredUsdcAsset(asset, network)?.decimals;
  }

  async parsePrice(price: Price, network: Network): Promise<AssetAmount> {
    if (typeof price === "object" && price !== null && "amount" in price) {
      if (!price.asset) {
        throw new Error(`Asset address must be specified for AssetAmount on network ${network}`);
      }
      if (!price.amount.includes(".")) {
        requireUint256Amount(price.amount);
      }
      return {
        amount: price.amount,
        asset: price.asset,
        extra: price.extra || {},
      };
    }

    const { amount, symbol } = parseMoney(price);
    for (const parser of this.moneyParsers) {
      const custom = await parser(amount, network);
      if (custom !== null) {
        if (!custom.amount.includes(".")) {
          requireUint256Amount(custom.amount);
        }
        return custom;
      }
    }

    const assetInfo = lookupBaseUsdcAsset(network, symbol);
    const tokenAmount = convertToTokenAmount(amount, assetInfo.decimals);
    requireUint256Amount(tokenAmount);
    return {
      amount: tokenAmount,
      asset: assetInfo.asset,
      extra: {
        name: assetInfo.name,
        version: assetInfo.version,
      },
    };
  }

  async enhancePaymentRequirements(
    paymentRequirements: PaymentRequirements,
    _supportedKind: SupportedKind,
    _facilitatorExtensions: string[],
  ): Promise<PaymentRequirements> {
    const rawAmount = paymentRequirements.amount;
    if (!rawAmount.includes(".")) {
      requireUint256Amount(rawAmount);
      return paymentRequirements;
    }
    const asset = matchRegisteredUsdcAsset(paymentRequirements.asset, paymentRequirements.network);
    if (!asset) {
      throw new Error(
        `Token ${paymentRequirements.asset} is not a registered asset for network ${paymentRequirements.network}; provide amount in atomic units`,
      );
    }
    const amount = convertToTokenAmount(rawAmount, asset.decimals);
    requireUint256Amount(amount);
    return { ...paymentRequirements, amount };
  }
}

type CdpJwtAlg = "EdDSA" | "ES256";

interface ImportedCdpKey {
  readonly alg: CdpJwtAlg;
  readonly key: CryptoKey;
}

const textEncoder = new TextEncoder();
const signingKeyCache = new Map<string, Promise<ImportedCdpKey>>();

function toArrayBuffer(bytes: Uint8Array): ArrayBuffer {
  const copy = new Uint8Array(bytes.byteLength);
  copy.set(bytes);
  return copy.buffer;
}

function bytesToBase64Url(bytes: Uint8Array): string {
  let binary = "";
  for (let i = 0; i < bytes.length; i++) {
    binary += String.fromCharCode(bytes[i]!);
  }
  return btoa(binary).replace(/\+/g, "-").replace(/\//g, "_").replace(/=+$/, "");
}

function encodeJsonBase64Url(value: Record<string, unknown>): string {
  return bytesToBase64Url(textEncoder.encode(JSON.stringify(value)));
}

function decodeBase64ToBytes(raw: string): Uint8Array {
  const cleaned = raw.replace(/\s+/g, "").replace(/-/g, "+").replace(/_/g, "/");
  if (cleaned.length === 0 || !/^[A-Za-z0-9+/]+={0,2}$/.test(cleaned)) {
    throw new Error("Invalid base64 key encoding");
  }
  const padded =
    cleaned.length % 4 === 0 ? cleaned : `${cleaned}${"=".repeat(4 - (cleaned.length % 4))}`;
  const binary = atob(padded);
  const out = new Uint8Array(binary.length);
  for (let i = 0; i < binary.length; i++) {
    out[i] = binary.charCodeAt(i);
  }
  return out;
}

function bytesToHex(bytes: Uint8Array): string {
  let hex = "";
  for (let i = 0; i < bytes.length; i++) {
    hex += bytes[i]!.toString(16).padStart(2, "0");
  }
  return hex;
}

const P256_SEC1_PARAM_TLV = Uint8Array.from([
  0xa0, 0x0a, 0x06, 0x08, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07,
]);

const P256_PKCS8_ALG_PREFIX = Uint8Array.from([
  0x02, 0x01, 0x00, 0x30, 0x13, 0x06, 0x07, 0x2a, 0x86, 0x48, 0xce, 0x3d, 0x02, 0x01, 0x06, 0x08,
  0x2a, 0x86, 0x48, 0xce, 0x3d, 0x03, 0x01, 0x07, 0x04,
]);

/**
 * Wraps a legacy SEC1 P-256 `ECPrivateKey` DER blob into RFC 5958 PKCS#8 `PrivateKeyInfo` DER
 * so native WebCrypto `importKey("pkcs8", ...)` accepts both PKCS#8 and SEC1 EC keys.
 */
function tryWrapSec1P256AsPkcs8(sec1: Uint8Array): Uint8Array | null {
  if (
    sec1.length < 39 ||
    sec1[0] !== 0x30 ||
    sec1[1] !== sec1.length - 2 ||
    sec1[2] !== 0x02 ||
    sec1[3] !== 0x01 ||
    sec1[4] !== 0x01 ||
    sec1[5] !== 0x04 ||
    sec1[6] !== 0x20
  ) {
    return null;
  }

  const tail = sec1.subarray(39);
  const hasExplicitCurveOid =
    tail.length >= P256_SEC1_PARAM_TLV.length &&
    P256_SEC1_PARAM_TLV.every((byte, idx) => tail[idx] === byte);
  const strippedTail = hasExplicitCurveOid ? tail.subarray(P256_SEC1_PARAM_TLV.length) : tail;

  const innerBodyLen = 37 + strippedTail.length;
  if (innerBodyLen >= 128) {
    return null;
  }
  const innerSec1 = new Uint8Array(2 + innerBodyLen);
  innerSec1[0] = 0x30;
  innerSec1[1] = innerBodyLen;
  innerSec1.set(sec1.subarray(2, 39), 2);
  innerSec1.set(strippedTail, 39);

  const octetLenBytes =
    innerSec1.length >= 128
      ? Uint8Array.from([0x81, innerSec1.length])
      : Uint8Array.from([innerSec1.length]);
  const totalSeqBodyLen = P256_PKCS8_ALG_PREFIX.length + octetLenBytes.length + innerSec1.length;
  const seqHeader =
    totalSeqBodyLen >= 128
      ? Uint8Array.from([0x30, 0x81, totalSeqBodyLen])
      : Uint8Array.from([0x30, totalSeqBodyLen]);

  const pkcs8 = new Uint8Array(seqHeader.length + totalSeqBodyLen);
  let offset = 0;
  pkcs8.set(seqHeader, offset);
  offset += seqHeader.length;
  pkcs8.set(P256_PKCS8_ALG_PREFIX, offset);
  offset += P256_PKCS8_ALG_PREFIX.length;
  pkcs8.set(octetLenBytes, offset);
  offset += octetLenBytes.length;
  pkcs8.set(innerSec1, offset);
  return pkcs8;
}

async function importCdpSigningKeyUncached(rawSecret: string): Promise<ImportedCdpKey> {
  const normalized = rawSecret.replace(/\\n/g, "\n").trim();
  if (normalized.length === 0) {
    throw new Error("CDP private key is empty");
  }

  // PEM-armored EC P-256 key (supports both PKCS#8 and SEC1 DER encodings without literal PEM markers)
  if (normalized.includes("-----")) {
    const bodyBase64 = normalized
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0 && !line.startsWith("-----"))
      .join("");
    const derBytes = decodeBase64ToBytes(bodyBase64);

    try {
      const key = await crypto.subtle.importKey(
        "pkcs8",
        toArrayBuffer(derBytes),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      return { alg: "ES256", key };
    } catch {
      const wrappedPkcs8 = tryWrapSec1P256AsPkcs8(derBytes);
      if (!wrappedPkcs8) {
        throw new Error(
          "Invalid CDP key format: expected P-256 EC PEM key or 64-byte base64 Ed25519 key",
        );
      }
      const key = await crypto.subtle.importKey(
        "pkcs8",
        toArrayBuffer(wrappedPkcs8),
        { name: "ECDSA", namedCurve: "P-256" },
        false,
        ["sign"],
      );
      return { alg: "ES256", key };
    }
  }

  // Base64 Ed25519 key (64 bytes: 32-byte private seed + 32-byte public key)
  const rawBytes = decodeBase64ToBytes(normalized);
  if (rawBytes.length !== 64) {
    throw new Error(
      "Invalid CDP key format: expected P-256 EC PEM key or 64-byte base64 Ed25519 key",
    );
  }
  const seed = rawBytes.subarray(0, 32);
  const publicKey = rawBytes.subarray(32, 64);
  const key = await crypto.subtle.importKey(
    "jwk",
    {
      kty: "OKP",
      crv: "Ed25519",
      d: bytesToBase64Url(seed),
      x: bytesToBase64Url(publicKey),
    },
    { name: "Ed25519" },
    false,
    ["sign"],
  );
  return { alg: "EdDSA", key };
}

async function getCachedCdpSigningKey(
  apiKeyId: string,
  apiKeySecret: string,
): Promise<ImportedCdpKey> {
  const digest = await crypto.subtle.digest(
    "SHA-256",
    toArrayBuffer(textEncoder.encode(`${apiKeyId}:${apiKeySecret}`)),
  );
  const cacheKey = bytesToHex(new Uint8Array(digest));
  const existing = signingKeyCache.get(cacheKey);
  if (existing) {
    return existing;
  }

  const pending = importCdpSigningKeyUncached(apiKeySecret).catch((err) => {
    signingKeyCache.delete(cacheKey);
    throw err;
  });

  while (signingKeyCache.size >= MAX_CACHED_SIGNING_KEYS) {
    const oldestKey = signingKeyCache.keys().next().value;
    if (oldestKey === undefined) break;
    signingKeyCache.delete(oldestKey);
  }
  signingKeyCache.set(cacheKey, pending);
  return pending;
}

export interface CdpJwtOptions {
  apiKeyId: string;
  apiKeySecret: string;
  requestMethod: "GET" | "POST";
  requestHost: string;
  requestPath: string;
  nowSec?: number;
  expiresInSec?: number;
}

/**
 * Generates a single CDP REST Bearer JWT via native WebCrypto (`EdDSA` or `ES256`),
 * matching `@coinbase/cdp-sdk` header (`{ alg, kid, typ: "JWT", nonce }`) and claims (`iss: "cdp"`, `uris` array).
 */
export async function generateCdpJwt(options: CdpJwtOptions): Promise<string> {
  const apiKeyId = options.apiKeyId.trim();
  const apiKeySecret = options.apiKeySecret.trim();
  if (!apiKeyId) {
    throw new Error("CDP API key ID is required");
  }
  if (!apiKeySecret) {
    throw new Error("CDP API key secret is required");
  }

  const { alg, key } = await getCachedCdpSigningKey(apiKeyId, apiKeySecret);
  const now = Math.floor(options.nowSec ?? Date.now() / 1000);
  const expiresIn = options.expiresInSec ?? DEFAULT_JWT_TTL_SEC;

  const nonceBytes = new Uint8Array(16);
  crypto.getRandomValues(nonceBytes);
  const nonce = bytesToHex(nonceBytes);

  const protectedHeader = {
    alg,
    kid: apiKeyId,
    typ: "JWT",
    nonce,
  };
  const payload = {
    sub: apiKeyId,
    iss: "cdp",
    uris: [`${options.requestMethod} ${options.requestHost}${options.requestPath}`],
    iat: now,
    nbf: now,
    exp: now + expiresIn,
  };

  const signingInput = `${encodeJsonBase64Url(protectedHeader)}.${encodeJsonBase64Url(payload)}`;
  const signingBytes = toArrayBuffer(textEncoder.encode(signingInput));
  const signature =
    alg === "EdDSA"
      ? await crypto.subtle.sign("Ed25519", key, signingBytes)
      : await crypto.subtle.sign({ name: "ECDSA", hash: "SHA-256" }, key, signingBytes);

  return `${signingInput}.${bytesToBase64Url(new Uint8Array(signature))}`;
}

export interface CachedCdpFacilitatorClientConfig {
  network: Network;
  url?: string;
  timeoutMs?: number;
  apiKeyId?: string;
  apiKeySecret?: string;
}

function isValidSupportedResponseForNetwork(
  value: unknown,
  network: Network,
): value is SupportedResponse {
  if (value === null || typeof value !== "object" || Array.isArray(value)) {
    return false;
  }
  const candidate = value as { kinds?: unknown };
  if (!Array.isArray(candidate.kinds) || candidate.kinds.length === 0) {
    return false;
  }
  return candidate.kinds.some(
    (kind) =>
      kind !== null &&
      typeof kind === "object" &&
      (kind as { x402Version?: unknown }).x402Version === 2 &&
      (kind as { scheme?: unknown }).scheme === "exact" &&
      (kind as { network?: unknown }).network === network,
  );
}

export type FacilitatorOperation = "verify" | "settle";

/**
 * Facilitator boundary error carrying a generic client-safe message and a compact internal
 * telemetry classification code, preventing raw upstream status codes or response bodies from
 * leaking into HTTP 402/502 payloads.
 */
export class SanitizedFacilitatorError extends FacilitatorResponseError {
  readonly operation: FacilitatorOperation;
  readonly telemetryCode: string;

  constructor(operation: FacilitatorOperation, telemetryCode: string) {
    super(`Facilitator ${operation} temporarily unavailable.`);
    this.name = "SanitizedFacilitatorError";
    this.operation = operation;
    this.telemetryCode = telemetryCode;
  }
}

export function classifyFacilitatorOperationError(
  operation: FacilitatorOperation,
  err: unknown,
): string {
  const prefix = operation === "verify" ? "FACILITATOR_VERIFY" : "FACILITATOR_SETTLE";
  if (err instanceof SanitizedFacilitatorError) {
    return err.telemetryCode;
  }
  if (err instanceof FacilitatorTimeoutError) {
    return `${prefix}_TIMEOUT`;
  }
  const msg = err instanceof Error ? err.message : typeof err === "string" ? err : "";
  const name = err instanceof Error ? err.name : "";
  if (name === "AbortError" || name === "TimeoutError" || /timeout|timed out|abort/i.test(msg)) {
    return `${prefix}_TIMEOUT`;
  }
  if (err instanceof FacilitatorResponseError || /invalid json|invalid data/i.test(msg)) {
    return `${prefix}_INVALID_RESPONSE`;
  }
  const statusMatch = /\((\d{3})\)/.exec(msg);
  const status = statusMatch ? Number(statusMatch[1]) : null;
  if (status === 401 || /\b401\b|unauthorized/i.test(msg)) {
    return `${prefix}_401`;
  }
  if (status === 403 || /\b403\b|forbidden/i.test(msg)) {
    return `${prefix}_403`;
  }
  if (status === 429 || /\b429\b|rate limit|too many requests/i.test(msg)) {
    return `${prefix}_429`;
  }
  if ((status !== null && status >= 500 && status <= 599) || /\b5\d{2}\b/.test(msg)) {
    return `${prefix}_5XX`;
  }
  return `${prefix}_ERROR`;
}

function sanitizeFacilitatorBoundaryError(
  operation: FacilitatorOperation,
  err: unknown,
  timeoutMs: number,
): FacilitatorResponseError {
  const telemetryCode = classifyFacilitatorOperationError(operation, err);
  console.error(`x402 facilitator ${operation} failed (${telemetryCode})`);
  if (telemetryCode.endsWith("_TIMEOUT")) {
    return new FacilitatorTimeoutError(operation, timeoutMs);
  }
  return new SanitizedFacilitatorError(operation, telemetryCode);
}

/**
 * Facilitator client that signs only 1 WebCrypto JWT per operation (`verify`, `settle`, or `supported`)
 * and caches `GET /supported` in `referenceCache` + Cloudflare `caches.default` (`3600s` TTL).
 */
export class CachedCdpFacilitatorClient extends HTTPFacilitatorClient {
  private readonly network: Network;
  private readonly apiKeyId: string | undefined;
  private readonly apiKeySecret: string | undefined;
  private readonly requestHost: string;
  private readonly basePath: string;
  private readonly requestTimeoutMs: number;

  constructor(config: CachedCdpFacilitatorClientConfig) {
    super({
      url: config.url ?? CDP_FACILITATOR_URL,
      timeoutMs: config.timeoutMs,
      createAuthHeaders: async () => ({}),
    });
    this.network = config.network;
    this.apiKeyId = config.apiKeyId?.trim() || undefined;
    this.apiKeySecret = config.apiKeySecret?.trim() || undefined;
    this.requestTimeoutMs = config.timeoutMs ?? 90_000;

    const parsedUrl = new URL(this.url);
    this.requestHost = parsedUrl.host;
    this.basePath = parsedUrl.pathname.replace(/\/+$/, "");
  }

  override async createAuthHeaders(path: string): Promise<{ headers: Record<string, string> }> {
    const cleanOp = path.replace(/^\/+/, "");
    const requestMethod: "GET" | "POST" =
      cleanOp === "verify" || cleanOp === "settle" ? "POST" : "GET";
    const requestPath = `${this.basePath}/${cleanOp}`;

    const headers: Record<string, string> = {
      "Correlation-Context": CDP_CORRELATION_CONTEXT,
    };

    if (this.apiKeyId && this.apiKeySecret) {
      const jwt = await generateCdpJwt({
        apiKeyId: this.apiKeyId,
        apiKeySecret: this.apiKeySecret,
        requestMethod,
        requestHost: this.requestHost,
        requestPath,
      });
      headers.Authorization = `Bearer ${jwt}`;
    }

    return { headers };
  }

  override async verify(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<VerifyResponse> {
    try {
      return await super.verify(paymentPayload, paymentRequirements);
    } catch (err) {
      if (err instanceof VerifyError) {
        throw err;
      }
      throw sanitizeFacilitatorBoundaryError("verify", err, this.requestTimeoutMs);
    }
  }

  override async settle(
    paymentPayload: PaymentPayload,
    paymentRequirements: PaymentRequirements,
  ): Promise<SettleResponse> {
    try {
      return await super.settle(paymentPayload, paymentRequirements);
    } catch (err) {
      if (err instanceof SettleError) {
        throw err;
      }
      throw sanitizeFacilitatorBoundaryError("settle", err, this.requestTimeoutMs);
    }
  }

  override async getSupported(): Promise<SupportedResponse> {
    const cached = await withTwoTierCache<SupportedResponse>({
      key: `x402-supported:${this.network}:${this.url}`,
      ttlMs: TTL_MS.X402_FACILITATOR_SUPPORTED,
      cache: referenceCache,
      shouldCache: (res) => isValidSupportedResponseForNetwork(res, this.network),
      deserializeEdge: (raw) =>
        isValidSupportedResponseForNetwork(raw, this.network) ? raw : null,
      fetcher: () => super.getSupported(),
    });
    return cached.value;
  }
}

export function clearX402FacilitatorCache(): void {
  referenceCache.deleteByPrefix("x402-supported:");
  signingKeyCache.clear();
}
