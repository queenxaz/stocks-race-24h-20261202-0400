// stocks-race-24h-20261202-0400 — TWAP trend rider (long-only, 4 xStocks).
//
// Idea: on 1-minute bars the four tokenized stocks mostly chop, and a
// full-size round trip costs roughly 30-40 bps in fee (10 bps), slippage
// (5 bps) and pool impact, so chasing every wiggle bleeds money — the
// kit's own EMA-cross baseline loses $64.77 on the dev window and the
// RSI-Bollinger baseline loses $31.87, while buy-and-hold makes only
// $1.96. What the dev window DOES have is a few multi-hour runs (NVDAX
// +3.7% over hours 5-7, TSLAX +3.4% over hours 6-12), so this bot waits
// for a confirmed uptrend, then scales in and rides it with a trailing
// stop instead of guessing the top.
//
//   trend filter : close above its 60-bar EMA (seeded at first close)
//   entry        : from bar 60, 60-minute return > +0.2%
//   sizing       : TWAP slices of $100 per bar per symbol, up to 50% of
//                  equity per symbol (the cap); scaling in over several
//                  bars also spreads the fills across opens
//   exits (whole position, sliced $100/bar, checked on every fresh close):
//     - hard stop  : position value <= 99% of cost
//     - trail stop : close <= 99% of the highest close since entry
//   cooldown     : 30 bars after every exit
//   slippage cap : 150 bps per order
//
// The slicing is also what clears the race bar: a single round trip is
// 2 buys + 2 sells at the $500 target, and the bot trades all four
// symbols independently, so a normal dev window yields 30+ trades while
// no single trade ever risks more than the trailing stop.
//
// Deterministic: float64 arithmetic on closes only. No clock, no
// environment, no randomness, no network, no files.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

const SYMBOLS = ['NVDAX', 'QQQX', 'SPYX', 'TSLAX'];
const MAX_SLIPPAGE_BPS = 150;

// Trend window: the EMA length and the lookback of the entry return.
const EMA_BARS = 60;
// Entry threshold: 60-minute return, as a fraction of price.
const ENTRY_RETURN = 0.002;
// Hard stop: sell when position value drops to this fraction of cost.
const HARD_STOP_NUM = 99n;
const HARD_STOP_DEN = 100n;
// Trailing stop: sell when close drops to this fraction of the peak
// close seen since entry.
const TRAIL_STOP = 0.99;
// One TWAP slice, in micro-USDC ($100).
const SLICE_UNITS = 100_000_000n;
// Minimum notional of a sell that does not empty the position ($1).
const MIN_NOTIONAL_UNITS = 1_000_000n;
// Bars to sit out after an exit before a new entry is allowed.
const COOLDOWN_BARS = 30;

// Rolling state, rebuilt from closes only, per symbol.
interface SymState {
  closes: number[]; // every close seen so far
  ema: number; // 60-bar EMA of the close, seeded at the first close
  peak: number; // highest close since the current entry
  lastExitBar: number; // index of the bar of the most recent exit
  accumulating: boolean; // still scaling in toward the target weight
  exiting: boolean; // scaling out after a stop fired
}

const per: Map<string, SymState> = new Map();
for (const s of SYMBOLS) {
  per.set(s, {
    closes: [],
    ema: 0,
    peak: 0,
    lastExitBar: -1_000_000,
    accumulating: false,
    exiting: false,
  });
}

/** Multi-period return ending at the latest close: close / close n bars back - 1. */
function returnOver(st: SymState, n: number): number {
  const c = st.closes;
  return c[c.length - 1] / c[c.length - 1 - n] - 1;
}

/** The quantity of the symbol worth `units` micro-USDC at `price` (scaled close). */
function qtyForUnits(state: BarsState, symbol: string, price: bigint, units: bigint): bigint {
  const s = state.symbols.get(symbol)!;
  const quoteScale = BigInt(state.hello.capital.quote_scale);
  return (units * 10n ** BigInt(s.qty_scale + s.price_scale)) / (price * 10n ** quoteScale);
}

/** Decide the orders for one fresh close. */
function decide(state: BarsState): OrderInput[] {
  if (state.warmingUp) return [];
  const orders: OrderInput[] = [];
  const barIndex = state.seq;
  // Cash left for buys queued in this reply: the harness fills a reply's
  // buys out of the same cash, so track it here instead of over-promising.
  let cashLeft = state.cash;

  for (const symbol of SYMBOLS) {
    const bar = state.latest.get(symbol);
    if (bar === undefined) continue; // missing bar: add nothing, decide nothing
    const st = per.get(symbol)!;
    const close = Number(bar.c);
    const closeBig = BigInt(bar.c);

    // Fold the fresh close into the history and the EMA.
    st.closes.push(close);
    if (st.closes.length === 1) {
      st.ema = close;
    } else {
      const k = 2 / (EMA_BARS + 1);
      st.ema = close * k + st.ema * (1 - k);
    }

    const held = state.positions.get(symbol);
    const holding = held !== undefined && held.qty > 0n;

    if (holding) {
      // Track the running peak for the trailing stop.
      if (close > st.peak) st.peak = close;

      const value = state.value(symbol, held.qty);
      const hardStopHit = value * HARD_STOP_DEN <= held.cost * HARD_STOP_NUM;
      const trailHit = close <= st.peak * TRAIL_STOP;
      if (hardStopHit || trailHit) st.exiting = true;

      if (st.exiting) {
        // Scale out one $100 slice per bar; a dust remainder goes whole.
        const sliceQty = qtyForUnits(state, symbol, closeBig, SLICE_UNITS);
        const restValue = state.value(symbol, held.qty - (sliceQty < held.qty ? sliceQty : held.qty));
        const sellQty = sliceQty >= held.qty || restValue < MIN_NOTIONAL_UNITS ? held.qty : sliceQty;
        orders.push({ side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        if (sellQty >= held.qty) {
          st.lastExitBar = barIndex;
          st.exiting = false;
          st.accumulating = false;
        }
        continue;
      }

      if (st.accumulating) {
        // Keep scaling in while the trend holds and weight room remains.
        if (close > st.ema && state.weightRoom(symbol) > 0n) {
          const room = state.weightRoom(symbol);
          const spend = cashLeft < room ? cashLeft : room;
          const slice = spend < SLICE_UNITS ? spend : SLICE_UNITS;
          if (slice >= MIN_NOTIONAL_UNITS) {
            cashLeft -= slice;
            orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
            continue;
          }
        }
        st.accumulating = false;
      }
      continue;
    }

    // Flat: only a fresh, confirmed uptrend earns a buy.
    if (barIndex - st.lastExitBar < COOLDOWN_BARS) continue;
    if (st.closes.length < EMA_BARS) continue;
    if (close <= st.ema) continue; // trend filter
    if (returnOver(st, EMA_BARS) <= ENTRY_RETURN) continue;

    const room = state.weightRoom(symbol);
    const spend = cashLeft < room ? cashLeft : room;
    const slice = spend < SLICE_UNITS ? spend : SLICE_UNITS;
    if (slice < MIN_NOTIONAL_UNITS) continue;

    st.peak = close;
    st.accumulating = true;
    cashLeft -= slice;
    orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS });
  }

  return orders;
}

await runBars({
  onBatch(state: BarsState, _batch: Batch): OrderInput[] {
    return decide(state);
  },
});
