import type { PromotionGateResult, HolyGrailProgress } from '../types'

// ─── Promotion Gate (PRP-011 Fase C.2) ──────────────────────────────────────
// Evalua una sesion de paper contra 7 criterios binarios para decidir si PROPONER
// su promocion a live. APROBACION MANUAL: esta funcion es pura y solo clasifica
// (propose_high / propose_normal / reject); jamas abre una sesion live.
//
// Hallazgos que calibran los gates (ver memoria del proyecto):
//   - Backtest WR no predice realidad (gap de hasta 20%) -> wrStable relajado a 0.10
//     y gate backtestRealityCheck con umbral 20%.
//   - Fee drag mata TFs cortos con poco capital -> feeRatioHealthy < 10%.
//   - Patron tight-SL/wide-TP da WR baja pero PF alto -> NO hay gate de WR minima.

const FEE_ROUNDTRIP = 0.002 // 0.1% maker + 0.1% taker (con descuento BNB)

export interface PromotionSessionInput {
  net_pnl: number
  total_trades: number
  winning_trades: number
  max_drawdown: number     // 0-1
  initial_capital: number
  symbol: string
  timeframe: string
}

/**
 * Estima el fee/reward ratio de una sesion a partir del PnL promedio por trade.
 * Conservador para capital $25-50 (referencia: binance_fee_reward_analysis.md:
 * 15m ~18%+, 1h ~8-10%, 4h ~3-6%).
 */
export function estimateFeeRatio(timeframe: string, avgTradePnl: number): number {
  const avgTradeSize = 50 // estimacion conservadora para capital minimo
  const feePerTrade = avgTradeSize * FEE_ROUNDTRIP
  if (avgTradePnl <= 0) return 1.0 // 100%: los fees se comen todo
  return feePerTrade / avgTradePnl
}

/**
 * Calcula el progreso hacia el "Holy Grail" (6 criterios simultaneos).
 */
export function computeHolyGrail(input: {
  winRate: number
  sharpeRatio: number
  maxDrawdown: number
  profitFactor: number
  walkForwardConsistency: number
  feeRatio: number
}): HolyGrailProgress {
  const wrAbove55 = input.winRate > 0.55
  const sharpeAbove1_5 = input.sharpeRatio > 1.5
  const ddBelow15 = input.maxDrawdown < 0.15
  const pfAbove1_5 = input.profitFactor > 1.5
  const wfAbove60 = input.walkForwardConsistency > 0.6
  const feeBelow10 = input.feeRatio < 0.1
  const score =
    Number(wrAbove55) + Number(sharpeAbove1_5) + Number(ddBelow15) +
    Number(pfAbove1_5) + Number(wfAbove60) + Number(feeBelow10)
  return {
    wrAbove55, sharpeAbove1_5, ddBelow15, pfAbove1_5, wfAbove60, feeBelow10,
    score,
    isHolyGrail: score === 6,
  }
}

/**
 * Evalua los 7 gates binarios y devuelve la decision de PROPUESTA.
 * Nunca crea sesiones live (modelo de aprobacion manual).
 */
export function evaluatePromotion(
  session: PromotionSessionInput,
  predictedWR: number,            // OOS WR de pipeline_run.validation_result
  backtestWR: number,             // WR original del backtest (fallback = predictedWR)
  walkForwardConsistency: number, // de pipeline_run
  estimatedFeeRatio: number,
  extra?: { sharpeRatio?: number; profitFactor?: number },
): PromotionGateResult {
  const netPnl = Number(session.net_pnl)
  const totalTrades = Number(session.total_trades)
  const winningTrades = Number(session.winning_trades)
  const maxDrawdown = Number(session.max_drawdown)
  const initialCapital = Number(session.initial_capital) || 1
  const actualWR = totalTrades > 0 ? winningTrades / totalTrades : 0

  const gates = {
    profitable: netPnl > 0,
    wrStable: Math.abs(actualWR - predictedWR) <= 0.1,
    ddControlled: maxDrawdown < 0.15,
    sufficientTrades: totalTrades >= 10,
    noPairDegradation: netPnl / initialCapital > -0.05,
    backtestRealityCheck:
      backtestWR > 0 ? Math.abs(actualWR - backtestWR) / backtestWR < 0.2 : true,
    feeRatioHealthy: estimatedFeeRatio < 0.1,
  }

  const gatesPassed = Object.values(gates).filter(Boolean).length
  const decision: PromotionGateResult['decision'] =
    gatesPassed === 7 ? 'propose_high' : gatesPassed >= 5 ? 'propose_normal' : 'reject'

  const failed = Object.entries(gates).filter(([, v]) => !v).map(([k]) => k)
  const reason =
    decision === 'reject'
      ? `Solo ${gatesPassed}/7 gates. Fallaron: ${failed.join(', ')}`
      : `${gatesPassed}/7 gates${failed.length ? ` (fallan: ${failed.join(', ')})` : ' — todos'}`

  const holyGrailProgress = computeHolyGrail({
    winRate: actualWR,
    sharpeRatio: extra?.sharpeRatio ?? 0,
    maxDrawdown,
    profitFactor: extra?.profitFactor ?? 0,
    walkForwardConsistency,
    feeRatio: estimatedFeeRatio,
  })

  return { decision, gatesPassed, gatesTotal: 7, gates, reason, holyGrailProgress }
}
