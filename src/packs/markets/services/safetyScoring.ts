import { DISCLAIMER } from "../../../config/catalog";
import type {
  DexScreenerAggregated,
  RiskTier,
  RugCheckSummary,
  SolanaSafetyResponse,
  SolanaTokenStandard,
} from "../../../types";

const SPL_TOKEN_PROGRAM_ID = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM_ID = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";
const TOKEN_2022_EXTENSION_RE =
  /\b(?:transfer[\s_-]?hooks?|permanent[\s_-]?delegates?|transfer[\s_-]?fees?|non[-\s_]?transferable|default[\s_-]?account[\s_-]?state)\b/i;

function classifyTokenStandard(tokenProgram: string | null): SolanaTokenStandard {
  if (tokenProgram === SPL_TOKEN_PROGRAM_ID) return "SPL_TOKEN";
  if (tokenProgram === TOKEN_2022_PROGRAM_ID) return "TOKEN_2022";
  return "UNKNOWN";
}

export function classifyRiskTier(score: number): RiskTier {
  if (score <= 24) return "LOW";
  if (score <= 49) return "MODERATE";
  if (score <= 74) return "ELEVATED";
  return "CRITICAL";
}

function safePositiveRatio(numerator: number, denominator: number): number | null {
  if (
    !Number.isFinite(numerator) ||
    !Number.isFinite(denominator) ||
    denominator <= 0 ||
    numerator < 0
  ) {
    return null;
  }
  const ratio = numerator / denominator;
  return Number.isFinite(ratio) ? ratio : null;
}

export function computeSolanaSafety(
  mint: string,
  rugcheck: RugCheckSummary,
  dex: DexScreenerAggregated,
  fetchedAtIso: string = new Date().toISOString(),
  marketSource: "dexscreener" | "geckoterminal" | "jupiter" = "dexscreener"
): SolanaSafetyResponse {
  const flags: string[] = [];
  let score = 0;

  // 1. Base score from RugCheck (contributes up to 50 points)
  if (
    rugcheck.scoreNormalised !== null &&
    Number.isFinite(rugcheck.scoreNormalised) &&
    rugcheck.scoreNormalised >= 0
  ) {
    const clampedNorm = Math.min(100, Math.max(0, rugcheck.scoreNormalised));
    score += Math.round(clampedNorm * 0.5);
  } else if (
    rugcheck.rawScore !== null &&
    Number.isFinite(rugcheck.rawScore) &&
    rugcheck.rawScore >= 0
  ) {
    score += Math.min(50, Math.round(rugcheck.rawScore / 100));
  }

  // 2. Risk item severity counts, key authority flags & Token-2022 extensions from RugCheck
  const tokenProgram =
    typeof rugcheck.tokenProgram === "string" && rugcheck.tokenProgram.trim().length > 0
      ? rugcheck.tokenProgram.trim()
      : null;
  const tokenStandard = classifyTokenStandard(tokenProgram);
  const token2022ExtensionRisks: string[] = [];
  const seenExtensionRisks = new Set<string>();

  let dangerCount = 0;
  let warnCount = 0;
  let mintAuthorityFlagged = false;
  let freezeAuthorityFlagged = false;
  let mutableMetadataFlagged = false;
  for (const risk of rugcheck.risks) {
    const level = risk.level.toLowerCase();
    const label = `${risk.name} ${risk.description}`.toLowerCase();
    if (level === "danger" || level === "error" || level === "critical") {
      dangerCount += 1;
    } else if (level === "warn" || level === "warning") {
      warnCount += 1;
    }
    if (label.includes("mint authority")) mintAuthorityFlagged = true;
    if (label.includes("freeze authority")) freezeAuthorityFlagged = true;
    if (label.includes("mutable metadata")) mutableMetadataFlagged = true;
    const dedupKey = risk.name.toLowerCase();
    if (TOKEN_2022_EXTENSION_RE.test(label) && !seenExtensionRisks.has(dedupKey)) {
      seenExtensionRisks.add(dedupKey);
      token2022ExtensionRisks.push(risk.name);
    }
  }

  if (tokenStandard === "TOKEN_2022") {
    flags.push("TOKEN_2022_PROGRAM");
  }
  if (token2022ExtensionRisks.length > 0) {
    score += 15;
    flags.push("TOKEN_2022_RISKY_EXTENSIONS");
  }

  if (dangerCount > 0) {
    score += Math.min(40, dangerCount * 20);
    flags.push("RUGCHECK_DANGER_RISKS");
  }
  if (warnCount > 0) {
    score += Math.min(24, warnCount * 8);
    flags.push("RUGCHECK_WARN_RISKS");
  }

  // 3. Liquidity depth assessment
  const liquidity = Number.isFinite(dex.totalLiquidityUsd)
    ? Math.max(0, dex.totalLiquidityUsd)
    : 0;
  const volume24h =
    dex.volume24hUsd !== null && Number.isFinite(dex.volume24hUsd)
      ? Math.max(0, dex.volume24hUsd)
      : 0;

  if (dex.pairCount === 0) {
    score += 25;
    flags.push("NO_DEX_LIQUIDITY");
  } else if (liquidity < 1_000) {
    score += 25;
    flags.push("LOW_OR_NO_LIQUIDITY");
  } else if (liquidity < 10_000) {
    score += 15;
    flags.push("THIN_LIQUIDITY");
  } else if (liquidity < 50_000) {
    score += 5;
    flags.push("MODERATE_LIQUIDITY");
  }

  // 4. LP lock coverage (strictly preserves null; skips CLMM blue-chip penalty >= $1M liquidity)
  const lpLockedPct =
    rugcheck.lpLockedPct !== null && Number.isFinite(rugcheck.lpLockedPct)
      ? Math.min(100, Math.max(0, rugcheck.lpLockedPct))
      : null;

  if (lpLockedPct === null) {
    score += 5;
    flags.push("LP_LOCK_UNKNOWN");
  } else if (lpLockedPct < 50 && liquidity < 1_000_000) {
    score += 12;
    flags.push("LOW_LP_LOCK");
  }

  // 5. Market structural anomaly checks (division guarded)
  const volToLiq = safePositiveRatio(volume24h, liquidity);
  const volToLiqRounded = volToLiq !== null ? Math.round(volToLiq * 10_000) / 10_000 : null;
  const fdvToLiq =
    dex.fdvUsd !== null ? safePositiveRatio(dex.fdvUsd, liquidity) : null;
  const fdvToLiqRounded = fdvToLiq !== null ? Math.round(fdvToLiq * 100) / 100 : null;

  if (volToLiq !== null && volToLiq > 50) {
    score += 8;
    flags.push("EXTREME_VOL_TO_LIQ_RATIO");
  }

  if (
    dex.priceChange24hPct !== null &&
    Number.isFinite(dex.priceChange24hPct) &&
    dex.priceChange24hPct <= -70
  ) {
    score += 10;
    flags.push("SEVERE_24H_DRAWDOWN");
  }

  const finalScore = Math.min(100, Math.max(0, Math.round(score)));
  const riskTier = classifyRiskTier(finalScore);

  return {
    mint,
    symbol: dex.symbol,
    name: dex.name,
    risk_score: finalScore,
    risk_tier: riskTier,
    flags,
    security: {
      token_program: tokenProgram,
      token_standard: tokenStandard,
      token_2022_extension_risks: token2022ExtensionRisks,
      rugcheck_score: rugcheck.rawScore,
      rugcheck_score_normalized: rugcheck.scoreNormalised,
      lp_locked_pct: lpLockedPct,
      mint_authority_flagged: mintAuthorityFlagged,
      freeze_authority_flagged: freezeAuthorityFlagged,
      mutable_metadata_flagged: mutableMetadataFlagged,
      risk_count: rugcheck.risks.length,
      danger_count: dangerCount,
      warn_count: warnCount,
      risks: rugcheck.risks,
    },
    market: {
      price_usd: dex.priceUsd,
      liquidity_usd: liquidity,
      volume_24h_usd: volume24h,
      volume_to_liquidity_ratio: volToLiqRounded,
      fdv_usd: dex.fdvUsd,
      fdv_to_liquidity_ratio: fdvToLiqRounded,
      price_change_24h_pct: dex.priceChange24hPct,
      pair_count: dex.pairCount,
      primary_dex: dex.primaryDex,
      primary_pair_address: dex.primaryPairAddress,
    },
    metadata: {
      fetched_at: fetchedAtIso,
      sources: ["rugcheck", marketSource],
      disclaimer: DISCLAIMER,
    },
  };
}
