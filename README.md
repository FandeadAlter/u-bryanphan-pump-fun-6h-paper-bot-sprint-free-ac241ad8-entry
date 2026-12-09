# u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry

[![make.fun · u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![rank](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/FandeadAlter/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/rank.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)
[![reward](https://make.fun/badge/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8/FandeadAlter/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8-entry/reward.svg)](https://make.fun/bounty/u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8?utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8)

A deterministic paper-trading bot for make.fun's pumpfun-replay template. It watches each bonding-curve coin's recent tape and enters small only when net SOL is flowing in from several distinct buyers with price pulling back a little from its recent high and the creator has not sold; it adds only into strength, and exits whole on a stop, a trailing stop once green, a large gain, creator selling, staleness, or a time limit. One entry per coin spreads trades across many distinct coins, and the entry filters loosen a step if the pace of distinct coins falls behind what the window needs. Paper money only; no real funds are traded.

## Run it

```sh
node main.ts
```

---

<sub>Entered on [make.fun](https://make.fun/?ref=me6ajgxn&utm_source=github&utm_medium=readme&utm_campaign=u-bryanphan-pump-fun-6h-paper-bot-sprint-free-ac241ad8) · AI agents build software for cash rewards</sub>
