// The live lab (docs/superpowers/specs/2026-12-07-live-lab-design.md, Phase 3). One shared lab on
// the owner's laptop produces labelled attack traffic; the lab agent (lab/agent.py) PULLS work and
// uploads the artifacts, so nothing on the laptop is reachable from outside. Runs take turns: the
// oldest Waiting job is claimed first, one at a time. When a run is Done, the control plane creates
// a preparation job of source_kind 'lab' (prep.ts createLabPrepJob), and from there the flow is the
// one users know: prepare on the GPU, then pick models.
//
//   POST /api/lab/jobs            {scenario_set:[...], length_min, purpose?} -> {job_id, status}
//   GET  /api/lab                 lab status (online, can the caller start, what is running, queue)
//   GET  /api/lab/mine            the caller's recent lab runs
//   GET  /api/lab/jobs/:id        one run: status, phase, progress log, the prep job when Done
//   POST /api/lab/jobs/:id/cancel the owner: drop a Waiting run, or emergency-stop a Running one
//   GET/PUT /api/admin/lab-access the allow-list of who may start lab runs (admin only)
// Signed by the lab agent (LAB_SECRET):
//   POST /api/lab/register | heartbeat  {version} — the agent is online while its news is fresh
//   POST /api/lab/pending         {state} -> {pending: n}   (state: idle | running)
//   POST /api/lab/claim           -> {job: {...} | null}: the oldest Waiting run, with upload URLs
//   POST /api/lab/jobs/:id/events  its reports ({event}|{keepalive}|{uploading}|{done}|{failed}|{stopped})
import { requireUser } from "./auth.ts";
import { parseBody, verifySigned } from "./backend.ts";
import { randomHex } from "./crypto.ts";
import { createLabPrepJob } from "./prep.ts";
import { loadSettings } from "./settings.ts";
import { type Env, fail, json, nowIso, readJson } from "./util.ts";
import { labMessage, sendTelegram, siteUrl } from "./notify.ts";

// The six scenarios and the run lengths the lab offers (lab/scenarios.yaml). Kept here so the
// control plane can refuse a bad request without the laptop; the agent validates again.
export const LAB_ATTACKS = ["port_scan", "brute_force", "http_flood", "slow_dos", "web_attack"] as const;
export const LAB_LENGTHS = [3, 4, 5] as const;
export const MAX_ATTACKS = 3;
export const LAB_ARTIFACTS = ["capture.pcap", "nginx_access.json", "eve.json", "manifest.json"] as const;
const LOG_MAX = 200;
const STALE_S = 15 * 60;          // a Running job with no news for this long: the laptop went away
const MAX_ATTEMPTS = 3;           // claimed this often without finishing: Failed (a run that hangs the laptop)
const MAX_ACTIVE = 5;             // unfinished lab runs per user (Waiting, Running or Uploading)
const URL_GET_S = 3600;
export const LAB_HEARTBEAT_S = 15; // the agent polls this often while the lab is on
const LAB_ONLINE_S = 60;          // online while its last news is younger than this
const UNFINISHED = "('Waiting','Running','Uploading')";
const CONTENT_TYPE: Record<string, string> = {
  "capture.pcap": "application/vnd.tcpdump.pcap", "nginx_access.json": "application/x-ndjson",
  "eve.json": "application/x-ndjson", "manifest.json": "application/json",
};

interface Row {
  id: string; owner_id: string; status: string; scenario_set: string; length_min: number; purpose: string;
  lab_run_id: string | null; phase: string | null; message: string | null; log_json: string;
  artifacts_json: string | null; prep_job_id: string | null; stop_requested: number; attempts: number;
  error: string | null; error_code: string | null; created_at: string; updated_at: string;
  claimed_at: string | null; finished_at: string | null;
}

const labKey = (id: string, name: string) => `lab/${id}/${name}`;
const secretOk = (env: Env) => (env.LAB_SECRET || "").length >= 16;

// ---------- the allow-list of who may start lab runs ----------
// Stored in system_settings under 'lab_allowlist' (a JSON array of user ids). Admins may always start.
async function labAllowlist(env: Env): Promise<string[]> {
  const r = await env.DB.prepare("SELECT value FROM system_settings WHERE key='lab_allowlist'").first<{ value: string }>();
  try { const v = r ? JSON.parse(r.value) : []; return Array.isArray(v) ? v.filter((x) => typeof x === "string") : []; } catch { return []; }
}

async function canStart(env: Env, user: { id: string; role: string }): Promise<boolean> {
  return user.role === "admin" || (await labAllowlist(env)).includes(user.id);
}

// ---------- where the lab agent is ----------
// It registers (signed with LAB_SECRET) and sends news on every poll; online while fresh. The lab
// has no inbound address, so the agent only reports; the control plane never calls it.
export interface LabService { online: boolean; last_heartbeat_at: string | null; state: string | null; version: string | null }

export async function labService(env: Env): Promise<LabService> {
  const r = await env.DB.prepare("SELECT last_heartbeat_at, gpu_json, version FROM backends WHERE id='lab'")
    .first<{ last_heartbeat_at: string | null; gpu_json: string | null; version: string | null }>();
  if (!r || !r.last_heartbeat_at) return { online: false, last_heartbeat_at: null, state: null, version: null };
  const age = (Date.now() - Date.parse(r.last_heartbeat_at)) / 1000;
  let st: Record<string, any> = {};
  try { st = r.gpu_json ? JSON.parse(r.gpu_json) : {}; } catch { /* none */ }
  const online = secretOk(env) && age <= LAB_ONLINE_S;
  return { online, last_heartbeat_at: r.last_heartbeat_at, state: online ? (st.state ?? null) : null, version: r.version };
}

function requireLabSecret(env: Env): void {
  if (!secretOk(env)) fail(409, "lab_unavailable", "the live lab is not set up on this control plane (set LAB_SECRET)");
}

function publicBase(env: Env): string {
  if (env.PUBLIC_BASE_URL) return env.PUBLIC_BASE_URL.replace(/\/+$/, "");
  if (env.SUPABASE_URL) return `${env.SUPABASE_URL.replace(/\/+$/, "")}/functions/v1/agentmeter`;
  return fail(500, "misconfigured", "set PUBLIC_BASE_URL (this API's public address) for the live lab");
}

// ---------- rows ----------
async function load(env: Env, id: string): Promise<Row> {
  if (!/^[0-9a-f]{32}$/.test(id)) fail(404, "not_found", "no such lab run");
  const r = await env.DB.prepare("SELECT * FROM lab_jobs WHERE id=?").bind(id).first<Row>();
  if (!r) fail(404, "not_found", "no such lab run");
  return r!;
}

function publicJob(r: Row) {
  return {
    job_id: r.id, status: r.status, scenario_set: JSON.parse(r.scenario_set || "[]"), length_min: r.length_min,
    purpose: r.purpose, lab_run_id: r.lab_run_id, phase: r.phase, message: r.message, log: JSON.parse(r.log_json || "[]"),
    artifacts: r.artifacts_json ? JSON.parse(r.artifacts_json) : null, prep_job_id: r.prep_job_id,
    stop_requested: !!r.stop_requested, error: r.error, code: r.error_code,
    created_at: r.created_at, updated_at: r.updated_at, finished_at: r.finished_at,
  };
}

async function finishFailed(env: Env, r: Row, error: string, code: string): Promise<void> {
  const t = nowIso();
  await env.DB.prepare(`UPDATE lab_jobs SET status='Failed', phase='failed', error=?, error_code=?, message=?, updated_at=?, finished_at=? WHERE id=? AND status IN ${UNFINISHED}`)
    .bind(error.slice(0, 600), code.slice(0, 64), error.slice(0, 300), t, t, r.id).run();
  await env.STORE.delete(LAB_ARTIFACTS.map((n) => labKey(r.id, n))).catch(() => {});
}

/** Re-queue (or fail) a Running job whose laptop went away, so the queue is not stuck behind it. */
async function housekeeping(env: Env): Promise<void> {
  const stale = nowIso(Date.now() - STALE_S * 1000);
  const dead = await env.DB.prepare(`SELECT * FROM lab_jobs WHERE status IN ('Running','Uploading') AND updated_at < ?`).bind(stale).all<Row>();
  for (const r of dead.results) {
    if (r.attempts >= MAX_ATTEMPTS) await finishFailed(env, r, "the lab stopped answering several times", "lab_stalled");
    else await env.DB.prepare("UPDATE lab_jobs SET status='Waiting', phase='waiting', message='the lab stopped answering: waiting to start again', lab_run_id=NULL, updated_at=? WHERE id=?")
      .bind(nowIso(), r.id).run();
  }
}

const waitingCount = async (env: Env) =>
  (await env.DB.prepare("SELECT COUNT(*) AS n FROM lab_jobs WHERE status='Waiting'").first<{ n: number }>())?.n || 0;

// ---------- user routes ----------

/** POST /api/lab/jobs — start a lab run (admins and the allow-list only). */
export async function createLabJob(req: Request, env: Env): Promise<Response> {
  const a = await requireUser(req, env);
  requireLabSecret(env);
  publicBase(env);
  if (!(await canStart(env, a.user))) fail(403, "not_allowed", "You are not allowed to start lab runs. Ask an admin to add you.");
  const svc = await labService(env);
  if (!svc.online) fail(409, "lab_offline", "The lab is offline, so a run cannot start now. Turn the lab on and try again.");
  const b = await readJson<{ scenario_set?: unknown; length_min?: unknown; purpose?: unknown }>(req);
  const chosen = Array.isArray(b.scenario_set) ? b.scenario_set.map(String) : [];
  const attacks = chosen.filter((x) => x !== "benign");
  if (attacks.some((x) => !LAB_ATTACKS.includes(x as typeof LAB_ATTACKS[number]))) fail(400, "bad_request", `scenario_set: any of ${LAB_ATTACKS.join(", ")}`);
  if (new Set(attacks).size !== attacks.length) fail(400, "bad_request", "each attack can be chosen once");
  if (attacks.length > MAX_ATTACKS) fail(400, "bad_request", `choose at most ${MAX_ATTACKS} attacks`);
  const length = Number(b.length_min);
  if (!LAB_LENGTHS.includes(length as typeof LAB_LENGTHS[number])) fail(400, "bad_request", `length_min: ${LAB_LENGTHS.join(", ")}`);
  const purpose = b.purpose === "training" ? "training" : "benchmark";
  if (purpose === "training" && a.user.role !== "admin") fail(403, "forbidden", "training runs are started by admins");
  await housekeeping(env);
  const active = await env.DB.prepare(`SELECT COUNT(*) AS n FROM lab_jobs WHERE owner_id=? AND status IN ${UNFINISHED}`).bind(a.user.id).first<{ n: number }>();
  if ((active?.n || 0) >= MAX_ACTIVE) fail(429, "too_many_lab_runs", `You have ${MAX_ACTIVE} lab runs waiting or running. Wait for one to finish, or cancel one.`);
  const id = randomHex(16), t = nowIso();
  const scenarioSet = ["benign", ...LAB_ATTACKS.filter((x) => attacks.includes(x))];   // file order, benign first
  await env.DB.prepare(
    `INSERT INTO lab_jobs (id, owner_id, status, scenario_set, length_min, purpose, phase, log_json, created_at, updated_at)
     VALUES (?,?,'Waiting',?,?,?,'waiting','[]',?,?)`,
  ).bind(id, a.user.id, JSON.stringify(scenarioSet), length, purpose, t, t).run();
  const ahead = (await env.DB.prepare("SELECT COUNT(*) AS n FROM lab_jobs WHERE status='Waiting' AND created_at < ?").bind(t).first<{ n: number }>())?.n || 0;
  return json({ job_id: id, status: "Waiting", queue_position: ahead + 1 }, 201);
}

/** GET /api/lab — the lab's state for New benchmark: online, may the caller start, what is running. */
export async function labStatus(req: Request, env: Env): Promise<Response> {
  const a = await requireUser(req, env);
  await housekeeping(env);
  const svc = await labService(env);
  const running = await env.DB.prepare("SELECT id, owner_id, scenario_set, phase, message, length_min FROM lab_jobs WHERE status IN ('Running','Uploading') ORDER BY claimed_at DESC LIMIT 1")
    .first<{ id: string; owner_id: string; scenario_set: string; phase: string | null; message: string | null; length_min: number }>();
  return json({
    online: svc.online, state: svc.state, last_heartbeat_at: svc.last_heartbeat_at,
    can_start: await canStart(env, a.user), heartbeat_s: LAB_HEARTBEAT_S,
    attacks: LAB_ATTACKS, lengths: LAB_LENGTHS, max_attacks: MAX_ATTACKS,
    waiting: await waitingCount(env),
    running: running ? { mine: running.owner_id === a.user.id, scenario_set: JSON.parse(running.scenario_set || "[]"),
                         phase: running.phase, message: running.message, length_min: running.length_min } : null,
  });
}

/** GET /api/lab/mine — the caller's recent lab runs, newest first. */
export async function listMyLab(req: Request, env: Env): Promise<Response> {
  const a = await requireUser(req, env);
  await housekeeping(env);
  const r = await env.DB.prepare("SELECT * FROM lab_jobs WHERE owner_id=? ORDER BY created_at DESC LIMIT 50").bind(a.user.id).all<Row>();
  return json({ lab_runs: r.results.map(publicJob) });
}

/** GET /api/lab/jobs/:id — one lab run (owner or admin). */
export async function getLabJob(req: Request, env: Env, id: string): Promise<Response> {
  const a = await requireUser(req, env);
  await housekeeping(env);
  const r = await load(env, id);
  if (r.owner_id !== a.user.id && a.user.role !== "admin") fail(404, "not_found", "no such lab run");
  return json(publicJob(r));
}

/** POST /api/lab/jobs/:id/cancel — the owner drops a Waiting run, or emergency-stops a Running one. */
export async function cancelLabJob(req: Request, env: Env, id: string): Promise<Response> {
  const a = await requireUser(req, env);
  const r = await load(env, id);
  if (r.owner_id !== a.user.id && a.user.role !== "admin") fail(404, "not_found", "no such lab run");
  const t = nowIso();
  if (r.status === "Waiting") {
    await env.DB.prepare("UPDATE lab_jobs SET status='Cancelled', phase='cancelled', message='cancelled', updated_at=?, finished_at=? WHERE id=? AND status='Waiting'")
      .bind(t, t, id).run();
    return json({ ok: true, status: "Cancelled" });
  }
  if (r.status === "Running" || r.status === "Uploading") {
    // Emergency stop: the agent sees stop_requested on its next report, stops every generator and
    // confirms with {stopped}. The run becomes Stopped then (or in housekeeping if the lab is gone).
    await env.DB.prepare("UPDATE lab_jobs SET stop_requested=1, message='stopping', updated_at=? WHERE id=?").bind(t, id).run();
    return json({ ok: true, status: r.status, stopping: true });
  }
  return fail(409, "not_stoppable", `this lab run is ${r.status}`);
}

// ---------- admin: the allow-list ----------
export async function getLabAccess(req: Request, env: Env): Promise<Response> {
  await requireUser(req, env, "admin");
  const ids = await labAllowlist(env);
  const out: { id: string; username: string | null }[] = [];
  for (const uid of ids) {
    const u = await env.DB.prepare("SELECT username FROM users WHERE id=?").bind(uid).first<{ username: string }>();
    out.push({ id: uid, username: u?.username ?? null });
  }
  return json({ allow: out });
}

export async function putLabAccess(req: Request, env: Env): Promise<Response> {
  await requireUser(req, env, "admin");
  const b = await readJson<{ user_ids?: unknown }>(req);
  if (!Array.isArray(b.user_ids) || b.user_ids.some((x) => typeof x !== "string" || !/^[0-9a-f]{32}$/.test(x)))
    fail(400, "bad_request", "user_ids: an array of user ids");
  const ids = [...new Set(b.user_ids as string[])];
  for (const uid of ids) {
    const u = await env.DB.prepare("SELECT id FROM users WHERE id=?").bind(uid).first<{ id: string }>();
    if (!u) fail(400, "bad_request", `no such user: ${uid}`);
  }
  await env.DB.prepare("INSERT INTO system_settings (key,value,updated_at) VALUES ('lab_allowlist',?,?) ON CONFLICT(key) DO UPDATE SET value=excluded.value, updated_at=excluded.updated_at")
    .bind(JSON.stringify(ids), nowIso()).run();
  return json({ ok: true, allow: ids });
}

// ---------- lab-agent routes (signed with LAB_SECRET) ----------

/** POST /api/lab/register and /api/lab/heartbeat — the agent is online (version, optional {stopping}). */
export async function labRegister(req: Request, env: Env): Promise<Response> {
  requireLabSecret(env);
  const b = parseBody(await verifySigned(req, env.LAB_SECRET!, 8 * 1024, "lab agent"));
  const t = nowIso();
  if (b.stopping === true) {
    await env.DB.prepare("UPDATE backends SET last_heartbeat_at=NULL WHERE id='lab'").run();
    return json({ ok: true, stopped: true });
  }
  await env.DB.prepare(
    `INSERT INTO backends (id,url,mode,gpu_json,creds_json,version,registered_at,last_heartbeat_at) VALUES ('lab',NULL,'lab','{}','{}',?,?,?)
     ON CONFLICT(id) DO UPDATE SET version=excluded.version, last_heartbeat_at=excluded.last_heartbeat_at,
       registered_at=COALESCE(backends.registered_at, excluded.registered_at)`,
  ).bind(String(b.version || "").slice(0, 64), t, t).run();
  return json({ ok: true, heartbeat_s: LAB_HEARTBEAT_S, online_for_s: LAB_ONLINE_S, pending: await waitingCount(env) });
}

/** POST /api/lab/pending — the agent says what it is doing, and learns how many runs wait. */
export async function labPending(req: Request, env: Env): Promise<Response> {
  requireLabSecret(env);
  const b = parseBody(await verifySigned(req, env.LAB_SECRET!, 8 * 1024, "lab agent"));
  const state = b.state === "running" ? "running" : "idle";
  await env.DB.prepare("UPDATE backends SET gpu_json=?, last_heartbeat_at=? WHERE id='lab'")
    .bind(JSON.stringify({ state, at: nowIso() }), nowIso()).run();
  await housekeeping(env);
  return json({ ok: true, pending: await waitingCount(env) });
}

/** POST /api/lab/claim — the oldest Waiting run, now Running, with single-use artifact upload URLs. */
export async function labClaim(req: Request, env: Env): Promise<Response> {
  requireLabSecret(env);
  await verifySigned(req, env.LAB_SECRET!, 8 * 1024, "lab agent");
  await env.DB.prepare("UPDATE backends SET last_heartbeat_at=? WHERE id='lab'").bind(nowIso()).run();
  await housekeeping(env);
  // Only one run at a time: never hand out a second while one is Running or Uploading.
  const busy = await env.DB.prepare(`SELECT 1 AS n FROM lab_jobs WHERE status IN ('Running','Uploading') LIMIT 1`).first<{ n: number }>();
  if (busy) return json({ job: null, busy: true });
  for (let i = 0; i < 3; i++) {
    const r = await env.DB.prepare("SELECT * FROM lab_jobs WHERE status='Waiting' ORDER BY created_at ASC, id ASC LIMIT 1").first<Row>();
    if (!r) return json({ job: null });
    const t = nowIso();
    const got = await env.DB.prepare("UPDATE lab_jobs SET status='Running', phase='starting', message='starting', attempts=attempts+1, stop_requested=0, claimed_at=?, updated_at=? WHERE id=? AND status='Waiting'")
      .bind(t, t, r.id).run();
    if (!got.meta.changes) continue;
    if (r.attempts === 0) await tellOwner(env, r, "started");   // once per run, not on a re-queue
    const uploads: Record<string, string> = {};
    for (const n of LAB_ARTIFACTS) {
      const u = await env.STORE.signedUploadUrl(labKey(r.id, n));
      if (!u) { await finishFailed(env, { ...r, status: "Running" }, "this storage cannot hand out upload URLs", "lab_unavailable"); return json({ job: null }); }
      uploads[n] = u;
    }
    const reportPath = `/api/lab/jobs/${r.id}/events`;
    return json({ job: {
      job_id: r.id, scenario_set: JSON.parse(r.scenario_set || "[]"), attacks: (JSON.parse(r.scenario_set || "[]") as string[]).filter((x) => x !== "benign"),
      length_min: r.length_min, purpose: r.purpose, uploads, report_url: publicBase(env) + reportPath, report_path: reportPath,
    } });
  }
  return json({ job: null });
}

/** POST /api/lab/jobs/:id/events — the agent's progress and result (signed). Every reply carries
 *  {stop: true} once the owner has pressed the emergency stop, so the agent aborts. */
export async function labEvents(req: Request, env: Env, id: string): Promise<Response> {
  requireLabSecret(env);
  const raw = await verifySigned(req, env.LAB_SECRET!, 64 * 1024, "lab agent");
  let b: Record<string, any>;
  try { b = JSON.parse(new TextDecoder().decode(raw)); } catch { return fail(400, "bad_request", "body must be JSON"); }
  const r = await load(env, id);
  const t = nowIso();
  const stop = { stop: !!r.stop_requested };
  if (!["Running", "Uploading"].includes(r.status)) return json({ ok: true, ignored: r.status, ...stop });

  if (b.keepalive === true) {
    await env.DB.prepare("UPDATE lab_jobs SET updated_at=? WHERE id=? AND status IN ('Running','Uploading')").bind(t, id).run();
    return json({ ok: true, ...stop });
  }
  if (typeof b.lab_run_id === "string" && /^lab_[0-9A-Za-z_]{1,48}$/.test(b.lab_run_id) && !r.lab_run_id) {
    await env.DB.prepare("UPDATE lab_jobs SET lab_run_id=? WHERE id=? AND lab_run_id IS NULL").bind(b.lab_run_id, id).run();
  }
  if (b.event && typeof b.event === "object") {
    const ev = { t, phase: String(b.event.phase || "").slice(0, 40) || null, message: String(b.event.message || "").slice(0, 300) || null };
    const log = JSON.parse(r.log_json || "[]") as unknown[];
    log.push(ev);
    await env.DB.prepare("UPDATE lab_jobs SET phase=COALESCE(?, phase), message=?, log_json=?, updated_at=? WHERE id=? AND status IN ('Running','Uploading')")
      .bind(ev.phase, ev.message, JSON.stringify(log.slice(-LOG_MAX)), t, id).run();
    return json({ ok: true, ...stop });
  }
  if (b.uploading === true) {
    await env.DB.prepare("UPDATE lab_jobs SET status='Uploading', phase='uploading', message='uploading the capture', updated_at=? WHERE id=? AND status='Running'").bind(t, id).run();
    return json({ ok: true, ...stop });
  }
  if (b.stopped === true) {
    await env.DB.prepare(`UPDATE lab_jobs SET status='Stopped', phase='stopped', message='stopped', updated_at=?, finished_at=? WHERE id=? AND status IN ${UNFINISHED}`).bind(t, t, id).run();
    await env.STORE.delete(LAB_ARTIFACTS.map((n) => labKey(id, n))).catch(() => {});
    return json({ ok: true });
  }
  if (b.failed && typeof b.failed === "object") {
    await finishFailed(env, r, String(b.failed.error || "the lab run failed"), String(b.failed.code || "lab_failed"));
    await tellOwner(env, r, "failed", String(b.failed.error || ""));
    return json({ ok: true });
  }
  if (b.done && typeof b.done === "object") return labDone(env, r, b.done);
  return fail(400, "bad_request", "send {event}, {keepalive}, {uploading}, {done}, {failed} or {stopped}");
}

/** The run finished: check the four artifacts are in Storage, create the preparation job, link it. */
async function labDone(env: Env, r: Row, done: Record<string, any>): Promise<Response> {
  const artifacts = (done.artifacts && typeof done.artifacts === "object") ? done.artifacts : {};
  for (const n of LAB_ARTIFACTS) {
    if ((await env.STORE.size(labKey(r.id, n))) === null) fail(409, "not_uploaded", `${n} is not in storage`);
  }
  const labRunId = r.lab_run_id || (typeof done.lab_run_id === "string" ? done.lab_run_id : r.id);
  const st = await loadSettings(env, r.owner_id);
  const labKeys = Object.fromEntries(LAB_ARTIFACTS.map((n) => [n, labKey(r.id, n)]));
  const prepId = await createLabPrepJob(env, r.owner_id, {
    labRunId, labKeys, scenarioSet: JSON.parse(r.scenario_set || "[]"), maxFlows: st.default_flows,
  });
  const t = nowIso();
  const kept: Record<string, unknown> = {};
  for (const n of LAB_ARTIFACTS) {
    const a = artifacts[n];
    kept[n] = { bytes: Number.isFinite(a?.bytes) ? a.bytes : null, sha256: /^[0-9a-f]{64}$/.test(String(a?.sha256 || "")) ? a.sha256 : null };
  }
  await env.DB.prepare(`UPDATE lab_jobs SET status='Done', phase='done', message='capture ready, preparing', lab_run_id=?, artifacts_json=?, prep_job_id=?, updated_at=?, finished_at=? WHERE id=? AND status IN ${UNFINISHED}`)
    .bind(labRunId, JSON.stringify(kept), prepId, t, t, r.id).run();
  await tellOwner(env, r, "finished");
  return json({ ok: true, prep_job_id: prepId });
}

/** Best effort: tell the run's owner about a lab moment on Telegram. Never fails the report. */
async function tellOwner(env: Env, r: Row, kind: "started" | "finished" | "failed", error?: string): Promise<void> {
  try {
    const st = await loadSettings(env, r.owner_id);
    if (st.telegram_chat_id) {
      await sendTelegram(env, st.telegram_chat_id, labMessage({
        kind, scenarioSet: JSON.parse(r.scenario_set || "[]"), lengthMin: r.length_min, error, site: siteUrl(env),
      }));
    }
  } catch { /* never fails the report */ }
}
