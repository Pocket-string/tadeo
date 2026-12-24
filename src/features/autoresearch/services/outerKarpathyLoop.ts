import type { KarpathyDecision } from '../types'
import { computeHolyGrail } from './promotionGate'

// ─── Outer Karpathy Loop (PRP-011 Fase C.6) ─────────────────────────────────
// Toma el resultado de una sesion live auto-promovida y decide keep/mutate/discard/
// promote frente a los targets "Holy Grail". APROBACION MANUAL: 'promote' NO sube
// capital automaticamente — representa una PROPUESTA de incremento que un humano
// debera aprobar. Funcion pura: la persistencia la hace el cron (karpathy_iterations).

// Targets Holy Grail (del plan del Karpathy loop)
const HOLY_GRAIL = {
  winRate: 0.55,
  sharpeRatio: 1.5,
  maxDrawdown: 0.15,
  profitFactor: 1.5,
  walkForwardConsistency: 0.6,
  feeRewardRatio: 0.1,
}

const GAP_KEEP = 0.03    // brecha paper-vs-live aceptable
const GAP_MUTATE = 0.05  // brecha que fuerza mutacion
const MAX_ITERS_NO_IMPROVE = 3

export interface OuterLiveMetrics {
  winRate: number
  sharpeRatio: number
  maxDrawdown: number
  profitFactor: number
  feeRatio: number
  totalTrades: number
  symbol: string
  timeframe: string
}

export interface OuterPaperMetrics {
  winRate: number
  sharpeRatio: number
  maxDrawdown: number
}

export function evaluateOuterLoop(
  liveMetrics: OuterLiveMetrics,
  paperMetrics: OuterPaperMetrics,
  walkForwardConsistency: number,
  iterationNumber: number,
): KarpathyDecision {
  const holyGrailProgress = computeHolyGrail({
    winRate: liveMetrics.winRate,
    sharpeRatio: liveMetrics.sharpeRatio,
    maxDrawdown: liveMetrics.maxDrawdown,
    profitFactor: liveMetrics.profitFactor,
    walkForwardConsistency,
    feeRatio: liveMetrics.feeRatio,
  })

  const gap = Math.abs(paperMetrics.winRate - liveMetrics.winRate)
  const liveProfitable = liveMetrics.winRate >= 0.5
  const paperWasProfitable = paperMetrics.winRate >= 0.5

  // 1. Holy Grail completo -> proponer incremento de capital (NO automatico)
  if (holyGrailProgress.isHolyGrail) {
    return {
      decision: 'promote',
      reason: 'Holy Grail 6/6 en live. Proponer incremento de capital (requiere aprobacion).',
      mutation: { type: 'capital_adjust', details: { direction: 'up', maxCapital: 100 } },
      holyGrailProgress,
    }
  }

  // 2. Live rentable y brecha pequena -> mantener
  if (liveProfitable && gap < GAP_KEEP) {
    return {
      decision: 'keep',
      reason: `Live rentable (WR ${(liveMetrics.winRate * 100).toFixed(0)}%), brecha ${(gap * 100).toFixed(1)}% < 3%.`,
      holyGrailProgress,
    }
  }

  // 3. Live NO rentable pero paper SI -> mutar segun el problema dominante
  if (!liveProfitable && paperWasProfitable) {
    if (liveMetrics.feeRatio > HOLY_GRAIL.feeRewardRatio && liveMetrics.timeframe !== '4h') {
      return {
        decision: 'mutate',
        reason: `Fee ratio ${(liveMetrics.feeRatio * 100).toFixed(0)}% > 10%. Mover a 4h (fee 3-6%).`,
        mutation: { type: 'timeframe_shift', details: { from: liveMetrics.timeframe, to: '4h' } },
        holyGrailProgress,
      }
    }
    if (liveMetrics.maxDrawdown > HOLY_GRAIL.maxDrawdown) {
      return {
        decision: 'mutate',
        reason: `DD ${(liveMetrics.maxDrawdown * 100).toFixed(0)}% > 15%. Ajustar TP de 6.0->4.0 ATR.`,
        mutation: { type: 'param_mutation', details: { take_profit_pct: 4.0 } },
        holyGrailProgress,
      }
    }
    if (gap > GAP_MUTATE) {
      return {
        decision: 'mutate',
        reason: `Brecha paper-vs-live ${(gap * 100).toFixed(1)}% > 5%. Reducir capital a $25.`,
        mutation: { type: 'capital_adjust', details: { direction: 'down', capital: 25 } },
        holyGrailProgress,
      }
    }
    return {
      decision: 'mutate',
      reason: 'Live bajo rendimiento con WR debil. Rebalancear pesos (boost ema-cross, reducir toxicas).',
      mutation: { type: 'signal_reweight', details: { 'ema-cross': 1.5, 'double-pattern': 0.2, 'adx-trend': 0.2 } },
      holyGrailProgress,
    }
  }

  // 4. Sin mejora tras 3+ iteraciones -> descartar
  if (iterationNumber >= MAX_ITERS_NO_IMPROVE) {
    return {
      decision: 'discard',
      reason: `${iterationNumber} iteraciones sin alcanzar rentabilidad. Descartar y excluir par del proximo ciclo.`,
      holyGrailProgress,
    }
  }

  // Default: mantener y seguir observando
  return {
    decision: 'keep',
    reason: 'Sin senal clara de mutacion; mantener y observar otra iteracion.',
    holyGrailProgress,
  }
}
