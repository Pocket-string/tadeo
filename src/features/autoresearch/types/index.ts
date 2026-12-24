import type { StrategyParameters } from '@/types/database'
import type { SignalSystemConfig } from '@/features/paper-trading/services/signalRegistry'
import type { Timeframe } from '@/features/market-data/types'

// ─── Config ─────────────────────────────────────────────────────────────────

export interface AutoresearchConfig {
  /** Pairs to evaluate on (varied inputs — Karpathy principle) */
  pairs: { symbol: string; timeframe: Timeframe }[]
  /** Starting strategy parameters */
  baseParams: StrategyParameters
  /** Max iterations before stopping */
  maxIterations: number
  /** Target binary score (default: 5 = all criteria pass) */
  targetScore: number
  /** Simulated capital per pair */
  capitalPerPair: number
  /** Months of historical data to use */
  monthsBack: number
}

// ─── Mutation ───────────────────────────────────────────────────────────────

export type MutationCategory =
  | 'weight'      // Signal weight adjustment
  | 'sl_tp'       // Stop loss / take profit multipliers
  | 'indicator'   // Indicator periods (EMA, RSI, MACD, BB)
  | 'toggle'      // Signal enable/disable
  | 'threshold'   // Composite confidence threshold
  | 'trailing'    // Trailing stop config

export interface MutationResult {
  params: StrategyParameters
  hypothesis: string
  category: MutationCategory
  paramKey: string
  oldValue: number | boolean | string
  newValue: number | boolean | string
}

// ─── Evaluation ─────────────────────────────────────────────────────────────

export interface BinaryEvalResult {
  /** Which criteria passed [profitable, winRate, sharpe, drawdown, trades] */
  passed: boolean[]
  /** Count of passed criteria (0-5) */
  score: number
  /** Max possible score */
  maxScore: number
  /** Labels for each criterion */
  labels: string[]
}

export interface PairResult {
  symbol: string
  timeframe: string
  trades: number
  winRate: number
  netPnlPct: number
  sharpeRatio: number
  maxDrawdown: number
  profitFactor: number
  eval: BinaryEvalResult
}

export interface AggregateMetrics {
  avgWinRate: number
  avgNetPnlPct: number
  avgSharpe: number
  worstDrawdown: number
  totalTrades: number
  /** How many pairs improved vs previous best */
  pairsImproved: number
  pairsDegraded: number
}

// ─── Iteration ──────────────────────────────────────────────────────────────

export type IterationStatus = 'baseline' | 'keep' | 'discard' | 'crash'

export interface IterationResult {
  iteration: number
  score: number
  maxScore: number
  pct: number
  status: IterationStatus
  hypothesis: string
  category: MutationCategory | 'baseline'
  paramKey: string
  oldValue: string
  newValue: string
  pairResults: PairResult[]
  aggregate: AggregateMetrics
  paramsSnapshot: StrategyParameters
  durationMs: number
}

// ─── Run ────────────────────────────────────────────────────────────────────

export interface AutoresearchRun {
  id: string
  config: AutoresearchConfig
  baselineScore: number
  finalScore: number | null
  bestParams: StrategyParameters | null
  iterationsTotal: number
  iterationsKept: number
  status: 'running' | 'completed' | 'stopped'
  history: IterationResult[]
}

// ─── Pipeline (PRP-010: autoresearch -> validacion -> deploy a paper) ─────────

export interface PipelineConfig {
  userId: string
  pairs: { symbol: string; timeframe: Timeframe }[]
  /** Max iteraciones del loop Karpathy (default 40, seguro para maxDuration) */
  iterations: number
  /** Capital simulado por par (default 100) */
  capitalPerPair: number
  /** Meses de historico a cargar (default 6) */
  monthsBack: number
  trigger: 'weekly_cron' | 'manual'
}

/** Semaforo derivado de robustEval (robustEval no devuelve semaforo propio) */
export type DerivedSemaphore = 'green' | 'yellow' | 'red'

export interface ValidationResult {
  perPair: {
    symbol: string
    timeframe: string
    oosSemaphore: DerivedSemaphore
    oosWinRate: number
    oosNetPnlPct: number
    oosMaxDrawdown: number
    walkForwardConsistency: number // 0-1
    passed: boolean
  }[]
  /** Promedio de wfConsistency entre pares validados */
  overallConsistency: number
  /** Peor semaforo entre pares */
  overallSemaphore: DerivedSemaphore
}

export interface PipelineResult {
  pipelineRunId: string
  status: 'deployed' | 'rejected' | 'failed'
  autoresearch: {
    baselineScore: number
    finalScore: number
    iterationsTotal: number
    iterationsKept: number
  }
  validation: ValidationResult | null
  /** Una strategy por par desplegado (loop por-par). */
  deployment: { strategyIds: string[]; sessionIds: string[] } | null
  rejectionReason: string | null
  durationMs: number
}

// ─── Promotion gate (PRP-011: paper -> live, APROBACION MANUAL) ───────────────

export interface HolyGrailProgress {
  wrAbove55: boolean      // WR > 55%
  sharpeAbove1_5: boolean // Sharpe > 1.5
  ddBelow15: boolean      // max DD < 15%
  pfAbove1_5: boolean     // Profit Factor > 1.5
  wfAbove60: boolean      // walk-forward consistency > 60%
  feeBelow10: boolean     // fee/reward < 10%
  score: number           // 0-6
  isHolyGrail: boolean    // los 6 cumplidos
}

export interface PromotionGateResult {
  /**
   * APROBACION MANUAL: el cron solo PROPONE, nunca abre sesiones live.
   * 'propose_high' = 7/7 gates, 'propose_normal' = 5-6/7, 'reject' = <5/7.
   */
  decision: 'propose_high' | 'propose_normal' | 'reject'
  gatesPassed: number
  gatesTotal: 7
  gates: {
    profitable: boolean           // net_pnl > 0
    wrStable: boolean             // |paper_wr - predicted_wr| <= 0.10
    ddControlled: boolean         // max_dd < 0.15
    sufficientTrades: boolean     // total_trades >= 10
    noPairDegradation: boolean    // net_pnl_pct > -5%
    backtestRealityCheck: boolean // paper_wr dentro de 20% del backtest_wr
    feeRatioHealthy: boolean      // fee/reward estimado < 10%
  }
  reason: string
  holyGrailProgress: HolyGrailProgress
}

// ─── Outer Karpathy Loop (PRP-011: feedback live -> siguiente ciclo) ──────────

export interface KarpathyDecision {
  decision: 'keep' | 'mutate' | 'discard' | 'promote'
  reason: string
  mutation?: {
    type: 'timeframe_shift' | 'param_mutation' | 'signal_reweight' | 'capital_adjust'
    details: Record<string, unknown>
  }
  holyGrailProgress: HolyGrailProgress
}
