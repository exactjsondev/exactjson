import { Hono } from "hono";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache } from "../src/lib/cache";
import { createCensorshipCheckHandler } from "../src/packs/security/routes/censorshipCheck";
import { createCloudStatusHandler } from "../src/packs/security/routes/cloudStatus";
import { createDomainTrustHandler } from "../src/packs/security/routes/domainTrust";
import { createModelAuditHandler } from "../src/packs/security/routes/modelAudit";
import { parseDomainInput } from "../src/packs/security/validation";
import type { AppBindings } from "../src/types";

describe("security pack — domain-trust, cloud-status, model-audit, and censorship-check", () => {
  it("audits domain trust (1.1.1.1 DoH, 1.1.1.2 malware sinkhole, IANA RDAP age, .ai missing RDAP, 404 NXDOMAIN, and fail-closed 502)", async () => {
    const dohRdapFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));

      // IANA RDAP bootstrap (has .com, intentionally omits .ai)
      if (url.hostname === "data.iana.org" && url.pathname === "/rdap/dns.json") {
        return new Response(
          JSON.stringify({
            services: [[["com", "net"], ["https://rdap.verisign.com/com/v1/"]]],
          }),
          { status: 200 }
        );
      }

      // Verisign RDAP for stripe.com and fresh-phish.com
      if (url.hostname === "rdap.verisign.com") {
        if (url.pathname.endsWith("/domain/stripe.com")) {
          return new Response(
            JSON.stringify({
              ldhName: "STRIPE.COM",
              status: ["client transfer prohibited", "server delete prohibited"],
              events: [
                { eventAction: "registration", eventDate: "1995-09-12T04:00:00Z" },
                { eventAction: "expiration", eventDate: "2035-09-11T04:00:00Z" },
              ],
              entities: [
                {
                  roles: ["registrar"],
                  vcardArray: [
                    "vcard",
                    [
                      ["version", {}, "text", "4.0"],
                      ["fn", {}, "text", "MarkMonitor Inc."],
                    ],
                  ],
                },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.pathname.endsWith("/domain/bad-malware.com")) {
          return new Response(
            JSON.stringify({
              ldhName: "BAD-MALWARE.COM",
              status: [],
              events: [{ eventAction: "registration", eventDate: "2026-11-20T00:00:00Z" }],
            }),
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      }

      // Cloudflare 1.1.1.2 Security DoH
      if (url.hostname === "security.cloudflare-dns.com") {
        const name = url.searchParams.get("name");
        if (name === "bad-malware.com") {
          return new Response(
            JSON.stringify({
              Status: 0,
              AD: false,
              Comment: ["EDE 16 (Censored): Blocked by Malware filter"],
              Answer: [{ name: "bad-malware.com", type: 1, TTL: 60, data: "0.0.0.0" }],
            }),
            { status: 200 }
          );
        }
        return new Response(
          JSON.stringify({
            Status: 0,
            AD: false,
            Answer: [{ name, type: 1, TTL: 300, data: "104.18.10.12" }],
          }),
          { status: 200 }
        );
      }

      // Cloudflare 1.1.1.1 Standard DoH
      if (url.hostname === "cloudflare-dns.com") {
        const name = url.searchParams.get("name") ?? "";
        const qtype = url.searchParams.get("type") ?? "A";

        if (name === "nxdomain-ghost.com" || name === "_dmarc.nxdomain-ghost.com") {
          return new Response(JSON.stringify({ Status: 3, AD: false }), { status: 200 });
        }

        if (name === "stripe.com") {
          if (qtype === "A") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [{ name: "stripe.com", type: 1, TTL: 300, data: "34.111.10.1" }],
              }),
              { status: 200 }
            );
          }
          if (qtype === "AAAA") {
            return new Response(JSON.stringify({ Status: 0, AD: true, Answer: [] }), { status: 200 });
          }
          if (qtype === "MX") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [{ name: "stripe.com", type: 15, TTL: 300, data: "1 aspmx.l.google.com." }],
              }),
              { status: 200 }
            );
          }
          if (qtype === "TXT") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [
                  {
                    name: "stripe.com",
                    type: 16,
                    TTL: 300,
                    data: '"v=spf1 include:_spf.stripe.com -all"',
                  },
                ],
              }),
              { status: 200 }
            );
          }
        }

        if (name === "_dmarc.stripe.com" && qtype === "TXT") {
          return new Response(
            JSON.stringify({
              Status: 0,
              AD: true,
              Answer: [
                {
                  name: "_dmarc.stripe.com",
                  type: 16,
                  TTL: 300,
                  data: '"v=DMARC1; p=reject; rua=mailto:dmarc@stripe.com"',
                },
              ],
            }),
            { status: 200 }
          );
        }

        if (name === "perplexity.ai" || name === "_dmarc.perplexity.ai") {
          if (name === "perplexity.ai" && qtype === "A") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: false,
                Answer: [{ name: "perplexity.ai", type: 1, TTL: 300, data: "104.18.26.48" }],
              }),
              { status: 200 }
            );
          }
          if (name === "perplexity.ai" && qtype === "TXT") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: false,
                Answer: [{ name: "perplexity.ai", type: 16, TTL: 300, data: '"v=spf1 ~all"' }],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.perplexity.ai" && qtype === "TXT") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: false,
                Answer: [{ name: "_dmarc.perplexity.ai", type: 16, TTL: 300, data: '"v=DMARC1; p=quarantine"' }],
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ Status: 0, AD: false, Answer: [] }), { status: 200 });
        }

        if (name === "bad-malware.com" || name === "_dmarc.bad-malware.com") {
          if (name === "bad-malware.com" && qtype === "A") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: false,
                Answer: [{ name: "bad-malware.com", type: 1, TTL: 60, data: "198.51.100.99" }],
              }),
              { status: 200 }
            );
          }
          return new Response(JSON.stringify({ Status: 0, AD: false, Answer: [] }), { status: 200 });
        }
      }

      return new Response("err", { status: 500 });
    };

    const app = new Hono<AppBindings>();
    const cache = new BoundedTtlCache(50);
    app.get(
      "/v1/net/domain-trust",
      createDomainTrustHandler({
        cache,
        rdapBootstrapCache: cache,
        fetchImpl: dohRdapFetch,
        nowMs: () => Date.parse("2026-11-26T00:00:00Z"),
      })
    );

    // 400 validation (missing, reserved .local, URL with path, raw IP)
    expect((await app.request("http://localhost/v1/net/domain-trust")).status).toBe(400);
    expect(
      (await app.request("http://localhost/v1/net/domain-trust?domain=printer.local")).status
    ).toBe(400);
    expect(
      (await app.request("http://localhost/v1/net/domain-trust?domain=https://stripe.com/login"))
        .status
    ).toBe(400);
    expect(
      (await app.request("http://localhost/v1/net/domain-trust?domain=127.0.0.1")).status
    ).toBe(400);
    expect(
      (await app.request("http://localhost/v1/net/domain-trust?domain=co.uk")).status
    ).toBe(400);

    // 404 NXDOMAIN (unsettled)
    expect(
      (await app.request("http://localhost/v1/net/domain-trust?domain=nxdomain-ghost.com")).status
    ).toBe(404);

    // 200 HIGH trust domain (stripe.com)
    const stripeRes = await app.request("http://localhost/v1/net/domain-trust?domain=stripe.com");
    expect(stripeRes.status).toBe(200);
    const stripeJson = (await stripeRes.json()) as {
      trust_tier: string;
      risk_score: number;
      security: {
        malware_sinkholed: boolean;
        dnssec_validated: boolean;
        spf_all_qualifier: string;
        dmarc_policy: string;
      };
      registration: {
        rdap_supported: boolean;
        domain_age_days: number;
        registrar: string;
        transfer_locked: boolean;
      };
    };
    expect(stripeJson.trust_tier).toBe("HIGH");
    expect(stripeJson.risk_score).toBeLessThan(15);
    expect(stripeJson.security.malware_sinkholed).toBe(false);
    expect(stripeJson.security.dnssec_validated).toBe(true);
    expect(stripeJson.security.spf_all_qualifier).toBe("-all");
    expect(stripeJson.security.dmarc_policy).toBe("reject");
    expect(stripeJson.registration.rdap_supported).toBe(true);
    expect(stripeJson.registration.domain_age_days).toBeGreaterThan(10000);
    expect(stripeJson.registration.registrar).toBe("MarkMonitor Inc.");
    expect(stripeJson.registration.transfer_locked).toBe(true);

    // 200 .ai domain missing from IANA RDAP -> caps trust_tier at MODERATE and flags RDAP_UNAVAILABLE_FOR_TLD
    const aiRes = await app.request("http://localhost/v1/net/domain-trust?domain=perplexity.ai");
    expect(aiRes.status).toBe(200);
    const aiJson = (await aiRes.json()) as {
      trust_tier: string;
      flags: string[];
      registration: { rdap_supported: boolean; domain_age_days: number | null };
    };
    expect(aiJson.registration.rdap_supported).toBe(false);
    expect(aiJson.registration.domain_age_days).toBeNull();
    expect(aiJson.flags).toContain("RDAP_UNAVAILABLE_FOR_TLD");
    expect(aiJson.trust_tier).toBe("MODERATE");

    // 200 Malware sinkholed domain -> CRITICAL
    const badRes = await app.request("http://localhost/v1/net/domain-trust?domain=bad-malware.com");
    expect(badRes.status).toBe(200);
    const badJson = (await badRes.json()) as {
      trust_tier: string;
      risk_score: number;
      flags: string[];
      security: { malware_sinkholed: boolean };
    };
    expect(badJson.trust_tier).toBe("CRITICAL");
    expect(badJson.risk_score).toBeGreaterThanOrEqual(85);
    expect(badJson.security.malware_sinkholed).toBe(true);
    expect(badJson.flags).toContain("MALWARE_SINKHOLED_1_1_1_2");

    // 502 fail-closed if 1.1.1.2 Security DoH fails
    const downApp = new Hono<AppBindings>();
    downApp.get(
      "/v1/net/domain-trust",
      createDomainTrustHandler({
        cache: new BoundedTtlCache(10),
        rdapBootstrapCache: new BoundedTtlCache(10),
        fetchImpl: async (input) => {
          if (String(input).includes("security.cloudflare-dns.com")) {
            return new Response("down", { status: 503 });
          }
          return dohRdapFetch(input);
        },
      })
    );
    expect(
      (await downApp.request("http://localhost/v1/net/domain-trust?domain=stripe.com")).status
    ).toBe(502);

    // 502 fail-closed if 1.1.1.2 Security DoH returns HTTP 200 with Status: 2 (SERVFAIL)
    const secServfailApp = new Hono<AppBindings>();
    secServfailApp.get(
      "/v1/net/domain-trust",
      createDomainTrustHandler({
        cache: new BoundedTtlCache(10),
        rdapBootstrapCache: new BoundedTtlCache(10),
        fetchImpl: async (input) => {
          if (String(input).includes("security.cloudflare-dns.com")) {
            return new Response(JSON.stringify({ Status: 2, AD: false }), { status: 200 });
          }
          return dohRdapFetch(input);
        },
      })
    );
    expect(
      (await secServfailApp.request("http://localhost/v1/net/domain-trust?domain=stripe.com"))
        .status
    ).toBe(502);

    // EDE 9 (DNSKEY Missing) on 1.1.1.1 flags DNSSEC_BOGUS -> CRITICAL
    const dnssecBogusApp = new Hono<AppBindings>();
    dnssecBogusApp.get(
      "/v1/net/domain-trust",
      createDomainTrustHandler({
        cache: new BoundedTtlCache(10),
        rdapBootstrapCache: new BoundedTtlCache(10),
        fetchImpl: async (input) => {
          const u = new URL(String(input));
          if (
            u.hostname === "cloudflare-dns.com" &&
            u.searchParams.get("name") === "stripe.com" &&
            u.searchParams.get("type") === "A"
          ) {
            return new Response(
              JSON.stringify({ Status: 2, AD: false, Comment: ["EDE 9 (DNSKEY Missing)"] }),
              { status: 200 }
            );
          }
          return dohRdapFetch(input);
        },
      })
    );
    const bogusRes = await dnssecBogusApp.request(
      "http://localhost/v1/net/domain-trust?domain=stripe.com"
    );
    expect(bogusRes.status).toBe(200);
    const bogusJson = (await bogusRes.json()) as { trust_tier: string; flags: string[] };
    expect(bogusJson.trust_tier).toBe("CRITICAL");
    expect(bogusJson.flags).toContain("DNSSEC_BOGUS");
  });

  it("validates Unicode IDNs and Punycode TLDs while rejecting URL injection, percent smuggling, broken xn--, and illegal hyphens", () => {
    const invalidInputs = [
      "evil.com@stripe.com",
      "https://@stripe.com",
      "stripe.com:8443",
      "https://stripe.com:443",
      "http://stripe.com:80",
      "stripe.com/path",
      "stripe.com..",
      "münchen.de\u3002\u3002",
      "stripe%2ecom",
      "https://münchen%2ede",
      "https://stripe.com\uFF0Flogin",
      "\uFF11\uFF12\uFF17\u3002\uFF10\u3002\uFF10\u3002\uFF11",
      "-münchen.de",
      "münchen-.de",
      "https://-münchen.de",
      "xn---mnchen-o2a.de",
      "xn--a.com",
      "xn--9999999999999999999999.com",
      "127.0.0.1",
      "printer.local",
      "co.uk",
      `${"a".repeat(510)}.com`,
    ];
    for (const raw of invalidInputs) {
      expect(parseDomainInput(raw).ok, `Expected '${raw}' to be rejected`).toBe(false);
    }

    expect(parseDomainInput("münchen.de")).toEqual({
      ok: true,
      value: {
        domain: "xn--mnchen-3ya.de",
        registrableDomain: "xn--mnchen-3ya.de",
        tld: "de",
      },
    });
    expect(parseDomainInput("https://MÜNCHEN.DE/")).toEqual({
      ok: true,
      value: {
        domain: "xn--mnchen-3ya.de",
        registrableDomain: "xn--mnchen-3ya.de",
        tld: "de",
      },
    });
    expect(parseDomainInput("аррӏе.com")).toEqual({
      ok: true,
      value: {
        domain: "xn--80ak6aa92e.com",
        registrableDomain: "xn--80ak6aa92e.com",
        tld: "com",
      },
    });
    expect(parseDomainInput("мвд.рф")).toEqual({
      ok: true,
      value: {
        domain: "xn--b1aew.xn--p1ai",
        registrableDomain: "xn--b1aew.xn--p1ai",
        tld: "xn--p1ai",
      },
    });
    expect(parseDomainInput("firma.xn--vermgensberater-ctb")).toEqual({
      ok: true,
      value: {
        domain: "firma.xn--vermgensberater-ctb",
        registrableDomain: "firma.xn--vermgensberater-ctb",
        tld: "xn--vermgensberater-ctb",
      },
    });
  });

  it("audits RFC 7489 subdomain DMARC sp=/pct=/duplicates, SPF PermError/lookups, IDN homograph risk, RDAP holds, and org-domain DNSSEC bogus", async () => {
    const enrichedDohRdapFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));

      if (url.hostname === "data.iana.org" && url.pathname === "/rdap/dns.json") {
        return new Response(
          JSON.stringify({
            services: [[["com"], ["https://rdap.verisign.com/com/v1/"]]],
          }),
          { status: 200 }
        );
      }

      if (url.hostname === "rdap.verisign.com") {
        if (url.pathname.endsWith("/domain/legacy-corp.com")) {
          return new Response(
            JSON.stringify({
              status: ["client transfer prohibited"],
              events: [
                { eventAction: "registration", eventDate: "2010-01-01T00:00:00Z" },
                { eventAction: "expiration", eventDate: "0001-01-01T00:00:00Z" },
              ],
            }),
            { status: 200 }
          );
        }
        if (url.pathname.endsWith("/domain/xn--80ak6aa92e.com")) {
          return new Response(
            JSON.stringify({
              status: ["server hold"],
              events: [
                { eventAction: "registration", eventDate: "2020-01-01T00:00:00Z" },
                { eventAction: "expiration", eventDate: "2026-12-10T00:00:00Z" },
              ],
            }),
            { status: 200 }
          );
        }
        if (
          url.pathname.endsWith("/domain/example-corp.com") ||
          url.pathname.endsWith("/domain/bogus-org.com")
        ) {
          return new Response(
            JSON.stringify({
              status: ["client transfer prohibited"],
              events: [
                { eventAction: "registration", eventDate: "2015-01-01T00:00:00Z" },
                { eventAction: "expiration", eventDate: "2030-01-01T00:00:00Z" },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response("not found", { status: 404 });
      }

      if (url.hostname === "security.cloudflare-dns.com") {
        return new Response(
          JSON.stringify({
            Status: 0,
            AD: false,
            Answer: [{ name: url.searchParams.get("name"), type: 1, TTL: 300, data: "93.184.216.34" }],
          }),
          { status: 200 }
        );
      }

      if (url.hostname === "cloudflare-dns.com") {
        const name = url.searchParams.get("name") ?? "";
        const qtype = url.searchParams.get("type") ?? "A";

        if (qtype === "A") {
          return new Response(
            JSON.stringify({
              Status: 0,
              AD: true,
              Answer: [{ name, type: 1, TTL: 300, data: "93.184.216.34" }],
            }),
            { status: 200 }
          );
        }
        if (qtype === "AAAA" || qtype === "MX") {
          return new Response(JSON.stringify({ Status: 0, AD: true, Answer: [] }), { status: 200 });
        }

        if (qtype === "TXT") {
          if (name === "mail.legacy-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [
                  {
                    name,
                    type: 16,
                    TTL: 300,
                    data: '"v=spf1 include:a.com include:b.com include:c.com include:d.com include:e.com " "include:f.com include:g.com include:h.com include:i.com a mx -all"',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.mail.legacy-corp.com") {
            return new Response(JSON.stringify({ Status: 3, AD: true }), { status: 200 });
          }
          if (name === "_dmarc.legacy-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [
                  {
                    name,
                    type: 16,
                    TTL: 300,
                    data: '"v=DMARC1; p=reject; sp=none; pct=10"',
                  },
                ],
              }),
              { status: 200 }
            );
          }

          if (name === "xn--80ak6aa92e.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: false,
                Answer: [
                  { name, type: 16, TTL: 300, data: '"v=spf1 -all"' },
                  { name, type: 16, TTL: 300, data: '"v=spf1 +all"' },
                ],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.xn--80ak6aa92e.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: false,
                Answer: [{ name, type: 16, TTL: 300, data: '"v=DMARC1; p=reject; pct=0"' }],
              }),
              { status: 200 }
            );
          }

          if (name === "partial.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [{ name, type: 16, TTL: 300, data: '"v=spf1 -all"' }],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.partial.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [
                  { name, type: 16, TTL: 300, data: '"v=DMARC1; p=quarantine; sp=none; pct=25"' },
                ],
              }),
              { status: 200 }
            );
          }

          if (name === "dup-dmarc.legacy-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [{ name, type: 16, TTL: 300, data: '"v=spf1 -all"' }],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.dup-dmarc.legacy-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [
                  { name, type: 16, TTL: 300, data: '"v=DMARC1; p=reject"' },
                  { name, type: 16, TTL: 300, data: '"v=DMARC1; p=none"' },
                ],
              }),
              { status: 200 }
            );
          }

          if (name === "sub.bogus-org.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: false,
                Answer: [{ name, type: 16, TTL: 300, data: '"v=spf1 -all"' }],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.sub.bogus-org.com") {
            return new Response(JSON.stringify({ Status: 3, AD: false }), { status: 200 });
          }
          if (name === "_dmarc.bogus-org.com") {
            return new Response(
              JSON.stringify({ Status: 2, AD: false, Comment: ["EDE 9 (DNSKEY Missing)"] }),
              { status: 200 }
            );
          }
        }
      }

      return new Response("err", { status: 500 });
    };

    const app = new Hono<AppBindings>();
    const cache = new BoundedTtlCache(50);
    app.get(
      "/v1/net/domain-trust",
      createDomainTrustHandler({
        cache,
        rdapBootstrapCache: cache,
        fetchImpl: enrichedDohRdapFetch,
        nowMs: () => Date.parse("2026-11-26T00:00:00Z"),
      })
    );

    // 1. Subdomain inheriting org DMARC p=reject; sp=none; pct=10 + 11-lookup SPF + pre-1990 RDAP sentinel
    const subRes = await app.request(
      "http://localhost/v1/net/domain-trust?domain=mail.legacy-corp.com"
    );
    expect(subRes.status).toBe(200);
    const subJson = (await subRes.json()) as {
      flags: string[];
      security: {
        spf_record_count: number;
        spf_permerror: boolean;
        spf_direct_lookup_count: number;
        dmarc_policy: string | null;
        dmarc_subdomain_policy: string | null;
        dmarc_effective_policy: string | null;
        dmarc_pct: number | null;
        dmarc_inherited_from_org_domain: boolean;
        dmarc_enforced: boolean;
        is_idn_punycode: boolean;
      };
      registration: { days_until_expiry: number | null; registry_hold: boolean | null };
    };
    expect(subJson.security.spf_record_count).toBe(1);
    expect(subJson.security.spf_direct_lookup_count).toBe(11);
    expect(subJson.security.spf_permerror).toBe(true);
    expect(subJson.security.dmarc_inherited_from_org_domain).toBe(true);
    expect(subJson.security.dmarc_policy).toBe("reject");
    expect(subJson.security.dmarc_subdomain_policy).toBe("none");
    expect(subJson.security.dmarc_effective_policy).toBe("none");
    expect(subJson.security.dmarc_pct).toBe(10);
    expect(subJson.security.dmarc_enforced).toBe(false);
    expect(subJson.security.is_idn_punycode).toBe(false);
    expect(subJson.registration.days_until_expiry).toBeNull();
    expect(subJson.registration.registry_hold).toBe(false);
    expect(subJson.flags).toContain("DMARC_MONITOR_ONLY");
    expect(subJson.flags).toContain("SPF_EXCEEDS_10_LOOKUP_LIMIT");
    expect(subJson.flags).not.toContain("DMARC_PARTIAL_ENFORCEMENT");
    expect(subJson.flags).not.toContain("DOMAIN_EXPIRING_UNDER_30D");

    // 2. Cyrillic homograph IDN + duplicate SPF worst-qualifier (+all) + pct=0 DMARC + RDAP hold + <30d expiry
    const idnRes = await app.request(
      `http://localhost/v1/net/domain-trust?domain=${encodeURIComponent("аррӏе.com")}`
    );
    expect(idnRes.status).toBe(200);
    const idnJson = (await idnRes.json()) as {
      domain: string;
      flags: string[];
      security: {
        is_idn_punycode: boolean;
        spf_record_count: number;
        spf_all_qualifier: string | null;
        spf_permerror: boolean;
        dmarc_pct: number | null;
        dmarc_enforced: boolean;
      };
      registration: { days_until_expiry: number | null; registry_hold: boolean | null };
    };
    expect(idnJson.domain).toBe("xn--80ak6aa92e.com");
    expect(idnJson.security.is_idn_punycode).toBe(true);
    expect(idnJson.security.spf_record_count).toBe(2);
    expect(idnJson.security.spf_all_qualifier).toBe("+all");
    expect(idnJson.security.spf_permerror).toBe(true);
    expect(idnJson.security.dmarc_pct).toBe(0);
    expect(idnJson.security.dmarc_enforced).toBe(false);
    expect(idnJson.registration.days_until_expiry).toBe(14);
    expect(idnJson.registration.registry_hold).toBe(true);
    expect(idnJson.flags).toContain("IDN_PUNYCODE_HOMOGRAPH_RISK");
    expect(idnJson.flags).toContain("SPF_DUPLICATE_PERMERROR");
    expect(idnJson.flags).toContain("DANGEROUS_SPF_PLUS_ALL");
    expect(idnJson.flags).toContain("DMARC_PCT_ZERO_INEFFECTIVE");
    expect(idnJson.flags).toContain("DOMAIN_EXPIRING_UNDER_30D");
    expect(idnJson.flags).toContain("RDAP_REGISTRY_HOLD");

    // 3. Direct subdomain DMARC with p=quarantine; sp=none; pct=25 uses p= (not sp=) and flags partial enforcement
    const partialRes = await app.request(
      "http://localhost/v1/net/domain-trust?domain=partial.example-corp.com"
    );
    expect(partialRes.status).toBe(200);
    const partialJson = (await partialRes.json()) as {
      flags: string[];
      security: {
        dmarc_inherited_from_org_domain: boolean;
        dmarc_effective_policy: string | null;
        dmarc_enforced: boolean;
      };
    };
    expect(partialJson.security.dmarc_inherited_from_org_domain).toBe(false);
    expect(partialJson.security.dmarc_effective_policy).toBe("quarantine");
    expect(partialJson.security.dmarc_enforced).toBe(true);
    expect(partialJson.flags).toContain("DMARC_PARTIAL_ENFORCEMENT");

    // 4. Duplicate v=DMARC1 on subdomain terminates discovery per RFC 7489 §6.6.3 (no parent fallback)
    const dupDmarcRes = await app.request(
      "http://localhost/v1/net/domain-trust?domain=dup-dmarc.legacy-corp.com"
    );
    expect(dupDmarcRes.status).toBe(200);
    const dupDmarcJson = (await dupDmarcRes.json()) as {
      flags: string[];
      security: {
        dmarc_present: boolean;
        dmarc_effective_policy: string | null;
        dmarc_enforced: boolean;
        dmarc_inherited_from_org_domain: boolean;
      };
    };
    expect(dupDmarcJson.security.dmarc_present).toBe(true);
    expect(dupDmarcJson.security.dmarc_effective_policy).toBeNull();
    expect(dupDmarcJson.security.dmarc_enforced).toBe(false);
    expect(dupDmarcJson.security.dmarc_inherited_from_org_domain).toBe(false);
    expect(dupDmarcJson.flags).toContain("DMARC_INVALID_OR_DUPLICATE");

    // 5. DNSSEC bogus on org-domain _dmarc fallback propagates to CRITICAL + DNSSEC_BOGUS
    const orgBogusRes = await app.request(
      "http://localhost/v1/net/domain-trust?domain=sub.bogus-org.com"
    );
    expect(orgBogusRes.status).toBe(200);
    const orgBogusJson = (await orgBogusRes.json()) as { trust_tier: string; flags: string[] };
    expect(orgBogusJson.trust_tier).toBe("CRITICAL");
    expect(orgBogusJson.flags).toContain("DNSSEC_BOGUS");
  });

  it("enforces RFC 7489 DMARC tag uniqueness/ordering and RFC 7208 implicit neutral SPF without penalizing redirect=", async () => {
    const rfcStrictFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));

      if (url.hostname === "data.iana.org" && url.pathname === "/rdap/dns.json") {
        return new Response(
          JSON.stringify({
            services: [[["com"], ["https://rdap.verisign.com/com/v1/"]]],
          }),
          { status: 200 }
        );
      }

      if (url.hostname === "rdap.verisign.com") {
        return new Response(
          JSON.stringify({
            status: ["client transfer prohibited"],
            events: [
              { eventAction: "registration", eventDate: "2012-01-01T00:00:00Z" },
              { eventAction: "expiration", eventDate: "2032-01-01T00:00:00Z" },
            ],
          }),
          { status: 200 }
        );
      }

      if (url.hostname === "security.cloudflare-dns.com") {
        return new Response(
          JSON.stringify({
            Status: 0,
            AD: false,
            Answer: [{ name: url.searchParams.get("name"), type: 1, TTL: 300, data: "93.184.216.34" }],
          }),
          { status: 200 }
        );
      }

      if (url.hostname === "cloudflare-dns.com") {
        const name = url.searchParams.get("name") ?? "";
        const qtype = url.searchParams.get("type") ?? "A";
        if (qtype === "A") {
          return new Response(
            JSON.stringify({
              Status: 0,
              AD: true,
              Answer: [{ name, type: 1, TTL: 300, data: "93.184.216.34" }],
            }),
            { status: 200 }
          );
        }
        if (qtype === "AAAA" || qtype === "MX") {
          return new Response(JSON.stringify({ Status: 0, AD: true, Answer: [] }), { status: 200 });
        }
        if (qtype === "TXT") {
          if (name === "dup-tag.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [{ name, type: 16, TTL: 300, data: '"v=spf1 a mx"' }],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.dup-tag.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [
                  {
                    name,
                    type: 16,
                    TTL: 300,
                    data: '"v=DMARC1; p=none; p=reject; pct=0; pct=100"',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          if (name === "reordered-p.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [
                  { name, type: 16, TTL: 300, data: '"v=spf1 redirect=_spf.example-corp.com"' },
                ],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.reordered-p.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [
                  {
                    name,
                    type: 16,
                    TTL: 300,
                    data: '"v=DMARC1; rua=mailto:sec@example-corp.com; p=reject"',
                  },
                ],
              }),
              { status: 200 }
            );
          }
          if (name === "delegated.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [
                  { name, type: 16, TTL: 300, data: '"v=spf1 redirect=_spf.example-corp.com"' },
                ],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.delegated.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [{ name, type: 16, TTL: 300, data: '"v=DMARC1; p=reject;"' }],
              }),
              { status: 200 }
            );
          }
          if (name === "bad-pct.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [{ name, type: 16, TTL: 300, data: '"v=spf1 -all"' }],
              }),
              { status: 200 }
            );
          }
          if (name === "_dmarc.bad-pct.example-corp.com") {
            return new Response(
              JSON.stringify({
                Status: 0,
                AD: true,
                Answer: [{ name, type: 16, TTL: 300, data: '"v=DMARC1; p=reject; pct=150"' }],
              }),
              { status: 200 }
            );
          }
        }
      }

      return new Response("err", { status: 500 });
    };

    const app = new Hono<AppBindings>();
    const cache = new BoundedTtlCache(50);
    app.get(
      "/v1/net/domain-trust",
      createDomainTrustHandler({
        cache,
        rdapBootstrapCache: cache,
        fetchImpl: rfcStrictFetch,
        nowMs: () => Date.parse("2026-11-26T00:00:00Z"),
      })
    );

    // 1. Duplicate DMARC tags (p=none; p=reject) + SPF without all/redirect -> invalid DMARC & implicit neutral SPF
    const dupTagJson = (await (
      await app.request("http://localhost/v1/net/domain-trust?domain=dup-tag.example-corp.com")
    ).json()) as {
      risk_score: number;
      flags: string[];
      security: {
        spf_all_qualifier: string | null;
        dmarc_effective_policy: string | null;
        dmarc_enforced: boolean;
      };
    };
    expect(dupTagJson.security.spf_all_qualifier).toBeNull();
    expect(dupTagJson.security.dmarc_effective_policy).toBeNull();
    expect(dupTagJson.security.dmarc_enforced).toBe(false);
    expect(dupTagJson.flags).toContain("DMARC_INVALID_OR_DUPLICATE");
    expect(dupTagJson.flags).toContain("NEUTRAL_SPF_POLICY");
    expect(dupTagJson.risk_score).toBeGreaterThanOrEqual(20);

    // 2. DMARC p= not in second tag position (after v=DMARC1) -> invalid per RFC 7489 §6.3/§6.4
    const reorderedJson = (await (
      await app.request("http://localhost/v1/net/domain-trust?domain=reordered-p.example-corp.com")
    ).json()) as {
      flags: string[];
      security: { dmarc_effective_policy: string | null; dmarc_enforced: boolean };
    };
    expect(reorderedJson.security.dmarc_effective_policy).toBeNull();
    expect(reorderedJson.security.dmarc_enforced).toBe(false);
    expect(reorderedJson.flags).toContain("DMARC_INVALID_OR_DUPLICATE");
    expect(reorderedJson.flags).not.toContain("NEUTRAL_SPF_POLICY");

    // 3. Valid SPF redirect= modifier + valid DMARC with trailing semicolon -> 0 risk, HIGH trust
    const delegatedJson = (await (
      await app.request("http://localhost/v1/net/domain-trust?domain=delegated.example-corp.com")
    ).json()) as {
      risk_score: number;
      trust_tier: string;
      flags: string[];
      security: { dmarc_enforced: boolean; spf_all_qualifier: string | null };
    };
    expect(delegatedJson.security.spf_all_qualifier).toBeNull();
    expect(delegatedJson.security.dmarc_enforced).toBe(true);
    expect(delegatedJson.flags).toEqual([]);
    expect(delegatedJson.risk_score).toBe(0);
    expect(delegatedJson.trust_tier).toBe("HIGH");

    // 4. Out-of-range DMARC pct=150 (>100) -> invalid per RFC 7489 §6.4
    const badPctJson = (await (
      await app.request("http://localhost/v1/net/domain-trust?domain=bad-pct.example-corp.com")
    ).json()) as {
      flags: string[];
      security: { dmarc_effective_policy: string | null; dmarc_enforced: boolean };
    };
    expect(badPctJson.security.dmarc_effective_policy).toBeNull();
    expect(badPctJson.security.dmarc_enforced).toBe(false);
    expect(badPctJson.flags).toContain("DMARC_INVALID_OR_DUPLICATE");
  });

  it("checks live cloud status across 6 Statuspage providers (including Cloudflare split endpoints and OpenAI omitted incidents) with quorum 502 guard", async () => {
    const statusFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.includes("cloudflarestatus.com/api/v2/status.json")) {
        return new Response(
          JSON.stringify({
            page: { updated_at: "2026-11-26T22:00:00Z" },
            status: { indicator: "minor", description: "Minor Service Outage" },
          }),
          { status: 200 }
        );
      }
      if (url.includes("cloudflarestatus.com/api/v2/incidents/unresolved.json")) {
        return new Response(
          JSON.stringify({
            incidents: [
              {
                id: "inc-cf-1",
                name: "Elevated Workers KV Latency",
                status: "investigating",
                impact: "minor",
                updated_at: "2026-11-26T22:05:00Z",
                components: [{ name: "Workers KV", status: "degraded_performance" }],
              },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.includes("status.openai.com/api/v2/summary.json")) {
        // OpenAI omits `incidents` key when empty
        return new Response(
          JSON.stringify({
            page: { updated_at: "2026-11-26T22:00:00Z" },
            status: { indicator: "none", description: "All Systems Operational" },
            components: [{ name: "API", status: "operational" }],
          }),
          { status: 200 }
        );
      }
      if (
        url.includes("githubstatus.com") ||
        url.includes("status.anthropic.com") ||
        url.includes("vercel-status.com") ||
        url.includes("status.npmjs.org")
      ) {
        return new Response(
          JSON.stringify({
            page: { updated_at: "2026-11-26T22:00:00Z" },
            status: { indicator: "none", description: "All Systems Operational" },
            components: [{ name: "Core API", status: "operational" }],
            incidents: [],
          }),
          { status: 200 }
        );
      }
      return new Response("err", { status: 503 });
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/ops/cloud-status",
      createCloudStatusHandler({ cache: new BoundedTtlCache(20), fetchImpl: statusFetch })
    );

    expect(
      (await app.request("http://localhost/v1/ops/cloud-status?providers=aws")).status
    ).toBe(400);

    // Subset filter (github,openai -> all operational -> deploy_safe: true)
    const okSubset = await app.request(
      "http://localhost/v1/ops/cloud-status?providers=github,openai"
    );
    expect(okSubset.status).toBe(200);
    const okJson = (await okSubset.json()) as {
      overall_regime: string;
      deploy_safe: boolean;
      queried_count: number;
    };
    expect(okJson.overall_regime).toBe("OPERATIONAL");
    expect(okJson.deploy_safe).toBe(true);
    expect(okJson.queried_count).toBe(2);

    // 3-provider filter (github,openai,anthropic -> must NOT fail quorum!)
    const threeSubset = await app.request(
      "http://localhost/v1/ops/cloud-status?providers=github,openai,anthropic"
    );
    expect(threeSubset.status).toBe(200);
    expect(((await threeSubset.json()) as { queried_count: number }).queried_count).toBe(3);

    // Full 6-provider check catches Cloudflare minor incident -> DEGRADED & deploy_safe: false
    const allRes = await app.request("http://localhost/v1/ops/cloud-status");
    expect(allRes.status).toBe(200);
    const allJson = (await allRes.json()) as {
      overall_regime: string;
      deploy_safe: boolean;
      degraded_count: number;
      active_incidents_count: number;
    };
    expect(allJson.overall_regime).toBe("DEGRADED");
    expect(allJson.deploy_safe).toBe(false);
    expect(allJson.degraded_count).toBe(1);
    expect(allJson.active_incidents_count).toBe(1);

    // Single provider failure -> fail-closed 502
    const brokenApp = new Hono<AppBindings>();
    brokenApp.get(
      "/v1/ops/cloud-status",
      createCloudStatusHandler({
        cache: new BoundedTtlCache(10),
        fetchImpl: async () => new Response("down", { status: 503 }),
      })
    );
    expect(
      (await brokenApp.request("http://localhost/v1/ops/cloud-status?providers=github")).status
    ).toBe(502);
    expect((await brokenApp.request("http://localhost/v1/ops/cloud-status")).status).toBe(502);
  });

  it("audits Hugging Face models for commercial licensing, safetensors vs pickle code-exec risk, VRAM sizing, 404/401, and 502", async () => {
    const hfFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/models/private-org/secret-model")) {
        return new Response("Unauthorized", { status: 401 });
      }
      if (url.endsWith("/api/models/Qwen/Qwen2.5-7B-Instruct")) {
        return new Response(
          JSON.stringify({
            id: "Qwen/Qwen2.5-7B-Instruct",
            author: "Qwen",
            pipeline_tag: "text-generation",
            library_name: "transformers",
            gated: false,
            downloads: 4125000,
            likes: 1820,
            cardData: { license: "apache-2.0" },
            tags: ["transformers", "safetensors", "license:apache-2.0"],
            siblings: [
              { rfilename: "config.json" },
              { rfilename: "model-00001-of-00004.safetensors" },
            ],
            safetensors: { total: 7615616512 },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/models/risky-lab/legacy-pickle-llm")) {
        return new Response(
          JSON.stringify({
            id: "risky-lab/legacy-pickle-llm",
            author: "risky-lab",
            pipeline_tag: "text-generation",
            library_name: "transformers",
            gated: "manual",
            downloads: 120,
            likes: 3,
            cardData: { license: "cc-by-nc-4.0" },
            tags: ["license:cc-by-nc-4.0"],
            siblings: [{ rfilename: "pytorch_model.bin" }, { rfilename: "weights.pkl" }],
          }),
          { status: 200 }
        );
      }
      return new Response("err", { status: 503 });
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/ai/model-audit",
      createModelAuditHandler({ cache: new BoundedTtlCache(20), fetchImpl: hfFetch })
    );

    expect((await app.request("http://localhost/v1/ai/model-audit")).status).toBe(400);
    expect(
      (await app.request("http://localhost/v1/ai/model-audit?model=../etc/passwd")).status
    ).toBe(400);
    expect(
      (await app.request("http://localhost/v1/ai/model-audit?model=private-org/secret-model")).status
    ).toBe(404);
    expect(
      (await app.request("http://localhost/v1/ai/model-audit?model=org/upstream-503")).status
    ).toBe(502);

    // Safe commercial Apache-2.0 + safetensors model
    const safeRes = await app.request(
      "http://localhost/v1/ai/model-audit?model=Qwen/Qwen2.5-7B-Instruct"
    );
    expect(safeRes.status).toBe(200);
    const safeJson = (await safeRes.json()) as {
      deployment_ready: boolean;
      licensing: { commercial_status: string; gated: boolean | string };
      weights_security: { format_verdict: string; has_pickle_weights: boolean };
      sizing: { estimated_vram_gb: { fp16_bf16: number; int8: number; int4: number } };
    };
    expect(safeJson.deployment_ready).toBe(true);
    expect(safeJson.licensing.commercial_status).toBe("COMMERCIAL_SAFE");
    expect(safeJson.weights_security.format_verdict).toBe("SAFE_SAFETENSORS");
    expect(safeJson.weights_security.has_pickle_weights).toBe(false);
    expect(safeJson.sizing.estimated_vram_gb.fp16_bf16).toBe(18);
    expect(safeJson.sizing.estimated_vram_gb.int8).toBe(9);
    expect(safeJson.sizing.estimated_vram_gb.int4).toBe(4.5);

    // Unsafe pickle + CC-BY-NC + gated model
    const riskyRes = await app.request(
      "http://localhost/v1/ai/model-audit?model=risky-lab/legacy-pickle-llm"
    );
    expect(riskyRes.status).toBe(200);
    const riskyJson = (await riskyRes.json()) as {
      deployment_ready: boolean;
      flags: string[];
      licensing: {
        commercial_status: string;
        gated: boolean | string;
        license_terms_summary: string | null;
      };
      weights_security: {
        has_pickle_weights: boolean;
        format_verdict: string;
        requires_trust_remote_code: boolean;
        python_code_files: string[];
        gguf_quants: string[];
        safetensors_dtypes: string[];
      };
      sizing: {
        parameter_count: number | null;
        native_weights_vram_gb: number | null;
        is_moe: boolean;
        gguf_context_length: number | null;
      };
    };
    expect(riskyJson.deployment_ready).toBe(false);
    expect(riskyJson.licensing.commercial_status).toBe("NON_COMMERCIAL");
    expect(riskyJson.licensing.gated).toBe("manual");
    expect(riskyJson.licensing.license_terms_summary).toBeNull();
    expect(riskyJson.weights_security.has_pickle_weights).toBe(true);
    expect(riskyJson.weights_security.format_verdict).toBe("UNSAFE_PICKLE_ONLY");
    expect(riskyJson.weights_security.requires_trust_remote_code).toBe(false);
    expect(riskyJson.weights_security.python_code_files).toEqual([]);
    expect(riskyJson.weights_security.gguf_quants).toEqual([]);
    expect(riskyJson.weights_security.safetensors_dtypes).toEqual([]);
    expect(riskyJson.sizing.parameter_count).toBeNull();
    expect(riskyJson.sizing.native_weights_vram_gb).toBeNull();
    expect(riskyJson.sizing.is_moe).toBe(false);
    expect(riskyJson.sizing.gguf_context_length).toBeNull();
    expect(riskyJson.flags).toContain("PICKLE_CODE_EXEC_RISK");
    expect(riskyJson.flags).toContain("NON_COMMERCIAL_LICENSE");
    expect(riskyJson.flags).toContain("GATED_MODEL");
  });

  it("audits Hugging Face trust_remote_code RCE gates, GGUF metadata/quants, native safetensors VRAM, MoE flags, and conditional licenses", async () => {
    const hfEnrichedFetch: typeof fetch = async (input) => {
      const url = String(input);
      if (url.endsWith("/api/models/custom-org/remote-code-moe")) {
        return new Response(
          JSON.stringify({
            id: "custom-org/remote-code-moe",
            author: "custom-org",
            pipeline_tag: "text-generation",
            library_name: "transformers",
            gated: false,
            downloads: 50000,
            likes: 410,
            cardData: { license: "apache-2.0" },
            tags: ["transformers", "safetensors"],
            config: {
              auto_map: { AutoModelForCausalLM: "modeling_custom.CustomModel" },
              n_routed_experts: 64,
              num_experts_per_tok: 1,
            },
            siblings: [
              { rfilename: "model.safetensors" },
              { rfilename: "modeling_custom.py" },
              { rfilename: "configuration_custom.py" },
            ],
            safetensors: {
              total: 15_000_004_096,
              parameters: {
                F8_E4M3: 14_000_000_000,
                BF16: 1_000_000_000,
                I64: 4096,
              },
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/models/bartowski/Llama-3.1-8B-GGUF")) {
        return new Response(
          JSON.stringify({
            id: "bartowski/Llama-3.1-8B-GGUF",
            author: "bartowski",
            pipeline_tag: "text-generation",
            library_name: "gguf",
            gated: false,
            downloads: 900000,
            likes: 1200,
            cardData: { license: "llama3.1" },
            tags: ["gguf"],
            config: { auto_map: {} },
            gguf: {
              total: 8_030_261_248,
              architecture: "llama",
              context_length: 131072,
            },
            siblings: [
              { rfilename: "Llama-3.1-8B-Q4_K_M.gguf" },
              { rfilename: "IQ4_XS/Llama-3.1-8B-IQ4_XS-00001-of-00002.gguf" },
              { rfilename: "IQ4_XS/Llama-3.1-8B-IQ4_XS-00002-of-00002.gguf" },
              { rfilename: "UD-Q4_K_XL/Llama-3.1-8B-UD-Q4_K_XL.gguf" },
              { rfilename: "mmproj-Llama-3.1-8B-f16.gguf" },
              { rfilename: "convert_hf_to_gguf.py" },
            ],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/models/clean-org/helper-py-safe")) {
        return new Response(
          JSON.stringify({
            id: "clean-org/helper-py-safe",
            author: "clean-org",
            gated: false,
            cardData: { license: "mit" },
            tags: ["safetensors"],
            config: { auto_map: {} },
            siblings: [{ rfilename: "model.safetensors" }, { rfilename: "scripts/convert.py" }],
            safetensors: {
              total: 4_000_000_000,
              parameters: { UNKNOWN_FP3: 4_000_000_000 },
            },
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/models/google/gemma-3-12b-it")) {
        return new Response(
          JSON.stringify({
            id: "google/gemma-3-12b-it",
            author: "google",
            gated: false,
            cardData: { license: "gemma" },
            tags: ["safetensors", "custom_code"],
            siblings: [{ rfilename: "model.safetensors" }],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/models/Qwen/Qwen2.5-72B-Instruct")) {
        return new Response(
          JSON.stringify({
            id: "Qwen/Qwen2.5-72B-Instruct",
            author: "Qwen",
            gated: false,
            cardData: { license: "other", license_name: "qwen" },
            tags: ["safetensors"],
            siblings: [{ rfilename: "model.safetensors" }],
          }),
          { status: 200 }
        );
      }
      if (url.endsWith("/api/models/Qwen/Qwen2.5-Math-72B")) {
        return new Response(
          JSON.stringify({
            id: "Qwen/Qwen2.5-Math-72B",
            author: "Qwen",
            gated: false,
            cardData: { license: "other", license_name: "qwen-research" },
            tags: ["safetensors"],
            siblings: [{ rfilename: "model.safetensors" }],
          }),
          { status: 200 }
        );
      }
      return new Response("not found", { status: 404 });
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/ai/model-audit",
      createModelAuditHandler({ cache: new BoundedTtlCache(20), fetchImpl: hfEnrichedFetch })
    );

    // 1. trust_remote_code via non-empty auto_map + top-1 MoE + mixed F8/BF16/I64 native VRAM
    const moeRes = await app.request(
      "http://localhost/v1/ai/model-audit?model=custom-org/remote-code-moe"
    );
    expect(moeRes.status).toBe(200);
    const moeJson = (await moeRes.json()) as {
      deployment_ready: boolean;
      flags: string[];
      weights_security: {
        requires_trust_remote_code: boolean;
        python_code_files: string[];
        safetensors_dtypes: string[];
      };
      sizing: {
        native_weights_vram_gb: number | null;
        is_moe: boolean;
      };
    };
    expect(moeJson.deployment_ready).toBe(false);
    expect(moeJson.flags).toContain("REQUIRES_TRUST_REMOTE_CODE_PY");
    expect(moeJson.weights_security.requires_trust_remote_code).toBe(true);
    expect(moeJson.weights_security.python_code_files).toEqual([
      "modeling_custom.py",
      "configuration_custom.py",
    ]);
    expect(moeJson.weights_security.safetensors_dtypes).toEqual(["BF16", "F8_E4M3", "I64"]);
    expect(moeJson.sizing.is_moe).toBe(true);
    expect(moeJson.sizing.native_weights_vram_gb).toBe(18.88);

    // 2. GGUF-only repo with empty auto_map: {}, sharded/subfolder/_XL quants, mmproj excluded, helper .py
    const ggufRes = await app.request(
      "http://localhost/v1/ai/model-audit?model=bartowski/Llama-3.1-8B-GGUF"
    );
    expect(ggufRes.status).toBe(200);
    const ggufJson = (await ggufRes.json()) as {
      licensing: { commercial_status: string; license_terms_summary: string | null };
      weights_security: {
        requires_trust_remote_code: boolean;
        python_code_files: string[];
        gguf_quants: string[];
        format_verdict: string;
      };
      sizing: {
        parameter_count: number | null;
        gguf_context_length: number | null;
        native_weights_vram_gb: number | null;
      };
    };
    expect(ggufJson.sizing.parameter_count).toBe(8_030_261_248);
    expect(ggufJson.sizing.gguf_context_length).toBe(131072);
    expect(ggufJson.sizing.native_weights_vram_gb).toBeNull();
    expect(ggufJson.weights_security.format_verdict).toBe("SAFE_GGUF");
    expect(ggufJson.weights_security.requires_trust_remote_code).toBe(false);
    expect(ggufJson.weights_security.python_code_files).toEqual(["convert_hf_to_gguf.py"]);
    expect(ggufJson.weights_security.gguf_quants).toEqual(["IQ4_XS", "Q4_K_M", "Q4_K_XL"]);
    expect(ggufJson.licensing.commercial_status).toBe("RESTRICTED_COMMERCIAL");
    expect(ggufJson.licensing.license_terms_summary).toBe("META_LLAMA_700M_MAU_CAP");

    // 3. Empty auto_map + helper .py stays deployment_ready, and unknown dtype returns null native VRAM
    const cleanHelperRes = await app.request(
      "http://localhost/v1/ai/model-audit?model=clean-org/helper-py-safe"
    );
    expect(cleanHelperRes.status).toBe(200);
    const cleanHelperJson = (await cleanHelperRes.json()) as {
      deployment_ready: boolean;
      weights_security: { requires_trust_remote_code: boolean; python_code_files: string[] };
      sizing: { native_weights_vram_gb: number | null };
    };
    expect(cleanHelperJson.deployment_ready).toBe(true);
    expect(cleanHelperJson.weights_security.requires_trust_remote_code).toBe(false);
    expect(cleanHelperJson.weights_security.python_code_files).toEqual(["scripts/convert.py"]);
    expect(cleanHelperJson.sizing.native_weights_vram_gb).toBeNull();

    // 4. custom_code tag + Gemma, Qwen (other + license_name), and Qwen-research (NON_COMMERCIAL)
    const gemmaJson = (await (
      await app.request("http://localhost/v1/ai/model-audit?model=google/gemma-3-12b-it")
    ).json()) as {
      deployment_ready: boolean;
      flags: string[];
      licensing: { commercial_status: string; license_terms_summary: string | null };
      weights_security: { requires_trust_remote_code: boolean };
    };
    expect(gemmaJson.deployment_ready).toBe(false);
    expect(gemmaJson.weights_security.requires_trust_remote_code).toBe(true);
    expect(gemmaJson.flags).toContain("REQUIRES_TRUST_REMOTE_CODE_PY");
    expect(gemmaJson.licensing.license_terms_summary).toBe("GOOGLE_GEMMA_PROHIBITED_USE_POLICY");

    const qwenJson = (await (
      await app.request("http://localhost/v1/ai/model-audit?model=Qwen/Qwen2.5-72B-Instruct")
    ).json()) as {
      licensing: {
        license: string | null;
        commercial_status: string;
        license_terms_summary: string | null;
      };
    };
    expect(qwenJson.licensing.license).toBe("qwen");
    expect(qwenJson.licensing.commercial_status).toBe("RESTRICTED_COMMERCIAL");
    expect(qwenJson.licensing.license_terms_summary).toBe("QWEN_CUSTOM_COMMERCIAL_TERMS");

    const qwenResearchJson = (await (
      await app.request("http://localhost/v1/ai/model-audit?model=Qwen/Qwen2.5-Math-72B")
    ).json()) as {
      licensing: {
        license: string | null;
        commercial_status: string;
        license_terms_summary: string | null;
      };
    };
    expect(qwenResearchJson.licensing.license).toBe("qwen-research");
    expect(qwenResearchJson.licensing.commercial_status).toBe("NON_COMMERCIAL");
    expect(qwenResearchJson.licensing.license_terms_summary).toBeNull();
  });

  it("checks country-level censorship via OONI web_connectivity + global Cloudflare DoH with country alias normalization and fail-closed 502", async () => {
    const ooniFetch: typeof fetch = async (input) => {
      const url = new URL(String(input));
      if (url.hostname === "cloudflare-dns.com") {
        const domain = url.searchParams.get("name");
        const qtype = url.searchParams.get("type");
        if (domain === "dead-nxdomain.org") {
          return new Response(JSON.stringify({ Status: 3, Answer: [] }), { status: 200 });
        }
        if (qtype === "A") {
          return new Response(
            JSON.stringify({
              Status: 0,
              Answer: [
                { name: domain, type: 1, data: "149.154.167.99" },
                { name: domain, type: 1, data: "149.154.167.100" },
              ],
            }),
            { status: 200 }
          );
        }
        return new Response(JSON.stringify({ Status: 0, Answer: [] }), { status: 200 });
      }
      if (url.hostname === "api.ooni.io") {
        const cc = url.searchParams.get("probe_cc");
        const domain = url.searchParams.get("domain");
        if (domain === "dead-nxdomain.org") {
          return new Response(
            JSON.stringify({
              result: {
                measurement_count: 0,
                confirmed_count: 0,
                anomaly_count: 0,
                ok_count: 0,
                failure_count: 0,
              },
            }),
            { status: 200 }
          );
        }
        if (cc === "IR" && domain === "telegram.org") {
          return new Response(
            JSON.stringify({
              result: {
                measurement_count: 80,
                confirmed_count: 40,
                anomaly_count: 20,
                ok_count: 18,
                failure_count: 2,
              },
            }),
            { status: 200 }
          );
        }
        if (cc === "DE" && domain === "telegram.org") {
          return new Response(
            JSON.stringify({
              result: {
                measurement_count: 50,
                confirmed_count: 0,
                anomaly_count: 1,
                ok_count: 49,
                failure_count: 0,
              },
            }),
            { status: 200 }
          );
        }
        if (cc === "IS" && domain === "telegram.org") {
          return new Response(
            JSON.stringify({
              result: {
                measurement_count: 2,
                confirmed_count: 0,
                anomaly_count: 0,
                ok_count: 2,
                failure_count: 0,
              },
            }),
            { status: 200 }
          );
        }
      }
      return new Response("err", { status: 503 });
    };

    const app = new Hono<AppBindings>();
    app.get(
      "/v1/net/censorship-check",
      createCensorshipCheckHandler({
        cache: new BoundedTtlCache(20),
        fetchImpl: ooniFetch,
        nowMs: () => Date.parse("2026-11-26T12:00:00Z"),
      })
    );

    // 400 validation
    expect(
      (await app.request("http://localhost/v1/net/censorship-check?domain=telegram.org")).status
    ).toBe(400);
    expect(
      (
        await app.request(
          "http://localhost/v1/net/censorship-check?domain=telegram.org&country=IR&days=30"
        )
      ).status
    ).toBe(400);
    expect(
      (
        await app.request(
          "http://localhost/v1/net/censorship-check?domain=telegram.org&country=XX"
        )
      ).status
    ).toBe(400);

    // 200 CONFIRMED_BLOCKED with country name alias 'iran' -> 'IR'
    const irRes = await app.request(
      "http://localhost/v1/net/censorship-check?domain=telegram.org&country=iran&days=7"
    );
    expect(irRes.status).toBe(200);
    const irJson = (await irRes.json()) as {
      country_code: string;
      blocking_status: string;
      resolves_globally: boolean;
      ooni: { confirmed_rate: number; impaired_rate: number };
      flags: string[];
    };
    expect(irJson.country_code).toBe("IR");
    expect(irJson.blocking_status).toBe("CONFIRMED_BLOCKED");
    expect(irJson.resolves_globally).toBe(true);
    expect(irJson.ooni.confirmed_rate).toBe(0.5);
    expect(irJson.ooni.impaired_rate).toBe(0.75);
    expect(irJson.flags).toContain("OONI_CONFIRMED_CENSORSHIP");

    // 200 REACHABLE in DE
    const deRes = await app.request(
      "http://localhost/v1/net/censorship-check?domain=telegram.org&country=DE"
    );
    expect(deRes.status).toBe(200);
    expect(((await deRes.json()) as { blocking_status: string }).blocking_status).toBe("REACHABLE");

    // 200 INSUFFICIENT_DATA when < 5 OONI measurements
    const isRes = await app.request(
      "http://localhost/v1/net/censorship-check?domain=telegram.org&country=IS"
    );
    expect(isRes.status).toBe(200);
    expect(((await isRes.json()) as { blocking_status: string }).blocking_status).toBe(
      "INSUFFICIENT_DATA"
    );

    // 200 GLOBALLY_UNRESOLVABLE when NXDOMAIN globally
    const deadRes = await app.request(
      "http://localhost/v1/net/censorship-check?domain=dead-nxdomain.org&country=DE"
    );
    expect(deadRes.status).toBe(200);
    expect(((await deadRes.json()) as { blocking_status: string }).blocking_status).toBe(
      "GLOBALLY_UNRESOLVABLE"
    );

    // 502 fail-closed if OONI fails
    const ooniDownApp = new Hono<AppBindings>();
    ooniDownApp.get(
      "/v1/net/censorship-check",
      createCensorshipCheckHandler({
        cache: new BoundedTtlCache(10),
        fetchImpl: async (input) => {
          if (String(input).includes("api.ooni.io")) return new Response("down", { status: 503 });
          return ooniFetch(input);
        },
      })
    );
    expect(
      (
        await ooniDownApp.request(
          "http://localhost/v1/net/censorship-check?domain=telegram.org&country=IR"
        )
      ).status
    ).toBe(502);

    // 502 fail-closed if global Cloudflare DoH returns HTTP 200 with Status: 2 (SERVFAIL)
    const dohServfailApp = new Hono<AppBindings>();
    dohServfailApp.get(
      "/v1/net/censorship-check",
      createCensorshipCheckHandler({
        cache: new BoundedTtlCache(10),
        fetchImpl: async (input) => {
          if (String(input).includes("cloudflare-dns.com")) {
            return new Response(JSON.stringify({ Status: 2 }), { status: 200 });
          }
          return ooniFetch(input);
        },
      })
    );
    expect(
      (
        await dohServfailApp.request(
          "http://localhost/v1/net/censorship-check?domain=telegram.org&country=DE"
        )
      ).status
    ).toBe(502);
  });
});
