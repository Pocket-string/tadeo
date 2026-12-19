-- Disk IO remediation (2026-12-19)
-- Root cause: autovacuum had never run (last_autovacuum = null on all tables),
-- so dead tuples from frequent ohlcv upserts and agent-log churn accumulated and
-- drove Supabase Disk IO budget depletion. Also performed a one-time purge of
-- ~508k stale paper_agent_log rows + VACUUM FULL (reclaimed ~138 MB).
-- This migration makes autovacuum aggressive on the hot tables so bloat is
-- reclaimed continuously instead of never. Steady-state log retention (14 days)
-- is enforced in code: src/app/api/cron/evaluate/route.ts.

-- ohlcv_candles: forming candle re-upserted every ~5 min -> steady dead tuples.
ALTER TABLE public.ohlcv_candles SET (
  autovacuum_vacuum_scale_factor = 0.02,
  autovacuum_analyze_scale_factor = 0.02,
  autovacuum_vacuum_threshold = 1000,
  autovacuum_analyze_threshold = 1000
);

-- paper_agent_log: frequent inserts + periodic 14-day retention deletes.
ALTER TABLE public.paper_agent_log SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_vacuum_threshold = 500
);

-- live_agent_log: same churn profile when live sessions run.
ALTER TABLE public.live_agent_log SET (
  autovacuum_vacuum_scale_factor = 0.05,
  autovacuum_vacuum_threshold = 500
);
