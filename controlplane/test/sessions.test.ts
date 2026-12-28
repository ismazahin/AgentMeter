import { describe, expect, it } from "vitest";
import FIX from "./fixtures/parity.json" with { type: "json" };
import { E, api, backendCall, register, user, benchAuth } from "./helpers.ts";

const F = FIX as any;
const SID = "job_20261010_090000_" + "c".repeat(32);

async function benchmarkFor(u: { id: string; token: string }) {
  const g = await benchAuth(u, "csv_runs/x_1");
  await backendCall("POST", "/api/backend/jobs", { job_id: SID, kind: "benchmark", status: "queued", jti: g.data.jti,
                                                   models: ["m/a", "m/b"], input_type: "csv", n_flows: 50, provider: "hf" });
  return g.data.jti as string;
}

describe("direct uploads to Storage (large files never pass through the function)", () => {
  const putSigned = async (url: string, body: string, type = "application/json") =>
    E.STORE.acceptUpload(url.split("/upload/")[1], new TextEncoder().encode(body), type);

  it("upload-url -> PUT to Storage -> commit records results and files; they are served byte-for-byte", async () => {
    const u = await user();
    await register();
    await benchmarkFor(u);
    const big = JSON.stringify({ schema: "x", pad: "z".repeat(9000) });
    const g = await backendCall("POST", `/api/backend/sessions/${SID}/upload-url`, { name: "session_results.json", bytes: big.length });
    expect(g.status).toBe(200);
    expect(g.data).toMatchObject({ key: `sessions/${SID}/session_results.json`, content_type: "application/json" });
    expect(await putSigned(g.data.url, big)).toBe(true);
    const c = await backendCall("POST", `/api/backend/sessions/${SID}/commit`, { name: "session_results.json", bytes: big.length });
    expect(c.data).toMatchObject({ ok: true, bytes: big.length });
    expect((await api(`/api/sessions/${SID}/results`, { token: u.token })).text).toBe(big);
    const f = await backendCall("POST", `/api/backend/sessions/${SID}/upload-url`, { name: "flows.json", bytes: 7 });
    await putSigned(f.data.url, "[1,2,3]");
    await backendCall("POST", `/api/backend/sessions/${SID}/commit`, { name: "flows.json", bytes: 7 });
    const got = await api(`/api/sessions/${SID}/files/flows.json`, { token: u.token });
    expect([got.status, got.text]).toEqual([200, "[1,2,3]"]);
  });

  it("commit checks the stored size; names, sizes and signatures are checked; users cannot call it", async () => {
    const u = await user();
    await register();
    await benchmarkFor(u);
    const base = `/api/backend/sessions/${SID}`;
    expect((await backendCall("POST", `${base}/commit`, { name: "report.pdf", bytes: 3 })).data.code).toBe("not_uploaded");
    const g = await backendCall("POST", `${base}/upload-url`, { name: "report.pdf", bytes: 3 });
    await putSigned(g.data.url, "abcd", "application/pdf");
    expect((await backendCall("POST", `${base}/commit`, { name: "report.pdf", bytes: 3 })).data.code).toBe("size_mismatch");
    expect((await api(`/api/sessions/${SID}/files/report.pdf`, { token: u.token })).status).toBe(404);   // never recorded
    expect((await backendCall("POST", `${base}/upload-url`, { name: "../x", bytes: 1 })).status).toBe(400);
    expect((await backendCall("POST", `${base}/upload-url`, { name: "report.pdf", bytes: 60 * 1024 * 1024 })).status).toBe(413);
    expect((await api(`${base}/upload-url`, { body: { name: "report.pdf", bytes: 1 }, token: u.token })).status).toBe(401);
    expect(await putSigned(g.data.url, "abc", "application/pdf")).toBe(false);                    // a URL works once
  });
});

describe("session lifecycle (backend writes, users read)", () => {
  it("a benchmark job becomes a Queued session owned by the token's user; prepare jobs do not", async () => {
    const u = await user();
    await register();
    const jti = await benchmarkFor(u);
    expect((await E.DB.prepare("SELECT job_id FROM run_grants WHERE jti=?").bind(jti).first()).job_id).toBe(SID);
    await backendCall("POST", "/api/backend/jobs", { job_id: "job_20261010_090001_" + "d".repeat(32), kind: "prepare", status: "queued" });
    const list = (await api("/api/sessions", { token: u.token })).data.sessions;
    expect(list).toHaveLength(1);
    expect(list[0]).toMatchObject({ session_id: SID, status: "Queued", owner: u.name, input_type: "CSV", has_results: false });
    expect((await api(`/api/sessions/${SID}/results`, { token: u.token })).data.code).toBe("not_ready");
    await backendCall("POST", `/api/backend/jobs/${SID}/status`, { status: "failed" });
    expect((await api(`/api/sessions/${SID}`, { token: u.token })).data.status).toBe("Failed");
  });

  it("small results live in the row, large ones in Storage; both are served byte-for-byte; summary marks it done", async () => {
    const u = await user();
    await register();
    await benchmarkFor(u);
    const small = JSON.stringify({ schema: "x", per_model: [] });
    expect((await backendCall("PUT", `/api/backend/sessions/${SID}/results`, null, { raw: small })).data.stored).toBe("db");
    expect((await api(`/api/sessions/${SID}/results`, { token: u.token })).text).toBe(small);
    expect((await backendCall("GET", `/api/backend/sessions/${SID}/results`, null, { raw: "" })).text).toBe(small);   // in the row
    const big = JSON.stringify({ schema: "x", pad: "y".repeat(5000) });            // test threshold: 2000 bytes
    const r = await backendCall("PUT", `/api/backend/sessions/${SID}/results`, null, { raw: big });
    expect(r.data).toMatchObject({ stored: "storage", bytes: big.length });
    expect((await E.DB.prepare("SELECT results_json, results_key FROM sessions WHERE id=?").bind(SID).first()))
      .toEqual({ results_json: null, results_key: `sessions/${SID}/session_results.json` });
    expect((await api(`/api/sessions/${SID}/results`, { token: u.token })).text).toBe(big);
    // the GPU machine reads them back, signed, to rebuild the PDF (scripts/rebuild_pdfs.py)
    expect((await backendCall("GET", `/api/backend/sessions/${SID}/results`, null, { raw: "" })).text).toBe(big);
    expect((await backendCall("GET", `/api/backend/sessions/${SID}/results`, null, { raw: "", secret: "wrong-secret-0123456789abcdef" })).status).toBe(401);
    const s = { ...F.summaries[0], session_id: SID, job_id: SID };
    expect((await backendCall("PUT", `/api/backend/sessions/${SID}/summary`, { summary: s })).status).toBe(200);
    const got = (await api(`/api/sessions/${SID}`, { token: u.token })).data;
    expect(got).toMatchObject({ status: "Done", owner: u.name, has_results: true, can_delete: true });
    expect(got.weights_used.weights).toEqual(F.summaries[0].weights_used.weights);
    expect(got.facts).toBeUndefined();
    expect((await backendCall("PUT", `/api/backend/sessions/${SID}/summary`, { summary: F.summaries[0] })).status).toBe(400);
    const rows = (await E.DB.prepare("SELECT COUNT(*) AS n FROM sessions").first()).n;
    expect(rows).toBe(1);                                                            // one row per session, never per flow
  });

  it("files go to R2 and download with a login; unknown names are refused", async () => {
    const u = await user("admin");                                  // a session with no owner: admins only
    await register();
    const pdf = "%PDF-1.4 fake";
    expect((await backendCall("PUT", `/api/backend/sessions/${SID}/files/report.pdf`, null, { raw: pdf })).status).toBe(200);
    expect((await backendCall("PUT", `/api/backend/sessions/${SID}/files/secrets.txt`, null, { raw: "x" })).status).toBe(400);
    const r = await api(`/api/sessions/${SID}/files/report.pdf`, { token: u.token });
    expect(r.text).toBe(pdf);
    expect(r.headers.get("content-type")).toBe("application/pdf");
    expect((await api(`/api/sessions/${SID}/files/report.pdf`)).status).toBe(401);
    expect((await api(`/api/sessions/${SID}/files/labels.csv`, { token: u.token })).status).toBe(404);
    expect((await api(`/api/sessions/${SID}`, { token: u.token })).data.files).toEqual(["report.pdf"]);
  });

  it("the owner and admins see it, another user gets 404 everywhere; only the owner or an admin deletes", async () => {
    const owner = await user(), other = await user(), admin = await user("admin");
    await register();
    await benchmarkFor(owner);
    await backendCall("PUT", `/api/backend/sessions/${SID}/files/manifest.json`, null, { raw: "{}" });
    await backendCall("PUT", `/api/backend/sessions/${SID}/results`, null, { raw: "{}" });
    for (const path of [`/api/sessions/${SID}`, `/api/sessions/${SID}/results`, `/api/sessions/${SID}/files/manifest.json`, `/api/sessions/${SID}/constraints`])
      expect((await api(path, { token: other.token })).status).toBe(404);
    expect((await api(`/api/sessions/${SID}`, { method: "PATCH", body: { notes: "x" }, token: other.token })).status).toBe(404);
    expect((await api(`/api/sessions/${SID}`, { method: "DELETE", token: other.token })).status).toBe(404);
    expect((await api("/api/sessions", { token: other.token })).data.sessions).toHaveLength(0);
    expect((await api(`/api/sessions/${SID}`, { token: owner.token })).data.can_delete).toBe(true);
    expect((await api(`/api/sessions/${SID}`, { token: admin.token })).data.can_delete).toBe(true);
    expect((await api(`/api/sessions/${SID}`, { method: "DELETE", token: owner.token })).status).toBe(200);
    expect((await api(`/api/sessions/${SID}`, { token: owner.token })).status).toBe(404);
    expect(await E.STORE.get(`sessions/${SID}/manifest.json`)).toBeNull();
    expect((await api("/api/sessions", { token: other.token })).data.sessions).toHaveLength(0);
  });

  it("reads need a login; ids are validated; backend writes need the signature", async () => {
    expect((await api("/api/sessions")).status).toBe(401);
    expect((await api("/api/leaderboard")).status).toBe(401);
    const u = await user();
    expect((await api("/api/sessions/../../etc", { token: u.token })).status).toBe(404);
    expect((await api(`/api/compare?a=${SID}&b=${SID}`, { token: u.token })).status).toBe(400);
    expect((await api("/api/leaderboard?sort=accuracy", { token: u.token })).status).toBe(400);   // efficiency sorts only
    expect((await api(`/api/backend/sessions/${SID}/results`, { method: "PUT", raw: "{}" })).status).toBe(401);
  });

  it("session browsing works with the backend offline (GPU off)", async () => {
    const u = await user("admin");                                  // summaries with no owner: admins only
    await register();
    for (const s of F.summaries.slice(0, 2)) await backendCall("PUT", `/api/backend/sessions/${s.session_id}/summary`, { summary: s });
    await E.DB.prepare("DELETE FROM backends").run();
    expect((await api("/api/backend", { token: u.token })).data.online).toBe(false);
    expect((await api("/api/sessions", { token: u.token })).data.sessions).toHaveLength(2);
    expect((await api(`/api/compare?a=${F.summaries[0].session_id}&b=${F.summaries[1].session_id}`, { token: u.token })).status).toBe(200);
    expect((await api("/api/leaderboard", { token: u.token })).data.groups.length).toBeGreaterThan(0);
    expect((await api("/api/runs/authorize", { body: { kind: "prepare" }, token: u.token })).data.code).toBe("backend_offline");
  });
});

describe("prepared-set hash migration (backend-signed)", () => {
  it("lists stored sessions, serves their stored copy, and replaces only the hash", async () => {
    const u = await user("admin");
    await register();
    const s = { ...F.summaries[0], session_id: SID, job_id: SID, identity: { ...F.summaries[0].identity, prepared_set_sha256: "1".repeat(64) } };
    delete s.identity.prepared_set_hash_version;
    await backendCall("PUT", `/api/backend/sessions/${SID}/summary`, { summary: s });
    await backendCall("PUT", `/api/backend/sessions/${SID}/files/features.csv`, null, { raw: "flow_id,a\nf1,1\n" });
    expect((await api("/api/backend/sessions")).status).toBe(401);                          // signature required
    const list = (await backendCall("GET", "/api/backend/sessions", null, { raw: "" })).data.sessions;
    expect(list).toEqual([{ id: SID, prepared_set_sha256: "1".repeat(64), prepared_set_hash_version: 1, files: ["features.csv"] }]);
    expect((await backendCall("GET", `/api/backend/sessions/${SID}/files/features.csv`, null, { raw: "" })).text).toBe("flow_id,a\nf1,1\n");
    expect((await backendCall("POST", `/api/backend/sessions/${SID}/identity`, { prepared_set_sha256: "xyz", prepared_set_hash_version: 2 })).status).toBe(400);
    const r = await backendCall("POST", `/api/backend/sessions/${SID}/identity`, { prepared_set_sha256: "2".repeat(64), prepared_set_hash_version: 2 });
    expect(r.data).toMatchObject({ ok: true, before: "1".repeat(64), after: "2".repeat(64) });
    const got = await api(`/api/sessions/${SID}`, { token: u.token });
    expect(got.data.identity).toMatchObject({ prepared_set_sha256: "2".repeat(64), prepared_set_hash_version: 2 });
    expect(got.data.prepared_set_sha256).toBe("2".repeat(64));
    expect(got.data.status).toBe(s.status ?? "Done");                                       // nothing else changed
    const row = await E.DB.prepare("SELECT prepared_set_sha256 FROM sessions WHERE id=?").bind(SID).first();
    expect(row.prepared_set_sha256).toBe("2".repeat(64));
  });
});

describe("notes and tags (owner or admin edits; each searches what they can see)", () => {
  it("the owner edits; another user cannot; an admin can; bad input is refused; a summary upload keeps them", async () => {
    const owner = await user(), other = await user(), admin = await user("admin");
    await register();
    await benchmarkFor(owner);
    const patch = (u: { token: string }, body: unknown) => api(`/api/sessions/${SID}`, { method: "PATCH", body, token: u.token });
    const r = await patch(owner, { notes: "  rerun after the tokenizer fix ", tags: ["thesis ch4", "Thesis CH4", "rerun", " "] });
    expect(r.status).toBe(200);
    expect(r.data).toMatchObject({ notes: "rerun after the tokenizer fix", tags: ["thesis ch4", "rerun"] });   // trimmed, deduped
    expect((await patch(other, { notes: "x" })).status).toBe(404);                    // not theirs: not even there
    expect((await patch(admin, { tags: ["checked"] })).data).toMatchObject({ notes: "rerun after the tokenizer fix", tags: ["checked"] });
    expect((await patch(owner, { notes: "y".repeat(2001) })).status).toBe(400);
    expect((await patch(owner, { tags: ["<script>"] })).status).toBe(400);
    expect((await patch(owner, { tags: Array.from({ length: 11 }, (_, i) => `t${i}`) })).status).toBe(400);
    expect((await patch(owner, { tags: "rerun" })).status).toBe(400);
    const s = { ...F.summaries[0], session_id: SID, job_id: SID };
    await backendCall("PUT", `/api/backend/sessions/${SID}/summary`, { summary: s });
    expect((await api(`/api/sessions/${SID}`, { token: owner.token })).data).toMatchObject({ notes: "rerun after the tokenizer fix", tags: ["checked"] });
  });

  it("search matches every word across models, notes, tags and owner; tag filter is exact; wildcards are literal", async () => {
    const u = await user();
    await register();
    await benchmarkFor(u);
    await api(`/api/sessions/${SID}`, { method: "PATCH", body: { notes: "baseline before the 50% cut", tags: ["thesis ch4"] }, token: u.token });
    const ids = async (qs: string) => (await api(`/api/sessions?${qs}`, { token: u.token })).data.sessions.map((x: any) => x.session_id);
    expect(await ids("q=baseline")).toEqual([SID]);
    expect(await ids("q=" + encodeURIComponent("m/a BASELINE"))).toEqual([SID]);        // both words, any case
    expect(await ids("q=" + encodeURIComponent("baseline nowhere"))).toEqual([]);
    expect(await ids("q=" + encodeURIComponent(u.name))).toEqual([SID]);
    expect(await ids("q=" + encodeURIComponent("50%"))).toEqual([SID]);
    expect(await ids("q=" + encodeURIComponent("%"))).toEqual([SID]);                  // literal %, still in the notes
    expect(await ids("q=" + encodeURIComponent("_x_"))).toEqual([]);                   // _ is not a wildcard
    expect(await ids("tag=" + encodeURIComponent("Thesis CH4"))).toEqual([SID]);
    expect(await ids("tag=thesis")).toEqual([]);                                        // whole tag only
  });
});

describe("the session list says who may edit each row", () => {
  it("can_edit and mine for the owner and an admin; another user does not see the row at all", async () => {
    const owner = await user(), other = await user(), admin = await user("admin");
    await register();
    await benchmarkFor(owner);
    const row = async (u: { token: string }) => (await api("/api/sessions", { token: u.token })).data.sessions.find((x: any) => x.session_id === SID);
    expect(await row(owner)).toMatchObject({ can_edit: true, mine: true, owner: owner.name });
    expect(await row(admin)).toMatchObject({ can_edit: true, mine: false, owner: owner.name });
    expect(await row(other)).toBeUndefined();
  });

  it("an admin narrows to one owner (owner=me|<username>); a user's owner= is ignored", async () => {
    const owner = await user(), other = await user(), admin = await user("admin");
    await register();
    await benchmarkFor(owner);
    const ids = async (u: { token: string }, qs = "") => (await api(`/api/sessions${qs}`, { token: u.token })).data.sessions.map((x: any) => x.session_id);
    expect(await ids(admin, "?owner=" + owner.name)).toEqual([SID]);
    expect(await ids(admin, "?owner=me")).toEqual([]);
    expect(await ids(admin, "?owner=all")).toEqual([SID]);
    expect(await ids(other, "?owner=" + owner.name)).toEqual([]);
    expect((await api("/api/sessions", { token: other.token })).data.scope).toBe("mine");
    expect((await api("/api/sessions?owner=me", { token: admin.token })).data.scope).toBe("me");
  });
});

describe("the session list pages past 200", () => {
  it("offset + next_offset walk the whole list, newest first, without repeats", async () => {
    const u = await user("admin");          // past the hourly limit the later jobs have no owner: admins see those
    await register();
    const ids: string[] = [];
    for (let i = 0; i < 7; i++) {
      const id = `job_20261011_09000${i}_` + String(i).repeat(32);
      const g = await benchAuth(u, "csv_runs/x_1");
      await backendCall("POST", "/api/backend/jobs", { job_id: id, kind: "benchmark", status: "queued", jti: g.data.jti, models: ["m/a"], input_type: "csv", n_flows: 5, provider: "hf" });
      ids.push(id);
    }
    const seen: string[] = [];
    let offset: number | null = 0, pages = 0;
    while (offset != null) {
      const r = await api(`/api/sessions?limit=3&offset=${offset}`, { token: u.token });
      expect(r.status).toBe(200);
      seen.push(...r.data.sessions.map((x: any) => x.session_id));
      offset = r.data.next_offset;
      pages++;
    }
    expect(pages).toBe(3);                                         // 3 + 3 + 1
    expect(new Set(seen).size).toBe(7);
    expect([...seen].sort()).toEqual([...ids].sort());
    expect((await api("/api/sessions?limit=50", { token: u.token })).data.next_offset).toBeNull();
  });
});

describe("rankings and comparisons use only the sessions the viewer may read", () => {
  it("a user ranks their own sessions; an admin ranks everyone's, sees whose, and narrows by owner", async () => {
    const alice = await user(), bob = await user(), admin = await user("admin");
    await register();
    const [s1, s2] = F.summaries.filter((s: any) => /^job_\d{8}_\d{6}_[0-9a-f]{32}$/.test(s.session_id)).slice(0, 2);
    for (const s of [s1, s2]) await backendCall("PUT", `/api/backend/sessions/${s.session_id}/summary`, { summary: s });
    await E.DB.prepare("UPDATE sessions SET owner_id=?, owner_username=? WHERE id=?").bind(alice.id, alice.name, s1.session_id).run();
    await E.DB.prepare("UPDATE sessions SET owner_id=?, owner_username=? WHERE id=?").bind(bob.id, bob.name, s2.session_id).run();
    const lb = async (u: { token: string }, qs = "") => (await api(`/api/leaderboard?sort=latency${qs}`, { token: u.token })).data;
    const sids = (d: any) => [...new Set(d.groups.flatMap((g: any) => g.sessions))].sort();
    expect(sids(await lb(alice))).toEqual([s1.session_id]);
    expect(Object.keys((await lb(alice)).sessions_info)).toEqual([s1.session_id]);
    expect((await lb(alice)).scope).toBe("mine");
    expect(sids(await lb(alice, "&owner=all"))).toEqual([s1.session_id]);            // a user cannot widen it
    expect(sids(await lb(admin))).toEqual([s1.session_id, s2.session_id].sort());
    expect((await lb(admin)).sessions_info[s2.session_id]).toMatchObject({ owner: bob.name });
    expect(sids(await lb(admin, "&owner=" + bob.name))).toEqual([s2.session_id]);
    const ov = (await api("/api/leaderboard?view=overall&demo=1", { token: alice.token })).data;
    expect(Object.keys(ov.sessions_info)).toEqual([s1.session_id]);
    // comparing with someone else's session: it does not exist for this user
    expect((await api(`/api/compare?a=${s1.session_id}&b=${s2.session_id}`, { token: alice.token })).status).toBe(400);
    expect((await api(`/api/compare/merged?sessions=${s1.session_id},${s2.session_id}`, { token: alice.token })).status).toBe(400);
  });
});

describe("a run's model size, agents and group are known before it finishes", () => {
  it("a stopped run with no summary still lists its size, agents and group", async () => {
    const u = await user();
    await register();
    const g = await benchAuth(u, "csv_runs/x_1");
    const id = "job_20261130_090000_" + "e".repeat(32);
    await backendCall("POST", "/api/backend/jobs", { job_id: id, kind: "benchmark", status: "queued", jti: g.data.jti, models: ["m/a"],
      variant: { precision: "8bit", agents: 10 }, experiment: { id: "exp_0123abcd", index: 2, total: 3 } });
    await backendCall("POST", `/api/backend/jobs/${id}/status`, { status: "stopped", experiment: { id: "exp_0123abcd", index: 2, total: 3 } });
    const s = (await api("/api/sessions", { token: u.token })).data.sessions.find((x: any) => x.session_id === id);
    expect(s.status).toBe("Stopped");
    expect(s.variant).toMatchObject({ precision: "8bit", agents: 10, standard: false });
    expect(s.experiment).toEqual({ id: "exp_0123abcd", index: 2, total: 3 });
  });

  it("odd values are not stored as they came", async () => {
    const u = await user();
    await register();
    const g = await benchAuth(u, "csv_runs/x_1");
    const id = "job_20261130_090001_" + "f".repeat(32);
    await backendCall("POST", "/api/backend/jobs", { job_id: id, kind: "benchmark", status: "queued", jti: g.data.jti, models: ["m/a"],
      variant: { precision: "2bit", agents: 99 }, experiment: { id: "<script>", index: 1, total: 2 } });
    const s = (await api("/api/sessions", { token: u.token })).data.sessions.find((x: any) => x.session_id === id);
    expect(s.variant).toMatchObject({ precision: "4bit", agents: 4, standard: true });
    expect(s.experiment ?? null).toBeNull();
  });
});

describe("the Balanced score of sessions stored before it", () => {
  it("copies the answer counts from the stored results once, saves them and ranks on them", async () => {
    const u = await user();
    await register();
    await benchmarkFor(u);
    const summary = structuredClone(F.summaries[0]);
    summary.session_id = summary.job_id = SID;
    const row: any = Object.values(summary.metrics)[0], model = Object.keys(summary.metrics)[0];
    summary.metrics = { [model]: row };
    const want = { balanced: row.balanced, a: row.answers };
    for (const k of ["answers", "macro_f1", "balanced"]) delete row[k];
    await backendCall("PUT", `/api/backend/sessions/${SID}/summary`, { summary });
    const results = { session: { accuracy_available: true }, per_model: [{ model, accuracy: { confusion: want.a.confusion } }],
      triage: { gate: want.a.limits, per_model: [{ model, missed_attacks: want.a.missed, n_attacks: want.a.n_attacks, false_escalations: want.a.fe, n_benign: want.a.n_benign }] },
      output_reliability: { per_model: [{ model, valid_rate: want.a.valid_rate }] } };
    await backendCall("PUT", `/api/backend/sessions/${SID}/results`, null, { raw: JSON.stringify(results) });
    const got = (await api("/api/leaderboard?sort=balanced", { token: u.token })).data.groups[0].rows[0];
    expect(got.balanced).toBeCloseTo(want.balanced, 9);
    const saved = JSON.parse(((await E.DB.prepare("SELECT summary_json FROM sessions WHERE id=?").bind(SID).first()) as any).summary_json);
    expect(saved.metrics[model].answers).toEqual(want.a);
    expect(saved.metrics[model].saw_eff_composite_100).toBe(row.saw_eff_composite_100);
    expect(Object.keys(saved).sort()).toEqual(Object.keys(summary).sort());
  });
});
