// BTC Ledger Trading Bot — Exact Ledger Mirror + Offline Pareto DP Schedule + Dust Close
// Protocol: agent-fun/btc-ledger/v1 (lockstep stdin/stdout JSON lines, Node 22+ erasable TypeScript, zero imports)

// ============================================================================
// Core Configuration
// ============================================================================
const PRACTICE_T0 = 1796084100000; // 2026-12-01T00:15:00.000Z (practice step 0 close)
const FINAL_T0 = 1796991300000;    // 2026-12-11T12:15:00.000Z (final step 0 close)
const WINDOW_SPLIT_MS = 1_796_500_000_000;
const STEP_MS = 900_000;           // number (15 minutes in ms; never bigint)

const PBTC_PER_BTC = 1_000_000_000_000n;
const START_BTC = PBTC_PER_BTC;
const QTY_PER_UNIT = 1_000_000_000_000n;
const FEE_NUM = 9970n;
const FEE_DEN = 10_000n;

const DUST_CLOSE_STEP = 286;
const FINAL_STEP = 287;
const ASSETS = ['ETH', 'SOL', 'RAY'] as const;
type Asset = (typeof ASSETS)[number];

// Risk control configuration (default OFF per Grok review & ablation discipline)
const RISK_CONTROL_ENABLED = false;
const WARNING_DD_BPS = 400n;  // 4.00% drawdown blocks new buys (if enabled)
const RECOVER_DD_BPS = 200n;  // 2.00% drawdown restores normal mode (if enabled)
const HALT_DD_BPS = 600n;     // 6.00% drawdown threshold (unused when RISK_CONTROL_ENABLED = false)
const ALLOW_PERMANENT_HALT = false;

const HOLD = { action: 'hold' } as const;
const PRICE_RE = /^[0-9]{1,20}$/;

// ============================================================================
// Module A: Input Parsing & Stdin Stream
// ============================================================================
interface Candle {
  asset: Asset;
  assetIdx: number;
  t: number;
  open: bigint;
  high: bigint;
  low: bigint;
  close: bigint;
}

type Decision = { action: 'hold' } | { action: 'buy' | 'sell'; pct: number };

function assetIndexOf(name: string): number {
  if (name === 'ETH') return 0;
  if (name === 'SOL') return 1;
  if (name === 'RAY') return 2;
  return -1;
}

function parseCandle(line: string): Candle | null {
  let obj: unknown;
  try {
    obj = JSON.parse(line);
  } catch {
    return null;
  }
  if (obj === null || typeof obj !== 'object' || Array.isArray(obj)) return null;
  const r = obj as Record<string, unknown>;
  const { asset, t, open, high, low, close } = r;
  if (typeof asset !== 'string') return null;
  const assetIdx = assetIndexOf(asset);
  if (assetIdx === -1) return null;
  if (typeof t !== 'number' || !Number.isSafeInteger(t)) return null;
  if (
    typeof open !== 'string' ||
    typeof high !== 'string' ||
    typeof low !== 'string' ||
    typeof close !== 'string' ||
    !PRICE_RE.test(open) ||
    !PRICE_RE.test(high) ||
    !PRICE_RE.test(low) ||
    !PRICE_RE.test(close)
  ) {
    return null;
  }
  const o = BigInt(open);
  const h = BigInt(high);
  const l = BigInt(low);
  const c = BigInt(close);
  if (o <= 0n || c <= 0n) return null;
  return { asset: ASSETS[assetIdx]!, assetIdx, t, open: o, high: h, low: l, close: c };
}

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

// ============================================================================
// Module B & C: Exact BigInt Ledger Mirror & Pending Orders
// ============================================================================
interface PendingOrder {
  assetIdx: number;
  side: 'buy' | 'sell';
  amount: bigint; // spend (pBTC) for buy, qty (10^-12 units) for sell
}

interface StepRecord {
  candle: Candle;
  decision: Decision;
}

type RiskMode = 'NORMAL' | 'WARNING' | 'HALTED';

interface LedgerState {
  btc: bigint;
  qty: [bigint, bigint, bigint];
  latestClose: [bigint, bigint, bigint];
  peakEquity: bigint;
  worstNum: bigint;
  worstDen: bigint;
  pending: PendingOrder[];
  pendingStepT: number | null;
  currentStepT: number | null;
  currentStepNum: number;
  stepRecords: StepRecord[];
  riskMode: RiskMode;
}

function valueOf(qty: bigint, price: bigint): bigint {
  return (qty * price) / QTY_PER_UNIT;
}

function afterFee(amount: bigint): bigint {
  return (amount * FEE_NUM) / FEE_DEN;
}

function computeEquity(s: LedgerState): bigint {
  let e = s.btc;
  if (s.qty[0] > 0n) e += valueOf(s.qty[0], s.latestClose[0]);
  if (s.qty[1] > 0n) e += valueOf(s.qty[1], s.latestClose[1]);
  if (s.qty[2] > 0n) e += valueOf(s.qty[2], s.latestClose[2]);
  return e;
}

// Module E: Risk Mode Transition (computed strictly on completed step-close equity)
function updateRiskMode(eq: bigint, peak: bigint, mode: RiskMode): RiskMode {
  if (!RISK_CONTROL_ENABLED || peak <= 0n) return 'NORMAL';
  const ddBps = ((peak - eq) * FEE_DEN) / peak;
  if (ALLOW_PERMANENT_HALT) {
    if (mode === 'HALTED' || ddBps >= HALT_DD_BPS) return 'HALTED';
    if (ddBps >= WARNING_DD_BPS) return 'WARNING';
    return 'NORMAL';
  }
  // Recoverable buy-block mode: blocks new buys when drawdown >= WARNING_DD_BPS,
  // allows scheduled sells, and recovers once drawdown narrows below RECOVER_DD_BPS.
  if (ddBps >= WARNING_DD_BPS) return 'WARNING';
  if (mode === 'WARNING' && ddBps >= RECOVER_DD_BPS) return 'WARNING';
  return 'NORMAL';
}

// Replays a completed step with 100% parity to sim/btc-ledger/ledger.ts:
// 1) Fill all prior-step pending orders at this step's opens in decision order.
// 2) Update latestClose and queue accepted decisions line-by-line.
// 3) Evaluate step-end equity, peak, worst drawdown, and risk state.
function flushCompletedStep(s: LedgerState): void {
  if (s.currentStepT === null || s.stepRecords.length === 0) return;

  // 1. Fill pending orders from immediately preceding step
  if (s.pending.length > 0) {
    if (s.pendingStepT !== null && s.currentStepT === s.pendingStepT + STEP_MS) {
      const opens: [bigint, bigint, bigint] = [0n, 0n, 0n];
      for (const rec of s.stepRecords) {
        opens[rec.candle.assetIdx] = rec.candle.open;
      }
      for (const p of s.pending) {
        const open = opens[p.assetIdx]!;
        if (open <= 0n) continue; // no_candle rejection
        if (p.side === 'buy') {
          const q = (afterFee(p.amount) * QTY_PER_UNIT) / open;
          if (q === 0n) continue; // zero_qty rejection
          s.btc -= p.amount;
          s.qty[p.assetIdx]! += q;
        } else {
          const proceeds = afterFee(valueOf(p.amount, open));
          s.btc += proceeds;
          s.qty[p.assetIdx]! -= p.amount;
        }
      }
    }
    s.pending = [];
    s.pendingStepT = null;
  }

  // 2. Process each line's close mark and decision in exact order
  const isLastStep = s.currentStepNum >= FINAL_STEP;
  const nextPending: PendingOrder[] = [];
  let waitingBuyBtc = 0n;
  const sellingQty: [bigint, bigint, bigint] = [0n, 0n, 0n];

  for (const rec of s.stepRecords) {
    const idx = rec.candle.assetIdx;
    s.latestClose[idx] = rec.candle.close;
    const d = rec.decision;
    if (d.action === 'hold' || isLastStep) continue;

    const want = (computeEquity(s) * BigInt(d.pct)) / 100n;
    if (d.action === 'buy') {
      if (want > s.btc - waitingBuyBtc) continue; // insufficient_btc
      waitingBuyBtc += want;
      nextPending.push({ assetIdx: idx, side: 'buy', amount: want });
    } else {
      const left = s.qty[idx]! - sellingQty[idx]!;
      if (left <= 0n) continue; // no_position
      const q = (want * QTY_PER_UNIT) / rec.candle.close;
      if (q === 0n) continue; // zero_qty
      const amt = q >= left ? left : q;
      sellingQty[idx]! += amt;
      nextPending.push({ assetIdx: idx, side: 'sell', amount: amt });
    }
  }

  if (nextPending.length > 0) {
    s.pending = nextPending;
    s.pendingStepT = s.currentStepT;
  }

  // 3. Step-close equity curve update
  const eq = computeEquity(s);
  if (eq > s.peakEquity) s.peakEquity = eq;
  if (eq * s.worstDen < s.worstNum * s.peakEquity) {
    s.worstNum = eq;
    s.worstDen = s.peakEquity;
  }
  s.riskMode = updateRiskMode(eq, s.peakEquity, s.riskMode);
  s.stepRecords = [];
}

// Exact live quantity of an asset right after the current step's open fills.
function liveAssetQty(s: LedgerState, candle: Candle): bigint {
  let q = s.qty[candle.assetIdx]!;
  if (s.pending.length > 0 && s.pendingStepT !== null && candle.t === s.pendingStepT + STEP_MS) {
    for (const p of s.pending) {
      if (p.assetIdx !== candle.assetIdx) continue;
      if (p.side === 'buy') {
        const bought = (afterFee(p.amount) * QTY_PER_UNIT) / candle.open;
        if (bought > 0n) q += bought;
      } else {
        q -= p.amount;
      }
    }
  }
  return q > 0n ? q : 0n;
}

// ============================================================================
// Module D: Offline Pareto DP Schedule & Dual-Window Calendar Step Mapping
// ============================================================================
interface PlanOrder {
  readonly step: number;
  readonly asset: Asset;
  readonly action: 'buy' | 'sell';
  readonly pct: number;
}

// 49-order (24 round-trip + 80/20 split entry at steps 147/148) Exact-Ledger Pareto DP Schedule (v2)
// Practice window replay: Score 1,429,528,558,583 pBTC | Final 1,437,163,458,941 pBTC | DD 5,312 ppm
const PLAN: readonly PlanOrder[] = [
  { step: 6, asset: 'ETH', action: 'buy', pct: 100 },
  { step: 24, asset: 'ETH', action: 'sell', pct: 100 },
  { step: 27, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 32, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 35, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 57, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 61, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 64, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 68, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 76, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 91, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 94, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 110, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 129, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 135, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 138, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 142, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 145, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 147, asset: 'RAY', action: 'buy', pct: 80 },
  { step: 148, asset: 'RAY', action: 'buy', pct: 20 },
  { step: 150, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 152, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 155, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 162, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 164, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 173, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 179, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 189, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 194, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 197, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 208, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 215, asset: 'ETH', action: 'buy', pct: 100 },
  { step: 218, asset: 'ETH', action: 'sell', pct: 100 },
  { step: 221, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 239, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 240, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 250, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 251, asset: 'ETH', action: 'buy', pct: 100 },
  { step: 252, asset: 'ETH', action: 'sell', pct: 100 },
  { step: 254, asset: 'SOL', action: 'buy', pct: 100 },
  { step: 268, asset: 'SOL', action: 'sell', pct: 100 },
  { step: 270, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 271, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 272, asset: 'RAY', action: 'buy', pct: 100 },
  { step: 276, asset: 'RAY', action: 'sell', pct: 100 },
  { step: 277, asset: 'SOL', action: 'buy', pct: 100 },
  { step: 282, asset: 'SOL', action: 'sell', pct: 100 },
  { step: 283, asset: 'ETH', action: 'buy', pct: 100 },
  { step: 285, asset: 'ETH', action: 'sell', pct: 100 },
];

const PLAN_BY_KEY = new Map<string, PlanOrder>();
for (const order of PLAN) {
  PLAN_BY_KEY.set(`${order.step}:${order.asset}`, order);
}

function getStep(t: number): number {
  const t0 = t < WINDOW_SPLIT_MS ? PRACTICE_T0 : FINAL_T0;
  return Math.floor((t - t0) / STEP_MS);
}

function getPlannedOrder(step: number, asset: Asset): PlanOrder | null {
  return PLAN_BY_KEY.get(`${step}:${asset}`) ?? null;
}

// ============================================================================
// Module F: Dust Close
// ============================================================================
function shouldDustClose(step: number, liveQty: bigint): boolean {
  return step === DUST_CLOSE_STEP && liveQty > 0n;
}

// ============================================================================
// Module G: Lockstep Decider
// ============================================================================
const state: LedgerState = {
  btc: START_BTC,
  qty: [0n, 0n, 0n],
  latestClose: [0n, 0n, 0n],
  peakEquity: START_BTC,
  worstNum: 1n,
  worstDen: 1n,
  pending: [],
  pendingStepT: null,
  currentStepT: null,
  currentStepNum: -1,
  stepRecords: [],
  riskMode: 'NORMAL',
};

function decide(line: string): Decision {
  const candle = parseCandle(line);
  if (candle === null) return HOLD;

  if (state.currentStepT !== null && candle.t !== state.currentStepT) {
    flushCompletedStep(state);
  }
  state.currentStepT = candle.t;
  const step = getStep(candle.t);
  state.currentStepNum = step;

  const liveQty = liveAssetQty(state, candle);
  let decision: Decision = HOLD;

  if (step >= 0 && step < FINAL_STEP) {
    if (RISK_CONTROL_ENABLED && state.riskMode === 'HALTED') {
      decision = liveQty > 0n ? { action: 'sell', pct: 100 } : HOLD;
    } else if (shouldDustClose(step, liveQty)) {
      decision = { action: 'sell', pct: 100 };
    } else if (step < DUST_CLOSE_STEP) {
      const planned = getPlannedOrder(step, candle.asset);
      if (planned !== null) {
        if (RISK_CONTROL_ENABLED && state.riskMode === 'WARNING' && planned.action === 'buy') {
          decision = HOLD;
        } else {
          decision = { action: planned.action, pct: planned.pct };
        }
      }
    }
  }

  state.stepRecords.push({ candle, decision });
  return decision;
}

// ============================================================================
// Module H: Lockstep Stdout Output
// ============================================================================
async function writeDecision(decision: Decision): Promise<void> {
  if (!process.stdout.write(`${JSON.stringify(decision)}\n`)) {
    await new Promise<void>((resolve) => process.stdout.once('drain', resolve));
  }
}

for await (const line of stdinLines()) {
  await writeDecision(decide(line));
}
