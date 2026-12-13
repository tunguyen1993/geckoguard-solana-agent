import "./env.js";
import http from "node:http";
import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import { getCoinGeckoConfig } from "./clients/coingecko.js";
import { buildMemoAttestationTx, isValidSolanaPubkey } from "./clients/solana.js";
import {
  fmtUsd,
  runDueDiligence,
  runPoolScout,
  runTradeGuard,
  runWalletAudit,
} from "./engine/analyzer.js";

const __dirname = path.dirname(fileURLToPath(import.meta.url));
const PUBLIC_DIR = path.resolve(__dirname, "../public");
const PORT = Number(process.env.PORT || 3402);

const MIME: Record<string, string> = {
  ".html": "text/html; charset=utf-8",
  ".css": "text/css; charset=utf-8",
  ".js": "application/javascript; charset=utf-8",
  ".json": "application/json; charset=utf-8",
  ".svg": "image/svg+xml",
  ".png": "image/png",
  ".ico": "image/x-icon",
};

const ACTIONS_CORS_HEADERS: Record<string, string> = {
  "Access-Control-Allow-Origin": "*",
  "Access-Control-Allow-Methods": "GET, POST, OPTIONS",
  "Access-Control-Allow-Headers": "Content-Type, Authorization, Content-Encoding, Accept-Encoding, X-Action-Version, X-Blockchain-Ids",
  "Access-Control-Expose-Headers": "X-Action-Version, X-Blockchain-Ids",
  "X-Action-Version": "2.1.3",
  "X-Blockchain-Ids": "solana:5eykt4UsFv8P8NJdTREpY1vzqKqZKvdp",
};

class HttpError extends Error {
  status: number;
  constructor(status: number, message: string) {
    super(message);
    this.status = status;
  }
}

function parseStrictNumber(
  raw: unknown,
  name: string,
  defaultVal: number,
  minVal: number,
  maxVal: number,
): number {
  if (raw === null || raw === undefined || raw === "") return defaultVal;
  const n = Number(raw);
  if (!Number.isFinite(n) || n < minVal || n > maxVal) {
    throw new HttpError(400, `${name} must be a finite number between ${minVal} and ${maxVal}`);
  }
  return n;
}

function sendJson(
  res: http.ServerResponse,
  status: number,
  payload: unknown,
  { actionsCors = false }: { actionsCors?: boolean } = {},
) {
  const body = JSON.stringify(payload);
  res.writeHead(status, {
    "Content-Type": "application/json; charset=utf-8",
    ...(actionsCors ? ACTIONS_CORS_HEADERS : {}),
  });
  res.end(body);
}

async function readBodyJson(req: http.IncomingMessage): Promise<Record<string, unknown>> {
  const chunks: Buffer[] = [];
  let total = 0;
  for await (const chunk of req) {
    const buf = Buffer.isBuffer(chunk) ? chunk : Buffer.from(chunk);
    total += buf.length;
    if (total > 256 * 1024) throw new HttpError(413, "Request body too large");
    chunks.push(buf);
  }
  const raw = Buffer.concat(chunks).toString("utf-8").trim();
  if (!raw) return {};
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    throw new HttpError(400, "Invalid JSON request body");
  }
  if (typeof parsed !== "object" || parsed === null || Array.isArray(parsed)) {
    throw new HttpError(400, "JSON request body must be an object");
  }
  return parsed as Record<string, unknown>;
}

function serveStatic(res: http.ServerResponse, relPath: string): boolean {
  const safePath = path.normalize(relPath).replace(/^(\.\.[/\\])+/, "");
  const candidate = path.resolve(PUBLIC_DIR, safePath === "/" || safePath === "" ? "index.html" : safePath.replace(/^[/\\]+/, ""));
  const rel = path.relative(PUBLIC_DIR, candidate);
  if (rel.startsWith("..") || path.isAbsolute(rel) || !fs.existsSync(candidate)) {
    return false;
  }
  const realFull = fs.realpathSync(candidate);
  const realRel = path.relative(PUBLIC_DIR, realFull);
  if (realRel.startsWith("..") || path.isAbsolute(realRel) || fs.statSync(realFull).isDirectory()) {
    return false;
  }
  const ext = path.extname(realFull);
  res.writeHead(200, {
    "Content-Type": MIME[ext] || "application/octet-stream",
    "Cache-Control": "no-cache",
  });
  fs.createReadStream(realFull).pipe(res);
  return true;
}

export function createAppServer(): http.Server {
  return http.createServer(async (req, res) => {
    const rawUrl = req.url || "/";
    const isActionsReq = rawUrl.startsWith("/api/actions/") || rawUrl.startsWith("/actions.json");
    try {
      const method = req.method || "GET";
      if (rawUrl.startsWith("//")) {
        return sendJson(res, 400, { error: "Invalid request path", message: "Invalid request path" });
      }
      const parsed = new URL(rawUrl, `http://127.0.0.1:${PORT}`);
      const pathname = parsed.pathname;

      if (method === "OPTIONS") {
        const isActions = pathname === "/actions.json" || pathname.startsWith("/api/actions/");
        res.writeHead(204, isActions ? ACTIONS_CORS_HEADERS : {});
        res.end();
        return;
      }

      if (pathname === "/api/health") {
        const cfg = getCoinGeckoConfig();
        return sendJson(res, 200, {
          ok: true,
          service: "geckoguard-solana-agent",
          coingecko_tier: cfg.tier,
          solana_actions_enabled: true,
          mcp_tools: 4,
          ts_utc: new Date().toISOString(),
        });
      }

      // Solana Actions / Blinks discovery file (spec: /actions.json)
      if (pathname === "/actions.json") {
        return sendJson(
          res,
          200,
          {
            rules: [
              { pathPattern: "/api/actions/attest", apiPath: "/api/actions/attest" },
              { pathPattern: "/api/actions/attest/**", apiPath: "/api/actions/attest/**" },
            ],
          },
          { actionsCors: true },
        );
      }

      // 1. Grounded Due Diligence
      if (pathname === "/api/agent/due-diligence" && (method === "GET" || method === "POST")) {
        const body = method === "POST" ? await readBodyJson(req) : {};
        const mint = String(parsed.searchParams.get("mint") ?? body.mint ?? "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN");
        const report = await runDueDiligence(mint);
        return sendJson(res, 200, report);
      }

      // 2. Trade-Price Guard (CoinGecko vs Jupiter Live Quote)
      if (pathname === "/api/agent/trade-guard" && (method === "GET" || method === "POST")) {
        const body = method === "POST" ? await readBodyJson(req) : {};
        const output_mint = String(parsed.searchParams.get("mint") ?? body.output_mint ?? "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN");
        const amount_sol = parseStrictNumber(parsed.searchParams.get("amountSol") ?? body.amount_sol, "amountSol", 1, 0.001, 10_000);
        const max_deviation_bps = parseStrictNumber(parsed.searchParams.get("maxDeviationBps") ?? body.max_deviation_bps, "maxDeviationBps", 150, 1, 5_000);
        const max_impact_bps = parseStrictNumber(parsed.searchParams.get("maxImpactBps") ?? body.max_impact_bps, "maxImpactBps", 150, 1, 5_000);
        const min_liquidity_usd = parseStrictNumber(parsed.searchParams.get("minLiquidityUsd") ?? body.min_liquidity_usd, "minLiquidityUsd", 50_000, 0, 1e12);
        const report = await runTradeGuard({
          output_mint,
          amount_sol,
          max_deviation_bps,
          max_impact_bps,
          min_liquidity_usd,
        });
        return sendJson(res, 200, report);
      }

      // 3. Autonomous New & Trending Pool Scout
      if (pathname === "/api/agent/pool-scout" && method === "GET") {
        const rawMode = parsed.searchParams.get("mode") || "both";
        const mode = rawMode === "trending" || rawMode === "new" ? rawMode : "both";
        const minLiq = parseStrictNumber(parsed.searchParams.get("minLiquidityUsd"), "minLiquidityUsd", 25_000, 0, 1e12);
        const minVol = parseStrictNumber(parsed.searchParams.get("minVolumeUsd"), "minVolumeUsd", 15_000, 0, 1e12);
        const reqRev = parsed.searchParams.get("requireRevoked") !== "false";
        const report = await runPoolScout({
          mode,
          min_liquidity_usd: minLiq,
          min_volume_24h_usd: minVol,
          require_revoked_authorities: reqRev,
        });
        return sendJson(res, 200, report);
      }

      // 4. Solana Wallet Risk Audit
      if (pathname === "/api/solana/wallet" && method === "GET") {
        const pubkey = String(parsed.searchParams.get("address") || "");
        const report = await runWalletAudit(pubkey);
        return sendJson(res, 200, report);
      }

      // 5. Solana Action / Blink — On-Chain Memo Attestation of Grounded Audit
      if (pathname === "/api/actions/attest" && method === "GET") {
        const mint = String(parsed.searchParams.get("mint") || "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN");
        const dd = await runDueDiligence(mint);
        const rawHost = String(req.headers.host || `127.0.0.1:${PORT}`).replace(/[^A-Za-z0-9.:-]/g, "");
        const proto = req.headers["x-forwarded-proto"] === "https" ? "https" : "http";
        const publicBase = (process.env.PUBLIC_BASE_URL || `${proto}://${rawHost}`).replace(/\/$/, "");
        return sendJson(
          res,
          200,
          {
            type: "action",
            icon: `${publicBase}/icon.svg`,
            title: `GeckoGuard: ${dd.symbol} — ${dd.verdict} (${dd.safety_score}/100)`,
            description: `Live CoinGecko price ${fmtUsd(dd.market.price_usd)}, DEX reserves ${fmtUsd(dd.market.total_reserve_usd)}, mint=${dd.onchain.mint_authority_revoked === true ? "revoked" : dd.onchain.mint_authority_revoked === false ? "active" : "unverified"}, freeze=${dd.onchain.freeze_authority_revoked === true ? "revoked" : dd.onchain.freeze_authority_revoked === false ? "active" : "unverified"}. Sign a 0-SOL Solana Memo attestation of hash ${dd.audit_hash}.`,
            label: `Attest ${dd.symbol} (${dd.verdict})`,
            links: {
              actions: [
                {
                  type: "transaction",
                  label: `Record Audit ${dd.audit_hash.slice(0, 8)} on Solana`,
                  href: `/api/actions/attest?mint=${encodeURIComponent(mint)}`,
                },
              ],
            },
          },
          { actionsCors: true },
        );
      }

      if (pathname === "/api/actions/attest" && method === "POST") {
        const body = await readBodyJson(req);
        const account = String(body.account || "");
        const mint = String(parsed.searchParams.get("mint") || body.mint || "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN");
        if (!isValidSolanaPubkey(account)) {
          return sendJson(
            res,
            400,
            { error: "Valid Solana account public key is required", message: "Valid Solana account public key is required" },
            { actionsCors: true },
          );
        }
        const dd = await runDueDiligence(mint);
        const safeSym = dd.symbol.replace(/[^A-Za-z0-9._-]/g, "").slice(0, 24) || "TOKEN";
        const safePx = dd.market.price_usd !== null ? String(dd.market.price_usd) : "na";
        const memo = `GeckoGuard|v1|mint=${dd.mint}|sym=${safeSym}|verdict=${dd.verdict}|score=${dd.safety_score}|px=${safePx}|hash=${dd.audit_hash}`;
        const built = await buildMemoAttestationTx(account, memo);
        return sendJson(
          res,
          200,
          {
            type: "transaction",
            transaction: built.transaction_base64,
            message: `Attest GeckoGuard audit ${dd.verdict} (${dd.safety_score}/100) for ${safeSym} — 0 SOL transferred (Memo v2 only).`,
            memo: built.memo,
            audit_hash: dd.audit_hash,
          },
          { actionsCors: true },
        );
      }

      if (pathname.startsWith("/api/") || pathname.startsWith("/actions")) {
        return sendJson(res, 404, { error: "API route not found", message: "API route not found" });
      }

      // Static frontend files (only fall back to index.html for clean browser navigation routes)
      if (serveStatic(res, pathname)) return;
      if (!path.extname(pathname) && serveStatic(res, "index.html")) return;

      sendJson(res, 404, { error: "Not found", message: "Not found" });
    } catch (err) {
      if (err instanceof HttpError) {
        return sendJson(res, err.status, { error: err.message, message: err.message }, { actionsCors: isActionsReq });
      }
      const msg = err instanceof Error ? err.message : String(err);
      const isBadInput = /invalid|must be|different|required/i.test(msg);
      sendJson(res, isBadInput ? 400 : 502, { error: msg, message: msg }, { actionsCors: isActionsReq });
    }
  });
}

// Start server when run directly
const isMain = process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url);
if (isMain) {
  const srv = createAppServer();
  srv.listen(PORT, "127.0.0.1", () => {
    console.log(`GeckoGuard Solana Agent listening on http://127.0.0.1:${PORT}`);
  });
}
