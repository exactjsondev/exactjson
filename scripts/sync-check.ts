import { createHash } from "node:crypto";
import { readFileSync } from "node:fs";
import { resolve } from "node:path";
import {
  CATALOG,
  getPackEndpoints,
  MAX_BAZAAR_DESCRIPTION_LENGTH,
  MAX_MCP_TOOL_DESCRIPTION_LENGTH,
  MAX_MCP_TOOLS_PER_PACK,
  MAX_ROUTE_DESCRIPTION_LENGTH,
  PACK_IDS,
  PACKS,
  SERVICE_VERSION,
} from "../src/config/catalog";
import { formatMcpPaidToolDescription, RESERVED_X402_OUTPUT_KEYS } from "../src/lib/mcpTools";
import { PORTAL_CSS_HASH, THEME_INIT_JS_HASH, UI_JS_HASH } from "../src/ui/shell";
import { renderMcpManifestSource } from "./sync-mcp-manifest";

const ROOT = process.cwd();

function readText(relPath: string): string {
  return readFileSync(resolve(ROOT, relPath), "utf8");
}

function readJson<T>(relPath: string): T {
  return JSON.parse(readText(relPath)) as T;
}

function normalizeNewlines(text: string): string {
  return text.replace(/\r\n/g, "\n");
}

function main() {
  const failures: string[] = [];

  const rootPkg = readJson<{ version: string }>("package.json");
  if (rootPkg.version !== SERVICE_VERSION) {
    failures.push(
      `package.json version '${rootPkg.version}' !== SERVICE_VERSION '${SERVICE_VERSION}'`,
    );
  }

  const mcpPkg = readJson<{ version: string; files?: string[] }>("mcp/package.json");
  if (mcpPkg.version !== SERVICE_VERSION) {
    failures.push(
      `mcp/package.json version '${mcpPkg.version}' !== SERVICE_VERSION '${SERVICE_VERSION}'`,
    );
  }
  if (!mcpPkg.files?.includes("catalog.generated.mjs")) {
    failures.push("mcp/package.json 'files' must include 'catalog.generated.mjs'");
  }

  const serverJson = readJson<{
    version: string;
    packages?: Array<{
      identifier?: string;
      version?: string;
      environmentVariables?: Array<{ name?: string }>;
    }>;
  }>("mcp/server.json");
  if (serverJson.version !== SERVICE_VERSION) {
    failures.push(
      `mcp/server.json version '${serverJson.version}' !== SERVICE_VERSION '${SERVICE_VERSION}'`,
    );
  }
  if (serverJson.packages?.[0]?.version !== SERVICE_VERSION) {
    failures.push(
      `mcp/server.json packages[0].version '${serverJson.packages?.[0]?.version ?? ""}' !== '${SERVICE_VERSION}'`,
    );
  }
  const serverEnvNames = serverJson.packages?.[0]?.environmentVariables?.map((e) => e.name) ?? [];
  if (!serverEnvNames.includes("EXACTJSON_PACK")) {
    failures.push("mcp/server.json packages[0].environmentVariables missing 'EXACTJSON_PACK'");
  }

  const REMOTE_ONLY_PACK_IDS = ["security", "commerce", "world", "research"] as const;
  for (const packId of REMOTE_ONLY_PACK_IDS) {
    const manifestRel = `mcp/registry-packs/${packId}/server.json`;
    try {
      const packManifest = readJson<{
        $schema?: string;
        name?: string;
        title?: string;
        description?: string;
        version?: string;
        websiteUrl?: string;
        remotes?: Array<{ type?: string; url?: string }>;
        packages?: unknown;
      }>(manifestRel);
      if (
        packManifest.$schema !==
        "https://static.modelcontextprotocol.io/schemas/2025-12-11/server.schema.json"
      ) {
        failures.push(`${manifestRel} must declare the 2025-12-11 Official MCP Registry schema`);
      }
      if (packManifest.name !== `io.github.exactjsondev/exactjson-${packId}`) {
        failures.push(
          `${manifestRel} name '${packManifest.name ?? ""}' !== 'io.github.exactjsondev/exactjson-${packId}'`,
        );
      }
      if (packManifest.version !== SERVICE_VERSION) {
        failures.push(
          `${manifestRel} version '${packManifest.version ?? ""}' !== SERVICE_VERSION '${SERVICE_VERSION}'`,
        );
      }
      if (
        !packManifest.title ||
        packManifest.title.length > 100 ||
        !packManifest.title.includes("ExactJSON") ||
        !packManifest.title.includes("Live, deterministic x402 APIs for AI agents")
      ) {
        failures.push(
          `${manifestRel} title must be <= 100 chars and pair ExactJSON with the canonical tagline`,
        );
      }
      if (
        !packManifest.description ||
        packManifest.description.length > 100 ||
        !packManifest.description.includes("Live, deterministic x402 APIs for AI agents")
      ) {
        failures.push(
          `${manifestRel} description must be <= 100 chars and include the canonical tagline`,
        );
      }
      if (packManifest.packages !== undefined) {
        failures.push(
          `${manifestRel} must remain remote-only (omit 'packages' so npm 1:1 mcpName validation passes)`,
        );
      }
      if (
        packManifest.remotes?.length !== 1 ||
        packManifest.remotes[0]?.type !== "streamable-http" ||
        packManifest.remotes[0]?.url !== `https://exactjson.com/mcp/${packId}`
      ) {
        failures.push(
          `${manifestRel} must expose exactly one streamable-http remote 'https://exactjson.com/mcp/${packId}'`,
        );
      }
    } catch {
      failures.push(`Missing or invalid JSON in ${manifestRel}`);
    }
  }

  // Enforce <= 15 tools per vertical MCP pack ceiling (2 free utility tools + paid pack tools)
  for (const packId of PACK_IDS) {
    const toolCount = 2 + getPackEndpoints([packId]).length;
    if (toolCount > MAX_MCP_TOOLS_PER_PACK) {
      failures.push(
        `Pack '${packId}' has ${toolCount} MCP tools (exceeds ${MAX_MCP_TOOLS_PER_PACK} MCP tool ceiling)`,
      );
    }
  }

  // Enforce route description <= 480 chars (Bazaar <= 500), MCP description <= 700, documented outputSchema, explicit negative scope, and pack disclaimer
  const reservedKeys = new Set<string>(RESERVED_X402_OUTPUT_KEYS);
  for (const entry of CATALOG) {
    if (entry.description.length > MAX_ROUTE_DESCRIPTION_LENGTH) {
      failures.push(
        `Endpoint '${entry.id}' route description is ${entry.description.length} chars (exceeds ${MAX_ROUTE_DESCRIPTION_LENGTH})`,
      );
    }
    if (entry.description.length > MAX_BAZAAR_DESCRIPTION_LENGTH) {
      failures.push(
        `Endpoint '${entry.id}' Bazaar description is ${entry.description.length} chars (exceeds ${MAX_BAZAAR_DESCRIPTION_LENGTH})`,
      );
    }
    const mcpDesc = formatMcpPaidToolDescription(entry);
    if (mcpDesc.length > MAX_MCP_TOOL_DESCRIPTION_LENGTH) {
      failures.push(
        `Endpoint '${entry.id}' MCP description is ${mcpDesc.length} chars (exceeds ${MAX_MCP_TOOL_DESCRIPTION_LENGTH})`,
      );
    }
    if (!/\bDo NOT use for\b/.test(entry.description)) {
      failures.push(
        `Endpoint '${entry.id}' description missing 'Do NOT use for' negative boundary`,
      );
    }
    const expectedDisclaimer = PACKS[entry.pack].disclaimer;
    if (!entry.description.includes(expectedDisclaimer)) {
      failures.push(`Endpoint '${entry.id}' description missing pack '${entry.pack}' disclaimer`);
    }

    const outProps = entry.outputSchema.properties as
      | Record<string, Record<string, unknown>>
      | undefined;
    if (!outProps || Object.keys(outProps).length === 0) {
      failures.push(`Endpoint '${entry.id}' outputSchema missing documented properties`);
    } else {
      for (const [propName, propDef] of Object.entries(outProps)) {
        if (reservedKeys.has(propName)) {
          failures.push(
            `Endpoint '${entry.id}' outputSchema top-level key '${propName}' collides with reserved x402/error key`,
          );
        }
        if (typeof propDef.description !== "string" || propDef.description.trim().length === 0) {
          failures.push(`Endpoint '${entry.id}' outputSchema property '${propName}' missing description`);
        }
      }
      const metaProps = (
        outProps.metadata as { properties?: Record<string, Record<string, unknown>> } | undefined
      )?.properties;
      if (metaProps) {
        for (const [metaKey, metaDef] of Object.entries(metaProps)) {
          if (typeof metaDef.description !== "string" || metaDef.description.trim().length === 0) {
            failures.push(
              `Endpoint '${entry.id}' outputSchema.properties.metadata.${metaKey} missing description`,
            );
          }
        }
      }
    }
  }

  // Enforce byte-for-byte sync of mcp/catalog.generated.mjs with src/config/catalog/index.ts
  const expectedGenerated = normalizeNewlines(renderMcpManifestSource());
  try {
    const actualGenerated = normalizeNewlines(readText("mcp/catalog.generated.mjs"));
    if (actualGenerated !== expectedGenerated) {
      failures.push(
        "mcp/catalog.generated.mjs is out of sync with CATALOG (run `npm run sync:mcp`)",
      );
    }
  } catch {
    failures.push(
      "Missing mcp/catalog.generated.mjs (run `npm run sync:mcp` to generate from CATALOG)",
    );
  }

  const paymentScript = readText("scripts/test-payment.ts");
  const paymentBlocks = Array.from(
    paymentScript.matchAll(/\{\s*key:\s*"([^"]+)",\s*label:\s*"([^"]+)",\s*url:\s*`([^`]+)`/g),
  );
  const declaredTargetKeys = new Set(paymentBlocks.map((m) => m[1] ?? ""));
  const packSetMatches = Array.from(
    paymentScript.matchAll(
      /const\s+(markets|security|world|commerce|research)Keys\s*=\s*new\s+Set\(\[([\s\S]*?)\]\);/g,
    ),
  );
  const unionPackKeys = new Set<string>();
  for (const pm of packSetMatches) {
    for (const km of (pm[2] ?? "").matchAll(/"([^"]+)"/g)) {
      if (km[1]) unionPackKeys.add(km[1]);
    }
  }
  for (const tk of declaredTargetKeys) {
    if (!unionPackKeys.has(tk)) {
      failures.push(`scripts/test-payment.ts target key '${tk}' missing from pack key sets`);
    }
  }
  for (const pk of unionPackKeys) {
    if (!declaredTargetKeys.has(pk)) {
      failures.push(`scripts/test-payment.ts pack key '${pk}' does not match any target key`);
    }
  }

  for (const entry of CATALOG) {
    const matchedBlock = paymentBlocks.find((m) => m[3]?.includes(entry.path));
    if (!matchedBlock) {
      failures.push(`scripts/test-payment.ts missing endpoint '${entry.path}'`);
      continue;
    }
    const label = matchedBlock[2] ?? "";
    if (!label.includes(`(${entry.priceFormatted})`)) {
      failures.push(
        `scripts/test-payment.ts label '${label}' for '${entry.path}' missing price '(${entry.priceFormatted})'`,
      );
    }
  }

  const skillMd = readText("skills/exactjson/SKILL.md");
  if (
    !skillMd.includes(`(\`v${SERVICE_VERSION}\`)`) ||
    !skillMd.includes(`exactjson-mcp@${SERVICE_VERSION}`)
  ) {
    failures.push(`skills/exactjson/SKILL.md version markers must match v${SERVICE_VERSION}`);
  }
  for (const entry of CATALOG) {
    if (!skillMd.includes(entry.path)) {
      failures.push(`skills/exactjson/SKILL.md missing endpoint '${entry.path}'`);
    }
    const rowPattern = new RegExp(
      `\\|\\s*\`GET ${entry.path.replace(/\//g, "\\/")}\`\\s*\\|\\s*\`${entry.priceFormatted.replace("$", "\\$")}\``,
    );
    if (!rowPattern.test(skillMd)) {
      failures.push(
        `skills/exactjson/SKILL.md endpoint table row for '${entry.path}' does not match price '${entry.priceFormatted}'`,
      );
    }
  }

  // Enforce cache-busting hash sync between static portal assets and src/ui/shell.ts
  const assetChecks: ReadonlyArray<{ relPath: string; constantName: string; actual: string }> = [
    { relPath: "public/portal.css", constantName: "PORTAL_CSS_HASH", actual: PORTAL_CSS_HASH },
    {
      relPath: "public/theme-init.js",
      constantName: "THEME_INIT_JS_HASH",
      actual: THEME_INIT_JS_HASH,
    },
    { relPath: "public/ui.js", constantName: "UI_JS_HASH", actual: UI_JS_HASH },
  ];
  for (const check of assetChecks) {
    const expectedHash = createHash("sha256")
      .update(normalizeNewlines(readText(check.relPath)), "utf8")
      .digest("hex")
      .slice(0, 8);
    if (check.actual !== expectedHash) {
      failures.push(
        `src/ui/shell.ts ${check.constantName} '${check.actual}' !== ${check.relPath} sha256 '${expectedHash}' (update ${check.constantName} in src/ui/shell.ts)`,
      );
    }
  }

  if (failures.length > 0) {
    console.error("CATALOG sync-check failed:");
    for (const failure of failures) {
      console.error(`  - ${failure}`);
    }
    process.exit(1);
  }

  console.log(
    `CATALOG sync-check passed: ${CATALOG.length} endpoints & ${2 + CATALOG.length} MCP tools synced across v${SERVICE_VERSION} (<= ${MAX_MCP_TOOLS_PER_PACK} tools/pack).`,
  );
}

main();
