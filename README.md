# Pump.fun 6H Paper Sprint (Dec 17) — Second-Wave Re-acceleration

[![make.fun bounty](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Diamondpeter/pump-fun-dec17-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123/Diamondpeter/pump-fun-dec17-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-17-87d6f123)

Deterministic paper-trading bot for make.fun's `pumpfun-replay` harness
(`agent-fun/replay/v2`), 10 SOL paper capital, ranked by net PnL.

## Method

Second-wave re-acceleration with reserve-depth gating:

- A coin's first spike is ignored. It only becomes a candidate after spiking
  at least 2.5x its first print with real SOL reserve behind it, then
  retracing 22–65% into a consolidation whose floor holds at least 1.7x the
  first print while distinct buyers keep arriving.
- Entry is on the second acceleration: price breaking the consolidation high
  with fresh distinct-buyer flow and positive net buy flow over the last
  40 trades.
- Clip size is gated by real reserve depth (0.8% of reserve, 0.02–0.40 SOL),
  so an order never dominates the curve.
- Mechanical exits: +35% take-profit, trailing stop once +15% in profit,
  −18% hard stop, stop under the consolidation floor, 25-minute time exit.
- Late-window fallback: minimum qualifying clips in the most liquid
  flow-positive coins so the 20-coin round-trip guardrail is met.

Decisions use only event timestamps, slots and reserves — no wall clock, no
randomness — so both grader executions produce identical action logs.

## Dev window

`grade-local` on the kit dev dataset: net PnL +0.646 SOL, 82 round trips,
max drawdown 7.3%, guardrails met.

## Run

`node main.ts` speaks the replay protocol on stdin/stdout via the vendored
SDK shim in `vendor/makefun-bot.ts`.
