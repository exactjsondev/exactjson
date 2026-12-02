import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache } from "../src/lib/cache";
import {
  parseCaaAnswers,
  parseHttpsSvcbAnswers,
  parseMdnAnalyzePayload,
} from "../src/packs/security/providers/webSecurity";
import { createWebSecurityHandler } from "../src/packs/security/routes/webSecurity";
import { parseRawCspHeader } from "../src/packs/security/services/webSecurity";
import type { AppBindings } from "../src/types";

const NOW_MS = Date.UTC(2026, 11, 1, 21, 30, 0);

function makeMdnAnalyzeResponse(overrides: Record<string, unknown> = {}) {
  return {
    history: [
      { id: 100, scanned_at: "2026-10-01T12:00:00.000Z", grade: "A", score: 100 },
      { id: 200, scanned_at: "2026-12-01T21:16:03.428Z", grade: "A+", score: 115 },
    ],
    scan: {
      id: 200,
      algorithm_version: 6,
      scanned_at: "2026-12-01T21:16:03.428Z",
      error: null,
      grade: "A+",
      score: 115,
      status_code: 200,
      tests_passed: 12,
      tests_failed: 0,
      tests_quantity: 12,
      response_headers: {
        "strict-transport-security": "max-age=31536000; includeSubDomains; preload",
        "content-security-policy":
          "default-src 'self'; script-src 'self'; object-src 'none'; base-uri 'none'; frame-ancestors 'none'",
        "x-content-type-options": "nosniff",
        "x-frame-options": "DENY",
        "referrer-policy": "strict-origin-when-cross-origin",
        "permissions-policy": "camera=(), microphone=(), geolocation=()",
        "access-control-allow-origin": "*",
        link: '<https://stripe.com/.well-known/api-catalog>; rel="api-catalog"',
        server: "cloudflare",
      },
      ...(overrides.scan as Record<string, unknown> | undefined),
    },
    tests: {
      "content-security-policy": {
        pass: true,
        result: "csp-implemented-with-no-unsafe",
        expectation: "csp-implemented-with-no-unsafe",
        score_modifier: 10,
        data: null,
      },
      "strict-transport-security": {
        pass: true,
        result: "hsts-preloaded",
        expectation: "hsts-implemented-max-age-at-least-six-months",
        score_modifier: 5,
        data: "max-age=31536000; includeSubDomains; preload",
      },
      "x-frame-options": {
        pass: true,
        result: "x-frame-options-implemented-via-csp",
        expectation: "x-frame-options-sameorigin-or-deny",
        score_modifier: 5,
        data: null,
      },
      "x-content-type-options": {
        pass: true,
        result: "x-content-type-options-nosniff",
        expectation: "x-content-type-options-nosniff",
        score_modifier: 0,
        data: null,
      },
      redirection: {
        pass: true,
        result: "redirection-to-https",
        expectation: "redirection-to-https",
        score_modifier: 0,
        data: null,
      },
      cookies: {
        pass: null,
        result: "cookies-not-found",
        expectation: "cookies-secure-with-httponly-sessions",
        score_modifier: 0,
        data: null,
      },
      "referrer-policy": {
        pass: true,
        result: "referrer-policy-private",
        expectation: "referrer-policy-private",
        score_modifier: 5,
        data: null,
      },
      "subresource-integrity": {
        pass: true,
        result: "sri-implemented-and-external-scripts-loaded-securely",
        expectation: "sri-implemented-and-external-scripts-loaded-securely",
        score_modifier: 0,
        data: null,
      },
      "cross-origin-resource-sharing": {
        pass: true,
        result: "cross-origin-resource-sharing-implemented-with-public-access",
        expectation: "cross-origin-resource-sharing-not-implemented",
        score_modifier: 0,
        data: null,
      },
      "cross-origin-opener-policy": {
        pass: true,
        result: "coop-same-origin",
        expectation: "coop-not-implemented",
        score_modifier: 0,
        data: null,
      },
      "cross-origin-embedder-policy": {
        pass: true,
        result: "coep-not-implemented",
        expectation: "coep-not-implemented",
        score_modifier: 0,
        data: null,
      },
      "cross-origin-resource-policy": {
        pass: null,
        result: "corp-not-implemented",
        expectation: "corp-implemented-with-same-site",
        score_modifier: 0,
        data: null,
      },
      ...(overrides.tests as Record<string, unknown> | undefined),
    },
  };
}

describe("security pack — /v1/net/web-security posture, RFC 8659 CAA, HTTPS/ECH & DANE TLSA", () => {
  it("parses RFC 8659 CAA issue/issuewild inheritance, deny-all ';', and RFC 9460 HTTPS h3/ECH", () => {
    const restricted = parseCaaAnswers(
      [
        { type: 257, data: '128 issue "letsencrypt.org; validationmethods=dns-01"' },
        { type: 257, data: '0 issue "digicert.com"' },
        { type: 257, data: '0 issuewild ";"' },
        { type: 257, data: '0 iodef "mailto:security@example.com"' },
      ],
      true,
    );
    expect(restricted).toEqual({
      present: true,
      inheritedFromRegistrableDomain: true,
      criticalFlagPresent: true,
      restrictsIssuance: true,
      blocksAllIssuance: false,
      wildcardIssuanceBlocked: true,
      authorizedCas: ["digicert.com", "letsencrypt.org"],
      wildcardCas: [],
      hasIodefReporting: true,
    });

    const blockAll = parseCaaAnswers([{ type: 257, data: '0 issue ";"' }], false);
    expect(blockAll.blocksAllIssuance).toBe(true);
    expect(blockAll.wildcardIssuanceBlocked).toBe(true);
    expect(blockAll.authorizedCas).toEqual([]);

    // Linear-time ReDoS guard on adversarial escaped backslash sequences + trailing non-quote
    const t0 = performance.now();
    const adversarialCaa = parseCaaAnswers(
      [{ type: 257, data: `0 issue "${"\\a".repeat(60)}"trailing` }],
      false,
    );
    expect(performance.now() - t0).toBeLessThan(20);
    expect(adversarialCaa.present).toBe(false);

    const svcb = parseHttpsSvcbAnswers([
      { type: 65, data: "0 target.cdn.example." },
      { type: 65, data: "1 . alpn=h3,h2 ech=AEX+DQBBXQ==" },
    ]);
    expect(svcb).toEqual({
      present: true,
      http3Supported: true,
      http2Supported: true,
      echAdvertised: true,
    });

    expect(parseMdnAnalyzePayload({ scan: { error: "invalid-hostname-lookup" } })).toEqual({
      status: "not_found",
    });
    expect(parseMdnAnalyzePayload({ scan: { error: "scan-failed" } })).toMatchObject({
      status: "unreachable",
    });

    // Multi-header W3C CSP3 §3.1 intersection: secondary policy with 'unsafe-inline'/'unsafe-eval' is caught
    const dualWeakCsp = parseRawCspHeader(
      "upgrade-insecure-requests, default-src 'self'; script-src 'self' 'unsafe-inline' 'unsafe-eval'",
    );
    expect(dualWeakCsp.hasUpgradeInsecureRequests).toBe(true);
    expect(dualWeakCsp.scriptAllowsUnsafeInline).toBe(true);
    expect(dualWeakCsp.allowsUnsafeEval).toBe(true);

    // Multi-header hardened CSP: framing in header 1 + strict nonce script policy in header 2
    const dualHardenedCsp = parseRawCspHeader(
      "frame-ancestors 'none', default-src 'none'; script-src 'nonce-r4nd0m' 'strict-dynamic'; base-uri 'none'",
    );
    expect(dualHardenedCsp.hasFrameAncestors).toBe(true);
    expect(dualHardenedCsp.hasObjectSrcNone).toBe(true);
    expect(dualHardenedCsp.hasBaseUriRestricted).toBe(true);
    expect(dualHardenedCsp.usesStrictDynamic).toBe(true);
    expect(dualHardenedCsp.scriptAllowsUnsafeInline).toBe(false);
    expect(dualHardenedCsp.allowsUnsafeEval).toBe(false);

    // CSP3 script-src-elem 'self' with fallback script-src 'unsafe-inline' still permits onclick=... attributes
    const attrLeakCsp = parseRawCspHeader("script-src 'unsafe-inline'; script-src-elem 'self'");
    expect(attrLeakCsp.scriptAllowsUnsafeInline).toBe(true);

    // Wildcard frame-ancestors * / https: must NOT count as restrictive clickjacking protection
    const wildcardFa = parseRawCspHeader("default-src 'self'; frame-ancestors *");
    expect(wildcardFa.hasFrameAncestors).toBe(true);
    expect(wildcardFa.hasRestrictiveFrameAncestors).toBe(false);
    const schemeWildcardFa = parseRawCspHeader("frame-ancestors https:");
    expect(schemeWildcardFa.hasRestrictiveFrameAncestors).toBe(false);
  });

  it("scores a hardened A+ host with parent-zone CAA inheritance, HTTP/3 ECH, and DNSSEC-backed DANE TLSA (200)", async () => {
    const requestedHosts = new Set<string>();
    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      requestedHosts.add(url.hostname);

      if (url.hostname === "observatory-api.mdn.mozilla.net") {
        return new Response(JSON.stringify(makeMdnAnalyzeResponse()), { status: 200 });
      }
      if (url.hostname === "cloudflare-dns.com") {
        const qname = url.searchParams.get("name");
        const qtype = url.searchParams.get("type");
        if (qtype === "A") {
          return new Response(
            JSON.stringify({ Status: 0, AD: true, Answer: [{ type: 1, data: "104.18.10.1" }] }),
            { status: 200 },
          );
        }
        if (qtype === "AAAA") {
          return new Response(
            JSON.stringify({ Status: 0, AD: true, Answer: [{ type: 28, data: "2606:4700::1" }] }),
            { status: 200 },
          );
        }
        if (qtype === "257" && qname === "api.stripe.com") {
          // Subdomain has no direct CAA -> triggers RFC 8659 parent climb to stripe.com
          return new Response(JSON.stringify({ Status: 0, AD: true, Answer: [] }), { status: 200 });
        }
        if (qtype === "257" && qname === "stripe.com") {
          return new Response(
            JSON.stringify({
              Status: 0,
              AD: true,
              Answer: [
                { type: 257, data: '0 issue "digicert.com"' },
                { type: 257, data: '0 iodef "mailto:security@stripe.com"' },
              ],
            }),
            { status: 200 },
          );
        }
        if (qtype === "65") {
          return new Response(
            JSON.stringify({
              Status: 0,
              AD: true,
              Answer: [{ type: 65, data: "1 . alpn=h3,h2 ech=AEX+DQBBXQ==" }],
            }),
            { status: 200 },
          );
        }
        if (qtype === "52") {
          return new Response(
            JSON.stringify({
              Status: 0,
              AD: true,
              Answer: [{ type: 52, data: "3 1 1 abcdef0123456789" }],
            }),
            { status: 200 },
          );
        }
      }
      throw new Error(`Unexpected upstream URL: ${url.toString()}`);
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/net/web-security",
      createWebSecurityHandler({
        cache: new BoundedTtlCache(32),
        fetchImpl: mockFetch,
        nowMs: () => NOW_MS,
      }),
    );

    const res = await app.request("http://localhost/v1/net/web-security?domain=https://api.stripe.com");
    expect(res.status).toBe(200);
    // Strict SSRF check: must never connect to api.stripe.com or stripe.com directly
    expect(Array.from(requestedHosts).sort()).toEqual([
      "cloudflare-dns.com",
      "observatory-api.mdn.mozilla.net",
    ]);

    const body = (await res.json()) as Record<string, unknown>;
    expect(body.domain).toBe("api.stripe.com");
    expect(body.registrable_domain).toBe("stripe.com");
    expect(body.risk_score).toBe(0);
    expect(body.risk_tier).toBe("LOW");
    expect(body.posture_verdict).toBe("HARDENED");
    expect(body.flags).toEqual([]);
    expect((body.grade_trajectory as Record<string, unknown>).trend).toBe("IMPROVING");
    expect((body.grade_trajectory as Record<string, unknown>).score_delta).toBe(15);

    const tlsDns = body.tls_dns_posture as {
      caa: Record<string, unknown>;
      https_svcb: Record<string, unknown>;
      dane_tlsa: Record<string, unknown>;
    };
    expect(tlsDns.caa.inherited_from_registrable_domain).toBe(true);
    expect(tlsDns.caa.authorized_cas).toEqual(["digicert.com"]);
    expect(tlsDns.https_svcb.ech_encrypted_client_hello).toBe(true);
    expect(tlsDns.dane_tlsa.effective).toBe(true);
  });

  it("flags weak headers, unsafe CSP, insecure cookies, wildcard+credentials CORS, unsigned TLSA, and server version leaks", async () => {
    const weakMdn = makeMdnAnalyzeResponse({
      scan: {
        grade: "F",
        score: 10,
        tests_passed: 3,
        tests_failed: 9,
        tests_quantity: 12,
        response_headers: {
          "content-security-policy": "default-src *; script-src 'unsafe-inline' 'unsafe-eval'",
          "access-control-allow-origin": "*",
          "access-control-allow-credentials": "true",
          server: "Apache/2.4.49 (Unix)",
          "x-powered-by": "PHP/8.1.2",
        },
      },
      tests: {
        "content-security-policy": {
          pass: false,
          result: "csp-implemented-with-unsafe-inline",
          score_modifier: -20,
        },
        "strict-transport-security": {
          pass: false,
          result: "hsts-not-implemented",
          score_modifier: -20,
          data: null,
        },
        "x-frame-options": {
          pass: false,
          result: "x-frame-options-not-implemented",
          score_modifier: -20,
        },
        "x-content-type-options": {
          pass: false,
          result: "x-content-type-options-not-implemented",
          score_modifier: -5,
        },
        redirection: {
          pass: false,
          result: "redirection-missing",
          score_modifier: -20,
        },
        cookies: {
          pass: false,
          result: "cookies-without-secure-flag",
          score_modifier: -20,
        },
        "subresource-integrity": {
          pass: false,
          result: "sri-not-implemented-using-external-scripts",
          score_modifier: -5,
        },
      },
    });

    const mockFetch: typeof fetch = async (input) => {
      const url = new URL(typeof input === "string" ? input : input.toString());
      if (url.hostname === "observatory-api.mdn.mozilla.net") {
        return new Response(JSON.stringify(weakMdn), { status: 200 });
      }
      const qtype = url.searchParams.get("type");
      if (qtype === "A") {
        return new Response(
          JSON.stringify({ Status: 0, AD: false, Answer: [{ type: 1, data: "93.184.216.34" }] }),
          { status: 200 },
        );
      }
      if (qtype === "52") {
        // Unsigned TLSA without AD=true
        return new Response(
          JSON.stringify({
            Status: 0,
            AD: false,
            Answer: [{ type: 52, data: "3 1 1 deadbeef" }],
          }),
          { status: 200 },
        );
      }
      return new Response(JSON.stringify({ Status: 0, AD: false, Answer: [] }), { status: 200 });
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/net/web-security",
      createWebSecurityHandler({
        cache: new BoundedTtlCache(32),
        fetchImpl: mockFetch,
        nowMs: () => NOW_MS,
      }),
    );

    const res = await app.request("http://localhost/v1/net/web-security?domain=legacy-portal.org");
    expect(res.status).toBe(200);
    const body = (await res.json()) as {
      risk_score: number;
      risk_tier: string;
      posture_verdict: string;
      flags: string[];
      priority_remediations: string[];
    };
    expect(body.risk_score).toBeGreaterThanOrEqual(75);
    expect(body.risk_tier).toBe("CRITICAL");
    expect(body.posture_verdict).toBe("EXPOSED");
    expect(body.flags).toEqual(
      expect.arrayContaining([
        "INSECURE_OR_MISSING_HTTPS_REDIRECT",
        "MISSING_HSTS",
        "CSP_UNSAFE_INLINE_SCRIPTS",
        "CSP_UNSAFE_EVAL",
        "CLICKJACKING_UNPROTECTED",
        "MISSING_X_CONTENT_TYPE_NOSNIFF",
        "INSECURE_COOKIE_FLAGS",
        "EXTERNAL_SCRIPTS_WITHOUT_SRI",
        "INSECURE_CORS_POLICY",
        "MISSING_DNS_CAA",
        "DANE_TLSA_WITHOUT_DNSSEC",
        "SERVER_OR_RUNTIME_BANNER_DISCLOSED",
      ]),
    );
    expect(body.priority_remediations.length).toBe(5);
  });

  it("enforces 400 validation, 404 NXDOMAIN/unreachable unsettled, and 502 fail-closed on MDN/DNSSEC errors", async () => {
    // 1. 400 validation (missing, IP literal, internal .local, URL with path/port)
    const validationApp = new Hono<AppBindings>();
    validationApp.get("/v1/net/web-security", createWebSecurityHandler());

    expect((await validationApp.request("http://localhost/v1/net/web-security")).status).toBe(400);
    expect(
      (await validationApp.request("http://localhost/v1/net/web-security?domain=127.0.0.1")).status,
    ).toBe(400);
    expect(
      (await validationApp.request("http://localhost/v1/net/web-security?domain=printer.local"))
        .status,
    ).toBe(400);
    expect(
      (
        await validationApp.request(
          "http://localhost/v1/net/web-security?domain=https://stripe.com:8443/path",
        )
      ).status,
    ).toBe(400);

    // 2. 404 on NXDOMAIN (MDN 422 invalid-hostname-lookup + DoH Status 3)
    const nxApp = new Hono<AppBindings>();
    nxApp.get(
      "/v1/net/web-security",
      createWebSecurityHandler({
        cache: new BoundedTtlCache(16),
        fetchImpl: async (input) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          if (url.hostname === "observatory-api.mdn.mozilla.net") {
            return new Response(JSON.stringify({ error: "invalid-hostname-lookup" }), {
              status: 422,
            });
          }
          return new Response(JSON.stringify({ Status: 3, AD: false }), { status: 200 });
        },
      }),
    );
    const nxRes = await nxApp.request("http://localhost/v1/net/web-security?domain=nonexistent-domain-xyz.com");
    expect(nxRes.status).toBe(404);
    expect(((await nxRes.json()) as { error: string }).error).toBe("DOMAIN_NOT_FOUND");

    // 3. 404 on MX-only / port-closed host (MDN 422 scan-failed)
    const mxOnlyApp = new Hono<AppBindings>();
    mxOnlyApp.get(
      "/v1/net/web-security",
      createWebSecurityHandler({
        cache: new BoundedTtlCache(16),
        fetchImpl: async (input) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          if (url.hostname === "observatory-api.mdn.mozilla.net") {
            return new Response(
              JSON.stringify({ error: "scan-failed", message: "The site seems to be down." }),
              { status: 422 },
            );
          }
          return new Response(
            JSON.stringify({ Status: 0, AD: false, Answer: [{ type: 1, data: "185.70.42.1" }] }),
            { status: 200 },
          );
        },
      }),
    );
    const mxRes = await mxOnlyApp.request("http://localhost/v1/net/web-security?domain=mail.protonmail.ch");
    expect(mxRes.status).toBe(404);
    expect(((await mxRes.json()) as { error: string }).error).toBe("WEB_ORIGIN_UNREACHABLE");

    // 4. 502 fail-closed when DNSSEC is BOGUS and blocks MDN resolution (never masquerades as 404 NXDOMAIN!)
    const bogusApp = new Hono<AppBindings>();
    bogusApp.get(
      "/v1/net/web-security",
      createWebSecurityHandler({
        cache: new BoundedTtlCache(16),
        fetchImpl: async (input) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          if (url.hostname === "observatory-api.mdn.mozilla.net") {
            return new Response(JSON.stringify({ error: "invalid-hostname-lookup" }), {
              status: 422,
            });
          }
          return new Response(
            JSON.stringify({ Status: 2, AD: false, Comment: ["EDE 6 (DNSSEC Bogus)"] }),
            { status: 200 },
          );
        },
      }),
    );
    const bogusRes = await bogusApp.request("http://localhost/v1/net/web-security?domain=dnssec-failed.org");
    expect(bogusRes.status).toBe(502);
    expect(((await bogusRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "DNSSEC_BOGUS_RESOLUTION_FAILURE",
    );

    // 4b. 502 DNSSEC_BOGUS_RESOLUTION_FAILURE is preserved even when MDN throws/times out
    const bogusTimeoutApp = new Hono<AppBindings>();
    bogusTimeoutApp.get(
      "/v1/net/web-security",
      createWebSecurityHandler({
        cache: new BoundedTtlCache(16),
        fetchImpl: async (input) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          if (url.hostname === "observatory-api.mdn.mozilla.net") {
            const abortErr = new Error("Aborted");
            abortErr.name = "AbortError";
            throw abortErr;
          }
          return new Response(
            JSON.stringify({ Status: 2, AD: false, Comment: ["EDE 6 (DNSSEC Bogus)"] }),
            { status: 200 },
          );
        },
      }),
    );
    const bogusTimeoutRes = await bogusTimeoutApp.request(
      "http://localhost/v1/net/web-security?domain=dnssec-failed.org",
    );
    expect(bogusTimeoutRes.status).toBe(502);
    expect(((await bogusTimeoutRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "DNSSEC_BOGUS_RESOLUTION_FAILURE",
    );

    // 5. 502 fail-closed when MDN HTTP Observatory returns 503 or redirects
    const outageApp = new Hono<AppBindings>();
    outageApp.get(
      "/v1/net/web-security",
      createWebSecurityHandler({
        cache: new BoundedTtlCache(16),
        fetchImpl: async (input) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          if (url.hostname === "observatory-api.mdn.mozilla.net") {
            return new Response("Service Unavailable", { status: 503 });
          }
          return new Response(
            JSON.stringify({ Status: 0, AD: true, Answer: [{ type: 1, data: "1.1.1.1" }] }),
            { status: 200 },
          );
        },
      }),
    );
    const outageRes = await outageApp.request("http://localhost/v1/net/web-security?domain=stripe.com");
    expect(outageRes.status).toBe(502);
    expect(((await outageRes.json()) as { upstream_error: string }).upstream_error).toBe(
      "MDN_OBSERVATORY_5XX",
    );

    // 6. Legacy nameservers returning NOTIMP (4) / REFUSED (5) on optional _443._tcp TLSA or HTTPS SVCB
    // degrade cleanly to present=false when A/AAAA/CAA resolve without DNSSEC bogus errors
    const legacyNsApp = new Hono<AppBindings>();
    legacyNsApp.get(
      "/v1/net/web-security",
      createWebSecurityHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          if (url.hostname === "observatory-api.mdn.mozilla.net") {
            return new Response(JSON.stringify(makeMdnAnalyzeResponse()), { status: 200 });
          }
          const qtype = url.searchParams.get("type");
          if (qtype === "52") {
            return new Response(JSON.stringify({ Status: 4, AD: false }), { status: 200 });
          }
          if (qtype === "65") {
            return new Response(JSON.stringify({ Status: 5, AD: false }), { status: 200 });
          }
          if (qtype === "A") {
            return new Response(
              JSON.stringify({ Status: 0, AD: false, Answer: [{ type: 1, data: "198.51.100.1" }] }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ Status: 0, AD: false, Answer: [] }), { status: 200 });
        },
      }),
    );
    const legacyNsRes = await legacyNsApp.request(
      "http://localhost/v1/net/web-security?domain=stripe.com",
    );
    expect(legacyNsRes.status).toBe(200);
    const legacyNsBody = (await legacyNsRes.json()) as {
      tls_dns_posture: {
        https_svcb: { present: boolean };
        dane_tlsa: { present: boolean };
      };
    };
    expect(legacyNsBody.tls_dns_posture.https_svcb.present).toBe(false);
    expect(legacyNsBody.tls_dns_posture.dane_tlsa.present).toBe(false);

    // 7. Fail-closed edge cases: Report-Only CSP (no enforcing CSP), wildcard frame-ancestors *,
    // structured MDN HSTS max_age fallback, fail-closed pass:null redirection, and intermediate CAA climb
    const edgeMdn = makeMdnAnalyzeResponse({
      scan: {
        grade: "C",
        score: 55,
        response_headers: {
          "content-security-policy": "default-src 'self'; frame-ancestors *",
          "x-content-type-options": "nosniff",
        },
      },
      tests: {
        "content-security-policy": {
          pass: false,
          result: "csp-not-implemented-but-reporting-enabled",
          score_modifier: -25,
        },
        "strict-transport-security": {
          pass: true,
          result: "hsts-implemented-max-age-at-least-six-months",
          score_modifier: 0,
          data: null,
          max_age: 31536000,
          include_sub_domains: true,
          preload: false,
          preloaded: false,
        },
        "x-frame-options": {
          pass: false,
          result: "x-frame-options-not-implemented",
          score_modifier: -20,
        },
        redirection: {
          pass: null,
          result: "redirection-unexpected",
          score_modifier: 0,
        },
        "subresource-integrity": {
          pass: null,
          result: "sri-not-implemented-but-all-scripts-loaded-from-secure-origin",
          score_modifier: 0,
        },
      },
    });
    const caaQueriedNames: string[] = [];
    const edgeApp = new Hono<AppBindings>();
    edgeApp.get(
      "/v1/net/web-security",
      createWebSecurityHandler({
        cache: new BoundedTtlCache(16),
        nowMs: () => NOW_MS,
        fetchImpl: async (input) => {
          const url = new URL(typeof input === "string" ? input : input.toString());
          if (url.hostname === "observatory-api.mdn.mozilla.net") {
            return new Response(JSON.stringify(edgeMdn), { status: 200 });
          }
          const qtype = url.searchParams.get("type");
          const qname = url.searchParams.get("name") ?? "";
          if (qtype === "257") {
            caaQueriedNames.push(qname);
            if (qname === "eu.stripe.com") {
              return new Response(
                JSON.stringify({
                  Status: 0,
                  AD: true,
                  Answer: [{ type: 257, data: '0 issue "letsencrypt.org"' }],
                }),
                { status: 200 },
              );
            }
            return new Response(JSON.stringify({ Status: 0, AD: true, Answer: [] }), {
              status: 200,
            });
          }
          if (qtype === "A") {
            return new Response(
              JSON.stringify({ Status: 0, AD: true, Answer: [{ type: 1, data: "198.51.100.2" }] }),
              { status: 200 },
            );
          }
          return new Response(JSON.stringify({ Status: 0, AD: true, Answer: [] }), { status: 200 });
        },
      }),
    );

    const edgeRes = await edgeApp.request(
      "http://localhost/v1/net/web-security?domain=app.eu.stripe.com",
    );
    expect(edgeRes.status).toBe(200);
    const edgeBody = (await edgeRes.json()) as {
      flags: string[];
      controls: {
        https_redirect: { enforced: boolean };
        hsts: {
          max_age_seconds: number | null;
          meets_six_month_minimum: boolean;
          meets_one_year_recommended: boolean;
        };
        csp: { implemented: boolean; blocks_unsafe_inline_scripts: boolean };
        framing: { protected: boolean; mechanism: string };
      };
      tls_dns_posture: { caa: { present: boolean; authorized_cas: string[] } };
    };
    expect(edgeBody.controls.csp.implemented).toBe(false);
    expect(edgeBody.controls.csp.blocks_unsafe_inline_scripts).toBe(false);
    expect(edgeBody.flags).toContain("MISSING_CSP");
    expect(edgeBody.controls.framing.protected).toBe(false);
    expect(edgeBody.controls.framing.mechanism).toBe("NONE");
    expect(edgeBody.flags).toContain("CLICKJACKING_UNPROTECTED");
    expect(edgeBody.controls.https_redirect.enforced).toBe(false);
    expect(edgeBody.flags).toContain("INSECURE_OR_MISSING_HTTPS_REDIRECT");
    expect(edgeBody.flags).not.toContain("EXTERNAL_SCRIPTS_WITHOUT_SRI");
    expect(edgeBody.controls.hsts.max_age_seconds).toBe(31536000);
    expect(edgeBody.controls.hsts.meets_six_month_minimum).toBe(true);
    expect(edgeBody.controls.hsts.meets_one_year_recommended).toBe(true);
    expect(edgeBody.flags).not.toContain("WEAK_HSTS_MAX_AGE");
    // Label-by-label CAA climb stops at intermediate zone eu.stripe.com without needing stripe.com
    expect(caaQueriedNames).toEqual(["app.eu.stripe.com", "eu.stripe.com"]);
    expect(edgeBody.tls_dns_posture.caa.present).toBe(true);
    expect(edgeBody.tls_dns_posture.caa.authorized_cas).toEqual(["letsencrypt.org"]);

    // Retain raw HSTS header string while stripping verbose non-HSTS test payloads (e.g., SRI script maps) from cache
    const parsedMdn = parseMdnAnalyzePayload(
      makeMdnAnalyzeResponse({
        tests: {
          "strict-transport-security": {
            pass: true,
            result: "hsts-preloaded",
            score_modifier: 0,
            data: "max-age=31536000; includeSubDomains; preload",
          },
          "subresource-integrity": {
            pass: false,
            result: "sri-not-implemented-but-external-scripts-loaded-securely",
            score_modifier: -5,
            data: { "https://cdn.example.net/app.js": { integrity: null, crossorigin: null } },
          },
        },
      }),
    );
    expect(parsedMdn.status).toBe("ok");
    if (parsedMdn.status === "ok") {
      expect(parsedMdn.data.tests["strict-transport-security"]?.data).toBe(
        "max-age=31536000; includeSubDomains; preload",
      );
      expect(parsedMdn.data.tests["subresource-integrity"]?.data).toBeNull();
    }
  });
});
