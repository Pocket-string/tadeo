import type { SupabaseClient } from '@supabase/supabase-js'
import type { OHLCVCandle, Timeframe } from '@/features/market-data/types'
import type { StrategyParameters } from '@/types/database'
import { DEFAULT_STRATEGY_PARAMS } from '@/types/database'
import { FULL_SIGNAL_CONFIG } from '@/features/paper-trading/services/signalRegistry'
import { PAIR_CONFIG, type TradingPair } from '@/shared/lib/trading-pairs'
import { runAutoresearchLoop, getBestFromHistory, type CandleMap } from './autoresearchLoop'
import { evaluateRobust } from './robustEval'
import type {
  PipelineConfig,
  PipelineResult,
  ValidationResult,
  DerivedSemaphore,
  IterationResult,
} from '../types'

// ─── Pipeline Orchestrator (PRP-010 Fase B) — LOOP POR-PAR ───────────────────
// Cada par se optimiza y valida de forma INDEPENDIENTE (como el flujo CLI que
// logro 5/5), en vez de un unico loop con score = minimo global (el eslabon mas
// debil hacia imposible desplegar con 10 pares). Se despliega cada par que pase
// su propio gate; cada par desplegado obtiene su propia strategy.
// Sin fs (el IterationLogger usa fs y NO se importa aqui).

const SOFT_DEADLINE_MS = 280_000 // corta antes del limite del endpoint
const MIN_SCORE = 3              // Gate por-par: score minimo del loop (anti-overfit)
const MIN_WF_CONSISTENCY = 0.6   // validacion walk-forward por par

function deriveSemaphore(netPnlPct: number, wfConsistency: number, maxDrawdown: number): DerivedSemaphore {
  if (netPnlPct <= 0 || wfConsistency < 0.5) return 'red'
  if (wfConsistency < 0.6 || maxDrawdown >= 0.15) return 'yellow'
  return 'green'
}

function worstSemaphore(list: DerivedSemaphore[]): DerivedSemaphore {
  if (!list.length) return 'red'
  if (list.includes('red')) return 'red'
  if (list.includes('yellow')) return 'yellow'
  return 'green'
}

/** Carga candles por par (patron de scripts/run-autoresearch.ts, sin fs). */
async function loadCandles(
  supabase: SupabaseClient,
  pairs: { symbol: string; timeframe: Timeframe }[],
  monthsBack: number,
): Promise<CandleMap> {
  const candleMap: CandleMap = {}
  const startDate = new Date()
  startDate.setMonth(startDate.getMonth() - monthsBack)

  for (const { symbol, timeframe } of pairs) {
    const key = `${symbol}:${timeframe}`
    const { data, error } = await supabase
      .from('ohlcv_candles')
      .select('timestamp, open, high, low, close, volume')
      .eq('symbol', symbol)
      .eq('timeframe', timeframe)
      .gte('timestamp', startDate.toISOString())
      .order('timestamp', { ascending: true })
      .limit(50000)

    if (error) { console.warn(`[pipeline] ${key}: ${error.message}`); continue }
    if (!data || data.length < 50) { console.warn(`[pipeline] ${key}: ${data?.length ?? 0} candles (<50), skip`); continue }
    candleMap[key] = data as OHLCVCandle[]
  }
  return candleMap
}

/**
 * Lee el feedback del ultimo pipeline_run completado para sembrar el siguiente
 * (Outer Karpathy Loop — dormido mientras no haya live). Defensivo ante shapes.
 */
async function readPreviousFeedback(
  supabase: SupabaseClient,
  userId: string,
): Promise<{ excludedPairs: string[]; forced4h: string[]; seedParams: StrategyParameters | null }> {
  const { data } = await supabase
    .from('pipeline_runs')
    .select('feedback')
    .eq('user_id', userId)
    .in('status', ['deployed', 'promoted'])
    .order('created_at', { ascending: false })
    .limit(1)
    .maybeSingle()

  const fb = (data?.feedback ?? {}) as Record<string, unknown>
  const excludedPairs = Array.isArray(fb.excludedPairs) ? (fb.excludedPairs as string[]) : []
  const feeAnalysis = (fb.feeAnalysis ?? {}) as Record<string, unknown>
  const forced4h = Array.isArray(feeAnalysis.pairsAboveFeeThreshold)
    ? (feeAnalysis.pairsAboveFeeThreshold as string[])
    : []
  const seedParams = fb.seedParams && typeof fb.seedParams === 'object'
    ? (fb.seedParams as StrategyParameters)
    : null
  return { excludedPairs, forced4h, seedParams }
}

/** Optimiza un solo par con el loop Karpathy y devuelve su mejor resultado. */
async function optimizePair(
  pair: { symbol: string; timeframe: Timeframe },
  candles: OHLCVCandle[],
  baseParams: StrategyParameters,
  config: PipelineConfig,
): Promise<{ bestParams: StrategyParameters; bestScore: number; baselineScore: number; iters: number; kept: number }> {
  const key = `${pair.symbol}:${pair.timeframe}`
  const history: IterationResult[] = []
  const loop = runAutoresearchLoop({
    pairs: [pair],
    baseParams,
    maxIterations: config.iterations,
    targetScore: 5,
    capitalPerPair: config.capitalPerPair,
    monthsBack: config.monthsBack,
  }, { [key]: candles })
  for await (const it of loop) history.push(it)

  const { bestParams, bestScore, keptIterations } = getBestFromHistory(history)
  return {
    bestParams, bestScore,
    baselineScore: history[0]?.score ?? 0,
    iters: Math.max(0, history.length - 1),
    kept: Math.max(0, keptIterations.length - 1),
  }
}

export async function runPipeline(
  config: PipelineConfig,
  supabase: SupabaseClient,
): Promise<PipelineResult> {
  const startedAt = performance.now()

  const { data: runRow, error: insertErr } = await supabase
    .from('pipeline_runs')
    .insert({
      user_id: config.userId,
      trigger: config.trigger,
      status: 'running',
      autoresearch_config: {
        mode: 'per_pair',
        iterations: config.iterations,
        capitalPerPair: config.capitalPerPair,
        monthsBack: config.monthsBack,
        pairs: config.pairs,
      },
    })
    .select('id')
    .single()

  if (insertErr || !runRow) {
    throw new Error(`No se pudo crear pipeline_run: ${insertErr?.message ?? 'desconocido'}`)
  }
  const pipelineRunId: string = runRow.id

  const fail = async (reason: string): Promise<PipelineResult> => {
    await supabase.from('pipeline_runs').update({
      status: 'failed', rejection_reason: reason,
      completed_at: new Date().toISOString(),
      duration_ms: Math.round(performance.now() - startedAt),
    }).eq('id', pipelineRunId)
    return {
      pipelineRunId, status: 'failed',
      autoresearch: { baselineScore: 0, finalScore: 0, iterationsTotal: 0, iterationsKept: 0 },
      validation: null, deployment: null, rejectionReason: reason,
      durationMs: Math.round(performance.now() - startedAt),
    }
  }

  try {
    // Seeding de feedback previo (dormido mientras no haya live)
    const { excludedPairs, forced4h, seedParams } = await readPreviousFeedback(supabase, config.userId)
    let pairs = config.pairs.filter(p => !excludedPairs.includes(p.symbol))
    if (forced4h.length) {
      pairs = pairs.map(p => (forced4h.includes(p.symbol) ? { ...p, timeframe: '4h' as Timeframe } : p))
    }
    const baseParams: StrategyParameters = seedParams ?? {
      ...DEFAULT_STRATEGY_PARAMS,
      signal_systems: FULL_SIGNAL_CONFIG.map(s => ({ ...s })),
    }

    const candleMap = await loadCandles(supabase, pairs, config.monthsBack)
    const activePairs = pairs.filter(p => candleMap[`${p.symbol}:${p.timeframe}`])
    if (activePairs.length === 0) return fail('Sin candles suficientes para ningun par')

    // Sesiones activas (dedup)
    const { data: activeSessions } = await supabase
      .from('paper_sessions')
      .select('symbol, timeframe')
      .eq('user_id', config.userId)
      .eq('status', 'active')
    const activeSet = new Set((activeSessions ?? []).map(s => `${s.symbol}:${s.timeframe}`))

    const perPair: ValidationResult['perPair'] = []
    const deployedStrategyIds: string[] = []
    const deployedSessionIds: string[] = []
    const dateStr = new Date().toISOString().slice(0, 10)
    let maxBaseline = 0
    let maxFinal = 0
    let totalIters = 0
    let totalKept = 0

    // ── Loop POR-PAR ──
    for (const pair of activePairs) {
      if (performance.now() - startedAt > SOFT_DEADLINE_MS) {
        console.warn('[pipeline] deadline alcanzado, cortando pares restantes')
        break
      }
      const key = `${pair.symbol}:${pair.timeframe}`
      const candles = candleMap[key]

      const opt = await optimizePair(pair, candles, baseParams, config)
      maxBaseline = Math.max(maxBaseline, opt.baselineScore)
      maxFinal = Math.max(maxFinal, opt.bestScore)
      totalIters += opt.iters
      totalKept += opt.kept

      // Validacion robusta del par con SUS mejores params
      const { oos, wfConsistency } = await evaluateRobust(candles, opt.bestParams, config.capitalPerPair, pair.symbol, pair.timeframe)
      const m = oos.metrics
      const semaphore = deriveSemaphore(m.netPnlPct, wfConsistency, m.maxDrawdown)
      const passed =
        opt.bestScore >= MIN_SCORE &&
        m.netPnlPct > 0 &&
        semaphore !== 'red' &&
        wfConsistency >= MIN_WF_CONSISTENCY

      perPair.push({
        symbol: pair.symbol,
        timeframe: pair.timeframe,
        oosSemaphore: semaphore,
        oosWinRate: m.winRate,
        oosNetPnlPct: m.netPnlPct,
        oosMaxDrawdown: m.maxDrawdown,
        walkForwardConsistency: wfConsistency,
        passed,
      })

      // Deploy del par (su propia strategy), si pasa y no hay sesion activa
      if (passed && !activeSet.has(key)) {
        const stratName = `Pipeline-${dateStr}-${pair.symbol} (Score:${opt.bestScore}/5, WF:${Math.round(wfConsistency * 100)}%)`
        const { data: strategy } = await supabase
          .from('strategies')
          .insert({
            user_id: config.userId,
            name: stratName,
            description: `Auto-pipeline por-par. OOS WR ${(m.winRate * 100).toFixed(0)}%, walk-forward ${(wfConsistency * 100).toFixed(0)}%. Score ${opt.bestScore}/5.`,
            status: 'validated',
            parameters: opt.bestParams,
          })
          .select('id')
          .single()
        if (strategy) {
          const riskTier = PAIR_CONFIG[pair.symbol as TradingPair]?.riskTier ?? 'conservative'
          const { data: session } = await supabase
            .from('paper_sessions')
            .insert({
              user_id: config.userId,
              strategy_id: strategy.id,
              symbol: pair.symbol,
              timeframe: pair.timeframe,
              initial_capital: 100,
              current_capital: 100,
              risk_tier: riskTier,
              metadata: { source: 'pipeline', pipeline_run_id: pipelineRunId },
            })
            .select('id')
            .single()
          if (session) {
            deployedStrategyIds.push(strategy.id)
            deployedSessionIds.push(session.id)
          }
        }
      }
    }

    const overallConsistency = perPair.length
      ? perPair.reduce((s, p) => s + p.walkForwardConsistency, 0) / perPair.length
      : 0
    const validation: ValidationResult = {
      perPair,
      overallConsistency,
      overallSemaphore: worstSemaphore(perPair.map(p => p.oosSemaphore)),
    }

    const deployed = deployedSessionIds.length > 0
    const status = deployed ? 'deployed' : 'rejected'
    const passedCount = perPair.filter(p => p.passed).length
    const rejectionReason = deployed
      ? null
      : `Ningun par desplegado: ${passedCount} pasaron el gate (score>=${MIN_SCORE} + OOS/WF), 0 sesiones creadas`

    await supabase.from('pipeline_runs').update({
      status,
      baseline_score: maxBaseline,
      final_score: maxFinal,
      iterations_total: totalIters,
      iterations_kept: totalKept,
      best_params: null, // los params viven por-strategy (una por par)
      validation_result: validation,
      walk_forward_consistency: Number(overallConsistency.toFixed(2)),
      oos_semaphore: validation.overallSemaphore,
      deployed_strategy_id: deployedStrategyIds[0] ?? null,
      deployed_session_ids: deployedSessionIds,
      rejection_reason: rejectionReason,
      completed_at: new Date().toISOString(),
      duration_ms: Math.round(performance.now() - startedAt),
    }).eq('id', pipelineRunId)

    return {
      pipelineRunId,
      status,
      autoresearch: { baselineScore: maxBaseline, finalScore: maxFinal, iterationsTotal: totalIters, iterationsKept: totalKept },
      validation,
      deployment: deployed ? { strategyIds: deployedStrategyIds, sessionIds: deployedSessionIds } : null,
      rejectionReason,
      durationMs: Math.round(performance.now() - startedAt),
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
}
