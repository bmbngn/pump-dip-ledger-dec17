// DIP LEDGER — established-coin dip-bounce with a guardrail sleeve, for
// the pumpfun-replay paper sprint (10 SOL, max 5 open positions, buys
// capped at 1% of a curve's real SOL reserve, 2-slot latency, ~1.25%
// curve fee per side plus tx fees; guardrail: round trips of at least
// 0.01 SOL on at least 20 coins, max drawdown 50%).
//
// What the dev window says, and what this bot therefore does NOT do:
// momentum, SOL inflow and buy-imbalance chasing all predict negative
// forward returns on pump.fun curves (the crowd's buy is the top), and
// a raw dip trigger is barely better. The least-bad profile is an
// established coin (observed for thousands of slots, real reserve
// behind it, broad holder base, creator not dumping) that has already
// fallen well off its peak AND whose recent flow has turned back to
// net buying — demand returning after the washout, not the washout
// itself. Exits are asymmetric: a hard stop, a trailing stop once a
// bounce is real, and a time stop, because the median trade is a small
// loss and the money is in the right tail.
//
// Two hard rules from earlier sprints:
//   - Never re-enter a mint. A second bite at the same coin was the
//     single most expensive mistake in past windows; every mint gets
//     exactly one attempt, win or lose, filled or failed.
//   - The guardrail sleeve is mandatory, not optional. Selective main
//     trades alone do not reach 20 counted coins inside a 6-hour
//     window, so a small sleeve rotates minimum-size round trips
//     through liquid established coins until the count is safely met,
//     then stops. Sleeve size is kept near the 0.01 SOL counting
//     threshold so its fee drag stays in the third decimal.
//
// Deterministic: no clock, no environment, no randomness.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// ---- main (dip-bounce) parameters ----
const MAIN_MIN_AGE_SLOTS = 4000;      // observed history before trusting a dip
const MAIN_MIN_TRADES = 60;
const MAIN_MIN_REAL_SOL = 8;          // real SOL reserve behind the curve
const MAIN_DIP_MIN = 0.25;            // fall from observed peak
const MAIN_DIP_MAX = 0.80;
const MAIN_MIN_BUY_SHARE = 0.52;      // buy share of volume, last 1000 slots
const MAIN_MAX_TOP_SHARE = 0.45;      // largest holder's share of net-held
const MAIN_MIN_VOL_1000 = 0.5;        // SOL traded in last 1000 slots
const MAIN_MAX_STAKE_SOL = 0.60;
const MAIN_MIN_STAKE_SOL = 0.05;
const MAIN_STOP = -0.12;
const MAIN_TRAIL_ARM = 0.15;          // trailing stop arms at +15%
const MAIN_TRAIL_GAP = 0.10;          // ...and exits 10pp below the peak
const MAIN_TAKE_PROFIT = 0.60;
const MAIN_MAX_HOLD_SLOTS = 9000;

// ---- sleeve (guardrail) parameters ----
const SLEEVE_STAKE_SOL = 0.012;       // just over the 0.01 counting line
const SLEEVE_MIN_AGE_SLOTS = 2000;
const SLEEVE_MIN_REAL_SOL = 5;
const SLEEVE_MIN_TRADES = 40;
const SLEEVE_MAX_DIP = 0.60;
const SLEEVE_MIN_BUY_SHARE = 0.35;
const SLEEVE_PACE_SLOTS = 2200;       // one sleeve buy per pace interval
const SLEEVE_MAX_CONCURRENT = 2;
const SLEEVE_TAKE_PROFIT = 0.07;
const SLEEVE_STOP = -0.07;
const SLEEVE_MAX_HOLD_SLOTS = 1500;
const COUNT_TARGET = 23;              // 20 needed + buffer for failed txs

const BUY_SLIPPAGE_BPS = 1500;
const SELL_SLIPPAGE_BPS = 5000;

interface MintTrack {
  firstSlot: number;
  peakPrice: number;
  price: number;
  realSol: number;
  trades: number;
  creator: string;
  complete: boolean;
  /** user -> net tokens held (buys minus sells), for top-holder share. */
  net: Map<string, number>;
  /** Recent flow queue: [slot, buySol, sellSol, creatorTokenFlow]. */
  flow: [number, number, number, number][];
  flowHead: number;
}

interface OpenTrade {
  kind: 'main' | 'sleeve';
  buySol: number;
  entryPrice: number | null;  // set when the buy fill arrives
  entrySlot: number;
  peakReturn: number;
  sellSent: boolean;
}

const tracks = new Map<string, MintTrack>();
const attempted = new Set<string>();   // one attempt per mint, ever
const open = new Map<string, OpenTrade>();
let startSlot = -1;
let nextSleeveSlot = -1;
let countedRoundTrips = 0;

function track(mint: string, slot: number): MintTrack {
  let t = tracks.get(mint);
  if (!t) {
    t = { firstSlot: slot, peakPrice: 0, price: 0, realSol: 0, trades: 0,
      creator: '', complete: false, net: new Map(), flow: [], flowHead: 0 };
    tracks.set(mint, t);
  }
  return t;
}

function pruneFlow(t: MintTrack, slot: number): void {
  while (t.flowHead < t.flow.length && t.flow[t.flowHead][0] < slot - 1000) {
    t.flowHead += 1;
  }
  if (t.flowHead > 512) { t.flow.splice(0, t.flowHead); t.flowHead = 0; }
}

function flowStats(t: MintTrack): { buyShare: number; vol: number; creatorFlow: number } {
  let buy = 0; let sell = 0; let creatorFlow = 0;
  for (let i = t.flowHead; i < t.flow.length; i++) {
    buy += t.flow[i][1]; sell += t.flow[i][2]; creatorFlow += t.flow[i][3];
  }
  const vol = buy + sell;
  return { buyShare: vol > 0 ? buy / vol : 0, vol, creatorFlow };
}

function topShare(t: MintTrack): { share: number; held: number } {
  let held = 0; let top = 0;
  for (const v of t.net.values()) {
    if (v > 0) { held += v; if (v > top) top = v; }
  }
  return { share: held > 0 ? top / held : 1, held };
}

function dipOf(t: MintTrack): number {
  return t.peakPrice > 0 ? 1 - t.price / t.peakPrice : 0;
}

interface BatchLike {
  slot: number;
  events: readonly {
    event: string; mint: string; slot: number;
    is_buy?: boolean; user?: string; creator?: string;
    quote_amount?: string; token_amount?: string;
    virtual_quote_reserves?: string; virtual_token_reserves?: string;
    real_quote_reserves?: string;
  }[];
  fills: readonly {
    client_id: string; mint: string; side: string; status: string;
    slot: number; quote_lamports: string; token_amount: string;
  }[];
}

interface StateLike {
  slot: number;
  hello: { caps: { max_open_positions: number; max_orders_per_batch: number } };
  positions: Map<string, { token_amount: bigint; cost_lamports: bigint }>;
  curves: Map<string, { complete: boolean }>;
  txFeeLamports: () => bigint;
  maxBuyLamports: (mint: string) => bigint;
  committedPositionCount: () => number;
  freeCashLamports: () => bigint;
}

function ingest(batch: BatchLike): void {
  for (const f of batch.fills) {
    const o = open.get(f.mint);
    if (f.side === 'buy') {
      if (f.status === 'filled' && o) {
        const quote = Number(BigInt(f.quote_lamports)) / SOL;
        const tokens = Number(BigInt(f.token_amount));
        o.buySol = quote;
        o.entryPrice = tokens > 0 ? quote / tokens : null;
        o.entrySlot = f.slot;
      } else if (o) {
        open.delete(f.mint);  // rejected/failed: mint stays attempted
      }
    } else if (f.status === 'filled' && o) {
      if (o.buySol >= 0.01) countedRoundTrips += 1;
      open.delete(f.mint);
    } else if (o) {
      o.sellSent = false;  // sell failed/rejected: may retry the exit
    }
  }
  for (const e of batch.events) {
    const t = track(e.mint, e.slot);
    if (e.event === 'CreateEvent') {
      if (e.creator) t.creator = e.creator;
      continue;
    }
    if (e.event === 'CompleteEvent') { t.complete = true; continue; }
    if (e.event !== 'TradeEvent') continue;
    const vq = Number(BigInt(e.virtual_quote_reserves ?? '0'));
    const vt = Number(BigInt(e.virtual_token_reserves ?? '1'));
    t.price = vt > 0 ? vq / vt / SOL : t.price;  // SOL per token (scaled)
    if (t.price > t.peakPrice) t.peakPrice = t.price;
    t.realSol = Number(BigInt(e.real_quote_reserves ?? '0')) / SOL;
    t.trades += 1;
    if (e.creator && !t.creator) t.creator = e.creator;
    const amtSol = Number(BigInt(e.quote_amount ?? '0')) / SOL;
    const tok = Number(BigInt(e.token_amount ?? '0'));
    const user = e.user ?? '';
    t.net.set(user, (t.net.get(user) ?? 0) + (e.is_buy ? tok : -tok));
    const creatorFlow = user === t.creator ? (e.is_buy ? tok : -tok) : 0;
    t.flow.push([e.slot, e.is_buy ? amtSol : 0, e.is_buy ? 0 : amtSol, creatorFlow]);
    pruneFlow(t, e.slot);
  }
}

/** Exit orders for held positions whose stop/trail/time rule fired. */
function exitOrders(state: StateLike): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const [mint, o] of open) {
    if (o.entryPrice === null || o.sellSent) continue;
    const held = state.positions.get(mint);
    if (!held || held.token_amount === 0n) continue;
    const t = tracks.get(mint);
    if (!t || t.complete || t.price <= 0) continue;
    const ret = t.price / o.entryPrice - 1;
    if (ret > o.peakReturn) o.peakReturn = ret;
    const heldSlots = state.slot - o.entrySlot;
    let exit = false;
    if (o.kind === 'main') {
      exit = ret <= MAIN_STOP
        || ret >= MAIN_TAKE_PROFIT
        || (o.peakReturn >= MAIN_TRAIL_ARM && ret <= o.peakReturn - MAIN_TRAIL_GAP)
        || heldSlots >= MAIN_MAX_HOLD_SLOTS;
    } else {
      exit = ret <= SLEEVE_STOP
        || ret >= SLEEVE_TAKE_PROFIT
        || heldSlots >= SLEEVE_MAX_HOLD_SLOTS;
    }
    if (exit && orders.length < state.hello.caps.max_orders_per_batch) {
      o.sellSent = true;
      orders.push({ side: 'sell', mint, token_amount: held.token_amount,
        max_slippage_bps: SELL_SLIPPAGE_BPS });
    }
  }
  return orders;
}

function mainQualifies(mint: string, t: MintTrack, slot: number): boolean {
  if (t.complete || attempted.has(mint)) return false;
  if (slot - t.firstSlot < MAIN_MIN_AGE_SLOTS) return false;
  if (t.trades < MAIN_MIN_TRADES || t.realSol < MAIN_MIN_REAL_SOL) return false;
  const dip = dipOf(t);
  if (dip < MAIN_DIP_MIN || dip > MAIN_DIP_MAX) return false;
  const flow = flowStats(t);
  if (flow.buyShare < MAIN_MIN_BUY_SHARE || flow.vol < MAIN_MIN_VOL_1000) return false;
  const top = topShare(t);
  if (top.share > MAIN_MAX_TOP_SHARE) return false;
  // Creator dumping into the dip kills the bounce thesis.
  if (flow.creatorFlow < -0.01 * top.held) return false;
  return true;
}

function sleeveQualifies(mint: string, t: MintTrack, slot: number, relaxed: boolean): boolean {
  if (t.complete || attempted.has(mint)) return false;
  if (slot - t.firstSlot < SLEEVE_MIN_AGE_SLOTS) return false;
  if (t.trades < SLEEVE_MIN_TRADES || t.realSol < SLEEVE_MIN_REAL_SOL) return false;
  if (dipOf(t) > SLEEVE_MAX_DIP) return false;
  if (flowStats(t).buyShare < (relaxed ? 0.25 : SLEEVE_MIN_BUY_SHARE)) return false;
  if (topShare(t).share > 0.55) return false;
  return true;
}

await runBot({
  onBatch(state, batch) {
    const st = state as unknown as StateLike;
    const bt = batch as unknown as BatchLike;
    if (startSlot < 0) {
      startSlot = bt.slot;
      nextSleeveSlot = bt.slot + 1000;
    }
    ingest(bt);
    const orders = exitOrders(st);
    const cap = st.hello.caps;
    const tx = st.txFeeLamports();
    let free = st.freeCashLamports();
    // Orders already decided this reply also commit position slots.
    let committed = st.committedPositionCount();

    const sleeveOpen = [...open.values()].filter((o) => o.kind === 'sleeve').length;
    const mainOpen = [...open.values()].filter((o) => o.kind === 'main').length;
    const inFlightCountable = [...open.values()].filter((o) => o.buySol >= 0.01).length;
    const sleeveDone = countedRoundTrips + inFlightCountable >= COUNT_TARGET;
    // Reserve sleeve room until the guardrail count is safe.
    const mainLimit = sleeveDone ? cap.max_open_positions
      : cap.max_open_positions - SLEEVE_MAX_CONCURRENT;

    const tryBuy = (mint: string, kind: 'main' | 'sleeve', stakeSol: number): boolean => {
      if (orders.length >= cap.max_orders_per_batch) return false;
      if (committed >= cap.max_open_positions) return false;
      const capLamports = st.maxBuyLamports(mint);
      let amount = BigInt(Math.floor(stakeSol * SOL));
      if (amount > capLamports) amount = capLamports;
      if (amount < BigInt(Math.floor(0.011 * SOL))) return false;
      if (free < amount + tx) return false;
      attempted.add(mint);
      open.set(mint, { kind, buySol: Number(amount) / SOL, entryPrice: null,
        entrySlot: bt.slot, peakReturn: 0, sellSent: false });
      orders.push({ side: 'buy', mint, quote_lamports: amount,
        max_slippage_bps: BUY_SLIPPAGE_BPS });
      free -= amount + tx;
      committed += 1;
      return true;
    };

    // Main entries: evaluate mints that traded in this batch (a dip is
    // only actionable when the curve is actually trading).
    if (mainOpen < mainLimit) {
      const seen = new Set<string>();
      for (const e of bt.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        if (mainOpen + orders.filter((o) => o.side === 'buy').length >= mainLimit
            && !sleeveDone) break;
        const t = tracks.get(e.mint);
        if (!t || !mainQualifies(e.mint, t, bt.slot)) continue;
        const capSol = Number(st.maxBuyLamports(e.mint)) / SOL;
        const stake = Math.min(MAIN_MAX_STAKE_SOL, capSol);
        if (stake < MAIN_MIN_STAKE_SOL) continue;
        if (tryBuy(e.mint, 'main', stake)) {
          if (committed >= cap.max_open_positions) break;
        }
      }
    }

    // Sleeve entries: paced, minimum-size, only until the count is safe.
    // If the window is ageing and the count is behind, pace faster and
    // relax the flow filter rather than miss the guardrail.
    const elapsed = bt.slot - startSlot;
    const behind = elapsed > 60_000 && countedRoundTrips < 20;
    if (!sleeveDone && bt.slot >= nextSleeveSlot
        && sleeveOpen < SLEEVE_MAX_CONCURRENT
        && committed < cap.max_open_positions) {
      const seen = new Set<string>();
      for (const e of bt.events) {
        if (e.event !== 'TradeEvent' || seen.has(e.mint)) continue;
        seen.add(e.mint);
        const t = tracks.get(e.mint);
        if (!t || !sleeveQualifies(e.mint, t, bt.slot, behind)) continue;
        if (tryBuy(e.mint, 'sleeve', SLEEVE_STAKE_SOL)) {
          nextSleeveSlot = bt.slot + (behind ? 800 : SLEEVE_PACE_SLOTS);
          break;
        }
      }
    }
    return orders;
  },
});
