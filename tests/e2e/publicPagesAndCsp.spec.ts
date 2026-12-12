import { expect, type Page, test } from "@playwright/test";

interface BrowserViewportProbe {
  scrollWidth: number;
  clientWidth: number;
}

const PUBLIC_HTML_ROUTES: ReadonlyArray<{ path: string; expectedH1: RegExp }> = [
  { path: "/", expectedH1: /Live facts and exact math/i },
  { path: "/setup", expectedH1: /Connect your agent/i },
  { path: "/samples", expectedH1: /Static sample outputs/i },
  { path: "/samples/oss_package_audit", expectedH1: /\/v1\/oss\/package-audit/i },
  { path: "/docs", expectedH1: /API|Documentation|Reference|Endpoints/i },
  { path: "/pricing", expectedH1: /Half a cent to 1\.5 cents/i },
  { path: "/about", expectedH1: /About|ExactJSON/i },
  { path: "/contact", expectedH1: /Contact/i },
  { path: "/terms", expectedH1: /Terms/i },
  { path: "/privacy", expectedH1: /Privacy/i },
  { path: "/attributions", expectedH1: /Attribution|Data Sources|Sources/i },
];

async function attachRuntimeMonitors(page: Page, baseURL: string) {
  const consoleErrors: string[] = [];
  const pageErrors: string[] = [];
  const failedLocalAssets: string[] = [];

  await page.addInitScript(
    "globalThis.__cspViolations = []; document.addEventListener('securitypolicyviolation', (e) => { globalThis.__cspViolations.push(e.violatedDirective + ':' + e.blockedURI); });",
  );

  page.on("console", (msg) => {
    if (msg.type() === "error") {
      consoleErrors.push(msg.text());
    }
  });

  page.on("pageerror", (err) => {
    pageErrors.push(err.message);
  });

  page.on("response", (res) => {
    const url = res.url();
    if (!url.startsWith(baseURL)) return;
    const pathname = new URL(url).pathname;
    const isIntentional404 = pathname === "/nonexistent-e2e-route" || pathname === "/dashboard";
    if (!isIntentional404 && res.status() >= 400) {
      failedLocalAssets.push(`${res.status()} ${pathname}`);
    }
  });

  return {
    consoleErrors,
    pageErrors,
    failedLocalAssets,
    async readCspViolations(): Promise<string[]> {
      return page.evaluate(() => {
        const g = globalThis as unknown as { __cspViolations?: string[] };
        return g.__cspViolations ?? [];
      });
    },
  };
}

test.describe("Public SSR HTML routes, strict CSP, asset loading, and responsive layout", () => {
  for (const route of PUBLIC_HTML_ROUTES) {
    test(`renders ${route.path} with strict security headers and zero console/page/CSP errors`, async ({
      page,
      baseURL,
    }) => {
      const origin = baseURL ?? "http://127.0.0.1:8788";
      const monitors = await attachRuntimeMonitors(page, origin);

      const response = await page.goto(route.path, { waitUntil: "networkidle" });
      expect(response).not.toBeNull();
      expect(response!.status()).toBe(200);

      const headers = response!.headers();
      expect(headers["content-type"]).toContain("text/html");
      expect(headers.vary ?? "").toContain("Accept");
      expect(headers["x-frame-options"]).toBe("DENY");
      expect(headers["x-content-type-options"]).toBe("nosniff");
      expect(headers["strict-transport-security"]).toContain("max-age=31536000");
      expect(headers["permissions-policy"]).toContain("camera=()");
      expect(headers["content-security-policy"]).toContain("default-src 'none'");
      expect(headers["content-security-policy"]).toContain("script-src 'self'");

      const title = await page.title();
      expect(title.length).toBeGreaterThan(5);

      const metaDesc = await page.locator('meta[name="description"]').getAttribute("content");
      expect(metaDesc).toBeTruthy();
      expect((metaDesc ?? "").length).toBeLessThanOrEqual(160);

      await expect(page.locator("h1").first()).toBeVisible();
      await expect(page.locator("h1").first()).toContainText(route.expectedH1);

      expect(monitors.consoleErrors).toEqual([]);
      expect(monitors.pageErrors).toEqual([]);
      expect(monitors.failedLocalAssets).toEqual([]);
      expect(await monitors.readCspViolations()).toEqual([]);
    });
  }

  test("serves branded HTML 404 without CSP violations and keeps /dashboard returning 404", async ({
    page,
    request,
    baseURL,
  }) => {
    const origin = baseURL ?? "http://127.0.0.1:8788";
    const monitors = await attachRuntimeMonitors(page, origin);

    const notFoundRes = await page.goto("/nonexistent-e2e-route", { waitUntil: "networkidle" });
    expect(notFoundRes?.status()).toBe(404);
    expect(notFoundRes?.headers().vary ?? "").toContain("Accept");
    expect(notFoundRes?.headers()["content-security-policy"]).toContain("default-src 'none'");
    await expect(page.locator("h1").first()).toBeVisible();

    const unexpectedConsoleErrors = monitors.consoleErrors.filter(
      (msg) => !msg.includes("status of 404"),
    );
    expect(unexpectedConsoleErrors).toEqual([]);
    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.failedLocalAssets).toEqual([]);
    expect(await monitors.readCspViolations()).toEqual([]);

    const dashboardRes = await request.get("/dashboard");
    expect(dashboardRes.status()).toBe(404);
    const dashboardApiRes = await request.get("/dashboard/api/overview");
    expect(dashboardApiRes.status()).toBe(404);
  });

  for (const viewport of [
    { label: "desktop 1440x900", width: 1440, height: 900 },
    { label: "mobile 390x844", width: 390, height: 844 },
    { label: "compact mobile 375x812", width: 375, height: 812 },
  ]) {
    test(`prevents horizontal viewport overflow at ${viewport.label}`, async ({ page }) => {
      await page.setViewportSize({ width: viewport.width, height: viewport.height });

      for (const path of [
        "/",
        "/setup",
        "/samples",
        "/samples/oss_package_audit",
        "/docs",
        "/pricing",
        "/terms",
        "/privacy",
      ]) {
        await page.goto(path, { waitUntil: "domcontentloaded" });
        const dims = await page.evaluate((): BrowserViewportProbe => {
          const g = globalThis as unknown as {
            document: { documentElement: { scrollWidth: number; clientWidth: number } };
          };
          return {
            scrollWidth: g.document.documentElement.scrollWidth,
            clientWidth: g.document.documentElement.clientWidth,
          };
        });

        expect(
          dims.scrollWidth,
          `Horizontal overflow on ${path} (${viewport.label}): scrollWidth=${dims.scrollWidth} > clientWidth=${dims.clientWidth}`,
        ).toBeLessThanOrEqual(dims.clientWidth);
      }
    });
  }
});
