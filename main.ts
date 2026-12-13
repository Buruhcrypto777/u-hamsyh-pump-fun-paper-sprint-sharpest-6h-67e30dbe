// Pump.fun Paper Sprint bot.
//
// Idea: in a 6-hour replay most fresh bonding curves die quietly, and the
// ~1.25%-per-side fees punish spraying. So this bot only buys a young coin
// after other people have already proven demand: real SOL reserve has
// actually accumulated, several distinct wallets bought recently, sell flow
// is still small next to buy flow, and price is up from launch without
// having gone parabolic. Stakes stay near 0.05 SOL (and always inside the
// 1%-of-real-reserve order cap), at most four positions run at once, and
// every exit is mechanical: -10% stop, trailing take-profit once a position
// is meaningfully green, a time stop for anything that stalls, and a flow
// exit when recent sells overwhelm recent buys.
//
// Guardrail: the entry needs a >=0.01 SOL round trip on >=20 distinct coins
// with max drawdown <=50%. Normal momentum trades count toward that; if the
// pace of completed round trips falls behind what a 6-hour window needs,
// small 0.011 SOL probe round trips on liquid, actively-bought coins fill
// the gap. Probes finish well before the window can end, so the guardrail
// never depends on last-minute fills.
//
// Determinism: decisions use only batch slots, event block times and event
// contents. No clock, no randomness, no network, no files.

import {
  LAMPORTS_PER_SOL,
  runBot,
  type Batch,
  type BotState,
  type OrderInput,
} from './vendor/makefun-bot.ts';

const SOL = Number(LAMPORTS_PER_SOL);
const STAKE_SOL = 0.05;
const MIN_STAKE_SOL = 0.03;
const PROBE_SOL = 0.011;
const MAX_POSITIONS = 4; // harness cap is 5; stay one under it
const MAX_BUYS_PER_BATCH = 2;
const ROUND_TRIP_TARGET = 20;
const WINDOW_SECONDS = 6 * 3600; // final window; probes aim to finish by 5h
const PROBE_FINISH_SECONDS = 5 * 3600;
const FEE_RATE = 0.0125; // ~95bps protocol + ~30bps creator, per side

interface RecentTrade {
  time: number;
  isBuy: boolean;
  volSol: number;
  user: string;
}

interface Coin {
  mint: string;
  createdTime: number;
  initPrice: number;
  price: number;
  peakPrice: number;
  realSol: number;
  buyers: Set<string>;
  buyCount: number;
  sellCount: number;
  buyVol: number;
  sellVol: number;
  maxBuyVol: number;
  lastTradeTime: number;
  complete: boolean;
  recent: RecentTrade[];
  recentHead: number;
  snapshots: { time: number; price: number }[];
}

interface PositionMeta {
  entrySlot: number;
  entryTime: number;
  peakRatio: number;
  isProbe: boolean;
}

const coins = new Map<string, Coin>();
const metas = new Map<string, PositionMeta>();
const tradedMints = new Set<string>(); // filled a buy at least once: no re-entry
const attemptedAt = new Map<string, number>(); // last buy order slot per mint
const buyTotals = new Map<string, number>(); // filled buy lamports per mint
const completedRoundTrips = new Set<string>();
const probeMints = new Set<string>();

let firstTime: number | null = null;
let nowTime = 0;
let lastProbeSlot = -1_000_000;
let probeInFlight = false;
let peakEquity = 10;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken === 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function getCoin(mint: string, time: number): Coin {
  let coin = coins.get(mint);
  if (coin === undefined) {
    coin = {
      mint,
      createdTime: time,
      initPrice: 0,
      price: 0,
      peakPrice: 0,
      realSol: 0,
      buyers: new Set(),
      buyCount: 0,
      sellCount: 0,
      buyVol: 0,
      sellVol: 0,
      maxBuyVol: 0,
      lastTradeTime: time,
      complete: false,
      recent: [],
      recentHead: 0,
      snapshots: [],
    };
    coins.set(mint, coin);
  }
  return coin;
}

function ingest(batch: Batch): string[] {
  const touched: string[] = [];
  const touchedSet = new Set<string>();
  for (const event of batch.events) {
    const time = event.block_time ?? nowTime;
    if (event.block_time !== null) {
      if (firstTime === null) firstTime = time;
      if (time > nowTime) nowTime = time;
    }
    if (event.event === 'CreateEvent') {
      const coin = getCoin(event.mint, time);
      coin.createdTime = time;
      coin.initPrice = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      coin.price = coin.initPrice;
      coin.peakPrice = coin.initPrice;
      coin.realSol = 0;
    } else if (event.event === 'TradeEvent') {
      const coin = getCoin(event.mint, time);
      const volSol = Number(BigInt(event.quote_amount)) / SOL;
      coin.price = priceOf(BigInt(event.virtual_quote_reserves), BigInt(event.virtual_token_reserves));
      if (coin.price > coin.peakPrice) coin.peakPrice = coin.price;
      coin.realSol = Number(BigInt(event.real_quote_reserves)) / SOL;
      coin.lastTradeTime = time;
      if (event.is_buy) {
        coin.buyCount += 1;
        coin.buyVol += volSol;
        coin.buyers.add(event.user);
        if (volSol > coin.maxBuyVol) coin.maxBuyVol = volSol;
      } else {
        coin.sellCount += 1;
        coin.sellVol += volSol;
      }
      coin.recent.push({ time, isBuy: event.is_buy, volSol, user: event.user });
      const lastSnap = coin.snapshots[coin.snapshots.length - 1];
      if (lastSnap === undefined || time - lastSnap.time >= 30) {
        coin.snapshots.push({ time, price: coin.price });
        if (coin.snapshots.length > 240) coin.snapshots.splice(0, coin.snapshots.length - 240);
      }
      if (!touchedSet.has(event.mint)) {
        touchedSet.add(event.mint);
        touched.push(event.mint);
      }
    } else {
      const coin = getCoin(event.mint, time);
      coin.complete = true;
    }
  }
  // Track fills: round trips, position metadata, probe state.
  for (const fill of batch.fills) {
    if (fill.status !== 'filled') {
      if (fill.side === 'buy') probeInFlight = probeInFlight && !probeMints.has(fill.mint);
      continue;
    }
    if (fill.side === 'buy') {
      tradedMints.add(fill.mint);
      buyTotals.set(fill.mint, (buyTotals.get(fill.mint) ?? 0) + Number(BigInt(fill.quote_lamports)));
      if (!metas.has(fill.mint)) {
        metas.set(fill.mint, {
          entrySlot: fill.slot,
          entryTime: nowTime,
          peakRatio: 1,
          isProbe: probeMints.has(fill.mint),
        });
      }
    } else {
      // A full exit (ours, completion, or flatten) closes the round trip.
      if (!batch.account.positions.some((p) => p.mint === fill.mint && BigInt(p.token_amount) > 0n)) {
        if ((buyTotals.get(fill.mint) ?? 0) >= 0.01 * SOL) completedRoundTrips.add(fill.mint);
        metas.delete(fill.mint);
        if (probeMints.has(fill.mint)) probeInFlight = false;
      }
    }
  }
  return touched;
}

interface Flow {
  buys: number;
  sells: number;
  buyVol: number;
  sellVol: number;
  buyers: number;
}

function recentFlow(coin: Coin, windowSeconds: number): Flow {
  const cutoff = nowTime - windowSeconds;
  while (coin.recentHead < coin.recent.length && coin.recent[coin.recentHead].time < cutoff) {
    coin.recentHead += 1;
  }
  if (coin.recentHead > 512) {
    coin.recent.splice(0, coin.recentHead);
    coin.recentHead = 0;
  }
  const flow: Flow = { buys: 0, sells: 0, buyVol: 0, sellVol: 0, buyers: 0 };
  const buyers = new Set<string>();
  for (let i = coin.recentHead; i < coin.recent.length; i += 1) {
    const trade = coin.recent[i];
    if (trade.time < cutoff) continue;
    if (trade.isBuy) {
      flow.buys += 1;
      flow.buyVol += trade.volSol;
      buyers.add(trade.user);
    } else {
      flow.sells += 1;
      flow.sellVol += trade.volSol;
    }
  }
  flow.buyers = buyers.size;
  return flow;
}

function priceAgo(coin: Coin, secondsAgo: number): number {
  const target = nowTime - secondsAgo;
  let best = 0;
  for (const snap of coin.snapshots) {
    if (snap.time <= target) best = snap.price;
    else break;
  }
  return best;
}

/** Estimated net sell proceeds / cost for a held position, fees included. */
function valueRatio(state: BotState, mint: string): number {
  const holding = state.positions.get(mint);
  const curve = state.curves.get(mint);
  if (holding === undefined || curve === undefined || holding.cost_lamports === 0n) return 1;
  const tokens = Number(holding.token_amount);
  const virtualToken = Number(curve.virtual_token_reserves);
  const virtualQuote = Number(curve.virtual_quote_reserves);
  if (virtualToken <= 0 || tokens <= 0) return 1;
  const gross = (virtualQuote * tokens) / (virtualToken + tokens);
  const net = gross * (1 - FEE_RATE) - Number(state.txFeeLamports());
  return net / Number(holding.cost_lamports);
}

function equitySol(state: BotState): number {
  let equity = Number(state.cash) / SOL;
  for (const [mint, holding] of state.positions) {
    equity += (valueRatio(state, mint) * Number(holding.cost_lamports)) / SOL;
  }
  return equity;
}

function exitOrders(state: BotState, batch: Batch): OrderInput[] {
  const orders: OrderInput[] = [];
  const pendingSells = new Set<string>();
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'sell') pendingSells.add(pending.order.mint);
  }
  for (const [mint, holding] of state.positions) {
    if (pendingSells.has(mint)) continue;
    const curve = state.curves.get(mint);
    if (curve !== undefined && curve.complete) continue; // harness closes it
    let meta = metas.get(mint);
    if (meta === undefined) {
      meta = { entrySlot: batch.slot, entryTime: nowTime, peakRatio: 1, isProbe: probeMints.has(mint) };
      metas.set(mint, meta);
    }
    const ratio = valueRatio(state, mint);
    if (ratio > meta.peakRatio) meta.peakRatio = ratio;
    const heldSeconds = Math.max(0, nowTime - meta.entryTime);
    const heldSlots = batch.slot - meta.entrySlot;
    let sell = false;
    if (meta.isProbe) {
      // Probe: bank the round trip quickly; only linger a few slots in
      // case momentum covers the fees, never ride it down.
      sell = heldSlots >= 25 || ratio >= 1.005 || ratio <= 0.965;
    } else if (ratio <= 0.9) {
      sell = true; // -10% stop: pullback entries need room to breathe
    } else if (meta.peakRatio >= 2 && ratio <= meta.peakRatio * 0.82) {
      sell = true; // wide trail on a runner
    } else if (meta.peakRatio >= 1.2 && ratio <= meta.peakRatio * 0.92) {
      sell = true; // trailing take-profit
    } else if (heldSeconds >= 1800 && ratio < 1.02) {
      sell = true; // 30-minute time stop for stalls
    } else if (heldSeconds >= 3600 && ratio < 1.15) {
      sell = true; // an hour is long enough in a 6-hour sprint
    } else if (heldSeconds >= 7200) {
      sell = true; // absolute cap; trailing should have fired long before
    } else if (heldSeconds >= 120 && ratio < 0.98) {
      const coin = coins.get(mint);
      if (coin !== undefined) {
        const flow = recentFlow(coin, 300);
        if (flow.sellVol > 2 * flow.buyVol && flow.sellVol > 0.3) sell = true;
      }
    }
    if (sell) {
      orders.push({
        side: 'sell',
        mint,
        token_amount: holding.token_amount,
        max_slippage_bps: 1500,
      });
    }
  }
  return orders;
}

interface Candidate {
  mint: string;
  score: number;
  stakeSol: number;
}

function momentumCandidate(state: BotState, batch: Batch, mint: string): Candidate | null {
  const coin = coins.get(mint);
  if (coin === undefined || coin.complete || coin.initPrice <= 0 || coin.price <= 0) return null;
  if (tradedMints.has(mint) || state.positions.has(mint)) return null;
  const lastAttempt = attemptedAt.get(mint);
  if (lastAttempt !== undefined && batch.slot - lastAttempt < 750) return null;
  const ageSeconds = nowTime - coin.createdTime;
  if (ageSeconds < 30 || ageSeconds > 1800) return null; // young, but not brand-new
  if (coin.realSol < 5 || coin.realSol > 45) return null; // real demand, not yet mature
  if (coin.buyCount < 14 || coin.buyers.size < 8) return null;
  if (coin.sellCount > coin.buyCount * 0.5) return null;
  if (coin.sellVol > coin.buyVol * 0.35) return null;
  if (coin.maxBuyVol > coin.buyVol * 0.3) return null; // one whale is not momentum
  const priceRatio = coin.price / coin.initPrice;
  if (priceRatio < 1.4 || priceRatio > 3.5) return null; // up, not parabolic
  // Buy the pullback inside a proven uptrend, not the vertical top: price
  // must sit 6-20% under its high while fresh buy flow is returning.
  if (coin.price > coin.peakPrice * 0.94 || coin.price < coin.peakPrice * 0.8) return null;
  const flow = recentFlow(coin, 240);
  if (flow.buys < 5 || flow.buyers < 4) return null;
  if (flow.buyVol < 1.2) return null;
  if (flow.sellVol > flow.buyVol * 0.35) return null;
  const oldPrice = priceAgo(coin, 180);
  if (oldPrice > 0) {
    const drift = coin.price / oldPrice;
    if (drift < 1.02 || drift > 1.25) return null; // turning back up, not spiking
  }
  const capSol = Number(state.maxBuyLamports(mint)) / SOL;
  const stakeSol = Math.min(STAKE_SOL, capSol * 0.95);
  if (stakeSol < MIN_STAKE_SOL) return null;
  const score =
    Math.log1p(coin.realSol) +
    Math.log1p(flow.buyVol * 2) +
    Math.min(flow.buyers, 10) * 0.15 +
    Math.min(priceRatio, 3) * 0.2 -
    (coin.sellVol / Math.max(coin.buyVol, 0.001)) * 0.5;
  return { mint, score, stakeSol };
}

function probeCandidate(state: BotState, mint: string): boolean {
  const coin = coins.get(mint);
  if (coin === undefined || coin.complete || coin.initPrice <= 0) return false;
  if (tradedMints.has(mint) || state.positions.has(mint)) return false;
  if (coin.realSol < 3 || coin.realSol > 80) return false; // liquid enough for the cap
  if (coin.price / coin.initPrice > 5) return false;
  if (coin.price < coin.peakPrice * 0.8) return false; // not in freefall
  const flow = recentFlow(coin, 240);
  if (flow.buys < 3 || flow.buyVol < 0.5) return false;
  if (flow.sellVol > flow.buyVol) return false;
  return Number(state.maxBuyLamports(mint)) / SOL >= PROBE_SOL * 1.05;
}

function openRoundTripPotential(state: BotState): number {
  const mints = new Set<string>(completedRoundTrips);
  for (const mint of state.positions.keys()) mints.add(mint);
  for (const pending of state.pending.values()) {
    if (pending.order.side === 'buy') mints.add(pending.order.mint);
  }
  return mints.size;
}

function probeDue(state: BotState, batch: Batch): boolean {
  if (probeInFlight || firstTime === null) return false;
  const elapsed = nowTime - firstTime;
  if (elapsed < 3600) return false; // give real trades the first hour
  if (openRoundTripPotential(state) >= ROUND_TRIP_TARGET) return false;
  const paceNeeded = Math.ceil((ROUND_TRIP_TARGET * elapsed) / PROBE_FINISH_SECONDS);
  const behindPace = openRoundTripPotential(state) < paceNeeded;
  const late = elapsed >= WINDOW_SECONDS - 5400; // last 90 minutes: no more waiting
  if (!behindPace && !late) return false;
  const cooldown = late ? 150 : 400; // slots between probe buys
  return batch.slot - lastProbeSlot >= cooldown;
}

await runBot({
  onBatch(state, batch) {
    const touched = ingest(batch);
    const orders: OrderInput[] = exitOrders(state, batch);
    const selling = new Set(orders.map((o) => o.mint));

    const equity = equitySol(state);
    if (equity > peakEquity) peakEquity = equity;
    // Drawdown guard: stakes are tiny next to 10 SOL, but if equity ever
    // fell hard, stop opening momentum positions (probes may still run so
    // the guardrail itself is not forfeited).
    const halted = equity < peakEquity * 0.75 || equity < 7;

    let committed = state.committedPositionCount();
    // Positions being sold this batch still count until the fill lands.
    const freeCash = Number(state.freeCashLamports()) / SOL;
    let cashLeft = freeCash;

    if (!halted && committed < MAX_POSITIONS) {
      const candidates: Candidate[] = [];
      for (const mint of touched) {
        if (selling.has(mint)) continue;
        const candidate = momentumCandidate(state, batch, mint);
        if (candidate !== null) candidates.push(candidate);
      }
      candidates.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
      let buys = 0;
      for (const candidate of candidates) {
        if (buys >= MAX_BUYS_PER_BATCH || committed >= MAX_POSITIONS) break;
        if (cashLeft < candidate.stakeSol + 0.01) break;
        orders.push({
          side: 'buy',
          mint: candidate.mint,
          quote_lamports: BigInt(Math.floor(candidate.stakeSol * SOL)),
          max_slippage_bps: 800,
        });
        attemptedAt.set(candidate.mint, batch.slot);
        cashLeft -= candidate.stakeSol + 0.001;
        committed += 1;
        buys += 1;
      }
    }

    if (committed < MAX_POSITIONS && cashLeft > PROBE_SOL + 0.01 && probeDue(state, batch)) {
      // Prefer the most liquid touched coin that is still being bought.
      let best: string | null = null;
      let bestReal = -1;
      for (const mint of touched) {
        if (selling.has(mint) || !probeCandidate(state, mint)) continue;
        const coin = coins.get(mint);
        if (coin !== undefined && coin.realSol > bestReal) {
          best = mint;
          bestReal = coin.realSol;
        }
      }
      if (best !== null) {
        orders.push({
          side: 'buy',
          mint: best,
          quote_lamports: BigInt(Math.floor(PROBE_SOL * SOL)),
          max_slippage_bps: 800,
        });
        attemptedAt.set(best, batch.slot);
        probeMints.add(best);
        probeInFlight = true;
        lastProbeSlot = batch.slot;
      }
    }

    // Keep memory bounded on long windows: drop stale, unheld coins.
    if (coins.size > 4000) {
      for (const [mint, coin] of coins) {
        if (coins.size <= 3000) break;
        if (state.positions.has(mint)) continue;
        if (coin.complete || nowTime - coin.lastTradeTime > 3600) coins.delete(mint);
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_batch);
  },
});
