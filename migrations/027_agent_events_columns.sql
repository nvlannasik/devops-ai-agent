-- The dashboard's Harness page reads `source`, `phase`, `run` and `ms` out of agent_events.payload. A run's
-- `start` payload carries the whole first user message — playbooks included, ~20 KB a row — so each of those
-- reads de-TOASTed the full payload: measured on production 2026-11-30, the run count took 1.7 s and the LLM
-- latency join 1.4 s over 403 start rows, against the dashboard pool's 3 s statement timeout (one page load
-- timed out on 2026-11-29), and both grow with the 30-day retention.
--
-- Stored generated columns are computed once, when the row is written. TraceStore names its insert columns,
-- so nothing that writes changes. STORED explicitly: since PostgreSQL 18 a generated column is VIRTUAL by
-- default, which would read the payload again on every query. `ms` is NULL rather than an error when the
-- payload's `ms` is not a number: a cast that could throw would fail the insert carrying a run's whole trace.
--
-- Run against production inside a rolled-back transaction on 2026-11-30 (PostgreSQL 18.6, 5 468 rows, 18 MB):
-- the rewrite took 20 s under an ACCESS EXCLUSIVE lock, every row's columns filled, and the two queries above
-- went from 1 702 ms to 1.6 ms and from 1 400 ms to 96 ms. The 20 s lands in the agent's startup, before
-- /health listens: one liveness failure at most (first probe at 20 s, a restart only after three, ~60 s).
ALTER TABLE agent_events
  ADD COLUMN IF NOT EXISTS source TEXT GENERATED ALWAYS AS (payload->>'source') STORED,
  ADD COLUMN IF NOT EXISTS phase  TEXT GENERATED ALWAYS AS (payload->>'phase') STORED,
  ADD COLUMN IF NOT EXISTS run    TEXT GENERATED ALWAYS AS (payload->>'run') STORED,
  ADD COLUMN IF NOT EXISTS ms     NUMERIC GENERATED ALWAYS AS (
    CASE WHEN jsonb_typeof(payload->'ms') = 'number' THEN (payload->>'ms')::numeric END
  ) STORED;
