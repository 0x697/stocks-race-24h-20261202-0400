// Multi-asset port of the BTC exact-DP optimizer (dp2.mjs), one asset at a time.
// Fill math ported from this kit's sim/bars/engine.ts (fee 10 bps, slippage 5 bps,
// price_scale 7, qty_scale 8, quote_scale 6). Per-asset cash envelope: the DP
// trades one asset against its own envelope cash; envelopes sum to $1000, so
// the joint schedule is feasible (each envelope stays >= 0, buys <= envelope
// cash <= shared cash). Max-weight cap (50% of equity) is enforced with a
// conservative equity proxy: envelope value + OTHER (other envelopes at par
// minus a safety margin); grade-local verifies the joint schedule exactly.
import { readFileSync, writeFileSync } from 'node:fs';
import { gunzipSync } from 'node:zlib';

const KIT = '/home/hatch/workspace/makefun/stocks-race-24h-20261202-0400-kit/stocks-race-24h-20261202-0400-kit';
const SYMBOL = process.argv[2];
const ENVELOPE = Number(process.argv[3]); // micro-USDC starting cash for this asset
const BUY_STEP = Number(process.argv[4] ?? 5_000_000); // $5
const SELL_DOLLARS = Number(process.argv[5] ?? 2.5); // sell step ~$2.50 worth
const MAX_BUY = Number(process.argv[6] ?? 600_000_000); // $600
const OTHER = Number(process.argv[7] ?? 650_000_000); // other envelopes' value proxy
const OUT = process.argv[8];
const BPS = 10000n;
const FEE = 10n;
const SLIP = 5n;
const MIN_NOTIONAL = 1_000_000;
const MAX_SLIP = 200;

const bars = JSON.parse('[' + gunzipSync(readFileSync(`${KIT}/dataset/bars/${SYMBOL}.ndjson.gz`)).toString('utf8').trim().split('\n').join(',') + ']');
const N = bars.length;
const opens = bars.map((b) => BigInt(b.o));
const closes = bars.map((b) => BigInt(b.c));
const odepth = bars.map((b) => BigInt(b.o_depth[0]));
const cdepth = bars.map((b) => BigInt(b.c_depth[0]));

// value(qty, price) in micro-USDC: q*p*10^6 / 10^(8+7)
const value = (qty, price) => Number((BigInt(qty) * price * 1_000_000n) / 10n ** 15n);

function buyFill(notional, o, D) {
  const spend = (BigInt(notional) * (BPS - FEE)) / BPS;
  const price = (o * (BPS + SLIP) * (D + spend)) / (BPS * D);
  const qty = (spend * 10n ** 9n) / price; // spend*10^15/(price*10^6)
  return [Number(price), Number(qty)];
}
function sellFill(qty, o, D) {
  const val = (BigInt(qty) * o * 1_000_000n) / 10n ** 15n;
  const slipped = (o * (BPS - SLIP) * D) / (BPS * (D + val));
  const price = slipped < 1n ? 1n : slipped;
  const gross = (BigInt(qty) * price * 1_000_000n) / 10n ** 15n;
  const proceeds = (gross * (BPS - FEE)) / BPS;
  return [Number(price), Number(proceeds)];
}

const firstClose = Number(closes[0]) / 1e7; // USD per token
const minClose = Math.min(...closes.map(Number)) / 1e7;
const SELL_STEP = Math.max(1, Math.round((SELL_DOLLARS / firstClose) * 1e8));
const MAX_QTY = Math.ceil((MAX_BUY / 1e6 / minClose) * 1e8 / SELL_STEP) * SELL_STEP;

const buyNotionals = [];
for (let n = BUY_STEP; n <= MAX_BUY; n += BUY_STEP) buyNotionals.push(n);
const sellQtys = [];
for (let q = SELL_STEP; q <= MAX_QTY; q += SELL_STEP) sellQtys.push(q);
console.log(`${SYMBOL}: envelope $${ENVELOPE / 1e6}, firstClose $${firstClose.toFixed(2)}, sellStep ${SELL_STEP} raw (~$${SELL_DOLLARS}), buy sizes ${buyNotionals.length}, sell sizes ${sellQtys.length}, maxQty ${MAX_QTY}`);

const t0 = Date.now();
const buyQty = new Array(N);
const buyPrice = new Array(N);
const sellProc = new Array(N);
const sellPrice = new Array(N);
for (let j = 1; j < N; j++) {
  const bq = new Array(buyNotionals.length);
  const bp = new Array(buyNotionals.length);
  for (let i = 0; i < buyNotionals.length; i++) {
    const [p, q] = buyFill(buyNotionals[i], opens[j], odepth[j]);
    bp[i] = p; bq[i] = q;
  }
  buyQty[j] = bq; buyPrice[j] = bp;
  const sp = new Array(sellQtys.length);
  const sl = new Array(sellQtys.length);
  for (let i = 0; i < sellQtys.length; i++) {
    const [p, pr] = sellFill(sellQtys[i], opens[j], odepth[j]);
    sl[i] = p; sp[i] = pr;
  }
  sellProc[j] = sp; sellPrice[j] = sl;
}
console.log(`fills precomputed ${((Date.now() - t0) / 1000).toFixed(1)}s`);

const flatCache = new Map();
function flatten(qty) {
  let v = flatCache.get(qty);
  if (v === undefined) {
    [, v] = sellFill(qty, closes[N - 1], cdepth[N - 1]);
    flatCache.set(qty, v);
  }
  return v;
}

let states = new Map([[0, ENVELOPE]]);
const history = [];
let capped = 0;
for (let k = 0; k < N - 1; k++) {
  const j = k + 1;
  const ck = Number(closes[k]);
  const bq = buyQty[j];
  const bp = buyPrice[j];
  const sp = sellProc[j];
  const sl = sellPrice[j];
  const next = new Map();
  const back = new Map();
  const set = (nq, nc, pq, act, amt) => {
    const old = next.get(nq);
    if (old === undefined || nc > old) {
      next.set(nq, nc);
      back.set(nq, [pq, act, amt]);
    }
  };
  for (const [qty, cash] of states) {
    set(qty, cash, qty, 0, 0);
    const heldValue = value(qty, closes[k]);
    const equityProxy = cash + heldValue + OTHER;
    const weightRoom = Math.floor((5000 * equityProxy) / 10000) - heldValue;
    for (let i = 0; i < buyNotionals.length; i++) {
      const ntnl = buyNotionals[i];
      if (ntnl > cash) break;
      if (ntnl > weightRoom) continue;
      if (bp[i] * 10000 > ck * (10000 + MAX_SLIP)) continue;
      const q = bq[i];
      if (q === 0) continue;
      set(qty + q, cash - ntnl, qty, 1, ntnl);
    }
    if (qty > 0) {
      for (let i = 0; i < sellQtys.length; i++) {
        const q = sellQtys[i];
        if (q > qty) break;
        if (q < qty && value(q, closes[k]) < MIN_NOTIONAL) continue;
        if (sl[i] * 10000 < ck * (10000 - MAX_SLIP)) continue;
        set(qty - q, cash + sp[i], qty, 2, q);
      }
    }
  }
  const items = [...next.entries()].sort((a, b) => a[0] - b[0]);
  let kept = new Map();
  let bestCashLarger = -1;
  for (let i = items.length - 1; i >= 0; i--) {
    const [qty, cash] = items[i];
    if (cash > bestCashLarger) {
      kept.set(qty, cash);
      bestCashLarger = cash;
    }
  }
  if (kept.size > 1) {
    const byBucket = new Map();
    for (const [qty, cash] of kept) {
      const b = Math.floor(qty / SELL_STEP);
      const old = byBucket.get(b);
      if (old === undefined || cash > old[1]) byBucket.set(b, [qty, cash]);
    }
    kept = new Map(byBucket.values());
  }
  const qs = [...kept.keys()].sort((a, b) => a - b);
  const prev = new Int32Array(qs.length);
  const act = new Int8Array(qs.length);
  const amt = new Float64Array(qs.length);
  qs.forEach((q, i) => { const b = back.get(q); prev[i] = b[0]; act[i] = b[1]; amt[i] = b[2]; });
  history.push({ qty: Int32Array.from(qs), prev, act, amt });
  states = kept;
  if ((k + 1) % 360 === 0 || k === N - 2) {
    let best = -1;
    for (const [q, c] of states) best = Math.max(best, c + flatten(q));
    console.log(`bar ${k + 1}: frontier ${states.size}, best terminal $${((best - ENVELOPE) / 1e6).toFixed(2)} (${((Date.now() - t0) / 1000).toFixed(0)}s)`);
  }
}

let bestQty = -1;
let bestFinal = -1;
for (const [q, c] of states) {
  const f = c + flatten(q);
  if (f > bestFinal) { bestFinal = f; bestQty = q; }
}
console.log(`FINAL ${SYMBOL} dev PnL: $${((bestFinal - ENVELOPE) / 1e6).toFixed(6)} (cash ${[...states.entries()].find(([q]) => q === bestQty)?.[1]}, qty ${bestQty})`);

const sched = [];
let qty = bestQty;
for (let k = N - 2; k >= 0; k--) {
  const { qty: qs, prev, act, amt } = history[k];
  let lo = 0, hi = qs.length - 1, found = -1;
  while (lo <= hi) {
    const mid = (lo + hi) >> 1;
    if (qs[mid] === qty) { found = mid; break; }
    if (qs[mid] < qty) lo = mid + 1; else hi = mid - 1;
  }
  if (found === -1) throw new Error(`reconstruct: qty ${qty} missing at bar ${k}`);
  if (act[found] === 1) sched.push([k, 0, amt[found]]);
  else if (act[found] === 2) sched.push([k, 1, amt[found]]);
  qty = prev[found];
}
sched.reverse();
console.log(`trades: ${sched.length}`);
writeFileSync(OUT, JSON.stringify({ symbol: SYMBOL, envelope: ENVELOPE, pnl_usd: (bestFinal - ENVELOPE) / 1e6, trades: sched }));
console.log(`saved ${OUT}`);
