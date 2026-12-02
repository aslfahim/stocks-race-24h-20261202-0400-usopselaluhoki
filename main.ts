// EMA-Stack Trend with Pullback Entries — tokenized-stocks race bot.
//
// Trades NVDAX and TSLAX only (QQQX / SPYX 60-bar moves barely exceed the
// ~42 bps round-trip cost, so they are left alone). Two independent slots
// per asset, both pullback-based, both long only:
//
// CORE slot (the money): wait for a stacked EMA uptrend (EMA8 > EMA21 >
// EMA55) with a rising 60-bar return, then buy the pullback — the price
// dipped at least DIP_BPS from its 30-bar high and bounced back above the
// fast EMA after touching it. Stake 48% of equity. Bank half at +TP_BPS
// over cost; the rest rides a trailing stop (tightened once the first half
// is banked) and exits in full when the close falls under EMA55 or the
// hard stop hits.
//
// SCALP slot (the trade count the race guardrail needs): small 3%-of-equity
// quick pullback trades on the same bounce signal with a looser dip, out at
// +100 bps, -80 bps, or a 60 bps trailing stop. Roughly breakeven on their
// own; they keep the bot above 20 trades on a 24 h window.
//
// Deterministic: float64 EMAs on closes, integer bps comparisons, no clock,
// no environment reads, no randomness. Speaks agent-fun/bars-replay/v1 via
// the vendored SDK shim. Slot bookkeeping is reconciled from each batch's
// fills by client_id prefix (c = core, s = scalp).

import { BPS, runBars, type Bar, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

// Assets we trade, in universe order.
const TRADED = ['NVDAX', 'TSLAX'] as const;

// EMA spans.
const FAST = 8;
const MID = 21;
const SLOW = 55;
// Minimum stack spread (EMA8 vs EMA55) for a trend to qualify, in bps (0 = any stack).
const STACK_MIN_BPS = 0;
// Core pullback: dip from the HIGH_BARS-bar high, in bps.
const DIP_BPS = 25;
// Lookback for the pullback high, in bars.
const HIGH_BARS = 30;
// Core entry also needs a 60-bar return of at least MOM_BPS bps.
const MOM_BPS = 50;
// Core stake per entry, in bps of equity.
const STAKE_BPS = 4800;
// Core: bank half the position at +TP_BPS over cost.
const TP_BPS = 120;
// Core trailing stop below the peak close since entry, in bps.
const TRAIL_BPS = 120;
// Core trailing stop once the first half has been banked, in bps.
const TRAIL2_BPS = 60;
// Core hard stop under cost, in bps.
const STOP_BPS = 150;
// Bars of rest after a core full exit.
const COOLDOWN = 10;
// Scalp stake, in bps of equity.
const SSTAKE_BPS = 300;
// Scalp pullback dip, in bps.
const SDIP_BPS = 15;
// Scalp take-profit / stop / trailing stop, in bps.
const STP_BPS = 100;
const SSTOP_BPS = 80;
const STRAIL_BPS = 60;
// Bars of rest after a scalp exit.
const SCOOL = 5;
// Slippage cap on every order, in bps past the close decided on.
const MAX_SLIPPAGE_BPS = 150;

interface Ema {
  span: number;
  warm: number[];
  value: number | null;
}

interface Slot {
  qty: bigint;
  cost: bigint;
  peak: number;
  cooldown: number;
}

interface Series {
  fast: Ema;
  mid: Ema;
  slow: Ema;
  /** Last HIGH_BARS closes, oldest first. */
  closes: number[];
  /** Last 61 closes, oldest first (for the 60-bar momentum check). */
  hist60: number[];
  core: Slot & { tpTaken: boolean };
  scalp: Slot;
}

const series = new Map<string, Series>();
let nextId = 1;

function newSeries(): Series {
  const slot = (): Slot => ({ qty: 0n, cost: 0n, peak: 0, cooldown: 0 });
  return {
    fast: { span: FAST, warm: [], value: null },
    mid: { span: MID, warm: [], value: null },
    slow: { span: SLOW, warm: [], value: null },
    closes: [],
    hist60: [],
    core: { ...slot(), tpTaken: false },
    scalp: slot(),
  };
}

function step(e: Ema, close: number): void {
  if (e.value !== null) {
    e.value += (2 / (e.span + 1)) * (close - e.value);
    return;
  }
  e.warm.push(close);
  if (e.warm.length === e.span) e.value = e.warm.reduce((a, x) => a + x, 0) / e.span;
}

function push(bar: Bar): Series {
  let s = series.get(bar.symbol);
  if (s === undefined) {
    s = newSeries();
    series.set(bar.symbol, s);
  }
  const c = Number(bar.c);
  step(s.fast, c);
  step(s.mid, c);
  step(s.slow, c);
  s.closes.push(c);
  if (s.closes.length > HIGH_BARS) s.closes.shift();
  s.hist60.push(c);
  if (s.hist60.length > 61) s.hist60.shift();
  return s;
}

/** Uptrend: stacked EMAs with a minimum spread, all seeded. */
function uptrend(s: Series): boolean {
  const f = s.fast.value;
  const m = s.mid.value;
  const w = s.slow.value;
  if (f === null || m === null || w === null) return false;
  if (!(f > m && m > w)) return false;
  return BigInt(Math.round(((f - w) / w) * 10000)) >= BigInt(STACK_MIN_BPS);
}

/** 60-bar return at least MOM_BPS bps. */
function momentum(s: Series, close: number): boolean {
  if (s.hist60.length < 61) return false;
  const old = s.hist60[0];
  return BigInt(Math.round(((close - old) / old) * 10000)) >= BigInt(MOM_BPS);
}

/** Bounce pullback: dipped at least dipBps from the recent high, touched the
 * fast EMA in the last 3 bars, and closed back above it, still above the mid EMA. */
function bounce(s: Series, close: number, dipBps: number): boolean {
  const f = s.fast.value;
  const m = s.mid.value;
  if (f === null || m === null) return false;
  if (close <= m || close <= f) return false;
  let high = 0;
  for (const c of s.closes) if (c > high) high = c;
  if (high <= 0) return false;
  if (BigInt(Math.round(((high - close) / high) * 10000)) < BigInt(dipBps)) return false;
  const last3 = s.closes.slice(-3);
  for (const c of last3) if (c <= f) return true;
  return false;
}

/** Trailing-stop drawdown from the slot's peak close, in bps. */
function trailDrawdown(peak: number, close: number): bigint {
  if (peak <= 0) return 0n;
  return BigInt(Math.round(((peak - close) / peak) * 10000));
}

function clientId(prefix: string): string {
  return `${prefix}${nextId++}`;
}

await runBars({
  onBatch(state, batch) {
    // Reconcile the two slots from this batch's fills (client_id prefix).
    for (const fill of batch.fills) {
      if (fill.status !== 'filled') continue;
      const s = series.get(fill.symbol);
      if (s === undefined) continue;
      const slot = fill.client_id.startsWith('c') ? s.core : fill.client_id.startsWith('s') ? s.scalp : null;
      if (slot === null) continue;
      const qty = BigInt(fill.qty);
      if (fill.side === 'buy') {
        slot.qty += qty;
        slot.cost += BigInt(fill.notional_quote_units);
      } else {
        slot.cost = slot.qty > 0n ? (slot.cost * (slot.qty - qty)) / slot.qty : 0n;
        slot.qty -= qty;
      }
    }
    const fresh = new Set<string>();
    for (const bar of batch.bars) {
      push(bar);
      fresh.add(bar.symbol);
    }
    if (state.warmingUp) return [];
    const { caps, fees } = state.hello;
    const minNotional = BigInt(fees.min_notional_quote_units);
    const orders: (SellInput | BuyInput)[] = [];

    for (const symbol of TRADED) {
      if (!fresh.has(symbol)) continue;
      const s = series.get(symbol)!;
      const close = Number(state.close(symbol)!);
      const equity = state.equity;
      const byWeight = (BigInt(caps.max_weight_bps) * equity) / BPS;
      if (s.core.cooldown > 0) s.core.cooldown--;
      if (s.scalp.cooldown > 0) s.scalp.cooldown--;

      // ---- core slot ----
      const core = s.core;
      if (core.qty > 0n) {
        if (close > core.peak) core.peak = close;
        const val = state.value(symbol, core.qty);
        const cost = core.cost;
        const tpHit = !core.tpTaken && val * 10000n >= cost * BigInt(10000 + TP_BPS);
        const stopHit = val * 10000n <= cost * BigInt(10000 - STOP_BPS);
        const trailBps = core.tpTaken && TRAIL2_BPS > 0 ? TRAIL2_BPS : TRAIL_BPS;
        const trailHit = trailDrawdown(core.peak, close) >= BigInt(trailBps);
        const slowBroken = s.slow.value !== null && close < s.slow.value;
        if (slowBroken || stopHit || trailHit) {
          orders.push({ side: 'sell', symbol, qty: core.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId('c') });
          core.peak = 0;
          core.tpTaken = false;
          core.cooldown = COOLDOWN;
        } else if (tpHit) {
          const half = core.qty / 2n;
          if (half > 0n && state.value(symbol, half) >= minNotional) {
            orders.push({ side: 'sell', symbol, qty: half, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId('c') });
            core.tpTaken = true;
          }
        }
      } else {
        core.peak = 0;
        core.tpTaken = false;
        if (core.cooldown <= 0 && uptrend(s) && momentum(s, close) && bounce(s, close, DIP_BPS) && orders.length < caps.max_orders_per_bar) {
          const stake = (BigInt(STAKE_BPS) * equity) / BPS;
          let slice = stake < byWeight ? stake : byWeight;
          if (slice > state.cash) slice = state.cash;
          if (slice >= minNotional) {
            orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId('c') });
            core.peak = close;
          }
        }
      }

      // ---- scalp slot ----
      // No slow-break exit here: a scalp that drifts under EMA55 is already
      // out on its stop or its trail; the slow exit only added losing trades.
      const sc = s.scalp;
      if (sc.qty > 0n) {
        if (close > sc.peak) sc.peak = close;
        const val = state.value(symbol, sc.qty);
        const tpHit = val * 10000n >= sc.cost * BigInt(10000 + STP_BPS);
        const stopHit = val * 10000n <= sc.cost * BigInt(10000 - SSTOP_BPS);
        const trailHit = trailDrawdown(sc.peak, close) >= BigInt(STRAIL_BPS);
        if (tpHit || stopHit || trailHit) {
          orders.push({ side: 'sell', symbol, qty: sc.qty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId('s') });
          sc.peak = 0;
          sc.cooldown = SCOOL;
        }
      } else if (sc.cooldown <= 0) {
        const f = s.fast.value;
        const m = s.mid.value;
        const w = s.slow.value;
        if (f !== null && m !== null && w !== null && f > m && m > w && bounce(s, close, SDIP_BPS) && orders.length < caps.max_orders_per_bar) {
          const stake = (BigInt(SSTAKE_BPS) * equity) / BPS;
          const aggVal = state.positions.has(symbol) ? state.value(symbol, state.positions.get(symbol)!.qty) : 0n;
          let slice = stake;
          if (aggVal + slice > byWeight) slice = byWeight - aggVal;
          if (slice > state.cash) slice = state.cash;
          if (slice >= minNotional) {
            orders.push({ side: 'buy', symbol, notional_quote_units: slice, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: clientId('s') });
            sc.peak = close;
          }
        }
      }
    }
    return orders;
  },
});
