const $ = (id) => document.getElementById(id);

let currentMint = "JUPyiwrYJFskUPiHa7hkeR8VUtAeFoSYbKedZNsDvCN";
let currentScoutMode = "both";
let connectedPubkey = null;

function fmtUsd(v) {
  if (v === null || v === undefined || !Number.isFinite(Number(v))) return "n/a";
  const n = Number(v);
  if (n === 0) return "$0.00";
  const sign = n < 0 ? "-" : "";
  const abs = Math.abs(n);
  if (abs >= 1e9) return `${sign}$${(abs / 1e9).toFixed(2)}B`;
  if (abs >= 1e6) return `${sign}$${(abs / 1e6).toFixed(2)}M`;
  if (abs >= 1e3) return `${sign}$${(abs / 1e3).toFixed(2)}K`;
  if (abs >= 1) return `${sign}$${abs.toFixed(4)}`;
  if (abs >= 0.0001) return `${sign}$${abs.toFixed(6)}`;
  return `${sign}$${abs.toExponential(3)}`;
}

function escapeHtml(s) {
  return String(s ?? "")
    .replaceAll("&", "&amp;")
    .replaceAll("<", "&lt;")
    .replaceAll(">", "&gt;")
    .replaceAll('"', "&quot;")
    .replaceAll("'", "&#39;");
}

function verdictClass(v) {
  if (v === "PASS" || v === "ALLOW") return "state-tag state-tag--ok";
  if (v === "CAUTION" || v === "WARN") return "state-tag state-tag--warn";
  if (v === "BLOCK") return "state-tag state-tag--bad";
  return "state-tag state-tag--cool";
}

function rowClass(status) {
  if (status === "ok") return "row--ok";
  if (status === "warn") return "row--warn";
  if (status === "bad") return "row--bad";
  return "";
}

async function runDueDiligenceUI(mint) {
  currentMint = mint.trim();
  $("mintInput").value = currentMint;
  $("runAuditBtn").disabled = true;
  $("heroStatus").textContent = "Querying CoinGecko Onchain, Solana RPC, and hourly OHLCV...";

  document.querySelectorAll("[data-mint]").forEach((btn) => {
    btn.classList.toggle("chip--active", btn.dataset.mint === currentMint);
  });

  try {
    const res = await fetch(`/api/agent/due-diligence?mint=${encodeURIComponent(currentMint)}`);
    const data = await res.json();
    if (!res.ok) throw new Error(data.error || `HTTP ${res.status}`);

    $("ddTitle").textContent = `${data.name} (${data.symbol})`;
    $("ddHash").textContent = `hash ${data.audit_hash}  slot ${data.onchain?.rpc_slot ?? "latest"}`;
    const vEl = $("ddVerdict");
    vEl.textContent = data.verdict;
    vEl.className = verdictClass(data.verdict);

    $("ddPrice").textContent = fmtUsd(data.market?.price_usd);
    $("ddLiquidity").textContent = fmtUsd(data.market?.total_reserve_usd);
    $("ddScore").textContent = `${data.safety_score}/100`;

    $("ddChecksBody").innerHTML = (data.checks || [])
      .map(
        (c) => `
      <tr class="${rowClass(c.status)}">
        <td>${escapeHtml(c.label)}</td>
        <td class="measured">${escapeHtml(c.measured_value)}</td>
        <td class="measured tone-cool">${escapeHtml(c.citation_id)}</td>
      </tr>`,
      )
      .join("");

    $("ddMemoBlock").innerHTML = (data.memo_lines || [])
      .map((line) => `<p>${escapeHtml(line)}</p>`)
      .join("");

    $("ddCitations").innerHTML = (data.citations || [])
      .map(
        (ct) => `
      <div class="trail-row">
        <span class="measured tone-amber">${escapeHtml(ct.id)}</span>
        <span class="measured trail-endpoint">${escapeHtml(ct.endpoint)}</span>
        <span class="measured tone-cool">${escapeHtml(ct.fetched_at_utc.slice(11, 19))}Z</span>
      </div>`,
      )
      .join("");

    $("heroStatus").textContent = `Verified ${data.symbol} across ${data.citations.length} live endpoints at ${data.generated_at_utc.slice(11, 19)} UTC.`;
  } catch (err) {
    $("heroStatus").textContent = `Audit error: ${err.message}`;
  } finally {
    $("runAuditBtn").disabled = false;
  }
}

async function runTradeGuardUI() {
  const amountSol = Number($("guardSolInput").value || 2);
  const maxDev = Number($("guardMaxDevInput").value || 150);
  $("runGuardBtn").disabled = true;

  try {
    const url =
      `/api/agent/trade-guard?mint=${encodeURIComponent(currentMint)}` +
      `&amountSol=${encodeURIComponent(amountSol)}&maxDeviationBps=${encodeURIComponent(maxDev)}`;
    const res = await fetch(url);
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);

    $("guardSummaryTitle").textContent = `${d.amount_sol} SOL to ${d.output_symbol} (${fmtUsd(d.trade_size_usd)})`;
    $("guardRoute").textContent = d.route_dexes?.length ? `route ${d.route_dexes.join(" / ")}` : "Solana AMM route";

    const decEl = $("guardDecision");
    decEl.textContent = d.decision;
    decEl.className = verdictClass(d.decision);

    $("guardCgRef").textContent = fmtUsd(d.coingecko_ref_price_usd);
    $("guardJupFill").textContent = fmtUsd(d.jupiter_effective_price_usd);
    const devTxt = d.deviation_bps !== null ? `${d.deviation_bps > 0 ? "+" : ""}${d.deviation_bps} bps` : "n/a";
    $("guardDevBps").textContent = devTxt;

    $("guardChecksBody").innerHTML = (d.checks || [])
      .map(
        (c) => `
      <tr class="${rowClass(c.status)}">
        <td>${escapeHtml(c.label)}</td>
        <td class="measured">${escapeHtml(c.measured_value)}</td>
        <td class="measured">${escapeHtml(c.threshold)}</td>
        <td>${escapeHtml(c.detail)}</td>
      </tr>`,
      )
      .join("");
  } catch (err) {
    $("guardRoute").textContent = `Guard error: ${err.message}`;
  } finally {
    $("runGuardBtn").disabled = false;
  }
}

async function runPoolScoutUI(mode = currentScoutMode) {
  currentScoutMode = mode;
  document.querySelectorAll("[data-scout-mode]").forEach((btn) => {
    btn.classList.toggle("chip--active", btn.dataset.scoutMode === mode);
  });
  $("runScoutBtn").disabled = true;
  $("scoutCounts").textContent = "Screening live CoinGecko pools...";

  try {
    const res = await fetch(`/api/agent/pool-scout?mode=${encodeURIComponent(mode)}`);
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);

    $("scoutCounts").textContent = `${d.passed_count} passed / ${d.dropped_count} dropped (${d.screened_count} screened)`;
    const combined = [...(d.passed || []).slice(0, 6), ...(d.dropped || []).slice(0, 6)];
    $("scoutBody").innerHTML = combined
      .map(
        (p) => `
      <tr class="${p.status === "passed" ? "row--ok" : "row--deep"}">
        <td>${escapeHtml(p.name)}</td>
        <td class="measured">${escapeHtml(p.dex)}</td>
        <td class="measured">${fmtUsd(p.reserve_usd)}</td>
        <td class="measured">${fmtUsd(p.volume_24h_usd)}</td>
        <td>
          <span class="state-tag ${p.status === "passed" ? "state-tag--ok" : "state-tag--bad"}">${p.status === "passed" ? "Passed" : "Dropped"}</span>
          <div class="panel-meta">${escapeHtml(p.reasons[0] || "")}</div>
        </td>
        <td><button class="chip" type="button" data-inspect-mint="${escapeHtml(p.token_mint)}">Inspect</button></td>
      </tr>`,
      )
      .join("");

    document.querySelectorAll("[data-inspect-mint]").forEach((btn) => {
      btn.addEventListener("click", async () => {
        const m = btn.dataset.inspectMint;
        if (!m) return;
        await runDueDiligenceUI(m);
        await runTradeGuardUI();
        window.scrollTo({ top: 0, behavior: "smooth" });
      });
    });
  } catch (err) {
    $("scoutCounts").textContent = `Scout error: ${err.message}`;
  } finally {
    $("runScoutBtn").disabled = false;
  }
}

async function runWalletAuditUI(pubkey) {
  const addr = (pubkey || $("walletInput").value || "").trim();
  if (!addr) return;
  $("runWalletBtn").disabled = true;
  $("walletTotal").textContent = "Scanning Solana RPC and CoinGecko...";

  try {
    const res = await fetch(`/api/solana/wallet?address=${encodeURIComponent(addr)}`);
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);

    $("walletTotal").textContent = `Priced ${fmtUsd(d.total_priced_usd)}  max ${d.largest_single_position_pct}%`;
    $("walletBody").innerHTML = (d.holdings || [])
      .slice(0, 8)
      .map(
        (h) => `
      <tr class="${h.risk_flags?.length ? "row--warn" : ""}">
        <td>${escapeHtml(h.symbol)}</td>
        <td class="measured">${escapeHtml(h.balance_ui)}</td>
        <td class="measured">${fmtUsd(h.value_usd)}</td>
        <td>${h.risk_flags?.length ? escapeHtml(h.risk_flags.join("; ")) : "Clean"}</td>
      </tr>`,
      )
      .join("");

    $("walletAlerts").innerHTML = (d.alerts || []).map((a) => `<p>${escapeHtml(a)}</p>`).join("");
  } catch (err) {
    $("walletTotal").textContent = `Wallet error: ${err.message}`;
  } finally {
    $("runWalletBtn").disabled = false;
  }
}

async function connectSolanaWallet() {
  const provider = window.phantom?.solana || window.solana;
  if (!provider) {
    $("heroStatus").textContent = "No browser Solana wallet detected. Paste any Solana public key in Wallet audit below.";
    return;
  }
  try {
    const resp = await provider.connect();
    connectedPubkey = resp.publicKey.toString();
    $("connectWalletBtn").textContent = `${connectedPubkey.slice(0, 4)}..${connectedPubkey.slice(-4)}`;
    $("walletInput").value = connectedPubkey;
    await runWalletAuditUI(connectedPubkey);
  } catch (err) {
    $("heroStatus").textContent = `Wallet connection declined: ${err.message}`;
  }
}

async function previewBlink() {
  const out = $("blinkOutput");
  out.hidden = false;
  out.querySelector("code").textContent = "Fetching live Solana Action / Blink metadata...";
  try {
    const res = await fetch(`/api/actions/attest?mint=${encodeURIComponent(currentMint)}`);
    const d = await res.json();
    out.querySelector("code").textContent = JSON.stringify(d, null, 2);
  } catch (err) {
    out.querySelector("code").textContent = `Blink error: ${err.message}`;
  }
}

async function buildOrSignMemoAttestation() {
  const account = connectedPubkey || $("walletInput").value.trim() || "11111111111111111111111111111111";
  const out = $("blinkOutput");
  out.hidden = false;
  out.querySelector("code").textContent = "Building unsigned 0-SOL Solana Memo v2 attestation transaction...";
  try {
    const res = await fetch(`/api/actions/attest?mint=${encodeURIComponent(currentMint)}`, {
      method: "POST",
      headers: { "Content-Type": "application/json" },
      body: JSON.stringify({ account }),
    });
    const d = await res.json();
    if (!res.ok) throw new Error(d.error || `HTTP ${res.status}`);
    out.querySelector("code").textContent = JSON.stringify(
      {
        message: d.message,
        memo: d.memo,
        audit_hash: d.audit_hash,
        payer: account,
        transaction_base64_preview: `${String(d.transaction).slice(0, 88)}... (${String(d.transaction).length} chars)`,
      },
      null,
      2,
    );
  } catch (err) {
    out.querySelector("code").textContent = `Attestation error: ${err.message}`;
  }
}

// Event wiring
$("ddForm").addEventListener("submit", async (e) => {
  e.preventDefault();
  const m = $("mintInput").value.trim();
  if (!m) return;
  await runDueDiligenceUI(m);
  await runTradeGuardUI();
});

document.querySelectorAll("[data-mint]").forEach((btn) => {
  btn.addEventListener("click", async () => {
    await runDueDiligenceUI(btn.dataset.mint);
    await runTradeGuardUI();
  });
});

$("runGuardBtn").addEventListener("click", runTradeGuardUI);
$("runScoutBtn").addEventListener("click", () => runPoolScoutUI(currentScoutMode));
document.querySelectorAll("[data-scout-mode]").forEach((btn) => {
  btn.addEventListener("click", () => runPoolScoutUI(btn.dataset.scoutMode));
});
$("runWalletBtn").addEventListener("click", () => runWalletAuditUI());
$("connectWalletBtn").addEventListener("click", connectSolanaWallet);
$("previewBlinkBtn").addEventListener("click", previewBlink);
$("signAttestBtn").addEventListener("click", buildOrSignMemoAttestation);

// Boot live reads cleanly
(async function boot() {
  await runDueDiligenceUI(currentMint);
  await runTradeGuardUI();
  await runPoolScoutUI("both");
})();
