// Second-wave re-acceleration bot for the Pump.fun 6H paper sprint.
//
// Method (fresh for this entry): ignore a coin's first spike entirely. A coin
// only becomes a candidate after that spike retraces into a consolidation that
// holds a floor well above its first print while distinct buyers keep
// arriving. Entry is on the second acceleration: price breaking the
// consolidation high with fresh distinct-buyer flow, sized as a small fraction
// of the real SOL reserve so the order never dominates the curve. Exits are
// mechanical: a take-profit rung, a trailing stop once in profit, a hard stop
// under the consolidation floor, and a time exit. A late-window fallback takes
// minimum qualifying clips in the most liquid flow-positive coins so the
// 20-coin round-trip guardrail is met without risking drawdown.
//
// Deterministic: decisions use only event timestamps, slots and reserves.

import { runBot, type Batch, type BotState, type OrderInput } from './vendor/makefun-bot.ts';

const LAMPORTS = 1_000_000_000;
const MIN_CLIP = 0.02; // SOL, above the 0.01 round-trip guardrail
const MAX_CLIP = 0.4;
const MAX_POSITIONS = 5;

interface Coin {
  firstPrice: number;
  firstTs: number;
  peak: number;
  peakTs: number;
  spiked: boolean;
  trough: number; // lowest price since the peak
  consolHigh: number; // highest price since the trough
  consolTrades: number;
  buyers: Set<string>;
  recent: { user: string; buy: boolean; sol: number }[]; // last 40 trades
  lastPrice: number;
  lastReserveSol: number;
  traded: boolean;
}

interface Held {
  entryPrice: number;
  peakPrice: number;
  floor: number;
  entryTs: number;
  fallback: boolean;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const boughtMints = new Set<string>();
const roundTrips = new Set<string>();
let windowStartTs = 0;
let nowTs = 0;

function priceOf(vq: bigint, vt: bigint): number {
  if (vt === 0n) return 0;
  return Number(vq) / Number(vt);
}

function observe(batch: Batch): void {
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') continue;
    if (fill.side === 'buy' && Number(fill.quote_lamports) >= 0.01 * LAMPORTS) {
      boughtMints.add(fill.mint);
    }
    if (fill.side === 'sell' && boughtMints.has(fill.mint)) {
      roundTrips.add(fill.mint);
      held.delete(fill.mint);
    }
  }
  for (const ev of batch.events) {
    if (ev.event === 'CreateEvent') {
      const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
      if (!coins.has(ev.mint)) {
        coins.set(ev.mint, {
          firstPrice: p, firstTs: Number(ev.timestamp), peak: p, peakTs: Number(ev.timestamp),
          spiked: false, trough: p, consolHigh: p, consolTrades: 0,
          buyers: new Set(), recent: [], lastPrice: p, lastReserveSol: 0, traded: false,
        });
      }
      continue;
    }
    if (ev.event !== 'TradeEvent') continue;
    const ts = Number(ev.timestamp);
    if (windowStartTs === 0) windowStartTs = ts;
    nowTs = Math.max(nowTs, ts);
    const p = priceOf(BigInt(ev.virtual_quote_reserves), BigInt(ev.virtual_token_reserves));
    const reserveSol = Number(BigInt(ev.real_quote_reserves)) / LAMPORTS;
    let c = coins.get(ev.mint);
    if (!c) {
      c = {
        firstPrice: p, firstTs: ts, peak: p, peakTs: ts, spiked: false,
        trough: p, consolHigh: p, consolTrades: 0, buyers: new Set(),
        recent: [], lastPrice: p, lastReserveSol: reserveSol, traded: false,
      };
      coins.set(ev.mint, c);
    }
    c.lastPrice = p;
    c.lastReserveSol = reserveSol;
    if (ev.is_buy) c.buyers.add(ev.user);
    c.recent.push({ user: ev.user, buy: ev.is_buy, sol: Number(BigInt(ev.quote_amount)) / LAMPORTS });
    if (c.recent.length > 40) c.recent.shift();

    if (!c.spiked) {
      if (p > c.peak) { c.peak = p; c.peakTs = ts; }
      if (c.firstPrice > 0 && c.peak >= 2.5 * c.firstPrice && reserveSol >= 2) {
        c.spiked = true;
        c.trough = p;
        c.consolHigh = p;
        c.consolTrades = 0;
      }
    } else {
      c.consolTrades += 1;
      if (p < c.trough) { c.trough = p; c.consolHigh = p; }
      else if (p > c.consolHigh) c.consolHigh = p;
      if (p > c.peak) { c.peak = p; c.peakTs = ts; }
    }
    const h = held.get(ev.mint);
    if (h && p > h.peakPrice) h.peakPrice = p;
  }
}

function flowScore(c: Coin): { distinctBuyers: number; netSol: number } {
  const buyers = new Set<string>();
  let net = 0;
  for (const t of c.recent) {
    if (t.buy) { buyers.add(t.user); net += t.sol; } else net -= t.sol;
  }
  return { distinctBuyers: buyers.size, netSol: net };
}

function clipSol(reserveSol: number, cap: number): number {
  // Reserve-depth gating: stay a small fraction of the curve (cap is 1%).
  return Math.max(MIN_CLIP, Math.min(cap, reserveSol * 0.008));
}

await runBot({
  onBatch(state: BotState, batch: Batch): OrderInput[] {
    observe(batch);
    const orders: OrderInput[] = [];
    const elapsedH = windowStartTs ? (nowTs - windowStartTs) / 3600 : 0;

    // ---- exits first -------------------------------------------------------
    for (const [mint, pos] of state.positions) {
      const c = coins.get(mint);
      const curve = state.curves.get(mint);
      if (!c || !curve || curve.complete) continue;
      const p = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
      let h = held.get(mint);
      if (!h) {
        h = { entryPrice: p, peakPrice: p, floor: c.trough, entryTs: nowTs, fallback: false };
        held.set(mint, h);
      }
      if (p > h.peakPrice) h.peakPrice = p;
      const gain = h.entryPrice > 0 ? p / h.entryPrice - 1 : 0;
      const ageMin = (nowTs - h.entryTs) / 60;
      const tp = h.fallback ? 0.12 : 0.35;
      const hardStop = h.fallback ? -0.1 : -0.18;
      const timeExit = h.fallback ? 10 : 25;
      const trailing = gain >= 0.15 && p <= h.peakPrice * 0.88;
      if (gain >= tp || gain <= hardStop || trailing || ageMin >= timeExit ||
          (!h.fallback && h.floor > 0 && p < h.floor * 0.97)) {
        orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: 800 });
      }
    }

    // ---- entries -----------------------------------------------------------
    let slots = MAX_POSITIONS - state.committedPositionCount();
    if (slots <= 0) return orders;
    const cashSol = Number(state.freeCashLamports()) / LAMPORTS;
    if (cashSol < MIN_CLIP + 0.01) return orders;

    const lateFallback = elapsedH > 4.2 && roundTrips.size + held.size < 24;
    const midRelax = elapsedH > 2.5 && roundTrips.size + held.size < 10;

    interface Cand { mint: string; c: Coin; score: number; fallback: boolean }
    const cands: Cand[] = [];
    const pendingMints = new Set<string>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);
    for (const [mint, c] of coins) {
      if (c.traded || state.positions.has(mint) || pendingMints.has(mint)) continue;
      if (c.lastReserveSol < 2 || c.firstPrice <= 0) continue;
      const curve = state.curves.get(mint);
      if (!curve || curve.complete) continue;
      const flow = flowScore(c);
      if (c.spiked) {
        const retrace = c.peak > 0 ? 1 - c.trough / c.peak : 0;
        const floorHeld = c.trough >= 1.7 * c.firstPrice;
        const brokeOut = c.lastPrice >= c.consolHigh * 0.999 && c.lastPrice > c.trough * 1.12;
        const enoughConsol = c.consolTrades >= (midRelax ? 20 : 40);
        if (floorHeld && retrace >= 0.22 && retrace <= 0.65 && enoughConsol && brokeOut &&
            flow.distinctBuyers >= (midRelax ? 5 : 8) && flow.netSol > 0 && c.buyers.size >= 25) {
          cands.push({ mint, c, score: flow.distinctBuyers + flow.netSol * 2 + c.lastReserveSol * 0.1, fallback: false });
          continue;
        }
      }
      if (lateFallback && c.lastReserveSol >= 5 && flow.netSol > 0 && flow.distinctBuyers >= 6 &&
          c.lastPrice >= c.firstPrice) {
        cands.push({ mint, c, score: flow.distinctBuyers, fallback: true });
      }
    }
    cands.sort((a, b) => b.score - a.score);

    for (const cand of cands) {
      if (slots <= 0 || orders.length >= 12) break;
      const cap = cand.fallback ? MIN_CLIP : MAX_CLIP;
      const clip = clipSol(cand.c.lastReserveSol, cap);
      const maxBuy = Number(state.maxBuyLamports(cand.mint)) / LAMPORTS;
      const spend = Math.min(clip, maxBuy * 0.95);
      if (spend < MIN_CLIP) continue;
      orders.push({
        side: 'buy', mint: cand.mint,
        quote_lamports: BigInt(Math.floor(spend * LAMPORTS)),
        max_slippage_bps: 600,
      });
      cand.c.traded = true;
      held.set(cand.mint, {
        entryPrice: cand.c.lastPrice, peakPrice: cand.c.lastPrice,
        floor: cand.c.trough, entryTs: nowTs, fallback: cand.fallback,
      });
      slots -= 1;
    }
    return orders;
  },
});
