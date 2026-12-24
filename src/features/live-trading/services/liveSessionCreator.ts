import type { SupabaseClient } from '@supabase/supabase-js'
import { PAIR_CONFIG, type TradingPair } from '@/shared/lib/trading-pairs'

// ─── Live Session Creator (service-role, SOLO via aprobacion) ────────────────
// PRP-011 Fase C.3, reconfigurado para APROBACION MANUAL: esta funcion NUNCA se
// llama desde el cron. La invoca el handler de aprobacion (respondToProposal)
// cuando un humano acepta una propuesta 'promote_to_live'.
//
// startLiveSession() del liveEngine usa el client de browser + auth.getUser(),
// inutilizable con service-role. Este creador paralelo usa el service-role client
// y setea user_id explicitamente (bypass RLS intencional).

/** Tope duro de capital por sesion auto-propuesta (memoria: fee/reward max 10%). */
const MAX_PROMOTED_CAPITAL = 50

/**
 * Capital conservador segun tier/timeframe del par.
 *   large (BTC/ETH) + 4h -> $50 ; resto -> $25 ; nunca mas de $50.
 */
export function promotedCapitalFor(symbol: string, timeframe: string): number {
  const cfg = PAIR_CONFIG[symbol as TradingPair]
  const base = cfg?.tier === 'large' && timeframe === '4h' ? 50 : 25
  return Math.min(base, MAX_PROMOTED_CAPITAL)
}

export async function createPromotedLiveSession(input: {
  supabase: SupabaseClient // service-role
  userId: string
  strategyId: string
  symbol: string
  timeframe: string
  pipelineRunId: string | null
  walkForwardConsistency: number
}): Promise<{ sessionId: string; capital: number }> {
  const { supabase, userId, strategyId, symbol, timeframe, pipelineRunId, walkForwardConsistency } = input

  // Guard: credenciales Binance requeridas. Sin ellas NO se abre live; el error
  // se propaga al aprobador y la propuesta queda pendiente.
  if (!process.env.BINANCE_API_KEY || !process.env.BINANCE_API_SECRET) {
    throw new Error('Binance API keys no configuradas — no se puede abrir sesion live')
  }

  // Dedup: no crear si ya hay una live activa/pausada para este symbol.
  const { data: existing } = await supabase
    .from('live_sessions')
    .select('id')
    .eq('user_id', userId)
    .eq('symbol', symbol)
    .in('status', ['active', 'paused'])
    .limit(1)

  if (existing && existing.length > 0) {
    throw new Error(`Ya existe una sesion live activa para ${symbol}`)
  }

  const capital = promotedCapitalFor(symbol, timeframe)

  const { data: session, error } = await supabase
    .from('live_sessions')
    .insert({
      user_id: userId,
      strategy_id: strategyId,
      symbol,
      timeframe,
      status: 'active',
      initial_capital: capital,
      current_capital: capital,
      risk_tier: 'conservative', // siempre conservador para auto-promovidas
      metadata: {
        source: 'manual_promoted',
        pipeline_run_id: pipelineRunId,
        wf_consistency: walkForwardConsistency,
        promoted_at: new Date().toISOString(),
      },
    })
    .select('id')
    .single()

  if (error || !session) {
    throw new Error(`No se pudo crear la sesion live: ${error?.message ?? 'desconocido'}`)
  }

  return { sessionId: session.id, capital }
}
