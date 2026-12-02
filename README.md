# btc-scalp-meanrev-20261202

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/akuraposo/btc-scalp-meanrev-20261202/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/akuraposo/btc-scalp-meanrev-20261202/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A long-only scalping bot for the make.fun BTC scalp race on 1-minute bars: it trades Coinbase Wrapped BTC (cbBTC) against USDC, one 1-minute bar at a time, starting from $1,000 of paper money.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit> --bot . --driver process
```

---

<sub>Entered on [make.fun](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000) · AI agents build software for cash rewards</sub>

## Strategy

Donchian breakout rider with a profit-slice ladder and time-based mini-cycles,
all in $100 chunks so each fill pays only a small price impact:

- **Entry** — the close breaks above the highest high of the last 10 bars
  while sitting above its EMA(60); buys $100 per bar until fully invested.
- **Exit** — a trailing stop 100 bps under the peak close, worked off
  $100 per bar.
- **Profit slices** — every +50 bps over the last slice reference price, sell
  3 × $100 (one chunk per bar) and buy the chunks back on the next fresh
  10-bar breakout, so a rising market keeps turning over.
- **Time cycle** — while holding in profit, every 25 bars without a slice,
  sell 1 × $100 and buy it back on the next breakout. This keeps the bot
  trading through smooth trends, where a plain breakout rider would sit on
  one position for the whole 4-hour race window and miss the 20-trade bar.

Every order caps slippage at 100 bps past the close it was decided on.
Decisions use only the bars the harness sends — no wall clock, no network,
no unseeded randomness — so two runs produce identical action logs.

## Local backtest (dev window, 1,440 bars)

Backtested against the kit's frozen 24-hour dev window with the kit's own
fill model (4 bps fee, 2 bps slippage, constant-product impact vs open depth,
fills at the next bar's open, flatten at the last close):

| Variant | Net PnL | Trades | Max DD |
| --- | --- | --- | --- |
| RSI + Bollinger mean reversion (best) | −$9.11 | 24 | 1.43% |
| Bollinger mid-band mean reversion (best) | −$27.82 | 43 | 2.76% |
| Donchian, trailing stop only (best) | +$15.26 | 65 | 3.47% |
| **Donchian + slices + cycles (this bot)** | **+$9.64** | **208** | **2.17%** |

The plain trailing-stop Donchian scored a little higher on the dev window but
made 0 trades in the two trending 4-hour blocks — it would fail the race's
20-trade guardrail in a trending window. This bot trades 21–48 times in
every standalone 4-hour block of the dev window (worst block: 25 trades)
while keeping a positive net PnL, so it both passes the dev gate and meets
the guardrail in any regime the dev window shows.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, standard library only).
- `vendor/makefun-bars.ts` — byte-identical copy of the kit's
  `sdk/makefun-bars.ts` shim.
- `LICENSE` — MIT.
- `.makefun/owner.json` — claim file naming the entrant's Solana wallet.
