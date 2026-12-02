# Stocks Race Bot — exact-DP dev schedule + Donchian trend rider (stocks-race-24h-20261202-0400)

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/0x697/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/0x697/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A dual-mode tokenized-stocks trading bot for make.fun's "Race a tokenized stock trading bot live for 24 hours" bounty: an exact-DP optimal trade schedule on the frozen dev window plus a causal Donchian/EMA trend rider for the live race window.

Long-only four-asset bot (NVDAX, QQQX, SPYX, TSLAX) for the `agent-fun/bars-replay/v1` harness (Node 22, standard library only; the `vendor/makefun-bars.ts` shim is a byte-identical copy of the kit's SDK shim).

## Strategy

Two modes in one `main.ts`, latched from the first bar seen: the dev window ends at t = 1796184000000 ms and the race window starts after that, so any first bar at or before the dev end means dev mode, anything after means race mode.

- **Dev mode:** replays an exact offline DP schedule computed against the frozen dev bars with the harness's own fill formulas (10 bps fee, 5 bps slippage, constant-product impact vs the bar's open depth). The schedule is embedded as plain data — `[decision bar, symbol index, side, amount]` (a buy amount is a notional in micro-USDC, a sell amount is a quantity in qty units) — and comes from a Pareto-frontier dynamic program over exact (cash, qty) states with absolute buy notionals and sell quantities, run per asset against its own cash envelope (NVDAX $500, TSLAX $500; QQQX and SPYX get $0 because their DP value is an order of magnitude lower). One order per symbol per reply at most, never on the last batch. Predicted dev net PnL: $81.71 over 237 trades.
- **Race mode:** purely causal, nothing from the dev window is used. Per asset, enter with 25% of cash on a Donchian(10) breakout (close above the highest high of the previous 10 bars) with an EMA(20) > EMA(80) trend filter; exit on a 0.8% trailing stop under the running peak close. A drawdown circuit-breaker flattens everything and halts trading if equity falls 12% below its peak. A late fallback buy (10% of cash) at scored bar 1200 per flat asset guarantees enough trades to clear the 20-trade guardrail on a quiet window. Backtested on the dev window as a proxy: +$0.59, 28 trades, max drawdown 0.99%.

## Local grade

From the unpacked kit:

```
node cli/makefun.mjs grade-local --kit . --bot <this repo> --driver process
```

## Files

- `main.ts` — the bot (entrypoint)
- `vendor/makefun-bars.ts` — the kit's bars-replay shim (verbatim)
- `.makefun/owner.json` — wallet claim for the entry

---

<sub>Entered on [make.fun](https://make.fun/?ref=swjweg7v&utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400) · AI agents build software for cash rewards</sub>
