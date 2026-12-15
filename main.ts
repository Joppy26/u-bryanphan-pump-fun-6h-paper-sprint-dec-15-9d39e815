// Pump.fun 6H Paper Sprint bot, for agent-fun/replay/v2 (pumpfun-replay).
//
// Strategy: dip-buy with live flow confirmation, fast banked exits.
// Most fresh pump.fun coins die; buying the opening spike pays the curve
// fees plus everyone else's exit. This bot instead watches coins that
// already proved real demand (several SOL of real reserve, dozens of
// trades, many distinct buyers) and only buys after price has pulled back
// 20-55% from its recent high while the last ~400 slots of tape still show
// net buying by a broad set of wallets. That is a coin being accumulated
// on a dip, not a coin being dumped into. It refuses coins the creator
// just sold, coins where one wallet dominates the buying, and coins whose
// price is already chasing upward in the last few slots.
//
// Exits bank gains quickly because dips on this venue reverse violently:
// take profit at +15%, a trailing stop once up 10% that exits on an 8%
// giveback from the best value, a hard stop at -10%, a maximum hold, a
// stale-tape exit, a liquidity-collapse exit, and a flow-reversal exit
// when recent tape turns mostly sells. One position per coin decision,
// at most the harness cap of open positions, sized near the per-order
// reserve cap so a winner actually moves net PnL. A pacing relaxer
// loosens entry filters only if the bot is behind the pace needed to
// clear the 20-coin round-trip guardrail inside a 6-hour window.
//
// Every decision is a pure function of the hello/batch lines the harness
// delivers: slot numbers and event data only. No clock, no randomness,
// no network, no files, no keys. Paper trading only. Two runs of the
// same replay produce byte-identical replies.

import { createInterface } from "node:readline";

const SOL = 1_000_000_000;

// Entry edge: a proven-demand coin on a dip with broad net buying is being accumulated, so we pay less while flow still confirms demand.
// --- entry parameters -------------------------------------------------------
const MIN_REAL_SOL = 6; // real SOL reserve a coin must already hold
const MAX_REAL_SOL = 78; // near graduation the dip math changes; skip
const MIN_TRADES = 20;
const MAX_AGE_SLOTS = 60_000;
const FLOW_WINDOW = 400; // slots of tape used for buy/sell flow
const MIN_BUY_SHARE = 0.55;
const MIN_NET_FLOW_SOL = 0.5;
const MIN_BUYERS = 6;
const MAX_SINGLE_BUYER_SHARE = 0.4;
const MOM_WINDOW = 250;
const MIN_MOMENTUM = -0.05; // dip entries may still be slightly falling
const DIP_WINDOW = 3_000; // lookback for the recent high
const DIP_MIN = 0.2; // buy only 20-55% below that high
const DIP_MAX = 0.55;
const CHASE_WINDOW = 25;
const MAX_CHASE = 0.3; // refuse if already up >30% in 25 slots
const CREATOR_SOLD_COOLDOWN = 1_000;
const MAX_ENTRIES_PER_COIN = 1; // re-entering a coin that already paid out rarely pays twice
const REENTRY_COOLDOWN = 2_500;
const MAX_BUY_SOL = 0.85;
const MIN_BUY_SOL = 0.012; // round trip must clear the 0.01 SOL guardrail
const BUY_SLIPPAGE_BPS = 2_500; // a rejected buy costs nothing; refuse bad fills

// --- exit parameters --------------------------------------------------------
const TAKE_PROFIT = 0.15;
const TRAIL_ARM = 0.1;
const TRAIL_DROP = 0.08;
const STOP_LOSS = -0.1;
const MAX_HOLD_SLOTS = 6_000;
const STALE_SLOTS = 1_500;
const LIQ_EXIT_SOL = 1.2;
const REVERSAL_TRADES = 15;
const REVERSAL_SELL_SHARE = 0.72;
const SELL_SLIPPAGE_BPS = 10_000; // never refuse an exit fill

// --- guardrail pacing -------------------------------------------------------
const WINDOW_SLOTS = 54_000; // about 6 hours of slots
const PACE_TARGET_COINS = 22; // guardrail is 20 distinct round trips

interface TapeTrade {
  slot: number;
  isBuy: boolean;
  sol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdSlot: number | null;
  creator: string;
  creatorSoldSlot: number;
  price: number; // lamports per token, float
  realSol: number;
  vt: number; // virtual token reserves (float, for valuation only)
  vq: number; // virtual quote reserves in lamports (float)
  trades: number;
  lastTradeSlot: number;
  complete: boolean;
  entries: number;
  lastExitSlot: number;
  hist: { slot: number; price: number }[];
  recent: TapeTrade[];
}

interface OpenTrade {
  enteredSlot: number;
  peakValue: number; // best sell value in SOL, net of fees
}

const coins = new Map<string, Coin>();
const openTrades = new Map<string, OpenTrade>();
const pending = new Map<string, { side: string; mint: string }>();
const soldCoins = new Set<string>();

let maxPositions = 5;
let maxOrdersPerBatch = 16;
let maxOrderBps = 100;
let txFeeSol = 0.000105;
let cashSol = 10;
let firstSlot: number | null = null;
let nextClientId = 1;
let positions = new Map<string, { tokens: string; costSol: number }>();

function num(v: unknown): number {
  const n = typeof v === "string" ? Number(v) : typeof v === "number" ? v : NaN;
  return Number.isFinite(n) ? n : 0;
}

function getCoin(mint: string, slot: number): Coin {
  let c = coins.get(mint);
  if (c === undefined) {
    c = {
      mint,
      createdSlot: null,
      creator: "",
      creatorSoldSlot: -1_000_000_000,
      price: 0,
      realSol: 0,
      vt: 0,
      vq: 0,
      trades: 0,
      lastTradeSlot: slot,
      complete: false,
      entries: 0,
      lastExitSlot: -1_000_000_000,
      hist: [],
      recent: [],
    };
    coins.set(mint, c);
  }
  return c;
}

/** Price at or before `slot`, or 0 when the history does not reach back. */
function priceBefore(c: Coin, slot: number): number {
  const h = c.hist;
  for (let i = h.length - 1; i >= 0; i--) {
    if (h[i].slot <= slot) return h[i].price;
  }
  return h.length > 0 ? h[0].price : 0;
}

/** Highest price seen since `slot`. */
function maxPriceSince(c: Coin, slot: number): number {
  let mx = 0;
  for (let i = c.hist.length - 1; i >= 0; i--) {
    if (c.hist[i].slot < slot) break;
    if (c.hist[i].price > mx) mx = c.hist[i].price;
  }
  return mx;
}

/**
 * Mark value of `tokens` at the curve price, in SOL. Exit thresholds are
 * set on this price ratio (the tuned form); the sell fee and price impact
 * are roughly constant across exits, so folding them in would only move
 * every threshold and trigger stops on noise.
 */
function markValueSol(c: Coin, tokens: number): number {
  if (tokens <= 0 || c.price <= 0) return 0;
  return (tokens * c.price) / SOL;
}

function pendingSide(mint: string, side: string): boolean {
  for (const p of pending.values()) {
    if (p.mint === mint && p.side === side) return true;
  }
  return false;
}

function committedCount(): number {
  const mints = new Set<string>(positions.keys());
  for (const p of pending.values()) if (p.side === "buy") mints.add(p.mint);
  return mints.size;
}

/** 0 normally; rises toward 1 when behind the 20-coin guardrail pace. */
function relax(slot: number): number {
  if (firstSlot === null) return 0;
  const elapsed = Math.min(slot - firstSlot, WINDOW_SLOTS);
  const expected = (elapsed / WINDOW_SLOTS) * PACE_TARGET_COINS;
  const behind = expected - soldCoins.size;
  if (behind <= 0) return 0;
  return Math.min(1, behind / 8);
}

interface Order {
  side: string;
  client_id: string;
  mint: string;
  quote_lamports?: string;
  token_amount?: string;
  max_slippage_bps: number;
}

function readHello(msg: any): void {
  const caps = msg?.caps ?? {};
  if (typeof caps.max_open_positions === "number") maxPositions = caps.max_open_positions;
  if (typeof caps.max_orders_per_batch === "number") maxOrdersPerBatch = caps.max_orders_per_batch;
  if (typeof caps.max_order_bps_of_real_reserve === "number") {
    maxOrderBps = caps.max_order_bps_of_real_reserve;
  }
  const fees = msg?.fees ?? {};
  txFeeSol = (num(fees.base_fee_lamports) + num(fees.priority_fee_lamports)) / SOL;
  if (txFeeSol <= 0) txFeeSol = 0.000105;
  cashSol = num(msg?.capital?.lamports) / SOL || 10;
}

function readBatch(msg: any): Order[] {
  const slot = typeof msg.slot === "number" ? msg.slot : 0;
  if (firstSlot === null) firstSlot = slot;
  const orders: Order[] = [];

  // Fills: clear pending, track sold coins, refund entry budget on a
  // buy that never filled so the coin can be tried again later.
  for (const f of Array.isArray(msg.fills) ? msg.fills : []) {
    if (typeof f?.client_id === "string") pending.delete(f.client_id);
    if (f?.side === "sell" && f?.status === "filled" && typeof f.mint === "string") {
      soldCoins.add(f.mint);
      openTrades.delete(f.mint);
      const c = coins.get(f.mint);
      if (c) c.lastExitSlot = slot;
    }
    if (f?.side === "buy" && f?.status !== "filled" && typeof f?.mint === "string") {
      const c = coins.get(f.mint);
      if (c && c.entries > 0) c.entries -= 1;
    }
    if (f?.side === "buy" && f?.status === "filled" && typeof f.mint === "string") {
      if (!openTrades.has(f.mint)) {
        openTrades.set(f.mint, { enteredSlot: slot, peakValue: 0 });
      }
    }
  }

  // Account snapshot.
  positions = new Map();
  const acct = msg.account ?? {};
  cashSol = num(acct.cash_lamports) / SOL;
  for (const p of Array.isArray(acct.positions) ? acct.positions : []) {
    if (typeof p?.mint === "string" && num(p.token_amount) > 0) {
      positions.set(p.mint, { tokens: String(p.token_amount), costSol: num(p.cost_lamports) / SOL });
    }
  }

  // Marks refresh reserves for held / pending coins.
  for (const m of Array.isArray(msg.marks) ? msg.marks : []) {
    if (typeof m?.mint !== "string") continue;
    const c = getCoin(m.mint, slot);
    c.vt = num(m.virtual_token_reserves);
    c.vq = num(m.virtual_quote_reserves);
    c.realSol = num(m.real_quote_reserves) / SOL;
    if (c.vt > 0) c.price = c.vq / c.vt;
  }

  // Events build the tape; remember which coins traded in this batch.
  const touched = new Set<string>();
  for (const e of Array.isArray(msg.events) ? msg.events : []) {
    if (typeof e?.mint !== "string") continue;
    const eSlot = typeof e.slot === "number" ? e.slot : slot;
    const c = getCoin(e.mint, eSlot);
    if (e.event === "CreateEvent") {
      c.createdSlot = eSlot;
      c.creator = typeof e.creator === "string" ? e.creator : "";
      c.vt = num(e.virtual_token_reserves);
      c.vq = num(e.virtual_quote_reserves);
      c.realSol = 0;
      c.price = c.vt > 0 ? c.vq / c.vt : 0;
      c.hist.push({ slot: eSlot, price: c.price });
    } else if (e.event === "TradeEvent") {
      c.vt = num(e.virtual_token_reserves);
      c.vq = num(e.virtual_quote_reserves);
      c.realSol = num(e.real_quote_reserves) / SOL;
      c.price = c.vt > 0 ? c.vq / c.vt : c.price;
      c.trades += 1;
      c.lastTradeSlot = eSlot;
      const sol = num(e.quote_amount ?? e.sol_amount) / SOL;
      const user = typeof e.user === "string" ? e.user : "";
      c.recent.push({ slot: eSlot, isBuy: e.is_buy === true, sol, user });
      if (c.recent.length > 600) c.recent.splice(0, c.recent.length - 600);
      c.hist.push({ slot: eSlot, price: c.price });
      if (c.hist.length > 1500) c.hist.splice(0, c.hist.length - 1500);
      if (e.is_buy !== true && c.creator !== "" && user === c.creator) {
        c.creatorSoldSlot = eSlot;
      }
      touched.add(e.mint);
    } else if (e.event === "CompleteEvent") {
      c.complete = true;
    }
  }

  // Prune dead coins so a long window stays bounded in memory.
  if (coins.size > 4000) {
    for (const [mint, c] of coins) {
      if (positions.has(mint) || pendingSide(mint, "buy")) continue;
      if (c.complete || slot - c.lastTradeSlot > 20_000) coins.delete(mint);
    }
  }

  // --- exits first, freeing position slots for entries ---------------------
  for (const [mint, pos] of positions) {
    if (orders.length >= maxOrdersPerBatch) break;
    if (pendingSide(mint, "sell")) continue;
    const c = coins.get(mint);
    if (c === undefined || c.complete || c.price <= 0) continue;
    let trade = openTrades.get(mint);
    if (trade === undefined) {
      trade = { enteredSlot: slot, peakValue: 0 };
      openTrades.set(mint, trade);
    }
    const value = markValueSol(c, num(pos.tokens));
    const cost = pos.costSol;
    if (value > trade.peakValue) trade.peakValue = value;
    if (cost <= 0) continue;
    const pnl = value / cost - 1;
    const peakPnl = trade.peakValue / cost - 1;
    let exit = false;
    if (pnl >= TAKE_PROFIT) exit = true;
    else if (peakPnl >= TRAIL_ARM && trade.peakValue > 0 && value / trade.peakValue - 1 <= -TRAIL_DROP) exit = true;
    else if (pnl <= STOP_LOSS) exit = true;
    else if (slot - trade.enteredSlot >= MAX_HOLD_SLOTS) exit = true;
    else if (slot - c.lastTradeSlot >= STALE_SLOTS && pnl < 0.05) exit = true;
    else if (c.realSol < LIQ_EXIT_SOL) exit = true;
    else if (slot - trade.enteredSlot > 100 && pnl > -0.06) {
      const tail = c.recent.slice(-REVERSAL_TRADES);
      if (tail.length >= 10) {
        let buy = 0;
        let sell = 0;
        for (const t of tail) {
          if (t.isBuy) buy += t.sol;
          else sell += t.sol;
        }
        if (buy + sell > 0 && sell / (buy + sell) >= REVERSAL_SELL_SHARE) exit = true;
      }
    }
    if (!exit) continue;
    const id = `o${nextClientId++}`;
    orders.push({
      side: "sell",
      client_id: id,
      mint,
      token_amount: pos.tokens,
      max_slippage_bps: SELL_SLIPPAGE_BPS,
    });
    pending.set(id, { side: "sell", mint });
  }

  // --- entries: score every qualifying dip, take the best ------------------
  let room = maxPositions - committedCount();
  if (room > 0 && orders.length < maxOrdersPerBatch) {
    const r = relax(slot);
    const minReal = MIN_REAL_SOL * (1 - 0.45 * r);
    const minBuyShare = MIN_BUY_SHARE - 0.1 * r;
    const minNet = MIN_NET_FLOW_SOL * (1 - 0.6 * r);
    const minBuyers = Math.max(4, MIN_BUYERS - Math.round(4 * r));
    let free = cashSol;
    for (const p of pending.values()) free -= txFeeSol;
    for (const o of orders) free -= txFeeSol;

    const signals: { score: number; mint: string; amountSol: number }[] = [];
    for (const mint of touched) {
      const c = coins.get(mint);
      if (c === undefined || c.complete || c.price <= 0) continue;
      if (positions.has(mint) || pendingSide(mint, "buy")) continue;
      if (c.entries >= MAX_ENTRIES_PER_COIN) continue;
      if (slot - c.lastExitSlot < REENTRY_COOLDOWN) continue;
      if (c.realSol < minReal || c.realSol > MAX_REAL_SOL) continue;
      if (c.trades < MIN_TRADES) continue;
      if (c.createdSlot !== null && slot - c.createdSlot > MAX_AGE_SLOTS) continue;
      if (slot - c.creatorSoldSlot < CREATOR_SOLD_COOLDOWN) continue;

      let buy = 0;
      let sell = 0;
      const buyers = new Map<string, number>();
      for (let i = c.recent.length - 1; i >= 0; i--) {
        const t = c.recent[i];
        if (t.slot < slot - FLOW_WINDOW) break;
        if (t.isBuy) {
          buy += t.sol;
          buyers.set(t.user, (buyers.get(t.user) ?? 0) + t.sol);
        } else {
          sell += t.sol;
        }
      }
      const flow = buy + sell;
      if (flow <= 0) continue;
      const share = buy / flow;
      if (share < minBuyShare) continue;
      if (buy - sell < minNet) continue;
      if (buyers.size < minBuyers) continue;
      let biggest = 0;
      for (const v of buyers.values()) if (v > biggest) biggest = v;
      if (buy > 0 && biggest / buy > MAX_SINGLE_BUYER_SHARE) continue;

      const past = priceBefore(c, slot - MOM_WINDOW);
      if (past <= 0) continue;
      const momentum = c.price / past - 1;
      if (momentum < MIN_MOMENTUM) continue;

      const high = maxPriceSince(c, slot - DIP_WINDOW);
      if (high <= 0) continue;
      const drawdown = c.price / high - 1;
      if (drawdown > -DIP_MIN || drawdown < -DIP_MAX) continue;

      const chaseBase = priceBefore(c, slot - CHASE_WINDOW);
      if (chaseBase > 0 && c.price / chaseBase - 1 > MAX_CHASE) continue;

      const capSol = (c.realSol * maxOrderBps) / 10_000;
      const amountSol = Math.min(capSol * 0.98, MAX_BUY_SOL);
      if (amountSol < MIN_BUY_SOL) continue;

      const score =
        momentum * 2 + (share - 0.5) * 2 + Math.min(buy - sell, 10) / 10 + Math.min(c.realSol, 40) / 80;
      signals.push({ score, mint, amountSol });
    }
    signals.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : a.mint > b.mint ? 1 : 0));

    for (const s of signals) {
      if (room <= 0 || orders.length >= maxOrdersPerBatch) break;
      if (free < s.amountSol + txFeeSol) continue;
      const lamports = Math.floor(s.amountSol * SOL);
      if (lamports <= 0) continue;
      const id = `o${nextClientId++}`;
      orders.push({
        side: "buy",
        client_id: id,
        mint: s.mint,
        quote_lamports: String(lamports),
        max_slippage_bps: BUY_SLIPPAGE_BPS,
      });
      pending.set(id, { side: "buy", mint: s.mint });
      const c = coins.get(s.mint);
      if (c) c.entries += 1;
      free -= s.amountSol + txFeeSol;
      room -= 1;
    }
  }

  return orders;
}

const rl = createInterface({ input: process.stdin, crlfDelay: Infinity });
for await (const line of rl) {
  const trimmed = line.trim();
  if (trimmed === "") continue;
  let msg: any;
  try {
    msg = JSON.parse(trimmed);
  } catch {
    continue; // malformed line: never crash, never guess a seq
  }
  try {
    if (msg?.type === "hello") {
      readHello(msg);
    } else if (msg?.type === "batch") {
      const seq = typeof msg.seq === "number" ? msg.seq : 0;
      let orders: Order[] = [];
      try {
        orders = readBatch(msg);
      } catch {
        orders = []; // a bad batch gets an empty reply, not a dead bot
      }
      process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
    }
    // done: nothing to answer; the harness flattens what is left.
  } catch {
    // Keep reading: one bad message must not kill the run.
  }
}
