import crypto from "node:crypto";
import {
  getMultiTokenPrices,
  getPoolOhlcv24h,
  getSolSimplePrice,
  getSolanaPoolsFeed,
  getSolanaTokenInfo,
  getSolanaTokenOverview,
} from "../clients/coingecko.js";
import {
  USDC_SOL_MINT,
  WSOL_MINT,
  getJupiterSwapQuote,
  getWalletSplPortfolio,
  inspectMintOnchain,
  inspectMultipleMintsOnchain,
  isValidSolanaPubkey,
} from "../clients/solana.js";
import type {
  Citation,
  DueDiligenceReport,
  PoolScoutReport,
  RiskCheck,
  ScoutedPoolItem,
  TradeDecision,
  TradeGuardReport,
  TradeGuardRequest,
  Verdict,
  WalletAuditReport,
  WalletHolding,
} from "../types.js";

export function fmtUsd(v: number | null | undefined): string {
  if (v === null || v === undefined || !Number.isFinite(v)) return "n/a";
  if (v === 0) return "$0.00";
  const sign = v < 0 ? "-" : "";
  const abs = Math.abs(v);
  if (abs >= 1_000_000_000) return `${sign}$${(abs / 1_000_000_000).toFixed(2)}B`;
  if (abs >= 1_000_000) return `${sign}$${(abs / 1_000_000).toFixed(2)}M`;
  if (abs >= 1_000) return `${sign}$${(abs / 1_000).toFixed(2)}K`;
  if (abs >= 1) return `${sign}$${abs.toFixed(4)}`;
  if (abs >= 0.0001) return `${sign}$${abs.toFixed(6)}`;
  return `${sign}$${abs.toExponential(3)}`;
}

export function sha256Short(payload: unknown): string {
  return crypto.createHash("sha256").update(JSON.stringify(payload)).digest("hex").slice(0, 16);
}

/** Pure deterministic risk scoring from verified checks (fail-closed on unverified authorities). */
export function computeSafetyScore(checks: RiskCheck[]): { score: number; verdict: Verdict } {
  let score = 100;
  let hardBlock = false;
  let requireCaution = false;

  for (const c of checks) {
    if (c.status === "bad") {
      if (
        c.code === "MINT_AUTHORITY" ||
        c.code === "FREEZE_AUTHORITY" ||
        c.code === "MINT_ACCOUNT_TYPE" ||
        c.code === "TOKEN2022_EXTENSIONS"
      ) {
        score -= 28;
        hardBlock = true;
      } else if (c.code === "LIQUIDITY_DEPTH") {
        score -= 25;
        hardBlock = true;
      } else if (c.code === "TOP10_CONCENTRATION") {
        score -= 18;
      } else {
        score -= 15;
      }
    } else if (c.status === "warn") {
      score -= 8;
    } else if (c.status === "unavailable") {
      if (c.code === "MINT_AUTHORITY" || c.code === "FREEZE_AUTHORITY") {
        score -= 12;
        requireCaution = true;
      }
    }
  }

  score = Math.max(0, Math.min(100, score));
  let verdict: Verdict = "PASS";
  if (hardBlock || score < 55) verdict = "BLOCK";
  else if (requireCaution || score < 80) verdict = "CAUTION";
  return { score, verdict };
}

/** Pure deterministic Trade-Price Guard decision comparing Jupiter quote vs CoinGecko live price. */
export function computeTradeGuardDecision(input: {
  deviationBps: number | null;
  impactBps: number | null;
  reserveUsd: number | null;
  tradeSizeUsd: number;
  mintRevoked: boolean | null;
  freezeRevoked: boolean | null;
  isValidMint?: boolean | null;
  riskyExtensions?: string[];
  zeroExecutableOutput?: boolean;
  maxDeviationBps: number;
  maxImpactBps: number;
  minLiquidityUsd: number;
}): { decision: TradeDecision; reasons: string[] } {
  const reasons: string[] = [];
  let block = false;
  let warn = false;

  if (input.zeroExecutableOutput) {
    block = true;
    reasons.push("Jupiter quote returned zero or invalid executable output amount");
  }
  if (input.isValidMint === false) {
    block = true;
    reasons.push("Target address is not a verified Solana SPL/Token-2022 mint account");
  }
  if (input.mintRevoked === false) {
    block = true;
    reasons.push("Mint authority is still active on Solana (infinite supply dilution risk)");
  } else if (input.mintRevoked === null) {
    warn = true;
    reasons.push("SPL mint authority could not be confirmed from Solana RPC");
  }
  if (input.freezeRevoked === false) {
    block = true;
    reasons.push("Freeze authority is still active on Solana (honeypot wallet-freeze risk)");
  } else if (input.freezeRevoked === null) {
    warn = true;
    reasons.push("SPL freeze authority could not be confirmed from Solana RPC");
  }
  if (input.riskyExtensions && input.riskyExtensions.length > 0) {
    block = true;
    reasons.push(`Token-2022 high-risk extension(s) detected: ${input.riskyExtensions.join(", ")}`);
  }
  if (input.reserveUsd === null) {
    warn = true;
    reasons.push("Primary Solana DEX pool reserve unavailable from CoinGecko");
  } else if (input.reserveUsd <= 0 || input.reserveUsd < input.minLiquidityUsd) {
    block = true;
    reasons.push(`Top pool liquidity ${fmtUsd(input.reserveUsd)} is below policy minimum ${fmtUsd(input.minLiquidityUsd)}`);
  }
  if (input.deviationBps !== null) {
    const absDev = Math.abs(input.deviationBps);
    if (absDev > input.maxDeviationBps) {
      block = true;
      reasons.push(`Jupiter execution price deviates ${input.deviationBps.toFixed(1)} bps from CoinGecko reference (policy max ${input.maxDeviationBps} bps)`);
    } else if (absDev > input.maxDeviationBps * 0.6) {
      warn = true;
      reasons.push(`Moderate price spread ${input.deviationBps.toFixed(1)} bps vs CoinGecko reference`);
    }
  } else {
    warn = true;
    reasons.push("Exact Jupiter-vs-CoinGecko spread unavailable (missing CoinGecko price or verified token decimals)");
  }

  if (input.impactBps !== null) {
    if (input.impactBps > input.maxImpactBps) {
      block = true;
      reasons.push(`Jupiter price impact ${input.impactBps.toFixed(1)} bps exceeds policy max ${input.maxImpactBps} bps`);
    } else if (input.impactBps > input.maxImpactBps * 0.6) {
      warn = true;
      reasons.push(`Elevated Jupiter price impact (${input.impactBps.toFixed(1)} bps)`);
    }
  } else {
    warn = true;
    reasons.push("Jupiter quote omitted priceImpactPct; impact unverified");
  }

  if (input.reserveUsd && input.reserveUsd > 0) {
    const ratioPct = (input.tradeSizeUsd / input.reserveUsd) * 100;
    if (ratioPct > 5.0) {
      block = true;
      reasons.push(`Trade size consumes ${ratioPct.toFixed(2)}% of top pool liquidity (>5% sandwich/slippage zone)`);
    } else if (ratioPct > 1.5) {
      warn = true;
      reasons.push(`Trade size is ${ratioPct.toFixed(2)}% of top pool liquidity`);
    }
  }

  if (reasons.length === 0) {
    reasons.push("Quote aligns with CoinGecko reference price, pool depth clears policy, and SPL mint/freeze authorities are revoked");
  }
  return { decision: block ? "BLOCK" : warn ? "WARN" : "ALLOW", reasons };
}

export async function runDueDiligence(mintRaw: string): Promise<DueDiligenceReport> {
  const mint = mintRaw.trim();
  if (!isValidSolanaPubkey(mint)) {
    throw new Error(`Invalid Solana SPL mint address: ${mint}`);
  }

  const citations: Citation[] = [];
  const [overviewRes, infoRes, solRef, onchainRes] = await Promise.all([
    getSolanaTokenOverview(mint, "CG-1"),
    getSolanaTokenInfo(mint, "CG-2"),
    getSolSimplePrice("CG-SOL"),
    inspectMintOnchain(mint, "SOL"),
  ]);

  citations.push(overviewRes.citation);
  if (infoRes) citations.push(infoRes.citation);
  citations.push(solRef.citation);
  citations.push(...onchainRes.citations);

  const ov = overviewRes.data;
  const topPool = ov.top_pools[0] || null;

  let ohlcv = null;
  if (topPool?.pool_address) {
    const oh = await getPoolOhlcv24h(topPool.pool_address, mint, "CG-3");
    if (oh) {
      ohlcv = oh.data;
      citations.push(oh.citation);
    }
  }

  const checks: RiskCheck[] = [];
  const on = onchainRes.state;
  const solCid = onchainRes.citations[0]?.id || "UNAVAILABLE";
  const solLargestCid = onchainRes.citations[1]?.id || solCid;

  if (on.is_valid_mint_account === false) {
    checks.push({
      code: "MINT_ACCOUNT_TYPE",
      label: "Solana SPL mint verification",
      status: "bad",
      measured_value: `Not a token mint (${on.program})`,
      threshold: "Parsed SPL or Token-2022 mint",
      detail: "Address is not an initialized SPL/Token-2022 mint account on Solana.",
      citation_id: solCid,
    });
  }

  if (on.token2022_risky_extensions.length > 0) {
    checks.push({
      code: "TOKEN2022_EXTENSIONS",
      label: "Token-2022 risky extensions",
      status: "bad",
      measured_value: on.token2022_risky_extensions.join(", "),
      threshold: "No permanentDelegate / transferHook / transferFee / defaultAccountState / pausableConfig",
      detail: "Token-2022 extension can pause transfers, freeze by default, alter transfer amounts, invoke arbitrary hooks, or seize tokens.",
      citation_id: solCid,
    });
  }

  // 1. Mint Authority
  if (on.mint_authority_revoked === true) {
    checks.push({
      code: "MINT_AUTHORITY",
      label: "SPL mint authority",
      status: "ok",
      measured_value: "Revoked (null)",
      threshold: "Must be null",
      detail: `Verified directly from Solana RPC slot ${on.rpc_slot ?? "latest"} (${on.program}). Supply cannot be arbitrarily inflated.`,
      citation_id: solCid,
    });
  } else if (on.mint_authority_revoked === false) {
    checks.push({
      code: "MINT_AUTHORITY",
      label: "SPL mint authority",
      status: "bad",
      measured_value: `Active (${on.mint_authority?.slice(0, 8)}...)`,
      threshold: "Must be null",
      detail: "Mint authority is still held on-chain; issuer can mint additional supply.",
      citation_id: solCid,
    });
  } else {
    checks.push({
      code: "MINT_AUTHORITY",
      label: "SPL mint authority",
      status: "unavailable",
      measured_value: "RPC unavailable",
      threshold: "Must be null",
      detail: "Solana RPC did not return parsed mint account data.",
      citation_id: solCid,
    });
  }

  // 2. Freeze Authority
  if (on.freeze_authority_revoked === true) {
    checks.push({
      code: "FREEZE_AUTHORITY",
      label: "SPL freeze authority",
      status: "ok",
      measured_value: "Revoked (null)",
      threshold: "Must be null",
      detail: "No account can freeze token transfers in holder wallets.",
      citation_id: solCid,
    });
  } else if (on.freeze_authority_revoked === false) {
    checks.push({
      code: "FREEZE_AUTHORITY",
      label: "SPL freeze authority",
      status: "bad",
      measured_value: `Active (${on.freeze_authority?.slice(0, 8)}...)`,
      threshold: "Must be null",
      detail: "Freeze authority is active; holder token accounts can be frozen.",
      citation_id: solCid,
    });
  } else {
    checks.push({
      code: "FREEZE_AUTHORITY",
      label: "SPL freeze authority",
      status: "unavailable",
      measured_value: "RPC unavailable",
      threshold: "Must be null",
      detail: "Freeze authority could not be confirmed from RPC.",
      citation_id: solCid,
    });
  }

  // 3. Liquidity Depth
  const resUsd = ov.total_reserve_usd ?? 0;
  checks.push({
    code: "LIQUIDITY_DEPTH",
    label: "Aggregated Solana DEX liquidity",
    status: resUsd >= 250_000 ? "ok" : resUsd >= 50_000 ? "warn" : "bad",
    measured_value: fmtUsd(resUsd),
    threshold: ">= $250K ok / >= $50K warn",
    detail: topPool
      ? `Lead pool on ${topPool.dex} (${topPool.name}) holds ${fmtUsd(topPool.reserve_usd)} across ${ov.top_pools.length} tracked pool(s).`
      : "No liquid Solana DEX pools indexed.",
    citation_id: "CG-1",
  });

  // 4. 24h Volume & Turnover
  const vol24 = ov.volume_24h_usd ?? 0;
  checks.push({
    code: "VOLUME_24H",
    label: "24h DEX volume",
    status: vol24 >= 50_000 ? "ok" : vol24 >= 10_000 ? "warn" : "bad",
    measured_value: fmtUsd(vol24),
    threshold: ">= $50K ok",
    detail: resUsd > 0 ? `24h turnover ratio is ${(vol24 / resUsd).toFixed(2)}x pool reserves.` : "No reserve base for turnover check.",
    citation_id: "CG-1",
  });

  // 5. Orderflow Imbalance (Top Pool 24h Buys vs Sells)
  if (topPool && (topPool.buys_24h + topPool.sells_24h) > 0) {
    const totalTx = topPool.buys_24h + topPool.sells_24h;
    const buyPct = (topPool.buys_24h / totalTx) * 100;
    const balanced = buyPct >= 25 && buyPct <= 82;
    checks.push({
      code: "ORDERFLOW_BALANCE",
      label: "24h pool buy/sell balance",
      status: balanced ? "ok" : "warn",
      measured_value: `${topPool.buys_24h} buys / ${topPool.sells_24h} sells (${buyPct.toFixed(1)}% buy)`,
      threshold: "25%–82% balanced flow",
      detail: balanced
        ? "Two-sided on-chain order flow on primary pool."
        : "Heavily skewed buy/sell flow; inspect for one-sided dump or wash activity.",
      citation_id: "CG-1",
    });
  }

  // 6. Top-10 Holder Concentration
  if (on.top10_holder_pct !== null) {
    checks.push({
      code: "TOP10_CONCENTRATION",
      label: "Top-10 holder concentration",
      status: on.top10_holder_pct <= 45 ? "ok" : on.top10_holder_pct <= 70 ? "warn" : "bad",
      measured_value: `${on.top10_holder_pct.toFixed(2)}% (Top-1: ${on.top1_holder_pct?.toFixed(2) ?? "n/a"}%)`,
      threshold: "<= 45% ok / <= 70% warn",
      detail: "Computed directly from Solana getTokenLargestAccounts divided by parsed mint total supply (includes LP/treasury vaults).",
      citation_id: solLargestCid,
    });
  }

  // 7. CoinGecko GT Security Score
  if (infoRes?.gt_score !== null && infoRes?.gt_score !== undefined) {
    checks.push({
      code: "GT_SCORE",
      label: "CoinGecko Onchain GT score",
      status: infoRes.gt_score >= 70 ? "ok" : infoRes.gt_score >= 45 ? "warn" : "bad",
      measured_value: `${infoRes.gt_score.toFixed(1)} / 100`,
      threshold: ">= 70 ok",
      detail: "Composite pool, liquidity, transaction, and metadata quality score from CoinGecko Onchain API.",
      citation_id: "CG-2",
    });
  }

  // 8. 24h Realized Volatility
  if (ohlcv?.realized_vol_24h_pct !== null && ohlcv?.realized_vol_24h_pct !== undefined) {
    checks.push({
      code: "VOLATILITY_24H",
      label: "24h realized volatility (hourly OHLCV)",
      status: ohlcv.realized_vol_24h_pct <= 12 ? "ok" : ohlcv.realized_vol_24h_pct <= 28 ? "warn" : "bad",
      measured_value: `${ohlcv.realized_vol_24h_pct.toFixed(2)}% (range ${ohlcv.range_pct?.toFixed(2) ?? "n/a"}%)`,
      threshold: "<= 12% ok / <= 28% warn",
      detail: `Computed across ${ohlcv.candles} hourly candles (${fmtUsd(ohlcv.low_24h)} low to ${fmtUsd(ohlcv.high_24h)} high).`,
      citation_id: "CG-3",
    });
  }

  const { score, verdict } = computeSafetyScore(checks);

  const memo_lines: string[] = [
    `${ov.name} (${ov.symbol}) trades at ${fmtUsd(ov.price_usd)} with ${fmtUsd(ov.total_reserve_usd)} aggregated Solana DEX reserves and ${fmtUsd(ov.volume_24h_usd)} 24h DEX volume [CG-1].`,
    `FDV stands at ${fmtUsd(ov.fdv_usd)} (market cap: ${fmtUsd(ov.market_cap_usd)}) while SOL reference sits at ${fmtUsd(solRef.sol_usd)} [CG-1, CG-SOL].`,
    `On-chain Solana RPC inspection (${on.program}, slot ${on.rpc_slot ?? "n/a"}) confirms mint authority is ${on.mint_authority_revoked === true ? "revoked" : on.mint_authority_revoked === false ? "ACTIVE" : "unverified"} and freeze authority is ${on.freeze_authority_revoked === true ? "revoked" : on.freeze_authority_revoked === false ? "ACTIVE" : "unverified"} [${solCid}].`,
  ];
  if (ohlcv?.realized_vol_24h_pct !== null && ohlcv?.realized_vol_24h_pct !== undefined) {
    memo_lines.push(
      `Primary pool (${topPool?.dex ?? "DEX"}) recorded ${ohlcv.realized_vol_24h_pct.toFixed(2)}% 24h realized volatility across ${ohlcv.candles} hourly candles (${fmtUsd(ohlcv.low_24h)} – ${fmtUsd(ohlcv.high_24h)}) [CG-3].`,
    );
  }
  memo_lines.push(`Grounded Verdict: ${verdict} (${score}/100) based strictly on ${citations.length} live API/RPC records.`);

  const generatedAt = new Date().toISOString();
  const auditHash = sha256Short({ mint, verdict, score, price: ov.price_usd, slot: on.rpc_slot, ts: generatedAt.slice(0, 16) });

  return {
    schema: "geckoguard/due-diligence/v1",
    generated_at_utc: generatedAt,
    audit_hash: auditHash,
    mint,
    symbol: ov.symbol,
    name: ov.name,
    coingecko_coin_id: infoRes?.coingecko_coin_id || ov.coingecko_coin_id,
    verdict,
    safety_score: score,
    market: {
      price_usd: ov.price_usd,
      fdv_usd: ov.fdv_usd,
      market_cap_usd: ov.market_cap_usd,
      volume_24h_usd: ov.volume_24h_usd,
      total_reserve_usd: ov.total_reserve_usd,
      price_change_24h_pct: ov.raw_price_change_24h_pct,
      gt_score: infoRes?.gt_score ?? null,
      sol_reference_usd: solRef.sol_usd,
    },
    onchain: on,
    ohlcv_24h: ohlcv,
    top_pools: ov.top_pools,
    checks,
    memo_lines,
    citations,
  };
}

export async function runTradeGuard(req: TradeGuardRequest): Promise<TradeGuardReport> {
  const inputMint = (req.input_mint || WSOL_MINT).trim();
  const outputMint = req.output_mint.trim();
  if (!isValidSolanaPubkey(inputMint) || !isValidSolanaPubkey(outputMint)) {
    throw new Error("Invalid Solana input or output mint pubkey");
  }
  if (inputMint !== WSOL_MINT) {
    throw new Error("Trade Guard currently prices SOL-denominated trades (input_mint must be WSOL)");
  }
  if (inputMint === outputMint) {
    throw new Error("Input and output mints must be different");
  }
  const amountSol = Number(req.amount_sol);
  if (!Number.isFinite(amountSol) || amountSol < 0.001 || amountSol > 10_000) {
    throw new Error("amount_sol must be a finite number between 0.001 and 10,000");
  }

  const maxDeviationBps = Number(req.max_deviation_bps ?? 150);
  const maxImpactBps = Number(req.max_impact_bps ?? 150);
  const minLiquidityUsd = Number(req.min_liquidity_usd ?? 50_000);
  const slippageBps = Number(req.slippage_bps ?? 50);
  if (!Number.isFinite(maxDeviationBps) || maxDeviationBps <= 0 || maxDeviationBps > 5_000) {
    throw new Error("max_deviation_bps must be a finite number in (0, 5000]");
  }
  if (!Number.isFinite(maxImpactBps) || maxImpactBps <= 0 || maxImpactBps > 5_000) {
    throw new Error("max_impact_bps must be a finite number in (0, 5000]");
  }
  if (!Number.isFinite(minLiquidityUsd) || minLiquidityUsd < 0) {
    throw new Error("min_liquidity_usd must be a non-negative finite number");
  }
  if (!Number.isFinite(slippageBps) || slippageBps < 1 || slippageBps > 5_000) {
    throw new Error("slippage_bps must be a finite number in [1, 5000]");
  }

  const amountLamports = Math.round(amountSol * 1e9);
  const exactSolQuoted = amountLamports / 1e9;

  const citations: Citation[] = [];
  const [solRef, outOverview, outOnchain, jupQuote] = await Promise.all([
    getSolSimplePrice("CG-SOL"),
    getSolanaTokenOverview(outputMint, "CG-1"),
    inspectMintOnchain(outputMint, "SOL", { skipLargestAccounts: true }),
    getJupiterSwapQuote(inputMint, outputMint, String(amountLamports), slippageBps, "JUP-1"),
  ]);

  citations.push(solRef.citation, outOverview.citation, ...outOnchain.citations, jupQuote.citation);
  const solCid = outOnchain.citations[0]?.id || "UNAVAILABLE";

  const rawOutAmt = Number(jupQuote.outAmount);
  const zeroExecutableOutput = !Number.isFinite(rawOutAmt) || rawOutAmt <= 0;
  // Fail-closed: only compute implied fill price when Solana RPC verified the mint & its decimals
  const verifiedDecimals = outOnchain.state.is_valid_mint_account ? outOnchain.state.decimals : null;
  const outTokens =
    !zeroExecutableOutput && verifiedDecimals !== null ? rawOutAmt / 10 ** verifiedDecimals : null;
  const tradeSizeUsd = exactSolQuoted * solRef.sol_usd;
  const jupEffectivePriceUsd = outTokens !== null && outTokens > 0 ? tradeSizeUsd / outTokens : null;
  const cgRefPrice = outOverview.data.price_usd;

  const deviationBps =
    cgRefPrice && cgRefPrice > 0 && jupEffectivePriceUsd && jupEffectivePriceUsd > 0
      ? Number((((jupEffectivePriceUsd - cgRefPrice) / cgRefPrice) * 10_000).toFixed(2))
      : null;

  const impactBps =
    jupQuote.priceImpactPct !== null
      ? Number((Math.abs(jupQuote.priceImpactPct) * 10_000).toFixed(2))
      : null;
  const hiddenSpreadUsd =
    cgRefPrice && outTokens !== null && outTokens > 0
      ? Number((tradeSizeUsd - outTokens * cgRefPrice).toFixed(4))
      : null;

  const topReserve = outOverview.data.top_pools[0]?.reserve_usd ?? outOverview.data.total_reserve_usd ?? null;
  const tradeToLiqPct = topReserve && topReserve > 0 ? Number(((tradeSizeUsd / topReserve) * 100).toFixed(4)) : null;

  const { decision, reasons } = computeTradeGuardDecision({
    deviationBps,
    impactBps,
    reserveUsd: topReserve,
    tradeSizeUsd,
    mintRevoked: outOnchain.state.mint_authority_revoked,
    freezeRevoked: outOnchain.state.freeze_authority_revoked,
    isValidMint: outOnchain.state.is_valid_mint_account,
    riskyExtensions: outOnchain.state.token2022_risky_extensions,
    zeroExecutableOutput,
    maxDeviationBps,
    maxImpactBps,
    minLiquidityUsd,
  });

  const checks: RiskCheck[] = [
    {
      code: "QUOTE_DEVIATION",
      label: "Jupiter fill vs CoinGecko ref price",
      status:
        deviationBps === null
          ? "warn"
          : Math.abs(deviationBps) <= maxDeviationBps * 0.6
            ? "ok"
            : Math.abs(deviationBps) <= maxDeviationBps
              ? "warn"
              : "bad",
      measured_value: deviationBps !== null ? `${deviationBps > 0 ? "+" : ""}${deviationBps.toFixed(1)} bps` : "n/a",
      threshold: `<= ±${maxDeviationBps} bps`,
      detail: `Jupiter implies ${fmtUsd(jupEffectivePriceUsd)} vs CoinGecko ${fmtUsd(cgRefPrice)} (spread cost ${fmtUsd(hiddenSpreadUsd)}).`,
      citation_id: "JUP-1",
    },
    {
      code: "PRICE_IMPACT",
      label: "Jupiter route price impact",
      status:
        impactBps === null
          ? "warn"
          : impactBps <= maxImpactBps * 0.6
            ? "ok"
            : impactBps <= maxImpactBps
              ? "warn"
              : "bad",
      measured_value: impactBps !== null ? `${impactBps.toFixed(1)} bps` : "unreported",
      threshold: `<= ${maxImpactBps} bps`,
      detail: `Executable route via ${jupQuote.routeDexes.join(" -> ") || "Solana AMM"} for ${exactSolQuoted} SOL (${fmtUsd(tradeSizeUsd)}).`,
      citation_id: "JUP-1",
    },
    {
      code: "POOL_DEPTH",
      label: "Top pool liquidity vs trade size",
      status:
        topReserve === null
          ? "warn"
          : topReserve < minLiquidityUsd || (tradeToLiqPct ?? 0) > 5.0
            ? "bad"
            : (tradeToLiqPct ?? 0) <= 1.5
              ? "ok"
              : "warn",
      measured_value: `${fmtUsd(topReserve)} (${tradeToLiqPct !== null ? `${tradeToLiqPct.toFixed(3)}%` : "n/a"} of pool)`,
      threshold: `>= ${fmtUsd(minLiquidityUsd)} & <= 5% size`,
      detail: "Checks whether the swap will move the primary Solana liquidity pool.",
      citation_id: "CG-1",
    },
    {
      code: "SPL_AUTHORITIES",
      label: "Mint & freeze authorities",
      status:
        outOnchain.state.is_valid_mint_account === true &&
        outOnchain.state.mint_authority_revoked === true &&
        outOnchain.state.freeze_authority_revoked === true &&
        outOnchain.state.token2022_risky_extensions.length === 0
          ? "ok"
          : outOnchain.state.is_valid_mint_account === false ||
              outOnchain.state.mint_authority_revoked === false ||
              outOnchain.state.freeze_authority_revoked === false ||
              outOnchain.state.token2022_risky_extensions.length > 0
            ? "bad"
            : "unavailable",
      measured_value: `mint=${outOnchain.state.mint_authority_revoked === true ? "revoked" : outOnchain.state.mint_authority_revoked === false ? "ACTIVE" : "unverified"} | freeze=${outOnchain.state.freeze_authority_revoked === true ? "revoked" : outOnchain.state.freeze_authority_revoked === false ? "ACTIVE" : "unverified"}`,
      threshold: "Verified mint, both revoked",
      detail: "Direct Solana RPC verification before signing any swap.",
      citation_id: solCid,
    },
  ];

  const generatedAt = new Date().toISOString();
  const auditHash = sha256Short({ outputMint, exactSolQuoted, decision, deviationBps, impactBps, ts: generatedAt.slice(0, 16) });

  return {
    schema: "geckoguard/trade-guard/v1",
    generated_at_utc: generatedAt,
    audit_hash: auditHash,
    decision,
    input_symbol: "SOL",
    output_symbol: outOverview.data.symbol,
    output_mint: outputMint,
    amount_sol: exactSolQuoted,
    trade_size_usd: Number(tradeSizeUsd.toFixed(2)),
    coingecko_ref_price_usd: cgRefPrice,
    jupiter_effective_price_usd: jupEffectivePriceUsd !== null ? Number(jupEffectivePriceUsd.toPrecision(7)) : null,
    expected_out_tokens: outTokens !== null ? Number(outTokens.toFixed(6)) : null,
    deviation_bps: deviationBps,
    jupiter_price_impact_bps: impactBps,
    hidden_spread_usd: hiddenSpreadUsd,
    top_pool_reserve_usd: topReserve,
    trade_to_liquidity_pct: tradeToLiqPct,
    route_dexes: jupQuote.routeDexes,
    mint_authority_revoked: outOnchain.state.mint_authority_revoked,
    freeze_authority_revoked: outOnchain.state.freeze_authority_revoked,
    policy: {
      max_deviation_bps: maxDeviationBps,
      max_impact_bps: maxImpactBps,
      min_liquidity_usd: minLiquidityUsd,
    },
    reasons,
    checks,
    citations,
  };
}

export async function runPoolScout(opts?: {
  mode?: "trending" | "new" | "both";
  min_liquidity_usd?: number;
  min_volume_24h_usd?: number;
  require_revoked_authorities?: boolean;
  limit?: number;
}): Promise<PoolScoutReport> {
  const mode = opts?.mode || "both";
  const minLiq = Number(opts?.min_liquidity_usd ?? 25_000);
  const minVol = Number(opts?.min_volume_24h_usd ?? 15_000);
  const reqRevoked = opts?.require_revoked_authorities ?? true;
  const rawLimit = Number(opts?.limit ?? 14);
  if (!Number.isFinite(minLiq) || minLiq < 0) throw new Error("min_liquidity_usd must be a non-negative finite number");
  if (!Number.isFinite(minVol) || minVol < 0) throw new Error("min_volume_24h_usd must be a non-negative finite number");
  if (!Number.isFinite(rawLimit) || rawLimit < 1) throw new Error("limit must be a positive finite integer");
  const limit = Math.min(24, Math.max(4, Math.floor(rawLimit)));

  const citations: Citation[] = [];
  const rawPools = [];

  if (mode === "trending" || mode === "both") {
    try {
      const tr = await getSolanaPoolsFeed("trending_pools", "CG-TREND");
      citations.push(tr.citation);
      rawPools.push(...tr.pools);
    } catch (err) {
      if (mode === "trending") throw err;
    }
  }
  if (mode === "new" || mode === "both") {
    try {
      const nw = await getSolanaPoolsFeed("new_pools", "CG-NEW");
      citations.push(nw.citation);
      rawPools.push(...nw.pools);
    } catch (err) {
      if (rawPools.length === 0) throw err;
    }
  }

  // Deduplicate by pool_address
  const dedup = new Map<string, (typeof rawPools)[number]>();
  for (const p of rawPools) {
    if (p.pool_address && !dedup.has(p.pool_address)) dedup.set(p.pool_address, p);
  }
  const candidates = [...dedup.values()].slice(0, limit);

  const passed: ScoutedPoolItem[] = [];
  const dropped: ScoutedPoolItem[] = [];

  // Batch-verify ALL liquidity/volume-passing mints in ONE single Solana RPC getMultipleAccounts call!
  const mintsToCheck = candidates
    .filter((p) => p.reserve_usd >= minLiq && p.volume_24h_usd >= minVol && p.buys_24h + p.sells_24h >= 15 && isValidSolanaPubkey(p.token_mint))
    .map((p) => p.token_mint);
  const { states: batchStates, citation: batchCit } = await inspectMultipleMintsOnchain(mintsToCheck, "SOL-BATCH");
  if (batchCit) citations.push(batchCit);

  for (const p of candidates) {
    const reasons: string[] = [];
    if (p.reserve_usd < minLiq) reasons.push(`Thin liquidity ${fmtUsd(p.reserve_usd)} < ${fmtUsd(minLiq)}`);
    if (p.volume_24h_usd < minVol) reasons.push(`Low 24h volume ${fmtUsd(p.volume_24h_usd)} < ${fmtUsd(minVol)}`);
    if (p.buys_24h + p.sells_24h < 15) reasons.push(`Sparse orderflow (${p.buys_24h + p.sells_24h} txs/24h)`);

    let mintRevoked: boolean | null = null;
    let freezeRevoked: boolean | null = null;
    let checkedAuthority = false;

    if (reasons.length === 0 && isValidSolanaPubkey(p.token_mint)) {
      const oc = batchStates.get(p.token_mint);
      if (oc) {
        mintRevoked = oc.mint_authority_revoked;
        freezeRevoked = oc.freeze_authority_revoked;
        checkedAuthority = oc.is_valid_mint_account === true;
        if (oc.token2022_risky_extensions.length > 0) {
          reasons.push(`Token-2022 risky extension: ${oc.token2022_risky_extensions.join(", ")}`);
        }
      }
      if (reqRevoked) {
        if (mintRevoked === false) reasons.push("Mint authority still ACTIVE on Solana");
        if (freezeRevoked === false) reasons.push("Freeze authority still ACTIVE on Solana");
        if (!checkedAuthority || mintRevoked === null || freezeRevoked === null) {
          reasons.push("Solana SPL mint/freeze authority could not be verified (fail-closed)");
        }
      }
    } else if (reasons.length === 0 && reqRevoked) {
      reasons.push("Invalid base token Solana mint address");
    }

    const item: ScoutedPoolItem = {
      pool_address: p.pool_address,
      token_mint: p.token_mint,
      name: p.name,
      symbol: p.symbol,
      dex: p.dex,
      price_usd: p.price_usd,
      reserve_usd: p.reserve_usd,
      volume_24h_usd: p.volume_24h_usd,
      price_change_24h_pct: p.price_change_24h_pct,
      buys_24h: p.buys_24h,
      sells_24h: p.sells_24h,
      pool_created_at: p.pool_created_at,
      mint_authority_revoked: mintRevoked,
      freeze_authority_revoked: freezeRevoked,
      status: reasons.length === 0 ? "passed" : "dropped",
      reasons:
        reasons.length === 0
          ? [
              checkedAuthority && mintRevoked === true && freezeRevoked === true
                ? "Clears liquidity, 24h volume, orderflow, and verified revoked SPL authorities"
                : "Clears liquidity, 24h volume, and orderflow (authority gate disabled or unrevoked authority permitted by caller)",
            ]
          : reasons,
    };
    if (item.status === "passed") passed.push(item);
    else dropped.push(item);
  }

  passed.sort((a, b) => b.volume_24h_usd - a.volume_24h_usd);
  const brief_lines = [
    `Screened ${candidates.length} live Solana DEX pools from CoinGecko (${mode} feed): ${passed.length} passed policy, ${dropped.length} dropped.`,
    `Policy gates: reserves >= ${fmtUsd(minLiq)}, 24h vol >= ${fmtUsd(minVol)}, >= 15 txs/24h${reqRevoked ? ", verified revoked SPL mint/freeze authorities" : ""}.`,
  ];
  if (passed[0]) {
    brief_lines.push(
      `Top passing pool: ${passed[0].name} on ${passed[0].dex} — ${fmtUsd(passed[0].reserve_usd)} reserves, ${fmtUsd(passed[0].volume_24h_usd)} 24h volume, ${passed[0].buys_24h}B/${passed[0].sells_24h}S.`,
    );
  }

  return {
    schema: "geckoguard/pool-scout/v1",
    generated_at_utc: new Date().toISOString(),
    mode,
    rules: {
      min_liquidity_usd: minLiq,
      min_volume_24h_usd: minVol,
      require_revoked_authorities: reqRevoked,
    },
    screened_count: candidates.length,
    passed_count: passed.length,
    dropped_count: dropped.length,
    passed,
    dropped,
    brief_lines,
    citations,
  };
}

const KNOWN_SYMBOLS: Record<string, string> = {
  [WSOL_MINT]: "SOL",
  [USDC_SOL_MINT]: "USDC",
  Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB: "USDT",
  JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN: "JUP",
  DezXAZ8z7PnrnRJjz3wXBoRgixCa6xjnB7YaB1pPB263: "BONK",
  EKpQGSJtjMFqKZ9KQanSqYXRcF8fBopzLHYxdM65zcjm: "WIF",
  "4k3Dyjzvzp8eMZWUXbBCjEvwSkkk59S5iCNLY3QrkX6R": "RAY",
  orcaEKTdK7LKz57vaAYr9QeNsVEPfiu6QeMU1kektZE: "ORCA",
};

export async function runWalletAudit(walletRaw: string): Promise<WalletAuditReport> {
  const wallet = walletRaw.trim();
  if (!isValidSolanaPubkey(wallet)) {
    throw new Error(`Invalid Solana wallet address: ${wallet}`);
  }

  const citations: Citation[] = [];
  const [solRef, port] = await Promise.all([
    getSolSimplePrice("CG-SOL"),
    getWalletSplPortfolio(wallet),
  ]);
  citations.push(solRef.citation, ...port.citations);

  const mints = port.tokens.map((t) => t.mint);
  const { prices, citation: multiCit } = await getMultiTokenPrices(mints, "CG-MULTI");
  if (multiCit) citations.push(multiCit);

  const solVal = Number((port.sol_balance * solRef.sol_usd).toFixed(2));
  const rawHoldings: WalletHolding[] = [];
  let unpricedCount = 0;

  if (port.sol_balance > 0) {
    rawHoldings.push({
      mint: WSOL_MINT,
      symbol: "SOL",
      balance_ui: Number(port.sol_balance.toFixed(6)),
      price_usd: solRef.sol_usd,
      value_usd: solVal,
      allocation_pct: null,
      mint_authority_revoked: true,
      freeze_authority_revoked: true,
      risk_flags: [],
    });
  }

  for (const t of port.tokens) {
    const px = prices[t.mint] ?? null;
    const val = px !== null ? Number((t.balance_ui * px).toFixed(4)) : null;
    const flags: string[] = [];
    if (px === null) {
      unpricedCount += 1;
      flags.push("Unpriced on CoinGecko Onchain (possible dead/illiquid long-tail token)");
    }
    rawHoldings.push({
      mint: t.mint,
      symbol: KNOWN_SYMBOLS[t.mint] || `${t.mint.slice(0, 4)}..${t.mint.slice(-4)}`,
      balance_ui: Number(t.balance_ui.toFixed(6)),
      price_usd: px,
      value_usd: val,
      allocation_pct: null,
      mint_authority_revoked: null,
      freeze_authority_revoked: null,
      risk_flags: flags,
    });
  }

  // Sort by USD value desc, check SPL authorities on top 4 non-SOL SPL holdings
  rawHoldings.sort((a, b) => (b.value_usd ?? -1) - (a.value_usd ?? -1));
  const totalPriced = rawHoldings.reduce((acc, h) => acc + (h.value_usd ?? 0), 0);

  let largestPct = 0;
  for (const h of rawHoldings) {
    if (h.value_usd !== null && totalPriced > 0) {
      h.allocation_pct = Number(((h.value_usd / totalPriced) * 100).toFixed(2));
      if (h.allocation_pct > largestPct) largestPct = h.allocation_pct;
    }
  }

  const USDT_SOL_MINT = "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB";
  const nonSolTop = rawHoldings
    .filter((h) => h.mint !== WSOL_MINT && h.mint !== USDC_SOL_MINT && h.mint !== USDT_SOL_MINT)
    .slice(0, 4);
  for (let i = 0; i < nonSolTop.length; i++) {
    const h = nonSolTop[i];
    try {
      const oc = await inspectMintOnchain(h.mint, `SOL-WAL${i + 1}`, { skipLargestAccounts: true });
      if (oc.citations[0]) citations.push(oc.citations[0]);
      h.mint_authority_revoked = oc.state.mint_authority_revoked;
      h.freeze_authority_revoked = oc.state.freeze_authority_revoked;
      if (oc.state.mint_authority_revoked === false) h.risk_flags.push("Active mint authority");
      if (oc.state.freeze_authority_revoked === false) h.risk_flags.push("Active freeze authority");
      if (oc.state.token2022_risky_extensions.length > 0) {
        h.risk_flags.push(`Token-2022: ${oc.state.token2022_risky_extensions.join(", ")}`);
      }
    } catch {
      // Leave null
    }
  }

  const alerts: string[] = [];
  if (largestPct > 70 && rawHoldings.length > 1) {
    alerts.push(`Single-asset concentration is ${largestPct.toFixed(1)}% (${rawHoldings[0]?.symbol}) — exceeds 70% treasury diversification guideline.`);
  }
  if (unpricedCount > 0) {
    alerts.push(`${unpricedCount} SPL holding(s) have no active CoinGecko Onchain price (illiquid / spam / long-tail dust).`);
  }
  const activeAuth = rawHoldings.filter((h) => h.mint_authority_revoked === false || h.freeze_authority_revoked === false);
  if (activeAuth.length > 0) {
    alerts.push(`${activeAuth.length} top holding(s) still carry active mint or freeze authority on Solana.`);
  }
  if (alerts.length === 0) {
    alerts.push("No high-severity concentration or unrevoked SPL authority flags detected across priced holdings.");
  }

  return {
    schema: "geckoguard/wallet-audit/v1",
    generated_at_utc: new Date().toISOString(),
    wallet,
    sol_balance: Number(port.sol_balance.toFixed(6)),
    sol_price_usd: solRef.sol_usd,
    sol_value_usd: solVal,
    total_priced_usd: Number(totalPriced.toFixed(2)),
    unpriced_token_count: unpricedCount,
    largest_single_position_pct: Number(largestPct.toFixed(2)),
    holdings: rawHoldings.slice(0, 20),
    alerts,
    citations,
  };
}
