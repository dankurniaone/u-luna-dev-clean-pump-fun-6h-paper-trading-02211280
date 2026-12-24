// Dip-buy reversion bot for the pumpfun-replay/v2 paper benchmark.
//
// Paper money only: this reads the hello message, then one batch per slot, and returns
// orders for that batch. It never touches a network or a real wallet.
//
// Idea: buy a coin that already ran, fell 30-55% from its observed peak, and is still
// alive. Alive means real SOL reserves kept most of their peak, price is still above
// where the coin started, recent trades show buyers coming back, and no single huge
// sell is doing the damage. That is a survived dip. A coin falling through its launch
// price with reserves bleeding out is a rug in progress, so it gets skipped.
//
// Exits are hard, because the reversion idea is either right fairly soon or wrong:
// take profit near +27% on the mark, stop near -19%, a trailing lock after a strong
// run, a time stop, and an exit if reserves bleed. Most of the 10 SOL stays in cash.
// Stakes are small (0.02-0.05 SOL, never above the per-order cap), at most 5 open.
//
// The guardrail needs round trips of at least 0.01 SOL on 20 distinct coins. If dip
// candidates are scarce, the entry band loosens in steps as the window ages, and late
// in the window a reserve-growth breakout rule can fill idle slots. New entries stop
// in the last stretch of the expected 6h window (about 54000 slots from the first
// batch) and open positions are flattened. If batches keep coming well past that,
// the window was longer than expected, so trading resumes under the same rules
// instead of sitting in cash for the rest of the replay.

import { runBot, type OrderInput } from './vendor/makefun-bot.ts';

const SOL = 1_000_000_000;

// Entry, base band. The first dev run traded 41 coins at a 39% win rate and lost
// money after fees, so the band is deliberately picky: bigger reserves, a bigger
// prior run, buyers clearly back, and a bounce already off the trough. There is
// room to be picky because the guardrail only needs 20 coins, and the loosening
// steps below still protect that count if candidates run scarce.
const MIN_REAL_SOL = 4.0; // so the 1% order cap allows a stake above 0.04 SOL
const DIP_MIN = 0.32; // price at most 68% of peak
const DIP_MAX = 0.52; // price at least 48% of peak
const PEAK_OVER_FIRST = 3.2; // the coin really ran before it dipped
const NOW_OVER_FIRST = 1.35; // and it is still well above its starting price
const RESERVE_KEEP = 0.72; // real reserves vs their peak
const MIN_TRADES = 35;
const MIN_BUYERS = 8;
const MAX_AGE_SLOTS = 15_000;
const MIN_PEAK_AGE_SLOTS = 50; // a peak 5 slots ago is a crash, not a dip
const FLOW_RATIO = 1.5; // recent buy volume vs sell volume: buyers are clearly back
const MAX_STAKE_SOL = 0.05;
const MIN_STAKE_SOL = 0.013;

// Exits. Fees take roughly 3.5% of a stake round trip, so the bounce has to be
// banked, not admired. Dev runs measured this three ways: +27% cap with -19% stop
// lost, +34% cap with -14% stop lost less, and uncapping winners toward +60% lost
// most, because these bounces roll over instead of re-running to the old peak.
// So scalp the bounce: take profit at +20%, stop at -12%, short time stop, and a
// trailing lock that protects a small gain once the bounce has started.
const TAKE_PROFIT = 1.2;
const STOP_LOSS = 0.88;
const BREAKOUT_TP = 1.18;
const BREAKOUT_SL = 0.89;
const TIME_STOP_SLOTS = 450;
const BREAKOUT_TIME_STOP = 400;
const STALE_SLOTS = 700;

// Window pacing, in slots from the first batch.
const EXPECTED_SLOTS = 54_000;
const NO_NEW_AFTER = 48_600;
const FLATTEN_AFTER = 50_500;
const RESUME_AFTER = 62_000; // batches past here mean the window is longer than 6h

interface FlowTrade {
  slot: number;
  buy: boolean;
  sol: number;
}

interface Coin {
  mint: string;
  firstSlot: number;
  firstPrice: number;
  price: number;
  peakPrice: number;
  peakSlot: number;
  troughPrice: number;
  peakRealSol: number;
  realSol: number;
  trades: number;
  buyers: Set<string>;
  creator: string;
  creatorSellSol: number;
  lastCreatorSellSlot: number;
  lastTradeSlot: number;
  flow: FlowTrade[];
  complete: boolean;
}

interface Held {
  entrySlot: number;
  entryRealSol: number;
  kind: 'dip' | 'breakout';
  peakRatio: number;
  sellTries: number;
}

const coins = new Map<string, Coin>();
const held = new Map<string, Held>();
const attempted = new Set<string>(); // one entry attempt per coin, keeps it diversified
const cooldownUntil = new Map<string, number>();
const distinctFilled = new Set<string>();
let firstSlot = -1;
let lastBuySlot = -100;

function priceOf(virtualQuote: bigint, virtualToken: bigint): number {
  if (virtualToken <= 0n) return 0;
  return Number(virtualQuote) / Number(virtualToken);
}

function flowStats(coin: Coin, slot: number): { buyVol: number; sellVol: number; buys: number; maxSell: number } {
  let buyVol = 0;
  let sellVol = 0;
  let buys = 0;
  let maxSell = 0;
  for (const t of coin.flow) {
    if (slot - t.slot > 400) continue;
    if (t.buy) {
      buyVol += t.sol;
      buys += 1;
    } else {
      sellVol += t.sol;
      if (t.sol > maxSell) maxSell = t.sol;
    }
  }
  return { buyVol, sellVol, buys, maxSell };
}

// How far to loosen entries so the 20-coin guardrail stays reachable. Level 0 is the
// strict band. Loosening only kicks in when filled coins lag the pace the window needs.
function loosenLevel(elapsed: number): number {
  const done = distinctFilled.size;
  if (done >= 28) return 0;
  if (elapsed > 36_000 && done < 22) return 2;
  if (elapsed > 24_000 && done < 15) return 2;
  if (elapsed > 12_000 && done < 8) return 1;
  if (elapsed > 6_000 && done < 3) return 1;
  return 0;
}

interface Candidate {
  mint: string;
  score: number;
  kind: 'dip' | 'breakout';
  stakeSol: number;
  realSol: number;
}

function judge(coin: Coin, slot: number, capSol: number, level: number): Candidate | null {
  if (coin.complete || coin.price <= 0 || coin.firstPrice <= 0) return null;
  const age = slot - coin.firstSlot;
  if (age < 60 || age > MAX_AGE_SLOTS) return null;
  if (slot - coin.peakSlot < MIN_PEAK_AGE_SLOTS) return null;
  if (coin.creatorSellSol > 0.8 && slot - coin.lastCreatorSellSlot < 2_000) return null;

  const dip = 1 - coin.price / coin.peakPrice;
  const flow = flowStats(coin, slot);
  const flowRatio = flow.buyVol / Math.max(flow.sellVol, 0.001);
  if (flow.maxSell > 0.35 * coin.realSol) return null; // one wallet dumping
  if (coin.buyers.size < MIN_BUYERS) return null;

  const stakeSol = Math.min(MAX_STAKE_SOL, capSol * 0.97);
  if (stakeSol < MIN_STAKE_SOL) return null;

  // Secondary rule, only when loosened late: reserves at their peak and buyers in
  // charge, price still near the high. Small stake, tighter exits.
  if (level === 2 && dip < 0.1) {
    if (coin.realSol < 5 || coin.realSol < 0.95 * coin.peakRealSol) return null;
    if (flowRatio < 1.8 || flow.buys < 4 || coin.trades < 30) return null;
    if (coin.price < 1.8 * coin.firstPrice) return null;
    return { mint: coin.mint, score: 0.5 + Math.min(flowRatio, 4) / 10, kind: 'breakout', stakeSol: Math.min(stakeSol, 0.035), realSol: coin.realSol };
  }

  const minReal = level === 0 ? MIN_REAL_SOL : level === 1 ? 2.0 : 1.35;
  const dipMin = level === 0 ? DIP_MIN : level === 1 ? 0.26 : 0.2;
  const dipMax = level === 0 ? DIP_MAX : level === 1 ? 0.56 : 0.62;
  const peakOver = level === 0 ? PEAK_OVER_FIRST : level === 1 ? 2.2 : 1.8;
  const nowOver = level === 0 ? NOW_OVER_FIRST : level === 1 ? 1.15 : 1.0;
  const keep = level === 0 ? RESERVE_KEEP : level === 1 ? 0.6 : 0.55;
  const minTrades = level === 0 ? MIN_TRADES : level === 1 ? 22 : 12;
  const minFlow = level === 0 ? FLOW_RATIO : level === 1 ? 0.85 : 0.55;

  if (coin.realSol < minReal) return null;
  if (dip < dipMin || dip > dipMax) return null;
  if (coin.peakPrice < peakOver * coin.firstPrice) return null;
  if (coin.price < nowOver * coin.firstPrice) return null;
  if (coin.realSol < keep * coin.peakRealSol) return null;
  if (coin.trades < minTrades) return null;
  if (flow.buys < (level === 0 ? 4 : 3) || flowRatio < minFlow) return null;
  // Buy the bounce, not the fall: price must already be off its trough, unless
  // buyers are overwhelming sellers right now. The first version bought at the
  // trough on weak flow and kept catching the next leg down.
  const offTrough = coin.price / Math.max(coin.troughPrice, 1e-18);
  const minBounce = level === 0 ? 1.07 : level === 1 ? 1.03 : 1.01;
  if (offTrough < minBounce && flowRatio < 1.6) return null;
  if (offTrough < 1.1 && flowRatio < minFlow + 0.15) return null;

  // Score: a dip near 40% is the sweet spot, bigger reserves and returning buyers
  // count for more, a price far above launch means the coin survived something.
  const dipScore = 1 - Math.min(Math.abs(dip - 0.4) / 0.25, 1);
  const reserveScore = Math.min(Math.log10(coin.realSol + 1), 1);
  const flowScore = Math.min(flowRatio, 2.5) / 2.5;
  const surviveScore = Math.min(coin.price / coin.firstPrice / 3, 1);
  const score = dipScore * 1.2 + reserveScore + flowScore + surviveScore * 0.6;
  return { mint: coin.mint, score, kind: 'dip', stakeSol, realSol: coin.realSol };
}

await runBot({
  onBatch(state, batch) {
    const slot = batch.slot;
    if (firstSlot < 0) firstSlot = slot;
    const elapsed = slot - firstSlot;
    const orders: OrderInput[] = [];
    const maxOrders = state.hello.caps.max_orders_per_batch;

    // Track every coin from its events: price, peak, reserves, recent flow.
    const tradedNow = new Set<string>();
    for (const e of batch.events) {
      if (e.event === 'CreateEvent') {
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        coins.set(e.mint, {
          mint: e.mint, firstSlot: slot, firstPrice: p, price: p, peakPrice: p, peakSlot: slot,
          troughPrice: p, peakRealSol: 0, realSol: 0, trades: 0, buyers: new Set(),
          creator: e.creator, creatorSellSol: 0, lastCreatorSellSlot: -1, lastTradeSlot: slot,
          flow: [], complete: false,
        });
      } else if (e.event === 'TradeEvent') {
        tradedNow.add(e.mint);
        const p = priceOf(BigInt(e.virtual_quote_reserves), BigInt(e.virtual_token_reserves));
        const realSol = Number(BigInt(e.real_quote_reserves)) / SOL;
        let coin = coins.get(e.mint);
        if (coin === undefined) {
          coin = {
            mint: e.mint, firstSlot: slot, firstPrice: p, price: p, peakPrice: p, peakSlot: slot,
            troughPrice: p, peakRealSol: realSol, realSol, trades: 0, buyers: new Set(),
            creator: e.creator, creatorSellSol: 0, lastCreatorSellSlot: -1, lastTradeSlot: slot,
            flow: [], complete: false,
          };
          coins.set(e.mint, coin);
        }
        coin.price = p;
        coin.realSol = realSol;
        coin.trades += 1;
        coin.lastTradeSlot = slot;
        if (realSol > coin.peakRealSol) coin.peakRealSol = realSol;
        if (p > coin.peakPrice) {
          coin.peakPrice = p;
          coin.peakSlot = slot;
          coin.troughPrice = p;
        } else if (p < coin.troughPrice) {
          coin.troughPrice = p;
        }
        const sol = Number(BigInt(e.quote_amount || e.sol_amount)) / SOL;
        coin.flow.push({ slot, buy: e.is_buy, sol });
        if (coin.flow.length > 14) coin.flow.shift();
        if (e.is_buy && coin.buyers.size < 64) coin.buyers.add(e.user);
        if (!e.is_buy && e.user === coin.creator) {
          coin.creatorSellSol += sol;
          coin.lastCreatorSellSlot = slot;
        }
      } else if (e.event === 'CompleteEvent') {
        const coin = coins.get(e.mint);
        if (coin !== undefined) coin.complete = true;
      }
    }

    // Fills: a filled buy counts toward the distinct-coin guardrail. A refused or
    // failed buy frees the coin for one later retry after a cooldown. A refused sell
    // is retried next batch with wider slippage.
    for (const f of batch.fills) {
      if (f.side === 'buy') {
        if (f.status === 'filled') {
          distinctFilled.add(f.mint);
        } else {
          held.delete(f.mint);
          attempted.delete(f.mint);
          cooldownUntil.set(f.mint, slot + 300);
        }
      } else if (f.status === 'filled') {
        held.delete(f.mint);
      } else {
        const h = held.get(f.mint);
        if (h !== undefined) h.sellTries += 1;
      }
    }

    const flattening = elapsed >= FLATTEN_AFTER && elapsed < RESUME_AFTER;
    const pendingSell = new Set<string>();
    for (const p of state.pending.values()) if (p.order.side === 'sell') pendingSell.add(p.order.mint);

    // Exits first, every batch, for every held position.
    for (const [mint, pos] of state.positions) {
      if (orders.length >= maxOrders || pendingSell.has(mint)) continue;
      const curve = state.curves.get(mint);
      const coin = coins.get(mint);
      const h = held.get(mint) ?? { entrySlot: slot, entryRealSol: coin?.realSol ?? 0, kind: 'dip' as const, peakRatio: 1, sellTries: 0 };
      held.set(mint, h);
      let ratio = 1;
      if (curve !== undefined && pos.cost_lamports > 0n) {
        const markPrice = priceOf(curve.virtual_quote_reserves, curve.virtual_token_reserves);
        ratio = (Number(pos.token_amount) * markPrice) / Number(pos.cost_lamports);
      }
      if (ratio > h.peakRatio) h.peakRatio = ratio;
      const tp = h.kind === 'dip' ? TAKE_PROFIT : BREAKOUT_TP;
      const sl = h.kind === 'dip' ? STOP_LOSS : BREAKOUT_SL;
      const timeStop = h.kind === 'dip' ? TIME_STOP_SLOTS : BREAKOUT_TIME_STOP;
      const realSol = coin?.realSol ?? Number(curve?.real_quote_reserves ?? 0n) / SOL;
      const bleed = h.entryRealSol > 0 && (realSol < 0.5 * h.entryRealSol || realSol < 0.9);
      const stale = coin !== undefined && slot - coin.lastTradeSlot > STALE_SLOTS;
      const trailing = h.peakRatio >= 1.18 && ratio <= h.peakRatio * 0.93 && ratio >= 1.05;
      const exit =
        flattening || ratio >= tp || ratio <= sl || trailing || bleed || stale ||
        slot - h.entrySlot >= timeStop || (curve?.complete ?? false);
      if (!exit) continue;
      const hard = flattening || ratio <= sl || bleed;
      const slip = Math.min(1000 + h.sellTries * 1500 + (hard ? 2000 : 0), 6000);
      orders.push({ side: 'sell', mint, token_amount: pos.token_amount, max_slippage_bps: slip });
    }

    // Entries: only coins that traded in this batch, best score first, at most one
    // new buy per batch and a 40 slot gap between buys. Dips cluster in the same
    // dump minute, and five correlated falling coins are one bet, not five.
    const noNew = elapsed >= NO_NEW_AFTER && elapsed < RESUME_AFTER;
    if (!noNew && slot - lastBuySlot >= 40) {
      const level = loosenLevel(elapsed);
      const room = state.hello.caps.max_open_positions - state.committedPositionCount();
      if (room > 0) {
        const candidates: Candidate[] = [];
        for (const mint of tradedNow) {
          if (attempted.has(mint) || held.has(mint) || state.positions.has(mint)) continue;
          if ((cooldownUntil.get(mint) ?? 0) > slot) continue;
          const coin = coins.get(mint);
          if (coin === undefined) continue;
          const capSol = Number(state.maxBuyLamports(mint)) / SOL;
          const c = judge(coin, slot, capSol, level);
          if (c !== null) candidates.push(c);
        }
        candidates.sort((a, b) => b.score - a.score);
        let free = state.freeCashLamports();
        const tx = state.txFeeLamports();
        let buys = 0;
        for (const c of candidates) {
          if (buys >= Math.min(1, room) || orders.length >= maxOrders) break;
          const lamports = BigInt(Math.floor(c.stakeSol * SOL));
          if (free < lamports + tx) continue;
          orders.push({ side: 'buy', mint: c.mint, quote_lamports: lamports, max_slippage_bps: 600 });
          attempted.add(c.mint);
          held.set(c.mint, { entrySlot: slot, entryRealSol: c.realSol, kind: c.kind, peakRatio: 1, sellTries: 0 });
          free -= lamports + tx;
          buys += 1;
          lastBuySlot = slot;
        }
      }
    }

    // Keep memory bounded on a long replay: drop old coins nobody holds.
    if (coins.size > 6000) {
      for (const [mint, coin] of coins) {
        if (coins.size <= 4000) break;
        if (!held.has(mint) && slot - coin.lastTradeSlot > 20_000) coins.delete(mint);
      }
    }

    return orders;
  },
});
