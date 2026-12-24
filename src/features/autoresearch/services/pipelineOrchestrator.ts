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

// ─── Pipeline Orchestrator (PRP-010 Fase B) ─────────────────────────────────
// Encadena: autoresearch loop -> validacion robusta (OOS + walk-forward) -> gates
// -> auto-deploy a PAPER. Sin fs (el IterationLogger usa fs y NO se importa aqui;
// en server se usa console.log). Pensado para correr dentro de maxDuration=300.

const SOFT_DEADLINE_MS = 280_000 // corta el loop antes del limite del endpoint
const MIN_SCORE = 3              // Gate 1: score minimo del loop (anti-overfit)
const MIN_PASSING_PAIRS = 3      // Gate 2: pares validados minimos (arranque en frio)
const MIN_WF_CONSISTENCY = 0.6   // Gate 2: consistencia walk-forward promedio

/** Deriva un semaforo a partir del resultado de robustEval (que no trae semaforo). */
function deriveSemaphore(netPnlPct: number, wfConsistency: number, maxDrawdown: number): DerivedSemaphore {
  if (netPnlPct <= 0 || wfConsistency < 0.5) return 'red'
  if (wfConsistency < 0.6 || maxDrawdown >= 0.15) return 'yellow'
  return 'green'
}

function worstSemaphore(list: DerivedSemaphore[]): DerivedSemaphore {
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

export async function runPipeline(
  config: PipelineConfig,
  supabase: SupabaseClient,
): Promise<PipelineResult> {
  const startedAt = performance.now()

  // 1. Crear fila pipeline_runs (status running)
  const { data: runRow, error: insertErr } = await supabase
    .from('pipeline_runs')
    .insert({
      user_id: config.userId,
      trigger: config.trigger,
      status: 'running',
      autoresearch_config: {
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
    // 2. Seeding de feedback previo (dormido mientras no haya live)
    const { excludedPairs, forced4h, seedParams } = await readPreviousFeedback(supabase, config.userId)
    let pairs = config.pairs.filter(p => !excludedPairs.includes(p.symbol))
    if (forced4h.length) {
      pairs = pairs.map(p => (forced4h.includes(p.symbol) ? { ...p, timeframe: '4h' as Timeframe } : p))
    }
    const baseParams: StrategyParameters = seedParams ?? {
      ...DEFAULT_STRATEGY_PARAMS,
      signal_systems: FULL_SIGNAL_CONFIG.map(s => ({ ...s })),
    }

    // 3. Cargar candles
    const candleMap = await loadCandles(supabase, pairs, config.monthsBack)
    const activePairs = pairs.filter(p => candleMap[`${p.symbol}:${p.timeframe}`])
    if (activePairs.length === 0) return fail('Sin candles suficientes para ningun par')

    // 4. Loop Karpathy (con corte por deadline)
    const history: IterationResult[] = []
    const loop = runAutoresearchLoop({
      pairs: activePairs,
      baseParams,
      maxIterations: config.iterations,
      targetScore: 5,
      capitalPerPair: config.capitalPerPair,
      monthsBack: config.monthsBack,
    }, candleMap)

    for await (const it of loop) {
      history.push(it)
      if (performance.now() - startedAt > SOFT_DEADLINE_MS) {
        console.warn('[pipeline] deadline alcanzado, cortando loop con best-so-far')
        break
      }
    }

    const baselineScore = history[0]?.score ?? 0
    const { bestParams, bestScore, keptIterations } = getBestFromHistory(history)

    // 5. Gate 1: score minimo
    if (bestScore < MIN_SCORE) {
      await supabase.from('pipeline_runs').update({
        status: 'rejected',
        rejection_reason: `Score ${bestScore}/5 < ${MIN_SCORE} (riesgo de overfit)`,
        baseline_score: baselineScore, final_score: bestScore,
        iterations_total: Math.max(0, history.length - 1), iterations_kept: Math.max(0, keptIterations.length - 1),
        best_params: bestParams,
        completed_at: new Date().toISOString(),
        duration_ms: Math.round(performance.now() - startedAt),
      }).eq('id', pipelineRunId)
      return {
        pipelineRunId, status: 'rejected',
        autoresearch: { baselineScore, finalScore: bestScore, iterationsTotal: Math.max(0, history.length - 1), iterationsKept: Math.max(0, keptIterations.length - 1) },
        validation: null, deployment: null,
        rejectionReason: `Score ${bestScore}/5 < ${MIN_SCORE}`,
        durationMs: Math.round(performance.now() - startedAt),
      }
    }

    // 6. Validacion por par con el MISMO motor que paper/live (robustEval)
    const perPair: ValidationResult['perPair'] = []
    for (const { symbol, timeframe } of activePairs) {
      const candles = candleMap[`${symbol}:${timeframe}`]
      if (!candles) continue
      const { oos, wfConsistency } = await evaluateRobust(candles, bestParams, config.capitalPerPair, symbol, timeframe)
      const m = oos.metrics
      const semaphore = deriveSemaphore(m.netPnlPct, wfConsistency, m.maxDrawdown)
      const passed = m.netPnlPct > 0 && semaphore !== 'red' && wfConsistency >= MIN_WF_CONSISTENCY
      perPair.push({
        symbol, timeframe,
        oosSemaphore: semaphore,
        oosWinRate: m.winRate,
        oosNetPnlPct: m.netPnlPct,
        oosMaxDrawdown: m.maxDrawdown,
        walkForwardConsistency: wfConsistency,
        passed,
      })
    }

    const passedPairs = perPair.filter(p => p.passed)
    const overallConsistency = perPair.length
      ? perPair.reduce((s, p) => s + p.walkForwardConsistency, 0) / perPair.length
      : 0
    const validation: ValidationResult = {
      perPair,
      overallConsistency,
      overallSemaphore: worstSemaphore(perPair.map(p => p.oosSemaphore)),
    }

    // 7. Gate 2: validacion global
    if (passedPairs.length < MIN_PASSING_PAIRS || overallConsistency < MIN_WF_CONSISTENCY) {
      const reason = `Validacion insuficiente: ${passedPairs.length}/${MIN_PASSING_PAIRS} pares, WF ${(overallConsistency * 100).toFixed(0)}%`
      await supabase.from('pipeline_runs').update({
        status: 'rejected', rejection_reason: reason,
        baseline_score: baselineScore, final_score: bestScore,
        iterations_total: Math.max(0, history.length - 1), iterations_kept: Math.max(0, keptIterations.length - 1),
        best_params: bestParams, validation_result: validation,
        walk_forward_consistency: Number(overallConsistency.toFixed(2)),
        oos_semaphore: validation.overallSemaphore,
        completed_at: new Date().toISOString(),
        duration_ms: Math.round(performance.now() - startedAt),
      }).eq('id', pipelineRunId)
      return {
        pipelineRunId, status: 'rejected',
        autoresearch: { baselineScore, finalScore: bestScore, iterationsTotal: Math.max(0, history.length - 1), iterationsKept: Math.max(0, keptIterations.length - 1) },
        validation, deployment: null, rejectionReason: reason,
        durationMs: Math.round(performance.now() - startedAt),
      }
    }

    // 8. Deploy a paper (patron discover): 1 strategy + N paper_sessions
    const dateStr = new Date().toISOString().slice(0, 10)
    const stratName = `Pipeline-${dateStr} (Score:${bestScore}/5, WF:${Math.round(overallConsistency * 100)}%)`
    const { data: strategy, error: stratErr } = await supabase
      .from('strategies')
      .insert({
        user_id: config.userId,
        name: stratName,
        description: `Auto-pipeline. ${passedPairs.length} pares validados (OOS + walk-forward). Score ${bestScore}/5.`,
        status: 'validated',
        parameters: bestParams,
      })
      .select('id')
      .single()

    if (stratErr || !strategy) return fail(`No se pudo crear strategy: ${stratErr?.message ?? 'desconocido'}`)

    // Dedup: no crear sesion si el par ya tiene una activa
    const { data: activeSessions } = await supabase
      .from('paper_sessions')
      .select('symbol, timeframe')
      .eq('user_id', config.userId)
      .eq('status', 'active')
    const activeSet = new Set((activeSessions ?? []).map(s => `${s.symbol}:${s.timeframe}`))

    const sessionIds: string[] = []
    for (const p of passedPairs) {
      if (activeSet.has(`${p.symbol}:${p.timeframe}`)) continue
      const riskTier = PAIR_CONFIG[p.symbol as TradingPair]?.riskTier ?? 'conservative'
      const { data: session } = await supabase
        .from('paper_sessions')
        .insert({
          user_id: config.userId,
          strategy_id: strategy.id,
          symbol: p.symbol,
          timeframe: p.timeframe,
          initial_capital: 100,
          current_capital: 100,
          risk_tier: riskTier,
          metadata: { source: 'pipeline', pipeline_run_id: pipelineRunId },
        })
        .select('id')
        .single()
      if (session) sessionIds.push(session.id)
    }

    // 9. Cerrar pipeline_run como deployed
    await supabase.from('pipeline_runs').update({
      status: 'deployed',
      baseline_score: baselineScore, final_score: bestScore,
      iterations_total: Math.max(0, history.length - 1), iterations_kept: Math.max(0, keptIterations.length - 1),
      best_params: bestParams,
      best_signal_config: bestParams.signal_systems ?? null,
      validation_result: validation,
      walk_forward_consistency: Number(overallConsistency.toFixed(2)),
      oos_semaphore: validation.overallSemaphore,
      deployed_strategy_id: strategy.id,
      deployed_session_ids: sessionIds,
      completed_at: new Date().toISOString(),
      duration_ms: Math.round(performance.now() - startedAt),
    }).eq('id', pipelineRunId)

    return {
      pipelineRunId, status: 'deployed',
      autoresearch: { baselineScore, finalScore: bestScore, iterationsTotal: Math.max(0, history.length - 1), iterationsKept: Math.max(0, keptIterations.length - 1) },
      validation,
      deployment: { strategyId: strategy.id, sessionIds },
      rejectionReason: null,
      durationMs: Math.round(performance.now() - startedAt),
    }
  } catch (err) {
    return fail(err instanceof Error ? err.message : String(err))
  }
}
