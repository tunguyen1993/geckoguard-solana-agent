import {
  PublicKey,
  Transaction,
  TransactionInstruction,
} from "@solana/web3.js";
import type { Citation, OnchainMintState } from "../types.js";

export const WSOL_MINT = "So11111111111111111111111111111111111111112";
export const USDC_SOL_MINT = "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v";
export const MEMO_PROGRAM_ID = new PublicKey("MemoSq4gqABAXKb96qnH8TysNcWxMyWCqXgDLGmfcHr");

const TOKEN_PROGRAM = "TokenkegQfeZyiNwAJbNbGKPFXCWuBvf9Ss623VQ5DA";
const TOKEN_2022_PROGRAM = "TokenzQdBNbLqP5VEhdkAS6EPFLC1PHnBqCXEpPxuEb";

const rpcCache = new Map<string, { expiresAt: number; data: unknown; citation: Citation }>();
const RPC_CACHE_TTL_MS = 60_000;

export function isValidSolanaPubkey(addr: string): boolean {
  try {
    const pk = new PublicKey(addr.trim());
    return pk.toBase58() === addr.trim();
  } catch {
    return false;
  }
}

function safeHostname(rawUrl: string): string {
  try {
    return new URL(rawUrl).hostname;
  } catch {
    return "invalid-rpc-url";
  }
}

function getRpcUrls(): string[] {
  const urls: string[] = [];
  const custom = process.env.SOLANA_RPC_URL?.trim();
  if (custom) {
    try {
      const u = new URL(custom);
      if (u.protocol === "https:" || u.protocol === "http:") urls.push(custom);
    } catch {
      // Ignore malformed custom URL cleanly and fall back to public mainnet RPCs
    }
  }
  urls.push("https://api.mainnet-beta.solana.com");
  urls.push("https://solana-rpc.publicnode.com");
  return [...new Set(urls)];
}

async function callSolanaRpc<T>(
  method: string,
  params: unknown[],
  cacheKey: string,
  fields: string[],
  cid: string,
): Promise<{ data: T; citation: Citation }> {
  const now = Date.now();
  const hit = rpcCache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return { data: hit.data as T, citation: { ...hit.citation, id: cid } };
  }

  let lastErr: unknown = new Error("No Solana RPC endpoints available");
  for (const rpcUrl of getRpcUrls()) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 9_000);
    try {
      const res = await fetch(rpcUrl, {
        method: "POST",
        headers: { "Content-Type": "application/json", "User-Agent": "GeckoGuard-Solana-Agent/1.0" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method, params }),
        signal: ctrl.signal,
      });
      const fetchedAt = new Date().toISOString();
      if (!res.ok) {
        lastErr = new Error(`Solana RPC HTTP ${res.status} (${safeHostname(rpcUrl)})`);
        continue;
      }
      const json = (await res.json()) as { result?: T; error?: { message?: string } };
      if (json.error || json.result === undefined) {
        lastErr = new Error(json.error?.message || `RPC empty result (${method})`);
        continue;
      }
      const sanitizedEndpoint = `${new URL(rpcUrl).origin}/#${method}`;
      const citation: Citation = {
        id: cid,
        provider: "solana_rpc",
        endpoint: sanitizedEndpoint,
        http_status: res.status,
        fetched_at_utc: fetchedAt,
        fields,
      };
      rpcCache.set(cacheKey, { expiresAt: now + RPC_CACHE_TTL_MS, data: json.result, citation });
      return { data: json.result, citation };
    } catch (err) {
      lastErr = new Error(`Solana RPC request failed (${safeHostname(rpcUrl)}): ${err instanceof Error ? err.name : "error"}`);
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

export async function inspectMintOnchain(
  mint: string,
  cidBase = "SOL",
  opts?: { skipLargestAccounts?: boolean },
): Promise<{ state: OnchainMintState; citations: Citation[] }> {
  if (!isValidSolanaPubkey(mint)) {
    throw new Error(`Invalid Solana mint pubkey: ${mint}`);
  }
  const citations: Citation[] = [];
  const state: OnchainMintState = {
    mint,
    program: "unknown",
    is_valid_mint_account: null,
    decimals: null,
    supply_raw: null,
    supply_ui: null,
    mint_authority: null,
    freeze_authority: null,
    mint_authority_revoked: null,
    freeze_authority_revoked: null,
    token2022_risky_extensions: [],
    top1_holder_pct: null,
    top10_holder_pct: null,
    rpc_slot: null,
  };

  try {
    const acct = await callSolanaRpc<{
      context?: { slot?: number };
      value?: {
        owner?: string;
        data?: { parsed?: { type?: string; info?: Record<string, unknown> } };
      };
    }>(
      "getAccountInfo",
      [mint, { encoding: "jsonParsed" }],
      `sol:mint:${mint}`,
      ["type", "mintAuthority", "freezeAuthority", "decimals", "supply", "owner", "extensions"],
      `${cidBase}-1`,
    );
    citations.push(acct.citation);
    state.rpc_slot = acct.data?.context?.slot ?? null;
    const owner = acct.data?.value?.owner || "";
    if (owner === TOKEN_PROGRAM) state.program = "spl-token";
    else if (owner === TOKEN_2022_PROGRAM) state.program = "token-2022";

    const parsed = acct.data?.value?.data?.parsed;
    const isTokenProg = state.program === "spl-token" || state.program === "token-2022";
    const isMintType = parsed?.type === "mint";
    state.is_valid_mint_account = isTokenProg && isMintType;

    const info = parsed?.info;
    if (state.is_valid_mint_account && info) {
      const dec = Number(info.decimals);
      state.decimals = Number.isFinite(dec) ? dec : null;
      state.supply_raw = info.supply !== undefined ? String(info.supply) : null;
      if (state.supply_raw && state.decimals !== null) {
        const ui = Number(state.supply_raw) / 10 ** state.decimals;
        state.supply_ui = Number.isFinite(ui) ? ui : null;
      }
      state.mint_authority = info.mintAuthority ? String(info.mintAuthority) : null;
      state.freeze_authority = info.freezeAuthority ? String(info.freezeAuthority) : null;
      state.mint_authority_revoked = state.mint_authority === null;
      state.freeze_authority_revoked = state.freeze_authority === null;

      // Check Token-2022 high-risk extensions (permanentDelegate, transferHook, transferFeeConfig, defaultAccountState frozen)
      if (Array.isArray(info.extensions)) {
        const risky: string[] = [];
        for (const ext of info.extensions as Array<Record<string, unknown>>) {
          const extName = String(ext?.extension || "");
          if (["permanentDelegate", "transferHook", "transferFeeConfig", "defaultAccountState", "pausableConfig"].includes(extName)) {
            risky.push(extName);
          }
        }
        state.token2022_risky_extensions = [...new Set(risky)];
      }
    }
  } catch {
    // Graceful fail-closed degradation: fields stay null (never fabricated as revoked)
  }

  // Top-10 holder concentration (skip for WSOL or when lightweight scout mode is requested)
  if (!opts?.skipLargestAccounts && state.is_valid_mint_account && mint !== WSOL_MINT && state.supply_ui && state.supply_ui > 0) {
    try {
      const top = await callSolanaRpc<{
        value?: Array<{ uiAmount?: number; uiAmountString?: string }>;
      }>(
        "getTokenLargestAccounts",
        [mint],
        `sol:largest:${mint}`,
        ["value[0..9].uiAmount"],
        `${cidBase}-2`,
      );
      citations.push(top.citation);
      const list = Array.isArray(top.data?.value) ? top.data.value : [];
      if (list.length > 0) {
        const amounts = list.slice(0, 10).map((r) => Number(r.uiAmount ?? r.uiAmountString ?? 0)).filter(Number.isFinite);
        const top1 = amounts[0] ?? 0;
        const top10 = amounts.reduce((a, b) => a + b, 0);
        state.top1_holder_pct = Number(Math.min(100, (top1 / state.supply_ui) * 100).toFixed(2));
        state.top10_holder_pct = Number(Math.min(100, (top10 / state.supply_ui) * 100).toFixed(2));
      }
    } catch {
      // Public RPC may 429 on getTokenLargestAccounts; keep null honestly
    }
  }

  return { state, citations };
}

/** Batch-verify multiple SPL/Token-2022 mints in ONE single Solana RPC getMultipleAccounts call. */
export async function inspectMultipleMintsOnchain(
  mints: string[],
  cid = "SOL-BATCH",
): Promise<{ states: Map<string, OnchainMintState>; citation: Citation | null }> {
  const valid = [...new Set(mints.filter((m) => isValidSolanaPubkey(m)))].slice(0, 30);
  const states = new Map<string, OnchainMintState>();
  if (valid.length === 0) return { states, citation: null };

  try {
    const res = await callSolanaRpc<{
      context?: { slot?: number };
      value?: Array<{
        owner?: string;
        data?: { parsed?: { type?: string; info?: Record<string, unknown> } };
      } | null>;
    }>(
      "getMultipleAccounts",
      [valid, { encoding: "jsonParsed" }],
      `sol:multi:${valid.slice().sort().join(",")}`,
      ["value[].owner", "value[].data.parsed.type", "mintAuthority", "freezeAuthority", "extensions"],
      cid,
    );
    const slot = res.data?.context?.slot ?? null;
    const rows = Array.isArray(res.data?.value) ? res.data.value : [];
    for (let i = 0; i < valid.length; i++) {
      const mint = valid[i];
      const acct = rows[i];
      const owner = acct?.owner || "";
      const prog: OnchainMintState["program"] =
        owner === TOKEN_PROGRAM ? "spl-token" : owner === TOKEN_2022_PROGRAM ? "token-2022" : "unknown";
      const parsed = acct?.data?.parsed;
      const isValidMint = (prog === "spl-token" || prog === "token-2022") && parsed?.type === "mint";
      const info = parsed?.info;
      const risky: string[] = [];
      if (isValidMint && Array.isArray(info?.extensions)) {
        for (const ext of info.extensions as Array<Record<string, unknown>>) {
          const extName = String(ext?.extension || "");
          if (["permanentDelegate", "transferHook", "transferFeeConfig", "defaultAccountState", "pausableConfig"].includes(extName)) {
            risky.push(extName);
          }
        }
      }
      const dec = isValidMint && info ? Number(info.decimals) : NaN;
      const supplyRaw = isValidMint && info?.supply !== undefined ? String(info.supply) : null;
      const supplyUi = supplyRaw && Number.isFinite(dec) ? Number(supplyRaw) / 10 ** dec : null;
      const mintAuth = isValidMint && info?.mintAuthority ? String(info.mintAuthority) : null;
      const freezeAuth = isValidMint && info?.freezeAuthority ? String(info.freezeAuthority) : null;
      states.set(mint, {
        mint,
        program: prog,
        is_valid_mint_account: acct ? isValidMint : false,
        decimals: Number.isFinite(dec) ? dec : null,
        supply_raw: supplyRaw,
        supply_ui: supplyUi !== null && Number.isFinite(supplyUi) ? supplyUi : null,
        mint_authority: mintAuth,
        freeze_authority: freezeAuth,
        mint_authority_revoked: isValidMint ? mintAuth === null : null,
        freeze_authority_revoked: isValidMint ? freezeAuth === null : null,
        token2022_risky_extensions: [...new Set(risky)],
        top1_holder_pct: null,
        top10_holder_pct: null,
        rpc_slot: slot,
      });
    }
    return { states, citation: res.citation };
  } catch {
    return { states, citation: null };
  }
}

export interface JupiterQuotePayload {
  inputMint: string;
  outputMint: string;
  inAmount: string;
  outAmount: string;
  priceImpactPct: number | null;
  routeDexes: string[];
  citation: Citation;
}

export async function getJupiterSwapQuote(
  inputMint: string,
  outputMint: string,
  amountRaw: string,
  slippageBps = 50,
  cid = "JUP-1",
): Promise<JupiterQuotePayload> {
  const url =
    `https://lite-api.jup.ag/swap/v1/quote?inputMint=${encodeURIComponent(inputMint)}` +
    `&outputMint=${encodeURIComponent(outputMint)}&amount=${encodeURIComponent(amountRaw)}&slippageBps=${slippageBps}`;
  const ctrl = new AbortController();
  const timer = setTimeout(() => ctrl.abort(), 10_000);
  try {
    const res = await fetch(url, {
      headers: { Accept: "application/json", "User-Agent": "GeckoGuard-Solana-Agent/1.0" },
      signal: ctrl.signal,
    });
    const fetchedAt = new Date().toISOString();
    if (!res.ok) {
      throw new Error(`Jupiter quote HTTP ${res.status}`);
    }
    const d = (await res.json()) as Record<string, unknown>;
    const routePlan = Array.isArray(d.routePlan) ? (d.routePlan as Array<Record<string, unknown>>) : [];
    const dexes = [...new Set(
      routePlan
        .map((step) => String(((step.swapInfo as Record<string, unknown> | undefined)?.label) || ""))
        .filter(Boolean),
    )];
    const rawImpact = d.priceImpactPct !== undefined && d.priceImpactPct !== null && d.priceImpactPct !== ""
      ? Number(d.priceImpactPct)
      : NaN;
    return {
      inputMint: String(d.inputMint || inputMint),
      outputMint: String(d.outputMint || outputMint),
      inAmount: String(d.inAmount || amountRaw),
      outAmount: String(d.outAmount || "0"),
      priceImpactPct: Number.isFinite(rawImpact) ? rawImpact : null,
      routeDexes: dexes,
      citation: {
        id: cid,
        provider: "jupiter_v1",
        endpoint: url,
        http_status: res.status,
        fetched_at_utc: fetchedAt,
        fields: ["inAmount", "outAmount", "priceImpactPct", "routePlan[].swapInfo.label"],
      },
    };
  } finally {
    clearTimeout(timer);
  }
}

export interface RawWalletSplAccount {
  mint: string;
  balance_ui: number;
}

export async function getWalletSplPortfolio(wallet: string): Promise<{
  sol_balance: number;
  tokens: RawWalletSplAccount[];
  citations: Citation[];
}> {
  if (!isValidSolanaPubkey(wallet)) {
    throw new Error(`Invalid Solana wallet pubkey: ${wallet}`);
  }
  const citations: Citation[] = [];

  const bal = await callSolanaRpc<{ value?: number }>(
    "getBalance",
    [wallet],
    `sol:bal:${wallet}`,
    ["value (lamports)"],
    "SOL-BAL",
  );
  citations.push(bal.citation);
  const solBalance = Number(bal.data?.value ?? 0) / 1e9;

  const tokensMap = new Map<string, number>();
  for (const [idx, progId] of [TOKEN_PROGRAM, TOKEN_2022_PROGRAM].entries()) {
    try {
      const res = await callSolanaRpc<{
        value?: Array<{
          account?: {
            data?: {
              parsed?: {
                info?: {
                  mint?: string;
                  tokenAmount?: { uiAmount?: number; uiAmountString?: string };
                };
              };
            };
          };
        }>;
      }>(
        "getTokenAccountsByOwner",
        [wallet, { programId: progId }, { encoding: "jsonParsed" }],
        `sol:spl:${wallet}:${idx}`,
        ["mint", "tokenAmount.uiAmount"],
        `SOL-SPL-${idx + 1}`,
      );
      citations.push(res.citation);
      for (const row of res.data?.value || []) {
        const info = row.account?.data?.parsed?.info;
        const mint = info?.mint;
        const amt = Number(info?.tokenAmount?.uiAmount ?? info?.tokenAmount?.uiAmountString ?? 0);
        if (mint && Number.isFinite(amt) && amt > 0) {
          tokensMap.set(mint, (tokensMap.get(mint) ?? 0) + amt);
        }
      }
    } catch {
      // Continue cleanly if Token-2022 call fails on an RPC
    }
  }

  const tokens: RawWalletSplAccount[] = [...tokensMap.entries()].map(([mint, balance_ui]) => ({
    mint,
    balance_ui,
  }));

  return { sol_balance: solBalance, tokens, citations };
}

export async function buildMemoAttestationTx(payerAddress: string, memoText: string): Promise<{
  transaction_base64: string;
  blockhash: string;
  memo: string;
}> {
  if (!isValidSolanaPubkey(payerAddress)) {
    throw new Error("Invalid payer Solana address");
  }
  const payer = new PublicKey(payerAddress);
  const bhRes = await callSolanaRpc<{ value?: { blockhash?: string } }>(
    "getLatestBlockhash",
    [{ commitment: "finalized" }],
    `sol:bh:${Math.floor(Date.now() / 15_000)}`,
    ["blockhash"],
    "SOL-BH",
  );
  const blockhash = bhRes.data?.value?.blockhash;
  if (!blockhash) throw new Error("Failed to fetch Solana latest blockhash");

  // Truncate strictly on UTF-8 byte boundary <= 256 bytes so Memo v2 never receives split surrogate/UTF-8 bytes
  const rawBuf = Buffer.from(memoText, "utf-8");
  const safeMemo = rawBuf.length <= 256 ? memoText : rawBuf.subarray(0, 256).toString("utf-8").replace(/\uFFFD+$/g, "");
  const ix = new TransactionInstruction({
    keys: [{ pubkey: payer, isSigner: true, isWritable: false }],
    programId: MEMO_PROGRAM_ID,
    data: Buffer.from(safeMemo, "utf-8"),
  });
  const tx = new Transaction({ feePayer: payer, recentBlockhash: blockhash }).add(ix);
  const serialized = tx.serialize({ requireAllSignatures: false, verifySignatures: false });
  return {
    transaction_base64: serialized.toString("base64"),
    blockhash,
    memo: safeMemo,
  };
}
