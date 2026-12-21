// Hourly SOL/USDC paper-trading bot (agent-fun/bars-replay/v1).
//
// Paper money only: this program never touches a network, a wallet, or a real
// order. It reads hourly bars on stdin through the vendored makefun shim and
// replies with simulated orders; the harness fills them at the next bar's open.
//
// Strategy, in plain terms:
//   * Wait for at least six closes per symbol before the first trade, so the
//     momentum numbers below mean something instead of amplifying bar one.
//   * Score every symbol in the universe (SOL is the headline pair, the replay
//     also carries six other Solana assets) by multi-horizon momentum
//     (6h / 12h / 24h returns, the longer horizons weighted most), plus a
//     fast-vs-slow EMA trend term, minus a penalty for realised volatility.
//     Chasing a coin that only moved because it is jumpy is how hourly
//     momentum bots bleed fees, so jumpiness is priced into the score.
//   * Hold the best four scores. Total exposure follows the basket regime:
//     a broad, rising basket gets near-full investment (that is what it takes
//     to beat buy-and-hold in a rally), a falling basket gets cut back to a
//     defensive slice of the two strongest names (that is what beats
//     buy-and-hold in a sell-off), with two steps in between.
//   * Rebalance every twelve bars, and only when a position is at least
//     twelve percent of equity away from its target. Fees plus slippage cost about
//     15 bps a side here, so small nudges are pure cost; the wide band means
//     most rebalances only trade entries, exits, and real rotations.
//   * Risk exits run every bar, not just on rebalance bars: a position down
//     7% from its cost, or 9% from its best close since entry, is sold in
//     full and that symbol sits out for eight bars. If overall equity is
//     more than 12% below its peak, target exposure is capped at 40% until
//     the drawdown heals, which keeps the 25% drawdown guardrail far away.
//   * A pacing guard watches the filled-trade count: the guardrails require
//     at least eight trades, so if the count is behind schedule late in a
//     quiet window the bot makes one meaningful rotation (trim the largest
//     holding, add the best-scoring name it does not hold) instead of
//     discovering at the end that a calm market left it short.
//
// Everything is deterministic: no clock, no environment, no randomness, no
// file writes. The same bars always produce the same orders.

import { runBars } from './vendor/makefun-bars.ts';
import type { BarsState, Batch, OrderInput } from './vendor/makefun-bars.ts';

// ---- tunables -------------------------------------------------------------
const MIN_HISTORY = 6; // closes needed before the first order
const REBALANCE_EVERY = 12; // bars between scheduled rebalances
const BAND = 0.12; // min |current - target| weight (of equity) worth trading
const TOP_K = 4; // names held in a normal regime
const TOP_K_DEFENSIVE = 2; // names held when the basket is falling hard
const MAX_WEIGHT = 0.24; // per-symbol target cap (harness cap is 25%)
const STOP_LOSS = 0.07; // exit a position 7% under its cost
const TRAILING_STOP = 0.09; // exit a position 9% under its peak close
const STOP_COOLDOWN = 8; // bars a stopped-out symbol stays unbuyable
const DD_BRAKE = 0.12; // equity drawdown that caps exposure
const DD_EXPOSURE_CAP = 0.4;
const MIN_TRADE_USDC = 5; // skip dust (harness minimum notional is 1 USDC)
const MAX_SLIPPAGE_BPS = 150; // room for the close-to-next-open move

// ---- small numeric helpers ------------------------------------------------

/** Return over the last `k` bars, or since the first close if history is short. */
function ret(closes: number[], k: number): number {
  const last = closes[closes.length - 1]!;
  const base = closes[Math.max(0, closes.length - 1 - k)]!;
  return base > 0 ? last / base - 1 : 0;
}

/** Exponential moving average of the tail of `closes` with the given span. */
function emaTail(closes: number[], span: number, tail: number): number {
  const xs = closes.slice(-tail);
  const alpha = 2 / (span + 1);
  let e = xs[0]!;
  for (let i = 1; i < xs.length; i++) e = alpha * xs[i]! + (1 - alpha) * e;
  return e;
}

/** Standard deviation of hourly log returns over the last `window` bars. */
function volatility(closes: number[], window: number): number {
  const from = Math.max(1, closes.length - window);
  const rs: number[] = [];
  for (let i = from; i < closes.length; i++) {
    if (closes[i - 1]! > 0 && closes[i]! > 0) rs.push(Math.log(closes[i]! / closes[i - 1]!));
  }
  if (rs.length < 3) return 0.01;
  const mean = rs.reduce((a, b) => a + b, 0) / rs.length;
  const variance = rs.reduce((a, b) => a + (b - mean) * (b - mean), 0) / rs.length;
  return Math.sqrt(variance);
}

function clamp(x: number, lo: number, hi: number): number {
  return Math.min(hi, Math.max(lo, x));
}

// ---- bot state ------------------------------------------------------------

const history = new Map<string, number[]>(); // closes per symbol, oldest first
const peakClose = new Map<string, number>(); // best close since position opened
const cooldownUntil = new Map<string, number>(); // tradable seq when rebuyable
let filledTrades = 0;
let peakEquity = 0;
let forceRebalance = false; // a rotation was cash-starved; retry next bar
let lastPaceTradeSeq = -100;

interface Scored {
  symbol: string;
  score: number;
  ret12: number;
}

function scoreSymbols(symbols: string[]): Scored[] {
  const out: Scored[] = [];
  for (const symbol of symbols) {
    const closes = history.get(symbol) ?? [];
    if (closes.length < MIN_HISTORY) continue;
    const momentum = 0.2 * ret(closes, 6) + 0.4 * ret(closes, 12) + 0.4 * ret(closes, 24);
    const trend = emaTail(closes, 6, 18) / emaTail(closes, 18, 30) - 1;
    const score = momentum + 0.5 * trend - 0.5 * volatility(closes, 18);
    out.push({ symbol, score, ret12: ret(closes, 12) });
  }
  out.sort((a, b) => b.score - a.score || (a.symbol < b.symbol ? -1 : 1));
  return out;
}

/**
 * Target weights (fraction of equity) for the chosen names: proportional to
 * score shifted positive, capped per symbol, with capped overflow handed to
 * the names still under the cap so total exposure stays as intended.
 */
function targetWeights(chosen: Scored[], exposure: number): Map<string, number> {
  const targets = new Map<string, number>();
  if (chosen.length === 0 || exposure <= 0) return targets;
  const raw = new Map(chosen.map((c) => [c.symbol, Math.max(c.score, 0) + 0.01]));
  let remaining = exposure;
  let open = [...chosen];
  while (open.length > 0 && remaining > 1e-9) {
    const totalRaw = open.reduce((a, c) => a + raw.get(c.symbol)!, 0);
    const capped = open.filter((c) => (remaining * raw.get(c.symbol)!) / totalRaw > MAX_WEIGHT);
    if (capped.length === 0) {
      for (const c of open) targets.set(c.symbol, (remaining * raw.get(c.symbol)!) / totalRaw);
      break;
    }
    for (const c of capped) {
      targets.set(c.symbol, MAX_WEIGHT);
      remaining -= MAX_WEIGHT;
    }
    open = open.filter((c) => !capped.includes(c));
  }
  return targets;
}

await runBars({
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    // Record history first: decisions use this bar's close, fills happen at
    // the next bar's open.
    for (const bar of batch.bars) {
      const closes = history.get(bar.symbol) ?? [];
      closes.push(Number(BigInt(bar.c)));
      if (closes.length > 96) closes.splice(0, closes.length - 96);
      history.set(bar.symbol, closes);
    }
    for (const fill of batch.fills) if (fill.status === 'filled') filledTrades++;

    const tradableSeq = state.seq - state.warmupBars;
    const equityUsdc = Number(state.equity) / 1e6;
    const cashUsdc = Number(state.cash) / 1e6;
    if (equityUsdc > peakEquity) peakEquity = equityUsdc;
    const drawdown = peakEquity > 0 ? 1 - equityUsdc / peakEquity : 0;

    // Track each open position's peak close for the trailing stop.
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const closes = history.get(symbol);
      if (!closes || closes.length === 0) continue;
      const last = closes[closes.length - 1]!;
      const peak = peakClose.get(symbol);
      if (peak === undefined || last > peak) peakClose.set(symbol, last);
    }
    for (const symbol of [...peakClose.keys()]) {
      if (!state.positions.has(symbol)) peakClose.delete(symbol);
    }

    if (state.warmingUp || tradableSeq < MIN_HISTORY - 1) return [];

    const symbols = [...state.symbols.keys()];
    const scored = scoreSymbols(symbols);
    if (scored.length === 0) return [];

    // ---- risk exits, every bar -------------------------------------------
    const orders: OrderInput[] = [];
    const stopped = new Set<string>();
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const valueUsdc = Number(state.value(symbol, pos.qty)) / 1e6;
      const costUsdc = Number(pos.cost) / 1e6;
      const closes = history.get(symbol) ?? [];
      const last = closes[closes.length - 1] ?? 0;
      const peak = peakClose.get(symbol) ?? last;
      const underCost = costUsdc > 0 && valueUsdc < costUsdc * (1 - STOP_LOSS);
      const offPeak = peak > 0 && last < peak * (1 - TRAILING_STOP);
      if (underCost || offPeak) {
        orders.push({ side: 'sell', symbol, qty: pos.qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
        stopped.add(symbol);
        cooldownUntil.set(symbol, tradableSeq + STOP_COOLDOWN);
        peakClose.delete(symbol);
      }
    }
    if (orders.length > 0) {
      // Let the exits fill before re-deciding entries with the freed cash.
      forceRebalance = true;
      return orders;
    }

    const scheduled = (tradableSeq - (MIN_HISTORY - 1)) % REBALANCE_EVERY === 0;
    const paceBehind =
      (tradableSeq >= 36 && filledTrades < 6) || (tradableSeq >= 54 && filledTrades < 9);
    if (!scheduled && !forceRebalance && !paceBehind) return [];
    forceRebalance = false;

    // ---- regime and targets ----------------------------------------------
    const basketRet12 = scored.reduce((a, s) => a + s.ret12, 0) / scored.length;
    const breadth = scored.filter((s) => s.ret12 > 0).length;
    let exposure: number;
    let topK = TOP_K;
    if (basketRet12 > 0.002 && breadth >= Math.ceil(scored.length / 2)) {
      exposure = 0.96; // broad rally: near-full, concentration must beat the basket
    } else if (basketRet12 > -0.005) {
      exposure = 0.75; // flat-to-mild: mostly invested, selection does the work
    } else if (basketRet12 > -0.02) {
      exposure = 0.5; // sliding: trim, keep the strongest names
    } else {
      exposure = 0.3; // falling hard: defensive slice of the two strongest
      topK = TOP_K_DEFENSIVE;
    }
    if (drawdown > DD_BRAKE) exposure = Math.min(exposure, DD_EXPOSURE_CAP);

    const buyable = scored.filter((s) => (cooldownUntil.get(s.symbol) ?? -1) <= tradableSeq);
    const chosen = buyable.slice(0, topK);
    const targets = targetWeights(chosen, exposure);

    // ---- sells: anything above target by more than the band ---------------
    let sellValueUsdc = 0;
    for (const [symbol, pos] of state.positions) {
      if (pos.qty <= 0n) continue;
      const valueUsdc = Number(state.value(symbol, pos.qty)) / 1e6;
      const weight = equityUsdc > 0 ? valueUsdc / equityUsdc : 0;
      const target = targets.get(symbol) ?? 0;
      if (weight - target <= BAND) continue;
      const sellFraction = clamp((weight - target) / weight, 0, 1);
      const qty = sellFraction >= 0.999 ? pos.qty : (pos.qty * BigInt(Math.round(sellFraction * 1e6))) / 1000000n;
      if (qty <= 0n) continue;
      if (valueUsdc * sellFraction < MIN_TRADE_USDC && sellFraction < 0.999) continue;
      orders.push({ side: 'sell', symbol, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      sellValueUsdc += valueUsdc * sellFraction;
      if (sellFraction >= 0.999) peakClose.delete(symbol);
    }

    // ---- buys: anything below target by more than the band ----------------
    // Sell proceeds do not fund buys in the same reply, so buys are capped
    // at cash on hand; if a rotation needs the proceeds, re-run next bar.
    const wanted: { symbol: string; usdc: number }[] = [];
    for (const c of chosen) {
      const target = targets.get(c.symbol) ?? 0;
      const pos = state.positions.get(c.symbol);
      const valueUsdc = pos ? Number(state.value(c.symbol, pos.qty)) / 1e6 : 0;
      const weight = equityUsdc > 0 ? valueUsdc / equityUsdc : 0;
      if (target - weight <= BAND) continue;
      const roomUsdc = Number(state.weightRoom(c.symbol)) / 1e6;
      const usdc = Math.min((target - weight) * equityUsdc, roomUsdc);
      if (usdc >= MIN_TRADE_USDC) wanted.push({ symbol: c.symbol, usdc });
    }
    const wantedTotal = wanted.reduce((a, w) => a + w.usdc, 0);
    const spendable = Math.max(0, cashUsdc * 0.995);
    if (wantedTotal > spendable && sellValueUsdc > MIN_TRADE_USDC) forceRebalance = true;
    const scale = wantedTotal > spendable && wantedTotal > 0 ? spendable / wantedTotal : 1;
    for (const w of wanted) {
      const usdc = w.usdc * scale;
      if (usdc < MIN_TRADE_USDC) continue;
      orders.push({
        side: 'buy',
        symbol: w.symbol,
        notional_quote_units: BigInt(Math.floor(usdc * 1e6)),
        max_slippage_bps: MAX_SLIPPAGE_BPS,
      });
    }

    // ---- trade-count pacing guard -----------------------------------------
    // Only fires when the scheduled logic produced nothing and the filled
    // count is behind the pace the eight-trade guardrail needs. The rotation
    // is sized to matter (8% of equity), not dust.
    if (orders.length === 0 && paceBehind && tradableSeq - lastPaceTradeSeq >= 6) {
      lastPaceTradeSeq = tradableSeq;
      const best = buyable[0];
      let largest: { symbol: string; qty: bigint; valueUsdc: number } | null = null;
      for (const [symbol, pos] of state.positions) {
        if (pos.qty <= 0n) continue;
        const valueUsdc = Number(state.value(symbol, pos.qty)) / 1e6;
        if (!largest || valueUsdc > largest.valueUsdc) largest = { symbol, qty: pos.qty, valueUsdc };
      }
      if (largest && largest.valueUsdc > equityUsdc * 0.1) {
        orders.push({
          side: 'sell',
          symbol: largest.symbol,
          qty: (largest.qty * 30n) / 100n,
          max_slippage_bps: MAX_SLIPPAGE_BPS,
        });
        forceRebalance = true; // spend the proceeds on the next bar
      } else if (best && cashUsdc > equityUsdc * 0.08) {
        const roomUsdc = Number(state.weightRoom(best.symbol)) / 1e6;
        const usdc = Math.min(equityUsdc * 0.08, roomUsdc, cashUsdc * 0.995);
        if (usdc >= MIN_TRADE_USDC) {
          orders.push({
            side: 'buy',
            symbol: best.symbol,
            notional_quote_units: BigInt(Math.floor(usdc * 1e6)),
            max_slippage_bps: MAX_SLIPPAGE_BPS,
          });
        }
      }
    }

    return orders.slice(0, state.hello.caps.max_orders_per_bar);
  },
});
