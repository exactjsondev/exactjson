import { type BoundedTtlCache, TTL_MS, isolateCache, withTwoTierCache } from "../../../lib/cache";
import { UpstreamError, fetchJsonWithTimeout } from "../../../lib/http";
import { toFiniteNumber } from "../../../lib/numbers";

export interface HfModelRawInfo {
  id: string;
  author: string | null;
  pipelineTag: string | null;
  libraryName: string | null;
  gated: boolean | string;
  license: string | null;
  downloads: number;
  likes: number;
  filenames: string[];
  tags: string[];
  hasAutoMap: boolean;
  isMoeConfig: boolean;
  parameterCount: number | null;
  safetensorsParameters: Record<string, number> | null;
  ggufContextLength: number | null;
}

function asRecord(val: unknown): Record<string, unknown> | null {
  return val !== null && typeof val === "object" && !Array.isArray(val)
    ? (val as Record<string, unknown>)
    : null;
}

function extractLicense(raw: Record<string, unknown>): string | null {
  const cardData = asRecord(raw.cardData);
  if (cardData) {
    let rawLicense: string | null = null;
    if (typeof cardData.license === "string" && cardData.license.trim()) {
      rawLicense = cardData.license.trim().toLowerCase();
    } else if (Array.isArray(cardData.license)) {
      const first = cardData.license.find(
        (l): l is string => typeof l === "string" && l.trim().length > 0
      );
      if (first) rawLicense = first.trim().toLowerCase();
    }
    if (rawLicense) {
      if (
        (rawLicense === "other" || rawLicense === "custom") &&
        typeof cardData.license_name === "string" &&
        cardData.license_name.trim().length > 0
      ) {
        return cardData.license_name.trim().toLowerCase();
      }
      return rawLicense;
    }
  }

  if (Array.isArray(raw.tags)) {
    for (const tag of raw.tags) {
      if (typeof tag === "string" && tag.toLowerCase().startsWith("license:")) {
        const val = tag.slice("license:".length).trim().toLowerCase();
        if (val) return val;
      }
    }
  }
  return null;
}

function extractSafetensorsParameters(raw: Record<string, unknown>): Record<string, number> | null {
  const st = asRecord(raw.safetensors);
  const params = asRecord(st?.parameters);
  if (!params) return null;

  const result: Record<string, number> = {};
  let positiveCount = 0;
  for (const [key, val] of Object.entries(params)) {
    const n = toFiniteNumber(val);
    if (n === null || n < 0) {
      return null;
    }
    if (n > 0) {
      const normKey = key.trim().toUpperCase();
      if (!normKey) return null;
      result[normKey] = Math.round(n);
      positiveCount += 1;
    }
  }
  return positiveCount > 0 ? result : null;
}

function extractParameterCount(raw: Record<string, unknown>): number | null {
  const st = asRecord(raw.safetensors);
  if (st) {
    const total = toFiniteNumber(st.total);
    if (total !== null && total > 0) {
      return Math.round(total);
    }

    const params = asRecord(st.parameters);
    if (params) {
      let sum = 0;
      for (const val of Object.values(params)) {
        const n = toFiniteNumber(val);
        if (n !== null && n > 0) sum += n;
      }
      if (sum > 0) return Math.round(sum);
    }
  }

  const gguf = asRecord(raw.gguf);
  if (gguf) {
    const ggufTotal = toFiniteNumber(gguf.total);
    if (ggufTotal !== null && ggufTotal > 0) {
      return Math.round(ggufTotal);
    }
  }
  return null;
}

function extractConfigSignals(raw: Record<string, unknown>): {
  hasAutoMap: boolean;
  isMoeConfig: boolean;
} {
  const config = asRecord(raw.config);
  if (!config) {
    return { hasAutoMap: false, isMoeConfig: false };
  }

  const autoMap = asRecord(config.auto_map);
  const hasAutoMap = autoMap !== null && Object.keys(autoMap).length > 0;

  const ffnConfig = asRecord(config.ffn_config);
  const expertCounts = [
    toFiniteNumber(config.num_experts_per_tok),
    toFiniteNumber(config.num_local_experts),
    toFiniteNumber(config.n_routed_experts),
    toFiniteNumber(config.num_experts),
    toFiniteNumber(ffnConfig?.moe_num_experts),
  ];
  const isMoeConfig = expertCounts.some((n) => n !== null && n > 1);

  return { hasAutoMap, isMoeConfig };
}

function extractGgufContextLength(raw: Record<string, unknown>): number | null {
  const gguf = asRecord(raw.gguf);
  const ctx = toFiniteNumber(gguf?.context_length);
  return ctx !== null && ctx > 0 ? Math.round(ctx) : null;
}

function extractTags(raw: Record<string, unknown>): string[] {
  if (!Array.isArray(raw.tags)) return [];
  const tags: string[] = [];
  for (const tag of raw.tags) {
    if (typeof tag === "string") {
      const trimmed = tag.trim();
      if (trimmed) tags.push(trimmed);
    }
  }
  return tags;
}

export async function fetchHfModelMetadata(
  modelId: string,
  cache: BoundedTtlCache = isolateCache,
  fetchImpl: typeof fetch = fetch,
  waitUntil?: (promise: Promise<unknown>) => void
): Promise<{ status: "not_found"; cacheHit: boolean } | { status: "ok"; data: HfModelRawInfo; cacheHit: boolean }> {
  const encodedPath = modelId
    .split("/")
    .map((segment) => encodeURIComponent(segment))
    .join("/");

  const { value, cacheHit } = await withTwoTierCache<
    { status: "not_found" } | { status: "ok"; data: HfModelRawInfo }
  >({
    key: `hf:model:v2:${modelId.toLowerCase()}`,
    ttlMs: TTL_MS.AI_MODEL_AUDIT,
    cache,
    waitUntil,
    shouldCache: (v) => v.status === "ok",
    fetcher: async () => {
      let res: { status: "ok"; data: Record<string, unknown> } | { status: "not_found" };
      try {
        res = await fetchJsonWithTimeout<Record<string, unknown>>(
          `https://huggingface.co/api/models/${encodedPath}`,
          {
            provider: "HF_HUB",
            allow404: true,
            fetchImpl,
          }
        );
      } catch (err) {
        // Hugging Face Hub returns 401 for non-existent or private repos when unauthenticated
        if (err instanceof UpstreamError && err.httpStatus === 401) {
          return { status: "not_found" };
        }
        throw err;
      }

      if (res.status === "not_found") {
        return { status: "not_found" };
      }

      const raw = res.data;
      if (!raw || typeof raw.id !== "string") {
        throw new UpstreamError("HF_HUB", "HF_HUB_BAD_SCHEMA", "Invalid Hugging Face model response");
      }

      const siblings = Array.isArray(raw.siblings)
        ? (raw.siblings as Array<{ rfilename?: unknown }>)
        : [];
      const filenames: string[] = [];
      for (const sib of siblings) {
        if (typeof sib?.rfilename === "string" && sib.rfilename.trim()) {
          filenames.push(sib.rfilename.trim());
        }
      }

      const gatedRaw = raw.gated;
      const gated =
        gatedRaw === true || (typeof gatedRaw === "string" && gatedRaw.trim().length > 0)
          ? gatedRaw
          : false;

      const defaultAuthor = raw.id.includes("/") ? raw.id.split("/")[0]! : null;
      const { hasAutoMap, isMoeConfig } = extractConfigSignals(raw);

      return {
        status: "ok",
        data: {
          id: raw.id,
          author: typeof raw.author === "string" ? raw.author : defaultAuthor,
          pipelineTag: typeof raw.pipeline_tag === "string" ? raw.pipeline_tag : null,
          libraryName: typeof raw.library_name === "string" ? raw.library_name : null,
          gated,
          license: extractLicense(raw),
          downloads: Math.max(0, Math.round(toFiniteNumber(raw.downloads) ?? 0)),
          likes: Math.max(0, Math.round(toFiniteNumber(raw.likes) ?? 0)),
          filenames,
          tags: extractTags(raw),
          hasAutoMap,
          isMoeConfig,
          parameterCount: extractParameterCount(raw),
          safetensorsParameters: extractSafetensorsParameters(raw),
          ggufContextLength: extractGgufContextLength(raw),
        },
      };
    },
  });

  if (value.status === "not_found") {
    return { status: "not_found", cacheHit };
  }
  return { status: "ok", data: value.data, cacheHit };
}
