// AgentMeter web app — analyse.js: New Benchmark steps 2-3 (#/new/prep/<job>): the upload waits for the
// GPU machine, is prepared and scored by the IDS there (never while a benchmark runs), then "Your data"
// and Continue to the models. Also "Your uploads" under the upload form.
// One of the app's scripts (web/app.html loads them in order: core, home, wizard, session, analysis,
// analyse, compare, settings, boot); they share the page's global scope.
//
// An upload is a preparation job of the control plane (/api/prep/jobs). The preparation service runs
// on the GPU machine and pulls it when no benchmark is running, so the job may WAIT first. This page
// uploads the file, follows the job (waiting, preparing, done), and then works on its stored scores in
// the browser: the threshold, the alerts, what the IDS caught and missed (labelled CSV), and the LLM
// cost projected from earlier sessions. Continue hands the prepared set to the GPU server.
"use strict";
var AN = { src: "file", job: null, rows: null, pool: null, ident: null, tau: null, page: 0, sessions: null, seen: 0 };
var AN_PAGE = 50;

// the preparation service on the GPU machine is online (it registers with the control plane)
function anCloud() { return !!(CP && BACKEND && BACKEND.cloud_prep); }
var AN_OFF = "The GPU server is off, so new data cannot be prepared right now. Your sessions and the Leaderboard still work. Try again once it is back on.";
// the upload step: a one-line status under the form, and the warning while the GPU server is off
function anServiceNotice() {
  var un = $("an-unavailable"), where = $("svc-prep-where"), on = anCloud(), st = on && BACKEND.prep_service ? BACKEND.prep_service.state : null;
  if ($("svc-upload-btn") && viaService()) $("svc-upload-btn").disabled = !on;
  if ($("cap-submit") && CP) $("cap-submit").disabled = !on;
  if (!CP) { un.hidden = false; un.className = "notice warn"; un.textContent = "Uploads need the control plane on the hosted site."; return; }
  un.hidden = on; un.className = "notice warn"; un.textContent = on ? "" : AN_OFF;
  if (!where) return;
  where.hidden = false;
  where.className = "prep-where" + (on ? "" : " off");
  where.innerHTML = '<i class="dot" aria-hidden="true"></i>' + (on
    ? '<b>Prepared on the GPU server.</b> <span>' + (st === "waiting_for_benchmark" || st === "preparing"
        ? "A benchmark or another upload is running, so your upload waits and prepares as soon as it ends."
        : "If a benchmark is running, your upload waits and prepares as soon as it ends.") + '</span>'
    : '<b>The GPU server is off.</b> <span>Nothing can be prepared or run until it is back on.</span>');
}

// ---------- Your uploads: the caller's uploads not yet benchmarked ----------
var AN_STATE = { uploading: ["Uploading", "prep"], waiting: ["Waiting", "wait"], running: ["Preparing", "prep"], done: ["Ready", "ready"], failed: ["Failed", "bad"] };
function anUploads() {
  var host = $("an-uploads");
  if (!host || !CP) return;
  cpFetch("/api/prep/mine").then(function (r) {
    if (!r.ok) { host.hidden = true; return; }
    var up = (r.data.uploads || []).filter(function (x) { return x.status !== "uploading"; });
    host.hidden = !up.length;
    if (!up.length) { host.innerHTML = ""; return; }
    host.innerHTML = '<h2>Your uploads</h2><p class="muted small" style="margin-top:0">Uploads you have not benchmarked yet. One leaves this list when you start its benchmark, or after ' + fmtNum(r.data.expire_days || 7) + ' days.</p>' +
      '<div class="table-wrap"><table id="an-uploads-table"><thead><tr><th>File</th><th class="num">Flows</th><th>Uploaded</th><th>State</th><th><span class="sr-only">Open</span></th></tr></thead><tbody>' +
      up.map(function (x) {
        var s = AN_STATE[x.status] || [x.status, ""], why = x.status === "waiting" && x.waiting ? anWaitShort(x.waiting) : x.status === "done" ? "choose models next" : "";
        return '<tr data-up="' + esc(x.job_id) + '"><td class="mono small">' + esc(anName(x)) + '</td><td class="num">' + fmtNum(x.max_flows) + '</td><td class="small">' + esc(fmtDate(x.created_at)) +
          '</td><td><span class="up-chip ' + s[1] + '">' + esc(s[0]) + '</span>' + (why ? ' <span class="small muted">' + esc(why) + '</span>' : "") +
          '</td><td><a href="#/new/prep/' + enc(x.job_id) + '">Open</a></td></tr>';
      }).join("") + '</tbody></table></div>';
  });
}
function anWaitShort(w) {
  return w.reason === "gpu_off" ? "until the GPU server is back on" : w.reason === "benchmark" ? "for the running benchmark" :
    w.reason === "queue" ? (w.ahead === 1 ? "1 upload ahead" : fmtNum(w.ahead) + " uploads ahead") : "starting next";
}

// ---------- Captures page (#/captures): your uploaded captures not yet benchmarked, on their own page ----------
function capDelete(id, nm, btn) {
  confirmAction({ title: "Delete this capture?", body: "\u201c" + nm + "\u201d is removed and its uploaded file is deleted. This cannot be undone.", ok: "Delete", cancel: "Keep it", danger: true }).then(function (yes) {
    if (!yes) return;
    if (btn) { btn.disabled = true; btn.textContent = "Deleting…"; }
    if ($("cap-error")) $("cap-error").hidden = true;
    cpFetch("/api/prep/jobs/" + enc(id), { method: "DELETE" }).then(function (r) {
      if (!r.ok) { if (btn) { btn.disabled = false; btn.textContent = "Delete"; } if ($("cap-error")) showError($("cap-error"), r.data); return; }
      loadCaptures();
    }, function () { if (btn) { btn.disabled = false; btn.textContent = "Delete"; } if ($("cap-error")) showError($("cap-error"), { error: "Could not reach the server. Please try again." }); });
  });
}
function loadCaptures() {
  var host = $("cap-list");
  if (!host) return;
  if (!host._capWired) {
    host.addEventListener("click", function (e) {
      var b = e.target.closest("button[data-del]"); if (!b) return;
      capDelete(b.getAttribute("data-del"), b.getAttribute("data-name") || "this capture", b);
    });
    host._capWired = true;
  }
  if (!CP) { host.innerHTML = '<div class="empty"><p class="muted">Captures are stored by the control plane, which this local build is not connected to.</p></div>'; return; }
  host.innerHTML = '<p class="muted">Loading…</p>';
  cpFetch("/api/prep/mine").then(function (r) {
    if (!r.ok) { host.innerHTML = '<div class="notice error" role="alert">Could not load your captures. ' + esc((r.data && r.data.error) || "Please try again.") + '</div>'; return; }
    var up = (r.data.uploads || []).filter(function (x) { return x.status !== "uploading"; }), days = fmtNum(r.data.expire_days || 7);
    if (!up.length) {
      host.innerHTML = '<div class="empty"><p><b>No captures waiting.</b></p><p class="muted small">When you upload a capture in New benchmark, it stays here until you start its benchmark, or for ' + days + ' days. Then choose the models to run.</p><p style="margin-top:16px"><a class="btn primary" href="#/new">New benchmark</a></p></div>';
      return;
    }
    host.innerHTML = '<p class="muted small" style="margin-top:0">Captures you have uploaded but not benchmarked yet. One leaves this list when you start its benchmark, or after ' + days + ' days.</p>' +
      '<div class="table-wrap"><table><thead><tr><th>File</th><th class="num">Flows</th><th>Uploaded</th><th>State</th><th><span class="sr-only">Actions</span></th></tr></thead><tbody>' +
      up.map(function (x) {
        var s = AN_STATE[x.status] || [x.status, ""], why = x.status === "waiting" && x.waiting ? anWaitShort(x.waiting) : x.status === "done" ? "choose models next" : "";
        return '<tr><td class="mono small">' + esc(anName(x)) + '</td><td class="num">' + fmtNum(x.max_flows) + '</td><td class="small">' + esc(fmtDate(x.created_at)) +
          '</td><td><span class="up-chip ' + s[1] + '">' + esc(s[0]) + '</span>' + (why ? ' <span class="small muted">' + esc(why) + '</span>' : "") +
          '</td><td class="cap-acts"><a class="btn" href="#/new/prep/' + enc(x.job_id) + '">Open</a><button type="button" class="btn danger" data-del="' + esc(x.job_id) + '" data-name="' + esc(anName(x)) + '">Delete</button></td></tr>';
      }).join("") + '</tbody></table></div>';
  });
}

// ---------- step 1 -> 2: the wizard's upload goes to the preparation service ----------
// The file is compressed in the browser (gzip) before it is uploaded; preparation opens it. The
// upload limit (one Storage file) applies to the compressed size, so a CSV several times larger fits.
var AN_MAX_PARTS = 20;                 // control plane: MAX_PARTS (prep.ts)
function gzipFile(file) {
  if (!window.CompressionStream || !file.stream) return Promise.resolve(file);
  return new Response(file.stream().pipeThrough(new CompressionStream("gzip"))).blob();
}
function startAnalysis(src) {
  var err = $("svc-upload-error"), btn = $("svc-upload-btn"), busy = $("svc-upload-busy");
  err.hidden = true;
  if (!anCloud()) { showError(err, { error: AN_OFF, code: "cloud_prep_unavailable" }); return; }
  var maxB = ((BACKEND && BACKEND.cloud_prep_max_mb) || 50) * 1024 * 1024;
  var fail = function (d) { btn.disabled = false; busy.hidden = true; showError(err, d); };
  btn.disabled = true; busy.hidden = false;
  busy.textContent = src.file ? "Compressing " + fmtSize(src.file.size) + "…" : "Saving your link…";
  (src.file ? gzipFile(src.file) : Promise.resolve(null)).then(function (blob) {
    var parts = blob ? Math.max(1, Math.ceil(blob.size / maxB)) : 0;
    if (parts > AN_MAX_PARTS) {
      fail({ error: "This file is " + fmtSize(src.file.size) + " (" + fmtSize(blob.size) + " compressed); uploads are limited to " + fmtSize(maxB * AN_MAX_PARTS) +
        " compressed. Use Import from a link under More options for larger files.", code: "too_large" });
      return;
    }
    var body = { max_flows: Math.max(1, Math.min(500, parseInt($("svc-max-flows").value || "50", 10) || 50)),
                 other_attack: false, limits: (CONFIG && CONFIG.limits) || {} };
    if (src.file) { body.filename = src.file.name; body.size = blob.size; body.parts = parts; } else body.url = src.url;
    busy.textContent = "Saving your upload…";
    cpFetch("/api/prep/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function (r) {
      if (!r.ok) { fail(r.data); return; }
      var id = r.data.job_id;
      if (!src.file) { busy.hidden = true; btn.disabled = false; location.hash = "#/new/prep/" + enc(id); return; }
      var urls = r.data.upload_urls || [r.data.upload_url], ctype = blob !== src.file ? "application/gzip" : (src.file.type || "application/octet-stream");
      var t0 = Date.now(), sent = 0, note = blob !== src.file ? " (compressed from " + fmtSize(src.file.size) + ")" : "";
      // the parts go one after another; a part that fails is sent again (3 tries), not the whole file
      var putPart = function (i, tries) {
        var chunk = blob.slice(i * maxB, Math.min(blob.size, (i + 1) * maxB));
        var rate = sent && (Date.now() - t0) > 1000 ? sent / ((Date.now() - t0) / 1000) : 0;
        busy.textContent = "Uploading " + fmtSize(blob.size) + note + (urls.length > 1 ? ", part " + (i + 1) + " of " + urls.length : "") +
          ", " + Math.round(100 * sent / blob.size) + "%" + (rate ? ", about " + fmtDur((blob.size - sent) / rate) + " left" : "") + (tries ? " (trying again)" : "") + "…";
        return fetch(urls[i], { method: "PUT", body: chunk, headers: { "content-type": ctype } }).then(function (u) {
          if (!u.ok) throw new Error("storage answered HTTP " + u.status);
          sent += chunk.size;
        }).catch(function (e) {
          if (tries >= 2) throw e;
          return new Promise(function (res) { setTimeout(res, 2000 * (tries + 1)); }).then(function () { return putPart(i, tries + 1); });
        });
      };
      urls.reduce(function (chain, _u, i) { return chain.then(function () { return putPart(i, 0); }); }, Promise.resolve()).then(function () {
        busy.textContent = "Uploaded.";
        return cpFetch("/api/prep/jobs/" + enc(id) + "/start", { method: "POST" });
      }).then(function (st) {
        if (!st.ok) { fail(st.data); return; }
        btn.disabled = false; busy.hidden = true;
        location.hash = "#/new/prep/" + enc(id);
      }, function (e) { fail({ error: "The upload failed (" + e.message + "). Try again.", code: "upload_failed" }); });
    });
  }, function (e) { fail({ error: "Could not compress the file in this browser (" + e.message + ").", code: "compress_failed" }); });
}

// ---------- one analysis ----------
function anFile(id, name) {
  return cpFetch("/api/prep/jobs/" + enc(id) + "/files/" + name, { raw: true }).then(function (r) { return r && r.ok ? r.text() : null; }, function () { return null; });
}
// a small CSV reader (quoted fields allowed): [{column: value}]
function anCsv(text) {
  var rows = [], row = [], f = "", q = false, i, c;
  for (i = 0; i < text.length; i++) {
    c = text[i];
    if (q) { if (c === '"') { if (text[i + 1] === '"') { f += '"'; i++; } else q = false; } else f += c; }
    else if (c === '"') q = true;
    else if (c === ",") { row.push(f); f = ""; }
    else if (c === "\n" || c === "\r") { if (c === "\r" && text[i + 1] === "\n") i++; row.push(f); rows.push(row); row = []; f = ""; }
    else f += c;
  }
  if (f !== "" || row.length) { row.push(f); rows.push(row); }
  var head = rows.shift() || [];
  return rows.filter(function (r) { return r.length > 1 || r[0] !== ""; }).map(function (r) {
    var o = {}; head.forEach(function (h, j) { o[h] = r[j]; }); return o;
  });
}
function anDetail(id) {
  var token = pollToken, box = $("an-detail");
  if (!AN.job || AN.job.job_id !== id) { AN = Object.assign(AN, { job: null, rows: null, pool: null, ident: null, tau: null, page: 0, seen: 0 }); }
  box.innerHTML = '<p><a href="#/new">← Upload another file</a></p>' + skel(5, true);
  (function tick() {
    if (token !== pollToken) return;
    cpFetch("/api/prep/jobs/" + enc(id)).then(function (r) {
      if (token !== pollToken) return;
      if (!r.ok) { box.innerHTML = '<p><a href="#/new">← Upload another file</a></p><div class="notice error">' + esc((r.data || {}).error || "No such analysis.") + '</div>'; return; }
      var j = r.data;
      AN.job = j;
      if (j.status === "waiting" || j.status === "uploading") { wizStep("prep"); anWaiting(j); setTimeout(tick, 3000); return; }
      if (j.status === "cancelled" || j.status === "expired") { wizStep("prep"); anGone(j); return; }
      if (j.status !== "done" && j.status !== "failed") { wizStep("prep"); anProgress(j); setTimeout(tick, 1500); return; }
      if (j.status === "failed") { wizStep("prep"); anProgress(j); return; }
      wizStep("review");
      $("an-detail").removeAttribute("data-wait");
      if (j.files.indexOf("ids_scores.csv") < 0) {
        AN.pool = null; AN.rows = null;
        anFile(id, "manifest.json").then(function (m) {
          if (token !== pollToken) return;
          try { AN.manifest = m ? JSON.parse(m) : null; } catch (e) { AN.manifest = null; }
          // A live-lab set is gated by the hybrid IDS (Random Forest or Suricata) at prep time and
          // keeps its per-detector figures in the gate report, not in ids_scores.csv, so the
          // "no IDS model" message (which checks for that public-path file) does not apply to it.
          var note = j.source === "lab" ? anLabGate(AN.manifest) :
            '<div class="notice warn">No IDS model was stored when this was prepared, so there are no IDS results. An admin can upload one in ' +
            '<a href="#/admin">Admin › IDS model</a>. You can still benchmark every flow of the sample.</div>';
          box.innerHTML = '<p><a href="#/new">← Upload another file</a></p><h2>' + esc(anName(j)) + '</h2>' + anContents() +
            note + anContinue(false);
          $("an-bench-go").addEventListener("click", anBenchmark);
        });
        return;
      }
      if (AN.rows) { anRender(); return; }
      Promise.all([anFile(id, "ids_scores.csv"), anFile(id, "ids_pool.json"), anFile(id, "ids_flows_identity.csv"), anFile(id, "manifest.json")]).then(function (fs) {
        if (token !== pollToken) return;
        if (!fs[0] || !fs[1]) { box.innerHTML = '<div class="notice error">The analysis files could not be read.</div>'; return; }
        AN.rows = anCsv(fs[0]).map(function (x) {
          return { flow_id: x.flow_id, score: +x.score, label: x.label === "" || x.label == null ? null : x.label, selected: /^true$/i.test(x.selected) };
        });
        AN.pool = JSON.parse(fs[1]);
        try { AN.manifest = fs[3] ? JSON.parse(fs[3]) : null; } catch (e) { AN.manifest = null; }
        AN.ident = null;
        if (fs[2]) {                                                    // the owner only
          var any = false; AN.ident = {};
          anCsv(fs[2]).forEach(function (x) { AN.ident[x.flow_id] = x; any = any || !!(x.src_ip || x.dst_ip); });
          if (!any) AN.ident = null;                                    // the file had no addresses (e.g. CIC-IDS2017 ML CSVs)
        }
        AN.tau = anRound(AN.pool.threshold);
        anRender();
        allSessions().then(function (s) { AN.sessions = s.ok ? s.data.sessions || [] : []; if (token === pollToken) anProjection(); });
      });
    });
  })();
}
function anRound(v) { return Math.round(v * 10000) / 10000; }
function anName(j) { return j.filename || (j.url ? j.url.split("/").pop() : String(j.set_name || "").split("/").pop()); }
// waiting for the GPU machine: why, what runs now, its place, and that the page may be closed
function anWaiting(j) {
  var w = j.waiting || { reason: "next", ahead: 0 }, h = w.holder || {};
  var mins = h.started_at ? Math.max(0, Math.round((Date.now() - Date.parse(h.started_at)) / 60000)) : null;
  var line = w.reason === "gpu_off" ? "Waiting for the GPU server to be back on, then preparing." :
    w.reason === "benchmark" ? "Waiting for the running benchmark to finish, then preparing." :
    w.reason === "queue" ? "Waiting for the uploads ahead of it, then preparing." : "Starting the preparation…";
  var now = w.reason === "gpu_off" ? "Nothing. The GPU server is off." :
    w.reason === "benchmark" ? (h.kind === "prepare" ? "Another upload is being prepared" :
      "A benchmark" + (h.models ? " of " + fmtNum(h.models) + " model" + (h.models === 1 ? "" : "s") : "")) + (mins != null ? ", started " + (mins < 1 ? "just now" : fmtNum(mins) + " minute" + (mins === 1 ? "" : "s") + " ago") : "") :
    w.reason === "queue" ? "Another upload is being prepared" : "Nothing. Yours starts now.";
  var place = w.ahead ? fmtNum(w.ahead) + (w.ahead === 1 ? " upload is" : " uploads are") + " ahead of yours." : "Next. Benchmarks queued after the running one wait for your preparation.";
  var size = [j.size_bytes ? fmtSize(j.size_bytes) : (j.url ? "a link" : null), j.max_flows ? fmtNum(j.max_flows) + " flows" : null, "saved to your account"].filter(Boolean).join(" · ");
  var html = '<p><a href="#/new">← Upload another file</a></p>' +
    '<div class="wait-h"><h2>' + esc(anName(j)) + '</h2><span class="up-chip wait">Waiting</span></div>' +
    '<p class="wait-line" id="an-wait-line">' + esc(line) + '</p>' +
    '<p class="wait-sub">Preparing never runs at the same time as a benchmark, so it cannot change anyone\'s readings.</p>' +
    '<div class="bar indet" aria-hidden="true"><span></span></div>' +
    '<ul class="wait-facts" id="an-wait-facts"><li><span>Your upload</span><span>' + esc(size) + '</span></li>' +
    '<li><span>Running now</span><span>' + esc(now) + '</span></li>' +
    '<li><span>Your place</span><span>' + esc(place) + '</span></li>' +
    '<li><span>When it is ready</span><span>You can close this page. It prepares by itself and stays under Your uploads. If Telegram is set up in Settings, a message tells you.</span></li></ul>' +
    '<div class="actions"><button type="button" class="btn" id="an-cancel">Cancel this upload</button></div>' +
    '<div id="an-cancel-error" class="notice error" role="alert" hidden></div>';
  var box = $("an-detail");
  if (box.getAttribute("data-wait") === html) return;               // unchanged: keep focus where it is
  box.setAttribute("data-wait", html);
  box.innerHTML = html;
  $("an-cancel").addEventListener("click", function () {
    confirmAction({ title: "Cancel this upload?", body: "The file is deleted and nothing is prepared.", ok: "Cancel upload", cancel: "Keep it", danger: true }).then(function (yes) {
      if (!yes) return;
      cpFetch("/api/prep/jobs/" + enc(j.job_id) + "/cancel", { method: "POST" }).then(function (r) {
        if (!r.ok) { showError($("an-cancel-error"), r.data); return; }
        location.hash = "#/new";
      });
    });
  });
}
function anGone(j) {
  $("an-detail").removeAttribute("data-wait");
  $("an-detail").innerHTML = '<p><a href="#/new">← Upload another file</a></p><div class="card"><h2>' + esc(anName(j)) + '</h2><p>' +
    (j.status === "cancelled" ? "This upload was cancelled." : "This upload was not benchmarked within 7 days, so it was deleted.") + ' Upload the file again to benchmark it.</p></div>';
}
function anProgress(j) {
  $("an-detail").removeAttribute("data-wait");
  var log = (j.log || []).map(function (ev) {
    return '<li class="tel-line">' + esc(new Date(ev.t).toTimeString().slice(0, 8)) + "  " + esc((PHASES[ev.phase] ? PHASES[ev.phase] + (ev.message ? ": " : "") : "") + (ev.message || "")) + '</li>';
  }).join("");
  $("an-detail").innerHTML = '<p><a href="#/new">← Upload another file</a></p><div class="card"><h2>' + esc(anName(j)) + '</h2>' +
    (j.status === "failed" ? '<div class="notice error" role="alert">' + esc(j.error || "The analysis failed.") + (j.code ? ' <code>' + esc(j.code) + '</code>' : "") + '</div>'
      : '<p class="muted">Preparing the data on the GPU server and scoring every flow with the IDS. No benchmark runs meanwhile.</p><div class="bar indet"><span></span></div>') +
    '<ol class="tel-log mono" aria-label="Analysis progress">' + log + '</ol></div>';
}
function anRender() {
  var j = AN.job, p = AN.pool, m = p.model || {}, h = p.model_metrics_holdout || {};
  var head = '<p><a href="#/new">← Upload another file</a></p><div class="page-head" style="margin-top:0"><div><h2 style="margin:0">' + esc(anName(j)) + '</h2>' +
    '<p class="muted small">IDS <span class="mono">' + esc(m.version || m.name || "—") + '</span>' + (m.demo ? ' <span class="chip warn">Demo IDS</span>' : "") +
    ', threshold ' + fmtNum(p.threshold, 4) + (h.recall != null ? '. On its hold-out flows it has recall ' + fmtPct(h.recall) + ', false-positive rate ' + fmtPct(h.false_positive_rate) : "") +
    (p.training_overlap ? ' <span class="chip warn">' + fmtNum(p.training_overlap) + ' flows were in its training data</span>' : "") + '</p></div></div>';
  var bench = anContinue(true);
  $("an-detail").innerHTML = head + anContents() +
    '<div class="card"><div class="row" style="margin-top:0;gap:16px;flex-wrap:wrap;align-items:center"><label for="an-tau"><b>Threshold</b></label>' +
    '<input type="range" id="an-tau" min="0.001" max="1" step="0.001" value="' + AN.tau + '" style="flex:1 1 240px" aria-describedby="an-tau-hint">' +
    '<input type="number" id="an-tau-n" min="0.001" max="1" step="0.001" value="' + AN.tau + '" style="max-width:110px" aria-label="Threshold value">' +
    '<button type="button" class="btn small-btn" id="an-tau-reset">The model\'s own</button></div>' +
    '<p class="hint" id="an-tau-hint">A flow with an IDS score at or above the threshold is an alert. A lower threshold misses fewer attacks but raises more false alarms.</p>' +
    '<div id="an-figures"></div></div>' +
    '<div class="card"><h2>Projected LLM cost for these alerts</h2><div id="an-proj">' + skel(3) + '</div></div>' +
    bench + '<div class="card"><h2>Alerts</h2><div id="an-alerts"></div></div>';
  var set = function (v) {
    v = anRound(Math.min(1, Math.max(0.001, +v || p.threshold))); AN.tau = v; AN.page = 0;
    $("an-tau").value = v; $("an-tau-n").value = v; anFigures(); anProjection();
  };
  $("an-tau").addEventListener("input", function () { set(this.value); });
  $("an-tau-n").addEventListener("change", function () { set(this.value); });
  $("an-tau-reset").addEventListener("click", function () { set(p.threshold); });
  $("an-bench-go").addEventListener("click", anBenchmark);
  anFigures(); anProjection();
}
// "What is in it": the prepared set's manifest (file, rows, flows kept, labels, class mix)
function anContents() {
  var ps = (AN.manifest || {}).prepared_set || {}, sel = ps.selection || {}, cc = ps.class_counts || {}, src = ps.source || {};
  var mix = cc.available ? cc.selected || {} : {}, keys = Object.keys(mix).sort(function (a, b) { return mix[b] - mix[a]; });
  var tot = keys.reduce(function (a, k) { return a + mix[k]; }, 0);
  return '<div class="card" id="an-contents"><h2>What is in it</h2><div class="grid2"><div><ul class="lk-list small">' +
    '<li>File: <b>' + esc(src.filename || anName(AN.job)) + '</b>' + (src.size_bytes ? " (" + fmtSize(src.size_bytes) + (src.uploaded_bytes ? ", sent as " + fmtSize(src.uploaded_bytes) : "") + ")" : "") + '</li>' +
    '<li>Type: <b>' + esc(String(ps.input_type || "—").toUpperCase()) + '</b></li>' +
    '<li>Flows read: <b>' + fmtNum(sel.pool_size) + '</b>, alerts to triage <b>' + fmtNum(sel.selected) + '</b></li>' +
    '<li>Labels: <b>' + (cc.available ? "yes, so accuracy can be checked" : "no, so efficiency only") + '</b></li>' +
    (ps.content_sha256 ? '<li>Fingerprint: <span class="mono">' + esc(ps.content_sha256.slice(0, 16)) + '…</span></li>' : "") + '</ul></div>' +
    '<div>' + (keys.length ? '<h3 style="margin-top:0">Benchmark sample by class</h3><div class="hbars">' + keys.map(function (k) {
      return '<div class="hbar"><span class="hb-l">' + esc(AN.job && AN.job.source === "lab" ? classWithTechnique(k) : k) + '</span><span class="hb-t"><span class="hb-f" style="width:' + (100 * mix[k] / tot).toFixed(1) + '%"></span></span><span class="hb-v num">' + fmtNum(mix[k]) + '</span></div>';
    }).join("") + '</div>' : '<p class="muted small">No class labels (PCAP or unlabelled CSV).</p>') + '</div></div></div>';
}
// a live-lab set: its flows were gated by the hybrid IDS at prep time and its per-detector figures
// live in the gate report (not ids_scores.csv), so this replaces the public-path "no IDS model" note
function anLabGate(man) {
  var g = (((man || {}).lab || {}).gate) || {};
  var flagged = (typeof g.flagged === "number") ? g.flagged : null;
  return '<div class="notice">The flows were gated by the hybrid IDS (Random Forest or Suricata)' +
    (flagged != null ? ', which flagged ' + fmtNum(flagged) + ' of them' : '') +
    '. The per-detector figures (recall, precision and false-positive rate) show on the session Data tab after you run the benchmark.</div>';
}
// step 3 -> 4: needs the GPU server (the set goes to it; then models and settings)
function anContinue(ids) {
  return '<div class="card" id="an-bench"><h2>Next, choose models and settings</h2><p class="muted small">' +
    (ids ? 'The LLM agents triage the ' + fmtNum((AN.pool || {}).n_selected) + ' alerts picked from the flows the IDS flagged, using these same IDS scores at your threshold.'
         : 'The LLM agents analyse the flows of the benchmark sample.') + '</p>' +
    '<div class="actions"><button type="button" class="btn primary" id="an-bench-go"' + (ONLINE ? "" : " disabled") + '>Continue</button>' +
    (ONLINE ? "" : '<span class="small" id="an-gpu-off">To run a benchmark, the GPU server must be running first.</span>') +
    '</div><div id="an-bench-msg" class="small" role="status"></div></div>';
}
function anFigures() {
  var t = INSIGHTS.trafficAnalysis(AN.rows, AN.tau);
  AN.fig = t;
  var tile = function (k, v, w, id) { return '<div class="tile"' + (id ? ' id="' + id + '"' : "") + '><div class="k">' + k + '</div><div class="v">' + v + '</div>' + (w ? '<div class="w">' + w + '</div>' : "") + '</div>'; };
  var tiles = tile("Flows scored", fmtNum(t.n_flows), AN.pool.n_flows_in > t.n_flows ? "" : "every flow of the upload's pool") +
    tile("Alerts", fmtNum(t.flagged), fmtPct(t.flagged_share) + " of the flows", "an-t-alerts") + tile("Cleared", fmtNum(t.cleared), "no LLM call needed") +
    tile("In the benchmark sample", fmtNum(t.alerts_in_benchmark_sample), "alerts an LLM benchmark would triage");
  if (t.labelled) tiles += tile("Attacks caught (recall)", fmtPct(t.recall), fmtNum(t.missed_attacks) + " missed", "an-t-recall") +
    tile("Alerts that are attacks (precision)", fmtPct(t.precision), fmtNum(t.false_alarms) + " false alarms") +
    tile("False-positive rate", fmtPct(t.false_positive_rate), "benign flows flagged");
  var cls = t.labelled && t.per_class.length ? '<h3>Recall per attack class</h3><div class="table-wrap"><table id="an-classes"><thead><tr><th>Class</th><th class="num">Flows</th><th class="num">Caught</th></tr></thead><tbody>' +
    t.per_class.map(function (c) { return '<tr><td>' + esc(AN.job && AN.job.source === "lab" ? classWithTechnique(c.cls) : c.cls) + '</td><td class="num">' + fmtNum(c.n) + '</td><td class="num">' + fmtPct(c.recall) + '</td></tr>'; }).join("") + '</tbody></table></div>'
    : (t.labelled ? "" : '<p class="small muted">This file has no labels (PCAP or unlabelled CSV). The alerts are shown, but what the IDS missed cannot be known.</p>');
  $("an-figures").innerHTML = '<div class="tiles">' + tiles + '</div>' + cls;
  anAlerts();
}
function anAlerts() {
  var alerts = AN.rows.filter(function (r) { return r.score >= AN.tau; }).sort(function (a, b) { return b.score - a.score; });
  var from = AN.page * AN_PAGE, pageRows = alerts.slice(from, from + AN_PAGE), id = AN.ident, lab = AN.fig.labelled;
  var addr = function (r) {
    var x = id && id[r.flow_id];
    if (!x) return "—";
    return esc((x.src_ip || "?") + (x.src_port ? ":" + x.src_port : "") + " → " + (x.dst_ip || "?") + (x["Destination Port"] ? ":" + x["Destination Port"] : "")) +
      (x.protocol_name ? ' <span class="muted">' + esc(x.protocol_name) + '</span>' : "");
  };
  $("an-alerts").innerHTML = !alerts.length ? '<p class="muted">No flow reaches this threshold.</p>' :
    '<p class="small muted" style="margin-top:0">Highest score first. ' + (id ? "Addresses are shown to you only (you uploaded the file)." : "Source and destination addresses are shown only to the person who uploaded the file, when the file has them.") + '</p>' +
    '<div class="table-wrap"><table id="an-alerts-table"><thead><tr><th>Flow</th><th class="num">IDS score</th>' + (lab ? "<th>Label</th>" : "") +
    (id ? "<th>Source → destination</th>" : "") + '<th>In the benchmark sample</th></tr></thead><tbody>' +
    pageRows.map(function (r) {
      return '<tr><td class="mono small">' + esc(r.flow_id) + '</td><td class="num">' + fmtNum(r.score, 3) + '</td>' +
        (lab ? '<td>' + (r.label === "Benign" ? '<span class="chip warn">Benign (false alarm)</span>' : esc(r.label)) + '</td>' : "") +
        (id ? '<td class="mono small">' + addr(r) + '</td>' : "") + '<td>' + (r.selected ? "yes" : "") + '</td></tr>';
    }).join("") + '</tbody></table></div>' +
    (alerts.length > AN_PAGE ? '<div class="row" style="gap:10px;align-items:center"><button type="button" class="btn small-btn" id="an-prev"' + (AN.page ? "" : " disabled") + '>Previous</button>' +
      '<span class="small">' + fmtNum(from + 1) + "–" + fmtNum(Math.min(from + AN_PAGE, alerts.length)) + " of " + fmtNum(alerts.length) + '</span>' +
      '<button type="button" class="btn small-btn" id="an-next"' + (from + AN_PAGE < alerts.length ? "" : " disabled") + '>Next</button></div>' : "");
  if ($("an-prev")) $("an-prev").onclick = function () { AN.page--; anAlerts(); };
  if ($("an-next")) $("an-next").onclick = function () { AN.page++; anAlerts(); };
}
function anProjection() {
  if (!$("an-proj") || !AN.fig) return;
  if (!AN.sessions) return;
  var alerts = AN.fig.flagged, rows = INSIGHTS.projectCost(AN.sessions, { flows: alerts });
  $("an-proj").innerHTML = !rows.length ? '<p class="muted small" id="an-proj-none">No finished benchmark to project from yet. Once a model has been benchmarked on a GPU, ' +
      'this shows what triaging these ' + fmtNum(alerts) + ' alerts would cost with it.</p>' :
    '<p class="small muted" style="margin-top:0">For the ' + fmtNum(alerts) + ' alerts at this threshold, from each model\'s latest standard run on that GPU (4-bit, 4 agents; time and cost per flow as measured there). It is a projection that assumes the same GPU, the same settings and similar flows.</p>' +
    '<div class="table-wrap"><table id="an-proj-table"><thead><tr><th>Model</th><th>GPU</th><th class="num">GPU time</th><th class="num">Cost</th><th class="num">Energy</th><th>Measured in</th></tr></thead><tbody>' +
    rows.map(function (x) {
      return '<tr><td>' + esc(short(x.model)) + '</td><td class="small">' + esc(x.gpu) + '</td><td class="num">' + anHours(x.gpu_hours) + '</td><td class="num">' +
        (x.cost_usd == null ? "—" : "$" + fmtNum(x.cost_usd, 2)) + '</td><td class="num">' + (x.energy_wh == null ? "—" : fmtNum(x.energy_wh / 1000, 2) + " kWh") +
        '</td><td class="small"><a class="mono" href="#/session/' + enc(x.source_session) + '">' + esc(shortId(x.source_session)) + '</a></td></tr>';
    }).join("") + '</tbody></table></div>' +
    '<p class="small"><a href="#/planner?flows=' + enc(String(alerts)) + '">Plan for a daily volume of alerts like this →</a></p>';
}
function anHours(h) { return h == null ? "—" : h < 1 ? fmtNum(h * 60, 1) + " min" : fmtNum(h, 1) + " h"; }
// the prepared set (with its scores, never the addresses) goes to the GPU server; then model choice
function anBenchmark() {
  var j = AN.job, msg = $("an-bench-msg"), btn = $("an-bench-go");
  btn.disabled = true; msg.textContent = "Sending the prepared flows and their IDS scores to the GPU server…";
  cloudImport(j).then(function (imp) {
    btn.disabled = false;
    if (!imp.ok) { msg.textContent = "The GPU server did not accept it: " + ((imp.data || {}).error || imp.status); return; }
    location.hash = "#/new/models?set=" + enc(imp.data.prepared_set) + (AN.pool ? "&ids=" + enc(String(AN.tau)) : "") + "&from=" + enc(j.job_id);
  });
}
