import { describe, expect, it } from "vitest";
import pkg from "../package.json";
import {
  CATALOG,
  DISCLAIMER,
  MAX_BAZAAR_DESCRIPTION_LENGTH,
  MAX_MCP_TOOL_DESCRIPTION_LENGTH,
  MAX_MCP_TOOLS_PER_PACK,
  MAX_ROUTE_DESCRIPTION_LENGTH,
  PACKS,
  PACK_IDS,
  SERVICE_NAME,
  SERVICE_VERSION,
  USER_AGENT,
  getActivePacks,
  getEndpointById,
  getPackEndpoints,
  parsePackSelector,
} from "../src/config/catalog";
import {
  CATALOG_OUTPUT_SCHEMA,
  CATALOG_TOOL_INPUT_SCHEMA,
  HEALTH_OUTPUT_SCHEMA,
  RESERVED_X402_OUTPUT_KEYS,
  formatMcpPaidToolDescription,
} from "../src/lib/mcpTools";

function parseMinSemver(versionSpec: string): [number, number, number] {
  const match = /(\d+)\.(\d+)\.(\d+)/.exec(versionSpec);
  if (!match) {
    throw new Error(`Unable to parse semver from: ${versionSpec}`);
  }
  return [Number(match[1]), Number(match[2]), Number(match[3])];
}

function isAtLeast(ver: [number, number, number], min: [number, number, number]): boolean {
  if (ver[0] !== min[0]) return ver[0] > min[0];
  if (ver[1] !== min[1]) return ver[1] > min[1];
  return ver[2] >= min[2];
}

function collectMissingPropertyDescriptions(
  schema: unknown,
  pathPrefix: string,
  missing: string[],
): void {
  if (!schema || typeof schema !== "object") return;
  const node = schema as Record<string, unknown>;
  if (node.properties && typeof node.properties === "object") {
    for (const [key, propSchema] of Object.entries(node.properties as Record<string, unknown>)) {
      const nextPath = `${pathPrefix}.${key}`;
      if (!propSchema || typeof propSchema !== "object") {
        missing.push(nextPath);
        continue;
      }
      const desc = (propSchema as Record<string, unknown>).description;
      if (typeof desc !== "string" || desc.trim().length < 4) {
        missing.push(nextPath);
      }
      collectMissingPropertyDescriptions(propSchema, nextPath, missing);
    }
  }
  if (node.items && typeof node.items === "object") {
    collectMissingPropertyDescriptions(node.items, `${pathPrefix}[]`, missing);
  }
}

describe("catalog, 5-pack architecture, and MCP description boundaries", () => {
  it("enforces Bazaar <= 500 chars, documented output schemas, MCP billing disclosures, and pack disclaimers on every route", () => {
    expect(CATALOG.length).toBe(24);
    expect(MAX_MCP_TOOLS_PER_PACK).toBe(15);
    expect(MAX_MCP_TOOL_DESCRIPTION_LENGTH).toBe(700);

    for (const packId of PACK_IDS) {
      const pack = PACKS[packId];
      expect(pack.id).toBe(packId);
      expect(pack.mcpPath).toBe(`/mcp/${packId}`);
      expect(pack.disclaimer.length).toBeGreaterThan(20);
      const endpoints = getPackEndpoints([packId]);
      expect(
        2 + endpoints.length,
        `Pack '${packId}' exceeds ${MAX_MCP_TOOLS_PER_PACK} MCP tool ceiling (2 free tools + paid tools)`,
      ).toBeLessThanOrEqual(MAX_MCP_TOOLS_PER_PACK);
    }

    const freeSchemaMissing: string[] = [];
    collectMissingPropertyDescriptions(HEALTH_OUTPUT_SCHEMA, "exactjson_health.outputSchema", freeSchemaMissing);
    collectMissingPropertyDescriptions(
      CATALOG_TOOL_INPUT_SCHEMA,
      "exactjson_catalog.inputSchema",
      freeSchemaMissing,
    );
    collectMissingPropertyDescriptions(
      CATALOG_OUTPUT_SCHEMA,
      "exactjson_catalog.outputSchema",
      freeSchemaMissing,
    );
    expect(freeSchemaMissing).toEqual([]);

    for (const entry of CATALOG) {
      const packDisclaimer = PACKS[entry.pack].disclaimer;
      const mcpDescription = formatMcpPaidToolDescription(entry);

      expect(PACK_IDS).toContain(entry.pack);
      expect(MAX_ROUTE_DESCRIPTION_LENGTH).toBe(480);
      expect(entry.description.length).toBeGreaterThan(60);
      expect(entry.description.length).toBeLessThanOrEqual(MAX_ROUTE_DESCRIPTION_LENGTH);
      expect(entry.description.length).toBeLessThanOrEqual(MAX_BAZAAR_DESCRIPTION_LENGTH);
      expect(mcpDescription.startsWith(entry.description)).toBe(true);
      expect(mcpDescription.length).toBeLessThanOrEqual(MAX_MCP_TOOL_DESCRIPTION_LENGTH);
      expect(mcpDescription).toContain("eip155:8453");
      expect(mcpDescription).toContain("HTTP 200 only");
      expect(mcpDescription).toContain("read-only lookup");
      expect(mcpDescription).toContain("$0.00");
      expect(mcpDescription).toContain("repeat calls re-bill");
      expect(entry.description).toContain(packDisclaimer);
      expect(entry.description).toMatch(/\bDo NOT use for\b/);
      expect(entry.description).not.toMatch(/\b(BUY|SELL)\b/);

      // Every inputSchema and outputSchema property (including metadata.*) must have a crisp description
      const missingDescriptions: string[] = [];
      collectMissingPropertyDescriptions(
        entry.inputSchema,
        `${entry.id}.inputSchema`,
        missingDescriptions,
      );
      collectMissingPropertyDescriptions(
        entry.outputSchema,
        `${entry.id}.outputSchema`,
        missingDescriptions,
      );
      expect(missingDescriptions).toEqual([]);

      // Zero top-level outputSchema keys may collide with x402 v2 PaymentRequired or error keys
      const outputProps = (entry.outputSchema.properties ?? {}) as Record<string, unknown>;
      for (const reserved of RESERVED_X402_OUTPUT_KEYS) {
        expect(
          Object.hasOwn(outputProps, reserved),
          `${entry.id}.outputSchema collides with reserved x402/error key '${reserved}'`,
        ).toBe(false);
      }

      // Every required top-level key in outputSchema must exist on outputExample
      const requiredKeys = (entry.outputSchema.required as string[] | undefined) ?? [];
      for (const key of requiredKeys) {
        expect(
          Object.hasOwn(entry.outputExample, key),
          `Expected outputExample for ${entry.id} to contain required schema key '${key}'`,
        ).toBe(true);
      }
    }
  });

  it("parses pack selectors deterministically and filters active packs", () => {
    expect(PACK_IDS).toEqual(["markets", "security", "world", "commerce", "research"]);

    expect(parsePackSelector(undefined)).toEqual({
      ok: true,
      packs: ["markets"],
      isAll: false,
      canonical: "markets",
    });
    expect(parsePackSelector("  ")).toEqual({
      ok: true,
      packs: ["markets"],
      isAll: false,
      canonical: "markets",
    });
    expect(parsePackSelector("SECURITY, world , security")).toEqual({
      ok: true,
      packs: ["security", "world"],
      isAll: false,
      canonical: "security,world",
    });
    expect(parsePackSelector("ALL")).toEqual({
      ok: true,
      packs: ["markets", "security", "world", "commerce", "research"],
      isAll: true,
      canonical: "all",
    });

    expect(parsePackSelector("unknown")).toEqual({
      ok: false,
      invalid: "unknown",
    });
    expect(parsePackSelector("markets,all")).toEqual({
      ok: false,
      invalid: "all",
    });
    expect(parsePackSelector("markets,")).toEqual({
      ok: false,
      invalid: "",
    });
    expect(parsePackSelector("__proto__")).toEqual({
      ok: false,
      invalid: "__proto__",
    });

    expect(getActivePacks().map((p) => p.id)).toEqual([
      "markets",
      "security",
      "world",
      "commerce",
      "research",
    ]);
    expect(getPackEndpoints(["markets"]).length).toBe(4);
    expect(getPackEndpoints(["security"]).length).toBe(5);
    expect(getPackEndpoints(["world"]).length).toBe(7);
    expect(getPackEndpoints(["commerce"]).length).toBe(5);
    expect(getPackEndpoints(["research"]).length).toBe(3);
  });

  it("uses exact root-app full paths, compliant upstream USER_AGENT, and typed numeric MCP param metadata", () => {
    expect(SERVICE_NAME).toBe("ExactJSON");
    expect(SERVICE_VERSION).toBe("2.0.3");
    expect(USER_AGENT).toBe("ExactJSON/2.0 (+https://exactjson.com; mailto:hello@exactjson.com)");
    expect(DISCLAIMER).toBe(
      "Informational metadata only; not financial, legal, tax, medical, or operational safety advice.",
    );

    expect(CATALOG.map((e) => e.routeKey)).toEqual([
      "GET /v1/perps/snapshot",
      "GET /v1/perps/screener",
      "GET /v1/execution/quote-check",
      "GET /v1/macro/liquidity",
      "GET /v1/oss/package-audit",
      "GET /v1/net/domain-trust",
      "GET /v1/sec/cve-triage",
      "GET /v1/oss/runtime-eol",
      "GET /v1/ai/model-audit",
      "GET /v1/aviation/airport-delays",
      "GET /v1/maritime/port-conditions",
      "GET /v1/space/weather-gnss",
      "GET /v1/geo/hazard-brief",
      "GET /v1/travel/destination-brief",
      "GET /v1/solar/site-window",
      "GET /v1/energy/grid-carbon",
      "GET /v1/commerce/vat-verify",
      "GET /v1/entity/company-verify",
      "GET /v1/consumer/safety-recall",
      "GET /v1/gov/regulatory-pulse",
      "GET /v1/macro/country-risk",
      "GET /v1/science/citation-verify",
      "GET /v1/chem/hazard-profile",
      "GET /v1/bio/drug-trial-brief",
    ]);
    expect(CATALOG.map((e) => e.priceAmount)).toEqual([
      "0.005",
      "0.01",
      "0.01",
      "0.01",
      "0.01",
      "0.01",
      "0.01",
      "0.005",
      "0.01",
      "0.01",
      "0.01",
      "0.01",
      "0.015",
      "0.01",
      "0.01",
      "0.005",
      "0.01",
      "0.01",
      "0.01",
      "0.01",
      "0.01",
      "0.005",
      "0.01",
      "0.015",
    ]);
    expect(getEndpointById("oss_package_audit").priceFormatted).toBe("$0.01");
    expect(getEndpointById("oss_package_audit").priceUsd).toBe(0.01);
    expect(getEndpointById("perps_screener").inputSchema.properties.limit?.mcpType).toBe("integer");
    expect(getEndpointById("perps_screener").inputSchema.properties.min_oi_usd?.mcpType).toBe(
      "number",
    );
  });

  it("verifies all @x402/* dependencies are >= 2.27.0 and @x402/paywall, @coinbase/x402, and runtime @x402/evm are absent", () => {
    const prodDeps: Record<string, string> = pkg.dependencies ?? {};
    const allDeps: Record<string, string> = {
      ...prodDeps,
      ...(pkg.devDependencies ?? {}),
    };

    expect(allDeps["@x402/paywall"]).toBeUndefined();
    expect(allDeps["@coinbase/x402"]).toBeUndefined();
    expect(prodDeps["@x402/evm"]).toBeUndefined();
    expect(prodDeps.viem).toBeUndefined();

    const x402Deps = Object.entries(allDeps).filter(([name]) => name.startsWith("@x402/"));
    expect(x402Deps.length).toBeGreaterThanOrEqual(4);

    for (const [name, spec] of x402Deps) {
      const parsed = parseMinSemver(spec);
      expect(isAtLeast(parsed, [2, 27, 0]), `Expected ${name}@${spec} to be >= 2.27.0`).toBe(true);
    }
  });
});
