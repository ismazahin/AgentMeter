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

// What matters more: the change in one measure when only the model size changes (agents fixed),
// against the change when only the number of agents changes (size fixed), between neighbouring levels.
function xpEffects(cells, k) {
  var m = xpMeasure(k), out = { size: [], agents: [] };
  var models = cells.reduce(function (a, c) { if (a.indexOf(c.model) < 0) a.push(c.model); return a; }, []);
  models.forEach(function (md) {
    var mine = cells.filter(function (c) { return c.model === md && xpVal(c, k) != null; });
    var sizes = XP_SIZES.filter(function (p) { return mine.some(function (c) { return c.precision === p; }); });
    var ags = mine.reduce(function (a, c) { if (a.indexOf(c.agents) < 0) a.push(c.agents); return a; }, []).sort(function (a, b) { return a - b; });
    var at = function (p, n) { return mine.filter(function (c) { return c.precision === p && c.agents === n; })[0]; };
    ags.forEach(function (n) { for (var i = 1; i < sizes.length; i++) { var x = at(sizes[i - 1], n), y = at(sizes[i], n);
      if (x && y) out.size.push({ label: XP_SIZE_LABEL[sizes[i - 1]] + " → " + XP_SIZE_LABEL[sizes[i]] + ", " + n + " agent" + (n === 1 ? "" : "s"), d: xpVal(y, k) - xpVal(x, k), r: xpVal(x, k) ? xpVal(y, k) / xpVal(x, k) : null, model: md }); } });
    sizes.forEach(function (p) { for (var i = 1; i < ags.length; i++) { var x = at(p, ags[i - 1]), y = at(p, ags[i]);
      if (x && y) out.agents.push({ label: ags[i - 1] + " → " + ags[i] + " agents, " + XP_SIZE_LABEL[p], d: xpVal(y, k) - xpVal(x, k), r: xpVal(x, k) ? xpVal(y, k) / xpVal(x, k) : null, model: md }); } });
  });
  if (!out.size.length || !out.agents.length) return null;
  var span = function (l) { var a = l.map(function (x) { return Math.abs(x.d); }); return [Math.min.apply(null, a), Math.max.apply(null, a)]; };
  var s1 = span(out.size), s2 = span(out.agents), f = function (v) { return xpFmt(v, k); };
  var rng = function (r) { return r[0] === r[1] || f(r[0]) === f(r[1]) ? f(r[1]) : f(r[0]) + " to " + f(r[1]); };
  // the verb follows the sign: all up "adds", all down "saves" (or "loses" for higher-is-better), mixed "changes it by"
  var verb = function (l) { var up = l.every(function (x) { return x.d >= 0; }), dn = l.every(function (x) { return x.d <= 0; });
    return up ? (m[4] ? "adds" : "gains") : dn ? (m[4] ? "saves" : "loses") : "changes it by"; };
  var sizeWins = s1[1] >= s2[1];
  out.lede = (sizeWins ? "Model size matters more" : "The number of agents matters more") + " for " + m[1].toLowerCase() + ". A larger model " + verb(out.size) + " " + rng(s1) +
    ", more agents " + verb(out.agents) + " " + rng(s2) + ".";
  out.max = Math.max(s1[1], s2[1]) || 1;
  return out;
}
function xpEffectCard(cells) {
  var k = XP.effect || "mean_latency_s", e = xpEffects(cells, k);
  if (!e) return "";
  var row = function (x, cls) {
    var signed = (x.d > 0 ? "+" : x.d < 0 ? "−" : "") + xpFmt(Math.abs(x.d), k);
    return '<div class="ac-row"><span class="small">' + esc(x.label) + '</span><span class="ac-track" aria-hidden="true"><i style="width:' + (100 * Math.abs(x.d) / e.max).toFixed(1) + '%;background:var(' + cls + ')"></i></span><span class="num small">' +
      esc(signed + (x.r ? " · " + fmtNum(x.r, 1) + "×" : "")) + '</span></div>';
  };
  return '<div class="card across" id="xp-effect"><h2>What matters more, model size or number of agents?' + infoI("The change in one measure when only one setting changes and the other stays the same, measured on the same alerts and GPU.") + '</h2>' +
    '<p class="rsec-a" id="xp-effect-lede">' + esc(e.lede) + '</p>' +
    '<div class="xp-measures" role="group" aria-label="Measure">' + [["mean_latency_s", "Time per flow"], ["total_peak_mb", "GPU memory"], ["cost_per_1k_flows_usd", "Cost"], ["accuracy", "Label match"]].map(function (x) {
      return '<button type="button" class="btn small-btn' + (x[0] === k ? " primary" : "") + '" data-xp-effect="' + x[0] + '">' + x[1] + '</button>'; }).join("") + '</div>' +
    '<div class="ac-rows">' + e.size.map(function (x) { return row(x, "--series-2"); }).join("") + e.agents.map(function (x) { return row(x, "--series-1"); }).join("") + '</div>' +
    '<div class="legend"><span style="--c:var(--series-2)">Larger model</span><span style="--c:var(--series-1)">More agents</span></div></div>';
}
// Is the extra cost buying better answers? Each run: cost per 1,000 flows across, label match up.
function xpTradeCard(cells, nFlows) {
  var pts = cells.filter(function (c) { return c.m.cost_per_1k_flows_usd != null && c.m.accuracy != null; });
  if (pts.length < 2) return "";
  var W = 760, H = 280, L = 52, R = 16, T = 18, B = 40;
  var xmax = Math.max.apply(null, pts.map(function (c) { return c.m.cost_per_1k_flows_usd; })) * 1.15 || 1;
  var ymax = Math.min(1, Math.max(0.1, Math.ceil(Math.max.apply(null, pts.map(function (c) { return c.m.accuracy; })) * 10 + 1) / 10));
  var X = function (v) { return L + (W - L - R) * v / xmax; }, Y = function (v) { return H - B - (H - T - B) * v / ymax; };
  var cheap = pts.slice().sort(function (a, b) { return a.m.cost_per_1k_flows_usd - b.m.cost_per_1k_flows_usd; })[0];
  var top = pts.slice().sort(function (a, b) { return b.m.accuracy - a.m.accuracy || a.m.cost_per_1k_flows_usd - b.m.cost_per_1k_flows_usd; })[0];
  var lab = function (c) { return XP_SIZE_LABEL[c.precision] + ", " + c.agents; };
  var lede;
  if (top === cheap || top.m.accuracy <= cheap.m.accuracy + 1e-9) lede = "No. The cheapest run, " + lab(cheap) + " agents, matches the reference labels as often as any other.";
  else {
    var more = nFlows ? Math.round((top.m.accuracy - cheap.m.accuracy) * nFlows) : null;
    lede = fmtNum(top.m.cost_per_1k_flows_usd / cheap.m.cost_per_1k_flows_usd, 1) + "× the cost (" + lab(top) + " agents against " + lab(cheap) + ") for " +
      (more != null ? more + " more right label" + (more === 1 ? "" : "s") + " out of " + fmtNum(nFlows) : fmtNum((top.m.accuracy - cheap.m.accuracy) * 100, 0) + " more points of label match") + "." +
      (nFlows && nFlows < 40 ? " Too few alerts to be sure." : "");
  }
  var g = [];
  for (var t = 0; t <= ymax + 1e-9; t += ymax <= 0.5 ? 0.1 : 0.2) g.push('<line x1="' + L + '" x2="' + (W - R) + '" y1="' + Y(t).toFixed(1) + '" y2="' + Y(t).toFixed(1) + '" class="grid"/><text x="' + (L - 6) + '" y="' + (Y(t) + 4).toFixed(1) + '" text-anchor="end" class="tick">' + Math.round(t * 100) + '%</text>');
  [0, 0.5, 1].forEach(function (f) { g.push('<text x="' + X(xmax * f).toFixed(1) + '" y="' + (H - B + 16) + '" text-anchor="middle" class="tick">$' + fmtNum(xmax * f, 2) + '</text>'); });
  g.push('<text x="' + ((L + W - R) / 2) + '" y="' + (H - 6) + '" text-anchor="middle" class="tick">cost per 1,000 flows</text>');
  pts.forEach(function (c) {
    var me = false;
    g.push('<circle cx="' + X(c.m.cost_per_1k_flows_usd).toFixed(1) + '" cy="' + Y(c.m.accuracy).toFixed(1) + '" r="6" fill="' + (me ? "var(--cta)" : XP_COLOR[c.precision]) + '"><title>' + esc(lab(c) + " agents: " + money(c.m.cost_per_1k_flows_usd) + ", " + fmtPct(c.m.accuracy)) + '</title></circle>' +
      '<text x="' + X(c.m.cost_per_1k_flows_usd).toFixed(1) + '" y="' + (Y(c.m.accuracy) - 10).toFixed(1) + '" text-anchor="middle" class="lbl">' + esc(lab(c)) + '</text>');
  });
  return '<div class="card" id="xp-trade"><h2>Is the extra cost buying better answers?' + infoI("Each dot is one run: its cost per 1,000 flows across, how often its label matches the reference label up. Up and to the left is better.") + '</h2>' +
    '<p class="rsec-a" id="xp-trade-lede">' + esc(lede) + '</p><svg class="xp-trade" viewBox="0 0 ' + W + ' ' + H + '" role="img" aria-label="' + esc(lede) + '">' + g.join("") + '</svg></div>';
}
function renderVariants(res) {
  var host = $("spanel-variants"), exp = res && res.session && res.session.experiment;
  if (!host || !exp) return;
  if (XP.id !== exp.id) { XP.id = exp.id; XP.runs = null; }
  if (!XP.runs) {
    host.innerHTML = '<div class="card"><p class="muted">Loading the runs of this Size &amp; agents test…</p></div>';
    xpLoad(exp).then(function (runs) { XP.runs = runs; renderVariants(res); });
    return;
  }
  var runs = XP.runs, total = exp.total || runs.length;
  if (RUNSEL.rows && RUNSEL.id === exp.id) runs = runs.filter(function (s) { var v = s.variant || {}; return !RUNSEL.off["s:" + (v.precision || "4bit") + "/" + (+v.agents || 4)]; });
  var cells = xpCells(runs).filter(function (c) { return !RUNSEL.rows || RUNSEL.id !== exp.id || !RUNSEL.off["m:" + c.model]; });
  var done = runs.filter(function (s) { return s.status === "Done" || s.status === "Demo"; }).length;
  var models = cells.reduce(function (a, c) { if (a.indexOf(c.model) < 0) a.push(c.model); return a; }, []);
  var sizes = XP_SIZES.filter(function (p) { return cells.some(function (c) { return c.precision === p; }); });
  var agents = cells.reduce(function (a, c) { if (a.indexOf(c.agents) < 0) a.push(c.agents); return a; }, []).sort(function (a, b) { return a - b; });
  var m = xpMeasure(XP.measure);
  XP.wide = models.length === 1;                    // one model: its chart takes the card's width
  var h = [];
  h.push('<div class="card" id="xp-head"><h2>Model size and number of agents</h2><p class="small muted" style="margin-top:0">' +
    esc(done + " of " + total + " runs finished" + (runs.length < XP.runs.length ? ", " + runs.length + " shown" : "")) + '. Every run used the same flows, the same IDS threshold and the same GPU; only the model size and the number of agents change. ' +
    (done < total ? "Runs still running or waiting appear here as they finish." : "") + '</p>' +
    ((exp.skipped || []).length ? '<p class="small warn-text">Not run: ' + esc(exp.skipped.map(function (x) { return short(x.model) + " at " + (XP_SIZE_LABEL[x.precision] || x.precision); }).join(", ")) + ', which do not fit this GPU\'s memory.</p>' : "") + '</div>');
  h.push('<div class="card" id="xp-changed"><h2>What changed</h2>' + xpChanged(cells, models, sizes, agents) + '</div>');
  h.push(xpEffectCard(cells), xpTradeCard(cells, (res.session || {}).n_flows));
  h.push('<div class="card" id="xp-charts"><h2>' + esc(m[1]) + '</h2><div class="xp-measures" role="group" aria-label="Measure">' +
    XP_MEASURES.map(function (x) { return '<button type="button" class="btn small-btn' + (x[0] === XP.measure ? " primary" : "") + '" data-xp-measure="' + x[0] + '">' + esc(x[1]) + '</button>'; }).join("") + '</div>' +
    '<div class="xp-legend">' + sizes.map(function (p) { return '<span><i style="background:' + XP_COLOR[p] + '"></i>' + XP_SIZE_LABEL[p] + '</span>'; }).join("") +
    '<span>x: number of agents · ' + (m[4] ? "lower is better" : "higher is better") + '</span></div>' +
    '<div class="xp-panels">' + models.map(function (md) { return '<div><h3 style="margin:10px 0 4px">' + esc(nick(md)) + '</h3>' + xpChart(cells, md, sizes, agents, XP.measure) + '</div>'; }).join("") + '</div></div>');
  h.push('<div class="card" id="xp-heat"><h2>Heatmap · ' + esc(m[1]) + '</h2><div class="xp-panels">' + models.map(function (md) { return '<div><h3 style="margin:10px 0 4px">' + esc(nick(md)) + '</h3>' + xpHeat(cells, md, sizes, agents, XP.measure) + '</div>'; }).join("") + '</div></div>');
  h.push('<div class="card" id="xp-table"><div class="row" style="margin-top:0;justify-content:space-between"><h2>Every run</h2><button type="button" class="btn small-btn" id="xp-csv">Download CSV</button></div>' + xpTable(cells, runs) + '</div>');
  host.innerHTML = h.join("");
  host.querySelectorAll("[data-xp-effect]").forEach(function (b) { b.addEventListener("click", function () { XP.effect = b.getAttribute("data-xp-effect"); renderVariants(res); }); });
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
  var W = XP.wide ? 760 : 320, H = XP.wide ? 240 : 190, L = 44, R = 12, T = 12, B = 34;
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
      return '<tr class="muted"><td class="mono">' + esc((s.models || []).map(nick).join(", ")) + '</td><td>' + esc(XP_SIZE_LABEL[v.precision] || "") + '</td><td class="num">' + esc(String(v.agents || "")) + '</td>' +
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
// ---------- every run of the group in every tab, filtered by the run bar (models x setups) ----------
// A run is one model at one setup (model size and number of agents). The run bar hides models or
// setups; cards draw one lane per run, grouped by model (or by setup), and a model x setup matrix
// for single-number readings when the group has more than one model.
var RUNSEL = { id: null, off: {}, by: "model", mx: {}, rows: null };
function setupKey(r) { return r.p + "/" + r.n; }
function setupLabel(r) { return (XP_SIZE_LABEL[r.p] || r.p) + ", " + r.n + " agent" + (r.n === 1 ? "" : "s"); }
function uniqBy(list, f) { var out = []; list.forEach(function (x) { var k = f(x); if (k != null && out.indexOf(k) < 0) out.push(k); }); return out; }
function runSetups(rows) { return uniqBy(rows, setupKey); }
function runModels(rows) { return uniqBy(rows, function (r) { return r.model || null; }); }
function setupColor(r) { var k = runSetups(RUNSEL.rows || [r]).indexOf(setupKey(r)); return "var(--ag-" + ((k < 0 ? 0 : k) % 10 + 1) + ")"; }
function runOn(r) { return !RUNSEL.off["m:" + r.model] && !RUNSEL.off["s:" + setupKey(r)]; }
function selRows(rows) { return (rows || []).filter(runOn); }
function multiModel(rows) { return runModels(rows || []).length > 1; }
function swatch(r) { return '<i class="sw" style="background:' + setupColor(r) + '"></i>'; }
// one lane per run; with more than one model, grouped by model (lanes named by setup) or by setup
function lanes(items, rowOf, laneFn) {
  var rows = items.map(rowOf);
  if (!multiModel(rows)) return items.map(function (it) { return laneFn(it, setupLabel(rowOf(it))); }).join("");
  var by = RUNSEL.by, keys = by === "model" ? runModels(rows) : runSetups(rows);
  return keys.map(function (k) {
    var g = items.filter(function (it) { var r = rowOf(it); return by === "model" ? r.model === k : setupKey(r) === k; });
    if (!g.length) return "";
    var r0 = rowOf(g[0]);
    return '<div class="ac-grp">' + (by === "model" ? esc(nick(k)) : swatch(r0) + esc(setupLabel(r0))) + '</div>' +
      g.map(function (it) { var r = rowOf(it); return laneFn(it, by === "model" ? setupLabel(r) : nick(r.model)); }).join("");
  }).join("");
}
function groupToggle(rows) {
  if (!multiModel(rows)) return "";
  return '<div class="ac-by small"><span class="muted">Group by</span>' + [["model", "Model"], ["setup", "Setup"]].map(function (x) {
    return '<button type="button" class="btn small-btn' + (RUNSEL.by === x[0] ? " primary" : "") + '" data-run-by="' + x[0] + '">' + x[1] + '</button>'; }).join("") + '</div>';
}
// the run bar: one chip per model and per setup, under the tabs
function drawRunBar(all) {
  var bar = $("run-bar");
  if (!bar) { var sub = $("session-subtabs"); if (!sub) return; sub.insertAdjacentHTML("afterend", '<div id="run-bar" class="runbar" role="group" aria-label="Runs shown"></div>'); bar = $("run-bar"); }
  var models = runModels(all), setups = runSetups(all), shown = selRows(all).filter(function (r) { return r.model; }).length, total = all.filter(function (r) { return r.model; }).length;
  var chip = function (key, label, sw, extra) {
    var off = !!RUNSEL.off[key];
    return '<button type="button" class="rchip' + (off ? " off" : "") + '" data-run-toggle="' + esc(key) + '" aria-pressed="' + !off + '">' + (sw || "") + esc(label) + (extra || "") + '</button>';
  };
  bar.hidden = false;
  bar.innerHTML = (models.length > 1 ? '<div class="chiprow"><span class="rb-k">Models</span>' + models.map(function (m) { return chip("m:" + m, nick(m)); }).join("") + '</div>' : "") +
    '<div class="chiprow"><span class="rb-k">Setups</span>' + setups.map(function (k) {
      var r = all.filter(function (x) { return setupKey(x) === k; })[0];
      return chip("s:" + k, setupLabel(r), swatch(r), r.p === "4bit" && r.n === 4 ? ' <span class="rb-std">standard</span>' : "");
    }).join("") + '<span class="rb-n">' + shown + " of " + total + " runs shown" + '</span></div>';
}
// single-number readings: models down, setups across, best outlined, green (best) to red (worst)
function mxGet(r, k) {
  var x = r.res; if (!x) return null;
  var e = (acrossPick(x.per_model, r.model).efficiency || {}).end_to_end || {}, c = acrossPick((x.cost_energy || {}).per_model, r.model);
  var t = acrossPick((x.triage || {}).per_model, r.model), o = acrossPick((x.output_reliability || {}).per_model, r.model), a = (acrossPick(x.per_model, r.model).accuracy || {});
  var mem = acrossPick((x.memory || {}).per_model, r.model), ag = acrossPick((x.agents || {}).per_model, r.model);
  return { mean_latency_s: e.mean_latency_s, p95: e.p95_latency_s, flows_day: e.mean_latency_s ? 86400 / e.mean_latency_s : null,
           total_peak_mb: mem.total_peak_mb != null ? mem.total_peak_mb : e.mean_peak_vram_mb, tokens: e.mean_tokens_per_flow, resent: (ag.overhead || {}).handoff_share_of_total,
           cost: c.cost_per_1k_flows_usd, energy: c.wh_per_flow != null ? c.wh_per_flow * 1000 : null, attack_cost: t.cost_per_attack_caught_usd != null ? t.cost_per_attack_caught_usd * 1000 : null,
           valid: o.valid_rate, accuracy: a.accuracy, missed: t.n_attacks ? t.missed_attacks : null }[k];
}
var MXM = {
  mean_latency_s: ["Time per flow", true, function (v) { return fmtTime(v); }], p95: ["Slowest 5%", true, function (v) { return fmtTime(v); }],
  flows_day: ["Flows a day per GPU", false, function (v) { return fmtNum(Math.round(v)); }], total_peak_mb: ["GPU memory", true, function (v) { return fmtNum(v / 1024, 1) + " GB"; }],
  tokens: ["Tokens per flow", true, function (v) { return fmtNum(v); }], resent: ["Re-sent context", true, function (v) { return fmtPct(v); }],
  cost: ["Cost / 1,000 flows", true, function (v) { return "$" + fmtNum(v, v >= 0.1 ? 2 : 4); }], energy: ["Energy / 1,000 flows", true, function (v) { return fmtNum(v, 0) + " Wh"; }],
  attack_cost: ["Cost / 1,000 attacks caught", true, function (v) { return "$" + fmtNum(v, v >= 0.1 ? 2 : 4); }],
  valid: ["Valid answers", false, function (v) { return fmtPct(v); }], accuracy: ["Label match", false, function (v) { return fmtPct(v); }], missed: ["Attacks missed", true, function (v) { return fmtNum(v); }]
};
function matrixCard(rows, id, title, keys) {
  if (!multiModel(rows)) return "";
  keys = keys.filter(function (k) { return rows.some(function (r) { return mxGet(r, k) != null; }); });
  if (!keys.length) return "";
  var k = keys.indexOf(RUNSEL.mx[id]) >= 0 ? RUNSEL.mx[id] : keys[0], m = MXM[k];
  var models = runModels(rows), setups = runSetups(rows);
  var at = function (md, sk) { return rows.filter(function (r) { return r.model === md && setupKey(r) === sk; })[0]; };
  var vals = rows.map(function (r) { return mxGet(r, k); }).filter(function (v) { return v != null; });
  var best = m[1] ? Math.min.apply(null, vals) : Math.max.apply(null, vals), worst = m[1] ? Math.max.apply(null, vals) : Math.min.apply(null, vals);
  var bestRun = rows.filter(function (r) { return mxGet(r, k) === best; })[0], worstRun = rows.filter(function (r) { return mxGet(r, k) === worst; })[0];
  var lede = vals.length < 2 ? "" : best === worst ? m[0] + ": " + m[2](best) + " in every run." :
    "Best: " + nick(bestRun.model) + " at " + setupLabel(bestRun) + ", " + m[2](best) + ". Worst: " + nick(worstRun.model) + " at " + setupLabel(worstRun) + ", " + m[2](worst) + ".";
  var cell = function (r) {
    var v = r ? mxGet(r, k) : null;
    if (v == null) return '<td class="mx-na">—</td>';
    var f = best === worst ? 0 : Math.abs(v - best) / Math.abs(worst - best);
    return '<td class="' + (v === best && best !== worst ? "mx-best" : "") + '" style="background:color-mix(in srgb, var(--danger-soft) ' + Math.round(100 * f) + '%, var(--success-soft))"' +
      ' title="' + esc(nick(r.model) + ", " + setupLabel(r) + ": " + m[2](v)) + '">' + m[2](v) + '</td>';
  };
  return '<div class="card" id="' + id + '"><h2>' + esc(title) + infoI("One cell for each run: the model down, the model size and number of agents across. Green is better, red worse, and the best is outlined. Hide runs with the run bar above.") + '</h2>' +
    (lede ? '<p class="rsec-a">' + esc(lede) + '</p>' : "") +
    (keys.length > 1 ? '<div class="xp-measures" role="group" aria-label="Measure">' + keys.map(function (x) { return '<button type="button" class="btn small-btn' + (x === k ? " primary" : "") + '" data-mx="' + id + '" data-mx-key="' + x + '">' + esc(MXM[x][0]) + '</button>'; }).join("") + '</div>' : "") +
    '<div class="table-wrap"><table class="mx" id="' + id + '-table"><thead><tr><th>' + esc(m[0]) + '</th>' + setups.map(function (sk) { var r = rows.filter(function (x) { return setupKey(x) === sk; })[0]; return '<th>' + swatch(r) + esc(setupLabel(r)) + '</th>'; }).join("") + '</tr></thead><tbody>' +
    models.map(function (md) { return '<tr><th scope="row">' + esc(nick(md)) + '</th>' + setups.map(function (sk) { return cell(at(md, sk)); }).join("") + '</tr>'; }).join("") + '</tbody></table></div></div>';
}
// Cards that draw one run in detail (a diagram, a breakdown table): a run picker inside the card
// redraws it for another run of the group; hand-offs also get one lane per run on top.
var RUNCARDS = [["agents-handoffs", function (r) { return handoffCard(r); }], ["agents-composition", function (r) { return compositionCard(r); }],
                ["agents-budget", function (r) { return budgetCard(r); }], ["agents-by-class", function (r) { return classAgentCard(r); }],
                ["gpu-timeline", function (r) { GPU_RES = null; return gpuTimelineCard(r); }],
                ["stats-depth", function (r) { return latencyCard(r); }], ["stats-trend", function (r) { return trendCard(r); }],
                ["drivers-card", function (r) { return driversCard(r); }], ["scaling-card", function (r) { return scalingCard(r); }],
                ["svc-memory-card", function (r) { return memoryCard(r); }], ["stats-effects-card", function (r) { return effectsCard(r); }],
                ["svc-samplesize", function (r) { return sampleSizeCard(r); }], ["agents-remove", function (r) { return removeAgentCard(r); }],
                ["agents-timeline-card", fromAgentsTab("agents-timeline-card")],
                ["agents-model-0", fromAgentsTab("agents-model-0")], ["agents-model-1", fromAgentsTab("agents-model-1")],
                ["agents-model-2", fromAgentsTab("agents-model-2")], ["agents-model-3", fromAgentsTab("agents-model-3")],
                ["rel-card", function (r) { return reliabilityCard(r); }], ["rel-ids", function (r) { return idsCard(r); }], ["rel-triage", function (r) { return triageCard(r); }],
                ["rel-consistency", function (r) { return consistencyCard(r); }], ["rel-agreement", function (r) { return agreementCard(r); }], ["rel-failures", function (r) { return failureCard(r); }],
                ["rel-workload", function (r) { return workloadCard(r); }], ["rel-accuracy-stats", function (r) { return accuracyStatsCard(r); }],
                ["rel-confusion", function (r) { return confusionCard(r); }], ["rel-soc", function (r) { return socCard(r); }],
                ["svc-stage3", function (r) { return recContextTab(r); }],
                ["cap-card", function (r) { return capacityCard(r); }], ["cold-start", function (r) { return coldStartCard(r); }]];
function fromAgentsTab(id) {             // one card of Agent Analysis, drawn for another run
  return function (r) { var d = document.createElement("div"); d.innerHTML = agentsTab(r); var c = d.querySelector("#" + id); return c ? c.outerHTML : ""; };
}
var PICKRUNS = { runs: [], of: {} };
function addRunPick(id) {                 // the picker under a detail card's heading (also after the card redraws itself)
  var el = $(id), runs = PICKRUNS.runs, h2 = el && el.querySelector("h2");
  if (!h2 || runs.length < 2) return;   // (a form: the picker goes under its heading too)
  var old = el.querySelector(".run-pick"); if (old) old.remove();
  var pick = pickedRun(runs);
  h2.insertAdjacentHTML("afterend", (id === "agents-handoffs" ? handoffLanes(selRows(RUNSEL.rows)) : "") + '<div class="run-pick" role="group" aria-label="Run shown"><span class="small muted">Run</span>' + runs.map(function (sid) {
    var x = PICKRUNS.of[sid];
    return '<button type="button" class="rchip' + (sid === pick ? " on" : "") + '" data-pick-card="' + id + '" data-pick-run="' + esc(sid) + '" aria-pressed="' + (sid === pick) + '">' + swatch(x) + esc(setupLabel(x)) + '</button>';
  }).join("") + '</div>');
}
// one picked run for every detail card of the page: the opened run while it is selected, else the first selected
var PICK = { run: null };
function pickedRun(runs) { return runs.indexOf(PICK.run) >= 0 ? PICK.run : runs.indexOf(SESSION.id) >= 0 ? SESSION.id : runs[0]; }
function asReport(card) {             // the same treatment reportify gives a card: its question as the heading, its description on (i)
  var h2 = card.querySelector("h2");
  if (!h2) return;
  var title = (h2.firstChild && h2.firstChild.nodeType === 3 ? h2.firstChild.nodeValue : h2.textContent).trim(), dsc = h2.nextElementSibling;
  var tip = dsc && dsc.tagName === "P" && dsc.classList.contains("muted") && !dsc.querySelector("a, input, button, select") ? dsc.textContent.replace(/\s+/g, " ").trim() : "";
  if (tip) dsc.remove();
  h2.textContent = card.classList.contains("agents-model") ? nick(title) + ": where does the time go?" : typeof sectionQ === "function" ? sectionQ(title, {}) : title;
  if (tip) h2.insertAdjacentHTML("beforeend", infoI(tip));
  card.classList.add("rsec");
}
function handoffLanes(rows) {
  var items = rows.map(function (r) {
    var g = r.res && window.INSIGHTS ? INSIGHTS.handoffGraph(r.res) : null, m = g ? acrossPick(g.per_model, r.model) : {};
    return { r: r, v: r.res ? (r.n === 1 ? 0 : m.resent_tokens) : null };
  });
  var ok = items.filter(function (it) { return it.v != null; });
  if (ok.length < 2) return "";
  var max = Math.max.apply(null, ok.map(function (it) { return it.v; }).concat([1e-9]));
  var lo = ok.slice().sort(function (a, b) { return a.v - b.v; })[0], hi = ok.slice().sort(function (a, b) { return b.v - a.v; })[0];
  var nm = function (r) { return (multiModel(rows) ? nick(r.model) + ", " : "") + setupLabel(r); };
  return '<p class="rsec-a">' + esc("Re-sent per flow: " + fmtNum(lo.v, 0) + " tokens with " + nm(lo.r) + ", " + fmtNum(hi.v, 0) + " with " + nm(hi.r) + ".") + '</p>' +
    '<div class="across"><div class="ac-rows">' + lanes(items, function (it) { return it.r; }, function (it, name) {
      return '<div class="ac-row' + (it.r.me ? " me" : "") + '"><span><b>' + swatch(it.r) + esc(name) + '</b></span>' + (it.v != null ? acrossBar(100 * it.v / max, it.r.me, fmtNum(it.v, 0) + " tokens") : '<span></span><span class="num small muted">—</span>') + '</div>';
    }) + '</div></div>';
}
function drawRunCards(rows) {
  var runs = uniqBy(rows.filter(function (r) { return r.res; }), function (r) { return r.id; });
  if (runs.length < 2) return;
  var resOf = {};
  rows.forEach(function (r) { if (r.res) resOf[r.id] = r; });
  RUNCARDS.forEach(function (c) {
    var id = c[0];
    if (!$(id)) return;
    var pick = pickedRun(runs), r = resOf[pick], rate = id === "cap-card" && $("cap-rate") ? $("cap-rate").value : null;
    if (typeof setAgentSlots === "function") setAgentSlots(r.res);
    var html = c[1](r.res);
    if (typeof setAgentSlots === "function") setAgentSlots(SESSION.res);
    if (!html) { $(id).innerHTML = '<h2>' + esc($(id).querySelector("h2") ? $(id).querySelector("h2").textContent : "") + '</h2><p class="muted small">Not measured in this run.</p>'; }
    else { var small = $(id).hasAttribute("data-small"), was = $(id).hidden; $(id).outerHTML = html; asReport($(id)); if (small) { $(id).setAttribute("data-small", ""); $(id).hidden = was; } }
    PICKRUNS = { runs: runs, of: resOf };
    addRunPick(id);
    if (id === "agents-timeline-card" && typeof wireAgents === "function") wireAgents(r.res);
    if (id === "cap-card" && typeof wireCapacity === "function") { if (rate && $("cap-rate")) $("cap-rate").value = rate; wireCapacity(r.res); }
    addExports($(id).parentNode);
  });
  if (typeof wireLineCharts === "function") wireLineCharts();
  // the flow explorer: the picked run's flows; the embedded analysis views: the picked run's page
  PICKRUNS = { runs: runs, of: resOf };
  var fp = pickedRun(runs);
  if ($("flows-card")) { addRunPick("flows-card"); if (typeof loadFlows === "function" && FLOWS.id && FLOWS.id !== fp) loadFlows(fp); }
  drawEmbedPick();
  if ($("dh-form")) {                // the limits check: the picked run's numbers; check again if it was checked
    var was = DH.sid || SESSION.id;
    DH.sid = fp; addRunPick("dh-form"); if (DH.pdf) DH.pdf();
    var out = $("dh-result"); if (was !== fp && out && out.innerHTML.trim() && $("dh-form").requestSubmit) $("dh-form").requestSubmit();
  }
}
function drawEmbedPick() {
  var host = $("embed-host");
  if (!host) return;
  var box = $("embed-pick");
  if (!box) { host.insertAdjacentHTML("beforebegin", '<div id="embed-pick" class="card flat" hidden><h2>Views from the analysis page</h2></div>'); box = $("embed-pick"); }
  var runs = PICKRUNS.runs || [];
  box.hidden = host.hidden || runs.length < 2;
  if (box.hidden) return;
  addRunPick("embed-pick");
  switchEmbed(pickedRun(runs));
}
function switchEmbed(sid) {
  var f = $("analysis-frame");
  if (!f || typeof analysisSrc !== "function" || f.getAttribute("data-session") === sid) return;
  EMBED.loaded = false;
  f.setAttribute("data-session", sid);
  f.src = analysisSrc(sid, EMBED.parts);
}
document.addEventListener("click", function (ev) {
  var t = ev.target.closest && ev.target.closest("[data-pick-card]");
  if (!t || !RUNSEL.rows) return;
  PICK.run = t.getAttribute("data-pick-run");        // every detail card on every tab follows
  drawRunCards(selRows(RUNSEL.rows));
});
// draw every card that compares the runs, with the run bar's selection
function renderAcross() {
  var all = RUNSEL.rows;
  if (!all || SESSION.id == null) return;
  drawRunBar(all);
  var rows = selRows(all);
  [["agents", acrossAgents, ["mean_latency_s", "tokens", "resent"], "Every run: time and tokens"],
   ["performance", acrossPerformance, ["mean_latency_s", "p95", "flows_day"], "Every run: how fast"],
   ["reliability", acrossReliability, ["missed", "valid", "accuracy"], "Every run: answers"],
   ["cost", null, ["cost", "attack_cost", "energy"], "Every run: cost and energy"]].forEach(function (k) {
    var host = $("across-" + k[0]);
    if (host) { host.innerHTML = matrixCard(rows, "mx-" + k[0], k[3], k[2]) + (rows.length > 1 && k[1] ? k[1](rows) : ""); addExports(host); }
  });
  acrossSwap("cost-runs", runCostCard(rows));
  groupPage(rows);
  if ($("fit-card")) { acrossSwap("fit-card", fitCard(SESSION.res, rows)); if ($("fit-card")) asReport($("fit-card")); }
  if (typeof PROJ !== "undefined" && PROJ.draw) { PROJ.list = rows; PROJ.draw(); }
  if (typeof PRICES !== "undefined" && PRICES.out) { PRICES.list = rows; PRICES.out(); }
  if (multiModel(rows) && $("svc-changed-host")) {
    $("svc-changed-host").innerHTML = matrixCard(rows, "mx-overview", "Every run at a glance", ["mean_latency_s", "total_peak_mb", "cost", "missed", "valid", "accuracy"]);
    addExports($("svc-changed-host"));
  }
  acrossSwap("rel-outcome", outcomeCard(rows));
  acrossSwap("rel-classes", classCard(rows));
  acrossSwap("perf-gpus", gpuNeedCard(rows, true));
  var ac = agentCountCard(rows);
  if (ac) { var old = $("agents-remove"); if (old) old.remove(); if ($("agents-count")) acrossSwap("agents-count", ac); else { var h = $("across-agents"); if (h) h.insertAdjacentHTML("afterend", ac); } }
  drawRunCards(rows);
  if ($("rec-group") && typeof REC !== "undefined" && REC.runs) $("rec-group").innerHTML = recGroupHtml(SESSION.res, REC.runs);
  if ($("spanel-variants") && !$("spanel-variants").hidden) renderVariants(SESSION.res);
}
// ---------- a group page: the headlines, Overview findings and the runs table from the selected runs ----------
function groupExt(rows, k) {
  var l = rows.filter(function (r) { return mxGet(r, k) != null; }).sort(function (a, b) { return MXM[k][1] ? mxGet(a, k) - mxGet(b, k) : mxGet(b, k) - mxGet(a, k); });
  if (l.length < 2) return null;
  var b = l[0], w = l[l.length - 1], f = MXM[k][2];
  return { best: runName(b), worst: runName(w), bv: f(mxGet(b, k)), wv: f(mxGet(w, k)), tie: f(mxGet(b, k)) === f(mxGet(w, k)), lo: mxGet(w, k) };
}
// ---------- Best for triage: the triage gate first, then SAW efficiency (2026-12-02 design) ----------
function gateResult(rows) {
  var limits = null;
  var cells = rows.filter(function (r) { return r.res; }).map(function (r) {
    var x = r.res, t = acrossPick((x.triage || {}).per_model, r.model), o = acrossPick((x.output_reliability || {}).per_model, r.model), pm = acrossPick(x.per_model, r.model);
    if (!limits && (x.triage || {}).gate) limits = x.triage.gate;
    return { key: r, missed: t.missed_attacks, n_attacks: t.n_attacks, fe: t.false_escalations, n_benign: t.n_benign, valid_rate: o.valid_rate,
      n_flows: (x.session || {}).n_flows, saw: (pm.saw_efficiency_only || pm.saw || {}).composite_100, latency: mxGet(r, "mean_latency_s") };
  });
  return limits && typeof INSIGHTS !== "undefined" && INSIGHTS.triageGate ? INSIGHTS.triageGate(cells, limits) : null;
}
var GATE_LABEL = { missed: "attacks missed", fe: "benign escalated", valid: "usable answers" };
function gatePct(v) { return v == null ? "—" : (Math.round(v * 1000) / 10) + "%"; }
function gateAway(n) { return n + " alert" + (n === 1 ? "" : "s") + " away"; }
function gateHead(g) { return g.best ? runName(g.best.key) + " is the best setup for triage" : "No setup meets the triage gate"; }
function gateWhy(g) {
  var caught = function (r) { return (r.n_attacks - r.missed) + " of " + r.n_attacks + " attacks"; };
  if (g.best) {
    var b = g.best;
    return (g.pass.length > 1 ? "Meets every triage limit and is the most efficient of the " + g.pass.length + " setups that do. " : "Meets every triage limit, the only setup that does. ") +
      "Catches " + caught(b) + ", " + fmtTime(b.latency) + " per flow.";
  }
  var c = g.closest, ck = c.checks, miss = [];
  if (!ck.missed.ok) miss.push("misses " + c.missed + " of " + c.n_attacks + " attacks");
  if (!ck.fe.ok) miss.push("escalated " + c.fe + " of " + c.n_benign + " benign alerts");
  if (!ck.valid.ok) miss.push("usable answers " + gatePct(c.valid_rate));
  var what = (ck.missed.ok && !ck.missed.na ? "Catches " + caught(c) + " but " : "") + miss.join(" and ");
  return "Closest: " + runName(c.key) + ". " + what.charAt(0).toUpperCase() + what.slice(1) + ". " +
    (c.away === 1 ? "One alert away from passing." : gateAway(c.away) + " from passing.");
}
function gateCard(g) {
  var L = g.limits, rows = g.rows, top = g.best || g.closest;
  var chips = (g.best ? '<span class="chip ok">Passes the triage gate</span>' : '<span class="chip bad">0 of ' + rows.length + ' setups pass</span>') +
    (top.saw != null ? '<span class="chip">SAW efficiency ' + Math.round(top.saw) + '</span>' : "") +
    (g.best ? '<span class="chip">' + g.pass.length + ' of ' + rows.length + ' setups pass</span>' : "") +
    (g.few_benign ? '<span class="chip warn">Only ' + g.n_benign + ' benign alert' + (g.n_benign === 1 ? "" : "s") + '</span>' : "") +
    (g.small ? '<span class="chip warn">Small sample (' + g.n_flows + ' flows), the gate needs ' + INSIGHTS.SMALL_N + ' to be firm</span>' : "");
  var li = function (r, right) { return '<li>' + swatch(r.key) + '<span>' + esc(runName(r.key)) + '</span>' + right + '</li>'; };
  var stage2 = rows.map(function (r) {
    return li(r, r.pass ? '<span class="why-ok">passes</span>' : '<span class="why-x">' + esc(r.failed.map(function (f) { return GATE_LABEL[f]; }).join(", ")) + '</span>');
  }).join("");
  var stage3 = g.best
    ? '<div class="gate-stage" id="svc-gate-pick"><span class="lbl">3. Most efficient that passes</span><span class="big">' + esc(runName(g.best.key)) + '</span><ul><li class="muted">SAW efficiency ' + Math.round(g.best.saw) +
      (g.also ? '. Next: ' + esc(runName(g.also.key)) + ', SAW ' + Math.round(g.also.saw) : "") + '.</li></ul></div>'
    : '<div class="gate-stage gate-none" id="svc-gate-pick"><span class="lbl">3. Most efficient that passes</span><span class="big muted">None</span><ul><li class="muted">Closest instead: ' + esc(runName(g.closest.key)) +
      (g.closest.saw != null ? ', SAW ' + Math.round(g.closest.saw) : "") + '.' + (g.also ? ' Also ' + gateAway(g.also.away) + ': ' + esc(runName(g.also.key)) + (g.also.saw != null ? ', SAW ' + Math.round(g.also.saw) : "") + '.' : "") + '</li></ul></div>';
  var cell = function (c, txt) { return '<td><span class="gate-ck ' + (c.na ? "na" : c.ok ? "ok" : "no") + '">' + (c.na ? "nothing to check" : c.ok ? "meets" : "misses") + '</span>' + (c.na ? "" : txt) + '</td>'; };
  var table = '<div class="table-wrap"><table id="svc-gate-table"><thead><tr><th>Setup</th><th>Attacks missed<span class="lim">at most ' + gatePct(L.missed) + '</span></th>' +
    '<th>Benign escalated<span class="lim">at most ' + gatePct(L.fe) + '</span></th><th>Usable answers<span class="lim">at least ' + gatePct(L.valid) + '</span></th><th>Gate</th><th>SAW efficiency</th></tr></thead><tbody>' +
    rows.map(function (r) {
      var k = r.checks, isTop = r === top;
      return '<tr' + (isTop ? ' class="gate-top"' : "") + '><td>' + swatch(r.key) + esc(runName(r.key)) + (isTop ? ' <span class="chip gate-tag ' + (g.best ? "ok" : "warn") + '">' + (g.best ? "best" : "closest") + '</span>' : "") + '</td>' +
        cell(k.missed, r.missed + " of " + r.n_attacks) + cell(k.fe, r.fe + " of " + r.n_benign) + cell(k.valid, gatePct(r.valid_rate)) +
        '<td>' + (r.pass ? '<span class="gate-ck ok">passes</span>' : '<span class="muted">' + gateAway(r.away) + '</span>') + '</td>' +
        '<td><span class="db"><span class="t"><i style="width:' + Math.max(2, Math.min(100, r.saw || 0)).toFixed(1) + '%"></i></span><span class="num">' + (r.saw == null ? "—" : Math.round(r.saw)) + '</span></span></td></tr>';
    }).join("") + '</tbody></table></div>';
  return '<div class="card rsec" id="svc-gate"><h2>Best for triage' + infoI("A setup must meet every limit of the triage gate to be recommended: attacks missed at most " + gatePct(L.missed) + ", benign alerts escalated at most " + gatePct(L.fe) +
      ", usable answers at least " + gatePct(L.valid) + ". The limits are Tier-2 analyst level from published research (SIR-Bench), lower end. The SAW efficiency score (latency, GPU memory, tokens against fixed targets) then ranks the setups that pass. If none pass, the closest is the one the fewest alerts away from passing, then the higher SAW score.") + '</h2>' +
    '<p class="gate-why" id="svc-gate-why">' + esc(gateWhy(g)) + '</p><div class="chips">' + chips + '</div>' +
    '<div class="gate-funnel"><div class="gate-stage"><span class="lbl">1. Setups tested</span><span class="big">' + rows.length + '</span><ul>' + rows.map(function (r) { return li(r, ""); }).join("") + '</ul></div>' +
    '<div class="gate-stage"><span class="lbl">2. Meet the triage gate</span><span class="big">' + g.pass.length + '</span><ul>' + stage2 + '</ul></div>' + stage3 + '</div>' + table + '</div>';
}
function groupHeads(rows) {
  var t = groupExt(rows, "mean_latency_s"), c = groupExt(rows, "cost"), m = groupExt(rows, "missed"), v = groupExt(rows, "valid"), k = groupExt(rows, "tokens");
  var n = rows.filter(function (r) { return r.res; }).length;
  var top = !t ? "" : c && !c.tie && c.best === t.best ? t.best + " is the fastest and cheapest of " + n + " runs" : t.tie ? "Every run takes " + t.bv + " per flow" :
    t.best + " is the fastest of " + n + " runs" + (c && !c.tie ? ", " + c.best + " the cheapest" : "");
  var g = gateResult(rows);
  if (g) top = gateHead(g);                  // the triage gate first, then efficiency (not speed alone)
  var two = function (x, a, b, unit) { return x.tie ? "" : a + ": " + x.best + ", " + x.bv + unit + ". " + b + ": " + x.worst + ", " + x.wv; };
  return {
    overview: top, recommendations: top,
    performance: t ? (t.tie ? "Every run takes " + t.bv + " per flow" : two(t, "Fastest", "Slowest", " per flow")) : "",
    reliability: m && !m.tie ? two(m, "Fewest attacks missed", "Most", "") : m ? "Every run misses " + m.bv + " attack" + (m.bv === "1" ? "" : "s") : v && !v.tie ? two(v, "Most valid answers", "Fewest", "") : "",
    agents: k ? (k.tie ? "Every run uses " + k.bv + " tokens per flow" : two(k, "Fewest tokens per flow", "Most", "")) : "",
    cost: c ? (c.tie ? "Every run costs " + c.bv + " per 1,000 flows" : two(c, "Cheapest", "Most expensive", " per 1,000 flows")) : ""
  };
}
function groupFindings(rows) {
  var out = [], g = gateResult(rows);
  if (g) out.push(["gate", g.best ? g.pass.length + " of " + g.rows.length + " setups meet the triage gate. " + runName(g.best.key) + " is the most efficient of them."
    : "No setup meets the triage gate. " + runName(g.closest.key) + (g.also ? " and " + runName(g.also.key) + " are each " : " is ") + gateAway(g.closest.away) + "."]);
  var add = function (k, a, b, unit) { var x = groupExt(rows, k); if (x && !x.tie) out.push([k, a + ": " + x.best + ", " + x.bv + unit + ". " + b + ": " + x.worst + ", " + x.wv + "."]); };
  add("mean_latency_s", "Fastest", "Slowest", " per flow");
  add("cost", "Cheapest", "Most expensive", " per 1,000 flows");
  add("accuracy", "Best label match", "Lowest", "");
  add("missed", "Fewest attacks missed", "Most", "");
  add("total_peak_mb", "Least GPU memory", "Most", "");
  var v = groupExt(rows, "valid"); if (v && v.lo < 0.999) out.push(["valid", "Fewest valid answers: " + v.worst + ", " + v.wv + "."]);
  var cells = rows.filter(function (r) { return r.res; }).map(function (r) {
    return { model: r.model, precision: r.p, agents: r.n, m: { mean_latency_s: mxGet(r, "mean_latency_s"), total_peak_mb: mxGet(r, "total_peak_mb"), cost_per_1k_flows_usd: mxGet(r, "cost"), accuracy: mxGet(r, "accuracy") } };
  });
  var e = xpEffects(cells, "mean_latency_s"); if (e) out.push(["effect", e.lede]);
  return out;
}
var GROUP_KEYS = ["mean_latency_s", "total_peak_mb", "cost", "valid", "accuracy", "missed"];
function groupRunsCard(rows) {
  var keys = GROUP_KEYS.filter(function (k) { return rows.filter(function (r) { return mxGet(r, k) != null; }).length; });
  var ext = {};
  keys.forEach(function (k) {
    var vals = rows.map(function (r) { return mxGet(r, k); }).filter(function (v) { return v != null; });
    ext[k] = { best: MXM[k][1] ? Math.min.apply(null, vals) : Math.max.apply(null, vals), worst: MXM[k][1] ? Math.max.apply(null, vals) : Math.min.apply(null, vals), max: Math.max.apply(null, vals.concat([1e-9])) };
  });
  var pct = function (k) { return k === "valid" || k === "accuracy"; };
  return '<div class="card" id="svc-group"><h2>The ' + rows.length + ' runs' + infoI("The same alerts on the same GPU, only the model size and the number of agents change. Green marks the best value in each column. Bars are relative to the largest value. Hide runs with the run bar above.") + '</h2>' +
    '<div class="table-wrap"><table id="svc-group-table"><thead><tr><th>Run</th>' + keys.map(function (k) { return '<th' + (pct(k) || k === "missed" ? ' class="num"' : "") + '>' + esc(MXM[k][0]) + '</th>'; }).join("") + '</tr></thead><tbody>' +
    rows.map(function (r) {
      return '<tr><td>' + swatch(r) + esc(setupLabel(r)) + (r.p === "4bit" && r.n === 4 ? ' <span class="chip std">standard</span>' : "") + (r.res ? "" : ' <span class="muted small">' + esc(String(r.status || "not finished").toLowerCase()) + '</span>') + '</td>' +
        keys.map(function (k) {
          var v = mxGet(r, k), e = ext[k], txt = v == null ? "—" : MXM[k][2](v), b = v != null && v === e.best && e.best !== e.worst ? ' class="best"' : "";
          if (pct(k) || k === "missed") return '<td class="num"><span' + b + '>' + txt + '</span></td>';
          return '<td><span class="db"><span class="t"><i style="width:' + (v == null ? 0 : Math.max(2, 100 * v / e.max)).toFixed(1) + '%"></i></span><span class="num"><span' + b + '>' + txt + '</span></span></span></td>';
        }).join("") + '</tr>';
    }).join("") + '</tbody></table></div>' +
    '<div class="actions"><a class="btn" href="#/session/' + enc(SESSION.id) + '/variants">Size &amp; agents</a></div></div>';
}
// the main result of a group: its runs (setups) on the Balanced score, the same rule as one session's
function groupBalance(rows) {
  var g = gateResult(rows), done = rows.filter(function (r) { return r.res; });
  if (!done.length) return null;
  var list = done.map(function (r) {
    var b = INSIGHTS.balanceRows(r.res).filter(function (x) { return INSIGHTS.bare(x.key) === INSIGHTS.bare(r.model); })[0] || {};
    return Object.assign({}, b, { key: r, name: runName(r), gate: g ? g.rows.filter(function (x) { return x.key === r; })[0] || null : null });
  });
  return INSIGHTS.balanceView(list, { noun: "setup", limits: g && g.limits, n_flows: (done[0].res.session || {}).n_flows,
    not_ranked: done.some(function (r) { return INSIGHTS.wrongClasses(r.res); }) });
}
function groupPage(rows) {
  if (typeof drawBalance === "function") drawBalance(groupBalance(rows));
  var heads = groupHeads(rows);
  ["ranking", "reliability", "performance", "agents", "cost", "recommendations"].forEach(function (t) {
    var box = document.querySelector('#spanel-' + t + ' .takeaway[data-summary="' + t + '"]');
    if (!box || (t === "ranking" && multiModel(rows))) return;      // a multi-model run still ranks its models
    var l = box.querySelector(".tk-list"); if (l) l.remove();          // the opened run's models: not this page's subject
    box.hidden = !heads[t];
    if (heads[t]) box.querySelector(".tk-h").textContent = heads[t];
  });
  // Overview: the group, not the opened run
  if ($("svc-headline")) $("svc-headline").textContent = heads.overview || "The " + rows.length + " runs";
  ["svc-tiles", "svc-scores", "svc-full-verdict", "svc-verdict-note", "svc-gate-line", "svc-findings", "svc-rep-line"].forEach(function (id) { if ($(id)) $(id).hidden = true; });
  var f = groupFindings(rows), box = $("svc-group-findings");
  if (!box && $("svc-changed-host")) { $("svc-changed-host").insertAdjacentHTML("beforebegin", '<div class="card rsec" id="svc-group-findings"><h2>Key findings</h2><ul class="findings"></ul></div>'); box = $("svc-group-findings"); }
  var g = gateResult(rows), gc = $("svc-gate");
  if (g) { if (gc) gc.outerHTML = gateCard(g); else if (box) box.insertAdjacentHTML("beforebegin", gateCard(g)); else if ($("svc-changed-host")) $("svc-changed-host").insertAdjacentHTML("beforebegin", gateCard(g)); }
  else if (gc) gc.remove();
  if (box) { box.hidden = !f.length; box.querySelector("ul").innerHTML = f.map(function (x) { return '<li data-finding="' + x[0] + '">' + esc(x[1]) + '</li>'; }).join(""); }
  if (!multiModel(rows) && $("svc-changed-host")) { $("svc-changed-host").innerHTML = groupRunsCard(rows); addExports($("svc-changed-host")); }
}
document.addEventListener("click", function (ev) {
  var t = ev.target.closest && ev.target.closest("[data-run-toggle], [data-run-by], [data-mx-key]");
  if (!t || !RUNSEL.rows) return;
  if (t.hasAttribute("data-run-toggle")) {
    var key = t.getAttribute("data-run-toggle");
    RUNSEL.off[key] = !RUNSEL.off[key];
    if (!selRows(RUNSEL.rows).some(function (r) { return r.model; })) RUNSEL.off[key] = false;      // never hide every run
  } else if (t.hasAttribute("data-run-by")) RUNSEL.by = t.getAttribute("data-run-by");
  else RUNSEL.mx[t.getAttribute("data-mx")] = t.getAttribute("data-mx-key");
  try { sessionStorage.setItem("agentmeter.runsel." + RUNSEL.id, JSON.stringify({ off: RUNSEL.off, by: RUNSEL.by, mx: RUNSEL.mx })); } catch (e) { /* not remembered */ }
  renderAcross();
});
function acrossPick(list, model, key) { return (list || []).filter(function (x) { return x[key || "model"] === model; })[0] || {}; }
function acrossRowHead(r, tab, name) {
  return '<b>' + swatch(r) + esc(name || r.label) + '</b><span class="small muted" style="display:block">' + (r.me ? "this run" : r.res ? '<a href="#/session/' + enc(r.id) + '/' + tab + '">open</a>' : esc(String(r.status || "not finished").toLowerCase())) + '</span>';
}
function acrossBar(w, me, txt) {
  return '<span class="ac-track" aria-hidden="true"><i style="width:' + Math.max(0, Math.min(100, w)).toFixed(1) + '%' + (me ? ";background:var(--accent)" : "") + '"></i></span><span class="num small">' + txt + '</span>';
}
function acrossCard(title, lede, body) {
  return '<div class="card across" id="across-card"><h2>' + title + '</h2>' + (lede ? '<p class="rsec-a">' + esc(lede) + '</p>' : "") + body + '</div>';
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
  var bars = lanes(data, function (d) { return d.r; }, function (d, name) {
    var seg = d.ags.map(function (a) {
      return '<i style="width:' + (100 * (a.s || 0) / max).toFixed(2) + '%;background:' + acrossColor(a.agent) + '" title="' + esc(acrossTitle(a.agent) + " " + fmtTime(a.s)) + '"></i>';
    }).join("");
    return '<div class="ac-row' + (d.r.me ? " me" : "") + '"><span>' + acrossRowHead(d.r, "agents", name) + '</span><span class="ac-stack">' + seg + '</span><span class="num small">' + (d.r.res ? fmtTime(d.total) : "—") + '</span></div>';
  });
  var seen = []; done.forEach(function (d) { d.ags.forEach(function (a) { if (seen.indexOf(a.agent) < 0) seen.push(a.agent); }); });
  seen.sort(function (a, b) { return (ACROSS_COLOR[a] || 0) - (ACROSS_COLOR[b] || 0); });
  var legend = '<div class="legend">' + seen.map(function (a) { return '<span style="--c:' + acrossColor(a) + '">' + esc(acrossTitle(a)) + '</span>'; }).join("") + '</div>';
  var table = '<div class="table-wrap"><table id="across-agents-table"><thead><tr><th>Run</th><th class="num">Agents</th><th class="num">Time per flow</th><th>Slowest step</th><th class="num">Tokens per flow</th><th class="num">Re-sent context</th></tr></thead><tbody>' +
    data.map(function (d) {
      return '<tr' + (d.r.me ? ' class="me"' : "") + '><td>' + esc(d.r.label) + (d.r.me ? ' <span class="muted small">(this run)</span>' : "") + '</td><td class="num">' + d.r.n + '</td><td class="num">' + (d.r.res ? fmtTime(d.total) : "—") +
        '</td><td>' + (d.top ? esc(acrossTitle(d.top.agent)) + ', ' + fmtPct(d.top.share) : "—") + '</td><td class="num">' + (d.tokens != null ? fmtNum(d.tokens) : "—") + '</td><td class="num">' + (d.resent != null ? fmtPct(d.resent) : "—") + '</td></tr>';
    }).join("") + '</tbody></table></div>';
  return acrossCard("Across the " + rows.length + " runs: where does the time go?", lede, groupToggle(rows) + '<div class="ac-rows">' + bars + '</div>' + legend + table);
}
function acrossMetric(rows, tab, title, get, fmt, ledeOf) {
  var vals = rows.map(function (r) { return r.res ? get(r) : null; });
  var max = Math.max.apply(null, vals.map(function (v) { return v && v.bar != null ? v.bar : 0; }).concat([1e-9]));
  var items = rows.map(function (r, i) { return { r: r, v: vals[i] }; });
  return acrossCard(title, ledeOf(rows, vals), groupToggle(rows) + '<div class="ac-rows">' + lanes(items, function (it) { return it.r; }, function (it, name) {
    var r = it.r, v = it.v;
    return '<div class="ac-row' + (r.me ? " me" : "") + '"><span>' + acrossRowHead(r, tab, name) + '</span>' + (v ? acrossBar(100 * (v.bar || 0) / max, r.me, fmt(v)) : '<span></span><span class="num small muted">—</span>') + '</div>';
  }) + '</div>');
}
function acrossPair(rows, vals) {        // the run with the fewest agents (smallest size) against the one with the most
  var ok = rows.map(function (r, i) { return { r: r, v: vals[i] }; }).filter(function (x) { return x.v; });
  return ok.length > 1 ? [ok[0], ok[ok.length - 1]] : null;
}
function acrossPerformance(rows) {
  var lim = (typeof userLimits === "function" && userLimits().max_p95_latency_s) || 10;
  var data = rows.map(function (r) { var e = r.res ? (acrossPick(r.res.per_model, r.model).efficiency || {}).end_to_end || {} : {}; return { r: r, mean: e.mean_latency_s, p95: e.p95_latency_s }; });
  var ok = data.filter(function (d) { return d.mean != null; });
  if (!ok.length) return "";
  var top = Math.max.apply(null, ok.map(function (d) { return d.p95 != null ? d.p95 : d.mean; }));
  var showLim = lim <= top * 3, scale = (showLim ? Math.max(top, lim) : top) * 1.08;
  var under = ok.filter(function (d) { return (d.p95 != null ? d.p95 : d.mean) <= lim; });
  var limT = (+lim.toFixed(2)) + " s";
  var lede = !showLim ? "Every run stays far under " + limT + " on its slowest flows." :
    under.length === ok.length ? "Every run stays under " + limT + " on its slowest flows." :
    !under.length ? "No run stays under " + limT + " on its slowest flows." :
    "Only " + andJoin(under.map(function (d) { return d.r.label; })) + " stay" + (under.length === 1 ? "s" : "") + " under " + limT + " on the slowest flows.";
  var pc = function (v) { return (100 * v / scale).toFixed(1); };
  return acrossCard("Fast enough?" + infoI("Dot: the average time per flow. Bar end: the slowest 5% of flows (p95). Dashed line: your p95 limit (Recommendations, Your limits), 10 s when none is set."), lede,
    groupToggle(rows) + '<div class="ac-rows">' + lanes(data, function (d) { return d.r; }, function (d, name) {
      return '<div class="ac-row' + (d.r.me ? " me" : "") + '"><span>' + acrossRowHead(d.r, "performance", name) + '</span>' + (d.mean == null ? '<span></span>' :
        '<span class="rng"><span class="rg-ax"></span>' + (d.p95 != null ? '<span class="rg-bar" style="left:' + pc(d.mean) + '%;width:' + (pc(d.p95) - pc(d.mean)).toFixed(1) + '%"></span><span class="rg-p95" style="left:' + pc(d.p95) + '%"></span>' : "") +
        '<span class="rg-dot" style="left:' + pc(d.mean) + '%"></span>' + (showLim ? '<span class="rg-lim" style="left:' + pc(lim) + '%"></span>' : "") + '</span>') +
        '<span class="num small">' + (d.mean == null ? "—" : fmtTime(d.mean) + (d.p95 != null ? " / " + fmtTime(d.p95) : "")) + '</span></div>';
    }) + '</div>');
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
  }, function (v) { return (v.usd != null ? money(v.usd) + " / 1,000" : "") + (v.wh != null ? (v.usd != null ? " · " : "") + fmtNum(v.wh, 0) + " Wh / 1,000" : ""); }, function (rows, vals) {
    var pr = acrossPair(rows, vals); if (!pr || pr[0].v.usd == null || pr[1].v.usd == null) return "";
    var c = pr[0].v.usd <= pr[1].v.usd ? pr[0] : pr[1], d = c === pr[0] ? pr[1] : pr[0];
    return d.r.label + " costs " + acrossX(d.v.usd, c.v.usd) + " more per 1,000 flows than " + c.r.label + ", " + money(d.v.usd) + " against " + money(c.v.usd) + ", on the same GPU.";
  });
}
// the session's own cards, redrawn with one entry per run of the group
function acrossSwap(id, html) { var el = $(id); if (el && html) { el.outerHTML = html; addExports($(id) ? $(id).parentNode : document); } }
function wireAcross(res, job) {
  var id = job.job_id, exp = res.session.experiment;
  acrossLoad(res, job).then(function (rows) {
    if (SESSION.id !== id || rows.length < 2) return;
    if (RUNSEL.id !== exp.id) {
      RUNSEL = { id: exp.id, off: {}, by: "model", mx: {}, rows: null };
      try { var keep = JSON.parse(sessionStorage.getItem("agentmeter.runsel." + exp.id) || "null"); if (keep) { RUNSEL.off = keep.off || {}; RUNSEL.by = keep.by || "model"; RUNSEL.mx = keep.mx || {}; } } catch (e) { /* none kept */ }
    }
    rows.forEach(function (r) { r.me = false; });       // a group page: the opened run is only the way in
    RUNSEL.rows = rows;
    renderAcross();
  });
}
