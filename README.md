# Pump.fun 6H Paper Sprint (Dec 15): Free Entry, Top 10 Paid

[![u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815 rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Joppy26/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)
[![u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815 reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/Joppy26/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815)

A deterministic paper-trading bot for the make.fun pumpfun-replay
competition: [Pump.fun 6H Paper Sprint (Dec 15)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-sprint-dec-15-9d39e815).
Paper money only; no real funds, keys, or network access.

## Strategy

Dip-buy with live flow confirmation, fast banked exits.

Most fresh pump.fun coins die, and buying the opening spike pays the
curve fees plus everyone else's exit. This bot instead watches coins
that already proved real demand (at least 6 SOL of real reserve, at
least 20 trades) and only buys after price has pulled back 20-55% from
its high of the last 3,000 slots while the last 400 slots of tape still
show net buying by a broad set of distinct wallets, with no single
wallet dominating. It refuses coins the creator just sold, coins
already chasing upward in the last few slots, and coins near
graduation. One entry per coin, sized near the per-order reserve cap,
with a slippage guard so a bad latency fill is refused for free.

Exits bank gains quickly because dips on this venue reverse violently:
take profit at +15%, a trailing stop that arms at +10% and exits on an
8% giveback from the best value, a hard stop at -10%, a maximum hold, a
stale-tape exit, a liquidity-collapse exit, and a flow-reversal exit
when recent tape turns mostly sells. A pacing relaxer loosens the entry
filters only if the bot falls behind the pace needed to clear the
20-coin round-trip guardrail inside the 6-hour window.

Every decision is a pure function of the harness batches (slot numbers
and event data only): no clock, no randomness, no files, no network.
Two runs of the same replay produce byte-identical orders.

## Run

The harness speaks agent-fun/replay/v2 over stdin/stdout: it sends a
`hello` line, then one `batch` line per slot, and reads one `reply`
line of orders per batch. With Node 22.18 or later:

```sh
node main.ts
```

`main.ts` is self-contained; there is nothing to install.
