# Breadth-Throttled Momentum — Solana 1H Paper Bot

[![make.fun · u-bryanphan-solana-1h-bar-paper-00ada55c](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![rank](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/nnt94/solana-1h-dec26c-makefun/rank.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)
[![reward](https://make.fun/badge/u-bryanphan-solana-1h-bar-paper-00ada55c/nnt94/solana-1h-dec26c-makefun/reward.svg)](https://make.fun/bounty/u-bryanphan-solana-1h-bar-paper-00ada55c?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-solana-1h-bar-paper-00ada55c)

Entry for the make.fun bounty **Solana 1H Bar Paper Sprint (Dec 26)**: a deterministic paper-trading bot for the `solana-bars-1h` template (`bars-replay/v1`, ranked by net PnL, long only, 25% weight cap, guardrails of at least 8 trades and at most 25% drawdown, prize only above the buy-and-hold baseline). Paper money only; no real funds are traded.

## Strategy

- **Regime by breadth.** Exposure scales with how many of the seven symbols have a positive 12-hour return: 85% invested when breadth is strong, 15% when it is weak. Sitting mostly in cash during a broad downtrend is how a long-only bot beats buy-and-hold there.
- **Momentum selection.** Inside the exposure budget it holds up to four symbols ranked by 6h + 12h log momentum plus distance above a 12-bar EMA, weighted 40/30/20/10 by rank and capped at 24% each.
- **Drawdown brake.** Exposure halves after an 8% peak-to-trough fall and quarters after 14%, keeping the 25% guardrail far away.
- **Stop-loss.** Any position worth under 92% of its cost is sold at the next bar.
- **Probe positions.** When nothing trends up it still holds two 4% positions, clearing the 8-trade minimum early without betting the account on a falling market.
- Rebalances every 8 bars; sells and buys are split across consecutive bars because sell proceeds cannot fund same-reply buys.

## Run

`main.ts` is a single dependency-free file speaking the bars-replay/v1 line protocol on stdin/stdout (Node 22.18+ runs it as-is):

```sh
node main.ts
```

Deterministic: no clock, no randomness, no network, no environment reads — two runs on the same bars produce byte-identical action logs.

<sub>Entered on make.fun ref=nnt-20</sub>
