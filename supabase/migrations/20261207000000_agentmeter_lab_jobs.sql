-- The live lab (docs/superpowers/specs/2026-12-07-live-lab-design.md, Phase 3). One row per lab
-- run the owner starts from the website. The lab agent on the owner's laptop (lab/agent.py) PULLS
-- work (signed /pending and /claim) and uploads the artifacts; nothing on the laptop is reachable
-- from outside. There is one shared lab, so runs take turns: the oldest Waiting job is claimed
-- first, and only one runs at a time. When a run is Done, the control plane creates a prep_jobs
-- row of source_kind 'lab' from the uploaded artifacts (Phase 4 prepares it on the GPU machine).
-- Same access model as every other table: RLS on, no policies, no grants (only the Edge Function's
-- own database role reads or writes it).
CREATE TABLE IF NOT EXISTS lab_jobs (
  id            TEXT PRIMARY KEY,
  owner_id      TEXT NOT NULL REFERENCES users(id) ON DELETE CASCADE,
  status        TEXT NOT NULL,              -- Waiting | Running | Uploading | Done | Failed | Stopped | Cancelled
  scenario_set  TEXT NOT NULL,              -- JSON array, e.g. ["benign","port_scan","web_attack"]
  length_min    INTEGER NOT NULL,
  purpose       TEXT NOT NULL,              -- benchmark | training
  lab_run_id    TEXT,                       -- the id the agent assigns the capture (lab_YYYYMMDD_...)
  phase         TEXT,
  message       TEXT,
  log_json      TEXT NOT NULL DEFAULT '[]', -- the latest progress events (capped)
  artifacts_json TEXT,                      -- {capture.pcap: {bytes, sha256}, ...} when uploaded
  prep_job_id   TEXT,                       -- the prep_jobs row created when the run is Done
  stop_requested INTEGER NOT NULL DEFAULT 0, -- the owner pressed the emergency stop
  attempts      INTEGER NOT NULL DEFAULT 0, -- how many times the agent claimed it (a lab that went away re-queues)
  error         TEXT,
  error_code    TEXT,
  created_at    TEXT NOT NULL,
  updated_at    TEXT NOT NULL,
  claimed_at    TEXT,
  finished_at   TEXT
);
CREATE INDEX IF NOT EXISTS idx_lab_jobs_owner ON lab_jobs(owner_id, created_at);
CREATE INDEX IF NOT EXISTS idx_lab_jobs_status ON lab_jobs(status, created_at);

ALTER TABLE lab_jobs ENABLE ROW LEVEL SECURITY;
DO $$
BEGIN
  IF EXISTS (SELECT 1 FROM pg_roles WHERE rolname = 'anon') THEN
    REVOKE ALL ON TABLE lab_jobs FROM anon, authenticated;
  END IF;
END $$;
