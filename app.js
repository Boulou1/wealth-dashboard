/* ============================================================================
   Wealth Dashboard — single-file app logic
   - FIFO cost-basis engine (validated against the source spreadsheet)
   - Live prices: CoinGecko (crypto, no key) + Finnhub (stocks, your key) + FX
   - All state persists in this browser's localStorage
   ============================================================================ */

/* ---- Asset → price-source mapping (generic market metadata, safe to commit) */
const ASSET_META = {
  "BTC": { cls: "crypto", src: "coingecko", id: "bitcoin" },
  "JitoSOL": { cls: "crypto", src: "coingecko", id: "jito-staked-sol" },
  "mSOL": { cls: "crypto", src: "coingecko", id: "msol" },
  "bSOL": { cls: "crypto", src: "coingecko", id: "blazestake-staked-sol" },
  "stETH": { cls: "crypto", src: "coingecko", id: "staked-ether" },
  "wstETH": { cls: "crypto", src: "coingecko", id: "wrapped-steth" },
  "rETH": { cls: "crypto", src: "coingecko", id: "rocket-pool-eth" },
  "ETH": { cls: "crypto", src: "coingecko", id: "ethereum" },
  "SOL": { cls: "crypto", src: "coingecko", id: "solana" },
  "COIN": { cls: "stock", src: "finnhub", sym: "COIN" },
  "Galaxy Digital": { cls: "stock", src: "finnhub", sym: "GLXY" },
  "GRAB": { cls: "stock", src: "finnhub", sym: "GRAB" },
  "Nebius Group (A)": { cls: "stock", src: "finnhub", sym: "NBIS" },
  "AVGO": { cls: "stock", src: "finnhub", sym: "AVGO" },
  "NOW": { cls: "stock", src: "mexc", sym: "NOWONUSDT" },  // tokenized on MEXC; price used as-is (~528)
  "PYPL": { cls: "stock", src: "finnhub", sym: "PYPL" },
  "HOOD": { cls: "stock", src: "finnhub", sym: "HOOD" },
  "SOFI": { cls: "stock", src: "finnhub", sym: "SOFI" },
  "NVDA": { cls: "stock", src: "finnhub", sym: "NVDA" },
  "TSLA": { cls: "stock", src: "finnhub", sym: "TSLA" },
  "TMDX": { cls: "stock", src: "finnhub", sym: "TMDX" },
  "SBET": { cls: "stock", src: "finnhub", sym: "SBET" },
  "Zeta Global Holdings": { cls: "stock", src: "finnhub", sym: "ZETA" },
  "Corning": { cls: "stock", src: "finnhub", sym: "GLW" },
  "ENHA": { cls: "stock", src: "finnhub", sym: "ENHA" },  // Enhanced Group Inc. (NYSE: ENHA)
  "FLOWDESK": { cls: "stock", src: "manual" },
  "Air Liquide": { cls: "stock", src: "manual" },
  "S&P 500 EUR (Acc)": { cls: "stock", src: "manual" },
  "MSCI Emerging Asia PEA ESG Leaders EUR (Acc)": { cls: "stock", src: "manual" },
};
function metaFor(asset) {
  const base = ASSET_META[asset] || { cls: "stock", src: "manual" };
  const u = (typeof STATE !== "undefined" && STATE && STATE.assetMeta) ? STATE.assetMeta[asset] : null;
  return u ? { ...base, ...u } : base;   // user registry (new/edited assets) overrides built-ins
}
// Price multiplier (user override wins over the config default)
function multFor(asset) {
  const o = STATE && STATE.settings && STATE.settings.multipliers;
  if (o && o[asset] != null && !isNaN(o[asset])) return Number(o[asset]);
  return metaFor(asset).mult || 1;
}

const LS_KEY = "wealth_state_v1";
// Shared page password for PUBLIC deploys: SHA-256 hex of the password everyone must enter.
// Empty string = per-device passcode (local use). Set this for the public GitHub Pages site.
const GATE_HASH = "";
const EPS = 1e-6;

/* ============================ State ============================ */
let STATE = null;   // { trades, snapshots, manualPrices, livePrices, fxEURUSD, settings }
let VIEW = { ccy: "USD", sparkRange: "1Y", holdSort: { key: "mv", dir: -1 }, closedSort: { key: "realized", dir: -1 } };

function defaultState() {
  const seed = window.__SEED__ || {};
  return {
    version: 1,
    trades: seed.trades ? structuredClone(seed.trades) : [],
    snapshots: seed.snapshots ? structuredClone(seed.snapshots) : [],
    manualPrices: seed.manualPrices ? { ...seed.manualPrices } : {},
    livePrices: {},                        // asset -> {price, changePct, prevClose, ts}
    cash: [],                              // ledger: {date, ccy, amount(signed), kind, note, tradeId?, grp?}
    interest: [],                          // {date, kind:'received'|'paid', ccy, amount, note, source}
    savings: [],                           // {id, name, ccy, rate, compound, monthly, anchorDate, anchorBalance}
    wallets: [],                           // {id, name, address, kind:'hyperliquid'}
    execRefs: {},                          // 'asset|date' -> {c,h,l} bougie du jour (qualité d'exécution)
    assetMeta: {},                         // user asset registry: asset -> {cls, src, sym}
    fxEURUSD: seed.fxEURUSD || 1.10,
    settings: { finnhubKey: "", multipliers: {} },
  };
}
function loadState() {
  try {
    const raw = localStorage.getItem(LS_KEY);
    if (raw) return JSON.parse(raw);
  } catch (e) {}
  return null;
}
function saveLocal() {   // localStorage only (no GitHub push) — used for the daily value snapshot
  try { localStorage.setItem(LS_KEY, JSON.stringify(STATE)); } catch (e) {}
}
function saveState() {
  saveLocal();
  if (typeof ghAutoBackup === "function") ghAutoBackup();   // debounced push to private GitHub, if enabled
}

/* ============================ Utils ============================ */
const $ = (s, r = document) => r.querySelector(s);
const $$ = (s, r = document) => [...r.querySelectorAll(s)];
const el = (tag, cls, html) => { const n = document.createElement(tag); if (cls) n.className = cls; if (html != null) n.innerHTML = html; return n; };

async function sha256(str) {
  const buf = await crypto.subtle.digest("SHA-256", new TextEncoder().encode(str));
  return [...new Uint8Array(buf)].map(b => b.toString(16).padStart(2, "0")).join("");
}

const FX = () => STATE.fxEURUSD || 1.10;
const toCcy = (usd) => VIEW.ccy === "EUR" ? usd / FX() : usd;    // base is USD
const SYM = () => VIEW.ccy === "EUR" ? "€" : "$";

/* ---- Cash ledger (base = USD; USDT pegged 1:1 to USD) ---- */
const CCYS = ["USD", "EUR", "USDT", "USDC"];
const ccySym = (c) => c === "EUR" ? "€" : c === "USDT" ? "₮" : "$";
const ccyToUSD = (amount, ccy) => ccy === "EUR" ? amount * FX() : amount;   // USD, USDT, USDC ≈ 1
function cashBalances() {
  const b = {}; CCYS.forEach(c => b[c] = 0);
  for (const e of (STATE.cash || [])) b[e.ccy] = (b[e.ccy] || 0) + e.amount;
  return b;
}
const ledgerCashUSD = () => { const b = cashBalances(); return Object.keys(b).reduce((s, c) => s + ccyToUSD(b[c], c), 0); };
// compte courant : somme des lignes « Current » en EUR de la page Spending (historique complet depuis l'ouverture du compte),
// donc à jour après chaque import. Paiements en attente déduits ; un virement en attente vers un placement reste compté
// tant qu'il n'est pas exécuté. Compté seulement si STATE.spending.bank existe.
function bankAccount() {
  const S = STATE.spending, B = S && S.bank;
  if (!B || !(S.rows || []).length) return null;
  let eur = 0, day = "";
  for (const t of spTx()) {
    if (t.p !== "Current" || t.c !== "EUR") continue;
    if (t.st === "P" && !(t.kind === "spend" && t.a < 0)) continue;
    eur += t.a; if (t.day > day) day = t.day;
  }
  eur = Math.round(eur * 100) / 100;
  return { name: B.name || "Current account", eur, usd: ccyToUSD(eur, "EUR"), day };
}
const bankUSD = () => { const b = bankAccount(); return b ? b.usd : 0; };
const totalCashUSD = () => ledgerCashUSD() + bankUSD();

/* ---- On-chain wallets (live). Hyperliquid: public API, CORS-open, no key needed. ---- */
const HL_STABLE = /^(USDC|USDT0?|USDE|USDH|FEUSD|USDXL)$/i;
// Jetons spot bridgés sur Hyperliquid : pas de perp, donc absents d'allMids et valorisés 0.
// Prix pris sur Binance (CORS ouvert, pas de clé) plutôt que CoinGecko : le quota gratuit de
// CoinGecko sert déjà à tout le book crypto, et le saturer ferait tomber TOUS les prix.
const HL_SPOT_BINANCE = { ONEAR: "NEARUSDT", UNEAR: "NEARUSDT", UBTC: "BTCUSDT", UETH: "ETHUSDT", USOL: "SOLUSDT" };
async function fetchHyperliquid(addr) {
  const post = body => fetchJSON("https://api.hyperliquid.xyz/info", {
    method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
  const [perp, spot, mids, fills, funding, dexList] = await Promise.all([
    post({ type: "clearinghouseState", user: addr }),
    post({ type: "spotClearinghouseState", user: addr }),
    post({ type: "allMids" }),
    post({ type: "userFills", user: addr }).catch(() => []),
    post({ type: "userFunding", user: addr, startTime: 0 }).catch(() => []),
    post({ type: "perpDexs" }).catch(() => []),
  ]);
  // Builder-deployed perp DEXs (HIP-3, e.g. "para:CRDO", "xyz:NVDA") each keep their OWN margin
  // account. A position there is invisible to the plain clearinghouseState, so query every dex.
  const dexNames = (Array.isArray(dexList) ? dexList : []).map(d => d && d.name).filter(Boolean);
  const dexStates = await Promise.all(dexNames.map(n =>
    post({ type: "clearinghouseState", user: addr, dex: n }).catch(() => null)));
  const states = [perp, ...dexStates].filter(Boolean);
  const perps = states.reduce((s, st) => s + (parseFloat((st.marginSummary || {}).accountValue) || 0), 0);
  let spotUSD = 0; const holdings = [];
  const rawSpot = ((spot && spot.balances) || []).filter(b => parseFloat(b.total) > 0);
  // Bridged spot tokens (Unit & co: ONEAR, UBTC…) have no perp, so allMids doesn't price them.
  // They were being valued at 0 — 104 ONEAR is real money. Fall back to CoinGecko for those.
  const needSyms = [...new Set(rawSpot
    .filter(b => !HL_STABLE.test(b.coin) && !isFinite(parseFloat((mids || {})[b.coin])))
    .map(b => HL_SPOT_BINANCE[b.coin.toUpperCase()]).filter(Boolean))];
  const bnb = {};
  if (needSyms.length) {
    try {
      const rows = await fetchJSON(`https://api.binance.com/api/v3/ticker/price?symbols=${encodeURIComponent(JSON.stringify(needSyms))}`);
      for (const r of (Array.isArray(rows) ? rows : [rows])) bnb[r.symbol] = parseFloat(r.price);
    } catch (e) { /* pas de prix → on laisse 0, on n'invente pas */ }
  }
  for (const b of rawSpot) {
    const q = parseFloat(b.total);
    let px = HL_STABLE.test(b.coin) ? 1 : parseFloat((mids || {})[b.coin]);
    if (!isFinite(px)) px = bnb[HL_SPOT_BINANCE[b.coin.toUpperCase()]] || 0;
    spotUSD += q * px;
    holdings.push({ coin: b.coin, qty: q, px, usd: q * px });
  }
  const positions = states.flatMap(st => (st.assetPositions || []).map(a => ({
    coin: (a.position || {}).coin, szi: parseFloat((a.position || {}).szi || 0),
    upnl: parseFloat((a.position || {}).unrealizedPnl || 0),
    entry: parseFloat((a.position || {}).entryPx || 0),
    value: Math.abs(parseFloat((a.position || {}).positionValue || 0)),
  }))).filter(p => p.szi);
  // P&L straight from Hyperliquid: realized (closedPnl) net of fees and funding, plus open unrealized
  const F = Array.isArray(fills) ? fills : [];
  const realized = F.reduce((a, f) => a + (parseFloat(f.closedPnl) || 0), 0);
  const fees = F.reduce((a, f) => a + (parseFloat(f.fee) || 0), 0);
  const fundingNet = (Array.isArray(funding) ? funding : [])
    .reduce((a, x) => a + (parseFloat(((x || {}).delta || {}).usdc) || 0), 0);
  const upnl = positions.reduce((a, p) => a + (p.upnl || 0), 0);
  const netPnl = realized - fees + fundingNet + upnl;
  return { value: perps + spotUSD, perps, spot: spotUSD, holdings, positions,
    realized, fees, funding: fundingNet, upnl, netPnl, fillCount: F.length, ts: Date.now() };
}
/* ---- Wallets on-chain natifs (Phantom & co) : Solana / Ethereum / Bitcoin, sans clé ----
   Prix pris sur les feeds déjà chargés (CoinGecko). Mode watch-only possible pour vérifier
   des positions déjà suivies dans le trade log sans les compter deux fois. ---- */
async function fetchChainWallet(w) {
  const pm = buildPriceMap();
  const px = a => (pm[a] && pm[a].price) || 0;
  let coin, qty;
  const holdings = [];
  const cgPrice = async ids => {                     // prix batch pour les tokens hors positions suivies
    if (!ids.length) return {};
    try { return await fetchJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${ids.join(",")}&vs_currencies=usd`); }
    catch (e) { return {}; }
  };
  if (w.kind === "solana") {
    // Jupiter Ultra: tous les soldes (natif + SPL) sans clé. Les RPC publics refusent les
    // requêtes "indexées" (getTokenAccountsByOwner), donc JitoSOL & co y sont invisibles.
    const MINTS = {
      "J1toso1uCk3RLmjorhTtrVwY9HJ7X8V9yYac6Y7kGCPn": ["JitoSOL", "jito-staked-sol"],
      "mSoLzYCxHdYgdzU16g5QSh3i5K3z3KZK7ytfqcJm7So": ["mSOL", "msol"],
      "bSo13r4TkiE4KumL71LsHTPpL2euBYLFx6h9HP3piy1": ["bSOL", "blazestake-staked-sol"],
      "EPjFWdd5AufqSSqeM2qN1xzybapC8G4wEGGkZwyTDt1v": ["USDC", null],
      "Es9vMFrzaCERmJfrF4H2FYD4KCoNkY11McCe8BenwNYB": ["USDT", null],
    };
    let bal = null;
    try { bal = await fetchJSON(`https://lite-api.jup.ag/ultra/v1/balances/${encodeURIComponent(w.address)}`); } catch (e) {}
    if (bal && typeof bal === "object") {
      coin = "SOL"; qty = ((bal.SOL || {}).uiAmount) || 0;
      const need = [];
      for (const [mint, v] of Object.entries(bal)) {
        if (mint === "SOL") continue;
        const q = v.uiAmount || 0; if (q <= 0) continue;
        const known = MINTS[mint];
        const sym = known ? known[0] : mint.slice(0, 4) + "…";
        const cg = known ? known[1] : null;
        holdings.push({ coin: sym, qty: q, px: cg ? 0 : (known ? 1 : 0), usd: cg ? 0 : (known ? q : 0), _cg: cg });
        if (cg) need.push(cg);
      }
      const pm2 = buildPriceMap();
      const px2 = await cgPrice([...new Set(holdings.filter(h => h._cg && !((pm2[h.coin] || {}).price)).map(h => h._cg))]);
      for (const h of holdings) {
        if (!h._cg) { delete h._cg; continue; }
        h.px = ((pm2[h.coin] || {}).price) || ((px2[h._cg] || {}).usd || 0);
        h.usd = h.qty * h.px; delete h._cg;
      }
    } else {                                        // repli : solde natif via RPC
      const r = await fetchJSON("https://solana-rpc.publicnode.com", {
        method: "POST", headers: { "Content-Type": "application/json" },
        body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "getBalance", params: [w.address] }) });
      coin = "SOL"; qty = ((r.result || {}).value || 0) / 1e9;
    }
  } else if (w.kind === "ethereum") {
    const RPC = "https://ethereum-rpc.publicnode.com";
    const post = body => fetchJSON(RPC, { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) });
    const r = await post({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [w.address, "latest"] });
    coin = "ETH"; qty = parseInt(r.result || "0x0", 16) / 1e18;
    // ERC-20 de staking liquide (stETH/wstETH/rETH)
    const ERC = [["0xae7ab96520DE3A18E5e111B5EaAb095312D7fE84", "stETH", "staked-ether", 18],
                 ["0x7f39C581F595B53c5cb19bD0b3f8dA6c935E2Ca0", "wstETH", "wrapped-steth", 18],
                 ["0xae78736Cd615f374D3085123A210448E74Fc6393", "rETH", "rocket-pool-eth", 18],
                 ["0xA0b86991c6218b36c1d19D4a2e9Eb0cE3606eB48", "USDC", null, 6],
                 ["0xdAC17F958D2ee523a2206206994597C13D831ec7", "USDT", null, 6]];
    try {
      const data = "0x70a08231" + w.address.slice(2).toLowerCase().padStart(64, "0");
      const need = [];
      for (const [addr2, sym, cg, dec] of ERC) {
        const b = await post({ jsonrpc: "2.0", id: 3, method: "eth_call", params: [{ to: addr2, data }, "latest"] });
        const q = parseInt(b.result || "0x0", 16) / Math.pow(10, dec);
        if (q > 1e-9) { holdings.push({ coin: sym, qty: q, px: cg ? 0 : 1, usd: cg ? 0 : q, _cg: cg }); if (cg) need.push(cg); }
      }
      const pm2 = buildPriceMap();
      const px2 = await cgPrice([...new Set(holdings.filter(h => h._cg && !(pm2[h.coin] && pm2[h.coin].price)).map(h => h._cg))]);
      for (const h of holdings) {
        if (!h._cg) continue;
        h.px = (pm2[h.coin] && pm2[h.coin].price) || ((px2[h._cg] || {}).usd || 0);
        h.usd = h.qty * h.px; delete h._cg;
      }
    } catch (e) { /* scan ERC-20 best-effort */ }
    // Le même compte existe sur les L2. Les soldes y sont invisibles depuis le mainnet, donc on
    // les lit aussi et on les étiquette par chaîne — pas d'agrégation avec le mainnet, sinon la
    // vérification "on-chain vs suivi" de l'ETH mainnet deviendrait fausse.
    // [chaîne, rpc, symbole affiché, actif suivi dans le journal (pour le prix et la vérification), id CoinGecko]
    // Binance est injoignable depuis le navigateur (CORS), donc le prix vient du journal ou de CoinGecko.
    const L2 = [["Base", "https://base-rpc.publicnode.com", "ETH", null, null],
                ["HyperEVM", "https://rpc.hyperliquid.xyz/evm", "HYPE", "HYPERLIQUID", "hyperliquid"]];
    for (const [chain, rpc, sym, track, cgId] of L2) {
      try {
        const rb = await fetchJSON(rpc, { method: "POST", headers: { "Content-Type": "application/json" },
          body: JSON.stringify({ jsonrpc: "2.0", id: 1, method: "eth_getBalance", params: [w.address, "latest"] }) });
        const q = parseInt(rb.result || "0x0", 16) / 1e18;
        if (!(q > 1e-9)) continue;
        let p2 = px(sym) || (track ? px(track) : 0);
        if (!p2 && cgId) { const r2 = await cgPrice([cgId]); p2 = ((r2[cgId] || {}).usd) || 0; }
        holdings.push({ coin: `${sym}·${chain}`, qty: q, px: p2, usd: q * p2, offchain: true, track: track || undefined });
      } catch (e) { /* L2 best-effort */ }
    }
  } else if (w.kind === "bitcoin") {
    const d = await fetchJSON(`https://blockstream.info/api/address/${encodeURIComponent(w.address)}`);
    const cs = d.chain_stats || {}, ms = d.mempool_stats || {};
    coin = "BTC"; qty = ((cs.funded_txo_sum || 0) - (cs.spent_txo_sum || 0) + (ms.funded_txo_sum || 0) - (ms.spent_txo_sum || 0)) / 1e8;
  } else return null;
  const p = px(coin);
  holdings.unshift({ coin, qty, px: p, usd: qty * p });
  const value = holdings.reduce((a, h) => a + (h.usd || 0), 0);
  return { value, spot: value, perps: 0, holdings, positions: [], chain: w.kind, ts: Date.now() };
}
const ADDR_RE = {
  hyperliquid: /^0x[0-9a-fA-F]{40}$/, ethereum: /^0x[0-9a-fA-F]{40}$/,
  solana: /^[1-9A-HJ-NP-Za-km-z]{32,44}$/,
  bitcoin: /^(bc1[0-9a-z]{20,60}|[13][1-9A-HJ-NP-Za-km-z]{25,34})$/,
};
function trackedQty(asset) {
  let q = 0;
  for (const t of STATE.trades) { if (t.asset !== asset) continue; q += String(t.side).toLowerCase() === "buy" ? Math.abs(t.qty) : -Math.abs(t.qty); }
  return q;
}

/* ---- Auto-log des conversions de staking liquide ----
   Si la chaîne montre moins de SOL et du JitoSOL non suivi (valeurs qui se correspondent),
   on écrit le swap tout seul dans le trade log. Basé sur le drift tracked-vs-onchain →
   idempotent (une fois loggé, le drift disparaît), multi-appareils sans doublon. ---- */
const LST_PAIRS = [["SOL", "JitoSOL"], ["SOL", "mSOL"], ["SOL", "bSOL"], ["ETH", "stETH"], ["ETH", "wstETH"], ["ETH", "rETH"]];
function autoReconcileLST() {
  const pm = buildPriceMap();
  const onchain = {}, onchainPx = {};
  for (const w of (STATE.wallets || [])) {
    const d = (STATE.liveWallets || {})[w.address];
    if (!d || !d.chain) continue;
    for (const h of (d.holdings || [])) {
      onchain[h.coin] = (onchain[h.coin] || 0) + h.qty;
      if (h.px > 0) onchainPx[h.coin] = h.px;
    }
  }
  const px = c => ((pm[c] || {}).price) || onchainPx[c] || 0;
  let logged = 0;
  for (const [base, lst] of LST_PAIRS) {
    if (!(lst in onchain)) continue;
    const dBase = trackedQty(base) - (onchain[base] || 0);   // les books ont plus de base que la chaîne
    const dLst = (onchain[lst] || 0) - trackedQty(lst);      // la chaîne a plus de LST que les books
    const pB = px(base), pL = px(lst);
    if (!(dBase > 0 && dLst > 0 && pB > 0 && pL > 0)) continue;
    const uB = dBase * pB, uL = dLst * pL;
    if (uB < 50 || uL < 50) continue;                        // ignore la poussière / frais
    if (Math.abs(uB - uL) / Math.max(uB, uL) > 0.03) continue;  // pas un swap propre → on ne touche à rien
    const date = new Date().toISOString().slice(0, 10);
    const usd = +((uB + uL) / 2).toFixed(2);
    const note = `Auto: on-chain ${base}→${lst} staking conversion`;
    STATE.trades.push(
      { id: uid(), date, asset: base, type: "Crypto", venue: "On-chain", side: "Sell", qty: dBase, price: +(usd / dBase).toFixed(6), fee: 0, totalUSD: -usd, ccy: "USDC", settle: false, note },
      { id: uid(), date, asset: lst, type: "Crypto", venue: "On-chain", side: "Buy", qty: dLst, price: +(usd / dLst).toFixed(6), fee: 0, totalUSD: usd, ccy: "USDC", settle: false, note,
        stake: { base, baseQty: +dBase.toFixed(9) } });          // ratio d'entrée → permet d'isoler le yield de staking
    STATE.livePrices[lst] = { price: pL, changePct: null, prevClose: null, ts: Date.now() };   // valorisation immédiate, CoinGecko prendra le relais
    logged++;
  }
  if (logged) { saveState(); toast(`⚡ ${logged} staking conversion${logged > 1 ? "s" : ""} détectée${logged > 1 ? "s" : ""} on-chain et loggée${logged > 1 ? "s" : ""} automatiquement`); }
  return logged;
}

function walletTotals() {
  let usd = 0, live = 0, pnl = 0, hasPnl = false, watch = 0;
  for (const w of (STATE.wallets || [])) {
    const d = (STATE.liveWallets || {})[w.address];
    const counted = w.counted !== false;
    if (!counted) { if (d) live++; watch++; continue; }        // watch-only : vérification, pas de valeur
    if (d && isFinite(d.value)) { usd += d.value; live++; if (isFinite(d.netPnl)) { pnl += d.netPnl; hasPnl = true; } }
    else if (isFinite(w.manualValue)) usd += Number(w.manualValue);
  }
  return { usd, live, pnl, hasPnl, watch, count: (STATE.wallets || []).length };
}

/* ---- Savings accounts: {id, name, ccy, rate, compound:"daily"|"annual", monthly, anchorDate, anchorBalance} ----
   Balance is projected forward from a known anchor: contributions land on the 1st, interest accrues daily.
   "annual" accounts hold accrued interest as `pending` until it's credited at year end (PEL-style). ---- */
function savingsProject(acc, todayStr) {
  let bal = Number(acc.anchorBalance) || 0;
  let pending = Number(acc.anchorPending) || 0;   // accrued but not yet credited (e.g. PEL mid-year)
  let contributed = 0;
  let interest = Number(acc.anchorInterest) || 0;   // interest already earned before the anchor date
  const dayRate = (Number(acc.rate) || 0) / 365;
  const monthly = Number(acc.monthly) || 0;
  const cur = new Date((acc.anchorDate || todayStr) + "T00:00:00Z");
  const end = new Date(todayStr + "T00:00:00Z");
  let guard = 0;
  while (cur < end && guard++ < 20000) {
    cur.setUTCDate(cur.getUTCDate() + 1);
    if (monthly && cur.getUTCDate() === 1) { bal += monthly; contributed += monthly; }
    const i = bal * dayRate;
    interest += i;
    if (acc.compound === "daily") bal += i; else pending += i;
    if (acc.compound !== "daily" && cur.getUTCMonth() === 0 && cur.getUTCDate() === 1) { bal += pending; pending = 0; }
  }
  return { balance: bal, pending, value: bal + pending, contributed, interest };
}
function savingsRows() {
  const today = new Date().toISOString().slice(0, 10);
  return (STATE.savings || []).map(a => ({ acc: a, ...savingsProject(a, today) }));
}
function savingsTotals() {
  let usd = 0, interest = 0, contributed = 0;
  for (const r of savingsRows()) {
    usd += ccyToUSD(r.value, r.acc.ccy || "EUR");
    interest += ccyToUSD(r.interest, r.acc.ccy || "EUR");
    contributed += ccyToUSD(r.contributed, r.acc.ccy || "EUR");
  }
  return { usd, interest, contributed };
}
function nextFirstOfMonth() {
  const d = new Date(); d.setUTCDate(1); d.setUTCMonth(d.getUTCMonth() + 1);
  return d.toISOString().slice(0, 10);
}

/* ---- Rendement de staking liquide ----
   Le yield d'un LST se matérialise dans son taux de change (1 JitoSOL vaut de plus en plus de SOL).
   On l'isole en comparant la valeur du LST aujourd'hui à celle de l'actif de base déposé. ---- */
function stakingRows() {
  const pm = buildPriceMap();
  const px = a => ((pm[a] || {}).price) || 0;
  const agg = {};
  for (const t of STATE.trades) {
    if (!t.stake || String(t.side).toLowerCase() !== "buy") continue;
    const a = t.asset;
    agg[a] = agg[a] || { asset: a, base: t.stake.base, qty: 0, baseQty: 0 };
    agg[a].qty += Math.abs(t.qty);
    agg[a].baseQty += Number(t.stake.baseQty) || 0;
  }
  const rows = [];
  for (const a in agg) {
    const r = agg[a], held = trackedQty(a);
    if (held <= 1e-9) continue;
    const scale = Math.min(1, held / (r.qty || 1));            // si tu as vendu une partie
    const qty = r.qty * scale, baseQty = r.baseQty * scale;
    const pL = px(a), pB = px(r.base);
    if (!(pL > 0 && pB > 0)) continue;
    const value = qty * pL, baseValue = baseQty * pB;
    rows.push({ asset: a, base: r.base, qty, baseQty, value, baseValue,
      yieldUSD: value - baseValue,
      ratioNow: pL / pB, ratioEntry: baseQty / qty });
  }
  return rows;
}
const stakingYieldUSD = () => stakingRows().reduce((a, r) => a + r.yieldUSD, 0);

/* ---- Interest ledger: {date, kind:"received"|"paid", ccy, amount(+ve), note, source} ---- */
function interestTotals() {
  let received = typeof savingsTotals === "function" ? savingsTotals().interest : 0;   // savings accrual counts as earned
  if (typeof stakingYieldUSD === "function") received += Math.max(stakingYieldUSD(), 0);   // rendement du staking liquide
  let paid = 0;
  for (const e of (STATE.interest || [])) {
    const usd = ccyToUSD(Math.abs(e.amount), e.ccy || "USD");
    if (e.kind === "paid") paid += usd; else received += usd;
  }
  return { received, paid, net: received - paid };
}
const uid = () => "t" + Date.now().toString(36) + Math.random().toString(36).slice(2, 7);
function nativeTotal(t) {   // cost/proceeds in the trade's own currency, incl. fee
  const gross = Math.abs(t.qty) * t.price;
  return String(t.side).toLowerCase() === "buy" ? gross + (t.fee || 0) : gross - (t.fee || 0);
}
function syncTradeCash(trade) {   // create/replace the cash movement linked to a trade
  STATE.cash = (STATE.cash || []).filter(e => e.tradeId !== trade.id);
  if (trade.settle) {
    const isBuy = String(trade.side).toLowerCase() === "buy";
    STATE.cash.push({
      date: trade.date, ccy: trade.ccy, amount: nativeTotal(trade) * (isBuy ? -1 : 1),
      kind: isBuy ? "buy" : "sell", note: `${trade.side} ${fmtQty(Math.abs(trade.qty))} ${trade.asset}`,
      tradeId: trade.id,
    });
  }
}
const MASK = "****";                       // mode « Hidden » : montants, quantités et prix de revient masqués, pourcentages visibles
const priv = s => VIEW.hide ? MASK : s;
function moneyIn(amount, ccy, dp = 2) {   // format an amount in a specific currency
  if (VIEW.hide) return MASK;
  const neg = amount < 0;
  return (neg ? "-" : "") + ccySym(ccy) + Math.abs(amount).toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
}

function money(usd, opts = {}) {
  if (usd == null || isNaN(usd)) return "—";
  if (VIEW.hide) return MASK;
  const v = toCcy(usd);
  const neg = v < 0;
  const abs = Math.abs(v);
  const dp = opts.dp != null ? opts.dp : (abs < 100 && opts.small ? 2 : 0);
  const s = abs.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
  return (neg ? "-" : (opts.sign ? "+" : "")) + SYM() + s;
}
function fmtPrice(usd) {
  if (usd == null || isNaN(usd)) return "—";
  const v = toCcy(usd);
  let dp = v >= 1000 ? 2 : v >= 1 ? 2 : v >= 0.01 ? 4 : 6;
  return SYM() + v.toLocaleString("en-US", { minimumFractionDigits: dp, maximumFractionDigits: dp });
}
function fmtQty(q) {
  if (VIEW.hide) return MASK;
  const a = Math.abs(q);
  const dp = a >= 1000 ? 2 : a >= 1 ? 4 : 6;
  return q.toLocaleString("en-US", { minimumFractionDigits: 0, maximumFractionDigits: dp });
}
function pct(v, withSign = true) {
  if (v == null || isNaN(v)) return "—";
  return (withSign && v > 0 ? "+" : "") + (v * 100).toFixed(2) + "%";
}
const cls = (v) => v > EPS ? "pos" : v < -EPS ? "neg" : "muted";
function toast(msg, isErr = false) {
  let t = $("#toast"); if (!t) { t = el("div", "toast"); t.id = "toast"; document.body.appendChild(t); }
  t.textContent = msg; t.className = "toast show" + (isErr ? " err" : "");
  clearTimeout(t._t); t._t = setTimeout(() => t.className = "toast", 2600);
}
const BADGE_OVERRIDE = { "Revolut Robo (ETF basket)": "ROBO" };
const initials = (name) => {
  if (BADGE_OVERRIDE[name]) return BADGE_OVERRIDE[name];
  const n = String(name).trim();
  if (/^[A-Za-z0-9.]{1,5}$/.test(n)) return n.toUpperCase();          // already a ticker: NOW, COIN, BTC
  const m = metaFor(name);
  if (m.sym) return m.sym.replace(/USDT$|USD$/, "").slice(0, 4).toUpperCase();   // pair symbol → strip quote ccy
  const words = n.replace(/[^A-Za-z0-9 ]/g, "").split(/\s+/).filter(Boolean);
  if (words.length === 1) return words[0].slice(0, 4).toUpperCase();
  return words.map(w => w[0]).join("").slice(0, 4).toUpperCase();
};

/* ============================ FIFO engine ============================ */
function computePortfolio(priceMap) {
  const byAsset = {};
  const order = STATE.trades.map((t, i) => i)
    .sort((a, b) => STATE.trades[a].date < STATE.trades[b].date ? -1
      : STATE.trades[a].date > STATE.trades[b].date ? 1 : a - b);

  for (const i of order) {
    const t = STATE.trades[i];
    const a = t.asset;
    if (!byAsset[a]) byAsset[a] = { asset: a, cls: metaFor(a).cls, lots: [], venues: new Set(),
      buyQty: 0, buyCost: 0, sellQty: 0, sellProceeds: 0, costConsumed: 0 };
    const A = byAsset[a];
    A.venues.add(t.venue);
    const qty = Math.abs(t.qty);
    if (String(t.side).toLowerCase() === "buy") {
      const usd = Math.abs(t.totalUSD);
      A.lots.push([qty, usd / qty]);          // [qty, costPerUnitUSD incl fees]
      A.buyQty += qty; A.buyCost += usd;
    } else {
      const proceeds = Math.abs(t.totalUSD);
      let rem = qty, consumed = 0;
      while (rem > EPS && A.lots.length) {
        const lot = A.lots[0];
        const take = Math.min(rem, lot[0]);
        consumed += take * lot[1];
        lot[0] -= take; rem -= take;
        if (lot[0] <= EPS) A.lots.shift();
      }
      A.sellQty += qty; A.sellProceeds += proceeds; A.costConsumed += consumed;
    }
  }

  const open = [], realizedRows = [];
  const totals = { mv: 0, cost: 0, upl: 0, realizedAll: 0, day: 0 };
  const byClass = { stock: { mv: 0, cost: 0, upl: 0 }, crypto: { mv: 0, cost: 0, upl: 0 } };

  for (const a in byAsset) {
    const A = byAsset[a];
    const realized = A.sellProceeds - A.costConsumed;
    totals.realizedAll += realized;
    const openQty = A.lots.reduce((s, l) => s + l[0], 0);
    const openCost = A.lots.reduce((s, l) => s + l[0] * l[1], 0);
    const venues = [...A.venues].join(", ");
    const stillOpen = openQty > EPS;

    if (stillOpen) {
      const pinfo = priceMap[a] || {};
      const price = pinfo.price ?? 0;
      const mv = openQty * price;
      const upl = mv - openCost;
      let day = 0;
      if (pinfo.changePct != null) day = mv - mv / (1 + pinfo.changePct / 100);
      else if (pinfo.prevClose != null) day = openQty * (price - pinfo.prevClose);
      open.push({ asset: a, cls: A.cls, qty: openQty, cost: openCost, avg: openCost / openQty,
        price, status: pinfo.status || "none", changePct: pinfo.changePct, mv, upl,
        // coût nul (equity attribuée : BSPCE, RSU) → le rendement n'est pas 0 %, il est indéfini
        ret: openCost ? upl / openCost : null, realized, venues, day });
      totals.mv += mv; totals.cost += openCost; totals.upl += upl; totals.day += day;
      byClass[A.cls].mv += mv; byClass[A.cls].cost += openCost; byClass[A.cls].upl += upl;
    }
    // Realized row for EVERY asset you've sold any of — fully closed OR trimmed.
    // Uses FIFO-matched sold lots, so the column sums exactly to Realized P&L.
    if (A.sellQty > EPS) {
      realizedRows.push({ asset: a, cls: A.cls, qty: A.sellQty, avgBuy: A.costConsumed / A.sellQty,
        cost: A.costConsumed, avgSell: A.sellProceeds / A.sellQty, proceeds: A.sellProceeds,
        realized, ret: A.costConsumed ? realized / A.costConsumed : null, venues, stillOpen });
    }
  }
  open.sort((a, b) => b.mv - a.mv);
  realizedRows.sort((a, b) => b.realized - a.realized);
  return { open, realized: realizedRows, totals, byClass };
}

/* ============================ Live prices ============================ */
function heldAssets() {   // assets with an open position
  const set = new Set();
  const net = {};
  for (const t of STATE.trades) {
    net[t.asset] = (net[t.asset] || 0) + (String(t.side).toLowerCase() === "buy" ? Math.abs(t.qty) : -Math.abs(t.qty));
  }
  for (const a in net) if (net[a] > EPS) set.add(a);
  return [...set];
}
// Un prix manuel est saisi dans la devise de cotation de l'actif (STATE.manualCcy, USD par défaut). Un prix en euros est
// converti au taux du jour : sinon un actif coté en EUR resterait figé au taux de change du jour de la saisie.
const manualUSD = a => STATE.manualPrices[a] * ((STATE.manualCcy || {})[a] === "EUR" ? FX() : 1);
function buildPriceMap() {
  const map = {};
  for (const a in STATE.manualPrices) map[a] = { price: manualUSD(a), status: "manual" };
  for (const a in STATE.livePrices) {
    const lp = STATE.livePrices[a];
    map[a] = { price: lp.price * multFor(a), status: "live", changePct: lp.changePct, prevClose: lp.prevClose, ts: lp.ts };
  }
  // manual-source assets always use manual price (never overwritten by stale live)
  for (const a in ASSET_META) {
    if (metaFor(a).src === "manual" && STATE.manualPrices[a] != null)
      map[a] = { price: manualUSD(a), status: "manual" };
  }
  return map;
}

async function fetchJSON(url, opts) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!r.ok) throw new Error(r.status);
    return await r.json();
  } finally { clearTimeout(t); }
}
async function fetchText(url, opts) {
  const ctrl = new AbortController();
  const t = setTimeout(() => ctrl.abort(), 9000);
  try {
    const r = await fetch(url, { ...opts, signal: ctrl.signal });
    if (!r.ok) throw new Error(r.status);
    return await r.text();
  } finally { clearTimeout(t); }
}

async function refreshPrices() {
  const held = heldAssets();
  const btn = $("#refreshBtn"); if (btn) btn.disabled = true;
  setStatus("spin", "Fetching live prices…");
  const now = Date.now();
  let liveCount = 0, errors = [];

  // ---- Crypto: CoinGecko (batched, no key) ----
  const cryptoAssets = held.filter(a => metaFor(a).src === "coingecko");
  const cgId = a => metaFor(a).id || metaFor(a).sym;   // built-ins use .id, user assets use .sym
  if (cryptoAssets.length) {
    const ids = [...new Set(cryptoAssets.map(cgId).filter(Boolean))].join(",");
    try {
      const d = await fetchJSON(`https://api.coingecko.com/api/v3/simple/price?ids=${ids}&vs_currencies=usd&include_24hr_change=true`);
      for (const a of cryptoAssets) {
        const row = d[cgId(a)];
        if (row && row.usd) {
          STATE.livePrices[a] = { price: row.usd, changePct: row.usd_24h_change, prevClose: null, ts: now };
          liveCount++;
        }
      }
    } catch (e) { errors.push("crypto"); }
  }

  // ---- FX: EUR→USD ----
  try {
    const fx = await fetchJSON("https://api.frankfurter.dev/v1/latest?base=EUR&symbols=USD");   // .app host lost CORS
    if (fx && fx.rates && fx.rates.USD) STATE.fxEURUSD = fx.rates.USD;
  } catch (e) {
    try {
      const fx2 = await fetchJSON("https://open.er-api.com/v6/latest/EUR");
      if (fx2 && fx2.rates && fx2.rates.USD) STATE.fxEURUSD = fx2.rates.USD;
    } catch (e2) {}
  }

  // ---- Stocks: Finnhub (needs key) ----
  const key = (STATE.settings.finnhubKey || "").trim();
  const stockAssets = held.filter(a => metaFor(a).src === "finnhub");
  if (stockAssets.length) {
    if (!key) {
      errors.push("stocks (no API key)");
    } else {
      const results = await Promise.allSettled(stockAssets.map(a =>
        fetchJSON(`https://finnhub.io/api/v1/quote?symbol=${encodeURIComponent(metaFor(a).sym)}&token=${key}`)
          .then(d => ({ a, d }))
      ));
      for (const r of results) {
        if (r.status === "fulfilled" && r.value.d && r.value.d.c > 0) {
          const { a, d } = r.value;
          STATE.livePrices[a] = { price: d.c, changePct: d.dp, prevClose: d.pc, ts: now };
          liveCount++;
        }
      }
      if (results.some(r => r.status === "rejected")) errors.push("some stocks");
    }
  }

  // ---- MEXC tokenized stocks (CORS-blocked → via proxy; falls back to manual on failure) ----
  const mexcAssets = held.filter(a => metaFor(a).src === "mexc");
  if (mexcAssets.length) {
    const proxies = u => [`https://corsproxy.io/?url=${encodeURIComponent(u)}`, `https://r.jina.ai/${u}`];
    const rs = await Promise.allSettled(mexcAssets.map(async a => {
      const sym = metaFor(a).sym;
      const target = `https://api.mexc.com/api/v3/ticker/price?symbol=${encodeURIComponent(sym)}`;
      let raw = null;
      for (const url of proxies(target)) {
        try {
          const txt = await fetchText(url);
          try { raw = parseFloat(JSON.parse(txt).price); }
          catch (e) { const mm = txt.match(/"price"\s*:\s*"?([\d.]+)/); if (mm) raw = parseFloat(mm[1]); }
          if (raw > 0) break;
        } catch (e) { /* try next proxy */ }
      }
      if (!(raw > 0)) throw new Error(sym);
      STATE.livePrices[a] = { price: raw, changePct: null, prevClose: null, ts: now };
      liveCount++;
    }));
    if (rs.some(r => r.status === "rejected")) errors.push("MEXC");
  }

  // ---- on-chain wallets (live, no key) ----
  if ((STATE.wallets || []).length) {
    STATE.liveWallets = STATE.liveWallets || {};
    const rs = await Promise.allSettled((STATE.wallets).map(async w => {
      if (w.kind === "hyperliquid") STATE.liveWallets[w.address] = await fetchHyperliquid(w.address);
      else if (w.kind === "solana" || w.kind === "ethereum" || w.kind === "bitcoin")
        STATE.liveWallets[w.address] = await fetchChainWallet(w);
    }));
    if (rs.some(r => r.status === "rejected")) errors.push("wallets");
    try { autoReconcileLST(); } catch (e) { /* best-effort */ }
  }

  STATE.lastRefresh = now;
  saveLocal();   // local only — live prices aren't in the backup, so don't push (and don't race) on every refresh
  render();
  if (btn) btn.disabled = false;
  if (errors.length) toast(`Updated ${liveCount} prices · missing: ${errors.join(", ")}`, true);
  else if (liveCount) toast(`Updated ${liveCount} live prices`);
}

/* ============================ Rendering ============================ */
function setStatus(dotClass, text) {
  const line = $("#statusLine");
  if (!line) return;
  line.innerHTML = `<span class="dot ${dotClass}"></span><span class="st">${text}</span>`;
}
function refreshStatusText() {
  const key = (STATE.settings.finnhubKey || "").trim();
  const when = STATE.lastRefresh ? new Date(STATE.lastRefresh).toLocaleString("en-GB", { hour: "2-digit", minute: "2-digit", day: "2-digit", month: "short" }) : "never";
  const parts = [`Updated ${when}`, "Crypto: CoinGecko live", key ? "Stocks: Finnhub live" : "Stocks: manual (add Finnhub key in ⚙)"];
  setStatus(STATE.lastRefresh ? "live" : "", parts.join(" · "));
}

function render() {
  const map = buildPriceMap();
  const P = computePortfolio(map);
  recordSnapshot(P);
  renderKPIs(P);
  renderCash(P);
  renderSavings();
  renderWallets();
  renderLoans();
  renderAllocation(P);
  renderWatchlist(P);
  renderSparkline();
  renderHoldings(P);
  renderClosed(P);
  renderLog();
  renderTabCounts(P);
  refreshStatusText();
  if (VIEW.page === "spending") renderSpending();
}

let LIVE_TOTAL = 0;   // valeur totale du dernier rendu (sert au poids de chaque ligne de la watchlist)
function renderKPIs(P) {
  const t = P.totals;
  const cashUSD = totalCashUSD();
  const ST = savingsTotals(), WT = walletTotals(), I = interestTotals();
  const savUSD = ST.usd, walUSD = WT.usd;
  const debtUSD = loansTotalUSD();
  const totalValue = t.mv + cashUSD + savUSD + walUSD - debtUSD;       // patrimoine net : les prêts sont déduits
  LIVE_TOTAL = totalValue + debtUSD;                                   // poids de la watchlist : rapportés aux actifs
  const walPnl = WT.hasPnl ? WT.pnl : 0;
  const totalPL = t.upl + t.realizedAll + walPnl;
  const dayPct = (t.mv - t.day) ? t.day / (t.mv - t.day) : 0;

  /* ---- en-tête du graphique : bascule valeur totale / P&L (réalisé + latent) ---- */
  const pnlView = VIEW.chartMode === "pnl", ru = t.upl + t.realizedAll;
  $("#heroCard").innerHTML = `
    <div class="seg seg-mini hv-mode" id="chartMode">
      <button data-mode="value" class="${pnlView ? "" : "active"}">Net worth</button>
      <button data-mode="pnl" class="${pnlView ? "active" : ""}">Total P&amp;L</button>
    </div>` + (pnlView ? `
    <div class="hv-val ${cls(ru)}">${money(ru, { sign: true })}</div>
    <div class="hv-chg num">
      <span class="${cls(t.realizedAll)}">${money(t.realizedAll, { sign: true })}<span class="k">realized</span></span>
      <span class="${cls(t.upl)}">${money(t.upl, { sign: true })}<span class="k">unrealized</span></span>
      ${walPnl ? `<span class="muted hv-note">wallet P&amp;L not included</span>` : ""}
    </div>` : `
    <div class="hv-val">${money(totalValue)}</div>
    <div class="hv-chg num">
      ${t.day ? `<span class="${cls(t.day)}">${money(t.day, { sign: true })} (${pct(dayPct)})<span class="k">today</span></span>` : `<span class="muted">No live move yet</span>`}
      <span class="${cls(totalPL)}">${money(totalPL, { sign: true })}<span class="k">all-time P&amp;L</span></span>
      ${debtUSD > 0.5 ? `<span class="muted hv-note">after ${money(debtUSD)} of loans</span>` : ""}
    </div>`);
  $$("#chartMode button").forEach(b => b.onclick = () => {
    VIEW.chartMode = b.dataset.mode;
    try { localStorage.setItem("wealth_chart", VIEW.chartMode); } catch (e) {}
    render();
  });

  /* ---- bande d'indicateurs ---- */
  const cells = [];
  const kpi = (label, valHtml, sub) => cells.push(`<div class="kpi"><div class="label">${label}</div><div class="val">${valHtml}</div>${sub ? `<div class="sub">${sub}</div>` : ""}</div>`);
  kpi("Today",
    t.day ? `<span class="${cls(t.day)}">${money(t.day, { sign: true })}</span>` : `<span class="muted">—</span>`,
    t.day ? `<span class="${cls(t.day)}">${pct(dayPct)}</span> · live-priced assets` : "no live move yet");
  kpi("Total P&amp;L", `<span class="${cls(totalPL)}">${money(totalPL, { sign: true })}</span>`,
    `U ${money(t.upl, { sign: true })} · R ${money(t.realizedAll, { sign: true })}${walPnl ? ` · W ${money(walPnl, { sign: true })}` : ""}`);
  kpi("Unrealized", `<span class="${cls(t.upl)}">${money(t.upl, { sign: true })}</span>`,
    `<span class="${cls(t.upl)}">${pct(t.cost ? t.upl / t.cost : 0)}</span> on ${money(t.cost)} cost`);
  kpi("Realized", `<span class="${cls(t.realizedAll)}">${money(t.realizedAll, { sign: true })}</span>`,
    `${P.realized.length} sold position${P.realized.length === 1 ? "" : "s"}`);
  if (WT.count) kpi("Wallet P&amp;L", `<span class="${cls(walPnl)}">${money(walPnl, { sign: true })}</span>`, "Hyperliquid · live");
  const SY = stakingRows(), sy = SY.reduce((a, r) => a + r.yieldUSD, 0);
  if (SY.length) kpi("Staking yield", `<span class="${cls(sy)}">${money(sy, { sign: true })}</span>`,
    SY.map(r => `${r.asset} ${((r.ratioNow / r.ratioEntry - 1) * 100).toFixed(2)}%`).join(" · "));
  if (debtUSD > 0.5) { const LR = loanRows().filter(r => r.balance > 0.005);
    kpi("Loans", `<span class="neg">${money(-debtUSD)}</span>`, LR.map(r => `${moneyIn(Number(r.L.payment), r.L.ccy || "EUR", 2)}/mo at ${(Number(r.L.rate) * 100).toFixed(2)}%`).join(" · ")); }
  if (I.received || I.paid) kpi("Net interest", `<span class="${cls(I.net)}">${money(I.net, { sign: true })}</span>`,
    `<span class="pos">+${money(I.received)}</span> · <span class="neg">−${money(I.paid)}</span>`);
  const box = $("#stats");
  box.style.setProperty("--n", cells.length);
  box.innerHTML = cells.join("");
}

/* ============================ Wallets panel ============================ */
const shortAddr = a => a ? a.slice(0, 6) + "…" + a.slice(-4) : "";
function renderWallets() {
  const box = $("#walletsPanel"); if (!box) return;
  const ws = STATE.wallets || [];
  if (!ws.length) {
    box.innerHTML = `<div class="panel-head"><h2>Wallets</h2>
      <button class="btn primary" id="walAdd">＋ Add wallet</button></div>
      <div class="muted" style="font-size:.85rem;padding:6px 0">Track an on-chain wallet live — Hyperliquid needs no API key.</div>`;
    $("#walAdd", box).onclick = () => walletModal();
    return;
  }
  const T = walletTotals();
  const cards = ws.map((w, i) => {
    const d = (STATE.liveWallets || {})[w.address];
    const val = d && isFinite(d.value) ? d.value : (isFinite(w.manualValue) ? Number(w.manualValue) : null);
    const dot = d ? `<span class="pdot live"></span>` : `<span class="pdot manual"></span>`;
    const hold = (d && !d.chain) ? (d.holdings || []).filter(h => h.usd > 0.5)
      .sort((a, b) => b.usd - a.usd).slice(0, 4)
      .map(h => `${fmtQty(h.qty)} ${h.coin}`).join(" · ") : "";
    const posHtml = (!d || d.chain) ? ""
      : ((d.positions || []).length
        ? `<span>${d.positions.map(p => `<span class="${cls(p.upnl)}">${p.coin} ${p.szi > 0 ? "long" : "short"}${p.value ? " " + money(p.value) : ""} ${money(p.upnl, { sign: true })}</span>`).join(" · ")}</span>`
        : `<span class="muted">no open positions</span>`);
    const KINDLBL = { hyperliquid: "Hyperliquid", solana: "Solana", ethereum: "Ethereum", bitcoin: "Bitcoin", manual: "manual" };
    const verify = (d && d.chain && (d.holdings || []).length) ? d.holdings.map(h => {
      if (/^(USDC|USDT)$/.test(h.coin)) {
        const cb = cashBalances()[h.coin] || 0;
        if (h.usd < 1 && cb < 1) return "";
        return Math.abs(h.qty - cb) <= Math.max(cb * 0.005, 1)
          ? `<span class="pos">✓ ${h.coin}: matches the ${moneyIn(cb, h.coin, 0)} cash</span>`
          : `<span class="neg">⚠ ${h.coin}: on-chain ${fmtQty(h.qty)} vs ${moneyIn(cb, h.coin, 0)} in cash</span>`;
      }
      const tq = trackedQty(h.track || h.coin);                             // HYPE·HyperEVM ↔ HYPERLIQUID
      if (Math.abs(tq) < 1e-9 && h.usd < 1) return "";                     // poussière non suivie
      // Rien à rapprocher : ce n'est pas un écart de suivi, juste un solde hors trade log.
      if (Math.abs(tq) < 1e-9) return `<span class="muted">◦ ${h.coin}: ${fmtQty(h.qty)} on-chain, hors trade log (${money(h.usd)})</span>`;
      // 0.5% en quantité, mais jamais moins que ~$2 : sur un reliquat de gas (0.011 ETH),
      // une tolérance purement relative est plus serrée que la dérive normale des frais réseau.
      const px = h.qty ? h.usd / h.qty : 0;
      const tol = Math.max(Math.abs(tq) * 0.005, 1e-6, px > 0 ? 2 / px : 0);
      return Math.abs(h.qty - tq) <= tol
        ? `<span class="pos">✓ ${h.coin}: matches the ${fmtQty(tq)} tracked</span>`
        : `<span class="neg">⚠ ${h.coin}: on-chain ${fmtQty(h.qty)} vs ${fmtQty(tq)} tracked</span>`;
    }).filter(Boolean).join("<br>") : "";
    return `<div class="sav-card">
      <div class="sav-top">
        <span class="sav-name">${dot} ${w.name}${w.counted === false ? ` <span class="mini-tag" title="Verifies positions already tracked in the trade log — not added to Total Value">watch-only</span>` : ""}</span>
        <span class="sav-rate">${KINDLBL[w.kind] || w.kind}</span>
      </div>
      <div class="sav-val num">${val == null ? "—" : money(val)}
        ${d && isFinite(d.netPnl) ? `<span class="wal-pnl ${cls(d.netPnl)}">${money(d.netPnl, { sign: true })}</span>` : ""}</div>
      <div class="sav-meta">
        ${d ? (d.chain ? `<span>${(d.holdings || []).map(h => `${fmtQty(h.qty)} ${h.coin} @ ${fmtPrice(h.px)}`).join(" · ") || "empty"}</span>` : `<span>spot ${money(d.spot)} · perps ${money(d.perps)}</span>`) : `<span class="muted">not fetched yet — hit ↻</span>`}
        ${verify ? `<span>${verify}</span>` : ""}
        ${d && isFinite(d.realized) ? `<span class="muted">realized <span class="${cls(d.realized)}">${money(d.realized, { sign: true })}</span> · fees ${money(d.fees)} · funding <span class="${cls(d.funding)}">${money(d.funding, { sign: true })}</span>${d.upnl ? ` · unreal. <span class="${cls(d.upnl)}">${money(d.upnl, { sign: true })}</span>` : ""}</span>` : ""}
        ${d && d.fillCount ? `<span class="muted">${d.fillCount} fills</span>` : ""}
        ${hold ? `<span class="muted">${hold}</span>` : ""}
        ${posHtml}
        <span class="muted" title="${w.address}">${shortAddr(w.address)}</span>
      </div>
      <div class="sav-actions">
        <button class="btn tiny" data-waledit="${i}">Edit</button>
        <button class="btn tiny" data-waldel="${i}">Delete</button>
      </div>
    </div>`;
  }).join("");
  const hasChain = ws.some(w => w.kind === "solana" || w.kind === "ethereum" || w.kind === "bitcoin");
  box.innerHTML = `<div class="panel-head"><h2>Wallets <span class="tag">${money(T.usd)}</span></h2>
      <button class="btn primary" id="walAdd">＋ Add wallet</button></div>
    <div class="sav-grid">${cards}</div>
    ${hasChain ? `<div class="muted" style="font-size:.76rem;margin-top:12px">Liquid-staking conversions (SOL→JitoSOL, ETH→stETH…) detected on-chain are logged automatically.</div>` : ""}`;
  $("#walAdd", box).onclick = () => walletModal();
}

function walletModal(editIdx = null) {
  const w = editIdx != null ? STATE.wallets[editIdx] : { name: "", address: "", kind: "hyperliquid" };
  const m = el("div", "modal");
  m.innerHTML = `<h3>${editIdx != null ? "Edit" : "Add"} wallet <button class="x">&times;</button></h3>
    <div class="form-grid">
      <div class="field"><label>Label</label><input id="w_name" value="${(w.name || "").replace(/"/g, "&quot;")}" placeholder="Fun trading wallet"></div>
      <div class="field"><label>Network</label><select id="w_kind">
        <option value="hyperliquid"${w.kind === "hyperliquid" ? " selected" : ""}>Hyperliquid (live, no key)</option>
        <option value="solana"${w.kind === "solana" ? " selected" : ""}>Solana (live, no key)</option>
        <option value="ethereum"${w.kind === "ethereum" ? " selected" : ""}>Ethereum (live, no key)</option>
        <option value="bitcoin"${w.kind === "bitcoin" ? " selected" : ""}>Bitcoin (live, no key)</option>
        <option value="manual"${w.kind === "manual" ? " selected" : ""}>Manual value</option></select></div>
      <div class="field full"><label>Address</label><input id="w_addr" value="${w.address || ""}" placeholder="0x… / base58 / bc1…" spellcheck="false"></div>
      <label class="settle-row full"><input type="checkbox" id="w_counted"${w.counted !== false ? " checked" : ""}>
        <span>Count in <b>Total Value</b> — untick for watch-only (coins already tracked as positions in the trade log)</span></label>
      <div class="field full" id="w_manualbox" style="display:${w.kind === "manual" ? "" : "none"}">
        <label>Value (USD)</label><input id="w_val" type="number" step="any" value="${w.manualValue || 0}"></div>
      <div class="computed full"><span class="muted">Live check</span><span id="w_test" class="num muted">—</span></div>
    </div>
    <div class="modal-actions">
      <button class="btn" id="w_cancel">Cancel</button>
      <button class="btn" id="w_check">Test</button>
      <button class="btn primary" id="w_ok">${editIdx != null ? "Save changes" : "Add wallet"}</button>
    </div>`;
  const back = openModal(m); const close = () => back.remove();
  m.querySelector(".x").onclick = close; $("#w_cancel", m).onclick = close;
  $("#w_kind", m).onchange = () => {
    const k = $("#w_kind", m).value;
    $("#w_manualbox", m).style.display = k === "manual" ? "" : "none";
    if (editIdx == null) $("#w_counted", m).checked = !(k === "solana" || k === "ethereum" || k === "bitcoin");   // chaînes = déjà suivies en positions
  };
  $("#w_check", m).onclick = async () => {
    const addr = $("#w_addr", m).value.trim(), kind = $("#w_kind", m).value;
    const re = ADDR_RE[kind];
    if (re && !re.test(addr)) return void ($("#w_test", m).textContent = "invalid " + kind + " address");
    $("#w_test", m).textContent = "checking…";
    try {
      const d = kind === "hyperliquid" ? await fetchHyperliquid(addr) : await fetchChainWallet({ kind, address: addr });
      $("#w_test", m).innerHTML = `<span class="pos">${money(d.value)}</span> <span class="muted">${d.chain ? (d.holdings || []).map(h => `${fmtQty(h.qty)} ${h.coin}`).join(" · ") : `spot ${money(d.spot)} · perps ${money(d.perps)}`}</span>`;
    } catch (e) { $("#w_test", m).textContent = "failed: " + e.message.slice(0, 60); }
  };
  $("#w_ok", m).onclick = () => {
    const addr = $("#w_addr", m).value.trim();
    const kind = $("#w_kind", m).value;
    if (kind !== "manual" && !(ADDR_RE[kind] || /^.{6,}$/).test(addr)) return toast("Enter a valid " + kind + " address", true);
    const rec = { id: w.id || uid(), name: $("#w_name", m).value.trim() || "Wallet", address: addr, kind,
      counted: $("#w_counted", m).checked };
    if (kind === "manual") rec.manualValue = parseFloat($("#w_val", m).value) || 0;
    STATE.wallets = STATE.wallets || [];
    if (editIdx != null) STATE.wallets[editIdx] = rec; else STATE.wallets.push(rec);
    saveState(); render(); close(); toast(editIdx != null ? "Wallet updated" : "Wallet added");
    refreshPrices();
  };
}
function deleteWallet(i) {
  const w = (STATE.wallets || [])[i]; if (!w) return;
  if (!confirm(`Stop tracking "${w.name}"?`)) return;
  STATE.wallets.splice(i, 1); saveState(); render(); toast("Wallet removed");
}

/* ============================ Savings panel ============================ */
function renderSavings() {
  const box = $("#savingsPanel"); if (!box) return;
  const rows = savingsRows();
  const T = savingsTotals();
  if (!rows.length) {
    box.innerHTML = `<div class="panel-head"><h2>Savings</h2>
      <button class="btn primary" id="savAdd">＋ Add account</button></div>
      <div class="muted" style="font-size:.85rem;padding:6px 0">No savings accounts yet — add a PEL, Livret, or Revolut savings pocket.</div>`;
    $("#savAdd", box).onclick = () => savingsModal();
    return;
  }
  const cards = rows.map((r, i) => {
    const a = r.acc, ccy = a.ccy || "EUR";
    const compLabel = a.compound === "daily" ? "daily" : "annual";
    return `<div class="sav-card">
      <div class="sav-top">
        <span class="sav-name">${a.name}</span>
        <span class="sav-rate">${(Number(a.rate) * 100).toFixed(2)}%<span class="muted"> ${compLabel}</span></span>
      </div>
      <div class="sav-val num">${moneyIn(r.value, ccy, 2)}</div>
      <div class="sav-meta">
        ${Number(a.monthly) ? `<span>+${moneyIn(Number(a.monthly), ccy, 0)}/mo on the 1st</span>` : `<span class="muted">no recurring</span>`}
        <span class="pos">+${moneyIn(r.interest, ccy, 2)} interest</span>
        ${r.pending > 0.005 ? `<span class="muted">incl. ${moneyIn(r.pending, ccy, 2)} accrued — credited at year end</span>` : ""}
      </div>
      <div class="sav-actions">
        <button class="btn tiny" data-savedit="${i}">Edit</button>
        <button class="btn tiny" data-savdel="${i}">Delete</button>
      </div>
    </div>`;
  }).join("");
  box.innerHTML = `<div class="panel-head"><h2>Savings <span class="tag">${money(T.usd)}</span></h2>
      <button class="btn primary" id="savAdd">＋ Add account</button></div>
    <div class="sav-grid">${cards}</div>
    <div class="muted" style="font-size:.78rem;margin-top:12px">
      Balances project forward automatically: contributions post on the 1st, interest accrues daily.
      Next contribution: <b>${nextFirstOfMonth()}</b>.
    </div>`;
  $("#savAdd", box).onclick = () => savingsModal();
}

function savingsModal(editIdx = null) {
  const a = editIdx != null ? STATE.savings[editIdx]
    : { name: "", ccy: "EUR", rate: 0.02, compound: "daily", monthly: 0,
        anchorDate: new Date().toISOString().slice(0, 10), anchorBalance: 0 };
  const m = el("div", "modal");
  m.innerHTML = `<h3>${editIdx != null ? "Edit" : "Add"} savings account <button class="x">&times;</button></h3>
    <div class="form-grid">
      <div class="field"><label>Name</label><input id="s_name" value="${(a.name || "").replace(/"/g, "&quot;")}" placeholder="PEL, Revolut Savings…"></div>
      <div class="field"><label>Currency</label><select id="s_ccy">${CCYS.map(c => `<option${c === (a.ccy || "EUR") ? " selected" : ""}>${c}</option>`).join("")}</select></div>
      <div class="field"><label>Interest rate (% per year)</label><input id="s_rate" type="number" step="any" value="${(Number(a.rate) * 100).toFixed(3).replace(/0+$/, "").replace(/\.$/, "")}"></div>
      <div class="field"><label>Interest paid</label><select id="s_comp">
        <option value="daily"${a.compound === "daily" ? " selected" : ""}>Daily (compounds)</option>
        <option value="annual"${a.compound === "annual" ? " selected" : ""}>Yearly (at year end)</option></select></div>
      <div class="field"><label>Monthly deposit (on the 1st)</label><input id="s_monthly" type="number" step="any" value="${Number(a.monthly) || 0}"></div>
      <div class="field"><label>Balance today</label><input id="s_bal" type="number" step="any" value="${Number(a.anchorBalance) || 0}"></div>
      <div class="field"><label>Interest earned so far</label><input id="s_earned" type="number" step="any" value="${Number(a.anchorInterest) || 0}">
        <div class="hint">Interest this account has already paid you (included in the balance)</div></div>
      <div class="field"><label>…of which not yet credited</label><input id="s_pend" type="number" step="any" value="${Number(a.anchorPending) || 0}">
        <div class="hint">Leave 0 unless the balance excludes it (some PELs show it separately)</div></div>
      <div class="field full"><label>Balance as of date</label><input id="s_date" type="date" value="${a.anchorDate}">
        <div class="hint">The app projects forward from this date — deposits and interest are added automatically.</div></div>
      <div class="computed full"><span class="muted">Projected value today</span><span id="s_proj" class="num">—</span></div>
    </div>
    <div class="modal-actions">
      <button class="btn" id="s_cancel">Cancel</button>
      <button class="btn primary" id="s_ok">${editIdx != null ? "Save changes" : "Add account"}</button>
    </div>`;
  const back = openModal(m); const close = () => back.remove();
  m.querySelector(".x").onclick = close; $("#s_cancel", m).onclick = close;
  const read = () => ({
    id: a.id || uid(), name: $("#s_name", m).value.trim() || "Savings",
    ccy: $("#s_ccy", m).value, rate: (parseFloat($("#s_rate", m).value) || 0) / 100,
    compound: $("#s_comp", m).value, monthly: parseFloat($("#s_monthly", m).value) || 0,
    anchorDate: $("#s_date", m).value, anchorBalance: parseFloat($("#s_bal", m).value) || 0,
    anchorPending: parseFloat($("#s_pend", m).value) || 0,
    anchorInterest: parseFloat($("#s_earned", m).value) || 0,
  });
  const preview = () => {
    const acc = read(), r = savingsProject(acc, new Date().toISOString().slice(0, 10));
    $("#s_proj", m).textContent = `${moneyIn(r.value, acc.ccy, 2)}  (+${moneyIn(r.interest, acc.ccy, 2)} interest)`;
  };
  ["s_rate", "s_comp", "s_monthly", "s_bal", "s_pend", "s_earned", "s_date", "s_ccy"].forEach(id => { $("#" + id, m).oninput = preview; $("#" + id, m).onchange = preview; });
  preview();
  $("#s_ok", m).onclick = () => {
    const acc = read();
    STATE.savings = STATE.savings || [];
    if (editIdx != null) STATE.savings[editIdx] = acc; else STATE.savings.push(acc);
    saveState(); render(); close(); toast(editIdx != null ? "Account updated" : "Savings account added");
  };
}
function deleteSavings(i) {
  const a = (STATE.savings || [])[i]; if (!a) return;
  if (!confirm(`Delete savings account "${a.name}"?`)) return;
  STATE.savings.splice(i, 1); saveState(); render(); toast("Account removed");
}

/* ============================ Loans ============================
   {id, name, ccy, rate, payment, payDay, anchorDate, anchorBalance}. Le capital restant dû est projeté depuis un point
   connu : à chaque échéance mensuelle, les intérêts du mois s'ajoutent puis la mensualité est retirée. Après un
   remboursement anticipé, on corrige simplement le solde et sa date. Le total des prêts est déduit du patrimoine. */
function loanProject(L, todayStr) {
  const r = (Number(L.rate) || 0) / 12, pay = Number(L.payment) || 0, day = Math.min(28, Math.max(1, Number(L.payDay) || 1));
  const anchor = new Date((L.anchorDate || todayStr) + "T00:00:00Z"), today = new Date(todayStr + "T00:00:00Z");
  let bal = Number(L.anchorBalance) || 0, interest = 0;
  let next = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth(), day));
  if (next <= anchor) next = new Date(Date.UTC(anchor.getUTCFullYear(), anchor.getUTCMonth() + 1, day));
  const step = () => { const i = bal * r; bal = Math.max(0, bal + i - pay); return i; };
  while (next <= today && bal > 0.005 && pay > 0) { interest += step(); next = new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + 1, day)); }
  const balance = bal;
  let left = 0, costLeft = 0;                                         // échéances restantes si le plan est suivi jusqu'au bout
  while (bal > 0.005 && pay > bal * r && left < 1200) { costLeft += step(); left++; }
  const active = balance > 0.005 && pay > 0;
  const last = active && left ? new Date(Date.UTC(next.getUTCFullYear(), next.getUTCMonth() + left - 1, day)) : null;
  return { balance, interestPaid: interest, next: active ? next.toISOString().slice(0, 10) : null, left, costLeft, last: last ? last.toISOString().slice(0, 10) : null };
}
function loanRows() {
  const today = new Date().toISOString().slice(0, 10);
  return (STATE.loans || []).map(L => ({ L, ...loanProject(L, today) }));
}
const loansTotalUSD = () => loanRows().reduce((s, r) => s + ccyToUSD(r.balance, r.L.ccy || "EUR"), 0);
function renderLoans() {
  const box = $("#loansPanel"); if (!box) return;
  const rows = loanRows();
  const dShort = d => new Date(d + "T00:00:00Z").toLocaleDateString("en-GB", { day: "numeric", month: "short", year: "numeric", timeZone: "UTC" });
  if (!rows.length) {
    box.innerHTML = `<div class="panel-head"><h2>Loans</h2><button class="btn primary" id="loanAdd">＋ Add loan</button></div>
      <div class="muted" style="font-size:.85rem;padding:6px 0">No loan tracked. A loan you add here is deducted from your net worth.</div>`;
    $("#loanAdd", box).onclick = () => loanModal();
    return;
  }
  const cards = rows.map((r, i) => {
    const L = r.L, ccy = L.ccy || "EUR";
    return `<div class="sav-card">
      <div class="sav-top"><span class="sav-name">${L.name}</span><span class="sav-rate">${(Number(L.rate) * 100).toFixed(2)}%</span></div>
      <div class="sav-val num neg">${moneyIn(-r.balance, ccy, 2)}</div>
      <div class="sav-meta">
        ${r.next ? `<span>${moneyIn(Number(L.payment), ccy, 2)} a month, next on ${dShort(r.next)}</span>` : `<span class="pos">Paid off</span>`}
        ${r.left ? `<span class="muted">${r.left} payment${r.left > 1 ? "s" : ""} left, paid off on ${dShort(r.last)}</span>` : ""}
        ${r.costLeft > 0.005 ? `<span class="muted">${moneyIn(r.costLeft, ccy, 2)} of interest still to pay if you follow the schedule</span>` : ""}
        ${r.interestPaid > 0.005 ? `<span class="muted">${moneyIn(r.interestPaid, ccy, 2)} of interest paid since ${dShort(L.anchorDate)}</span>` : ""}
      </div>
      <div class="sav-actions">
        <button class="btn tiny" data-loanedit="${i}">Edit</button>
        <button class="btn tiny" data-loandel="${i}">Delete</button>
      </div>
    </div>`;
  }).join("");
  box.innerHTML = `<div class="panel-head"><h2>Loans <span class="tag">${money(-loansTotalUSD())}</span></h2>
      <button class="btn primary" id="loanAdd">＋ Add loan</button></div>
    <div class="sav-grid">${cards}</div>
    <div class="muted" style="font-size:.78rem;margin-top:12px">
      The amount owed follows the repayment schedule on its own and is deducted from your net worth.
      After an early repayment, edit the loan and enter the new amount owed.
    </div>`;
  $("#loanAdd", box).onclick = () => loanModal();
}
function loanModal(editIdx = null) {
  const today = new Date().toISOString().slice(0, 10);
  const L = editIdx != null ? STATE.loans[editIdx] : { name: "", ccy: "EUR", rate: 0.05, payment: 0, payDay: 1, anchorDate: today, anchorBalance: 0 };
  const m = el("div", "modal");
  m.innerHTML = `<h3>${editIdx != null ? "Edit" : "Add"} loan <button class="x">&times;</button></h3>
    <div class="form-grid">
      <div class="field"><label>Name</label><input id="l_name" value="${(L.name || "").replace(/"/g, "&quot;")}" placeholder="Personal loan, car loan…"></div>
      <div class="field"><label>Currency</label><select id="l_ccy">${["EUR", "USD"].map(c => `<option${c === (L.ccy || "EUR") ? " selected" : ""}>${c}</option>`).join("")}</select></div>
      <div class="field"><label>Interest rate (% per year)</label><input id="l_rate" type="number" step="any" value="${+(Number(L.rate) * 100).toFixed(4)}"></div>
      <div class="field"><label>Monthly payment</label><input id="l_pay" type="number" step="any" value="${Number(L.payment) || 0}"></div>
      <div class="field"><label>Amount still owed</label><input id="l_bal" type="number" step="any" value="${Number(L.anchorBalance) || 0}"></div>
      <div class="field"><label>Owed as of date</label><input id="l_date" type="date" value="${L.anchorDate || today}"></div>
      <div class="field full"><label>Payment day of the month (1 to 28)</label><input id="l_day" type="number" min="1" max="28" step="1" value="${Number(L.payDay) || 1}">
        <div class="hint">Use the nominal rate, not the APR. After an early repayment, enter the new amount owed and today's date.</div></div>
      <div class="computed full"><span class="muted">Owed today</span><span id="l_proj" class="num">—</span></div>
    </div>
    <div class="modal-actions">
      <button class="btn" id="l_cancel">Cancel</button>
      <button class="btn primary" id="l_ok">${editIdx != null ? "Save changes" : "Add loan"}</button>
    </div>`;
  const back = openModal(m); const close = () => back.remove();
  m.querySelector(".x").onclick = close; $("#l_cancel", m).onclick = close;
  const read = () => ({
    id: L.id || uid(), name: $("#l_name", m).value.trim() || "Loan", ccy: $("#l_ccy", m).value,
    rate: (parseFloat($("#l_rate", m).value) || 0) / 100, payment: parseFloat($("#l_pay", m).value) || 0,
    payDay: Math.min(28, Math.max(1, parseInt($("#l_day", m).value, 10) || 1)),
    anchorDate: $("#l_date", m).value || today, anchorBalance: parseFloat($("#l_bal", m).value) || 0,
    ...(L.note ? { note: L.note } : {}),
  });
  const preview = () => {
    const x = read(), r = loanProject(x, today);
    $("#l_proj", m).textContent = `${moneyIn(r.balance, x.ccy, 2)}${r.left ? `  (${r.left} payments left)` : x.payment > 0 && r.balance > 0.005 ? "  (payment too low to repay it)" : ""}`;
  };
  ["l_ccy", "l_rate", "l_pay", "l_bal", "l_date", "l_day"].forEach(id => { $("#" + id, m).oninput = preview; $("#" + id, m).onchange = preview; });
  preview();
  $("#l_ok", m).onclick = () => {
    const x = read();
    STATE.loans = STATE.loans || [];
    if (editIdx != null) STATE.loans[editIdx] = x; else STATE.loans.push(x);
    saveState(); render(); close(); toast(editIdx != null ? "Loan updated" : "Loan added");
  };
}
function deleteLoan(i) {
  const L = (STATE.loans || [])[i]; if (!L) return;
  if (!confirm(`Delete loan "${L.name}"? It will no longer be deducted from your net worth.`)) return;
  STATE.loans.splice(i, 1); saveState(); render(); toast("Loan removed");
}

/* ============================ Cash panel ============================ */
function renderCash(P) {
  const box = $("#cashPanel");
  if (!box) return;
  const bal = cashBalances();
  const totUSD = totalCashUSD(), BA = bankAccount();
  const chips = CCYS.map(c => `<div class="cash-chip${Math.abs(bal[c]) > 0.005 ? "" : " zero"}">
      <span class="cc">${c}</span><span class="cv num ${bal[c] < -0.005 ? "neg" : ""}">${moneyIn(bal[c], c, 2)}</span></div>`).join("");
  const tx = [...(STATE.cash || [])].map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.date < b.e.date ? 1 : a.e.date > b.e.date ? -1 : b.i - a.i).slice(0, 6);
  const kindLabel = { deposit: "Deposit", withdraw: "Withdraw", convert: "Convert", adjust: "Set balance", buy: "Buy", sell: "Sell" };
  const txHtml = tx.length ? tx.map(({ e, i }) => `<div class="cash-tx">
      <span class="k k-${e.kind}">${kindLabel[e.kind] || e.kind}</span>
      <span class="tn">${e.note || ""}</span>
      <span class="td muted">${e.date}</span>
      <span class="ta num ${e.amount < 0 ? "neg" : "pos"}">${e.amount > 0 ? "+" : ""}${moneyIn(e.amount, e.ccy, 2)}</span>
      <button class="cash-del" data-cashdel="${i}" title="Delete">${ICON.trash}</button>
    </div>`).join("") : `<div class="muted" style="padding:8px 0;font-size:.85rem">No cash transactions yet. Add your salary or set your current balance to start tracking.</div>`;

  box.innerHTML = `
    <div class="panel-head">
      <h2>Cash <span class="tag">${money(totUSD)}</span></h2>
      <div style="display:flex;gap:8px;flex-wrap:wrap">
        <button class="btn primary" id="cashDeposit">＋ Add cash</button>
        <button class="btn" id="cashWithdraw">Withdraw</button>
        <button class="btn" id="cashConvert">Convert</button>
        <button class="btn" id="cashSet">Set balance</button>
        <button class="btn" id="cashInterest">% Interest</button>
      </div>
    </div>
    <div class="cash-bals">${chips}</div>
    ${BA ? `<div class="cash-bank"><span><b>${escHtml(BA.name)}</b><small>From your Spending lines, up to ${BA.day}. Updates with each import.</small></span><span class="num">${moneyIn(BA.eur, "EUR", 2)}</span></div>` : ""}
    <div class="cash-list">${txHtml}</div>`;

  $("#cashDeposit", box).onclick = () => cashModal("deposit");
  $("#cashWithdraw", box).onclick = () => cashModal("withdraw");
  $("#cashConvert", box).onclick = () => cashModal("convert");
  $("#cashSet", box).onclick = () => cashModal("adjust");
  $("#cashInterest", box).onclick = interestModal;
}

function renderAllocation(P) {
  const stk = P.byClass.stock.mv, cry = P.byClass.crypto.mv, cash = Math.max(totalCashUSD(), 0);
  const ST = savingsTotals(), WT = walletTotals();
  const sav = Math.max(ST.usd, 0), wal = Math.max(WT.usd, 0);
  const tot = stk + cry + cash + sav + wal;
  const debt = loansTotalUSD(), nLoans = loanRows().filter(r => r.balance > 0.005).length;
  const box = $("#donut");
  if (!tot) { box.innerHTML = `<div class="empty">Nothing to show yet — add a trade or some cash.</div>`; return; }

  // barre de composition + une ligne par classe d'actifs (poids, valeur, P&L latent)
  const nStk = P.open.filter(o => o.cls === "stock").length, nCry = P.open.filter(o => o.cls === "crypto").length;
  const bal = cashBalances();
  const ccyStr = CCYS.filter(c => Math.abs(bal[c]) > 0.005).map(c => moneyIn(bal[c], c, 0)).join(" · ");
  const BA = bankAccount(), cashSub = [ccyStr, BA ? `${moneyIn(BA.eur, "EUR", 0)} current account` : ""].filter(Boolean).join(" · ");
  const pl = v => `<span class="${cls(v)}">${money(v, { sign: true })}</span>`;
  const nSav = (STATE.savings || []).length;
  const segs = [
    { nm: "Stocks & ETFs", v: stk, color: "var(--stock)", sub: `${nStk} position${nStk === 1 ? "" : "s"} · ${pl(P.byClass.stock.upl)}` },
    { nm: "Crypto", v: cry, color: "var(--crypto)", sub: `${nCry} position${nCry === 1 ? "" : "s"} · ${pl(P.byClass.crypto.upl)}` },
    { nm: "Savings", v: sav, color: "var(--savings)", sub: `${nSav} account${nSav === 1 ? "" : "s"} · <span class="pos">+${money(ST.interest)}</span> interest` },
    { nm: "Wallets", v: wal, color: "var(--wallet)", sub: WT.hasPnl ? `${WT.count} wallet${WT.count === 1 ? "" : "s"} · ${pl(WT.pnl)}` : `${WT.count} wallet${WT.count === 1 ? "" : "s"}` },
    { nm: "Cash", v: cash, color: "var(--cash)", sub: cashSub || "—" },
  ].filter(s => s.v > 0.5);
  const w = v => (v / tot * 100).toFixed(1) + "%";
  box.innerHTML = `
    <div class="comp-bar">${segs.map(s => `<span style="width:${(s.v / tot * 100).toFixed(2)}%;background:${s.color}" title="${s.nm} ${w(s.v)}"></span>`).join("")}</div>
    ${segs.map(s => `<div class="al-row"><span class="sw" style="background:${s.color}"></span>
      <span class="nm"><b>${s.nm}</b><small>${s.sub}</small></span>
      <span class="pc num">${w(s.v)}</span><span class="amt num">${money(s.v)}</span></div>`).join("")}
    <div class="al-row al-tot"><span></span><span class="nm"><b>${debt > 0.5 ? "Total assets" : "Total"}</b></span><span></span><span class="amt num">${money(tot)}</span></div>
    ${debt > 0.5 ? `<div class="al-row"><span class="sw" style="background:var(--neg)"></span><span class="nm"><b>Loans</b><small>${nLoans} loan${nLoans === 1 ? "" : "s"}, deducted</small></span><span></span><span class="amt num neg">${money(-debt)}</span></div>
    <div class="al-row al-tot"><span></span><span class="nm"><b>Net worth</b></span><span></span><span class="amt num">${money(tot - debt)}</span></div>` : ""}`;
}

/* ============================ Watchlist (colonne latérale) ============================ */
// toutes les positions ouvertes, de la plus forte hausse du jour à la plus forte baisse (vert → rouge) :
// dernier cours, valeur, poids dans le patrimoine, variation du jour. Sans cours en direct (prix manuel) = 0 %,
// donc entre les hausses et les baisses ; à variation égale, la plus grosse ligne d'abord.
function renderWatchlist(P) {
  const box = $("#watchPanel"); if (!box) return;
  const chg = o => (o.status === "live" && o.changePct != null) ? o.changePct : 0;
  const rows = [...P.open].sort((a, b) => chg(b) - chg(a) || b.mv - a.mv);
  if (!rows.length) { box.innerHTML = `<div class="panel-head"><h2>Watchlist</h2></div><div class="empty">No open positions yet.</div>`; return; }
  const tot = LIVE_TOTAL > 0 ? LIVE_TOTAL : P.totals.mv;
  box.innerHTML = `<div class="panel-head"><h2>Watchlist <span class="tag">${rows.length}</span></h2><span class="muted num">${money(P.totals.mv)}</span></div>
    <div class="wl-cols"><span>Symbol</span><span>Value</span><span>Day <span class="arr">▼</span></span></div>
    ${rows.map(o => {
      const live = o.status === "live" && o.changePct != null;
      return `<div class="wl-row">
        <div class="wl-sym"><div class="asset-badge ${o.cls === "crypto" ? "crypto" : "stock"}">${initials(o.asset)}</div>
          <div class="wl-txt"><span class="wl-nm" title="${o.asset}">${o.asset}</span>
            <span class="wl-sub num"><span class="pdot ${o.status === "live" ? "live" : "manual"}"></span>${fmtPrice(o.price)}</span></div></div>
        <div class="wl-val num"><b>${money(o.mv)}</b><span>${tot ? (o.mv / tot * 100).toFixed(1) + "%" : ""}</span></div>
        <div class="wl-day num ${live ? cls(o.changePct) : "muted"}">${live ? pct(o.changePct / 100) : "—"}</div>
      </div>`;
    }).join("")}`;
}

/* ============================ Onglets ============================ */
const TABS = ["positions", "realized", "trades", "cash", "savings", "wallets", "loans"];
function setTab(name) {
  if (!TABS.includes(name)) name = "positions";
  VIEW.tab = name;
  try { localStorage.setItem("wealth_tab", name); } catch (e) {}
  $$("#wealthTabs .tab-bar [data-tab]").forEach(b => { const on = b.dataset.tab === name; b.classList.toggle("active", on); b.setAttribute("aria-selected", on); });
  $$("#wealthTabs .tab-pane").forEach(p => p.classList.toggle("active", p.dataset.pane === name));
}
function renderTabCounts(P) {
  const n = {
    positions: P.open.length, realized: P.realized.length, trades: STATE.trades.length,
    cash: money(totalCashUSD()),
    savings: (STATE.savings || []).length ? money(savingsTotals().usd) : "",
    wallets: (STATE.wallets || []).length ? money(walletTotals().usd) : "",
    loans: (STATE.loans || []).length ? money(-loansTotalUSD()) : "",
  };
  $$(".tab-n").forEach(s => { s.textContent = n[s.dataset.n] ?? ""; });
}

/* Record today's true net worth (assets + cash + savings + wallets - loans) once per day.
   Intraday re-renders overwrite the same point, so the last read of the day wins. */
function recordSnapshot(P) {
  const debt = loansTotalUSD();
  const total = P.totals.mv + totalCashUSD() + savingsTotals().usd + walletTotals().usd - debt;
  if (!(total > 0)) return;
  // Pas de point tant que la valorisation est incomplète (prix pas encore chargés, CoinGecko/Finnhub en échec,
  // wallet compté sans lecture) : un point à moitié vide fait plonger la courbe (ex. 07/11/2026, crypto = 0).
  if (P.open.some(o => o.cost > 0 && !(o.price > 0))) return;
  if ((STATE.wallets || []).some(w => w.counted !== false && !(STATE.liveWallets || {})[w.address] && !isFinite(w.manualValue))) return;
  const today = new Date().toISOString().slice(0, 10);
  STATE.snapshots = STATE.snapshots || [];
  const rec = { date: today, navUSD: total, stocks: P.byClass.stock.mv, crypto: P.byClass.crypto.mv,
    cash: totalCashUSD(), savings: savingsTotals().usd, wallets: walletTotals().usd, ...(debt > 0.5 ? { debt: -debt } : {}), auto: true };
  const i = STATE.snapshots.findIndex(x => x.date === today);
  if (i >= 0) {
    if (Math.abs((STATE.snapshots[i].navUSD || 0) - total) > 1) { STATE.snapshots[i] = { ...STATE.snapshots[i], ...rec }; saveLocal(); SNAP_DIRTY = true; }
  } else { STATE.snapshots.push(rec); saveLocal(); SNAP_DIRTY = true; }
  flushSnapshot();
}
/* Les points quotidiens ne vivaient qu'en localStorage : chaque "Pull latest" les écrasait par ceux du dépôt,
   donc la courbe s'arrêtait au dernier backup. On les pousse maintenant, mais seulement quand on sait que le
   dépôt n'a pas une version plus récente (sinon on écraserait des trades ajoutés côté GitHub). */
let SNAP_DIRTY = false, REMOTE_STATE = "unknown";   // "unknown" | "synced" | "newer"
function flushSnapshot() {
  if (SNAP_DIRTY && REMOTE_STATE === "synced" && typeof ghAutoBackup === "function") { SNAP_DIRTY = false; ghAutoBackup(); }
}

/* ============================ Courbe (style TradingView) ============================
   Dessinée à la taille réelle du conteneur (texte net, pas d'étirement) : échelle à droite, dates en bas,
   étiquette du dernier point, réticule qui suit la courbe à la souris comme au doigt.
   Deux vues : valeur totale (aire bleue) ou P&L réalisé + latent (ligne de base à zéro, vert au-dessus, rouge en dessous). */
const RANGES = { "1M": 31, "3M": 92, "6M": 183, "YTD": 0, "1Y": 366, "ALL": 0 };
let CHART_W = 0;

// P&L réalisé + latent à la date de chaque instantané : FIFO rejoué sur les trades jusqu'à cette date (même règle que
// computePortfolio), latent = (actions + crypto de l'instantané) − coût restant. Seuls comptent les instantanés cohérents
// avec le journal de trades (recalculés depuis les trades ou relevés automatiquement) : les relevés importés du tableur
// d'origine valorisent des positions absentes du journal et afficheraient un faux gain.
function pnlSeries(snaps) {
  const T = STATE.trades;
  const order = T.map((t, i) => i).sort((a, b) => T[a].date < T[b].date ? -1 : T[a].date > T[b].date ? 1 : a - b);
  const lots = {}, out = [];
  let realized = 0, k = 0;
  for (const s of snaps) {
    while (k < order.length && T[order[k]].date <= s.date) {
      const t = T[order[k++]], q = Math.abs(t.qty);
      if (!(q > 0)) continue;
      const L = (lots[t.asset] = lots[t.asset] || []);
      if (String(t.side).toLowerCase() === "buy") { L.push([q, Math.abs(t.totalUSD) / q]); continue; }
      let rem = q, used = 0;
      while (rem > EPS && L.length) {
        const take = Math.min(rem, L[0][0]);
        used += take * L[0][1]; L[0][0] -= take; rem -= take;
        if (L[0][0] <= EPS) L.shift();
      }
      realized += Math.abs(t.totalUSD) - used;
    }
    if (!(s.auto || s.rebuilt) || s.stocks == null || s.crypto == null) continue;
    let cost = 0;
    for (const a in lots) for (const l of lots[a]) cost += l[0] * l[1];
    out.push({ date: s.date, v: s.stocks + s.crypto - cost + realized });
  }
  return out;
}

function renderSparkline() {
  const host = $("#sparkSvg"), meta = $("#sparkMeta");
  if (!host || !meta) return;
  const pnl = VIEW.chartMode === "pnl";
  const snaps = [...(STATE.snapshots || [])].filter(x => x.navUSD != null).sort((a, b) => a.date < b.date ? -1 : 1);
  const all = pnl ? pnlSeries(snaps) : snaps.map(x => ({ date: x.date, v: x.navUSD }));
  if (all.length < 2) {
    meta.innerHTML = "";
    host.innerHTML = `<div class="empty">${pnl ? "The P&amp;L curve starts after two snapshots that match the trade log." : "The net-worth curve starts after two daily snapshots."}</div>`;
    return;
  }
  const DAY = 864e5, ts = x => new Date(x.date + "T00:00:00Z").getTime();
  const nowT = ts(all.at(-1)), t0 = ts(all[0]);
  let range = VIEW.sparkRange in RANGES ? VIEW.sparkRange : "1Y";
  const startOf = r => r === "ALL" ? t0 : r === "YTD" ? Date.UTC(new Date(nowT).getUTCFullYear(), 0, 1) : nowT - RANGES[r] * DAY;
  const startT = Math.max(t0, startOf(range));
  let pts = all.filter(x => ts(x) >= startT).map(x => ({ t: ts(x), v: x.v }));
  if (pts.length && pts[0].t > startT) {                // point interpolé au bord de la fenêtre
    const i = all.findIndex(x => ts(x) >= startT);
    if (i > 0) { const a = all[i - 1], b = all[i], f = (startT - ts(a)) / (ts(b) - ts(a) || 1);
      pts.unshift({ t: startT, v: a.v + (b.v - a.v) * f }); }
  }
  if (pts.length < 2 || pts.at(-1).t - pts[0].t < DAY) { range = "ALL"; VIEW.sparkRange = "ALL"; pts = all.map(x => ({ t: ts(x), v: x.v })); }

  const W = Math.max(280, Math.round(host.clientWidth || 640)); CHART_W = W;
  const H = W < 600 ? 230 : W < 1000 ? 300 : 380;
  const AX = 70, TOP = 14, BOT = 26, pw = W - AX, ph = H - TOP - BOT;
  const span = (pts.at(-1).t - pts[0].t) || 1;
  const vals = pts.map(p => toCcy(p.v));                // échelle dans la devise affichée
  let lo = Math.min(...vals), hi = Math.max(...vals);
  if (pnl) {                                            // garder le zéro en vue quand il est proche de la courbe
    const sp = (hi - lo) || Math.abs(hi) || 1;
    if (lo > 0 && lo <= sp) lo = 0;
    if (hi < 0 && -hi <= sp) hi = 0;
  }
  const padV = (hi - lo) * 0.1 || Math.abs(hi) * 0.02 || 1; lo -= padV; hi += padV;
  const nice = raw => { const mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / mag; return (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag; };
  const step = nice((hi - lo) / Math.max(3, Math.min(8, Math.floor(ph / 52))));
  const yTicks = []; for (let v = Math.ceil(lo / step) * step; v <= hi; v += step) yTicks.push(Math.abs(v) < step / 1e6 ? 0 : v);
  const X = t => (t - pts[0].t) / span * pw, Y = v => TOP + ph - (v - lo) / (hi - lo) * ph;
  const fmtAx = v => VIEW.hide ? MASK : (v < 0 ? "-" : "") + SYM() + (Math.abs(v) >= 1e6 ? (Math.abs(v) / 1e6).toFixed(2) + "M" : Math.round(Math.abs(v)).toLocaleString("en-US"));
  const MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];   // « Sep », pas « Sept »
  const fmtDM = t => { const d = new Date(t); return `${d.getUTCDate()} ${MON[d.getUTCMonth()]}`; };
  const fmtD = t => `${fmtDM(t)} ${new Date(t).getUTCFullYear()}`;
  const f1 = v => v.toFixed(1);
  const sgn = v => pnl ? (v >= 0 ? " up" : " dn") : "";   // couleur selon le signe, en vue P&L seulement

  // Interpolation cubique monotone (Fritsch-Carlson) : lissée mais sans dépassement entre deux points.
  const xs = pts.map(p => X(p.t)), ys = vals.map(Y), n = xs.length;
  const dx = [], sl = [];
  for (let i = 0; i < n - 1; i++) { dx.push(xs[i + 1] - xs[i] || 1e-6); sl.push((ys[i + 1] - ys[i]) / dx[i]); }
  const m = new Array(n).fill(0);
  m[0] = sl[0]; m[n - 1] = sl[n - 2];
  for (let i = 1; i < n - 1; i++) {
    if (sl[i - 1] * sl[i] <= 0) m[i] = 0;
    else { const w1 = 2 * dx[i] + dx[i - 1], w2 = dx[i] + 2 * dx[i - 1]; m[i] = (w1 + w2) / (w1 / sl[i - 1] + w2 / sl[i]); }
  }
  let d = `M${f1(xs[0])},${f1(ys[0])}`;
  for (let i = 0; i < n - 1; i++) {
    const h = dx[i];
    d += `C${f1(xs[i] + h / 3)},${f1(ys[i] + m[i] * h / 3)} ${f1(xs[i + 1] - h / 3)},${f1(ys[i + 1] - m[i + 1] * h / 3)} ${f1(xs[i + 1])},${f1(ys[i + 1])}`;
  }
  // même courbe que le tracé (Hermite sur le segment, paramétré linéairement en x) : le point du réticule reste collé à la ligne
  const yAt = px => {
    let i = 0; while (i < n - 2 && xs[i + 1] < px) i++;
    const h = dx[i], s = Math.min(1, Math.max(0, (px - xs[i]) / h)), s2 = s * s, s3 = s2 * s;
    return (2 * s3 - 3 * s2 + 1) * ys[i] + (s3 - 2 * s2 + s) * h * m[i] + (3 * s2 - 2 * s3) * ys[i + 1] + (s3 - s2) * h * m[i + 1];
  };

  // graduations de dates : jours sur une fenêtre courte, sinon débuts de mois (l'année à la place de « Jan »)
  const xTicks = [], maxX = Math.max(2, Math.floor(pw / 64)), endT = pts.at(-1).t;
  if (span <= 70 * DAY) {
    const sd = [1, 2, 3, 7, 14].find(s => span / (s * DAY) <= maxX) || 30;
    for (let t = Math.ceil(pts[0].t / DAY) * DAY; t <= endT; t += sd * DAY) xTicks.push({ t, lbl: fmtDM(t) });
  } else {
    const sm = [1, 2, 3, 6, 12].find(s => span / (30.44 * DAY) / s <= maxX + 0.3) || 24;   // +0,3 : une fenêtre « 1Y » fait 366 jours
    const d0 = new Date(pts[0].t); let y = d0.getUTCFullYear(), mo = d0.getUTCMonth() + 1;
    for (;;) { if (mo > 11) { mo -= 12; y++; } if (mo % sm === 0) break; mo++; }
    for (;;) {
      const t = Date.UTC(y, mo, 1); if (t > endT) break;
      xTicks.push({ t, lbl: mo === 0 ? String(y) : MON[mo] });
      mo += sm; while (mo > 11) { mo -= 12; y++; }
    }
  }

  const gridY = yTicks.map(v => `<line class="ch-grid" x1="0" x2="${pw}" y1="${f1(Y(v))}" y2="${f1(Y(v))}"/>`).join("");
  const gridX = xTicks.map(k => `<line class="ch-grid" x1="${f1(X(k.t))}" x2="${f1(X(k.t))}" y1="${TOP}" y2="${TOP + ph}"/>`).join("");
  const yLbl = yTicks.map(v => `<text class="ch-axis" x="${pw + 8}" y="${f1(Y(v) + 4)}">${fmtAx(v)}</text>`).join("");
  const xLbl = xTicks.filter(k => X(k.t) > 20 && X(k.t) < pw - 20)
    .map(k => `<text class="ch-axis" x="${f1(X(k.t))}" y="${H - 8}" text-anchor="middle">${k.lbl}</text>`).join("");
  // aire : jusqu'au bas du graphique (valeur) ou jusqu'à la ligne du zéro (P&L), coupée en deux couleurs de part et d'autre
  const y0 = pnl ? Math.min(TOP + ph, Math.max(TOP, Y(0))) : TOP + ph;
  const area = `${d} L${f1(xs[n - 1])},${f1(y0)} L${f1(xs[0])},${f1(y0)} Z`;
  const defs = pnl ? `
      <linearGradient id="chGradUp" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${TOP}" y2="${f1(y0)}"><stop offset="0" class="ch-up-0"/><stop offset="1" class="ch-up-1"/></linearGradient>
      <linearGradient id="chGradDn" gradientUnits="userSpaceOnUse" x1="0" x2="0" y1="${f1(y0)}" y2="${TOP + ph}"><stop offset="0" class="ch-dn-1"/><stop offset="1" class="ch-dn-0"/></linearGradient>
      <clipPath id="chUp"><rect x="0" y="0" width="${pw}" height="${f1(y0)}"/></clipPath>
      <clipPath id="chDn"><rect x="0" y="${f1(y0)}" width="${pw}" height="${f1(H - y0)}"/></clipPath>`
    : `<linearGradient id="chGrad" x1="0" x2="0" y1="0" y2="1"><stop offset="0" class="ch-stop-0"/><stop offset="1" class="ch-stop-1"/></linearGradient>`;
  const series = pnl ? `
      <path d="${area}" fill="url(#chGradUp)" clip-path="url(#chUp)"/>
      <path d="${area}" fill="url(#chGradDn)" clip-path="url(#chDn)"/>
      <line class="ch-zero" x1="0" x2="${pw}" y1="${f1(y0)}" y2="${f1(y0)}"/>
      <path class="ch-line up" d="${d}" clip-path="url(#chUp)"/>
      <path class="ch-line dn" d="${d}" clip-path="url(#chDn)"/>`
    : `<path d="${area}" fill="url(#chGrad)"/><path class="ch-line" d="${d}"/>`;
  const lastV = vals.at(-1), ly = Y(lastV);
  host.innerHTML = `
    <svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
      <defs>${defs}</defs>
      ${gridY}${gridX}
      <line class="ch-frame" x1="${pw + 0.5}" x2="${pw + 0.5}" y1="0" y2="${H}"/>
      <line class="ch-frame" x1="0" x2="${W}" y1="${TOP + ph + 0.5}" y2="${TOP + ph + 0.5}"/>
      ${series}
      <line class="ch-last${sgn(lastV)}" x1="0" x2="${pw}" y1="${f1(ly)}" y2="${f1(ly)}"/>
      ${yLbl}${xLbl}
      <g class="ch-tag${sgn(lastV)}"><rect x="${pw + 1}" y="${f1(ly - 10)}" width="${AX - 2}" height="20" rx="2"/><text x="${pw + 8}" y="${f1(ly + 4)}">${fmtAx(lastV)}</text></g>
      <g id="chCross" visibility="hidden">
        <line class="ch-cross" id="chCx" y1="${TOP}" y2="${TOP + ph}"/>
        <line class="ch-cross" id="chCy" x1="0" x2="${pw}"/>
        <circle class="ch-dot" id="chDot" r="4"/>
        <g class="ch-ytag"><rect id="chYr" x="${pw + 1}" width="${AX - 2}" height="20" rx="2"/><text id="chYt" x="${pw + 8}"></text></g>
        <g class="ch-xtag"><rect id="chXr" y="${TOP + ph + 3}" width="96" height="20" rx="2"/><text id="chXt" y="${TOP + ph + 17}" text-anchor="middle"></text></g>
      </g>
    </svg>`;

  /* réticule : souris au survol ; au doigt, glisser horizontalement (le défilement vertical reste libre) */
  const svg = host.firstElementChild, cross = svg.querySelector("#chCross");
  const set = (id, attrs, text) => { const el2 = svg.querySelector(id); for (const k in attrs) el2.setAttribute(k, attrs[k]); if (text != null) el2.textContent = text; };
  const move = e => {
    const r = svg.getBoundingClientRect();
    const px = Math.min(pw, Math.max(0, (e.clientX - r.left) * W / r.width));
    const py = yAt(px), v = lo + (TOP + ph - py) / ph * (hi - lo), cx = Math.min(pw - 48, Math.max(48, px));
    set("#chCx", { x1: f1(px), x2: f1(px) }); set("#chCy", { y1: f1(py), y2: f1(py) });
    set("#chDot", { cx: f1(px), cy: f1(py), class: "ch-dot" + sgn(v) });
    set("#chYr", { y: f1(py - 10) }); set("#chYt", { y: f1(py + 4) }, fmtAx(v));
    set("#chXr", { x: f1(cx - 48) }); set("#chXt", { x: f1(cx) }, fmtD(pts[0].t + px / pw * span));
    cross.setAttribute("visibility", "visible");
  };
  const hide = () => cross.setAttribute("visibility", "hidden");
  svg.addEventListener("pointermove", move);
  svg.addEventListener("pointerdown", move);
  svg.addEventListener("pointerleave", e => { if (e.pointerType === "mouse") hide(); });   // au doigt, la valeur reste affichée
  svg.addEventListener("pointercancel", hide);                                              // défilement vertical de la page

  // variation sur la période ; en P&L, pas de pourcentage (le P&L peut être négatif ou proche de zéro)
  const firstUSD = pts[0].v, delta = pts.at(-1).v - firstUSD;
  const since = (range === "ALL" || startOf(range) < t0) ? `since ${fmtD(pts[0].t)}` : range === "YTD" ? "year to date" : `past ${range}`;
  const chg = pnl ? money(delta, { sign: true }) : `${money(delta, { sign: true })} (${pct(firstUSD ? delta / firstUSD : 0)})`;
  meta.innerHTML = `<div class="seg seg-mini" id="sparkRange">${Object.keys(RANGES).map(r => `<button data-range="${r}" class="${r === range ? "active" : ""}">${r === "ALL" ? "All" : r}</button>`).join("")}</div>
    <div class="range-chg num"><span class="${cls(delta)}">${chg}</span> <span class="muted">${since}</span></div>`;
  $$("#sparkRange button").forEach(b => b.onclick = () => { VIEW.sparkRange = b.dataset.range; renderSparkline(); });
}
function watchChartSize() {   // redessine la courbe quand la largeur de son conteneur change (rotation, fenêtre)
  const host = $("#sparkSvg"); if (!host) return;
  const redraw = () => { const w = Math.round(host.clientWidth); if (STATE && w && Math.abs(w - CHART_W) > 2) renderSparkline(); };
  if (window.ResizeObserver) new ResizeObserver(redraw).observe(host);
  else window.addEventListener("resize", redraw);
}

function sortRows(rows, sort) {
  const { key, dir } = sort;
  return [...rows].sort((a, b) => {
    let va = a[key], vb = b[key];
    if (typeof va === "string") return va.localeCompare(vb) * dir;
    return ((va ?? 0) - (vb ?? 0)) * dir;
  });
}
function sortableHead(cols, sort, tableId) {
  return cols.map(c => {
    if (c.noSort) return `<th class="no-sort">${c.label}</th>`;
    const arr = sort.key === c.key ? (sort.dir < 0 ? "▼" : "▲") : "";
    return `<th data-table="${tableId}" data-key="${c.key}">${c.label} <span class="arr">${arr}</span></th>`;
  }).join("");
}

function assetCell(o, tag) {
  const badgeCls = o.cls === "crypto" ? "crypto" : "stock";
  return `<div class="asset-cell">
    <div class="asset-badge ${badgeCls}">${initials(o.asset)}</div>
    <div class="asset-name"><span class="nm">${o.asset}${tag ? ` <span class="mini-tag">${tag}</span>` : ""}</span><span class="vn">${o.venues}</span></div>
  </div>`;
}

function renderHoldings(P) {
  const cont = $("#holdings");
  if (!P.open.length) { cont.innerHTML = `<div class="empty"><div class="big">📊</div>No open positions yet — add a trade to get started.</div>`; return; }
  // un seul tableau : un groupe par classe d'actifs (en-tête + sous-total), total général en pied
  const groups = [
    { title: "Stocks & ETFs", color: "var(--stock)", rows: P.open.filter(o => o.cls === "stock") },
    { title: "Crypto", color: "var(--crypto)", rows: P.open.filter(o => o.cls === "crypto") },
  ].filter(g => g.rows.length);
  const cols = [
    { key: "asset", label: "Asset" },
    { key: "qty", label: "Qty" },
    { key: "avg", label: "Avg Cost" },
    { key: "price", label: "Price" },
    { key: "day", label: "Today" },
    { key: "mv", label: "Value" },
    { key: "upl", label: "Unreal. P&L" },
    { key: "ret", label: "Return" },
  ];
  const sum = rows => rows.reduce((s, o) => ({ mv: s.mv + o.mv, cost: s.cost + o.cost, upl: s.upl + o.upl, day: s.day + (o.day || 0) }), { mv: 0, cost: 0, upl: 0, day: 0 });
  const totCells = s => `<td class="num ${cls(s.day)}">${s.day ? money(s.day, { sign: true }) : ""}</td>
    <td class="num">${money(s.mv)}</td>
    <td class="num ${cls(s.upl)}">${money(s.upl, { sign: true })}</td>
    <td class="num ${cls(s.cost ? s.upl / s.cost : 0)}">${pct(s.cost ? s.upl / s.cost : 0)}</td>`;
  const row = o => {
    const pdot = o.status === "live" ? "live" : "manual";
    const mult = multFor(o.asset);
    const multTag = (mult !== 1 && o.status === "live" && metaFor(o.asset).src !== "manual") ? ` <span class="muted" style="font-size:.7rem" title="${metaFor(o.asset).sym} × ${mult}">×${mult}</span>` : "";
    return `<tr>
      <td>${assetCell(o)}</td>
      <td class="num">${fmtQty(o.qty)}</td>
      <td class="num muted">${priv(fmtPrice(o.avg))}</td>
      <td class="num"><span class="price-tag"><span class="pdot ${pdot}"></span>${fmtPrice(o.price)}${multTag}</span></td>
      <td class="num">${(o.status === "live" && o.changePct != null && o.day) ? `<span class="${cls(o.day)}">${money(o.day, { sign: true })}</span> <span class="muted" style="font-size:.72rem">${pct(o.changePct / 100)}</span>` : `<span class="muted">—</span>`}</td>
      <td class="num">${money(o.mv)}</td>
      <td class="num ${cls(o.upl)}">${money(o.upl, { sign: true })}</td>
      <td class="num ${cls(o.ret)}">${pct(o.ret)}</td>
    </tr>`;
  };
  const T = sum(P.open);
  cont.innerHTML = `<div class="panel-head"><h2>Positions <span class="tag">${P.open.length}</span></h2>
      <div class="muted num">${money(T.mv)} · <span class="${cls(T.upl)}">${money(T.upl, { sign: true })}</span></div></div>
    <div class="table-scroll"><table class="tbl tbl-fit tbl-pos">
      <thead><tr>${sortableHead(cols, VIEW.holdSort, "hold")}</tr></thead>
      ${groups.map(g => `<tbody>
        <tr class="grp-row"><td><span class="gdot" style="background:${g.color}"></span>${g.title}<span class="gn">${g.rows.length}</span></td>${"<td></td>".repeat(7)}</tr>
        ${sortRows(g.rows, VIEW.holdSort).map(row).join("")}
        ${groups.length > 1 ? `<tr class="sub-row"><td>Subtotal</td><td></td><td></td><td></td>${totCells(sum(g.rows))}</tr>` : ""}
      </tbody>`).join("")}
      <tfoot><tr><td>Total</td><td></td><td></td><td></td>${totCells(T)}</tr></tfoot>
    </table></div>`;
}

function renderClosed(P) {
  const body = $("#closedBody");
  const cols = [
    { key: "asset", label: "Asset" },
    { key: "qty", label: "Qty" },
    { key: "avgBuy", label: "Avg Buy" },
    { key: "avgSell", label: "Avg Sell" },
    { key: "cost", label: "Cost" },
    { key: "proceeds", label: "Proceeds" },
    { key: "realized", label: "Realized P&L" },
    { key: "ret", label: "Return" },
  ];
  $("#closedHead").innerHTML = sortableHead(cols, VIEW.closedSort, "closed");
  if (!P.realized.length) { body.innerHTML = `<tr><td colspan="8" class="empty">No sold positions yet.</td></tr>`; $("#closedFoot").innerHTML = ""; return; }
  body.innerHTML = sortRows(P.realized, VIEW.closedSort).map(c => `
    <tr>
      <td>${assetCell(c, c.stillOpen ? "trimmed" : "")}</td>
      <td class="num">${fmtQty(c.qty)}</td>
      <td class="num muted">${priv(fmtPrice(c.avgBuy))}</td>
      <td class="num muted">${priv(fmtPrice(c.avgSell))}</td>
      <td class="num">${money(c.cost)}</td>
      <td class="num">${money(c.proceeds)}</td>
      <td class="num ${cls(c.realized)}">${money(c.realized, { sign: true })}</td>
      <td class="num ${cls(c.ret)}">${pct(c.ret)}</td>
    </tr>`).join("");
  const tc = P.realized.reduce((s, c) => ({ cost: s.cost + c.cost, proc: s.proc + c.proceeds, r: s.r + c.realized }), { cost: 0, proc: 0, r: 0 });
  $("#closedFoot").innerHTML = `<tr><td>Total</td><td></td><td></td><td></td>
    <td class="num">${money(tc.cost)}</td><td class="num">${money(tc.proc)}</td>
    <td class="num ${cls(tc.r)}">${money(tc.r, { sign: true })}</td>
    <td class="num ${cls(tc.cost ? tc.r / tc.cost : 0)}">${pct(tc.cost ? tc.r / tc.cost : 0)}</td></tr>`;
}

/* ---- Execution quality: bougie du jour (close/high/low) par trade, mise en cache ----
   Les trades ne stockent que la DATE (pas l'heure) → la référence est la clôture + le range du jour.
   Sources: crypto=CoinGecko range, actions US=Yahoo daily via r.jina.ai, tokenisés=MEXC klines via jina. ---- */
const EXEC_CCY = /^(USD|USDT|USDC)$/;
const execRefKey = t => `${t.asset}|${t.date}`;
function execEligible(t) {
  const src = metaFor(t.asset).src;
  return EXEC_CCY.test(t.ccy || "") && src && src !== "manual" && t.price > 0;
}
async function fetchExecRef(t) {
  const meta = metaFor(t.asset), mult = multFor(t.asset);
  const day0 = Date.parse(t.date + "T00:00:00Z"), day1 = day0 + 864e5;
  const viaJina = async url => {
    const txt = await fetchText("https://r.jina.ai/" + url);
    const m = txt.match(/Markdown Content:\s*([\[{].*)/s);
    return JSON.parse((m ? m[1] : txt).trim());
  };
  let c, h, l;
  if (meta.src === "coingecko") {
    const id = meta.id || meta.sym;
    const d = await fetchJSON(`https://api.coingecko.com/api/v3/coins/${id}/market_chart/range?vs_currency=usd&from=${day0 / 1000}&to=${day1 / 1000}`);
    const pts = (d.prices || []).map(x => x[1]);
    if (!pts.length) return null;
    c = pts[pts.length - 1]; h = Math.max(...pts); l = Math.min(...pts);
  } else if (meta.src === "mexc") {
    const d = await viaJina(`https://api.mexc.com/api/v3/klines?symbol=${meta.sym}&interval=1d&startTime=${day0}&endTime=${day1}`);
    if (!Array.isArray(d) || !d.length) return null;
    h = +d[0][2]; l = +d[0][3]; c = +d[0][4];
  } else {
    const sym = meta.sym || t.asset;
    const d = await viaJina(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(sym)}?period1=${day0 / 1000}&period2=${day1 / 1000}&interval=1d`);
    const q = d.chart.result[0].indicators.quote[0];
    if (q.close == null || q.close[0] == null) return null;
    c = q.close[0]; h = q.high[0]; l = q.low[0];
  }
  if (!(c > 0)) return null;
  return { c: c * mult, h: h * mult, l: l * mult };
}
async function checkExecution() {
  const btn = $("#execBtn");
  STATE.execRefs = STATE.execRefs || {};
  const seen = new Set(); const todo = [];
  for (const t of STATE.trades) {
    if (!execEligible(t)) continue;
    const k = execRefKey(t);
    if (STATE.execRefs[k] || seen.has(k)) continue;
    seen.add(k); todo.push(t);
  }
  if (!todo.length) { toast("Execution data already up to date"); return; }
  if (btn) btn.disabled = true;
  let done = 0, fail = 0;
  for (const t of todo) {
    if (btn) btn.innerHTML = `⚖ ${done + fail}/${todo.length}…`;
    try { const ref = await fetchExecRef(t); STATE.execRefs[execRefKey(t)] = ref || { n: 1 }; done++; }
    catch (e) { fail++; }                        // pas de cache en cas d'erreur → retry possible
    saveLocal();
    await new Promise(r => setTimeout(r, metaFor(t.asset).src === "coingecko" ? 1500 : 450));
  }
  if (btn) { btn.disabled = false; btn.innerHTML = "⚖ Exec quality"; }
  saveState(); renderLog();
  toast(`Execution check: ${done} day candles fetched${fail ? `, ${fail} failed (retry later)` : ""}`);
}

function renderLog() {
  const body = $("#logBody");
  const rows = STATE.trades.map((t, i) => ({ t, i }))
    .sort((a, b) => a.t.date < b.t.date ? 1 : a.t.date > b.t.date ? -1 : b.i - a.i);
  $("#logCount").textContent = STATE.trades.length;
  if (!rows.length) { body.innerHTML = `<tr><td colspan="10" class="empty">No trades yet.</td></tr>`; return; }
  body.innerHTML = rows.map(({ t, i }) => {
    const buy = String(t.side).toLowerCase() === "buy";
    const feeCell = t.fee ? `<span class="muted">${moneyIn(t.fee, t.ccy === "EUR" ? "EUR" : (t.ccy || "USD"), 2)}</span>` : `<span class="muted">—</span>`;
    let execCell = `<span class="muted">—</span>`;
    if (execEligible(t)) {
      const ref = (STATE.execRefs || {})[execRefKey(t)];
      if (ref && ref.c) {
        const adv = buy ? (ref.c - t.price) / ref.c : (t.price - ref.c) / ref.c;
        execCell = `<span class="${cls(adv)}" title="Day close ${fmtPrice(ref.c)} · range ${fmtPrice(ref.l)}–${fmtPrice(ref.h)} — ${buy ? "bought" : "sold"} ${adv >= 0 ? "better" : "worse"} than close">${pct(adv)}</span>`;
      } else if (ref && ref.n) execCell = `<span class="muted" title="No market data for that day">n/a</span>`;
      else execCell = `<span class="muted" title="Click ⚖ Exec quality to fetch">·</span>`;
    }
    return `<tr>
      <td>${t.date}</td>
      <td style="text-align:left">${t.asset}</td>
      <td style="text-align:left"><span class="badge-side ${buy ? "buy" : "sell"}">${t.side}</span></td>
      <td style="text-align:left" class="muted">${t.venue}</td>
      <td class="num">${fmtQty(Math.abs(t.qty))}</td>
      <td class="num">${priv(t.price.toLocaleString("en-US", { maximumFractionDigits: 4 }) + " " + t.ccy)}</td>
      <td class="num">${feeCell}</td>
      <td class="num">${priv("$" + Math.abs(t.totalUSD).toLocaleString("en-US", { maximumFractionDigits: 2 }))}</td>
      <td class="num">${execCell}</td>
      <td><div class="row-actions">
        <button title="Edit" data-edit="${i}">${ICON.edit}</button>
        <button title="Delete" data-del="${i}">${ICON.trash}</button>
      </div></td>
    </tr>`;
  }).join("");
}

/* ============================ Spending (relevés de compte Revolut) ============================
   Les transactions vivent dans STATE.spending (donc dans data.json, dépôt privé), jamais dans ce dépôt public.
   Une ligne par transaction : "date|type|produit|libellé|montant net de frais|devise|C ou P (en attente)".
   Chaque ligne reçoit une catégorie : tes corrections par marchand d'abord, puis les règles génériques ci-dessous.
   Ce qui n'est pas une dépense (investissement, épargne, virements à soi, prêt) n'entre pas dans les totaux. */
const SP_CATS = {
  groceries:     { name: "Groceries",           color: "#22ab94", kind: "spend" },
  restaurants:   { name: "Restaurants & bars",  color: "#ff9800", kind: "spend" },
  transport:     { name: "Transport",           color: "#2962ff", kind: "spend" },
  travel:        { name: "Travel",              color: "#00bcd4", kind: "spend" },
  shopping:      { name: "Shopping",            color: "#e91e63", kind: "spend" },
  subscriptions: { name: "Subscriptions",       color: "#ab47bc", kind: "spend" },
  sport:         { name: "Sport",               color: "#8bc34a", kind: "spend" },
  health:        { name: "Health",              color: "#ffca28", kind: "spend" },
  entertainment: { name: "Going out & fun",     color: "#7e57c2", kind: "spend" },
  personal:      { name: "Personal care",       color: "#f06292", kind: "spend" },
  housing:       { name: "Housing & bills",     color: "#5c6bc0", kind: "spend" },
  gifts:         { name: "Gifts & donations",   color: "#ff7043", kind: "spend" },
  people:        { name: "Transfers to people", color: "#d4e157", kind: "spend" },
  bigtransfer:   { name: "Large transfers (≥ €1,000)", color: "#c0ca33", kind: "spend" },
  taxes:         { name: "Taxes",               color: "#a1887f", kind: "spend" },
  cash:          { name: "Cash",                color: "#78909c", kind: "spend" },
  fees:          { name: "Bank fees",           color: "#607d8b", kind: "spend" },
  other:         { name: "Other",               color: "#9e9e9e", kind: "spend" },
  reimburse:     { name: "Paid back to you",    color: "#4caf50", kind: "in" },
  investing:     { name: "Investing",           color: "#5b8cff", kind: "out" },
  savings:       { name: "Savings",             color: "#9c6ade", kind: "out" },
  own:           { name: "Own transfers",       color: "#868b98", kind: "out" },
  loan:          { name: "Loan",                color: "#868b98", kind: "out" },
  neutral:       { name: "Holds & reversals",   color: "#5d6170", kind: "out" },
};
// règles génériques (libellé normalisé : minuscules, sans accents) ; l'ordre compte
const SP_RULES = [
  [/^trade republic|nexo|revolut digital assets|revolut x|^to investment account|^to robo portfolio|bitpanda|coinbase|binance|kraken|degiro|boursorama|bourse direct|yomoni|ramify/, "investing"],
  [/instant access savings|flexible cash funds|savings vault|^to pocket|^from pocket/, "savings"],
  [/^top-?up by|^top ?up$|apple pay top-?up|google pay top-?up/, "own"],
  [/^on hold$|^release$|balance migration/, "neutral"],
  [/finances publiques|dgfip|impots\.gouv|tresor public|antai|amende/, "taxes"],
  [/uber eats|deliveroo|just eat|frichti|\bpret\b|starbucks|mcdonald|burger king|five guys|kfc|big mamma|sushi|pizza|brasser|bistro|restaurant|trattoria|osteria|pizzeria|creperie|cantine|ramen|kebab|tacos|\bpub\b|\bcafe\b|caffe|coffee|eataly|homerlobster|le pain quotidien|yann couvreur/, "restaurants"],
  [/auchan|monoprix|monop'|carrefour|franprix|leclerc|intermarche|lidl|aldi|picard|naturalia|biocoop|bien epicerie|la vie claire|\bg20\b|casino|super u|hyper u|u express|boucherie|boulanger|fromager|primeur|grand frais|grande epicerie|boulenc|tesco|sainsbury|waitrose/, "groceries"],
  [/\buber\b|\bbolt\b|\blime\b|cooltra|\bdott\b|\btier\b|ile-de-france mobilites|\bratp\b|navigo|transport for london|\bg7\b|heetch|taxi|free2move|getaround|zity|totalenergies|\bshell\b|esso|\bbp\b|\bavia\b|petrol|carburant|station u|parking|indigo|saemes|onepark|autoroute|sanef|aprr|peage|blablacar|velib/, "transport"],
  [/sncf|ouigo|trainline|eurostar|eurotunnel|air france|easyjet|ryanair|transavia|vueling|lufthansa|\bklm\b|british airways|iberia|volotea|booking\.com|airbnb|expedia|\bhotel|hostel|abritel|europcar|\bsixt\b|hertz|\bavis\b|rental|club med/, "travel"],
  [/netflix|canal\+|spotify|deezer|disney|prime video|amazon prime|youtube|^apple$|icloud|google one|google storage|chatgpt|openai|anthropic|^claude|1password|notion|dropbox|adobe|microsoft|dazn|bein|molotov|premium plan|metal plan/, "subscriptions"],
  [/tennis|padel|le five|urban ?soccer|basic.?fit|fitness|neoness|cmg sports|keep cool|crossfit|anybuddy|climb|arkose|escalade|piscine|\bgolf|decathlon|intersport|go sport|classpass|gymlib/, "sport"],
  [/pharmac|dental|dentaire|dentist|medical|medecin|doctolib|clinique|clinic|hopital|opticien|optical|kine|osteo|laboratoire|mutuelle/, "health"],
  [/shotgun|fever|ticketmaster|digitick|see tickets|\bdice\b|cinema|\bugc\b|pathe|\bmk2\b|gaumont|puy du fou|disneyland|parc asterix|musee|museum|louvre|concert|theatre|bowling|escape|karaoke|betclic|winamax|unibet|\bpmu\b|\bfdj\b/, "entertainment"],
  [/planity|coiffeur|coiffure|barber|barbier|\bspa\b|sephora|nocibe|yves rocher|marionnaud|occitane/, "personal"],
  [/\bedf\b|engie|free mobile|freebox|\bsfr\b|orange|bouygues|\bsosh\b|loyer|assurance|\baxa\b|\bmaif\b|macif|matmut|luko|leocare|syndic|eau de paris|veolia/, "housing"],
  [/association|fondation|diocese|paroisse|eglise|croix.rouge|unicef|millemercis|helloasso|leetchi|cagnotte|interflora|aquarelle|fleurs|florist/, "gifts"],
  [/amazon|\bfnac\b|darty|ikea|\bzara\b|uniqlo|h&m|sezane|sebago|printemps|galeries lafayette|bon marche|vinted|leboncoin|\bnike\b|adidas|lacoste|ralph lauren|celio|kiabi|primark|zalando|asos|etsy|aliexpress|temu|shein|outdoor|\bmango\b|truffaut|la procure/, "shopping"],
  [/card delivery fee|\bfrais\b/, "fees"],
];
const SP_FLOW_CATS = new Set(["investing", "savings", "own", "neutral", "taxes"]);
const spNorm = s => String(s || "").toLowerCase().normalize("NFD").replace(/[̀-ͯ]/g, "").replace(/\s+/g, " ").trim();
const spRowKey = r => r.slice(0, 5).join("|");                       // date|type|produit|libellé|montant
const spRowPrefix = r => r.slice(0, 4).join("|");                    // sans le montant : retrouve un paiement en attente
const SP = { cache: null, cacheLen: -1, cacheSig: "" };
function spState() {
  STATE.spending = STATE.spending || {};
  const S = STATE.spending;
  S.rows = S.rows || []; S.rules = S.rules || {}; S.me = S.me || []; S.hidden = S.hidden || ["bigtransfer"];
  return S;
}
function spIsMe(desc) {
  const n = spNorm(desc);
  return spState().me.some(name => { const w = spNorm(name).split(" ").filter(Boolean); return w.length > 1 && w.every(x => n.includes(x)); });
}
function spCat(t) {
  const S = spState(), key = spNorm(t.s);
  if (S.rules[key]) return S.rules[key];
  if (t.p && t.p !== "Current") return "savings";                     // poches d'épargne (Deposit…)
  switch (t.t) {
    case "LOAN": case "LOAN_PAYMENT": return "loan";
    case "REVX_TRANSFER": return "investing";
    case "ATM": return "cash";
    case "Charge": case "Fee": return /plan/i.test(t.s) ? "subscriptions" : "fees";
    case "Interest": return "savings";
    case "Exchange":
      if (/revolut digital assets|exchanged to (xau|xag|xpt|xpd|btc|eth)/.test(key)) return "investing";
      return t.a > 0 ? "own" : "travel";                               // devises achetées pour un voyage
  }
  // virement de personne à personne ("To X", "Transfer from X"…) : seules les règles de flux s'appliquent, sinon un nom
  // de famille (Barbier, Boulanger…) le classerait comme un marchand ; un prélèvement garde toutes les règles
  const toPerson = (t.t === "Transfer" || t.t === "Topup") && /^(to|from|transfer to|transfer from|payment from) /.test(key);
  for (const [re, cat] of SP_RULES) if ((!toPerson || SP_FLOW_CATS.has(cat)) && re.test(key)) return cat;
  if (spIsMe(t.s)) return "own";
  // virement à une personne : au-delà de 1 000 €, catégorie à part (exclue par défaut, souvent pas une dépense courante)
  if (t.t === "Transfer" || t.t === "Topup") return t.a < 0 ? (t.a <= -1000 ? "bigtransfer" : "people") : "reimburse";
  return t.a > 0 && t.t !== "Card Refund" ? "reimburse" : "other";
}
// transactions enrichies (catégorie, montant en EUR, mois), recalculées seulement si les données ou les règles changent
function spTx() {
  const S = spState();
  const sig = JSON.stringify(S.rules) + "|" + S.me.join(",") + "|" + FX();
  if (SP.cache && SP.cacheLen === S.rows.length && SP.cacheSig === sig && SP.cacheFirst === S.rows[0] && SP.cacheLast === S.rows[S.rows.length - 1]) return SP.cache;
  const out = [];
  for (const line of S.rows) {
    const r = line.split("|"); if (r.length < 7) continue;
    const t = { d: r[0], t: r[1], p: r[2], s: r[3], a: parseFloat(r[4]) || 0, c: r[5], st: r[6], raw: line };
    const eur = t.c === "EUR" ? t.a : t.c === "USD" ? t.a / FX() : null;
    if (eur == null) continue;
    t.eur = eur; t.cat = spCat(t); t.kind = (SP_CATS[t.cat] || SP_CATS.other).kind;
    t.m = t.d.slice(0, 7); t.day = t.d.slice(0, 10); t.key = spNorm(t.s);
    out.push(t);
  }
  Object.assign(SP, { cache: out, cacheLen: S.rows.length, cacheSig: sig, cacheFirst: S.rows[0], cacheLast: S.rows[S.rows.length - 1] });
  return out;
}

/* ---- import d'un relevé CSV Revolut (lu dans le navigateur, rien n'est envoyé ailleurs que ta sauvegarde privée) ---- */
function parseCSV(text) {
  const rows = []; let row = [], f = "", q = false;
  for (let i = 0; i < text.length; i++) {
    const ch = text[i];
    if (q) { if (ch === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += ch; }
    else if (ch === '"') q = true;
    else if (ch === ",") { row.push(f); f = ""; }
    else if (ch === "\n" || ch === "\r") { if (ch === "\r" && text[i + 1] === "\n") i++; row.push(f); rows.push(row); row = []; f = ""; }
    else f += ch;
  }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  return rows.filter(r => r.length > 1);
}
function spImportCSV(text) {
  const rows = parseCSV(String(text).replace(/^﻿/, ""));
  if (!rows.length) throw new Error("empty file");
  const h = rows[0].map(x => x.trim()), col = n => h.indexOf(n);
  if (["Type", "Product", "Started Date", "Description", "Amount", "Fee", "Currency", "State"].some(n => col(n) < 0))
    throw new Error("not a Revolut account statement (expected Type, Product, Started Date, Description, Amount…)");
  const S = spState(), idx = new Map(S.rows.map((l, i) => [spRowKey(l.split("|")), i]));
  const pend = new Map();                                              // paiements en attente, par date|type|produit|libellé
  S.rows.forEach((l, i) => { if (l.endsWith("|P")) pend.set(spRowPrefix(l.split("|")), i); });
  let added = 0, updated = 0, removed = 0;
  const drop = new Set();
  // lignes reprises d'un relevé PDF : date sans heure (jour d'exécution, quelques jours après l'achat) ;
  // la ligne CSV du même paiement les remplace au lieu de s'y ajouter
  const pdf = [];
  S.rows.forEach((l, i) => { const x = l.split("|"); if (x[0].length === 10) pdf.push({ i, day: Date.parse(x[0]), key: spNorm(x[3]), amt: +x[4], ccy: x[5], pending: x[6] === "P" }); });
  const takePdf = (d, desc, ccy, amt) => {
    const key = spNorm(desc), day = Date.parse(d.slice(0, 10));
    let best = -1, score = Infinity;
    pdf.forEach((x, j) => {
      if (x.key !== key || x.ccy !== ccy) return;
      const gap = (x.day - day) / 864e5, same = Math.abs(x.amt - amt) < 0.005;
      if (gap < -1 || gap > 7 || !(same || (x.pending && Math.abs(gap) <= 1))) return;   // en attente : le montant final peut changer
      const sc = Math.abs(gap) + (same ? 0 : 100);
      if (sc < score) { score = sc; best = j; }
    });
    return best < 0 ? -1 : pdf.splice(best, 1)[0].i;
  };
  for (const r of rows.slice(1)) {
    const d = (r[col("Started Date")] || "").trim(), type = r[col("Type")], state = r[col("State")];
    if (!d) continue;
    const parts = [d, type, r[col("Product")] || "Current", (r[col("Description")] || "").replace(/\|/g, "/").trim()];
    const pre = parts.join("|");
    if (state === "REVERTED" || state === "DECLINED" || state === "FAILED" || type === "TEMP_BLOCK") {
      if (pend.has(pre)) { drop.add(pend.get(pre)); pend.delete(pre); }   // paiement en attente finalement annulé
      continue;
    }
    const amt = Math.round(((parseFloat(r[col("Amount")]) || 0) - (parseFloat(r[col("Fee")]) || 0)) * 100) / 100;
    const line = [...parts, amt, r[col("Currency")] || "EUR", state === "PENDING" ? "P" : "C"].join("|");
    const k = pre + "|" + amt;
    if (idx.has(k)) { const i = idx.get(k); if (S.rows[i] !== line) { S.rows[i] = line; updated++; } continue; }
    if (pend.has(pre)) { const i = pend.get(pre); S.rows[i] = line; idx.set(k, i); pend.delete(pre); updated++; continue; }   // montant final différent
    const j = takePdf(d, parts[3], r[col("Currency")] || "EUR", amt);
    if (j >= 0) { S.rows[j] = line; idx.set(k, j); updated++; continue; }
    idx.set(k, S.rows.length); S.rows.push(line); added++;
  }
  if (drop.size) { S.rows = S.rows.filter((_, i) => !drop.has(i)); removed = drop.size; }
  S.rows.sort();
  S.imported = new Date().toISOString();
  return { added, updated, removed };
}

/* ---- agrégats par mois ---- */
const SP_MON = ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"];
const spMonthName = (m, short) => short ? `${SP_MON[+m.slice(5, 7) - 1]} ${m.slice(2, 4)}`
  : new Date(m + "-01T00:00:00Z").toLocaleDateString("en-GB", { month: "long", year: "numeric", timeZone: "UTC" });
const spAddMonth = (m, k) => { const [y, mo] = m.split("-").map(Number), d = new Date(Date.UTC(y, mo - 1 + k, 1)); return d.toISOString().slice(0, 7); };
const eur0 = v => moneyIn(v, "EUR", 0), eur2 = v => moneyIn(v, "EUR", 2);
function spData() {
  const tx = spTx(), hidden = new Set(spState().hidden);
  const months = {};
  const M = m => months[m] = months[m] || { spend: 0, cats: {}, n: 0, back: 0, flows: {} };
  for (const t of tx) {
    const o = M(t.m);
    if (t.kind === "spend" && !hidden.has(t.cat)) { o.cats[t.cat] = (o.cats[t.cat] || 0) - t.eur; o.spend -= t.eur; if (t.eur < 0) o.n++; }
    else if (t.kind === "in") o.back += t.eur;
    else o.flows[t.cat] = (o.flows[t.cat] || 0) - t.eur;            // investi, épargné, catégories exclues…
  }
  const keys = Object.keys(months).sort();
  const now = new Date().toISOString().slice(0, 7);
  const list = [];
  if (keys.length) for (let m = keys[0]; m <= (keys.at(-1) > now ? keys.at(-1) : now); m = spAddMonth(m, 1)) list.push(m);
  for (const m of list) M(m);
  return { tx, months, list, now };
}
function spBaseline(D, sel, n = 6) {                                   // moyenne des n mois précédents (mois avec des données)
  const prev = D.list.filter(m => m < sel && D.months[m].spend > 0).slice(-n);
  const avg = prev.length ? prev.reduce((s, m) => s + D.months[m].spend, 0) / prev.length : 0;
  const cat = {};
  for (const m of prev) for (const c in D.months[m].cats) cat[c] = (cat[c] || 0) + D.months[m].cats[c] / prev.length;
  return { avg, cat, n: prev.length };
}
function spRecurring(D) {   // abonnements : même marchand, même montant (à 5 % près), vu sur ≥3 des 5 derniers mois, ~1 fois par mois
  const last = D.list.slice(-5), set = new Set(last), by = {};
  for (const t of D.tx) {
    if (t.kind !== "spend" || t.eur >= 0 || !set.has(t.m) || ["people", "bigtransfer", "taxes", "cash"].includes(t.cat)) continue;
    const m = by[t.key] = by[t.key] || { name: t.s, cat: t.cat, groups: [] }, a = -t.eur;
    let g = m.groups.find(x => Math.abs(x.amt - a) <= x.amt * 0.05);
    if (!g) m.groups.push(g = { amt: a, months: {}, n: 0, lastD: "", last: a });
    g.months[t.m] = 1; g.n++;
    if (t.d >= g.lastD) { g.lastD = t.d; g.last = a; }
  }
  const out = [];
  for (const k in by) for (const g of by[k].groups) {
    const nm = Object.keys(g.months).length;
    if (nm < 3 || g.n > nm + 1) continue;                               // régulier, pas un achat fréquent au même prix
    if (!g.months[last.at(-1)] && !g.months[last.at(-2)]) continue;     // encore actif : vu ce mois-ci ou le précédent
    out.push({ name: by[k].name, cat: by[k].cat, monthly: g.last, last: g.last });
  }
  return out.sort((a, b) => b.monthly - a.monthly);
}

/* ---- rendu de la page ---- */
function renderSpending() {
  const host = $("#spPage"); if (!host) return;
  const S = spState(), D = spData();
  if (!S.rows.length) {
    $("#spHero").innerHTML = `<div class="hv-label">Spending</div><div class="hv-val">—</div>
      <div class="hv-chg"><span class="muted">Import a Revolut account statement (CSV) to see where your money goes.</span></div>`;
    $("#spMeta").innerHTML = `<button class="btn primary" data-spimport>⬆ Import CSV</button>`;
    ["#spChart", "#spStats", "#spCats", "#spSubs", "#spInsights", "#spPane"].forEach(s => { const n = $(s); if (n) n.innerHTML = ""; });
    return;
  }
  let sel = VIEW.spMonth && D.months[VIEW.spMonth] ? VIEW.spMonth : D.list.at(-1);
  VIEW.spMonth = sel;
  const cur = D.months[sel], base = spBaseline(D, sel), prev = D.months[spAddMonth(sel, -1)];
  const vsAvg = base.avg ? cur.spend / base.avg - 1 : null, vsPrev = prev && prev.spend ? cur.spend / prev.spend - 1 : null;
  const isNow = sel === D.now, today = new Date(), dim = new Date(Date.UTC(+sel.slice(0, 4), +sel.slice(5, 7), 0)).getUTCDate();
  const daysIn = isNow ? today.getUTCDate() : dim;
  const proj = isNow && daysIn >= 3 ? cur.spend / daysIn * dim : null;
  const tone = v => v == null ? "muted" : v > 0.005 ? "neg" : v < -0.005 ? "pos" : "muted";   // dépenser plus = rouge
  const pctS = v => v == null ? "—" : (v > 0 ? "+" : "") + (v * 100).toFixed(0) + "%";

  $("#spHero").innerHTML = `
    <div class="hv-label">Spent in ${spMonthName(sel)}${isNow ? " · so far" : ""}</div>
    <div class="hv-val">${eur0(cur.spend)}</div>
    <div class="hv-chg num">
      <span class="${tone(vsAvg)}">${pctS(vsAvg)}<span class="k">vs ${base.n}-month avg (${eur0(base.avg)})</span></span>
      ${vsPrev != null ? `<span class="${tone(vsPrev)}">${pctS(vsPrev)}<span class="k">vs ${spMonthName(spAddMonth(sel, -1), true)}</span></span>` : ""}
      ${proj ? `<span class="muted hv-note">on pace for ${eur0(proj)} (day ${daysIn} of ${dim})</span>` : ""}
    </div>`;
  const i = D.list.indexOf(sel);
  $("#spMeta").innerHTML = `
    <div class="sp-month">
      <button class="btn icon" data-spmonth="${D.list[i - 1] || ""}" ${i > 0 ? "" : "disabled"} title="Previous month">‹</button>
      <span class="lbl">${spMonthName(sel)}</span>
      <button class="btn icon" data-spmonth="${D.list[i + 1] || ""}" ${i < D.list.length - 1 ? "" : "disabled"} title="Next month">›</button>
    </div>
    <div class="sp-actions"><button class="btn" data-sprules>⚙ Rules</button><button class="btn primary" data-spimport>⬆ Import CSV</button></div>`;

  renderSpChart(D, sel, base);

  /* indicateurs */
  const last12 = D.list.filter(m => m <= sel).slice(-12);
  const tot12 = last12.reduce((s, m) => s + D.months[m].spend, 0);
  const spendTx = D.tx.filter(t => t.m === sel && t.kind === "spend" && !S.hidden.includes(t.cat) && t.eur < 0);
  const big = spendTx.reduce((b, t) => (!b || t.eur < b.eur) ? t : b, null);
  const invested = cur.flows.investing || 0, saved = cur.flows.savings || 0;
  const cells = [
    ["Per day", eur0(cur.spend / Math.max(1, daysIn)), `${daysIn} day${daysIn > 1 ? "s" : ""}${isNow ? " so far" : ""}`],
    ["Transactions", String(cur.n), cur.n ? `avg ticket ${eur2(cur.spend / cur.n)}` : ""],
    ["Paid back to you", `<span class="pos">${eur0(cur.back)}</span>`, `net spending ${eur0(cur.spend - cur.back)}`],
    ["Invested", `<span class="${invested > 0 ? "" : "muted"}">${eur0(invested)}</span>`, saved ? `saved ${eur0(saved)}` : "not counted as spending"],
    ["Last 12 months", eur0(tot12), `${eur0(tot12 / Math.max(1, last12.length))} / month`],
    ["Biggest expense", big ? eur0(-big.eur) : "—", big ? escHtml(big.s) : ""],
  ];
  const st = $("#spStats"); st.style.setProperty("--n", cells.length);
  st.innerHTML = cells.map(([l, v, s]) => `<div class="kpi"><div class="label">${l}</div><div class="val">${v}</div><div class="sub">${s}</div></div>`).join("");

  /* catégories du mois (clic sur la pastille = exclure / réintégrer) */
  const cats = Object.keys(SP_CATS).filter(c => SP_CATS[c].kind === "spend");
  const rows = cats.map(c => ({ c, v: S.hidden.includes(c) ? (cur.flows[c] || 0) : (cur.cats[c] || 0), avg: base.cat[c] || 0, off: S.hidden.includes(c) }))
    .filter(r => Math.abs(r.v) > 0.5 || r.avg > 0.5 || r.off).sort((a, b) => (a.off - b.off) || (b.v - a.v));
  const maxV = Math.max(1, ...rows.map(r => r.v));
  $("#spCats").innerHTML = `<div class="panel-head"><h2>Categories <span class="tag">${spMonthName(sel, true)}</span></h2><span class="muted num">vs avg</span></div>
    ${rows.map(r => {
      const d = r.avg > 1 ? r.v / r.avg - 1 : null;
      return `<div class="sp-cat${r.off ? " off" : ""}">
        <button class="sp-sw" data-sptoggle="${r.c}" style="--c:${SP_CATS[r.c].color}" title="${r.off ? "Count again as spending" : "Exclude from spending"}"></button>
        <div class="sp-nm"><span>${SP_CATS[r.c].name}</span><i style="width:${Math.max(0, r.v / maxV * 100).toFixed(1)}%;background:${SP_CATS[r.c].color}"></i></div>
        <span class="sp-amt num">${eur0(r.v)}</span>
        <span class="sp-d num ${r.off ? "muted" : tone(d)}">${r.off ? "excluded" : pctS(d)}</span>
      </div>`;
    }).join("")}
    <div class="sp-hint">Tap a colour square to exclude a category from spending (or count it again).</div>`;

  /* abonnements détectés */
  const rec = spRecurring(D);
  const recM = rec.reduce((s, r) => s + r.monthly, 0);
  $("#spSubs").innerHTML = `<div class="panel-head"><h2>Recurring <span class="tag">${eur0(recM)}/mo</span></h2><span class="muted num">${eur0(recM * 12)}/yr</span></div>
    ${rec.length ? rec.slice(0, 10).map(r => `<div class="al-row"><span class="sw" style="background:${SP_CATS[r.cat].color}"></span>
      <span class="nm"><b>${escHtml(r.name)}</b><small>${SP_CATS[r.cat].name}</small></span>
      <span class="pc num"></span><span class="amt num">${eur2(r.monthly)}</span></div>`).join("")
      : `<div class="muted" style="font-size:12px">No recurring payment found in the last months.</div>`}`;

  /* analyses automatiques */
  const ins = [];
  if (base.avg) ins.push(`${spMonthName(sel)}${isNow ? " so far" : ""}: <b>${eur0(cur.spend)}</b>, ${vsAvg >= 0 ? `<span class="neg">${pctS(vsAvg)}</span> above` : `<span class="pos">${pctS(-vsAvg).replace("+", "")}</span> below`} your ${base.n}-month average.`);
  const deltas = cats.filter(c => !S.hidden.includes(c)).map(c => ({ c, d: (cur.cats[c] || 0) - (base.cat[c] || 0) })).sort((a, b) => Math.abs(b.d) - Math.abs(a.d));
  if (deltas[0] && Math.abs(deltas[0].d) > 30) { const x = deltas[0]; ins.push(`Biggest change: <b>${SP_CATS[x.c].name}</b> ${x.d > 0 ? `<span class="neg">+${eur0(x.d)}</span>` : `<span class="pos">${eur0(x.d)}</span>`} vs usual (${eur0(cur.cats[x.c] || 0)} vs ${eur0(base.cat[x.c] || 0)} avg).`); }
  const byM = {};
  for (const t of spendTx) (byM[t.key] = byM[t.key] || { s: t.s, v: 0, n: 0 }), byM[t.key].v -= t.eur, byM[t.key].n++;
  const topM = Object.values(byM).sort((a, b) => b.v - a.v)[0];
  if (topM) ins.push(`Most spent at <b>${escHtml(topM.s)}</b>: ${eur0(topM.v)} over ${topM.n} payment${topM.n > 1 ? "s" : ""}.`);
  const bigP = D.tx.filter(t => t.m === sel && t.cat === "bigtransfer");
  for (const t of bigP.slice(0, 2)) ins.push(`Large transfer of <b>${eur0(-t.eur)}</b> (${escHtml(t.s)}) ${S.hidden.includes("bigtransfer") ? "left out of spending. Tap its colour square in Categories to count large transfers." : "counted as spending."}`);
  if (invested > 0) ins.push(`<b>${eur0(invested)}</b> went to investments this month (Trade Republic, Revolut, crypto). Not counted as spending.`);
  if (recM) ins.push(`Recurring payments: <b>${eur0(recM)}/month</b>, ${eur0(recM * 12)} a year.`);
  // jours de la semaine, sur les 90 derniers jours
  const cutoff = new Date(Date.now() - 90 * 864e5).toISOString().slice(0, 10), wk = Array(7).fill(0);
  for (const t of D.tx) if (t.day >= cutoff && t.kind === "spend" && !S.hidden.includes(t.cat) && t.cat !== "people" && t.cat !== "taxes") wk[(new Date(t.day + "T00:00:00Z").getUTCDay() + 6) % 7] -= t.eur;
  const wkAvg = wk.map(v => v / 13), wkMax = Math.max(1, ...wkAvg), DAYS = ["Mon", "Tue", "Wed", "Thu", "Fri", "Sat", "Sun"];
  const hi = wkAvg.indexOf(Math.max(...wkAvg)), lo = wkAvg.indexOf(Math.min(...wkAvg));
  $("#spInsights").innerHTML = `<div class="panel-head"><h2>Insights</h2></div>
    <ul class="sp-ins">${ins.map(x => `<li>${x}</li>`).join("")}</ul>
    <div class="sp-week-h">Average day, last 90 days <span class="muted">(excl. transfers & taxes)</span></div>
    <div class="sp-week">${wkAvg.map((v, k) => `<div class="${k === hi ? "hi" : ""}" title="${DAYS[k]}: ${eur0(v)} on average"><i style="height:${(v / wkMax * 100).toFixed(1)}%"></i><span>${DAYS[k][0]}</span></div>`).join("")}</div>
    <div class="sp-hint">Most on ${DAYS[hi]} (${eur0(wkAvg[hi])}), least on ${DAYS[lo]} (${eur0(wkAvg[lo])}).</div>`;

  renderSpPane(D, sel);
}

/* graphique : barres mensuelles empilées par catégorie, moyenne en pointillés, clic = choisir le mois */
function renderSpChart(D, sel, base) {
  const host = $("#spChart"); if (!host) return;
  const S = spState();
  const W = Math.max(280, Math.round(host.clientWidth || 640)); SP.chartW = W;
  const n = Math.min(D.list.length, W < 600 ? 7 : W < 1000 ? 10 : 13);
  const end = Math.max(D.list.indexOf(sel) + 1, Math.min(D.list.length, D.list.indexOf(sel) + 1 + Math.floor(n / 3)));
  const ms = D.list.slice(Math.max(0, end - n), end);
  const H = W < 600 ? 220 : 280, AX = 60, TOP = 14, BOT = 26, pw = W - AX, ph = H - TOP - BOT;
  const order = Object.keys(SP_CATS).filter(c => SP_CATS[c].kind === "spend" && !S.hidden.includes(c));
  const hi = Math.max(1, ...ms.map(m => D.months[m].spend), base.avg) * 1.08;
  const raw = hi / 4, mag = Math.pow(10, Math.floor(Math.log10(raw))), f = raw / mag, step = (f <= 1 ? 1 : f <= 2 ? 2 : f <= 2.5 ? 2.5 : f <= 5 ? 5 : 10) * mag;
  const top = Math.ceil(hi / step) * step, Y = v => TOP + ph - v / top * ph;
  const slot = pw / ms.length, bw = Math.min(54, slot * 0.62);
  let svg = "";
  for (let v = 0; v <= top + 1e-9; v += step) svg += `<line class="ch-grid" x1="0" x2="${pw}" y1="${Y(v).toFixed(1)}" y2="${Y(v).toFixed(1)}"/><text class="ch-axis" x="${pw + 8}" y="${(Y(v) + 4).toFixed(1)}">${eur0(v)}</text>`;
  ms.forEach((m, k) => {
    const o = D.months[m], x = k * slot + (slot - bw) / 2;
    let y = TOP + ph;
    const op = m === sel ? 1 : 0.42;
    for (const c of order) {
      const v = Math.max(0, o.cats[c] || 0); if (v < 0.01) continue;
      const h = v / top * ph; y -= h;
      svg += `<rect x="${x.toFixed(1)}" y="${y.toFixed(1)}" width="${bw.toFixed(1)}" height="${Math.max(0.5, h).toFixed(1)}" fill="${SP_CATS[c].color}" opacity="${op}"/>`;
    }
    if (m === sel) svg += `<rect class="sp-selbox" x="${(x - 3).toFixed(1)}" y="${TOP}" width="${(bw + 6).toFixed(1)}" height="${ph}"/>`;
    svg += `<text class="ch-axis${m === sel ? " sel" : ""}" x="${(k * slot + slot / 2).toFixed(1)}" y="${H - 8}" text-anchor="middle">${spMonthName(m, true)}</text>`;
    svg += `<rect class="sp-hit" data-spmonth="${m}" x="${(k * slot).toFixed(1)}" y="0" width="${slot.toFixed(1)}" height="${H}" fill="transparent"/>`;
  });
  if (base.avg) svg += `<line class="sp-avg" x1="0" x2="${pw}" y1="${Y(base.avg).toFixed(1)}" y2="${Y(base.avg).toFixed(1)}"/>
    <g class="ch-tag"><rect x="${pw + 1}" y="${(Y(base.avg) - 10).toFixed(1)}" width="${AX - 2}" height="20" rx="2" style="fill:#4a4e5a"/><text x="${pw + 6}" y="${(Y(base.avg) + 4).toFixed(1)}">avg</text></g>`;
  host.innerHTML = `<svg viewBox="0 0 ${W} ${H}" width="${W}" height="${H}">
    <line class="ch-frame" x1="${pw + 0.5}" x2="${pw + 0.5}" y1="0" y2="${H}"/><line class="ch-frame" x1="0" x2="${W}" y1="${TOP + ph + 0.5}" y2="${TOP + ph + 0.5}"/>${svg}</svg>
    <div class="spark-tip hidden" id="spTip"></div>`;
  const tip = $("#spTip"), s = host.firstElementChild;
  s.addEventListener("pointermove", e => {
    const hit = e.target.closest && e.target.closest(".sp-hit"); if (!hit) { tip.classList.add("hidden"); return; }
    const m = hit.dataset.spmonth, o = D.months[m];
    const tops = Object.entries(o.cats).filter(([, v]) => v > 0.5).sort((a, b) => b[1] - a[1]).slice(0, 3);
    tip.innerHTML = `<b class="num">${spMonthName(m)} · ${eur0(o.spend)}</b>${tops.map(([c, v]) => `<span>${SP_CATS[c].name} ${eur0(v)}</span>`).join("")}`;
    const r = s.getBoundingClientRect();
    tip.style.left = Math.min(r.width - 170, Math.max(0, e.clientX - r.left + 12)) + "px";
    tip.classList.remove("hidden");
  });
  s.addEventListener("pointerleave", () => tip.classList.add("hidden"));
}

/* tri des transactions : date (récentes d'abord), montant (plus grosses dépenses d'abord), libellé ou catégorie (A → Z) */
const SP_SORT_DIR = { date: -1, amt: -1, merchant: 1, cat: 1 };
const SP_SORT_VAL = { date: t => t.d, amt: t => -t.eur, merchant: t => t.key, cat: t => SP_CATS[t.cat].name };
function spSortFn() {
  const { key, dir } = VIEW.spSort || { key: "date", dir: -1 }, v = SP_SORT_VAL[key] || SP_SORT_VAL.date;
  return (a, b) => { const x = v(a), y = v(b); return ((x < y ? -1 : x > y ? 1 : 0) * dir) || (a.d < b.d ? 1 : a.d > b.d ? -1 : 0); };
}
function spSortHead(key, label, cls) {
  const s = VIEW.spSort || { key: "date", dir: -1 }, on = s.key === key;
  return `<th class="${cls}${on ? " sorted" : ""}" data-spsort="${key}" title="Sort by ${label.toLowerCase()}">${label} <span class="arr">${on ? (s.dir < 0 ? "▼" : "▲") : ""}</span></th>`;
}

/* onglets du bas : transactions du mois, marchands, flux d'argent */
function renderSpPane(D, sel) {
  const pane = $("#spPane"); if (!pane) return;
  const S = spState(), tab = VIEW.spTab || "tx";
  $$("#spTabs [data-sptab]").forEach(b => b.classList.toggle("active", b.dataset.sptab === tab));
  const catOpts = cur => Object.keys(SP_CATS).map(c => `<option value="${c}"${c === cur ? " selected" : ""}>${SP_CATS[c].name}${SP_CATS[c].kind === "spend" ? "" : " (not spending)"}</option>`).join("");
  if (tab === "tx") {
    const f = VIEW.spFilter || "spend", q = spNorm(VIEW.spQuery || "");
    const list = D.tx.filter(t => t.m === sel)
      .filter(t => f === "all" ? true : f === "spend" ? (t.kind === "spend" && !S.hidden.includes(t.cat)) : !(t.kind === "spend" && !S.hidden.includes(t.cat)))
      .filter(t => !q || t.key.includes(q) || spNorm(SP_CATS[t.cat].name).includes(q))
      .sort(spSortFn());
    const total = list.reduce((s, t) => s + t.eur, 0);
    pane.innerHTML = `<div class="panel-head sp-tools">
        <div class="seg seg-mini" id="spFilter">${[["spend", "Spending"], ["other", "Not counted"], ["all", "All"]].map(([k, l]) => `<button data-spfilter="${k}" class="${k === f ? "active" : ""}">${l}</button>`).join("")}</div>
        <input class="sp-q" id="spQuery" placeholder="Search merchant or category" value="${escHtml(VIEW.spQuery || "")}">
        <span class="muted num">${list.length} · ${eur2(total)}</span>
      </div>
      <div class="table-scroll"><table class="tbl sp-tbl sp-txtbl">
        <thead><tr>${spSortHead("date", "Date", "")}${spSortHead("merchant", "Merchant", "l")}${spSortHead("cat", "Category", "l")}${spSortHead("amt", "Amount", "")}</tr></thead>
        <tbody>${list.slice(0, 400).map(t => {
          const counted = t.kind === "spend" && !S.hidden.includes(t.cat);
          return `<tr class="${counted ? "" : "dim"}">
            <td class="num">${new Date(t.day + "T00:00:00Z").toLocaleDateString("en-GB", { day: "2-digit", month: "short", timeZone: "UTC" })}</td>
            <td class="l"><div class="sp-m">${escHtml(t.s)}${t.st === "P" ? ` <span class="mini-tag">pending</span>` : ""}</div><div class="sp-t">${t.t}</div></td>
            <td class="l"><span class="sp-dot" style="background:${SP_CATS[t.cat].color}"></span><select class="sp-sel" data-spkey="${escHtml(t.key)}" title="Applies to every transaction with this label">${catOpts(t.cat)}</select></td>
            <td class="num ${t.eur > 0 ? "pos" : ""}">${t.eur > 0 ? "+" : ""}${eur2(t.eur)}</td></tr>`;
        }).join("") || `<tr><td colspan="4" class="empty">Nothing here for ${spMonthName(sel)}.</td></tr>`}</tbody></table></div>`;
  } else if (tab === "merchants") {
    const span = VIEW.spSpan || "month", ms = new Set(span === "month" ? [sel] : D.list.filter(m => m <= sel).slice(-12));
    const by = {};
    for (const t of D.tx) {
      if (!ms.has(t.m) || t.kind !== "spend" || S.hidden.includes(t.cat)) continue;
      const b = by[t.key] = by[t.key] || { s: t.s, cat: t.cat, v: 0, n: 0 };
      b.v -= t.eur; if (t.eur < 0) b.n++;
    }
    const rows = Object.values(by).filter(b => b.v > 0.005).sort((a, b) => b.v - a.v).slice(0, 40);
    const tot = rows.reduce((s, b) => s + b.v, 0) || 1;
    pane.innerHTML = `<div class="panel-head sp-tools"><div class="seg seg-mini">${[["month", spMonthName(sel, true)], ["year", "12 months"]].map(([k, l]) => `<button data-spspan="${k}" class="${k === span ? "active" : ""}">${l}</button>`).join("")}</div>
        <span class="muted">Top merchants by amount spent</span></div>
      <div class="table-scroll"><table class="tbl sp-tbl"><thead><tr><th class="no-sort">#</th><th class="no-sort l">Merchant</th><th class="no-sort l">Category</th><th class="no-sort">Payments</th><th class="no-sort">Average</th><th class="no-sort">Total</th><th class="no-sort">Share</th></tr></thead>
      <tbody>${rows.map((b, k) => `<tr><td class="num">${k + 1}</td><td class="l"><div class="sp-m">${escHtml(b.s)}</div></td>
        <td class="l"><span class="sp-dot" style="background:${SP_CATS[b.cat].color}"></span>${SP_CATS[b.cat].name}</td>
        <td class="num">${b.n}</td><td class="num muted">${eur2(b.v / Math.max(1, b.n))}</td><td class="num">${eur0(b.v)}</td><td class="num muted">${(b.v / tot * 100).toFixed(1)}%</td></tr>`).join("")}</tbody></table></div>`;
  } else {
    const ms = D.list.filter(m => m <= sel).slice(-12);
    const lines = [["Spent", m => D.months[m].spend], ["Paid back to you", m => D.months[m].back],
      ...["investing", "savings", "own", "loan"].map(c => [SP_CATS[c].name, m => D.months[m].flows[c] || 0]),
      ...S.hidden.map(c => [`${SP_CATS[c].name} (excluded)`, m => D.months[m].flows[c] || 0])];
    pane.innerHTML = `<div class="panel-head sp-tools"><span class="muted">Where the money went, month by month. Positive = money out. Only "Spent" counts as spending.</span></div>
      <div class="table-scroll"><table class="tbl sp-tbl"><thead><tr><th class="no-sort">Flow</th>${ms.map(m => `<th class="no-sort${m === sel ? " sel" : ""}">${spMonthName(m, true)}</th>`).join("")}<th class="no-sort">12 months</th></tr></thead>
      <tbody>${lines.map(([l, fn]) => { const v = ms.map(fn), s = v.reduce((a, b) => a + b, 0); return Math.abs(s) < 0.5 ? "" :
        `<tr><td>${l}</td>${v.map((x, k) => `<td class="num${ms[k] === sel ? " sel" : ""}${Math.abs(x) < 0.5 ? " muted" : ""}">${Math.abs(x) < 0.5 ? "—" : eur0(x)}</td>`).join("")}<td class="num"><b>${eur0(s)}</b></td></tr>`; }).join("")}</tbody></table></div>`;
  }
}

function spRulesModal() {
  const S = spState();
  const m = el("div", "modal");
  const rules = Object.entries(S.rules).sort((a, b) => a[0] < b[0] ? -1 : 1);
  m.innerHTML = `<h3>Spending rules <button class="x">&times;</button></h3>
    <div class="field full"><label>Your name, as it appears on transfers</label><input id="sp_me" value="${escHtml(S.me.join(", "))}" placeholder="First Last">
      <div class="hint">Transfers from or to an account in your name count as own transfers, not spending. Several names: separate with commas.</div></div>
    <div class="settings-row"><div class="info"><div class="t">Your category corrections</div>
      <div class="d">Set from the category menu in Transactions. Each applies to every transaction with that label.</div></div></div>
    <div class="sp-rules">${rules.length ? rules.map(([k, c]) => `<div class="sp-rule"><span>${escHtml(k)}</span><b>${SP_CATS[c] ? SP_CATS[c].name : c}</b><button class="cash-del" data-sprdel="${escHtml(k)}" title="Remove">${ICON.trash}</button></div>`).join("") : `<div class="muted" style="font-size:12px">None yet.</div>`}</div>
    <div class="modal-actions"><button class="btn" id="sp_cancel">Close</button><button class="btn primary" id="sp_ok">Save</button></div>`;
  const back = openModal(m), close = () => back.remove();
  m.querySelector(".x").onclick = close; $("#sp_cancel", m).onclick = close;
  m.addEventListener("click", e => {
    const d = e.target.closest("[data-sprdel]"); if (!d) return;
    delete S.rules[d.dataset.sprdel]; d.closest(".sp-rule").remove(); saveState(); renderSpending();
  });
  $("#sp_ok", m).onclick = () => {
    S.me = $("#sp_me", m).value.split(",").map(x => x.trim()).filter(Boolean);
    saveState(); renderSpending(); close(); toast("Spending rules saved");
  };
}
const escHtml = s => String(s == null ? "" : s).replace(/[&<>"]/g, c => ({ "&": "&amp;", "<": "&lt;", ">": "&gt;", '"': "&quot;" })[c]);

/* ---- pages Wealth / Spending ---- */
function setPage(p) {
  if (p !== "spending") p = "wealth";
  VIEW.page = p;
  try { localStorage.setItem("wealth_page", p); } catch (e) {}
  if (location.hash !== "#" + p) history.replaceState(null, "", "#" + p);
  document.body.classList.toggle("page-spending", p === "spending");
  $$("#pageNav [data-page]").forEach(b => b.classList.toggle("active", b.dataset.page === p));
  $$(".page").forEach(x => x.classList.toggle("active", x.dataset.page === p));
  if (p === "spending") renderSpending(); else renderSparkline();
}
function wireSpending() {
  $$("#pageNav [data-page]").forEach(b => b.onclick = () => setPage(b.dataset.page));
  window.addEventListener("hashchange", () => setPage(location.hash.slice(1)));
  const file = $("#spFile");
  file.onchange = () => {
    const f = file.files && file.files[0]; if (!f) return;
    const r = new FileReader();
    r.onload = () => {
      try {
        const res = spImportCSV(r.result);
        saveState(); renderSpending();
        toast(`Imported ${res.added} new transaction${res.added === 1 ? "" : "s"}${res.updated ? `, ${res.updated} updated` : ""}${res.removed ? `, ${res.removed} cancelled removed` : ""}`);
      } catch (e) { toast("Import failed: " + e.message, true); }
      file.value = "";
    };
    r.readAsText(f);
  };
  const page = $("#spPage");
  page.addEventListener("click", e => {
    const g = s => e.target.closest(s);
    let n;
    if ((n = g("[data-spimport]"))) return file.click();
    if ((n = g("[data-sprules]"))) return spRulesModal();
    if ((n = g("[data-spmonth]")) && n.dataset.spmonth) { VIEW.spMonth = n.dataset.spmonth; return renderSpending(); }
    if ((n = g("[data-sptoggle]"))) {
      const S = spState(), c = n.dataset.sptoggle;
      S.hidden = S.hidden.includes(c) ? S.hidden.filter(x => x !== c) : [...S.hidden, c];
      saveState(); return renderSpending();
    }
    if ((n = g("[data-sptab]"))) { VIEW.spTab = n.dataset.sptab; return renderSpPane(spData(), VIEW.spMonth); }
    if ((n = g("[data-spfilter]"))) { VIEW.spFilter = n.dataset.spfilter; return renderSpPane(spData(), VIEW.spMonth); }
    if ((n = g("[data-spspan]"))) { VIEW.spSpan = n.dataset.spspan; return renderSpPane(spData(), VIEW.spMonth); }
    if ((n = g("[data-spsort]"))) {                                     // même colonne : sens inverse ; nouvelle colonne : sens naturel
      const k = n.dataset.spsort, cur = VIEW.spSort || { key: "date", dir: -1 };
      VIEW.spSort = cur.key === k ? { key: k, dir: -cur.dir } : { key: k, dir: SP_SORT_DIR[k] };
      return renderSpPane(spData(), VIEW.spMonth);
    }
  });
  page.addEventListener("change", e => {
    const s = e.target.closest(".sp-sel"); if (!s) return;
    const S = spState(), label = s.dataset.spkey;
    S.rules[label] = s.value;
    saveState(); renderSpending();
    toast(`Every "${label}" transaction is now ${SP_CATS[s.value].name}`);
  });
  page.addEventListener("input", e => {
    if (e.target.id !== "spQuery") return;
    VIEW.spQuery = e.target.value;
    clearTimeout(SP.qT); SP.qT = setTimeout(() => { renderSpPane(spData(), VIEW.spMonth); const q = $("#spQuery"); if (q) { q.focus(); q.setSelectionRange(q.value.length, q.value.length); } }, 200);
  });
  const host = $("#spChart");
  if (host && window.ResizeObserver) new ResizeObserver(() => {
    const w = Math.round(host.clientWidth);
    if (VIEW.page === "spending" && w && Math.abs(w - (SP.chartW || 0)) > 2) { const D = spData(); renderSpChart(D, VIEW.spMonth, spBaseline(D, VIEW.spMonth)); }
  }).observe(host);
  let start = location.hash.slice(1);
  if (start !== "spending" && start !== "wealth") { try { start = localStorage.getItem("wealth_page") || "wealth"; } catch (e) { start = "wealth"; } }
  setPage(start);
}

/* ============================ Trade modal ============================ */
const ICON = {
  edit: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M12 20h9"/><path d="M16.5 3.5a2.1 2.1 0 0 1 3 3L7 19l-4 1 1-4Z"/></svg>`,
  trash: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 6h18M8 6V4h8v2m-9 0v14a2 2 0 0 0 2 2h6a2 2 0 0 0 2-2V6"/></svg>`,
  plus: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2.2"><path d="M12 5v14M5 12h14"/></svg>`,
  refresh: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M21 12a9 9 0 1 1-2.6-6.4M21 3v6h-6"/></svg>`,
  gear: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><circle cx="12" cy="12" r="3"/><path d="M19.4 15a1.6 1.6 0 0 0 .3 1.8l.1.1a2 2 0 1 1-2.8 2.8l-.1-.1a1.6 1.6 0 0 0-2.7 1.1 2 2 0 1 1-4 0 1.6 1.6 0 0 0-2.7-1.1l-.1.1a2 2 0 1 1-2.8-2.8l.1-.1a1.6 1.6 0 0 0-1.1-2.7 2 2 0 1 1 0-4 1.6 1.6 0 0 0 1.1-2.7l-.1-.1a2 2 0 1 1 2.8-2.8l.1.1a1.6 1.6 0 0 0 1.8.3H9a1.6 1.6 0 0 0 1-1.5 2 2 0 1 1 4 0 1.6 1.6 0 0 0 1 1.5 1.6 1.6 0 0 0 1.8-.3l.1-.1a2 2 0 1 1 2.8 2.8l-.1.1a1.6 1.6 0 0 0-.3 1.8V9a1.6 1.6 0 0 0 1.5 1 2 2 0 1 1 0 4 1.6 1.6 0 0 0-1.5 1Z"/></svg>`,
  eye: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M2 12s3.6-7 10-7 10 7 10 7-3.6 7-10 7S2 12 2 12Z"/><circle cx="12" cy="12" r="3"/></svg>`,
  eyeOff: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M3 3l18 18"/><path d="M10.6 5.1A10.4 10.4 0 0 1 12 5c6.4 0 10 7 10 7a17.6 17.6 0 0 1-3.2 4.1M6.5 6.6C3.6 8.5 2 12 2 12s3.6 7 10 7a9.8 9.8 0 0 0 4.3-1"/><path d="M9.9 9.9a3 3 0 0 0 4.2 4.2"/></svg>`,
  lock: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><rect x="4" y="11" width="16" height="10" rx="2"/><path d="M8 11V7a4 4 0 0 1 8 0v4"/></svg>`,
  print: `<svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2"><path d="M6 9V3h12v6"/><rect x="4" y="9" width="16" height="7" rx="2"/><path d="M8 16h8v5H8z"/></svg>`,
};

function openModal(node) {
  const back = el("div", "modal-back");
  back.appendChild(node);
  back.addEventListener("click", e => { if (e.target === back) back.remove(); });
  document.body.appendChild(back);
  const first = node.querySelector("input,select"); if (first) first.focus();
  return back;
}

function tradeModal(editIdx = null) {
  const t = editIdx != null ? STATE.trades[editIdx] : { date: new Date().toISOString().slice(0, 10), asset: "", type: "Stock", venue: "", side: "Buy", qty: "", price: "", fee: 0, ccy: "USD" };
  const assetList = [...new Set([...Object.keys(ASSET_META), ...STATE.trades.map(x => x.asset)])].sort();
  const settleChecked = editIdx != null ? !!t.settle : true;
  const m = el("div", "modal");
  m.innerHTML = `
    <h3>${editIdx != null ? "Edit" : "Add"} trade <button class="x">&times;</button></h3>
    <div class="form-grid">
      <div class="field"><label>Date</label><input type="date" id="f_date" value="${t.date}"></div>
      <div class="field"><label>Asset</label><input id="f_asset" list="assetOpts" value="${t.asset}" placeholder="e.g. BTC, COIN">
        <datalist id="assetOpts">${assetList.map(a => `<option value="${a.replace(/"/g, "&quot;")}">`).join("")}</datalist></div>
      <div class="field"><label>Type</label><select id="f_type"><option${t.type === "Stock" ? " selected" : ""}>Stock</option><option${t.type === "Crypto" ? " selected" : ""}>Crypto</option></select></div>
      <div class="field"><label>Venue</label><input id="f_venue" value="${t.venue}" placeholder="Revolut, Nexo…"></div>
      <div class="field"><label>Side</label><select id="f_side"><option${t.side === "Buy" ? " selected" : ""}>Buy</option><option${t.side === "Sell" ? " selected" : ""}>Sell</option></select></div>
      <div class="field"><label>Currency</label><select id="f_ccy">${CCYS.map(c => `<option${t.ccy === c ? " selected" : ""}>${c}</option>`).join("")}</select></div>
      <div class="field"><label>Quantity</label><input id="f_qty" type="number" step="any" value="${t.qty}" placeholder="0.00"></div>
      <div class="field"><label>Price (per unit)</label><input id="f_price" type="number" step="any" value="${t.price}" placeholder="0.00"></div>
      <div class="field"><label>Fee</label><input id="f_fee" type="number" step="any" value="${t.fee || 0}"></div>
      <div class="field"><label>FX (EUR→USD)</label><input id="f_fx" type="number" step="any" value="${FX().toFixed(4)}">
        <div class="hint">Used only for EUR trades → stored USD cost</div></div>
      <div class="field full" id="f_srcbox" style="display:none;background:var(--surface-2);border:1px solid var(--border);border-radius:10px;padding:12px">
        <label>Live price feed <span class="muted" style="text-transform:none;font-weight:400">— new asset, tell it where to price from</span></label>
        <div style="display:flex;gap:8px;margin-top:4px">
          <select id="f_src" style="flex:0 0 46%">
            <option value="finnhub">Stock · Finnhub</option>
            <option value="coingecko">Crypto · CoinGecko</option>
            <option value="mexc">MEXC pair</option>
            <option value="manual">Manual price</option>
          </select>
          <input id="f_sym" placeholder="ticker / id / pair" style="flex:1">
          <span class="muted" style="font-size:.85rem;align-self:center">×</span><input id="f_mult" type="number" step="any" value="1" title="Multiplier — scale the feed price (e.g. track SPY × 0.0505)" style="width:90px">
        </div>
        <div class="hint" id="f_srchint"></div>
      </div>
      <div class="computed full"><span class="muted">Total cost (USD, incl. fee)</span><span id="f_total" class="num">—</span></div>
      <label class="settle-row full"><input type="checkbox" id="f_settle"${settleChecked ? " checked" : ""}>
        <span>Settle in cash — updates your <b id="f_settleccy">${t.ccy || "USD"}</b> balance</span></label>
    </div>
    <div class="modal-actions">
      <button class="btn" id="f_cancel">Cancel</button>
      <button class="btn primary" id="f_save">${editIdx != null ? "Save changes" : "Add trade"}</button>
    </div>`;
  const back = openModal(m);
  const close = () => back.remove();
  m.querySelector(".x").onclick = close;
  $("#f_cancel", m).onclick = close;

  const calc = () => {
    const qty = parseFloat($("#f_qty", m).value) || 0;
    const price = parseFloat($("#f_price", m).value) || 0;
    const fee = parseFloat($("#f_fee", m).value) || 0;
    const ccy = $("#f_ccy", m).value;
    const fx = parseFloat($("#f_fx", m).value) || 1;
    const side = $("#f_side", m).value.toLowerCase();
    let gross = qty * price;
    let total = side === "buy" ? gross + fee : gross - fee;   // native ccy
    if (ccy === "EUR") total *= fx;                            // → USD
    $("#f_total", m).textContent = "$" + total.toLocaleString("en-US", { maximumFractionDigits: 2 });
    return total;
  };
  ["f_qty", "f_price", "f_fee", "f_ccy", "f_fx", "f_side"].forEach(id => { $("#" + id, m).oninput = calc; $("#" + id, m).onchange = calc; });
  $("#f_ccy", m).addEventListener("change", () => { $("#f_settleccy", m).textContent = $("#f_ccy", m).value; });
  // auto-set type from known asset
  const symHint = s => ({ finnhub: "US ticker (e.g. AAPL). Foreign index ETF? Use a US proxy like SPY and set × to scale.", coingecko: "CoinGecko id, e.g. bitcoin, solana, ripple", mexc: "MEXC pair, e.g. NOWONUSDT", manual: "no feed — set the price in ⚙ Settings" }[s] || "");
  const defSym = (a, s) => s === "finnhub" ? a.toUpperCase() : s === "coingecko" ? a.toLowerCase() : s === "mexc" ? a.toUpperCase() + "USDT" : "";
  const updateSrcBox = () => {
    const a = $("#f_asset", m).value.trim();
    const known = !!ASSET_META[a];
    const box = $("#f_srcbox", m);
    if (!a || known) { box.style.display = "none"; if (known) $("#f_type", m).value = metaFor(a).cls === "crypto" ? "Crypto" : "Stock"; return; }
    box.style.display = "";
    const reg = (STATE.assetMeta || {})[a];
    if (reg) { $("#f_src", m).value = reg.src || "manual"; $("#f_sym", m).value = reg.sym || ""; $("#f_mult", m).value = reg.mult || 1; }
    else { const s = $("#f_type", m).value === "Crypto" ? "coingecko" : "finnhub"; $("#f_src", m).value = s; $("#f_sym", m).value = defSym(a, s); $("#f_mult", m).value = 1; }
    $("#f_srchint", m).textContent = symHint($("#f_src", m).value);
  };
  $("#f_asset", m).oninput = updateSrcBox;
  $("#f_type", m).addEventListener("change", () => { const a = $("#f_asset", m).value.trim(); if (a && !ASSET_META[a] && !(STATE.assetMeta || {})[a]) { const s = $("#f_type", m).value === "Crypto" ? "coingecko" : "finnhub"; $("#f_src", m).value = s; $("#f_sym", m).value = defSym(a, s); $("#f_srchint", m).textContent = symHint(s); } });
  $("#f_src", m).addEventListener("change", () => { $("#f_srchint", m).textContent = symHint($("#f_src", m).value); const a = $("#f_asset", m).value.trim(); if (a) $("#f_sym", m).value = defSym(a, $("#f_src", m).value); });
  updateSrcBox();
  calc();

  $("#f_save", m).onclick = () => {
    const asset = $("#f_asset", m).value.trim();
    const qty = Math.abs(parseFloat($("#f_qty", m).value));
    const price = parseFloat($("#f_price", m).value);
    if (!asset || !qty || isNaN(price)) { toast("Fill asset, quantity and price", true); return; }
    const totalUSD = Math.abs(calc());
    const side = $("#f_side", m).value;
    const rec = {
      id: (editIdx != null && STATE.trades[editIdx].id) ? STATE.trades[editIdx].id : uid(),
      date: $("#f_date", m).value, asset, type: $("#f_type", m).value,
      venue: $("#f_venue", m).value.trim() || "—", side,
      qty, price, fee: parseFloat($("#f_fee", m).value) || 0,
      totalUSD: side === "Sell" ? -totalUSD : totalUSD, ccy: $("#f_ccy", m).value,
      settle: $("#f_settle", m).checked,
    };
    if (!ASSET_META[asset]) {   // new/user asset → remember its class + price feed
      STATE.assetMeta = STATE.assetMeta || {};
      STATE.assetMeta[asset] = { cls: rec.type === "Crypto" ? "crypto" : "stock",
        src: $("#f_src", m).value, sym: $("#f_sym", m).value.trim() || undefined,
        mult: parseFloat($("#f_mult", m).value) || 1 };
    }
    if (editIdx != null) STATE.trades[editIdx] = rec; else STATE.trades.push(rec);
    syncTradeCash(rec);
    saveState(); render(); close();
    toast(editIdx != null ? "Trade updated" : "Trade added");
    if (metaFor(asset).src !== "manual") refreshPrices();   // pull a live price for it now
  };
}

function deleteTrade(i) {
  const t = STATE.trades[i];
  if (!confirm(`Delete this trade?\n\n${t.date} · ${t.side} ${fmtQty(Math.abs(t.qty))} ${t.asset} @ ${t.price}`)) return;
  if (t.id) STATE.cash = (STATE.cash || []).filter(e => e.tradeId !== t.id);   // remove linked cash movement
  STATE.trades.splice(i, 1); saveState(); render(); toast("Trade deleted");
}

function deleteCash(i) {
  const e = (STATE.cash || [])[i];
  if (!e) return;
  if (e.tradeId) { toast("This came from a trade — edit or delete that trade instead", true); return; }
  // convert entries come in pairs (grp): remove both legs
  if (e.grp) STATE.cash = STATE.cash.filter(x => x.grp !== e.grp);
  else STATE.cash.splice(i, 1);
  saveState(); render(); toast("Cash entry removed");
}

function interestModal() {
  const today = new Date().toISOString().slice(0, 10);
  const I = interestTotals();
  const rows = [...(STATE.interest || [])].map((e, i) => ({ e, i }))
    .sort((a, b) => a.e.date < b.e.date ? 1 : a.e.date > b.e.date ? -1 : 0);
  const m = el("div", "modal");
  m.innerHTML = `<h3>Interest <button class="x">&times;</button></h3>
    <div class="cash-bals" style="margin-bottom:12px">
      <div class="cash-chip"><span class="cc">RECEIVED</span><span class="cv num pos">${money(I.received)}</span></div>
      <div class="cash-chip"><span class="cc">PAID</span><span class="cv num neg">${money(I.paid)}</span></div>
      <div class="cash-chip"><span class="cc">NET</span><span class="cv num ${cls(I.net)}">${money(I.net, { sign: true })}</span></div>
    </div>
    <div class="form-grid">
      <div class="field"><label>Date</label><input type="date" id="i_date" value="${today}"></div>
      <div class="field"><label>Type</label><select id="i_kind"><option value="received">Received (earned)</option><option value="paid">Paid (loan)</option></select></div>
      <div class="field"><label>Currency</label><select id="i_ccy">${CCYS.map(c => `<option${c === "USD" ? " selected" : ""}>${c}</option>`).join("")}</select></div>
      <div class="field"><label>Amount</label><input id="i_amt" type="number" step="any" placeholder="0.00"></div>
      <div class="field full"><label>Note</label><input id="i_note" placeholder="e.g. Nexo savings interest"></div>
    </div>
    <div class="modal-actions"><button class="btn primary" id="i_add">＋ Add entry</button></div>
    ${rows.length ? `<div class="settings-row"><div class="info"><div class="t" style="margin-top:12px">History (${rows.length})</div></div></div>
      <div class="cash-list" style="max-height:230px;overflow:auto">${rows.map(({ e, i }) => `<div class="cash-tx">
        <span class="k k-${e.kind === "paid" ? "withdraw" : "deposit"}">${e.kind === "paid" ? "Paid" : "Received"}</span>
        <span class="tn">${e.note || ""}${e.source ? ` <span class="muted">(${e.source})</span>` : ""}</span>
        <span class="td muted">${e.date}</span>
        <span class="ta num ${e.kind === "paid" ? "neg" : "pos"}">${moneyIn(Math.abs(e.amount), e.ccy || "USD", 2)}</span>
        <button class="cash-del" data-intdel="${i}" title="Delete">${ICON.trash}</button>
      </div>`).join("")}</div>` : `<div class="muted" style="font-size:.85rem;padding:8px 0">No interest logged yet.</div>`}
    <div class="modal-actions"><button class="btn" id="i_close">Close</button></div>`;
  const back = openModal(m); const close = () => back.remove();
  m.querySelector(".x").onclick = close; $("#i_close", m).onclick = close;
  $("#i_add", m).onclick = () => {
    const amt = Math.abs(parseFloat($("#i_amt", m).value));
    if (!amt) return toast("Enter an amount", true);
    const kind = $("#i_kind", m).value;
    STATE.interest = STATE.interest || [];
    STATE.interest.push({ date: $("#i_date", m).value, kind, ccy: $("#i_ccy", m).value, amount: amt, note: $("#i_note", m).value.trim() || (kind === "paid" ? "Loan interest" : "Interest earned") });
    saveState(); render(); close(); toast(`Interest ${kind} logged`);
  };
}
function deleteInterest(i) {
  const e = (STATE.interest || [])[i]; if (!e) return;
  if (!confirm(`Delete this interest entry?\n\n${e.date} · ${e.kind} · ${moneyIn(Math.abs(e.amount), e.ccy || "USD", 2)}`)) return;
  STATE.interest.splice(i, 1); saveState(); render(); toast("Interest entry removed");
}

function cashModal(kind) {
  const today = new Date().toISOString().slice(0, 10);
  const bal = cashBalances();
  const titles = { deposit: "Add cash", withdraw: "Withdraw cash", convert: "Convert currency", adjust: "Set cash balance" };
  const ccyOpts = sel => CCYS.map(c => `<option${c === sel ? " selected" : ""}>${c}</option>`).join("");
  const m = el("div", "modal");

  let body;
  if (kind === "convert") {
    body = `<div class="form-grid">
      <div class="field"><label>Date</label><input type="date" id="c_date" value="${today}"></div>
      <div class="field"><label>From</label><select id="c_from">${ccyOpts("EUR")}</select></div>
      <div class="field"><label>Amount (from)</label><input id="c_amt" type="number" step="any" placeholder="0.00"></div>
      <div class="field"><label>To</label><select id="c_to">${ccyOpts("USDT")}</select></div>
      <div class="field full"><label>Rate (to per from)</label><input id="c_rate" type="number" step="any"></div>
      <div class="computed full"><span class="muted">You receive</span><span id="c_recv" class="num">—</span></div>
    </div>`;
  } else if (kind === "adjust") {
    body = `<div class="form-grid">
      <div class="field"><label>Currency</label><select id="c_ccy">${ccyOpts("USD")}</select></div>
      <div class="field"><label>Set balance to</label><input id="c_target" type="number" step="any" placeholder="0.00"></div>
      <div class="computed full"><span class="muted">Adjustment</span><span id="c_adj" class="num">—</span></div>
    </div>`;
  } else {
    body = `<div class="form-grid">
      <div class="field"><label>Date</label><input type="date" id="c_date" value="${today}"></div>
      <div class="field"><label>Currency</label><select id="c_ccy">${ccyOpts("USD")}</select></div>
      <div class="field full"><label>Amount</label><input id="c_amt" type="number" step="any" placeholder="0.00"></div>
      <div class="field full"><label>Note</label><input id="c_note" value="${kind === "deposit" ? "Salary" : ""}" placeholder="${kind === "deposit" ? "Salary, transfer in…" : "Reason"}"></div>
    </div>`;
  }
  m.innerHTML = `<h3>${titles[kind]} <button class="x">&times;</button></h3>${body}
    <div class="modal-actions"><button class="btn" id="c_cancel">Cancel</button>
      <button class="btn primary" id="c_ok">${titles[kind]}</button></div>`;
  const back = openModal(m); const close = () => back.remove();
  m.querySelector(".x").onclick = close; $("#c_cancel", m).onclick = close;

  if (kind === "convert") {
    const usdPer = { USD: 1, USDT: 1, USDC: 1, EUR: FX() };
    const setRate = () => { const f = $("#c_from", m).value, tt = $("#c_to", m).value; $("#c_rate", m).value = (f === tt ? 1 : usdPer[f] / usdPer[tt]).toFixed(4); recalc(); };
    const recalc = () => { const amt = parseFloat($("#c_amt", m).value) || 0, rate = parseFloat($("#c_rate", m).value) || 0; $("#c_recv", m).textContent = moneyIn(amt * rate, $("#c_to", m).value, 2); };
    $("#c_from", m).onchange = setRate; $("#c_to", m).onchange = setRate;
    $("#c_amt", m).oninput = recalc; $("#c_rate", m).oninput = recalc; setRate();
    $("#c_ok", m).onclick = () => {
      const from = $("#c_from", m).value, to = $("#c_to", m).value;
      const amt = Math.abs(parseFloat($("#c_amt", m).value)), rate = parseFloat($("#c_rate", m).value);
      if (!amt || !rate || from === to) return toast("Enter amount, rate, and two different currencies", true);
      const grp = uid(), d = $("#c_date", m).value;
      STATE.cash.push({ date: d, ccy: from, amount: -amt, kind: "convert", note: `→ ${to}`, grp });
      STATE.cash.push({ date: d, ccy: to, amount: amt * rate, kind: "convert", note: `from ${from}`, grp });
      saveState(); render(); close(); toast(`Converted ${moneyIn(amt, from, 2)} → ${moneyIn(amt * rate, to, 2)}`);
    };
  } else if (kind === "adjust") {
    const recalc = () => { const ccy = $("#c_ccy", m).value, tgt = parseFloat($("#c_target", m).value); const adj = isNaN(tgt) ? 0 : tgt - (bal[ccy] || 0); $("#c_adj", m).textContent = `${adj >= 0 ? "+" : ""}${moneyIn(adj, ccy, 2)} (was ${moneyIn(bal[ccy] || 0, ccy, 2)})`; };
    $("#c_ccy", m).onchange = recalc; $("#c_target", m).oninput = recalc; recalc();
    $("#c_ok", m).onclick = () => {
      const ccy = $("#c_ccy", m).value, tgt = parseFloat($("#c_target", m).value);
      if (isNaN(tgt)) return toast("Enter a target balance", true);
      const adj = tgt - (bal[ccy] || 0);
      if (Math.abs(adj) >= 0.005) STATE.cash.push({ date: today, ccy, amount: adj, kind: "adjust", note: "Set balance" });
      saveState(); render(); close(); toast(`${ccy} balance set to ${moneyIn(tgt, ccy, 2)}`);
    };
  } else {
    $("#c_ok", m).onclick = () => {
      const ccy = $("#c_ccy", m).value, amt = Math.abs(parseFloat($("#c_amt", m).value));
      if (!amt) return toast("Enter an amount", true);
      STATE.cash.push({ date: $("#c_date", m).value, ccy, amount: kind === "withdraw" ? -amt : amt, kind,
        note: $("#c_note", m).value.trim() || (kind === "deposit" ? "Deposit" : "Withdrawal") });
      saveState(); render(); close(); toast(`${kind === "deposit" ? "Added" : "Withdrew"} ${moneyIn(amt, ccy, 2)}`);
    };
  }
}

/* ============================ Settings / prices / data ============================ */
function settingsModal() {
  const manualAssets = heldAssets().filter(a => metaFor(a).src === "manual");
  const mexcAssets = heldAssets().filter(a => metaFor(a).src === "mexc");
  const m = el("div", "modal");
  m.innerHTML = `
    <h3>Settings <button class="x">&times;</button></h3>
    <div class="settings-row">
      <div class="info"><div class="t">Finnhub API key (stocks)</div>
        <div class="d">Free key at finnhub.io. Enables live US stock prices. Crypto already works without a key. Stored only in this browser.</div></div>
    </div>
    <div class="field full"><input id="s_key" value="${STATE.settings.finnhubKey || ""}" placeholder="Paste Finnhub key…"></div>

    ${mexcAssets.length ? `<div class="settings-row"><div class="info"><div class="t" style="margin-top:14px">MEXC feeds &amp; multipliers</div>
      <div class="d">Fetched from MEXC via a proxy. The multiplier converts the token price to your share-equivalent price.</div></div></div>
      ${mexcAssets.map(a => `<div class="field full" style="display:flex;gap:10px;align-items:center">
        <label style="flex:1;margin:0;text-transform:none;font-size:.85rem;color:var(--text)">${a} <span class="muted">(${metaFor(a).sym})</span></label>
        <span class="muted" style="font-size:.85rem">×</span><input data-mult="${a.replace(/"/g, "&quot;")}" type="number" step="any" style="width:100px" value="${multFor(a)}">
      </div>`).join("")}` : ""}

    ${manualAssets.length ? `<div class="settings-row"><div class="info"><div class="t" style="margin-top:14px">Manual prices</div>
      <div class="d">Assets without an automatic feed (e.g. private equity). Set the current price per unit, in the currency the asset is quoted in. A price in euros follows the EUR/USD rate on its own.</div></div></div>
      ${manualAssets.map(a => `<div class="field full" style="display:flex;gap:10px;align-items:center">
        <label style="flex:1;margin:0;text-transform:none;font-size:.85rem;color:var(--text)">${a}</label>
        <select data-mpccy="${a.replace(/"/g, "&quot;")}" style="width:78px">${["USD", "EUR"].map(c => `<option${c === ((STATE.manualCcy || {})[a] || "USD") ? " selected" : ""}>${c}</option>`).join("")}</select>
        <input data-mp="${a.replace(/"/g, "&quot;")}" type="number" step="any" style="width:130px" value="${STATE.manualPrices[a] ?? ""}">
      </div>`).join("")}` : ""}

    <div class="settings-row"><div class="info"><div class="t" style="margin-top:14px">Backup to private GitHub</div>
      <div class="d">Saves <b>data.json + trades.csv + cash.csv</b> to your <b>private</b> data repo over HTTPS (CSVs render as tables on GitHub). Use a <b>fine-grained token</b> scoped to that repo (Contents: Read and write) — stored only in this browser, revocable anytime. <a href="https://github.com/settings/personal-access-tokens/new" target="_blank" style="color:var(--accent)">Create token ↗</a></div></div></div>
    <div class="field full"><label>Private data repo (owner/name)</label><input id="s_gh_repo" value="${(ghCfg().repo || "Boulou1/wealth-data")}" placeholder="owner/repo"></div>
    <div class="field full"><label>Access token</label><input id="s_gh_token" type="password" value="${ghCfg().token || ""}" placeholder="github_pat_…"></div>
    <label class="settle-row full"><input type="checkbox" id="s_gh_auto"${ghCfg().auto ? " checked" : ""}> <span>Auto-backup after every change (new trades push to Git automatically)</span></label>
    <div class="modal-actions" style="margin-top:8px">
      <button class="btn primary" id="s_gh_backup">⬆ Back up now</button>
      <button class="btn" id="s_gh_restore">⬇ Restore from GitHub</button>
      <span class="muted" id="s_gh_status" style="align-self:center;font-size:.8rem"></span>
    </div>

    <div class="settings-row"><div class="info"><div class="t" style="margin-top:14px">Password-only access (any browser)</div>
      <div class="d">Publishes <b>vault.json</b> to the app repo: the token above, encrypted with your dashboard password (PBKDF2 600k + AES-256-GCM). Any browser then needs <b>only the password</b> — it decrypts the token locally and pulls your data. The file is public, so use a long password. To publish, the token must also have <b>Contents: Read and write</b> on the app repo. ${VAULT ? `<span style="color:var(--pos)">Vault active${VAULT.created ? " (published " + new Date(VAULT.created).toLocaleDateString("en-GB", { day: "2-digit", month: "short", year: "numeric" }) + ")" : ""}</span> — re-publish after changing the token or password.` : "No vault published on this site yet."}</div></div></div>
    <div class="field full"><label>App repo (where this site is deployed)</label><input id="s_vault_repo" value="${ghCfg().appRepo || appRepoGuess()}" placeholder="owner/wealth-dashboard"></div>
    <div class="modal-actions" style="margin-top:8px">
      <button class="btn primary" id="s_vault_pub">🔐 Publish vault</button>
    </div>

    <div class="settings-row"><div class="info"><div class="t" style="margin-top:14px">Your data</div>
      <div class="d">Everything lives in this browser. Export to back up or move devices.</div></div></div>
    <div class="modal-actions" style="margin-top:8px">
      <button class="btn" id="s_export">⬇ Export JSON</button>
      <button class="btn" id="s_import">⬆ Import JSON</button>
      <button class="btn" id="s_reset">↺ Reset to seed</button>
    </div>
    <div class="modal-actions">
      <button class="btn" id="s_change">Change passcode</button>
      <button class="btn primary" id="s_save">Save</button>
    </div>
    <input type="file" id="s_file" accept="application/json" class="hidden">`;
  const back = openModal(m);
  const close = () => back.remove();
  m.querySelector(".x").onclick = close;

  const saveGh = () => { const c = ghCfg(); c.repo = $("#s_gh_repo", m).value.trim(); c.token = $("#s_gh_token", m).value.trim(); c.auto = $("#s_gh_auto", m).checked; setGhCfg(c); return c; };
  const ghStatus = () => { const s = $("#s_gh_status", m); if (!s) return; const c = ghCfg(); s.textContent = c.lastBackup ? "Last backup " + new Date(c.lastBackup).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" }) : (c.token ? "Not backed up yet" : ""); };

  $("#s_save", m).onclick = () => {
    STATE.settings.finnhubKey = $("#s_key", m).value.trim();
    $$("[data-mp]", m).forEach(inp => {
      const a = inp.getAttribute("data-mp"); const v = parseFloat(inp.value);
      if (!isNaN(v)) STATE.manualPrices[a] = v;
    });
    STATE.manualCcy = STATE.manualCcy || {};
    $$("[data-mpccy]", m).forEach(sel => { STATE.manualCcy[sel.getAttribute("data-mpccy")] = sel.value; });
    STATE.settings.multipliers = STATE.settings.multipliers || {};
    $$("[data-mult]", m).forEach(inp => {
      const a = inp.getAttribute("data-mult"); const v = parseFloat(inp.value);
      if (!isNaN(v)) STATE.settings.multipliers[a] = v;
    });
    saveGh();
    saveState(); render(); close(); toast("Settings saved");
    refreshPrices();
    if (ghReady() && (!STATE.trades || !STATE.trades.length)) ghRestore();   // just added token on a fresh device → pull data
  };
  ghStatus();
  $("#s_gh_backup", m).onclick = async () => { saveGh(); const b = $("#s_gh_backup", m); b.disabled = true; b.textContent = "Backing up…"; await ghBackup(false); b.disabled = false; b.textContent = "⬆ Back up now"; ghStatus(); };
  $("#s_gh_restore", m).onclick = async () => { if (!confirm("Restore from GitHub? This replaces your current local data with the backup.")) return; saveGh(); await ghRestore(); ghStatus(); };
  $("#s_vault_pub", m).onclick = () => { saveGh(); const r = $("#s_vault_repo", m).value.trim(); const cc = ghCfg(); cc.appRepo = r; setGhCfg(cc); vaultModal(r); };
  $("#s_export", m).onclick = exportData;
  $("#s_import", m).onclick = () => $("#s_file", m).click();
  $("#s_file", m).onchange = e => importData(e.target.files[0], close);
  $("#s_reset", m).onclick = () => { if (confirm("Reset all data back to the original seed? This clears your local changes.")) { STATE = defaultState(); saveState(); render(); close(); toast("Reset to seed"); } };
  $("#s_change", m).onclick = () => { close(); changePasscodeModal(); };
}

function buildCSV() {
  const lines = ["TRADES", csvTrades(), "", "CASH TRANSACTIONS", csvCash()];
  if ((STATE.interest || []).length) {
    const I = interestTotals(), r2 = n => Math.round(n * 100) / 100;
    lines.push("", "INTEREST", csvInterest(),
      `,TOTAL RECEIVED (USD),,${r2(I.received)},,`,
      `,TOTAL PAID (USD),,${r2(I.paid)},,`,
      `,NET (USD),,${r2(I.net)},,`);
  }
  const bal = cashBalances();
  lines.push("", "CASH BALANCES", "Currency,Balance", ...CCYS.map(c => `${c},${bal[c]}`));
  return lines.join("\n");
}
function exportCSV() {
  const trades = STATE.trades || [], cash = STATE.cash || [];
  if (!trades.length && !cash.length) return toast("Nothing to export", true);
  const blob = new Blob([buildCSV()], { type: "text/csv;charset=utf-8" });
  const a = el("a"); a.href = URL.createObjectURL(blob);
  a.download = `wealth-export-${new Date().toISOString().slice(0, 10)}.csv`;
  a.click(); URL.revokeObjectURL(a.href);
  toast(`Exported ${trades.length} trades + ${cash.length} cash entries`);
}
function exportData() {
  const data = { version: 1, exported: new Date().toISOString(), trades: STATE.trades,
    snapshots: STATE.snapshots, cash: STATE.cash, interest: STATE.interest, savings: STATE.savings, wallets: STATE.wallets, execRefs: STATE.execRefs, assetMeta: STATE.assetMeta, manualPrices: STATE.manualPrices, fxEURUSD: STATE.fxEURUSD };
  const blob = new Blob([JSON.stringify(data, null, 1)], { type: "application/json" });
  const a = el("a"); a.href = URL.createObjectURL(blob);
  a.download = `wealth-backup-${new Date().toISOString().slice(0, 10)}.json`;
  a.click(); URL.revokeObjectURL(a.href); toast("Exported backup");
}
function importData(file, done) {
  if (!file) return;
  const r = new FileReader();
  r.onload = () => {
    try {
      const d = JSON.parse(r.result);
      if (!Array.isArray(d.trades)) throw new Error("no trades array");
      STATE.trades = d.trades;
      if (Array.isArray(d.snapshots)) STATE.snapshots = d.snapshots;
      if (Array.isArray(d.cash)) STATE.cash = d.cash;
      if (Array.isArray(d.interest)) STATE.interest = d.interest;
      if (Array.isArray(d.savings)) STATE.savings = d.savings;
      if (Array.isArray(d.wallets)) STATE.wallets = d.wallets;
      if (d.execRefs) STATE.execRefs = d.execRefs;
      if (d.assetMeta) STATE.assetMeta = d.assetMeta;
      if (d.manualPrices) { STATE.manualPrices = d.manualPrices; STATE.manualCcy = d.manualCcy || {}; }
      if (Array.isArray(d.loans)) STATE.loans = d.loans;
      if (d.fxEURUSD) STATE.fxEURUSD = d.fxEURUSD;
      if (d.spending) STATE.spending = d.spending;
      saveState(); render(); if (done) done(); toast(`Imported ${d.trades.length} trades`);
    } catch (e) { toast("Import failed: " + e.message, true); }
  };
  r.readAsText(file);
}

/* ============================ GitHub private backup ============================ */
const GH_KEY = "gh_backup_cfg";   // {token, repo, path, branch, auto, lastBackup} — kept OUT of exported data
function ghCfg() { try { return JSON.parse(localStorage.getItem(GH_KEY)) || {}; } catch (e) { return {}; } }
function setGhCfg(c) { localStorage.setItem(GH_KEY, JSON.stringify(c)); }
function ghReady() { const c = ghCfg(); return !!(c.token && c.repo); }
const b64enc = s => btoa(unescape(encodeURIComponent(s)));
const b64dec = b => decodeURIComponent(escape(atob(b)));

function backupPayload() {   // full snapshot; token lives outside STATE so it is never included
  return { version: 1, exported: new Date().toISOString(), trades: STATE.trades, snapshots: STATE.snapshots,
    cash: STATE.cash, interest: STATE.interest, savings: STATE.savings, wallets: STATE.wallets, execRefs: STATE.execRefs, assetMeta: STATE.assetMeta, manualPrices: STATE.manualPrices,
    settings: { finnhubKey: STATE.settings.finnhubKey || "", multipliers: STATE.settings.multipliers || {} },
    fxEURUSD: STATE.fxEURUSD, spending: STATE.spending, manualCcy: STATE.manualCcy || {}, loans: STATE.loans || [] };
}
async function ghApi(method, path, body) { return ghApiIn(ghCfg().repo, method, path, body); }
async function ghApiIn(repo, method, path, body) {   // same call, explicit repo (vault.json goes to the app repo)
  const c = ghCfg();
  const r = await fetch(`https://api.github.com/repos/${repo}/${path}`, {
    method, headers: { Authorization: `Bearer ${c.token}`, Accept: "application/vnd.github+json" },
    body: body ? JSON.stringify(body) : undefined,
  });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 140)}`);
  return r.json();
}
async function ghReadJSON(path, branch) {   // l'API ne renvoie pas le contenu des fichiers de plus de 1 Mo : on les lit alors en brut
  const q = `contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(branch)}`;
  const d = await ghApi("GET", q);
  if (d.content) return JSON.parse(b64dec(d.content));
  const c = ghCfg();
  const r = await fetch(`https://api.github.com/repos/${c.repo}/${q}`, { headers: { Authorization: `Bearer ${c.token}`, Accept: "application/vnd.github.raw" } });
  if (!r.ok) throw new Error(`${r.status} ${(await r.text()).slice(0, 140)}`);
  return r.json();
}
async function ghSha(path, branch) {
  try { return (await ghApi("GET", `contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(branch)}`)).sha; }
  catch (e) { return null; }   // 404 = file doesn't exist yet
}
const csvEsc = v => { v = v == null ? "" : String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; };
const csvByDate = (a, b) => a.date < b.date ? -1 : a.date > b.date ? 1 : 0;
const CASH_KIND = { deposit: "Deposit", withdraw: "Withdraw", convert: "Convert", adjust: "Set balance", buy: "Buy", sell: "Sell" };
const CSV_HEADERS = {
  trades: "Date,Asset,Type,Venue,Side,Quantity,Price,Currency,Fee,Total USD",
  cash: "Date,Transaction,Currency,Amount,Note",
  interest: "Date,Type,Currency,Amount,Note,Source",
};
function csvTrades() {
  const cols = ["date", "asset", "type", "venue", "side", "qty", "price", "ccy", "fee", "totalUSD"];
  return [CSV_HEADERS.trades, ...[...(STATE.trades || [])].sort(csvByDate).map(t => cols.map(c => csvEsc(t[c])).join(","))].join("\n");
}
function csvCash() {
  return [CSV_HEADERS.cash, ...[...(STATE.cash || [])].sort(csvByDate)
    .map(e => [e.date, CASH_KIND[e.kind] || e.kind, e.ccy, e.amount, e.note || ""].map(csvEsc).join(","))].join("\n");
}
function csvInterest() {
  return [CSV_HEADERS.interest, ...[...(STATE.interest || [])].sort(csvByDate)
    .map(e => [e.date, e.kind === "paid" ? "Paid" : "Received", e.ccy || "USD", e.amount, e.note || "", e.source || ""].map(csvEsc).join(","))].join("\n");
}
let D_EXPORT_STAMP = null;      // `exported` value of whatever we last pushed/pulled
const ghShaCache = {};   // path -> last known sha, so we don't rely on a (possibly stale) GET
async function ghPutFile(path, contentStr, message) {
  const branch = ghCfg().branch || "main";
  let sha = ghShaCache[path] || await ghSha(path, branch);
  for (let attempt = 0; attempt < 6; attempt++) {
    try {
      const res = await ghApi("PUT", `contents/${encodeURIComponent(path)}`, { message, content: b64enc(contentStr), sha: sha || undefined, branch });
      if (res && res.content && res.content.sha) ghShaCache[path] = res.content.sha;   // remember the new sha for next write
      return;
    } catch (e) {
      const msg = String(e.message);
      // On a conflict, GitHub reports the current sha in the message ("... does not match <sha>"). Use it.
      if ((msg.startsWith("409") || msg.startsWith("422")) && attempt < 5) {
        const m = msg.match(/does not match ([0-9a-f]{7,40})/);
        sha = m ? m[1] : await ghSha(path, branch);
        ghShaCache[path] = sha;
        await new Promise(r => setTimeout(r, 300 * (attempt + 1)));   // let a concurrent writer settle
        continue;
      }
      throw e;
    }
  }
}
let ghBusy = false;
async function ghBackup(silent) {
  const c = ghCfg();
  if (!c.token || !c.repo) { if (!silent) toast("Set up GitHub backup in Settings first", true); return false; }
  if (ghBusy) { if (!silent) toast("A backup is already in progress…"); return false; }   // no concurrent writes
  ghBusy = true;
  try {
    const stamp = new Date().toISOString();
    const payload = backupPayload(); D_EXPORT_STAMP = payload.exported;
    await ghPutFile("data.json", JSON.stringify(payload, null, 1), `backup ${stamp}`);   // canonical (restore reads this)
    await ghPutFile("trades.csv", csvTrades(), `backup ${stamp}`);                                // readable table on GitHub
    await ghPutFile("cash.csv", csvCash(), `backup ${stamp}`);
    if ((STATE.interest || []).length) await ghPutFile("interest.csv", csvInterest(), `backup ${stamp}`);
    c.lastBackup = Date.now(); c.syncedExport = D_EXPORT_STAMP; setGhCfg(c);
    if (!silent) toast("Backed up to GitHub ✓ (data.json, trades.csv, cash.csv)");
    return true;
  } catch (e) { toast("GitHub backup failed: " + e.message, true); return false; }
  finally { ghBusy = false; }
}
async function ghRestore() {
  const c = ghCfg();
  if (!c.token || !c.repo) return toast("Set up GitHub backup first", true);
  const path = "data.json", branch = c.branch || "main";
  try {
    const j = await ghReadJSON(path, branch);
    if (!Array.isArray(j.trades)) throw new Error("backup has no trades");
    STATE.trades = j.trades;
    if (Array.isArray(j.snapshots)) {   // le dépôt fait foi jusqu'à son dernier point (un point supprimé côté dépôt ne
      // doit pas revenir depuis cet appareil) ; on ne garde en local que les points quotidiens plus récents
      const remote = j.snapshots.filter(x => x && x.date);
      const lastRemote = remote.reduce((m, x) => x.date > m ? x.date : m, "");
      const byDate = new Map((STATE.snapshots || []).filter(x => x && x.date && x.date > lastRemote).map(x => [x.date, x]));
      for (const x of remote) byDate.set(x.date, x);
      STATE.snapshots = [...byDate.values()].sort((a, b) => a.date < b.date ? -1 : 1);
    }
    if (Array.isArray(j.cash)) STATE.cash = j.cash;
    if (Array.isArray(j.interest)) STATE.interest = j.interest;
    if (Array.isArray(j.savings)) STATE.savings = j.savings;
    if (Array.isArray(j.wallets)) STATE.wallets = j.wallets;
    if (j.execRefs) STATE.execRefs = j.execRefs;
    if (j.assetMeta) STATE.assetMeta = j.assetMeta;
    if (j.manualPrices) { STATE.manualPrices = j.manualPrices; STATE.manualCcy = j.manualCcy || {}; }
    if (Array.isArray(j.loans)) STATE.loans = j.loans;
    if (j.settings) { STATE.settings.finnhubKey = j.settings.finnhubKey || STATE.settings.finnhubKey; STATE.settings.multipliers = j.settings.multipliers || STATE.settings.multipliers; }
    if (j.fxEURUSD) STATE.fxEURUSD = j.fxEURUSD;
    if (j.spending) STATE.spending = j.spending;
    D_EXPORT_STAMP = j.exported || null;
    const c2 = ghCfg(); c2.syncedExport = D_EXPORT_STAMP; setGhCfg(c2);
    const b = $("#syncBanner"); if (b) b.remove();
    REMOTE_STATE = "synced";
    saveLocal(); render(); refreshPrices();   // render() enregistre le point du jour → flushSnapshot() le pousse (fusionné)
    toast(`Restored ${STATE.trades.length} trades from GitHub ✓`);
  } catch (e) { toast("Restore failed: " + e.message, true); }
}
let ghTimer = null;
function ghAutoBackup() {
  const c = ghCfg();
  if (!c.auto || !c.token || !c.repo) return;
  if (REMOTE_STATE === "newer") {   // le dépôt a une version plus récente : pousser celle-ci l'effacerait
    toast("A newer backup is on GitHub. Pull it first: this change is only saved on this device", true);
    return;
  }
  clearTimeout(ghTimer);
  ghTimer = setTimeout(() => ghBackup(true), 3000);   // debounce bursts of edits into one push
}

/* ============================ Passcode gate ============================ */
async function initGate() {
  const gate = $("#gate"), app = $("#app");
  const sharedMode = !!GATE_HASH;                                   // public deploy: one password for everyone
  const hash = sharedMode ? GATE_HASH : localStorage.getItem("gateHash");
  if (sessionStorage.getItem("unlocked") === "1") { gate.classList.add("hidden"); app.classList.remove("hidden"); boot(); return true; }

  const title = $("#gateTitle"), sub = $("#gateSub"), inp = $("#gateInput"), err = $("#gateErr"), btn = $("#gateBtn");
  VAULT = await loadVault();                                       // deploy with vault.json → the password works on any device
  const setup = !sharedMode && !hash && !VAULT;                    // only offer "set" for per-device local use
  title.textContent = setup ? "Set a passcode" : "Enter password";
  sub.textContent = setup ? "Protects this dashboard on this device." : (sharedMode ? "Enter the page password." : VAULT ? "Your password unlocks the dashboard on any device." : "Welcome back.");
  btn.textContent = setup ? "Set & unlock" : "Unlock";
  if (VAULT) { inp.inputMode = "text"; inp.placeholder = "password"; }

  const submit = async () => {
    const val = inp.value;
    if (!val || btn.disabled) return;
    if (setup) {
      if (val.length < 4) { err.textContent = "Use at least 4 characters."; return; }
      localStorage.setItem("gateHash", await sha256(val));
      unlock();
    } else if (hash && await sha256(val) === hash) {
      unlock();   // known device; if it has no token yet, get it from the vault and pull the data
      if (VAULT && !ghReady()) vaultApply(val).then(ok => { if (!ok) return; if (!STATE.trades || !STATE.trades.length) ghRestore(); else checkForNewerBackup(); });
    } else if (VAULT) {
      btn.disabled = true; btn.textContent = "Unlocking…"; err.textContent = "";
      const ok = await vaultApply(val);                             // ~1s of key derivation
      btn.disabled = false; btn.textContent = "Unlock";
      if (ok) { localStorage.setItem("gateHash", await sha256(val)); unlock(); }   // boot() then pulls the backup (token set, no local trades)
      else { err.textContent = "Wrong password."; inp.value = ""; inp.focus(); }
    } else { err.textContent = "Wrong passcode."; inp.value = ""; inp.focus(); }
  };
  const unlock = () => { sessionStorage.setItem("unlocked", "1"); gate.classList.add("hidden"); app.classList.remove("hidden"); boot(); };
  btn.onclick = submit;
  inp.onkeydown = e => { if (e.key === "Enter") submit(); };
  inp.focus();
  return false;
}
function changePasscodeModal() {
  const m = el("div", "modal");
  m.innerHTML = `<h3>Change passcode <button class="x">&times;</button></h3>
    <div class="field full"><label>New passcode</label><input id="p_new" type="password" placeholder="At least 4 characters"></div>
    <div class="field full" style="margin-top:10px"><label>Confirm</label><input id="p_conf" type="password"></div>
    ${VAULT ? `<div class="muted" style="font-size:.8rem;margin-top:8px">This changes the passcode on this device only. For password-only access on other browsers, re-publish the vault (Settings) with the new password.</div>` : ""}
    <div class="modal-actions"><button class="btn" id="p_cancel">Cancel</button><button class="btn primary" id="p_ok">Update</button></div>`;
  const back = openModal(m); const close = () => back.remove();
  m.querySelector(".x").onclick = close; $("#p_cancel", m).onclick = close;
  $("#p_ok", m).onclick = async () => {
    const a = $("#p_new", m).value, b = $("#p_conf", m).value;
    if (a.length < 4) return toast("At least 4 characters", true);
    if (a !== b) return toast("Passcodes don't match", true);
    localStorage.setItem("gateHash", await sha256(a)); close(); toast("Passcode updated");
  };
}

function printReport() {
  const map = buildPriceMap(), P = computePortfolio(map);
  const totalValue = P.totals.mv + totalCashUSD() + savingsTotals().usd + walletTotals().usd - loansTotalUSD();
  const el2 = $("#printHead");
  if (el2) el2.innerHTML = `<div class="ph-title">Wealth Report</div>
    <div class="ph-sub">${new Date().toLocaleString("en-GB", { day: "2-digit", month: "long", year: "numeric", hour: "2-digit", minute: "2-digit" })}
      &nbsp;·&nbsp; Net worth <b>${money(totalValue)}</b> &nbsp;·&nbsp; ${VIEW.ccy}</div>`;
  window.print();
}

/* ============================ Password-only access (encrypted vault) ============================ */
/* vault.json — committed to the PUBLIC app repo — holds the GitHub token + data-repo name encrypted
   with the dashboard password: PBKDF2-SHA256 (600k iterations) → AES-256-GCM. Any browser can then
   unlock with just the password: it decrypts the token locally and pulls data.json from the private repo.
   The blob is public, so the password must be long (8+ chars enforced; prefer a passphrase). */
const VAULT_ITER = 600000;
let VAULT = null;   // parsed vault.json of this deploy, if any
const b64u8 = u8 => btoa(String.fromCharCode(...u8));
const u8b64 = s => Uint8Array.from(atob(s), c => c.charCodeAt(0));
async function vaultKey(password, salt, iter) {
  const km = await crypto.subtle.importKey("raw", new TextEncoder().encode(password.normalize("NFKC")), "PBKDF2", false, ["deriveKey"]);
  return crypto.subtle.deriveKey({ name: "PBKDF2", hash: "SHA-256", salt, iterations: iter }, km, { name: "AES-GCM", length: 256 }, false, ["encrypt", "decrypt"]);
}
async function vaultEncrypt(password, obj) {
  const salt = crypto.getRandomValues(new Uint8Array(16)), iv = crypto.getRandomValues(new Uint8Array(12));
  const key = await vaultKey(password, salt, VAULT_ITER);
  const ct = await crypto.subtle.encrypt({ name: "AES-GCM", iv }, key, new TextEncoder().encode(JSON.stringify(obj)));
  return { v: 1, kdf: "PBKDF2-SHA256", cipher: "AES-256-GCM", iter: VAULT_ITER, salt: b64u8(salt), iv: b64u8(iv), ct: b64u8(new Uint8Array(ct)), created: new Date().toISOString() };
}
async function vaultDecrypt(password, v) {
  const key = await vaultKey(password, u8b64(v.salt), v.iter || VAULT_ITER);
  const pt = await crypto.subtle.decrypt({ name: "AES-GCM", iv: u8b64(v.iv) }, key, u8b64(v.ct));
  return JSON.parse(new TextDecoder().decode(pt));
}
async function loadVault() {   // same-origin file next to index.html; absent on local / no-vault deploys
  try {
    const r = await fetch("vault.json?ts=" + Date.now(), { cache: "no-store" });
    if (!r.ok) return null;
    const v = await r.json(); return v && v.ct && v.salt && v.iv ? v : null;
  } catch (e) { return null; }
}
async function vaultApply(password) {   // decrypt → install token/repo in this browser. false = wrong password
  if (!VAULT) return false;
  let secret;
  try { secret = await vaultDecrypt(password, VAULT); } catch (e) { return false; }
  if (!secret || !secret.token || !secret.repo) return false;
  const c = ghCfg(); c.token = secret.token; c.repo = secret.repo; if (secret.branch) c.branch = secret.branch;
  if (c.auto == null) c.auto = true; setGhCfg(c);
  return true;
}
function appRepoGuess() {   // boulou1.github.io/wealth-dashboard/ → Boulou1/wealth-dashboard
  const m = location.hostname.match(/^([^.]+)\.github\.io$/i), p = location.pathname.split("/").filter(Boolean)[0];
  return m && p ? `${m[1]}/${p}` : "";
}
async function ghPutFileIn(repo, path, contentStr, message, branch = "main") {   // create-or-update in an explicit repo
  let sha = null;
  try { sha = (await ghApiIn(repo, "GET", `contents/${encodeURIComponent(path)}?ref=${encodeURIComponent(branch)}`)).sha; } catch (e) {}
  return ghApiIn(repo, "PUT", `contents/${encodeURIComponent(path)}`, { message, content: b64enc(contentStr), sha: sha || undefined, branch });
}
function downloadText(name, text) {
  const a = document.createElement("a"); a.href = URL.createObjectURL(new Blob([text], { type: "application/json" })); a.download = name; a.click();
  setTimeout(() => URL.revokeObjectURL(a.href), 2000);
}
function vaultModal(appRepo) {
  const c = ghCfg();
  if (!c.token || !c.repo) return toast("Set the private data repo + token first (section above)", true);
  const m = el("div", "modal");
  m.innerHTML = `<h3>Publish encrypted vault <button class="x">&times;</button></h3>
    <div class="muted" style="font-size:.85rem;margin-bottom:10px">Your GitHub token for <b>${c.repo}</b> will be encrypted with this password and committed as <b>vault.json</b> to <b>${appRepo || "the app repo"}</b>. From then on, any browser opening the site needs only this password. It becomes the passcode on this device too.</div>
    <div class="field full"><label>Password (12+ characters, not digits only — vault.json is public, so use a long passphrase)</label><input id="v_pw" type="password" autocomplete="new-password"></div>
    <div class="field full" style="margin-top:10px"><label>Confirm</label><input id="v_pw2" type="password" autocomplete="new-password"></div>
    <div class="modal-actions"><button class="btn" id="v_cancel">Cancel</button><button class="btn" id="v_dl">⬇ Download only</button><button class="btn primary" id="v_ok">🔐 Encrypt &amp; publish</button></div>`;
  const back = openModal(m); const close = () => back.remove();
  m.querySelector(".x").onclick = close; $("#v_cancel", m).onclick = close;
  const build = async () => {
    const a = $("#v_pw", m).value, b = $("#v_pw2", m).value;
    if (a.length < 12 || /^[0-9]*$/.test(a)) { toast("Use 12+ characters, not digits only (the vault file is public)", true); return null; }
    if (a !== b) { toast("Passwords don't match", true); return null; }
    const v = await vaultEncrypt(a, { token: c.token, repo: c.repo, branch: c.branch || "main" });
    localStorage.setItem("gateHash", await sha256(a));   // keep this device's passcode in sync with the vault
    return { v, text: JSON.stringify(v, null, 2) + "\n" };
  };
  $("#v_dl", m).onclick = async () => { const r = await build(); if (!r) return; downloadText("vault.json", r.text); VAULT = r.v; close(); toast("vault.json downloaded — commit it to the app repo root"); };
  $("#v_ok", m).onclick = async () => {
    if (!appRepo) return toast("Enter the app repo (owner/name) first", true);
    const btn = $("#v_ok", m); btn.disabled = true; btn.textContent = "Encrypting…";
    const r = await build(); if (!r) { btn.disabled = false; btn.textContent = "🔐 Encrypt & publish"; return; }
    try {
      btn.textContent = "Publishing…";
      await ghPutFileIn(appRepo, "vault.json", r.text, "Publish encrypted vault (password-only access)");
      VAULT = r.v; const cc = ghCfg(); cc.appRepo = appRepo; setGhCfg(cc);
      close(); toast("Vault published ✓ — any browser can now unlock with just the password");
    } catch (e) {
      btn.disabled = false; btn.textContent = "🔐 Encrypt & publish";
      toast("Publish failed (" + e.message.slice(0, 60) + ") — the token needs Contents: write on " + appRepo + ". Or use ⬇ Download only and commit vault.json by hand.", true);
    }
  };
  $("#v_pw", m).focus();
}

/* ============================ Boot ============================ */
function wireHeader() {
  $("#refreshBtn").onclick = refreshPrices;
  $("#addBtn").onclick = () => tradeModal();
  const addBtn3 = $("#addBtn3"); if (addBtn3) addBtn3.onclick = () => tradeModal();
  const csvBtn = $("#csvBtn"); if (csvBtn) csvBtn.onclick = exportCSV;
  const eb = $("#execBtn"); if (eb) eb.onclick = checkExecution;
  const pb = $("#printBtn"); if (pb) pb.onclick = printReport;
  const sb = $("#syncBtn"); if (sb) sb.onclick = async () => {
    if (!ghReady()) { toast("Set up GitHub backup in Settings first", true); return settingsModal(); }
    sb.disabled = true; const keep = sb.innerHTML; sb.innerHTML = "⟳ Syncing…";
    try { await ghRestore(); } finally { sb.disabled = false; sb.innerHTML = keep; }
  };
  $("#settingsBtn").onclick = settingsModal;
  $("#lockBtn").onclick = () => { sessionStorage.removeItem("unlocked"); location.reload(); };
  // « Hidden » : masque les montants par des étoiles (mémorisé sur cet appareil)
  try { VIEW.hide = localStorage.getItem("wealth_hide") === "1"; } catch (e) {}
  const hb = $("#hideBtn"), paintHide = () => {
    document.body.classList.toggle("hide-on", !!VIEW.hide);
    if (!hb) return;
    hb.classList.toggle("on", !!VIEW.hide);
    hb.title = VIEW.hide ? "Balances hidden. Click to show them" : "Hide balances";
    hb.innerHTML = (VIEW.hide ? ICON.eyeOff : ICON.eye) + `<span class="lbl">${VIEW.hide ? "Hidden" : "Hide"}</span>`;
  };
  paintHide();
  if (hb) hb.onclick = () => {
    VIEW.hide = !VIEW.hide;
    try { localStorage.setItem("wealth_hide", VIEW.hide ? "1" : "0"); } catch (e) {}
    paintHide(); render();
  };
  $$("#ccyToggle button").forEach(b => b.onclick = () => {
    VIEW.ccy = b.dataset.ccy; $$("#ccyToggle button").forEach(x => x.classList.toggle("active", x === b)); render();
  });
  // event delegation for table sorts + log actions
  document.addEventListener("click", e => {
    const th = e.target.closest("th[data-key]");
    if (th) {
      const s = th.dataset.table === "closed" ? VIEW.closedSort : VIEW.holdSort;
      if (s.key === th.dataset.key) s.dir *= -1; else { s.key = th.dataset.key; s.dir = -1; }
      render(); return;
    }
    const ed = e.target.closest("[data-edit]"); if (ed) return tradeModal(+ed.dataset.edit);
    const dl = e.target.closest("[data-del]"); if (dl) return deleteTrade(+dl.dataset.del);
    const cd = e.target.closest("[data-cashdel]"); if (cd) return deleteCash(+cd.dataset.cashdel);
    const idl = e.target.closest("[data-intdel]"); if (idl) return deleteInterest(+idl.dataset.intdel);
    const se = e.target.closest("[data-savedit]"); if (se) return savingsModal(+se.dataset.savedit);
    const sd = e.target.closest("[data-savdel]"); if (sd) return deleteSavings(+sd.dataset.savdel);
    const we = e.target.closest("[data-waledit]"); if (we) return walletModal(+we.dataset.waledit);
    const wd = e.target.closest("[data-waldel]"); if (wd) return deleteWallet(+wd.dataset.waldel);
    const le = e.target.closest("[data-loanedit]"); if (le) return loanModal(+le.dataset.loanedit);
    const ld = e.target.closest("[data-loandel]"); if (ld) return deleteLoan(+ld.dataset.loandel);
  });
  // onglets du bas : le dernier ouvert est mémorisé sur cet appareil
  $$("#wealthTabs .tab-bar [data-tab]").forEach(b => b.onclick = () => setTab(b.dataset.tab));
  let lastTab = null; try { lastTab = localStorage.getItem("wealth_tab"); } catch (e) {}
  setTab(lastTab || "positions");
  try { VIEW.chartMode = localStorage.getItem("wealth_chart") === "pnl" ? "pnl" : "value"; } catch (e) {}
  watchChartSize();
  wireSpending();
}

let booted = false;
function boot() {
  if (booted) return; booted = true;
  STATE = loadState() || defaultState();
  // migrate: ensure fields exist
  STATE.livePrices = STATE.livePrices || {};
  STATE.settings = STATE.settings || { finnhubKey: "" };
  STATE.settings.multipliers = STATE.settings.multipliers || {};
  STATE.manualPrices = STATE.manualPrices || {};
  STATE.manualCcy = STATE.manualCcy || {};
  STATE.loans = STATE.loans || [];
  STATE.cash = STATE.cash || [];
  STATE.assetMeta = STATE.assetMeta || {};
  STATE.interest = STATE.interest || [];
  STATE.savings = STATE.savings || [];
  STATE.wallets = STATE.wallets || [];
  STATE.liveWallets = STATE.liveWallets || {};
  STATE.execRefs = STATE.execRefs || {};
  STATE.spending = STATE.spending || { rows: [], rules: {}, me: [], hidden: [] };
  saveLocal();   // migrations shouldn't trigger a backup on every load
  wireHeader();
  render();
  refreshPrices();   // fetch live on load
  // Fresh device with a saved token but no local data → pull the latest backup down.
  if (ghReady() && (!STATE.trades || !STATE.trades.length)) ghRestore();
  else if (ghReady()) checkForNewerBackup();
}

/* If the private repo holds a NEWER backup than we last synced, surface a one-click pull.
   (Previously the auto-restore only fired on an empty dataset, so repo-side updates went unseen.) */
async function checkForNewerBackup() {
  try {
    const c = ghCfg();
    const j = await ghReadJSON("data.json", c.branch || "main");
    const remote = j.exported, seen = c.syncedExport;
    if (!remote || remote === seen) { REMOTE_STATE = "synced"; flushSnapshot(); return; }
    REMOTE_STATE = "newer";
    const el2 = el("div", "sync-banner");
    el2.id = "syncBanner";
    el2.innerHTML = `<span>☁️ A newer backup is available on GitHub
        <span class="muted">(${new Date(remote).toLocaleString("en-GB", { day: "2-digit", month: "short", hour: "2-digit", minute: "2-digit" })}
        · ${(j.trades || []).length} trades${(j.wallets || []).length ? `, ${(j.wallets).length} wallet(s)` : ""}${(j.savings || []).length ? `, ${(j.savings).length} savings` : ""})</span></span>
      <span style="display:flex;gap:8px"><button class="btn primary" id="syncPull">⬇ Pull latest</button>
      <button class="btn" id="syncDismiss">Later</button></span>`;
    const main = $(".wrap"); if (main) main.insertBefore(el2, main.firstChild);
    $("#syncPull", el2).onclick = async () => { $("#syncPull", el2).textContent = "Pulling…"; await ghRestore(); };
    $("#syncDismiss", el2).onclick = () => { const cc = ghCfg(); cc.syncedExport = remote; setGhCfg(cc); el2.remove(); };
  } catch (e) { /* offline or no access — stay quiet */ }
}

document.addEventListener("DOMContentLoaded", () => { initGate(); });
