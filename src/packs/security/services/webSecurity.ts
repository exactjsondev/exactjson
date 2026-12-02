import { SECURITY_DISCLAIMER } from "../../../config/catalog/security";
import type { MdnObservatoryData, WebSecurityDnsData } from "../providers/webSecurity";
import type { ParsedDomain } from "../validation";

export type WebSecurityRiskTier = "LOW" | "MODERATE" | "HIGH" | "CRITICAL";
export type WebPostureVerdict = "HARDENED" | "ACCEPTABLE" | "WEAK" | "EXPOSED";
export type GradeTrend = "IMPROVING" | "STABLE" | "REGRESSING" | "INITIAL_SCAN";

const SIX_MONTHS_SECONDS = 15_552_000;
const ONE_YEAR_SECONDS = 31_536_000;

// Detects explicit software version numbers in Server or X-Powered-By banners (e.g., nginx/1.18.0, Apache/2.4.49, PHP/8.1.2)
const SERVER_VERSION_LEAK_RE = /\b(?:[A-Za-z][A-Za-z0-9._-]{1,30})\/\d+(?:\.\d+){1,3}\b/;

interface ParsedHstsHeader {
  maxAgeSeconds: number | null;
  includeSubDomains: boolean;
  preloadFlag: boolean;
}

function parseRawHstsHeader(rawHeader: string | undefined): ParsedHstsHeader {
  if (!rawHeader) {
    return { maxAgeSeconds: null, includeSubDomains: false, preloadFlag: false };
  }
  let maxAgeSeconds: number | null = null;
  let includeSubDomains = false;
  let preloadFlag = false;

  for (const part of rawHeader.split(";")) {
    const trimmed = part.trim();
    if (!trimmed) continue;
    const lower = trimmed.toLowerCase();
    if (lower === "includesubdomains") {
      includeSubDomains = true;
    } else if (lower === "preload") {
      preloadFlag = true;
    } else if (lower.startsWith("max-age=")) {
      const rawAge = trimmed.slice(8).trim().replace(/^"|"$/g, "");
      if (/^\d{1,12}$/.test(rawAge)) {
        const parsed = Number.parseInt(rawAge, 10);
        if (Number.isFinite(parsed)) {
          maxAgeSeconds = parsed;
        }
      }
    }
  }

  return { maxAgeSeconds, includeSubDomains, preloadFlag };
}

export interface ParsedCspDirectives {
  present: boolean;
  hasDefaultSrc: boolean;
  hasScriptSrc: boolean;
  hasObjectSrcNone: boolean;
  hasBaseUriRestricted: boolean;
  hasFrameAncestors: boolean;
  hasRestrictiveFrameAncestors: boolean;
  hasUpgradeInsecureRequests: boolean;
  usesStrictDynamic: boolean;
  scriptAllowsUnsafeInline: boolean;
  allowsUnsafeEval: boolean;
}

const WILDCARD_FRAME_ANCESTOR_RE = /^(?:\*|https?:|data:|blob:|\*:)$/i;

function parseSingleCspPolicy(policyStr: string): Map<string, string[]> {
  const directives = new Map<string, string[]>();
  for (const segment of policyStr.split(";")) {
    const tokens = segment
      .trim()
      .split(/\s+/)
      .filter(Boolean);
    if (tokens.length === 0) continue;
    const name = tokens[0]!.toLowerCase();
    if (!directives.has(name)) {
      directives.set(name, tokens.slice(1).map((t) => t.toLowerCase()));
    }
  }
  return directives;
}

function listDisallowsUnsafeInline(tokens: readonly string[]): boolean {
  const usesNonceOrHash = tokens.some(
    (t) =>
      t.startsWith("'nonce-") ||
      t.startsWith("'sha256-") ||
      t.startsWith("'sha384-") ||
      t.startsWith("'sha512-"),
  );
  const usesStrictDynamic = tokens.includes("'strict-dynamic'");
  // In CSP Level 2+, 'unsafe-inline' is ignored when a cryptographic nonce/hash or 'strict-dynamic' is present
  const allowsUnsafeInline =
    tokens.includes("'unsafe-inline'") && !usesNonceOrHash && !usesStrictDynamic;
  return !allowsUnsafeInline;
}

function policyBlocksInlineScript(directives: Map<string, string[]>): boolean {
  const elemSrc =
    directives.get("script-src-elem") ??
    directives.get("script-src") ??
    directives.get("default-src");
  if (!elemSrc || !listDisallowsUnsafeInline(elemSrc)) {
    return false;
  }

  // Ensure inline event attributes (onclick=...) are also blocked via script-src-attr or fallback
  if (directives.has("script-src-attr")) {
    const attrSrc = directives.get("script-src-attr")!;
    return !attrSrc.includes("'unsafe-inline'");
  }
  const fallbackAttrSrc = directives.get("script-src") ?? directives.get("default-src");
  return Boolean(fallbackAttrSrc && listDisallowsUnsafeInline(fallbackAttrSrc));
}

function policyBlocksUnsafeEval(directives: Map<string, string[]>): boolean {
  const evalSrc = directives.get("script-src") ?? directives.get("default-src");
  if (!evalSrc) return false;
  return !evalSrc.includes("'unsafe-eval'");
}

export function parseRawCspHeader(rawCsp: string | undefined): ParsedCspDirectives {
  if (!rawCsp || rawCsp.trim().length === 0) {
    return {
      present: false,
      hasDefaultSrc: false,
      hasScriptSrc: false,
      hasObjectSrcNone: false,
      hasBaseUriRestricted: false,
      hasFrameAncestors: false,
      hasRestrictiveFrameAncestors: false,
      hasUpgradeInsecureRequests: false,
      usesStrictDynamic: false,
      scriptAllowsUnsafeInline: false,
      allowsUnsafeEval: false,
    };
  }

  // W3C CSP3 §3.1: multiple comma-separated policies are intersected by browsers
  const policies = rawCsp
    .split(",")
    .map((p) => parseSingleCspPolicy(p))
    .filter((d) => d.size > 0);

  if (policies.length === 0) {
    return {
      present: false,
      hasDefaultSrc: false,
      hasScriptSrc: false,
      hasObjectSrcNone: false,
      hasBaseUriRestricted: false,
      hasFrameAncestors: false,
      hasRestrictiveFrameAncestors: false,
      hasUpgradeInsecureRequests: false,
      usesStrictDynamic: false,
      scriptAllowsUnsafeInline: false,
      allowsUnsafeEval: false,
    };
  }

  return {
    present: true,
    hasDefaultSrc: policies.some((p) => p.has("default-src")),
    hasScriptSrc: policies.some((p) => p.has("script-src") || p.has("script-src-elem")),
    hasObjectSrcNone: policies.some((p) => {
      const objectSrc = p.get("object-src") ?? p.get("default-src");
      return Boolean(objectSrc && objectSrc.length === 1 && objectSrc[0] === "'none'");
    }),
    hasBaseUriRestricted: policies.some((p) => {
      const baseUri = p.get("base-uri");
      return Boolean(
        baseUri && baseUri.length > 0 && baseUri.every((t) => t === "'none'" || t === "'self'"),
      );
    }),
    hasFrameAncestors: policies.some((p) => p.has("frame-ancestors")),
    hasRestrictiveFrameAncestors: policies.some((p) => {
      const fa = p.get("frame-ancestors");
      return Boolean(fa && fa.length > 0 && !fa.some((t) => WILDCARD_FRAME_ANCESTOR_RE.test(t)));
    }),
    hasUpgradeInsecureRequests: policies.some((p) => p.has("upgrade-insecure-requests")),
    usesStrictDynamic: policies.some((p) =>
      (p.get("script-src-elem") ?? p.get("script-src") ?? p.get("default-src") ?? []).includes(
        "'strict-dynamic'",
      ),
    ),
    scriptAllowsUnsafeInline: !policies.some(policyBlocksInlineScript),
    allowsUnsafeEval: !policies.some(policyBlocksUnsafeEval),
  };
}

function countRestrictedPermissionsFeatures(rawHeader: string | undefined): number {
  if (!rawHeader || rawHeader.trim().length === 0) return 0;
  let restricted = 0;
  for (const clause of rawHeader.split(",")) {
    const trimmed = clause.trim();
    if (/^[a-z0-9-]+\s*=\s*\(\s*\)$/i.test(trimmed)) {
      restricted += 1;
    }
  }
  return restricted;
}

export function computeWebSecurityPosture(
  parsed: ParsedDomain,
  mdn: MdnObservatoryData,
  dns: WebSecurityDnsData,
  nowMs: number,
) {
  let risk = 0;
  const flags: string[] = [];
  const remediations: string[] = [];

  const headers = mdn.responseHeaders;
  const tests = mdn.tests;

  const cspTest = tests["content-security-policy"];
  const hstsTest = tests["strict-transport-security"];
  const xfoTest = tests["x-frame-options"];
  const nosniffTest = tests["x-content-type-options"];
  const redirectTest = tests.redirection;
  const cookiesTest = tests.cookies;
  const referrerTest = tests["referrer-policy"];
  const sriTest = tests["subresource-integrity"];
  const corsTest = tests["cross-origin-resource-sharing"];
  const coopTest = tests["cross-origin-opener-policy"];
  const coepTest = tests["cross-origin-embedder-policy"];
  const corpTest = tests["cross-origin-resource-policy"];

  const rawHsts =
    typeof hstsTest?.data === "string" && hstsTest.data.trim().length > 0
      ? hstsTest.data
      : headers["strict-transport-security"];
  const parsedHsts = parseRawHstsHeader(rawHsts);
  const parsedCsp = parseRawCspHeader(headers["content-security-policy"]);

  // 1. Baseline penalty anchored to MDN Observatory 0..100+ score
  if (mdn.score < 50) {
    risk += Math.min(25, Math.round((50 - mdn.score) * 0.4));
  }

  // 2. Cryptographic DNSSEC check
  if (dns.dnssecBogus) {
    risk += 85;
    flags.push("DNSSEC_BOGUS");
    remediations.push("Fix broken DNSSEC RRSIG/DS records immediately; validating resolvers reject bogus zones.");
  }

  // 3. HTTPS redirection & transport enforcement
  const redirectsToHttps = redirectTest ? redirectTest.pass === true : false;
  if (!redirectsToHttps) {
    risk += 24;
    flags.push("INSECURE_OR_MISSING_HTTPS_REDIRECT");
    remediations.push("Redirect plain HTTP (port 80) directly to HTTPS on the same host before redirecting elsewhere.");
  }

  // 4. HSTS posture
  const effectiveHstsMaxAge = parsedHsts.maxAgeSeconds ?? hstsTest?.maxAge ?? null;
  const effectiveHstsIncludeSubDomains =
    parsedHsts.includeSubDomains || hstsTest?.includeSubDomains === true;
  const effectiveHstsPreloadFlag = parsedHsts.preloadFlag || hstsTest?.preload === true;
  const hstsPreloaded = hstsTest?.result === "hsts-preloaded" || hstsTest?.preloaded === true;
  const hstsImplemented =
    hstsPreloaded ||
    hstsTest?.pass === true ||
    (effectiveHstsMaxAge !== null && effectiveHstsMaxAge > 0);
  const hstsSixMonths =
    hstsPreloaded ||
    (effectiveHstsMaxAge !== null
      ? effectiveHstsMaxAge >= SIX_MONTHS_SECONDS
      : hstsTest?.pass === true &&
        hstsTest.result === "hsts-implemented-max-age-at-least-six-months");
  const hstsOneYear =
    hstsPreloaded || (effectiveHstsMaxAge !== null && effectiveHstsMaxAge >= ONE_YEAR_SECONDS);

  if (!hstsImplemented) {
    risk += 18;
    flags.push("MISSING_HSTS");
    remediations.push("Serve Strict-Transport-Security with max-age>=31536000; includeSubDomains.");
  } else if (!hstsSixMonths) {
    risk += 10;
    flags.push("WEAK_HSTS_MAX_AGE");
    remediations.push("Increase Strict-Transport-Security max-age to at least 15552000 (180 days), ideally 31536000 (1 year).");
  }

  // 5. Content Security Policy (CSP)
  const cspResult = cspTest?.result ?? "csp-not-implemented";
  const cspInvalid = cspResult === "csp-header-invalid";
  const cspNotImplemented =
    cspResult === "csp-not-implemented" ||
    cspResult.startsWith("csp-not-implemented-") ||
    (!parsedCsp.present && !cspResult.startsWith("csp-implemented"));
  const cspImplemented = !cspInvalid && !cspNotImplemented;
  const cspUnsafeInlineScript =
    cspResult === "csp-implemented-with-unsafe-inline" || parsedCsp.scriptAllowsUnsafeInline;
  const cspUnsafeEval =
    cspResult === "csp-implemented-with-unsafe-eval" || parsedCsp.allowsUnsafeEval;
  const cspInsecureScheme = cspResult === "csp-implemented-with-insecure-scheme";

  if (cspInvalid) {
    risk += 20;
    flags.push("INVALID_CSP_SYNTAX");
    remediations.push("Repair malformed Content-Security-Policy syntax so browsers enforce script/framing restrictions.");
  } else if (!cspImplemented) {
    risk += 18;
    flags.push("MISSING_CSP");
    remediations.push("Deploy a Content-Security-Policy restricting script-src, object-src 'none', base-uri 'none', and frame-ancestors.");
  } else {
    if (cspUnsafeInlineScript) {
      risk += 14;
      flags.push("CSP_UNSAFE_INLINE_SCRIPTS");
      remediations.push("Remove 'unsafe-inline' from script-src (or supersede it with cryptographic nonces/hashes).");
    }
    if (cspUnsafeEval) {
      risk += 10;
      flags.push("CSP_UNSAFE_EVAL");
      remediations.push("Enforce script-src (without 'unsafe-eval') to block dynamic string-to-code XSS gadgets.");
    }
    if (cspInsecureScheme) {
      risk += 12;
      flags.push("CSP_INSECURE_SCHEME");
      remediations.push("Remove plaintext http: or wildcard schemes from active CSP directives.");
    }
  }

  // 6. Clickjacking protection (restrictive CSP frame-ancestors or X-Frame-Options)
  const xfoResult = xfoTest?.result ?? "";
  const framingMechanism: "CSP_FRAME_ANCESTORS" | "X_FRAME_OPTIONS" | "NONE" =
    xfoResult === "x-frame-options-implemented-via-csp" || parsedCsp.hasRestrictiveFrameAncestors
      ? "CSP_FRAME_ANCESTORS"
      : xfoTest?.pass === true
        ? "X_FRAME_OPTIONS"
        : "NONE";
  const framingProtected = framingMechanism !== "NONE";
  if (!framingProtected) {
    risk += 14;
    flags.push("CLICKJACKING_UNPROTECTED");
    remediations.push("Set CSP frame-ancestors 'none' (or 'self') and X-Frame-Options: DENY/SAMEORIGIN.");
  }

  // 7. X-Content-Type-Options: nosniff
  const nosniffEnforced =
    nosniffTest?.pass === true ||
    (headers["x-content-type-options"] ?? "").trim().toLowerCase() === "nosniff";
  if (!nosniffEnforced) {
    risk += 10;
    flags.push("MISSING_X_CONTENT_TYPE_NOSNIFF");
    remediations.push("Emit X-Content-Type-Options: nosniff on all responses.");
  }

  // 8. Cookie security flags
  const cookieResult = cookiesTest?.result ?? "cookies-not-found";
  const cookiesDetected = cookieResult !== "cookies-not-found";
  const cookiesSecurePass = !cookiesDetected || cookiesTest?.pass === true;
  if (cookiesDetected && !cookiesSecurePass) {
    risk += 18;
    flags.push("INSECURE_COOKIE_FLAGS");
    remediations.push("Mark all cookies Secure, session cookies HttpOnly, and set explicit SameSite=Lax/Strict.");
  }

  // 9. Subresource Integrity (SRI) on external scripts
  // MDN Observatory v2 emits pass: null on benign N/A SRI results (no scripts / same-origin scripts / non-HTML)
  const sriNaPass =
    sriTest?.pass === null &&
    (sriTest.result === "sri-not-implemented-response-not-html" ||
      sriTest.result === "sri-not-implemented-but-no-scripts-loaded" ||
      sriTest.result === "sri-not-implemented-but-all-scripts-loaded-from-secure-origin");
  const sriPass = sriTest ? sriTest.pass === true || sriNaPass : false;
  if (!sriPass) {
    risk += 12;
    flags.push("EXTERNAL_SCRIPTS_WITHOUT_SRI");
    remediations.push("Add integrity='sha384-...' + crossorigin='anonymous' to third-party <script> tags or self-host scripts.");
  }

  // 10. Cross-Origin Resource Sharing (CORS)
  const acao = headers["access-control-allow-origin"]?.trim() ?? null;
  const acac = (headers["access-control-allow-credentials"] ?? "").trim().toLowerCase() === "true";
  const corsWildcardWithCredentials = acao === "*" && acac;
  const corsPass = corsTest
    ? corsTest.pass === true ||
      (corsTest.pass === null &&
        corsTest.result === "cross-origin-resource-sharing-not-implemented")
    : false;
  if (!corsPass || corsWildcardWithCredentials) {
    risk += 18;
    flags.push("INSECURE_CORS_POLICY");
    remediations.push("Restrict Access-Origin reflection and never combine wildcard CORS with credentials.");
  }

  // 11. Referrer-Policy
  const referrerPass = referrerTest
    ? referrerTest.pass === true ||
      (referrerTest.pass === null && referrerTest.result === "referrer-policy-not-implemented")
    : false;
  const referrerStatus: "PRIVATE" | "UNSAFE" | "NOT_SET" =
    referrerTest?.result === "referrer-policy-not-implemented"
      ? "NOT_SET"
      : referrerPass
        ? "PRIVATE"
        : "UNSAFE";
  if (referrerStatus === "UNSAFE") {
    risk += 8;
    flags.push("UNSAFE_REFERRER_POLICY");
    remediations.push("Set Referrer-Policy to strict-origin-when-cross-origin or no-referrer.");
  }

  // 12. DNS CAA, HTTPS SVCB & DANE TLSA transport checks
  if (!dns.caa.present) {
    risk += 6;
    flags.push("MISSING_DNS_CAA");
    remediations.push("Publish DNS CAA records restricting which Certificate Authorities can issue certificates for this domain.");
  } else if (!dns.caa.restrictsIssuance) {
    risk += 4;
    flags.push("CAA_DOES_NOT_RESTRICT_ISSUANCE");
  }

  if (dns.daneTlsa.present && !dns.daneTlsa.dnssecBacked) {
    risk += 10;
    flags.push("DANE_TLSA_WITHOUT_DNSSEC");
    remediations.push("Enable DNSSEC validation on the zone; unsigned _443._tcp TLSA records are ignored by DANE validators.");
  }

  // 13. Surface hygiene: Server / X-Powered-By version banners & Permissions-Policy
  const serverHeader = headers.server ?? "";
  const poweredByHeader = headers["x-powered-by"] ?? "";
  const serverVersionDisclosed =
    SERVER_VERSION_LEAK_RE.test(serverHeader) ||
    SERVER_VERSION_LEAK_RE.test(poweredByHeader) ||
    poweredByHeader.trim().length > 0;
  if (serverVersionDisclosed) {
    risk += 4;
    flags.push("SERVER_OR_RUNTIME_BANNER_DISCLOSED");
    remediations.push("Suppress X-Powered-By and exact patch version tokens in the Server response header.");
  }

  const isIdnPunycode = parsed.domain.split(".").some((label) => label.startsWith("xn--"));
  if (isIdnPunycode) {
    risk += 8;
    flags.push("IDN_PUNYCODE_HOSTNAME");
  }

  // 14. Historical grade trajectory
  const sortedHistory = [...mdn.history].sort(
    (a, b) => Date.parse(a.scannedAt) - Date.parse(b.scannedAt),
  );
  // Pick the most recent prior scan older than the current scan timestamp (or penultimate entry)
  const priorHistory = sortedHistory.filter((h) => h.scannedAt !== mdn.scannedAt);
  const previousEntry = priorHistory.length > 0 ? priorHistory[priorHistory.length - 1]! : null;
  const firstScannedAt = sortedHistory.length > 0 ? sortedHistory[0]!.scannedAt : mdn.scannedAt;
  const scoreDelta = previousEntry !== null ? mdn.score - previousEntry.score : null;

  let trend: GradeTrend = "INITIAL_SCAN";
  if (scoreDelta !== null) {
    if (scoreDelta >= 5) {
      trend = "IMPROVING";
    } else if (scoreDelta <= -10) {
      trend = "REGRESSING";
      risk += 5;
      flags.push("SECURITY_POSTURE_REGRESSED");
    } else {
      trend = "STABLE";
    }
  }

  const riskScore = Math.max(0, Math.min(100, Math.round(risk)));

  let riskTier: WebSecurityRiskTier;
  if (dns.dnssecBogus || riskScore >= 70) {
    riskTier = "CRITICAL";
  } else if (riskScore >= 40) {
    riskTier = "HIGH";
  } else if (riskScore >= 15) {
    riskTier = "MODERATE";
  } else {
    riskTier = "LOW";
  }

  const postureVerdict: WebPostureVerdict =
    riskTier === "LOW"
      ? "HARDENED"
      : riskTier === "MODERATE"
        ? "ACCEPTABLE"
        : riskTier === "HIGH"
          ? "WEAK"
          : "EXPOSED";

  const permissionsPolicyRaw = headers["permissions-policy"];
  const linkHeaderRaw = headers.link ?? "";

  return {
    domain: parsed.domain,
    registrable_domain: parsed.registrableDomain,
    risk_score: riskScore,
    risk_tier: riskTier,
    posture_verdict: postureVerdict,
    flags,
    priority_remediations: remediations.slice(0, 5),
    http_observatory: {
      grade: mdn.grade,
      score: mdn.score,
      scanned_at: mdn.scannedAt,
      http_status_code: mdn.httpStatusCode,
      tests_passed: mdn.testsPassed,
      tests_failed: mdn.testsFailed,
      tests_total: mdn.testsQuantity,
      algorithm_version: mdn.algorithmVersion,
    },
    controls: {
      https_redirect: {
        enforced: redirectsToHttps,
        result_code: redirectTest?.result ?? "unknown",
      },
      hsts: {
        implemented: hstsImplemented,
        max_age_seconds: effectiveHstsMaxAge,
        meets_six_month_minimum: hstsSixMonths,
        meets_one_year_recommended: hstsOneYear,
        include_subdomains: effectiveHstsIncludeSubDomains,
        preload_flag: effectiveHstsPreloadFlag,
        preloaded_in_browsers: hstsPreloaded,
        result_code: hstsTest?.result ?? "unknown",
      },
      csp: {
        implemented: cspImplemented,
        syntax_valid: !cspInvalid,
        blocks_unsafe_inline_scripts:
          cspImplemented && !cspUnsafeInlineScript && (parsedCsp.present || cspTest?.pass === true),
        blocks_unsafe_eval:
          cspImplemented && !cspUnsafeEval && (parsedCsp.present || cspTest?.pass === true),
        uses_strict_dynamic: parsedCsp.usesStrictDynamic,
        object_src_none: parsedCsp.hasObjectSrcNone,
        base_uri_restricted: parsedCsp.hasBaseUriRestricted,
        frame_ancestors_present: parsedCsp.hasFrameAncestors,
        upgrade_insecure_requests: parsedCsp.hasUpgradeInsecureRequests,
        result_code: cspResult,
      },
      framing: {
        protected: framingProtected,
        mechanism: framingMechanism,
        result_code: xfoResult || "unknown",
      },
      mime_sniffing: {
        nosniff_enforced: nosniffEnforced,
        result_code: nosniffTest?.result ?? "unknown",
      },
      cookies: {
        detected: cookiesDetected,
        secure_and_httponly_compliant: cookiesSecurePass,
        result_code: cookieResult,
      },
      referrer_policy: {
        status: referrerStatus,
        header_value: headers["referrer-policy"] ?? null,
        result_code: referrerTest?.result ?? "unknown",
      },
      subresource_integrity: {
        compliant: sriPass,
        result_code: sriTest?.result ?? "unknown",
      },
      cross_origin: {
        cors_allow_origin: acao,
        cors_safe: corsPass && !corsWildcardWithCredentials,
        coop_result: coopTest?.result ?? "unknown",
        coep_result: coepTest?.result ?? "unknown",
        corp_result: corpTest?.result ?? "unknown",
      },
      surface_hygiene: {
        permissions_policy_present: Boolean(permissionsPolicyRaw && permissionsPolicyRaw.trim().length > 0),
        restricted_permissions_count: countRestrictedPermissionsFeatures(permissionsPolicyRaw),
        server_banner_version_disclosed: serverVersionDisclosed,
        api_catalog_link_advertised: /\brel\s*=\s*"?api-catalog"?/i.test(linkHeaderRaw),
      },
    },
    tls_dns_posture: {
      dnssec_validated: dns.dnssecValidated,
      dnssec_bogus: dns.dnssecBogus,
      ipv6_aaaa_present: dns.ipv6Supported,
      caa: {
        present: dns.caa.present,
        inherited_from_registrable_domain: dns.caa.inheritedFromRegistrableDomain,
        critical_flag: dns.caa.criticalFlagPresent,
        restricts_issuance: dns.caa.restrictsIssuance,
        blocks_all_issuance: dns.caa.blocksAllIssuance,
        wildcard_issuance_blocked: dns.caa.wildcardIssuanceBlocked,
        authorized_cas: [...dns.caa.authorizedCas],
        wildcard_cas: [...dns.caa.wildcardCas],
        has_iodef_reporting: dns.caa.hasIodefReporting,
      },
      https_svcb: {
        present: dns.httpsSvcb.present,
        http3_h3_supported: dns.httpsSvcb.http3Supported,
        http2_h2_supported: dns.httpsSvcb.http2Supported,
        ech_encrypted_client_hello: dns.httpsSvcb.echAdvertised,
      },
      dane_tlsa: {
        present: dns.daneTlsa.present,
        record_count: dns.daneTlsa.recordCount,
        dnssec_backed: dns.daneTlsa.dnssecBacked,
        effective: dns.daneTlsa.effective,
      },
    },
    grade_trajectory: {
      historical_scan_count: sortedHistory.length,
      first_scanned_at: firstScannedAt,
      previous_grade: previousEntry?.grade ?? null,
      previous_score: previousEntry?.score ?? null,
      score_delta: scoreDelta,
      trend,
    },
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources: ["mdn_http_observatory_v2", "cloudflare_doh"],
      disclaimer: SECURITY_DISCLAIMER,
    },
  };
}
