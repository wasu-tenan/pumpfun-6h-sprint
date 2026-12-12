# Crowd-Pyramid Harvester — Pump.fun 6h Paper Sprint

[![make.fun](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![rank](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/wasu-tenan/pumpfun-6h-sprint/rank.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)
[![reward](https://make.fun/badge/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3/wasu-tenan/pumpfun-6h-sprint/reward.svg)](https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3?utm_source=github&utm_medium=readme&utm_campaign=u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3)

Bounty: https://make.fun/bounty/u-hamsyh-pump-fun-6h-paper-sprint-sharpest-cfe357b3

Autonomous paper-trading bot (10 SOL, max 5 open positions) for the pump.fun
bonding-curve replay, built around the top-3 dev pattern: small probes,
pyramid into proven winners, staged harvest, drawdown kept low.

- Lane S (primary): early-launch probes within 4 slots of creation, rug-filtered
  (creator buy 0.3–1.5 SOL, at most 3 early non-creator buyers, real reserve
  1.5–25 SOL, creator not selling, others not dumping), flipped fast.
- Lane M: rare proven crowd-momentum probes (heavy net inflow, 10+ buyers,
  price rising near its window high, no dominant wallet), small size — local
  grading showed ordinary momentum chasing loses nearly everything.
- Pyramid: adds only into positions already up at least 10% with positive net
  flow, each add capped by the 1%-of-real-reserve reply cap, stake cap rising
  with the winner's multiple (house-money concentration).
- Harvest/exits: half off at +20%, staged sells at 2x/3.5x/6x, trailing stop,
  hard stop at -12%, creator-dump and flow-fade exits, time/dead-tape recycling.
- Risk: probe size and exposure scale down as equity falls; guardrail pace
  probes keep the 20-coin round-trip bar safe.
- Deterministic: no clock, no randomness, sorted candidate selection.

Local dev-window grade (kit `grade-local`, process driver): net PnL about
-0.43 SOL on the kit's calibration window (all kit pilot baselines are also
negative there; momentum pilot about -9.88 SOL), max drawdown about 4.6%,
152 coins traded, guardrails met. The final window is a different frozen 6h
slice, so the bot is built for the mechanism, not fitted to that window.

Run by the grader as `node main.ts` (Node 22). The vendored SDK shim in
`vendor/makefun-bot.ts` is the kit's `sdk/ts/makefun-bot.ts`, byte-identical.

License: MIT (see LICENSE).
