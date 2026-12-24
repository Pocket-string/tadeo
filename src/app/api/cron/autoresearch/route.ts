import { NextRequest, NextResponse } from 'next/server'
import { createClient } from '@supabase/supabase-js'
import { TRADING_PAIRS, PAIR_CONFIG } from '@/shared/lib/trading-pairs'
import type { Timeframe } from '@/features/market-data/types'
import { runPipeline } from '@/features/autoresearch/services/pipelineOrchestrator'

export const dynamic = 'force-dynamic'
export const maxDuration = 300 // 5 min: loop Karpathy + validacion

function getServiceClient() {
  return createClient(
    process.env.NEXT_PUBLIC_SUPABASE_URL!,
    process.env.SUPABASE_SERVICE_ROLE_KEY!,
    { auth: { autoRefreshToken: false, persistSession: false } }
  )
}

/**
 * Cron semanal (PRP-010 Fase B): autoresearch -> validacion -> auto-deploy a paper.
 * Mismo patron de auth que /api/cron/discover (x-cron-secret o ?secret=).
 * Overrides opcionales para trigger manual: ?iterations= y ?pairs=BTCUSDT,ETHUSDT
 */
export async function GET(req: NextRequest) {
  const secret = req.headers.get('x-cron-secret') || req.nextUrl.searchParams.get('secret')
  if (secret !== process.env.CRON_SECRET) {
    return NextResponse.json({ error: 'Unauthorized' }, { status: 401 })
  }

  const supabase = getServiceClient()

  // Single-tenant: primer usuario
  const { data: users } = await supabase.from('profiles').select('id').limit(1)
  if (!users?.length) {
    return NextResponse.json({ error: 'No users found' }, { status: 500 })
  }
  const userId = users[0].id

  // Pares desde config (default: los 10) con override opcional
  const pairsParam = req.nextUrl.searchParams.get('pairs')
  const requested = pairsParam
    ? pairsParam.split(',').map(s => s.trim().toUpperCase())
    : [...TRADING_PAIRS]
  const pairs = requested
    .filter((s): s is (typeof TRADING_PAIRS)[number] => (TRADING_PAIRS as readonly string[]).includes(s))
    .map(s => ({ symbol: s, timeframe: PAIR_CONFIG[s].defaultTimeframe as Timeframe }))

  if (pairs.length === 0) {
    return NextResponse.json({ error: 'No valid pairs', available: TRADING_PAIRS }, { status: 400 })
  }

  const iterations = Number(req.nextUrl.searchParams.get('iterations')) || 40
  const trigger = req.nextUrl.searchParams.get('trigger') === 'manual' ? 'manual' : 'weekly_cron'

  const result = await runPipeline(
    { userId, pairs, iterations, capitalPerPair: 100, monthsBack: 6, trigger },
    supabase,
  )

  return NextResponse.json({ ok: true, timestamp: new Date().toISOString(), ...result })
}
