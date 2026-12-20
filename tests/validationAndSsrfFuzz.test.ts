import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { fetchJsonWithTimeout, UpstreamError } from "../src/lib/http";
import { readJsonBodyWithLimit } from "../src/lib/securityHeaders";
import { clampLimit, parseOptionalInteger, parsePerpCoin } from "../src/lib/validation";
import {
  parseCompanyVerifyInput,
  parseSafetyRecallInput,
  parseVatVerifyInput,
  validateBicCode,
  validateIbanChecksum,
  validateIsinChecksum,
  validateLeiChecksum,
} from "../src/packs/commerce/validation";
import {
  isValidCasRegistryNumber,
  normalizeDoiInput,
  parseChemHazardInput,
  parseCitationVerifyInput,
  parseDrugTrialInput,
} from "../src/packs/research/validation";
import {
  parseCveId,
  parseDomainInput,
  parseHfModelId,
  parsePackageInput,
  parseRuntimeInput,
} from "../src/packs/security/validation";
import { createRdapRedirectValidator } from "../src/packs/security/providers/dnsRdap";
import {
  parseAirportInput,
  parseDestinationCountry,
  parseGeoHazardInput,
  parseSolarSiteInput,
  parseSpaceWeatherInput,
} from "../src/packs/world/validation";

const RESERVED_TLDS = new Set([
  "localhost",
  "local",
  "internal",
  "onion",
  "invalid",
  "test",
  "example",
]);
const CONTROL_OR_PATH_SEP_RE = /[\u0000-\u001f\u007f\\]/;

const upperAlnumCharArb = fc.constantFrom(..."0123456789ABCDEFGHIJKLMNOPQRSTUVWXYZ".split(""));

function computeIso7064Mod97CheckDigits(body18: string): string {
  let digits = "";
  for (const ch of `${body18}00`) {
    const code = ch.charCodeAt(0);
    digits += code >= 65 && code <= 90 ? String(code - 55) : ch;
  }
  const check = 98n - (BigInt(digits) % 97n);
  return check.toString().padStart(2, "0");
}

function buildValidCasNumber(firstPart: number, secondPart: number): string {
  const p1 = String(firstPart);
  const p2 = String(secondPart).padStart(2, "0");
  const digits = `${p1}${p2}`;
  let sum = 0;
  for (let i = 0; i < digits.length; i += 1) {
    sum += Number(digits[digits.length - 1 - i]) * (i + 1);
  }
  return `${p1}-${p2}-${sum % 10}`;
}

describe("Input validators, Punycode/IDN, ISO checksums, streaming limits, and SSRF redirect fuzzing", () => {
  it("keeps parseDomainInput crash-free and blocks reserved TLDs, ports, paths, and credentials", () => {
    fc.assert(
      fc.property(fc.option(fc.string({ maxLength: 600 }), { nil: undefined }), (raw) => {
        const res = parseDomainInput(raw);
        if (res.ok) {
          expect(res.value.domain).toBe(res.value.domain.toLowerCase());
          expect(res.value.domain.length).toBeGreaterThanOrEqual(3);
          expect(res.value.domain.length).toBeLessThanOrEqual(253);
          expect(res.value.domain).not.toMatch(/[@/:?#%\\\s]/);
          expect(RESERVED_TLDS.has(res.value.tld)).toBe(false);
          expect(RESERVED_TLDS.has(res.value.domain)).toBe(false);
          for (const label of res.value.domain.split(".")) {
            expect(label.length).toBeGreaterThanOrEqual(1);
            expect(label.length).toBeLessThanOrEqual(63);
            expect(label.startsWith("-")).toBe(false);
            expect(label.endsWith("-")).toBe(false);
          }
        }
      }),
      { numRuns: 400 },
    );

    const validHostArb = fc.constantFrom(
      "stripe.com",
      "api.cloudflare.com",
      "exactjson.com",
      "bbc.co.uk",
    );
    const unsafeSuffixArb = fc.constantFrom(
      ":8080",
      ":443/v1",
      "/admin",
      "/?redirect=http://127.0.0.1",
      "#frag",
    );

    fc.assert(
      fc.property(validHostArb, unsafeSuffixArb, (host, suffix) => {
        expect(parseDomainInput(`https://${host}${suffix}`).ok).toBe(false);
        expect(parseDomainInput(`https://user:pass@${host}`).ok).toBe(false);
      }),
      { numRuns: 40 },
    );
  });

  it("enforces path-traversal, control-character, and range invariants across all pack validators", () => {
    fc.assert(
      fc.property(
        fc.option(fc.string({ maxLength: 300 }), { nil: undefined }),
        fc.option(fc.string({ maxLength: 80 }), { nil: undefined }),
        fc.option(fc.string({ maxLength: 120 }), { nil: undefined }),
        (a, b, c) => {
          const pkg = parsePackageInput(a, b, c);
          if (pkg.ok) {
            expect(pkg.value.packageName.includes("..")).toBe(false);
            expect(CONTROL_OR_PATH_SEP_RE.test(pkg.value.packageName)).toBe(false);
            if (pkg.value.version !== null) {
              expect(pkg.value.version.includes("..")).toBe(false);
            }
          }

          const rt = parseRuntimeInput(a, b);
          if (rt.ok) {
            expect(rt.value.product.includes("..")).toBe(false);
            if (rt.value.cycle !== null) {
              expect(rt.value.cycle.includes("..")).toBe(false);
            }
          }

          const cve = parseCveId(a);
          if (cve.ok) {
            expect(cve.value).toMatch(/^CVE-\d{4}-\d{4,8}$/);
          }

          const hf = parseHfModelId(a);
          if (hf.ok) {
            expect(hf.value.includes("..")).toBe(false);
            expect(CONTROL_OR_PATH_SEP_RE.test(hf.value.trim())).toBe(false);
          }

          const coin = parsePerpCoin(a);
          if (coin.ok) {
            expect(coin.value.stripped).toMatch(/^[A-Za-z0-9]{1,16}$/);
            expect(coin.value.lookupKey).toBe(coin.value.stripped.toLowerCase());
          }
        },
      ),
      { numRuns: 300 },
    );

    fc.assert(
      fc.property(
        fc.option(fc.string({ maxLength: 40 }), { nil: undefined }),
        fc.integer({ min: 1, max: 50 }),
        fc.integer({ min: 51, max: 500 }),
        (raw, min, max) => {
          const defaultVal = min;
          const parsed = parseOptionalInteger(raw, defaultVal, min, max);
          if (parsed.ok) {
            expect(Number.isInteger(parsed.value)).toBe(true);
            expect(parsed.value).toBeGreaterThanOrEqual(min);
            expect(parsed.value).toBeLessThanOrEqual(max);
          }

          const clamped = clampLimit(raw, 25);
          expect(Number.isInteger(clamped)).toBe(true);
          expect(clamped).toBeGreaterThanOrEqual(1);
          expect(clamped).toBeLessThanOrEqual(100);
        },
      ),
      { numRuns: 250 },
    );

    fc.assert(
      fc.property(fc.string({ maxLength: 160 }), fc.string({ maxLength: 64 }), (s1, s2) => {
        // Total crash-freedom across world, commerce, and research input parsers
        void parseAirportInput(s1);
        void parseSpaceWeatherInput(s1);
        void parseDestinationCountry(s1);
        void parseGeoHazardInput({ lat: s1, lon: s2, radius_km: s2 });
        void parseSolarSiteInput({ lat: s1, lon: s2, date: s1 });
        void parseVatVerifyInput({ vat: s1, iban: s2, country: s2 });
        void parseCompanyVerifyInput({ query: s1, lei: s2 });
        void parseSafetyRecallInput({ query: s1, brand: s2, category: s2 });
        void normalizeDoiInput(s1);
        void parseCitationVerifyInput({ doi: s1, query: s2, expected_year: s2 });
        void parseChemHazardInput(s1);
        void parseDrugTrialInput({ drug: s1, nct: s2, limit: s2 });
      }),
      { numRuns: 200 },
    );
  });

  it("verifies deterministic ISO 17442 LEI MOD 97-10 and CAS RN MOD-10 check digits and catches corruptions", () => {
    fc.assert(
      fc.property(
        fc.string({ unit: upperAlnumCharArb, minLength: 18, maxLength: 18 }),
        fc.integer({ min: 1, max: 96 }),
        (body18, offset) => {
          const validCheck = computeIso7064Mod97CheckDigits(body18);
          const validLei = `${body18}${validCheck}`;
          const verified = validateLeiChecksum(validLei);
          expect(verified.valid).toBe(true);
          expect(verified.normalized).toBe(validLei);

          // Any distinct 2-digit check pair (modulo 97 != 0) must fail checksum verification
          const corruptedNum = (Number(validCheck) + offset) % 100;
          const corruptedCheck = String(corruptedNum).padStart(2, "0");
          if (corruptedCheck !== validCheck && Math.abs(corruptedNum - Number(validCheck)) !== 97) {
            expect(validateLeiChecksum(`${body18}${corruptedCheck}`).valid).toBe(false);
          }
        },
      ),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 10, max: 9_999_999 }),
        fc.integer({ min: 0, max: 99 }),
        fc.integer({ min: 1, max: 9 }),
        (part1, part2, delta) => {
          const validCas = buildValidCasNumber(part1, part2);
          expect(isValidCasRegistryNumber(validCas)).toBe(true);

          const parsed = parseChemHazardInput(validCas);
          expect(parsed.ok).toBe(true);
          if (parsed.ok) {
            expect(parsed.value.kind).toBe("cas");
          }

          const lastDigit = Number(validCas.slice(-1));
          const badCas = `${validCas.slice(0, -1)}${(lastDigit + delta) % 10}`;
          expect(isValidCasRegistryNumber(badCas)).toBe(false);
          expect(parseChemHazardInput(badCas).ok).toBe(false);
        },
      ),
      { numRuns: 200 },
    );

    fc.assert(
      fc.property(fc.string({ maxLength: 64 }), (raw) => {
        const iban = validateIbanChecksum(raw);
        const bic = validateBicCode(raw);
        const isin = validateIsinChecksum(raw);
        expect(typeof iban.valid).toBe("boolean");
        expect(typeof bic.valid).toBe("boolean");
        expect(typeof isin.valid).toBe("boolean");
      }),
      { numRuns: 200 },
    );
  });

  it("blocks non-HTTPS, credentialed, cross-origin, and POST-downgrade redirects before a second hop", async () => {
    const redirectStatusArb = fc.constantFrom(301, 302, 303, 307, 308);
    const unsafeLocationArb = fc.oneof(
      fc.webUrl({ validSchemes: ["http"] }),
      fc.constantFrom(
        "http://169.254.169.254/latest/meta-data/",
        "http://127.0.0.1:8787/health",
        "https://user:secret@api.osv.dev/v1/query",
        "https://attacker.example/payload.json",
        "file:///etc/passwd",
        "javascript:alert(1)",
      ),
    );

    await fc.assert(
      fc.asyncProperty(redirectStatusArb, unsafeLocationArb, async (status, location) => {
        const visitedUrls: string[] = [];
        const mockFetch: typeof fetch = async (input) => {
          visitedUrls.push(String(input));
          return new Response(null, {
            status,
            headers: { Location: location },
          });
        };

        await expect(
          fetchJsonWithTimeout("https://api.osv.dev/v1/vulns/OSV-1", {
            provider: "OSV",
            redirectPolicy: "same-origin",
            fetchImpl: mockFetch,
          }),
        ).rejects.toBeInstanceOf(UpstreamError);

        // Must never execute the second hop toward the untrusted redirect target
        expect(visitedUrls).toEqual(["https://api.osv.dev/v1/vulns/OSV-1"]);
      }),
      { numRuns: 60 },
    );

    await fc.assert(
      fc.asyncProperty(fc.constantFrom(301, 302, 303), async (downgradeStatus) => {
        const visitedUrls: string[] = [];
        const mockFetch: typeof fetch = async (input) => {
          visitedUrls.push(String(input));
          return new Response(null, {
            status: downgradeStatus,
            headers: { Location: "https://api.osv.dev/v1/query-v2" },
          });
        };

        await expect(
          fetchJsonWithTimeout("https://api.osv.dev/v1/query", {
            provider: "OSV",
            method: "POST",
            body: { package: { name: "lodash" } },
            redirectPolicy: "same-origin",
            fetchImpl: mockFetch,
          }),
        ).rejects.toThrow(/POST redirect downgrade blocked/);

        expect(visitedUrls.length).toBe(1);
      }),
      { numRuns: 10 },
    );
  });

  it("enforces validated RDAP redirect allowlists against IPv4/IPv6 literals, self-origin, arbitrary hosts, special-use TLDs, and multi-hop chains", async () => {
    const ianaMap = new Map<string, string>([
      ["com", "https://rdap.verisign.com/com/v1/"],
      ["org", "https://rdap.publicinterestregistry.org/rdap/"],
      ["uk", "https://rdap.nominet.uk/uk/"],
    ]);
    const initialBase = "https://rdap.verisign.com/com/v1/";
    const initialUrl = `${initialBase}domain/stripe.com`;
    const validateRedirectUrl = createRdapRedirectValidator(initialBase, ianaMap);

    const redirectStatusArb = fc.constantFrom(301, 302, 303, 307, 308);
    const unsafeRdapLocationArb = fc.oneof(
      fc.constantFrom(
        // IPv4 and IPv6 literals (including link-local metadata and loopback)
        "https://127.0.0.1/domain/stripe.com",
        "https://169.254.169.254/domain/stripe.com",
        "https://10.0.0.1/domain/stripe.com",
        "https://2130706433/domain/stripe.com",
        "https://[::1]/domain/stripe.com",
        "https://[fe80::1]/domain/stripe.com",
        "https://[::ffff:127.0.0.1]/domain/stripe.com",
        // Self-origin and Worker platform hosts
        "https://exactjson.com/domain/stripe.com",
        "https://api.exactjson.com/domain/stripe.com",
        "https://exactjson.workers.dev/domain/stripe.com",
        "https://staging.my-worker.workers.dev/domain/stripe.com",
        // Arbitrary external public hosts not in IANA bootstrap or initial registrable domain
        "https://attacker.example.net/rdap/domain/stripe.com",
        "https://rdap.evil-registrar.io/domain/stripe.com",
        "https://evil.co.uk/domain/stripe.com",
        // Special-use and private TLDs
        "https://rdap.internal/domain/stripe.com",
        "https://rdap.alt/domain/stripe.com",
        "https://rdap.corp/domain/stripe.com",
        "https://rdap.home/domain/stripe.com",
        "https://rdap.lan/domain/stripe.com",
        "https://rdap.intranet/domain/stripe.com",
        "https://rdap.private/domain/stripe.com",
        "https://rdap.local/domain/stripe.com",
        "https://rdap.onion/domain/stripe.com",
        // Non-/domain/ paths, query strings, non-443 ports, credentials, HTTP downgrade
        "https://rdap.verisign.com/com/v1/entity/ADMIN",
        "https://rdap.verisign.com/com/v1/domain/stripe.com?token=leak",
        "https://rdap.verisign.com/com/v1/domain/stripe.com?",
        "https://rdap.verisign.com:8443/com/v1/domain/stripe.com",
        "https://user:pass@rdap.verisign.com/com/v1/domain/stripe.com",
        "http://rdap.verisign.com/com/v1/domain/stripe.com",
      ),
      fc
        .constantFrom("alt", "corp", "home", "lan", "intranet", "private", "local", "internal")
        .map((tld) => `https://rdap.${tld}/domain/stripe.com`),
    );

    await fc.assert(
      fc.asyncProperty(redirectStatusArb, unsafeRdapLocationArb, async (status, location) => {
        const visitedUrls: string[] = [];
        const mockFetch: typeof fetch = async (input) => {
          visitedUrls.push(String(input));
          return new Response(null, { status, headers: { Location: location } });
        };

        await expect(
          fetchJsonWithTimeout(initialUrl, {
            provider: "RDAP",
            redirectPolicy: "validated",
            maxRedirects: 3,
            validateRedirectUrl,
            retries: 0,
            fetchImpl: mockFetch,
          }),
        ).rejects.toMatchObject({ code: "RDAP_REDIRECT_BLOCKED" });

        // Must block before executing any hop to the untrusted redirect target
        expect(visitedUrls).toEqual([initialUrl]);
      }),
      { numRuns: 80 },
    );

    // Multi-hop validated chain: legitimate IANA/same-registrable hops succeed up to maxRedirects,
    // while a hostile 2nd hop or >maxRedirects chain fails closed before hitting the hostile target
    const validHops = [
      "https://rdap2.verisign.com/com/v1/domain/stripe.com",
      "https://rdap.publicinterestregistry.org/rdap/domain/stripe.com",
    ];
    const visitedValid: string[] = [];
    const okChainFetch: typeof fetch = async (input) => {
      visitedValid.push(String(input));
      const idx = visitedValid.length - 1;
      if (idx < validHops.length) {
        return new Response(null, { status: 302, headers: { Location: validHops[idx]! } });
      }
      return new Response(JSON.stringify({ ldhName: "STRIPE.COM" }), { status: 200 });
    };
    const okRes = await fetchJsonWithTimeout<{ ldhName?: string }>(initialUrl, {
      provider: "RDAP",
      redirectPolicy: "validated",
      maxRedirects: 3,
      validateRedirectUrl,
      retries: 0,
      fetchImpl: okChainFetch,
    });
    expect(okRes.status).toBe("ok");
    expect(visitedValid).toEqual([initialUrl, ...validHops]);

    const visitedPoisoned: string[] = [];
    const poisonedHopFetch: typeof fetch = async (input) => {
      visitedPoisoned.push(String(input));
      if (visitedPoisoned.length === 1) {
        return new Response(null, {
          status: 302,
          headers: { Location: "https://rdap2.verisign.com/com/v1/domain/stripe.com" },
        });
      }
      return new Response(null, {
        status: 302,
        headers: { Location: "https://exactjson.com/domain/stripe.com" },
      });
    };
    await expect(
      fetchJsonWithTimeout(initialUrl, {
        provider: "RDAP",
        redirectPolicy: "validated",
        maxRedirects: 3,
        validateRedirectUrl,
        retries: 0,
        fetchImpl: poisonedHopFetch,
      }),
    ).rejects.toMatchObject({ code: "RDAP_REDIRECT_BLOCKED" });
    expect(visitedPoisoned).toEqual([
      initialUrl,
      "https://rdap2.verisign.com/com/v1/domain/stripe.com",
    ]);

    let loopCount = 0;
    await expect(
      fetchJsonWithTimeout(initialUrl, {
        provider: "RDAP",
        redirectPolicy: "validated",
        maxRedirects: 3,
        validateRedirectUrl,
        retries: 0,
        fetchImpl: async () => {
          loopCount += 1;
          return new Response(null, {
            status: 302,
            headers: { Location: `https://rdap${loopCount}.verisign.com/com/v1/domain/stripe.com` },
          });
        },
      }),
    ).rejects.toMatchObject({ code: "RDAP_TOO_MANY_REDIRECTS" });
    expect(loopCount).toBe(4);
  });

  it("enforces exact byte limits across arbitrary ReadableStream chunk boundaries in readJsonBodyWithLimit", async () => {
    await fc.assert(
      fc.asyncProperty(
        fc.dictionary(fc.string({ maxLength: 12 }), fc.string({ maxLength: 48 })),
        fc.integer({ min: 8, max: 256 }),
        fc.integer({ min: 1, max: 32 }),
        async (obj, maxBytes, chunkSize) => {
          const serialized = JSON.stringify(obj);
          const encoded = new TextEncoder().encode(serialized);

          const stream = new ReadableStream<Uint8Array>({
            start(controller) {
              for (let offset = 0; offset < encoded.byteLength; offset += chunkSize) {
                controller.enqueue(encoded.subarray(offset, offset + chunkSize));
              }
              controller.close();
            },
          });

          // Omit Content-Length so the streaming chunk reader itself enforces the byte ceiling
          const req = new Request("https://exactjson.com/mcp", {
            method: "POST",
            body: stream,
            duplex: "half",
          } as RequestInit & { duplex: "half" });

          const result = await readJsonBodyWithLimit(req, maxBytes);
          if (encoded.byteLength > maxBytes) {
            expect(result).toEqual({ ok: false, reason: "too_large" });
          } else {
            expect(result).toEqual({ ok: true, data: JSON.parse(serialized) });
          }
        },
      ),
      { numRuns: 120 },
    );
  });
});
