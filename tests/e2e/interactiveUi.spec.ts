import { expect, test } from "@playwright/test";

test.describe("Interactive public/ui.js client behaviors under strict CSP", () => {
  test("toggles Stark Paper and Stark Carbon themes and persists selection across reloads", async ({
    page,
  }) => {
    await page.goto("/", { waitUntil: "networkidle" });

    const html = page.locator("html");
    const colorSchemeMeta = page.locator('meta[name="color-scheme"]');
    const toggle = page.locator("#polarity-toggle");

    await expect(html).not.toHaveAttribute("data-theme", "carbon");
    await expect(colorSchemeMeta).toHaveAttribute("content", "light");

    // Toggle to Stark Carbon via its visible label/control
    await toggle.setChecked(true, { force: true });
    await expect(html).toHaveAttribute("data-theme", "carbon");
    await expect(colorSchemeMeta).toHaveAttribute("content", "dark");

    const storedCarbon = await page.evaluate(() => {
      const g = globalThis as unknown as { localStorage: { getItem(k: string): string | null } };
      return g.localStorage.getItem("exactjson_theme");
    });
    expect(storedCarbon).toBe("carbon");

    // Reload and navigate to /setup: Carbon theme must persist
    await page.reload({ waitUntil: "domcontentloaded" });
    await expect(html).toHaveAttribute("data-theme", "carbon");

    await page.goto("/setup", { waitUntil: "domcontentloaded" });
    await expect(html).toHaveAttribute("data-theme", "carbon");

    // Switch back to Stark Paper
    await page.locator("#polarity-toggle").setChecked(false, { force: true });
    await expect(html).not.toHaveAttribute("data-theme", "carbon");
    await expect(colorSchemeMeta).toHaveAttribute("content", "light");
  });

  test("filters endpoints by search query, switches pack tabs, and opens tool preview modal on /", async ({
    page,
  }) => {
    await page.goto("/", { waitUntil: "networkidle" });

    const searchInput = page.locator("#endpoint-search");
    await expect(searchInput).toBeVisible();

    await searchInput.fill("hyperliquid");
    await expect(page.locator("#endpoint-count-live")).toContainText("matching");

    const visibleRows = page.locator("[data-endpoint-row]:not([hidden])");
    expect(await visibleRows.count()).toBeGreaterThanOrEqual(1);
    expect(await visibleRows.count()).toBeLessThan(24);

    // Clear search and open sample JSON preview modal
    await searchInput.fill("");
    const previewBtn = page.locator('[data-preview-tool="oss_package_audit"]').first();
    await previewBtn.click();

    const previewDialog = page.locator("#tool-preview-dialog");
    await expect(previewDialog).toHaveAttribute("open", "");
    await expect(page.locator("#tool-preview-dialog-title")).toContainText("/v1/oss/package-audit");
    await expect(page.locator("#preview-dialog-json .tok-key").first()).toBeVisible();

    await previewDialog.locator("[data-close-dialog]").first().click();
    await expect(previewDialog).not.toHaveAttribute("open", "");
  });

  test("switches Quickstart pack snippets, Python SDK tab, and progressive-disclosure wallet dialogs on /setup", async ({
    page,
  }) => {
    await page.goto("/setup", { waitUntil: "networkidle" });

    const generator = page.locator("[data-setup-generator]").first();
    await expect(generator).toBeVisible();
    await expect(generator.locator('[data-gen-pack="security"]')).toHaveAttribute(
      "aria-pressed",
      "true",
    );

    const researchBtn = generator.locator('[data-gen-pack="research"]');
    await researchBtn.click();
    await expect(researchBtn).toHaveAttribute("aria-pressed", "true");
    await expect(generator.locator("[data-gen-remote-url]")).toContainText("/mcp/research");
    await expect(generator.locator('[data-gen-label="mcp"]')).toContainText("--pack research");

    const mcpJsonText = (await generator.locator('[data-gen-code="mcp"]').textContent()) ?? "";
    const parsedMcp = JSON.parse(mcpJsonText) as {
      mcpServers: Record<string, { args: string[] }>;
    };
    expect(parsedMcp.mcpServers["exactjson-research"]?.args).toEqual([
      "-y",
      "exactjson-mcp",
      "--pack",
      "research",
    ]);

    const pythonTabLabel = generator.locator('label[for="setup-gen-mode-python"]');
    await pythonTabLabel.click();
    const pythonCode = generator.locator('[data-gen-code="python"]');
    await expect(pythonCode).toBeVisible();
    await expect(pythonCode).toContainText("x402HttpxClient");
    await expect(pythonCode).toContainText("/v1/science/citation-verify");

    const openRabby = page.locator('[data-open-dialog="guide-rabby-dialog"]').first();
    await openRabby.click();
    const rabbyDialog = page.locator("#guide-rabby-dialog");
    await expect(rabbyDialog).toHaveAttribute("open", "");
    await rabbyDialog.locator("[data-close-dialog]").first().click();
    await expect(rabbyDialog).not.toHaveAttribute("open", "");
  });
});
