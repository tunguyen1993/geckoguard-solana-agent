# GeckoGuard — Grounded Autonomous Solana Market & Swap-Guard Agent

**Track:** Superteam × CoinGecko *Long Tail Hackathon* — **AI Agents with CoinGecko Data**
**Demo Video (1m 32s):** https://youtu.be/oBzve8q-oaM
**One-line pitch:** An autonomous, citation-backed Solana due-diligence, long-tail DEX pool scout, and pre-trade swap-price guard agent (Web Console + MCP Server + CLI + Solana Actions/Blinks) that verifies every token and Jupiter quote against live CoinGecko data and Solana Mainnet RPC before an agent or trader signs.

---

## Why GeckoGuard?

AI trading and research agents on Solana routinely fail in three predictable ways:
1. **Hallucinated numbers:** LLMs invent prices, market caps, or liquidity depth instead of citing live endpoints.
2. **Blind swaps on long-tail tokens:** Agents accept Jupiter swap quotes without checking whether the implied fill diverges sharply from CoinGecko's live reference price, or whether the token still has an active SPL `mintAuthority` / `freezeAuthority`.
3. **Unfiltered new-pool noise:** Newly launched Solana pools mix genuine opportunities with thin-liquidity rugs and one-sided orderflow.

**GeckoGuard** solves all three deterministically: **zero invented metrics**, **explicit `[CG-1]` / `[SOL-1]` / `[JUP-1]` citations with UTC timestamps on every claim**, and **hard `ALLOW / WARN / BLOCK` pre-trade policy enforcement**.

---

## Core Capabilities

| Module | What It Does | Live Data Sources |
| :--- | :--- | :--- |
| **1. Grounded Token Due Diligence** | Audits any Solana SPL token mint into a 0–100 safety score (`PASS` / `CAUTION` / `BLOCK`) with a citation-linked memo and deterministic SHA-256 `audit_hash`. | CoinGecko Onchain API (token overview, top DEX pools, `gt_score`, 24h hourly OHLCV volatility), CoinGecko Core (`/simple/price`), Solana RPC (`getAccountInfo`, `getTokenLargestAccounts`). |
| **2. Pre-Trade Price Guard** | Compares a live **Jupiter v1** executable swap quote for any SOL trade size against **CoinGecko's live reference price**, computing exact spread (bps), price impact (bps), hidden spread cost (USD), and trade-to-pool-reserve ratio. | CoinGecko Core + Onchain API, Jupiter Swap Quote v1 (`lite-api.jup.ag/swap/v1/quote`), Solana Mainnet RPC. |
| **3. Autonomous Long-Tail Pool Scout** | Screens CoinGecko's live Solana `trending_pools` & `new_pools` feeds against liquidity, 24h volume, transaction count, and live Solana RPC mint/freeze authority checks — logging both **passed** pools and **explicit drop reasons**. | CoinGecko Onchain `trending_pools` & `new_pools`, Solana Mainnet RPC. |
| **4. Wallet Risk Audit & Solana Blink Attestation** | Connects Phantom/Solflare (or accepts any Solana pubkey) to price live SPL balances via CoinGecko batch pricing, flag concentration/unpriced/authority risks, and build an unsigned **0-SOL Solana Memo v2 attestation transaction** via a spec-compliant **Solana Action / Blink** (`/actions.json`, `/api/actions/attest`). | Solana RPC (`getBalance`, `getTokenAccountsByOwner`, `getLatestBlockhash`), Solana Memo v2 Program, CoinGecko Onchain batch token pricing. |
| **5. First-Class MCP Server & CLI** | Exposes all 4 tools via official `@modelcontextprotocol/sdk` (`stdio`) for Claude Desktop, Cursor, Antigravity, or Solana Agent Kit pipelines, plus a standalone developer CLI. | All live adapters above. |

---

## Quick Start (Runs Locally Without Requiring Paid Keys)

Requires **Node.js >= 20**.

```bash
git clone https://github.com/tunguyen1993/geckoguard-solana-agent.git
cd geckoguard-solana-agent
npm install
npm run dev
```

Open **`http://127.0.0.1:3402`** in your browser.

### Optional CoinGecko Analyst / Pro Key Configuration

GeckoGuard works out of the box using CoinGecko's public Core + Onchain endpoints (subject to public rate limits). To unlock higher rate limits and Pro/Analyst routing (`pro-api.coingecko.com/api/v3/onchain`), copy `config.example.env` to `.env` (loaded automatically by `src/env.ts`; `.env` is gitignored — never commit API keys) and set:

```bash
# Optional CoinGecko Pro/Analyst or Demo key
COINGECKO_API_KEY=your_key_here
# Use "pro" for Analyst/Pro keys or "demo" for Demo keys
COINGECKO_API_TIER=pro
# Optional custom Solana Mainnet RPC URL
SOLANA_RPC_URL=
```

---

## CLI Usage

```bash
# 1. Citation-backed due diligence on Jupiter (JUP) or any Solana SPL mint
npm run cli -- dd JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN

# 2. Pre-trade price guard (compare live 2 SOL Jupiter swap quote vs CoinGecko price)
npm run cli -- guard JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN --sol 2

# 3. Screen live Solana trending & new pools with explicit pass/drop reasons
npm run cli -- scout

# 4. Audit any Solana wallet's live SPL exposure against CoinGecko pricing
npm run cli -- wallet <SOLANA_PUBKEY>
```

Append `--json` to any CLI command for machine-readable agent output.

---

## Model Context Protocol (MCP) Server Integration

Add GeckoGuard to Claude Desktop, Cursor, or any MCP-compatible agent harness:

```json
{
  "mcpServers": {
    "geckoguard": {
      "command": "npm",
      "args": ["run", "--silent", "mcp"],
      "cwd": "/path/to/geckoguard-solana-agent"
    }
  }
}
```

**Exposed MCP Tools:**
- `solana_token_due_diligence` — Grounded due-diligence memo & 0–100 score
- `solana_trade_price_guard` — Pre-trade `ALLOW / WARN / BLOCK` check vs CoinGecko & Jupiter
- `solana_pool_scout` — Live Solana trending/new pool screener with drop log
- `solana_wallet_risk_audit` — Live SPL wallet valuation & authority risk flags

---

## Solana Actions / Blinks Endpoint

GeckoGuard implements the Solana Actions v2 specification (`X-Action-Version: 2.1.3`, `X-Blockchain-Ids: solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp`):

- `GET /actions.json` — Discovery manifest
- `GET /api/actions/attest?mint=<SOLANA_MINT>` — Returns live Action metadata with CoinGecko price, safety verdict, and SHA-256 `audit_hash`
- `POST /api/actions/attest?mint=<SOLANA_MINT>` with `{"account":"<SOLANA_PUBKEY>"}` — Builds a real unsigned **0-SOL Solana Memo v2 transaction** (`MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr`) embedding the audit hash on-chain

---

## Verification & Automated Tests

```bash
npm run build      # Strict TypeScript check
npm test           # Deterministic unit + HTTP input-validation tests (offline-safe)
npm run test:live  # Live CoinGecko + Solana RPC + Jupiter + Blink Memo v2 integration test
```

---

## Architecture

```text
src/
  env.ts                # Zero-dependency .env loader (strips inline comments, never overrides exported env)
  types.ts              # Grounded citation, due-diligence, trade-guard, scout & wallet schemas
  clients/
    coingecko.ts        # Unified CoinGecko Core + Onchain client (public/demo/pro tier auto-routing + TTL cache)
    solana.ts           # Multi-RPC Solana Mainnet client, Jupiter v1 quote client & Memo v2 tx builder
  engine/
    analyzer.ts         # Deterministic risk scoring, trade-guard policy engine & citation builder
  server.ts             # HTTP API, Solana Actions/Blinks endpoints & Console web UI host
  mcp-server.ts         # Official stdio MCP server exposing all 4 grounded agent tools
  cli.ts                # Standalone developer CLI
public/
  index.html            # Console workbench UI (zero fabricated data, Phantom/Solflare connect)
  styles/               # Tokenized graphite Console stylesheet (Host Grotesk + Atkinson Hyperlegible Mono)
  app.js                # Live frontend client
tests/
  geckoguard.test.ts    # Unit + live end-to-end integration tests
```

## License

MIT
