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

async function attachRuntimeMonitors(
  page: Page,
  baseURL: string,
  allowedErrorPaths: readonly string[] = ["/nonexistent-e2e-route", "/dashboard"],
) {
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
    const isIntentionalError = allowedErrorPaths.some(
      (allowed) => pathname === allowed || pathname.startsWith(allowed),
    );
    if (!isIntentionalError && res.status() >= 400) {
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
      expect(headers["content-security-policy"]).toContain("style-src 'self'");
      expect(headers["content-security-policy"]).toContain("connect-src 'self'");
      expect(headers["content-security-policy"]).not.toContain("'unsafe-inline'");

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

  test("escapes adversarial payloads and enforces strict CSP on 404, 402, and 405 HTML pages", async ({
    page,
    baseURL,
  }) => {
    const origin = baseURL ?? "http://127.0.0.1:8788";
    const monitors = await attachRuntimeMonitors(page, origin, [
      "/xss-probe",
      "/v1/sec/cve-triage",
      "/mcp",
    ]);

    // 1. Adversarial 404 HTML page: escapes script payload, caps reflected path to 200 chars, and keeps strict CSP
    const longHostile404Path = `/xss-probe/%3Cscript%3Ewindow.__xss%3D1%3C/script%3E/${"a".repeat(260)}`;
    const res404 = await page.goto(longHostile404Path, { waitUntil: "networkidle" });
    expect(res404?.status()).toBe(404);
    const h404 = res404?.headers() ?? {};
    expect(h404["content-type"]).toContain("text/html");
    expect(h404["cache-control"]).toBe("no-store");
    expect(h404["x-frame-options"]).toBe("DENY");
    expect(h404["x-content-type-options"]).toBe("nosniff");
    expect(h404["content-security-policy"]).toContain("default-src 'none'");
    expect(h404["content-security-policy"]).toContain("script-src 'self'");
    expect(h404["content-security-policy"]).toContain("frame-ancestors 'none'");

    const xssFlag404 = await page.evaluate(
      () => (globalThis as unknown as { __xss?: unknown }).__xss,
    );
    expect(xssFlag404).toBeUndefined();
    const reflected404Code = (await page.locator(".not-found-hero code").first().textContent()) ?? "";
    expect(reflected404Code.length).toBeLessThanOrEqual(200);

    // 2. Adversarial 402 browser paywall HTML page: shell-escapes & HTML-escapes query params under strict CSP
    const res402 = await page.goto(
      "/v1/sec/cve-triage?cve=$(id)&x=%3Cimg%20src=x%20onerror=window.__xss=2%3E",
      { waitUntil: "networkidle" },
    );
    expect(res402?.status()).toBe(402);
    const h402 = res402?.headers() ?? {};
    expect(h402["content-type"]).toContain("text/html");
    expect(h402["cache-control"]).toBe("no-store");
    expect(h402.vary ?? "").toContain("Accept");
    expect(h402["x-frame-options"]).toBe("DENY");
    expect(h402["content-security-policy"]).toContain("default-src 'none'");
    expect(h402["content-security-policy"]).toContain("script-src 'self'");

    const xssFlag402 = await page.evaluate(
      () => (globalThis as unknown as { __xss?: unknown }).__xss,
    );
    expect(xssFlag402).toBeUndefined();
    const curlCodeText = (await page.locator("#pw-curl-code").textContent()) ?? "";
    expect(curlCodeText).not.toContain("$(id)");
    expect(curlCodeText).not.toContain("<img");

    // 3. Browser GET /mcp 405 HTML guide enforces strict CSP and Allow: POST, OPTIONS
    const res405 = await page.goto("/mcp", { waitUntil: "networkidle" });
    expect(res405?.status()).toBe(405);
    const h405 = res405?.headers() ?? {};
    expect(h405["content-type"]).toContain("text/html");
    expect(h405["cache-control"]).toBe("no-store");
    expect(h405.vary ?? "").toContain("Accept");
    expect(h405.allow ?? "").toContain("POST");
    expect(h405["x-frame-options"]).toBe("DENY");
    expect(h405["content-security-policy"]).toContain("default-src 'none'");
    expect(h405["content-security-policy"]).toContain("script-src 'self'");
    await expect(page.locator("h1").first()).toContainText("/mcp");

    const unexpectedConsoleErrors = monitors.consoleErrors.filter(
      (msg) =>
        !msg.includes("status of 404") &&
        !msg.includes("status of 402") &&
        !msg.includes("status of 405"),
    );
    expect(unexpectedConsoleErrors).toEqual([]);
    expect(monitors.pageErrors).toEqual([]);
    expect(monitors.failedLocalAssets).toEqual([]);
    expect(await monitors.readCspViolations()).toEqual([]);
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
