import { expect, test } from "@playwright/test";

const AI_CRAWLER_USER_AGENTS = [
  {
    name: "GPTBot",
    ua: "Mozilla/5.0 AppleWebKit/537.36 (KHTML, like Gecko); compatible; GPTBot/1.1; +https://openai.com/gptbot",
  },
  {
    name: "OAI-SearchBot",
    ua: "Mozilla/5.0 AppleWebKit/537.36; compatible; OAI-SearchBot/1.0; +https://openai.com/searchbot",
  },
  {
    name: "ClaudeBot",
    ua: "Mozilla/5.0 AppleWebKit/537.36; compatible; ClaudeBot/1.0; +claudebot@anthropic.com",
  },
  {
    name: "PerplexityBot",
    ua: "Mozilla/5.0 AppleWebKit/537.36; compatible; PerplexityBot/1.0; +https://perplexity.ai/perplexitybot",
  },
  {
    name: "Googlebot",
    ua: "Mozilla/5.0 (compatible; Googlebot/2.1; +http://www.google.com/bot.html)",
  },
] as const;

const SSR_CRAWLER_PATHS = [
  "/",
  "/setup",
  "/samples",
  "/samples/oss_package_audit",
  "/docs",
  "/pricing",
  "/about",
  "/contact",
  "/terms",
  "/privacy",
  "/attributions",
] as const;

test.describe("AI-crawler visibility, zero-JS SSR completeness, and machine-discovery parity", () => {
  test("explicitly permits AI search & agent crawlers in /robots.txt across crawler User-Agents", async ({
    request,
  }) => {
    for (const bot of AI_CRAWLER_USER_AGENTS) {
      const res = await request.get("/robots.txt", {
        headers: { "User-Agent": bot.ua },
      });
      expect(res.status(), `${bot.name} /robots.txt status`).toBe(200);
      const body = await res.text();
      expect(body).toContain("User-agent: *");
      expect(body).toContain("Content-Signal: search=yes, ai-input=yes");
      expect(body).toContain("Allow: /");
      expect(body).toContain("Allow: /llms.txt");
      expect(body).toContain("Allow: /openapi.json");
      expect(body).not.toMatch(/^Disallow:\s*\/\s*$/m);
    }
  });

  test("delivers complete SSR HTML, canonicals, and Schema.org JSON-LD with JavaScript disabled", async ({
    browser,
    baseURL,
  }) => {
    const context = await browser.newContext({
      javaScriptEnabled: false,
      userAgent: AI_CRAWLER_USER_AGENTS[0].ua,
    });
    const page = await context.newPage();

    try {
      for (const path of SSR_CRAWLER_PATHS) {
        const res = await page.goto(`${baseURL}${path}`, { waitUntil: "domcontentloaded" });
        expect(res?.status(), `No-JS SSR status on ${path}`).toBe(200);

        const h1Text = ((await page.locator("h1").first().textContent()) ?? "").trim();
        expect(h1Text.length, `No-JS <h1> on ${path}`).toBeGreaterThan(3);

        const mainText = ((await page.locator("main").textContent()) ?? "").trim();
        expect(mainText.length, `Substantive SSR copy on ${path}`).toBeGreaterThan(150);

        const canonical = await page.locator('link[rel="canonical"]').getAttribute("href");
        expect(canonical, `Canonical link on ${path}`).toBe(
          path === "/" ? `${baseURL}/` : `${baseURL}${path}`,
        );

        const jsonLdScripts = page.locator('script[type="application/ld+json"]');
        const jsonLdCount = await jsonLdScripts.count();
        expect(jsonLdCount, `JSON-LD presence on ${path}`).toBeGreaterThanOrEqual(1);

        for (let i = 0; i < jsonLdCount; i += 1) {
          const rawJsonLd = await jsonLdScripts.nth(i).textContent();
          expect(rawJsonLd).toBeTruthy();
          const parsed = JSON.parse(rawJsonLd!) as Record<string, unknown>;
          expect(parsed["@context"]).toBe("https://schema.org");
        }
      }
    } finally {
      await context.close();
    }
  });

  test("serves Markdown content negotiation, llms.txt, OpenAPI, and 200 status for every sitemap.xml URL", async ({
    request,
  }) => {
    for (const path of SSR_CRAWLER_PATHS) {
      const mdRes = await request.get(path, {
        headers: {
          Accept: "text/markdown",
          "User-Agent": AI_CRAWLER_USER_AGENTS[2].ua,
        },
      });
      expect(mdRes.status(), `Markdown status on ${path}`).toBe(200);
      expect(mdRes.headers()["content-type"]).toContain("text/markdown");
      expect(mdRes.headers().vary ?? "").toContain("Accept");
      const mdText = await mdRes.text();
      expect(mdText.startsWith("#")).toBe(true);
    }

    const sitemapRes = await request.get("/sitemap.xml");
    expect(sitemapRes.status()).toBe(200);
    const sitemapXml = await sitemapRes.text();
    const locs = Array.from(sitemapXml.matchAll(/<loc>([^<]+)<\/loc>/g)).map((m) => m[1]!);
    expect(locs.length).toBeGreaterThanOrEqual(10);

    for (const locUrl of locs) {
      const targetRes = await request.get(locUrl, {
        headers: { Accept: "text/html,application/xhtml+xml,application/xml;q=0.9,*/*;q=0.8" },
      });
      expect(targetRes.status(), `Sitemap URL ${locUrl} must return 200`).toBe(200);
    }

    for (const discoveryPath of [
      "/llms.txt",
      "/llms-full.txt",
      "/openapi.json",
      "/.well-known/x402",
      "/.well-known/x402.json",
      "/.well-known/api-catalog",
      "/.well-known/mcp/server-card.json",
      "/.well-known/agent-card.json",
    ]) {
      const res = await request.get(discoveryPath);
      expect(res.status(), `Discovery route ${discoveryPath}`).toBe(200);
    }
  });
});
