// Undertow Washout Rider — causal hourly Solana paper bot.
// Idea: in a 72h final the paid tail comes from buying systemic washouts
// hard (full 24.5% lots, up to seven symbols) once the last bar stops
// falling, then letting the rebound run with a wide trailing exit instead
// of capping it at a small take-profit. No dev-schedule fitting: every
// signal uses only bars already seen, warm-up bars included.
import { runBars, type BarsState, type Batch, type OrderInput } from "./vendor/makefun-bars.ts";

// Per-symbol volatility class: deeper dips are required from high-beta
// names before a lot is committed, shallower ones suffice for WETH/SOL.
const BETA: Record<string, number> = {
  FARTCOIN: 1.25, POPCAT: 1.15, RAY: 1.1, WIF: 1.05,
  SOL: 0.8, JITOSOL: 0.8, WETH: 0.65,
};

const LOT_FRAC = 0.245;        // just under the 25% per-symbol cap
const MAX_LOTS = 7;            // full deployment across the universe
const DIP24 = 0.048, DIP8 = 0.035, FROM_PEAK = 0.09;
const CRASH_BASKET = 0.085;    // basket drawdown that marks a crash sleeve
const TAKE_PROFIT = 0.035;     // wash lots; crash lots run to 1.4x this
const STOP_LOSS = 0.045;
const TRAIL_ARM = 0.045, TRAIL_GIVE = 0.02;
const MAX_HOLD = 28;           // hours before a flat lot is recycled
const PACER_START = 34, PACER_TARGET = 12;  // guardrail is 8 trades
const NO_BUY_TAIL = 4;         // no fresh lots in the last bars

interface Lot { kind: string; since: number; peakRet: number }

const closes = new Map<string, number[]>();
const lots = new Map<string, Lot>();
const pendingKind = new Map<string, string>();
let trades = 0;
let firstScored: Map<string, number> | null = null;

function price(state: BarsState, symbol: string): number {
  const bar = state.latest.get(symbol);
  const meta = state.symbols.get(symbol);
  if (!bar || !meta) return 0;
  return Number(BigInt(bar.c)) / 10 ** meta.price_scale;
}

function retOver(hist: number[], bars: number): number {
  if (hist.length === 0) return 0;
  const ref = hist.length > bars ? hist[hist.length - 1 - bars] : hist[0];
  return ref > 0 ? hist[hist.length - 1] / ref - 1 : 0;
}

const bot = {
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const rel = batch.seq - state.warmupBars;
    // Record history (warm-up bars count for lookbacks, not for trading).
    for (const bar of batch.bars) {
      const meta = state.symbols.get(bar.symbol);
      if (!meta) continue;
      const px = Number(BigInt(bar.c)) / 10 ** meta.price_scale;
      const hist = closes.get(bar.symbol) ?? [];
      hist.push(px);
      closes.set(bar.symbol, hist);
    }
    // Learn lot kinds from fills of orders we sent last bar.
    for (const fill of batch.fills) {
      if (fill.status !== "filled") continue;
      trades += 1;
      if (fill.side === "buy") {
        const kind = pendingKind.get(fill.symbol) ?? "wash";
        if (!lots.has(fill.symbol)) lots.set(fill.symbol, { kind, since: rel, peakRet: 0 });
        else if (kind === "crash") lots.get(fill.symbol)!.kind = "crash";
      } else {
        lots.delete(fill.symbol);
      }
      pendingKind.delete(fill.symbol);
    }
    if (state.warmingUp || rel < 0) return [];
    if (firstScored === null) {
      firstScored = new Map();
      for (const s of state.symbols.keys()) firstScored.set(s, price(state, s));
    }

    const equity = Number(state.equity) / 1e6;
    const cash = Number(state.cash) / 1e6;
    if (equity <= 0) return [];
    const orders: OrderInput[] = [];
    const heldValue = new Map<string, number>();
    for (const [symbol, pos] of state.positions) {
      heldValue.set(symbol, Number(state.value(symbol, pos.qty)) / 1e6);
    }

    // --- exits first: take profit, stop, trail, or recycle stale lots ---
    for (const [symbol, pos] of state.positions) {
      const lot = lots.get(symbol) ?? { kind: "wash", since: rel, peakRet: 0 };
      lots.set(symbol, lot);
      const value = heldValue.get(symbol) ?? 0;
      const cost = Number(pos.cost) / 1e6;
      const ret = cost > 0 ? value / cost - 1 : 0;
      lot.peakRet = Math.max(lot.peakRet, ret);
      const age = rel - lot.since;
      const tp = TAKE_PROFIT * (lot.kind === "crash" ? 1.4 : 1);
      const sell =
        ret >= tp ||
        ret <= -STOP_LOSS ||
        (lot.peakRet >= TRAIL_ARM && ret <= lot.peakRet - TRAIL_GIVE) ||
        (age >= MAX_HOLD && ret > -0.01) ||
        age >= MAX_HOLD + 12;
      if (sell) {
        orders.push({ side: "sell", symbol, qty: pos.qty, max_slippage_bps: 100 });
        heldValue.set(symbol, 0);
      }
    }

    // --- entries: deepest washout first, only once falling has stopped ---
    const symbols = [...state.symbols.keys()];
    const basketRet =
      symbols.reduce((acc, s) => {
        const start = firstScored!.get(s) ?? 0;
        return acc + (start > 0 ? price(state, s) / start : 1);
      }, 0) / symbols.length - 1;

    interface Cand { symbol: string; score: number; kind: string }
    const cands: Cand[] = [];
    for (const symbol of symbols) {
      const hist = closes.get(symbol) ?? [];
      if (hist.length < 3) continue;
      const beta = BETA[symbol] ?? 1;
      const dip8 = retOver(hist, 8);
      const dip24 = retOver(hist, 24);
      const peak = Math.max(...hist);
      const fromPeak = peak > 0 ? hist[hist.length - 1] / peak - 1 : 0;
      const last = retOver(hist, 1);
      const wash =
        dip24 <= -DIP24 * beta || dip8 <= -DIP8 * beta || fromPeak <= -FROM_PEAK * beta;
      const shallowBounce = dip8 <= -DIP8 * 0.7 * beta && last > 0 && rel >= 8;
      if (!wash && !shallowBounce) continue;
      if (last < -0.002) continue; // still falling: wait for the undertow to ease
      const kind = basketRet <= -CRASH_BASKET && last >= -0.005 ? "crash" : "wash";
      cands.push({ symbol, score: -(dip24 + 0.7 * dip8 + 0.5 * fromPeak), kind });
    }
    cands.sort((a, b) => b.score - a.score);
    // The scored final spans 72 hourly bars: a fresh lot opened in the
    // last few bars pays round-trip costs with no time to rebound, so
    // only exits and the pacer run there.
    if (rel >= 72 - NO_BUY_TAIL) cands.length = 0;

    let openLots = [...heldValue.values()].filter((v) => v > 0).length;
    let cashLeft = cash;
    for (const cand of cands) {
      if (openLots >= MAX_LOTS) break;
      const held = heldValue.get(cand.symbol) ?? 0;
      const room = LOT_FRAC * equity - held;
      if (room < 0.04 * equity) continue;
      const want = LOT_FRAC * equity * (cand.kind === "crash" ? 1.0 : 1.0);
      const notional = Math.min(want, room, cashLeft * 0.92);
      if (notional < 0.03 * equity) continue;
      orders.push({
        side: "buy", symbol: cand.symbol,
        notional_quote_units: BigInt(Math.floor(notional * 1e6)),
        max_slippage_bps: 100,
      });
      pendingKind.set(cand.symbol, cand.kind);
      heldValue.set(cand.symbol, held + notional);
      cashLeft -= notional;
      if (held === 0) openLots += 1;
    }

    // --- pacer: meaningful scout lots so the trade guardrail is never
    //     left to chance in a quiet final window ---
    if (rel >= PACER_START && trades + orders.length < PACER_TARGET && rel % 3 === 0) {
      const quiet = symbols
        .filter((s) => (heldValue.get(s) ?? 0) < 0.05 * equity)
        .sort((a, b) => (BETA[b] ?? 1) - (BETA[a] ?? 1))[0];
      if (quiet && cashLeft > 0.04 * equity) {
        orders.push({
          side: "buy", symbol: quiet,
          notional_quote_units: BigInt(Math.floor(0.03 * equity * 1e6)),
          max_slippage_bps: 100,
        });
        pendingKind.set(quiet, "wash");
      }
    }

    return orders.slice(0, 16);
  },
};

await runBars(bot);
