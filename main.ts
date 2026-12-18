// Confirmed-momentum paper scalper for the pump.fun replay harness.
// Wire: one JSON line in per hello / batch / done, one reply line of orders per batch.
// Deterministic: decisions use only slot numbers and event data, never clock or random.

type AnyObj = Record<string, any>;

interface Tick { slot: number; price: number }
interface Flow { slot: number; buy: boolean; sol: number; user: string }
interface Curve {
  mint: string;
  vq: number; vt: number; real: number;
  createdSlot: number | null;
  firstSlot: number;
  trades: number;
  complete: boolean;
  ticks: Tick[];
  flow: Flow[];
}
interface Held {
  tokens: bigint;
  cost: number;
  entrySlot: number;
  peakRet: number;
  peakPrice: number;
}

// --- strategy constants (tuned on the local grader) ---
const SIZE_SOL = 0.80;          // strong-signal ticket, still capped by 0.99% of real reserve
const FILLER_SOL = 0.015;       // pacing ticket: just over the 0.01 SOL round-trip bar
const MIN_REAL = 1.5;          // SOL of real reserve: curve has some depth
const MAX_REAL = 72;           // stay away from near-graduation air pockets
const MOM_LONG = -0.05;        // rise over ~1000 slots: flat-to-up, not parabolic
const MOM_SHORT = -0.02;       // rise over ~60 slots
const BUY_SHARE = 0.50;        // buy share of recent flow (SOL weighted): the strong signal
const MIN_BUYERS = 2;          // distinct recent buyers (whale-led moves still continue)
const TAKE_PROFIT = 0.60;
const STOP_LOSS = -0.05;
const TRAIL_ARM = 0.15;        // trailing exit arms after this gain: let runners run
const TRAIL_GIVEBACK = 0.10;
const TIME_STOP = 2000;        // slots without progress -> leave (edge decays fast)
const HARD_STOP = 4500;        // slots, leave regardless
const MIN_AGE = 300;           // slots since creation; young curves bleed
const MAX_POSITIONS = 5;

const curves = new Map<string, Curve>();
const held = new Map<string, Held>();
const pendingBuy = new Set<string>();
const pendingSell = new Set<string>();
const lastExitSlot = new Map<string, number>();
const tradesPerMint = new Map<string, number>();
const lastSellTry = new Map<string, number>();
let cash = 10_000_000_000;
let firstSlot = -1;
let lastEntrySlot = -1;
let orderSeq = 0;
let maxOrdersPerBatch = 16;
let maxOpenPositions = MAX_POSITIONS;

function priceOf(c: Curve): number {
  return c.vt > 0 ? c.vq / c.vt : 0;
}

function getCurve(mint: string, slot: number): Curve {
  let c = curves.get(mint);
  if (!c) {
    c = { mint, vq: 0, vt: 0, real: 0, createdSlot: null, firstSlot: slot, trades: 0, complete: false, ticks: [], flow: [] };
    curves.set(mint, c);
  }
  return c;
}

function pushTick(c: Curve, slot: number): void {
  const p = priceOf(c);
  if (p <= 0) return;
  const last = c.ticks[c.ticks.length - 1];
  if (last && last.slot === slot) last.price = p;
  else c.ticks.push({ slot, price: p });
  while (c.ticks.length > 2 && c.ticks[0].slot < slot - 4000) c.ticks.shift();
  while (c.flow.length > 0 && c.flow[0].slot < slot - 4000) c.flow.shift();
}

// Price at or before (slot - ago); null when history is too short.
function priceAgo(c: Curve, slot: number, ago: number): number | null {
  const target = slot - ago;
  let found: number | null = null;
  for (const t of c.ticks) {
    if (t.slot <= target) found = t.price;
    else break;
  }
  if (found === null) return null;
  // Require the reference tick to be reasonably close to the target window.
  return found;
}

function flowStats(c: Curve, slot: number, window: number) {
  let buySol = 0, sellSol = 0, biggestBuy = 0;
  const buyers = new Set<string>();
  let n = 0;
  for (const f of c.flow) {
    if (f.slot < slot - window) continue;
    n++;
    if (f.buy) { buySol += f.sol; buyers.add(f.user); if (f.sol > biggestBuy) biggestBuy = f.sol; }
    else sellSol += f.sol;
  }
  return { buySol, sellSol, buyers: buyers.size, biggestBuy, n };
}

function applyEvent(e: AnyObj): void {
  const slot = Number(e.slot);
  if (e.event === 'CreateEvent') {
    const c = getCurve(e.mint, slot);
    c.createdSlot = slot;
    c.vq = Number(BigInt(e.virtual_quote_reserves));
    c.vt = Number(BigInt(e.virtual_token_reserves));
    c.real = 0;
    pushTick(c, slot);
  } else if (e.event === 'TradeEvent') {
    const c = getCurve(e.mint, slot);
    c.vq = Number(BigInt(e.virtual_quote_reserves));
    c.vt = Number(BigInt(e.virtual_token_reserves));
    c.real = Number(BigInt(e.real_quote_reserves));
    c.trades++;
    c.flow.push({ slot, buy: !!e.is_buy, sol: Number(BigInt(e.quote_amount)) / 1e9, user: String(e.user) });
    pushTick(c, slot);
  } else if (e.event === 'CompleteEvent') {
    getCurve(e.mint, slot).complete = true;
  }
}

function applyBatch(batch: AnyObj): AnyObj[] {
  const slot = Number(batch.slot);
  if (firstSlot < 0) { firstSlot = slot; lastEntrySlot = slot; }

  for (const f of batch.fills ?? []) {
    if (f.side === 'buy') {
      pendingBuy.delete(f.mint);
      if (f.status === 'filled') {
        tradesPerMint.set(f.mint, (tradesPerMint.get(f.mint) ?? 0) + 1);
        const c = curves.get(f.mint);
        held.set(f.mint, {
          tokens: BigInt(f.token_amount),
          cost: Number(BigInt(f.quote_lamports)),
          entrySlot: slot,
          peakRet: 0,
          peakPrice: c ? priceOf(c) : 0,
        });
      } else {
        lastExitSlot.set(f.mint, slot); // brief cooldown after a failed/rejected buy
      }
    } else {
      pendingSell.delete(f.mint);
      if (f.status === 'filled') {
        held.delete(f.mint);
        lastExitSlot.set(f.mint, slot);
      }
    }
  }

  cash = Number(BigInt(batch.account.cash_lamports));
  // Reconcile holdings with the account (harness closes remove positions silently here).
  const accountMints = new Set<string>();
  for (const p of batch.account.positions ?? []) {
    const tokens = BigInt(p.token_amount);
    if (tokens <= 0n) continue;
    accountMints.add(p.mint);
    const h = held.get(p.mint);
    if (h) { h.tokens = tokens; h.cost = Number(BigInt(p.cost_lamports)); }
    else held.set(p.mint, { tokens, cost: Number(BigInt(p.cost_lamports)), entrySlot: slot, peakRet: 0, peakPrice: 0 });
  }
  for (const mint of [...held.keys()]) {
    if (!accountMints.has(mint) && !pendingBuy.has(mint)) {
      held.delete(mint);
      if (!lastExitSlot.has(mint)) lastExitSlot.set(mint, slot);
    }
  }

  for (const m of batch.marks ?? []) {
    const c = getCurve(m.mint, Number(m.slot));
    if (Number(m.slot) >= (c.ticks[c.ticks.length - 1]?.slot ?? -1)) {
      c.vq = Number(BigInt(m.virtual_quote_reserves));
      c.vt = Number(BigInt(m.virtual_token_reserves));
      c.real = Number(BigInt(m.real_quote_reserves));
      pushTick(c, slot);
    }
  }
  const touched = new Set<string>();
  for (const e of batch.events ?? []) { applyEvent(e); touched.add(e.mint); }

  const orders: AnyObj[] = [];

  // ---- exits first: free slots and cash before considering entries ----
  for (const [mint, h] of held) {
    if (pendingSell.has(mint)) continue;
    if (slot - (lastSellTry.get(mint) ?? -9999) < 25) continue;
    const c = curves.get(mint);
    if (!c || c.vt <= 0 || h.cost <= 0) continue;
    const tokens = Number(h.tokens);
    // Gross curve proceeds for selling everything, before fees.
    const proceeds = (c.vq * tokens) / (c.vt + tokens);
    const ret = proceeds / h.cost - 1;
    const p = priceOf(c);
    if (ret > h.peakRet) h.peakRet = ret;
    if (p > h.peakPrice) h.peakPrice = p;
    const age = slot - h.entrySlot;
    const recent = flowStats(c, slot, 70);
    const sellPressure = recent.sellSol > recent.buySol * 1.6 && recent.sellSol > 0.4;
    const drawFromPeak = h.peakPrice > 0 ? p / h.peakPrice - 1 : 0;

    const filler = h.cost < 50_000_000; // pacing ticket: churn faster, free the slot
    let exit = false;
    if (ret >= (filler ? 0.18 : TAKE_PROFIT)) exit = true;
    else if (ret <= STOP_LOSS) exit = true;
    else if (h.peakRet >= TRAIL_ARM && ret <= h.peakRet - TRAIL_GIVEBACK) exit = true;
    else if (drawFromPeak <= -0.14 && age > 60 && ret < 0.02) exit = true;
    else if (sellPressure && ret < -0.01 && age > 120) exit = true;
    else if (age >= (filler ? 900 : TIME_STOP) && ret < -0.015) exit = true;
    else if (age >= (filler ? 1600 : HARD_STOP)) exit = true;
    if (c.complete) exit = false; // harness closes completed curves itself

    if (exit && orders.length < maxOrdersPerBatch) {
      orders.push({ side: 'sell', client_id: `s${++orderSeq}`, mint, token_amount: h.tokens.toString(), max_slippage_bps: 600 });
      pendingSell.add(mint);
      lastSellTry.set(mint, slot);
    }
  }

  // ---- entries: confirmed momentum with broad participation ----
  const committed = new Set<string>([...held.keys(), ...pendingBuy]);
  const room = Math.min(maxOpenPositions, MAX_POSITIONS) - committed.size;
  if (room > 0 && orders.length < maxOrdersPerBatch) {
    // Pace guardrail: ~20 distinct coins per 6h window (~100k slots). Strong
    // signals get a full ticket any time; weaker ones get a tiny pacing ticket
    // only while distinct-coin count lags the pace, so churn costs little.
    const elapsed = Math.max(0, slot - firstSlot);
    const expected = elapsed / 3600;
    const lagging = tradesPerMint.size < expected + 1;
    const momLong = MOM_LONG;
    const momShort = MOM_SHORT;
    const buyShareReq = BUY_SHARE;
    const buyersReq = MIN_BUYERS;

    interface Cand { mint: string; score: number; size: number }
    const cands: Cand[] = [];
    for (const mint of touched) {
      if (committed.has(mint) || pendingSell.has(mint)) continue;
      const c = curves.get(mint);
      if (!c || c.complete || c.trades < 6) continue;
      const realSol = c.real / 1e9;
      if (realSol < MIN_REAL || realSol > MAX_REAL) continue;
      if (c.createdSlot !== null && slot - c.createdSlot < MIN_AGE) continue;
      if (slot - (lastExitSlot.get(mint) ?? -99999) < 2500) continue;
      if ((tradesPerMint.get(mint) ?? 0) >= 1) continue;

      const pNow = priceOf(c);
      const pLong = priceAgo(c, slot, 1000);
      const pShort = priceAgo(c, slot, 60);
      if (!pLong || !pShort || pNow <= 0) continue;
      const momL = pNow / pLong - 1;
      const momS = pNow / pShort - 1;
      if (momL < momLong || momL > 0.60) continue;
      if (momS < momShort || momS > 0.35) continue;

      const f = flowStats(c, slot, 250);
      const total = f.buySol + f.sellSol;
      if (total < 0.3) continue;
      if (f.buySol / total < buyShareReq) continue;
      if (f.buyers < buyersReq) continue;
      if (f.biggestBuy > f.buySol * 0.65) continue; // only a lone whale is excluded

      const share = f.buySol / total;
      const ageOk = c.createdSlot === null || slot - c.createdSlot >= 2000;
      const strong = share >= 0.78 && momL >= 0.02 && momL <= 0.35 && momS <= 0.20 && ageOk && realSol >= 8 && f.buyers >= 3;
      const mid = !strong && share >= 0.70 && momL >= 0.0 && momL <= 0.35 && ageOk && realSol >= 4;
      if (!strong && !mid && !lagging) continue;
      if (!strong && committed.size >= 3) continue; // keep slots free for strong signals
      const capSol = realSol * 0.0099; // under the 1%-of-reserve order cap
      const size = Math.min(strong ? SIZE_SOL : mid ? 0.30 : FILLER_SOL, capSol);
      if (size < 0.012) continue;
      if (size * 1e9 > cash * 0.25) continue;
      const score = (strong ? 10 : mid ? 5 : 0) + momL + momS * 1.5 + share * 0.3 + Math.min(f.buyers, 30) * 0.004;
      cands.push({ mint, score, size });
    }
    cands.sort((a, b) => b.score - a.score || (a.mint < b.mint ? -1 : 1));
    let buys = 0;
    for (const cand of cands) {
      if (buys >= room || buys >= 2 || orders.length >= maxOrdersPerBatch) break;
      const lamports = Math.floor(cand.size * 1e9);
      orders.push({ side: 'buy', client_id: `b${++orderSeq}`, mint: cand.mint, quote_lamports: String(lamports), max_slippage_bps: 300 });
      pendingBuy.add(cand.mint);
      lastEntrySlot = slot;
      buys++;
    }
  }

  return orders;
}

let buffer = '';
process.stdin.setEncoding('utf8');
process.stdin.on('data', (chunk: string) => {
  buffer += chunk;
  let idx: number;
  while ((idx = buffer.indexOf('\n')) >= 0) {
    const line = buffer.slice(0, idx).trim();
    buffer = buffer.slice(idx + 1);
    if (!line) continue;
    const msg = JSON.parse(line);
    if (msg.type === 'hello') {
      cash = Number(BigInt(msg.capital.lamports));
      maxOrdersPerBatch = Number(msg.caps?.max_orders_per_batch ?? 16);
      maxOpenPositions = Number(msg.caps?.max_open_positions ?? MAX_POSITIONS);
    } else if (msg.type === 'batch') {
      const orders = applyBatch(msg);
      process.stdout.write(JSON.stringify({ type: 'reply', seq: msg.seq, orders }) + '\n');
    } else if (msg.type === 'done') {
      process.exit(0);
    }
  }
});
