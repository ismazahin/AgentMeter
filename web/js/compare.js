// AgentMeter web app — compare.js: GPU & Queue, Leaderboard (By setup, Overall).
// One of the app's scripts (web/app.html loads them in order: core, home, wizard, session, analysis,
// compare, settings, boot); they share the page's global scope, so a function defined in one is used by the others.
"use strict";
// a model's Consistency card on one setup (linked from a session and the analysis)
function repLink(model, key) { return "#/trends?model=" + enc(model) + "&setup=" + enc(key); }

// ---------- GPU & QUEUE: the one GPU server right now (polled while the page is open) ----------
var GQ = { hist: [], last: null };
var KIND_LABEL = { benchmark: "Benchmark", prepare: "Data preparation" };
function gqSpark(vals, max, color) {
  vals = vals.filter(function (v) { return v != null; });
  if (vals.length < 2) return "";
  var W = 120, H = 28, m = max || Math.max.apply(null, vals) || 1;
  var pts = vals.map(function (x, i) { return (i * W / (vals.length - 1)).toFixed(1) + "," + (H - 2 - (H - 4) * Math.min(1, x / m)).toFixed(1); }).join(" ");
  return '<svg class="tel-spark" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true"><polyline points="' + pts + '" style="stroke:' + color + '"/></svg>';
}
function secs(a, b) { var x = Date.parse(a), y = b ? Date.parse(b) : Date.now(); return isFinite(x) && isFinite(y) ? Math.max(0, (y - x) / 1000) : null; }
function gqDur(s) {
  if (s == null) return "—";
  s = Math.round(s);
  return s < 60 ? s + " s" : s < 3600 ? Math.floor(s / 60) + " min " + (s % 60) + " s" : Math.floor(s / 3600) + " h " + Math.round((s % 3600) / 60) + " min";
}
function loadGpu() {
  var token = pollToken;
  GQ.hist = []; GQ.last = null;
  $("gq-status").innerHTML = skel(3, true);
  ["gq-gpu", "gq-prep", "gq-running", "gq-queued", "gq-recent"].forEach(function (id) { $(id).innerHTML = ""; });
  var tick = function () {
    if (token !== pollToken) return;                        // left the page
    var off = CP && !ONLINE;
    (off ? Promise.resolve(null) : api("/api/gpu")).then(function (r) {
      if (token !== pollToken) return;
      renderGpu(r);
      setTimeout(tick, off || !r || !r.ok ? 10000 : 3000);
    });
  };
  tick();
}
function renderGpu(r) {
  var off = !r || !r.ok, d = off ? null : r.data;
  if (off) {
    var why = !r ? "The GPU server is not connected right now." : (r.data && r.data.error) || "The GPU server did not answer.";
    $("gq-status").innerHTML = '<div class="validity bad" id="gq-state" role="status"><strong>GPU offline.</strong> ' + esc(why) +
      ' Sessions, data sets and results stay available, and new benchmarks can start when it is back.</div>';
    $("gq-gpu").innerHTML = ""; $("gq-running").innerHTML = ""; $("gq-queued").innerHTML = ""; $("gq-recent").innerHTML = "";
    renderPrepWhere(null);
    return;
  }
  GQ.last = d;
  if (d.gpu) { GQ.hist.push(d.gpu); if (GQ.hist.length > 60) GQ.hist.shift(); }
  var busy = d.running.length > 0;
  $("gq-status").innerHTML = '<div class="validity ' + (busy ? "" : "ok") + '" id="gq-state" role="status"><strong>' + (busy ? "Busy." : "Free.") + '</strong> ' +
    (busy ? "running " + esc(KIND_LABEL[d.running[0].kind] || d.running[0].kind).toLowerCase() : "nothing running") + ', ' + d.queued.length + ' waiting' +
    (d.provider === "mock" ? ', <span class="small">demo mode (no GPU)</span>' : "") + '</div>';
  var dev = d.device || {}, g = d.gpu, h = GQ.hist;
  var cell = function (label, val, sp) { return '<div class="tel-metric"><span class="small muted">' + label + '</span><b>' + val + '</b>' + (sp || "") + '</div>'; };
  $("gq-gpu").innerHTML = '<div class="card" id="gq-gpu-card"><h2>GPU now' + (g && g.name || dev.name ? ' <span class="small muted">' + esc((g && g.name) || dev.name) + '</span>' : "") + '</h2>' +
    (g ? '<div class="tel-metrics" id="gq-metrics">' +
      cell("Utilisation", fmtNum(g.util_pct) + " %", gqSpark(h.map(function (x) { return x.util_pct; }), 100, "var(--series-1)")) +
      cell("Memory", fmtNum(g.mem_used_mb / 1024, 1) + " / " + fmtNum(g.mem_total_mb / 1024, 1) + " GB", gqSpark(h.map(function (x) { return x.mem_used_mb; }), g.mem_total_mb, "var(--series-2)")) +
      cell("Power", g.power_w == null ? "—" : fmtNum(g.power_w) + " W", gqSpark(h.map(function (x) { return x.power_w; }), null, "var(--accent)")) +
      cell("Temperature", g.temp_c == null ? "—" : fmtNum(g.temp_c) + " °C") + '</div>'
      : '<p class="muted" id="gq-nogpu">' + (d.gpu_reason === "demo mode: no GPU" ? "Demo mode. This server has no GPU, so there are no live readings, and nothing is simulated." : "No GPU reading on this server (no NVIDIA driver found).") + '</p>') +
    '<p class="small muted" style="margin-bottom:0">' + [dev.vram_total_mb ? fmtNum(dev.vram_total_mb / 1024, 1) + " GB VRAM" : null, dev.driver_version ? "driver " + dev.driver_version : null,
      dev.cuda ? "CUDA " + dev.cuda : null, d.engine ? "engine " + d.engine : null].filter(Boolean).map(esc).join(", ") +
    '. These are live readings only. A session\'s own GPU record is on its Cost &amp; Energy tab.</p></div>';
  renderPrepWhere(d);
  $("gq-running").innerHTML = '<div class="card" id="gq-running-card"><h2>Running now</h2>' + (d.running.length ? d.running.map(function (j) {
    var p = j.progress || {}, pct = p.percent == null ? null : +p.percent, el = secs(j.started_at), left = pct && pct > 2 && el != null ? el * (100 - pct) / pct : null;
    return '<div class="gq-job"><p style="margin:0 0 6px"><b>' + esc(KIND_LABEL[j.kind] || j.kind) + '</b>' + (j.models && j.models.length ? ': ' + esc(j.models.map(nick).join(", ")) : "") +
      (j.schedule_id ? ' <span class="chip">scheduled</span>' : "") + '<br><span class="small muted">' + esc([(j.prepared || j.run_name || "").split("/").pop(), j.owner ? "by " + j.owner : null, "started " + fmtDate(j.started_at)].filter(Boolean).join(", ")) + '</span></p>' +
      (j.kind === "prepare" ? '<p class="small" style="margin:0">' + esc(j.message || "Preparing…") + '</p>'
        : '<div class="bar"><span style="width:' + (pct || 0).toFixed(1) + '%"></span></div><p class="small" style="margin:6px 0 0">' + (pct == null ? "" : fmtNum(pct, 0) + "%, ") +
          (p.total ? fmtNum(p.completed) + " of " + fmtNum(p.total) + " flow answers" : esc(p.phase || "")) + (p.current_model ? ", now " + esc(short(p.current_model)) : "") +
          ', running ' + gqDur(el) + (left != null ? ', about ' + gqDur(left) + ' left' : "") + '. <a href="#/new/run/' + enc(j.job_id) + '">Watch live</a></p>') + '</div>';
  }).join("") : '<p class="muted" id="gq-idle" style="margin-bottom:0">Nothing is running. A new benchmark starts at once.</p>') + '</div>';
  $("gq-queued").innerHTML = '<div class="card" id="gq-queued-card"><h2>Waiting (' + d.queued.length + ')</h2>' + (d.queued.length ?
    '<div class="table-wrap"><table id="gq-queue-table"><thead><tr><th class="num">#</th><th>What</th><th>Models</th><th>Data set</th><th>Owner</th><th>Queued</th></tr></thead><tbody>' +
    d.queued.map(function (j, i) {
      return '<tr><td class="num">' + (i + 1) + '</td><td>' + esc(KIND_LABEL[j.kind] || j.kind) + (j.schedule_id ? ' <span class="chip">scheduled</span>' : "") + '</td><td class="small">' + esc((j.models || []).map(nick).join(", ") || "—") +
        '</td><td class="small mono">' + esc((j.prepared || j.run_name || "—").split("/").pop()) + '</td><td>' + esc(j.owner || "—") + '</td><td class="small">' + esc(fmtDate(j.created_at)) + '</td></tr>';
    }).join("") + '</tbody></table></div><p class="small muted" style="margin-bottom:0">One run at a time, first in first out.</p>'
    : '<p class="muted" id="gq-noqueue" style="margin-bottom:0">Nobody is waiting.</p>') + '</div>';
  $("gq-recent").innerHTML = '<div class="card" id="gq-recent-card"><h2>Just finished</h2>' + (d.recent.length ?
    '<div class="table-wrap"><table id="gq-recent-table"><thead><tr><th>What</th><th>Result</th><th>Models</th><th>Finished</th><th class="num">Took</th></tr></thead><tbody>' +
    d.recent.map(function (j) {
      var ok = j.status === "done", link = ok && j.kind !== "prepare" ? '<a class="mono" href="#/session/' + enc(j.job_id) + '">' + esc(KIND_LABEL[j.kind] || j.kind) + '</a>' : esc(KIND_LABEL[j.kind] || j.kind);
      return '<tr><td>' + link + '</td><td><span class="chip ' + (ok ? "ok" : j.status === "failed" ? "bad" : "") + '">' + esc(j.status) + '</span></td><td class="small">' + esc((j.models || []).map(nick).join(", ") || "—") +
        '</td><td class="small">' + esc(fmtDate(j.finished_at)) + '</td><td class="num">' + gqDur(secs(j.started_at, j.finished_at)) + '</td></tr>';
    }).join("") + '</tbody></table></div>' : '<p class="muted" style="margin-bottom:0">Nothing has run yet.</p>') + '</div>';
}
// where a file uploaded now would be prepared (the same rule as New benchmark)
function renderPrepWhere(d) {
  var busy = d ? d.running.length > 0 : false;
  var where = !d ? "when the GPU server is back on" : busy ? "on the GPU server, as soon as the running benchmark ends" : "on the GPU server, right away";
  $("gq-prep").innerHTML = '<div class="card" id="gq-prep-card"><h2>Data preparation</h2><p id="gq-prep-where">A file uploaded now is prepared <b>' + esc(where) + '</b>.</p>' +
    '<p class="small muted" style="margin-bottom:0">Preparing never runs at the same time as a benchmark, so it cannot change anyone\'s readings. A waiting preparation goes before the next queued benchmark.</p></div>';
}
// ---------- LEADERBOARD ----------
// By setup: a list of the setups (same flows, GPU and settings) and the chosen one's ranking.
// Overall: who wins most often (a podium for the top three), then every model and where it placed.
// Both read only the sessions the viewer may see (a user's own; an admin everyone's, or one owner's),
// so the rankings are built from the same rule the server applies. Nothing here changes a value:
// ranks and values come from the server; Overall counts places from them.
var LB_COLS = [["balanced", "Balanced score", function (v) { return fmtNum(v, 1); }], ["saw_eff_composite_100", "SAW (efficiency)", function (v) { return fmtNum(v, 1); }], ["mean_latency_s", "Latency / flow", fmtTime], ["mean_peak_vram_mb", "Working VRAM", fmtMB], ["total_peak_mb", "Total peak VRAM", fmtMB],
               ["mean_tokens_per_flow", "Tokens / flow", function (v) { return fmtNum(v); }], ["cost_per_1k_flows_usd", "Cost / 1k flows", fmtUsd], ["wh_per_flow", "Energy / flow", fmtWh]];
var LB_MEASURES = [["balanced", "Balanced score"], ["efficiency", "SAW score"], ["latency", "Latency"], ["vram", "VRAM"], ["total_vram", "Total VRAM"], ["tokens", "Tokens"], ["cost", "Cost"], ["energy", "Energy"]];
var LB = { tab: "setup", data: null, info: {} };
var LB_TABS = ["setup", "overall"];
var LBF = (function () {
  var d = { owner: "", gpu: "", set: "", input: "", demo: false, sort: "balanced", setup: "", model: "", size: "4bit", agents: "4", kind: "models", sg: "", sgm: "latency_s" };
  try { var k = JSON.parse(localStorage.getItem("agentmeter.lbf") || "{}"); if (k.v !== 2) { delete k.sort; delete k.setup; }      // the Balanced score came later: start on it once
    Object.keys(d).forEach(function (x) { if (k[x] != null) d[x] = k[x]; }); } catch (e) { /* defaults */ }
  return d;
})();
function lbSave() { try { localStorage.setItem("agentmeter.lbf", JSON.stringify(Object.assign({ v: 2 }, LBF))); } catch (e) { /* not kept */ } }
function lbTab(t, routed) {
  LB.tab = t;
  LB_TABS.forEach(function (x) {
    var b = $("lbtab-" + x);
    b.setAttribute("aria-selected", String(x === t)); b.tabIndex = x === t ? 0 : -1;
    $("lb-" + x + "-panel").hidden = x !== t;
  });
  var q = parseHash().q;
  if (q.setup) LBF.setup = q.setup;
  if (q.model) LBF.model = q.model;
  if (q.kind === "setups" || q.kind === "models") LBF.kind = q.kind;
  loadLeaderboard();
}
function lbUrl() {                       // the chosen setup or model in the address, without a reload
  var q = "tab=" + LB.tab + (LB.tab === "setup" && LBF.setup ? "&setup=" + enc(LBF.setup) : "") + (LB.tab === "overall" && LBF.model ? "&model=" + enc(LBF.model) : "");
  try { history.replaceState(null, "", "#/leaderboard?" + q); } catch (e) { /* address unchanged */ }
  lbSave();
}
function gKey(g) { return g.pooled ? "all|" + (g.gpu || "") + "|" + (g.settings_fingerprint || "") : String(g.prepared_set_sha256) + "|" + (g.gpu || "") + "|" + (g.settings_fingerprint || ""); }
function gInfo(sid) { return LB.info[sid] || {}; }
// the measure a setup is ranked on (a setup without labels has no Balanced score, so efficiency there)
function gBy(g) { return g.ranked_by || LB.data.sort_metric; }
function gName(g) {
  if (g.pooled) return "All captures together";
  for (var i = 0; i < (g.sessions || []).length; i++) {
    var rn = gInfo(g.sessions[i]).run_name;
    if (rn) return String(rn).split("/").pop().replace(/_\d{8}-\d{6}_[0-9a-f]+$/, "");
  }
  return "set " + String(g.prepared_set_sha256 || "").slice(0, 10);
}
function gRun(g) { for (var i = 0; i < (g.sessions || []).length; i++) { var rn = gInfo(g.sessions[i]).run_name; if (rn) return rn; } return ""; }
function gPeople(sids) { var out = []; (sids || []).forEach(function (sid) { var o = gInfo(sid).owner; if (o && out.indexOf(o) < 0) out.push(o); }); return out; }
// the model size and number of agents of a setup (its sessions share them: both are in the settings
// fingerprint); sessions stored before these choices existed are the standard 4-bit, 4 agents
var LB_SIZE = { "4bit": "4-bit", "8bit": "8-bit", "16bit": "16-bit" };
function gVariant(g) {
  for (var i = 0; i < (g.sessions || []).length; i++) { var v = gInfo(g.sessions[i]).variant; if (v && v.precision) return { precision: v.precision, agents: +v.agents || 4 }; }
  return { precision: "4bit", agents: 4 };
}
function gStandard(g) { var v = gVariant(g); return v.precision === "4bit" && v.agents === 4; }
function gVariantChip(g) {
  var v = gVariant(g);
  return '<span class="chip ' + (gStandard(g) ? "lb-std" : "lb-var") + '">' + esc(LB_SIZE[v.precision] + ", " + v.agents + " agent" + (v.agents === 1 ? "" : "s")) + '</span>';
}
// a labelled capture (own staged attacks), scored on the lab-v1 input and the lab-6 classes. Its
// settings fingerprint carries the input format, so it never pools with a public-dataset run.
function gIsLab(g) { return g.input_format === "lab-v1" || g.class_scheme === "lab-6"; }
function gLabChip(g) {
  if (!gIsLab(g)) return "";
  return '<span class="chip lb-lab" title="Own capture: staged attacks labelled from the attack log, scored on the lab-v1 input and the lab-6 classes. Never pooled with public-dataset runs.">Own capture · ' +
    esc(g.input_format || "lab-v1") + ' · ' + esc(g.class_scheme || "lab-6") + '</span>';
}
function ranked(g) { return (g.rows || []).filter(function (r) { return r.rank != null; }); }
function colOf(key) { return LB_COLS.filter(function (c) { return c[0] === key; })[0] || LB_COLS[0]; }
// the leaderboard is scoped to the viewer's own sessions (admins included), so owners are never shown
function showOwners() { return false; }
// the server's ranking (per setup), with who ran each session; non-control-plane: names from the sessions list
function lbFetch(sort) {
  var q = "/api/leaderboard?view=per_setup&sort=" + enc(sort);
  return api(q).then(function (r) {
    if (!r.ok && r.status === 400 && sort === "balanced") return lbFetch("efficiency");      // a server without the Balanced score yet
    if (!r.ok || r.data.sessions_info) return r;
    return allSessions().then(function (a) {                  // a single GPU server: no owners, names from its list
      var info = {}; ((a.ok && a.data.sessions) || []).forEach(function (s) { info[s.session_id] = { owner: s.owner || null, title: s.title || "", run_name: s.run_name, finished_at: s.finished_at || s.created_at, metrics: null }; });
      r.data.sessions_info = info; return r;
    });
  });
}
// demo runs are simulated: ranked only when there are no real runs at all (a server in demo mode)
function lbDemoShown() { var all = LB.data.groups || []; return all.length > 0 && all.every(function (g) { return g.demo; }); }
function lbGroups() {
  var demo = lbDemoShown();
  return (LB.data.pooled || []).concat(LB.data.groups || []).filter(function (g) {
    var v = gVariant(g);
    return (demo || !g.demo) && (!LBF.gpu || g.gpu === LBF.gpu) && (!LBF.input || g.input_type === LBF.input) && (!LBF.set || gName(g) === LBF.set) &&
      (!LBF.size || v.precision === LBF.size) && (!LBF.agents || String(v.agents) === String(LBF.agents));
  });
}
// how many setups the size and agents filters hide (said under the list, never silently)
function lbHidden() {
  var size = LBF.size, agents = LBF.agents; LBF.size = LBF.agents = "";
  var all = lbGroups().length; LBF.size = size; LBF.agents = agents;
  return all - lbGroups().length;
}
// the filter bar, shared by By setup and Overall
function lbBar() {
  var demo = lbDemoShown(), gs = (LB.data.groups || []).filter(function (g) { return demo || !g.demo; });
  var uniq = function (f) { var o = []; gs.forEach(function (g) { var v = f(g); if (v && o.indexOf(v) < 0) o.push(v); }); return o.sort(); };
  var opts = function (vals) { return [["", "All"]].concat(vals.map(function (v) { return [v, v]; })); };
  var shown = lbGroups(), sids = [];
  shown.forEach(function (g) { (g.sessions || []).forEach(function (x) { if (sids.indexOf(x) < 0) sids.push(x); }); });
  var any = LBF.gpu || LBF.set || LBF.input;
  var count = CP ? "Your sessions only, " + sids.length + " session" + (sids.length === 1 ? "" : "s")
    : shown.length + " setup" + (shown.length === 1 ? "" : "s") + ", " + sids.length + " session" + (sids.length === 1 ? "" : "s");
  $("lb-fbar").innerHTML = (LB.tab === "setup" ? lbKind() : "") +
    (uniq(function (g) { return g.gpu; }).length > 1 || LBF.gpu ? fpill("lb-gpu", "GPU", opts(uniq(function (g) { return g.gpu; })), LBF.gpu, "") : "") +
    fpill("lb-set", "Data set", opts(uniq(gName)), LBF.set, "") +
    fpill("lb-input", "Input", opts(uniq(function (g) { return g.input_type; })), LBF.input, "") +
    fpill("lb-size", "Model size", [["", "All"], ["4bit", "Standard (4-bit)"], ["8bit", "8-bit"], ["16bit", "16-bit"]], LBF.size, "4bit") +
    fpill("lb-agents", "Agents", [["", "All"]].concat([1, 2, 3, 4, 6, 8, 10].map(function (n) { return [String(n), String(n)]; })), LBF.agents, "4") +
    (any ? '<button type="button" class="fclear" id="lb-clear">Clear filters</button>' : "") +
    '<span class="fcount" id="lb-count">' + esc(count) + '</span>';
  [["lb-gpu", "gpu"], ["lb-set", "set"], ["lb-input", "input"], ["lb-size", "size"], ["lb-agents", "agents"]].forEach(function (k) {
    var el = $(k[0]); if (!el) return;
    el.addEventListener("change", function () { LBF[k[1]] = this.value; lbRender(); });
  });
  if ($("lb-clear")) $("lb-clear").addEventListener("click", function () {
    LBF.gpu = LBF.set = LBF.input = ""; LBF.size = "4bit"; LBF.agents = "4";
    lbRender();
  });
}
function loadLeaderboard() {
  if (LB.tab === "setup" && LBF.kind === "setups") { loadSetupGroups(); return; }
  var host = LB.tab === "overall" ? $("lb-overall") : $("lb-groups");
  host.innerHTML = skel(5, true);
  $("lb-lede").textContent = CP ? "Rank and compare the models you ran. Models are only ranked against others on the same flows, GPU and settings."
    : "Rank and compare models. Models are only ranked and compared against others on the same flows, GPU and settings.";
  var sort = LB.tab === "overall" ? "balanced" : LBF.sort;
  lbFetch(sort).then(function (r) {
    if (!r.ok) { host.innerHTML = '<div class="notice error">' + esc(r.data.error) + '</div>'; return; }
    LB.data = r.data; LB.info = r.data.sessions_info || {}; LB.scope = r.data.scope;
    lbRender();
  });
}
function lbRender() {
  if (LB.tab === "setup" && LBF.kind === "setups") { if (SG.groups) sgRender(); return; }
  if (!LB.data) return;
  lbBar();
  if (LB.tab === "overall") renderOverall(); else renderBySetup();
  lbUrl();
}
function lbEmpty(host) {
  var all = LB.data.groups || [];
  if (!all.length && !(LB.data.not_ranked || []).length) {
    host.innerHTML = '<div class="card empty" id="lb-none"><p>' + (CP ? "You have not finished a benchmark yet." : "No finished sessions yet.") +
      '</p><a class="btn primary" href="#/new">New benchmark</a></div>';
  } else {
    host.innerHTML = '<div class="card empty" id="lb-filtered"><p>' + (all.length ? "No setup matches these filters." : "No ranked setup yet.") + '</p></div>' + lbNotRanked();
  }
}
// sessions left out of every ranking, and why (said on the page, with a link to each: nothing is deleted)
var NOT_RANKED_WHY = "The models chose from an older list of attack names that does not match this capture, so their answers cannot be scored fairly.";
function lbNotRanked() {
  var l = LB.data.not_ranked || [], n = l.length;
  if (!n) return "";
  return '<details class="info lb-not-ranked" id="lb-not-ranked"><summary>Not ranked: wrong attack names (' + n + ' session' + (n === 1 ? "" : "s") + ')</summary><p class="small muted">' + NOT_RANKED_WHY +
    ' The results are kept.</p><ul class="small list">' + l.map(function (x) {
      return '<li><a href="#/session/' + enc(x.session_id) + '">' + esc(gInfo(x.session_id).title || shortId(x.session_id)) + '</a> <span class="muted">' + esc([(x.models || []).map(nick).join(", "), fmtNum(x.n_flows) + " flows", x.finished_at ? fmtDate(x.finished_at) : ""].filter(Boolean).join(", ")) + '</span></li>'; }).join("") + '</ul></details>';
}
// ---- By setup ----
function renderBySetup() {
  var host = $("lb-groups"), gs = lbGroups();
  if (!gs.length) { lbEmpty(host); return; }
  if (LB.focus) {                                          // from a session's link (old Compare addresses)
    var f = gs.filter(function (x) { return (x.sessions || []).indexOf(LB.focus) >= 0; })[0];
    if (f) LBF.setup = gKey(f);
    LB.focus = null;
  }
  var g = gs.filter(function (x) { return gKey(x) === LBF.setup; })[0] || gs[0];
  LBF.setup = gKey(g);
  host.innerHTML = '<div class="md2"><div class="slist" id="lb-slist"><div class="slist-h"><span>Setups</span><span></span></div>' +
    gs.map(function (x) {
      var rk = ranked(x), n = (x.rows || []).length, lead = rk[0], by = gBy(x), col = colOf(by);
      return '<button type="button" class="sitem" data-setup="' + esc(gKey(x)) + '" aria-current="' + String(x === g) + '">' +
        '<span class="t"><span>' + esc(gName(x)) + ' ' + gVariantChip(x) + gLabChip(x) + '</span>' + (rk.length < 2 ? '<span class="badge-ne">Not enough</span>'
          : '<span class="small muted"><span class="mini" aria-hidden="true">' + [0, 1, 2, 3].map(function (i) { return '<i class="' + (i < n ? "f" : "") + '"></i>'; }).join("") + '</span>' + n + ' models</span>') + '</span>' +
        '<span class="m">' + esc((x.gpu || "GPU") + ", " + (x.input_type || "") + ", " + (x.pooled ? x.n_captures + " captures, " : "") + fmtNum(x.n_flows_per_session) + " flows, " + x.n_sessions + " session" + (x.n_sessions === 1 ? "" : "s")) + (x.demo ? ", demo" : "") + '</span>' +
        '<span class="lead">' + (rk.length < 2 ? '<span class="muted">Only ' + esc(nick((x.rows[0] || {}).model || "")) + ' so far</span>'
          : (rk.length > 1 && lead[by] != null && col[2](rk[1][by]) === col[2](lead[by])
             ? '<span class="trophy tie" aria-hidden="true">=</span><b>Tie</b> ' + esc(col[2](lead[by]))
             : '<span class="trophy" aria-hidden="true">1</span><b>' + esc(nick(lead.model)) + '</b> ' + esc(col[2](lead[by])))) +
        (showOwners() ? avatars(gPeople(x.sessions)) : "") + '</span></button>';
    }).join("") + lbHiddenNote() + lbNotRanked() + '</div><div class="lpanel card" id="lb-panel">' + setupPanel(g) + '</div></div>';
  host.querySelectorAll("[data-setup]").forEach(function (b) {
    b.addEventListener("click", function () {
      LBF.setup = b.getAttribute("data-setup"); renderBySetup(); lbUrl();
      var p = $("lb-panel"); p.classList.add("swap");
      if (window.matchMedia && window.matchMedia("(max-width: 900px)").matches) p.scrollIntoView({ block: "start" });
    });
  });
  wirePanel(g);
}
// ---- By setup › Size & agents: one model's setups on the same base (INSIGHTS.setupGroups) ----
// Fair by construction: only the setups of one Size & agents group (same alerts, GPU and settings) are
// compared, a model against itself, at one GPU price per hour; ties share a place; a setup with fewer
// usable answers is flagged and never named best (see docs/superpowers/specs/2026-12-01-fair-setup-comparison-design.md).
var SG = { groups: null };
var SG_MEASURES = [["latency_s", "Time per flow", function (v) { return fmtTime(v); }], ["total_mb", "GPU memory", function (v) { return fmtNum(v / 1024, 1) + " GB"; }],
                   ["tokens_per_flow", "Tokens", function (v) { return fmtNum(Math.round(v)); }], ["cost_per_1k_usd", "Cost / 1,000 flows", function (v) { return "$" + fmtNum(v, v >= 0.1 ? 2 : 4); }],
                   ["wh_per_flow", "Energy / flow", function (v) { return fmtNum(v, v >= 1 ? 2 : 3) + " Wh"; }]];
var SG_SIZES = ["4bit", "8bit", "16bit"];
function sgMeasure(k) { return SG_MEASURES.filter(function (m) { return m[0] === k; })[0] || SG_MEASURES[0]; }
function sgLabel(c) { return LB_SIZE[c.precision] + ", " + c.agents + " agent" + (c.agents === 1 ? "" : "s"); }
function sgKeys(g) {
  var ks = [];
  g.cells.forEach(function (c) { var k = c.precision + "/" + c.agents; if (ks.indexOf(k) < 0) ks.push(k); });
  return ks.sort(function (a, b) { var x = a.split("/"), y = b.split("/"); return SG_SIZES.indexOf(x[0]) - SG_SIZES.indexOf(y[0]) || x[1] - y[1]; });
}
function sgSw(g, c) { return '<i class="sw" style="background:var(--ag-' + (sgKeys(g).indexOf(c.precision + "/" + c.agents) % 10 + 1) + ')"></i>'; }
function lbKind() {
  return '<span class="seg lb-kind" role="group" aria-label="Compare" id="lb-kind">' + [["models", "Models"], ["setups", "Size & agents"]].map(function (k) {
    return '<button type="button" data-lbkind="' + k[0] + '" aria-pressed="' + String((LBF.kind || "models") === k[0]) + '">' + k[1] + '</button>'; }).join("") + '</span>';
}
document.addEventListener("click", function (ev) {
  var b = ev.target.closest && ev.target.closest("[data-lbkind]");
  if (!b || LBF.kind === b.getAttribute("data-lbkind")) return;
  LBF.kind = b.getAttribute("data-lbkind"); lbSave(); loadLeaderboard();
});
function loadSetupGroups() {
  $("lb-groups").innerHTML = skel(5, true);
  allSessions(true).then(function (r) {
    if (!r.ok) { $("lb-groups").innerHTML = '<div class="notice error">' + esc((r.data || {}).error || "Could not load the sessions.") + '</div>'; return; }
    var all = INSIGHTS.setupGroups(r.data.sessions || []), real = all.filter(function (g) { return !g.demo; });
    SG.groups = real.length ? real : all;          // demo groups only when nothing real was run (as the ranking)
    sgRender();
  });
}
function sgShown() {
  // own sessions only (admins included): /api/sessions returns everyone's for an admin, so scope here
  return (SG.groups || []).filter(function (g) {
    return (!CP || isMe(g.owner)) && (!LBF.gpu || g.gpu === LBF.gpu) && (!LBF.set || g.name === LBF.set) && (!LBF.input || g.input_type === LBF.input);
  });
}
function sgBar() {
  var gs = SG.groups || [], uniq = function (f) { var o = []; gs.forEach(function (g) { var v = f(g); if (v && o.indexOf(v) < 0) o.push(v); }); return o.sort(); };
  var opts = function (vals) { return [["", "All"]].concat(vals.map(function (v) { return [v, v]; })); };
  var shown = sgShown(), n = shown.reduce(function (t, g) { return t + g.sessions.length; }, 0), any = LBF.gpu || LBF.set || LBF.input;
  $("lb-fbar").innerHTML = lbKind() +
    (uniq(function (g) { return g.gpu; }).length > 1 || LBF.gpu ? fpill("lb-gpu", "GPU", opts(uniq(function (g) { return g.gpu; })), LBF.gpu, "") : "") +
    fpill("lb-set", "Data set", opts(uniq(function (g) { return g.name; })), LBF.set, "") +
    fpill("lb-input", "Input", opts(uniq(function (g) { return g.input_type; })), LBF.input, "") +
    (any ? '<button type="button" class="fclear" id="lb-clear">Clear filters</button>' : "") +
    '<span class="fcount" id="lb-count">' + esc(shown.length + " comparison" + (shown.length === 1 ? "" : "s") + ", " + n + " session" + (n === 1 ? "" : "s")) + '</span>';
  [["lb-gpu", "gpu"], ["lb-set", "set"], ["lb-input", "input"]].forEach(function (k) {
    var el = $(k[0]); if (el) el.addEventListener("change", function () { LBF[k[1]] = this.value; lbSave(); sgRender(); });
  });
  if ($("lb-clear")) $("lb-clear").addEventListener("click", function () { LBF.gpu = LBF.set = LBF.input = ""; lbSave(); sgRender(); });
}
// the best usable setup of one model on one measure, for the list and the answer
function sgLead(g, key, model) { return INSIGHTS.rankSetups(g, key, model).rows.filter(function (r) { return r.best; }); }
function sgRender() {
  sgBar();
  var host = $("lb-groups"), gs = sgShown();
  if (!gs.length) {
    host.innerHTML = '<div class="card empty" id="lb-sg-none"><p>' + ((SG.groups || []).length ? "No comparison matches these filters." :
      "No model has been run at several model sizes or numbers of agents on the same alerts yet.") + '</p>' +
      ((SG.groups || []).length ? "" : '<p class="small muted">On New benchmark, open Compare model sizes and agents to run one file at several setups.</p><a class="btn primary" href="#/new">New benchmark</a>') + '</div>';
    return;
  }
  var g = gs.filter(function (x) { return x.id === LBF.sg; })[0] || gs[0], m = sgMeasure(LBF.sgm);
  LBF.sg = g.id;
  host.innerHTML = '<div class="md2"><div class="slist" id="lb-sglist"><div class="slist-h"><span>Size &amp; agents</span><span>Most setups first</span></div>' +
    gs.map(function (x) {
      var lead = x.models.length === 1 ? sgLead(x, m[0], x.models[0]) : [];
      return '<button type="button" class="sitem" data-sg="' + esc(x.id) + '" aria-current="' + String(x === g) + '">' +
        '<span class="t"><span>' + esc(x.name) + '</span><span class="chip">' + x.n_setups + ' setups</span></span>' +
        '<span class="m">' + esc(gpuShortName(x.gpu) + ", " + (x.input_type || "") + ", " + fmtNum(x.n_flows) + " alerts, " + x.models.map(nick).join(", ")) + (x.demo ? ", demo" : "") + '</span>' +
        '<span class="lead">' + (x.not_ranked ? '<span class="muted">Not ranked: wrong attack names</span>' : lead.length === 1 ? '<span class="trophy" aria-hidden="true">1</span><b>' + esc(sgLabel(lead[0])) + '</b> ' + esc(m[2](lead[0][m[0]]))
          : lead.length > 1 ? '<span class="trophy tie" aria-hidden="true">=</span><b>Tie</b> ' + esc(lead.map(sgLabel).join(", ")) : esc(x.models.length > 1 ? x.models.length + " models" : "")) +
        (showOwners() && x.owner ? avatars([x.owner]) : "") + '</span></button>';
    }).join("") + '</div><div class="lpanel card" id="lb-sgpanel">' + sgPanel(g) + '</div></div>';
  host.querySelectorAll("[data-sg]").forEach(function (b) { b.addEventListener("click", function () { LBF.sg = b.getAttribute("data-sg"); lbSave(); sgRender(); }); });
  host.querySelectorAll("[data-sgm]").forEach(function (b) { b.addEventListener("click", function () { LBF.sgm = b.getAttribute("data-sgm"); lbSave(); sgRender(); }); });
  addExports($("lb-sgpanel"));
}
function sgAnswer(g) {
  var t = function (model) {
    var rk = INSIGHTS.rankSetups(g, "latency_s", model).rows.filter(function (r) { return r.place != null; });
    var fast = rk.filter(function (r) { return r.best; }), slow = rk[rk.length - 1];
    if (!fast.length || rk.length < 2) return "";
    var cheap = sgLead(g, "cost_per_1k_usd", model), both = fast.length === 1 && cheap.length === 1 && cheap[0].session_id === fast[0].session_id;
    var who = (g.models.length > 1 ? nick(model) + ": " : "") + (fast.length > 1 ? fast.map(sgLabel).join(" and ") + " are the fastest" : sgLabel(fast[0]) + " is the fastest" + (both ? " and cheapest" : ""));
    var x = slow.latency_s / fast[0].latency_s;
    return who + (slow.place !== fast[0].place && x >= 1.15 ? ". " + sgLabel(slow) + " takes " + fmtNum(x, 1) + " times as long." : ".");
  };
  return g.models.map(t).filter(Boolean).join(" ");
}
function sgPanel(g) {
  var m = sgMeasure(LBF.sgm), keys = sgKeys(g), one = g.models.length === 1;
  var same = ['✓ same ' + fmtNum(g.n_flows) + ' alerts', '✓ ' + gpuShortName(g.gpu), '✓ same settings'].concat(g.price_per_hour != null ? ['✓ $' + fmtNum(g.price_per_hour, 2) + ' per GPU hour'] : []);
  var h = '<h2 id="lb-sg-h">' + esc(g.name) + ' · ' + esc(one ? nick(g.models[0]) : g.models.length + " models") + ' at ' + g.n_setups + ' setups</h2>' +
    '<div class="sg-same" id="lb-sg-same">' + same.map(function (s) { return '<span class="chip ok">' + esc(s) + '</span>'; }).join("") + '<span class="chip">varies: model size, agents</span>' +
      infoI("These runs come from one upload run at several setups, so the alerts, GPU and settings are the same and only the model size and the number of agents differ. Cost uses one GPU price per hour for every setup. Results within 10% on time, cost and energy, or 5% on tokens and memory, share a place.") + '</div>' +
    (g.not_ranked ? '<p class="notice warn small" id="lb-sg-not-ranked"><b>Not ranked: wrong attack names.</b> ' + NOT_RANKED_WHY + ' The measured values are shown without places.</p>'
      : '<p class="sg-answer" id="lb-sg-answer">' + esc(sgAnswer(g)) + '</p>') +
    '<div class="seg" role="group" aria-label="Rank by" id="lb-sgm">' + SG_MEASURES.map(function (x) { return '<button type="button" data-sgm="' + x[0] + '" aria-pressed="' + String(x[0] === m[0]) + '">' + esc(x[1]) + '</button>'; }).join("") + '</div>';
  if (one) {
    var rk = INSIGHTS.rankSetups(g, m[0], g.models[0]), max = Math.max.apply(null, rk.rows.map(function (r) { return r[m[0]] || 0; }).concat([1e-9]));
    h += '<div class="table-wrap"><table class="lb-table rk" id="lb-sg-table"><thead><tr><th class="num">Place</th><th>Setup</th><th><span class="sr-only">Bar</span></th><th class="num">' + esc(m[1]) + ' (lower is better)</th>' +
      '<th class="num">Usable answers</th><th class="num">Label match</th><th><span class="sr-only">Session</span></th></tr></thead><tbody>' +
      rk.rows.map(function (r) {
        var lab = r.accuracy == null ? "—" : r.n_flows ? Math.round(r.accuracy * r.n_flows) + " of " + fmtNum(r.n_flows) : fmtPct(r.accuracy);
        return '<tr class="' + (r.best ? "first" : "") + '"><td class="rn">' + (r.place == null ? '<span class="muted small">—</span>' : (r.tied ? "=" : "") + r.place) + '</td>' +
          '<td class="nm">' + sgSw(g, r) + esc(sgLabel(r)) + (r.standard ? ' <span class="chip std">standard</span>' : "") + (r.low_usable ? ' <span class="chip warn">fewer usable answers</span>' : "") + '</td>' +
          '<td class="bar-c" aria-hidden="true"><div class="rbar"><b style="width:' + (r[m[0]] == null ? 0 : Math.max(3, 100 * r[m[0]] / max)).toFixed(1) + '%"></b></div></td>' +
          '<td class="v">' + (r[m[0]] == null ? '<span class="muted">not measured</span>' : esc(m[2](r[m[0]]))) + '</td>' +
          '<td class="num">' + (r.valid_rate == null ? "—" : fmtPct(r.valid_rate)) + '</td><td class="num muted">' + esc(lab) + '</td>' +
          '<td><a class="btn small-btn" href="#/session/' + enc(r.session_id) + '/overview">Open</a></td></tr>';
      }).join("") + '</tbody></table></div>';
  } else {
    h += '<div class="table-wrap"><table class="mx" id="lb-sg-matrix"><thead><tr><th>' + esc(m[1]) + '</th>' + keys.map(function (k) {
        var c = g.cells.filter(function (x) { return x.precision + "/" + x.agents === k; })[0]; return '<th>' + sgSw(g, c) + esc(sgLabel(c)) + '</th>'; }).join("") + '</tr></thead><tbody>' +
      g.models.map(function (md) {
        var rows = INSIGHTS.rankSetups(g, m[0], md).rows;
        return '<tr><th scope="row">' + esc(nick(md)) + '</th>' + keys.map(function (k) {
          var r = rows.filter(function (x) { return x.precision + "/" + x.agents === k; })[0];
          if (!r) return '<td class="mx-na">not run</td>';
          return '<td class="' + (r.best ? "mx-best" : "") + '">' + (r[m[0]] == null ? "—" : esc(m[2](r[m[0]]))) + (r.low_usable ? ' <span class="chip warn" title="Fewer usable answers than the other setups">!</span>' : "") + '</td>';
        }).join("") + '</tr>';
      }).join("") + '</tbody></table></div><p class="small muted">Each model is compared with itself: its best setup is outlined. A setup a model did not run is not counted.</p>';
  }
  var notes = [];
  if ((g.n_flows || 0) < INSIGHTS.SMALL_N) notes.push(fmtNum(g.n_flows) + " alerts is too few to be sure about close results. Label match is shown for reference and not ranked.");
  if (g.cells.some(function (c) { return INSIGHTS.rankSetups(g, m[0], c.model).rows.some(function (r) { return r.low_usable; }); }))
    notes.push("A setup with fewer usable answers than the others (more than 5 points below the best) is not named best.");
  if (g.left_out.length) notes.push(g.left_out.length + " run" + (g.left_out.length === 1 ? " of this group is" : "s of this group are") + " left out: the GPU, data or number of alerts differs.");
  return h + notes.map(function (n) { return '<p class="notice warn small sg-note">' + esc(n) + '</p>'; }).join("") +
    '<div class="actions" style="margin-top:14px"><a class="btn" href="#/session/' + enc(g.sessions[0]) + '">Open the group page</a></div>';
}
function gpuShortName(n) { return String(n || "GPU").replace(/^NVIDIA\s+(GeForce\s+)?/i, ""); }
function lbHiddenNote() {
  var n = lbHidden();
  return n ? '<p class="small muted lb-hidden" id="lb-hidden">' + n + ' setup' + (n === 1 ? " is" : "s are") + ' at another model size or number of agents. Choose them under Model size and Agents.</p>' : "";
}
function setupPanel(g) {
  var key = gBy(g), col = colOf(key), hi = LB.data.higher_is_better, bal = key === "balanced", rk = ranked(g), people = gPeople(g.sessions);
  var vals = rk.map(function (r) { return r[key]; }), best = vals.length ? (hi ? Math.max.apply(null, vals) : Math.min.apply(null, vals)) : 0;
  var w = function (v) { return v == null || !best ? 0 : Math.max(3, Math.min(100, hi ? 100 * v / best : 100 * best / v)); };
  var mine = CP && !seesAll();
  var ne = rk.length < 2 ? '<div class="ne-box" id="lb-not-enough"><h3>Not enough to rank yet<span class="dots2" aria-hidden="true"><i class="f"></i><i class="' + (rk.length > 1 ? "f" : "") + '"></i></span></h3>' +
    '<p style="margin:0">' + (mine ? "Your sessions on this setup measured " : "The sessions on this setup measured ") + '<b>' + (g.rows || []).length + ' model' + ((g.rows || []).length === 1 ? "" : "s") + '</b>' +
    ((g.rows || []).length ? ", " + esc((g.rows || []).map(function (r) { return nick(r.model); }).join(", ")) : "") + '. A ranking needs <b>at least 2 models</b> on the same flows, GPU and settings.</p>' +
    '<ol class="small"><li>Start a new benchmark with another model. Upload the same file and pick the same number of flows, so the setup stays the same and it lands here.</li><li>Then open Compare models to see them side by side.</li></ol>' +
    '<div class="actions" style="margin-top:12px"><a class="btn primary" id="lb-run-another" href="#/new">New benchmark</a></div></div>' : "";
  // models equal to the leader at the precision shown share first place: "=1", never a 1 and a 2
  var leadTxt = rk.length && rk[0][key] != null ? col[2](rk[0][key]) : null;
  var tiedLead = function (r) { return r.rank != null && leadTxt != null && r[key] != null && col[2](r[key]) === leadTxt; };
  var nTied = (g.rows || []).filter(tiedLead).length;
  var rows = (g.rows || []).map(function (r, i) {
    var sids = r.sessions || [], v = r[key], tie = nTied > 1 && tiedLead(r);
    return '<tr class="' + (r.rank === 1 || tie ? "first" : "") + (tie ? " tied" : "") + '" data-model="' + esc(r.model) + '"><td class="rn">' +
      (r.rank == null ? '<span class="muted small">not ranked</span>' : '<span' + (tie ? ' title="Tied for first"' : '') + '>' + (tie ? "=1" : r.rank) + '</span>') +
      '</td><td class="nm">' + mdot(r.model) + esc(nick(r.model)) + extraTag(r.model) + (bal ? balSafe(r) : "") + '</td>' + (bal ? "" : '<td class="bar-c" aria-hidden="true"><div class="rbar"><b style="width:' + w(v) + '%;--mc:' + modelVar(r.model) + '"></b></div></td>') +
      '<td class="v">' + (v == null ? '<span class="muted">not measured</span>' : esc(col[2](v))) + '</td>' + (bal ? balCells(r) :
      '<td>' + (showOwners() ? avatars(gPeople(sids)) + " " : "") + '<span class="small muted">' + r.n_sessions + ' run' + (r.n_sessions === 1 ? "" : "s") + '</span></td>') +
      '<td style="width:36px"><button type="button" class="xbtn" data-open="' + i + '" aria-expanded="false" aria-label="Sessions behind ' + esc(nick(r.model)) + '">▾</button></td></tr>';
  }).join("");
  var gap = "";
  if (key !== "saw_eff_composite_100" && rk.length >= 2 && rk[0][key] != null && rk[1][key] != null) {
    var d = Math.abs(rk[0][key] - rk[1][key]), pts = bal || key === "saw_eff_composite_100";
    gap = '<p class="gap-note" id="lb-gap">' + ((pts ? d < 0.05 : d === 0) ? esc(nick(rk[0].model)) + ' and ' + esc(nick(rk[1].model)) + ' tie on ' + esc(col[1]) + '. More flows or another run can tell them apart.'
      : esc(nick(rk[0].model)) + ' leads ' + esc(nick(rk[1].model)) + ' by <b>' + esc(pts ? fmtNum(d, 1) + " points" : col[2](d)) + '</b>.') + ' Click a model to see the sessions behind it.</p>';
  }
  return '<h2 id="lb-panel-h">' + esc(gName(g)) + ' ' + gLabChip(g) + '</h2><p class="sub">' + esc((g.gpu || "GPU") + ", " + (g.input_type || "") + ", " + (g.pooled ? fmtNum(g.n_flows_per_session) + " flows from " + g.n_captures + " captures, the newest run of each" : fmtNum(g.n_flows_per_session) + " flows per session, " +
      g.n_sessions + " session" + (g.n_sessions === 1 ? "" : "s"))) + (showOwners() && people.length ? " by " + esc(people.map(meName).join(", ")) : "") + (g.demo ? ", demo runs" : "") + '.' + infoI(LB.data.rule || "") + '</p>' +
    (gIsLab(g) ? '<p class="notice small" style="margin:0 0 10px">An own-capture setup: the traffic comes from staged attacks, labelled from the attack log and scored on the lab-v1 input and the lab-6 classes. It is ranked only against other own-capture runs on the same setup, never pooled with public-dataset runs.</p>' : "") +
    (LBF.sort === "balanced" && !bal ? '<p class="notice small" id="lb-no-labels">This setup has no labels, so correct answers were not checked. It is ranked on efficiency only.</p>' : "") +
    '<div class="seg" role="group" aria-label="Rank by" id="lb-sort">' + LB_MEASURES.map(function (m) {
      return '<button type="button" data-sort="' + m[0] + '" aria-pressed="' + String(m[0] === LBF.sort) + '">' + esc(m[1]) + '</button>'; }).join("") + '</div>' + ne +
    '<div class="table-wrap"><table class="lb-table rk" id="lb-table-0"><thead><tr><th class="num">Rank</th><th>Model</th>' + (bal ? "" : '<th><span class="sr-only">Bar</span></th>') + '<th class="num">' + esc(bal ? "Balanced" : col[1]) +
      (bal ? "" : hi ? " (higher is better)" : " (lower is better)") + '</th>' + (bal ? '<th class="num">Efficiency</th><th class="num">Correctness</th><th class="num">Accuracy</th>' : '<th>' + (showOwners() ? "Run by" : "Runs") + '</th>') + '<th><span class="sr-only">Sessions</span></th></tr></thead><tbody>' + rows + '</tbody></table></div>' + gap +
    (bal ? BAL_HOW : "") + whyOrder(g) + '<div class="actions" style="margin-top:16px"><a class="btn" href="#/trends">Consistency</a></div>';
}
// the parts of the Balanced score beside it
function balCells(r) {
  var n = function (v) { return '<td class="num">' + (v == null ? "—" : esc(fmtNum(v, 1))) + '</td>'; };
  return n(r.saw_eff_composite_100) + n(r.macro_f1 == null ? null : 100 * r.macro_f1) + '<td class="num muted">' + (r.accuracy == null ? "—" : fmtPct(r.accuracy)) + '</td>';
}
// the safety check under a model's name: passes, or what it fails on
function balSafe(r) {
  var s = r.safety, bad = [];
  if (s && !s.pass) {
    var L = s.limits, p = function (v) { return fmtNum(100 * v, 0) + "%"; };
    if (s.missed != null && s.missed > L.max_missed_attack_rate) bad.push("misses " + p(s.missed) + " of attacks");
    if (s.false_alarms != null && s.false_alarms > L.max_false_escalation_rate) bad.push(p(s.false_alarms) + " false alarms");
    if (s.valid_rate != null && s.valid_rate < L.min_valid_rate) bad.push(p(s.valid_rate) + " usable answers");
  }
  return !s ? '<span class="lb-safe">Safety check: not checked</span>' : s.pass ? '<span class="lb-safe"><span class="chip ok">Passes the safety check</span></span>'
    : '<span class="lb-safe"><span class="chip bad">Fails the safety check</span><br>' + esc(bad.join(", ").replace(/^./, function (c) { return c.toUpperCase(); })) + '</span>';
}
var BAL_HOW = '<div class="why-card card" id="lb-balance-how"><h3 style="margin-top:0">How the Balanced score works</h3><p style="margin:0">It combines efficiency and correctness (macro-F1), both out of 100. A model must do well on both, because a low value on either side pulls the score down. Accuracy is shown beside it and is not in the score.</p>' +
  '<p class="small muted" style="margin:8px 0 0">Balanced = 2 × efficiency × correctness ÷ (efficiency + correctness). This formula was chosen after seeing the first lab benchmarks and stays fixed for the next ones. An attack type with only a few alerts makes the score less certain.</p></div>';
// ---- Why this order: where each model's SAW score points come from (speed, GPU memory, tokens) ----
// Points are stored with each session (weight x normalised value x 100, adding up to its score); a
// setup's points are the flow-weighted mean over its sessions, like its score. The sentence is worked
// out here from those points, never written by a language model.
var WHY_PARTS = [["latency", "Speed", "mean_latency_s", function (v) { return fmtTime(v) + " per flow"; }],
                 ["vram", "GPU memory", "mean_peak_vram_mb", function (v) { return fmtMB(v) + " working"; }],
                 ["tokens", "Tokens", "mean_tokens_per_flow", function (v) { return fmtNum(v) + " per flow"; }]];
function whyPoints(r) {
  var acc = { latency: 0, vram: 0, tokens: 0 }, w = 0, weights = null;
  for (var i = 0; i < (r.sessions || []).length; i++) {
    var m = (gInfo(r.sessions[i]).metrics || {})[r.model];
    if (!m || !m.saw_eff_points) return null;                        // one older session: no split for this model
    var n = m.n_flows || 1;
    WHY_PARTS.forEach(function (p) { acc[p[0]] += n * m.saw_eff_points[p[0]]; });
    w += n; weights = weights || m.saw_eff_weights;
  }
  if (!w) return null;
  WHY_PARTS.forEach(function (p) { acc[p[0]] = acc[p[0]] / w; });
  acc.weights = weights;
  return acc;
}
function whySentence(a, b, pa, pb) {
  var name = { latency: "speed", vram: "GPU memory", tokens: "tokens" };
  var d = WHY_PARTS.map(function (p) { return { k: p[0], v: pa[p[0]] - pb[p[0]], key: p[2], fmt: p[3] }; });
  var lead = d.slice().sort(function (x, y) { return y.v - x.v; })[0];
  if (!lead || lead.v <= 0.05) return "";
  var A = esc(nick(a.model)), B = esc(nick(b.model)), pts = function (x) { return fmtNum(Math.abs(x), 1); };
  var vs = { latency: "It takes " + esc(fmtTime(a.mean_latency_s)) + " per flow against " + esc(fmtTime(b.mean_latency_s)) + " for " + B,
             vram: "It needs " + esc(fmtMB(a.mean_peak_vram_mb)) + " of working GPU memory against " + esc(fmtMB(b.mean_peak_vram_mb)) + " for " + B,
             tokens: "It uses " + esc(fmtNum(a.mean_tokens_per_flow)) + " tokens per flow against " + esc(fmtNum(b.mean_tokens_per_flow)) + " for " + B };
  var better = { latency: "faster", vram: "lighter on GPU memory", tokens: "uses fewer tokens" };
  var out = '<b>' + A + ' ranks first because of ' + name[lead.k] + '.</b> ' + vs[lead.k] + ', which earns it ' + pts(lead.v) + ' more points.';
  var back = d.filter(function (x) { return x.v < -0.05; }), also = d.filter(function (x) { return x !== lead && x.v > 0.05; });
  var parts = back.map(function (x) { return B + " is " + better[x.k] + ", worth " + pts(x.v) + " more points"; })
    .concat(also.map(function (x) { return A + " is also " + better[x.k] + ", worth " + pts(x.v); }));
  if (parts.length) out += " " + parts.join(", and ").replace(/^./, function (c) { return c.toUpperCase(); }) + ".";
  var gap = (a.saw_eff_composite_100 || 0) - (b.saw_eff_composite_100 || 0);
  out += gap < 0.05 ? " Together they end level on the score." : " Together that leaves " + A + " " + fmtNum(gap, 1) + " points ahead.";
  return out;
}
function whyOrder(g) {
  var rk = ranked(g);
  if (gBy(g) !== "saw_eff_composite_100" || rk.length < 2) return "";
  var pts = {}; rk.forEach(function (r) { pts[r.model] = whyPoints(r); });
  var any = rk.filter(function (r) { return pts[r.model]; }), weights = any.length ? pts[any[0].model].weights : null;
  var best = {};
  WHY_PARTS.forEach(function (p) {
    var vals = any.map(function (r) { return pts[r.model][p[0]]; });
    // highlight a clear best only: when every model has the same, nothing stands out
    var hiOf = function (xs, f) { return xs.length && Math.max.apply(null, xs) !== Math.min.apply(null, xs) ? f.apply(null, xs) : null; };
    best[p[0]] = hiOf(vals, Math.max);
    if (!any.length) best[p[0] + "_v"] = hiOf(rk.map(function (r) { return r[p[2]]; }).filter(function (v) { return v != null; }), Math.min);
  });
  var head = weights ? "The SAW score adds up points for three measures. Speed is worth " + fmtNum(weights.latency, 0) + ", GPU memory " + fmtNum(weights.vram, 0) + " and tokens " + fmtNum(weights.tokens, 0) + "."
    : "The SAW score adds up points for speed, GPU memory and tokens. Each is scored against its target.";
  var lead = pts[rk[0].model] && pts[rk[1].model] ? whySentence(rk[0], rk[1], pts[rk[0].model], pts[rk[1].model]) : "";
  if (!lead && pts[rk[0].model] && pts[rk[1].model] && Math.abs((rk[0].saw_eff_composite_100 || 0) - (rk[1].saw_eff_composite_100 || 0)) < 0.05)
    lead = '<b>' + esc(nick(rk[0].model)) + ' and ' + esc(nick(rk[1].model)) + ' tie on the score.</b> They earn the same points on every measure, so the order between them says nothing.';
  var rows = rk.map(function (r) {
    var p = pts[r.model];
    return '<tr><td><b>' + esc(nick(r.model)) + '</b></td>' + WHY_PARTS.map(function (q) {
      var v = r[q[2]], hi = p ? p[q[0]] === best[q[0]] : v != null && v === best[q[0] + "_v"];
      return '<td class="' + (hi ? "hi" : "") + '">' + (p ? '<span class="pts">' + esc(fmtNum(p[q[0]], 1)) + '</span>' : "") + '<span class="val">' + (v == null ? "not measured" : esc(q[3](v))) + '</span></td>';
    }).join("") +
      (any.length ? '<td class="wp">' + (p ? '<span class="stack" aria-hidden="true">' + WHY_PARTS.map(function (q, i) { return '<i class="s' + i + '" style="width:' + Math.max(0, p[q[0]]) + '%"></i>'; }).join("") + '</span>' : '<span class="small muted">older sessions</span>') + '</td>' : "") +
      '<td class="sc">' + esc(fmtNum(r.saw_eff_composite_100, 1)) + '</td></tr>';
  }).join("");
  return '<div class="why-card card" id="lb-why"><div class="why-h"><h3>Why this order</h3><span>' + esc(head) + '</span></div>' +
    (lead ? '<p class="why-lead">' + lead + '</p>' : "") +
    '<div class="table-wrap"><table class="why" id="lb-why-table"><thead><tr><th>Model</th>' + WHY_PARTS.map(function (q) {
      return '<th>' + esc(q[1]) + (weights ? '<small>up to ' + esc(fmtNum(weights[q[0]], 0)) + ' points</small>' : "") + '</th>'; }).join("") +
      (any.length ? '<th class="wp">Where the points come from</th>' : "") + '<th>Score<small>out of 100</small></th></tr></thead><tbody>' + rows + '</tbody></table></div>' +
    (any.length ? '<div class="legend3" aria-hidden="true"><span><i class="s0"></i>Speed</span><span><i class="s1"></i>GPU memory</span><span><i class="s2"></i>Tokens</span></div>' : "") +
    '<p class="why-foot">' + (any.length ? "Highlighted: the most points on that measure. " : "Highlighted: the best measured value. ") +
      (any.length === rk.length ? "" : "The points split is stored with sessions run from now on, so older ones show their measured values only. ") +
      'Cost and energy are not part of the score. Pick them under Rank by to rank on them.</p></div>';
}
function sessionsBehind(sids, model, key, col, extraCols) {
  var hasV = sids.some(function (sid) { return gInfo(sid).metrics; });
  return '<table><thead><tr><th>Session</th>' + (showOwners() ? "<th>Run by</th>" : "") + '<th>Finished</th>' + (hasV ? '<th class="num">' + esc(col[1]) + '</th>' : "") + '<th><span class="sr-only">Open</span></th></tr></thead><tbody>' +
    sids.map(function (sid) {
      var x = gInfo(sid), v = x.metrics && x.metrics[model] ? x.metrics[model][key] : null;
      return '<tr><td>' + esc(x.title || shortId(sid)) + '</td>' + (showOwners() ? '<td>' + whoTag(x.owner) + '</td>' : "") + '<td>' + esc(x.finished_at ? fmtDate(x.finished_at) : "") + '</td>' +
        (hasV ? '<td class="num">' + (v == null ? "" : esc(col[2](v))) + '</td>' : "") + '<td><a href="#/session/' + enc(sid) + '">Open</a></td></tr>';
    }).join("") + '</tbody></table>' + (extraCols || "");
}
function wirePanel(g) {
  var p = $("lb-panel");
  p.querySelectorAll("[data-sort]").forEach(function (b) { b.addEventListener("click", function () { LBF.sort = b.getAttribute("data-sort"); loadLeaderboard(); }); });
  p.querySelectorAll("[data-open]").forEach(function (b) {
    b.addEventListener("click", function () {
      var tr = b.closest("tr"), r = g.rows[+b.getAttribute("data-open")], open = tr.classList.contains("open");
      p.querySelectorAll("tr.exp").forEach(function (x) { x.remove(); });
      p.querySelectorAll("tr.open").forEach(function (x) { x.classList.remove("open"); x.querySelector("[data-open]").setAttribute("aria-expanded", "false"); x.querySelector("[data-open]").textContent = "▾"; });
      if (open) return;
      tr.classList.add("open"); b.setAttribute("aria-expanded", "true"); b.textContent = "▴";
      var row = document.createElement("tr"); row.className = "exp";
      row.innerHTML = '<td colspan="' + tr.children.length + '">' + sessionsBehind(r.sessions || [], r.model, gBy(g), colOf(gBy(g))) + '</td>';
      tr.after(row);
    });
  });
  addExports($("lb-groups"));
}
// ---- Overall: places counted from the same per-setup ranking (by Balanced score) ----
function overallStats(gs) {
  var st = {}, setups = gs.filter(function (g) { return ranked(g).length >= 2; });
  gs.forEach(function (g, gi) {
    var rk = ranked(g);
    (g.rows || []).forEach(function (r) {
      var s = st[r.model] = st[r.model] || { model: r.model, wins: 0, setups: 0, beaten: [], sessions: [], places: {} };
      r.sessions.forEach(function (x) { if (s.sessions.indexOf(x) < 0) s.sessions.push(x); });
      if (rk.length < 2) { s.places[gi] = { ne: true, v: r[gBy(g)], sessions: r.sessions }; return; }
      if (r.rank == null) return;
      s.setups++; if (r.rank === 1) s.wins++;
      s.beaten.push((rk.length - r.rank) / (rk.length - 1));
      s.places[gi] = { place: r.rank, of: rk.length, v: r[gBy(g)], sessions: r.sessions };
    });
  });
  var rows = Object.keys(st).map(function (m) { var s = st[m]; s.rate = s.setups ? s.wins / s.setups : 0; s.rb = s.beaten.length ? s.beaten.reduce(function (a, b) { return a + b; }, 0) / s.beaten.length : 0; return s; })
    .filter(function (s) { return s.setups > 0; })
    .sort(function (a, b) { return (b.wins - a.wins) || (b.rate - a.rate) || (b.rb - a.rb) || (a.model < b.model ? -1 : a.model > b.model ? 1 : 0); });
  rows.forEach(function (s, i) { s.rank = i + 1; });
  return { rows: rows, n_setups: setups.length, single: gs.length - setups.length };
}
function placeStrip(s, gs) {
  return '<span class="strip" aria-hidden="true">' + gs.map(function (g, gi) {
    var p = s.places[gi], nm = gName(g) + ", " + (g.gpu || "");
    if (!p) return '<i class="nr" title="' + esc(nm) + ': not run"></i>';
    if (p.ne) return '<i class="ne" title="' + esc(nm) + ': not enough to rank">n</i>';
    return '<i class="' + (p.place === 1 ? "p1" : "") + '" title="' + esc(nm) + ': ' + ordinal(p.place) + ' of ' + p.of + '">' + p.place + '</i>';
  }).join("") + '</span>';
}
function ordinal(n) { return n + (n % 10 === 1 && n % 100 !== 11 ? "st" : n % 10 === 2 && n % 100 !== 12 ? "nd" : n % 10 === 3 && n % 100 !== 13 ? "rd" : "th"); }
function renderOverall() {
  // places are counted on standard setups only (4-bit, 4 agents), so runs of one upload at other
  // sizes or numbers of agents never count as extra wins
  var size = LBF.size, agents = LBF.agents; LBF.size = "4bit"; LBF.agents = "4";
  var host = $("lb-overall"), gs = lbGroups().filter(function (g) { return !g.pooled; }); LBF.size = size; LBF.agents = agents;
  if (!gs.length) { lbEmpty(host); return; }
  var o = overallStats(gs), rows = o.rows;
  if (!rows.length) {
    var run = gRun(gs[0]);
    host.innerHTML = '<div class="card empty" id="lb-overall-empty"><div class="ne-box" style="text-align:left;margin:0"><h3>Not enough to rank yet</h3><p style="margin:0">' +
      (CP && !seesAll() ? "None of your setups" : "No setup") + ' has two or more models yet. A model is only ranked against others on the same flows, GPU and settings.</p>' +
      '<div class="actions" style="margin-top:12px"><a class="btn primary" href="' + (run ? "#/new/models?set=" + enc(run) : "#/new") + '">Run another model on ' + esc(gName(gs[0])) + '</a></div></div></div>';
    return;
  }
  var sel = rows.filter(function (s) { return s.model === LBF.model; })[0] || rows[0];
  LBF.model = sel.model;
  var top = rows.slice(0, 3), order = top.length === 3 ? [top[1], top[0], top[2]] : top.length === 2 ? [top[1], top[0]] : [top[0]];
  var pct = function (x) { return Math.round(x * 100) + "%"; };
  host.innerHTML = '<div class="ov-band" id="lb-podium"><div class="ov-band-h"><h2>Who wins most often</h2><p>A win is 1st place on a setup with 2 or more models. Ranked by Balanced score, or by efficiency where there are no labels.' + infoI("Counted over " + o.n_setups + " setup" + (o.n_setups === 1 ? "" : "s") + " with 2 or more models" + (o.single ? ", " + o.single + " with one model left out" : "") + ". Rivals beaten is the share of the other models it placed above, averaged over its setups.") + '</p></div>' +
    '<div class="pod3 n' + order.length + '">' + order.map(function (s) {
      var w = s === top[0];
      return '<div class="pcol' + (w ? " w" : "") + (s.rank === 3 ? " p3" : "") + '"><button type="button" class="pcard" data-model="' + esc(s.model) + '" aria-label="' + esc(nick(s.model) + ", " + ordinal(s.rank) + ", " + s.wins + " wins of " + s.setups + " setups") + '">' +
        '<span class="nm">' + mdot(s.model) + esc(nick(s.model)) + extraTag(s.model) + (w ? '<span class="crown">Top</span>' : "") + '</span>' +
        '<span class="big" style="display:block">' + s.wins + ' <small>' + (s.wins === 1 ? "win" : "wins") + ' of ' + s.setups + ' setup' + (s.setups === 1 ? "" : "s") + '</small></span>' +
        '<span class="psub" style="display:block">Beat ' + pct(s.rb) + ' of the models it met</span>' +
        '<span class="row2">' + placeStrip(s, gs) + (showOwners() ? avatars(gPeople(s.sessions)) : "") + '</span></button>' +
        '<div class="ped rise" aria-hidden="true">' + s.rank + '</div></div>';
    }).join("") + '</div><div class="pbase"></div></div>' +
    '<div class="md2"><div class="slist" id="lb-models"><div class="slist-h"><span>All models</span><span>Wins</span></div>' +
    rows.map(function (s) {
      return '<button type="button" class="sitem mrow" data-model="' + esc(s.model) + '" aria-current="' + String(s === sel) + '"><span class="rn">' + s.rank + '</span>' +
        '<span><span class="t" style="display:block">' + mdot(s.model) + esc(nick(s.model)) + extraTag(s.model) + '</span><span class="m" style="display:block">' + placeStrip(s, gs) + '</span></span>' +
        '<span class="w">' + s.wins + '/' + s.setups + '<small>beat ' + pct(s.rb) + '</small></span></button>';
    }).join("") +
    '<div class="legend2" aria-hidden="true"><span><span class="strip"><i class="p1">1</i></span> won</span><span><span class="strip"><i>2</i></span> place</span><span><span class="strip"><i class="nr"></i></span> not run</span><span><span class="strip"><i class="ne">n</i></span> not enough</span></div>' +
    '<p class="small muted lb-hidden" id="lb-overall-std">Places are counted on standard setups only (4-bit, 4 agents), so one upload never counts more than once.</p>' + lbNotRanked() +
    '</div><div class="lpanel card" id="lb-mpanel">' + modelPanel(sel, gs) + '</div></div>';
  host.querySelectorAll("[data-model]").forEach(function (b) {
    if (b.tagName !== "BUTTON") return;
    b.addEventListener("click", function () {
      LBF.model = b.getAttribute("data-model"); renderOverall(); lbUrl();
      host.querySelectorAll(".ped").forEach(function (x) { x.classList.remove("rise"); });
      $("lb-mpanel").classList.add("swap");
    });
  });
  wireModelPanel(sel, gs);
  addExports(host);
}
function modelPanel(s, gs) {
  var col = colOf(LB.data.sort_metric), pct = function (x) { return Math.round(x * 100) + "%"; };
  return '<h2>' + esc(nick(s.model)) + extraTag(s.model) + '</h2><p class="sub">Ranked on ' + s.setups + ' setup' + (s.setups === 1 ? "" : "s") +
      (showOwners() ? " from sessions by " + esc(gPeople(s.sessions).map(meName).join(", ")) : "") + '. Open a setup for the sessions behind it.</p>' +
    '<div class="kpis"><div class="kpi"><b>' + s.wins + '</b><span>' + (s.wins === 1 ? "win" : "wins") + ', 1st place on a setup</span></div><div class="kpi"><b>' + pct(s.rate) + '</b><span>win rate</span></div>' +
      '<div class="kpi"><b>' + pct(s.rb) + '</b><span>of the models it met, beaten</span></div></div>' +
    '<div class="table-wrap"><table class="lb-table rk" id="lb-overall-table"><thead><tr><th>Setup</th><th>Place</th><th><span class="sr-only">Bar</span></th><th class="num">' + esc(col[1]) + '</th><th>' + (showOwners() ? "Run by" : "Runs") + '</th><th><span class="sr-only">Sessions</span></th></tr></thead><tbody>' +
    gs.map(function (g, gi) {
      var p = s.places[gi]; if (!p) return "";
      var best = ranked(g)[0], w = p.v == null || !best || !best[gBy(g)] ? 0 : Math.max(3, Math.min(100, 100 * p.v / best[gBy(g)]));
      return '<tr data-gi="' + gi + '"' + (!p.ne && p.place === 1 ? ' class="first"' : "") + '><td><b>' + esc(gName(g)) + '</b><br><span class="small muted">' + esc((g.gpu || "") + ", " + (g.input_type || "") + ", " + fmtNum(g.n_flows_per_session) + " flows") + '</span></td>' +
        '<td><span class="place' + (p.ne ? " ne" : p.place === 1 ? " p1" : "") + '">' + (p.ne ? "not enough" : ordinal(p.place) + " of " + p.of) + '</span></td>' +
        '<td class="bar-c" aria-hidden="true"><div class="rbar"><b style="width:' + (p.ne ? 60 : w) + '%;--mc:' + modelVar(s.model) + '"></b></div></td><td class="v">' + (p.v == null ? "" : esc(col[2](p.v)) + (gBy(g) !== LB.data.sort_metric ? '<br><span class="small muted">efficiency</span>' : "")) + '</td>' +
        '<td>' + (showOwners() ? avatars(gPeople(p.sessions)) + " " : "") + '<span class="small muted">' + p.sessions.length + ' run' + (p.sessions.length === 1 ? "" : "s") + '</span></td>' +
        '<td style="width:36px"><button type="button" class="xbtn" data-open="' + gi + '" aria-expanded="false" aria-label="Sessions behind this place">▾</button></td></tr>';
    }).join("") + '</tbody></table></div>';
}
function wireModelPanel(s, gs) {
  var p = $("lb-mpanel");
  p.querySelectorAll("[data-open]").forEach(function (b) {
    b.addEventListener("click", function () {
      var tr = b.closest("tr"), gi = +b.getAttribute("data-open"), pl = s.places[gi], g = gs[gi], key = gBy(g), col = colOf(key), open = tr.classList.contains("open");
      p.querySelectorAll("tr.exp").forEach(function (x) { x.remove(); });
      p.querySelectorAll("tr.open").forEach(function (x) { x.classList.remove("open"); x.querySelector("[data-open]").textContent = "▾"; x.querySelector("[data-open]").setAttribute("aria-expanded", "false"); });
      if (open) return;
      tr.classList.add("open"); b.textContent = "▴"; b.setAttribute("aria-expanded", "true");
      var best = ranked(g)[0], note = "";
      if (!pl.ne && pl.place > 1 && best && best[key] != null && pl.v != null)
        note = '<p class="small" style="margin:6px 8px 0">' + esc(fmtNum(Math.abs(best[key] - pl.v), 1)) + ' points behind ' + esc(nick(best.model)) + ' here.</p>';
      var row = document.createElement("tr"); row.className = "exp";
      row.innerHTML = '<td colspan="6">' + sessionsBehind(pl.sessions || [], s.model, key, col, note) + '</td>';
      tr.after(row);
    });
  });
}
document.querySelectorAll("#lb-tabs [data-lbtab]").forEach(function (b) {
  b.addEventListener("click", function () { lbTab(b.getAttribute("data-lbtab")); });
  b.addEventListener("keydown", function (ev) {
    if (ev.key !== "ArrowLeft" && ev.key !== "ArrowRight") return;
    var t = LB_TABS[(LB_TABS.indexOf(LB.tab) + (ev.key === "ArrowRight" ? 1 : LB_TABS.length - 1)) % LB_TABS.length]; lbTab(t); $("lbtab-" + t).focus();
  });
});
// ---------- QUEUE (Sessions › Queue) ----------
// The runs on the GPU now and the ones waiting, first come first served. Read from the stored sessions
// (works while the GPU is offline), with the GPU's own live list and progress when it is online.
function queueRows(sessions, gpu) {
  var rows = [], seen = {};
  if (gpu) [["Running", gpu.running], ["Queued", gpu.queued]].forEach(function (k) {
    (k[1] || []).filter(function (j) { return j.kind !== "prepare"; }).forEach(function (j) {
      seen[j.job_id] = true;
      rows.push({ id: j.job_id, status: k[0], models: j.models || [], owner: j.owner, at: j.created_at, started: j.started_at,
                  set: (j.prepared || j.run_name || "").split("/").pop(), progress: j.progress || null, scheduled: !!j.schedule_id });
    });
  });
  (sessions || []).filter(function (s) { return (s.status === "Running" || s.status === "Queued") && !seen[s.session_id]; }).forEach(function (s) {
    rows.push({ id: s.session_id, status: s.status, models: s.models || [], owner: s.owner, at: s.created_at,
                set: String(s.run_name || "").split("/").pop().replace(/_\d{8}-\d{6}_[0-9a-f]+$/, ""), n_flows: s.n_flows, variant: s.variant });
  });
  var at = function (r) { return String(r.at || ""); };
  return { running: rows.filter(function (r) { return r.status === "Running"; }),
           waiting: rows.filter(function (r) { return r.status === "Queued"; }).sort(function (a, b) { return gpu ? 0 : at(a) < at(b) ? -1 : at(a) > at(b) ? 1 : 0; }) };
}
function queueBadge(n) {
  var b = $("nav-queue-n"); if (!b) return;
  b.hidden = !n; b.textContent = n ? String(n) : "";
  b.closest("a").setAttribute("title", n ? "Queue: " + n + " running or waiting" : "Queue");
}
// the sidebar count, from the sessions list (cached a few seconds, so cheap on every route)
function refreshQueueBadge() {
  if (!CP || !AUTH.user) { queueBadge(0); return; }
  allSessions().then(function (r) {
    if (!r || !r.ok) return;
    queueBadge((r.data.sessions || []).filter(function (s) { return s.status === "Running" || s.status === "Queued"; }).length);
  });
}
function quSetup(r) {
  var v = r.variant;
  return v && v.precision ? String(v.precision).replace(/bit$/, "-bit") + ", " + v.agents + " agent" + (v.agents === 1 ? "" : "s") : "";
}
function loadQueue() {
  var token = pollToken;
  $("qu-running").innerHTML = skel(2); $("qu-waiting").innerHTML = "";
  var tick = function () {
    if (token !== pollToken) return;                          // left the page
    Promise.all([CP ? allSessions(true) : Promise.resolve(null), CP && !ONLINE ? Promise.resolve(null) : api("/api/gpu")]).then(function (rs) {
      if (token !== pollToken) return;
      var ss = rs[0] && rs[0].ok ? rs[0].data.sessions : null, g = rs[1] && rs[1].ok ? rs[1].data : null;
      if (CP && !ss) { $("qu-running").innerHTML = '<div class="notice error">' + esc(((rs[0] || {}).data || {}).error || "Could not load the sessions.") + '</div>'; return; }
      renderQueue(queueRows(ss, g), !!g);
      setTimeout(tick, g ? 4000 : 10000);
    });
  };
  tick();
}
function renderQueue(q, live) {
  queueBadge(q.running.length + q.waiting.length);
  var who = function (r) { return r.owner ? (AUTH.user && r.owner === AUTH.user.username ? "you" : r.owner) : ""; };
  var what = function (r) {
    return '<b>' + esc(r.models.map(nick).join(" vs ") || shortId(r.id)) + '</b>' + (r.scheduled ? ' <span class="chip">scheduled</span>' : "") +
      '<br><span class="small muted">' + esc([quSetup(r), r.set, r.n_flows ? fmtNum(r.n_flows) + " flows" : ""].filter(Boolean).join(", ")) + '</span>';
  };
  $("qu-running").innerHTML = '<div class="card" id="qu-running-card"><h2>Running now</h2>' + (q.running.length ? q.running.map(function (r) {
    var p = r.progress || {}, pct = p.percent == null ? null : +p.percent;
    return '<div class="gq-job" data-qu="' + esc(r.id) + '"><p style="margin:0 0 6px">' + what(r) + '<br><span class="small muted">' +
      esc([who(r) ? "by " + who(r) : "", r.started ? "started " + fmtDate(r.started) : r.at ? "queued " + fmtDate(r.at) : ""].filter(Boolean).join(", ")) + '</span></p>' +
      (pct != null ? '<div class="bar"><span style="width:' + pct.toFixed(1) + '%"></span></div><p class="small" style="margin:6px 0 0">' + fmtNum(pct, 0) + '%' +
        (p.total ? ", " + fmtNum(p.completed) + " of " + fmtNum(p.total) + " flow answers" : "") + (p.current_model ? ", now " + esc(nick(p.current_model)) : "") + '</p>' : "") +
      '<p style="margin:8px 0 0"><a class="btn small-btn" href="#/session/' + enc(r.id) + '">Watch</a></p></div>';
  }).join("") : '<p class="muted" id="qu-idle" style="margin-bottom:0">' + (live ? "Nothing is running. A new benchmark starts at once." : "Nothing of yours is running.") + '</p>') + '</div>';
  $("qu-waiting").innerHTML = '<div class="card" id="qu-waiting-card"><h2>Waiting (' + q.waiting.length + ')</h2>' + (q.waiting.length ?
    '<ol class="qu-list" id="qu-table">' +
    q.waiting.map(function (r, i) {
      return '<li data-qu="' + esc(r.id) + '"><span class="qu-n" aria-hidden="true">' + (i + 1) + '</span><div class="qu-b">' + what(r) + '<br><span class="small muted">' +
        esc([who(r) ? "by " + who(r) : "", r.at ? "queued " + fmtDate(r.at) : ""].filter(Boolean).join(", ")) + '</span></div><a href="#/session/' + enc(r.id) + '">Open</a></li>';
    }).join("") + '</ol><p class="small muted" style="margin-bottom:0">' +
      (live ? "One run at a time, first in first out. Each one starts by itself when the one before it ends." : "The GPU is offline, so this is the order they were sent in. They start when it is back.") + '</p>'
    : '<p class="muted" id="qu-none" style="margin-bottom:0">Nothing is waiting.</p><p style="margin:12px 0 0"><a class="btn primary" href="#/new">New benchmark</a></p>') + '</div>';
}
