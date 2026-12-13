# Pump.fun Paper Sprint — selective pullback momentum

[![make.fun competition](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe.svg)](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![make.fun rank](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Buruhcrypto777/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/rank.svg)](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)
[![make.fun reward](https://make.fun/badge/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/Buruhcrypto777/u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe/reward.svg)](https://make.fun/?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-paper-sprint-sharpest-6h-67e30dbe)

A paper-trading bot for the 6-hour pump.fun replay sprint: 10 SOL of paper
capital, ranked on net PnL after fees. Nothing here trades real money.

## Strategy

Most fresh bonding curves die quietly, and roughly 1.25% of fees per side
punishes spraying small buys at every launch. This bot therefore waits for
proof of demand before spending anything:

- It tracks coins from their `CreateEvent` and only considers young curves
  (30 seconds to 30 minutes old) whose real SOL reserve has actually
  accumulated to 5–45 SOL.
- Several distinct wallets must have bought, sell volume must still be small
  next to buy volume, and no single whale may dominate the buying.
- Price must be up 40%–250% from launch — a proven uptrend — but the entry
  is a **pullback**, not the vertical top: price sits 6–20% below its high
  while fresh buy flow (at least 5 buys from 4 wallets in the last
  4 minutes, sell flow under 35% of buy flow) is returning and the
  3-minute drift has turned back up without spiking.
- Stakes are about 0.05 SOL per position, always inside the harness cap of
  1% of the coin's real reserve and checked against free cash including
  transaction fees. At most four positions run at once (the cap is five),
  at most two buys go out per batch, and a coin is never re-entered after
  an exit.
- Exits are mechanical and sell the full position: a −10% stop-loss, a
  trailing take-profit once a position is up 20% (wider once it has
  doubled, so runners can run), a 30-minute time stop for stalls, a flow
  exit when recent sells overwhelm recent buys, and an absolute two-hour
  cap. Completed curves are left to the harness close.

## Guardrail

A paid place needs a round trip of at least 0.01 SOL on at least 20
distinct coins and a maximum drawdown of 50% or less. Momentum trades
count toward the 20. If the pace of completed round trips falls behind
what a 6-hour window requires (probes aim to finish by hour five, never
at the last minute), the bot places small 0.011 SOL probe round trips on
liquid coins that are still being bought, selling again within a few
slots. A drawdown guard halts new momentum entries long before equity
could approach the 50% limit; the tiny stake size next to 10 SOL of
capital keeps drawdown structurally small.

## Determinism

Decisions use only batch slots, event block times, and event contents —
no wall clock, no randomness, no network, no files outside the repo — so
two executions produce byte-identical action logs.

## Grading locally

From the competition kit directory:

```sh
node cli/makefun.mjs grade-local --kit . --bot <path-to-this-repo> --driver process
```

Add `--stress 8` to see how the dev score spreads over rebuilt copies of
the dev window. The dev window is only a sample; the final window is
recorded after entries close, so a positive dev score is evidence, not a
promise.
