import "./env.js";
import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import {
  runDueDiligence,
  runPoolScout,
  runTradeGuard,
  runWalletAudit,
} from "./engine/analyzer.js";

const server = new McpServer({
  name: "geckoguard-solana-agent",
  version: "1.0.0",
});

server.tool(
  "solana_token_due_diligence",
  "Run a grounded, citation-backed due-diligence audit on any Solana SPL token mint using live CoinGecko Onchain data, 24h OHLCV volatility, and direct Solana RPC mint/freeze/holder verification.",
  {
    mint: z.string().min(32).max(48).describe("Solana SPL token mint address (base58)"),
  },
  async ({ mint }) => {
    const report = await runDueDiligence(mint);
    return {
      content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
    };
  },
);

server.tool(
  "solana_trade_price_guard",
  "Pre-trade AI agent safety middleware: compares a live Jupiter v1 Solana swap quote against CoinGecko's live reference price, checks pool depth and SPL authorities, and returns ALLOW, WARN, or BLOCK.",
  {
    output_mint: z.string().min(32).max(48).describe("Target Solana SPL token mint to buy"),
    amount_sol: z.number().positive().max(10_000).default(1).describe("Trade size in SOL"),
    max_deviation_bps: z.number().positive().default(150).describe("Max allowed spread vs CoinGecko reference price (bps)"),
    max_impact_bps: z.number().positive().default(150).describe("Max allowed Jupiter price impact (bps)"),
    min_liquidity_usd: z.number().nonnegative().default(50_000).describe("Minimum required primary pool reserve in USD"),
  },
  async (args) => {
    const report = await runTradeGuard(args);
    return {
      content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
    };
  },
);

server.tool(
  "solana_pool_scout",
  "Screen live CoinGecko Solana trending & newly created DEX pools against liquidity, 24h volume, orderflow, and Solana RPC mint/freeze authority rules, returning both passing pools and explicit drop reasons.",
  {
    mode: z.enum(["trending", "new", "both"]).default("both"),
    min_liquidity_usd: z.number().nonnegative().default(25_000),
    min_volume_24h_usd: z.number().nonnegative().default(15_000),
    require_revoked_authorities: z.boolean().default(true),
    limit: z.number().int().min(4).max(24).default(14),
  },
  async (args) => {
    const report = await runPoolScout(args);
    return {
      content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
    };
  },
);

server.tool(
  "solana_wallet_risk_audit",
  "Audit any Solana wallet's live SOL & SPL holdings against CoinGecko onchain prices, flagging concentration risk, unpriced illiquid tokens, and active mint/freeze authorities.",
  {
    wallet: z.string().min(32).max(48).describe("Solana wallet public key (base58)"),
  },
  async ({ wallet }) => {
    const report = await runWalletAudit(wallet);
    return {
      content: [{ type: "text", text: JSON.stringify(report, null, 2) }],
    };
  },
);

async function main() {
  const transport = new StdioServerTransport();
  await server.connect(transport);
}

main().catch((err) => {
  console.error("GeckoGuard MCP fatal error:", err);
  process.exit(1);
});
