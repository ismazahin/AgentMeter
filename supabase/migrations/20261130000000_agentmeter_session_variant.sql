-- A session's model size and number of agents, and the group of runs it belongs to (Size & agents),
-- stored when the job is created, so a run that is stopped or still running (no summary yet) is
-- listed with its group. JSON: {"variant": {"precision", "agents"}, "group": {"id", "index", "total"}}
ALTER TABLE sessions ADD COLUMN IF NOT EXISTS variant_json TEXT;
