import type { ValidationResult } from "../../lib/validation";

export type PackageEcosystem = "npm" | "pypi" | "cargo";

export interface ParsedPackageInput {
  packageName: string;
  ecosystem: PackageEcosystem;
  depsDevSystem: "npm" | "pypi" | "cargo";
  osvEcosystem: "npm" | "PyPI" | "crates.io";
  version: string | null;
}

const ECOSYSTEM_ALIASES: Readonly<Record<string, PackageEcosystem>> = {
  npm: "npm",
  node: "npm",
  nodejs: "npm",
  js: "npm",
  pypi: "pypi",
  pip: "pypi",
  python: "pypi",
  py: "pypi",
  cargo: "cargo",
  crates: "cargo",
  "crates.io": "cargo",
  rust: "cargo",
};

const NPM_PKG_RE = /^(?:@[a-z0-9-~][a-z0-9-._~]*\/)?[a-z0-9-~][a-z0-9-._~]*$/;
const PYPI_PKG_RE = /^[A-Za-z0-9](?:[A-Za-z0-9._-]*[A-Za-z0-9])?$/;
const CARGO_PKG_RE = /^[A-Za-z][A-Za-z0-9_-]{0,63}$/;
const SAFE_VERSION_RE = /^[A-Za-z0-9][A-Za-z0-9.+_~-]{0,63}$/;

export function parsePackageInput(
  rawPkg: string | undefined,
  rawEco: string | undefined,
  rawVersion: string | undefined
): ValidationResult<ParsedPackageInput> {
  if (rawPkg !== undefined && rawPkg.length > 256) {
    return { ok: false, error: "Invalid 'package' name." };
  }
  if (!rawPkg?.trim()) {
    return { ok: false, error: "Query parameter 'package' is required." };
  }
  const pkgTrimmed = rawPkg.trim();
  if (pkgTrimmed.length > 214 || pkgTrimmed.includes("..") || pkgTrimmed.includes("\\")) {
    return { ok: false, error: "Invalid 'package' name." };
  }

  let ecosystem: PackageEcosystem = "npm";
  if (rawEco !== undefined) {
    if (rawEco.length > 64) {
      return {
        ok: false,
        error: "Unsupported ecosystem. Supported values: npm, pypi, cargo.",
      };
    }
    if (rawEco.trim().length > 0) {
      const key = rawEco.trim().toLowerCase();
      const mapped = Object.hasOwn(ECOSYSTEM_ALIASES, key) ? ECOSYSTEM_ALIASES[key] : undefined;
      if (!mapped) {
        return {
          ok: false,
          error: `Unsupported ecosystem '${rawEco.trim().slice(0, 32)}'. Supported values: npm, pypi, cargo.`,
        };
      }
      ecosystem = mapped;
    }
  }

  if (ecosystem === "npm" && !NPM_PKG_RE.test(pkgTrimmed)) {
    return { ok: false, error: "Invalid npm package name." };
  }
  if (ecosystem === "pypi" && !PYPI_PKG_RE.test(pkgTrimmed)) {
    return { ok: false, error: "Invalid PyPI package name." };
  }
  if (ecosystem === "cargo" && !CARGO_PKG_RE.test(pkgTrimmed)) {
    return { ok: false, error: "Invalid Cargo crate name." };
  }

  let version: string | null = null;
  if (rawVersion !== undefined) {
    if (rawVersion.length > 96) {
      return { ok: false, error: "Invalid 'version' parameter." };
    }
    if (rawVersion.trim().length > 0) {
      const ver = rawVersion.trim();
      if (!SAFE_VERSION_RE.test(ver) || ver.includes("..")) {
        return { ok: false, error: "Invalid 'version' parameter." };
      }
      version = ver;
    }
  }

  const osvEcosystem =
    ecosystem === "npm" ? "npm" : ecosystem === "pypi" ? "PyPI" : "crates.io";

  const normalizedPackageName =
    ecosystem === "pypi"
      ? pkgTrimmed.toLowerCase().replace(/[_.]+/g, "-")
      : ecosystem === "cargo"
        ? pkgTrimmed.toLowerCase()
        : pkgTrimmed;

  return {
    ok: true,
    value: {
      packageName: normalizedPackageName,
      ecosystem,
      depsDevSystem: ecosystem,
      osvEcosystem,
      version,
    },
  };
}

const RUNTIME_ALIASES: Readonly<Record<string, string>> = {
  node: "nodejs",
  "node.js": "nodejs",
  nodejs: "nodejs",
  py: "python",
  python3: "python",
  postgres: "postgresql",
  psql: "postgresql",
  golang: "go",
  k8s: "kubernetes",
  next: "nextjs",
  "next.js": "nextjs",
  ".net": "dotnet",
  dotnetcore: "dotnet",
  jdk: "temurin",
  openjdk: "temurin",
  java: "temurin",
  mongo: "mongodb",
  docker: "docker-engine",
  ts: "typescript",
};

const PRODUCT_SLUG_RE = /^[a-z0-9][a-z0-9._-]{0,63}$/;
const CYCLE_SLUG_RE = /^[A-Za-z0-9][A-Za-z0-9._+-]{0,31}$/;

export function parseRuntimeInput(
  rawProduct: string | undefined,
  rawCycle: string | undefined
): ValidationResult<{ product: string; cycle: string | null }> {
  if (rawProduct !== undefined && rawProduct.length > 96) {
    return { ok: false, error: "Invalid 'product' identifier." };
  }
  if (!rawProduct?.trim()) {
    return { ok: false, error: "Query parameter 'product' is required." };
  }
  const lowered = rawProduct.trim().toLowerCase();
  const product = Object.hasOwn(RUNTIME_ALIASES, lowered) ? RUNTIME_ALIASES[lowered]! : lowered;
  if (!PRODUCT_SLUG_RE.test(product) || product.includes("..")) {
    return { ok: false, error: "Invalid 'product' identifier." };
  }

  let cycle: string | null = null;
  if (rawCycle !== undefined) {
    if (rawCycle.length > 64) {
      return { ok: false, error: "Invalid 'cycle' parameter." };
    }
    if (rawCycle.trim().length > 0) {
      const trimmedCycle = rawCycle.trim().replace(/^[vV](?=\d)/, "");
      if (!CYCLE_SLUG_RE.test(trimmedCycle) || trimmedCycle.includes("..")) {
        return { ok: false, error: "Invalid 'cycle' parameter." };
      }
      cycle = trimmedCycle;
    }
  }

  return { ok: true, value: { product, cycle } };
}

const CVE_RE = /^CVE-\d{4}-\d{4,8}$/;

export function parseCveId(raw: string | undefined): ValidationResult<string> {
  if (raw !== undefined && raw.length > 64) {
    return {
      ok: false,
      error: "Invalid CVE format (expected CVE-YYYY-NNNN+, e.g., CVE-2024-3094).",
    };
  }
  if (!raw?.trim()) {
    return { ok: false, error: "Query parameter 'cve' is required (e.g., CVE-2024-3094)." };
  }
  const normalized = raw.trim().toUpperCase();
  if (!CVE_RE.test(normalized)) {
    return {
      ok: false,
      error: "Invalid CVE format (expected CVE-YYYY-NNNN+, e.g., CVE-2024-3094).",
    };
  }
  return { ok: true, value: normalized };
}

const HOSTNAME_RE =
  /^(?=.{3,253}$)(?:[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?\.)+(?:[a-z]{2,63}|xn--[a-z0-9-]{1,58}[a-z0-9])$/;
const BARE_DOMAIN_FORBIDDEN_RE = /[\u0000-\u0020\u007f@/:?#\\[\]%]/;
const NON_ASCII_RE = /[^\x00-\x7f]/;
const PUNYCODE_LABEL_RE = /(?:^|\.)xn--/i;
const IDN_LABEL_SEP_RE = /[.\u3002\uFF0E\uFF61]/;
const TRAILING_IDN_DOT_RE = /[.\u3002\uFF0E\uFF61]$/;
const DOUBLE_TRAILING_DOT_RE = /[.\u3002\uFF0E\uFF61]{2,}\/?$/;
const RESERVED_TLDS = new Set(["localhost", "local", "internal", "onion", "invalid", "test", "example"]);
const TWO_LEVEL_SLDS = new Set([
  "co.uk",
  "org.uk",
  "gov.uk",
  "ac.uk",
  "com.au",
  "net.au",
  "org.au",
  "co.jp",
  "ne.jp",
  "or.jp",
  "co.nz",
  "com.br",
  "co.in",
  "com.sg",
  "com.mx",
  "co.za",
  "com.hk",
  "com.tw",
]);

function adaptPunycodeBias(delta: number, numPoints: number, firstTime: boolean): number {
  let d = firstTime ? Math.floor(delta / 700) : Math.floor(delta / 2);
  d += Math.floor(d / numPoints);
  let k = 0;
  while (d > 455) {
    d = Math.floor(d / 35);
    k += 36;
  }
  return k + Math.floor((36 * d) / (d + 38));
}

function isValidPunycodeLabel(label: string): boolean {
  if (!label.startsWith("xn--") || label.length > 63) {
    return false;
  }
  const encoded = label.slice(4);
  if (encoded.length < 2) {
    return false;
  }
  const delim = encoded.lastIndexOf("-");
  if (delim === 0 || delim === encoded.length - 1) {
    return false;
  }

  const basicLen = Math.max(delim, 0);
  let idx = delim > 0 ? delim + 1 : 0;
  if (idx >= encoded.length) {
    return false;
  }

  let outputLen = basicLen;
  let n = 128;
  let i = 0;
  let bias = 72;
  let decodedCount = 0;

  while (idx < encoded.length) {
    const oldi = i;
    let w = 1;
    for (let k = 36; ; k += 36) {
      if (idx >= encoded.length) {
        return false;
      }
      const cp = encoded.charCodeAt(idx++);
      const digit = cp >= 97 && cp <= 122 ? cp - 97 : cp >= 48 && cp <= 57 ? cp - 48 + 26 : -1;
      if (digit < 0 || digit > Math.floor((0x7fffffff - i) / w)) {
        return false;
      }
      i += digit * w;
      const t = k <= bias ? 1 : k >= bias + 26 ? 26 : k - bias;
      if (digit < t) {
        break;
      }
      if (w > Math.floor(0x7fffffff / (36 - t))) {
        return false;
      }
      w *= 36 - t;
    }

    const outPlusOne = outputLen + 1;
    bias = adaptPunycodeBias(i - oldi, outPlusOne, oldi === 0);
    const nDelta = Math.floor(i / outPlusOne);
    if (nDelta > 0x10ffff - n) {
      return false;
    }
    n += nDelta;
    i %= outPlusOne;
    if (
      n < 0xa0 ||
      (n >= 0xd800 && n <= 0xdfff) ||
      (n >= 0xfdd0 && n <= 0xfdef) ||
      (n & 0xfffe) === 0xfffe
    ) {
      return false;
    }
    outputLen += 1;
    i += 1;
    decodedCount += 1;
  }

  return decodedCount > 0;
}

function hasIllegalIdnLabelHyphens(host: string): boolean {
  const stripped = host.replace(TRAILING_IDN_DOT_RE, "");
  for (const label of stripped.split(IDN_LABEL_SEP_RE)) {
    const lowerLabel = label.toLowerCase();
    if (
      !label ||
      label.startsWith("-") ||
      label.endsWith("-") ||
      lowerLabel.startsWith("xn---") ||
      (lowerLabel.startsWith("xn--") && lowerLabel.length < 6)
    ) {
      return true;
    }
  }
  return false;
}

function isBareOriginUrl(parsedUrl: URL): boolean {
  return (
    !parsedUrl.username &&
    !parsedUrl.password &&
    !parsedUrl.port &&
    (parsedUrl.pathname === "/" || parsedUrl.pathname === "") &&
    !parsedUrl.search &&
    !parsedUrl.hash
  );
}

export interface ParsedDomain {
  domain: string;
  registrableDomain: string;
  tld: string;
}

export function parseDomainInput(raw: string | undefined): ValidationResult<ParsedDomain> {
  if (raw !== undefined && raw.length > 544) {
    return { ok: false, error: "Invalid domain name." };
  }
  if (!raw?.trim()) {
    return { ok: false, error: "Query parameter 'domain' is required." };
  }
  const trimmed = raw.trim();
  if (trimmed.length > 512 || trimmed.includes("%") || DOUBLE_TRAILING_DOT_RE.test(trimmed)) {
    return { ok: false, error: "Invalid domain name." };
  }

  let candidate = trimmed;

  if (/^https?:\/\//i.test(candidate)) {
    try {
      const parsedUrl = new URL(candidate);
      const rawAuthority = candidate.slice(candidate.indexOf("://") + 3).replace(/\/$/, "");
      if (!isBareOriginUrl(parsedUrl) || BARE_DOMAIN_FORBIDDEN_RE.test(rawAuthority)) {
        return {
          ok: false,
          error: "Expected a domain/hostname (e.g., stripe.com), not a URL with path, port, or query.",
        };
      }
      if (hasIllegalIdnLabelHyphens(rawAuthority)) {
        return {
          ok: false,
          error: "Invalid domain name (expected valid public hostname such as stripe.com).",
        };
      }
      candidate = parsedUrl.hostname.toLowerCase();
    } catch {
      return { ok: false, error: "Invalid domain name." };
    }
  } else {
    candidate = candidate.replace(TRAILING_IDN_DOT_RE, "");
    if (BARE_DOMAIN_FORBIDDEN_RE.test(candidate)) {
      return {
        ok: false,
        error: "Expected a domain/hostname (e.g., stripe.com), not a URL with path, port, or query.",
      };
    }
    if (hasIllegalIdnLabelHyphens(candidate)) {
      return {
        ok: false,
        error: "Invalid domain name (expected valid public hostname such as stripe.com).",
      };
    }
    if (NON_ASCII_RE.test(candidate) || PUNYCODE_LABEL_RE.test(candidate)) {
      try {
        const parsedIdn = new URL(`https://${candidate}`);
        if (!isBareOriginUrl(parsedIdn)) {
          return {
            ok: false,
            error: "Expected a domain/hostname (e.g., stripe.com), not a URL with path, port, or query.",
          };
        }
        candidate = parsedIdn.hostname.toLowerCase();
      } catch {
        return { ok: false, error: "Invalid domain name." };
      }
    } else {
      candidate = candidate.toLowerCase();
    }
  }

  candidate = candidate.replace(/\.$/, "");
  if (!HOSTNAME_RE.test(candidate)) {
    return {
      ok: false,
      error: "Invalid domain name (expected valid public hostname such as stripe.com).",
    };
  }

  const labels = candidate.split(".");
  for (const label of labels) {
    if (label.startsWith("xn--") && !isValidPunycodeLabel(label)) {
      return {
        ok: false,
        error: "Invalid domain name (expected valid public hostname such as stripe.com).",
      };
    }
  }
  const tld = labels[labels.length - 1]!;
  if (RESERVED_TLDS.has(tld) || RESERVED_TLDS.has(candidate) || TWO_LEVEL_SLDS.has(candidate)) {
    return {
      ok: false,
      error: `Reserved or public-suffix domain '${candidate}' cannot be audited.`,
    };
  }

  let registrableDomain = labels.slice(-2).join(".");
  if (labels.length >= 3) {
    const lastTwo = labels.slice(-2).join(".");
    if (TWO_LEVEL_SLDS.has(lastTwo)) {
      registrableDomain = labels.slice(-3).join(".");
    }
  }

  return {
    ok: true,
    value: {
      domain: candidate,
      registrableDomain,
      tld,
    },
  };
}

export const CLOUD_PROVIDER_IDS = [
  "github",
  "cloudflare",
  "openai",
  "anthropic",
  "vercel",
  "npm",
] as const;
export type CloudProviderId = (typeof CLOUD_PROVIDER_IDS)[number];
const CLOUD_PROVIDER_SET: ReadonlySet<string> = new Set(CLOUD_PROVIDER_IDS);

export function parseCloudProviders(
  raw: string | undefined
): ValidationResult<readonly CloudProviderId[]> {
  if (!raw || raw.trim().length === 0 || raw.trim().toLowerCase() === "all") {
    return { ok: true, value: CLOUD_PROVIDER_IDS };
  }
  if (raw.length > 128) {
    return { ok: false, error: "Parameter 'providers' is too long." };
  }
  const seen = new Set<CloudProviderId>();
  const ordered: CloudProviderId[] = [];
  for (const token of raw.split(",")) {
    const key = token.trim().toLowerCase();
    if (!CLOUD_PROVIDER_SET.has(key)) {
      return {
        ok: false,
        error: `Unknown cloud status provider '${token.trim()}'. Valid providers: ${CLOUD_PROVIDER_IDS.join(", ")}, all.`,
      };
    }
    const typed = key as CloudProviderId;
    if (!seen.has(typed)) {
      seen.add(typed);
      ordered.push(typed);
    }
  }
  return { ok: true, value: ordered };
}

const HF_MODEL_RE =
  /^[A-Za-z0-9][A-Za-z0-9._-]{0,95}(?:\/[A-Za-z0-9][A-Za-z0-9._-]{0,95})?$/;

export function parseHfModelId(raw: string | undefined): ValidationResult<string> {
  if (raw !== undefined && raw.length > 256) {
    return {
      ok: false,
      error: "Invalid Hugging Face model ID (expected 'org/model' or 'model').",
    };
  }
  if (!raw?.trim()) {
    return {
      ok: false,
      error: "Query parameter 'model' is required (e.g., Qwen/Qwen2.5-7B-Instruct).",
    };
  }
  const trimmed = raw
    .trim()
    .replace(/^https?:\/\/huggingface\.co\//i, "")
    .replace(/\/+$/, "");
  if (trimmed.length > 160 || !HF_MODEL_RE.test(trimmed) || trimmed.includes("..")) {
    return {
      ok: false,
      error: "Invalid Hugging Face model ID (expected 'org/model' or 'model').",
    };
  }
  return { ok: true, value: trimmed };
}

const COUNTRY_NAME_ALIASES: Readonly<Record<string, string>> = {
  iran: "IR",
  china: "CN",
  russia: "RU",
  turkey: "TR",
  turkiye: "TR",
  myanmar: "MM",
  burma: "MM",
  vietnam: "VN",
  india: "IN",
  pakistan: "PK",
  venezuela: "VE",
  belarus: "BY",
  egypt: "EG",
  turkmenistan: "TM",
  uzbekistan: "UZ",
  cuba: "CU",
  thailand: "TH",
  indonesia: "ID",
  nigeria: "NG",
  ethiopia: "ET",
  uganda: "UG",
  "united states": "US",
  usa: "US",
  "united kingdom": "GB",
  uk: "GB",
  germany: "DE",
  france: "FR",
  netherlands: "NL",
  brazil: "BR",
};

const ISO_ALPHA2_RE = /^[A-Z]{2}$/;
const INVALID_ISO_CODES = new Set(["XX", "ZZ", "AA", "QM", "QZ", "XA", "XZ"]);

export function parseCountryCode(raw: string | undefined): ValidationResult<string> {
  if (raw !== undefined && raw.length > 96) {
    return {
      ok: false,
      error:
        "Invalid country parameter. Provide a 2-letter ISO-3166 alpha-2 country code (e.g., IR, CN, RU, DE, US).",
    };
  }
  if (!raw?.trim()) {
    return {
      ok: false,
      error: "Query parameter 'country' is required (2-letter ISO-3166 alpha-2 code, e.g., IR, CN, RU).",
    };
  }
  const trimmed = raw.trim();
  const lower = trimmed.toLowerCase();
  if (Object.hasOwn(COUNTRY_NAME_ALIASES, lower)) {
    return { ok: true, value: COUNTRY_NAME_ALIASES[lower]! };
  }
  const upper = trimmed.toUpperCase();
  if (!ISO_ALPHA2_RE.test(upper) || INVALID_ISO_CODES.has(upper)) {
    return {
      ok: false,
      error: `Invalid country '${trimmed.slice(0, 32)}'. Provide a 2-letter ISO-3166 alpha-2 country code (e.g., IR, CN, RU, DE, US).`,
    };
  }
  return { ok: true, value: upper };
}
