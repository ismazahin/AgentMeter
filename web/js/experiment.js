// AgentMeter web app — experiment.js: the "Size & agents" tab of a session that is one run of an
// experiment (one upload benchmarked at several model sizes and numbers of agents). It reads every
// run of the experiment from the session list (each run is an ordinary session whose summary carries
// its "variant" and "experiment") and draws them side by side: a line chart per model (x = number of
// agents, one line per model size), a heatmap, the table of every run and what changed.
"use strict";
var XP = { measure: "mean_latency_s", runs: null, id: null };
var XP_SIZES = ["4bit", "8bit", "16bit"];
var XP_SIZE_LABEL = { "4bit": "4-bit", "8bit": "8-bit", "16bit": "16-bit" };
var XP_COLOR = { "4bit": "var(--mseries-1)", "8bit": "var(--mseries-2)", "16bit": "var(--mseries-3)" };
// [metric key, label, unit, scale, lower is better]
var XP_MEASURES = [
  ["mean_latency_s", "Latency per flow", "s", 1, true],
  ["p95_latency_s", "p95 latency", "s", 1, true],
  ["total_peak_mb", "Total GPU memory", "GB", 1 / 1024, true],
  ["max_peak_vram_mb", "Working memory", "GB", 1 / 1024, true],
  ["mean_tokens_per_flow", "Tokens per flow", "", 1, true],
  ["handoff_share_of_total", "Re-sent context (share of tokens)", "%", 100, true],
  ["accuracy", "Reference-label match", "%", 100, false],
  ["cost_per_1k_flows_usd", "Cost per 1,000 flows", "USD", 1, true],
  ["wh_per_1k_flows", "Energy per 1,000 flows", "Wh", 1, true]
];
function xpMeasure(k) { return XP_MEASURES.filter(function (m) { return m[0] === k; })[0] || XP_MEASURES[0]; }
function xpVal(cell, k) { var v = cell.m[k], m = xpMeasure(k); return v == null || !isFinite(v) ? null : v * m[3]; }
function xpFmt(v, k) {
  if (v == null) return "—";
  var m = xpMeasure(k), a = Math.abs(v);
  if (m[2] === "s" && a > 0 && a < 1) return fmtNum(v * 1000, a < 0.01 ? 2 : 0) + " ms";     // demo runs take milliseconds
  var d = a >= 100 ? 0 : a >= 10 ? 1 : a >= 0.1 || a === 0 ? 2 : 4;
  return (m[2] === "USD" ? "$" : "") + fmtNum(v, d) + (m[2] === "USD" || !m[2] ? "" : m[2].charAt(0) === "%" ? m[2] : " " + m[2]);
}

// every run of this experiment, from the session list (works with and without a control plane)
function xpLoad(exp) {
  return allSessions(true).then(function (r) {
    var runs = ((r.ok && r.data.sessions) || []).filter(function (s) { return s.experiment && s.experiment.id === exp.id; });
    runs.sort(function (a, b) { return (a.experiment.index || 0) - (b.experiment.index || 0); });
    return runs;
  });
}
function xpCells(runs) {
  var out = [];
  runs.forEach(function (s) {
    var v = s.variant || { precision: "4bit", agents: 4 };
    Object.keys(s.metrics || {}).forEach(function (model) {
      out.push({ model: model, precision: v.precision, agents: v.agents, m: s.metrics[model] || {}, sid: s.session_id, status: s.status });
    });
  });
  return out;
}

function renderVariants(res) {
  var host = $("spanel-variants"), exp = res && res.session && res.session.experiment;
  if (!host || !exp) return;
  if (XP.id !== exp.id) { XP.id = exp.id; XP.runs = null; }
  if (!XP.runs) {
    host.innerHTML = '<div class="card"><p class="muted">Loading the runs of this experiment…</p></div>';
    xpLoad(exp).then(function (runs) { XP.runs = runs; renderVariants(res); });
    return;
  }
  var runs = XP.runs, cells = xpCells(runs), total = exp.total || runs.length;
  var done = runs.filter(function (s) { return s.status === "Done" || s.status === "Demo"; }).length;
  var models = cells.reduce(function (a, c) { if (a.indexOf(c.model) < 0) a.push(c.model); return a; }, []);
  var sizes = XP_SIZES.filter(function (p) { return cells.some(function (c) { return c.precision === p; }); });
  var agents = cells.reduce(function (a, c) { if (a.indexOf(c.agents) < 0) a.push(c.agents); return a; }, []).sort(function (a, b) { return a - b; });
  var m = xpMeasure(XP.measure);
  var h = [];
  h.push('<div class="card" id="xp-head"><h2>Model size and number of agents</h2><p class="small muted" style="margin-top:0">' +
    esc(done + " of " + total + " runs finished") + '. Every run used the same flows, the same IDS threshold and the same GPU; only the model size and the number of agents change. ' +
    (done < total ? "Runs still running or waiting appear here as they finish." : "") + '</p>' +
    ((exp.skipped || []).length ? '<p class="small warn-text">Not run: ' + esc(exp.skipped.map(function (x) { return short(x.model) + " at " + (XP_SIZE_LABEL[x.precision] || x.precision); }).join(", ")) + ', which do not fit this GPU\'s memory.</p>' : "") + '</div>');
  h.push('<div class="card" id="xp-changed"><h2>What changed</h2>' + xpChanged(cells, models, sizes, agents) + '</div>');
  h.push('<div class="card" id="xp-charts"><h2>' + esc(m[1]) + '</h2><div class="xp-measures" role="group" aria-label="Measure">' +
    XP_MEASURES.map(function (x) { return '<button type="button" class="btn small-btn' + (x[0] === XP.measure ? " primary" : "") + '" data-xp-measure="' + x[0] + '">' + esc(x[1]) + '</button>'; }).join("") + '</div>' +
    '<div class="xp-legend">' + sizes.map(function (p) { return '<span><i style="background:' + XP_COLOR[p] + '"></i>' + XP_SIZE_LABEL[p] + '</span>'; }).join("") +
    '<span>x: number of agents · ' + (m[4] ? "lower is better" : "higher is better") + '</span></div>' +
    '<div class="xp-panels">' + models.map(function (md) { return '<div><h3 style="margin:10px 0 4px">' + esc(nick(md)) + '</h3>' + xpChart(cells, md, sizes, agents, XP.measure) + '</div>'; }).join("") + '</div></div>');
  h.push('<div class="card" id="xp-heat"><h2>Heatmap · ' + esc(m[1]) + '</h2><div class="xp-panels">' + models.map(function (md) { return '<div><h3 style="margin:10px 0 4px">' + esc(nick(md)) + '</h3>' + xpHeat(cells, md, sizes, agents, XP.measure) + '</div>'; }).join("") + '</div></div>');
  h.push('<div class="card" id="xp-table"><div class="row" style="margin-top:0;justify-content:space-between"><h2>Every run</h2><button type="button" class="btn small-btn" id="xp-csv">Download CSV</button></div>' + xpTable(cells, runs) + '</div>');
  host.innerHTML = h.join("");
  host.querySelectorAll("[data-xp-measure]").forEach(function (b) { b.addEventListener("click", function () { XP.measure = b.getAttribute("data-xp-measure"); renderVariants(res); }); });
  $("xp-csv").addEventListener("click", function () { xpCsv(cells, exp.id); });
  // runs still waiting or running: look again, so the charts fill in as they finish
  clearTimeout(XP.timer);
  if (done < total) XP.timer = setTimeout(function () {
    if (SESSION.res !== res || $("spanel-variants").hidden || XP.id !== exp.id) return;
    XP.runs = null; renderVariants(res);
  }, 20000);
}

function xpChart(cells, model, sizes, agents, k) {
  var W = 320, H = 190, L = 44, R = 12, T = 12, B = 34;
  var pts = cells.filter(function (c) { return c.model === model && xpVal(c, k) != null; });
  if (!pts.length) return '<p class="small muted">No ' + esc(xpMeasure(k)[1].toLowerCase()) + ' reading for this model.</p>';
  var max = Math.max.apply(null, pts.map(function (c) { return xpVal(c, k); })) * 1.12 || 1;
  var lo = agents[0], hi = agents[agents.length - 1];
  var x = function (a) { return hi === lo ? L + (W - L - R) / 2 : L + (a - lo) / (hi - lo) * (W - L - R); };
  var y = function (v) { return T + (1 - v / max) * (H - T - B); };
  var s = ['<svg viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(xpMeasure(k)[1] + " by number of agents, " + short(model)) + '">'];
  s.push('<line x1="' + L + '" y1="' + (H - B) + '" x2="' + (W - R) + '" y2="' + (H - B) + '" stroke="var(--border-2)"/>');
  [0, 0.5, 1].forEach(function (f) {
    var v = max / 1.12 * f, yy = y(v);
    s.push('<line x1="' + L + '" y1="' + yy + '" x2="' + (W - R) + '" y2="' + yy + '" stroke="var(--border)" stroke-dasharray="3 3"/><text x="' + (L - 4) + '" y="' + (yy + 3) + '" text-anchor="end">' + esc(xpFmt(v, k)) + '</text>');
  });
  agents.forEach(function (a) { s.push('<text x="' + x(a) + '" y="' + (H - B + 14) + '" text-anchor="middle">' + a + '</text>'); });
  s.push('<text x="' + ((L + W - R) / 2) + '" y="' + (H - 4) + '" text-anchor="middle">number of agents</text>');
  sizes.forEach(function (p) {
    var line = pts.filter(function (c) { return c.precision === p; }).sort(function (a, b) { return a.agents - b.agents; });
    if (!line.length) return;
    if (line.length > 1) s.push('<polyline fill="none" stroke="' + XP_COLOR[p] + '" stroke-width="2" points="' + line.map(function (c) { return x(c.agents) + "," + y(xpVal(c, k)); }).join(" ") + '"/>');
    line.forEach(function (c) {
      s.push('<circle cx="' + x(c.agents) + '" cy="' + y(xpVal(c, k)) + '" r="4" fill="' + XP_COLOR[p] + '"><title>' + esc(short(model) + ", " + XP_SIZE_LABEL[p] + ", " + c.agents + " agents: " + xpFmt(xpVal(c, k), k)) + '</title></circle>');
    });
  });
  s.push("</svg>");
  return s.join("");
}

function xpHeat(cells, model, sizes, agents, k) {
  var mine = cells.filter(function (c) { return c.model === model; });
  var vals = mine.map(function (c) { return xpVal(c, k); }).filter(function (v) { return v != null; });
  var lo = Math.min.apply(null, vals), hi = Math.max.apply(null, vals), better = xpMeasure(k)[4];
  var shade = function (v) {
    if (v == null || !vals.length) return "";
    var f = hi === lo ? 0.5 : (v - lo) / (hi - lo);
    if (!better) f = 1 - f;                                       // darker = worse, whatever the direction
    return "background:color-mix(in srgb, var(--accent) " + Math.round(10 + 45 * f) + "%, transparent)";
  };
  return '<div class="table-wrap"><table class="xp-hm"><thead><tr><th>Size</th>' + agents.map(function (a) { return '<th class="num">' + a + ' agent' + (a === 1 ? "" : "s") + '</th>'; }).join("") + '</tr></thead><tbody>' +
    sizes.map(function (p) {
      return '<tr><th>' + XP_SIZE_LABEL[p] + '</th>' + agents.map(function (a) {
        var c = mine.filter(function (x) { return x.precision === p && x.agents === a; })[0], v = c ? xpVal(c, k) : null;
        return '<td class="v" style="' + shade(v) + '">' + (c ? esc(xpFmt(v, k)) : '<span class="muted small">not run</span>') + '</td>';
      }).join("") + '</tr>';
    }).join("") + '</tbody></table></div>';
}

function xpTable(cells, runs) {
  var keys = ["mean_latency_s", "total_peak_mb", "mean_tokens_per_flow", "handoff_share_of_total", "accuracy", "cost_per_1k_flows_usd"];
  var sorted = cells.slice().sort(function (a, b) { return a.model < b.model ? -1 : a.model > b.model ? 1 : XP_SIZES.indexOf(a.precision) - XP_SIZES.indexOf(b.precision) || a.agents - b.agents; });
  var pending = runs.filter(function (s) { return !(s.metrics && Object.keys(s.metrics).length); });
  return '<div class="table-wrap"><table id="xp-cells"><thead><tr><th>Model</th><th>Size</th><th class="num">Agents</th>' +
    keys.map(function (k) { return '<th class="num">' + esc(xpMeasure(k)[1]) + '</th>'; }).join("") + '<th>Run</th></tr></thead><tbody>' +
    sorted.map(function (c) {
      return '<tr><td class="mono">' + esc(nick(c.model)) + '</td><td>' + XP_SIZE_LABEL[c.precision] + '</td><td class="num">' + c.agents + '</td>' +
        keys.map(function (k) { return '<td class="num">' + esc(xpFmt(xpVal(c, k), k)) + '</td>'; }).join("") +
        '<td><a href="#/session/' + enc(c.sid) + '/overview">Open</a></td></tr>';
    }).join("") +
    pending.map(function (s) {
      var v = s.variant || {};
      return '<tr class="muted"><td class="mono">' + esc((s.models || []).map(short).join(", ")) + '</td><td>' + esc(XP_SIZE_LABEL[v.precision] || "") + '</td><td class="num">' + esc(String(v.agents || "")) + '</td>' +
        '<td colspan="' + keys.length + '">' + statusChip(s.status) + '</td><td><a href="#/session/' + enc(s.session_id) + '">Open</a></td></tr>';
    }).join("") + '</tbody></table></div>';
}

// what changed, in plain sentences built from the measured cells (no model writes these)
function xpChanged(cells, models, sizes, agents) {
  var out = [];
  var at = function (md, p, a) { return cells.filter(function (c) { return c.model === md && c.precision === p && c.agents === a; })[0]; };
  var times = function (a, b) { return a && b ? fmtNum(b / a, 1) + " times" : null; };
  if (agents.length > 1) {
    var a0 = agents[0], a1 = agents[agents.length - 1];
    models.forEach(function (md) {
      sizes.forEach(function (p) {
        var c0 = at(md, p, a0), c1 = at(md, p, a1);
        if (!c0 || !c1) return;
        var lt = times(c0.m.mean_latency_s, c1.m.mean_latency_s), tk = times(c0.m.mean_tokens_per_flow, c1.m.mean_tokens_per_flow);
        var acc = c0.m.accuracy == null || c1.m.accuracy == null ? "" : fmtPct(c0.m.accuracy) === fmtPct(c1.m.accuracy)
          ? " Reference-label match stayed at " + fmtPct(c1.m.accuracy) + "."
          : " Reference-label match went from " + fmtPct(c0.m.accuracy) + " to " + fmtPct(c1.m.accuracy) + ".";
        if (lt || tk) out.push("From " + a0 + " to " + a1 + " agents, " + nick(md) + " (" + XP_SIZE_LABEL[p] + ") needed " +
          [lt ? lt + " the time per flow" : null, tk ? tk + " the tokens" : null].filter(Boolean).join(" and ") + "." + acc);
      });
    });
    if (out.length) out.push("Every extra agent re-reads the outputs of all earlier agents, so the re-sent context grows with each one.");
    // valid answers that fall as the pipeline grows: the label agent reads more and more earlier answers
    models.forEach(function (md) {
      sizes.forEach(function (p) {
        var c0 = at(md, p, a0), c1 = at(md, p, a1);
        if (!c0 || !c1 || c0.m.valid_rate == null || c1.m.valid_rate == null || c1.m.valid_rate >= c0.m.valid_rate - 0.05) return;
        out.push("A longer pipeline gave fewer usable answers: " + nick(md) + " (" + XP_SIZE_LABEL[p] + ") answered " + fmtPct(c0.m.valid_rate) + " of flows at " + a0 + " agent" + (a0 === 1 ? "" : "s") +
          " and " + fmtPct(c1.m.valid_rate) + " at " + a1 + ". The step that gives the label reads every earlier answer, and at " + a1 + " agents it more often replied without an allowed label.");
      });
    });
  }
  if (sizes.length > 1) {
    models.forEach(function (md) {
      var a = agents.indexOf(4) >= 0 ? 4 : agents[0], base = at(md, sizes[0], a);
      sizes.slice(1).forEach(function (p) {
        var c = at(md, p, a);
        if (!base || !c) return;
        var mk = base.m.total_peak_mb && c.m.total_peak_mb ? "total_peak_mb" : "max_peak_vram_mb";
        var mem = base.m[mk] && c.m[mk] ? fmtNum(c.m[mk] / base.m[mk], 1) + " times the GPU memory (" + xpFmt(c.m[mk] / 1024, mk) + " against " + xpFmt(base.m[mk] / 1024, mk) + ")" : null;
        var lt = base.m.mean_latency_s && c.m.mean_latency_s ? (c.m.mean_latency_s >= base.m.mean_latency_s ? fmtNum(c.m.mean_latency_s / base.m.mean_latency_s, 1) + " times the time per flow" : fmtPct(1 - c.m.mean_latency_s / base.m.mean_latency_s) + " less time per flow") : null;
        if (mem || lt) out.push("At " + a + " agents, " + nick(md) + " at " + XP_SIZE_LABEL[p] + " used " + [mem, lt].filter(Boolean).join(" and ") + " compared with " + XP_SIZE_LABEL[sizes[0]] + ".");
      });
    });
  }
  if (!out.length) return '<p class="muted small">The comparison appears once at least two runs of the same model have finished.</p>';
  return '<ul class="small" style="margin:0;padding-left:18px">' + out.map(function (t) { return "<li>" + esc(t) + "</li>"; }).join("") + '</ul>';
}

function xpCsv(cells, id) {
  var keys = XP_MEASURES.map(function (m) { return m[0]; });
  var rows = [["model", "precision", "agents", "session_id"].concat(keys)].concat(cells.map(function (c) {
    return [c.model, c.precision, c.agents, c.sid].concat(keys.map(function (k) { return c.m[k] == null ? "" : c.m[k]; }));
  }));
  var csv = rows.map(function (r) { return r.map(function (v) { v = String(v); return /[",\n]/.test(v) ? '"' + v.replace(/"/g, '""') + '"' : v; }).join(","); }).join("\n");
  var a = document.createElement("a");
  a.href = URL.createObjectURL(new Blob([csv], { type: "text/csv" })); a.download = id + ".csv";
  document.body.appendChild(a); a.click(); a.remove();
  setTimeout(function () { URL.revokeObjectURL(a.href); }, 5000);
}

// ---------- Across the runs: each tab of a run compares every run of its group ----------
// Agent Analysis (time per agent, stacked), Performance (latency, p95), Output Reliability (valid
// answers, the label agent's misses) and Cost & Energy, for every run on the same alerts. The run
// being read is marked; the others link to the same tab of their own session. Results of the other
// runs are read once per group (at most 12) and kept for the visit.
var ACROSS = { id: null, cache: {} };
// one colour per built-in role, the same in every run (the 10-agent order; 1 to 3 agents borrow)
var ACROSS_COLOR = { perceive: 1, enrich: 2, hypothesise: 3, reason: 4, compare: 5, verify: 6, critique: 7, decide: 8, justify: 9, act: 10,
                     triage: 1, analyse: 4, conclude: 8 };
function acrossColor(a) { return "var(--ag-" + (ACROSS_COLOR[a] || 1) + ")"; }
function acrossTitle(a) { a = String(a || ""); return a.charAt(0).toUpperCase() + a.slice(1); }
function acrossResults(id) {
  if (ACROSS.cache[id]) return Promise.resolve(ACROSS.cache[id]);
  return api(CP ? "/api/sessions/" + enc(id) + "/results" : "/api/jobs/" + enc(id) + "/result").then(function (r) {
    if (r.ok) ACROSS.cache[id] = r.data;
    return r.ok ? r.data : null;
  });
}
function acrossLoad(res, job) {
  var exp = res.session.experiment;
  if (ACROSS.id !== exp.id) ACROSS = { id: exp.id, cache: {} };
  ACROSS.cache[job.job_id] = res;
  return xpLoad(exp).then(function (runs) {
    return Promise.all(runs.map(function (s) {
      var done = (s.status === "Done" || s.status === "Demo") && s.metrics && Object.keys(s.metrics).length;
      return (done ? acrossResults(s.session_id) : Promise.resolve(null)).then(function (r) { return { s: s, res: r }; });
    }));
  }).then(function (rows) {
    var v = function (x) { var w = x.s.variant || {}; return { p: w.precision || "4bit", n: +w.agents || 4 }; };
    rows.sort(function (a, b) { return XP_SIZES.indexOf(v(a).p) - XP_SIZES.indexOf(v(b).p) || v(a).n - v(b).n; });
    var many = rows.some(function (r) { return r.res && (r.res.per_model || []).length > 1; });
    var out = [];
    rows.forEach(function (r) {
      var w = v(r), label = XP_SIZE_LABEL[w.p] + ", " + w.n + " agent" + (w.n === 1 ? "" : "s");
      var models = r.res ? (r.res.per_model || []).map(function (m) { return m.model; }) : [null];
      models.forEach(function (m) {
        out.push({ id: r.s.session_id, me: r.s.session_id === job.job_id, status: r.s.status, res: r.res, model: m, n: w.n, p: w.p,
                   label: label + (many && m ? " · " + nick(m) : "") });
      });
    });
    return out;
  });
}
function acrossPick(list, model, key) { return (list || []).filter(function (x) { return x[key || "model"] === model; })[0] || {}; }
function acrossRowHead(r, tab) {
  return '<b>' + esc(r.label) + '</b><span class="small muted" style="display:block">' + (r.me ? "this run" : r.res ? '<a href="#/session/' + enc(r.id) + '/' + tab + '">open</a>' : esc(String(r.status || "not finished").toLowerCase())) + '</span>';
}
function acrossBar(w, me, txt) {
  return '<span class="ac-track" aria-hidden="true"><i style="width:' + Math.max(0, Math.min(100, w)).toFixed(1) + '%' + (me ? ";background:var(--accent)" : "") + '"></i></span><span class="num small">' + txt + '</span>';
}
function acrossCard(title, lede, body) {
  return '<div class="card across" id="across-card"><h2>' + title + '</h2>' + (lede ? '<p class="small" style="margin-top:0">' + esc(lede) + '</p>' : "") + body + '</div>';
}
function acrossX(a, b) { return a && b ? fmtNum(a / b, 1) + " times" : null; }
function acrossAgents(rows) {
  var data = rows.map(function (r) {
    var pm = r.res ? acrossPick((r.res.agents || {}).per_model, r.model) : {}, e = r.res ? (acrossPick(r.res.per_model, r.model).efficiency || {}).end_to_end || {} : {};
    var ags = (pm.agents || []).map(function (a) { return { agent: a.agent, s: a.mean_latency_s, share: a.latency_share }; });
    var top = ags.slice().sort(function (a, b) { return (b.s || 0) - (a.s || 0); })[0];
    return { r: r, ags: ags, total: e.mean_latency_s != null ? e.mean_latency_s : ags.reduce(function (t, a) { return t + (a.s || 0); }, 0),
             top: top, tokens: e.mean_tokens_per_flow, resent: (pm.overhead || {}).handoff_share_of_total };
  });
  var done = data.filter(function (d) { return d.r.res; }), max = Math.max.apply(null, done.map(function (d) { return d.total || 0; }).concat([0.001]));
  var lo = done.slice().sort(function (a, b) { return a.r.n - b.r.n; })[0], hi = done.slice().sort(function (a, b) { return b.r.n - a.r.n; })[0];
  var lede = lo && hi && lo !== hi && lo.r.n !== hi.r.n
    ? "From " + lo.r.n + " to " + hi.r.n + " agents the time per flow grows " + acrossX(hi.total, lo.total) + ", from " + fmtTime(lo.total) + " to " + fmtTime(hi.total) + "." +
      (hi.top ? " " + acrossTitle(hi.top.agent) + " is the slowest of the " + hi.r.n + " steps (" + fmtTime(hi.top.s) + ")." : "") +
      (hi.resent != null ? " " + fmtPct(hi.resent) + " of the " + hi.r.n + "-agent run's tokens are earlier answers sent again." : "") : "";
  var bars = data.map(function (d) {
    var seg = d.ags.map(function (a) {
      return '<i style="width:' + (100 * (a.s || 0) / max).toFixed(2) + '%;background:' + acrossColor(a.agent) + '" title="' + esc(acrossTitle(a.agent) + " " + fmtTime(a.s)) + '"></i>';
    }).join("");
    return '<div class="ac-row' + (d.r.me ? " me" : "") + '"><span>' + acrossRowHead(d.r, "agents") + '</span><span class="ac-stack">' + seg + '</span><span class="num small">' + (d.r.res ? fmtTime(d.total) : "—") + '</span></div>';
  }).join("");
  var seen = []; done.forEach(function (d) { d.ags.forEach(function (a) { if (seen.indexOf(a.agent) < 0) seen.push(a.agent); }); });
  seen.sort(function (a, b) { return (ACROSS_COLOR[a] || 0) - (ACROSS_COLOR[b] || 0); });
  var legend = '<div class="legend">' + seen.map(function (a) { return '<span style="--c:' + acrossColor(a) + '">' + esc(acrossTitle(a)) + '</span>'; }).join("") + '</div>';
  var table = '<div class="table-wrap"><table id="across-agents-table"><thead><tr><th>Run</th><th class="num">Agents</th><th class="num">Time per flow</th><th>Slowest step</th><th class="num">Tokens per flow</th><th class="num">Re-sent context</th></tr></thead><tbody>' +
    data.map(function (d) {
      return '<tr' + (d.r.me ? ' class="me"' : "") + '><td>' + esc(d.r.label) + (d.r.me ? ' <span class="muted small">(this run)</span>' : "") + '</td><td class="num">' + d.r.n + '</td><td class="num">' + (d.r.res ? fmtTime(d.total) : "—") +
        '</td><td>' + (d.top ? esc(acrossTitle(d.top.agent)) + ', ' + fmtPct(d.top.share) : "—") + '</td><td class="num">' + (d.tokens != null ? fmtNum(d.tokens) : "—") + '</td><td class="num">' + (d.resent != null ? fmtPct(d.resent) : "—") + '</td></tr>';
    }).join("") + '</tbody></table></div>';
  return acrossCard("Across the " + rows.length + " runs: where does the time go?", lede, '<div class="ac-rows">' + bars + '</div>' + legend + table);
}
function acrossMetric(rows, tab, title, get, fmt, ledeOf) {
  var vals = rows.map(function (r) { return r.res ? get(r) : null; });
  var max = Math.max.apply(null, vals.map(function (v) { return v && v.bar != null ? v.bar : 0; }).concat([1e-9]));
  return acrossCard(title, ledeOf(rows, vals), '<div class="ac-rows">' + rows.map(function (r, i) {
    var v = vals[i];
    return '<div class="ac-row' + (r.me ? " me" : "") + '"><span>' + acrossRowHead(r, tab) + '</span>' + (v ? acrossBar(100 * (v.bar || 0) / max, r.me, fmt(v)) : '<span></span><span class="num small muted">—</span>') + '</div>';
  }).join("") + '</div>');
}
function acrossPair(rows, vals) {        // the run with the fewest agents (smallest size) against the one with the most
  var ok = rows.map(function (r, i) { return { r: r, v: vals[i] }; }).filter(function (x) { return x.v; });
  return ok.length > 1 ? [ok[0], ok[ok.length - 1]] : null;
}
function acrossPerformance(rows) {
  return acrossMetric(rows, "performance", "Across the " + rows.length + " runs: how fast is each?", function (r) {
    var e = (acrossPick(r.res.per_model, r.model).efficiency || {}).end_to_end || {};
    return e.mean_latency_s == null ? null : { bar: e.mean_latency_s, mean: e.mean_latency_s, p95: e.p95_latency_s };
  }, function (v) { return fmtTime(v.mean) + (v.p95 != null ? " · p95 " + fmtTime(v.p95) : ""); }, function (rows, vals) {
    var pr = acrossPair(rows, vals); if (!pr) return "";
    var f = pr[0].v.mean <= pr[1].v.mean ? pr[0] : pr[1], s = f === pr[0] ? pr[1] : pr[0];
    return "The " + f.r.label + " run is " + acrossX(s.v.mean, f.v.mean) + " faster per flow than " + s.r.label + "." +
      (f.v.p95 != null && s.v.p95 != null ? " Its slowest 5% of flows take " + fmtTime(f.v.p95) + ", against " + fmtTime(s.v.p95) + "." : "");
  });
}
function acrossReliability(rows) {
  return acrossMetric(rows, "reliability", "Across the " + rows.length + " runs: did every flow get a usable answer?", function (r) {
    var o = r.res.output_reliability || {}, m = acrossPick(o.per_model, r.model);
    return m.valid_rate == null ? null : { bar: m.valid_rate, rate: m.valid_rate, valid: m.valid, n: m.n_flows, bad: m.unparseable, agent: o.label_agent, ref: (m.reference_agreement || {}).rate };
  }, function (v) { return fmtPct(v.rate) + " · " + fmtNum(v.valid) + " of " + fmtNum(v.n) + (v.ref != null ? " · label match " + fmtPct(v.ref) : ""); }, function (rows, vals) {
    var ok = rows.map(function (r, i) { return { r: r, v: vals[i] }; }).filter(function (x) { return x.v; });
    var all = ok.filter(function (x) { return x.v.rate >= 0.999; }), miss = ok.filter(function (x) { return x.v.rate < 0.999; });
    if (!miss.length) return ok.length ? "Every run gave a usable answer on every flow." : "";
    return (all.length ? "With " + all.map(function (x) { return x.r.label; }).join(" and ") + " every flow got a usable answer. " : "") +
      miss.map(function (x) { return "With " + x.r.label + ", " + acrossTitle(x.v.agent) + " replied without an allowed label on " + fmtNum(x.v.bad || (x.v.n - x.v.valid)) + " of " + fmtNum(x.v.n) + " flows."; }).join(" ");
  });
}
function acrossCost(rows) {
  return acrossMetric(rows, "cost", "Across the " + rows.length + " runs: what does each cost?", function (r) {
    var c = acrossPick((r.res.cost_energy || {}).per_model, r.model);
    return c.cost_per_1k_flows_usd == null && c.wh_per_flow == null ? null :
      { bar: c.cost_per_1k_flows_usd != null ? c.cost_per_1k_flows_usd : c.wh_per_flow, usd: c.cost_per_1k_flows_usd, wh: c.wh_per_flow != null ? c.wh_per_flow * 1000 : null };
  }, function (v) { return (v.usd != null ? fmtUsd(v.usd) + " / 1,000" : "") + (v.wh != null ? (v.usd != null ? " · " : "") + fmtNum(v.wh, 0) + " Wh / 1,000" : ""); }, function (rows, vals) {
    var pr = acrossPair(rows, vals); if (!pr || pr[0].v.usd == null || pr[1].v.usd == null) return "";
    var c = pr[0].v.usd <= pr[1].v.usd ? pr[0] : pr[1], d = c === pr[0] ? pr[1] : pr[0];
    return d.r.label + " costs " + acrossX(d.v.usd, c.v.usd) + " more per 1,000 flows than " + c.r.label + ", " + fmtUsd(d.v.usd) + " against " + fmtUsd(c.v.usd) + ", on the same GPU.";
  });
}
function wireAcross(res, job) {
  var id = job.job_id;
  acrossLoad(res, job).then(function (rows) {
    if (SESSION.id !== id || rows.length < 2) return;
    [["agents", acrossAgents], ["performance", acrossPerformance], ["reliability", acrossReliability], ["cost", acrossCost]].forEach(function (k) {
      var host = $("across-" + k[0]);
      if (host) { host.innerHTML = k[1](rows); addExports(host); }
    });
  });
}
