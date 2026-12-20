import { spawn, spawnSync } from "node:child_process";
import { existsSync, readdirSync, readFileSync, statSync } from "node:fs";
import { join, resolve } from "node:path";
import { describe, expect, it } from "vitest";
import { CATALOG, getPackEndpoints } from "../src/config/catalog";

const ROOT = process.cwd();

const FORBIDDEN_PATTERNS: readonly RegExp[] = [
  new RegExp(["x402", "ti"].join(""), "i"),
  new RegExp(["x042", "ti"].join(""), "i"),
  new RegExp(["signal", "402"].join(""), "i"),
  new RegExp(["malwo", "war"].join(""), "i"),
  new RegExp(["0x9478", "A3d557", "9a378E", "b91241", "B2ec03", "e8C014", "C244cF"].join(""), "i"),
];

const INTERNAL_LEAK_PATTERNS: readonly RegExp[] = [
  new RegExp(["\\bwave", "s?\\s*[-_]?[1-9]\\b"].join(""), "i"),
  new RegExp(["\\bnew", "20\\b"].join(""), "i"),
  new RegExp(["\\b31", "\\/31\\b"].join("")),
  new RegExp(["\\bspr", "int\\b"].join(""), "i"),
  new RegExp(["260%", "-rule"].join(""), "i"),
  new RegExp(["\\btd", "qs\\b"].join(""), "i"),
  new RegExp(["required\\s+by\\s+", "roadmap"].join(""), "i"),
  new RegExp(["\\bfresh", "-eyes\\s+audit\\b"].join(""), "i"),
  new RegExp(["(?:[A-Z]:\\\\Us", "ers\\\\|/Us", "ers/)[^\\s\"'`]+"].join(""), "i"),
  new RegExp(["\\.", "gemini[/\\\\]"].join(""), "i"),
  new RegExp(["obsidian", "-vault"].join(""), "i"),
  new RegExp(["(?:[A-Z]:[\\\\/])stu", "dio[\\\\/]"].join(""), "i"),
  new RegExp(["-----BEGIN (?:RSA |EC |OPENSSH |PGP )?PRIVATE ", "KEY-----"].join("")),
  new RegExp(["\\b(?:ghp_|github_pat_", "|gho_)\\w{20,}"].join("")),
  new RegExp(
    [
      "\\b(?:TEST_)?BUYER_PRIVATE_KEY\\b",
      "\\s*[:=]\\s*[\"'`]?\\s*(?:0x)?[0-9a-fA-F]{64}\\b",
    ].join(""),
    "i",
  ),
  new RegExp(
    [
      "organizations/[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-",
      "[0-9a-f]{4}-[0-9a-f]{12}/apiKeys/[0-9a-f-]{36}",
    ].join(""),
    "i",
  ),
  new RegExp(["\\bCDP_API_KEY_SECRET\\b", "\\s*[:=]\\s*[\"'`]?[A-Za-z0-9+/=_-]{64,}"].join("")),
  new RegExp(
    [
      "\\bCLOUDFLARE_API_TOKEN\\b",
      "\\s*[:=]\\s*[\"'`]?(?!your[-_]|replace[-_]|example)[A-Za-z0-9_-]{35,}",
    ].join(""),
    "i",
  ),
];

const INTERNAL_DOC_REF_PATTERN = new RegExp(
  [
    "\\b(?:",
    "GROUND_RULES\\.md|",
    "HANDOFF\\.md|",
    "AGENTS\\.md|",
    "CLAUDE\\.md",
    ")\\b|\\.agents\\/|\\.claude\\/",
  ].join(""),
);

const SKIP_INTERNAL_DOC_REF_FILES = new Set([".gitignore", "tests/brandHygiene.test.ts"]);

const FORBIDDEN_TRACKED_PATHS: readonly string[] = [
  "GROUND_RULES.md",
  "HANDOFF.md",
  "AGENTS.md",
  "CLAUDE.md",
  ".dev.vars",
  ".env",
];

const ALLOWED_ENV_TEMPLATE_PATHS = new Set([".dev.vars.example"]);

const FORBIDDEN_TRACKED_PATH_PATTERNS: readonly RegExp[] = [
  /(?:^|\/)\.dev\.vars(?:\.[^/]+)?$/i,
  /(?:^|\/)\.env(?:\.[^/]+)?$/i,
  /\.(?:pem|key|p12|pfx|kdbx)$/i,
];

const FORBIDDEN_TRACKED_PREFIXES: readonly string[] = [".agents/", ".claude/"];

const SKIP_TEXT_SCAN_FILES = new Set(["package-lock.json", "mcp/package-lock.json"]);
const BINARY_EXTENSIONS = /\.(?:png|jpg|jpeg|gif|webp|ico|woff2?|ttf)$/i;

const IGNORED_DIRS = new Set([
  ".git",
  ".agents",
  ".claude",
  "node_modules",
  ".wrangler",
  ".worktrees",
  "dist",
  "coverage",
  "playwright-report",
  "test-results",
  "blob-report",
  ".scannerwork",
]);

function collectFiles(targetPath: string, out: string[] = []): string[] {
  if (!existsSync(targetPath)) return out;
  const stat = statSync(targetPath);
  if (stat.isFile()) {
    out.push(targetPath);
    return out;
  }
  for (const entry of readdirSync(targetPath)) {
    if (IGNORED_DIRS.has(entry)) continue;
    collectFiles(join(targetPath, entry), out);
  }
  return out;
}

describe("ExactJSON clean-slate brand hygiene and MCP contract parity", () => {
  it("contains zero legacy identifiers or legacy wallet addresses across the entire workspace", () => {
    const requiredFiles = [
      "LICENSE",
      "SECURITY.md",
      "migrations/0001_init.sql",
      "migrations/0002_transport.sql",
      "package.json",
      "wrangler.jsonc",
      "README.md",
      "mcp/package.json",
      "mcp/server.json",
      "mcp/index.mjs",
      "mcp/catalog.generated.mjs",
      "mcp/README.md",
      "mcp/LICENSE",
      "skills/exactjson/SKILL.md",
      "scripts/test-payment.ts",
    ];

    for (const rel of requiredFiles) {
      expect(existsSync(resolve(ROOT, rel)), `Missing required file: ${rel}`).toBe(true);
    }

    expect(readFileSync(resolve(ROOT, "mcp/LICENSE"), "utf8").trim()).toBe(
      readFileSync(resolve(ROOT, "LICENSE"), "utf8").trim(),
    );

    const files = collectFiles(ROOT);
    const violations: string[] = [];

    for (const file of files) {
      const content = readFileSync(file, "utf8");
      for (const pattern of FORBIDDEN_PATTERNS) {
        if (pattern.test(content)) {
          violations.push(`${file} matched ${pattern.source}`);
        }
      }
    }

    expect(violations).toEqual([]);
  });

  it("prevents internal operator docs, secrets, local paths, and planning jargon from leaking into git-tracked files", () => {
    const gitLs = spawnSync("git", ["ls-files", "--cached", "--others", "--exclude-standard"], {
      cwd: ROOT,
      encoding: "utf8",
      timeout: 5000,
    });
    expect(gitLs.status).toBe(0);

    const trackedFiles = gitLs.stdout
      .split(/\r?\n/)
      .map((line) => line.trim())
      .filter((line) => line.length > 0);
    expect(trackedFiles.length).toBeGreaterThan(20);

    const trackedViolations: string[] = [];

    for (const relPath of trackedFiles) {
      if (
        FORBIDDEN_TRACKED_PATHS.includes(relPath) ||
        FORBIDDEN_TRACKED_PREFIXES.some((prefix) => relPath.startsWith(prefix)) ||
        (!ALLOWED_ENV_TEMPLATE_PATHS.has(relPath) &&
          FORBIDDEN_TRACKED_PATH_PATTERNS.some((pattern) => pattern.test(relPath)))
      ) {
        trackedViolations.push(`Forbidden secret or internal file tracked in git: ${relPath}`);
        continue;
      }

      if (SKIP_TEXT_SCAN_FILES.has(relPath) || BINARY_EXTENSIONS.test(relPath)) {
        continue;
      }

      const fullPath = resolve(ROOT, relPath);
      if (!existsSync(fullPath)) continue;

      const content = readFileSync(fullPath, "utf8");
      for (const pattern of INTERNAL_LEAK_PATTERNS) {
        if (pattern.test(content)) {
          trackedViolations.push(`${relPath} matched internal jargon pattern ${pattern.source}`);
        }
      }
      if (!SKIP_INTERNAL_DOC_REF_FILES.has(relPath) && INTERNAL_DOC_REF_PATTERN.test(content)) {
        trackedViolations.push(`${relPath} referenced an internal operator doc or directory`);
      }
    }

    expect(trackedViolations).toEqual([]);
  });

  it("enforces single-tag idempotent MCP release workflow and unique CATALOG entries", () => {
    const publishWorkflow = readFileSync(
      resolve(ROOT, ".github/workflows/publish-mcp.yml"),
      "utf8",
    );
    expect(publishWorkflow).toContain('- "v*"');
    expect(publishWorkflow).not.toContain('"mcp-registry-v*"');
    expect(publishWorkflow).not.toContain('"mcp-v*"');
    expect(publishWorkflow).toContain("concurrency:");
    expect(publishWorkflow).toContain("permissions: {}");
    expect(publishWorkflow).toContain("Verify release tag and manifest version alignment");
    expect(publishWorkflow).toContain("refs/heads/main");
    expect(publishWorkflow).toContain("npm --prefix mcp ci --ignore-scripts");
    expect(publishWorkflow).toContain("npm --prefix mcp audit --omit=dev --audit-level=high");
    expect(publishWorkflow).toContain("actions/upload-artifact@");
    expect(publishWorkflow).toContain("actions/download-artifact@");
    expect(publishWorkflow).toContain("environment: release");
    expect(publishWorkflow).toContain("mktemp -d");
    expect(publishWorkflow).not.toContain("/tmp/mcp-pub");
    expect(publishWorkflow).not.toContain("ubuntu-latest");
    expect(publishWorkflow).toContain("is already published on npm");
    expect(publishWorkflow).toContain("is already published on the Official MCP Registry");

    const verifyIdx = publishWorkflow.indexOf("\n  verify:");
    const publishIdx = publishWorkflow.indexOf("\n  publish:");
    const idTokenIdx = publishWorkflow.indexOf("id-token: write");
    expect(verifyIdx).toBeGreaterThan(-1);
    expect(publishIdx).toBeGreaterThan(verifyIdx);
    expect(idTokenIdx).toBeGreaterThan(publishIdx);

    const ciWorkflow = readFileSync(resolve(ROOT, ".github/workflows/ci.yml"), "utf8");
    expect(ciWorkflow).not.toContain("ubuntu-latest");
    expect(ciWorkflow).not.toContain("continue-on-error: true");
    expect(ciWorkflow).toContain("npm audit --omit=dev --audit-level=high");
    expect(ciWorkflow).toContain("npm --prefix mcp audit --omit=dev --audit-level=high");
    expect(ciWorkflow).toContain("gitleaks");

    const dependabotConfig = readFileSync(resolve(ROOT, ".github/dependabot.yml"), "utf8");
    expect(dependabotConfig).toContain("cooldown:");
    expect(dependabotConfig).toContain("default-days: 5");

    const gitignore = readFileSync(resolve(ROOT, ".gitignore"), "utf8");
    expect(gitignore).toContain(".dev.vars.*");
    expect(gitignore).toContain("!.dev.vars.example");
    expect(gitignore.indexOf(".dev.vars.*")).toBeLessThan(gitignore.indexOf("!.dev.vars.example"));
    for (const ext of ["*.pem", "*.key", "*.p12", "*.pfx", "*.kdbx"]) {
      expect(gitignore).toContain(ext);
    }

    const uniqueIds = new Set(CATALOG.map((entry) => entry.id));
    const uniquePaths = new Set(CATALOG.map((entry) => entry.path));
    const uniqueRouteKeys = new Set(CATALOG.map((entry) => entry.routeKey));
    expect(uniqueIds.size).toBe(CATALOG.length);
    expect(uniquePaths.size).toBe(CATALOG.length);
    expect(uniqueRouteKeys.size).toBe(CATALOG.length);
  });

  it("keeps mcp/catalog.generated.mjs, mcp/index.mjs, mcp/package.json, mcp/server.json, and scripts/test-payment.ts synced with CATALOG", async () => {
    const mcpSource = readFileSync(resolve(ROOT, "mcp/index.mjs"), "utf8");
    const generatedSource = readFileSync(resolve(ROOT, "mcp/catalog.generated.mjs"), "utf8");

    expect(mcpSource).toContain("EXACTJSON_BASE_URL");
    expect(mcpSource).toContain("EXACTJSON_PACK");
    expect(mcpSource).toContain("process.env.EXACTJSON_BASE_URL?.trim()");
    expect(mcpSource).toContain("https://exactjson.com");
    expect(mcpSource).toContain("AbortSignal.timeout(");
    expect(mcpSource).toContain("/^0x/i.test(rawKey)");
    expect(mcpSource).toContain("https://exactjson.com/setup");
    expect(generatedSource).toContain('export const SERVICE_VERSION = "2.0.3";');
    expect(generatedSource).toContain("Hyperliquid");
    expect(generatedSource).not.toContain("/v1/evm/safety");

    const mcpPkg = JSON.parse(readFileSync(resolve(ROOT, "mcp/package.json"), "utf8")) as {
      name: string;
      version: string;
      mcpName: string;
      author: string;
      bugs: { url: string };
      engines: { node: string };
      files: string[];
      homepage: string;
      bin: Record<string, string>;
      dependencies?: Record<string, string>;
      devDependencies?: Record<string, string>;
    };
    expect(mcpPkg.name).toBe("exactjson-mcp");
    expect(mcpPkg.version).toBe("2.0.3");
    expect(mcpPkg.mcpName).toBe("io.github.exactjsondev/exactjson");
    expect(mcpPkg.author).toContain("ExactJSON");
    expect(mcpPkg.bugs.url).toBe("https://github.com/exactjsondev/exactjson/issues");
    expect(mcpPkg.engines.node).toBe(">=18.18.0");
    expect(mcpPkg.files).toContain("LICENSE");
    expect(mcpPkg.files).toContain("catalog.generated.mjs");
    expect(mcpPkg.homepage).toBe("https://exactjson.com");
    expect(mcpPkg.bin["exactjson-mcp"]).toBe("index.mjs");
    // Standalone npm publish invariant: mcp/package.json must never reference local file:/workspace: specs
    const allMcpDeps = { ...(mcpPkg.dependencies ?? {}), ...(mcpPkg.devDependencies ?? {}) };
    expect(Object.hasOwn(allMcpDeps, "exactjson")).toBe(false);
    for (const [depName, spec] of Object.entries(allMcpDeps)) {
      expect(
        /^(?:file:|link:|workspace:|git\+)/i.test(spec),
        `Forbidden non-registry dependency specifier in mcp/package.json: ${depName}@${spec}`,
      ).toBe(false);
    }

    const mcpLock = JSON.parse(readFileSync(resolve(ROOT, "mcp/package-lock.json"), "utf8")) as {
      version: string;
      packages?: Record<string, { dependencies?: Record<string, string>; link?: boolean }>;
    };
    expect(mcpLock.version).toBe("2.0.3");
    expect(Object.hasOwn(mcpLock.packages ?? {}, "..")).toBe(false);
    expect(Object.hasOwn(mcpLock.packages ?? {}, "node_modules/exactjson")).toBe(false);
    expect(Object.hasOwn(mcpLock.packages?.[""]?.dependencies ?? {}, "exactjson")).toBe(false);

    const serverJson = JSON.parse(readFileSync(resolve(ROOT, "mcp/server.json"), "utf8")) as {
      name: string;
      description: string;
      version: string;
      websiteUrl: string;
      remotes: Array<{ type: string; url: string }>;
      packages: Array<{
        identifier: string;
        version: string;
        environmentVariables?: Array<{ name: string }>;
      }>;
    };
    expect(serverJson.name).toBe("io.github.exactjsondev/exactjson");
    expect(serverJson.description.length).toBeLessThanOrEqual(100);
    expect(serverJson.version).toBe("2.0.3");
    expect(serverJson.websiteUrl).toBe("https://exactjson.com");
    expect(serverJson.remotes[0]).toEqual({
      type: "streamable-http",
      url: "https://exactjson.com/mcp",
    });
    expect(serverJson.packages[0]?.identifier).toBe("exactjson-mcp");
    expect(serverJson.packages[0]?.version).toBe("2.0.3");
    const envVarNames = serverJson.packages[0]?.environmentVariables?.map((v) => v.name) ?? [];
    expect(envVarNames).toContain("EXACTJSON_PACK");
    expect(envVarNames).toContain("MAX_SESSION_SPEND_USD");

    for (const packId of ["security", "commerce", "world", "research"] as const) {
      const packServerJson = JSON.parse(
        readFileSync(resolve(ROOT, `mcp/registry-packs/${packId}/server.json`), "utf8"),
      ) as {
        name: string;
        title: string;
        description: string;
        version: string;
        websiteUrl: string;
        remotes: Array<{ type: string; url: string }>;
        packages?: unknown;
      };
      expect(packServerJson.name).toBe(`io.github.exactjsondev/exactjson-${packId}`);
      expect(packServerJson.title).toContain("Live, deterministic x402 APIs for AI agents");
      expect(packServerJson.title.length).toBeLessThanOrEqual(100);
      expect(packServerJson.description).toContain("Live, deterministic x402 APIs for AI agents");
      expect(packServerJson.description.length).toBeLessThanOrEqual(100);
      expect(packServerJson.version).toBe("2.0.3");
      expect(packServerJson.websiteUrl).toBe("https://exactjson.com");
      expect(packServerJson.packages).toBeUndefined();
      expect(packServerJson.remotes).toEqual([
        {
          type: "streamable-http",
          url: `https://exactjson.com/mcp/${packId}`,
        },
      ]);
    }

    const paymentScript = readFileSync(resolve(ROOT, "scripts/test-payment.ts"), "utf8");
    expect(paymentScript).toContain("Hyperliquid Perps Screener ($0.01)");
    expect(paymentScript).not.toContain("/v1/evm/safety");

    const wranglerConfig = JSON.parse(readFileSync(resolve(ROOT, "wrangler.jsonc"), "utf8")) as {
      assets?: { run_worker_first?: string[] };
    };
    expect(wranglerConfig.assets?.run_worker_first).toContain("/mcp");
    expect(wranglerConfig.assets?.run_worker_first).toContain("/mcp/*");
    expect(wranglerConfig.assets?.run_worker_first).toContain("/terms");
    expect(wranglerConfig.assets?.run_worker_first).toContain("/terms.md");
    expect(wranglerConfig.assets?.run_worker_first).toContain("/attributions");
    expect(wranglerConfig.assets?.run_worker_first).toContain("/samples");
    expect(wranglerConfig.assets?.run_worker_first).toContain("/samples/*");

    // Verify stdio mcp/index.mjs --pack / EXACTJSON_PACK over real JSON-RPC stdio + error exit codes
    // Support linked git worktrees where mcp/node_modules lives in the main repo root
    const hasLocalMcpModules = existsSync(resolve(ROOT, "mcp/node_modules"));
    const mainRepoMcpEntry = resolve(ROOT, "../../mcp/index.mjs");
    const loaderArgs: string[] = [];
    if (!hasLocalMcpModules && existsSync(resolve(ROOT, "../../mcp/node_modules"))) {
      const parentUrl = JSON.stringify(`file:///${mainRepoMcpEntry.replace(/\\/g, "/")}`);
      const hookCode = `import { register } from "node:module"; register("data:text/javascript," + encodeURIComponent('export async function resolve(s, c, n) { try { return await n(s, c); } catch (e) { if (!s.startsWith(".") && !s.startsWith("file:")) return n(s, { ...c, parentURL: ${parentUrl} }); throw e; } }'));`;
      loaderArgs.push("--import", `data:text/javascript,${encodeURIComponent(hookCode)}`);
    }

    const invalidRun = spawnSync(
      process.execPath,
      [...loaderArgs, resolve(ROOT, "mcp/index.mjs"), "--pack", "bogus"],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    );
    expect(invalidRun.status).toBe(1);
    expect(invalidRun.stderr).toContain("Unknown MCP pack 'bogus'");

    const blankEqRun = spawnSync(
      process.execPath,
      [...loaderArgs, resolve(ROOT, "mcp/index.mjs"), "--pack="],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    );
    expect(blankEqRun.status).toBe(1);
    expect(blankEqRun.stderr).toContain("Missing value");

    const blankSpcRun = spawnSync(
      process.execPath,
      [...loaderArgs, resolve(ROOT, "mcp/index.mjs"), "--pack", "   "],
      {
        encoding: "utf8",
        timeout: 5000,
      },
    );
    expect(blankSpcRun.status).toBe(1);
    expect(blankSpcRun.stderr).toContain("Missing value");

    const listToolsViaStdio = (args: string[], extraEnv: Record<string, string> = {}) =>
      new Promise<
        Array<{
          name: string;
          title?: string;
          description: string;
          outputSchema?: unknown;
          annotations?: {
            readOnlyHint?: boolean;
            destructiveHint?: boolean;
            idempotentHint?: boolean;
            openWorldHint?: boolean;
          };
        }>
      >((resolvePromise, rejectPromise) => {
        const child = spawn(
          process.execPath,
          [...loaderArgs, resolve(ROOT, "mcp/index.mjs"), ...args],
          {
            env: { ...process.env, ...extraEnv },
            stdio: ["pipe", "pipe", "pipe"],
          },
        );

        let stdout = "";
        let stderr = "";
        const timer = setTimeout(() => {
          child.kill();
          rejectPromise(new Error(`stdio MCP timed out. stderr=${stderr}`));
        }, 5000);

        child.stderr.on("data", (chunk: Buffer) => {
          stderr += chunk.toString("utf8");
        });

        child.stdout.on("data", (chunk: Buffer) => {
          stdout += chunk.toString("utf8");
          const parts = stdout.split(/\r?\n/);
          stdout = parts.pop() ?? "";
          for (const line of parts) {
            if (line.trim().length === 0) continue;
            const msg = JSON.parse(line) as {
              id?: number;
              result?: { tools?: Array<{ name: string; description: string }> };
            };
            if (msg.id === 1) {
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
              );
              child.stdin.write(
                `${JSON.stringify({ jsonrpc: "2.0", id: 2, method: "tools/list" })}\n`,
              );
            } else if (msg.id === 2 && msg.result?.tools) {
              clearTimeout(timer);
              child.kill();
              resolvePromise(msg.result.tools);
              return;
            }
          }
        });

        child.on("error", (err) => {
          clearTimeout(timer);
          rejectPromise(err);
        });

        child.stdin.write(
          `${JSON.stringify({
            jsonrpc: "2.0",
            id: 1,
            method: "initialize",
            params: {
              protocolVersion: "2025-06-18",
              capabilities: {},
              clientInfo: { name: "vitest-stdio", version: "1.0.0" },
            },
          })}\n`,
        );
      });

    const defaultTools = await listToolsViaStdio([]);
    expect(defaultTools.map((t) => t.name)).toEqual([
      "exactjson_health",
      "exactjson_catalog",
      ...getPackEndpoints(["markets"]).map((e) => `exactjson_${e.id}`),
    ]);
    const healthStdio = defaultTools.find((t) => t.name === "exactjson_health");
    expect(healthStdio?.title).toBe("ExactJSON Service Health");
    expect((healthStdio?.outputSchema as { type?: string } | undefined)?.type).toBe("object");
    expect(healthStdio?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: true,
    });
    const catalogStdio = defaultTools.find((t) => t.name === "exactjson_catalog");
    expect(catalogStdio?.title).toBe("ExactJSON Catalog, Pricing & Pack Discovery");
    expect((catalogStdio?.outputSchema as { type?: string } | undefined)?.type).toBe("object");
    expect(catalogStdio?.annotations).toEqual({
      readOnlyHint: true,
      destructiveHint: false,
      idempotentHint: true,
      openWorldHint: false,
    });
    const screenerStdio = defaultTools.find((t) => t.name === "exactjson_perps_screener");
    expect(screenerStdio?.title).toBeTruthy();
    expect((screenerStdio?.outputSchema as { type?: string } | undefined)?.type).toBe("object");
    expect(
      Object.keys(
        (screenerStdio?.outputSchema as { properties?: Record<string, unknown> } | undefined)
          ?.properties ?? {},
      ).length,
    ).toBeGreaterThan(0);
    expect(screenerStdio?.annotations).toEqual({
      readOnlyHint: false,
      destructiveHint: false,
      idempotentHint: false,
      openWorldHint: true,
    });
    expect(screenerStdio?.description).toContain(
      "Billing (x402 Base USDC, eip155:8453): $0.01 on HTTP 200 only",
    );
    expect(screenerStdio?.description).toContain("Do NOT use for");

    // Invoke exactjson_catalog over live JSON-RPC stdio to verify Zod outputSchema validation end-to-end
    const catalogCallResult = await new Promise<{
      isError?: boolean;
      structuredContent?: {
        active_pack_scope: string;
        matched_count: number;
        endpoints: Array<{ tool: string; callable_in_current_scope: boolean }>;
      };
    }>((resolvePromise, rejectPromise) => {
      const child = spawn(
        process.execPath,
        [...loaderArgs, resolve(ROOT, "mcp/index.mjs")],
        {
          env: { ...process.env },
          stdio: ["pipe", "pipe", "pipe"],
        },
      );
      let stdout = "";
      let stderr = "";
      const timer = setTimeout(() => {
        child.kill();
        rejectPromise(new Error(`stdio catalog call timed out. stderr=${stderr}`));
      }, 5000);
      child.stderr.on("data", (chunk: Buffer) => {
        stderr += chunk.toString("utf8");
      });
      child.stdout.on("data", (chunk: Buffer) => {
        stdout += chunk.toString("utf8");
        const parts = stdout.split(/\r?\n/);
        stdout = parts.pop() ?? "";
        for (const line of parts) {
          if (line.trim().length === 0) continue;
          const msg = JSON.parse(line) as {
            id?: number;
            result?: {
              isError?: boolean;
              structuredContent?: {
                active_pack_scope: string;
                matched_count: number;
                endpoints: Array<{ tool: string; callable_in_current_scope: boolean }>;
              };
            };
          };
          if (msg.id === 1) {
            child.stdin.write(
              `${JSON.stringify({ jsonrpc: "2.0", method: "notifications/initialized" })}\n`,
            );
            child.stdin.write(
              `${JSON.stringify({
                jsonrpc: "2.0",
                id: 2,
                method: "tools/call",
                params: {
                  name: "exactjson_catalog",
                  arguments: { pack: "commerce", query: "vat" },
                },
              })}\n`,
            );
          } else if (msg.id === 2 && msg.result) {
            clearTimeout(timer);
            child.kill();
            resolvePromise(msg.result);
            return;
          }
        }
      });
      child.on("error", (err) => {
        clearTimeout(timer);
        rejectPromise(err);
      });
      child.stdin.write(
        `${JSON.stringify({
          jsonrpc: "2.0",
          id: 1,
          method: "initialize",
          params: {
            protocolVersion: "2025-06-18",
            capabilities: {},
            clientInfo: { name: "vitest-stdio", version: "1.0.0" },
          },
        })}\n`,
      );
    });
    expect(catalogCallResult.isError).toBeFalsy();
    expect(catalogCallResult.structuredContent?.active_pack_scope).toBe("markets");
    expect(catalogCallResult.structuredContent?.matched_count).toBe(1);
    expect(catalogCallResult.structuredContent?.endpoints[0]?.tool).toBe(
      "exactjson_commerce_vat_verify",
    );
    expect(catalogCallResult.structuredContent?.endpoints[0]?.callable_in_current_scope).toBe(
      false,
    );

    const securityTools = await listToolsViaStdio(["--pack", "security"]);
    expect(securityTools.map((t) => t.name)).toEqual([
      "exactjson_health",
      "exactjson_catalog",
      ...getPackEndpoints(["security"]).map((e) => `exactjson_${e.id}`),
    ]);
    expect(securityTools.length).toBe(7);

    const worldTools = await listToolsViaStdio(["--pack", "world"]);
    expect(worldTools.map((t) => t.name)).toEqual([
      "exactjson_health",
      "exactjson_catalog",
      ...getPackEndpoints(["world"]).map((e) => `exactjson_${e.id}`),
    ]);
    expect(worldTools.length).toBe(9);

    const commerceTools = await listToolsViaStdio(["--pack", "commerce"]);
    expect(commerceTools.map((t) => t.name)).toEqual([
      "exactjson_health",
      "exactjson_catalog",
      ...getPackEndpoints(["commerce"]).map((e) => `exactjson_${e.id}`),
    ]);
    expect(commerceTools.length).toBe(7);

    const researchTools = await listToolsViaStdio(["--pack", "research"]);
    expect(researchTools.map((t) => t.name)).toEqual([
      "exactjson_health",
      "exactjson_catalog",
      ...getPackEndpoints(["research"]).map((e) => `exactjson_${e.id}`),
    ]);
    expect(researchTools.length).toBe(5);

    const allTools = await listToolsViaStdio(["--pack", "all"]);
    expect(allTools.length).toBe(2 + CATALOG.length);
  }, 15_000);
});
