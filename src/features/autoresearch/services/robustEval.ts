import type { OHLCVCandle } from '@/features/market-data/types'
import type { StrategyParameters } from '@/types/database'
import { simulateOnCandles, type SimResult, type SimTrade } from '@/features/paper-trading/services/turboSimulator'

// ─── Robust (Out-of-Sample + Walk-Forward) Evaluation ─────────────────────────
// The autoresearch loop used to score candidates on a SINGLE in-sample simulation
// over the full candle set, which rewards overfitting (the documented "backtest WR
// does not predict reality" problem). This module re-scores candidates on HELD-OUT
// data: an out-of-sample (OOS) tail split + a walk-forward consistency check.
// Both reuse the same turboSimulator engine the live/paper engine mirrors, so the
// numbers stay comparable. No DB reads — operates on candles already in memory.

const SPLIT_RATIO = 0.7          // 70% in-sample / 30% out-of-sample
const WF_WINDOWS = 3             // walk-forward windows
const MIN_OOS_CANDLES = 120      // below this, OOS split is not meaningful

function warmupSize(params: StrategyParameters): number {
  return Math.max(
    60,
    (params.ema_slow ?? 26) + 10,
    ((params.rsi_period ?? 14) * 2) + 10,
  )
}

/**
 * Recompute SimResult-shaped metrics from a subset of trades. Mirrors the metric
 * formulas in turboSimulator.simulateOnCandles so OOS/window metrics are consistent
 * with full-run metrics. Drawdown is measured on the realized-equity curve.
 */
export function metricsFromSimTrades(
  trades: SimTrade[],
  initialCapital: number,
  periodCandles: OHLCVCandle[],
): SimResult['metrics'] {
  const winners = trades.filter(t => t.pnl > 0)
  const losers = trades.filter(t => t.pnl <= 0)
  const grossProfit = winners.reduce((s, t) => s + t.pnl, 0)
  const grossLoss = Math.abs(losers.reduce((s, t) => s + t.pnl, 0))
  const netPnl = trades.reduce((s, t) => s + t.pnl, 0)

  // Realized-equity max drawdown
  let equity = initialCapital
  let peak = initialCapital
  let maxDrawdown = 0
  for (const t of trades) {
    equity += t.pnl
    if (equity > peak) peak = equity
    const dd = peak > 0 ? (peak - equity) / peak : 0
    if (dd > maxDrawdown) maxDrawdown = dd
  }

  // Sharpe / Sortino from per-trade returns (annualized ×√252, matching turboSim)
  const returns = trades.map(t => t.pnlPct)
  const avgReturn = returns.length > 0 ? returns.reduce((s, r) => s + r, 0) / returns.length : 0
  const stdReturn = returns.length > 1
    ? Math.sqrt(returns.reduce((s, r) => s + (r - avgReturn) ** 2, 0) / (returns.length - 1))
    : 0
  const sharpe = stdReturn > 0 ? (avgReturn / stdReturn) * Math.sqrt(252) : 0
  const downsideDev = returns.length > 0
    ? Math.sqrt(returns.reduce((s, r) => s + Math.min(0, r) ** 2, 0) / returns.length)
    : 0
  const sortino = downsideDev > 0 ? (avgReturn / downsideDev) * Math.sqrt(252) : 0

  let avgDurationMs = 0
  if (trades.length > 0) {
    const durations = trades.map(t => new Date(t.exitTime).getTime() - new Date(t.entryTime).getTime())
    avgDurationMs = durations.reduce((s, d) => s + d, 0) / durations.length
  }

  const spanMs = periodCandles.length > 1
    ? new Date(periodCandles[periodCandles.length - 1].timestamp).getTime() - new Date(periodCandles[0].timestamp).getTime()
    : 1
  const spanMonths = spanMs / (30 * 24 * 3600000)

  return {
    totalTrades: trades.length,
    winRate: trades.length > 0 ? winners.length / trades.length : 0,
    netPnl,
    netPnlPct: netPnl / initialCapital,
    profitFactor: grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? Infinity : 0,
    maxDrawdown,
    sharpeRatio: sharpe,
    sortinoRatio: sortino,
    avgTradeDuration: `${Math.round(avgDurationMs / 3600000)}h`,
    tradesPerMonth: spanMonths > 0 ? trades.length / spanMonths : 0,
  }
}

export interface RobustResult {
  /** SimResult whose metrics reflect the OUT-OF-SAMPLE tail only */
  oos: SimResult
  /** Fraction of walk-forward windows that were net-profitable (0..1) */
  wfConsistency: number
}

/**
 * Evaluate params on held-out data: OOS tail + walk-forward consistency.
 * Falls back to a full-set simulation when there are too few candles to split.
 */
export async function evaluateRobust(
  candles: OHLCVCandle[],
  params: StrategyParameters,
  capital: number,
  symbol: string,
  timeframe: string,
): Promise<RobustResult> {
  // Fallback: not enough data to hold out a meaningful OOS tail
  if (candles.length < MIN_OOS_CANDLES) {
    const full = await simulateOnCandles(candles, params, capital, symbol, timeframe)
    return { oos: full, wfConsistency: full.metrics.netPnl > 0 ? 1 : 0 }
  }

  const warmup = warmupSize(params)

  // ── Out-of-sample tail (last 30%), indicators warmed up on prior candles ──
  const splitIndex = Math.floor(candles.length * SPLIT_RATIO)
  const splitDate = candles[splitIndex].timestamp
  const oosWithWarmup = candles.slice(Math.max(0, splitIndex - warmup))
  const pureOos = candles.slice(splitIndex)
  const oosRun = await simulateOnCandles(oosWithWarmup, params, capital, symbol, timeframe)
  const oosTrades = oosRun.trades.filter(t => t.entryTime >= splitDate)
  const oosMetrics = metricsFromSimTrades(oosTrades, capital, pureOos)
  const oos: SimResult = { ...oosRun, trades: oosTrades, metrics: oosMetrics }

  // ── Walk-forward: N non-overlapping windows, count net-profitable test segments ──
  const wfConsistency = await walkForwardConsistency(candles, params, capital, symbol, timeframe, warmup)

  return { oos, wfConsistency }
}

async function walkForwardConsistency(
  candles: OHLCVCandle[],
  params: StrategyParameters,
  capital: number,
  symbol: string,
  timeframe: string,
  warmup: number,
): Promise<number> {
  const windowSize = Math.floor(candles.length / WF_WINDOWS)
  const trainSize = Math.floor(windowSize * SPLIT_RATIO)
  const testSize = windowSize - trainSize
  if (trainSize < 50 || testSize < 20) {
    // Not enough data for walk-forward; degrade to a single OOS verdict
    return 0.5
  }

  let positive = 0
  let evaluated = 0
  for (let i = 0; i < WF_WINDOWS; i++) {
    const start = i * windowSize
    const trainEnd = start + trainSize
    const testEnd = Math.min(trainEnd + testSize, candles.length)
    const pureTest = candles.slice(trainEnd, testEnd)
    if (pureTest.length < 10) continue
    const testWithWarmup = candles.slice(Math.max(0, trainEnd - warmup), testEnd)
    const run = await simulateOnCandles(testWithWarmup, params, capital, symbol, timeframe)
    const testStart = pureTest[0].timestamp
    const testTrades = run.trades.filter(t => t.entryTime >= testStart)
    const netPnl = testTrades.reduce((s, t) => s + t.pnl, 0)
    evaluated++
    if (netPnl > 0) positive++
  }

  return evaluated > 0 ? positive / evaluated : 0
}
