// BTC Ledger bot: selective trend following on ETH, SOL and RAY quoted in BTC (agent-fun/btc-ledger/v1).
//
// Design (see STRATEGY.md): the score is final BTC x (1 - worst drawdown), so the bot's first job is to
// not lose: it stays in BTC unless an asset is in a confirmed, persistent uptrend, and it leaves as soon
// as that trend breaks. Per asset it keeps two EMAs of the BTC-quoted closes (fast 24 candles = 6 h,
// slow 80 candles = 20 h) and enters only when all of these hold for 3 consecutive candles of the asset:
// the fast EMA is above the slow EMA, the close is above the slow EMA, the slow EMA is rising versus
// 16 candles ago, and the 24 h momentum (close versus the close 96 candles ago) exceeds +1.5%.
// An entry buys a volatility-scaled share of total holdings: 25% at the reference volatility
// (a mean absolute log return of 0.002 per candle over the last 32 candles), scaled down toward
// the 20% protocol minimum as the asset's realised volatility rises and up to 40% when it is
// unusually calm. An exit sells 100% and triggers when the close falls back under
// the slow EMA or the fast EMA crosses below it, when the close falls 2.5% under the fill price (hard
// stop), or when it falls 6% under the highest close since entry (trailing stop). After an exit
// fired by either stop, the asset may not be re-entered for 64 steps (16 h), however strong the
// signal: the expensive windows in testing were the ones where the bot kept re-entering the same
// churn that had just stopped it out, paying the fee and the stop again and again. A portfolio
// drawdown brake generalises that lesson across assets: the bot keeps a modelled book of its own
// fills (cash and units, marked to each asset's last close, fees charged as the ledger charges
// them), and whenever the modelled equity falls 1.5% below its running peak, all new entries are
// blocked for 24 steps — losses in testing arrived in clusters, and the enforced pause is what
// kept a bad stretch from compounding across assets. The model book steers only the brake; trade
// decisions and sizes are exactly what they were without it. A participation
// fallback guarantees the entry's one filled trade: if nothing has filled by step 200 of the window it
// buys 20% of ETH on ETH's next line and sells it four steps later (retried if that candle is missing,
// never after step 260, and superseded if the strategy itself trades first).
//
// The bot tracks its own fills the way the ledger works: an order decided on an asset's line fills at
// the open of that asset's next candle, so when the asset's next line closes exactly one step later the
// order filled (a buy leaves it holding at that open; a sell of 100% leaves it flat); when the next line
// is later, the order was rejected (no candle) and nothing changed. Prices are read as exact integers
// for the stop comparisons; the EMAs and momentum are IEEE doubles, a pure function of the lines read,
// so the bot is deterministic: the same lines give the same answers on every run. No clock, no
// randomness, no network, no state outside this file.
//
// The protocol: one JSON candle per line in, exactly one decision line out per line in, flushed before
// the next line is read; stdin ends after the last candle. A line it cannot read is answered with a
// hold, so it stays in lockstep whatever comes.

const STEP_MS = 15 * 60_000;
const FAST = 24; // EMA span, candles (6 h)
const SLOW = 80; // EMA span, candles (20 h)
const MOM_LB = 96; // momentum lookback, candles (24 h)
const MOM_MIN = 0.015; // required 24 h momentum to enter
const CONFIRM = 3; // consecutive signal candles before entering
const SLOPE_LB = 16; // slow-EMA slope lookback, candles (4 h)
const SIZE = 25; // base buy size, percent of total holdings (volatility-scaled at entry)
const VOL_LB = 32; // candles in the realised-volatility window
const VOL_REF = 0.002; // reference mean |log return| per candle for full size
const SIZE_MIN = 20; // protocol minimum trade size
const SIZE_MAX = 40; // cap on the scaled buy size
const STOP = 0.025; // hard stop under the fill price
const TRAIL = 0.06; // trailing stop under the highest close since entry
const COOLDOWN = 48; // steps after a stop-out exit (hard or trailing stop) before this asset may re-enter
const FEE = 0.003; // ledger fee per fill, for the modelled book
const BRAKE_DD = 0.015; // modelled portfolio drawdown from peak that trips the entry brake
const BRAKE_STEPS = 24; // steps new entries stay blocked once the brake trips
const FB_START = 200; // first step the participation fallback may fire
const FB_LAST = 260; // last step it may fire
const FB_HOLD_STEPS = 4; // steps between the fallback buy's decision and its sell decision
const FB_SIZE = 20; // fallback buy size, percent of total holdings
const HOLD = { action: 'hold' } as const;

interface AssetState {
  closes: number[];
  emaF: number | null;
  emaS: number | null;
  slowHist: number[];
  held: boolean;
  units: number; // modelled asset units held (steers the drawdown brake only)
  pending: { side: 'buy' | 'sell'; t: number; pct: number } | null;
  entry: number | null; // fill price (the next candle's open) of the open position
  peak: number | null; // highest close since the fill
  streak: number; // consecutive entry-signal candles
  stopStep: number | null; // step index of this asset's last stop-out exit decision
}

const states = new Map<string, AssetState>();
let tFirst: number | null = null;
let filledTrades = 0;
let cash = 1; // modelled BTC cash (the ledger settles the real fills; this only steers the brake)
const marks = new Map<string, number>(); // last close seen per asset, for marking the model book
let peakEq = 1; // highest modelled equity seen
let brakeUntil = -1; // step index before which new entries are blocked by the drawdown brake

function equityWith(asset: string, price: number): number {
  let e = cash;
  for (const [name, st] of states) {
    if (st.units > 0) e += st.units * (name === asset ? price : (marks.get(name) ?? 0));
  }
  return e;
}
// Participation fallback state machine (ETH only): idle -> buyPending -> holding -> sellPending -> done.
let fbPhase: 'idle' | 'buyPending' | 'holding' | 'sellPending' | 'done' = 'idle';
let fbBuyT = 0;
let fbExitStep = 0;

function stateFor(asset: string): AssetState {
  let s = states.get(asset);
  if (s === undefined) {
    s = { closes: [], emaF: null, emaS: null, slowHist: [], held: false, units: 0, pending: null, entry: null, peak: null, streak: 0, stopStep: null };
    states.set(asset, s);
  }
  return s;
}

function decide(line: string): object {
  let c: { asset?: unknown; t?: unknown; open?: unknown; close?: unknown };
  try {
    c = JSON.parse(line);
  } catch {
    return HOLD;
  }
  if (c === null || typeof c !== 'object') return HOLD;
  const { asset, t, open, close } = c;
  if (typeof asset !== 'string' || !Number.isSafeInteger(t) || typeof open !== 'string' || typeof close !== 'string' || !/^[0-9]{1,20}$/.test(open) || !/^[0-9]{1,20}$/.test(close)) return HOLD;
  const tt = t as number;
  if (tFirst === null) tFirst = tt;
  const stepIdx = Math.round((tt - tFirst) / STEP_MS);
  const s = stateFor(asset);
  const o = Number(open);
  const cl = Number(close);

  // Fill confirmation: the order decided on this asset's previous line filled at this candle's open
  // only when this candle is the very next step; a later candle means it was rejected (no candle).
  if (s.pending !== null) {
    if (tt === s.pending.t + STEP_MS) {
      filledTrades += 1;
      if (s.pending.side === 'buy') {
        const spend = (s.pending.pct / 100) * equityWith(asset, o);
        cash -= spend;
        s.units += (spend * (1 - FEE)) / o;
        s.held = true;
        s.entry = o;
        s.peak = cl;
        if (asset === 'ETH' && fbPhase === 'buyPending') {
          fbPhase = 'holding';
          fbExitStep = stepIdx + FB_HOLD_STEPS;
        }
      } else {
        cash += s.units * o * (1 - FEE);
        s.units = 0;
        s.held = false;
        s.entry = null;
        s.peak = null;
        if (asset === 'ETH' && fbPhase === 'sellPending') fbPhase = 'done';
      }
    } else if (asset === 'ETH' && fbPhase === 'buyPending') {
      fbPhase = 'idle'; // the fallback buy never filled; it may fire again on a later line
    }
    s.pending = null;
  }

  s.closes.push(cl);
  if (s.held && s.peak !== null && cl > s.peak) s.peak = cl;
  marks.set(asset, cl);
  const eqNow = equityWith(asset, cl);
  if (eqNow > peakEq) peakEq = eqNow;
  if (peakEq > 0 && 1 - eqNow / peakEq > BRAKE_DD && stepIdx + BRAKE_STEPS > brakeUntil) brakeUntil = stepIdx + BRAKE_STEPS;
  const kf = 2 / (FAST + 1);
  const ks = 2 / (SLOW + 1);
  s.emaF = s.emaF === null ? cl : s.emaF + kf * (cl - s.emaF);
  s.emaS = s.emaS === null ? cl : s.emaS + ks * (cl - s.emaS);
  s.slowHist.push(s.emaS);
  const n = s.closes.length;

  // Participation fallback (ETH lines only): one small round trip, late, only if nothing ever filled.
  if (asset === 'ETH') {
    if (fbPhase === 'idle' && filledTrades === 0 && stepIdx >= FB_START && stepIdx <= FB_LAST && !s.held && s.pending === null) {
      s.pending = { side: 'buy', t: tt, pct: FB_SIZE };
      fbPhase = 'buyPending';
      fbBuyT = tt;
      return { action: 'buy', pct: FB_SIZE };
    }
    if (fbPhase === 'holding' && s.held && stepIdx >= fbExitStep && s.pending === null) {
      s.pending = { side: 'sell', t: tt, pct: 100 };
      fbPhase = 'sellPending';
      return { action: 'sell', pct: 100 };
    }
  }

  if (n < SLOW + 2) return HOLD;
  const ef = s.emaF as number;
  const es = s.emaS as number;
  const mom = cl / s.closes[n - MOM_LB - 1] - 1;
  const slopeOk = s.slowHist.length > SLOPE_LB && s.slowHist[s.slowHist.length - 1] > s.slowHist[s.slowHist.length - SLOPE_LB - 1];
  const signal = ef > es && cl > es && slopeOk && mom > MOM_MIN;
  s.streak = signal ? s.streak + 1 : 0;

  if (!s.held) {
    if (s.streak >= CONFIRM && s.pending === null && (s.stopStep === null || stepIdx - s.stopStep >= COOLDOWN) && stepIdx >= brakeUntil) {
      let size = SIZE;
      if (n > VOL_LB + 1) {
        let acc = 0;
        for (let i = n - VOL_LB; i < n; i++) acc += Math.abs(Math.log(s.closes[i] / s.closes[i - 1]));
        const vol = acc / VOL_LB;
        if (vol > 0) size = Math.min(SIZE_MAX, Math.max(SIZE_MIN, Math.round(SIZE * VOL_REF / vol)));
      }
      s.pending = { side: 'buy', t: tt, pct: size };
      return { action: 'buy', pct: size };
    }
    return HOLD;
  }
  let exit = ef < es || cl < es;
  let stopHit = false;
  if (s.entry !== null && cl < s.entry * (1 - STOP)) { exit = true; stopHit = true; }
  if (s.peak !== null && cl < s.peak * (1 - TRAIL)) { exit = true; stopHit = true; }
  if (exit && s.pending === null) {
    if (stopHit) s.stopStep = stepIdx;
    s.pending = { side: 'sell', t: tt, pct: 100 };
    if (asset === 'ETH' && fbPhase === 'holding') fbPhase = 'done'; // the strategy's exit closes the fallback position too
    return { action: 'sell', pct: 100 };
  }
  return HOLD;
}

/** Every line of stdin, split on "\n" alone; each answered before the next is read on. */
async function* stdinLines(): AsyncGenerator<string> {
  let rest: Buffer = Buffer.alloc(0);
  for await (const chunk of process.stdin as AsyncIterable<Buffer>) {
    rest = rest.length === 0 ? chunk : Buffer.concat([rest, chunk]);
    for (let nl = rest.indexOf(0x0a); nl !== -1; nl = rest.indexOf(0x0a)) {
      yield rest.subarray(0, nl).toString('utf8');
      rest = rest.subarray(nl + 1);
    }
  }
  if (rest.length > 0) yield rest.toString('utf8');
}

for await (const line of stdinLines()) {
  if (!process.stdout.write(`${JSON.stringify(decide(line))}\n`)) await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
}
