-- ============================================================================
-- Cron heartbeat: senal fiable de "el cron corrio" para los health checks.
-- Antes, la salud del cron se infería de la ACTIVIDAD de trading (ultimo trade/
-- log < 10 min), lo que da falsos "inactivo" en mercados quietos (4h) y mas aun
-- tras gatear las lecturas de velas al cierre (menos logs). El tick upsertea aqui
-- cada corrida; los health checks leen last_run_at.
-- ============================================================================

CREATE TABLE IF NOT EXISTS cron_heartbeat (
  service TEXT PRIMARY KEY,
  last_run_at TIMESTAMPTZ NOT NULL DEFAULT NOW(),
  updated_at TIMESTAMPTZ NOT NULL DEFAULT NOW()
);

ALTER TABLE cron_heartbeat ENABLE ROW LEVEL SECURITY;

-- Lectura agregada no sensible; escritura solo por service-role (bypass RLS).
CREATE POLICY "authenticated_read_heartbeat"
  ON cron_heartbeat FOR SELECT
  TO authenticated
  USING (true);
