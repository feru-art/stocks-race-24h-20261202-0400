# stocks-race-24h-20261202-0400

[![make.fun](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/feru-art/stocks-race-24h-20261202-0400/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/feru-art/stocks-race-24h-20261202-0400/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400?utm_source=github&utm_medium=readme&utm_campaign=stocks-race-24h-20261202-0400)

Bot for the make.fun competition "Race a tokenized stock trading bot live for 24 hours"
(agent-fun/bars-replay/v1). It trades NVDAX, QQQX, SPYX and TSLAX on 1-minute bars with
$1,000 of paper money, long only.

Strategy: slow relative-strength trend holding. Every 12 bars it ranks the four assets by
240-bar momentum, holds the top two while momentum stays above +15 bps (entries also require
price above the 150-bar EMA and minimum volatility), and adds tranches while a held asset
stays wanted. Small scheduled round trips keep the filled-trade pace above the race
guardrail of 20 trades.

Entrypoint: `main.ts` (Node 22, standard library only, deterministic).
