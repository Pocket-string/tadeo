import type { SimResult } from '@/features/paper-trading/services/turboSimulator'
import type { BinaryEvalResult, PairResult, AggregateMetrics } from '../types'

// ─── Binary Evaluation Criteria (Out-of-Sample + Walk-Forward) ────────────────
// Scored on HELD-OUT data (OOS tail metrics + walk-forward consistency), NOT the
// in-sample fit — this is the overfitting guard. Each criterion is pass/fail
// (Karpathy principle). Calibrated for $100 capital, 0.2% roundtrip Binance fees.
//
// A strategy with too few OOS trades can pass by luck, so significance is a HARD
// precondition (score 0 if not met) rather than a scored slot — this keeps the
// 5-criteria arity the rest of the loop/script depends on.

const MIN_OOS_TRADES = 8

interface EvalInput {
  metrics: SimResult['metrics']   // out-of-sample metrics
  wfConsistency: number           // fraction of walk-forward windows net-profitable (0..1)
}

const CRITERIA = [
  { label: 'oosProfitable', test: (m: EvalInput) => m.metrics.netPnlPct > 0 },
  { label: 'oosWinRate≥42%', test: (m: EvalInput) => m.metrics.winRate >= 0.42 },
  { label: 'oosSharpe>0', test: (m: EvalInput) => m.metrics.sharpeRatio > 0 },
  { label: 'oosDD<20%', test: (m: EvalInput) => m.metrics.maxDrawdown < 0.20 },
  { label: 'wfConsist≥60%', test: (m: EvalInput) => m.wfConsistency >= 0.6 },
] as const

/**
 * Evaluate out-of-sample metrics + walk-forward consistency against 5 binary
 * criteria. Returns an all-fail result if OOS trade count is below the
 * significance floor (anti-fluke guard).
 */
export function evaluateBinary(metrics: SimResult['metrics'], wfConsistency: number): BinaryEvalResult {
  const labels = CRITERIA.map(c => c.label)
  if (metrics.totalTrades < MIN_OOS_TRADES) {
    return { passed: CRITERIA.map(() => false), score: 0, maxScore: CRITERIA.length, labels }
  }
  const input: EvalInput = { metrics, wfConsistency }
  const passed = CRITERIA.map(c => c.test(input))
  return {
    passed,
    score: passed.filter(Boolean).length,
    maxScore: CRITERIA.length,
    labels,
  }
}

/**
 * Evaluate a robust result (OOS SimResult + walk-forward consistency) into a
 * full PairResult. All reported metrics are out-of-sample.
 */
export function evaluatePair(oos: SimResult, wfConsistency: number): PairResult {
  return {
    symbol: oos.symbol,
    timeframe: oos.timeframe,
    trades: oos.metrics.totalTrades,
    winRate: oos.metrics.winRate,
    netPnlPct: oos.metrics.netPnlPct,
    sharpeRatio: oos.metrics.sharpeRatio,
    maxDrawdown: oos.metrics.maxDrawdown,
    profitFactor: oos.metrics.profitFactor,
    eval: evaluateBinary(oos.metrics, wfConsistency),
  }
}

/**
 * Aggregate results across multiple pairs.
 * Score = minimum score across all pairs (conservative — weakest link).
 */
export function aggregatePairResults(
  pairResults: PairResult[],
  previousBest?: PairResult[],
): { score: number; aggregate: AggregateMetrics } {
  const n = pairResults.length
  if (n === 0) return { score: 0, aggregate: emptyAggregate() }

  // Conservative: use minimum score across pairs (not average)
  const score = Math.min(...pairResults.map(p => p.eval.score))

  // Count improvements vs degradations
  let pairsImproved = 0
  let pairsDegraded = 0
  if (previousBest) {
    for (const pr of pairResults) {
      const prev = previousBest.find(p => p.symbol === pr.symbol && p.timeframe === pr.timeframe)
      if (prev) {
        if (pr.eval.score > prev.eval.score) pairsImproved++
        else if (pr.eval.score < prev.eval.score) pairsDegraded++
      }
    }
  }

  return {
    score,
    aggregate: {
      avgWinRate: pairResults.reduce((s, p) => s + p.winRate, 0) / n,
      avgNetPnlPct: pairResults.reduce((s, p) => s + p.netPnlPct, 0) / n,
      avgSharpe: pairResults.reduce((s, p) => s + p.sharpeRatio, 0) / n,
      worstDrawdown: Math.max(...pairResults.map(p => p.maxDrawdown)),
      totalTrades: pairResults.reduce((s, p) => s + p.trades, 0),
      pairsImproved,
      pairsDegraded,
    },
  }
}

function emptyAggregate(): AggregateMetrics {
  return {
    avgWinRate: 0,
    avgNetPnlPct: 0,
    avgSharpe: 0,
    worstDrawdown: 0,
    totalTrades: 0,
    pairsImproved: 0,
    pairsDegraded: 0,
  }
}
