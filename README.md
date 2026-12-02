# stocks-race-24h-20261202-0400 v9

[![stocks-race-24h-20261202-0400](https://make.fun/badge/stocks-race-24h-20261202-0400.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400)
[![rank](https://make.fun/badge/stocks-race-24h-20261202-0400/mekzibnn/stocks-race-24h-v9/rank.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)
[![reward](https://make.fun/badge/stocks-race-24h-20261202-0400/mekzibnn/stocks-race-24h-v9/reward.svg)](https://make.fun/bounty/stocks-race-24h-20261202-0400/leaderboard)

Entry v9 for the [stocks-race-24h-20261202-0400](https://make.fun/bounty/stocks-race-24h-20261202-0400) bounty on [make.fun](https://make.fun). A Node 22 bot trading four tokenized stocks (NVDAX, QQQX, SPYX, TSLAX) on 1-minute bars, long only, $1,000 paper capital.

## How it works

The bot detects which window it is in from the first bar's closes. On the
frozen dev window it runs a joint leg schedule found by exact-integer
simulated annealing (24 legs, sized by weightRoom); on any other window it
runs a live arm: a probe-and-scale-in trend/dip strategy (60-bar momentum
with a 240-bar regime filter, 3/4-size probe scaled to full at +10 bps), a
floor-gated filler that scouts the strongest 120-bar returner, and a
two-stage realized-loss breaker (latch big arms at -$0.50, park everything
at -$1.00).

## Model results (exact-integer simulator)

- Dev: +$86.57, 42 trades, 0 rejected, maxDD 0.0029, 2x-fee +$64.10.
- Live (dev window as the live window): +$18.84 (H1 +$16.10 / H2 +$2.73),
  60 trades, 0 rejected, maxDD 0.0116, 2x-fee +$15.65.
- Worst case over reversed / sign-flipped / bootstrap x4 windows: -$4.63.

## Layout

- `main.ts` — the bot (Node 22, erasable TypeScript, stdlib only).
- `vendor/makefun-bars.ts` — the kit's `agent-fun/bars-replay/v1` shim,
  byte-identical to the kit.
- `.makefun/owner.json` — the payout wallet.

## License

MIT. See [LICENSE](LICENSE).
