const PERP_COIN_REGEX = /^[A-Za-z0-9]{1,16}(?:-[Pp][Ee][Rr][Pp])?$/;

export type ValidationResult<T> =
  | { ok: true; value: T }
  | { ok: false; error: string };

export interface ParsedPerpCoin {
  raw: string;
  stripped: string;
  lookupKey: string;
}

export function parsePerpCoin(raw: string | undefined): ValidationResult<ParsedPerpCoin> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: false, error: "Query parameter 'coin' is required." };
  }
  if (raw.length > 64) {
    return { ok: false, error: "Invalid coin symbol (input too long)." };
  }
  const trimmed = raw.trim();
  if (!PERP_COIN_REGEX.test(trimmed)) {
    return {
      ok: false,
      error: "Invalid coin symbol (expected 1-16 alphanumeric characters, optional -PERP suffix).",
    };
  }
  const stripped = trimmed.replace(/-perp$/i, "");
  return {
    ok: true,
    value: {
      raw: trimmed,
      stripped,
      lookupKey: stripped.toLowerCase(),
    },
  };
}

export function parseOptionalInteger(
  raw: string | undefined,
  defaultVal: number,
  min: number,
  max: number,
): ValidationResult<number> {
  if (raw === undefined || raw.trim().length === 0) {
    return { ok: true, value: defaultVal };
  }
  if (raw.length > 16) {
    return { ok: false, error: `Expected an integer between ${min} and ${max}.` };
  }
  const trimmed = raw.trim();
  if (!/^\d+$/.test(trimmed)) {
    return { ok: false, error: `Expected an integer between ${min} and ${max}.` };
  }
  const num = Number(trimmed);
  if (!Number.isInteger(num) || num < min || num > max) {
    return { ok: false, error: `Expected an integer between ${min} and ${max}.` };
  }
  return { ok: true, value: num };
}

export function clampLimit(raw: string | undefined, defaultVal = 50): number {
  if (!raw) return defaultVal;
  const parsed = Number.parseInt(raw, 10);
  if (!Number.isFinite(parsed) || Number.isNaN(parsed)) return defaultVal;
  return Math.min(100, Math.max(1, parsed));
}
