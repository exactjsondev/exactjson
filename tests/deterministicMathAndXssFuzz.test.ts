import fc from "fast-check";
import { describe, expect, it } from "vitest";
import { BoundedTtlCache } from "../src/lib/cache";
import {
  classifyFundingRegime,
  estimateExecutionSlippageBps,
} from "../src/packs/markets/services/perpMetrics";
import { computeSolarTwilight, haversineKm, solarElevationDeg } from "../src/packs/world/geoMath";
import { escapeHtml, highlightCode, highlightJson } from "../src/ui/escape";
import { renderBrandJsonLd } from "../src/ui/shell";

function unescapeHtmlEntities(escaped: string): string {
  return escaped
    .replace(/&#39;/g, "'")
    .replace(/&quot;/g, '"')
    .replace(/&gt;/g, ">")
    .replace(/&lt;/g, "<")
    .replace(/&amp;/g, "&");
}

function stripAllowedHighlightSpans(html: string, allowedClasses: RegExp): string {
  return html.replace(/<\/?span(?:\s+class="([^"]*)")?>/g, (full, cls: string | undefined) => {
    if (full === "</span>") return "";
    if (cls !== undefined && allowedClasses.test(cls)) return "";
    throw new Error(`Unexpected HTML tag emitted by highlighter: ${full}`);
  });
}

describe("XSS escaping, lossless syntax highlighters, BoundedTtlCache, and deterministic math fuzzing", () => {
  it("guarantees zero raw HTML/script breakout and byte-identical text recovery across UI escapers", () => {
    fc.assert(
      fc.property(fc.string({ maxLength: 400 }), (raw) => {
        const escaped = escapeHtml(raw);
        expect(escaped).not.toMatch(/[<>"']/);
        expect(unescapeHtmlEntities(escaped)).toBe(raw);

        const highlightedJson = highlightJson(raw);
        const strippedJson = stripAllowedHighlightSpans(
          highlightedJson,
          /^tok-(?:key|punc|str|num)$/,
        );
        expect(strippedJson).not.toMatch(/[<>"']/);
        expect(unescapeHtmlEntities(strippedJson)).toBe(raw);

        const highlightedTs = highlightCode(raw, "ts");
        const strippedTs = stripAllowedHighlightSpans(highlightedTs, /^tok-(?:muted|str|kw)$/);
        expect(strippedTs).not.toMatch(/[<>"']/);
        expect(unescapeHtmlEntities(strippedTs)).toBe(raw);
      }),
      { numRuns: 300 },
    );

    const hostileUrlSuffixArb = fc.constantFrom(
      "</script><script>alert(1)</script>",
      '"><img src=x onerror=alert(1)>',
      "<!--</script>",
      "/path?x=<svg/onload=alert(1)>",
    );

    fc.assert(
      fc.property(hostileUrlSuffixArb, fc.boolean(), (suffix, includeOffers) => {
        const jsonLd = renderBrandJsonLd(`https://exactjson.com${suffix}`, includeOffers);
        expect(jsonLd.includes("<")).toBe(false);
        const parsed = JSON.parse(jsonLd) as { "@context": string; "@graph": unknown[] };
        expect(parsed["@context"]).toBe("https://schema.org");
        expect(Array.isArray(parsed["@graph"])).toBe(true);
      }),
      { numRuns: 20 },
    );
  });

  it("preserves Haversine metric axioms and NOAA solar geometry bounds across all Earth coordinates", () => {
    const latArb = fc.double({ min: -90, max: 90, noNaN: true, noDefaultInfinity: true });
    const lonArb = fc.double({ min: -180, max: 180, noNaN: true, noDefaultInfinity: true });

    fc.assert(
      fc.property(latArb, lonArb, latArb, lonArb, (lat1, lon1, lat2, lon2) => {
        const dSelf = haversineKm(lat1, lon1, lat1, lon1);
        expect(dSelf).toBe(0);

        const d12 = haversineKm(lat1, lon1, lat2, lon2);
        const d21 = haversineKm(lat2, lon2, lat1, lon1);
        expect(Number.isFinite(d12)).toBe(true);
        expect(d12).toBeGreaterThanOrEqual(0);
        // Half Earth circumference (pi * 6371 km ~= 20015.087 km)
        expect(d12).toBeLessThanOrEqual(20_016);
        expect(Math.abs(d12 - d21)).toBeLessThan(1e-9);
      }),
      { numRuns: 300 },
    );

    const epochMsArb = fc.integer({
      min: Date.UTC(2000, 0, 1),
      max: Date.UTC(2100, 11, 31, 23, 59, 59),
    });

    fc.assert(
      fc.property(latArb, lonArb, epochMsArb, (lat, lon, utcMs) => {
        const elev = solarElevationDeg(lat, lon, utcMs);
        expect(Number.isFinite(elev)).toBe(true);
        expect(elev).toBeGreaterThanOrEqual(-90.0001);
        expect(elev).toBeLessThanOrEqual(90.0001);

        const isoDate = new Date(utcMs).toISOString().slice(0, 10);
        const twilight = computeSolarTwilight(lat, lon, isoDate);
        expect(["NORMAL", "MIDNIGHT_SUN", "POLAR_NIGHT"]).toContain(twilight.regime);
        expect(Number.isFinite(twilight.daylight_hours)).toBe(true);
        expect(Number.isFinite(twilight.civil_twilight_hours)).toBe(true);
        expect(twilight.daylight_hours).toBeGreaterThanOrEqual(0);
        expect(twilight.daylight_hours).toBeLessThanOrEqual(24);
        expect(twilight.civil_twilight_hours).toBeGreaterThanOrEqual(twilight.daylight_hours);
        expect(twilight.civil_twilight_hours).toBeLessThanOrEqual(24);
        expect(Number.isNaN(Date.parse(twilight.solar_noon_utc))).toBe(false);
      }),
      { numRuns: 250 },
    );
  });

  it("never leaks NaN or Infinity from orderbook VWAP slippage or funding regime classification", () => {
    const levelArb = fc.record({
      px: fc.double({ noDefaultInfinity: false }),
      sz: fc.double({ noDefaultInfinity: false }),
      n: fc.integer({ min: 0, max: 1000 }),
    });

    fc.assert(
      fc.property(
        fc.array(levelArb, { maxLength: 25 }),
        fc.option(fc.double({ noDefaultInfinity: false }), { nil: null }),
        fc.double({ noDefaultInfinity: false }),
        fc.constantFrom("buy" as const, "sell" as const),
        (levels, midPrice, notionalUsd, side) => {
          const bps = estimateExecutionSlippageBps(levels, midPrice, notionalUsd, side);
          if (bps !== null) {
            expect(Number.isFinite(bps)).toBe(true);
            expect(Number.isNaN(bps)).toBe(false);
          }

          const regime = classifyFundingRegime(midPrice);
          expect(["POSITIVE", "NEGATIVE", "NEUTRAL"]).toContain(regime);
        },
      ),
      { numRuns: 300 },
    );
  });

  it("maintains BoundedTtlCache max capacity and strict TTL expiration under arbitrary operation sequences", () => {
    type CacheOp =
      | { kind: "set"; key: string; val: number; ttlMs: number; dt: number }
      | { kind: "get"; key: string; dt: number }
      | { kind: "del"; key: string; dt: number }
      | { kind: "prefix"; prefix: string; dt: number };

    const keyArb = fc.constantFrom(
      "btc",
      "eth",
      "sol",
      "ref:kev",
      "ref:vies",
      "pkg:lodash",
      "pkg:zod",
    );
    const opArb: fc.Arbitrary<CacheOp> = fc.oneof(
      fc.record({
        kind: fc.constant("set" as const),
        key: keyArb,
        val: fc.integer({ min: 0, max: 10_000 }),
        ttlMs: fc.integer({ min: -50, max: 500 }),
        dt: fc.integer({ min: 0, max: 150 }),
      }),
      fc.record({
        kind: fc.constant("get" as const),
        key: keyArb,
        dt: fc.integer({ min: 0, max: 150 }),
      }),
      fc.record({
        kind: fc.constant("del" as const),
        key: keyArb,
        dt: fc.integer({ min: 0, max: 50 }),
      }),
      fc.record({
        kind: fc.constant("prefix" as const),
        prefix: fc.constantFrom("ref:", "pkg:", "btc"),
        dt: fc.integer({ min: 0, max: 50 }),
      }),
    );

    fc.assert(
      fc.property(
        fc.integer({ min: 1, max: 4 }),
        fc.array(opArb, { maxLength: 60 }),
        (maxEntries, ops) => {
          const cache = new BoundedTtlCache(maxEntries);
          const expiresByKey = new Map<string, number>();
          let now = 1_000_000;

          for (const op of ops) {
            now += op.dt;
            if (op.kind === "set") {
              cache.set(op.key, op.val, op.ttlMs, now);
              if (op.ttlMs <= 0) {
                expiresByKey.delete(op.key);
              } else {
                expiresByKey.set(op.key, now + op.ttlMs);
              }
            } else if (op.kind === "get") {
              const res = cache.get<number>(op.key, now);
              const exp = expiresByKey.get(op.key);
              if (res.hit) {
                expect(exp !== undefined && exp > now).toBe(true);
              }
            } else if (op.kind === "del") {
              cache.delete(op.key);
              expiresByKey.delete(op.key);
            } else {
              cache.deleteByPrefix(op.prefix);
              for (const k of Array.from(expiresByKey.keys())) {
                if (k.startsWith(op.prefix)) expiresByKey.delete(k);
              }
            }
            expect(cache.size).toBeLessThanOrEqual(maxEntries);
          }
        },
      ),
      { numRuns: 200 },
    );
  });
});
