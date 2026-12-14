// Busca o histórico diário do universo e grava data/b3.json (ou data/cripto.json).
//
// Correção de 08/12/2026: o workflow falhava em 100% das execuções (69/69 desde
// 05/11/2026) porque a brapi exige token e o segredo BRAPI_TOKEN não estava
// válido/presente: sem chave só PETR4, MGLU3, VALE3 e ITUB4 respondem, e o
// benchmark BOVA11 retorna 401 MISSING_TOKEN, derrubando a execução inteira.
//
// Nova estratégia (sem chave, custo zero):
// - B3: Yahoo Finance (chart API pública), símbolo {TICKER}.SA, range=3mo, interval=1d.
// - Cripto: OKX pública (candles diários {COIN}-USDT) convertidos para BRL pela
//   cotação USD/BRL do Yahoo (BRL=X). Benchmark: BTC.
// - Se BRAPI_TOKEN estiver definido, a brapi continua sendo a fonte primária
//   (comportamento original), e Yahoo/OKX só entram se a brapi falhar com 401/403.
//
// Saída: mesmo formato de antes — { fonte, mercado, ts, bench, stocks, falhas, renomes }.
// Uso de teste: node scripts/fetch-brapi.mjs --symbols BOVA11,PETR4,VALE3

import { readFile, writeFile, mkdir } from "node:fs/promises";
import { dirname } from "node:path";

const TOKEN = process.env.BRAPI_TOKEN || "";
const RANGE = "3mo";
const MAX_TENT = 2;
const LOTE = 20;

const args0 = process.argv.slice(2);
const MERCADO = args0.includes("--mercado") && args0[args0.indexOf("--mercado") + 1] === "cripto" ? "cripto" : "b3";
const CONF = {
  b3: { bench: "BOVA11", univ: "../data/universo.txt", out: "../data/b3.json" },
  cripto: { bench: "BTC", univ: "../data/cripto.txt", out: "../data/cripto.json" },
}[MERCADO];
const BENCH = CONF.bench;
const args = Object.fromEntries(args0.reduce((a, x, i, arr) => (x.startsWith("--") ? a.concat([[x.slice(2), arr[i + 1]]]) : a), []));

const sleep = (ms) => new Promise((r) => setTimeout(r, ms));
const num = (x) => (typeof x === "number" && Number.isFinite(x) ? x : null);

export class FonteError extends Error { constructor(status, msg) { super(msg); this.status = status; } }

async function getJson(url, headers = {}, tent = 0) {
  let r;
  try {
    r = await fetch(url, { headers: { "User-Agent": "Mozilla/5.0", ...headers }, signal: AbortSignal.timeout(20000) });
  } catch (e) {
    if (tent < MAX_TENT) { await sleep(2 ** tent * 1000); return getJson(url, headers, tent + 1); }
    throw new FonteError(0, `rede: ${e.message}`);
  }
  if (r.status === 429 && tent < MAX_TENT) { await sleep(2 ** tent * 2000); return getJson(url, headers, tent + 1); }
  let body = null;
  try { body = await r.json(); } catch { /* corpo vazio ou não-JSON */ }
  if (!r.ok) {
    const msg = body?.message || body?.error?.description || body?.error?.message || r.statusText;
    throw new FonteError(r.status, msg);
  }
  return body;
}

// ---------- Yahoo (B3 e câmbio) ----------
async function yahooBars(symbol) {
  let body;
  try {
    body = await getJson(`https://query1.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${RANGE}&interval=1d`);
  } catch (e) {
    if (e.status !== 429 && e.status !== 403 && e.status !== 0) throw e;
    body = await getJson(`https://query2.finance.yahoo.com/v8/finance/chart/${encodeURIComponent(symbol)}?range=${RANGE}&interval=1d`);
  }
  const res = body?.chart?.result?.[0];
  if (!res) throw new FonteError(404, `Yahoo sem dados para ${symbol}`);
  const ts = res.timestamp || [];
  const q = res.indicators?.quote?.[0] || {};
  const bars = [];
  for (let i = 0; i < ts.length; i++) {
    const o = num(q.open?.[i]), h = num(q.high?.[i]), l = num(q.low?.[i]), c = num(q.close?.[i]);
    if (o === null || h === null || l === null || c === null) continue;
    bars.push({ d: ts[i], o, h, l, c, v: num(q.volume?.[i]) ?? 0 });
  }
  bars.sort((a, b) => a.d - b.d);
  return { nome: res.meta?.shortName || res.meta?.longName || symbol, bars };
}

let usdBrlCache = null;
async function usdBrl() {
  if (usdBrlCache) return usdBrlCache;
  const { bars } = await yahooBars("BRL=X");
  usdBrlCache = bars.at(-1)?.c;
  if (!usdBrlCache) throw new FonteError(0, "USD/BRL indisponível no Yahoo");
  return usdBrlCache;
}

// ---------- OKX (cripto, candles diários UTC) ----------
async function okxBars(coin) {
  const fx = await usdBrl();
  const inst = `${coin}-USDT`;
  let after = null;
  const rows = [];
  while (rows.length < 100) {
    const p = new URLSearchParams({ instId: inst, bar: "1Dutc", limit: "100" });
    if (after) p.set("after", String(after));
    const body = await getJson(`https://www.okx.com/api/v5/market/history-candles?${p}`);
    const d = body?.data || [];
    if (!d.length) break;
    rows.push(...d);
    after = Number(d.at(-1)[0]);
    if (d.length < 100) break;
  }
  if (!rows.length) throw new FonteError(404, `OKX sem dados para ${inst}`);
  const now = Date.now();
  const bars = rows
    .map((x) => ({ d: Math.floor(Number(x[0]) / 1000), o: Number(x[1]) * fx, h: Number(x[2]) * fx, l: Number(x[3]) * fx, c: Number(x[4]) * fx, v: Number(x[5]) || 0 }))
    .filter((b) => b.d * 1000 + 86400000 <= now) // só candles diários fechados
    .sort((a, b) => a.d - b.d);
  return { nome: coin, bars };
}

// ---------- brapi (primária apenas se houver token) ----------
async function brapiLote(symbols) {
  const path = MERCADO === "cripto" ? "/api/v2/crypto" : "/api/v2/stocks/historical";
  const params = MERCADO === "cripto"
    ? { coin: symbols.join(","), currency: "BRL", range: RANGE, interval: "1d" }
    : { symbols: symbols.join(","), range: RANGE, interval: "1d", sortOrder: "asc" };
  const url = new URL(path, "https://brapi.dev");
  for (const [k, v] of Object.entries(params)) url.searchParams.set(k, v);
  const body = await getJson(url.toString(), { Authorization: `Bearer ${TOKEN}` });
  const items = MERCADO === "cripto" ? (body?.coins ?? []) : (body?.results ?? []);
  return items.map((item) => {
    const sym = item?.symbol || item?.requestedSymbol || item?.coin;
    const serie = item?.data?.historicalDataPrice ?? item?.historicalDataPrice ?? [];
    const bars = [];
    for (const p of Array.isArray(serie) ? serie : []) {
      const o = num(p?.open), h = num(p?.high), l = num(p?.low), c = num(p?.close ?? p?.adjustedClose);
      if (o === null || h === null || l === null || c === null) continue;
      const d = typeof p.date === "number" ? p.date : Math.floor(Date.parse(p.date) / 1000);
      if (Number.isFinite(d)) bars.push({ d, o, h, l, c, v: num(p?.volume) ?? 0 });
    }
    bars.sort((a, b) => a.d - b.d);
    return { pedido: item?.requestedSymbol || item?.coin || sym, t: sym, nome: item?.data?.shortName ?? item?.shortName ?? sym, bars, renome: null, erro: item?.error ? (item?.message || String(item.error)) : null };
  });
}

async function buscarUm(sym) {
  if (TOKEN) {
    try {
      const [r] = await brapiLote([sym]);
      if (r && !r.erro && r.bars.length >= 25) return r;
      if (r?.erro) throw new FonteError(0, r.erro);
    } catch (e) {
      console.warn(`brapi ${e.status || ""} em ${sym} (${e.message}) — usando fonte sem chave`);
    }
  }
  const { nome, bars } = MERCADO === "cripto" ? await okxBars(sym) : await yahooBars(`${sym}.SA`);
  return { pedido: sym, t: sym, nome, bars, renome: null, erro: null };
}

export async function buscarTodos(lista) {
  const ok = new Map(), falhas = [], renomes = [];
  for (const sym of lista) {
    try {
      const r = await buscarUm(sym);
      if (r.bars.length < 25) { falhas.push(`${sym}: histórico curto (${r.bars.length} pregões)`); continue; }
      ok.set(sym, r);
    } catch (e) {
      falhas.push(`${sym}: ${e.status || ""} ${e.message}`.trim());
    }
    await sleep(120); // gentileza com as fontes públicas
  }
  return { ok, falhas, renomes };
}

export function parseUniverso(txt) {
  const out = [], seen = new Set();
  for (const ln of txt.split(/\r?\n/)) {
    const m = ln.trim().match(/^([A-Za-z0-9]{2,7})\s*[:;,\t]\s*(.+)$/);
    if (!m) continue;
    const t = m[1].toUpperCase(); if (seen.has(t)) continue; seen.add(t);
    const [setor, nome] = m[2].split(":").map((x) => x.trim());
    out.push({ t, setor, nome: nome || t });
  }
  return out;
}

async function main() {
  if (args.symbols) {
    const { ok, falhas } = await buscarTodos(args.symbols.split(",").map((s) => s.trim().toUpperCase()));
    for (const r of ok.values()) {
      const u = r.bars.at(-1);
      console.log(`${r.t} (${r.nome}): ${r.bars.length} pregões · último ${new Date(u.d * 1000).toISOString().slice(0, 10)} O ${u.o} H ${u.h} L ${u.l} C ${u.c} V ${u.v}`);
    }
    if (falhas.length) console.log("Falhas:", falhas);
    return;
  }
  const univ = parseUniverso(await readFile(new URL(CONF.univ, import.meta.url), "utf8")).filter((u) => u.t !== BENCH);
  const setorDe = new Map(univ.map((u) => [u.t, u.setor]));
  const { ok, falhas, renomes } = await buscarTodos([BENCH, ...univ.map((u) => u.t)]);
  const bench = ok.get(BENCH);
  if (!bench) throw new Error(`${BENCH} indisponível — sem benchmark não há rotação setorial. Falhas: ${falhas.join("; ")}`);
  const stocks = [...ok.values()].filter((r) => r.pedido !== BENCH)
    .map((r) => ({ t: r.t, nome: r.nome, setor: setorDe.get(r.pedido) || "Outros", bars: r.bars }));
  const out = { fonte: TOKEN ? "brapi/yahoo-okx" : "yahoo-okx", mercado: MERCADO, ts: Date.now(), bench: { t: BENCH, nome: bench.nome, setor: "Referência", bars: bench.bars }, stocks, falhas, renomes };
  const arq = args.out || new URL(CONF.out, import.meta.url).pathname;
  await mkdir(dirname(arq), { recursive: true });
  await writeFile(arq, JSON.stringify(out));
  console.log(`OK: ${stocks.length} ativos + ${BENCH} → ${arq}. Falhas: ${falhas.length}.`);
  if (falhas.length) console.log(falhas.join("\n"));
}

if (import.meta.url === `file://${process.argv[1]}`) {
  main().catch((e) => { console.error(`ERRO${e.status ? " " + e.status : ""}: ${e.message}`); process.exit(1); });
}
