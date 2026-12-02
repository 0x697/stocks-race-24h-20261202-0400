# Causal race-mode backtester on the dev window, exact fill math (fee 10bps,
# slippage 5bps, CP impact vs open depth; scales price 7 / qty 8 / quote 6).
import gzip, json, sys
KIT = '/home/hatch/workspace/makefun/stocks-race-24h-20261202-0400-kit/stocks-race-24h-20261202-0400-kit'
SYMS = ['NVDAX','QQQX','SPYX','TSLAX']
BARS = {}
for s in SYMS:
    BARS[s] = [json.loads(l) for l in gzip.open(f'{KIT}/dataset/bars/{s}.ndjson.gz','rt')]
N = 1440
FEE, SLIP, BPS = 10, 5, 10000

def buy_fill(notional, o, D):
    spend = notional * (BPS - FEE) // BPS
    price = o * (BPS + SLIP) * (D + spend) // (BPS * D)
    qty = spend * 10**9 // price
    return price, qty

def sell_fill(qty, o, D):
    val = qty * o // 10**9
    slipped = o * (BPS - SLIP) * D // (BPS * (D + val))
    price = max(1, slipped)
    gross = qty * price // 10**9
    proceeds = gross * (BPS - FEE) // BPS
    return price, proceeds

def val(qty, price):
    return qty * price // 10**9

def run(strategy, verbose=False):
    cash = 1_000_000_000
    pos = {s: 0 for s in SYMS}
    st = {s: strategy(s) for s in SYMS}
    trades = 0
    peak_eq = cash
    max_dd = 0.0
    eq_hist = []
    halted = False
    for k in range(N - 1):
        # equity at close k
        eq = cash + sum(val(pos[s], int(BARS[s][k]['c'])) for s in SYMS)
        peak_eq = max(peak_eq, eq)
        dd = (peak_eq - eq) / peak_eq
        max_dd = max(max_dd, dd)
        eq_hist.append(eq)
        if halted:
            continue
        # decisions at bar k, fills at bar k+1 open
        orders = []
        for s in SYMS:
            o = st[s].decide(k, BARS[s], cash, pos[s], eq, trades)
            if o: orders.append((s, o))
        # apply fills sequentially per symbol (pools are per-symbol, order across symbols irrelevant)
        for s, (side, amt) in orders:
            b1 = BARS[s][k+1]
            o, D = int(b1['o']), int(b1['o_depth'][0])
            ck = int(BARS[s][k]['c'])
            if side == 'buy':
                n = min(amt, cash)
                if n < 1_000_000: continue
                # weight cap: (held + n) <= 50% equity
                if (val(pos[s], ck) + n) * BPS > 5000 * eq: continue
                price, qty = buy_fill(n, o, D)
                if price * BPS > ck * (BPS + 200): continue
                if qty == 0: continue
                cash -= n; pos[s] += qty; trades += 1
                st[s].on_fill(k, 'buy', qty)
            else:
                q = min(amt, pos[s])
                if q == 0: continue
                if q < pos[s] and val(q, ck) < 1_000_000: continue
                price, proc = sell_fill(q, o, D)
                if price * BPS < ck * (BPS - 200): continue
                cash += proc; pos[s] -= q; trades += 1
                st[s].on_fill(k, 'sell', q)
        if eq < peak_eq * 0.88 and not halted:
            # circuit breaker: flatten everything at next open (approx: flatten now at close k+1 open)
            halted = True
            for s in SYMS:
                if pos[s] > 0:
                    b1 = BARS[s][k+1]
                    _, proc = sell_fill(pos[s], int(b1['o']), int(b1['o_depth'][0]))
                    cash += proc; pos[s] = 0; trades += 1
    # flatten at last close
    for s in SYMS:
        if pos[s] > 0:
            _, proc = sell_fill(pos[s], int(BARS[s][-1]['c']), int(BARS[s][-1]['c_depth'][0]))
            cash += proc; pos[s] = 0
    pnl = (cash - 1_000_000_000) / 1e6
    return pnl, trades, max_dd

class Trend:
    """Donchian breakout + EMA fast>slow, trail stop, per-asset sizing."""
    def __init__(self, sym, don=20, fast=30, slow=120, trail=0.015, frac=0.25, fallback=1200):
        self.don, self.fast, self.slow, self.trail, self.frac, self.fallback = don, fast, slow, trail, frac, fallback
        self.closes, self.highs = [], []
        self.fe = None; self.se = None
        self.peak = None; self.traded = False
    def decide(self, k, bars, cash, qty, eq, trades):
        c = int(bars[k]['c']) / 1e7; h = int(bars[k]['h']) / 1e7
        self.closes.append(c); self.highs.append(h)
        kf, ks = 2/(self.fast+1), 2/(self.slow+1)
        self.fe = c if self.fe is None else c*kf + self.fe*(1-kf)
        self.se = c if self.se is None else c*ks + self.se*(1-ks)
        holding = qty > 0
        if holding:
            if self.peak is None or c > self.peak: self.peak = c
            if self.peak and c < self.peak * (1 - self.trail):
                return ('sell', qty)
            return None
        breakout = len(self.highs) > self.don and c > max(self.highs[-self.don-1:-1])
        uptrend = self.fe > self.se
        if (breakout and uptrend) or (not self.traded and k >= self.fallback):
            amt = int((cash - 2_000_000) * self.frac)
            if amt >= 1_000_000:
                return ('buy', amt)
        return None
    def on_fill(self, k, side, amt):
        self.traded = True
        if side == 'buy':
            self.peak = self.closes[-1]
        else:
            self.peak = None

class EmaCross:
    """EMA fast/slow cross, buy on cross up, sell on cross down or trail stop."""
    def __init__(self, sym, fast=8, slow=21, trail=0.02, frac=0.25, fallback=1200):
        self.fast, self.slow, self.trail, self.frac, self.fallback = fast, slow, trail, frac, fallback
        self.closes = []
        self.fe = None; self.se = None
        self.prev_diff = None
        self.peak = None; self.traded = False
    def decide(self, k, bars, cash, qty, eq, trades):
        c = int(bars[k]['c']) / 1e7
        self.closes.append(c)
        kf, ks = 2/(self.fast+1), 2/(self.slow+1)
        self.fe = c if self.fe is None else c*kf + self.fe*(1-kf)
        self.se = c if self.se is None else c*ks + self.se*(1-ks)
        diff = self.fe - self.se
        cross_up = self.prev_diff is not None and self.prev_diff <= 0 and diff > 0
        cross_dn = self.prev_diff is not None and self.prev_diff >= 0 and diff < 0
        self.prev_diff = diff
        if qty > 0:
            if self.peak is None or c > self.peak: self.peak = c
            if cross_dn or (self.peak and c < self.peak * (1 - self.trail)):
                return ('sell', qty)
            return None
        if cross_up or (not self.traded and k >= self.fallback):
            amt = int((cash - 2_000_000) * self.frac)
            if amt >= 1_000_000:
                return ('buy', amt)
        return None
    def on_fill(self, k, side, amt):
        self.traded = True
        if side == 'buy': self.peak = self.closes[-1]
        else: self.peak = None

if __name__ == '__main__':
    for name, mk in [
        ('Trend D20 E30/120 trail1.5% frac25%', lambda s: Trend(s)),
        ('Trend D20 E30/120 trail1.5% frac50%', lambda s: Trend(s, frac=0.5)),
        ('Trend D10 E15/60 trail1.0% frac25%', lambda s: Trend(s, don=10, fast=15, slow=60, trail=0.01)),
        ('EmaCross 8/21 trail2% frac25%', lambda s: EmaCross(s)),
        ('EmaCross 8/21 trail1% frac25%', lambda s: EmaCross(s, trail=0.01)),
        ('EmaCross 5/13 trail1.5% frac25%', lambda s: EmaCross(s, fast=5, slow=13, trail=0.015)),
        ('EmaCross 8/21 trail2% frac50%', lambda s: EmaCross(s, frac=0.5)),
    ]:
        pnl, trades, dd = run(mk)
        print(f'{name}: PnL ${pnl:.2f}, trades {trades}, maxDD {dd*100:.2f}%')

class MeanRev:
    """Buy a dip below EMA(30), sell on recovery above EMA or trailing stop."""
    def __init__(self, sym, dip=0.008, up=0.003, ema=30, trail=0.01, frac=0.25, fallback=1200):
        self.dip, self.up, self.ema, self.trail, self.frac, self.fallback = dip, up, ema, trail, frac, fallback
        self.closes = []
        self.e = None
        self.peak = None; self.traded = False
    def decide(self, k, bars, cash, qty, eq, trades):
        c = int(bars[k]['c']) / 1e7
        self.closes.append(c)
        ke = 2/(self.ema+1)
        self.e = c if self.e is None else c*ke + self.e*(1-ke)
        if qty > 0:
            if self.peak is None or c > self.peak: self.peak = c
            if c > self.e * (1 + self.up) or (self.peak and c < self.peak * (1 - self.trail)):
                return ('sell', qty)
            return None
        if (c < self.e * (1 - self.dip)) or (not self.traded and k >= self.fallback):
            amt = int((cash - 2_000_000) * self.frac)
            if amt >= 1_000_000:
                return ('buy', amt)
        return None
    def on_fill(self, k, side, amt):
        self.traded = True
        if side == 'buy': self.peak = self.closes[-1]
        else: self.peak = None

def run_one(sym, mk):
    # single-asset run: fresh $1000, only that asset
    import copy
    cash = 1_000_000_000
    pos = 0
    st = mk(sym)
    trades = 0
    peak_eq = cash; max_dd = 0.0
    bars = BARS[sym]
    for k in range(N - 1):
        eq = cash + val(pos, int(bars[k]['c']))
        peak_eq = max(peak_eq, eq)
        max_dd = max(max_dd, (peak_eq - eq) / peak_eq)
        o = st.decide(k, bars, cash, pos, eq, trades)
        if o:
            side, amt = o
            b1 = bars[k+1]
            oo, D = int(b1['o']), int(b1['o_depth'][0])
            ck = int(bars[k]['c'])
            if side == 'buy':
                n = min(amt, cash)
                if n >= 1_000_000 and (val(pos, ck) + n) * BPS <= 5000 * eq:
                    price, qty = buy_fill(n, oo, D)
                    if price * BPS <= ck * (BPS + 200) and qty > 0:
                        cash -= n; pos += qty; trades += 1; st.on_fill(k, 'buy', qty)
            else:
                q = min(amt, pos)
                if q > 0 and (q == pos or val(q, ck) >= 1_000_000):
                    price, proc = sell_fill(q, oo, D)
                    if price * BPS >= ck * (BPS - 200):
                        cash += proc; pos -= q; trades += 1; st.on_fill(k, 'sell', q)
    if pos > 0:
        _, proc = sell_fill(pos, int(bars[-1]['c']), int(bars[-1]['c_depth'][0]))
        cash += proc
    return (cash - 1_000_000_000) / 1e6, trades, max_dd

class Trend2:
    """Donchian + EMA trend, partial take-profit, trailing stop, re-entry."""
    def __init__(self, sym, don=10, fast=15, slow=60, trail=0.01, tp=None, frac=0.25, fallback=1200, fb_frac=None):
        self.don, self.fast, self.slow, self.trail, self.tp, self.frac, self.fallback = don, fast, slow, trail, tp, frac, fallback
        self.fb_frac = fb_frac if fb_frac is not None else frac
        self.closes, self.highs = [], []
        self.fe = None; self.se = None
        self.peak = None; self.traded = False
        self.cost = None; self.took_profit = False
        self.fallbackUsed = False
    def decide(self, k, bars, cash, qty, eq, trades):
        c = int(bars[k]['c']) / 1e7; h = int(bars[k]['h']) / 1e7
        self.closes.append(c); self.highs.append(h)
        kf, ks = 2/(self.fast+1), 2/(self.slow+1)
        self.fe = c if self.fe is None else c*kf + self.fe*(1-kf)
        self.se = c if self.se is None else c*ks + self.se*(1-ks)
        if qty > 0:
            if self.peak is None or c > self.peak: self.peak = c
            if self.tp and not self.took_profit and self.cost and c > self.cost * (1 + self.tp):
                self.took_profit = True
                return ('sell', qty // 2)
            if self.peak and c < self.peak * (1 - self.trail):
                return ('sell', qty)
            return None
        breakout = len(self.highs) > self.don and c > max(self.highs[-self.don-1:-1])
        uptrend = self.fe > self.se
        if (breakout and uptrend) or (k >= self.fallback and not self.fallbackUsed):
            f = self.fb_frac if (k >= self.fallback and not self.fallbackUsed) else self.frac
            if k >= self.fallback and not self.fallbackUsed:
                self.fallbackUsed = True
            amt = int((cash - 2_000_000) * f)
            if amt >= 1_000_000:
                return ('buy', amt)
        return None
    def on_fill(self, k, side, amt):
        self.traded = True
        if side == 'buy':
            self.peak = self.closes[-1]
            self.cost = self.closes[-1]
            self.took_profit = False
        else:
            if amt == 0:
                pass
            # full sell clears; partial keeps cost/peak
            self.peak = self.closes[-1] if False else self.peak
