import { getAttributionsForSources } from "../../../config/attributions";
import { SECURITY_DISCLAIMER } from "../../../config/catalog/security";
import type { HfModelRawInfo } from "../providers/huggingface";

export type CommercialLicenseStatus =
  | "COMMERCIAL_SAFE"
  | "RESTRICTED_COMMERCIAL"
  | "NON_COMMERCIAL"
  | "UNKNOWN";

export type WeightsFormatVerdict =
  | "SAFE_SAFETENSORS"
  | "SAFE_GGUF"
  | "MIXED_PREFER_SAFETENSORS"
  | "UNSAFE_PICKLE_ONLY"
  | "NO_WEIGHTS_DETECTED";

const COMMERCIAL_SAFE_LICENSES = new Set([
  "mit",
  "apache-2.0",
  "bsd-2-clause",
  "bsd-3-clause",
  "bsd",
  "isc",
  "cc0-1.0",
  "cc-by-4.0",
  "cc-by-sa-4.0",
  "mpl-2.0",
  "unlicense",
  "zlib",
  "0bsd",
  "openrail",
  "creativeml-openrail-m",
  "bigscience-bloom-rail-1.0",
]);

const PICKLE_EXT_RE = /\.(?:bin|pt|pth|pkl|pickle|ckpt)$/i;
const GGUF_QUANT_RE =
  /(?:^|[-_.])((?:Q[1-8]_[01](?:_[48]_[48])?|Q[2-8]_K(?:_(?:XXS|XS|S|M|L|XL))?|IQ[1-4]_(?:XXS|XS|S|M|L|NL)|TQ[12]_[01]|BF16|F16|F32|FP16|FP32))(?:-\d+-of-\d+)?\.gguf$/i;
const MMPROJ_PREFIX_RE = /^mmproj[-_.]/i;

const DTYPE_BYTES: Readonly<Record<string, number>> = {
  F64: 8,
  I64: 8,
  U64: 8,
  F32: 4,
  I32: 4,
  U32: 4,
  F16: 2,
  BF16: 2,
  I16: 2,
  U16: 2,
  F8_E4M3: 1,
  F8_E5M2: 1,
  F8_E8M0: 1,
  I8: 1,
  U8: 1,
  BOOL: 1,
  F4: 0.5,
  I4: 0.5,
  U4: 0.5,
};

function classifyLicense(license: string | null): CommercialLicenseStatus {
  if (!license) return "UNKNOWN";
  const norm = license.trim().toLowerCase();
  if (COMMERCIAL_SAFE_LICENSES.has(norm)) {
    return "COMMERCIAL_SAFE";
  }
  if (
    norm.includes("-nc") ||
    norm.includes("non-commercial") ||
    norm.includes("noncommercial") ||
    norm.endsWith("-research") ||
    norm === "research-only"
  ) {
    return "NON_COMMERCIAL";
  }
  return "RESTRICTED_COMMERCIAL";
}

function summarizeLicenseTerms(
  license: string | null,
  commercialStatus: CommercialLicenseStatus
): string | null {
  if (!license || commercialStatus !== "RESTRICTED_COMMERCIAL") {
    return null;
  }
  const norm = license.trim().toLowerCase();
  if (norm.startsWith("llama3")) {
    return "META_LLAMA_700M_MAU_CAP";
  }
  if (norm.startsWith("gemma")) {
    return "GOOGLE_GEMMA_PROHIBITED_USE_POLICY";
  }
  if (norm.startsWith("qwen")) {
    return "QWEN_CUSTOM_COMMERCIAL_TERMS";
  }
  return null;
}

function computeNativeWeightsVramGb(
  safetensorsParameters: Record<string, number> | null
): number | null {
  if (!safetensorsParameters) return null;
  const entries = Object.entries(safetensorsParameters);
  if (entries.length === 0) return null;

  let totalBytes = 0;
  for (const [dtype, count] of entries) {
    const bytesPerParam = Object.hasOwn(DTYPE_BYTES, dtype) ? DTYPE_BYTES[dtype] : undefined;
    if (bytesPerParam === undefined) {
      return null;
    }
    totalBytes += count * bytesPerParam;
  }
  if (totalBytes <= 0) return null;
  return Math.round(((totalBytes * 1.18) / 1e9) * 100) / 100;
}

export function computeModelAudit(info: HfModelRawInfo, nowMs: number) {
  const flags: string[] = [];
  const tags = info.tags ?? [];

  const commercialStatus = classifyLicense(info.license);
  const licenseTermsSummary = summarizeLicenseTerms(info.license, commercialStatus);
  if (commercialStatus === "NON_COMMERCIAL") {
    flags.push("NON_COMMERCIAL_LICENSE");
  } else if (commercialStatus === "RESTRICTED_COMMERCIAL") {
    flags.push("CUSTOM_OR_RESTRICTED_LICENSE");
  } else if (commercialStatus === "UNKNOWN") {
    flags.push("MISSING_LICENSE");
  }

  if (info.gated !== false) {
    flags.push("GATED_MODEL");
  }

  const requiresTrustRemoteCode =
    Boolean(info.hasAutoMap) || tags.some((t) => t.toLowerCase() === "custom_code");
  if (requiresTrustRemoteCode) {
    flags.push("REQUIRES_TRUST_REMOTE_CODE_PY");
  }

  let hasSafetensors = false;
  let hasGguf = false;
  const pickleFiles: string[] = [];
  const pythonCodeFiles: string[] = [];
  const ggufQuantSet = new Set<string>();

  for (const filename of info.filenames) {
    const lower = filename.toLowerCase();
    if (lower.endsWith(".safetensors")) {
      hasSafetensors = true;
    } else if (lower.endsWith(".gguf")) {
      const base = filename.split("/").pop() ?? filename;
      if (!MMPROJ_PREFIX_RE.test(base)) {
        hasGguf = true;
        const match = GGUF_QUANT_RE.exec(base);
        if (match?.[1]) {
          ggufQuantSet.add(match[1].toUpperCase());
        }
      }
    } else if (lower.endsWith(".py")) {
      if (pythonCodeFiles.length < 10) {
        pythonCodeFiles.push(filename);
      }
    } else if (PICKLE_EXT_RE.test(lower)) {
      if (pickleFiles.length < 10) {
        pickleFiles.push(filename);
      }
    }
  }

  const ggufQuants = Array.from(ggufQuantSet).sort().slice(0, 16);
  const safetensorsDtypes = info.safetensorsParameters
    ? Object.keys(info.safetensorsParameters).sort()
    : [];

  const hasPickleWeights = pickleFiles.length > 0;
  let formatVerdict: WeightsFormatVerdict;
  if (hasSafetensors && !hasPickleWeights) {
    formatVerdict = "SAFE_SAFETENSORS";
  } else if (hasSafetensors && hasPickleWeights) {
    formatVerdict = "MIXED_PREFER_SAFETENSORS";
    flags.push("PICKLE_CODE_EXEC_RISK");
  } else if (!hasSafetensors && hasPickleWeights) {
    formatVerdict = "UNSAFE_PICKLE_ONLY";
    flags.push("PICKLE_CODE_EXEC_RISK");
  } else if (hasGguf) {
    formatVerdict = "SAFE_GGUF";
  } else {
    formatVerdict = "NO_WEIGHTS_DETECTED";
    flags.push("NO_MODEL_WEIGHTS_FOUND");
  }

  const nativeWeightsVramGb = computeNativeWeightsVramGb(info.safetensorsParameters ?? null);
  const isMoe = Boolean(info.isMoeConfig) || tags.some((t) => t.toLowerCase() === "moe");
  const ggufContextLength = info.ggufContextLength ?? null;

  const paramCount = info.parameterCount;
  const sizing =
    paramCount !== null && paramCount > 0
      ? {
          parameter_count: paramCount,
          parameters_billions: Math.round((paramCount / 1e9) * 100) / 100,
          estimated_vram_gb: {
            fp16_bf16: Math.round(((paramCount * 2 * 1.18) / 1e9) * 10) / 10,
            int8: Math.round(((paramCount * 1 * 1.18) / 1e9) * 10) / 10,
            int4: Math.round(((paramCount * 0.5 * 1.18) / 1e9) * 10) / 10,
          },
          native_weights_vram_gb: nativeWeightsVramGb,
          is_moe: isMoe,
          gguf_context_length: ggufContextLength,
        }
      : {
          parameter_count: null,
          parameters_billions: null,
          estimated_vram_gb: null,
          native_weights_vram_gb: nativeWeightsVramGb,
          is_moe: isMoe,
          gguf_context_length: ggufContextLength,
        };

  const deploymentReady =
    commercialStatus === "COMMERCIAL_SAFE" &&
    info.gated === false &&
    !hasPickleWeights &&
    !requiresTrustRemoteCode &&
    (hasSafetensors || hasGguf);

  return {
    model: info.id,
    author: info.author,
    pipeline_tag: info.pipelineTag,
    library_name: info.libraryName,
    deployment_ready: deploymentReady,
    flags,
    licensing: {
      license: info.license,
      commercial_status: commercialStatus,
      gated: info.gated,
      license_terms_summary: licenseTermsSummary,
    },
    weights_security: {
      has_safetensors: hasSafetensors,
      has_pickle_weights: hasPickleWeights,
      pickle_files: pickleFiles,
      has_gguf: hasGguf,
      format_verdict: formatVerdict,
      requires_trust_remote_code: requiresTrustRemoteCode,
      python_code_files: pythonCodeFiles,
      gguf_quants: ggufQuants,
      safetensors_dtypes: safetensorsDtypes,
    },
    sizing,
    popularity: {
      downloads_30d: info.downloads,
      likes: info.likes,
    },
    metadata: {
      fetched_at: new Date(nowMs).toISOString(),
      sources: ["huggingface_hub"],
      attributions: getAttributionsForSources(["huggingface_hub"]),
      disclaimer: SECURITY_DISCLAIMER,
    },
  };
}
