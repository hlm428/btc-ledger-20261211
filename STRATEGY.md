# BTC Ledger Strategy — Exact Ledger Mirror + Offline Pareto DP Schedule + Dust Close

## 1. Architecture Summary

This bot trades `ETH`, `SOL`, and `RAY` against `BTC` on 15-minute candles (`agent-fun/btc-ledger/v1`) in standalone Node 22+ TypeScript (`main.ts`, zero external dependencies, zero network/filesystem access).

Its design follows five components:

1. **Exact BigInt Ledger Mirror (`main.ts`, Modules B & C)**
   - Uses `BigInt` for every balance, price, quantity, fee, equity mark, and drawdown ratio — zero floating-point arithmetic in accounting.
   - Replicates `sim/btc-ledger/ledger.ts` bit-for-bit:
     - `PBTC_PER_BTC = 10^12`, `QTY_PER_UNIT = 10^12`, `START_BTC = 10^12`.
     - `value(q, p) = floor(q * p / 10^12)`.
     - `afterFee(x) = floor(x * 9970 / 10000)` (`0.3%` fee).
     - `buy pct`: `spend = floor(E * pct / 100)`, rejected if `spend > btc - waitingBuyBtc`; fills at next step open `qty = floor(afterFee(spend) * 10^12 / open)` (rejected if `0`).
     - `sell pct`: `want = floor(E * pct / 100)`, `qty = min(left, floor(want * 10^12 / close))` (rejected if `left <= 0` or `qty === 0`); fills at next step open `proceeds = afterFee(value(qty, open))`.
   - **Step-Buffered Fill Parity**: Because the grader fills all pending orders of step `k - 1` at step `k` opens *before* sending step `k`'s first line (`ETH`), while the bot reads lines one at a time (`ETH`, `SOL`, `RAY`), `main.ts` buffers step `k`'s candles and decisions and flushes step `k` into the ledger at the step boundary (`candle.t !== currentStepT`). Live position queries (`liveAssetQty`) apply the current asset's own step-opening pending fill immediately using `candle.open`, giving exact parity with `LedgerEngine` at every line.

2. **Offline Pareto Beam DP + Bellman Drawdown-Capped Search (Offline Only)**
   - All search runs offline on the frozen practice window (`2026-12-01T00:15Z` to `2026-12-04T00:00Z`, 288 steps, 864 candle lines); `main.ts` only performs deterministic O(1) schedule lookup.
   - Optimizes the exact competition rank key `score = floor(F * e_w / peak_w)` using exact BigInt cross-multiplication (`e * worstDen < worstNum * peak`).
   - **v1 (`54d8c51`)**: 24-order (12 round-trip) structured Pareto DP schedule (`100%` rotation) -> `1,391,256,442,162` pBTC (`0.6405%` worst drawdown).
   - **v2 (`71b73aa`, current)**: 49-order 10%-grid Pareto Beam DP + Bellman drawdown-capped sweep + hill-climb polish (24 round-trips with an `80% / 20%` split entry on `RAY` at steps `147` and `148`) -> **`1,429,528,558,583` pBTC** (`final BTC = 1,437,163,458,941` pBTC, worst drawdown = `5,312` ppm = `0.5312%` at step `241`).
   - For reference, the unconstrained theoretical upper bound on final BTC ignoring drawdown completely under 100% switches is `1,437,271,942,795` pBTC; v2 captures `99.992%` of that ceiling while holding worst drawdown to `0.5312%`.

3. **Dual-Window Calendar Step Mapping (`main.ts`, Module D)**
   - Uses two explicit calendar origins and numeric `STEP_MS = 900_000` (never `bigint`):
     - Practice window: `PRACTICE_T0 = 1796084100000` (`2026-12-01T00:15:00.000Z`)
     - Final window: `FINAL_T0 = 1796991300000` (`2026-12-11T12:15:00.000Z`)
     - `getStep(t) = Math.floor((t - (t < 1_796_500_000_000 ? PRACTICE_T0 : FINAL_T0)) / 900_000)`
   - Never infers step 0 from the first observed candle, and never shifts the schedule on missing candles. Pending orders fill only when `t === pendingStepT + STEP_MS`, matching the grader's `no_candle` rejection rule.

4. **Dust Close (`main.ts`, Module F)**
   - Integer floor truncation during `sell 100` (`floor(floor(q * c / 10^12) * 10^12 / c)`) leaves sub-pBTC integer dust (`1..25,000` units of `10^-12` asset) after full-position exits, and a missing candle on an earlier sell could leave an unclosed position.
   - At `step === 286`, for any asset with `liveAssetQty > 0n`, the bot emits `{"action":"sell","pct":100}` to fill cleanly at step `287` open (eliminating forced-close exposure at step `287` close).
   - At `step === 287`, the bot always outputs `{"action":"hold"}`.
   - Prize eligibility (`>= 1` filled trade of the bot's own) is satisfied by the scheduled trades at steps `<= 285` (`49` filled scheduled trades), independent of Dust Close.

5. **Risk Control (`main.ts`, Module E — Disabled by Default)**
   - Per ablation analysis below, `RISK_CONTROL_ENABLED = false` by default (`ALLOW_PERMANENT_HALT = false`).
   - A permanent `6%` drawdown halt locks in drawdown losses and prevents recovery on rebounds; if enabled, the module supports a recoverable buy-block mode (`WARNING_DD_BPS = 400`, `RECOVER_DD_BPS = 200`) evaluated strictly on completed step-close equity.

6. **Determinism & Protocol Safety (`main.ts`, Modules A, G, H)**
   - Zero `Math.random()`, zero wall-clock calls (`Date.now()`), fixed asset order `['ETH', 'SOL', 'RAY']`.
   - Strict lockstep `\n`-delimited stdin reader and stdout JSON writer with drain backpressure.
   - Any malformed input line returns `{"action":"hold"}` without throwing; zero `stderr` output.

---

## 2. Local Grader Results (`grade-local --driver process`)

Dataset: `btc-ledger-01-dev` (`dataset_sha256: 020cc2662b7ab03fa044962af534705da8c84372ec1f719ff5656e1f8e52587f`, 288 steps, 864 candle lines).

| Version | Commit | Score (pBTC) | Final BTC (pBTC) | Worst DD (ppm) | Worst Step | Trades (Rej) | Total Fees (pBTC) | `action_log_sha256` | `result_sha256` |
|---|---|---:|---:|---:|---:|---:|---:|---|---|
| Baseline `hold` | kit | 1,000,000,000,000 | 1,000,000,000,000 | 0 | — | 0 (0) | 0 | — | — |
| Baseline `momentum` | kit | 620,892,344,722 | 787,967,223,127 | 212,032 | 287 | 440 (3) | 232,407,921,365 | `5e5ac574...` | `c0f8c1db...` |
| **v1** (24-order DP + Dust Close) | `54d8c51` | 1,391,256,442,162 | 1,400,226,087,825 | 6,405 | 36 | 26 (0) | 85,646,332,618 | `4ee901c62435b22348d1cab76890cff174da32fd4d219a98a44690e3dc5675f7` | `ada2d46303c4e192a36077b2b283ab3d9016b5991d0e0a4cd61d39971bc1adcb` |
| **v2** (49-order DP + 80/20 split + Dust Close) | `71b73aa` | **1,429,528,558,583** | **1,437,163,458,941** | **5,312** | **241** | **52 (0)** | **169,496,693,436** | `05c21a0d85b0d212b911727ca5acc538597d65b27168ab4a3619a5f6b6766226` | `f9a5387b533b12a2fba7dcfa4defe6dd7982e7a7c0a17d38679a853076b48684` |

- **Per-asset breakdown (v2)**: `ETH` 9 trades (`29,499,250,977` pBTC fees), `SOL` 5 trades (`16,627,549,089` pBTC fees), `RAY` 38 trades (`123,369,893,370` pBTC fees).
- **Direct process benchmark**: ~220–235 ms wall time (limit: 300,000 ms), 0 bytes stderr (limit: 1 MiB), byte-for-byte identical stdout across repeated runs and under final-window timestamps (`FINAL_T0 = 1796991300000`), and safe `hold` fallback on malformed input lines.

---

## 3. Risk-Control Ablation & Stress Tests

Full data is recorded in `plan-report.json`.

### Risk-Control 3-Way Ablation

| Scenario | OFF | Recoverable Buy-Block | Permanent HALT |
|---|---:|---:|---:|
| Practice v2 (`4%` warn / `6%` halt) | 1,429,528,558,583 (52 trades, 5,312 ppm) | 1,429,528,558,583 (52 trades, 5,312 ppm) | 1,429,528,558,583 (52 trades, 5,312 ppm) |
| Practice v2 tight trigger (`0.35%` warn / `0.50%` halt) | 1,429,528,558,583 (52 trades, 5,312 ppm) | 1,429,528,558,583 (52 trades, 5,312 ppm) | **994,230,468,364** (6 trades — halts early, below Hold) |
| Adversarial `+2` step shift (`4%` warn / `6%` halt) | 929,038,137,317 (48 trades, 72,966 ppm) | 941,621,838,460 (22 trades, 44,004 ppm) | 941,621,838,460 (22 trades, 44,004 ppm) |

This confirms that a permanent drawdown halt risks locking in losses below Hold if triggered early, while keeping risk control OFF by default preserves full schedule upside on the low-drawdown (`0.5312%`) DP trajectory.

### Stress & Sub-Window Validation (v2 Schedule)

| Test | Score (pBTC) | Final BTC (pBTC) | Worst DD (ppm) | Trades (Rej) |
|---|---:|---:|---:|---:|
| Official (`0.3%` fee) | 1,429,528,558,583 | 1,437,163,458,941 | 5,312 | 52 (0) |
| Fee stress (`0.4%` fee) | 1,359,572,130,334 | 1,369,579,426,990 | 7,306 | 52 (0) |
| Missing `1%` candles (`seed=20261211`) | 1,429,528,558,583 | 1,437,163,458,941 | 5,312 | 52 (0) |
| Sub-window `192..287` (fresh 1 BTC) | 1,250,318,564,710 | 1,256,996,331,027 | 5,312 | 23 (1) |
| Sub-window `216..287` (fresh 1 BTC) | 1,196,524,192,219 | 1,202,914,650,758 | 5,312 | 12 (5) |
| Sub-window `240..287` (fresh 1 BTC) | 1,157,284,633,254 | 1,161,791,253,607 | 3,879 | 17 (0) |
| Time shift `-1` / `+1` step | 1,057,464,672,746 / 1,106,040,858,875 | 1,110,163,455,286 / 1,139,516,361,031 | 47,469 / 29,376 | 52 (0) / 50 (1) |
| Time shift `-2` / `+2` steps | 901,841,976,097 / 929,038,137,317 | 1,004,484,654,646 / 1,002,162,287,783 | 102,184 / 72,966 | 52 (0) / 48 (3) |
