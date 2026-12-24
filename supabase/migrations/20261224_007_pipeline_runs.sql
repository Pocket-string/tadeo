-- ============================================================================
-- PRP-010 (Fase B): Pipeline Autoresearch -> Validacion -> Deploy a Paper
-- Trazabilidad end-to-end del ciclo autonomo semanal.
-- Aditiva: NO recrea autoresearch_runs (ya existe desde el CLI).
-- ============================================================================

CREATE TABLE IF NOT EXISTS pipeline_runs (
  id UUID DEFAULT gen_random_uuid() PRIMARY KEY,
  user_id UUID NOT NULL REFERENCES profiles(id) ON DELETE CASCADE,
  trigger TEXT NOT NULL DEFAULT 'weekly_cron',
  status TEXT NOT NULL DEFAULT 'running'
    CHECK (status IN ('running','validated','deployed','rejected','failed','promoted')),

  -- Lineage al run del loop (id de autoresearch_runs es TEXT)
  autoresearch_run_id TEXT REFERENCES autoresearch_runs(id) ON DELETE SET NULL,

  -- Fase autoresearch
  autoresearch_config JSONB DEFAULT '{}',
  baseline_score INT,
  final_score INT,
  best_params JSONB,
  best_signal_config JSONB,
  iterations_total INT DEFAULT 0,
  iterations_kept INT DEFAULT 0,

  -- Fase validacion
  validation_result JSONB,
  walk_forward_consistency NUMERIC(4,2),
  oos_semaphore TEXT,

  -- Fase deploy
  deployed_strategy_id UUID REFERENCES strategies(id) ON DELETE SET NULL,
  deployed_session_ids UUID[],

  -- Rechazo / feedback (Outer Karpathy Loop)
  rejection_reason TEXT,
  feedback JSONB DEFAULT '{}',

  -- Timing
  started_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  completed_at TIMESTAMPTZ,
  duration_ms INT,
  created_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

-- RLS en la MISMA migracion que crea la tabla (regla CLAUDE.md capa 4).
-- Solo SELECT para el dueno: los INSERT/UPDATE los hace el cron con service-role
-- (bypass RLS), que setea user_id explicitamente.
ALTER TABLE pipeline_runs ENABLE ROW LEVEL SECURITY;
CREATE POLICY "own_pipeline_runs_select" ON pipeline_runs
  FOR SELECT USING (auth.uid() = user_id);

CREATE INDEX IF NOT EXISTS idx_pipeline_runs_user_created
  ON pipeline_runs (user_id, created_at DESC);

-- Metadata para rastrear el origen de la sesion (paper_sessions ya tiene
-- max_drawdown y risk_tier; solo falta metadata).
ALTER TABLE paper_sessions ADD COLUMN IF NOT EXISTS metadata JSONB DEFAULT '{}';
