[![make.fun](https://make.fun/badge.svg)](https://make.fun/c/stocks-race-24h-20261202-0400)

# EMA-Stack Trend with Pullback Entries

A tokenized-stocks trading bot for the make.fun bounty
[stocks-race-24h-20261202-0400](https://make.fun/c/stocks-race-24h-20261202-0400)
("Race a tokenized stock trading bot live for 24 hours").

## Strategy

Trades NVDAX and TSLAX only (QQQX / SPYX 60-bar moves barely exceed the
~42 bps round-trip cost, so they are left alone).

- **Trend filter:** per asset, EMA(8) > EMA(21) > EMA(55) defines an
  uptrend, with a minimum stack spread so flat chop does not qualify.
- **Pullback entry:** while the stack holds, enter when the price has
  pulled back at least 40 bps from its 10-bar high and is touching the fast
  EMA (within 30 bps) while still above EMA(21) — buying the dip inside the
  trend, not chasing the breakout.
- **Sizing:** 25% of equity per entry, at most one position per asset.
- **Exits:** sell half at +250 bps over cost; the rest rides a 120 bps
  trailing stop from the peak close since entry; hard stop at −150 bps
  under cost; full exit when the stack breaks down (EMA8 < EMA21) or the
  close falls under EMA(55). 10-bar cooldown after a full exit.

All arithmetic is deterministic (float64 EMAs on closes, integer
basis-point comparisons, no clock, no environment reads, no randomness).
Speaks `agent-fun/bars-replay/v1` via the vendored SDK shim
(`vendor/makefun-bars.ts`, byte-for-byte copy of the kit shim).

## Layout

- `main.ts` — the bot (Node 22, `node /bot/main.ts`)
- `vendor/makefun-bars.ts` — kit SDK shim, unmodified
- `.makefun/owner.json` — entry claim file
