// Pump.fun 6H Paper Sprint — launch-momentum strategy (agent-fun/replay/v2).
//
// Observation (from the kit's dev window): a fresh coin's price jumps in its
// creation slot and then usually slides back toward its create price, so
// chasing the jump itself loses. But coins whose creation-slot jump lands in
// a mid band keep climbing often enough to outrun the curve fees. This bot
// buys only those, in the creation slot's own batch, and then rides them
// with a trailing exit: it banks the gain when the price has climbed a
// fixed take-profit, bails when it has fallen a fixed fraction below the
// best price seen since entry, cuts a hard floor loss, or the holding gets
// too old.
//
// A second, smaller engine keeps the entry honest against the guardrails:
// the replay demands round trips of at least 0.01 SOL on 20 distinct coins,
// and the momentum setups are rare in any 6-hour stretch. So the bot also
// takes small probes on other fresh coins and flips them on the next batch.
// Quiet starters (tiny creation-slot jump) are always probed; any other
// fresh coin is probed only while the bot is behind the pace it needs to
// bank 20 distinct round trips inside the window, and those catch-up probes
// carry a tight slippage cap so a price that ran away during the 2-slot
// latency rejects the order for free.
//
// Everything is a pure function of the batches fed in: no clock, no
// randomness, no environment, no network. The same replay therefore yields
// the same orders byte for byte.

import type { Batch, BotState, OrderInput, Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000n;
const BPS_DENOM = 10_000n;

/** Tunable knobs, so the offline simulator can sweep them. */
export interface Params {
  /** Momentum entry: creation-slot jump, lower and upper bound (bps). */
  jumpLoBps: number;
  jumpHiBps: number;
  /** SOL bought per momentum entry, in lamports. */
  momentumLamports: bigint;
  /** Rug screen: creator's own buy must not exceed this (lamports). */
  creatorBuyMaxLamports: bigint;
  /** Rug screen: at most this many non-creator wallets bought in. */
  maxOtherBuyers: number;
  /** Rug screen: real SOL reserves must sit inside this band (lamports). */
  reserveLoLamports: bigint;
  reserveHiLamports: bigint;
  /** Momentum exit: take-profit, trailing fall from peak, hard stop (bps). */
  takeProfitBps: number;
  trailBps: number;
  hardStopBps: number;
  /** Momentum exit: give up after this many slots. */
  maxHoldSlots: number;
  /** Probe size (lamports) and the quiet-starter jump band (bps). */
  probeLamports: bigint;
  quietLoBps: number;
  quietHiBps: number;
  /** Catch-up probes: skip coins already down more than this at creation (bps). */
  catchUpFloorBps: number;
  /** Slippage caps (bps): momentum buys, quiet probes, catch-up probes, sells. */
  momentumSlippageBps: number;
  quietSlippageBps: number;
  catchUpSlippageBps: number;
  sellSlippageBps: number;
  /** Probe concurrency: how many probe positions may be open at once. */
  probeCap: number;
  probeCapBehind: number;
  /** Guardrail pace: bank this many distinct round trips over the window. */
  paceBankTrips: number;
  paceWindowSlots: number;
}

export const DEFAULT_PARAMS: Params = {
  jumpLoBps: 3500,
  jumpHiBps: 4500,
  momentumLamports: SOL / 10n, // 0.10 SOL
  creatorBuyMaxLamports: (SOL * 5n) / 2n, // 2.5 SOL
  maxOtherBuyers: 3,
  reserveLoLamports: SOL,
  reserveHiLamports: SOL * 30n,
  takeProfitBps: 3000,
  trailBps: 1500,
  hardStopBps: 800,
  maxHoldSlots: 10,
  probeLamports: (SOL * 4n) / 100n, // 0.04 SOL
  quietLoBps: 0,
  quietHiBps: 800,
  catchUpFloorBps: -1000,
  momentumSlippageBps: 1000,
  quietSlippageBps: 500,
  catchUpSlippageBps: 250,
  sellSlippageBps: 1000,
  probeCap: 3,
  probeCapBehind: 4,
  paceBankTrips: 24,
  paceWindowSlots: 54000,
};

const ROUND_TRIP_MIN = 10_000_000n; // 0.01 SOL, the guardrail's bar

/** A price as an exact rational (quote reserves / token reserves). */
interface Quote {
  q: bigint;
  t: bigint;
}

/** quoteA / quoteB compared without division: returns sign of a - b. */
function cmpQuote(a: Quote, b: Quote): number {
  const left = a.q * b.t;
  const right = b.q * a.t;
  return left < right ? -1 : left > right ? 1 : 0;
}

/** True when price `now` is at least `bps` above `base`. */
function atLeastBpsAbove(now: Quote, base: Quote, bps: number): boolean {
  return now.q * base.t * BPS_DENOM >= base.q * now.t * BigInt(10_000 + bps);
}

/** True when price `now` is at least `bps` below `base`. */
function atLeastBpsBelow(now: Quote, base: Quote, bps: number): boolean {
  return now.q * base.t * BPS_DENOM <= base.q * now.t * BigInt(10_000 - bps);
}

type Engine = 'momentum' | 'probe';

interface Open {
  engine: Engine;
  openedSlot: number;
  entry: Quote;
  peak: Quote;
  tokens: bigint;
  quotePaid: bigint;
}

export interface Strategy {
  onBatch(state: BotState, batch: Batch): OrderInput[];
}

export function createStrategy(params: Params = DEFAULT_PARAMS): Strategy {
  const p = params;
  let windowStart: number | null = null;
  const open = new Map<Pubkey, Open>();
  const sent = new Map<string, { mint: Pubkey; engine: Engine }>();
  const banked = new Set<Pubkey>();

  /** True while the bot still owes round trips to hit its pace bank. */
  function behindPace(slot: number, inFlight: number): boolean {
    if (windowStart === null) return false;
    const done = BigInt(banked.size + inFlight);
    if (done >= BigInt(p.paceBankTrips)) return false;
    const elapsed = BigInt(Math.max(0, slot - windowStart));
    const window = BigInt(p.paceWindowSlots);
    // Past 75% of the window, any shortfall counts as behind.
    if (elapsed * 4n >= window * 3n) return true;
    // Before that, behind means progress under 85% of the linear schedule.
    return done * window * 20n < BigInt(p.paceBankTrips) * elapsed * 17n;
  }

  function onBatch(state: BotState, batch: Batch): OrderInput[] {
    if (windowStart === null) windowStart = batch.slot;
    const orders: OrderInput[] = [];

    // ---- settle fills: open tracking for filled buys ----
    for (const fill of batch.fills) {
      const was = sent.get(fill.client_id);
      if (was === undefined) continue;
      sent.delete(fill.client_id);
      if (fill.status !== 'filled' || fill.side !== 'buy') continue;
      const paid = BigInt(fill.quote_lamports);
      const got = BigInt(fill.token_amount);
      if (got <= 0n) continue;
      // Cost basis per token is what the fill actually paid (paid lamports
      // per token received) — NOT the curve price when the fill lands, which
      // already includes this buy's own upward impact on the curve.
      const cost: Quote = { q: paid, t: got };
      const prev = open.get(was.mint);
      if (prev === undefined) {
        open.set(was.mint, {
          engine: was.engine,
          openedSlot: fill.slot,
          entry: cost,
          peak: cost,
          tokens: got,
          quotePaid: paid,
        });
      } else {
        prev.tokens += got;
        prev.quotePaid += paid;
        // Blend the cost basis across fills on the same mint.
        prev.entry = { q: prev.quotePaid, t: prev.tokens };
        if (cmpQuote(cost, prev.peak) > 0) prev.peak = cost;
        if (was.engine === 'momentum') prev.engine = 'momentum';
      }
    }

    // ---- reconcile: a tracked mint no longer held finished its trip ----
    for (const [mint, pos] of [...open]) {
      if (state.positions.has(mint)) continue;
      if (pos.quotePaid >= ROUND_TRIP_MIN) banked.add(mint);
      open.delete(mint);
    }

    // ---- refresh peaks from this batch's marks ----
    for (const [mint, pos] of open) {
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      const now: Quote = { q: curve.virtual_quote_reserves, t: curve.virtual_token_reserves };
      if (now.t > 0n && cmpQuote(now, pos.peak) > 0) pos.peak = now;
    }

    // ---- what is already committed, for the caps ----
    const selling = new Set<Pubkey>();
    const buying = new Set<Pubkey>();
    for (const pend of state.pending.values()) {
      if (pend.order.side === 'sell') selling.add(pend.order.mint);
      else buying.add(pend.order.mint);
    }
    let probesOpen = 0;
    for (const [mint, pos] of open) if (pos.engine === 'probe') probesOpen++;
    for (const s of sent.values()) if (s.engine === 'probe') probesOpen++;
    const inFlight = new Set<Pubkey>([...open.keys(), ...buying]);
    for (const mint of banked) inFlight.delete(mint);
    const behind = behindPace(batch.slot, inFlight.size);
    const probeLimit = behind ? p.probeCapBehind : p.probeCap;

    // ---- exits ----
    for (const [mint, pos] of open) {
      const held = state.positions.get(mint);
      if (held === undefined || selling.has(mint)) continue;
      const curve = state.curves.get(mint);
      let leave = false;
      if (pos.engine === 'probe') {
        // Probes flip on the first batch after the buy fill lands.
        leave = true;
      } else if (curve !== undefined && !curve.complete && pos.tokens > 0n) {
        const now: Quote = { q: curve.virtual_quote_reserves, t: curve.virtual_token_reserves };
        if (now.t > 0n) {
          if (atLeastBpsAbove(now, pos.entry, p.takeProfitBps)) leave = true;
          else if (atLeastBpsBelow(now, pos.peak, p.trailBps)) leave = true;
          else if (atLeastBpsBelow(now, pos.entry, p.hardStopBps)) leave = true;
        }
        if (!leave && batch.slot - pos.openedSlot >= p.maxHoldSlots) leave = true;
      } else if (batch.slot - pos.openedSlot >= p.maxHoldSlots) {
        leave = true;
      }
      if (leave && orders.length < state.hello.caps.max_orders_per_batch) {
        orders.push({
          side: 'sell',
          mint,
          token_amount: held.token_amount,
          max_slippage_bps: p.sellSlippageBps,
        });
        selling.add(mint);
      }
    }

    // ---- entries: scan this batch's creations ----
    interface Pick {
      mint: Pubkey;
      engine: Engine;
      slippage: number;
      amount: bigint;
    }
    const picks: Pick[] = [];
    for (const ev of batch.events) {
      if (ev.event !== 'CreateEvent') continue;
      const mint = ev.mint;
      const curve = state.curves.get(mint);
      if (curve === undefined || curve.complete) continue;
      if (open.has(mint) || buying.has(mint)) continue;
      const createQ = BigInt(ev.virtual_quote_reserves);
      const createT = BigInt(ev.virtual_token_reserves);
      if (createQ <= 0n || createT <= 0n || curve.virtual_token_reserves <= 0n) continue;
      // Creation-slot jump, in bps, as an exact rational comparison.
      const jumpBps =
        Number((curve.virtual_quote_reserves * createT * BPS_DENOM) / (createQ * curve.virtual_token_reserves)) - 10_000;

      // Who traded in the creation slot, and how.
      let creatorSold = false;
      let creatorBuy = 0n;
      const others = new Set<Pubkey>();
      for (const t of batch.events) {
        if (t.event !== 'TradeEvent' || t.mint !== mint) continue;
        if (t.user === ev.creator) {
          if (t.is_buy) creatorBuy += BigInt(t.sol_amount);
          else creatorSold = true;
        } else if (t.is_buy) {
          others.add(t.user);
        }
      }

      // Size any buy to the harness's per-mint cap (1% of real reserves):
      // a flat order above the cap is rejected whole, so take the smaller
      // of the intended size and the cap, and skip coins whose cap cannot
      // meet the 0.01 SOL round-trip bar.
      const sized = (want: bigint): bigint | null => {
        const cap = state.maxBuyLamports(mint);
        const amount = cap < want ? cap : want;
        return amount >= ROUND_TRIP_MIN ? amount : null;
      };

      if (
        jumpBps >= p.jumpLoBps &&
        jumpBps <= p.jumpHiBps &&
        !creatorSold &&
        creatorBuy <= p.creatorBuyMaxLamports &&
        others.size <= p.maxOtherBuyers &&
        curve.real_quote_reserves >= p.reserveLoLamports &&
        curve.real_quote_reserves <= p.reserveHiLamports
      ) {
        const amount = sized(p.momentumLamports);
        if (amount !== null) picks.push({ mint, engine: 'momentum', slippage: p.momentumSlippageBps, amount });
      } else if (jumpBps >= p.quietLoBps && jumpBps <= p.quietHiBps) {
        const amount = sized(p.probeLamports);
        if (amount !== null) picks.push({ mint, engine: 'probe', slippage: p.quietSlippageBps, amount });
      } else if (behind && jumpBps > p.catchUpFloorBps) {
        const amount = sized(p.probeLamports);
        if (amount !== null) picks.push({ mint, engine: 'probe', slippage: p.catchUpSlippageBps, amount });
      }
    }
    // Momentum first, then probes, keeping event order inside each class.
    picks.sort((a, b) => (a.engine === b.engine ? 0 : a.engine === 'momentum' ? -1 : 1));

    const held = new Set<Pubkey>([...state.positions.keys(), ...buying]);
    const maxPositions = state.hello.caps.max_open_positions;
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txFee = state.txFeeLamports();
    let reserved = 0n;
    for (const pick of picks) {
      if (orders.length >= maxOrders) break;
      if (held.has(pick.mint)) continue;
      if (held.size >= maxPositions) break;
      const isProbe = pick.engine === 'probe';
      if (isProbe && probesOpen >= probeLimit) continue;
      if (state.freeCashLamports() - reserved < pick.amount + txFee) continue;
      const id = state.clientId();
      orders.push({
        side: 'buy',
        client_id: id,
        mint: pick.mint,
        quote_lamports: pick.amount,
        max_slippage_bps: pick.slippage,
      });
      sent.set(id, { mint: pick.mint, engine: pick.engine });
      held.add(pick.mint);
      if (isProbe) probesOpen++;
      reserved += pick.amount + txFee;
    }

    return orders;
  }

  return { onBatch };
}
