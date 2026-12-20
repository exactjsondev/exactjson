export type AppEnvironment = "testnet" | "mainnet";

export type CacheStatus = "HIT" | "MISS" | "PARTIAL" | "NONE";

export type RequestOutcome =
  | "CHALLENGED_402"
  | "VERIFY_FAILED"
  | "SETTLED"
  | "UNSETTLED_ERROR";

export type RequestTransport = "http" | "mcp";

export type RiskTier = "LOW" | "MODERATE" | "ELEVATED" | "CRITICAL";

export type FundingRegime = "POSITIVE" | "NEGATIVE" | "NEUTRAL";

export interface Env {
  APP_ENV: AppEnvironment | string;
  X402_NETWORK: string;
  X402_PAY_TO: string;
  X402_OWNERSHIP_PROOFS?: string;
  PUBLIC_BASE_URL?: string;
  CDP_API_KEY_ID?: string;
  CDP_API_KEY_SECRET?: string;
  OPERATOR_LEGAL_NAME?: string;
  OPERATOR_TRADE_NAME?: string;
  OPERATOR_ADDRESS?: string;
  OPERATOR_KVK?: string;
  OPERATOR_VAT_ID?: string;
  OPERATOR_CONTACT_CHANNEL?: string;
  DB: D1Database;
}

export interface AppVariables {
  cache_status?: CacheStatus;
  upstream_source?: string;
  upstream_error?: string;
  query_target?: string;
  matched_endpoint?: import("./config/catalog").EndpointCatalogEntry;
  payment_verified?: boolean;
}

export type AppBindings = {
  Bindings: Env;
  Variables: AppVariables;
};

export interface HyperliquidAssetCtx {
  funding: number | null;
  openInterest: number | null;
  prevDayPx: number | null;
  dayNtlVlm: number | null;
  premium: number | null;
  oraclePx: number | null;
  markPx: number | null;
  midPx: number | null;
  impactBidPx?: number | null;
  impactAskPx?: number | null;
}

export interface HyperliquidAssetEntry {
  canonicalName: string;
  maxLeverage: number | null;
  szDecimals: number | null;
  ctx: HyperliquidAssetCtx;
}

export interface HyperliquidBookLevel {
  px: number;
  sz: number;
  n: number;
}

export interface HyperliquidL2Book {
  coin: string;
  time: number | null;
  bids: HyperliquidBookLevel[];
  asks: HyperliquidBookLevel[];
}

export interface PerpsSnapshotResponse {
  coin: string;
  market: {
    mark_price: number | null;
    oracle_price: number | null;
    mid_price: number | null;
    mark_oracle_basis_bps: number | null;
    prev_day_price: number | null;
    price_change_24h_pct: number | null;
    volume_24h_usd: number | null;
    open_interest_base: number | null;
    open_interest_usd: number | null;
    volume_to_oi_ratio: number | null;
    max_leverage: number | null;
    impact_bid_px: number | null;
    impact_ask_px: number | null;
  };
  funding: {
    hourly_rate: number | null;
    annualized_pct: number | null;
    premium: number | null;
    regime: FundingRegime;
  };
  orderbook: {
    best_bid: number | null;
    best_ask: number | null;
    spread_bps: number | null;
    bid_depth_5_usd: number | null;
    ask_depth_5_usd: number | null;
    imbalance_5: number | null;
    slippage_10k_buy_bps: number | null;
    slippage_10k_sell_bps: number | null;
    visible_depth_20_bid_usd: number | null;
    visible_depth_20_ask_usd: number | null;
    visible_book_span_bid_bps: number | null;
    visible_book_span_ask_bps: number | null;
    depth_10bps_bid_usd: number | null;
    depth_10bps_ask_usd: number | null;
    depth_10bps_capped_by_l2: boolean;
    levels_sampled: number;
  };
  metadata: {
    fetched_at: string;
    sources: string[];
    attributions: string[];
    disclaimer: string;
  };
}

export interface ScreenerMarketItem {
  coin: string;
  mark_price: number | null;
  oracle_price: number | null;
  mark_oracle_basis_bps: number | null;
  funding_hourly_rate: number | null;
  funding_annualized_pct: number | null;
  funding_regime: FundingRegime;
  open_interest_usd: number | null;
  volume_24h_usd: number | null;
  volume_to_oi_ratio: number | null;
  price_change_24h_pct: number | null;
  max_leverage: number | null;
}

export interface PerpsScreenerResponse {
  venue: "hyperliquid";
  filters: {
    min_oi_usd: number;
    limit: number;
  };
  market_summary: {
    total_markets: number;
    qualifying_markets: number;
    total_open_interest_usd: number;
    total_volume_24h_usd: number;
    median_funding_annualized_pct: number | null;
    oi_weighted_funding_annualized_pct: number | null;
    top3_oi_share_pct: number | null;
    positive_funding_count: number;
    negative_funding_count: number;
    neutral_funding_count: number;
  };
  highest_funding: ScreenerMarketItem[];
  lowest_funding: ScreenerMarketItem[];
  widest_basis: ScreenerMarketItem[];
  highest_turnover: ScreenerMarketItem[];
  top_gainers_24h: ScreenerMarketItem[];
  top_losers_24h: ScreenerMarketItem[];
  metadata: {
    fetched_at: string;
    sources: string[];
    attributions: string[];
    disclaimer: string;
  };
}

// --- US Macro Liquidity & Treasury Pulse (/v1/macro/liquidity) ---

export type FundingStressRegime = "TIGHT" | "NORMAL" | "LOOSE";
export type LiquidityImpulseRegime = "EXPANDING" | "CONTRACTING" | "NEUTRAL";

export interface TreasuryDebtObservation {
  recordDate: string;
  totalPublicDebtUsd: number;
  debtHeldPublicUsd: number | null;
  intragovHoldingsUsd: number | null;
}

export interface TreasuryTgaObservation {
  recordDate: string;
  closingBalanceUsd: number;
}

export interface NyFedRateObservation {
  effectiveDate: string;
  percentRate: number;
  volumeInBillions: number | null;
  targetRateFrom: number | null;
  targetRateTo: number | null;
}

export interface NyFedRrpObservation {
  operationDate: string;
  acceptedUsd: number;
  awardRatePct: number | null;
  counterpartiesAccepted: number | null;
}

export interface MacroLiquidityResponse {
  lookback_obs: number;
  us_debt: {
    record_date: string;
    total_public_debt_usd: number;
    debt_held_public_usd: number | null;
    intragov_holdings_usd: number | null;
    daily_change_usd: number | null;
    period_change_usd: number | null;
  } | null;
  tga: {
    record_date: string;
    closing_balance_usd: number;
    daily_change_usd: number | null;
    period_change_usd: number | null;
  } | null;
  on_rrp: {
    operation_date: string;
    accepted_usd: number;
    award_rate_pct: number | null;
    counterparties_accepted: number | null;
    daily_change_usd: number | null;
    period_change_usd: number | null;
  } | null;
  rates: {
    effr_date: string | null;
    effr_pct: number | null;
    fomc_target_low_pct: number | null;
    fomc_target_high_pct: number | null;
    sofr_date: string | null;
    sofr_pct: number | null;
    sofr_volume_billions: number | null;
    sofr_effr_spread_bps: number | null;
    funding_stress_regime: FundingStressRegime | null;
  };
  liquidity_impulse: {
    lookback_obs: number;
    tga_liquidity_effect_usd: number | null;
    rrp_liquidity_effect_usd: number | null;
    combined_net_impulse_usd: number | null;
    regime: LiquidityImpulseRegime | null;
  };
  metadata: {
    fetched_at: string;
    sources: string[];
    missing_sources: string[];
    attributions: string[];
    disclaimer: string;
  };
}

// --- Execution Orderbook Slippage Check (/v1/execution/quote-check) ---

export type QuoteCheckPerpSide = "buy" | "sell" | "both";
export type LiquidityGrade = "DEEP" | "ADEQUATE" | "THIN" | "ILLIQUID";

export interface PerpQuoteTierResult {
  size_usd: number;
  executable: boolean;
  fill_pct: number;
  effective_price: number | null;
  worst_fill_price: number | null;
  vwap_slippage_bps: number | null;
  price_impact_bps: number | null;
}

export interface PerpQuoteSideSummary {
  side: "buy" | "sell";
  executable_all_tiers: boolean;
  visible_depth_usd: number;
  max_size_under_100bps_usd: number;
  capped_by_visible_book: boolean;
  tiers: PerpQuoteTierResult[];
}

export interface ExecutionQuoteCheckPerpsResponse {
  mode: "perps";
  venue: "hyperliquid";
  coin: string;
  side: QuoteCheckPerpSide;
  market: {
    mid_price: number | null;
    mark_price: number | null;
    oracle_price: number | null;
    best_bid: number | null;
    best_ask: number | null;
    spread_bps: number | null;
    open_interest_usd: number | null;
    volume_24h_usd: number | null;
    levels_sampled: {
      bids: number;
      asks: number;
    };
  };
  summary: {
    executable: boolean;
    liquidity_grade: LiquidityGrade;
    max_size_under_100bps_usd: number;
    capped_by_visible_book: boolean;
    flags: string[];
  };
  buy: PerpQuoteSideSummary | null;
  sell: PerpQuoteSideSummary | null;
  metadata: {
    fetched_at: string;
    sources: string[];
    attributions: string[];
    disclaimer: string;
  };
}

export type ExecutionQuoteCheckResponse = ExecutionQuoteCheckPerpsResponse;
