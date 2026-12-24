-- ============================================================================
-- PRP-011 (Fase C): Promotion Gate (Paper -> Live, APROBACION MANUAL) +
-- Outer Karpathy Loop.
-- El cron NUNCA abre sesiones live: solo propone. La sesion live la crea el
-- handler de aprobacion humana. Las decisiones reflejan ese modelo.
-- ============================================================================

-- Metadata para source tracking de sesiones live auto-propuestas.
ALTER TABLE live_sessions ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}';

-- ─── Promotion events: auditoria del gate de promocion ──────────────────────
CREATE TABLE IF NOT EXISTS promotion_events (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  pipeline_run_id UUID REFERENCES pipeline_runs(id) ON DELETE SET NULL,
  paper_session_id UUID REFERENCES paper_sessions(id) ON DELETE SET NULL,
  live_session_id UUID REFERENCES live_sessions(id) ON DELETE SET NULL,
  proposal_id UUID REFERENCES paper_session_proposals(id) ON DELETE SET NULL,
  -- Modelo de aprobacion manual: el cron propone; 'promoted' lo escribe la aprobacion.
  decision TEXT NOT NULL
    CHECK (decision IN ('proposed_high','proposed_normal','rejected','promoted')),
  gates_passed INT NOT NULL DEFAULT 0,
  gates_total INT NOT NULL DEFAULT 7,
  gate_results JSONB NOT NULL DEFAULT '{}',
  paper_metrics JSONB,
  backtest_prediction JSONB,
  capital_allocated NUMERIC(15,2),
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE promotion_events ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own_promotion_events_select" ON promotion_events
  FOR SELECT USING (
    paper_session_id IN (SELECT id FROM paper_sessions WHERE user_id = auth.uid())
  );

CREATE INDEX IF NOT EXISTS idx_promotion_events_created
  ON promotion_events (created_at DESC);

-- ─── Karpathy outer loop iterations: feedback live -> siguiente ciclo ───────
CREATE TABLE IF NOT EXISTS karpathy_iterations (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  pipeline_run_id UUID REFERENCES pipeline_runs(id) ON DELETE SET NULL,
  iteration_number INT NOT NULL DEFAULT 1,

  -- Input: que se evaluo
  strategy_ids UUID[] NOT NULL DEFAULT '{}',
  symbols TEXT[] NOT NULL DEFAULT '{}',

  -- Snapshot de metricas
  avg_paper_wr NUMERIC(5,4),
  avg_live_wr NUMERIC(5,4),
  avg_sharpe NUMERIC(8,4),
  worst_drawdown NUMERIC(5,4),
  avg_fee_ratio NUMERIC(5,4),

  -- Decision Karpathy
  decision TEXT NOT NULL CHECK (decision IN ('keep','mutate','discard','promote')),
  mutation_applied JSONB,
  reason TEXT,

  -- Progreso Holy Grail
  holy_grail_score INT DEFAULT 0,
  holy_grail_details JSONB,

  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE karpathy_iterations ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own_karpathy_iterations_select" ON karpathy_iterations
  FOR SELECT USING (auth.uid() = user_id);

CREATE INDEX IF NOT EXISTS idx_karpathy_iterations_user_created
  ON karpathy_iterations (user_id, created_at DESC);
