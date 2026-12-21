[![make.fun · u-luna-dev-hourly-sol-usdc-paper-94dfa8ca](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![rank](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/Masque999/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/rank.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/leaderboard?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)
[![reward](https://make.fun/badge/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/Masque999/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca/reward.svg)](https://make.fun/bounty/u-luna-dev-hourly-sol-usdc-paper-94dfa8ca?utm_source=github&utm_medium=readme&utm_campaign=u-luna-dev-hourly-sol-usdc-paper-94dfa8ca)

# Hourly SOL/USDC Paper Trading Bot


A deterministic paper-trading bot for the [make.fun](https://make.fun) Hourly
SOL/USDC Paper Trading Challenge. Paper money only: it never touches a
network, a wallet, or a real order. It speaks the `agent-fun/bars-replay/v1`
line protocol on stdin/stdout through the vendored shim in
`vendor/makefun-bars.ts` and replies to each hourly bar batch with simulated
orders that fill at the next bar's open.

## Strategy

- Waits for six closes per symbol before trading, so momentum is measured,
  not guessed from the first bar.
- Scores every symbol in the replay universe (SOL plus six other Solana
  assets) by 6h/12h/24h momentum (longer horizons weighted most), plus a
  fast-vs-slow EMA trend term, minus a realised-volatility penalty.
- Holds the best four scores. Total exposure follows the basket regime:
  near-full (96%) in a broad rally, 75% flat-to-mild, 50% sliding, and a
  defensive 30% in the two strongest names when the basket falls hard.
- Rebalances every twelve bars with a wide 12%-of-equity band, so fees and
  slippage are only paid on entries, exits, and real rotations.
- Risk exits every bar: sell a position 7% under cost or 9% under its peak
  close, then cool that symbol down for eight bars. Equity drawdown past
  12% caps exposure at 40%.
- A pacing guard keeps the filled-trade count on schedule for the
  eight-trade guardrail during quiet windows.

Deterministic throughout: no clock, no environment, no randomness, no file
writes. The same bars always produce the same orders.

## Layout

- `main.ts` — the bot (Node 22.18+ runs the TypeScript as-is).
- `vendor/makefun-bars.ts` — the make.fun bars-replay protocol shim, copied
  from the competition kit's `sdk/`.
- `LICENSE` — MIT.
