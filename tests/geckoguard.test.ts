import assert from "node:assert/strict";
import test from "node:test";
import { Transaction } from "@solana/web3.js";
import { isValidSolanaPubkey } from "../src/clients/solana.js";
import {
  computeSafetyScore,
  computeTradeGuardDecision,
  fmtUsd,
} from "../src/engine/analyzer.js";
import { createAppServer } from "../src/server.js";

const JUP_MINT = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";

test("Pubkey validation and USD formatting", () => {
  assert.equal(isValidSolanaPubkey(JUP_MINT), true);
  assert.equal(isValidSolanaPubkey("not-a-solana-key"), false);
  assert.equal(fmtUsd(2_900_000), "$2.90M");
  assert.equal(fmtUsd(0.208411), "$0.208411");
  assert.equal(fmtUsd(0), "$0.00");
  assert.equal(fmtUsd(-1.25), "-$1.2500");
  assert.equal(fmtUsd(null), "n/a");
});

test("Deterministic safety scoring hard-blocks active mint/freeze authority and thin liquidity", () => {
  const clean = computeSafetyScore([
    { code: "MINT_AUTHORITY", label: "Mint", status: "ok", measured_value: "null", threshold: "null", detail: "", citation_id: "SOL-1" },
    { code: "FREEZE_AUTHORITY", label: "Freeze", status: "ok", measured_value: "null", threshold: "null", detail: "", citation_id: "SOL-1" },
    { code: "LIQUIDITY_DEPTH", label: "Liq", status: "ok", measured_value: "$2M", threshold: ">$250K", detail: "", citation_id: "CG-1" },
  ]);
  assert.equal(clean.score, 100);
  assert.equal(clean.verdict, "PASS");

  const activeMint = computeSafetyScore([
    { code: "MINT_AUTHORITY", label: "Mint", status: "bad", measured_value: "Active", threshold: "null", detail: "", citation_id: "SOL-1" },
    { code: "LIQUIDITY_DEPTH", label: "Liq", status: "ok", measured_value: "$2M", threshold: ">$250K", detail: "", citation_id: "CG-1" },
  ]);
  assert.equal(activeMint.verdict, "BLOCK");
  assert.ok(activeMint.score <= 72);

  // Fail-closed: unavailable authority MUST NOT return PASS
  const unknownAuth = computeSafetyScore([
    { code: "MINT_AUTHORITY", label: "Mint", status: "unavailable", measured_value: "RPC unavailable", threshold: "null", detail: "", citation_id: "UNAVAILABLE" },
    { code: "LIQUIDITY_DEPTH", label: "Liq", status: "ok", measured_value: "$2M", threshold: ">$250K", detail: "", citation_id: "CG-1" },
  ]);
  assert.equal(unknownAuth.verdict, "CAUTION");
});

test("Trade-Price Guard enforces spread, impact, liquidity, unverified fields, and SPL authority policy deterministically", () => {
  const allow = computeTradeGuardDecision({
    deviationBps: -15.2,
    impactBps: 4.1,
    reserveUsd: 1_500_000,
    tradeSizeUsd: 120,
    mintRevoked: true,
    freezeRevoked: true,
    isValidMint: true,
    maxDeviationBps: 150,
    maxImpactBps: 150,
    minLiquidityUsd: 50_000,
  });
  assert.equal(allow.decision, "ALLOW");

  // Unverified authority or missing impact MUST NOT return ALLOW
  const unverifiedAuth = computeTradeGuardDecision({
    deviationBps: 5,
    impactBps: null,
    reserveUsd: 1_500_000,
    tradeSizeUsd: 120,
    mintRevoked: null,
    freezeRevoked: true,
    maxDeviationBps: 150,
    maxImpactBps: 150,
    minLiquidityUsd: 50_000,
  });
  assert.equal(unverifiedAuth.decision, "WARN");

  // Non-mint account or risky Token-2022 extension MUST BLOCK
  const nonMint = computeTradeGuardDecision({
    deviationBps: 5,
    impactBps: 2,
    reserveUsd: 1_500_000,
    tradeSizeUsd: 120,
    mintRevoked: null,
    freezeRevoked: null,
    isValidMint: false,
    maxDeviationBps: 150,
    maxImpactBps: 150,
    minLiquidityUsd: 50_000,
  });
  assert.equal(nonMint.decision, "BLOCK");

  const t22Risky = computeTradeGuardDecision({
    deviationBps: 5,
    impactBps: 2,
    reserveUsd: 1_500_000,
    tradeSizeUsd: 120,
    mintRevoked: true,
    freezeRevoked: true,
    isValidMint: true,
    riskyExtensions: ["permanentDelegate"],
    maxDeviationBps: 150,
    maxImpactBps: 150,
    minLiquidityUsd: 50_000,
  });
  assert.equal(t22Risky.decision, "BLOCK");

  const warnSpread = computeTradeGuardDecision({
    deviationBps: 110,
    impactBps: 12,
    reserveUsd: 500_000,
    tradeSizeUsd: 200,
    mintRevoked: true,
    freezeRevoked: true,
    maxDeviationBps: 150,
    maxImpactBps: 150,
    minLiquidityUsd: 50_000,
  });
  assert.equal(warnSpread.decision, "WARN");

  const blockSpread = computeTradeGuardDecision({
    deviationBps: 245,
    impactBps: 15,
    reserveUsd: 500_000,
    tradeSizeUsd: 200,
    mintRevoked: true,
    freezeRevoked: true,
    maxDeviationBps: 150,
    maxImpactBps: 150,
    minLiquidityUsd: 50_000,
  });
  assert.equal(blockSpread.decision, "BLOCK");

  const blockFreeze = computeTradeGuardDecision({
    deviationBps: 5,
    impactBps: 2,
    reserveUsd: 1_000_000,
    tradeSizeUsd: 100,
    mintRevoked: true,
    freezeRevoked: false,
    maxDeviationBps: 150,
    maxImpactBps: 150,
    minLiquidityUsd: 50_000,
  });
  assert.equal(blockFreeze.decision, "BLOCK");

  const blockZeroOut = computeTradeGuardDecision({
    deviationBps: null,
    impactBps: 0,
    reserveUsd: 1_000_000,
    tradeSizeUsd: 100,
    mintRevoked: true,
    freezeRevoked: true,
    isValidMint: true,
    zeroExecutableOutput: true,
    maxDeviationBps: 150,
    maxImpactBps: 150,
    minLiquidityUsd: 50_000,
  });
  assert.equal(blockZeroOut.decision, "BLOCK");

  const blockZeroRes = computeTradeGuardDecision({
    deviationBps: 5,
    impactBps: 2,
    reserveUsd: 0,
    tradeSizeUsd: 100,
    mintRevoked: true,
    freezeRevoked: true,
    isValidMint: true,
    maxDeviationBps: 150,
    maxImpactBps: 150,
    minLiquidityUsd: 0,
  });
  assert.equal(blockZeroRes.decision, "BLOCK");
});

test("HTTP server rejects bad numeric query params and missing assets cleanly", async () => {
  const srv = createAppServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;
  try {
    const health = await (await fetch(`${base}/api/health`)).json();
    assert.equal(health.ok, true);
    assert.equal(health.solana_actions_enabled, true);

    const actions = await (await fetch(`${base}/actions.json`)).json();
    assert.ok(Array.isArray(actions.rules) && actions.rules.length >= 1);

    // Non-numeric maxDeviationBps MUST return 400 (never silently become NaN -> ALLOW)
    const badNum = await fetch(`${base}/api/agent/trade-guard?mint=${JUP_MINT}&amountSol=1&maxDeviationBps=abc`);
    assert.equal(badNum.status, 400);

    // Out-of-range amountSol MUST return 400
    const badSol = await fetch(`${base}/api/agent/trade-guard?mint=${JUP_MINT}&amountSol=0`);
    assert.equal(badSol.status, 400);

    // Missing API route returns 404 JSON (not index.html)
    const missingApi = await fetch(`${base}/api/nonexistent`);
    assert.equal(missingApi.status, 404);

    // Missing file with extension returns 404 (not index.html)
    const missingAsset = await fetch(`${base}/nonexistent.png`);
    assert.equal(missingAsset.status, 404);
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});

test("Live HTTP API, Citation Grounding, Trade Guard, and Solana Actions/Blink Memo Tx", { skip: process.env.RUN_LIVE_TESTS !== "1" }, async () => {
  const srv = createAppServer();
  await new Promise<void>((resolve) => srv.listen(0, "127.0.0.1", () => resolve()));
  const addr = srv.address();
  assert.ok(addr && typeof addr !== "string");
  const base = `http://127.0.0.1:${addr.port}`;

  try {
    const dd = await (await fetch(`${base}/api/agent/due-diligence?mint=${JUP_MINT}`)).json();
    assert.equal(dd.mint, JUP_MINT);
    assert.ok(dd.market.price_usd > 0, "Expected live positive JUP USD price from CoinGecko");
    assert.ok(Array.isArray(dd.citations) && dd.citations.length >= 3, "Expected >=3 live citations");

    const tg = await (await fetch(`${base}/api/agent/trade-guard?mint=${JUP_MINT}&amountSol=1`)).json();
    assert.ok(["ALLOW", "WARN", "BLOCK"].includes(tg.decision));
    assert.ok(tg.coingecko_ref_price_usd > 0);

    const blinkGet = await (await fetch(`${base}/api/actions/attest?mint=${JUP_MINT}`)).json();
    assert.equal(blinkGet.type, "action");
    assert.ok(String(blinkGet.title).includes("GeckoGuard"));

    // Build real unsigned 0-SOL Memo v2 attestation transaction and verify deserialization!
    const blinkPost = await (
      await fetch(`${base}/api/actions/attest?mint=${JUP_MINT}`, {
        method: "POST",
        headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ account: "11111111111111111111111111111111" }),
      })
    ).json();
    assert.ok(typeof blinkPost.transaction === "string" && blinkPost.transaction.length > 80);
    const decodedTx = Transaction.from(Buffer.from(blinkPost.transaction, "base64"));
    assert.equal(decodedTx.instructions.length, 1);
    assert.equal(decodedTx.instructions[0].programId.toBase58(), "MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");
  } finally {
    await new Promise<void>((resolve) => srv.close(() => resolve()));
  }
});
