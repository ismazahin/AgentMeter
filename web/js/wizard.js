// AgentMeter web app — wizard.js: New benchmark: data (upload or link; with a control plane it is prepared on the GPU machine, never alongside a benchmark), models, settings, Run, live telemetry.
// One of the app's scripts (web/app.html loads them in order: core, home, wizard, session, analysis,
// compare, settings, boot); they share the page's global scope, so a function defined in one is used by the others.
"use strict";
// ---------- NEW BENCHMARK (wizard) ----------
var WIZ = { prep: null, set: null, summary: null, src: "file" };
// With a control plane every upload goes to the preparation service (New Benchmark steps 2-3). The
// end-to-end tests may still force the GPU server ("agentmeter.prepWhere" = server), as before.
function viaService() {
  if (!CP) return false;
  try { return localStorage.getItem("agentmeter.prepWhere") !== "server"; } catch (e) { return true; }
}
function wizStep(step) {
  var panel = step === "review" ? "prep" : step;            // steps 2 and 3 share one panel (analyse.js)
  ["data", "prep", "models", "run"].forEach(function (s) { $("wiz-step-" + s).hidden = s !== panel; });
  // With a control plane step 1 is your capture (staged attacks you ran); without one, a file upload.
  var cap = !!CP && !!$("wiz-capture");
  if ($("wiz-capture")) $("wiz-capture").hidden = !cap;
  $("svc-upload-form").hidden = cap;
  if (cap) { $("src-tabs").hidden = true; if (panel === "data" && $("wiz-offline")) $("wiz-offline").hidden = true; }
  if ($("wiz-step1-label")) $("wiz-step1-label").textContent = cap ? "Your capture" : "Upload";
  var order = ["data", "prep", "review", "models", "run"], idx = order.indexOf(step), n = 0;
  document.querySelectorAll("#wiz-steps li").forEach(function (li, i) {
    // steps 2-3 (the preparation service) exist with a control plane only; the others are renumbered
    li.hidden = !CP && (li.getAttribute("data-step") === "prep" || li.getAttribute("data-step") === "review");
    if (!li.hidden) li.querySelector("b").textContent = String(++n);
    li.classList.toggle("done", i < idx);
    if (i === idx) li.setAttribute("aria-current", "step"); else li.removeAttribute("aria-current");
  });
}
function routeWizard(p, q) {
  var off = !ONLINE;
  $("wiz-offline").hidden = !off;
  // with a control plane, uploading and preparing need no GPU (the preparation service does it)
  // (via the preparation service, Continue starts the service itself when it is not running)
  if ($("svc-upload-btn")) $("svc-upload-btn").disabled = viaService() ? !anCloud() : off;
  if ($("svc-import-btn")) $("svc-import-btn").disabled = off;
  if (p[1] === "models") { wizStep("models"); wizModels(q); }
  else if (p[1] === "run" && p[2]) { wizStep("run"); watchRun(p[2]); }
  else if (p[1] === "prep" && p[2] && CP) { wizStep("prep"); anDetail(p[2]); }
  else { wizStep("data"); wizData(q.src || "file", q); }
}
var srcTabs = Array.prototype.slice.call(document.querySelectorAll('#wiz-step-data [role="tab"]'));
function setSrc(name) {
  WIZ.src = name;
  selectTab(srcTabs, $("tab-src-" + name));
  $("src-file").hidden = name !== "file";
  $("src-url").hidden = name !== "url";
  if (name !== "file") srcMore(true);
  $("svc-upload-error").hidden = true;
}
// "Import from a link" sits under More options: most files fit once compressed
function srcMore(open) {
  $("src-tabs").hidden = !open;
  $("src-more").setAttribute("aria-expanded", String(open));
  $("src-more").textContent = open ? "Fewer options" : "More options: import from a link";
}
$("src-more").addEventListener("click", function () {
  var open = $("src-tabs").hidden;
  srcMore(open);
  if (!open) { try { history.replaceState(null, "", "#/new"); } catch (e) { /* URL unchanged */ } setSrc("file"); }
});
// the chosen source lives in the URL (#/new?src=…): a re-render (e.g. the GPU going offline)
// keeps it instead of falling back to "Upload a file"; replaceState fires no hashchange
tablist(document.querySelector("#wiz-step-data .tabs"), function (t) {
  var src = t.id.replace("tab-src-", "");
  try { history.replaceState(null, "", "#/new" + (src === "file" ? "" : "?src=" + src)); } catch (e) { /* URL unchanged */ }
  setSrc(src);
});
function wizData(src) {
  if (CP && $("wiz-capture")) { captureData(); return; }   // with a control plane, a capture you made is the data
  setSrc(src === "url" ? "url" : "file");
  if (viaService()) { anServiceNotice(); anUploads(); } else { $("an-unavailable").hidden = true; $("svc-prep-where").hidden = true; $("an-uploads").hidden = true; }
}

// ---------- YOUR CAPTURE (New Benchmark step 1, control plane) ----------
// The user ran staged attacks by hand against a monitored victim (docs/LAB_MANUAL.md) and uploads
// capture.pcap + manifest.json (the ground truth, from their attack log) and optionally eve.json.
// Everything is read in the browser first: the capture's time span, the manifest's windows with
// their ATT&CK technique and the checks, the alert count. The checks warn and do not block, except a
// manifest that cannot be read or has no usable window. The files go to the lab-prepare path
// (source_kind 'lab'): labelled from the manifest on the GPU, then "Your data" and the models.
var CAP_CLASSES = ["Benign", "Port Scan", "Brute Force", "HTTP Flood", "Slow DoS", "Web Attack"];
var CAP_LEAD_S = 1, CAP_GRACE_S = 5;                    // agentmeter/ingest/lab.py WINDOW_LEAD_S / WINDOW_GRACE_S
var CAP_FIELDS = [["capture.pcap", "cap-pcap", "pcap"], ["manifest.json", "cap-manifest", "manifest"], ["eve.json", "cap-eve", "eve"], ["nginx_access.json", "cap-nginx", "nginx"]];
var CAP_CTYPE = { "capture.pcap": "application/octet-stream", "manifest.json": "application/json", "eve.json": "application/x-ndjson", "nginx_access.json": "application/x-ndjson" };
var CAP = { span: null, spanErr: null, manifest: null, manifestErr: null, read: 0 };

function capFiles() {
  var out = [];
  CAP_FIELDS.forEach(function (f) { var el = $(f[1]), file = el && el.files[0]; if (file) out.push({ name: f[0], file: file }); });
  return out;
}
function capSlot(key, state, text) {
  var slot = $("cap-slot-" + key);
  slot.classList.toggle("chosen", state === "ok");
  slot.classList.toggle("bad", state === "bad");
  $("cap-meta-" + key).textContent = text || "";
  $("cap-pick-" + key).textContent = state ? "Change" : "Choose";
}
function capClock(ms, withDate) {
  var d = new Date(ms), o = { hour: "2-digit", minute: "2-digit" };
  if (withDate) { o.day = "numeric"; o.month = "short"; }
  return d.toLocaleString(undefined, o);
}
function capIso(ms) { return new Date(ms).toISOString().replace(/\.\d{3}Z$/, "Z"); }

// ---- the capture's first and last packet time, read in chunks (pcap: both byte orders, micro and
// nano seconds; pcapng: SHB byte order, the interface's if_tsresol), as make_manifest.py does
var CAP_CHUNK = 8 * 1024 * 1024;
function capRead(file, off, n) { return file.slice(off, off + n).arrayBuffer().then(function (b) { return new DataView(b); }); }
function capSpan(file) {
  return capRead(file, 0, 24).then(function (h) {
    if (h.byteLength < 4) throw new Error("This file is too short to be a capture.");
    var m = h.getUint32(0, false);
    if (m === 0xD4C3B2A1 || m === 0xA1B2C3D4 || m === 0x4D3CB2A1 || m === 0xA1B23C4D)
      return capWalkPcap(file, m === 0xD4C3B2A1 || m === 0x4D3CB2A1, (m === 0x4D3CB2A1 || m === 0xA1B23C4D) ? 1e-9 : 1e-6);
    if (m === 0x0A0D0D0A) return capWalkPcapng(file);
    throw new Error("This is not a pcap or pcapng file.");
  });
}
function capWalk(file, start, step) {
  // step(view, pos, absOffset) -> bytes consumed, or -1 when it needs more bytes than the chunk holds
  var st = { first: null, last: null, packets: 0 };
  function chunk(off) {
    if (off >= file.size) return Promise.resolve(st);
    return capRead(file, off, CAP_CHUNK).then(function (v) {
      var pos = 0;
      while (off + pos < file.size) {
        var used = step(v, pos, st);
        if (used === -1) break;
        if (used <= 0) return st;                         // a broken block: stop with what was read
        pos += used;
      }
      if (off + pos >= file.size || pos === 0) return st;
      return chunk(off + pos);
    });
  }
  return chunk(start);
}
function capStamp(st, t) { if (st.first === null) st.first = t; st.last = t; st.packets++; }
function capWalkPcap(file, le, unit) {
  return capWalk(file, 24, function (v, pos, st) {
    if (pos + 16 > v.byteLength) return -1;
    var sec = v.getUint32(pos, le), frac = v.getUint32(pos + 4, le), incl = v.getUint32(pos + 8, le);
    capStamp(st, (sec + frac * unit) * 1000);
    return 16 + incl;
  });
}
function capWalkPcapng(file) {
  var le = true, resol = [];
  return capWalk(file, 0, function (v, pos, st) {
    if (pos + 12 > v.byteLength) return -1;
    if (v.getUint32(pos, true) === 0x0A0D0D0A) {          // a section header: its byte-order magic decides
      le = v.getUint32(pos + 8, true) === 0x1A2B3C4D;
      resol = [];
      return v.getUint32(pos + 4, le);
    }
    var type = v.getUint32(pos, le), total = v.getUint32(pos + 4, le);
    if (total < 12) return 0;
    if (type === 1) {                                     // interface description: its time resolution
      if (pos + total > v.byteLength) return -1;
      var u = 1e-6, i = pos + 16, end = pos + total - 4;
      while (i + 4 <= end) {
        var code = v.getUint16(i, le), len = v.getUint16(i + 2, le);
        if (code === 0) break;
        if (code === 9 && len >= 1) { var r = v.getUint8(i + 4); u = (r & 0x80) ? Math.pow(2, -(r & 0x7F)) : Math.pow(10, -r); break; }
        i += 4 + len + ((4 - len % 4) % 4);
      }
      resol.push(u);
    } else if (type === 6 || type === 2) {                // enhanced (or obsolete) packet block
      if (pos + 20 > v.byteLength) return -1;
      var iface = type === 6 ? v.getUint32(pos + 8, le) : v.getUint16(pos + 8, le);
      var hi = v.getUint32(pos + 12, le), lo = v.getUint32(pos + 16, le);
      capStamp(st, (hi * 4294967296 + lo) * (resol[iface] || 1e-6) * 1000);
    }
    return total;
  });
}

// ---- the manifest's windows, as agentmeter/ingest/lab.py windows_from_manifest reads them
function capParseManifest(text) {
  var m;
  try { m = JSON.parse(text); } catch (e) { throw new Error("This is not valid JSON, so it cannot be read as a manifest."); }
  if (!m || typeof m !== "object" || Array.isArray(m)) throw new Error("This is not a manifest (a JSON object).");
  if (!Array.isArray(m.windows) || !m.windows.length) throw new Error("This manifest has no windows.");
  var wins = [], skipped = 0;
  m.windows.forEach(function (w) {
    var s = w && Date.parse(w.start), e = w && Date.parse(w.end);
    if (!w || CAP_CLASSES.indexOf(w["class"]) < 0 || !w.src || !Array.isArray(w.dst) || !w.dst.length || !isFinite(s) || !isFinite(e)) { skipped++; return; }
    wins.push({ cls: w["class"], src: String(w.src), dst: w.dst.map(String), start: s, end: e });
  });
  if (!wins.length) throw new Error("This manifest has no usable windows. Each needs a class, src, dst (a list), start and end. Make it with make_manifest.py.");
  return { windows: wins, skipped: skipped, purpose: m.purpose || "benchmark", attacker: (m.hosts || {}).attacker || "", runId: String(m.lab_run_id || "") };
}
function capChecks() {
  var m = CAP.manifest, out = [];
  if (!m) return out;
  var attacks = {}, w = m.windows;
  w.forEach(function (x) { if (x.cls !== "Benign") attacks[x.cls] = 1; });
  var na = Object.keys(attacks).length;
  out.push(na ? ["ok", na + " attack class" + (na === 1 ? "" : "es")] : ["warn", "no attack windows, so accuracy covers Benign only"]);
  if (!w.some(function (x) { return x.cls === "Benign"; })) out.push(["warn", "no Benign window, so false alarms cannot be measured"]);
  if (m.skipped) out.push(["warn", m.skipped + " window" + (m.skipped === 1 ? " was" : "s were") + " skipped (not readable)"]);
  var overlaps = 0;
  for (var i = 0; i < w.length; i++) for (var j = i + 1; j < w.length; j++) {
    var a = w[i], b = w[j];
    if (a.cls !== b.cls && a.src === b.src && a.dst.some(function (d) { return b.dst.indexOf(d) >= 0; }) && a.start < b.end && b.start < a.end) overlaps++;
  }
  out.push(overlaps ? ["warn", overlaps + " pair" + (overlaps === 1 ? "" : "s") + " of windows overlap, so those flows are dropped as ambiguous"] : ["ok", "no windows overlap"]);
  if (CAP.span) {
    var outside = w.filter(function (x) { return x.start < CAP.span.first - CAP_LEAD_S * 1000 || x.end > CAP.span.last + CAP_GRACE_S * 1000; }).length;
    out.push(outside ? ["warn", outside + " window" + (outside === 1 ? " is" : "s are") + " not fully inside the capture. Check the clocks and the time zone"] : ["ok", "every window is inside the capture"]);
  } else if (!CAP.spanErr) out.push(["wait", $("cap-pcap").files[0] ? "reading the capture's times…" : "choose the capture to check the times"]);
  if (m.purpose === "training") out.push(["warn", "marked for training the IDS, not for a benchmark"]);
  return out;
}
function capRenderPreview() {
  var box = $("cap-preview"), m = CAP.manifest;
  box.hidden = !m;
  if (!m) return;
  var days = {};
  m.windows.forEach(function (x) { days[new Date(x.start).toDateString()] = 1; days[new Date(x.end).toDateString()] = 1; });
  var multi = Object.keys(days).length > 1;
  $("cap-checks").innerHTML = capChecks().map(function (c) {
    return '<li class="' + (c[0] === "ok" ? "" : c[0]) + '">' + (c[0] === "ok" ? "✓ " : c[0] === "warn" ? "! " : "") + esc(c[1]) + '</li>';
  }).join("");
  $("cap-windows").querySelector("tbody").innerHTML = m.windows.map(function (x) {
    var t = ATTACK_TECHNIQUE[x.cls];
    return '<tr><td>' + esc(x.cls) + '</td><td>' + (t ? '<span class="att">' + esc(t[0]) + '</span> ' + esc(t[1]) : '<span class="muted">none</span>') +
      '</td><td class="mono small">' + esc(x.src) + '</td><td class="mono small">' + esc(x.dst.join(", ")) +
      '</td><td title="' + esc(capIso(x.start)) + '">' + esc(capClock(x.start, multi)) + '</td><td title="' + esc(capIso(x.end)) + '">' + esc(capClock(x.end, multi)) + '</td></tr>';
  }).join("");
}
function capOnPcap() {
  var file = $("cap-pcap").files[0], token = ++CAP.read;
  CAP.span = null; CAP.spanErr = null;
  if (!file) { capSlot("pcap", "", ""); capRenderPreview(); return; }
  capSlot("pcap", "ok", "✓ " + file.name + ", " + fmtSize(file.size) + ", reading the times…");
  capRenderPreview();
  capSpan(file).then(function (s) {
    if (token !== CAP.read) return;
    if (!s.packets) throw new Error("This capture holds no packets.");
    CAP.span = s;
    var multi = new Date(s.first).toDateString() !== new Date(s.last).toDateString();
    capSlot("pcap", "ok", "✓ " + file.name + ", " + fmtSize(file.size) + ", recorded " + capClock(s.first, multi) + " to " + capClock(s.last, multi));
    capRenderPreview();
  }).catch(function (e) {
    if (token !== CAP.read) return;
    CAP.spanErr = e.message;
    capSlot("pcap", "bad", file.name + ": " + e.message);
    capRenderPreview();
  });
}
function capOnManifest() {
  var file = $("cap-manifest").files[0];
  CAP.manifest = null; CAP.manifestErr = null;
  if (!file) { capSlot("manifest", "", ""); capRenderPreview(); return; }
  if (file.size > 5 * 1024 * 1024) { CAP.manifestErr = "This file is too large to be a manifest."; capSlot("manifest", "bad", file.name + ": " + CAP.manifestErr); capRenderPreview(); return; }
  file.text().then(function (text) {
    if ($("cap-manifest").files[0] !== file) return;
    try { CAP.manifest = capParseManifest(text); } catch (e) { CAP.manifestErr = e.message; capSlot("manifest", "bad", file.name + ": " + e.message); capRenderPreview(); return; }
    var w = CAP.manifest.windows, na = w.filter(function (x) { return x.cls !== "Benign"; }).length, nb = w.length - na;
    capSlot("manifest", "ok", "✓ " + file.name + ", " + w.length + " window" + (w.length === 1 ? "" : "s") + ", " +
      na + " attack" + (na === 1 ? "" : "s") + (nb ? " plus benign traffic" : ", no benign traffic"));
    capRenderPreview();
  });
}
// eve.json alerts, counted in chunks (a line per event; only "alert" events matter)
function capOnEve() {
  var file = $("cap-eve").files[0];
  if (!file) { capSlot("eve", "", ""); return; }
  capSlot("eve", "ok", "✓ " + file.name + ", " + fmtSize(file.size) + ", counting the alerts…");
  var n = 0, tail = "", rx = /"event_type"\s*:\s*"alert"/g, dec = new TextDecoder();
  var step = function (off) {
    if ($("cap-eve").files[0] !== file) return;
    if (off >= file.size) {
      if (!n) capSlot("eve", "ok", "✓ " + file.name + ", no alerts in this capture (adds no IDS baseline)");
      else capSlot("eve", "ok", "✓ " + file.name + ", " + fmtNum(n) + " alert" + (n === 1 ? "" : "s"));
      return;
    }
    file.slice(off, off + CAP_CHUNK).arrayBuffer().then(function (b) {
      var s = tail + dec.decode(b, { stream: off + CAP_CHUNK < file.size }), cut = s.lastIndexOf("\n");
      var body = cut >= 0 ? s.slice(0, cut) : s;
      tail = cut >= 0 ? s.slice(cut + 1) : "";
      if (off + CAP_CHUNK >= file.size) { body = s; tail = ""; }
      n += (body.match(rx) || []).length;
      step(off + CAP_CHUNK);
    });
  };
  step(0);
}
// nginx_access.json: the web server's access log. Optional, passed through to the agents' prompt as
// the web request details. We only show it was chosen and how big it is, nothing is parsed here.
function capOnNginx() {
  var file = $("cap-nginx").files[0];
  if (!file) { capSlot("nginx", "", ""); return; }
  capSlot("nginx", "ok", "✓ " + file.name + ", " + fmtSize(file.size));
}
$("cap-pcap").addEventListener("change", function () { $("cap-error").hidden = true; capOnPcap(); });
$("cap-manifest").addEventListener("change", function () { $("cap-error").hidden = true; capOnManifest(); });
$("cap-eve").addEventListener("change", function () { $("cap-error").hidden = true; capOnEve(); });
$("cap-nginx").addEventListener("change", function () { $("cap-error").hidden = true; capOnNginx(); });

function captureData() {
  $("cap-error").hidden = true;
  anServiceNotice();
  anUploads();
}
$("cap-form").addEventListener("submit", function (ev) {
  ev.preventDefault();
  var err = $("cap-error"), busy = $("cap-busy"), btn = $("cap-submit");
  err.hidden = true;
  if (!anCloud()) { showError(err, { error: AN_OFF, code: "cloud_prep_unavailable" }); return; }
  if (!$("cap-pcap").files[0] || !$("cap-manifest").files[0]) {
    showError(err, { error: "Choose both the capture (capture.pcap) and the ground truth (manifest.json). eve.json is optional." });
    return;
  }
  if (CAP.spanErr) { showError(err, { error: "The capture cannot be read: " + CAP.spanErr }); return; }
  if (!CAP.manifest) { showError(err, { error: CAP.manifestErr ? "The manifest cannot be used: " + CAP.manifestErr : "The manifest is still being read. Try again in a moment." }); return; }
  var files = capFiles();
  var maxB = ((BACKEND && BACKEND.cloud_prep_max_mb) || 50) * 1024 * 1024, maxParts = (typeof AN_MAX_PARTS === "number" ? AN_MAX_PARTS : 20);
  var fail = function (d) { btn.disabled = false; busy.hidden = true; $("cap-where").hidden = false; showError(err, d); };
  btn.disabled = true; busy.hidden = false; $("cap-where").hidden = true; busy.textContent = "Compressing your files…";
  // The big artifacts (capture.pcap, eve.json) are compressed in the browser and, like an uploaded
  // file, split into parts no larger than one Storage object, so even a large capture fits. The
  // ground truth (manifest.json) is tiny and sent as it is, so the honest labels are untouched.
  var prep = files.map(function (f) {
    var gz = f.name !== "manifest.json";
    return (gz ? gzipFile(f.file) : Promise.resolve(f.file)).then(function (blob) {
      return { name: f.name, blob: blob, gz: gz && blob !== f.file, orig: f.file.size, parts: Math.max(1, Math.ceil(blob.size / maxB)) };
    });
  });
  Promise.all(prep).then(function (arts) {
    var over = arts.filter(function (a) { return a.parts > maxParts; })[0];
    if (over) { fail({ error: over.name + " is too large to upload. Files can be up to " + fmtSize(maxB * maxParts) + " after compression.", code: "too_large" }); return; }
    var artifacts = {};
    arts.forEach(function (a) { artifacts[a.name] = { size: a.blob.size, parts: a.parts }; });
    var body = { max_flows: Math.max(1, Math.min(500, parseInt($("cap-max-flows").value || "200", 10) || 200)),
                 artifacts: artifacts, limits: (CONFIG && CONFIG.limits) || {}, name: CAP.manifest.runId || $("cap-pcap").files[0].name };
    busy.textContent = "Saving your upload…";
    cpFetch("/api/prep/capture", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function (r) {
      if (!r.ok) { fail(r.data); return; }
      var id = r.data.job_id, uploads = r.data.uploads || {};
      // each part of each artifact in turn; a failed PUT is retried (3 tries) before giving up
      var putPart = function (a, i, tries) {
        var chunk = a.blob.slice(i * maxB, Math.min(a.blob.size, (i + 1) * maxB));
        var ctype = a.gz ? "application/gzip" : (CAP_CTYPE[a.name] || "application/octet-stream");
        busy.textContent = "Uploading " + a.name + (a.parts > 1 ? ", part " + (i + 1) + " of " + a.parts : "") +
          (a.gz ? " (compressed from " + fmtSize(a.orig) + ")" : "") + (tries ? " (trying again)" : "") + "…";
        return fetch((uploads[a.name] || [])[i], { method: "PUT", body: chunk, headers: { "content-type": ctype } }).then(function (u) {
          if (!u.ok) throw new Error("storage answered HTTP " + u.status);
        }).catch(function (e) {
          if (tries >= 2) throw e;
          return new Promise(function (res) { setTimeout(res, 2000 * (tries + 1)); }).then(function () { return putPart(a, i, tries + 1); });
        });
      };
      // one flat chain over every part of every artifact
      var steps = [];
      arts.forEach(function (a) { if ((uploads[a.name] || []).length) for (var i = 0; i < a.parts; i++) steps.push([a, i]); });
      steps.reduce(function (chain, s) { return chain.then(function () { return putPart(s[0], s[1], 0); }); }, Promise.resolve()).then(function () {
        busy.textContent = "Preparing…";
        return cpFetch("/api/prep/capture/" + enc(id) + "/start", { method: "POST" });
      }).then(function (st) {
        if (!st.ok) { fail(st.data); return; }
        btn.disabled = false; busy.hidden = true; $("cap-where").hidden = false;
        location.hash = "#/new/prep/" + enc(id);
      }, function (e) { fail({ error: "The upload failed (" + e.message + "). Try again.", code: "upload_failed" }); });
    });
  }, function (e) { fail({ error: "Could not compress the files in this browser (" + e.message + ").", code: "compress_failed" }); });
});

$("svc-upload-form").addEventListener("submit", function (ev) {
  ev.preventDefault();
  var err = $("svc-upload-error"), lim = (CONFIG && CONFIG.limits) || null, fd = new FormData();
  err.hidden = true;
  if (WIZ.src === "url") {
    var url = $("svc-url").value.trim();
    if (!/^https:\/\//i.test(url)) { showError(err, { error: "Give a direct https:// link to the .pcap/.pcapng/.csv file." }); return; }
    fd.append("url", url);
  } else {
    var file = $("svc-file").files[0];
    if (!file) { showError(err, { error: "Choose a .csv, .pcap or .pcapng file first, or use Import from a link." }); return; }
    if (lim && file.size > lim.max_upload_bytes) {   // checked here too, so a huge file is never sent
      showError(err, { error: "This file is too large to upload. The limit is " + lim.max_upload_label + " (this file is " +
        fmtSize(file.size) + "). Use Import from a link instead. The server downloads files up to " +
        lim.max_url_download_label + " from a direct https link.", code: "too_large" });
      return;
    }
    fd.append("file", file);
  }
  var src = WIZ.src === "url" ? { url: fd.get("url") } : { file: file };
  if (viaService()) { startAnalysis(src); return; }   // the preparation service: no GPU needed (analyse.js)
  prepareOnServer(fd);
});
function prepareOnServer(fd) {
  var err = $("svc-upload-error");
  fd.append("max_flows", $("svc-max-flows").value || "50");
  $("svc-upload-btn").disabled = true; $("svc-upload-busy").hidden = false;
  $("svc-upload-busy").textContent = WIZ.src === "url" ? "Checking the link…" : "Uploading…";
  api("/api/prepare", { method: "POST", body: fd }).then(function (r) {
    $("svc-upload-btn").disabled = false; $("svc-upload-busy").hidden = true;
    if (!r.ok) { showError(err, r.data); return; }
    location.hash = "#/new/models?prep=" + enc(r.data.job_id);      // models now; data prepares meanwhile
  });
}
// Without a control plane (one GPU server, one user) the GPU server prepares the data as a job in
// its own queue, so it never runs alongside a benchmark.
// ---------- the preparation service's files go to the GPU server (hash-checked there) ----------
// Imported once: a set already on the GPU server is used as it is, so a page reload never creates a
// second copy (each upload starts one benchmark, checked by the control plane on the set's name).
function cloudImport(j) {
  return api("/api/prepared/" + setPath(j.set_name)).then(function (have) {
    if (have.ok) return { ok: true, data: { prepared_set: j.set_name } };
    return cloudImportFiles(j);
  });
}
function cloudImportFiles(j) {
  return Promise.all(j.files.map(function (n) {
    if (n === "ids_flows_identity.csv") return Promise.resolve(null);
    return cpFetch("/api/prep/jobs/" + enc(j.job_id) + "/files/" + n, { raw: true }).then(function (r) { return r && r.ok ? r.blob() : null; });
  })).then(function (blobs) {
    var fd = new FormData(), field = { "manifest.json": "manifest", "features.csv": "features", "labels.csv": "labels",
                                       "ids_scores.csv": "ids_scores", "ids_pool.json": "ids_pool" };   // the addresses never go
    for (var i = 0; i < j.files.length; i++) {
      if (!field[j.files[i]]) continue;
      if (!blobs[i]) return { ok: false, data: { error: "Could not read " + j.files[i] + " from the cloud." } };
      fd.append(field[j.files[i]], blobs[i], j.files[i]);
    }
    return api("/api/prepared/import", { method: "POST", body: fd });
  });
}
var drop = $("svc-drop");
["dragover", "dragenter"].forEach(function (e) { drop.addEventListener(e, function (ev) { ev.preventDefault(); drop.classList.add("over"); }); });
["dragleave", "drop"].forEach(function (e) { drop.addEventListener(e, function () { drop.classList.remove("over"); }); });
drop.addEventListener("drop", function (ev) {
  ev.preventDefault();
  if (ev.dataTransfer && ev.dataTransfer.files.length) { $("svc-file").files = ev.dataTransfer.files; showChosen(); }
});
// the chosen file, by name and size, in place of the browser's "No file chosen"
function showChosen() {
  var f = $("svc-file").files[0], el = $("svc-file-name");
  if (!f) { el.hidden = true; return; }
  var mb = f.size / 1048576;
  el.textContent = f.name + " · " + (mb >= 1 ? mb.toFixed(1) + " MB" : Math.max(1, Math.round(f.size / 1024)) + " KB");
  el.hidden = false;
  precheck(f);
}
// ---------- a quick look at the file before it is uploaded: the right kind of data? ----------
// Reads the first 64 KB only. Never blocks the upload (preparation checks the whole file); it says
// early what the file looks like, so a wrong file is noticed before waiting for preparation.
var PRECHECK_KEYS = [["Flow Duration", /^flow ?duration$/], ["Destination port", /^(destination port|dst ?port|dport)$/],
  ["Forward packets", /^(total fwd packets|tot fwd pkts|fwd ?pkts ?tot|total_fwd_packets)$/], ["Flow bytes/s", /^(flow bytes\/s|flow byts\/s|flow_byts_s)$/]];
function precheck(f) {
  var out = $("svc-precheck");
  if (!out) return;
  out.hidden = false; out.textContent = "Checking the file…";
  f.slice(0, 65536).arrayBuffer().then(function (buf) {
    var b = new Uint8Array(buf), hex = Array.prototype.map.call(b.slice(0, 4), function (x) { return ("0" + x.toString(16)).slice(-2); }).join("");
    if (["d4c3b2a1", "a1b2c3d4", "4d3cb2a1", "a1b23c4d", "0a0d0d0a"].indexOf(hex) >= 0) {
      out.innerHTML = '<span class="ok-t">✓ Packet capture (PCAP)</span>. Its flows are extracted with CICFlowMeter. A capture has no labels, so the session measures efficiency and validity, not accuracy.';
      return;
    }
    var text = new TextDecoder("utf-8", { fatal: false }).decode(b), lines = text.split(/\r?\n/);
    var head = (lines[0] || "").split(",").map(function (c) { return c.trim().replace(/^"|"$/g, "").toLowerCase(); });
    if (head.length < 5) { out.innerHTML = '<span class="warn-text">✗ This does not look like a CSV of network flows or a PCAP.</span> AgentMeter needs a CICFlowMeter CSV (such as CIC-IDS2017) or a .pcap file.'; return; }
    var found = PRECHECK_KEYS.filter(function (k) { return head.some(function (h) { return k[1].test(h); }); });
    var label = head.indexOf("label") >= 0;
    var full = lines.length > 2 ? lines.slice(1, -1) : [], avg = full.length ? full.reduce(function (s, l) { return s + l.length + 1; }, 0) / full.length : 0;
    var rows = avg ? Math.round((f.size - (lines[0] || "").length) / avg) : null;
    var ok = found.length >= 3;
    out.innerHTML = (ok ? '<span class="ok-t">✓ CICFlowMeter flows</span>' : '<span class="warn-text">✗ Few CICFlowMeter columns found</span>') +
      " · " + fmtNum(head.length) + " columns" + (rows ? " · about " + fmtNum(rows) + " flows" : "") + " · " +
      (label ? '<span class="ok-t">✓ labels</span> (accuracy can be checked)' : '<span class="muted">no Label column</span> (efficiency and validity only)') +
      (ok ? "" : '. Expected columns such as ' + PRECHECK_KEYS.map(function (k) { return k[0]; }).join(", ") + '.');
  }, function () { out.textContent = ""; out.hidden = true; });
}
$("svc-file").addEventListener("change", showChosen);
// step 2
var PHASES = { queued: "Queued", downloading: "Downloading", downloaded: "Downloaded", validating: "Validating",
  sampling: "Sampling rows across the file", indexing: "Indexing the capture", windowing: "Copying time windows",
  extracting: "Extracting flows", selecting: "Selecting flows", writing: "Writing the prepared set", ids: "Scoring with the IDS", done: "Done" };
function wizModels(q) {
  WIZ.prep = q.prep || null; WIZ.set = q.set || null; WIZ.summary = null;
  WIZ.want = q.models ? q.models.split(",").filter(Boolean) : null;          // a preset: these models
  fillPresets();
  $("wiz-again").hidden = true;
  // back to "Your data" (step 3) when the data came from there, else to the upload
  $("wiz-back").setAttribute("href", q.from ? "#/new/prep/" + enc(q.from) : "#/new?src=" + enc(WIZ.src || "file"));
  $("svc-summary").innerHTML = ""; $("wiz-data-error").hidden = true; $("svc-run-error").hidden = true;
  renderModels();
  renderSettings();
  loadHistory();
  setDataState("preparing", "Checking your data…", null);    // never show the previous data set's Ready/Failed
  $("svc-ids-tau").value = q.ids || "";                      // from Analyse traffic: the IDS gate at its threshold
  if (WIZ.set) dataReady(WIZ.set);
  else if (WIZ.prep) pollPrepare(WIZ.prep, ++pollToken);
  else location.replace("#/new");
}
function setDataState(kind, text, pct) {
  var chip = $("wiz-data-chip"), bar = $("wiz-data-bar");
  chip.className = "status " + (kind === "ready" ? "Done" : kind === "failed" ? "Failed" : "Running");
  chip.textContent = kind === "ready" ? "Ready" : kind === "failed" ? "Failed" : "Preparing";
  $("wiz-data-status").textContent = text || "";
  bar.hidden = kind !== "preparing";
  bar.classList.toggle("indet", pct == null);
  bar.querySelector("span").style.width = pct == null ? "" : pct + "%";
  syncRun();
}
function pollPrepare(id, token) {
  (function tick() {
    if (token !== pollToken) return;
    api("/api/jobs/" + enc(id)).then(function (r) {
      if (token !== pollToken) return;
      if (!r.ok) { setDataState("failed", ""); showError($("wiz-data-error"), r.data); return; }
      var j = r.data, pp = j.progress || {};
      if (j.status === "done" && j.prepared) { WIZ.set = j.prepared; dataReady(j.prepared); return; }
      if (j.status === "failed" || j.status === "interrupted") {
        setDataState("failed", "Data preparation " + j.status + ".");
        showError($("wiz-data-error"), { error: (j.error || j.message) + ". Go back to step 1 to fix the input.", code: j.error_code || j.status });
        return;
      }
      var pct = pp.phase === "downloading" && pp.total ? Math.round(100 * pp.bytes / pp.total) : null;
      setDataState("preparing", (j.status === "queued" ? "Queued, " + (j.queue_position ? j.queue_position + " job(s) ahead" : "starting next") :
        (PHASES[pp.phase] || pp.phase || "Preparing") + (pct != null ? ", " + pct + "%" : "")) +
        " (" + (j.run_name || "your file") + "). You can pick the models now.", pct);
      setTimeout(tick, 1000);
    });
  })();
}
function dataReady(set) {
  api("/api/prepared/" + setPath(set)).then(function (r) {
    if (!r.ok) { setDataState("failed", ""); showError($("wiz-data-error"), r.data); return; }
    WIZ.summary = r.data;
    var asked = parseInt($("svc-max-flows").value || "0", 10), got = r.data.rows_selected;
    setDataState("ready", fmtNum(got) + " alert" + (got === 1 ? "" : "s") + " ready to triage" +
      (asked && got < asked ? " (the file has only " + fmtNum(got) + " that the IDS flags, so all of them are kept)" : "") + ", prepared set " + r.data.prepared_set);
    renderSummary(r.data);
    renderPick(r.data);
    renderSettings();
  });
}
// ---------- what to triage: chosen after seeing the prepared alerts ----------
function renderPick(s) {
  var box = $("wiz-pick"), total = s.rows_selected || 0, dist = s.label_distribution_selected || {};
  box.hidden = !total;
  if (!total) return;
  $("pick-n").max = String(total); $("pick-n").value = String(Math.min(total, parseInt($("pick-n").value || total, 10) || total));
  $("pick-n-of").textContent = "of " + fmtNum(total) + " prepared";
  var keys = Object.keys(dist).sort(function (a, b) { return dist[b] - dist[a]; });
  $("pick-cls-l").hidden = $("pick-cls").hidden = !keys.length;
  $("pick-cls").innerHTML = keys.map(function (k) {
    return '<label><input type="checkbox" value="' + esc(k) + '" checked> ' + esc(k) + ' <span class="muted small">' + fmtNum(dist[k]) + '</span></label>';
  }).join("");
  $("pick-cls").querySelectorAll("input").forEach(function (i) { i.addEventListener("change", pickSync); });
  pickSync();
}
function pickSel() {
  var s = WIZ.summary || {}, dist = s.label_distribution_selected || {}, all = Object.keys(dist);
  var cls = Array.prototype.filter.call(document.querySelectorAll("#pick-cls input"), function (i) { return i.checked; }).map(function (i) { return i.value; });
  var avail = all.length ? cls.reduce(function (t, k) { return t + (dist[k] || 0); }, 0) : (s.rows_selected || 0);
  var n = Math.max(1, Math.min(avail || 1, parseInt($("pick-n").value || "0", 10) || avail));
  return { n: n, avail: avail, classes: all.length && cls.length < all.length ? cls : null, none: all.length > 0 && !cls.length };
}
function pickSync() {
  var p = pickSel();
  $("pick-line").textContent = p.none ? "Tick at least one attack class." :
    "The LLM agents triage " + fmtNum(Math.min(p.n, p.avail)) + " of " + fmtNum(p.avail) + " alerts" + (p.classes ? " of the ticked classes" : "") + ", taken in turn from each class.";
  syncRun();
}
$("pick-n").addEventListener("input", pickSync);
function pickBody() {
  var s = WIZ.summary || {}, p = pickSel();
  if (!s.rows_selected) return null;
  var n = Math.min(p.n, p.avail);
  return n < (s.rows_selected || 0) || p.classes ? { n: n, classes: p.classes } : null;
}
function modeChip(acc) {
  return acc ? '<span class="chip ok">Labelled → efficiency + reference-label check</span>' : '<span class="chip warn">Unlabelled → efficiency + validity only</span>';
}
function distTable(s) {
  var cc = s.class_counts || {}, pool = cc.in_pool || s.class_distribution || {}, sel = s.label_distribution_selected || {};
  var file = cc.in_file || pool;
  var keys = (cc.class_set && cc.class_set.length) ? cc.class_set.slice() : Object.keys(pool).sort();
  if (!keys.length) return "";
  return '<div class="table-wrap"><table id="svc-class-table"><thead><tr><th>Class</th><th class="num">In file</th><th class="num">Usable in pool</th><th class="num">Selected</th></tr></thead><tbody>' +
    keys.map(function (k) {
      var lost = (file[k] || pool[k]) && !sel[k];
      return '<tr><td>' + esc(k) + (lost ? ' <span class="chip bad">absent</span>' : '') + '</td><td class="num">' + fmtNum(file[k] || 0) +
        '</td><td class="num">' + fmtNum(pool[k] || 0) + '</td><td class="num">' + fmtNum(sel[k] || 0) + '</td></tr>';
    }).join("") + '</tbody></table></div>';
}
function renderSummary(s) {
  var fm = s.feature_match || {}, csv = s.source_type === "csv", big = s.large_input || {}, samp = s.sampling || {};
  var counts = csv
    ? [["File", s.source_file], ["Rows in file", fmtNum(s.rows_read)], ["Candidate pool", fmtNum(s.rows_in_pool)], ["Usable rows (pool)", fmtNum(s.rows_usable)],
       ["Dropped (NaN/Inf)", fmtNum(s.rows_dropped)], ["Excluded (outside 5 classes)", fmtNum(s.rows_excluded_out_of_taxonomy)],
       ["Feature columns", (s.columns_present == null ? "—" : s.columns_present + " / 78")], ["Label column", s.label_column || "none"]]
    : [["File", s.source_file], ["Packets in capture", fmtNum(s.packets)], ["Packets parsed", fmtNum(s.packets_parsed)],
       ["Capture length", fmtNum(s.capture_duration_s, 1) + " s"], ["Flows extracted", fmtNum(s.flows_extracted)], ["Candidate pool", fmtNum(s.rows_total)]];
  var src = s.source || {};
  if (src.url) counts.splice(1, 0, ["Imported from", src.final_url || src.url]);
  if (s.file_size_bytes != null) counts.splice(1, 0, ["File size", fmtSize(s.file_size_bytes)]);
  if (src.sha256) counts.push(["SHA-256", src.sha256.slice(0, 16) + "…"]);
  counts.push(["Alerts selected", fmtNum(s.rows_selected) + " of " + fmtNum(s.rows_total) + " flows"]);
  var rules = (s.rules || []).map(function (r) {
    return '<tr><td class="mono">' + esc(r.id) + '</td><td>' + esc(r.kind === "constraint" ? "constraint" : r.type) +
      '</td><td>' + (r.fired ? "fired" : '<span class="muted">' + (r.enabled ? "did not fire" : "disabled") + '</span>') +
      '</td><td class="num">' + (r.kind === "constraint" ? "—" : fmtNum(r.admitted)) + '</td></tr>';
  }).join("");
  $("svc-summary").innerHTML = '<div id="svc-summary-card"><div class="chips">' + modeChip(s.accuracy_available) +
    '<span class="chip">' + esc((s.source_type || "").toUpperCase()) + '</span><span class="chip"' + (fm.note ? ' title="' + esc(fm.note) + '"' : "") + '>Features: ' + esc(fm.status || "—") + (fm.format_name ? ", " + esc(fm.format_name) : "") + '</span>' +
    (s.class_scheme ? '<span class="chip">' + esc(s.class_scheme.name) + '</span>' : "") + (big.capped ? '<span class="chip warn">large input, sampled</span>' : "") + '</div>' +
    (big.capped ? '<div class="notice warn" id="svc-large-input" role="status">' + esc(big.message) + '</div>' : "") +
    (samp.description ? '<p id="svc-sampling" class="small"><b>Sampling:</b> ' + esc(samp.description) + '.</p>' : "") +
    '<details><summary>Data summary</summary><div class="grid two" style="margin-top:10px"><dl class="kv" id="svc-counts">' +
    counts.map(function (kv) { return '<dt>' + esc(kv[0]) + '</dt><dd>' + esc(kv[1]) + '</dd>'; }).join("") + '</dl><div>' +
    (csv && s.accuracy_available ? distTable(s) : '<p class="muted small">There are no reference labels, so the run measures efficiency. Answers are still checked for validity.</p>') + '</div></div></details>' +
    '<details><summary>Flow-selection rules (' + (s.rules_fired || []).length + ' fired)</summary><div class="table-wrap"><table id="svc-rules-table"><thead><tr><th>Rule</th><th>Type</th><th>Result</th><th class="num">Flows admitted</th></tr></thead><tbody>' +
    rules + '</tbody></table></div></details>' +
    '<div class="actions" id="wiz-downloads"><span class="small muted" style="align-self:center">Prepared set <span class="mono" id="svc-set-id-value">' + esc(s.prepared_set) + '</span>:</span>' +
    (s.downloads || []).map(function (f) {
      return dlLink("/api/prepared/" + setPath(s.prepared_set) + "/" + enc(f), String(s.prepared_set).split("/").pop() + "_" + f, f).replace('<a ', '<a data-dl="' + esc(f) + '" ');
    }).join("") + '</div></div>';
}
function renderModels() {
  var box = $("svc-models"), models = (CONFIG && CONFIG.canonical_models && CONFIG.canonical_models.length) ? CONFIG.canonical_models : STUDY_MODELS;
  box.innerHTML = models.map(function (m, i) {
    return '<label class="model"><input type="checkbox" name="model" value="' + esc(m) + '" id="svc-model-' + i + '"><span class="mono">' + esc(m) + '</span></label>';
  }).join("");
  box.querySelectorAll("input").forEach(function (inp) { inp.addEventListener("change", syncRun); });
  var defs = WIZ.want || (SETTINGS && SETTINGS.default_models) || [];
  box.querySelectorAll("input").forEach(function (inp) { if (defs.indexOf(inp.value) >= 0) inp.checked = true; });
  syncRun();
  loadCatalog().then(function (cat) { renderStudyNotes(cat); renderExtras(cat); tickWanted(); });
}
// tick the wanted models (Run again, a preset) that are extras, once the catalogue is shown
function tickWanted() {
  if (!WIZ.want) return;
  var hit = false;
  modelInputs().forEach(function (inp) { if (WIZ.want.indexOf(inp.value) >= 0 && !inp.checked && !inp.dataset.locked) { inp.checked = true; hit = true; } });
  if (hit && $("svc-extra") && document.querySelector("#svc-extra-models input:checked")) $("svc-extra").open = true;
  syncRun();
}
// run presets: models + options under a name, kept in this browser
function runPresets() { try { return JSON.parse(localStorage.getItem("agentmeter.runPresets") || "[]") || []; } catch (e) { return []; } }
function saveRunPresets(list) { try { localStorage.setItem("agentmeter.runPresets", JSON.stringify(list)); return true; } catch (e) { return false; } }
function fillPresets(sel) {
  var list = runPresets();
  $("wiz-preset").innerHTML = '<option value="">' + (list.length ? "Choose a saved preset…" : "No presets yet") + '</option>' + list.map(function (p, i) {
    return '<option value="' + i + '"' + (sel === p.name ? " selected" : "") + '>' + esc(p.name + ": " + p.models.map(nick).join(", ")) + '</option>';
  }).join("");
  $("wiz-preset-del").hidden = !$("wiz-preset").value;
}
$("wiz-preset").addEventListener("change", function () {
  var p = runPresets()[+this.value];
  $("wiz-preset-del").hidden = !p;
  if (!p) return;
  modelInputs().forEach(function (inp) { if (!inp.dataset.locked) inp.checked = p.models.indexOf(inp.value) >= 0; });
  WIZ.want = p.models.slice(); tickWanted();
  $("svc-ids-tau").value = p.ids && p.ids.threshold ? p.ids.threshold : "";
  syncRun();
});
$("wiz-preset-save").addEventListener("click", function () {
  var models = picked();
  if (!models.length) { alert("Tick at least one model first."); return; }
  var name = (prompt("Name this preset (models and options):", models.map(short).join(" + ")) || "").trim().slice(0, 60);
  if (!name) return;
  var list = runPresets().filter(function (p) { return p.name !== name; });
  list.unshift({ name: name, models: models, ids: idsBody() });
  if (!saveRunPresets(list.slice(0, 20))) { alert("This browser does not allow saving presets."); return; }
  fillPresets(name);
});
$("wiz-preset-del").addEventListener("click", function () {
  var i = +$("wiz-preset").value, list = runPresets();
  if (!list[i]) return;
  confirmAction({ title: 'Delete the preset \u201c' + list[i].name + '\u201d?', ok: "Delete preset", danger: true }).then(function (yes) {
    if (yes) { list.splice(i, 1); saveRunPresets(list); fillPresets(); }
  });
});
// study models: on this server already, or downloaded the first time a benchmark uses them
function renderStudyNotes(cat) {
  if (!cat || !(HEALTH && HEALTH.provider === "real")) return;
  (cat.study || []).forEach(function (x) {
    var inp = document.querySelector('#svc-models input[value="' + x.id + '"]');
    if (!inp || inp.parentNode.querySelector(".study-note")) return;
    var note = document.createElement("span");
    note.className = "small muted study-note";
    note.textContent = x.on_disk ? ", on this server ✓" : ", first use downloads " +
      (x.download_gb != null ? "~" + fmtNum(x.download_gb, 1) + " GB (~" + fmtNum(Math.max(1, x.download_min), 0) + " min)" : "the model");
    inp.parentNode.appendChild(note);
  });
}
// the extra models (GET /api/models/catalog): only ok / warning ones are offered
var CATALOG = null;
function loadCatalog() {
  if (CATALOG) return Promise.resolve(CATALOG);
  return api("/api/models/catalog").then(function (r) { if (r.ok) CATALOG = r.data; return r.ok ? r.data : null; });
}
function extraCard(x, i, real) {
  var locked = false;
  var line1 = [x.params_b != null ? fmtNum(x.params_b, 1) + " B params" : null,
               x.vram_4bit_gb != null ? "~" + fmtNum(x.vram_4bit_gb, 1) + " GB VRAM at 4-bit" : null,
               x.fits_gpu === true ? "✓ fits this GPU" : null].filter(Boolean).join(", ");
  var line2 = (x.original_format === "original weights" ? "original weights → 4-bit NF4" : "4-bit NF4") +
              (x.license ? ", " + x.license : "") + (x.downloads != null ? ", " + fmtNum(x.downloads) + " downloads" : "");
  var line3 = x.on_disk ? "On this server ✓" : x.download_gb != null ? "First use downloads ~" + fmtNum(x.download_gb, 1) + " GB (~" + fmtNum(Math.max(1, x.download_min), 0) + " min)" : "";
  // offered models are suitability "ok": what remains to show are notices (licence; the download is line3)
  var notes = (x.reasons || []).filter(function (r) { return r.outcome === "info" && r.rule !== "large_download" && r.rule !== "gated"; });
  var lic = x.licence_verification ? '<span class="small"><span class="chip warn">licence verification required</span> ' +
    (real && x.verification && x.verification.status === "ok"
      ? "Gated on Hugging Face. The licence has been accepted for this server, since the admin's 4-bit verification downloaded it."
      : "Gated on Hugging Face. The licence must be accepted with the server's Hugging Face account before it can be used.") + '</span>' : "";
  return '<label class="model card-model' + (locked ? " locked" : "") + '"><input type="checkbox" name="model" value="' + esc(x.id) + '" id="svc-extra-' + i + '"' +
    (locked ? ' data-locked="1" disabled' : "") + '><span class="mm"><span class="mono">' + esc(x.id) + '</span>' +
    (line1 ? '<span class="small">' + esc(line1) + '</span>' : "") + '<span class="small muted">' + esc(line2) + '</span>' +
    (line3 ? '<span class="small muted">' + esc(line3) + '</span>' : "") +
    (x.type ? '<span class="small muted">Architecture: ' + esc(x.type) + '</span>' : "") +
    (x.note ? '<span class="small muted">' + esc(x.note) + '</span>' : "") + lic +
    notes.map(function (r) { return '<span class="small"><span class="chip">' + esc(r.rule.replace(/_/g, " ")) + '</span> ' + esc(r.note) + '</span>'; }).join("") +
    '</span></label>';
}
function renderExtras(cat) {
  var det = $("svc-extra"), box = $("svc-extra-models");
  if (!det) return;
  if (!cat) { det.hidden = true; return; }
  var avail = (cat.extra || []).filter(function (x) { return x.available; });
  var others = (cat.extra || []).length - avail.length;
  det.hidden = false;
  $("svc-extra-count").textContent = "(" + avail.length + ")";
  box.innerHTML = avail.map(function (x, i) { return extraCard(x, i, cat.mode === "real"); }).join("") ||
    '<p class="muted small">No extra models are available on this server right now.</p>';
  // name each model that is not offered, with its reason (and the rule's note for a suitability problem)
  var why = (cat.extra || []).filter(function (x) { return !x.available; }).map(function (x) {
    var r = x.unavailable_reason || (x.status === "unknown" ? "model info unavailable" : "not suitable");
    var n = (x.reasons || []).filter(function (y) { return y.outcome === (x.status === "blocked" ? "block" : "warn"); })[0];
    return x.id.split("/").pop() + " (" + r + (n && (x.status === "warning" || x.status === "blocked") ? ", " + n.note.replace(/\.$/, "") : "") + ")";
  });
  $("svc-extra-note").textContent = others ? others + " more listed model" + (others === 1 ? " is" : "s are") + " not available here, " + (why.length < 2 ? why.join("") : why.slice(0, -1).join(", ") + " and " + why[why.length - 1]) + "." : "";
  var defs = (SETTINGS && SETTINGS.default_models) || [];
  box.querySelectorAll("input").forEach(function (inp) {
    if (defs.indexOf(inp.value) >= 0 && !inp.dataset.locked && picked().length < ((CONFIG && CONFIG.max_models) || 2)) { inp.checked = true; det.open = true; }
    inp.addEventListener("change", syncRun);
  });
  syncRun();
}
function modelInputs() { return document.querySelectorAll("#svc-models input, #svc-extra-models input"); }
function picked() { return Array.prototype.filter.call(modelInputs(), function (i) { return i.checked; }).map(function (i) { return i.value; }); }
// ---------- compare model sizes and number of agents (an experiment: one run per combination) ----------
var CMP_PIPES = { 1: "Triage", 2: "Analyse → Conclude", 3: "Perceive → Reason → Conclude", 4: "Perceive → Reason → Decide → Act",
  6: "Perceive → Enrich → Reason → Verify → Decide → Act", 8: "Perceive → Enrich → Hypothesise → Reason → Verify → Critique → Decide → Act",
  10: "Perceive → Enrich → Hypothesise → Reason → Compare → Verify → Critique → Decide → Justify → Act" };
var CMP_LABEL = { "4bit": "4-bit", "8bit": "8-bit", "16bit": "16-bit" };
var CMP_MAX = 12;
function cmpSel() {
  var vals = function (id) { return Array.prototype.filter.call(document.querySelectorAll("#" + id + " input"), function (i) { return i.checked; }).map(function (i) { return i.value; }); };
  var p = vals("cmp-prec"), a = vals("cmp-agents").map(Number);
  return { precisions: p.length ? p : ["4bit"], agents: a.length ? a : [4] };
}
function cmpRuns() { var c = cmpSel(); return picked().length * c.precisions.length * c.agents.length; }
function cmpIsStandard() { var c = cmpSel(); return c.precisions.join() === "4bit" && c.agents.join() === "4"; }
function cmpRender() {
  var c = cmpSel(), n = picked().length, runs = cmpRuns();
  $("cmp-pipes").innerHTML = c.agents.map(function (k) { return "<li><b>" + k + " agent" + (k === 1 ? "" : "s") + "</b>: " + esc(CMP_PIPES[k]) + "</li>"; }).join("");
  var line = $("cmp-line");
  if (cmpIsStandard()) { line.textContent = "A standard benchmark: 4-bit, 4 agents."; line.className = "small"; return; }
  line.className = "small" + (runs > CMP_MAX ? " warn-text" : "");
  line.textContent = runs + " run" + (runs === 1 ? "" : "s") + ": " + n + " model" + (n === 1 ? "" : "s") + " × " + c.precisions.length + " size" + (c.precisions.length === 1 ? "" : "s") +
    " × " + c.agents.length + " number" + (c.agents.length === 1 ? "" : "s") + " of agents" + (runs > CMP_MAX ? ". At most " + CMP_MAX + " runs at once, so untick a model, a size or a number of agents." : ". They run one after another, never at the same time.");
}
document.querySelectorAll("#cmp-prec input, #cmp-agents input").forEach(function (i) { i.addEventListener("change", function () { syncRun(); }); });
function syncRun() {
  var max = (CONFIG && CONFIG.max_models) || 2, n = picked().length;
  if ($("cmp-line")) cmpRender();
  modelInputs().forEach(function (inp) { inp.disabled = !!inp.dataset.locked || (!inp.checked && n >= max); });
  if ($("wiz-settings")) renderSettings();
  var failed = $("wiz-data-chip").textContent === "Failed", off = !ONLINE, noIds = !!HEALTH && !HEALTH.ids;
  var runs = cmpRuns(), exp = !cmpIsStandard();
  var noCls = !!WIZ.summary && pickSel().none;
  $("svc-run").disabled = n < 1 || n > max || failed || off || noIds || runs > CMP_MAX || noCls;
  $("svc-run").textContent = off ? "GPU offline" : noIds ? "No IDS model" : !(WIZ.set || failed) ? "Run when data is ready" : exp ? "Run " + runs + " benchmark" + (runs === 1 ? "" : "s") : "Run benchmark";
  $("svc-model-hint").textContent = n >= max ? "Maximum of " + max + " models selected. Deselect one to change."
    : n === 1 ? "1 model selected. Add another to compare, or run it alone." : n > 1 ? n + " models selected, up to " + max + ". Each runs on its own, one after another." : "Select 1 to " + max + " models.";
}
// picked models (study or extra) that are not on this server yet: downloaded before the benchmark starts
function downloadLine() {
  if (!CATALOG || !(HEALTH && HEALTH.provider === "real")) return [];
  var need = (CATALOG.study || []).concat(CATALOG.extra || []).filter(function (x) { return picked().indexOf(x.id) >= 0 && !x.on_disk; });
  if (!need.length) return [];
  var gb = need.reduce(function (a, x) { return a + (x.download_gb || 0); }, 0), min = need.reduce(function (a, x) { return a + (x.download_min || 0); }, 0);
  return [["First run", "downloads ~" + fmtNum(gb, 1) + " GB (~" + fmtNum(Math.max(1, min), 0) + " min) before the benchmark starts. Later runs on this rental reuse it. Download time is not measured."]];
}
// time and cost before Run, from earlier sessions of the same models on this GPU (INSIGHTS.runEstimate)
function fmtDur(sec) {
  if (sec == null) return "—";
  if (sec < 90) return Math.max(1, Math.round(sec)) + " s";
  if (sec < 5400) return Math.round(sec / 60) + " min";
  return Math.floor(sec / 3600) + " h " + Math.round((sec % 3600) / 60) + " min";
}
function estimateLine() {
  var models = picked(), n = WIZ.summary ? pickSel().n : null;      // the alerts chosen to triage, not all prepared
  if (!window.INSIGHTS || !models.length || !n || !WIZ.history) return [];
  var real = HEALTH && HEALTH.provider === "real";
  var e = INSIGHTS.runEstimate(WIZ.history, { models: models, n_flows: n, demo: !real, gpu: real && HEALTH.gpu ? HEALTH.gpu.name : null });
  var where = real ? "on " + (e.gpu || "this GPU") : "in demo mode";
  if (!e.complete) return [["Estimate", "no earlier session of " + e.unknown.map(short).join(" or ") + " " + where + " yet, so no estimate"]];
  var src = Math.max.apply(null, e.models.map(function (m) { return m.sessions; }));
  if (!cmpIsStandard()) {                       // every combination: scaled by its number of agents (rough)
    var c = cmpSel(), k = c.agents.reduce(function (s, a) { return s + a / 4; }, 0) * c.precisions.length;
    return [["Estimate", "roughly " + fmtDur(e.seconds * k) + " of model time for all " + cmpRuns() + " runs" + (e.cost_usd != null ? ", about $" + fmtNum(e.cost_usd * k, 2) : "") +
      " (scaled from earlier standard runs " + where + " by the number of agents; 8-bit and 16-bit can differ, plus model loading)"]];
  }
  var out = [["Estimate", "about " + fmtDur(e.seconds) + " of model time" + (e.cost_usd != null ? ", about $" + fmtNum(e.cost_usd, 2) : "") +
    " (from earlier standard runs " + where + ", plus model loading and first-use downloads)" + (src < 2 ? ", from one earlier session only" : "")]];
  var fg = models.length > 1 && INSIGHTS.flowGuidance ? INSIGHTS.flowGuidance(WIZ.history, { models: models, n_flows: n, demo: !real, gpu: real && HEALTH.gpu ? HEALTH.gpu.name : null }) : null;
  if (fg) out.push(["Precision", "with " + fmtNum(n) + " flows, a latency difference of about " + fmtNum(100 * fg.detectable, 0) + "% or more between these models can be told apart" +
    (fg.detectable > 0.10 ? ". For 10% use about " + fmtNum(fg.flows_for_10) + " flows" : "") + (fg.detectable > 0.05 ? (fg.detectable > 0.10 ? ", for 5% about " : ". For 5% use about ") + fmtNum(fg.flows_for_5) : "") +
    " (from the latency spread of earlier runs, at 5% significance and 80% power)"]);
  return out;
}
function loadHistory() {
  WIZ.history = null;
  allSessions().then(function (r) { if (r.ok) { WIZ.history = r.data.sessions || []; renderSettings(); } });
}
function renderSettings() {
  var s = WIZ.summary;
  $("wiz-settings").innerHTML = [
    ["Provider", HEALTH && HEALTH.provider === "real" ? "Real GPU, " + cmpSel().precisions.map(function (p) { return CMP_LABEL[p]; }).join(", ") + (HEALTH.engine === "vllm" ? ", vLLM engine" : "") : "Demo (no GPU)"],
    ["Alerts to triage", s ? fmtNum(Math.min(pickSel().n, pickSel().avail)) + " of " + fmtNum(s.rows_selected) + " prepared" : "known when the data is ready"],
    ["Evaluation", s ? (s.accuracy_available ? "efficiency, with a reference-label validity check" : "efficiency (no reference labels)") : "known when the data is ready"],
    ["Agents", cmpSel().agents.length === 1 ? CMP_PIPES[cmpSel().agents[0]] : cmpSel().agents.join(", ") + " agents (one run each)"]
  ].concat(estimateLine()).concat(downloadLine()).map(function (kv) { return '<dt>' + esc(kv[0]) + '</dt><dd>' + esc(kv[1]) + '</dd>'; }).join("");
}

// The IDS gate is always on: the IDS detects and the LLM agents triage only the flows it
// flags. A GPU server without an IDS model (GET /health "ids") cannot run a benchmark.
function idsOptionSync() {
  var ids = (HEALTH || {}).ids, tau = $("svc-ids-tau");
  if (!tau) return;
  tau.disabled = !ids;
  syncRun();
  if (!ids) { $("svc-ids-note").textContent = "This GPU server has no IDS model. Upload one in Admin, IDS model, before running a benchmark."; return; }
  var h = ids.holdout || {};
  $("svc-ids-note").innerHTML = (ids.demo ? '<span class="chip warn">Demo IDS</span> trained on the 300 bundled flows, for trying the flow only. ' : "") +
    'IDS <span class="mono">' + esc(ids.version || ids.name) + '</span>, threshold ' + fmtNum(ids.threshold, 3) +
    ' (' + esc(ids.threshold_rule || "") + '). On its hold-out flows it has recall ' + fmtPct(h.recall) + ', false-positive rate ' + fmtPct(h.false_positive_rate) + '.';
}
function idsBody() {
  var t = parseFloat($("svc-ids-tau").value);
  return isFinite(t) && t > 0 && t <= 1 ? { threshold: t } : true;
}
$("svc-run").addEventListener("click", function () {
  var err = $("svc-run-error"), body = { models: picked(), provider: CONFIG.provider, base_config: CONFIG.base_config };
  err.hidden = true;
  // The wizard's own preparation: always after_prepare (one session, counted once; the
  // server uses the prepared set directly when it is already done). Reused sets: run.
  if (WIZ.prep) body.after_prepare = WIZ.prep; else body.run = WIZ.set;
  body.ids = idsBody();
  if (!cmpIsStandard()) { var cs = cmpSel(); body.precisions = cs.precisions; body.agents = cs.agents; }
  var pk = pickBody(); if (pk) body.alerts = pk;
  $("svc-run").disabled = true;
  api("/api/jobs", { method: "POST", headers: { "Content-Type": "application/json" }, body: JSON.stringify(body) }).then(function (r) {
    if (!r.ok) { showError(err, r.data); syncRun(); return; }
    watchForFinish(r.data.job_id, picked());             // always: a notification when it finishes
    location.hash = "#/new/run/" + enc(r.data.job_id);
  });
});
// "tell me when it finishes": a browser notification (or a message in the page) while the app is open
function watchedRuns() { try { return JSON.parse(localStorage.getItem("agentmeter.watch") || "[]") || []; } catch (e) { return []; } }
function setWatched(l) { try { localStorage.setItem("agentmeter.watch", JSON.stringify(l.slice(-10))); } catch (e) { /* this tab only */ } }
function watchForFinish(id, models) {
  setWatched(watchedRuns().filter(function (x) { return x.id !== id; }).concat([{ id: id, models: models }]));
  try { if (window.Notification && Notification.permission === "default") Notification.requestPermission(); } catch (e) { /* not offered */ }
}
function toast(html) {
  var t = document.createElement("div");
  t.className = "toast"; t.setAttribute("role", "status"); t.innerHTML = html + '<button type="button" class="iconbtn" aria-label="Close">×</button>';
  t.querySelector("button").addEventListener("click", function () { t.remove(); });
  document.body.appendChild(t);
  setTimeout(function () { t.remove(); }, 20000);
}
setInterval(function () {
  var list = watchedRuns();
  if (!list.length || !ONLINE) return;
  list.forEach(function (w) {
    api("/api/jobs/" + enc(w.id)).then(function (r) {
      if (!r.ok) { if (r.status === 404) setWatched(watchedRuns().filter(function (x) { return x.id !== w.id; })); return; }
      var st = r.data.status;
      if (["done", "failed", "interrupted", "stopped"].indexOf(st) < 0) return;
      setWatched(watchedRuns().filter(function (x) { return x.id !== w.id; }));
      var ok = st === "done", what = (w.models || []).map(nick).join(", ");
      var title = ok ? "Benchmark finished" : "Benchmark " + st;
      try {
        if (window.Notification && Notification.permission === "granted" && document.hidden) {
          var n = new Notification(title, { body: what + (ok ? ". The results are ready." : ""), tag: w.id });
          n.onclick = function () { window.focus(); location.hash = ok ? "#/session/" + enc(w.id) : "#/new/run/" + enc(w.id); n.close(); };
          return;
        }
      } catch (e) { /* fall back to the page */ }
      toast('<b>' + esc(title) + '</b> ' + esc(what) + '. <a href="' + (ok ? "#/session/" : "#/new/run/") + enc(w.id) + '">' + (ok ? "Open the results" : "See what happened") + '</a>');
    });
  });
}, 15000);

// "19 flows × 3 models": the flows each model triages (only those the IDS flagged), not their product
function flowsLine(p) {
  var n = p.flows_per_model, m = p.n_models || 1;
  if (n == null) return (p.completed || 0) + " / " + (p.total || 0) + " flow answers";
  return fmtNum(n) + " flow" + (n === 1 ? "" : "s") + (m > 1 ? " × " + m + " models" : "");
}
function progressLine(p, pct) {
  if (p.all_flows_done) return "Every flow measured (" + flowsLine(p) + "). Writing the explanation, up to 20 minutes.";
  if (p.flows_per_model == null) return (p.completed || 0) + " / " + (p.total || 0) + " flow answers, " + pct + "%";
  var cur = p.current_model, done = cur && p.per_model ? (p.per_model[cur] || 0) : 0;
  return (p.n_models > 1 && p.model_index ? "Model " + p.model_index + " of " + p.n_models + ", " : "") +
    (cur ? short(cur) + ": " : "") + fmtNum(done) + " / " + fmtNum(p.flows_per_model) + " flows (" + pct + "% of the benchmark)";
}
// step 3 (also the "Watch" view of a running session)
function renderProgress(j, target) {
  var p = j.progress || {}, prep = j.prepare, st = target.status, bar = target.bar;
  var label = { queued: "Queued", running: "Running", done: "Done", failed: "Failed", interrupted: "Failed", stopped: "Stopped" }[j.status] || j.status;
  st.textContent = label; st.className = "status " + (label === "Queued" ? "Running" : label);
  target.models.textContent = (j.models || []).join("  vs  ") + (j.run_name ? ", " + j.run_name : "");
  var pct = 0, text, phase;
  if (prep && prep.status !== "done") {
    phase = "Preparing your data";
    var pp = prep.progress || {};
    text = (PHASES[pp.phase] || pp.phase || prep.status) + (pp.phase === "downloading" && pp.total ? ", " + Math.round(100 * pp.bytes / pp.total) + "%" : "") +
      ". The benchmark starts as soon as the data is ready.";
    bar.classList.add("indet");
  } else {
    phase = j.status === "done" ? "Benchmark finished" : j.status === "queued" ? "Waiting for the GPU" : "Benchmarking";
    if (j.experiment) phase = "Run " + j.experiment.index + " of " + j.experiment.total + ": " + (CMP_LABEL[j.precision] || j.precision) + ", " + j.agents + " agent" + (j.agents === 1 ? "" : "s") + " · " + phase.toLowerCase();
    pct = p.total ? Math.round(100 * p.completed / p.total) : 0;
    var dl = j.model_download, downloading = j.status === "running" && !!dl && dl.phase === "downloading";
    if (downloading) {
      phase = "Downloading model";
      pct = dl.total_bytes ? Math.min(100, Math.round(100 * dl.done_bytes / dl.total_bytes)) : 0;
      text = "Downloading " + short(dl.model) + (dl.count > 1 ? " (" + dl.index + " of " + dl.count + ")" : "") + ", " +
        fmtNum((dl.done_bytes || 0) / 1073741824, 1) + (dl.total_bytes ? " / " + fmtNum(dl.total_bytes / 1073741824, 1) : "") + " GB" +
        (dl.total_bytes ? ", " + pct + "%" : "") + ". This is the first use on this server. The benchmark starts when it finishes, and the download is not measured.";
      bar.classList.toggle("indet", !dl.total_bytes);
    }
    if (downloading) { /* text and bar set above */ }
    else if (j.status === "queued") text = "Queued, " + (j.queue_position ? j.queue_position + " job(s) ahead" : "starting next") + ". One benchmark runs at a time." +
      (!CP ? "" : SETTINGS && SETTINGS.telegram_chat_id && SETTINGS.notify_on && SETTINGS.notify_on !== "none"
        ? " You'll get a Telegram message when it finishes, so you can close this page."
        : " To get a Telegram message when it finishes, set your Telegram chat in Settings.");
    else if (j.status === "running") text = progressLine(p, pct);
    else if (j.status === "done") text = flowsLine(p) + ", done";
    else if (j.status === "stopped") text = "Stopped" + (j.stopped_by ? " by " + j.stopped_by : "") + " after " + (p.completed || 0) + " / " + (p.total || 0) + " flows, not scored.";
    else text = (p.completed || 0) + " / " + (p.total || 0) + " flows completed before it stopped.";
    if (!downloading) bar.classList.toggle("indet", j.status === "running" && !p.completed);
  }
  if (j.status === "stopped") {
    phase = "Benchmark stopped";
    if (!target.text.parentNode.querySelector(".again-link")) {
      var a = document.createElement("div"); a.className = "actions again-link";
      a.innerHTML = '<a class="btn" href="#/new">New benchmark</a><span class="small muted">Upload the same file and pick the same number of flows to measure them again.</span>';
      target.text.parentNode.insertBefore(a, target.error);
    }
  }
  if (target.stop) wireStop(j, target);
  target.phase.textContent = phase;
  target.fill.style.width = pct + "%";
  bar.setAttribute("aria-valuenow", String(pct));
  target.text.textContent = text;
  if (j.status === "failed" || j.status === "interrupted") {
    showError(target.error, { error: j.error || j.message, code: j.status });
    target.resume.hidden = false;
  }
}
// ---------- LIVE TELEMETRY (run page and the watch view of a running session) ----------
// What the system is doing right now, from GET /api/jobs/<id>/telemetry: the steps (queue,
// data, Hugging Face, 4-bit load, flows, scoring), the GPU now (utilisation, memory, power,
// temperature; never simulated: a demo run says it has no GPU), each flow's agents, and the log.
var TEL_STEPS = [["queue", "Queue"], ["data", "Data"], ["hf", "Hugging Face"], ["load", "Load model"],
                 ["flows", "Run flows"], ["score", "Score & analyse"], ["explain", "Write explanation"], ["done", "Done"]];
var TEL_STEP_OF = { queued: 0, start: 0, data: 1, hf: 2, download: 2, downloaded: 2, worker: 3, load: 3, loaded: 3,
                    measure: 4, flow: 4, extra: 4, idle: 4, worker_done: 4, scoring: 5, analysis: 5, results: 5,
                    explain: 6, explained: 6, done: 7 };
function startTelemetry(host, id) {
  // one panel at a time: a panel left in a hidden view (the run page) must not take this one's updates
  document.querySelectorAll("#tel-card").forEach(function (c) { if (!host.contains(c)) c.remove(); });
  var q = function (k) { return host.querySelector("#" + k); };
  var token = pollToken, since = 0, st = { step: 0, events: [], gpu: [], lastFlow: null, flows: [], dl: null, fail: null, model: null, of: null };
  host.innerHTML = '<div class="card" id="tel-card"><div class="row" style="margin-top:0;justify-content:space-between"><h2>Live telemetry</h2>' +
    '<span class="small muted" id="tel-now" aria-live="polite"></span></div>' +
    '<ol class="tel-steps" id="tel-steps" aria-label="Benchmark steps"></ol>' +
    '<div class="tel-grid"><div class="tel-box" id="tel-gpu"></div><div class="tel-box" id="tel-flow"></div></div>' +
    '<h3 style="margin:14px 0 6px">Event log</h3><div class="tel-log mono" id="tel-log" role="log" aria-label="Event log" tabindex="0"></div></div>';
  function hhmmss(t) { var d = new Date(t * 1000); return isNaN(d) ? "" : d.toTimeString().slice(0, 8); }
  function spark(vals, max, color) {
    var v = vals.filter(function (x) { return x != null; });
    if (v.length < 2) return "";
    var W = 120, H = 28, m = max || Math.max.apply(null, v) || 1;
    var pts = vals.map(function (x, i) { return x == null ? null : (i * W / (vals.length - 1)).toFixed(1) + "," + (H - 2 - (H - 4) * Math.min(1, x / m)).toFixed(1); }).filter(Boolean).join(" ");
    return '<svg class="tel-spark" viewBox="0 0 ' + W + ' ' + H + '" aria-hidden="true"><polyline points="' + pts + '" style="stroke:' + color + '"/></svg>';
  }
  function renderSteps() {
    q("tel-steps").innerHTML = TEL_STEPS.map(function (x, i) {
      var cls = st.fail && i === st.step ? "bad" : i < st.step || st.step === TEL_STEPS.length - 1 ? "done" : i === st.step ? "now" : "";
      var sub = i === 3 || i === 4 ? (st.model ? '<span class="small muted">' + esc(short(st.model)) + (st.of ? ", " + st.of : "") + '</span>' : "") : "";
      var name = x[0] === "load" && st.precision ? x[1] + " (" + (CMP_LABEL[st.precision] || st.precision) + ")" : x[1];
      return '<li class="' + cls + '"' + (cls === "now" ? ' aria-current="step"' : "") + '><span class="dot" aria-hidden="true"></span><span>' + esc(name) + sub + '</span></li>';
    }).join("");
  }
  function renderGpu(r) {
    var box = q("tel-gpu"), g = r.gpu;
    if (!g) {
      box.innerHTML = '<h3>GPU now</h3><p class="muted small" style="margin:0">' + (r.gpu_reason === "demo mode: no GPU"
        ? "Demo mode. This run has no GPU, so there are no live GPU readings, and nothing is simulated."
        : r.gpu_reason === "finished" ? "The run has finished." : "No live GPU reading from the backend.") + '</p>';
      return;
    }
    var h = st.gpu.slice(-60);
    var cell = function (label, val, sp) { return '<div class="tel-metric"><span class="small muted">' + label + '</span><b>' + val + '</b>' + (sp || "") + '</div>'; };
    box.innerHTML = '<h3>GPU now <span class="small muted">' + esc(g.name || "") + '</span></h3><div class="tel-metrics">' +
      cell("Utilisation", fmtNum(g.util_pct) + " %", spark(h.map(function (x) { return x.util_pct; }), 100, "var(--series-1)")) +
      cell("Memory", fmtNum(g.mem_used_mb / 1024, 1) + " / " + fmtNum(g.mem_total_mb / 1024, 1) + " GB", spark(h.map(function (x) { return x.mem_used_mb; }), g.mem_total_mb, "var(--series-2)")) +
      cell("Power", g.power_w == null ? "—" : fmtNum(g.power_w) + " W", spark(h.map(function (x) { return x.power_w; }), null, "var(--accent)")) +
      cell("Temperature", g.temp_c == null ? "—" : fmtNum(g.temp_c) + " °C") + '</div>';
  }
  function renderFlow() {
    var box = q("tel-flow");
    if (st.dl && st.step === 2) {
      var d = st.dl, pct = d.total_bytes ? Math.min(100, 100 * d.done_bytes / d.total_bytes) : null;
      box.innerHTML = '<h3>Downloading from Hugging Face</h3><p class="small" style="margin:0 0 6px">' + esc(short(d.model)) + ': ' + fmtNum((d.done_bytes || 0) / 1073741824, 2) + (d.total_bytes ? " / " + fmtNum(d.total_bytes / 1073741824, 2) : "") + ' GB' +
        (d.mb_per_s ? ', ' + fmtNum(d.mb_per_s) + ' MB/s' : "") + '</p><div class="bar' + (pct == null ? " indet" : "") + '"><span style="width:' + (pct || 0) + '%"></span></div>';
      return;
    }
    var f = st.lastFlow;
    if (!f) { box.innerHTML = '<h3>Pipeline</h3><p class="muted small" style="margin:0">Each flow passes through the agents one after another. The latest flow appears here.</p>'; return; }
    var mine = st.flows.filter(function (x) { return x.model === f.model; }).slice(-10);
    var secs = mine.reduce(function (a, x) { return a + (x.total_s || 0); }, 0);
    var outTok = mine.reduce(function (a, x) { return a + (x.agents || []).reduce(function (b, y) { return b + (y.out || 0); }, 0); }, 0);
    var max = Math.max.apply(null, (f.agents || []).map(function (a) { return a.s || 0; })) || 1;
    box.innerHTML = '<h3>Latest flow <span class="small muted">' + esc(short(f.model)) + ', ' + esc(f.scenario) + ', ' + f.n + ' of ' + f.of + '</span></h3>' +
      '<div class="tel-agents">' + (f.agents || []).map(function (a) {
        return '<div class="tel-agent"><span class="small">' + esc(agName(a.agent)) + '</span><span class="track" aria-hidden="true"><span class="fill" style="width:' + Math.max(2, 100 * (a.s || 0) / max) + '%;background:' + agColor(a.agent) + '"></span></span>' +
          '<span class="small mono">' + fmtTime(a.s) + ', ' + fmtNum((a.in || 0) + (a.out || 0)) + ' tok</span></div>';
      }).join("") + '</div><p class="small muted" style="margin:6px 0 0">Last ' + mine.length + ' flow' + (mine.length === 1 ? "" : "s") + ' of this model took on average ' +
      fmtTime(secs / (mine.length || 1)) + ' per flow' + (secs > 0 ? ', ' + fmtNum(outTok / secs, 1) + ' output tokens/s' : "") + '.</p>';
  }
  function renderLog(fresh) {
    var log = q("tel-log"), stick = log.scrollTop + log.clientHeight >= log.scrollHeight - 8;
    log.insertAdjacentHTML("beforeend", fresh.map(function (e) {
      return '<div class="tel-line tel-' + esc(e.stage) + '"><span class="muted">' + hhmmss(e.t) + '</span> ' + esc(e.msg) + '</div>';
    }).join(""));
    while (log.childNodes.length > 400) log.removeChild(log.firstChild);
    if (stick) log.scrollTop = log.scrollHeight;
  }
  function apply(r) {
    r.events.forEach(function (e) {
      if (e.stage in TEL_STEP_OF) st.step = Math.max(e.stage === "worker" || e.stage === "load" || e.stage === "loaded" ? Math.min(st.step, 4) : st.step, TEL_STEP_OF[e.stage]);
      if (e.stage === "worker") { st.step = 3; st.model = e.model; st.of = e.count > 1 ? "model " + e.index + " of " + e.count : null; }
      if (e.stage === "download") st.dl = e;
      if (e.stage === "flow") { st.lastFlow = e; st.flows.push(e); if (st.flows.length > 200) st.flows.shift(); }
      if (e.stage === "failed" || e.stage === "stopped") st.fail = e;
    });
    if (r.precision) st.precision = r.precision;
    if (r.gpu) st.gpu.push(r.gpu);
    renderSteps(); renderGpu(r); renderFlow(); renderLog(r.events);
    var p = r.progress || {};
    q("tel-now").textContent = r.explanation === "writing" ? "Writing the explanation" : r.status === "running" && p.total ? (p.all_flows_done ? "Writing the explanation" :
      p.flows_per_model != null && p.current_model ? short(p.current_model) + ": " + fmtNum((p.per_model || {})[p.current_model] || 0) + " / " + fmtNum(p.flows_per_model) + " flows"
      : (p.completed || 0) + " / " + p.total + " flow answers") : (r.message || "");
  }
  (function poll() {
    if (token !== pollToken || !q("tel-card")) return;
    api("/api/jobs/" + enc(id) + "/telemetry?since=" + since).then(function (r) {
      if (token !== pollToken || !q("tel-card")) return;
      if (!r.ok) { setTimeout(poll, 4000); return; }
      since = r.data.next;
      apply(r.data);
      // keep polling after Done while the explanation is written: its events and the GPU still change
      if (r.data.status === "queued" || r.data.status === "running" || r.data.explanation === "writing") setTimeout(poll, 1500);
    });
  })();
}

// Stop: the owner (or an admin) stops a queued or running benchmark. Final: never scored.
function canStop(j) {
  if (!CP) return true;
  var u = j.user && j.user.uname;
  return isAdmin() || (!!u && AUTH.user && u === AUTH.user.username);
}
function wireStop(j, t) {
  var b = t.stop, live = j.status === "queued" || j.status === "running";
  b.hidden = !(live && canStop(j)) || !!j.stop_requested;
  if (j.stop_requested && live) t.text.textContent = "Stopping…";
  if (b.getAttribute("data-wired") === t.id) return;
  b.setAttribute("data-wired", t.id);
  b.onclick = function () {
    var expl = j.explanation === "writing";
    confirmAction(expl ? { title: "Stop writing the explanation?", ok: "Stop explanation", cancel: "Keep writing", danger: true,
        body: "Every flow is measured and scored, and those results are kept. What is written so far is kept too; the standard text is shown for the rest." }
      : { title: "Stop this benchmark?", ok: "Stop benchmark", cancel: "Keep running", danger: true,
      body: "Flows finished so far will not be scored. To measure them again later, start a new benchmark with the same file." }).then(function (yes) {
    if (!yes) return;
    b.disabled = true;
    api("/api/jobs/" + enc(t.id) + "/stop", { method: "POST" }).then(function (r) {
      b.disabled = false;
      if (!r.ok) { showError(t.error, r.data); return; }
      b.hidden = true; t.text.textContent = "Stopping…";
      if (t.onStopped) t.onStopped();
    });
    });
  };
}
// an experiment: after one run, watch the next one; after the last, open the comparison
function nextExperimentRun(job, token) {
  api("/api/experiments/" + enc(job.experiment.id)).then(function (r) {
    if (token !== pollToken) return;
    var jobs = r.ok ? r.data.jobs || [] : [], next = jobs.filter(function (j) { return j.status === "queued" || j.status === "running"; })[0];
    var first = jobs[0] || job;
    setTimeout(function () {
      if (token !== pollToken) return;
      location.hash = next ? "#/new/run/" + enc(next.job_id) : "#/session/" + enc(first.job_id);
    }, 1500);
  });
}
function watchRun(id) {
  var token = ++pollToken;
  var t = { status: $("svc-job-status"), bar: $("svc-progress"), fill: $("svc-progress-bar"), models: $("svc-job-models"),
            text: $("svc-progress-text"), phase: $("svc-job-phase"), error: $("svc-job-error"), resume: $("svc-resume"),
            stop: $("svc-stop"), id: id, onStopped: function () { watchRun(id); } };
  t.error.hidden = true; t.resume.hidden = true;
  startTelemetry($("tel-host"), id);
  $("svc-open-session").hidden = false;
  $("svc-open-session").setAttribute("href", "#/session/" + enc(id));
  t.resume.onclick = function () {
    t.resume.disabled = true;
    api("/api/jobs/" + enc(id) + "/resume", { method: "POST" }).then(function (r) {
      t.resume.disabled = false;
      if (!r.ok) { showError(t.error, r.data); return; }
      watchRun(id);
    });
  };
  (function tick() {
    if (token !== pollToken) return;
    api("/api/jobs/" + enc(id)).then(function (r) {
      if (token !== pollToken) return;
      if (!r.ok) { showError(t.error, r.data); return; }
      renderProgress(r.data, t);
      if (r.data.status === "done" && r.data.experiment) { nextExperimentRun(r.data, token); return; }
      if (r.data.status === "done") { setTimeout(function () { if (token === pollToken) location.hash = "#/session/" + enc(id); }, 2500); return; }
      if (r.data.status === "failed" || r.data.status === "interrupted" || r.data.status === "stopped") return;
      setTimeout(tick, r.data.prepare ? 1000 : 2000);
    });
  })();
}
