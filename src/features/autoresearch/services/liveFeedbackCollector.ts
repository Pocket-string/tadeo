import type { SupabaseClient } from '@supabase/supabase-js'
import { estimateFeeRatio } from './promotionGate'

// ─── Live Feedback Collector (PRP-011 Fase C.5) ─────────────────────────────
// Compara el desempeno de las sesiones live auto-promovidas (source='manual_promoted')
// contra las sesiones paper del mismo pipeline_run. Produce insumos para el Outer
// Karpathy Loop. DORMIDO mientras no existan sesiones live: devuelve estructuras
// vacias de forma segura.
//
// Nota: live_trades NO tiene columna `commission`, asi que el fee/reward se ESTIMA
// con estimateFeeRatio (misma base que el promotion gate) en vez de sumar fees reales.

const FEE_THRESHOLD = 0.1  // 10% fee/reward
const GAP_THRESHOLD = 0.03 // 3% de brecha paper-vs-live sostenida -> excluir par

export interface PairPerformance {
  symbol: string
  timeframe: string
  paperWR: number
  liveWR: number
  paperPnlPct: number
  livePnlPct: number
  gap: number
  feeRatio: number
  liveTrades: number
}

export interface LiveVsPaperFeedback {
  pairPerformance: PairPerformance[]
  excludedPairs: string[]
  feeAnalysis: {
    overallFeeRatio: number
    pairsAboveFeeThreshold: string[]
  }
  parameterInsights: Record<string, unknown>
  slippage: {
    avgEntrySlippagePct: number
    avgExitSlippagePct: number
    totalSlippageCost: number
  }
}

interface TradeRow { symbol: string; pnl: number | string; pnl_pct: number | string }

function wrAndPnl(trades: TradeRow[]) {
  const total = trades.length
  const winners = trades.filter(t => Number(t.pnl) > 0).length
  const pnlPct = trades.reduce((s, t) => s + Number(t.pnl_pct), 0)
  const netPnl = trades.reduce((s, t) => s + Number(t.pnl), 0)
  return {
    total,
    wr: total > 0 ? winners / total : 0,
    pnlPct,
    avgTradePnl: total > 0 ? netPnl / total : 0,
  }
}

function emptyFeedback(): LiveVsPaperFeedback {
  return {
    pairPerformance: [],
    excludedPairs: [],
    feeAnalysis: { overallFeeRatio: 0, pairsAboveFeeThreshold: [] },
    parameterInsights: {},
    slippage: { avgEntrySlippagePct: 0, avgExitSlippagePct: 0, totalSlippageCost: 0 },
  }
}

export async function collectLiveFeedback(
  supabase: SupabaseClient,
  userId: string,
  pipelineRunId: string | null,
): Promise<LiveVsPaperFeedback> {
  // Sesiones live auto-promovidas del usuario
  const { data: liveSessions } = await supabase
    .from('live_sessions')
    .select('id, symbol, timeframe, metadata')
    .eq('user_id', userId)
    .in('status', ['active', 'paused', 'stopped'])

  const promoted = (liveSessions ?? []).filter(
    s => (s.metadata as { source?: string } | null)?.source === 'manual_promoted',
  )
  if (promoted.length === 0) return emptyFeedback()

  const liveIds = promoted.map(s => s.id)
  const { data: liveTrades } = await supabase
    .from('live_trades')
    .select('symbol, pnl, pnl_pct')
    .in('session_id', liveIds)
    .eq('status', 'closed')

  // Sesiones paper del mismo pipeline_run (para comparar)
  let paperTrades: TradeRow[] = []
  if (pipelineRunId) {
    const { data: paperSessions } = await supabase
      .from('paper_sessions')
      .select('id, metadata')
      .eq('user_id', userId)
    const matched = (paperSessions ?? []).filter(
      s => (s.metadata as { pipeline_run_id?: string } | null)?.pipeline_run_id === pipelineRunId,
    )
    if (matched.length) {
      const { data: pt } = await supabase
        .from('paper_trades')
        .select('symbol, pnl, pnl_pct')
        .in('session_id', matched.map(s => s.id))
        .eq('status', 'closed')
      paperTrades = (pt ?? []) as TradeRow[]
    }
  }

  const liveBySymbol = new Map<string, TradeRow[]>()
  for (const t of (liveTrades ?? []) as TradeRow[]) {
    const arr = liveBySymbol.get(t.symbol) ?? []
    arr.push(t); liveBySymbol.set(t.symbol, arr)
  }
  const paperBySymbol = new Map<string, TradeRow[]>()
  for (const t of paperTrades) {
    const arr = paperBySymbol.get(t.symbol) ?? []
    arr.push(t); paperBySymbol.set(t.symbol, arr)
  }

  const pairPerformance: PairPerformance[] = []
  const excludedPairs: string[] = []
  const pairsAboveFeeThreshold: string[] = []
  let feeRatioSum = 0

  for (const s of promoted) {
    const live = wrAndPnl(liveBySymbol.get(s.symbol) ?? [])
    const paper = wrAndPnl(paperBySymbol.get(s.symbol) ?? [])
    const feeRatio = estimateFeeRatio(s.timeframe, live.avgTradePnl)
    const gap = Math.abs(paper.wr - live.wr)

    pairPerformance.push({
      symbol: s.symbol,
      timeframe: s.timeframe,
      paperWR: paper.wr,
      liveWR: live.wr,
      paperPnlPct: paper.pnlPct,
      livePnlPct: live.pnlPct,
      gap,
      feeRatio,
      liveTrades: live.total,
    })

    feeRatioSum += feeRatio
    if (feeRatio > FEE_THRESHOLD) pairsAboveFeeThreshold.push(s.symbol)
    if (gap > GAP_THRESHOLD) excludedPairs.push(s.symbol)
  }

  return {
    pairPerformance,
    excludedPairs,
    feeAnalysis: {
      overallFeeRatio: pairPerformance.length ? feeRatioSum / pairPerformance.length : 0,
      pairsAboveFeeThreshold,
    },
    parameterInsights: {},
    slippage: { avgEntrySlippagePct: 0, avgExitSlippagePct: 0, totalSlippageCost: 0 },
  }
}
