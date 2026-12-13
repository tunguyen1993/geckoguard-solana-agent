import type { Citation, OhlcvStats, PoolSummary } from "../types.js";

const CACHE_TTL_MS = 45_000;

interface CacheEntry<T> {
  expiresAt: number;
  value: T;
  citation: Citation;
}

const cache = new Map<string, CacheEntry<unknown>>();

export interface CoinGeckoConfig {
  apiKey: string;
  tier: "pro" | "demo" | "public";
}

export function getCoinGeckoConfig(): CoinGeckoConfig {
  const apiKey = (process.env.COINGECKO_API_KEY || "").trim();
  const rawTier = (process.env.COINGECKO_API_TIER || "").trim().toLowerCase();
  if (!apiKey) return { apiKey: "", tier: "public" };
  return { apiKey, tier: rawTier === "pro" ? "pro" : "demo" };
}

function buildCoreUrl(path: string, cfg: CoinGeckoConfig): { url: string; displayUrl: string; headers: Record<string, string> } {
  const base = cfg.tier === "pro" ? "https://pro-api.coingecko.com/api/v3" : "https://api.coingecko.com/api/v3";
  const url = `${base}${path}`;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "GeckoGuard-Solana-Agent/1.0",
  };
  if (cfg.apiKey) {
    headers[cfg.tier === "pro" ? "x-cg-pro-api-key" : "x-cg-demo-api-key"] = cfg.apiKey;
  }
  return { url, displayUrl: `${base}${path}`, headers };
}

function buildOnchainUrl(path: string, cfg: CoinGeckoConfig): { url: string; displayUrl: string; headers: Record<string, string> } {
  // CoinGecko Pro/Analyst routes onchain under pro-api.coingecko.com/api/v3/onchain;
  // public/demo mode uses CoinGecko's official GeckoTerminal Onchain API (api.geckoterminal.com/api/v2).
  const isPro = cfg.tier === "pro" && cfg.apiKey.length > 0;
  const base = isPro ? "https://pro-api.coingecko.com/api/v3/onchain" : "https://api.geckoterminal.com/api/v2";
  const url = `${base}${path}`;
  const headers: Record<string, string> = {
    Accept: "application/json",
    "User-Agent": "GeckoGuard-Solana-Agent/1.0",
  };
  if (isPro) {
    headers["x-cg-pro-api-key"] = cfg.apiKey;
  }
  return { url, displayUrl: `${base}${path}`, headers };
}

async function fetchJsonCached<T>(
  cacheKey: string,
  provider: Citation["provider"],
  url: string,
  displayUrl: string,
  headers: Record<string, string>,
  fields: string[],
  citationId: string,
): Promise<{ data: T; citation: Citation }> {
  const now = Date.now();
  const hit = cache.get(cacheKey);
  if (hit && hit.expiresAt > now) {
    return {
      data: hit.value as T,
      citation: { ...hit.citation, id: citationId },
    };
  }

  const maxAttempts = 3;
  let lastErr: Error = new Error(`Request failed for ${displayUrl}`);
  for (let attempt = 0; attempt < maxAttempts; attempt++) {
    const ctrl = new AbortController();
    const timer = setTimeout(() => ctrl.abort(), 12_000);
    try {
      const res = await fetch(url, { headers, signal: ctrl.signal });
      const fetchedAt = new Date().toISOString();
      if ((res.status === 429 || res.status === 503) && attempt + 1 < maxAttempts) {
        const ra = Number(res.headers.get("retry-after"));
        const delayMs = Number.isFinite(ra) && ra > 0 ? Math.min(ra * 1000, 4000) : 1200 * (attempt + 1);
        await new Promise((r) => setTimeout(r, delayMs));
        continue;
      }
      if (!res.ok) {
        const nonRetryable = new Error(`HTTP ${res.status} from ${displayUrl}`);
        (nonRetryable as Error & { noRetry?: boolean }).noRetry = res.status >= 400 && res.status < 500 && res.status !== 429;
        throw nonRetryable;
      }
      const data = (await res.json()) as T;
      const citation: Citation = {
        id: citationId,
        provider,
        endpoint: displayUrl,
        http_status: res.status,
        fetched_at_utc: fetchedAt,
        fields,
      };
      cache.set(cacheKey, { expiresAt: Date.now() + CACHE_TTL_MS, value: data, citation });
      return { data, citation };
    } catch (err) {
      lastErr = err instanceof Error ? err : new Error(String(err));
      if ((lastErr as Error & { noRetry?: boolean }).noRetry || attempt + 1 >= maxAttempts) throw lastErr;
    } finally {
      clearTimeout(timer);
    }
  }
  throw lastErr;
}

export function numOrNull(v: unknown): number | null {
  if (v === null || v === undefined || v === "") return null;
  const n = Number(v);
  return Number.isFinite(n) ? n : null;
}

export interface TokenOverviewPayload {
  mint: string;
  symbol: string;
  name: string;
  decimals: number | null;
  coingecko_coin_id: string | null;
  price_usd: number | null;
  fdv_usd: number | null;
  market_cap_usd: number | null;
  volume_24h_usd: number | null;
  total_reserve_usd: number | null;
  top_pools: PoolSummary[];
  raw_price_change_24h_pct: number | null;
}

function parsePoolResource(p: Record<string, unknown>): PoolSummary {
  const attr = (p.attributes || {}) as Record<string, unknown>;
  const rel = (p.relationships || {}) as Record<string, unknown>;
  const dexData = ((rel.dex as Record<string, unknown> | undefined)?.data || {}) as Record<string, unknown>;
  const tx = (attr.transactions || {}) as Record<string, unknown>;
  const h24 = (tx.h24 || {}) as Record<string, unknown>;
  const vol = (attr.volume_usd || {}) as Record<string, unknown>;
  const chg = (attr.price_change_percentage || {}) as Record<string, unknown>;

  return {
    pool_address: String(attr.address || String(p.id || "").replace(/^solana_/, "")),
    name: String(attr.name || "Unknown Pool"),
    dex: String(dexData.id || "solana-dex"),
    reserve_usd: numOrNull(attr.reserve_in_usd) ?? 0,
    volume_24h_usd: numOrNull(vol.h24) ?? 0,
    price_usd: numOrNull(attr.base_token_price_usd) ?? 0,
    price_change_24h_pct: numOrNull(chg.h24),
    buys_24h: numOrNull(h24.buys) ?? 0,
    sells_24h: numOrNull(h24.sells) ?? 0,
    pool_created_at: attr.pool_created_at ? String(attr.pool_created_at) : null,
  };
}

export async function getSolanaTokenOverview(mint: string, cid = "CG-1"): Promise<{ data: TokenOverviewPayload; citation: Citation }> {
  const cfg = getCoinGeckoConfig();
  const path = `/networks/solana/tokens/${encodeURIComponent(mint)}?include=top_pools`;
  const req = buildOnchainUrl(path, cfg);
  const { data: raw, citation } = await fetchJsonCached<Record<string, unknown>>(
    `gt:token:${mint}`,
    "coingecko_onchain",
    req.url,
    req.displayUrl,
    req.headers,
    ["price_usd", "fdv_usd", "market_cap_usd", "volume_usd.h24", "total_reserve_in_usd", "top_pools"],
    cid,
  );

  const d = (raw.data || {}) as Record<string, unknown>;
  const attr = (d.attributes || {}) as Record<string, unknown>;
  const vol = (attr.volume_usd || {}) as Record<string, unknown>;
  const included = Array.isArray(raw.included) ? (raw.included as Array<Record<string, unknown>>) : [];
  const pools = included
    .filter((item) => item.type === "pool")
    .map(parsePoolResource)
    .sort((a, b) => b.reserve_usd - a.reserve_usd);

  const primaryChange = pools.length > 0 ? pools[0].price_change_24h_pct : null;
  const totalReserve = numOrNull(attr.total_reserve_in_usd) ?? pools.reduce((acc, p) => acc + p.reserve_usd, 0);

  return {
    data: {
      mint,
      symbol: String(attr.symbol || "UNKNOWN"),
      name: String(attr.name || mint.slice(0, 8)),
      decimals: numOrNull(attr.decimals),
      coingecko_coin_id: attr.coingecko_coin_id ? String(attr.coingecko_coin_id) : null,
      price_usd: numOrNull(attr.price_usd),
      fdv_usd: numOrNull(attr.fdv_usd),
      market_cap_usd: numOrNull(attr.market_cap_usd),
      volume_24h_usd: numOrNull(vol.h24),
      total_reserve_usd: totalReserve,
      top_pools: pools.slice(0, 6),
      raw_price_change_24h_pct: primaryChange,
    },
    citation,
  };
}

export async function getSolanaTokenInfo(mint: string, cid = "CG-2"): Promise<{ gt_score: number | null; websites: string[]; coingecko_coin_id: string | null; citation: Citation } | null> {
  const cfg = getCoinGeckoConfig();
  const path = `/networks/solana/tokens/${encodeURIComponent(mint)}/info`;
  const req = buildOnchainUrl(path, cfg);
  try {
    const { data: raw, citation } = await fetchJsonCached<Record<string, unknown>>(
      `gt:info:${mint}`,
      "coingecko_onchain",
      req.url,
      req.displayUrl,
      req.headers,
      ["gt_score", "websites", "coingecko_coin_id"],
      cid,
    );
    const attr = ((raw.data as Record<string, unknown> | undefined)?.attributes || {}) as Record<string, unknown>;
    return {
      gt_score: numOrNull(attr.gt_score),
      websites: Array.isArray(attr.websites) ? attr.websites.map(String) : [],
      coingecko_coin_id: attr.coingecko_coin_id ? String(attr.coingecko_coin_id) : null,
      citation,
    };
  } catch {
    return null;
  }
}

export async function getPoolOhlcv24h(poolAddress: string, tokenMint: string, cid = "CG-3"): Promise<{ data: OhlcvStats; citation: Citation } | null> {
  const cfg = getCoinGeckoConfig();
  const path = `/networks/solana/pools/${encodeURIComponent(poolAddress)}/ohlcv/hour?limit=24&token=${encodeURIComponent(tokenMint)}`;
  const req = buildOnchainUrl(path, cfg);
  try {
    const { data: raw, citation } = await fetchJsonCached<Record<string, unknown>>(
      `gt:ohlcv:${poolAddress}:${tokenMint}`,
      "coingecko_onchain",
      req.url,
      req.displayUrl,
      req.headers,
      ["ohlcv_list[24h]"],
      cid,
    );
    const attr = ((raw.data as Record<string, unknown> | undefined)?.attributes || {}) as Record<string, unknown>;
    const list = Array.isArray(attr.ohlcv_list) ? (attr.ohlcv_list as number[][]) : [];
    // GeckoTerminal returns newest-first [ts, open, high, low, close, volume]
    const ordered = [...list]
      .filter((row) => Array.isArray(row) && row.length >= 6 && Number.isFinite(row[4]))
      .sort((a, b) => a[0] - b[0]);

    if (ordered.length === 0) return null;

    const open24 = ordered[0][1];
    const closeNow = ordered[ordered.length - 1][4];
    const high24 = Math.max(...ordered.map((r) => r[2]));
    const low24 = Math.min(...ordered.map((r) => r[3]));
    const rangePct = low24 > 0 ? ((high24 - low24) / low24) * 100 : null;

    const logRets: number[] = [];
    for (let i = 1; i < ordered.length; i++) {
      if (ordered[i - 1][4] > 0 && ordered[i][4] > 0) {
        logRets.push(Math.log(ordered[i][4] / ordered[i - 1][4]));
      }
    }
    let vol24: number | null = null;
    if (logRets.length >= 3) {
      const mean = logRets.reduce((a, b) => a + b, 0) / logRets.length;
      const variance = logRets.reduce((a, b) => a + (b - mean) ** 2, 0) / (logRets.length - 1);
      vol24 = Math.sqrt(variance) * Math.sqrt(24) * 100;
    }

    return {
      data: {
        pool_address: poolAddress,
        candles: ordered.length,
        open_24h: open24,
        high_24h: high24,
        low_24h: low24,
        close_now: closeNow,
        realized_vol_24h_pct: vol24 !== null ? Number(vol24.toFixed(2)) : null,
        range_pct: rangePct !== null ? Number(rangePct.toFixed(2)) : null,
        series: ordered.map((r) => ({ ts: r[0], close: r[4], volume: r[5] })),
      },
      citation,
    };
  } catch {
    return null;
  }
}

export async function getSolSimplePrice(cid = "CG-SOL"): Promise<{ sol_usd: number; sol_24h_change: number | null; citation: Citation }> {
  const cfg = getCoinGeckoConfig();
  const path = "/simple/price?ids=solana&vs_currencies=usd&include_24hr_change=true&include_24hr_vol=true";
  const req = buildCoreUrl(path, cfg);
  try {
    const { data: raw, citation } = await fetchJsonCached<Record<string, Record<string, number>>>(
      "cg:simple:solana",
      "coingecko_core",
      req.url,
      req.displayUrl,
      req.headers,
      ["solana.usd", "solana.usd_24h_change"],
      cid,
    );
    const solUsd = numOrNull(raw?.solana?.usd);
    if (solUsd && solUsd > 0) {
      return {
        sol_usd: solUsd,
        sol_24h_change: numOrNull(raw?.solana?.usd_24h_change),
        citation,
      };
    }
  } catch {
    // Fallback to WSOL onchain token price on CoinGecko Onchain API
  }
  const wsol = await getSolanaTokenOverview("So11111111111111111111111111111111111111112", cid);
  if (wsol.data.price_usd === null || wsol.data.price_usd <= 0) {
    throw new Error("Unable to fetch live SOL reference price from CoinGecko");
  }
  return {
    sol_usd: wsol.data.price_usd,
    sol_24h_change: wsol.data.raw_price_change_24h_pct,
    citation: wsol.citation,
  };
}

export interface RawScoutPool {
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
}

export async function getSolanaPoolsFeed(feed: "trending_pools" | "new_pools", cid: string): Promise<{ pools: RawScoutPool[]; citation: Citation }> {
  const cfg = getCoinGeckoConfig();
  const path = `/networks/solana/${feed}?page=1`;
  const req = buildOnchainUrl(path, cfg);
  const { data: raw, citation } = await fetchJsonCached<Record<string, unknown>>(
    `gt:feed:${feed}`,
    "coingecko_onchain",
    req.url,
    req.displayUrl,
    req.headers,
    ["reserve_in_usd", "volume_usd.h24", "transactions.h24", "base_token_price_usd", "pool_created_at"],
    cid,
  );

  const rows = Array.isArray(raw.data) ? (raw.data as Array<Record<string, unknown>>) : [];
  const pools: RawScoutPool[] = rows.map((p) => {
    const base = parsePoolResource(p);
    const rel = (p.relationships || {}) as Record<string, unknown>;
    const bt = ((rel.base_token as Record<string, unknown> | undefined)?.data || {}) as Record<string, unknown>;
    const mint = String(bt.id || "").replace(/^solana_/, "");
    const symbol = base.name.split("/")[0]?.trim() || mint.slice(0, 6);
    return {
      ...base,
      token_mint: mint,
      symbol,
    };
  });

  return { pools, citation };
}

export async function getMultiTokenPrices(mints: string[], cid = "CG-MULTI"): Promise<{ prices: Record<string, number>; citation: Citation | null }> {
  const clean = [...new Set(mints.filter((m) => m.length >= 32))].slice(0, 30);
  if (clean.length === 0) return { prices: {}, citation: null };
  const cfg = getCoinGeckoConfig();
  const path = `/simple/networks/solana/token_price/${clean.join(",")}`;
  const req = buildOnchainUrl(path, cfg);
  try {
    const { data: raw, citation } = await fetchJsonCached<Record<string, unknown>>(
      `gt:multi:${clean.sort().join(",")}`,
      "coingecko_onchain",
      req.url,
      req.displayUrl,
      req.headers,
      ["token_prices"],
      cid,
    );
    const attr = ((raw.data as Record<string, unknown> | undefined)?.attributes || {}) as Record<string, unknown>;
    const tp = (attr.token_prices || {}) as Record<string, string | number>;
    const out: Record<string, number> = {};
    for (const [k, v] of Object.entries(tp)) {
      const n = numOrNull(v);
      if (n !== null && n > 0) out[k] = n;
    }
    return { prices: out, citation };
  } catch {
    return { prices: {}, citation: null };
  }
}
