// Crowd-Pyramid Harvester — pump.fun 6h paper sprint entry.
//
// Mechanism (built for the unseen final 6h window, not fitted to the dev slice;
// top-3 dev pattern: small probes, pyramid into winners, staged harvest, low DD):
//   1. Lane S (primary): early-launch probes within 4 slots of creation,
//      rug-filtered (creator buy 0.3-1.5 SOL, few early buyers, real reserve
//      1.5-25 SOL, creator/others not dumping), flipped fast. Local grading
//      showed ordinary momentum chasing loses nearly everything, so lane M
//      (proven crowd momentum) is rare, strict, and small.
//   2. Pyramid into strength only: adds while the position is already up and
//      net flow stays positive, each add capped by the 1%-of-real-reserve
//      reply cap, stake cap rising with the winner's multiple. False starts
//      stay tiny; runners get size.
//   3. Gated staged harvest: half off at +20%, partial sells at 2x/3.5x/6x,
//      trailing stop, hard stop, flow-fade and creator-dump exits, and
//      time/dead-tape recycling so the 5 slots keep turning over.
//   4. Equity de-risking (probe size/exposure scale down as equity falls) and
//      guardrail pace probes keeping the 20-coin round-trip bar safe.
// Deterministic: no clock, no randomness, sorted candidate selection.

import { runBot, type BotState, type Batch, type OrderInput, type Pubkey } from './vendor/makefun-bot.ts';

const SOL = 1e9;
const CURVE_FEE_KEEP = 0.9875; // ~125bps protocol+creator on the way out

// Lane S: early-launch probe (age <= 4 slots), rug-filtered, flipped fast.
// Lane M: proven crowd momentum, much stricter and smaller than a naive chase:
// dev-window grading showed chasing ordinary momentum loses ~everything, so
// lane M only takes broad, heavy inflow and still probes small.
const SNIPER_MAX_AGE = 4;
const SNIPER_MIN_RQ = 1.5;
const SNIPER_MAX_RQ = 25;
const SNIPER_MAX_DEV_BUY = 1.5;
const SNIPER_MAX_BUYERS = 3;
const SNIPER_PROBE_SOL = 0.1;
const MIN_AGE = 300;
const FLOW_WIN = 45;
const MIN_NET_SOL = 4;
const MIN_BUYS = 6;
const MIN_BUYERS = 10;
const MIN_UP = 0.1;
const MAX_UP = 0.8;
const NEAR_HIGH = 0.95;
const MAX_BUYER_SHARE = 0.45;
const MIN_REAL_SOL = 8;
const MAX_REAL_SOL = 90;
const PROBE_SOL = 0.04;
const MIN_BUY_SOL = 0.008;

// Pyramid adds
const STAKE_SOL = 1.2;
const ADD_SOL = 0.6;
const ADD_SOL_HOT = 0.5;
const ADD_GAP_SLOTS = 2;
const MAX_EXPOSURE_SOL = 8;

// Exits
const STOP_RATIO = 0.88;
const TRAIL_ARM = 1.1;
const TRAIL_KEEP = 0.78;
const HARVEST: Array<[number, number]> = [
  [2.0, 0.45],
  [3.5, 0.5],
  [6.0, 0.6],
];
const FADE_NET_SOL = -1.2;
const MAX_HOLD_SLOTS = 25;
const HARD_HOLD_SLOTS = 500;
const DEAD_SLOTS = 250;
const COOLDOWN_SLOTS = 250;
const MAX_ENTRIES_PER_COIN = 2;

interface Tick {
  slot: number;
  buy: boolean;
  sol: number;
  user: Pubkey;
  price: number;
}

interface Coin {
  tape: Tick[];
  creator: Pubkey | null;
  createdSlot: number | null;
  devBuySol: number;
  earlyBuyers: Set<Pubkey>;
  boughtSol: number;
  soldOthersSol: number;
  creatorSold: Array<{ slot: number; sol: number }>;
  entries: number;
  cooldownUntil: number;
  lastTradeSlot: number;
}

interface Held {
  firstBuySlot: number;
  lastBuySlot: number;
  lastBuyPrice: number;
  peakRatio: number;
  harvestStage: number;
  probeOnly: boolean;
  lane: 'sniper' | 'momentum' | 'pace';
  tookProfit: boolean;
  spentSol: number;
}

const coins = new Map<Pubkey, Coin>();
const held = new Map<Pubkey, Held>();
const boughtCoins = new Set<Pubkey>();
let firstSlot = -1;
let lastPaceProbeSlot = -10_000;

function coin(mint: Pubkey): Coin {
  let c = coins.get(mint);
  if (!c) {
    c = { tape: [], creator: null, createdSlot: null, devBuySol: 0, earlyBuyers: new Set(), boughtSol: 0, soldOthersSol: 0, creatorSold: [], entries: 0, cooldownUntil: 0, lastTradeSlot: -1 };
    coins.set(mint, c);
  }
  return c;
}

function priceOf(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  if (!curve || curve.virtual_token_reserves === 0n) return 0;
  return Number(curve.virtual_quote_reserves) / Number(curve.virtual_token_reserves);
}

function realSol(state: BotState, mint: Pubkey): number {
  const curve = state.curves.get(mint);
  return curve ? Number(curve.real_quote_reserves) / SOL : 0;
}

/** Estimated liquidation value of the held tokens, in SOL, after curve fees. */
function valueSol(state: BotState, mint: Pubkey): number {
  const pos = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (!pos || !curve) return 0;
  const tokens = Number(pos.token_amount);
  const vt = Number(curve.virtual_token_reserves);
  const vq = Number(curve.virtual_quote_reserves);
  if (tokens <= 0 || vt <= 0) return 0;
  return ((vq * tokens) / (vt + tokens)) * CURVE_FEE_KEEP / SOL;
}

interface Flow {
  net: number;
  buys: number;
  buyers: number;
  maxShare: number;
  up: number;
  high: number;
  sellSol: number;
  buySol: number;
}

function flow(c: Coin, now: number, win: number, priceNow: number): Flow {
  let net = 0;
  let buys = 0;
  let buySol = 0;
  let sellSol = 0;
  let high = 0;
  let startPrice = 0;
  const perBuyer = new Map<Pubkey, number>();
  for (const t of c.tape) {
    if (t.slot < now - win) continue;
    if (startPrice === 0) startPrice = t.price;
    if (t.price > high) high = t.price;
    if (t.buy) {
      buys += 1;
      buySol += t.sol;
      net += t.sol;
      perBuyer.set(t.user, (perBuyer.get(t.user) ?? 0) + t.sol);
    } else {
      sellSol += t.sol;
      net -= t.sol;
    }
  }
  let maxShare = 0;
  if (buySol > 0) for (const v of perBuyer.values()) maxShare = Math.max(maxShare, v / buySol);
  return {
    net,
    buys,
    buyers: perBuyer.size,
    maxShare,
    up: startPrice > 0 ? priceNow / startPrice - 1 : 0,
    high,
    sellSol,
    buySol,
  };
}

function creatorSoldRecently(c: Coin, now: number, win: number): number {
  let sum = 0;
  for (const s of c.creatorSold) if (s.slot >= now - win) sum += s.sol;
  return sum;
}

function ingest(batch: Batch): void {
  for (const e of batch.events) {
    const c = coin(e.mint);
    if (e.event === 'CreateEvent') {
      c.creator = e.creator;
      c.createdSlot = e.slot;
    } else if (e.event === 'TradeEvent') {
      const vt = Number(e.virtual_token_reserves);
      const price = vt > 0 ? Number(e.virtual_quote_reserves) / vt : 0;
      const sol = Number(e.quote_amount) / SOL;
      c.tape.push({ slot: e.slot, buy: e.is_buy, sol, user: e.user, price });
      if (c.tape.length > 600) c.tape.splice(0, c.tape.length - 600);
      c.lastTradeSlot = e.slot;
      if (e.is_buy) {
        c.boughtSol += sol;
        if (c.creator !== null && e.user === c.creator && e.slot === c.createdSlot) c.devBuySol += sol;
        else if (e.user !== c.creator) c.earlyBuyers.add(e.user);
      } else if (e.user !== c.creator) {
        c.soldOthersSol += sol;
      }
      if (!e.is_buy && c.creator !== null && e.user === c.creator) {
        c.creatorSold.push({ slot: e.slot, sol });
        if (c.creatorSold.length > 50) c.creatorSold.shift();
      }
    }
  }
  for (const f of batch.fills) {
    if (f.side === 'buy' && f.status === 'filled') boughtCoins.add(f.mint);
    if (f.side === 'buy' && f.status !== 'filled') {
      // A probe/add that never landed must not leave a phantom position record
      // unless tokens are actually held (checked again before exits).
      const h = held.get(f.mint);
      if (h && h.spentSol <= 0) held.delete(f.mint);
    }
  }
}

await runBot({
  onBatch(state, batch) {
    if (firstSlot < 0) firstSlot = batch.slot;
    ingest(batch);
    const now = batch.slot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;
    const txSol = Number(state.txFeeLamports()) / SOL;
    let freeSol = Number(state.freeCashLamports()) / SOL;

    const pendingMints = new Set<Pubkey>();
    for (const p of state.pending.values()) pendingMints.add(p.order.mint);

    // Drop records for positions fully closed (sold, completed, flattened).
    for (const mint of [...held.keys()]) {
      if (!state.positions.has(mint) && !pendingMints.has(mint)) {
        const c = coin(mint);
        c.cooldownUntil = now + COOLDOWN_SLOTS;
        held.delete(mint);
      }
    }

    let exposureSol = 0;
    for (const pos of state.positions.values()) exposureSol += Number(pos.cost_lamports) / SOL;
    let equitySol = Number(state.cash) / SOL;
    for (const mint of state.positions.keys()) equitySol += valueSol(state, mint);
    // De-risk as equity falls: survival first, aggression only with house money.
    const risk = equitySol >= 10 ? 1 : equitySol >= 8.5 ? 0.7 : equitySol >= 7 ? 0.45 : 0.25;
    const exposureCap = Math.min(MAX_EXPOSURE_SOL, Math.max(1.5, equitySol * 0.55));

    // ---- Exits first: harvest, trail, stop, fade, recycle. ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      if (pendingMints.has(mint)) continue;
      const h = held.get(mint);
      if (!h) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (costSol <= 0) continue;
      const ratio = valueSol(state, mint) / costSol;
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const c = coin(mint);
      const heldSlots = now - h.firstBuySlot;
      const f25 = flow(c, now, 25, priceOf(state, mint));

      let sellFrac = 0;
      if (h.probeOnly && heldSlots >= 3) sellFrac = 1;
      else if (ratio <= STOP_RATIO) sellFrac = 1;
      else if (!h.tookProfit && ratio >= 1.2) { sellFrac = 0.5; h.tookProfit = true; }
      else if (h.peakRatio >= TRAIL_ARM && ratio <= h.peakRatio * TRAIL_KEEP) sellFrac = 1;
      else if (creatorSoldRecently(c, now, 10) >= (h.lane === 'sniper' ? 0.2 : 0.5)) sellFrac = 1;
      else if (f25.net <= FADE_NET_SOL && ratio < 1.15) sellFrac = 1;
      else if (heldSlots >= HARD_HOLD_SLOTS && ratio < 1.5) sellFrac = 1;
      else if (heldSlots >= 2000) sellFrac = 1;
      else if (heldSlots >= MAX_HOLD_SLOTS && ratio < 1.05) sellFrac = 1;
      else if (now - c.lastTradeSlot >= DEAD_SLOTS && ratio < 1.05) sellFrac = 1;
      else if (h.harvestStage < HARVEST.length && ratio >= HARVEST[h.harvestStage][0]) {
        sellFrac = HARVEST[h.harvestStage][1];
        h.harvestStage += 1;
      }
      if (sellFrac > 0) {
        const tokens = sellFrac >= 1 ? pos.token_amount : (pos.token_amount * BigInt(Math.round(sellFrac * 100))) / 100n;
        if (tokens > 0n) {
          orders.push({ side: 'sell', mint, token_amount: tokens, max_slippage_bps: 10_000 });
          pendingMints.add(mint);
        }
      }
    }

    const slotsFree = () => state.hello.caps.max_open_positions - state.committedPositionCount() - orders.filter((o) => o.side === 'buy' && !state.positions.has(o.mint)).length;

    const tryBuy = (mint: Pubkey, wantSol: number, probeOnly: boolean, lane: Held['lane'] = 'momentum'): boolean => {
      if (orders.length >= maxOrders || pendingMints.has(mint)) return false;
      const capSol = Number(state.maxBuyLamports(mint)) / SOL;
      const amount = Math.min(wantSol, capSol, freeSol - txSol - 0.05);
      if (amount < MIN_BUY_SOL) return false;
      const lamports = BigInt(Math.floor(amount * SOL));
      if (lamports <= 0n) return false;
      orders.push({ side: 'buy', mint, quote_lamports: lamports, max_slippage_bps: 1500 });
      pendingMints.add(mint);
      freeSol -= amount + txSol;
      exposureSol += amount;
      const price = priceOf(state, mint);
      const existing = held.get(mint);
      if (existing) {
        existing.lastBuySlot = now;
        existing.lastBuyPrice = price;
        existing.spentSol += amount;
      } else {
        held.set(mint, {
          firstBuySlot: now,
          lastBuySlot: now,
          lastBuyPrice: price,
          peakRatio: 0,
          harvestStage: 0,
          probeOnly,
          lane,
          tookProfit: false,
          spentSol: amount,
        });
        coin(mint).entries += 1;
      }
      return true;
    };

    // ---- Pyramid adds into held winners. ----
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders) break;
      const h = held.get(mint);
      if (!h || h.probeOnly || pendingMints.has(mint)) continue;
      const costSol = Number(pos.cost_lamports) / SOL;
      if (exposureSol >= exposureCap) continue;
      if (now - h.lastBuySlot < ADD_GAP_SLOTS) continue;
      const price = priceOf(state, mint);
      if (price <= 0 || price < h.lastBuyPrice * 0.985) continue;
      const ratio = costSol > 0 ? valueSol(state, mint) / costSol : 0;
      if (ratio < 1.1) continue; // pyramid only proven winners, never average a loser
      const stakeCap = (ratio >= 3.5 ? 4 : ratio >= 2 ? 2.5 : STAKE_SOL) * Math.max(risk, 0.6);
      if (costSol >= stakeCap) continue;
      const c = coin(mint);
      if (flow(c, now, 25, price).net <= 0.15) continue;
      if (creatorSoldRecently(c, now, 25) >= 0.5) continue;
      if (realSol(state, mint) > 140) continue;
      const want = Math.min(ratio >= 2 ? ADD_SOL_HOT : ADD_SOL, stakeCap - costSol, exposureCap - exposureSol);
      if (want >= 0.02) tryBuy(mint, want, false);
    }

    // ---- Lane S: early-launch probes, rug-filtered. ----
    if (slotsFree() > 0 && exposureSol < exposureCap) {
      for (const e of batch.events) {
        if (slotsFree() <= 0 || exposureSol >= exposureCap) break;
        const mint = e.mint;
        const curve = state.curves.get(mint);
        if (!curve || curve.complete || state.positions.has(mint) || pendingMints.has(mint) || held.has(mint)) continue;
        const c = coin(mint);
        if (c.createdSlot === null || now - c.createdSlot > SNIPER_MAX_AGE) continue;
        if (c.entries >= 1) continue;
        const rq = realSol(state, mint);
        if (rq < SNIPER_MIN_RQ || rq > SNIPER_MAX_RQ) continue;
        if (c.devBuySol < 0.3 || c.devBuySol > SNIPER_MAX_DEV_BUY) continue;
        if (c.earlyBuyers.size > SNIPER_MAX_BUYERS) continue;
        if (creatorSoldRecently(c, now, 10) > 0) continue;
        if (c.boughtSol > 0 && c.soldOthersSol > c.boughtSol * 0.5) continue;
        tryBuy(mint, SNIPER_PROBE_SOL * risk, false, 'sniper');
      }
    }

    // ---- Lane M: proven crowd momentum probes, best crowd first. ----
    if (slotsFree() > 0 && exposureSol < exposureCap) {
      const candidates: Array<{ mint: Pubkey; score: number }> = [];
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || pendingMints.has(mint) || held.has(mint)) continue;
        const c = coin(mint);
        if (c.entries >= MAX_ENTRIES_PER_COIN || now < c.cooldownUntil) continue;
        if (curve.created_slot !== null && now - curve.created_slot < MIN_AGE) continue;
        const rq = realSol(state, mint);
        if (rq < MIN_REAL_SOL || rq > MAX_REAL_SOL) continue;
        const price = priceOf(state, mint);
        if (price <= 0) continue;
        const f = flow(c, now, FLOW_WIN, price);
        if (f.net < MIN_NET_SOL || f.buys < MIN_BUYS || f.buyers < MIN_BUYERS) continue;
        if (f.up < MIN_UP || f.up > MAX_UP) continue;
        if (f.high > 0 && price < f.high * NEAR_HIGH) continue;
        if (f.maxShare > MAX_BUYER_SHARE) continue;
        if (f.sellSol > f.buySol * 0.6) continue;
        if (flow(c, now, 15, price).net <= 0) continue;
        if (creatorSoldRecently(c, now, FLOW_WIN) >= 0.3) continue;
        candidates.push({ mint, score: f.net * Math.min(f.buyers, 12) * (1 + Math.min(f.up, 1)) });
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      for (const cand of candidates) {
        if (slotsFree() <= 0 || exposureSol >= exposureCap) break;
        tryBuy(cand.mint, PROBE_SOL * risk, false, 'momentum');
      }
    }

    // ---- Guardrail pace probe: keep the 20-coin round-trip bar safe. ----
    const elapsed = now - firstSlot;
    const paceTarget = Math.min(26, 4 + Math.floor(elapsed / 1800));
    const behindPace = boughtCoins.size < paceTarget && elapsed > 2000;
    const lateShort = elapsed > 40_000 && boughtCoins.size < 24;
    if ((behindPace || lateShort) && slotsFree() > 0 && now - lastPaceProbeSlot >= 250) {
      let best: Pubkey | null = null;
      let bestScore = -1;
      for (const [mint, curve] of state.curves) {
        if (curve.complete || state.positions.has(mint) || pendingMints.has(mint) || held.has(mint)) continue;
        if (boughtCoins.has(mint)) continue;
        const rq = realSol(state, mint);
        if (rq < 8 || rq > 120) continue;
        const price = priceOf(state, mint);
        const f = flow(coin(mint), now, 30, price);
        if (f.net <= 0 || f.buys < 2) continue;
        const score = f.net + rq / 100;
        if (score > bestScore || (score === bestScore && best !== null && mint < best)) {
          bestScore = score;
          best = mint;
        }
      }
      if (best !== null && tryBuy(best, 0.03, true, 'pace')) lastPaceProbeSlot = now;
    }

    return orders;
  },
});
