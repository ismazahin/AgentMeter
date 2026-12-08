// The live lab on the owner's laptop (src/lab.ts). The lab agent (lab/agent.py) PULLS work
// (signed /register, /pending, /claim) and uploads four artifacts; the control plane keeps runs
// waiting, hands out single-use Storage upload URLs one run at a time, records the signed reports,
// re-queues a run when the laptop goes away, lets the owner emergency-stop a running one, and when
// a run is Done creates a source_kind 'lab' preparation job on the same waiting list as every upload.
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { MemoryStore } from "../../supabase/functions/agentmeter/src/store.ts";
import { E, api, backendCall, user } from "./helpers.ts";

const SECRET = "test-lab-secret-0123456789";
const store = () => E.STORE as MemoryStore;
const lab = (path: string, body: unknown = {}, secret = SECRET) => backendCall("POST", path, body, { secret });
const online = (version = "test") => lab("/api/lab/register", { version });
const claim = async () => (await lab("/api/lab/claim")).data.job;
const report = (id: string, body: unknown, secret = SECRET) => lab(`/api/lab/jobs/${id}/events`, body, secret);
const SHA = "a".repeat(64);
const ARTIFACTS = ["capture.pcap", "nginx_access.json", "eve.json", "manifest.json"];

/** Record the control plane's Telegram messages; nothing else leaves in a test. */
function spyOut() {
  const telegram: any[] = [];
  const real = globalThis.fetch;
  vi.spyOn(globalThis, "fetch").mockImplementation(async (input: any, init?: any) => {
    const url = typeof input === "string" ? input : input.url;
    if (url.startsWith("https://telegram.test/")) { telegram.push(JSON.parse(init.body)); return new Response("{}", { status: 200 }); }
    return real(input, init);
  });
  return { telegram };
}

/** Allow-list a user (admin only) so they may start lab runs. */
const allow = (admin: { token: string }, ids: string[]) => api("/api/admin/lab-access", { method: "PUT", token: admin.token, body: { user_ids: ids } });

/** Start a Waiting lab run for a user who may start runs. */
async function startRun(u: { token: string }, scenario_set = ["port_scan", "web_attack"], length_min = 4) {
  const r = await api("/api/lab/jobs", { token: u.token, body: { scenario_set, length_min } });
  expect(r.status, JSON.stringify(r.data)).toBe(201);
  return r.data.job_id as string;
}

/** Upload the four artifacts for a claimed job and report it done. */
async function finish(job: any, labRunId = "lab_20261207_120000") {
  for (const n of ARTIFACTS)
    expect(await store().acceptUpload(job.uploads[n].split("/upload/")[1], new TextEncoder().encode(`${n} bytes`), "application/octet-stream")).toBe(true);
  const artifacts = Object.fromEntries(ARTIFACTS.map((n) => [n, { bytes: 10, sha256: SHA }]));
  return report(job.job_id, { done: { artifacts, lab_run_id: labRunId } });
}

beforeEach(() => { E.LAB_SECRET = SECRET; E.PUBLIC_BASE_URL = "https://cp.test/functions/v1/agentmeter"; });
afterEach(() => { vi.restoreAllMocks(); delete E.LAB_SECRET; delete E.PUBLIC_BASE_URL; });

describe("the live lab", () => {
  it("needs LAB_SECRET and the agent online; only admins and the allow-list may start", async () => {
    const admin = await user("admin"), u = await user();
    // not configured
    delete E.LAB_SECRET;
    expect((await api("/api/lab", { token: u.token })).data.online).toBe(false);
    expect((await api("/api/lab/jobs", { token: u.token, body: { scenario_set: ["port_scan"], length_min: 3 } })).status).toBe(409);
    E.LAB_SECRET = SECRET;
    // configured but the agent has not reported in: offline, so no run can start
    let s = (await api("/api/lab", { token: u.token })).data;
    expect(s).toMatchObject({ online: false, can_start: false });
    expect(s.attacks).toContain("web_attack");
    // the admin may start, so this reaches the "lab offline" check
    expect((await api("/api/lab/jobs", { token: admin.token, body: { scenario_set: ["port_scan"], length_min: 3 } })).data.code).toBe("lab_offline");

    expect((await online()).status).toBe(200);
    expect((await lab("/api/lab/register", { version: "x" }, "wrong-secret-0123456789")).status).toBe(401);
    // online now; the admin may start, a plain user may not
    expect((await api("/api/lab", { token: admin.token })).data).toMatchObject({ online: true, can_start: true });
    expect((await api("/api/lab", { token: u.token })).data.can_start).toBe(false);
    expect((await api("/api/lab/jobs", { token: u.token, body: { scenario_set: ["port_scan"], length_min: 3 } })).data.code).toBe("not_allowed");
    // the admin adds the user to the allow-list
    expect((await api("/api/admin/lab-access", { token: u.token })).status).toBe(403);           // admin only
    expect((await allow(admin, [u.id])).status).toBe(200);
    expect((await api("/api/admin/lab-access", { token: admin.token })).data.allow[0]).toMatchObject({ id: u.id });
    expect((await api("/api/lab", { token: u.token })).data.can_start).toBe(true);
    expect((await api("/api/lab/jobs", { token: u.token, body: { scenario_set: ["port_scan"], length_min: 3 } })).status).toBe(201);
    // stopping takes the agent offline at once
    expect((await lab("/api/lab/register", { stopping: true })).data.stopped).toBe(true);
    expect((await api("/api/lab", { token: admin.token })).data.online).toBe(false);
  });

  it("checks the request: the attacks, their count and uniqueness, and the length", async () => {
    const admin = await user("admin");
    await online();
    const bad = async (body: any) => (await api("/api/lab/jobs", { token: admin.token, body })).status;
    expect(await bad({ scenario_set: ["nope"], length_min: 3 })).toBe(400);
    expect(await bad({ scenario_set: ["port_scan", "port_scan"], length_min: 3 })).toBe(400);
    expect(await bad({ scenario_set: ["port_scan", "brute_force", "http_flood", "slow_dos"], length_min: 3 })).toBe(400);  // > 3
    expect(await bad({ scenario_set: ["port_scan"], length_min: 2 })).toBe(400);
    expect(await bad({ scenario_set: ["port_scan"], length_min: 10 })).toBe(400);
    expect(await bad({ scenario_set: [], length_min: 3 })).toBe(201);                              // benign-only is allowed (a baseline run)
  });

  it("a run waits, the agent claims it one at a time with fresh single-use URLs, and reports to done", async () => {
    const out = spyOut();
    await online();
    const admin = await user("admin"), u = await user(), other = await user();
    await allow(admin, [u.id]);
    await api("/api/settings", { method: "PUT", token: u.token, body: { telegram_chat_id: "4242" } });
    const id = await startRun(u, ["web_attack", "port_scan"], 4);
    expect((await api(`/api/lab/jobs/${id}`, { token: other.token })).status).toBe(404);          // not theirs
    expect((await lab("/api/lab/pending", { state: "idle" })).data.pending).toBe(1);

    // a second waiting run, to prove only one is handed out at a time
    const id2 = await startRun(admin, ["brute_force"], 3);
    expect((await lab("/api/lab/claim", {}, "wrong-secret-0123456789")).status).toBe(401);
    const job = await claim();
    expect(job.job_id).toBe(id);                                                                  // the oldest first
    expect(job.scenario_set).toEqual(["benign", "port_scan", "web_attack"]);                       // benign first, file order
    expect(job.attacks).toEqual(["port_scan", "web_attack"]);
    expect(Object.keys(job.uploads).sort()).toEqual([...ARTIFACTS].sort());
    expect(job.report_url).toBe(`https://cp.test/functions/v1/agentmeter/api/lab/jobs/${id}/events`);
    expect(JSON.stringify(job)).not.toMatch(/test-lab-secret|test-access-secret|test-backend-secret/);  // no key travels
    expect((await lab("/api/lab/claim")).data).toMatchObject({ job: null, busy: true });           // one at a time

    expect((await report(id, { event: { phase: "running", message: "port scan" } }, "wrong-secret-0123456789")).status).toBe(401);
    expect((await report(id, { event: { phase: "running", message: "port scan" } })).data).toMatchObject({ stop: false });
    let g = await api(`/api/lab/jobs/${id}`, { token: u.token });
    expect(g.data.status).toBe("Running");
    expect(g.data.log.at(-1)).toMatchObject({ phase: "running", message: "port scan" });
    expect((await api("/api/lab", { token: u.token })).data.running).toMatchObject({ mine: true, length_min: 4 });

    // files must be in storage before done
    expect((await report(id, { done: { artifacts: {}, lab_run_id: "lab_x" } })).status).toBe(409);
    expect((await report(id, { uploading: true })).data).toMatchObject({ ok: true });
    expect((await finish(job)).status).toBe(200);

    g = await api(`/api/lab/jobs/${id}`, { token: u.token });
    expect(g.data).toMatchObject({ status: "Done", lab_run_id: "lab_20261207_120000" });
    expect(g.data.prep_job_id).toMatch(/^[0-9a-f]{32}$/);
    expect(g.data.artifacts["capture.pcap"]).toMatchObject({ sha256: SHA });
    // the preparation job exists, source_kind 'lab', owned by the runner, pointing at the artifacts
    const pj = await E.DB.prepare("SELECT owner_id, source_kind, options_json FROM prep_jobs WHERE id=?").bind(g.data.prep_job_id).first();
    expect(pj.source_kind).toBe("lab");
    expect(pj.owner_id).toBe(u.id);
    expect(JSON.parse(pj.options_json).lab_keys["capture.pcap"]).toBe(`lab/${id}/capture.pcap`);
    // two messages: a lab run started (on the claim) and then finished (capture ready)
    expect(out.telegram[0]).toMatchObject({ chat_id: "4242" });
    expect(out.telegram[0].text).toMatch(/Lab run started/);
    expect(out.telegram[0].text).toMatch(/Port Scan, Web Attack, 4 min/);
    expect(out.telegram.at(-1).text).toMatch(/Lab run finished/);
    expect(out.telegram.at(-1).text).toMatch(/not a threat detector/);
    // late news is ignored
    expect((await report(id, { failed: { error: "late", code: "x" } })).data.ignored).toBe("Done");
    // the next run is now free to claim
    expect((await claim()).job_id).toBe(id2);
  });

  it("the owner can emergency-stop a running run; the agent sees the stop flag and confirms", async () => {
    spyOut();
    await online();
    const admin = await user("admin"), u = await user();
    await allow(admin, [u.id]);
    const id = await startRun(u);
    const job = await claim();
    // cancel while Running: it keeps running but is told to stop
    const c = await api(`/api/lab/jobs/${id}/cancel`, { method: "POST", token: u.token });
    expect(c.data).toMatchObject({ stopping: true });
    expect((await report(id, { event: { phase: "running" } })).data.stop).toBe(true);              // the agent learns of it
    expect((await report(id, { stopped: true })).status).toBe(200);
    expect((await api(`/api/lab/jobs/${id}`, { token: u.token })).data.status).toBe("Stopped");
    expect([...store().objects.keys()].some((k) => k.startsWith(`lab/${id}/`))).toBe(false);        // artifacts cleared
  });

  it("the owner can cancel a waiting run outright; nobody else can", async () => {
    spyOut();
    await online();
    const admin = await user("admin"), u = await user();
    await allow(admin, [u.id]);
    const id = await startRun(u);
    expect((await api(`/api/lab/jobs/${id}/cancel`, { method: "POST", token: (await user()).token })).status).toBe(404);
    expect((await api(`/api/lab/jobs/${id}/cancel`, { method: "POST", token: u.token })).data.status).toBe("Cancelled");
    expect(await claim()).toBeNull();
  });

  it("a laptop that goes away re-queues the run; three tries, then Failed", async () => {
    spyOut();
    await online();
    const admin = await user("admin");
    const id = await startRun(admin);
    await claim();
    // no news for 15 minutes: back to Waiting (first try used)
    await E.DB.prepare("UPDATE lab_jobs SET updated_at='2020-01-01T00:00:00Z' WHERE id=?").bind(id).run();
    expect((await api(`/api/lab/jobs/${id}`, { token: admin.token })).data).toMatchObject({ status: "Waiting", stop_requested: false });
    await claim();
    await E.DB.prepare("UPDATE lab_jobs SET updated_at='2020-01-01T00:00:00Z' WHERE id=?").bind(id).run();
    await api(`/api/lab/jobs/${id}`, { token: admin.token });
    await claim();
    await E.DB.prepare("UPDATE lab_jobs SET updated_at='2020-01-01T00:00:00Z' WHERE id=?").bind(id).run();
    expect((await api(`/api/lab/jobs/${id}`, { token: admin.token })).data).toMatchObject({ status: "Failed", code: "lab_stalled" });
  });

  it("a keep-alive during a long run keeps it running, without a log entry", async () => {
    spyOut();
    await online();
    const admin = await user("admin");
    const id = await startRun(admin);
    await claim();
    await E.DB.prepare("UPDATE lab_jobs SET updated_at='2020-01-01T00:00:00Z' WHERE id=?").bind(id).run();
    expect((await report(id, { keepalive: true })).status).toBe(200);
    const g = (await api(`/api/lab/jobs/${id}`, { token: admin.token })).data;
    expect(g).toMatchObject({ status: "Running" });
    expect((g.log || []).length).toBe(0);
  });

  it("limits unfinished lab runs per user", async () => {
    spyOut();
    await online();
    const admin = await user("admin"), u = await user();
    await allow(admin, [u.id]);
    for (let i = 0; i < 5; i++) await startRun(u, ["port_scan"], 3);
    const r = await api("/api/lab/jobs", { token: u.token, body: { scenario_set: ["port_scan"], length_min: 3 } });
    expect(r.status).toBe(429);
    expect(r.data.error).toMatch(/cancel one/);
  });

  it("lists the caller's own lab runs, newest first", async () => {
    spyOut();
    await online();
    const admin = await user("admin");
    await startRun(admin, ["port_scan"], 3);
    await new Promise((ok) => setTimeout(ok, 3));
    await startRun(admin, ["web_attack"], 5);
    const mine = (await api("/api/lab/mine", { token: admin.token })).data.lab_runs;
    expect(mine).toHaveLength(2);
    expect(mine[0].length_min).toBe(5);
  });
});
