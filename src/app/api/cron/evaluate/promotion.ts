import type { SupabaseClient } from '@supabase/supabase-js'
import { evaluatePromotion, estimateFeeRatio } from '@/features/autoresearch/services/promotionGate'
import { promotedCapitalFor } from '@/features/live-trading/services/liveSessionCreator'
import { collectLiveFeedback } from '@/features/autoresearch/services/liveFeedbackCollector'
import { evaluateOuterLoop } from '@/features/autoresearch/services/outerKarpathyLoop'

// ─── Promotion Gate + Outer Karpathy Loop (PRP-011, APROBACION MANUAL) ───────
// Corre al final del cron evaluate. El gate SOLO propone (inserta
// paper_session_proposals de tipo 'promote_to_live' + promotion_events); jamas
// abre una sesion live. El outer loop recoge feedback paper-vs-live y lo persiste
// (dormido mientras no existan sesiones live promovidas).

const MIN_AGE_DAYS = 7
const MIN_TRADES = 10

interface TradeRow { pnl: number | string; pnl_pct: number | string }

/** Metricas a partir de trades cerrados (misma forma que el loop del evaluate). */
function computeMetrics(trades: TradeRow[], initialCapital: number) {
  const total = trades.length
  const winners = trades.filter(t => Number(t.pnl) > 0)
  const losers = trades.filter(t => Number(t.pnl) <= 0)
  const winRate = total > 0 ? winners.length / total : 0
  const grossProfit = winners.reduce((s, t) => s + Number(t.pnl), 0)
  const grossLoss = Math.abs(losers.reduce((s, t) => s + Number(t.pnl), 0))
  const profitFactor = grossLoss > 0 ? grossProfit / grossLoss : grossProfit > 0 ? 999 : 0
  const netPnl = trades.reduce((s, t) => s + Number(t.pnl), 0)
  const avgTradePnl = total > 0 ? netPnl / total : 0

  const returns = trades.map(t => Number(t.pnl_pct))
  const avgReturn = returns.length ? returns.reduce((s, r) => s + r, 0) / returns.length : 0
  const stdReturn = returns.length > 1
    ? Math.sqrt(returns.reduce((s, r) => s + (r - avgReturn) ** 2, 0) / (returns.length - 1))
    : 0
  const sharpe = stdReturn > 0 ? (avgReturn / stdReturn) * Math.sqrt(252) : 0

  let peak = initialCapital
  let equity = initialCapital
  let maxDD = 0
  for (const t of trades) {
    equity += Number(t.pnl)
    if (equity > peak) peak = equity
    const dd = peak > 0 ? (peak - equity) / peak : 0
    if (dd > maxDD) maxDD = dd
  }

  return { total, winRate, profitFactor, netPnl, avgTradePnl, sharpe, maxDD, winners: winners.length }
}

export interface PromotionSummary {
  eligible: number
  proposed_high: number
  proposed_normal: number
  rejected: number
  outer_iterations: number
}

export async function runPromotionGate(supabase: SupabaseClient): Promise<PromotionSummary> {
  const summary: PromotionSummary = {
    eligible: 0, proposed_high: 0, proposed_normal: 0, rejected: 0, outer_iterations: 0,
  }

  // Sesiones candidatas: activas, con historia suficiente y origen pipeline/turbo.
  const { data: sessions } = await supabase
    .from('paper_sessions')
    .select('*')
    .eq('status', 'active')
    .gte('total_trades', MIN_TRADES)

  const now = Date.now()
  const eligible = (sessions ?? []).filter(s => {
    const source = (s.metadata as { source?: string } | null)?.source
    if (source !== 'pipeline' && source !== 'turbo') return false
    const ageDays = s.created_at ? (now - new Date(s.created_at).getTime()) / 86_400_000 : 0
    return ageDays >= MIN_AGE_DAYS
  })
  summary.eligible = eligible.length

  for (const session of eligible) {
    try {
      const { data: trades } = await supabase
        .from('paper_trades')
        .select('pnl, pnl_pct')
        .eq('session_id', session.id)
        .eq('status', 'closed')
      if (!trades || trades.length < MIN_TRADES) continue

      const m = computeMetrics(trades as TradeRow[], Number(session.initial_capital))

      // Prediccion del pipeline_run (si la sesion vino del pipeline)
      const pipelineRunId = (session.metadata as { pipeline_run_id?: string } | null)?.pipeline_run_id ?? null
      let predictedWR = m.winRate
      let backtestWR = m.winRate
      let wfConsistency = 0.6
      if (pipelineRunId) {
        const { data: run } = await supabase
          .from('pipeline_runs')
          .select('validation_result, walk_forward_consistency')
          .eq('id', pipelineRunId)
          .maybeSingle()
        if (run) {
          wfConsistency = Number(run.walk_forward_consistency ?? 0.6)
          const perPair = (run.validation_result as { perPair?: { symbol: string; timeframe: string; oosWinRate: number }[] } | null)?.perPair ?? []
          const match = perPair.find(p => p.symbol === session.symbol && p.timeframe === session.timeframe)
          if (match) { predictedWR = Number(match.oosWinRate); backtestWR = Number(match.oosWinRate) }
        }
      }

      const feeRatio = estimateFeeRatio(session.timeframe, m.avgTradePnl)
      const gate = evaluatePromotion(
        {
          net_pnl: m.netPnl,
          total_trades: m.total,
          winning_trades: m.winners,
          max_drawdown: m.maxDD,
          initial_capital: Number(session.initial_capital),
          symbol: session.symbol,
          timeframe: session.timeframe,
        },
        predictedWR, backtestWR, wfConsistency, feeRatio,
        { sharpeRatio: m.sharpe, profitFactor: m.profitFactor },
      )

      const paperMetrics = {
        winRate: m.winRate, sharpe: m.sharpe, profitFactor: m.profitFactor,
        maxDrawdown: m.maxDD, netPnl: m.netPnl, totalTrades: m.total, feeRatio,
      }

      if (gate.decision === 'reject') {
        // Retirar: parar sesion + retirar strategy + auditar
        await supabase.from('paper_sessions').update({
          status: 'stopped', stopped_at: new Date().toISOString(), max_drawdown: m.maxDD,
        }).eq('id', session.id)
        await supabase.from('strategies').update({ status: 'retired' }).eq('id', session.strategy_id)
        await supabase.from('promotion_events').insert({
          pipeline_run_id: pipelineRunId, paper_session_id: session.id,
          decision: 'rejected', gates_passed: gate.gatesPassed, gates_total: 7,
          gate_results: gate.gates, paper_metrics: paperMetrics,
          backtest_prediction: { predictedWR, backtestWR, wfConsistency },
        })
        await supabase.from('paper_session_events').insert({
          session_id: session.id, event_type: 'promotion_rejected',
          reason: gate.reason, metrics_snapshot: paperMetrics,
        })
        if (pipelineRunId) {
          await supabase.from('pipeline_runs').update({
            status: 'rejected', rejection_reason: `Promotion gate: ${gate.reason}`,
          }).eq('id', pipelineRunId)
        }
        summary.rejected++
        continue
      }

      // propose_high / propose_normal: dedup de propuesta pendiente
      const { data: existing } = await supabase
        .from('paper_session_proposals')
        .select('id')
        .eq('session_id', session.id)
        .eq('proposal_type', 'promote_to_live')
        .eq('status', 'pending')
        .maybeSingle()
      if (existing) continue

      const confidence = gate.decision === 'propose_high' ? 'high' : 'normal'
      const suggestedCapital = promotedCapitalFor(session.symbol, session.timeframe)

      await supabase.from('paper_session_proposals').insert({
        session_id: session.id,
        user_id: session.user_id,
        proposal_type: 'promote_to_live',
        proposed_value: {
          strategy_id: session.strategy_id,
          symbol: session.symbol,
          timeframe: session.timeframe,
          pipeline_run_id: pipelineRunId,
          wf_consistency: wfConsistency,
          confidence,
          gates_passed: gate.gatesPassed,
          gate_results: gate.gates,
          holy_grail: gate.holyGrailProgress,
          suggested_capital: suggestedCapital,
          paper_metrics: paperMetrics,
        },
        reason: `Promover a LIVE (${gate.gatesPassed}/7 gates, ${confidence}). Capital sugerido $${suggestedCapital} conservador. ${gate.reason}`,
      })

      await supabase.from('promotion_events').insert({
        pipeline_run_id: pipelineRunId, paper_session_id: session.id,
        decision: gate.decision === 'propose_high' ? 'proposed_high' : 'proposed_normal',
        gates_passed: gate.gatesPassed, gates_total: 7,
        gate_results: gate.gates, paper_metrics: paperMetrics,
        backtest_prediction: { predictedWR, backtestWR, wfConsistency },
        capital_allocated: suggestedCapital,
      })

      await supabase.from('paper_session_events').insert({
        session_id: session.id, event_type: 'promotion_proposed',
        reason: gate.reason, metrics_snapshot: paperMetrics,
      })

      if (gate.decision === 'propose_high') summary.proposed_high++
      else summary.proposed_normal++
    } catch (err) {
      console.warn(`[promotion] ${session.symbol}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }

  // ─── Outer Karpathy Loop: feedback live -> siguiente ciclo (dormido sin live) ─
  summary.outer_iterations = await runOuterLoop(supabase)

  return summary
}

/**
 * Recorre las sesiones live auto-promovidas (source='manual_promoted') con 7+ dias
 * de datos, recoge feedback paper-vs-live, decide keep/mutate/discard/promote y
 * persiste la iteracion + el feedback en pipeline_runs.
 */
async function runOuterLoop(supabase: SupabaseClient): Promise<number> {
  const { data: liveSessions } = await supabase
    .from('live_sessions')
    .select('*')
    .eq('status', 'active')
    .gte('total_trades', MIN_TRADES)

  const now = Date.now()
  const promoted = (liveSessions ?? []).filter(s => {
    const source = (s.metadata as { source?: string } | null)?.source
    if (source !== 'manual_promoted') return false
    const ageDays = s.created_at ? (now - new Date(s.created_at).getTime()) / 86_400_000 : 0
    return ageDays >= MIN_AGE_DAYS
  })

  let iterations = 0
  for (const live of promoted) {
    try {
      const pipelineRunId = (live.metadata as { pipeline_run_id?: string } | null)?.pipeline_run_id ?? null
      const userId = live.user_id as string
      const feedback = await collectLiveFeedback(supabase, userId, pipelineRunId)

      const pair = feedback.pairPerformance.find(p => p.symbol === live.symbol)
      const liveMetrics = {
        winRate: pair?.liveWR ?? 0,
        sharpeRatio: 0,
        maxDrawdown: Number(live.max_drawdown_pct ?? 0),
        profitFactor: 0,
        feeRatio: pair?.feeRatio ?? feedback.feeAnalysis.overallFeeRatio,
        totalTrades: Number(live.total_trades ?? 0),
        symbol: live.symbol,
        timeframe: live.timeframe,
      }
      const paperMetrics = {
        winRate: pair?.paperWR ?? 0,
        sharpeRatio: 0,
        maxDrawdown: 0,
      }
      const wfConsistency = Number((live.metadata as { wf_consistency?: number } | null)?.wf_consistency ?? 0.6)

      const decision = evaluateOuterLoop(liveMetrics, paperMetrics, wfConsistency, iterations + 1)

      await supabase.from('karpathy_iterations').insert({
        user_id: userId,
        pipeline_run_id: pipelineRunId,
        iteration_number: iterations + 1,
        strategy_ids: [live.strategy_id],
        symbols: [live.symbol],
        avg_paper_wr: paperMetrics.winRate,
        avg_live_wr: liveMetrics.winRate,
        avg_sharpe: liveMetrics.sharpeRatio,
        worst_drawdown: liveMetrics.maxDrawdown,
        avg_fee_ratio: liveMetrics.feeRatio,
        decision: decision.decision,
        mutation_applied: decision.mutation ?? null,
        reason: decision.reason,
        holy_grail_score: decision.holyGrailProgress.score,
        holy_grail_details: decision.holyGrailProgress,
      })

      // Persistir feedback en el pipeline_run para sembrar el proximo ciclo.
      if (pipelineRunId) {
        await supabase.from('pipeline_runs').update({
          feedback: {
            excludedPairs: feedback.excludedPairs,
            feeAnalysis: feedback.feeAnalysis,
            parameterInsights: feedback.parameterInsights,
            lastDecision: decision.decision,
          },
        }).eq('id', pipelineRunId)
      }
      iterations++
    } catch (err) {
      console.warn(`[outer-loop] ${live.symbol}: ${err instanceof Error ? err.message : String(err)}`)
    }
  }
  return iterations
}
