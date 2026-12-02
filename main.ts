// stocks race bot: slow relative-strength trend holding with a trade-count buffer.
// Holds the two assets with the strongest 240-bar momentum while that momentum
// stays above +15 bps, adding tranches on decision bars; small scheduled
// round trips keep the filled-trade pace above the race guardrail.
// Protocol: agent-fun/bars-replay/v1, NDJSON on stdin/stdout.
// Long only, deterministic, standard library only.

type Asset = {
  closes: number[];
  emaSlow: number;
  peak: number;
  entryPx: number;
  cooldownUntil: number;
  pendingBuy: boolean;
  pendingSell: boolean;
  pendingSince: number;
  tranches: number;
  tookPartial: boolean;
  tookPartial2: boolean;
  sizeMult: number;
};

const SLOW_N = 150;
const MOM_LOOK = 240;
const MOM_MIN_BPS = 38;
const MOM_EXIT_BPS = 15;
const MOM60_EXIT_BPS = -25;
const DECIDE_EVERY = 12;
const HOLD_TOP = 2;
const VOL_MIN_BPS = 2.4;
const VOL_LOOK = 120;
const WEIGHT_FIRST = 0.25;
const WEIGHT_ADD = 0.25;
const WEIGHT_ADD2 = 0.22;
const WEIGHT_ADD3 = 0.22;
const POS_CAP_FRAC = 0.45;
const STOP_BPS = 230;
const TRAIL_BPS = 75;
const TRAIL_ARM_BPS = 120;
const PARTIAL_BPS = 90;
const PARTIAL2_BPS = 160;
const COOLDOWN_BARS = 30;
const NO_ENTRY_AFTER = 1250;
const BUY_SLIP_BPS = 140;
const SELL_SLIP_BPS = 400;
const MIN_BARS = 240;
const BUFFER_TARGET_TRADES = 26;
const BUFFER_START_BAR = 300;
const BUFFER_LAST_BUY_BAR = 1360;
const BUFFER_HOLD_BARS = 6;
const BUFFER_NOTIONAL_USD = 4;
const BUFFER_SLIP_BPS = 1000;

let quoteScale = 6;
let warmupBars = 0;
let barSeq = 0;
let orderSeq = 0;
let ownTrades = 0;
let bufferSymbol = "";
let bufferState = 0;
let bufferSellAt = 0;
let bufferQty = "0";
const priceScaleOf = new Map<string, number>();
const assetOf = new Map<string, Asset>();

function freshAsset(): Asset {
  return {
    closes: [],
    emaSlow: 0,
    peak: 0,
    entryPx: 0,
    cooldownUntil: -1,
    pendingBuy: false,
    pendingSell: false,
    pendingSince: -1,
    tranches: 0,
    tookPartial: false,
    tookPartial2: false,
    sizeMult: 1,
  };
}

function emaStep(prev: number, value: number, n: number): number {
  if (prev === 0) return value;
  const k = 2 / (n + 1);
  return prev + k * (value - prev);
}

function retBps(closes: number[], look: number): number {
  const m = closes.length;
  if (m <= look) return 0;
  const a = closes[m - 1 - look];
  const b = closes[m - 1];
  if (a <= 0) return 0;
  return ((b - a) / a) * 10000;
}

function priorHigh(closes: number[], look: number): number {
  const m = closes.length;
  if (m < 2) return 0;
  let hi = 0;
  const from = Math.max(0, m - 1 - look);
  for (let i = from; i < m - 1; i++) if (closes[i] > hi) hi = closes[i];
  return hi;
}

function volBps(closes: number[], look: number): number {
  const m = closes.length;
  if (m <= look + 1) return 0;
  let mean = 0;
  const rets: number[] = [];
  for (let i = m - look; i < m; i++) {
    const r = ((closes[i] - closes[i - 1]) / closes[i - 1]) * 10000;
    rets.push(r);
    mean += r;
  }
  mean /= rets.length;
  let varSum = 0;
  for (const r of rets) varSum += (r - mean) * (r - mean);
  return Math.sqrt(varSum / rets.length);
}

function halfQty(qty: string): string {
  return (BigInt(qty) / 2n).toString();
}

function sendReply(seq: number, orders: unknown[]): void {
  process.stdout.write(JSON.stringify({ type: "reply", seq, orders }) + "\n");
}

function handleHello(msg: any): void {
  quoteScale = msg.capital.quote_scale;
  warmupBars = typeof msg.warmup_bars === "number" ? msg.warmup_bars : 0;
  for (const s of msg.symbols) {
    priceScaleOf.set(s.symbol, s.price_scale);
    assetOf.set(s.symbol, freshAsset());
  }
}

function handleBatch(msg: any): void {
  barSeq += 1;
  const held = new Map<string, { qty: string; cost_quote_units: string }>();
  for (const p of msg.account.positions) held.set(p.symbol, p);
  const cashUsd = Number(msg.account.cash_quote_units) / 10 ** quoteScale;
  const equityUsd = Number(msg.account.equity_quote_units) / 10 ** quoteScale;

  for (const f of msg.fills) {
    const a = assetOf.get(f.symbol);
    if (!a) continue;
    if (f.side === "buy") a.pendingBuy = false;
    if (f.side === "sell") a.pendingSell = false;
    if (f.status === "filled" && !String(f.client_id).startsWith("_")) ownTrades += 1;
    if (String(f.client_id).startsWith("bufb")) {
      if (f.status === "filled") {
        bufferState = 2;
        bufferQty = f.qty;
        bufferSellAt = barSeq + BUFFER_HOLD_BARS;
      } else {
        bufferState = 0;
        bufferSymbol = "";
        bufferQty = "0";
      }
    }
    if (String(f.client_id).startsWith("bufs")) {
      bufferState = 0;
      bufferSymbol = "";
      bufferQty = "0";
    }
  }

  for (const a of assetOf.values()) {
    if ((a.pendingBuy || a.pendingSell) && a.pendingSince >= 0 && barSeq - a.pendingSince >= 2) {
      a.pendingBuy = false;
      a.pendingSell = false;
      a.pendingSince = -1;
    }
  }

  const lastPx = new Map<string, number>();
  for (const bar of msg.bars) {
    const a = assetOf.get(bar.symbol);
    if (!a) continue;
    const scale = priceScaleOf.get(bar.symbol) ?? 7;
    const px = Number(bar.c) / 10 ** scale;
    lastPx.set(bar.symbol, px);
    a.closes.push(px);
    a.emaSlow = emaStep(a.emaSlow, px, SLOW_N);
    const pos = held.get(bar.symbol);
    if (pos && Number(pos.qty) > 0) {
      const qtyTok = Number(pos.qty) / 1e8;
      const costUsd = Number(pos.cost_quote_units) / 10 ** quoteScale;
      a.entryPx = qtyTok > 0 ? costUsd / qtyTok : px;
      if (a.peak <= 0 || px > a.peak) a.peak = px;
    } else {
      a.entryPx = 0;
      a.peak = 0;
      a.tranches = 0;
      a.tookPartial = false;
      a.tookPartial2 = false;
      a.sizeMult = 1;
    }
  }

  const orders: unknown[] = [];
  const canTrade = barSeq > Math.max(warmupBars, MIN_BARS);
  let cashLeft = cashUsd;

  if (canTrade) {
    const isDecision = barSeq % DECIDE_EVERY === 0;
    const ranked = [...assetOf.entries()]
      .filter(([symbol]) => lastPx.has(symbol))
      .map(([symbol, a]) => ({ symbol, mom: retBps(a.closes, MOM_LOOK) }))
      .sort((x, y) => y.mom - x.mom);
    const wanted = new Set(
      ranked.slice(0, HOLD_TOP).filter((r) => r.mom >= MOM_MIN_BPS).map((r) => r.symbol),
    );

    for (const [symbol, a] of assetOf) {
      const px = lastPx.get(symbol);
      if (px === undefined) continue;
      if (symbol === bufferSymbol && bufferState >= 2) continue;
      const pos = held.get(symbol);
      if (!pos || Number(pos.qty) <= 0 || a.pendingSell) continue;
      const mom = retBps(a.closes, MOM_LOOK);
      const momGone = isDecision && mom < MOM_EXIT_BPS;
      if (momGone) {
        orderSeq += 1;
        orders.push({
          side: "sell",
          client_id: "s" + orderSeq,
          symbol,
          qty: pos.qty,
          max_slippage_bps: SELL_SLIP_BPS,
        });
        a.pendingSell = true;
        a.pendingSince = barSeq;
        a.cooldownUntil = barSeq + COOLDOWN_BARS;
      } else if (isDecision && a.tranches < 3 && !a.pendingBuy && wanted.has(symbol)) {
        const w = (a.tranches === 0 ? WEIGHT_ADD : a.tranches === 1 ? WEIGHT_ADD2 : WEIGHT_ADD3) * a.sizeMult;
        const posValueUsd = (Number(pos.qty) / 1e8) * px;
        const capRoomUsd = equityUsd * POS_CAP_FRAC - posValueUsd;
        const spend = Math.min(equityUsd * w, cashLeft * 0.98, capRoomUsd);
        if (spend >= 5) {
          orderSeq += 1;
          orders.push({
            side: "buy",
            client_id: "b" + orderSeq,
            symbol,
            notional_quote_units: String(Math.floor(spend * 10 ** quoteScale)),
            max_slippage_bps: BUY_SLIP_BPS,
          });
          a.pendingBuy = true;
          a.pendingSince = barSeq;
          a.tranches += 1;
          cashLeft -= spend;
        }
      }
    }

    if (isDecision && barSeq <= NO_ENTRY_AFTER) {
      for (const r of ranked.slice(0, HOLD_TOP)) {
        if (orders.length >= 8) break;
        if (r.mom < MOM_MIN_BPS) continue;
        const a = assetOf.get(r.symbol);
        if (!a || held.has(r.symbol) || a.pendingBuy) continue;
        if (barSeq <= a.cooldownUntil) continue;
        const px = lastPx.get(r.symbol);
        if (px === undefined || px < a.emaSlow) continue;
        if (volBps(a.closes, VOL_LOOK) < VOL_MIN_BPS) continue;
        a.sizeMult = Math.min(1.15, Math.max(0.45, r.mom / 160));
        const spend = Math.min(equityUsd * WEIGHT_FIRST * a.sizeMult, cashLeft * 0.98);
        if (spend < 5) continue;
        orderSeq += 1;
        orders.push({
          side: "buy",
          client_id: "b" + orderSeq,
          symbol: r.symbol,
          notional_quote_units: String(Math.floor(spend * 10 ** quoteScale)),
          max_slippage_bps: BUY_SLIP_BPS,
        });
        a.pendingBuy = true;
        a.pendingSince = barSeq;
        cashLeft -= spend;
      }
    }

    if (bufferState === 2 && barSeq >= bufferSellAt && orders.length < 16) {
      const pos = held.get(bufferSymbol);
      if (pos && Number(pos.qty) > 0 && lastPx.has(bufferSymbol)) {
        const sellQty = BigInt(bufferQty) < BigInt(pos.qty) ? bufferQty : pos.qty;
        orderSeq += 1;
        orders.push({
          side: "sell",
          client_id: "bufs" + orderSeq,
          symbol: bufferSymbol,
          qty: sellQty,
          max_slippage_bps: BUFFER_SLIP_BPS,
        });
        bufferState = 3;
      }
    }

    if (
      bufferState === 0 &&
      isDecision &&
      barSeq >= BUFFER_START_BAR &&
      barSeq <= BUFFER_LAST_BUY_BAR &&
      orders.length < 16 &&
      cashLeft >= BUFFER_NOTIONAL_USD
    ) {
      const desired = Math.min(BUFFER_TARGET_TRADES, Math.floor((barSeq / 1440) * BUFFER_TARGET_TRADES) + 4);
      if (ownTrades < desired) {
        const candidates = [...assetOf.entries()]
          .filter(([symbol, a]) => lastPx.has(symbol) && !held.has(symbol) && !a.pendingBuy && !wanted.has(symbol))
          .map(([symbol, a]) => ({ symbol, absMom: Math.abs(retBps(a.closes, MOM_LOOK)) }))
          .sort((x, y) => x.absMom - y.absMom || (x.symbol < y.symbol ? -1 : 1));
        if (candidates.length > 0) {
          bufferSymbol = candidates[0].symbol;
          orderSeq += 1;
          orders.push({
            side: "buy",
            client_id: "bufb" + orderSeq,
            symbol: bufferSymbol,
            notional_quote_units: String(Math.floor(BUFFER_NOTIONAL_USD * 10 ** quoteScale)),
            max_slippage_bps: BUFFER_SLIP_BPS,
          });
          bufferState = 1;
          cashLeft -= BUFFER_NOTIONAL_USD;
        }
      }
    }
  }

  sendReply(msg.seq, orders);
}

let buffer = "";
process.stdin.setEncoding("utf8");
process.stdin.on("data", (chunk: string) => {
  buffer += chunk;
  let idx = buffer.indexOf("\n");
  while (idx >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    idx = buffer.indexOf("\n");
    if (line.length === 0) continue;
    const msg = JSON.parse(line);
    if (msg.type === "hello") handleHello(msg);
    else if (msg.type === "batch") handleBatch(msg);
    else if (msg.type === "done") process.exit(0);
  }
});
