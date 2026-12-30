// AgentMeter web app — planner.js: Cost planner (#/planner). A daily volume of alerts -> each model's
// GPU time, GPUs needed, usable answers, cost and energy per day, from its latest real benchmark on a GPU
// (INSIGHTS.projectCost). Reads the stored sessions only: no GPU needed. One of the app's scripts (web/app.html).
"use strict";
var PLAN = { sessions: null, alerts: null, groups: [], fModel: [], fSize: [], fAgent: [] };
var PL_TIGHT = 0.8;                         // busier than this, a busy hour or a slow alert has no room left
var PL_PICKS = [1000, 10000, 50000];
var PL_USABLE = 0.9;                        // fewer usable answers than this, and the model is flagged as often unusable
function plGpuName(g) { return String(g || "GPU").replace(/^NVIDIA\s+(GeForce\s+)?/i, ""); }
// keep only the active filter values that are still available
function plKeep(active, opts) { return (active || []).filter(function (v) { return opts.indexOf(v) >= 0; }); }
// a row of filter chips (toggle buttons, like the volume picks). Returns "" when there is nothing to filter.
function plChips(kind, label, opts, active, fmt) {
  if (!opts || opts.length < 2) return "";
  return '<div class="pl-fgroup"><span class="pl-flabel">' + esc(label) + '</span>' +
    '<button type="button" data-pl-f="' + kind + '" data-pl-v="" aria-pressed="' + String(!active.length) + '">All</button>' +
    opts.map(function (v) {
      return '<button type="button" data-pl-f="' + kind + '" data-pl-v="' + esc(String(v)) + '" aria-pressed="' + String(active.indexOf(v) >= 0) + '">' + esc(fmt ? fmt(v) : String(v)) + '</button>';
    }).join("") + '</div>';
}
// the Models filter as a multi-select dropdown (study and extra models, any that were measured). The menu
// stays open while several are ticked; "All models" clears the filter. Extras keep their "extra" tag here.
function plDDLabel(active) { return !active.length ? "All models" : active.length === 1 ? nick(active[0]) : active.length + " models"; }
function plModelDropdown(opts, active) {
  if (!opts || opts.length < 2) return "";
  var menu = '<button type="button" class="pl-dd-opt pl-dd-all" data-pl-dd-all aria-pressed="' + String(!active.length) + '"><span class="tick" aria-hidden="true">\u2713</span>All models</button><div class="pl-dd-sep" aria-hidden="true"></div>' +
    opts.map(function (m) {
      return '<button type="button" class="pl-dd-opt" data-pl-mv="' + esc(m) + '" aria-pressed="' + String(active.indexOf(m) >= 0) + '"><span class="tick" aria-hidden="true">\u2713</span><span class="pl-ddm">' + mdot(m) + esc(nick(m)) + extraTag(m) + '</span></button>';
    }).join("");
  return '<div class="pl-fgroup pl-dd" id="pl-model-dd"><span class="pl-flabel">Models</span>' +
    '<div class="pl-dd-wrap"><button type="button" class="pl-dd-btn' + (active.length ? " on" : "") + '" data-pl-dd-toggle aria-haspopup="true" aria-expanded="false"><span class="pl-dd-lab">' + esc(plDDLabel(active)) + '</span></button>' +
    '<div class="pl-dd-menu" role="group" aria-label="Filter the models shown" hidden>' + menu + '</div></div></div>';
}
// update an open dropdown in place (so the menu does not close while the table re-renders under it)
function plDDRefresh() {
  var dd = $("pl-model-dd"); if (!dd) return;
  var all = PLAN.fModel, allBtn = dd.querySelector("[data-pl-dd-all]");
  if (allBtn) allBtn.setAttribute("aria-pressed", String(!all.length));
  dd.querySelectorAll("[data-pl-mv]").forEach(function (b) { b.setAttribute("aria-pressed", String(all.indexOf(b.getAttribute("data-pl-mv")) >= 0)); });
  var btn = dd.querySelector("[data-pl-dd-toggle]"), lab = dd.querySelector(".pl-dd-lab");
  if (btn) btn.classList.toggle("on", !!all.length);
  if (lab) lab.textContent = plDDLabel(all);
}
function plDDToggle(btn, force) {
  var menu = btn.nextElementSibling, want = force == null ? btn.getAttribute("aria-expanded") !== "true" : !!force;
  if (menu) menu.hidden = !want;
  btn.setAttribute("aria-expanded", String(want));
}
function plDDClose(focus) {
  var dd = $("pl-model-dd"); if (!dd) return;
  var btn = dd.querySelector("[data-pl-dd-toggle]");
  if (!btn || btn.getAttribute("aria-expanded") !== "true") return;
  plDDToggle(btn, false); if (focus) btn.focus();
}
function plFlows() { return Math.max(0, parseInt(String($("pl-flows").value || "0").replace(/[^\d]/g, ""), 10) || 0); }
function loadPlanner(q) {
  if (q && q.flows) $("pl-flows").value = q.flows;
  $("pl-body").innerHTML = skel(4);
  allSessions().then(function (r) {
    if (!r.ok) { $("pl-body").innerHTML = '<div class="notice error">' + esc((r.data || {}).error || "Could not load the sessions.") + '</div>'; return; }
    PLAN.sessions = r.data.sessions || [];
    var gpus = {}, sel = $("pl-gpu"), cur = sel.value;
    INSIGHTS.measuredModels(PLAN.sessions).forEach(function (m) { gpus[m.gpu] = true; });
    var list = Object.keys(gpus).sort();
    sel.innerHTML = (list.length === 1 ? "" : '<option value="">Every GPU measured</option>') +
      list.map(function (g) { return '<option value="' + esc(g) + '">' + esc(plGpuName(g)) + '</option>'; }).join("");
    if (cur && gpus[cur]) sel.value = cur;
    $("pl-gpu-field").hidden = list.length < 2;      // one GPU measured: nothing to choose (the table names it)
    // a Size & agents group: its setups on the same alerts, at one price per hour (fair comparison)
    var all = INSIGHTS.setupGroups(PLAN.sessions), real = all.filter(function (g) { return !g.demo; });
    PLAN.groups = real.length ? real : all;
    var from = $("pl-from"), was = from.value || (q && q.from) || "";
    from.innerHTML = '<option value="">Each model\'s standard run (4-bit, 4 agents)</option>' + PLAN.groups.map(function (g) {
      return '<option value="' + esc(g.id) + '">Size &amp; agents: ' + esc(g.name + ", " + fmtNum(g.n_flows) + " alerts (" + g.n_setups + " setups" + (g.demo ? ", demo" : "") + ")") + '</option>'; }).join("");
    from.value = PLAN.groups.some(function (g) { return g.id === was; }) ? was : "";
    $("pl-from-field").hidden = !PLAN.groups.length;
    renderPlanner();
  });
  // the alerts of the latest traffic analysis (control plane): one click fills the volume with them
  PLAN.alerts = null;
  if (CP) cpFetch("/api/analyses").then(function (r) {
    var a = r && r.ok ? (r.data.analyses || []).filter(function (x) { return x.ids && x.ids.n_flagged != null; })[0] : null;
    PLAN.alerts = a ? a.ids.n_flagged : null;
    plPicks();
  });
  plPicks();
}
function plPicks() {
  var n = plFlows();
  $("pl-picks").innerHTML = PL_PICKS.map(function (v) { return '<button type="button" data-pl-n="' + v + '" aria-pressed="' + String(n === v) + '">' + fmtNum(v) + '</button>'; }).join("") +
    (PLAN.alerts != null ? '<button type="button" class="from" data-pl-n="' + PLAN.alerts + '" aria-pressed="' + String(n === PLAN.alerts) + '">Use my last upload: ' + fmtNum(PLAN.alerts) + '</button>' : "");
}
function renderPlanner(keepDD) {
  if (!PLAN.sessions) return;
  var n = plFlows(), gpu = $("pl-gpu").value || null;
  plPicks();
  var grp = PLAN.groups.filter(function (g) { return g.id === $("pl-from").value; })[0];
  $("pl-price-field").hidden = !grp;
  $("pl-gpu-field").hidden = !!grp || $("pl-gpu").options.length < 2;
  if (grp) { $("pl-set-field").hidden = true; planGroup(grp, n, keepDD); return; }
  // models are only compared on the same alerts: one data set at a time
  var sets = INSIGHTS.plannerSets(PLAN.sessions, gpu), ss = $("pl-set"), was = ss.value;
  ss.innerHTML = sets.map(function (g) {
    return '<option value="' + esc(g.id) + '">' + esc(g.name + (g.n_flows != null ? ", " + fmtNum(g.n_flows) + " alerts" : "") + " (" + g.models.length + " model" + (g.models.length === 1 ? "" : "s") + ")") + '</option>'; }).join("");
  if (sets.some(function (g) { return g.id === was; })) ss.value = was;
  $("pl-set-field").hidden = !!grp || sets.length < 2;
  var set = ss.value || null;
  // model filter (standard runs are fixed at 4-bit, 4 agents, so size and agents are not filtered here)
  var avail = INSIGHTS.measuredModels(PLAN.sessions, gpu, set).map(function (m) { return m.model; });
  PLAN.fModel = plKeep(PLAN.fModel, avail);
  if (keepDD === true) { plDDRefresh(); }
  else { var fh = plModelDropdown(avail, PLAN.fModel); $("pl-filters").innerHTML = fh; $("pl-filters").hidden = !fh; }
  var rows = INSIGHTS.projectCost(PLAN.sessions, { flows: n, gpu: gpu, set: set, models: PLAN.fModel });
  if (!rows.length) {
    $("pl-body").innerHTML = '<p class="muted" id="pl-none" style="margin:0">No model has been benchmarked on a GPU yet, so there is nothing to plan from. ' +
      'Run a benchmark on the GPU server and its measured time per alert shows here.</p>';
    return;
  }
  var many = !gpu && rows.some(function (x) { return x.gpu !== rows[0].gpu; });
  // a rented GPU is billed whether it is busy or idle: the cost per day is the GPUs needed, all day long
  rows.forEach(function (x) { x.day_usd = x.usd_per_gpu_hour == null ? null : x.gpus_all_day * 24 * x.usd_per_gpu_hour; });
  var cheapest = rows.filter(function (x) { return x.day_usd != null; }).sort(function (a, b) { return a.day_usd - b.day_usd || a.latency_s_per_flow - b.latency_s_per_flow; })[0];
  var fastest = rows.slice().sort(function (a, b) { return a.latency_s_per_flow - b.latency_s_per_flow; })[0];
  $("pl-body").innerHTML = '<p class="pl-lede">' + fmtNum(n) + ' alerts a day' + (many ? " on each GPU measured" : ' on <b>' + esc(plGpuName(rows[0].gpu)) + '</b>') + ', from each model\'s latest standard run (<b>4-bit, 4 agents</b>) on the same alerts, one alert at a time.' +
      infoI("Each GPU answers one alert after another, at the time per alert its benchmark measured. Runs at another model size or number of agents are not used here, they are compared in a session's Size & agents tab. A projection: it assumes the same GPU, the same settings and similar alerts.") + '</p>' +
    '<div class="table-wrap"><table id="pl-table" class="pl-table"><thead><tr><th>Model</th><th class="num">Time per alert</th><th class="num">GPU time per day</th>' +
    '<th class="num">GPUs needed</th><th class="num">Usable answers</th><th class="num">Cost per day</th><th class="num">Energy per day</th></tr></thead><tbody>' +
    rows.map(function (x) {
      var h = x.gpu_hours || 0, gpus = x.gpus_all_day || 1, busy = h / (24 * gpus), tight = busy > PL_TIGHT, v = x.valid_rate, low = v != null && v < PL_USABLE;
      return '<tr><td><span class="pl-nm">' + mdot(x.model) + esc(nick(x.model)) + '</span>' + extraTag(x.model) + (x === cheapest ? '<span class="pl-tag c">Cheapest</span>' : "") +
          (x === fastest ? '<span class="pl-tag f">Fastest</span>' : "") +
          '<span class="pl-sub">' + (many ? esc(plGpuName(x.gpu)) + ", " : "") + '4-bit, 4 agents, <a href="#/session/' + enc(x.source_session) + '">' + esc(plDay(x.measured_at)) + '</a></span></td>' +
        '<td class="num">' + fmtNum(x.latency_s_per_flow, 2) + ' s</td>' +
        '<td class="num"><span class="pl-day' + (h > 24 ? " over" : "") + '" aria-hidden="true"><i style="width:' + Math.min(100, h / 24 * 100) + '%;background:' + modelVar(x.model) + '"></i></span>' + plHours(h) +
          '<span class="pl-sub">' + (h > 24 ? "over one GPU-day" : "of 24 hours") + '</span></td>' +
        '<td class="num pl-gp' + (tight ? " tight" : gpus === 1 ? " ok" : "") + '">' + gpus + ' GPU' + (gpus === 1 ? "" : "s") +
          '<span class="pl-sub">' + Math.round(100 * busy) + '% busy' + (tight ? ", tight" : "") + '</span></td>' +
        '<td class="num pl-ua' + (low ? " low" : "") + '">' + (v == null ? '<span class="muted">not recorded</span>' : fmtNum(100 * v, 0) + '%<span class="pl-sub">' + (low ? "often unusable" : "answered") + '</span>') + '</td>' +
        '<td class="num pl-cost">' + (x.day_usd == null ? '<span class="muted">not recorded</span>' : '<b>$' + fmtNum(x.day_usd, 2) + '</b><span class="pl-sub">' + gpus + ' × 24 h, $' + fmtNum(x.day_usd * 30, 0) + ' a month</span>' +
          (x.cost_usd == null ? "" : '<span class="pl-sub">$' + fmtNum(x.cost_usd, 2) + ' busy hours only</span>')) + '</td>' +
        '<td class="num">' + (x.energy_wh == null ? '<span class="muted">not recorded</span>' : fmtNum(x.energy_wh / 1000, 2) + " kWh") + '</td></tr>';
    }).join("") + '</tbody></table></div>' +
    '<p class="pl-foot">Cost per day is for GPUs rented all day, since a rented GPU is billed whether busy or idle. Above ' + Math.round(100 * PL_TIGHT) + '% busy is tight, so plan one more GPU. ' +
      'Usable answers is the share of alerts the model answered in a form AgentMeter could read, in its benchmark.' +
      infoI("Cost uses the GPU price per hour your benchmark paid, recorded on a rented GPU or read from pricing.gpu_usd_per_hour in the configuration. Energy needs power readings from a real GPU. Not recorded means the benchmark had neither.") + '</p>';
  addExports($("pl-body").parentNode.parentNode);
}
// one Size & agents group: a row per model and setup, all measured on the same alerts, at one price per hour
function planGroup(g, n, keepDD) {
  var pin = $("pl-price");
  if (pin.getAttribute("data-g") !== g.id) { pin.setAttribute("data-g", g.id); pin.value = g.price_per_hour == null ? "" : fmtNum(g.price_per_hour, 2).replace(/,/g, ""); }
  var price = pin.value === "" ? null : Math.max(0, +pin.value);
  // filters: model, size (precision) and agents, read off the group's own setups
  var avM = g.models.slice(), avS = [], avA = [];
  g.cells.forEach(function (c) { if (avS.indexOf(c.precision) < 0) avS.push(c.precision); if (avA.indexOf(c.agents) < 0) avA.push(c.agents); });
  avS.sort(function (a, b) { return ["4bit", "8bit", "16bit"].indexOf(a) - ["4bit", "8bit", "16bit"].indexOf(b); });
  avA.sort(function (a, b) { return a - b; });
  PLAN.fModel = plKeep(PLAN.fModel, avM); PLAN.fSize = plKeep(PLAN.fSize, avS); PLAN.fAgent = plKeep(PLAN.fAgent, avA);
  if (keepDD === true) { plDDRefresh(); }
  else {
    var fh = plModelDropdown(avM, PLAN.fModel) +
      plChips("size", "Size", avS, PLAN.fSize, function (p) { return LB_SIZE[p] || p; }) +
      plChips("agent", "Agents", avA, PLAN.fAgent, function (a) { return a + (a === 1 ? " agent" : " agents"); });
    $("pl-filters").innerHTML = fh; $("pl-filters").hidden = !fh;
  }
  var match = function (c) {
    return (!PLAN.fModel.length || PLAN.fModel.indexOf(c.model) >= 0) &&
      (!PLAN.fSize.length || PLAN.fSize.indexOf(c.precision) >= 0) &&
      (!PLAN.fAgent.length || PLAN.fAgent.indexOf(c.agents) >= 0);
  };
  // cheapest/fastest and the summary are computed over the filtered setups, so they match the table
  var fg = {}; Object.keys(g).forEach(function (k) { fg[k] = g[k]; }); fg.cells = g.cells.filter(match);
  var rows = INSIGHTS.projectSetups(fg, { flows: n, price: price });
  var many = fg.cells.map(function (c) { return c.model; }).filter(function (m, i, a) { return a.indexOf(m) === i; }).length > 1;
  if (!rows.length) { $("pl-body").innerHTML = '<p class="muted" style="margin:0" id="pl-none">No setup matches these filters. Clear a filter above to see more.</p>'; return; }
  var lab = function (x) { return LB_SIZE[x.precision] + ", " + x.agents + " agent" + (x.agents === 1 ? "" : "s"); };
  var keys = rows.map(function (x) { return x.precision + "/" + x.agents; }).filter(function (k, i, a) { return a.indexOf(k) === i; })
    .sort(function (a, b) { var x = a.split("/"), y = b.split("/"); return ["4bit", "8bit", "16bit"].indexOf(x[0]) - ["4bit", "8bit", "16bit"].indexOf(y[0]) || x[1] - y[1]; });
  var sw = function (x) { return '<i class="sw" style="background:var(--ag-' + (keys.indexOf(x.precision + "/" + x.agents) % 10 + 1) + ')"></i>'; };
  var cheap = rows.filter(function (x) { return x.cheapest; }), gpusC = cheap.length ? cheap[0].gpus_all_day : null;
  var dear = rows.filter(function (x) { return x.day_usd != null && !x.low_usable; }).sort(function (a, b) { return b.day_usd - a.day_usd; })[0];
  var same = rows.filter(function (x) { return x.all_cheapest; })[0];
  var answer = same && same.day_usd != null ? "Every setup costs the same per day: " + same.gpus_all_day + " GPU" + (same.gpus_all_day === 1 ? "" : "s") + ", $" + fmtNum(same.day_usd, 2) + ". The GPU time per day shows which leaves the GPU more free time." :
    !cheap.length ? "" : (cheap.length > 1 ? cheap.map(function (x) { return (many ? nick(x.model) + " " : "") + lab(x); }).join(" and ") + " fit on " : (many ? nick(cheap[0].model) + " " : "") + lab(cheap[0]) + " fits on ") +
    gpusC + " GPU" + (gpusC === 1 ? "" : "s") + " at $" + fmtNum(cheap[0].day_usd, 2) + " a day." +
    (dear && dear.day_usd > cheap[0].day_usd ? " " + (many ? nick(dear.model) + " " : "") + lab(dear) + " needs " + dear.gpus_all_day + " GPU" + (dear.gpus_all_day === 1 ? "" : "s") + ", $" + fmtNum(dear.day_usd, 2) + " a day." : "");
  $("pl-body").innerHTML = '<p class="pl-lede" id="pl-group-lede">' + fmtNum(n) + ' alerts a day on <b>' + esc(plGpuName(g.gpu)) + '</b>' + (price != null ? ' at <b>$' + fmtNum(price, 2) + '</b> per GPU hour' : "") +
      ', from ' + g.n_setups + ' setups of ' + esc(g.models.map(nick).join(", ")) + ' measured on the same ' + fmtNum(g.n_flows) + ' alerts.' +
      infoI("Only the model size and the number of agents differ between these rows: the same upload, alerts, GPU and settings. Every row uses the same price per hour, so no setup looks cheaper because its GPU was rented for less. Setups that need the same number of GPUs cost the same per day.") + '</p>' +
    '<div class="table-wrap"><table id="pl-table" class="pl-table"><thead><tr><th>Setup</th><th class="num">Time per alert</th><th class="num">GPU time per day</th>' +
    '<th class="num">GPUs needed</th><th class="num">Usable answers</th><th class="num">Cost per day</th><th class="num">Energy per day</th></tr></thead><tbody>' +
    rows.map(function (x) {
      var h = x.gpu_hours || 0, gpus = x.gpus_all_day || 1, busy = h / (24 * gpus), tight = busy > PL_TIGHT, v = x.valid_rate;
      return '<tr data-setup="' + esc(x.precision + "/" + x.agents) + '"><td><span class="pl-nm">' + sw(x) + (many ? esc(nick(x.model)) + ", " : "") + esc(lab(x)) + '</span>' +
          (x.standard ? ' <span class="chip std">standard</span>' : "") + (x.cheapest ? '<span class="pl-tag c">Cheapest</span>' : "") + (x.fastest ? '<span class="pl-tag f">Fastest</span>' : "") +
          (x.low_usable ? ' <span class="chip warn">fewer usable answers</span>' : "") +
          '<span class="pl-sub"><a href="#/session/' + enc(x.source_session) + '">' + esc(plDay(x.measured_at)) + '</a>, ' + fmtNum(x.measured_flows) + ' alerts</span></td>' +
        '<td class="num">' + fmtNum(x.latency_s_per_flow, 2) + ' s</td>' +
        '<td class="num"><span class="pl-day' + (h > 24 ? " over" : "") + '" aria-hidden="true"><i style="width:' + Math.min(100, h / 24 * 100) + '%"></i></span>' + plHours(h) +
          '<span class="pl-sub">' + (h > 24 ? "over one GPU-day" : "of 24 hours") + '</span></td>' +
        '<td class="num pl-gp' + (tight ? " tight" : gpus === 1 ? " ok" : "") + '">' + gpus + ' GPU' + (gpus === 1 ? "" : "s") + '<span class="pl-sub">' + Math.round(100 * busy) + '% busy' + (tight ? ", tight" : "") + '</span></td>' +
        '<td class="num pl-ua' + (x.low_usable ? " low" : "") + '">' + (v == null ? '<span class="muted">not recorded</span>' : fmtNum(100 * v, 0) + '%') + '</td>' +
        '<td class="num pl-cost">' + (x.day_usd == null ? '<span class="muted">enter a price</span>' : '<b>$' + fmtNum(x.day_usd, 2) + '</b><span class="pl-sub">' + gpus + ' × 24 h</span>' +
          (x.cost_usd == null ? "" : '<span class="pl-sub">$' + fmtNum(x.cost_usd, 2) + ' busy hours only</span>')) + '</td>' +
        '<td class="num">' + (x.energy_wh == null ? '<span class="muted">not recorded</span>' : fmtNum(x.energy_wh / 1000, 2) + " kWh") + '</td></tr>';
    }).join("") + '</tbody></table></div>' +
    (answer ? '<p class="sg-answer" id="pl-group-answer">' + esc(answer) + '</p>' : "") +
    (g.n_flows < INSIGHTS.SMALL_N ? '<p class="notice warn small" id="pl-small">Measured on ' + fmtNum(g.n_flows) + ' alerts. Close results may change with more alerts.</p>' : "") +
    (rows.some(function (x) { return x.low_usable; }) ? '<p class="small muted">A setup with fewer usable answers than the others is not tagged cheapest or fastest.</p>' : "") +
    '<p class="pl-foot">Cost per day is for GPUs rented all day, since a rented GPU is billed whether busy or idle. Above ' + Math.round(100 * PL_TIGHT) + '% busy is tight, so plan one more GPU.</p>';
  addExports($("pl-body").parentNode.parentNode);
}
function plHours(x) { return x < 1 ? fmtNum(x * 60, 0) + " min" : fmtNum(x, 1) + " h"; }
// a session time (20261105_100000 or ISO) as its day, 5 Nov
function plDay(s) {
  var m = /^(\d{4})(\d{2})(\d{2})_/.exec(String(s || "")) || /^(\d{4})-(\d{2})-(\d{2})/.exec(String(s || ""));
  if (!m) return String(s || "").slice(0, 10) || "an earlier date";
  return (+m[3]) + " " + ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"][+m[2] - 1];
}
$("pl-flows").addEventListener("input", renderPlanner);
$("pl-flows").addEventListener("blur", function () { var n = plFlows(); if (n) this.value = fmtNum(n); });
$("pl-gpu").addEventListener("change", renderPlanner);
$("pl-from").addEventListener("change", renderPlanner);
$("pl-set").addEventListener("change", renderPlanner);
$("pl-price").addEventListener("input", renderPlanner);
$("pl-filters").addEventListener("click", function (ev) {
  var cl = function (s) { return ev.target.closest && ev.target.closest(s); };
  var tg = cl("[data-pl-dd-toggle]");                       // open/close the Models dropdown
  if (tg) { plDDToggle(tg); return; }
  if (cl("[data-pl-dd-all]")) { PLAN.fModel = []; renderPlanner(true); return; }   // "All models" clears it
  var mv = cl("[data-pl-mv]");                               // toggle one model, menu stays open
  if (mv) { var m = mv.getAttribute("data-pl-mv"), j = PLAN.fModel.indexOf(m); if (j >= 0) PLAN.fModel.splice(j, 1); else PLAN.fModel.push(m); renderPlanner(true); return; }
  var b = cl("[data-pl-f]");                                 // size / agents chips
  if (!b) return;
  var kind = b.getAttribute("data-pl-f"), v = b.getAttribute("data-pl-v");
  var key = kind === "model" ? "fModel" : kind === "size" ? "fSize" : "fAgent";
  if (v === "") { PLAN[key] = []; }                         // "All" clears this filter
  else { var val = kind === "agent" ? +v : v, i = PLAN[key].indexOf(val); if (i >= 0) PLAN[key].splice(i, 1); else PLAN[key].push(val); }
  renderPlanner();
});
// close the Models dropdown on an outside click or Escape
document.addEventListener("click", function (ev) { var dd = $("pl-model-dd"); if (dd && !dd.contains(ev.target)) plDDClose(false); });
document.addEventListener("keydown", function (ev) { if (ev.key === "Escape") plDDClose(true); });
$("pl-form").addEventListener("submit", function (ev) { ev.preventDefault(); renderPlanner(); });
$("pl-form").addEventListener("click", function (ev) {
  var b = ev.target.closest && ev.target.closest("[data-pl-n]");
  if (!b) return;
  $("pl-flows").value = fmtNum(+b.getAttribute("data-pl-n")); renderPlanner();
});
