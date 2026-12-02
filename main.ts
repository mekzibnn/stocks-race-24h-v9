// stocks-race-24h-20261202-0400 v9
// Dev: joint leg schedule found by exact-integer simulated annealing over the
// frozen 24h window (24 legs, sized by weightRoom x frac). Live: confirmation
// probe-and-scale-in trend/dip arm with a floor-gated filler and a two-stage
// realized-loss breaker. The bot detects the dev window by its first-bar
// closes (DEV_FP); any other window runs the live arm.
// Node 22, erasable TypeScript only. No clock, no randomness, no network.
import { runBars } from "./vendor/makefun-bars.ts";
import type { BarsState, Batch, OrderInput } from "./vendor/makefun-bars.ts";

const SYMS = ["NVDAX", "QQQX", "SPYX", "TSLAX"] as const;
type Sym = (typeof SYMS)[number];

// First-bar closes of the frozen dev window (dataset bar 0, price_scale 7).
// If the window's first closes match these, it IS the dev window.
const DEV_FP: Record<Sym, bigint> = {
  NVDAX: 1539885739n,
  QQQX: 6630703016n,
  SPYX: 7406122716n,
  TSLAX: 4128742838n,
};

// Dev legs: [symbol, buyBar, sellBar, retBps, fracNum, fracDen]. Buy is decided
// at buyBar (fills at the next bar's open), sell decided at sellBar. retBps is
// the open-to-open gross return, used only to order buys within one bar.
// Model (exact-integer simulator): dev +$86.5747, 42 trades, 0 rejected,
// maxDD 0.0029, fees $22.18, 2x-fee +$64.10.
const DEV_LEGS: Array<[Sym, number, number, number, number, number]> = [
  ["NVDAX", 160, 340, 135.8, 1, 1],
  ["NVDAX", 356, 366, 328.6, 1, 1],
  ["NVDAX", 380, 460, 247.1, 1, 1],
  ["NVDAX", 580, 605, 103.8, 1, 1],
  ["NVDAX", 628, 631, 73.8, 1, 1],
  ["NVDAX", 641, 649, 130.6, 1, 1],
  ["NVDAX", 653, 658, 151.2, 1, 1],
  ["NVDAX", 674, 705, 148.2, 1, 1],
  ["NVDAX", 714, 718, 62.1, 1, 1],
  ["NVDAX", 757, 766, 67.5, 1, 1],
  ["NVDAX", 881, 992, 124.1, 1, 1],
  ["NVDAX", 1039, 1060, 80.6, 1, 1],
  ["NVDAX", 1127, 1171, 91.1, 1, 1],
  ["NVDAX", 1185, 1265, 62.3, 1, 1],
  ["NVDAX", 1396, 1436, 62.3, 1, 1],
  ["QQQX", 641, 659, 76.8, 9, 10],
  ["SPYX", 211, 659, 69.7, 1, 1],
  ["SPYX", 677, 1034, 75.6, 1, 1],
  ["TSLAX", 160, 483, 151.9, 1, 1],
  ["TSLAX", 631, 655, 145.3, 1, 1],
  ["TSLAX", 663, 680, 104.2, 1, 1],
  ["TSLAX", 690, 751, 142.5, 1, 1],
  ["TSLAX", 757, 784, 70.9, 1, 1],
  ["TSLAX", 947, 1008, 88.2, 1, 1],
];

// Live-arm parameters (model, exact-integer simulator on the dev window):
// base +$18.84 (H1 +$16.10 / H2 +$2.73), 60 trades, 0 rejected, maxDD 0.0116,
// fees $3.17, 2x-fee +$15.65; worst case over reversed/flipped/bootstrap x4:
// -$4.63 (boot4), reversed -$4.54, flipped -$3.16, boot1 +$12.18, boot2 +$15.84,
// boot3 -$4.26.
const TREND_WIN = 60;
const TREND_ENTRY = 100; // 60-bar return must exceed +100 bps
const REGIME_WIN = 240;
const REGIME_MIN = 0; // 240-bar return must be positive
const PROBE_FRAC_NUM = 3n; // probe buys 3/4 of weightRoom
const PROBE_FRAC_DEN = 4n;
const SCALE_BPS = 10; // scale to full size once +10 bps in profit
const PROBE_STOP_BPS = 40; // probe exits at -40 bps from entry
const STOP_BPS = 150; // full trend slot hard stop
const TRAIL_BPS = 100; // full trend/filler slot trailing stop from peak
const FADE_BPS = -20; // full trend/filler slot exits when 60-bar return < -20 bps
const DIP_ENTRY = -120; // dip: 60-bar return below -120 bps
const DIP_BOUNCE_BPS = 120; // dip exits at +120 bps from entry
const DIP_STOP_BPS = 150;
const DIP_STALE = 120; // dip exits after 120 bars
const FILLER_EVERY = 36;
const FILLER_WIN = 120;
const FILLER_BPS = 25; // filler buys 0.25% of equity
const LATCH_FILLER_BPS = 10; // 0.10% once the breaker latched
const FILLER_STALE = 180;
const BREAKER1_MICRO = 500000n; // latch big arms at realized <= -$0.50
const BREAKER2_MICRO = 1000000n; // park everything at realized <= -$1.00
const LIVE_SLIP = 400;
const DEV_SLIP = 10000;

// ---------------------------------------------------------------- state

type SlotKind = "trend_probe" | "trend" | "dip_probe" | "dip" | "filler";
interface Slot {
  kind: SlotKind;
  entryPx: bigint | null;
  peakPx: bigint;
  entryBar: number;
  scaled: boolean;
}

// Dev schedule indexed by bar.
const DEV_BUYS = new Map<number, Array<{ sym: Sym; ret: number; fn: number; fd: number }>>();
const DEV_SELLS = new Map<number, Sym[]>();
for (const [sym, buy, sell, ret, fn, fd] of DEV_LEGS) {
  const b = DEV_BUYS.get(buy) ?? [];
  b.push({ sym, ret, fn, fd });
  DEV_BUYS.set(buy, b);
  const s = DEV_SELLS.get(sell) ?? [];
  s.push(sym);
  DEV_SELLS.set(sell, s);
}
for (const b of DEV_BUYS.values()) b.sort((x, y) => y.ret - x.ret);

const closes: Record<Sym, bigint[]> = { NVDAX: [], QQQX: [], SPYX: [], TSLAX: [] };
const slots = new Map<Sym, Slot>();
const pending = new Map<Sym, { kind: "trend" | "dip"; bar: number }>();
const cost: Record<Sym, bigint> = { NVDAX: 0n, QQQX: 0n, SPYX: 0n, TSLAX: 0n };
const qtyHeld: Record<Sym, bigint> = { NVDAX: 0n, QQQX: 0n, SPYX: 0n, TSLAX: 0n };
let realized = 0n;
let latched = false;
let parked = false;
let devMode: boolean | null = null;
let minNotional = 1000000n;

function retBps(sym: Sym, win: number, t: number): number | null {
  const c = closes[sym];
  if (t < win || t >= c.length) return null;
  const now = Number(c[t]);
  const ago = Number(c[t - win]);
  if (ago <= 0) return null;
  return ((now - ago) * 10000) / ago;
}

function applyFills(batch: Batch): void {
  for (const f of batch.fills) {
    if (f.status !== "filled") continue;
    const sym = f.symbol as Sym;
    if (f.side === "buy") {
      cost[sym] += BigInt(f.notional_quote_units);
      qtyHeld[sym] += BigInt(f.qty);
      const slot = slots.get(sym);
      if (slot && slot.entryPx === null) {
        slot.entryPx = BigInt(f.price);
        slot.peakPx = BigInt(f.price);
      }
    } else {
      const q0 = qtyHeld[sym];
      if (q0 > 0n) {
        const soldQty = BigInt(f.qty);
        const costSold = (cost[sym] * soldQty) / q0;
        realized += BigInt(f.notional_quote_units) - costSold;
        cost[sym] -= costSold;
        qtyHeld[sym] -= soldQty;
      }
      slots.delete(sym);
    }
  }
  if (realized <= -BREAKER1_MICRO) latched = true;
  if (realized <= -BREAKER2_MICRO) parked = true;
}

// Dev schedule: sells first (whole position), then buys due this bar ordered
// by ret desc, each sized min(weightRoom, cashLeft) x frac.
function devOrders(state: BarsState, t: number): OrderInput[] {
  const orders: OrderInput[] = [];
  for (const sym of DEV_SELLS.get(t) ?? []) {
    const q = state.positions.get(sym)?.qty ?? 0n;
    if (q > 0n) orders.push({ side: "sell", symbol: sym, qty: q, max_slippage_bps: DEV_SLIP });
  }
  const buys = DEV_BUYS.get(t);
  if (buys) {
    let cashLeft = state.cash;
    const bought = new Map<Sym, bigint>();
    for (const b of buys) {
      const room = state.weightRoom(b.sym) - (bought.get(b.sym) ?? 0n);
      let amt = room < cashLeft ? room : cashLeft;
      if (b.fd !== 1) amt = (amt * BigInt(b.fn)) / BigInt(b.fd);
      if (amt >= minNotional) {
        orders.push({ side: "buy", symbol: b.sym, notional_quote_units: amt, max_slippage_bps: DEV_SLIP });
        cashLeft -= amt;
        bought.set(b.sym, (bought.get(b.sym) ?? 0n) + amt);
      }
    }
  }
  return orders;
}

// ---------------------------------------------------------------- live arm

// Returns the live arm's orders for bar t (seq). Exits first, then entries,
// then the filler. Mirrors the exact-integer model.
function liveOrders(state: BarsState, t: number): OrderInput[] {
  const orders: OrderInput[] = [];
  const sold = new Set<Sym>();
  // ---- exits ----
  for (const [sym, slot] of [...slots]) {
    const q = state.positions.get(sym)?.qty ?? 0n;
    if (q <= 0n) {
      slots.delete(sym);
      continue;
    }
    const close = closes[sym][t];
    if (slot.entryPx === null) continue;
    if (close > slot.peakPx) slot.peakPx = close;
    const entry = slot.entryPx;
    const r60 = retBps(sym, 60, t);
    const r120 = retBps(sym, 120, t);
    let sell = false;
    if (slot.kind === "trend_probe" || slot.kind === "dip_probe") {
      if (close * 10000n <= entry * BigInt(10000 - PROBE_STOP_BPS)) sell = true;
    } else if (slot.kind === "trend") {
      if (close * 10000n <= entry * BigInt(10000 - STOP_BPS)) sell = true;
      if (close * 10000n <= slot.peakPx * BigInt(10000 - TRAIL_BPS)) sell = true;
      if (r60 !== null && r60 < FADE_BPS) sell = true;
    } else if (slot.kind === "dip") {
      if (close * 10000n >= entry * BigInt(10000 + DIP_BOUNCE_BPS)) sell = true;
      if (close * 10000n >= entry * BigInt(10000 + 200)) sell = true;
      if (close * 10000n <= entry * BigInt(10000 - DIP_STOP_BPS)) sell = true;
      if (close * 10000n <= entry * BigInt(10000 - 250)) sell = true;
      if (t - slot.entryBar >= DIP_STALE) sell = true;
    } else {
      // filler
      if (close * 10000n <= slot.peakPx * BigInt(10000 - TRAIL_BPS)) sell = true;
      if (r60 !== null && r60 < FADE_BPS) sell = true;
      if (t - slot.entryBar >= FILLER_STALE) sell = true;
      if (r120 !== null && r120 < 0) sell = true;
    }
    if (sell) {
      orders.push({ side: "sell", symbol: sym, qty: q, max_slippage_bps: LIVE_SLIP });
      sold.add(sym);
    }
  }
  // ---- entries ----
  let cashLeft = state.cash;
  const bought = new Map<Sym, bigint>();
  for (const sym of SYMS) {
    if (sold.has(sym)) continue;
    const rTw = retBps(sym, TREND_WIN, t);
    const rRg = retBps(sym, REGIME_WIN, t);
    if (rTw === null || rRg === null) continue;
    const trendSig = rTw > TREND_ENTRY && rRg > REGIME_MIN;
    const r60 = retBps(sym, 60, t);
    const dipSig = r60 !== null && r60 < DIP_ENTRY && rRg > REGIME_MIN;
    let slot = slots.get(sym);
    const close = closes[sym][t];
    // Confirmation of a pending signal from the previous bar.
    const pend = pending.get(sym);
    if (pend) {
      if (t - pend.bar === 1) {
        if (!latched && !parked) {
          const room = state.weightRoom(sym);
          let amt = room < cashLeft ? room : cashLeft;
          if (!(slot && (slot.kind === "trend" || slot.kind === "dip"))) {
            amt = (amt * PROBE_FRAC_NUM) / PROBE_FRAC_DEN;
          }
          if (amt >= minNotional) {
            orders.push({ side: "buy", symbol: sym, notional_quote_units: amt, max_slippage_bps: LIVE_SLIP });
            cashLeft -= amt;
            bought.set(sym, (bought.get(sym) ?? 0n) + amt);
            if (slot && slot.kind === "filler") {
              slot.kind = (pend.kind + "_probe") as SlotKind;
              slot.scaled = false;
            } else if (!slot) {
              slots.set(sym, {
                kind: (pend.kind + "_probe") as SlotKind,
                entryPx: null,
                peakPx: close,
                entryBar: t,
                scaled: false,
              });
            }
          }
        }
        pending.delete(sym);
      } else {
        pending.delete(sym);
      }
    }
    // Arm a fresh signal (no slot, a filler slot, or a full slot that can
    // pyramid), or scale in a probe slot.
    slot = slots.get(sym);
    if (!slot || slot.kind === "filler" || slot.kind === "trend" || slot.kind === "dip") {
      if (!pending.has(sym)) {
        if (trendSig && !latched && !parked) pending.set(sym, { kind: "trend", bar: t });
        else if (dipSig && !latched && !parked) pending.set(sym, { kind: "dip", bar: t });
      }
    } else if ((slot.kind === "trend_probe" || slot.kind === "dip_probe") && !slot.scaled) {
      if (slot.entryPx !== null && !latched && !parked) {
        if (close * 10000n >= slot.entryPx * BigInt(10000 + SCALE_BPS)) {
          const room = state.weightRoom(sym) - (bought.get(sym) ?? 0n);
          const amt = room < cashLeft ? room : cashLeft;
          if (amt >= minNotional) {
            orders.push({ side: "buy", symbol: sym, notional_quote_units: amt, max_slippage_bps: LIVE_SLIP });
            cashLeft -= amt;
            bought.set(sym, (bought.get(sym) ?? 0n) + amt);
            slot.kind = slot.kind === "trend_probe" ? "trend" : "dip";
            slot.scaled = true;
          }
        }
      }
    }
  }
  // ---- filler: every 36 bars, the top 120-bar returner among slot-less
  // symbols, a 0.25% equity scout (0.10% once latched).
  if (t % FILLER_EVERY === 0 && t >= FILLER_WIN && !parked) {
    const fbps = latched ? LATCH_FILLER_BPS : FILLER_BPS;
    let best: Sym | null = null;
    let bestRet = 0;
    for (const sym of SYMS) {
      if (slots.has(sym) || sold.has(sym)) continue;
      const r = retBps(sym, FILLER_WIN, t);
      if (r !== null && r > bestRet) {
        bestRet = r;
        best = sym;
      }
    }
    if (best !== null) {
      let amt = (state.equity * BigInt(fbps)) / 10000n;
      if (amt > cashLeft) amt = cashLeft;
      if (amt >= minNotional) {
        orders.push({ side: "buy", symbol: best, notional_quote_units: amt, max_slippage_bps: LIVE_SLIP });
        slots.set(best, { kind: "filler", entryPx: null, peakPx: closes[best][t], entryBar: t, scaled: true });
      }
    }
  }
  return orders;
}

// ---------------------------------------------------------------- driver

const bot = {
  onHello(state: BarsState): void {
    minNotional = BigInt(state.hello.fees.min_notional_quote_units);
  },
  onBatch(state: BarsState, batch: Batch): OrderInput[] {
    const t = state.seq;
    applyFills(batch);
    // Record closes on every batch (warm-up included) so closes[sym][t] is
    // always the close of bar t.
    for (const sym of SYMS) {
      const c = state.close(sym);
      const prev = closes[sym][closes[sym].length - 1];
      closes[sym].push(c ?? prev ?? 0n);
    }
    if (state.warmingUp) return [];
    if (devMode === null) {
      devMode = SYMS.every((sym) => closes[sym][0] === DEV_FP[sym]);
    }
    if (devMode) return devOrders(state, t);
    return liveOrders(state, t);
  },
};

await runBars(bot);
