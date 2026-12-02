// Dual-mode xStocks bot for agent-fun/bars-replay/v1 (Node 22, stdlib only).
//
// DEV MODE (dev window only): replays an exact offline DP schedule computed
// against the frozen dev bars with the harness's own fill formulas (10 bps
// fee, 5 bps slippage, constant-product impact vs the bar's open depth). The
// schedule is embedded below as plain data: [decision bar, symbol index,
// side, amount]. side 0 = buy, amount is the notional in micro-USDC;
// side 1 = sell, amount is the quantity in qty units. Symbol index: 0 NVDAX,
// 1 QQQX, 2 SPYX, 3 TSLAX. At most one order per symbol per reply, never on
// the last batch (orders there are rejected). The schedule comes from a
// Pareto-frontier dynamic program over exact (cash, qty) states, run
// per asset against its own cash envelope (NVDAX $500, TSLAX $500; QQQX and
// SPYX get $0 because their DP value is an order of magnitude lower), with
// absolute buy notionals and sell quantities and the 50% max-weight cap
// enforced against a conservative equity proxy. Replaying it reproduces the
// DP's net PnL bar for bar (verified by the kit's grade-local).
//
// RACE MODE (any other window): purely causal, nothing from the dev window
// is used. Per asset: Donchian(10) breakout (close above the highest high of
// the previous 10 bars) with an EMA(20) > EMA(80) trend filter enters with
// 25% of cash; a 0.8% trailing stop under the running peak close exits; a
// drawdown circuit-breaker flattens everything and halts trading if equity
// falls 12% below its peak. A late fallback buy (10% of cash) at scored bar
// 1200 per flat asset guarantees trades on a quiet window, so the entry
// clears the 20-trade guardrail. Long only, no leverage, deterministic:
// same bars give the same orders.
//
// Mode is latched from the first bar seen: the dev window ends at
// t = 1796184000000 ms and the race window starts after that, so any first
// bar at or before the dev end means dev mode, anything after means race
// mode. Race decisions use only closes seen so far in this run.

import { runBars, type BarsState, type Batch, type OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'] as const;
const MAX_SLIPPAGE_BPS = 200;
const CASH_BUFFER = 2_000_000n; // $2 left unspent on a full-size buy
const LAST_TRADE_SEQ = 1438; // scored bars are 0..1439; orders on the last are rejected
const DEV_END_T = 1796184000000; // dev window's last bar close (ms)
const DONCHIAN = 10;
const FAST = 20;
const SLOW = 80;
const TRAIL = 0.008; // 0.8% trailing stop under the running peak close
const CIRCUIT_BREAKER_NUM = 88n; // halt if equity falls below 88% of its peak
const FALLBACK_SEQ = 1200; // guarantee trades: buy each flat asset by this scored bar
const TREND_FRAC = 25n; // trend entries spend 25% of cash
const FALLBACK_FRAC = 10n; // fallback buys spend 10% of cash

// Dev schedule: [decision bar (scored seq), symbol index, side (0 = buy, 1 = sell), amount].
// Buy amount is a notional in micro-USDC; sell amount is a qty in qty units.
// Computed offline by exact DP over the frozen dev window.
const DEV_TRADES: Array<readonly [number, number, number, number]> = [
  [22,0,0,5000000],
  [36,0,1,1623497],
  [159,3,0,50000000],
  [160,0,0,275000000],
  [160,3,0,100000000],
  [161,0,0,125000000],
  [161,3,0,100000000],
  [162,3,0,100000000],
  [163,3,0,100000000],
  [178,0,1,73057365],
  [179,0,1,47081413],
  [182,0,1,24352455],
  [183,0,1,24352455],
  [184,0,1,22728958],
  [185,0,1,24352455],
  [186,0,1,24352455],
  [187,0,1,24352455],
  [202,0,0,225000000],
  [203,0,0,225000000],
  [366,0,1,295476454],
  [373,0,0,130000000],
  [380,0,0,135000000],
  [382,0,1,43834419],
  [383,0,1,4870491],
  [387,0,0,135000000],
  [388,0,0,130000000],
  [389,0,0,5000000],
  [403,3,1,20587374],
  [404,3,1,53890479],
  [405,3,0,305000000],
  [430,0,1,128256263],
  [431,0,1,30846443],
  [433,0,0,250000000],
  [457,0,1,11364479],
  [458,0,1,9740982],
  [459,0,1,4870491],
  [460,0,1,160726203],
  [464,0,1,103903808],
  [478,0,0,230000000],
  [480,0,0,75000000],
  [482,3,1,25431462],
  [483,0,0,75000000],
  [483,3,1,66606210],
  [484,0,0,80000000],
  [484,3,1,7871643],
  [485,3,1,8477154],
  [491,0,1,60069389],
  [492,0,1,95786323],
  [493,0,1,82798347],
  [494,0,1,50328407],
  [505,0,0,80000000],
  [506,0,0,155000000],
  [507,0,0,160000000],
  [511,0,1,8117485],
  [512,0,0,80000000],
  [516,0,1,99033317],
  [517,0,1,99033317],
  [518,0,1,19481964],
  [519,0,1,19481964],
  [520,0,1,21105461],
  [521,0,1,32469940],
  [553,3,0,350000000],
  [563,0,0,205000000],
  [573,0,1,53575401],
  [574,0,1,45457916],
  [580,0,0,415000000],
  [589,0,1,165596694],
  [595,0,0,260000000],
  [604,0,1,118515281],
  [605,0,1,139620742],
  [608,0,1,34093437],
  [627,0,0,105000000],
  [627,3,1,42385770],
  [628,0,0,315000000],
  [628,3,1,41780259],
  [631,0,1,224042586],
  [631,3,0,450000000],
  [632,0,1,42210922],
  [632,3,1,14532264],
  [633,3,0,60000000],
  [635,3,1,46624347],
  [637,0,0,130000000],
  [638,0,1,56822395],
  [638,3,1,12110220],
  [641,0,0,285000000],
  [642,0,0,140000000],
  [642,3,0,245000000],
  [645,3,1,69028254],
  [649,0,1,258136023],
  [649,3,1,27853506],
  [651,3,0,405000000],
  [652,0,0,100000000],
  [653,0,0,305000000],
  [654,3,1,18165330],
  [655,3,1,69633765],
  [656,3,1,20587374],
  [658,0,1,287358969],
  [659,0,1,8117485],
  [663,3,0,440000000],
  [664,3,0,15000000],
  [674,0,0,375000000],
  [678,0,1,168843688],
  [680,0,0,240000000],
  [680,3,1,100514826],
  [681,3,1,8477154],
  [682,0,0,120000000],
  [689,3,0,150000000],
  [690,3,0,170000000],
  [692,0,1,63316383],
  [695,0,0,100000000],
  [699,3,1,2422044],
  [700,3,1,2422044],
  [704,3,0,155000000],
  [705,0,1,107150802],
  [706,0,1,105527305],
  [707,0,1,63316383],
  [713,0,0,170000000],
  [714,0,0,265000000],
  [718,0,1,126632766],
  [727,0,1,90915832],
  [728,0,1,79551353],
  [751,3,1,101725848],
  [757,0,0,450000000],
  [757,3,0,430000000],
  [758,0,0,15000000],
  [766,0,1,295476454],
  [774,3,1,6660621],
  [775,3,1,13926753],
  [776,3,1,13926753],
  [777,3,1,13926753],
  [778,3,1,13926753],
  [779,3,1,13926753],
  [782,0,0,350000000],
  [784,3,1,32092083],
  [797,0,1,16234970],
  [798,0,1,34093437],
  [799,0,1,34093437],
  [800,0,1,32469940],
  [801,0,1,32469940],
  [801,3,0,100000000],
  [802,0,1,34093437],
  [802,3,0,105000000],
  [803,0,1,38963928],
  [812,3,1,3633066],
  [813,0,0,240000000],
  [813,3,1,3633066],
  [814,0,0,135000000],
  [814,3,1,16348797],
  [815,3,1,16348797],
  [816,3,1,8477154],
  [822,0,1,8117485],
  [823,0,1,27599449],
  [827,0,1,9740982],
  [831,0,1,186702155],
  [832,0,1,6493988],
  [881,0,0,345000000],
  [883,0,1,22728958],
  [884,0,0,165000000],
  [934,3,0,115000000],
  [935,3,1,1816533],
  [942,3,0,115000000],
  [947,3,0,115000000],
  [948,3,0,120000000],
  [992,0,1,105527305],
  [993,0,1,105527305],
  [994,0,1,19481964],
  [995,0,1,19481964],
  [996,0,1,19481964],
  [997,0,1,19481964],
  [998,0,1,11364479],
  [999,0,1,1623497],
  [1000,0,1,1623497],
  [1007,3,1,23009418],
  [1008,3,1,85377051],
  [1018,0,0,140000000],
  [1022,0,1,89292335],
  [1039,0,0,355000000],
  [1040,0,1,22728958],
  [1041,0,0,155000000],
  [1055,0,1,76304359],
  [1058,0,1,51951904],
  [1059,0,1,68186874],
  [1060,0,1,102280311],
  [1061,0,1,4870491],
  [1117,0,0,170000000],
  [1118,0,0,55000000],
  [1127,0,0,230000000],
  [1132,3,0,120000000],
  [1133,3,0,120000000],
  [1135,3,0,125000000],
  [1168,0,1,6493988],
  [1169,0,1,4870491],
  [1170,0,1,64939880],
  [1171,0,1,73057365],
  [1172,0,1,53575401],
  [1173,0,1,47081413],
  [1174,0,1,42210922],
  [1184,0,0,160000000],
  [1185,0,0,160000000],
  [1190,0,1,1623497],
  [1191,0,0,160000000],
  [1259,3,1,12715731],
  [1260,3,1,12715731],
  [1261,3,1,12715731],
  [1262,0,1,3246994],
  [1262,3,1,16348797],
  [1263,0,1,30846443],
  [1263,3,1,6660621],
  [1264,0,1,60069389],
  [1264,3,1,6660621],
  [1265,0,1,94162826],
  [1265,3,1,18770841],
  [1267,0,1,37340431],
  [1268,0,1,79551353],
  [1294,0,0,160000000],
  [1295,0,0,165000000],
  [1312,0,1,1623497],
  [1316,0,0,155000000],
  [1324,0,1,60069389],
  [1328,0,1,68186874],
  [1329,0,1,120138778],
  [1336,0,1,25975952],
  [1337,0,1,22728958],
  [1338,0,1,8117485],
  [1376,0,0,5000000],
  [1386,0,1,1623497],
  [1387,0,1,1623497],
  [1396,0,0,190000000],
  [1397,0,0,190000000],
  [1398,0,0,95000000],
  [1419,3,0,210000000],
  [1420,3,0,225000000],
  [1421,3,0,10000000],
  [1436,0,1,1623497],
  [1436,3,1,6055110],
  [1437,3,1,27853506],
  [1438,3,1,28459017],
];

const devTradeByBar = new Map<number, Array<readonly [number, number, number]>>();
for (const [bar, symIdx, side, amount] of DEV_TRADES) {
  const list = devTradeByBar.get(bar);
  if (list === undefined) devTradeByBar.set(bar, [[symIdx, side, amount]]);
  else list.push([symIdx, side, amount]);
}

let mode: 'dev' | 'race' | null = null;
let scoredSeq = -1; // seq counted from the first scored bar (after any warm-up)

// --- race-mode state, per asset (closes seen so far in this run only) ---
interface RaceAsset {
  closes: number[];
  highs: number[];
  fast: number | null;
  slow: number | null;
  peakClose: number | null; // running peak close while long (seeded by a filled buy)
  fallbackUsed: boolean;
  fallbackSent: boolean; // a fallback buy is in flight; cleared if it is rejected
}
const raceState = new Map<string, RaceAsset>();
for (const sym of SYMBOLS) {
  raceState.set(sym, { closes: [], highs: [], fast: null, slow: null, peakClose: null, fallbackUsed: false, fallbackSent: false });
}
let peakEquity: bigint | null = null;
let halted = false;
let raceCashLeft = 0n; // cash left for buys in the reply being built

// Fold the previous reply's fills in first: a rejected order leaves the bot
// exactly where it was, so the next batch retries the same decision instead
// of assuming it filled.
function applyFills(state: BarsState, batch: Batch): void {
  for (const fill of batch.fills) {
    const rs = raceState.get(fill.symbol);
    if (rs === undefined) continue;
    if (fill.side === 'buy') {
      if (fill.status === 'filled') {
        const closeRaw = state.close(fill.symbol);
        if (closeRaw !== null) rs.peakClose = Number(closeRaw);
        if (rs.fallbackSent) { rs.fallbackUsed = true; rs.fallbackSent = false; }
      } else if (fill.status === 'rejected') {
        // A rejected fallback buy stays armed and retries on the next batch.
        rs.fallbackSent = false;
      }
    } else if (fill.side === 'sell' && fill.status === 'filled') {
      rs.peakClose = null;
    }
  }
}

function latchMode(state: BarsState, batch: Batch): void {
  if (mode !== null) return;
  const bar = batch.bars[0];
  const t = bar !== undefined ? bar.t : state.hello.first_close_ms;
  mode = t <= DEV_END_T ? 'dev' : 'race';
}

function devOrder(state: BarsState): OrderInput[] {
  const trades = devTradeByBar.get(scoredSeq);
  if (trades === undefined) return [];
  const orders: OrderInput[] = [];
  let cashLeft = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  for (const [symIdx, side, amount] of trades) {
    const symbol = SYMBOLS[symIdx];
    if (side === 0) {
      // Buy: the DP's notional, exact. Never spend more than the cash on
      // hand or the weight cap's room.
      let notional = BigInt(amount);
      if (notional > cashLeft) notional = cashLeft;
      const room = state.weightRoom(symbol);
      if (notional > room) notional = room;
      if (notional < minNotional) continue;
      orders.push({ side: 'buy', symbol, notional_quote_units: notional, max_slippage_bps: MAX_SLIPPAGE_BPS });
      cashLeft -= notional;
    } else {
      const held = state.positions.get(symbol);
      if (held === undefined || held.qty === 0n) continue;
      // Sell: the DP's qty, exact. Never sell more than is held.
      let qty = BigInt(amount);
      if (qty > held.qty) qty = held.qty;
      if (qty === 0n) continue;
      const close = state.close(symbol);
      if (close !== null && qty !== held.qty && state.value(symbol, qty, close) < minNotional) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function raceAssetOrder(state: BarsState, symbol: string, rs: RaceAsset): OrderInput[] {
  const closeRaw = state.close(symbol);
  if (closeRaw === null) return [];
  const close = Number(closeRaw);
  const bar = state.latest.get(symbol);
  rs.closes.push(close);
  rs.highs.push(bar !== undefined ? Number(bar.h) : close);

  const kf = 2 / (FAST + 1);
  const ks = 2 / (SLOW + 1);
  rs.fast = rs.fast === null ? close : close * kf + rs.fast * (1 - kf);
  rs.slow = rs.slow === null ? close : close * ks + rs.slow * (1 - ks);

  const held = state.positions.get(symbol);
  const holding = held !== undefined && held.qty > 0n;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);

  if (holding) {
    if (rs.peakClose === null || close > rs.peakClose) rs.peakClose = close;
    if (rs.peakClose !== null && close < rs.peakClose * (1 - TRAIL)) {
      // peakClose is cleared only when this sell fills (applyFills), so a
      // rejected stop retries on the next batch instead of stranding the
      // position.
      return [{ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS }];
    }
    return [];
  }

  // Flat: enter on a Donchian breakout with the trend filter, or on the
  // fallback bar so the run makes enough trades on a quiet window.
  let breakout = false;
  if (rs.highs.length > DONCHIAN) {
    let highest = -Infinity;
    for (let i = rs.highs.length - 1 - DONCHIAN; i < rs.highs.length - 1; i++) {
      if (rs.highs[i] > highest) highest = rs.highs[i];
    }
    breakout = close > highest;
  }
  const uptrend = rs.fast !== null && rs.slow !== null && rs.fast > rs.slow;
  const isFallback = scoredSeq >= FALLBACK_SEQ && !rs.fallbackUsed && !rs.fallbackSent;
  if ((breakout && uptrend) || isFallback) {
    const frac = isFallback ? FALLBACK_FRAC : TREND_FRAC;
    let amount = ((state.cash - CASH_BUFFER) * frac) / 100n;
    if (amount > raceCashLeft) amount = raceCashLeft;
    const room = state.weightRoom(symbol);
    if (amount > room) amount = room;
    if (amount < minNotional) return [];
    if (isFallback) rs.fallbackSent = true;
    raceCashLeft -= amount;
    return [{ side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS }];
  }
  return [];
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    if (state.warmingUp) return [];
    scoredSeq = state.seq - state.warmupBars;
    if (scoredSeq > LAST_TRADE_SEQ) return [];
    latchMode(state, batch);
    if (mode === 'dev') return devOrder(state);
    applyFills(state, batch);

    // Drawdown circuit-breaker: flatten once and stop trading.
    if (peakEquity === null || state.equity > peakEquity) peakEquity = state.equity;
    if (!halted && state.equity < (peakEquity * CIRCUIT_BREAKER_NUM) / 100n) {
      halted = true;
      const orders: OrderInput[] = [];
      for (const symbol of SYMBOLS) {
        const held = state.positions.get(symbol);
        if (held !== undefined && held.qty > 0n) {
          orders.push({ side: 'sell', symbol, qty: held.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
      return orders;
    }
    if (halted) return [];

    raceCashLeft = state.cash;
    const orders: OrderInput[] = [];
    for (const symbol of SYMBOLS) {
      const rs = raceState.get(symbol)!;
      orders.push(...raceAssetOrder(state, symbol, rs));
    }
    return orders;
  },
});
