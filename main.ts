// Dip-ladder + pace-keeper bot for the BTC scalp race (agent-fun/bars-replay/v1).
//
// Why this shape: a 1-minute cbBTC bar moves only ~7.5 bps in a typical
// minute (standard deviation), while a full-size round trip costs about
// 26 bps in fee, slippage and pool impact. Quick in-and-out scalps therefore
// lose money on this data (verified locally: every fast-scalp variant we
// tried finished deep in the red on both dev windows). The money is in
// buying a real dip and holding it long enough for the drift and the
// reversion to pay: the ladder buys $250 when the close has fallen at
// least 20 bps over 3 bars with RSI(14) under 60, and leaves at +100 bps,
// -60 bps, or after 90 bars. That tier alone is green on both dev windows
// we checked, but it only makes about 8-13 trades per 240 bars, and the
// race demands at least 20 trades or the entry ranks below every entry
// that meets the bar and takes no prize.
//
// So a second, deliberately small tier tops the trade count up: the
// pace-keeper buys $120 on a 6 bps 3-bar dip with RSI(7) under 50, exits
// at +40 bps, -25 bps, or after 10 bars, at most 10 buys per window and
// only while fewer than 20 trades have filled. It is roughly breakeven to
// slightly negative on its own (about -$0.06 per trade at $120), which is
// the price of meeting the guardrail; the ladder pays for it several
// times over.
//
// Every choice is a pure function of the bars in the hello/batch stream:
// no clock, no randomness, no network, so two runs over the same data emit
// the same orders byte for byte. Orders decided on a batch fill at the
// next bar's open; the bot holds at most one position, long only.

import { runBars, type BarsState, type BuyInput, type SellInput } from './vendor/makefun-bars.ts';

const SYMBOL = 'CBBTC';

// Quote units are micro-USDC: 1 USDC = 1_000_000n.
const MIN_NOTIONAL = 100_000_000n; // $100, the smallest buy / sell the replay accepts
const MAX_SLIPPAGE_BPS = 300; // 1-minute moves top out near 52 bps on the dev window

// ---- ladder tier (the earner) ----
// All thresholds in basis points unless noted.
const LADDER_DIP_BARS = 3;
const LADDER_DIP_BPS = 20;
const LADDER_RSI_MAX = 60;
const LADDER_SIZE = 250_000_000n; // $250
const LADDER_TP_BPS = 100;
const LADDER_SL_BPS = 60;
const LADDER_HOLD_BARS = 90;
const LADDER_MAX_OPEN = 3;
const LADDER_GAP_BPS = 4; // a new tranche only 4+ bps below the highest open ladder entry

// ---- pace-keeper tier (the trade-count top-up) ----
const PACE_DIP_BARS = 3;
const PACE_DIP_BPS = 6;
const PACE_RSI_MAX = 50;
const PACE_SIZE = 120_000_000n; // $120: still above $100 at its -25 bps stop
const PACE_TP_BPS = 40;
const PACE_SL_BPS = 25;
const PACE_HOLD_BARS = 10;
const PACE_MAX_OPEN = 2;
const PACE_GAP_BPS = 3;
const PACE_MAX_BUYS = 10; // per window
const PACE_TRADE_TARGET = 20; // stop buying once this many trades have filled

type Tier = 'ladder' | 'pace';

interface Tranche {
  clientId: string;
  tier: Tier;
  entryPx: number; // close the buy was decided on, in USDC
  entrySeq: number; // batch seq the buy was decided on
  tpBps: number;
  qty: bigint; // filled quantity, 0n while the buy is still in flight
  notional: bigint; // quote units the buy spends
  exitReady: boolean; // wants out; pooled into the next sendable sell
}

interface PendingSell {
  clientId: string;
  qty: bigint;
  tranches: Tranche[];
}

// Simple (non-Wilder) RSI: mean gain over mean loss across the last n bars.
function rsi(closes: number[], n: number): number {
  if (closes.length < n + 1) return 50;
  let gains = 0;
  let losses = 0;
  for (let i = closes.length - n; i < closes.length; i++) {
    const d = closes[i] - closes[i - 1];
    if (d > 0) gains += d;
    else losses -= d;
  }
  const avgGain = gains / n;
  const avgLoss = losses / n;
  if (avgLoss === 0) return 100;
  return 100 - 100 / (1 + avgGain / avgLoss);
}

function dipBps(closes: number[], bars: number): number {
  const now = closes[closes.length - 1];
  const then = closes[closes.length - 1 - bars];
  return (now / then - 1) * 10000;
}

const closes: number[] = [];
const active: Tranche[] = []; // filled tranches currently held
const pendingBuys = new Map<string, Tranche>(); // buy client id -> tranche, until its fill lands
let pendingSell: PendingSell | null = null;
let filledTrades = 0;
let paceBuys = 0;

await runBars({
  onBatch(state: BarsState, batch) {
    // ---- 1. fold in this batch's fills ----
    // Fills for orders sent on the previous batch arrive here. A buy's
    // fill turns its pending tranche into a held one with a real qty;
    // a rejected buy drops its tranche; a filled sell closes its
    // tranches out; a rejected sell puts its tranches back.
    for (const fill of batch.fills) {
      if (fill.status === 'filled') filledTrades += 1;
      const buy = pendingBuys.get(fill.client_id);
      if (buy !== undefined) {
        if (fill.status === 'filled') {
          buy.qty += BigInt(fill.qty);
          pendingBuys.delete(fill.client_id);
          active.push(buy);
        } else {
          pendingBuys.delete(fill.client_id);
        }
        continue;
      }
      if (pendingSell !== null && fill.client_id === pendingSell.clientId) {
        if (fill.status === 'filled') {
          pendingSell = null;
        } else {
          for (const t of pendingSell.tranches) active.push(t);
          pendingSell = null;
        }
      }
    }
    return decide(state);
  },
});

function decide(state: BarsState): Array<BuyInput | SellInput> {
  const bar = state.latest.get(SYMBOL);
  if (bar === undefined) return [];
  const close = Number(BigInt(bar.c)) / 100000; // price_scale 5
  closes.push(close);

  // ---- exits: flag tranches whose terms are met ----
  const slBps = (t: Tranche): number => (t.tier === 'ladder' ? LADDER_SL_BPS : PACE_SL_BPS);
  const holdBars = (t: Tranche): number => (t.tier === 'ladder' ? LADDER_HOLD_BARS : PACE_HOLD_BARS);
  for (const t of active) {
    if (t.qty === 0n) continue;
    const retBps = (close / t.entryPx - 1) * 10000;
    if (retBps >= t.tpBps || retBps <= -slBps(t) || state.seq - t.entrySeq >= holdBars(t)) {
      t.exitReady = true;
    }
  }

  const orders: Array<BuyInput | SellInput> = [];
  let spent = 0n;

  // ---- pooled sell of every exit-ready tranche ----
  const exiting = active.filter((t) => t.exitReady && t.qty > 0n);
  if (exiting.length > 0) {
    const sellQty = exiting.reduce((sum, t) => sum + t.qty, 0n);
    const positionQty = state.positions.get(SYMBOL)?.qty ?? 0n;
    const empties = sellQty >= positionQty;
    const value = state.value(SYMBOL, sellQty);
    if (empties || value >= MIN_NOTIONAL) {
      const sellId = state.clientId();
      orders.push({ side: 'sell', symbol: SYMBOL, qty: sellQty, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: sellId });
      for (const t of exiting) active.splice(active.indexOf(t), 1);
      pendingSell = { clientId: sellId, qty: sellQty, tranches: exiting };
    }
    // Otherwise the pool stays flagged and is retried on the next bar:
    // a sub-$100 sell would be rejected, and the flatten at the end of
    // the window sells everything anyway.
  }

  if (state.warmingUp) return orders;

  // ---- ladder entries ----
  const ladderOpen = active.filter((t) => t.tier === 'ladder').length
    + [...pendingBuys.values()].filter((t) => t.tier === 'ladder').length;
  if (
    closes.length > LADDER_DIP_BARS
    && ladderOpen < LADDER_MAX_OPEN
    && state.cash - spent >= LADDER_SIZE
  ) {
    const dip = dipBps(closes, LADDER_DIP_BARS);
    const ladderEntries = active.filter((t) => t.tier === 'ladder');
    const gapOk =
      ladderEntries.length === 0
      || close <= Math.max(...ladderEntries.map((t) => t.entryPx)) * (1 - LADDER_GAP_BPS / 10000);
    if (dip <= -LADDER_DIP_BPS && rsi(closes, 14) < LADDER_RSI_MAX && gapOk) {
      const buyId = state.clientId();
      const tranche: Tranche = {
        clientId: buyId,
        tier: 'ladder',
        entryPx: close,
        entrySeq: state.seq,
        tpBps: LADDER_TP_BPS,
        qty: 0n,
        notional: LADDER_SIZE,
        exitReady: false,
      };
      pendingBuys.set(buyId, tranche);
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: LADDER_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: buyId });
      spent += LADDER_SIZE;
    }
  }

  // ---- pace-keeper entries ----
  const paceOpen = active.filter((t) => t.tier === 'pace').length
    + [...pendingBuys.values()].filter((t) => t.tier === 'pace').length;
  if (
    closes.length > PACE_DIP_BARS
    && paceOpen < PACE_MAX_OPEN
    && paceBuys < PACE_MAX_BUYS
    && filledTrades < PACE_TRADE_TARGET
    && state.cash - spent >= PACE_SIZE
  ) {
    const dip = dipBps(closes, PACE_DIP_BARS);
    const paceEntries = active.filter((t) => t.tier === 'pace');
    const gapOk =
      paceEntries.length === 0
      || close <= Math.max(...paceEntries.map((t) => t.entryPx)) * (1 - PACE_GAP_BPS / 10000);
    if (dip <= -PACE_DIP_BPS && rsi(closes, 7) < PACE_RSI_MAX && gapOk) {
      const buyId = state.clientId();
      const tranche: Tranche = {
        clientId: buyId,
        tier: 'pace',
        entryPx: close,
        entrySeq: state.seq,
        tpBps: PACE_TP_BPS,
        qty: 0n,
        notional: PACE_SIZE,
        exitReady: false,
      };
      pendingBuys.set(buyId, tranche);
      orders.push({ side: 'buy', symbol: SYMBOL, notional_quote_units: PACE_SIZE, max_slippage_bps: MAX_SLIPPAGE_BPS, client_id: buyId });
      spent += PACE_SIZE;
      paceBuys += 1;
    }
  }

  return orders;
}
