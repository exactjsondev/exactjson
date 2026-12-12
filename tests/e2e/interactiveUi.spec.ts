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
    await expect(page.locator("#preview-dialog-url")).toContainText("/v1/oss/package-audit");
    await expect(page.locator("#preview-dialog-sample-link")).toHaveAttribute(
      "href",
      /\/samples\/oss_package_audit$/,
    );
    await expect(page.locator("#preview-dialog-json .tok-key").first()).toBeVisible();

    await previewDialog.locator("[data-close-dialog]").first().click();
    await expect(previewDialog).not.toHaveAttribute("open", "");
  });

  test("switches Quickstart pack snippets, Python SDK & Zero-Key tabs, and progressive-disclosure wallet dialogs on /setup", async ({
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

    const zeroKeyTabLabel = generator.locator('label[for="setup-gen-mode-zerokey"]');
    await zeroKeyTabLabel.click();
    const zeroKeyCode = generator.locator('[data-gen-code="zerokey"]');
    await expect(zeroKeyCode).toBeVisible();
    await expect(zeroKeyCode).toContainText("npx agentcash@latest fetch");
    await expect(zeroKeyCode).toContainText("https://wallet-mcp.coinbase.com");
    await expect(zeroKeyCode).toContainText("/v1/science/citation-verify");

    const marketsBtn = generator.locator('[data-gen-pack="markets"]');
    await marketsBtn.click();
    await expect(generator.locator("[data-gen-remote-url]")).toContainText("/mcp/markets");
    await expect(zeroKeyCode).toContainText("/v1/perps/snapshot?coin=BTC");

    const openRabby = page.locator('[data-open-dialog="guide-rabby-dialog"]').first();
    await openRabby.click();
    const rabbyDialog = page.locator("#guide-rabby-dialog");
    await expect(rabbyDialog).toHaveAttribute("open", "");
    await rabbyDialog.locator("[data-close-dialog]").first().click();
    await expect(rabbyDialog).not.toHaveAttribute("open", "");
  });

  test("filters static samples by pack and search and opens sample detail pages without 402s", async ({
    page,
  }) => {
    await page.goto("/samples", { waitUntil: "networkidle" });

    await page.locator('label[for="pack-tab-security"]').click();
    await expect(page.locator('[data-pack-section="security"]')).toBeVisible();
    await expect(page.locator('[data-pack-section="markets"]')).toBeHidden();

    const searchInput = page.locator("#endpoint-search");
    await searchInput.fill("vat");
    await expect(page.locator('[data-pack-section="commerce"]')).toBeVisible();
    await expect(page.locator('[data-pack-section="security"]')).toBeHidden();

    const sampleLink = page
      .locator('[data-pack-section="commerce"] a[href$="/samples/commerce_vat_verify"]')
      .first();
    await sampleLink.click();
    await page.waitForURL(/\/samples\/commerce_vat_verify$/);
    await expect(page.locator("h1").first()).toContainText("/v1/commerce/vat-verify");
    await expect(page.locator("#sample-detail-json .tok-key").first()).toBeVisible();
  });

  test("operates native mobile navigation popover with 44px tap targets and closes on hash links", async ({
    page,
  }) => {
    await page.setViewportSize({ width: 375, height: 812 });
    await page.goto("/", { waitUntil: "networkidle" });

    const menuBtn = page.locator(".nav-menu-btn");
    const navMenu = page.locator("#site-nav-menu");

    await expect(menuBtn).toBeVisible();
    const btnBox = await menuBtn.boundingBox();
    expect(btnBox?.height ?? 0).toBeGreaterThanOrEqual(44);
    await expect(navMenu).toBeHidden();

    await menuBtn.click();
    await expect(navMenu).toBeVisible();

    const toolsLink = navMenu.locator('a[href="#endpoints"]');
    await expect(toolsLink).toBeVisible();
    const linkBox = await toolsLink.boundingBox();
    expect(linkBox?.height ?? 0).toBeGreaterThanOrEqual(44);

    // Clicking a same-page hash link must dismiss the mobile popover cleanly
    await toolsLink.click();
    await expect(navMenu).toBeHidden();
  });
});
