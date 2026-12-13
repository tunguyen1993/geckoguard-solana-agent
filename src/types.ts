export interface Citation {
  id: string;
  provider: "coingecko_core" | "coingecko_onchain" | "solana_rpc" | "jupiter_v1";
  endpoint: string;
  http_status: number;
  fetched_at_utc: string;
  fields: string[];
}

export type Verdict = "PASS" | "CAUTION" | "BLOCK";
export type TradeDecision = "ALLOW" | "WARN" | "BLOCK";

export interface RiskCheck {
  code: string;
  label: string;
  status: "ok" | "warn" | "bad" | "unavailable";
  measured_value: string;
  threshold: string;
  detail: string;
  citation_id: string;
}

export interface PoolSummary {
  pool_address: string;
  name: string;
  dex: string;
  reserve_usd: number;
  volume_24h_usd: number;
  price_usd: number;
  price_change_24h_pct: number | null;
  buys_24h: number;
  sells_24h: number;
  pool_created_at: string | null;
}

export interface OnchainMintState {
  mint: string;
  program: "spl-token" | "token-2022" | "unknown";
  is_valid_mint_account: boolean | null;
  decimals: number | null;
  supply_raw: string | null;
  supply_ui: number | null;
  mint_authority: string | null;
  freeze_authority: string | null;
  mint_authority_revoked: boolean | null;
  freeze_authority_revoked: boolean | null;
  token2022_risky_extensions: string[];
  top1_holder_pct: number | null;
  top10_holder_pct: number | null;
  rpc_slot: number | null;
}

export interface OhlcvStats {
  pool_address: string;
  candles: number;
  open_24h: number | null;
  high_24h: number | null;
  low_24h: number | null;
  close_now: number | null;
  realized_vol_24h_pct: number | null;
  range_pct: number | null;
  series: Array<{ ts: number; close: number; volume: number }>;
}

export interface DueDiligenceReport {
  schema: "geckoguard/due-diligence/v1";
  generated_at_utc: string;
  audit_hash: string;
  mint: string;
  symbol: string;
  name: string;
  coingecko_coin_id: string | null;
  verdict: Verdict;
  safety_score: number;
  market: {
    price_usd: number | null;
    fdv_usd: number | null;
    market_cap_usd: number | null;
    volume_24h_usd: number | null;
    total_reserve_usd: number | null;
    price_change_24h_pct: number | null;
    gt_score: number | null;
    sol_reference_usd: number | null;
  };
  onchain: OnchainMintState;
  ohlcv_24h: OhlcvStats | null;
  top_pools: PoolSummary[];
  checks: RiskCheck[];
  memo_lines: string[];
  citations: Citation[];
}

export interface TradeGuardRequest {
  input_mint?: string;
  output_mint: string;
  amount_sol: number;
  max_deviation_bps?: number;
  max_impact_bps?: number;
  min_liquidity_usd?: number;
  slippage_bps?: number;
}

export interface TradeGuardReport {
  schema: "geckoguard/trade-guard/v1";
  generated_at_utc: string;
  audit_hash: string;
  decision: TradeDecision;
  input_symbol: string;
  output_symbol: string;
  output_mint: string;
  amount_sol: number;
  trade_size_usd: number;
  coingecko_ref_price_usd: number | null;
  jupiter_effective_price_usd: number | null;
  expected_out_tokens: number | null;
  deviation_bps: number | null;
  jupiter_price_impact_bps: number | null;
  hidden_spread_usd: number | null;
  top_pool_reserve_usd: number | null;
  trade_to_liquidity_pct: number | null;
  route_dexes: string[];
  mint_authority_revoked: boolean | null;
  freeze_authority_revoked: boolean | null;
  policy: {
    max_deviation_bps: number;
    max_impact_bps: number;
    min_liquidity_usd: number;
  };
  reasons: string[];
  checks: RiskCheck[];
  citations: Citation[];
}

export interface ScoutedPoolItem {
  pool_address: string;
  token_mint: string;
  name: string;
  symbol: string;
  dex: string;
  price_usd: number;
  reserve_usd: number;
  volume_24h_usd: number;
  price_change_24h_pct: number | null;
  buys_24h: number;
  sells_24h: number;
  pool_created_at: string | null;
  mint_authority_revoked: boolean | null;
  freeze_authority_revoked: boolean | null;
  status: "passed" | "dropped";
  reasons: string[];
}

export interface PoolScoutReport {
  schema: "geckoguard/pool-scout/v1";
  generated_at_utc: string;
  mode: "trending" | "new" | "both";
  rules: {
    min_liquidity_usd: number;
    min_volume_24h_usd: number;
    require_revoked_authorities: boolean;
  };
  screened_count: number;
  passed_count: number;
  dropped_count: number;
  passed: ScoutedPoolItem[];
  dropped: ScoutedPoolItem[];
  brief_lines: string[];
  citations: Citation[];
}

export interface WalletHolding {
  mint: string;
  symbol: string;
  balance_ui: number;
  price_usd: number | null;
  value_usd: number | null;
  allocation_pct: number | null;
  mint_authority_revoked: boolean | null;
  freeze_authority_revoked: boolean | null;
  risk_flags: string[];
}

export interface WalletAuditReport {
  schema: "geckoguard/wallet-audit/v1";
  generated_at_utc: string;
  wallet: string;
  sol_balance: number;
  sol_price_usd: number | null;
  sol_value_usd: number | null;
  total_priced_usd: number;
  unpriced_token_count: number;
  largest_single_position_pct: number;
  holdings: WalletHolding[];
  alerts: string[];
  citations: Citation[];
}
