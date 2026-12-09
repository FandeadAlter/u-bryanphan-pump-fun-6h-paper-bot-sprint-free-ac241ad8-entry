// Deterministic pump.fun paper-trading bot for agent-fun/replay/v2.
//
// Idea: bonding-curve coins that are still being bought by several different
// wallets, with net SOL flowing in and price pulling back a little from its
// recent high, tend to bounce; coins the creator has sold, or that
// one wallet is propping up alone, tend not to. So the bot:
//   * watches each coin's recent tape (last ~300 slots of recorded trades),
//   * enters small when flow, buyer breadth and price position all agree,
//   * adds only into strength (position already green, flow still positive),
//   * exits whole on a stop, a trailing stop once meaningfully green, a
//     large gain, creator selling, staleness, or a hard time limit.
// One entry per coin, which also spreads trades over many distinct coins.
// If the pace of distinct coins bought falls behind what a 6-hour window
// needs, the entry filters loosen a step rather than sitting in cash.
// Pure function of the batches received: no clock, no randomness, no I/O.

import { LAMPORTS_PER_SOL, runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);

// Entry filters (strict tier; loose tier used when behind pace).
const MIN_AGE_SLOTS = 750;
const MAX_AGE_SLOTS = 30_000;
const WINDOW_SLOTS = 300;
const MIN_REAL_SOL = 5;
const MAX_REAL_SOL = 80;
const STRICT = { net: 1.5, buys: 10, buyers: 6, buySellRatio: 2.5, minUp: 0.05, maxUp: 0.3 };
const LOOSE = { net: 0.7, buys: 6, buyers: 4, buySellRatio: 1.8, minUp: 0.02, maxUp: 0.45 };
const NEAR_HIGH_MIN = 0.88; // buy a pullback, not the exact high
const NEAR_HIGH_MAX = 0.97;
const MAX_BUYER_SHARE = 0.4;

// Sizing: first buy, then adds into strength up to a per-coin target.
// Every order is also capped by the harness at 1% of real SOL reserve.
const FIRST_BUY_SOL = 0.15;
const ADD_SOL = 0.1;
const TARGET_SOL = 0.35;
const MIN_BUY_SOL = 0.02;
const MAX_ADDS = 2;
const ADD_GAP_SLOTS = 75;

// Exits, measured on estimated liquidation value versus cost (fees included).
const STOP_RATIO = 0.92;
const TRAIL_ARM_RATIO = 1.1;
const TRAIL_KEEP = 0.92; // exit when value falls to 90% of its peak ratio
const TAKE_RATIO = 1.35;
const MAX_HOLD_SLOTS = 900;
const STALE_SLOTS = 500;

const BUY_SLIPPAGE_BPS = 1000;
const SELL_SLIPPAGE_BPS = 10_000;
const MAX_NEW_PER_BATCH = 2;
// Distinct coins to aim for across a 6-hour (~54k slot) window; the
// guardrail minimum is 20 round trips, so aim comfortably above it.
const TARGET_DISTINCT = 26;
const WINDOW_6H_SLOTS = 54_000;

interface Trade {
  slot: number;
  sol: number; // signed: + buy, - sell
  user: string;
  price: number;
}

interface Coin {
  creator: string;
  createdSlot: number;
  tape: Trade[];
  devSoldSlot: number; // -1 if the creator has not sold
  entered: boolean;
  entrySlot: number;
  peakRatio: number;
  adds: number;
  lastAddSlot: number;
  lastTradeSlot: number;
}

const coins = new Map<string, Coin>();
const boughtDistinct = new Set<string>();
let firstSlot = -1;

function coinFor(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      creator: '',
      createdSlot: slot,
      tape: [],
      devSoldSlot: -1,
      entered: false,
      entrySlot: -1,
      peakRatio: 0,
      adds: 0,
      lastAddSlot: -1,
      lastTradeSlot: slot,
    };
    coins.set(mint, c);
  }
  return c;
}

interface Flow {
  net: number;
  buySol: number;
  sellSol: number;
  buys: number;
  buyers: number;
  maxBuyerShare: number;
  priceUp: number;
  nearHigh: number;
}

// Summarise a coin's tape over the last `window` slots ending at `slot`.
function flow(c: Coin, slot: number, window: number): Flow | null {
  const from = slot - window;
  let net = 0;
  let buySol = 0;
  let sellSol = 0;
  let buys = 0;
  let firstPrice = 0;
  let lastPrice = 0;
  let high = 0;
  const perBuyer = new Map<string, number>();
  for (const t of c.tape) {
    if (t.slot < from) continue;
    if (firstPrice === 0) firstPrice = t.price;
    lastPrice = t.price;
    if (t.price > high) high = t.price;
    net += t.sol;
    if (t.sol > 0) {
      buySol += t.sol;
      buys += 1;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += -t.sol;
    }
  }
  if (firstPrice === 0 || lastPrice === 0 || high === 0) return null;
  let biggest = 0;
  for (const v of perBuyer.values()) if (v > biggest) biggest = v;
  return {
    net,
    buySol,
    sellSol,
    buys,
    buyers: perBuyer.size,
    maxBuyerShare: buySol > 0 ? biggest / buySol : 1,
    priceUp: lastPrice / firstPrice - 1,
    nearHigh: lastPrice / high,
  };
}

// Estimated SOL received for selling `tokens` into the curve now, after the
// ~1.25% protocol+creator fee. Constant-product: proceeds are the quote
// reserve released as token reserves grow by the amount sold.
function liquidationSol(
  virtualQuote: bigint,
  virtualToken: bigint,
  tokens: bigint,
): number {
  const vq = Number(virtualQuote) / SOL;
  const vt = Number(virtualToken);
  const t = Number(tokens);
  if (vq <= 0 || vt <= 0 || t <= 0) return 0;
  return vq * (t / (vt + t)) * 0.9875;
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    // Fold this batch's events into the per-coin tapes.
    const tradedNow: string[] = [];
    const seenNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const c = coinFor(e.mint, e.slot);
        c.creator = e.creator;
        c.createdSlot = e.slot;
      } else if (e.event === 'TradeEvent') {
        const c = coinFor(e.mint, e.slot);
        if (c.creator === '') c.creator = e.creator;
        const solAmt = Number(BigInt(e.sol_amount)) / SOL;
        const vq = Number(BigInt(e.virtual_quote_reserves));
        const vt = Number(BigInt(e.virtual_token_reserves));
        c.tape.push({
          slot: e.slot,
          sol: e.is_buy ? solAmt : -solAmt,
          user: e.user,
          price: vt > 0 ? vq / vt : 0,
        });
        while (c.tape.length > 0 && c.tape[0].slot < slot - 3000) c.tape.shift();
        c.lastTradeSlot = e.slot;
        if (!e.is_buy && e.user === c.creator && c.creator !== '') c.devSoldSlot = e.slot;
        if (!seenNow.has(e.mint)) {
          seenNow.add(e.mint);
          tradedNow.push(e.mint);
        }
      }
    }
    for (const f of batch.fills) {
      if (f.side === 'buy' && f.status === 'filled') boughtDistinct.add(f.mint);
    }

    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // 1) Exits first: freeing a slot matters more than any new entry.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (curve === undefined || curve.complete || c === undefined) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const valueSol =
        liquidationSol(curve.virtual_quote_reserves, curve.virtual_token_reserves, pos.token_amount) - txSol;
      const ratio = valueSol / costSol;
      if (ratio > c.peakRatio) c.peakRatio = ratio;
      const heldSlots = c.entrySlot >= 0 ? slot - c.entrySlot : 0;
      const devSoldWhileHeld = c.devSoldSlot > c.entrySlot && c.entrySlot >= 0;
      const stale = slot - c.lastTradeSlot > STALE_SLOTS && ratio < 1.02;
      const exit =
        ratio <= STOP_RATIO ||
        ratio >= TAKE_RATIO ||
        (c.peakRatio >= TRAIL_ARM_RATIO && ratio <= c.peakRatio * TRAIL_KEEP) ||
        heldSlots > MAX_HOLD_SLOTS ||
        devSoldWhileHeld ||
        stale;
      if (exit) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: pos.token_amount,
          max_slippage_bps: SELL_SLIPPAGE_BPS,
        });
        pendingMints.add(mint);
      }
    }

    // 2) Adds into strength for positions already green with flow intact.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const curve = state.curves.get(mint);
      const c = coins.get(mint);
      if (curve === undefined || curve.complete || c === undefined) continue;
      if (c.adds >= MAX_ADDS || slot - c.lastAddSlot < ADD_GAP_SLOTS) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol >= TARGET_SOL) continue;
      const valueSol = liquidationSol(
        curve.virtual_quote_reserves,
        curve.virtual_token_reserves,
        pos.token_amount,
      );
      const ratio = costSol > 0 ? valueSol / costSol : 0;
      if (ratio < 1.02 || ratio > 1.45) continue;
      const f = flow(c, slot, 200);
      if (f === null || f.net < 0.25 || f.nearHigh < 0.97) continue;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(capSol, ADD_SOL, TARGET_SOL - costSol);
      if (amount < MIN_BUY_SOL || freeSol < amount + txSol) continue;
      orders.push({
        side: 'buy',
        mint,
        quote_lamports: BigInt(Math.floor(amount * SOL)),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      c.adds += 1;
      c.lastAddSlot = slot;
      freeSol -= amount + txSol;
      pendingMints.add(mint);
    }

    // 3) New entries, best score first.
    const elapsed = slot - firstSlot;
    const expectedByNow = (TARGET_DISTINCT * Math.min(elapsed, WINDOW_6H_SLOTS)) / WINDOW_6H_SLOTS;
    const behindPace = boughtDistinct.size + state.positions.size < expectedByNow - 2;
    const tier = behindPace ? LOOSE : STRICT;
    const minReal = behindPace ? 2 : MIN_REAL_SOL;
    let slotsFree = state.hello.caps.max_open_positions - state.committedPositionCount();
    // Positions being sold above still count until the fill lands, so this
    // stays conservative; the next batch can reuse the freed slot.
    if (slotsFree > 0 && orders.length < maxOrders) {
      const scored: { mint: string; score: number; amount: number }[] = [];
      for (const mint of tradedNow) {
        if (pendingMints.has(mint) || state.positions.has(mint)) continue;
        const c = coins.get(mint);
        const curve = state.curves.get(mint);
        if (c === undefined || curve === undefined || curve.complete) continue;
        if (c.entered || c.devSoldSlot >= 0) continue;
        const age = slot - c.createdSlot;
        if (age < MIN_AGE_SLOTS || age > MAX_AGE_SLOTS) continue;
        const realSol = Number(curve.real_quote_reserves) / SOL;
        if (realSol < minReal || realSol > MAX_REAL_SOL) continue;
        const f = flow(c, slot, WINDOW_SLOTS);
        if (f === null) continue;
        if (f.net < tier.net || f.buys < tier.buys || f.buyers < tier.buyers) continue;
        if (f.buySol < tier.buySellRatio * f.sellSol + 0.2) continue;
        if (f.priceUp < tier.minUp || f.priceUp > tier.maxUp) continue;
        if (f.nearHigh < NEAR_HIGH_MIN || f.nearHigh > NEAR_HIGH_MAX || f.maxBuyerShare > MAX_BUYER_SHARE) continue;
        const capSol = Number(state.maxBuyLamports(mint)) / SOL;
        const amount = Math.min(capSol, FIRST_BUY_SOL);
        if (amount < MIN_BUY_SOL) continue;
        const score = f.net / realSol + f.priceUp * 0.5 + f.buyers * 0.01;
        scored.push({ mint, score, amount });
      }
      scored.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let added = 0;
      for (const s of scored) {
        if (added >= MAX_NEW_PER_BATCH || slotsFree <= 0 || orders.length >= maxOrders) break;
        if (freeSol < s.amount + txSol) continue;
        const c = coins.get(s.mint);
        if (c === undefined) continue;
        orders.push({
          side: 'buy',
          mint: s.mint,
          quote_lamports: BigInt(Math.floor(s.amount * SOL)),
          max_slippage_bps: BUY_SLIPPAGE_BPS,
        });
        c.entered = true;
        c.entrySlot = slot;
        c.peakRatio = 0;
        c.adds = 0;
        c.lastAddSlot = slot;
        freeSol -= s.amount + txSol;
        slotsFree -= 1;
        added += 1;
      }
    }

    return orders;
  },
});
