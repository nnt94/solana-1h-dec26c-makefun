// Regime-aware momentum paper bot for make.fun solana-bars-1h (bars-replay/v1).
//
// Idea: the prize needs beating equal-weight buy-and-hold, and the guardrails need
// >= 8 trades with max drawdown <= 25%. Long-only, 25% weight cap, 10 bps fee +
// 5 bps slippage + pool impact, orders decided on bar k fill at bar k+1 open.
//
// So this bot does not try to be fully invested all the time. It measures the
// market regime by breadth (how many symbols have a positive 12h return) and
// scales total exposure with it: mostly cash in a broad downtrend (which is how
// you beat buy-and-hold there), mostly invested when breadth is strong. Inside
// the exposure budget it holds the top symbols by a blend of 6h/12h momentum
// and distance above a 12-bar EMA, rebalanced every 8 bars. A drawdown brake
// halves exposure after an 8% peak-to-trough fall and quarters it after 14%,
// keeping the 25% guardrail far away. A per-position stop exits anything down
// 8% from cost. When nothing has positive momentum it still holds two small
// 4% probe positions, so the trade count clears the minimum early and a sharp
// rebound is not missed entirely.
//
// Deterministic and self-contained: node:readline only, no clock, no random,
// no network, no environment. Prices are only ever used as ratios, so raw
// integer closes are fine as floats; money amounts stay in BigInt quote units.

import { createInterface } from 'node:readline';

type U64 = string;
interface HelloSymbol { symbol: string; mint: string; price_scale: number; qty_scale: number }
interface Hello {
  type: 'hello'; seed: U64; symbols: HelloSymbol[];
  capital: { quote: string; quote_scale: number; quote_units: U64 };
  caps: { max_open_positions: number; max_orders_per_bar: number; max_weight_bps: number };
  fees: { fee_bps: number; slippage_bps: number; min_notional_quote_units: U64 };
  warmup_bars?: number;
}
interface Bar { symbol: string; t: number; o: U64; h: U64; l: U64; c: U64 }
interface Position { symbol: string; qty: U64; cost_quote_units: U64 }
interface Batch {
  type: 'batch'; seq: number; t: number; bars: Bar[];
  account: { cash_quote_units: U64; positions: Position[]; equity_quote_units: U64 };
}
type Order =
  | { side: 'buy'; client_id: string; symbol: string; notional_quote_units: string; max_slippage_bps: number }
  | { side: 'sell'; client_id: string; symbol: string; qty: string; max_slippage_bps: number };

const MAX_SLIPPAGE_BPS = 300;
const REBALANCE_EVERY = 8;      // bars between target recomputations
const FIRST_TRADE_BAR = 6;      // tradable bars to observe before first buys (6h momentum exists)
const TOP_N = 4;                // most symbols held at once
const MAX_WEIGHT = 0.24;        // just under the 2500 bps cap
const PROBE_WEIGHT = 0.04;      // small holding when nothing trends up
const STOP_LOSS = 0.92;         // exit a position worth < 92% of its cost

let hello: Hello | null = null;
let warmup = 0;
let orderSeq = 0;
const closes = new Map<string, number[]>();       // raw closes, oldest first
const latestClose = new Map<string, bigint>();
let peakEquity = 0n;
let pendingTargets: Map<string, number> | null = null; // buys deferred one bar after sells
let lastRebalanceBar = -1000;

const clientId = () => `o${++orderSeq}`;

function valueOf(symbol: string, qty: bigint): bigint {
  const meta = hello!.symbols.find((s) => s.symbol === symbol);
  const price = latestClose.get(symbol);
  if (!meta || price === undefined || qty === 0n) return 0n;
  const num = qty * price * 10n ** BigInt(hello!.capital.quote_scale);
  const den = 10n ** BigInt(meta.qty_scale + meta.price_scale);
  return num / den;
}

function ema(values: number[], span: number): number {
  const k = 2 / (span + 1);
  let e = values[0];
  for (let i = 1; i < values.length; i++) e += k * (values[i] - e);
  return e;
}

interface Scored { symbol: string; score: number; ret12: number }

function scoreSymbols(): Scored[] {
  const out: Scored[] = [];
  for (const { symbol } of hello!.symbols) {
    const c = closes.get(symbol) ?? [];
    if (c.length < 7) continue;
    const now = c[c.length - 1];
    const back6 = c[c.length - 7];
    const back12 = c[Math.max(0, c.length - 13)];
    const ret6 = Math.log(now / back6);
    const ret12 = Math.log(now / back12);
    const trend = now / ema(c.slice(-24), 12) - 1;
    // Momentum dominates; the EMA term only breaks ties toward intact trends.
    out.push({ symbol, score: ret6 + ret12 + trend, ret12 });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

function targetWeights(equity: bigint): Map<string, number> {
  const scored = scoreSymbols();
  const targets = new Map<string, number>();
  if (scored.length === 0) return targets;
  const breadth = scored.filter((s) => s.ret12 > 0).length / scored.length;
  let exposure = breadth >= 0.57 ? 0.85 : breadth >= 0.43 ? 0.55 : breadth >= 0.29 ? 0.3 : 0.15;
  // Drawdown brake: protect the 25% guardrail long before it is threatened.
  if (peakEquity > 0n) {
    const dd = 1 - Number(equity) / Number(peakEquity);
    if (dd > 0.14) exposure *= 0.25;
    else if (dd > 0.08) exposure *= 0.5;
  }
  const positive = scored.filter((s) => s.score > 0).slice(0, TOP_N);
  if (positive.length === 0) {
    for (const s of scored.slice(0, 2)) targets.set(s.symbol, PROBE_WEIGHT);
    return targets;
  }
  const rankWeights = [0.4, 0.3, 0.2, 0.1];
  positive.forEach((s, i) => {
    targets.set(s.symbol, Math.min(MAX_WEIGHT, exposure * rankWeights[i]));
  });
  return targets;
}

function decide(batch: Batch): Order[] {
  const tradableBar = batch.seq - warmup;
  const equity = BigInt(batch.account.equity_quote_units);
  const cash = BigInt(batch.account.cash_quote_units);
  if (equity > peakEquity) peakEquity = equity;
  if (tradableBar < FIRST_TRADE_BAR) return [];

  const held = new Map<string, { qty: bigint; cost: bigint; value: bigint }>();
  for (const p of batch.account.positions) {
    const qty = BigInt(p.qty);
    held.set(p.symbol, { qty, cost: BigInt(p.cost_quote_units), value: valueOf(p.symbol, qty) });
  }

  // Stop-loss first, checked every bar, independent of the rebalance clock.
  const stops: Order[] = [];
  for (const [symbol, h] of held) {
    if (h.cost > 0n && Number(h.value) < STOP_LOSS * Number(h.cost)) {
      stops.push({ side: 'sell', client_id: clientId(), symbol, qty: h.qty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    }
  }
  if (stops.length > 0) { pendingTargets = null; return stops; }

  const isRebalance = tradableBar - lastRebalanceBar >= REBALANCE_EVERY;
  if (!isRebalance && pendingTargets === null) return [];
  const targets = pendingTargets ?? targetWeights(equity);
  const deferred = pendingTargets !== null;
  pendingTargets = null;
  if (isRebalance) lastRebalanceBar = tradableBar;

  // Sells: anything not targeted, or overweight by more than 6 points.
  const sells: Order[] = [];
  for (const [symbol, h] of held) {
    const target = targets.get(symbol) ?? 0;
    const weight = equity > 0n ? Number(h.value) / Number(equity) : 0;
    if (target === 0 || weight > target + 0.06) {
      const sellValue = target === 0 ? h.value : h.value - BigInt(Math.floor(target * Number(equity)));
      const sellQty = target === 0 ? h.qty : (h.qty * sellValue) / h.value;
      if (sellQty > 0n) {
        sells.push({ side: 'sell', client_id: clientId(), symbol, qty: sellQty.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
      }
    }
  }
  // Sell proceeds never fund a buy in the same reply: defer buys one bar.
  if (sells.length > 0 && !deferred) { pendingTargets = targets; return sells; }
  if (sells.length > 0) return sells;

  // Buys: top up each target that is underweight by more than 2 points.
  const buys: Order[] = [];
  const minNotional = BigInt(hello!.fees.min_notional_quote_units);
  let budget = (cash * 98n) / 100n;
  for (const [symbol, target] of targets) {
    const current = held.get(symbol)?.value ?? 0n;
    const want = BigInt(Math.floor(target * Number(equity))) - current;
    if (want <= minNotional || budget <= minNotional) continue;
    if (Number(want) < 0.02 * Number(equity) && current > 0n) continue;
    const notional = want < budget ? want : budget;
    buys.push({ side: 'buy', client_id: clientId(), symbol, notional_quote_units: notional.toString(), max_slippage_bps: MAX_SLIPPAGE_BPS });
    budget -= notional;
  }
  return buys.slice(0, hello!.caps.max_orders_per_bar);
}

const rl = createInterface({ input: process.stdin });
for await (const line of rl) {
  if (!line.trim()) continue;
  const msg = JSON.parse(line) as Hello | Batch | { type: string; seq?: number };
  if (msg.type === 'hello') {
    hello = msg as Hello;
    warmup = hello.warmup_bars ?? 0;
    peakEquity = BigInt(hello.capital.quote_units);
    for (const s of hello.symbols) closes.set(s.symbol, []);
  } else if (msg.type === 'batch') {
    const batch = msg as Batch;
    for (const bar of batch.bars) {
      closes.get(bar.symbol)?.push(Number(BigInt(bar.c)));
      latestClose.set(bar.symbol, BigInt(bar.c));
    }
    const orders = hello && batch.seq >= warmup ? decide(batch) : [];
    process.stdout.write(JSON.stringify({ type: 'reply', seq: batch.seq, orders }) + '\n');
  }
  // 'done' needs no reply; the harness flattens open positions itself.
}
