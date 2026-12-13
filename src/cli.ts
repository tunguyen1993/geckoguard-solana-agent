import "./env.js";
import {
  fmtUsd,
  runDueDiligence,
  runPoolScout,
  runTradeGuard,
  runWalletAudit,
} from "./engine/analyzer.js";

async function main() {
  const args = process.argv.slice(2);
  const cmd = args[0] || "help";
  const asJson = args.includes("--json");
  const pos = args.slice(1).filter((a, i, arr) => !a.startsWith("--") && arr[i - 1] !== "--sol");

  if (cmd === "dd") {
    const mint = pos[0] || "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
    const rep = await runDueDiligence(mint);
    if (asJson) return console.log(JSON.stringify(rep, null, 2));
    console.log(`\nGeckoGuard Due Diligence — ${rep.name} (${rep.symbol})`);
    console.log(`Verdict: ${rep.verdict} (${rep.safety_score}/100) | Hash: ${rep.audit_hash}`);
    console.log(`Price: ${fmtUsd(rep.market.price_usd)} | Liquidity: ${fmtUsd(rep.market.total_reserve_usd)} | 24h Vol: ${fmtUsd(rep.market.volume_24h_usd)}`);
    console.log("\nMemo:");
    for (const line of rep.memo_lines) console.log(`  - ${line}`);
    console.log("\nChecks:");
    for (const c of rep.checks) console.log(`  [${c.status.toUpperCase()}] ${c.label}: ${c.measured_value} (${c.citation_id})`);
    console.log("\nCitations:");
    for (const ct of rep.citations) console.log(`  [${ct.id}] ${ct.endpoint} (${ct.fetched_at_utc})`);
    return;
  }

  if (cmd === "guard") {
    const mint = pos[0] || "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
    const solIdx = args.indexOf("--sol");
    const amountSol = solIdx >= 0 ? Number(args[solIdx + 1]) : 1;
    const rep = await runTradeGuard({ output_mint: mint, amount_sol: amountSol });
    if (asJson) return console.log(JSON.stringify(rep, null, 2));
    console.log(`\nGeckoGuard Trade-Price Guard — ${rep.amount_sol} SOL -> ${rep.output_symbol}`);
    console.log(`Decision: ${rep.decision} | Spread vs CoinGecko: ${rep.deviation_bps ?? "n/a"} bps | Impact: ${rep.jupiter_price_impact_bps ?? "n/a"} bps`);
    console.log(`CoinGecko Ref: ${fmtUsd(rep.coingecko_ref_price_usd)} | Jupiter Implied: ${fmtUsd(rep.jupiter_effective_price_usd)} | Route: ${rep.route_dexes.join(" -> ")}`);
    for (const r of rep.reasons) console.log(`  - ${r}`);
    return;
  }

  if (cmd === "scout") {
    const rep = await runPoolScout({ mode: "both" });
    if (asJson) return console.log(JSON.stringify(rep, null, 2));
    console.log(`\nGeckoGuard Pool Scout — ${rep.passed_count} passed / ${rep.dropped_count} dropped`);
    for (const p of rep.passed.slice(0, 6)) {
      console.log(`  [PASS] ${p.name} (${p.dex}) | Liq ${fmtUsd(p.reserve_usd)} | Vol24h ${fmtUsd(p.volume_24h_usd)} | ${p.token_mint}`);
    }
    for (const d of rep.dropped.slice(0, 6)) {
      console.log(`  [DROP] ${d.name} (${d.dex}) | ${d.reasons.join("; ")}`);
    }
    return;
  }

  if (cmd === "wallet") {
    const addr = pos[0];
    if (!addr) throw new Error("Usage: npm run cli -- wallet <solana_pubkey>");
    const rep = await runWalletAudit(addr);
    if (asJson) return console.log(JSON.stringify(rep, null, 2));
    console.log(`\nGeckoGuard Wallet Audit — ${rep.wallet}`);
    console.log(`Total Priced: ${fmtUsd(rep.total_priced_usd)} | SOL: ${rep.sol_balance} | Largest Pos: ${rep.largest_single_position_pct}%`);
    for (const a of rep.alerts) console.log(`  ! ${a}`);
    return;
  }

  console.log("Usage:\n  npm run cli -- dd <mint> [--json]\n  npm run cli -- guard <mint> --sol <amount> [--json]\n  npm run cli -- scout [--json]\n  npm run cli -- wallet <pubkey> [--json]");
}

main().catch((err) => {
  console.error("CLI Error:", err instanceof Error ? err.message : String(err));
  process.exit(1);
});
