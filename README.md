# BTC Scalp Race — Dip-Ladder + Pace-Keeper Bot

[![make.fun · btc-race-4h-20261201-1000](https://make.fun/badge/btc-race-4h-20261201-1000.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![rank](https://make.fun/badge/btc-race-4h-20261201-1000/syarifuddin14okt-svg/make-fun-btc-race-4h-02/rank.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)
[![reward](https://make.fun/badge/btc-race-4h-20261201-1000/syarifuddin14okt-svg/make-fun-btc-race-4h-02/reward.svg)](https://make.fun/bounty/btc-race-4h-20261201-1000?utm_source=github&utm_medium=readme&utm_campaign=btc-race-4h-20261201-1000)

A trading bot for make.fun's "BTC scalp race on 1-minute bars" bounty, $100 in USDC. It trades Coinbase Wrapped BTC (cbBTC) against USDC on 1-minute on-chain bars from an Orca Whirlpool, starting with $1,000 of paper money. Simulation only — nothing is traded for real.

## Strategy

A 1-minute cbBTC bar moves only ~7.5 bps in a typical minute, while a full-size round trip costs about 26 bps in fee, slippage and pool impact, so quick scalps lose money on this data (every fast-scalp variant tried locally finished deep in the red on both dev windows). The money is in buying a real dip and holding it long enough for the drift and the reversion to pay. The bot runs two tiers that share one position and the $1,000 start:

- **Ladder tier ($250 tranches, max 3 open):** buys when the close has fallen at least 20 bps over 3 bars with RSI(14) under 60, each new tranche at least 4 bps below the highest open ladder entry. Each tranche exits at +100 bps, −60 bps, or after 90 bars.
- **Pace-keeper tier ($120 tranches, max 2 open):** buys on a 6 bps 3-bar dip with RSI(7) under 50, exits at +40 bps, −25 bps, or after 10 bars. At most 10 buys per window and only while fewer than 20 trades have filled — it exists to meet the race's 20-trade bar, which the ladder alone (about 8–13 trades per 240 bars) would miss. It is roughly breakeven to slightly negative on its own (~−$0.06 per trade); the ladder pays for it several times over.

Sells are pooled per reply and only sent when worth at least $100 or when they empty the position, so no exit is ever refused as below the minimum notional.

## Local results (grade-local, `--driver process`, two deterministic runs)

| Window | Net PnL | Trades | Max drawdown | 2×-fees PnL |
| --- | --- | --- | --- | --- |
| Dev window, this race (1,440 bars) | **+$6.93** | 85 | 1.51% | −$0.84 |
| Previous race's dev window (out-of-sample) | **+$7.26** | 38 | 0.67% | +$4.19 |

Baselines on this race's dev window (grade-local, official): hold-cash $0.00 (0 trades), buy-and-hold +$25.32 (1 trade), momentum +$19.38 (1 trade), ema-cross −$74.32 (56 trades), adx-momentum −$53.91 (28 trades), rsi-bollinger −$13.57 (14 trades). The bot beats hold-cash and every tradeable baseline; buy-and-hold and momentum score higher but make 1 trade each, under the race's 20-trade bar, so neither can ever take a prize. The bot passes the dev gate (net PnL above $0 after every fee) on both windows. Every 240-bar slice of the dev window gives 22–33 trades, so the entry clears the 20-trade guardrail with room to spare.

## Run it

```sh
node cli/makefun.mjs grade-local --kit <kit-dir> --bot . --driver process
```

The bot is `main.ts` (Node 22, standard library only) plus the kit's `vendor/makefun-bars.ts` shim, copied byte for byte. It speaks `agent-fun/bars-replay/v1` on stdin/stdout, reads no clock, network or environment, and is a pure function of the bars, so two runs over the same data emit the same orders byte for byte.

## License

MIT — see [LICENSE](LICENSE).
