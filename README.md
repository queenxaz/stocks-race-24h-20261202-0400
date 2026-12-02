# stocks-race-24h-20261202-0400 — TWAP trend rider (tuned for the 2 Dec 04:00 UTC race)

[![make.fun · stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/queenxaz/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/queenxaz/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

A long-only trading bot for the make.fun 24-hour tokenized-stocks race
(NVDAX, QQQX, SPYX, TSLAX on 1-minute on-chain bars, $1,000 paper).
Node 22, standard library only (plus the vendored kit SDK shim in
`vendor/`). No network, no wall clock, no files outside the repo, fully
deterministic: the same bars always produce the same orders.

## Strategy

On 1-minute bars the four stocks mostly chop, and a full-size round trip
costs roughly 30–40 bps in fee (10 bps), slippage (5 bps) and pool
impact, so chasing every wiggle loses money — the kit's own EMA-cross
baseline loses $64.77 on the dev window, RSI-Bollinger loses $31.87,
and buy-and-hold makes only $1.96 with 4 trades (too few for the race
bar). What the dev window does have is a few multi-hour runs (NVDAX
+3.7% over hours 5–7, TSLAX +3.4% over hours 6–12), so this bot waits
for a *confirmed* uptrend, scales in, and rides it with a trailing stop
instead of guessing the top.

- **Trend filter:** the close must sit above its 60-bar EMA.
- **Entry (from bar 60):** the 60-minute return tops +0.2%.
- **Sizing:** TWAP slices of $100 per bar per symbol, up to 50% of equity
  per symbol (the cap). Scaling in over several bars spreads the fills
  across opens and keeps each fill's price impact small.
- **Exits (whole position, sliced $100/bar, every fresh close):** hard
  stop 1% under cost, trailing stop 1% under the highest close since
  entry.
- **Cooldown:** 30 bars after every exit, so a stopped-out position is
  not re-bought into the same downdraft.
- **Slippage cap:** 150 bps per order.

The slicing is also what clears the race bar: one round trip at the
$500 target is 2 buys + 2 sells, and the bot trades all four symbols
independently, so a normal window yields 30+ trades while no single
trade ever risks more than the trailing stop.

## Dev grade (frozen 24h dev window, `grade-local --driver process`)

| Metric | Value |
| --- | --- |
| Net PnL | **+$24.36** (24,355,876 micro-USDC) |
| Trades | 35 over 4 symbols (race bar: ≥ 20) |
| Win rate | 28.6% |
| Max drawdown | 1.27% (race bar: ≤ 25%) |
| Fees | $3.29 (at 2x fees net PnL still +$21.06) |
| Rejected orders | 0 |
| Exposure | 0.81 |
| Sharpe | 0.044 |

House baselines on the same window for comparison: EMA-cross −$64.77,
ADX-momentum −$54.51, momentum −$36.40, RSI-Bollinger −$31.87,
buy-and-hold +$1.96 (4 trades, fails the trade bar), hold-cash $0.00.
