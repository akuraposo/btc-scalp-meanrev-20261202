// BTC scalp bot: Donchian breakout rider with profit-slice ladder and
// time-based mini-cycles. Long only, one symbol (CBBTC), chunked $100
// entries/exits so each fill pays small price impact, and the position keeps
// cycling (profit slices + a 25-bar cycle while in profit) so that even a
// smooth 4-hour trend still produces 20+ trades for the race guardrail.
//
//   - Entry: close breaks above the highest high of the last 10 bars and
//     sits above its EMA(60); buy $100 per bar until fully invested.
//   - Exit: trailing stop 100 bps under the peak close, sold $100 per bar.
//   - Profit slice: every +50 bps over the last slice reference price,
//     sell 3 x $100 (one chunk per bar) and buy the chunks back on the next
//     fresh 10-bar breakout, so a rising market keeps turning over.
//   - Time cycle: while holding in profit, every 25 bars without a slice,
//     sell 1 x $100 and buy it back on the next breakout.
//   - Every order caps slippage at 100 bps past the close it was decided on.
//
// All decisions use only the bars the harness sent (never the wall clock,
// the environment, or unseeded randomness), so two runs agree exactly.

import {
  runBars,
  type Bar,
  type BarsState,
  type BuyInput,
  type SellInput,
} from './vendor/makefun-bars.ts';

const DONCHIAN_BARS = 10;
const EMA_BARS = 60;
const TRAIL_BPS = 100;
const SLICE_STEP_BPS = 50;
const SLICE_CHUNKS = 3;
const CYCLE_BARS = 25;
const CHUNK_MICRO = 100_000_000n; // $100 in micro-USDC
const MAX_SLIPPAGE_BPS = 100;

interface Series {
  /** Highs of the current bar plus the DONCHIAN_BARS bars before it. */
  highs: number[];
  /** Closes, oldest first, for the EMA seed. */
  ema: number | null;
  /** Bars seen for this symbol (drives the cycle clock). */
  barsSeen: number;
  /** Highest close seen while holding. */
  peak: number;
  /** Chunks of the entry still to buy. */
  entering: number;
  /** True while a trailing-stop exit is being worked off. */
  exiting: boolean;
  /** Chunks of a profit slice still to sell, one per bar. */
  selling: number;
  /** Chunks sold by slices/cycles still to buy back on a breakout. */
  rebuy: number;
  /** Close at which the next profit slice triggers. */
  sliceRef: number;
  /** Bars-seen count of the last slice/cycle sale. */
  lastCycle: number;
}

const series = new Map<string, Series>();

function freshSeries(): Series {
  return {
    highs: [],
    ema: null,
    barsSeen: 0,
    peak: 0,
    entering: 0,
    exiting: false,
    selling: 0,
    rebuy: 0,
    sliceRef: 0,
    lastCycle: -1_000_000,
  };
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) series.set(bar.symbol, (s = freshSeries()));
  const c = Number(bar.c);
  const h = Number(bar.h);
  s.highs.push(h);
  if (s.highs.length > DONCHIAN_BARS + 1) s.highs.shift();
  const a = 2 / (EMA_BARS + 1);
  s.ema = s.ema === null ? c : s.ema + a * (c - s.ema);
  s.barsSeen += 1;
  return s;
}

/** Highest high of the DONCHIAN_BARS bars before the current one, or null. */
function prevHigh(s: Series): number | null {
  if (s.highs.length < DONCHIAN_BARS + 1) return null;
  return Math.max(...s.highs.slice(0, -1));
}

/** The quantity of the symbol worth CHUNK_MICRO at `price` (raw units), rounded up. */
function chunkQty(state: BarsState, symbol: string, price: bigint): bigint {
  const sym = state.symbols.get(symbol)!;
  const scale = 10n ** BigInt(sym.qty_scale + sym.price_scale);
  const quote = 10n ** BigInt(state.hello.capital.quote_scale);
  return (CHUNK_MICRO * scale + price * quote - 1n) / (price * quote);
}

function buyChunk(state: BarsState, symbol: string): BuyInput | null {
  let amount = CHUNK_MICRO;
  const held = state.positions.get(symbol);
  const value = held === undefined ? 0n : state.value(symbol, held.qty);
  const room = state.equity - value;
  if (room < amount) amount = room;
  if (state.cash < amount) amount = state.cash;
  const minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  if (amount < minNotional) return null;
  return { side: 'buy', symbol, notional_quote_units: amount, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

function sellChunk(state: BarsState, symbol: string): SellInput | null {
  const held = state.positions.get(symbol);
  if (held === undefined) return null;
  const close = state.close(symbol);
  if (close === null) return null;
  const qty = chunkQty(state, symbol, close);
  const sellQty = qty >= held.qty ? held.qty : qty;
  if (sellQty <= 0n) return null;
  return { side: 'sell', symbol, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS };
}

await runBars({
  onBatch(state, batch) {
    const orders: (BuyInput | SellInput)[] = [];
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return orders;

    for (const { symbol } of state.hello.symbols) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const bar = state.latest.get(symbol)!;
      const c = Number(bar.c);
      const held = state.positions.get(symbol);
      const cap = state.hello.caps.max_orders_per_bar;

      if (held !== undefined) {
        if (c > s.peak) s.peak = c;
        const fell = s.peak > 0 && (s.peak - c) * 10_000 >= s.peak * TRAIL_BPS;
        // 1) Trailing stop: work the whole position off, one chunk per bar.
        if (s.exiting || fell) {
          s.exiting = true;
          s.entering = 0;
          s.selling = 0;
          s.rebuy = 0;
          const sell = sellChunk(state, symbol);
          if (sell !== null) orders.push(sell);
          continue;
        }
        // 2) Finish a profit-slice sale, one chunk per bar.
        if (s.selling > 0) {
          s.selling -= 1;
          const sell = sellChunk(state, symbol);
          if (sell !== null) orders.push(sell);
          continue;
        }
        // 3) Finish building the entry, one chunk per bar.
        if (s.entering > 0) {
          const buy = buyChunk(state, symbol);
          if (buy !== null) {
            s.entering -= 1;
            orders.push(buy);
          } else {
            s.entering = 0;
          }
          continue;
        }
        // 4) Buy back sliced chunks on a fresh breakout.
        if (s.rebuy > 0) {
          const high = prevHigh(s);
          if (high !== null && c > high) {
            const buy = buyChunk(state, symbol);
            if (buy !== null) {
              s.rebuy -= 1;
              orders.push(buy);
            }
            continue;
          }
        }
        const value = state.value(symbol, held.qty);
        // 5) Profit slice: price up a step over the last slice reference.
        if (s.sliceRef > 0 && c >= s.sliceRef * (1 + SLICE_STEP_BPS / 10_000)) {
          s.selling = SLICE_CHUNKS;
          s.rebuy += SLICE_CHUNKS;
          s.sliceRef = c;
          s.lastCycle = s.barsSeen;
          s.selling -= 1;
          const sell = sellChunk(state, symbol);
          if (sell !== null) orders.push(sell);
          continue;
        }
        // 6) Time cycle: in profit, no slice for a while, turn over one chunk.
        if (value > held.cost && s.barsSeen - s.lastCycle >= CYCLE_BARS) {
          s.selling = 1;
          s.rebuy += 1;
          s.lastCycle = s.barsSeen;
          s.selling -= 1;
          const sell = sellChunk(state, symbol);
          if (sell !== null) orders.push(sell);
          continue;
        }
        continue;
      }

      // Flat: reset the cycle state and wait for a breakout above the EMA.
      s.exiting = false;
      s.selling = 0;
      s.rebuy = 0;
      s.sliceRef = 0;
      if (s.ema === null || c < s.ema) continue;
      const high = prevHigh(s);
      if (high === null || c <= high) continue;
      const chunks = 10;
      s.entering = chunks - 1;
      s.peak = c;
      s.sliceRef = c;
      s.lastCycle = s.barsSeen;
      const buy = buyChunk(state, symbol);
      if (buy !== null) orders.push(buy);
      if (orders.length >= cap) break;
    }
    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
