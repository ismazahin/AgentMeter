// AgentMeter web app — home.js: Home, and search everything (Ctrl+K).
// One of the app's scripts (web/app.html loads them in order: core, home, wizard, session, analysis,
// compare, settings, boot); they share the page's global scope, so a function defined in one is used by the others.
"use strict";
// ---------- HOME ----------
function homeHeadline(row, models) {
  var w = row.more_efficient;
  if (models.length < 2) return nick(models[0] || "") + ": single-model run";
  if (w && w !== "tie" && w !== "—" && w !== "mixed") return nick(w) + " is more efficient";
  return w === "mixed" ? "Mixed result, each model wins somewhere" : "Tied on efficiency";
}
// first-visit guides: shown until "Got it" (per browser; nothing breaks without storage)
function guideSeen(k) { try { return localStorage.getItem("agentmeter.guide." + k) === "1"; } catch (e) { return false; } }
function guideHide(k) { try { localStorage.setItem("agentmeter.guide." + k, "1"); } catch (e) { /* shown again next time */ } $(k + "-guide").hidden = true; }
$("home-guide-hide").addEventListener("click", function () { guideHide("home"); });
$("help-guides-reset").addEventListener("click", function () {
  ["home", "session"].forEach(function (k) { try { localStorage.removeItem("agentmeter.guide." + k); } catch (e) { /* nothing stored */ } });
  $("help-guides-done").textContent = "Done. The tips show again on Home and on a session.";
});
// in-page links of the guide scroll instead of changing the route
$("view-help").addEventListener("click", function (e) {
  var a = e.target.closest('a[href^="#help-"]'); if (!a) return;
  e.preventDefault(); var t = $(a.getAttribute("href").slice(1)); if (t && t.tagName === "DETAILS") t.open = true; if (t) { t.scrollIntoView({ behavior: "smooth", block: "start" }); t.setAttribute("tabindex", "-1"); t.focus({ preventScroll: true }); }
});
$("session-guide-hide").addEventListener("click", function () { guideHide("session"); });
// How to use: a screenshot opens larger
$("view-help").addEventListener("click", function (e) {
  var b = e.target.closest && e.target.closest("[data-zoom]"); if (!b) return;
  $("help-zoom-img").src = b.getAttribute("data-zoom"); $("help-zoom-img").alt = b.querySelector("img").alt;
  $("help-zoom").showModal(); $("help-zoom-close").focus();
});
$("help-zoom").addEventListener("click", function (e) { if (e.target === this) this.close(); });
// How to use: two subtabs — make the capture files / use AgentMeter
(function () {
  var HELP_TABS = ["make", "use"];
  function helpTab(t) {
    HELP_TABS.forEach(function (x) {
      var b = $("helptab-" + x); if (!b) return;
      b.setAttribute("aria-selected", String(x === t)); b.tabIndex = x === t ? 0 : -1;
      $("help-panel-" + x).hidden = x !== t;
    });
  }
  document.querySelectorAll("#help-tabs-bar [data-helptab]").forEach(function (b) {
    b.addEventListener("click", function () { helpTab(b.getAttribute("data-helptab")); });
    b.addEventListener("keydown", function (ev) {
      if (ev.key !== "ArrowRight" && ev.key !== "ArrowLeft") return;
      ev.preventDefault();
      var t = HELP_TABS[(HELP_TABS.indexOf(b.getAttribute("data-helptab")) + (ev.key === "ArrowRight" ? 1 : HELP_TABS.length - 1)) % HELP_TABS.length];
      helpTab(t); $("helptab-" + t).focus();
    });
  });
})();
// Home: a greeting with what needs you now, four numbers about your work, the latest result in one
// sentence, what to pick up, and the recent sessions grouped like the Sessions list.
function homeGreeting() {
  var h = new Date().getHours(), who = CP && AUTH.user && AUTH.user.username;
  if (!who) return "Welcome back";
  return (h >= 5 && h < 12 ? "Good morning" : h >= 12 && h < 18 ? "Good afternoon" : "Good evening") + ", " + who;
}
function homeName(s) {
  if (s.title) return s.title;
  if (s._seen || s.experiment) { var n = String(s.run_name || "").split("/").pop().replace(/_\d{8}-\d{6}_[0-9a-f]+$/, ""); if (n) return n; }
  return (s.models || []).map(nick).join(" vs ") || shortId(s.session_id);
}
function homeDur(sec) { return sec < 60 ? fmtNum(sec, 0) + " s" : sec < 3600 ? fmtNum(sec / 60, 1) + " min" : fmtNum(sec / 3600, 1) + " h"; }
function homeTiles(all) {
  var done = all.filter(function (s) { return s.status === "Done" && !s.demo && s.metrics; });
  if (!done.length) { $("home-tiles").hidden = true; return; }
  var models = [], gpus = [], groups = {}, sec = 0, usd = 0, priced = false;
  done.forEach(function (s) {
    if (s.gpu && gpus.indexOf(s.gpu) < 0) gpus.push(s.gpu);
    if (s.experiment && s.experiment.id) groups[s.experiment.id] = true;
    Object.keys(s.metrics).forEach(function (m) {
      var x = s.metrics[m] || {}, n = x.n_flows || s.n_flows || 0;
      if (models.indexOf(m) < 0) models.push(m);
      if (x.mean_latency_s != null) sec += x.mean_latency_s * n;
      if (x.cost_per_1k_flows_usd != null) { usd += x.cost_per_1k_flows_usd * n / 1000; priced = true; }
    });
  });
  var ng = Object.keys(groups).length, nm = models.map(nick);
  var tile = function (k, v, w, id) { return '<div class="tile" data-tile="' + id + '"><div class="k">' + k + '</div><div class="v">' + esc(v) + '</div><div class="w">' + esc(w) + '</div></div>'; };
  $("home-tiles").innerHTML = tile("Sessions", fmtNum(done.length), (seesAll() ? "everyone's" : "finished") + (ng ? ", " + ng + " Size & agents group" + (ng === 1 ? "" : "s") : ""), "sessions") +
    tile("Models tested", fmtNum(models.length), nm.slice(0, 2).join(", ") + (nm.length > 2 ? " and " + (nm.length - 2) + " more" : ""), "models") +
    tile("GPU time", homeDur(sec), gpus.length === 1 ? "on " + String(gpus[0]).replace(/^NVIDIA\s+(GeForce\s+)?/i, "") : "on " + gpus.length + " GPUs", "gpu") +
    tile("Spent", priced ? "$" + fmtNum(usd, usd >= 10 ? 0 : 2) : "not recorded", priced ? "at the price your runs paid" : "no run recorded a price", "spent");
  $("home-tiles").hidden = false;
}
function homeStatus(all, last) {
  $("home-status").innerHTML = "";
}
function homeLatest(all, last) {
  var box = $("home-latest");
  if (!last || !last.metrics) { box.hidden = true; return; }
  var g = last.experiment && window.INSIGHTS ? INSIGHTS.setupGroups(all).filter(function (x) { return x.id === last.experiment.id; })[0] : null;
  var sz = { "4bit": "4-bit", "8bit": "8-bit", "16bit": "16-bit" }, lab = function (c) { return sz[c.precision] + ", " + c.agents + " agent" + (c.agents === 1 ? "" : "s"); };
  var head = function (title, sub, href) {
    return '<div style="display:flex;gap:12px;justify-content:space-between;align-items:flex-start"><div style="min-width:0"><span class="home-k">Latest result</span><h2 style="margin:2px 0 0">' + esc(title) + '</h2>' +
      '<p class="muted small" style="margin:2px 0 0">' + esc(sub) + '</p></div><a class="btn small-btn" href="' + href + '" id="home-open-latest">Open</a></div>';
  };
  var lanes = function (items) {
    var max = Math.max.apply(null, items.map(function (x) { return x.v || 0; }).concat([1e-9]));
    return items.map(function (x) {
      return '<div class="home-lane' + (x.best ? " best" : "") + '"><span>' + (x.sw || "") + (x.best ? "<b>" + esc(x.label) + "</b>" : esc(x.label)) + '</span><span class="t" aria-hidden="true"><i style="width:' +
        Math.max(2, 100 * (x.v || 0) / max).toFixed(1) + '%"></i></span><span class="num">' + esc(fmtTime(x.v)) + '</span></div>';
    }).join("");
  };
  if (g && g.models.length === 1) {
    var rk = INSIGHTS.rankSetups(g, "latency_s", g.models[0]).rows.filter(function (r) { return r.place != null; }), best = rk.filter(function (r) { return r.best; });
    var cheap = INSIGHTS.rankSetups(g, "cost_per_1k_usd", g.models[0]).rows.filter(function (r) { return r.best; });
    var both = best.length === 1 && cheap.length === 1 && cheap[0].session_id === best[0].session_id;
    box.innerHTML = head(g.name + " · " + g.n_setups + " setups", nick(g.models[0]) + ", " + fmtNum(g.n_flows) + " alerts, " + String(g.gpu).replace(/^NVIDIA\s+(GeForce\s+)?/i, "") + ", " + fmtDate(g.at), "#/session/" + enc(last.session_id)) +
      '<p class="home-answer" id="home-headline">' + esc(best.length === 1 ? lab(best[0]) + " is the fastest" + (both ? " and cheapest" : "") + ", " + fmtTime(best[0].latency_s) + " per flow." : "The setups are close on time per flow.") + '</p>' +
      lanes(rk.map(function (r, i) { return { label: lab(r), v: r.latency_s, best: r.best, sw: '<i class="sw" style="background:var(--ag-' + (i % 10 + 1) + ')"></i>' }; })) +
      '<p class="small muted" style="margin:10px 0 0">Time per flow, same alerts and GPU.</p>';
  } else if (g) {
    // several models at several setups: each model's fastest setup (a model is compared with itself)
    var tops = g.models.map(function (md) {
      var r = INSIGHTS.rankSetups(g, "latency_s", md).rows.filter(function (x) { return x.best; })[0];
      return r ? { md: md, r: r } : null;
    }).filter(Boolean).sort(function (x, y) { return x.r.latency_s - y.r.latency_s; });
    box.innerHTML = head(g.name + " · " + g.n_setups + " setups", g.models.map(nick).join(", ") + ", " + fmtNum(g.n_flows) + " alerts, " + String(g.gpu).replace(/^NVIDIA\s+(GeForce\s+)?/i, "") + ", " + fmtDate(g.at), "#/session/" + enc(last.session_id)) +
      '<p class="home-answer" id="home-headline">' + esc(!tops.length ? "No time per flow was measured." :
        tops.length > 1 && tops[1].r.latency_s <= tops[0].r.latency_s * 1.1 ? "The models are about as fast at their fastest setups, " + fmtTime(tops[0].r.latency_s) + " per flow." :
        nick(tops[0].md) + " at " + lab(tops[0].r) + " is the fastest, " + fmtTime(tops[0].r.latency_s) + " per flow.") + '</p>' +
      lanes(tops.map(function (x, i) { return { label: nick(x.md) + ", " + lab(x.r), v: x.r.latency_s, best: i === 0 && !(tops.length > 1 && tops[1].r.latency_s <= tops[0].r.latency_s * 1.1) }; })) +
      '<p class="small muted" style="margin:10px 0 0">Each model at its fastest setup, time per flow.</p>';
  } else {
    var ms = Object.keys(last.metrics), m = function (k) { return last.metrics[k] || {}; };
    // Lead with the Balanced score (efficiency + correct answers), the same headline the Leaderboard
    // and session pages use (INSIGHTS.balanceView). The per-model summary already carries balanced,
    // macro_f1, accuracy and the efficiency composite. balanceView falls back to efficiency, then to
    // fastest, when a capture has no labels — so demo / unlabelled runs still read sensibly.
    var rows = ms.map(function (k) {
      var x = m(k);
      return { key: k, name: nick(k), efficiency: x.saw_eff_composite_100, f1: x.macro_f1,
               balanced: x.balanced, accuracy: x.accuracy, latency: x.mean_latency_s, gate: null };
    });
    var bv = (window.INSIGHTS && INSIGHTS.balanceView) ? INSIGHTS.balanceView(rows, { n_flows: last.n_flows }) : null;
    var topKey = bv && bv.rows[0] ? bv.rows[0].key : null;
    var ranked = bv ? bv.rows : rows;
    var scored = bv && (bv.kind === "balanced" || bv.kind === "efficiency");   // a real winner to highlight
    box.innerHTML = head(homeName(last), (last.input_type || "") + ", " + fmtNum(last.n_flows) + " flows, " + (last.gpu || "") + ", " + fmtDate(last.finished_at || last.created_at), "#/session/" + enc(last.session_id)) +
      '<p class="home-answer" id="home-headline">' + esc(bv ? bv.head : (nick(ms[0]) + " — see the session for details.")) + '</p>' +
      '<div class="table-wrap"><table id="home-latest-table"><thead><tr><th>Model</th><th class="num">Balanced</th><th class="num">Accuracy</th><th class="num">Time per flow</th><th class="num">GPU memory</th><th class="num">Cost / 1,000 flows</th></tr></thead><tbody>' +
      ranked.map(function (r) {
        var k = r.key, x = m(k);
        return '<tr' + (k === topKey && ms.length > 1 && scored ? ' class="best"' : "") + '><td style="white-space:nowrap">' + mdot(k) + esc(nick(k)) + '</td>' +
          '<td class="num">' + (x.balanced != null ? fmtNum(x.balanced, 1) : "—") + '</td>' +
          '<td class="num">' + (x.accuracy != null ? fmtNum(x.accuracy * 100, 0) + "%" : "—") + '</td>' +
          '<td class="num">' + fmtTime(x.mean_latency_s) + '</td><td class="num">' +
          (x.total_peak_mb != null ? fmtNum(x.total_peak_mb / 1024, 1) + " GB" : "—") + '</td><td class="num">' + (x.cost_per_1k_flows_usd != null ? "$" + fmtNum(x.cost_per_1k_flows_usd, x.cost_per_1k_flows_usd >= 0.1 ? 2 : 4) : "—") + '</td></tr>';
      }).join("") + '</tbody></table></div>' +
      (bv && bv.sub ? '<p class="small muted" style="margin:10px 0 0">' + esc(bv.sub) + '</p>' : "");
  }
  box.hidden = false;
}
function homeNext(all) {
  var items = all.filter(function (s) { return s.status === "Running" || s.status === "Queued"; }).slice(0, 3).map(function (s) {
    return '<a href="#/session/' + enc(s.session_id) + '"><span>' + esc((s.status === "Running" ? "Running: " : "Waiting: ") + homeName(s)) + '</span><span>' + (s.status === "Running" ? "Watch" : "Open") + '</span></a>';
  });
  var draw = function (ups) {
    var all2 = items.concat(ups);
    $("home-next").hidden = !all2.length;
    $("home-next").innerHTML = '<h2>Pick up where you left off</h2><div class="home-next">' + all2.join("") + '</div>';
  };
  draw([]);
  if (CP && typeof cpFetch === "function") cpFetch("/api/prep/mine").then(function (r) {
    var up = r && r.ok ? (r.data.uploads || []).filter(function (x) { return x.status !== "uploading"; }).slice(0, 3) : [];
    draw(up.map(function (x) {
      var left = x.created_at ? Math.max(0, (r.data.expire_days || 7) - Math.floor((Date.now() - Date.parse(x.created_at)) / 86400000)) : null;
      return '<a href="#/new/prep/' + enc(x.job_id) + '"><span>' + esc((x.status === "done" ? "Ready for models: " : "Upload preparing: ") + (typeof anName === "function" ? anName(x) : x.job_id) + (x.max_flows ? ", " + fmtNum(x.max_flows) + " alerts" : "") + (x.created_at ? ", uploaded " + String(x.created_at).slice(0, 16).replace("T", " ") : "")) + '</span><span>' +
        (left != null ? left + " day" + (left === 1 ? "" : "s") + " left" : "Open") + '</span></a>';
    }));
  });
}
function loadHome() {
  $("h-home").textContent = homeGreeting();
  var wait = $("home-loading");                      // first visit: bars until the sessions arrive (the control plane can take a few seconds)
  if ($("home-tiles").hidden && $("home-latest").hidden) { wait.innerHTML = skel(6, true); wait.hidden = false; }
  allSessions(true).then(function (r) {
    wait.hidden = true; wait.innerHTML = "";
    var all = (r.ok && r.data.sessions) || [];
    $("home-empty").hidden = !(r.ok && !all.length);
    $("home-guide").hidden = guideSeen("home");
    $("home-guide").open = r.ok && !all.length;
    if (!r.ok) { $("home-recent").hidden = false; $("home-sessions").innerHTML = '<p class="muted" style="padding:12px">' + esc((r.data || {}).error || "Could not load the sessions.") + '</p>'; return; }
    var fin = all.filter(function (s) { return (s.status === "Done" || s.status === "Demo") && s.metrics && Object.keys(s.metrics).length; });
    var real = fin.filter(function (s) { return !s.demo; }), last = (real.length ? real : fin).slice().sort(function (a, b) {
      var x = a.finished_at || a.created_at || "", y = b.finished_at || b.created_at || ""; return x < y ? 1 : x > y ? -1 : 0; })[0];
    homeStatus(all, last); homeTiles(all); homeLatest(all, last); homeNext(all);
    var rows = groupExperiments(all.slice()).slice(0, 5);
    $("home-recent").hidden = !rows.length;
    $("home-sessions").innerHTML = '<div class="home-list" id="home-sessions-list">' + rows.map(function (s) {
      var href = "#/session/" + enc(s.session_id);
      return '<a class="home-item" href="' + href + '" data-open="' + esc(s.session_id) + '"><span><b>' + esc(homeName(s)) + '</b>' + (s._seen ? ' <span class="chip">' + s._seen + ' setups</span>' : "") +
        '<span class="sub">' + esc([(s.models || []).map(nick).join(", "), fmtNum(s.n_flows) + " flows", fmtDate(s.finished_at || s.created_at)].filter(Boolean).join(", ")) + '</span></span>' + statusChip(s.status) + '</a>';
    }).join("") + '</div>';
  });
}

// every session (paged: 200 at a time), cached for 5 s so pages opened one after another share one read
var ALL = { at: 0, p: null };
function pagedSessions(query) {                    // every page of a filtered list
  return (function page(offset, acc) {
    return api("/api/sessions?limit=200&offset=" + offset + (query ? "&" + query : "")).then(function (r) {
      if (!r.ok) return r;
      acc = acc.concat(r.data.sessions || []);
      if (r.data.next_offset != null && acc.length < 20000) return page(r.data.next_offset, acc);
      return { ok: true, status: 200, data: { sessions: acc, statuses: r.data.statuses } };
    });
  })(0, []);
}
function allSessions(fresh) {
  if (!fresh && ALL.p && Date.now() - ALL.at < 5000) return ALL.p;
  ALL.at = Date.now();
  ALL.p = (function page(offset, acc) {
    return api("/api/sessions?limit=200&offset=" + offset).then(function (r) {
      if (!r.ok) return r;
      acc = acc.concat(r.data.sessions || []);
      if (r.data.next_offset != null && acc.length < 20000) return page(r.data.next_offset, acc);
      return { ok: true, status: 200, data: { sessions: acc, statuses: r.data.statuses } };
    });
  })(0, []);
  ALL.p.then(function (r) { if (!r.ok) ALL.p = null; });
  return ALL.p;
}
// accessibility: a table wider than its box scrolls; make that box reachable and named for keyboard users
(function () {
  var t = null;
  function mark() {
    t = null;
    document.querySelectorAll(".table-wrap").forEach(function (w) {
      var scrolls = w.scrollWidth > w.clientWidth + 1;
      if (scrolls && !w.hasAttribute("tabindex")) {
        w.setAttribute("tabindex", "0"); w.setAttribute("role", "region");
        var h = w.closest(".card") && w.closest(".card").querySelector("h2, h3");
        w.setAttribute("aria-label", (h ? h.textContent.trim() + ", " : "") + "table, scrolls sideways");
      } else if (!scrolls && w.getAttribute("role") === "region") { w.removeAttribute("tabindex"); w.removeAttribute("role"); w.removeAttribute("aria-label"); }
    });
  }
  new MutationObserver(function () { if (!t) t = setTimeout(mark, 300); }).observe(document.body, { childList: true, subtree: true });
  window.addEventListener("resize", function () { if (!t) t = setTimeout(mark, 300); });
})();
// a loading placeholder in the shape of what is coming (no layout jump); screen readers hear "Loading"
function skel(lines, card) {
  var w = [92, 76, 84, 60, 88, 70, 80];
  var inner = '<div class="skel" role="status" aria-label="Loading">' + Array.apply(null, Array(lines)).map(function (_, i) { return '<span class="skel-line" style="width:' + w[i % w.length] + '%"></span>'; }).join("") + '<span class="sr-only">Loading…</span></div>';
  return card ? '<div class="card">' + inner + '</div>' : inner;
}
// ---------- search everything (Ctrl+K): pages, sessions, data sets, models ----------
var GS = { items: [], shown: [], sel: 0, last: null };
var GS_PAGES = [["Home", "#/", "start latest"], ["New benchmark", "#/new", "run upload prepare csv pcap"], ["Sessions", "#/sessions", "runs list history"],
  ["Your uploads", "#/new", "uploads waiting prepared data sets flows analyses analyse traffic"], ["Cost planner", "#/planner", "cost price per day alerts gpu hours energy"], ["Leaderboard by setup", "#/leaderboard", "rank ranking"], ["Leaderboard, compare models", "#/compare", "compare models side by side"],
  ["Consistency", "#/trends", "repeatability trends history stable steady varies moved same result twice"], ["Queue", "#/queue", "queue running waiting turn order my runs"], ["GPU & Queue", "#/gpu", "gpu now utilisation memory power temperature"], ["Settings", "#/settings", "theme telegram alerts limits"],
  ["How to use", "#/help", "help guide"], ["Methodology", "#/help", "saw formula statistics how measured"], ["Account", "#/settings/account", "profile password devices log out"], ["Telegram alerts", "#/settings/notify", "notifications telegram chat"], ["Admin", "#/admin", "users audit log problems limits models"]];
function gsBuild() {
  var items = GS_PAGES.filter(function (x) { return (x[1] !== "#/admin" || (AUTH.user && AUTH.user.role === "admin")) && (x[1] !== "#/profile" || CP); })
    .map(function (x) { return { kind: "Page", label: x[0], sub: "", href: x[1], hay: (x[0] + " " + x[2]).toLowerCase(), rank: 0 }; });
  return allSessions().then(function (r) {
    var rows = r.ok ? r.data.sessions || [] : [], models = {};
    rows.forEach(function (s) {
      var ms = (s.models || []).map(nick).join(", ");
      items.push({ kind: "Session", label: ms || shortId(s.session_id), sub: [s.status, s.run_name ? s.run_name.split("/").pop() : null, fmtDate(s.finished_at || s.created_at)].filter(Boolean).join(", "),
                   href: "#/session/" + enc(s.session_id), rank: 2,
                   hay: [s.session_id, (s.models || []).join(" "), s.run_name, s.notes, (s.tags || []).join(" "), s.owner || s.owner_username, s.gpu, s.status].join(" ").toLowerCase() });
      (s.models || []).forEach(function (m) { models[m] = (models[m] || 0) + 1; });
    });
    Object.keys(models).forEach(function (m) {
      items.push({ kind: "Model", label: short(m), sub: models[m] + " session" + (models[m] === 1 ? "" : "s") + ", show them", href: "#/sessions", hay: m.toLowerCase(), rank: 1, model: m });
    });
    return items;
  });
}
function gsRender() {
  var q = $("gs-q").value.trim().toLowerCase(), words = q.split(/\s+/).filter(Boolean);
  GS.shown = GS.items.filter(function (x) { return words.every(function (w) { return x.hay.indexOf(w) >= 0; }); })
    .sort(function (a, b) {
      var pa = words.length && a.label.toLowerCase().indexOf(words[0]) === 0 ? 0 : 1, pb = words.length && b.label.toLowerCase().indexOf(words[0]) === 0 ? 0 : 1;
      return pa - pb || a.rank - b.rank;
    }).slice(0, words.length ? 40 : 14);
  GS.sel = Math.min(GS.sel, Math.max(0, GS.shown.length - 1));
  $("gs-list").innerHTML = GS.shown.length ? GS.shown.map(function (x, i) {
    return '<li role="option" id="gs-o' + i + '" data-i="' + i + '" aria-selected="' + (i === GS.sel) + '"><span class="gs-kind">' + esc(x.kind) + '</span><span>' + esc(x.label) + '</span><span class="gs-sub">' + esc(x.sub) + '</span></li>';
  }).join("") : '<li class="muted" aria-disabled="true">Nothing matches.</li>';
  $("gs-q").setAttribute("aria-activedescendant", GS.shown.length ? "gs-o" + GS.sel : "");
}
function gsOpen() {
  if (!$("gs").hidden) return;
  GS.last = document.activeElement;
  $("gs").hidden = false; $("gs-q").value = ""; GS.sel = 0; GS.items = GS.items.length ? GS.items : [];
  gsRender(); $("gs-q").focus();
  gsBuild().then(function (items) { GS.items = items; if (!$("gs").hidden) gsRender(); });
}
function gsClose() { $("gs").hidden = true; if (GS.last && GS.last.focus) GS.last.focus(); }
function gsGo(x) {
  if (!x) return;
  gsClose();
  if (x.model) { location.hash = "#/sessions"; setTimeout(function () { $("flt-q").value = x.model; loadSessions(); }, 0); return; }
  if (location.hash === x.href) route(); else location.hash = x.href;
  if (x.label === "Methodology") setTimeout(function () { var m = $("help-method"); if (m) m.scrollIntoView({ block: "start" }); }, 50);
}
// no search button: Ctrl+K (or Cmd+K) opens the search
$("gs-q").addEventListener("input", function () { GS.sel = 0; gsRender(); });
$("gs-q").addEventListener("keydown", function (ev) {
  if (ev.key === "ArrowDown" || ev.key === "ArrowUp") {
    ev.preventDefault();
    GS.sel = (GS.sel + (ev.key === "ArrowDown" ? 1 : -1) + Math.max(1, GS.shown.length)) % Math.max(1, GS.shown.length);
    gsRender(); var o = $("gs-o" + GS.sel); if (o) o.scrollIntoView({ block: "nearest" });
  } else if (ev.key === "Enter") { ev.preventDefault(); gsGo(GS.shown[GS.sel]); }
});
$("gs-list").addEventListener("click", function (ev) { var li = ev.target.closest("li[data-i]"); if (li) gsGo(GS.shown[+li.getAttribute("data-i")]); });
$("gs").addEventListener("click", function (ev) { if (ev.target.id === "gs") gsClose(); });
document.addEventListener("keydown", function (ev) {
  var typing = /^(INPUT|TEXTAREA|SELECT)$/.test((document.activeElement || {}).tagName || "") || (document.activeElement || {}).isContentEditable;
  if ((ev.key === "k" || ev.key === "K") && (ev.ctrlKey || ev.metaKey)) { ev.preventDefault(); if ($("gs").hidden) gsOpen(); else gsClose(); return; }
  if (ev.key === "/" && !typing && $("gs").hidden && document.querySelector(".mainnav") && !document.querySelector(".mainnav").hidden) { ev.preventDefault(); gsOpen(); return; }
  if (ev.key === "Escape" && !$("gs").hidden) { ev.preventDefault(); gsClose(); }
  if (ev.key === "Tab" && !$("gs").hidden) { ev.preventDefault(); $("gs-q").focus(); }      // focus stays in the dialog
});
