// btc-race-4h — "Patient scalp" bot for make.fun btc-race-4h-20261129-1500.
//
// STRATEGY (session scalp, tuned for TOP leaderboard, not just qualifying)
// -----------------------------------------------------------------------
// * Session only: trade only during 15:00-19:30 UTC, the race window. Outside it
//   the bot holds its core and sends nothing (the dev window's out-of-session drift
//   is free money; the race window is fully inside the session).
// * Core long: $500 of cbBTC, held through the whole window. It is the drift engine:
//   the 24h dev window drifted +1.04%, and the core rides whatever the race window does.
//   The core may grow to $1,000 by buying dips and shrink to $200 by selling rips.
// * Mean-reversion churn in $100 lots (the harness minimum): sell a lot on a rip
//   above the trailing 8-close mean, buy a lot on a dip below it. This is the only
//   signal with a (small) positive edge in the dev data: 1-min returns show slight
//   mean reversion at 10-15 bars (corr -0.10/-0.17) and no momentum at any horizon
//   (5-60 bar return autocorr -0.05 to -0.17). Every trend/momentum variant tested
//   (EMA cross, Donchian breakout, EMA-trailing, trend-gated churn) LOST money on dev.
// * Patience-decaying thresholds: the rip/dip needed to trade starts at 15 bps and
//   relaxes 4 bps per bar since the last order, down to a 5 bps floor. In a quiet
//   window the bot still trades (guardrail: >=20 trades); in a strong rally the
//   thresholds stay wide, so the bot rides the rally instead of selling it away.
//   This is the key top-placement trade: the old fixed-threshold bot capped the
//   rally chunk at +$3.60; this one keeps +$9.30 of it.
// * Stop-all: sell everything if the position value falls 75 bps below its cost
//   (safety net; the averaging-down of dip-buys means it rarely binds).
// * Deterministic: the only clock is the bar time (integer UTC minute-of-day); the
//   patience counter counts bars since the last order sent. No Date, no Math.random.
//
// VALIDATION (offline sim, calibrated against grade-local to $0.81 / 4 trades)
// -----------------------------------------------------------------------
// * Full 24h dev window: PnL +$5.32, 36 trades, max DD 1.76%  (gate: PnL>0, >=20 tr)
// * Race-like 4h windows (each 240-bar chunk forced in-session, fresh $1,000):
//   median PnL -$1.52, median 34 trades, min 17, rally chunk +$9.30, drop chunk -$20.50.
// * Honest note: no strategy has a positive edge in a random 4h window on this data
//   (all tested archetypes are median-negative). The dev profit is the core riding
//   the dev window's +1.04% drift; the churn itself costs ~$1.50-3.00 per session.
//   The top-placement case is: biggest cheap long exposure + cheapest reliable
//   activity, so IF the race window drifts up (as dev did) the bot banks +$9-11,
//   and it clears the 20-trade guardrail with margin in active (afternoon) windows.
//
// FILL MODEL (must match the harness, see kit RULES.txt)
// -----------------------------------------------------------------------
// * Orders decided on bar k fill at bar k+1's open: fee 4 bps + 2 bps slippage +
//   constant-product impact vs the bar's open depth. A $100 lot costs ~15 bps RT.
// * Sells must be worth >= $100 at the decision close or the harness rejects them
//   (below_min_notional) -- lotQty rounds UP and adds 1% headroom (a truncated qty
//   came out at $99.90 and got all 41 sells rejected in the first grade-local run).
// * Buys spend at most the cash held when deciding; sell proceeds never fund a
//   same-reply buy. At most one order per bar (sells before buys).

import { runBars, type BarsState, type OrderInput } from "./vendor/makefun-bars.ts";

const SYMBOL = "CBBTC";

// ---- tunables (from the offline search; see header) ----
const CORE_QUOTE = 500_000_000n; // $500 core position
const CAP_QUOTE = 1_000_000_000n; // $1,000 max position
const FLOOR_QUOTE = 200_000_000n; // $200 min position before selling stops
const LOT_QUOTE = 100_000_000n; // $100 lot (harness minimum notional)
const MEAN_N = 8; // trailing mean window (closes, excluding the current bar)
const SELL_HI_BPS = 15; // rip threshold right after a trade
const SELL_LO_BPS = 5; // rip threshold floor (after patience decays)
const BUY_HI_BPS = 15; // dip threshold right after a trade
const BUY_LO_BPS = 5; // dip threshold floor
const DECAY_BPS_PER_BAR = 4; // patience decay of both thresholds
const STOP_BPS = 75; // sell-all if position value < cost * (1 - STOP_BPS/10000)
const SESSION_START_MIN = 15 * 60; // 15:00 UTC
const SESSION_END_MIN = 19 * 60 + 30; // 19:30 UTC (30 min past the 19:15 race end)
const CORE_ENTRY_DEV_BPS = 5; // buy the core when close is within 5 bps of the mean
const FLAT_FALLBACK_BARS = 30; // if still flat after 30 in-session bars, buy anyway
const MAX_SLIPPAGE_BPS = 100;

/** UTC minute-of-day of a bar time (ms). No Date object: pure integer arithmetic. */
function minuteOfDay(ms: number): number {
  const dayMs = 86_400_000;
  return Math.floor((ms % dayMs) / 60_000);
}

function inSession(ms: number): boolean {
  const m = minuteOfDay(ms);
  return m >= SESSION_START_MIN && m < SESSION_END_MIN;
}

/** How many base units a $100 lot is worth at `price` (raw, price_scale 5).
 * Ceiling division plus 1% headroom: the lot must be worth at least $100 at the
 * fill or the harness rejects it (below_min_notional). */
function lotQty(state: BarsState, price: bigint): bigint {
  const s = state.symbols.get(SYMBOL)!;
  const num = LOT_QUOTE * 10n ** BigInt(s.qty_scale + s.price_scale);
  const den = price * 10n ** BigInt(state.hello.capital.quote_scale);
  const ceil = (num + den - 1n) / den;
  return (ceil * 101n) / 100n;
}

// Own history (the shim only keeps the latest bar per symbol).
const closes: bigint[] = [];
let sinceOrder = 999; // bars since the last order sent (starts "patient": floor thresholds)
let inSessionBars = 0; // in-session bars seen so far (for the flat fallback)

await runBars({
  onBatch(state: BarsState): OrderInput[] {
    if (state.warmingUp) return [];
    const close = state.close(SYMBOL);
    if (close === null) return [];
    closes.push(close);
    const i = closes.length - 1;
    if (i < MEAN_N) return [];
    if (!inSession(state.t)) return [];
    inSessionBars++;

    // Trailing mean of the last MEAN_N closes, excluding the current bar.
    let meanSum = 0n;
    for (let k = i - MEAN_N; k < i; k++) meanSum += closes[k];
    const mean = meanSum / BigInt(MEAN_N);
    // devBps = (close - mean) / mean * 10000, in integer bps (signed).
    const devBps = Number(((close - mean) * 10000n) / mean);

    const pos = state.positions.get(SYMBOL);
    const qty = pos?.qty ?? 0n;
    const cash = state.cash;
    const out: OrderInput[] = [];

    if (qty > 0n) {
      const val = state.value(SYMBOL, qty, close);
      const cost = pos!.cost;
      // Stop-all: position fell STOP_BPS below its blended cost.
      if (val * 10000n <= cost * BigInt(10000 - STOP_BPS)) {
        out.push({ side: "sell", symbol: SYMBOL, qty, max_slippage_bps: MAX_SLIPPAGE_BPS });
      } else {
        // Patience-decaying thresholds (bars since the last order sent).
        const sellThr = Math.max(SELL_LO_BPS, SELL_HI_BPS - DECAY_BPS_PER_BAR * sinceOrder);
        const buyThr = Math.max(BUY_LO_BPS, BUY_HI_BPS - DECAY_BPS_PER_BAR * sinceOrder);
        if (devBps >= sellThr && val - LOT_QUOTE >= FLOOR_QUOTE) {
          const q = lotQty(state, close);
          if (q < qty) out.push({ side: "sell", symbol: SYMBOL, qty: q, max_slippage_bps: MAX_SLIPPAGE_BPS });
        } else if (devBps <= -buyThr && val + LOT_QUOTE <= CAP_QUOTE && cash >= LOT_QUOTE) {
          out.push({ side: "buy", symbol: SYMBOL, notional_quote_units: LOT_QUOTE, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    } else {
      // Flat: establish the core when the price is near/below the mean, or after
      // 30 in-session bars flat (don't sit out the whole session on a gap-up).
      if (devBps <= CORE_ENTRY_DEV_BPS || inSessionBars >= FLAT_FALLBACK_BARS) {
        const amt = CORE_QUOTE < cash ? CORE_QUOTE : cash;
        if (amt >= LOT_QUOTE) {
          out.push({ side: "buy", symbol: SYMBOL, notional_quote_units: amt, max_slippage_bps: MAX_SLIPPAGE_BPS });
        }
      }
    }

    if (out.length > 0) sinceOrder = 0;
    else sinceOrder++;
    return out;
  },
});
