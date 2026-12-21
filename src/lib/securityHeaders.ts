import type { Context } from "hono";
import type { AppBindings } from "../types";

// Strict HTML CSP: static cached /portal.css (style-src 'self'), external /theme-init.js + /ui.js (script-src 'self'), and manual same-origin /health + unpaid 402 quote probes (connect-src 'self')
export const HTML_CSP =
  "default-src 'none'; script-src 'self'; font-src 'self'; style-src 'self'; img-src 'self' data:; connect-src 'self'; base-uri 'none'; form-action 'none'; frame-ancestors 'none'";
export const PERMISSIONS_POLICY = "camera=(), microphone=(), geolocation=(), payment=()";
export const HSTS_HEADER = "max-age=31536000; includeSubDomains";

const CANONICAL_MAINNET_BASE_URL = "https://exactjson.com";

function isLocalhostHostname(hostname: string): boolean {
  const lower = hostname.toLowerCase();
  return (
    lower === "localhost" ||
    lower === "127.0.0.1" ||
    lower === "::1" ||
    lower === "[::1]"
  );
}

export function normalizeValidatedPublicBaseUrl(raw: string | undefined): string | null {
  const trimmed = raw?.trim();
  if (!trimmed || trimmed.length === 0) return null;
  if (trimmed.includes("?") || trimmed.includes("#")) return null;

  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }

  if (parsed.username || parsed.password || parsed.search || parsed.hash) {
    return null;
  }

  const isAllowedProtocol =
    parsed.protocol === "https:" ||
    (parsed.protocol === "http:" && isLocalhostHostname(parsed.hostname));
  if (!isAllowedProtocol) {
    return null;
  }

  if (parsed.pathname !== "/" && parsed.pathname !== "") {
    return null;
  }

  return parsed.origin;
}

export function resolveBaseUrl(c: Context<AppBindings>): string {
  const validated = normalizeValidatedPublicBaseUrl(c.env.PUBLIC_BASE_URL);
  if (validated !== null) {
    return validated;
  }
  if (c.env.APP_ENV?.trim().toLowerCase() === "mainnet") {
    return CANONICAL_MAINNET_BASE_URL;
  }
  return new URL(c.req.url).origin;
}

export function applyHtmlSecurityHeaders(target: Context<AppBindings> | Headers): void {
  const setHeader =
    target instanceof Headers
      ? (name: string, value: string) => target.set(name, value)
      : (name: string, value: string) => target.header(name, value);

  setHeader("X-Content-Type-Options", "nosniff");
  setHeader("X-Frame-Options", "DENY");
  setHeader("Referrer-Policy", "strict-origin-when-cross-origin");
  setHeader("Permissions-Policy", PERMISSIONS_POLICY);
  setHeader("Strict-Transport-Security", HSTS_HEADER);
  setHeader("Content-Security-Policy", HTML_CSP);
}

export type JsonBodyLimitResult =
  | { ok: true; data: unknown }
  | { ok: false; reason: "too_large" | "invalid_json" };

export async function readJsonBodyWithLimit(
  req: Request,
  maxBytes: number,
): Promise<JsonBodyLimitResult> {
  const contentLengthHeader = req.headers.get("content-length");
  if (contentLengthHeader) {
    const declaredLength = Number(contentLengthHeader.trim());
    if (Number.isFinite(declaredLength) && declaredLength > maxBytes) {
      return { ok: false, reason: "too_large" };
    }
  }

  let rawText: string;
  try {
    if (req.body) {
      const reader = req.body.getReader();
      const chunks: Uint8Array[] = [];
      let totalBytes = 0;

      while (true) {
        const { done, value } = await reader.read();
        if (done) break;
        if (!value || value.byteLength === 0) continue;

        totalBytes += value.byteLength;
        if (totalBytes > maxBytes) {
          await reader.cancel().catch(() => {});
          return { ok: false, reason: "too_large" };
        }
        chunks.push(value);
      }

      const combined = new Uint8Array(totalBytes);
      let offset = 0;
      for (const chunk of chunks) {
        combined.set(chunk, offset);
        offset += chunk.byteLength;
      }
      rawText = new TextDecoder().decode(combined);
    } else {
      const buf = await req.arrayBuffer();
      if (buf.byteLength > maxBytes) {
        return { ok: false, reason: "too_large" };
      }
      rawText = new TextDecoder().decode(buf);
    }
  } catch {
    return { ok: false, reason: "invalid_json" };
  }

  try {
    const data: unknown = JSON.parse(rawText);
    return { ok: true, data };
  } catch {
    return { ok: false, reason: "invalid_json" };
  }
}
