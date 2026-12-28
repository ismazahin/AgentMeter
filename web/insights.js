/* AgentMeter session insights — read-only derivations from a stored session_results.json.
 *
 * Every function here only re-reads numbers the analysis already stored (no new
 * measurement, no re-scoring of the locked study): key findings, the per-criterion
 * profile, and the other views of the session tabs. The app (web/app.html) draws
 * them; the maths lives here so it is node-tested (tests/test_insights.py).
 *
 * Works in the browser (window.INSIGHTS) and under node (module.exports).
 */
(function (global) {
  var CRIT = ["accuracy", "latency", "vram", "tokens"];
  // The SAW score is resource efficiency only. Agreement with the reference labels enters through the
  // Balanced score (balancedScore), the main result of a labelled session.
  var ECRIT = ["latency", "vram", "tokens"];

  function bare(m) { return String(m || "").replace(/^mock:/, ""); }
  function short(m) { return bare(m).split("/").pop(); }
  function num(v) { return v != null && isFinite(+v) ? +v : null; }
  function time(v) {
    if (v == null) return "—";
    return v < 1 ? (v * 1000).toFixed(v < 0.01 ? 2 : 1) + " ms" : v.toFixed(2) + " s";
  }
  function pct(v, d) { return v == null ? "—" : (v * 100).toFixed(d == null ? 1 : d) + "%"; }

  // A criterion is missing when it was not MEASURED (its raw value is absent for every model,
  // or accuracy on unlabelled flows) — never because a measured value scores 0 (e.g. 0% accuracy).
  var RAW_KEY = { accuracy: "accuracy_pct", latency: "latency_s", vram: "vram_mb", tokens: "tokens_total" };
  function missingCriteria(res) {
    var p8 = res.phase8 || {}, lab = !!(res.session || {}).accuracy_available;
    var raw = (p8.raw_criteria && p8.raw_criteria.length ? p8.raw_criteria : p8.saw_table) || [];
    var out = {};
    CRIT.forEach(function (k) {
      out[k] = (k === "accuracy" && !lab) || (raw.length ? raw.every(function (r) { return num(r[RAW_KEY[k]]) == null; })
        : (p8.normalised || []).every(function (n) { return !num(n[k]); }));       // older files: no raw values
    });
    return out;
  }

  // ---- Overview: per-criterion profile ----------------------------------------------
  // The three efficiency criteria of the SAW score, normalised against the study targets
  // (1 = meets the target), per model. A criterion with no readings for any model is flagged, not drawn as 0.
  function criteriaProfile(res) {
    var p8 = res.phase8 || {};
    var rows = (p8.normalised || []).map(function (n) {
      var s = {};
      ECRIT.forEach(function (k) { s[k] = num(n[k]); });
      return { model: bare(n.model), scores: s };
    });
    return { criteria: ECRIT.slice(), rows: rows, missing: missingCriteria(res), targets: p8.targets || {} };
  }

  // ---- Overview: key findings ------------------------------------------------------
  // Short sentences, each tied to one stored number. Order: the measured difference,
  // the tail, where the time goes, the agentic overhead, cost, accuracy (context).
  // "16-bit, 1 agent" from a variant (sessions stored before the singular was fixed said "1 agents")
  function sizeAgents(v) {
    var n = +(v || {}).agents || 4, p = { "4bit": "4-bit", "8bit": "8-bit", "16bit": "16-bit" }[(v || {}).precision] || "4-bit";
    return p + ", " + n + " agent" + (n === 1 ? "" : "s");
  }
  function agTitle(a) { a = String(a || ""); return a.charAt(0).toUpperCase() + a.slice(1); }
  function keyFindings(res) {
    var out = [], rel = res.relative_comparison, pm = res.per_model || [];
    if (rel && rel.metrics) {
      var wins = rel.metrics.filter(function (m) {
        return m.available && m.winner && m.winner !== "tie" && m.metric !== "accuracy" && m.pct_better != null;
      }).sort(function (a, b) { return b.pct_better - a.pct_better; });
      if (wins.length) {
        var w = wins[0];
        out.push({ key: "gap", text: "The biggest measured gap is that " + short(w.winner) + " is " + w.pct_better + "% better on " + w.label + (w.runner_up ? " than the runner-up, " + short(w.runner_up) : "") +
          (w.p_value != null ? " (p = " + (+w.p_value).toPrecision(2) + ")" : "") + "." });
      } else {
        out.push({ key: "gap", text: "No efficiency metric separates the models beyond the tie range." });
      }
    }
    var tails = pm.map(function (m) {
      var e = (m.efficiency || {}).end_to_end || {};
      return { model: m.model, ratio: e.median_latency_s ? e.p95_latency_s / e.median_latency_s : null, p95: e.p95_latency_s };
    }).filter(function (t) { return t.ratio != null; }).sort(function (a, b) { return b.ratio - a.ratio; });
    if (tails.length) {
      var t = tails[0];
      out.push({ key: "tail", text: (pm.length > 1 ? short(t.model) + ": the" : "The") + " slowest 5% of flows take " + t.ratio.toFixed(1) + "× the median (" + time(t.p95) + ")." });
    }
    var ag = (res.agents || {}).per_model || [];
    // one agent: where the time goes and what is passed on say nothing; one plain line instead
    var one = ag.length && ag.every(function (m) { return (m.agents || []).length === 1; });
    if (one) ag.forEach(function (m) {
      var a = m.agents[0], tok = num(a.mean_input_tokens) != null && num(a.mean_output_tokens) != null ? num(a.mean_input_tokens) + num(a.mean_output_tokens) : null;
      out.push({ key: "agent", text: "One agent. " + agTitle(a.agent) + " reads the flow and answers in one call for " + short(m.model) +
        (num(a.mean_latency_s) != null ? ", " + (+a.mean_latency_s).toFixed(2) + " s" : "") + (tok != null ? " and " + Math.round(tok).toLocaleString("en-US") + " tokens per flow" : "") +
        ", with nothing passed between agents." });
    });
    var tops = one ? [] : ag.map(function (m) {
      var top = (m.agents || []).slice().sort(function (a, b) { return (b.latency_share || 0) - (a.latency_share || 0); })[0];
      return top && top.latency_share != null ? { model: m.model, agent: top.agent, share: top.latency_share } : null;
    }).filter(Boolean);
    if (tops.length > 1 && tops.every(function (x) { return x.agent === tops[0].agent; })) {
      out.push({ key: "agent", text: agTitle(tops[0].agent) + " is the slowest step for every model (" +
        tops.map(function (x) { return pct(x.share, 0) + " for " + short(x.model); }).join(", ") + " of each flow)." });
    } else {
      tops.forEach(function (x) { out.push({ key: "agent", text: (tops.length > 1 ? short(x.model) + ": " : "") + agTitle(x.agent) + " takes " + pct(x.share, 0) + " of each flow." }); });
    }
    var ov = ag.map(function (m) { return { model: m.model, share: num((m.overhead || {}).handoff_share_of_total) }; })
      .filter(function (o) { return o.share != null; }).sort(function (a, b) { return b.share - a.share; });
    if (ov.length && !one) {
      out.push({ key: "overhead", text: "Earlier answers sent again are " + pct(ov[0].share, 0) + " of all tokens" + (ov.length > 1 ? " for " + short(ov[0].model) : "") + "." });
    }
    var ce = ((res.cost_energy || {}).per_model || []).filter(function (r) { return r.cost_per_1k_flows_usd != null; })
      .sort(function (a, b) { return a.cost_per_1k_flows_usd - b.cost_per_1k_flows_usd; });
    if (ce.length) {
      var usd = function (v) { return "$" + v.toFixed(v >= 0.1 ? 2 : 4); };
      out.push({ key: "cost", text: ce.length > 1 ? "Cheapest: " + short(ce[0].model) + ", " + usd(ce[0].cost_per_1k_flows_usd) + " per 1,000 flows (" + usd(ce[ce.length - 1].cost_per_1k_flows_usd) + " for " + short(ce[ce.length - 1].model) + ")."
        : usd(ce[0].cost_per_1k_flows_usd) + " per 1,000 flows." });
    } else if (res.cost_energy) {
      out.push({ key: "cost", text: "Cost and energy were not measured in this run (" + ((((res.cost_energy || {}).per_model || [])[0] || {}).cost_reason || "no GPU") + ")." });
    }
    var rl = ((res.output_reliability || {}).per_model || []).filter(function (m) { return num(m.valid_rate) != null; })
      .sort(function (a, b) { return a.valid_rate - b.valid_rate; });
    if (rl.length && rl.every(function (m) { return m.valid_rate === 1; })) {
      out.push({ key: "valid", text: rl.length > 1 ? "Every model gave a usable answer on every flow." : "A usable answer on every flow." });
    } else if (rl.length) {
      out.push({ key: "valid", text: (rl.length > 1 ? short(rl[0].model) + ": u" : "U") + "sable answers on " + pct(rl[0].valid_rate) + " of flows (" + (rl[0].n_flows - rl[0].valid) + " without one)." });
    }
    return out;
  }

  // ---- Ranking -> Robustness: how far can one weight move before #1 changes? ---------
  // For each criterion k its weight t runs 0..1 while the other weights keep their stored
  // ratios (w_j * (1 - t) / (1 - w_k)); each model's composite is linear in t, so the
  // leader only changes where two lines cross. Returns, per criterion, the segments of
  // t with their leader, and the stable interval around the stored weight.
  var EPS = 1e-9;
  function weightStability(res, weights) {
    var p8 = res.phase8 || {};
    var w0 = {}, tot = 0;      // efficiency only: the accuracy weight is 0, the others renormalised
    CRIT.forEach(function (k) { w0[k] = k === "accuracy" ? 0 : Math.max(0, +((weights || p8.weights || {})[k]) || 0); tot += w0[k]; });
    CRIT.forEach(function (k) { w0[k] = tot ? w0[k] / tot : 0.25; });
    var models = (p8.normalised || []).map(function (n) { var s = {}; CRIT.forEach(function (k) { s[k] = num(n[k]) || 0; }); return { model: bare(n.model), s: s }; });
    function leaderAt(k, t) {
      var rest = 1 - w0[k], best = null, bestV = -Infinity, tie = false;
      models.forEach(function (m) {
        var v = t * m.s[k];
        CRIT.forEach(function (j) { if (j !== k) v += (rest > EPS ? w0[j] * (1 - t) / rest : (1 - t) / 3) * m.s[j]; });
        if (v > bestV + EPS) { best = m.model; bestV = v; tie = false; } else if (Math.abs(v - bestV) <= EPS) tie = true;
      });
      return tie ? null : best;          // null: the top place is a tie at this weight
    }
    var crits = ECRIT, miss = missingCriteria(res);
    var rows = crits.map(function (k) {
      var noData = miss[k], STEPS = 1000, segs = [];
      for (var i = 0; i <= STEPS; i++) {
        var t = i / STEPS, l = leaderAt(k, t), last = segs[segs.length - 1];
        if (last && last.leader === l) last.to = t; else segs.push({ from: t, to: t, leader: l });
      }
      // a tie at a single point (e.g. weight 1 on a criterion where every model scores the same)
      // is not a range: fold it into its neighbour and say so
      var pointTie = null;
      segs = segs.filter(function (sg, i) {
        var drop = sg.leader === null && sg.from === sg.to && segs.length > 1;
        if (drop) { pointTie = sg.from; if (i > 0) segs[i - 1].to = sg.to; else segs[1].from = sg.from; }
        return !drop;
      });
      var here = leaderAt(k, w0[k]), stable = null;
      segs.forEach(function (sg) { if (sg.leader === here && w0[k] >= sg.from - 0.0005 && w0[k] <= sg.to + 0.0005) stable = [sg.from, sg.to]; });
      return { criterion: k, stored: w0[k], leader: here, no_data: noData, segments: segs, stable: stable,
               changes: segs.length > 1, point_tie: pointTie };
    });
    return { models: models.map(function (m) { return m.model; }), weights: w0, rows: rows };
  }
  function stabilitySentence(row) {
    var r2 = function (v) { return v.toFixed(2); };
    if (row.no_data) return "This run has no readings for this criterion, so its weight changes nothing.";
    if (!row.leader) return "At the stored weight (" + r2(row.stored) + ") the top place is a tie.";
    if (!row.changes) return short(row.leader) + " stays first for any weight from 0 to 1" +
      (row.point_tie != null ? " (at exactly " + r2(row.point_tie) + " every model ties)" : "") + ".";
    var s = row.stable;
    return short(row.leader) + " stays first while this weight is between " + r2(s[0]) + " and " + r2(s[1]) + " (stored " + r2(row.stored) + ").";
  }

  // ---- Accuracy: precision / recall / F1 per class, from the stored confusion matrices ----
  // rows = true label, columns = predicted. "Unparseable" is a column only: a miss for the
  // true class (lowers recall), never a false positive of a class.
  var UNPARSEABLE = "Unparseable";
  function classMetrics(res) {
    if (!(res.session || {}).accuracy_available) return { available: false, models: [] };
    var models = (res.per_model || []).map(function (m) {
      var cm = (m.accuracy || {}).confusion || {}, classes = Object.keys(cm).filter(function (c) { return c !== UNPARSEABLE; });
      var rows = classes.map(function (c) {
        var tp = +(cm[c] || {})[c] || 0, support = 0, fp = 0;
        Object.keys(cm[c] || {}).forEach(function (p) { support += +cm[c][p] || 0; });
        classes.forEach(function (t) { if (t !== c) fp += +((cm[t] || {})[c]) || 0; });
        var fn = support - tp, prec = tp + fp ? tp / (tp + fp) : null, rec = support ? tp / support : null;
        var f1 = prec != null && rec != null && prec + rec > 0 ? 2 * prec * rec / (prec + rec) : (prec == null && rec == null ? null : 0);
        return { cls: c, support: support, tp: tp, fp: fp, fn: fn, precision: prec, recall: rec, f1: f1 };
      });
      // macro average over the classes present in the data; an undefined precision (class never
      // predicted) counts as 0, as scikit-learn's zero_division=0 does
      function macro(k) { var v = rows.filter(function (r) { return r.support > 0; }); return v.length ? v.reduce(function (a, r) { return a + (r[k] || 0); }, 0) / v.length : null; }
      var mix = [], unp = 0, n = 0;
      classes.forEach(function (t) {
        Object.keys(cm[t] || {}).forEach(function (p) {
          var c = +cm[t][p] || 0; n += c;
          if (p === UNPARSEABLE) unp += c;
          else if (p !== t && c > 0) mix.push({ truth: t, predicted: p, count: c, share: null });
        });
      });
      mix.forEach(function (x) { var sup = rows.filter(function (r) { return r.cls === x.truth; })[0].support; x.share = sup ? x.count / sup : null; });
      mix.sort(function (a, b) { return b.count - a.count || (a.truth < b.truth ? -1 : 1); });
      return { model: bare(m.model), classes: rows, macro: { precision: macro("precision"), recall: macro("recall"), f1: macro("f1") },
               mixups: mix.slice(0, 5), unparseable: unp, n: n };
    }).filter(function (m) { return m.classes.length; });
    return { available: models.length > 0, models: models };
  }

  // ---- Performance -> Latency: histogram small multiples (shared bins, shared count scale) ----
  function latencyHistogram(res) {
    var ld = res.latency_distribution;
    if (!ld || !(ld.bin_edges_s || []).length) return null;
    var e = ld.bin_edges_s, lo = e[0], span = (e[e.length - 1] - lo) || 1;
    var pos = function (v) { return v == null ? null : Math.max(0, Math.min(1, (v - lo) / span)); };
    var ymax = 0;
    var models = (ld.per_model || []).map(function (r) {
      var bins = (r.histogram || []).map(function (c, i) { ymax = Math.max(ymax, c); return { from: e[i], to: e[i + 1], count: c }; });
      return { model: bare(r.model), n: r.n, bins: bins, small_sample: !!r.small_sample,
               marks: ["p50", "p95", "p99"].map(function (k) { return { key: k, value: r[k], pos: pos(r[k]) }; }) };
    });
    return { edges: e, ymax: ymax, models: models, metric: ld.metric };
  }

  // ---- Performance -> Statistics: effect sizes (Cliff's delta, unitless) + per-metric CI ----
  var MAGNITUDE = [["negligible", 0.147], ["small", 0.33], ["medium", 0.474], ["large", 1]];   // Romano et al.
  function effectSizes(res) {
    var ef = res.effect_sizes;
    if (!ef || ef.skipped || !ef.metrics) return null;
    return { model_a: bare(ef.model_a), model_b: bare(ef.model_b), bands: MAGNITUDE,
      rows: ef.metrics.map(function (m) {
        if (!m.available) return { metric: m.metric, available: false, reason: m.reason };
        var half = Math.max(Math.abs(m.ci95_low), Math.abs(m.ci95_high), Math.abs(m.diff_mean_a_minus_b)) * 1.15 || 1;
        return { metric: m.metric, available: true, delta: m.cliffs_delta, magnitude: m.magnitude, diff: m.diff_mean_a_minus_b,
                 low: m.ci95_low, high: m.ci95_high, excludes_zero: !!m.ci_excludes_zero, p: m.kruskal_wallis_p,
                 // symmetric axis around 0 for the CI strip; positions are fractions of it
                 half_range: half, pos: { low: (m.ci95_low + half) / (2 * half), high: (m.ci95_high + half) / (2 * half), diff: (m.diff_mean_a_minus_b + half) / (2 * half) } };
      }) };
  }

  // ---- Agent Analysis: the hand-off graph ----------------------------------------------
  // agents.handoffs[x] lists the agents whose output x's prompt re-sends; an edge carries the
  // sender's mean output tokens per flow (the basis of the stored overhead estimate).
  function handoffGraph(res) {
    var ag = res.agents;
    if (!ag || !ag.handoffs) return null;
    var order = ag.agent_order || ["perceive", "reason", "decide", "act"];
    return { agents: order, per_model: (ag.per_model || []).map(function (m) {
      var by = {};
      (m.agents || []).forEach(function (a) { by[a.agent] = a; });
      var edges = [];
      order.forEach(function (to) {
        (ag.handoffs[to] || []).forEach(function (from) {
          edges.push({ from: from, to: to, tokens: num((by[from] || {}).mean_output_tokens) });
        });
      });
      var nodes = order.map(function (a) {
        var x = by[a] || {};
        return { agent: a, latency_s: num(x.mean_latency_s), share: num(x.latency_share), in_tokens: num(x.mean_input_tokens), out_tokens: num(x.mean_output_tokens) };
      });
      var resent = edges.reduce(function (t, e) { return t + (e.tokens || 0); }, 0);
      return { model: bare(m.model), nodes: nodes, edges: edges, resent_tokens: resent };
    }) };
  }

  // ---- Agent Analysis: time per agent by attack class ---------------------------------------
  function classAgentTime(res) {
    var rows = ((res.per_class || {}).per_agent || []);
    if (!rows.length) return null;
    var order = ((res.agents || {}).agent_order) || ["perceive", "reason", "decide", "act"];
    var models = [], classes = [], cell = {};
    rows.forEach(function (r) {
      var m = bare(r.model);
      if (models.indexOf(m) < 0) models.push(m);
      if (classes.indexOf(r["class"]) < 0) classes.push(r["class"]);
      cell[m + "\u0000" + r["class"] + "\u0000" + r.agent_name] = r;
    });
    var ymax = 0;
    var per_model = models.map(function (m) {
      return { model: m, rows: classes.map(function (c) {
        var parts = order.map(function (a) { var r = cell[m + "\u0000" + c + "\u0000" + a]; return { agent: a, s: r ? num(r.mean_wall_s) : null }; });
        var total = parts.reduce(function (t, p) { return t + (p.s || 0); }, 0), n = null;
        order.forEach(function (a) { var r = cell[m + "\u0000" + c + "\u0000" + a]; if (r && n == null) n = r.n; });
        parts.forEach(function (p) { p.share = total ? (p.s || 0) / total : null; });
        ymax = Math.max(ymax, total);
        var top = parts.slice().sort(function (x, y) { return (y.s || 0) - (x.s || 0); })[0];
        return { cls: c, n: n, total: total, parts: parts, slowest_agent: top && top.s ? top.agent : null };
      }) };
    });
    return { agents: order, classes: classes, max_total: ymax, per_model: per_model };
  }

  // ---- Cost & Energy: project the measured per-flow numbers onto a daily workload -----------
  // Same basis as the stored cost (mean latency x GPU price, flows one at a time on one GPU):
  // GPU-hours/day = N x latency / 3600; one GPU handles 86,400 / latency flows a day.
  function workloadProjection(res, opts) {
    var n = Math.max(0, +((opts || {}).flows_per_day) || 0), price = num((opts || {}).usd_per_hour);
    var grid = num((opts || {}).grid_g_per_kwh);           // grid carbon intensity, g CO2 per kWh
    var ce = {};
    ((res.cost_energy || {}).per_model || []).forEach(function (r) { ce[bare(r.model)] = r; });
    var stored = num((((res.cost_energy || {}).price) || {}).usd_per_hour);
    var real = ((res.environment || {}).provider) === "real";
    return { flows_per_day: n, grid_g_per_kwh: grid, usd_per_hour: price != null ? price : stored, price_source: price != null ? "yours" : stored != null ? "stored" : null, real: real,
      models: (res.per_model || []).map(function (m) {
        var lat = num((((m.efficiency || {}).end_to_end) || {}).mean_latency_s), c = ce[bare(m.model)] || {};
        var gpuH = lat != null ? n * lat / 3600 : null, cap = lat ? 86400 / lat : null, p = price != null ? price : stored;
        var whK = num(c.wh_per_1k_flows);
        return { model: bare(m.model), mean_latency_s: lat, gpu_hours_per_day: gpuH, capacity_per_gpu_day: cap,
                 utilisation: cap ? n / cap : null, gpus_needed: cap ? Math.max(1, Math.ceil(n / cap - 1e-9)) : null,
                 cost_per_day: gpuH != null && p != null ? gpuH * p : null,
                 cost_per_month: gpuH != null && p != null ? gpuH * p * 30 : null,
                 kwh_per_day: whK != null ? n / 1000 * whK / 1000 : null,
                 co2_kg_per_day: whK != null && grid != null ? n / 1000 * whK / 1000 * grid / 1000 : null };
      }) };
  }

  // ---- Cost & Energy: what one VALID answer costs (flows without a usable answer are paid for too) ----
  function costPerValid(res) {
    var orl = {};
    ((res.output_reliability || {}).per_model || []).forEach(function (r) { orl[bare(r.model)] = r; });
    if (!Object.keys(orl).length) return null;
    var ce = {};
    ((res.cost_energy || {}).per_model || []).forEach(function (r) { ce[bare(r.model)] = r; });
    return (res.per_model || []).map(function (m) {
      var r = orl[bare(m.model)] || {}, v = num(r.valid_rate), lat = num((((m.efficiency || {}).end_to_end) || {}).mean_latency_s), c = ce[bare(m.model)] || {};
      var ok = v != null && v > 0;
      return { model: bare(m.model), valid_rate: v,
               gpu_s_per_valid: ok && lat != null ? lat / v : null,
               usd_per_1k_valid: ok && c.cost_per_1k_flows_usd != null ? c.cost_per_1k_flows_usd / v : null,
               wh_per_valid: ok && c.wh_per_flow != null ? c.wh_per_flow / v : null,
               flows_per_valid: ok ? 1 / v : null };
    });
  }

  // ---- Recommendations: fit against common deployment profiles ------------------------------
  // Fixed, documented thresholds (view only; "Your limits" checks your own). Each cell is
  // pass / fail / no_data against one stored number of the model.
  var PROFILES = [
    { id: "gpu8", group: "GPU memory", label: "Fits an 8 GB GPU", metric: "total_peak_mb", max: 8192, unit: "MB" },
    { id: "gpu16", group: "GPU memory", label: "Fits a 16 GB GPU", metric: "total_peak_mb", max: 16384, unit: "MB" },
    { id: "gpu24", group: "GPU memory", label: "Fits a 24 GB GPU", metric: "total_peak_mb", max: 24576, unit: "MB" },
    { id: "rt2", group: "Response time", label: "Interactive: p95 ≤ 2 s", metric: "p95_latency_s", max: 2, unit: "s" },
    { id: "rt10", group: "Response time", label: "Near real-time: p95 ≤ 10 s", metric: "p95_latency_s", max: 10, unit: "s" },
    { id: "rt60", group: "Response time", label: "Batch: mean ≤ 60 s", metric: "mean_latency_s", max: 60, unit: "s" },
    { id: "vol10k", group: "Volume on one GPU", label: "10,000 flows a day", metric: "capacity_per_day", min: 10000, unit: "flows" },
    { id: "vol100k", group: "Volume on one GPU", label: "100,000 flows a day", metric: "capacity_per_day", min: 100000, unit: "flows" },
    { id: "usd1", group: "Budget", label: "≤ $1 per 1,000 flows", metric: "cost_per_1k_flows_usd", max: 1, unit: "USD" },
    { id: "usd10", group: "Budget", label: "≤ $10 per 1,000 flows", metric: "cost_per_1k_flows_usd", max: 10, unit: "USD" }
  ];
  function deploymentFit(res) {
    var mem = {}, ce = {};
    ((res.memory || {}).per_model || []).forEach(function (r) { mem[bare(r.model)] = r; });
    ((res.cost_energy || {}).per_model || []).forEach(function (r) { ce[bare(r.model)] = r; });
    var models = (res.per_model || []).map(function (m) {
      var e = ((m.efficiency || {}).end_to_end) || {}, k = bare(m.model), mm = mem[k] || {}, cc = ce[k] || {};
      var v = { total_peak_mb: num(mm.total_peak_mb), p95_latency_s: num(e.p95_latency_s), mean_latency_s: num(e.mean_latency_s),
                capacity_per_day: num(e.mean_latency_s) ? 86400 / e.mean_latency_s : null, cost_per_1k_flows_usd: num(cc.cost_per_1k_flows_usd) };
      var why = { total_peak_mb: mm.reason || mm.status || "not measured", cost_per_1k_flows_usd: cc.cost_reason || cc.cost_status || "not measured" };
      var cells = PROFILES.map(function (p) {
        var x = v[p.metric];
        if (x == null) return { id: p.id, result: "no_data", value: null, reason: why[p.metric] || "not measured" };
        var ok = p.max != null ? x <= p.max : x >= p.min;
        return { id: p.id, result: ok ? "pass" : "fail", value: x };
      });
      return { model: k, values: v, cells: cells, passes: cells.filter(function (c) { return c.result === "pass"; }).length };
    });
    return { profiles: PROFILES, models: models };
  }

  // ---- Performance -> Latency: latency over the run (stored latency_trend), shared y range ----
  function latencyTrend(res) {
    var lt = res.latency_trend;
    if (!lt || !(lt.per_model || []).length) return null;
    var ymax = 0;
    var models = lt.per_model.map(function (m) {
      (m.points || []).forEach(function (p) { ymax = Math.max(ymax, p[1] || 0, p[2] || 0); });
      return { model: bare(m.model), n: m.n, window: m.window, thinned: !!m.thinned, drift: m.drift || {},
               points: (m.points || []).map(function (p) { return { flow: p[0], latency_s: p[1], median_s: p[2] }; }) };
    });
    return { ymax: ymax, method: lt.method, models: models };
  }

  // ---- Cost & Energy: the GPU over the session (stored gpu_timeline) -----------------------
  function gpuTimeline(res) {
    var g = res.gpu_timeline;
    if (!g) return null;
    if (!g.sampled) return { sampled: false, reason: g.reason };
    var pts = (g.points || []).map(function (p) { return { t: p[0], power_w: p[1], util_pct: p[2], mem_mb: p[3] }; });
    var max = function (k) { return pts.reduce(function (m, p) { return p[k] != null && p[k] > m ? p[k] : m; }, 0); };
    return { sampled: true, method: g.method, interval_s: g.interval_s, n_samples: g.n_samples, has_util: !!g.has_util, has_mem: !!g.has_mem,
             t_max: pts.length ? pts[pts.length - 1].t : 0, power_max: max("power_w"), mem_max: max("mem_mb"), points: pts,
             windows: (g.windows || []).map(function (w) { return { model: bare(w.model), from_s: w.from_s, to_s: w.to_s }; }),
             idle: (g.idle || []).map(function (w) { return { model: bare(w.model), from_s: w.from_s, to_s: w.to_s }; }),
             per_model: (g.per_model || []).map(function (m) { var o = {}; Object.keys(m).forEach(function (k) { o[k] = m[k]; }); o.model = bare(m.model); return o; }),
             synthetic: !!g.synthetic, markers: timelineMarkers(g.markers) };
  }
  // flows and agent turns on the GPU timeline (annotations), and what was running at time x
  function timelineMarkers(mk) {
    var flows = ((mk && mk.flows) || []).map(function (f) {
      return { model: bare(f.model), flow: f.flow, t_s: f.t_s, end_s: f.end_s,
               agents: (f.agents || []).map(function (a) { return { agent: a[0], from_s: a[1], to_s: a[2] }; }) };
    });
    var agents = [];
    flows.forEach(function (f) { f.agents.forEach(function (a) { if (agents.indexOf(a.agent) < 0) agents.push(a.agent); }); });
    return { flows: flows, agents: agents, thinned: !!(mk && mk.agent_turns_thinned), method: (mk && mk.method) || "" };
  }
  // What was running at x. `minW` (seconds, optional): the narrowest span the lane draws, so a turn
  // shorter than that still answers for the strip it is drawn over (the later turn is drawn on top).
  function runningAt(markers, x, minW) {
    var fl = (markers && markers.flows) || [], w = minW || 0;
    var end = function (from, to) { return Math.max(to, from + w); };
    for (var i = 0; i < fl.length; i++) {
      var f = fl[i], ags = f.agents || [], last = ags.length ? ags[ags.length - 1] : null;
      if (x >= f.t_s && x <= Math.max(end(f.t_s, f.end_s), last ? end(last.from_s, last.to_s) : f.end_s)) {
        var a = null;
        ags.forEach(function (t) { if (x >= t.from_s && x <= end(t.from_s, t.to_s)) a = t; });
        return { model: f.model, flow: f.flow, agent: a ? a.agent : null };
      }
    }
    return null;
  }

  // ---- Repeatability: the same models on the same flows, GPU and settings, across sessions ----
  // Input: the /api/compare/merged answer (runs + rows of stored values, one column per run).
  // Spread per model and metric (sample SD, coefficient of variation, min-max range) and how
  // often the faster model of this session was also the faster one in the other sessions.
  var REPEAT_METRICS = [["mean_latency_s", "Mean latency per flow", "s"], ["p95_latency_s", "p95 latency", "s"],
    ["mean_tokens_per_flow", "Tokens per flow", "tokens"], ["total_peak_mb", "Total peak VRAM", "MB"],
    ["wh_per_flow", "Energy per flow", "Wh"], ["saw_composite_100", "SAW score", "points"]];
  function repeatability(merged, sessionId) {
    var runs = (merged && merged.runs) || [], rows = {};
    ((merged && merged.rows) || []).forEach(function (r) { rows[r.metric] = r.values || []; });
    var models = [];
    runs.forEach(function (r) { if (models.indexOf(r.model) < 0) models.push(r.model); });
    var sessions = [];
    runs.forEach(function (r) { if (sessions.indexOf(r.session) < 0) sessions.push(r.session); });
    var mine = runs.filter(function (r) { return r.session === sessionId; }).map(function (r) { return r.model; });
    var out = models.filter(function (m) { return mine.indexOf(m) >= 0; }).map(function (m) {
      var idx = []; runs.forEach(function (r, i) { if (r.model === m) idx.push(i); });
      var metrics = REPEAT_METRICS.filter(function (d) { return rows[d[0]]; }).map(function (d) {
        var vals = idx.map(function (i) { return { session: runs[i].session, value: num(rows[d[0]][i]), current: runs[i].session === sessionId }; })
          .filter(function (v) { return v.value != null; });
        if (!vals.length) return null;
        var xs = vals.map(function (v) { return v.value; }), n = xs.length, mean = xs.reduce(function (a, b) { return a + b; }, 0) / n;
        var sd = n > 1 ? Math.sqrt(xs.reduce(function (a, x) { return a + (x - mean) * (x - mean); }, 0) / (n - 1)) : null;
        var lo = Math.min.apply(null, xs), hi = Math.max.apply(null, xs);
        return { metric: d[0], label: d[1], unit: d[2], n: n, values: vals, mean: mean, sd: sd, min: lo, max: hi,
                 cov: sd != null && mean ? sd / Math.abs(mean) : null, range_pct: mean ? (hi - lo) / Math.abs(mean) : null };
      }).filter(Boolean);
      return { model: bare(m), n_runs: idx.length, metrics: metrics };
    });
    // the faster model (mean latency) in every session that ran both of this session's models
    var leader = null;
    if (mine.length === 2 && rows.mean_latency_s) {
      var lead = function (sid) {
        var v = mine.map(function (m) { var i = -1; runs.forEach(function (r, j) { if (r.session === sid && r.model === m) i = j; }); return i < 0 ? null : num(rows.mean_latency_s[i]); });
        if (v[0] == null || v[1] == null) return undefined;
        return v[0] === v[1] ? null : bare(v[0] < v[1] ? mine[0] : mine[1]);
      };
      var cur = lead(sessionId), both = sessions.filter(function (sid) { return lead(sid) !== undefined; });
      leader = { metric: "mean_latency_s", current: cur, sessions: both.length,
                 agree: both.filter(function (sid) { return lead(sid) === cur; }).length };
    }
    return { n_sessions: sessions.length, models: out, leader: leader };
  }


  // ---- New benchmark: time and cost estimate before Run ------------------------------------
  // From earlier finished sessions of the same model on the same GPU (demo runs only for a demo
  // estimate): each model's flow-weighted mean time per flow x this set's flows, and its cost per
  // 1,000 flows likewise. Model loading / first-use downloads are not measured: never included.
  function runEstimate(sessions, opts) {
    var gpu = opts.gpu || null, demo = !!opts.demo, n = Math.max(0, +opts.n_flows || 0);
    var models = (opts.models || []).map(function (m) {
      var lat = [], cost = [], used = 0;
      (sessions || []).forEach(function (s) {
        if ((s.status !== "Done" && s.status !== "Demo") || !!s.demo !== demo) return;
        if (!demo && s.gpu !== gpu) return;
        if (!isStandard(s)) return;          // standard runs only: the caller scales by agents itself
        var row = (s.metrics || {})[m];
        var k = row && num(row.n_flows) || num(s.n_flows) || 0;
        if (!row || num(row.mean_latency_s) == null || !k) return;
        used++;
        lat.push([row.mean_latency_s, k]);
        if (num(row.cost_per_1k_flows_usd) != null) cost.push([row.cost_per_1k_flows_usd, k]);
      });
      var wmean = function (xs) { var w = xs.reduce(function (a, x) { return a + x[1]; }, 0); return w ? xs.reduce(function (a, x) { return a + x[0] * x[1]; }, 0) / w : null; };
      var l = wmean(lat), c = wmean(cost);
      return { model: m, sessions: used, mean_latency_s: l, seconds: l != null ? l * n : null,
               cost_usd: c != null ? c * n / 1000 : null };
    });
    var known = models.filter(function (m) { return m.seconds != null; });
    var all = known.length === models.length && models.length > 0;
    return { n_flows: n, gpu: demo ? "Demo (no GPU)" : gpu, models: models, complete: all,
             seconds: all ? known.reduce(function (a, m) { return a + m.seconds; }, 0) : null,
             cost_usd: all && models.every(function (m) { return m.cost_usd != null; }) ? models.reduce(function (a, m) { return a + m.cost_usd; }, 0) : null,
             unknown: models.filter(function (m) { return m.seconds == null; }).map(function (m) { return m.model; }) };
  }

  // ---- before a run: how precise will n flows be? (from earlier sessions of the same models) ----
  // The spread of latency per flow is estimated from stored summaries: (p95 − median) / 1.645 as an
  // SD, divided by the mean (CV). Detectable difference at n flows per model (two-sided 5%, 80%
  // power): (1.96 + 0.84) × CV × √(2 / n); flows for a target d: 2 × ((1.96 + 0.84) × CV / d)².
  function flowGuidance(sessions, opts) {
    var gpu = opts.gpu || null, demo = !!opts.demo, n = Math.max(0, +opts.n_flows || 0), cvs = [];
    (opts.models || []).forEach(function (m) {
      var mine = [];
      (sessions || []).forEach(function (s) {
        if ((s.status !== "Done" && s.status !== "Demo") || !!s.demo !== demo || (!demo && s.gpu !== gpu) || !isStandard(s)) return;
        var r = (s.metrics || {})[m];
        var mean = r && num(r.mean_latency_s), med = r && num(r.median_latency_s), p95 = r && num(r.p95_latency_s);
        if (mean && med != null && p95 != null && p95 >= med) mine.push((p95 - med) / 1.645 / mean);
      });
      if (mine.length) cvs.push(mine.sort(function (a, b) { return a - b; })[Math.floor(mine.length / 2)]);
    });
    if (!cvs.length || !n) return null;
    var cv = Math.max.apply(null, cvs), zs = 1.959964 + 0.841621;
    var need = function (d) { return Math.ceil(2 * Math.pow(zs * cv / d, 2)); };
    return { cv: cv, n_flows: n, detectable: zs * cv * Math.sqrt(2 / n), flows_for_10: need(0.10), flows_for_5: need(0.05), models_known: cvs.length };
  }

  // ---- Performance -> Statistics: how many flows are enough? -------------------------------
  // Normal approximation, two-sided alpha 0.05, power 0.80 (z = 1.96 + 0.84), from each model's
  // stored per-flow latency spread (advanced.latency_cov: sample SD, mean, n).
  var Z_SUM = 1.959964 + 0.841621;
  function sampleSize(res, targets) {
    var rows = (((res.advanced || {}).latency_cov) || []).map(function (r) {
      return { model: bare(r.model), n: num(r.n), mean: num(r.mean_latency_s), sd: num(r.std_latency_s) };
    }).filter(function (r) { return r.n && r.mean != null && r.sd != null; });
    targets = targets || [0.05, 0.10, 0.20];
    if (!rows.length) return null;
    if (rows.length === 1) {
      var r = rows[0], half = 1.959964 * r.sd / Math.sqrt(r.n);
      return { models: rows, single: true, ci_half_s: half, ci_rel: r.mean ? half / r.mean : null,
               needed: targets.map(function (t) { return { target: t, flows: Math.max(2, Math.ceil(Math.pow(1.959964 * r.sd / (t * r.mean), 2))) }; }) };
    }
    // 3-4 models: the two fastest (the closest race decides how many flows are needed)
    if (rows.length > 2) rows = rows.slice().sort(function (x, y) { return x.mean - y.mean; });
    var a = rows[0], b = rows[1], mbar = (a.mean + b.mean) / 2;
    var mde = Z_SUM * Math.sqrt(a.sd * a.sd / a.n + b.sd * b.sd / b.n);
    var gap = Math.abs(a.mean - b.mean);
    return { models: [a, b], single: false, mde_s: mde, mde_rel: mbar ? mde / mbar : null,
             gap_s: gap, gap_rel: mbar ? gap / mbar : null, gap_detectable: gap >= mde,
             needed: targets.map(function (t) {
               return { target: t, flows: Math.max(2, Math.ceil(Z_SUM * Z_SUM * (a.sd * a.sd + b.sd * b.sd) / Math.pow(t * mbar, 2))) };
             }) };
  }

  // ---- Overview: efficiency scorecard (each model against the best of this session) ----------
  var SCORE_DIMS = [["mean_latency_s", "Speed (mean per flow)", "s"], ["p95_latency_s", "Slow tail (p95)", "s"],
                    ["memory_mb", "GPU memory", "MB"], ["tokens", "Tokens per flow", "tokens"],
                    ["cost_per_1k", "Cost per 1,000 flows", "USD"], ["valid_rate", "Valid answers", "share"]];
  var SMALL_N = 20;              // below this many flows, ranges, the triage gate and projections are not shown
  var SAME_BAND = 0.05;          // within 5% of the best counts as "about the best"
  function scorecard(res) {
    var mem = {}, ce = {}, rl = {};
    ((res.memory || {}).per_model || []).forEach(function (r) { mem[bare(r.model)] = r; });
    ((res.cost_energy || {}).per_model || []).forEach(function (r) { ce[bare(r.model)] = r; });
    ((res.output_reliability || {}).per_model || []).forEach(function (r) { rl[bare(r.model)] = r; });
    var models = (res.per_model || []).map(function (m) {
      var e = ((m.efficiency || {}).end_to_end) || {}, k = bare(m.model), mm = mem[k] || {};
      return { model: k, v: { mean_latency_s: num(e.mean_latency_s), p95_latency_s: num(e.p95_latency_s),
        memory_mb: num(mm.total_peak_mb) != null ? num(mm.total_peak_mb) : num(e.mean_peak_vram_mb),
        tokens: num(e.mean_tokens_per_flow), cost_per_1k: num((ce[k] || {}).cost_per_1k_flows_usd), valid_rate: num((rl[k] || {}).valid_rate) } };
    });
    var dims = SCORE_DIMS.map(function (d) {
      var higher = d[0] === "valid_rate", vals = models.map(function (m) { return m.v[d[0]]; }).filter(function (x) { return x != null; });
      var best = !vals.length ? null : higher ? Math.max.apply(null, vals) : Math.min.apply(null, vals);
      return { key: d[0], label: d[1], unit: d[2], best: best, cells: models.map(function (m) {
        var x = m.v[d[0]];
        if (x == null || best == null) return { model: m.model, value: x, grade: "no_data" };
        var gap = higher ? best - x : (best ? (x - best) / best : 0);      // share points for validity, relative otherwise
        return { model: m.model, value: x, gap: gap, grade: gap <= (higher ? 0.005 : SAME_BAND) ? "best" : gap <= (higher ? 0.05 : 0.25) ? "close" : "behind" };
      }) };
    });
    return { models: models.map(function (m) { return m.model; }), dims: dims, band: SAME_BAND };
  }

  // ---- Overview: what changed since the last run of the same models on the same setup -------
  var CHANGE_METRICS = [["mean_latency_s", "Latency per flow", "s"], ["p95_latency_s", "p95 latency", "s"], ["mean_tokens_per_flow", "Tokens per flow", "tokens"],
                        ["total_peak_mb", "Total peak VRAM", "MB"], ["cost_per_1k_flows_usd", "Cost per 1,000 flows", "USD"], ["wh_per_flow", "Energy per flow", "Wh"]];
  function whatChanged(merged, sessionId) {
    var runs = (merged && merged.runs) || [], rows = {};
    ((merged && merged.rows) || []).forEach(function (r) { rows[r.metric] = r.values || []; });
    var mine = runs.map(function (r, i) { return [r, i]; }).filter(function (x) { return x[0].session === sessionId; });
    var out = mine.map(function (x) {
      var cur = x[0], ci = x[1], prev = null;
      runs.forEach(function (r, i) {
        if (r.model === cur.model && r.session !== sessionId && r.created_at && cur.created_at && r.created_at < cur.created_at &&
            (!prev || r.created_at > prev[0].created_at)) prev = [r, i];
      });
      if (!prev) return { model: bare(cur.model), previous: null, changes: [] };
      var changes = CHANGE_METRICS.filter(function (d) { return rows[d[0]]; }).map(function (d) {
        var now = num(rows[d[0]][ci]), before = num(rows[d[0]][prev[1]]);
        if (now == null || before == null) return null;
        var pct = before ? (now - before) / before : null;
        return { metric: d[0], label: d[1], unit: d[2], now: now, before: before, pct: pct,
                 direction: pct == null || Math.abs(pct) < SAME_BAND ? "same" : pct < 0 ? "lower" : "higher" };
      }).filter(Boolean);
      return { model: bare(cur.model), previous: prev[0].session, previous_at: prev[0].created_at, changes: changes };
    });
    return { band: SAME_BAND, models: out };
  }

  // ---- Ranking: efficiency frontier (latency vs a second cost, both lower is better) ----------
  var FRONTIER_Y = { memory: "GPU memory (MB)", tokens: "Tokens per flow", cost: "Cost per 1,000 flows (USD)" };
  function efficiencyFrontier(res, ykey) {
    var sc = scorecard(res), get = function (k) { return sc.dims.filter(function (d) { return d.key === k; })[0]; };
    var ymap = { memory: "memory_mb", tokens: "tokens", cost: "cost_per_1k" };
    var avail = Object.keys(ymap).filter(function (k) { return get(ymap[k]).cells.some(function (c) { return c.value != null; }); });
    if (!ykey || avail.indexOf(ykey) < 0) ykey = avail[0] || "tokens";
    var xs = get("mean_latency_s").cells, ys = get(ymap[ykey]).cells;
    var pts = xs.map(function (c, i) { return { model: c.model, x: c.value, y: ys[i].value }; }).filter(function (p) { return p.x != null && p.y != null; });
    pts.forEach(function (p) {
      p.frontier = !pts.some(function (q) { return q !== p && q.x <= p.x && q.y <= p.y && (q.x < p.x || q.y < p.y); });
      p.dominated_by = pts.filter(function (q) { return q !== p && q.x <= p.x && q.y <= p.y && (q.x < p.x || q.y < p.y); }).map(function (q) { return q.model; });
    });
    return { y: ykey, y_label: FRONTIER_Y[ykey], available: avail, points: pts };
  }

  // ---- Performance -> Capacity: can one GPU keep up with a flow rate? (queue simulation) ------
  // One server (one GPU running one flow at a time, as measured), first come first served.
  // Arrivals: Poisson at the given rate; service times: drawn from this session's measured
  // per-flow latencies (latency_trend points). Seeded, so the same inputs give the same answer.
  function _rng(seed) {
    var a = seed >>> 0;
    return function () { a = (a + 0x6D2B79F5) >>> 0; var t = a; t = Math.imul(t ^ (t >>> 15), t | 1); t ^= t + Math.imul(t ^ (t >>> 7), t | 61); return ((t ^ (t >>> 14)) >>> 0) / 4294967296; };
  }
  function queueSim(res, flowsPerMin, opts) {
    opts = opts || {};
    var n = opts.arrivals || 5000, lam = (+flowsPerMin || 0) / 60;
    var models = (((res.latency_trend || {}).per_model) || []).map(function (m) {
      var svc = (m.points || []).map(function (p) { return num(p[1]); }).filter(function (x) { return x != null && x >= 0; });
      if (!svc.length || !lam) return { model: bare(m.model), measured: svc.length > 0 };
      var mean = svc.reduce(function (a, b) { return a + b; }, 0) / svc.length, rho = lam * mean;
      var r = _rng(4646), t = 0, free = 0, waits = [], backlog = 0, maxQ = 0, ends = [];
      for (var i = 0; i < n; i++) {
        t += -Math.log(1 - r()) / lam;                                   // next arrival
        var start = Math.max(t, free), s = svc[Math.floor(r() * svc.length)];
        free = start + s; waits.push(start - t); ends.push(free);
        while (ends.length && ends[0] <= t) ends.shift();               // finished before this arrival
        maxQ = Math.max(maxQ, ends.length - 1);
      }
      var sorted = waits.slice().sort(function (a, b) { return a - b; });
      var q = function (p) { return sorted[Math.min(sorted.length - 1, Math.floor(p * sorted.length))]; };
      backlog = rho >= 1 ? (lam - 1 / mean) * 3600 : 0;
      return { model: bare(m.model), measured: true, mean_service_s: mean, capacity_per_min: 60 / mean, utilisation: rho,
               keeps_up: rho < 1, mean_wait_s: waits.reduce(function (a, b) { return a + b; }, 0) / n, p95_wait_s: q(0.95),
               max_queue: maxQ, backlog_per_hour: backlog };
    });
    return { flows_per_min: +flowsPerMin || 0, arrivals: n, models: models,
             method: "One GPU handles one flow at a time (as measured), first come first served. Arrivals follow a Poisson process at the given rate. " +
                     "Service times are drawn from this session's per-flow latencies, with " + n + " simulated arrivals and a fixed seed." };
  }

  // ---- Agent Analysis: what if one agent were removed? (an estimate from the measured shares) ----
  // Saves its own call (time, tokens) and the hand-off tokens it sends to later agents; the time
  // those re-read tokens cost is estimated with the session's prompt-size slope (drivers), if any.
  function removeAgent(res) {
    var ag = res.agents || {}, ho = ag.handoffs || {}, la = ag.label_agent || "decide";
    var pl = {}; (ag.pipeline || []).forEach(function (a) { pl[a.name] = a.kind; });
    var slope = {}; (((res.drivers || {}).per_model) || []).forEach(function (m) { if (m.input_scaling) slope[bare(m.model)] = m.input_scaling.slope_s_per_1k_tokens; });
    return { label_agent: la, per_model: (ag.per_model || []).map(function (m) {
      var flow = (m.agents || []).reduce(function (s, a) { return s + (num(a.mean_latency_s) || 0); }, 0);
      var k = bare(m.model), sl = slope[k] != null && slope[k] > 0 ? slope[k] : null;
      return { model: k, flow_s: flow, agents: (m.agents || []).map(function (a) {
        var readers = Object.keys(ho).filter(function (b) { return (ho[b] || []).indexOf(a.agent) >= 0; });
        var sent = (num(a.mean_output_tokens) || 0) * readers.length;
        var save = (num(a.mean_latency_s) || 0) + (sl ? sl * sent / 1000 : 0);
        var kind = pl[a.agent] || (a.agent === la ? "label" : a.agent === "act" ? "verdict" : "text");
        return { agent: a.agent, kind: kind, removable: a.agent !== la, readers: readers,
                 saves_s: save, saves_share: flow ? save / flow : null,
                 saves_tokens: (num(a.mean_input_tokens) || 0) + (num(a.mean_output_tokens) || 0) + sent,
                 handoff_tokens_sent: sent, prefill_estimated: !!sl };
      }) };
    }) };
  }

  // ---- Agent Analysis: does each agent's output-token budget fit what it writes? ----------------
  function budgetTuning(res) {
    return ((res.agents || {}).per_model || []).map(function (m) {
      return { model: bare(m.model), agents: (m.agents || []).map(function (a) {
        var f = a.failures || {}, cap = num(f.token_cap), hit = num(f.hit_token_cap), n = num(a.n) || 0;
        var p95 = num(a.output_tokens_p95), mx = num(a.output_tokens_max), rate = cap && n ? (hit || 0) / n : null;
        var advice, to = null;
        if (!cap) advice = "no_budget";
        else if (rate != null && rate > 0.02) { advice = "raise"; to = Math.ceil(cap * 1.5); }
        else if (mx != null && mx < 0.5 * cap) { advice = "lower"; to = Math.max(8, Math.ceil(mx * 1.25)); }
        else advice = mx == null ? "unknown" : "fits";
        return { agent: a.agent, budget: cap, hit_rate: rate, p50: num(a.output_tokens_p50), p95: p95, max: mx, advice: advice, suggest: to };
      }) };
    });
  }


  // ---- Cost & Energy: energy efficiency (work per unit of energy) -----------------------------
  function energyEfficiency(res) {
    var tok = {};
    (res.per_model || []).forEach(function (m) { tok[bare(m.model)] = num((((m.efficiency || {}).end_to_end) || {}).mean_tokens_per_flow); });
    var rows = ((res.cost_energy || {}).per_model || []).map(function (r) {
      var wh = num(r.wh_per_flow), k = bare(r.model), t = tok[k];
      return { model: k, wh_per_flow: wh, flows_per_kwh: wh ? 1000 / wh : null, tokens_per_wh: wh && t != null ? t / wh : null,
               reason: wh == null ? (r.energy_reason || r.energy_status || "not measured") : null };
    });
    return { measured: rows.some(function (r) { return r.wh_per_flow != null; }), models: rows };
  }

  // ---- Cost & Energy: the measured GPU time priced at other providers' hourly rates -------------
  // The time is this session's (this GPU model); a provider renting the SAME GPU model at another
  // price changes only the price. Rates are the user's own entries — none are built in.
  function priceCompare(res, offers) {
    var models = (res.per_model || []).map(function (m) { return { model: bare(m.model), lat: num((((m.efficiency || {}).end_to_end) || {}).mean_latency_s) }; });
    var own = ((res.cost_energy || {}).price) || {};
    var list = (own.usd_per_hour != null ? [{ name: "This session (" + (own.source || "measured price") + ")", usd_per_hour: num(own.usd_per_hour), own: true }] : [])
      .concat((offers || []).filter(function (o) { return o && num(o.usd_per_hour) != null && +o.usd_per_hour > 0; }).map(function (o) { return { name: String(o.name || "Provider"), usd_per_hour: +o.usd_per_hour, own: false }; }));
    return { gpu: ((res.environment || {}).gpu_name) || null, real: (res.environment || {}).provider === "real",
             offers: list.map(function (o) {
               return { name: o.name, own: o.own, usd_per_hour: o.usd_per_hour, per_model: models.map(function (m) {
                 return { model: m.model, usd_per_1k_flows: m.lat != null ? m.lat * 1000 / 3600 * o.usd_per_hour : null };
               }) };
             }) };
  }

  // ---- Cost & Energy: time the GPU sat nearly idle while a model was running ------------------
  function idleCost(res) {
    var g = res.gpu_timeline;
    if (!g || !g.sampled) return { measured: false, reason: (g && g.reason) || "GPU power was not sampled" };
    if (!g.has_util) return { measured: false, reason: "GPU utilisation was not sampled" };
    return { measured: true, threshold_pct: g.low_util_pct != null ? g.low_util_pct : 10,
             models: (g.per_model || []).map(function (m) {
               return { model: bare(m.model), low_util_share: num(m.low_util_share), low_util_energy_share: num(m.low_util_energy_share), mean_util_pct: num(m.mean_util_pct) };
             }) };
  }

  // ---- Recommendations: the best model for one priority (with an optional validity floor) -----
  var PRIORITIES = { cost: ["cost_per_1k", "is the cheapest to run"], speed: ["mean_latency_s", "is the fastest per flow"], tail: ["p95_latency_s", "has the shortest slow tail (p95)"],
                     memory: ["memory_mb", "needs the least GPU memory"], tokens: ["tokens", "uses the fewest tokens"], validity: ["valid_rate", "gives the most valid answers"] };
  function recommend(res, priority, minValid) {
    var pr = PRIORITIES[priority] || PRIORITIES.speed, sc = scorecard(res);
    var dim = sc.dims.filter(function (d) { return d.key === pr[0]; })[0], valid = sc.dims.filter(function (d) { return d.key === "valid_rate"; })[0];
    var floor = minValid != null && minValid !== "" ? +minValid : null;
    var cands = sc.models.map(function (m, i) { return { model: m, value: dim.cells[i].value, valid: valid.cells[i].value }; });
    var excluded = floor == null ? [] : cands.filter(function (c) { return c.valid == null || c.valid < floor; });
    var ok = cands.filter(function (c) { return excluded.indexOf(c) < 0 && c.value != null; });
    var higher = pr[0] === "valid_rate";
    ok.sort(function (a, b) { return higher ? b.value - a.value : a.value - b.value; });
    var best = ok[0] || null, next = ok[1] || null;
    return { priority: priority in PRIORITIES ? priority : "speed", label: pr[1], unit: dim.unit, min_valid: floor, best: best, runner_up: next,
             margin: best && next && next.value ? (higher ? best.value - next.value : (next.value - best.value) / next.value) : null,
             tie: !!(best && next && (higher ? best.value - next.value < 0.005 : !next.value || (next.value - best.value) / next.value < SAME_BAND)),
             excluded: excluded.map(function (c) { return c.model; }),
             no_data: cands.filter(function (c) { return c.value == null; }).map(function (c) { return c.model; }) };
  }

  // ---- one plain sentence at the top of each session tab (restates stored numbers only) ----
  // A model's everyday name for prose: "Mistral-7B-Instruct-v0.3" -> "Mistral 7B", "Meta-Llama-3-8B-Instruct"
  // -> "Llama 3 8B", "Phi-3-mini-4k-instruct" -> "Phi-3 mini", "gemma-2-9b-it" -> "Gemma 2 9B". Names without a
  // size (test or mock models) are returned as they are. Tables keep the full name.
  function nick(m) {
    var b = short(m), x = b.replace(/^Meta-/i, "").replace(/[-_](instruct|chat|it)([-_].*)?$/i, "").replace(/[-_]\d+k$/i, "");
    if (x === b && !/\d(\.\d+)?b\b/i.test(x)) return b;          // nothing to tidy (test or mock models)
    x = x.replace(/(\d(?:\.\d+)?)b\b/gi, "$1B").replace(/-/g, " ").replace(/^Phi 3/i, "Phi-3");
    return x.charAt(0).toUpperCase() + x.slice(1);
  }
  // The server's statistics wording, in plain words: "not statistically significant (Kruskal-Wallis
  // p=0.126 >= 0.05)" -> "could be chance (p = 0.126)"; full model names -> everyday ones; no em dashes.
  function plainText(text, models) {
    var t = String(text == null ? "" : text);
    t = t.replace(/\s*\((?:Kruskal-Wallis|Mann-Whitney|Welch'?s? t-test|t-test)\s*p\s*=\s*([\d.eE-]+)\s*(?:>=|<|>|<=)\s*0?\.05\)/g, " (p = $1)")
         .replace(/\bnot statistically significant\b/g, "could be chance")
         .replace(/\bstatistically significant\b/g, "larger than chance")
         .replace(/Spearman rho -?[\d.]+,\s*/g, "")
         .replace(/\bno significant trend\b/g, "no trend beyond chance")
         .replace(/last\/first quarter medians ([\d.]+)x/g, "last quarter $1\u00d7 the first")
         .replace(/latency follows a rank trend over the run/g, "latency drifts a little over the run")
         .replace(/\s+\u2014\s+/g, ", ").replace(/\u2014/g, ", ")
         // backend notes: no colons or semicolons mid-sentence, no back-to-back brackets
         .replace(/ over the run: /g, " over the run, ").replace(/:\s*not available/g, " not available")
         .replace(/\):\s+/g, "), ").replace(/\)\s+\(/g, ", ").replace(/;\s+/g, ", ");
    var pairs = [];
    (models || []).forEach(function (m) { var n = nick(m); pairs.push(["mock:" + bare(m), n], [bare(m), n], [short(m), n]); });
    pairs.filter(function (x) { return x[0] !== x[1]; })
      .sort(function (a, b) { return b[0].length - a[0].length; })
      .forEach(function (x) { t = t.split(x[0]).join(x[1]); });
    return t;
  }
  // ---- Report sections: one plain answer line per section question (2026-11-10 report layout) ----
  // Keyed by the section's question. Only where the stored results support one sentence; a section
  // without an entry keeps its own introduction as its first line.
  // The headline follows the head-to-head comparison (a model wins a measure only when the gap passes
  // the test), the efficiency score is a separate weighted sum against fixed targets. When the two
  // point different ways, say so in one sentence instead of leaving a contradiction on the page.
  function verdictVsScore(res) {
    var rel = res.relative_comparison, ev = (rel || {}).efficiency_verdict || {};
    if (!rel || ev.verdict !== "more_efficient" || !ev.model) return null;
    var sc = (res.per_model || []).map(function (m) { return { model: m.model, v: num((m.saw_efficiency_only || m.saw || {}).composite_100) }; })
      .filter(function (x) { return x.v != null; }).sort(function (a, b) { return b.v - a.v; });
    if (sc.length < 2) return null;
    var tie = Math.abs(sc[0].v - sc[1].v) < 0.05, w = bare(ev.model);
    if (!tie && bare(sc[0].model) === w) return null;                       // they agree
    var LABEL = { mean_latency_s: "speed", mean_peak_vram_mb: "working memory", mean_tokens_per_flow: "tokens per flow" };
    var wins = ((ev.wins || {})[ev.model] || []).map(function (k) { return LABEL[k] || k; });
    var head = nick(ev.model) + (wins.length ? " is ahead on " + andList(wins) + ", which decides the headline." : " leads the head-to-head comparison.");
    return head + " The efficiency score is a separate weighted sum against fixed targets, and on it " +
      (tie ? (sc.length > 2 ? "the top two tie" : "the two tie") + " at " + sc[0].v.toFixed(1) + "."
           : nick(sc[0].model) + " comes first, " + sc[0].v.toFixed(1) + " against " + sc[1].v.toFixed(1) + ".");
  }

  function sectionAnswers(res) {
    var out = {}, sec = function (s) { return time(s); };
    // Performance > Latency
    var ld = ((res.latency_distribution || {}).per_model || []).filter(function (m) { return num(m.p50) != null; })
      .sort(function (a, b) { return a.p50 - b.p50; });
    if (ld.length) {
      var f = ld[0], steady = ld.slice().sort(function (a, b) { return ((a.p95 || 0) / (a.p50 || 1)) - ((b.p95 || 0) / (b.p50 || 1)); })[0];
      out["How fast is each model?"] = (ld.length > 1 ? nick(f.model) + " has the quickest typical flow: " : nick(f.model) + ": a typical flow takes ") + sec(f.p50) +
        " and the slowest 5% stay under " + sec(f.p95) + "." + (ld.length > 1 && steady.model !== f.model ? " " + nick(steady.model) + " is the most predictable." : "");
    }
    var tr = ((res.latency_trend || {}).per_model || []).filter(function (m) { return m.drift && m.drift.tested; });
    if (tr.length) {
      var slow = tr.filter(function (m) { return m.drift.verdict === "slows_down"; }), fast = tr.filter(function (m) { return m.drift.verdict === "speeds_up"; });
      out["Does it slow down during the run?"] = !slow.length && !fast.length ? (tr.length > 1 ? "No model" : "The model") + " slowed down or sped up. The last flows took as long as the first."
        : slow.length ? slow.map(function (m) { return nick(m.model); }).join(" and ") + " slowed down. The last quarter of flows took " +
            pct((slow[0].drift.ratio || 1) - 1, 0) + " longer than the first. Check the GPU temperature (Cost & Energy)."
        : fast.map(function (m) { return nick(m.model); }).join(" and ") + " sped up after the first flows. That is a warm-up, not a problem.";
    }
    try { reportAnswers(res, out); } catch (e) { /* a malformed block: its sections keep their own introduction */ }
    return out;
  }

  // ---- one plain answer line per report section (restates stored numbers; never a score) ----
  function andList(xs) { return xs.length < 2 ? xs.join("") : xs.slice(0, -1).join(", ") + " and " + xs[xs.length - 1]; }
  function names(ms) { return andList(ms.map(function (m) { return nick(m); })); }
  function int(v) { return Math.round(v).toLocaleString("en-US"); }
  function usd(v) { return v == null ? "—" : "$" + (v < 0.01 ? v.toFixed(4) : v < 10 ? v.toFixed(2) : int(v)); }
  function ftime(v) { v = Math.abs(v); return v > 0 && v < 0.0001 ? (v * 1e6).toFixed(1) + " µs" : time(v); }
  function gb(mb) { return mb >= 1024 ? (mb / 1024).toFixed(1) + " GB" : int(mb) + " MB"; }
  function minBy(xs, f) { var b = null; xs.forEach(function (x) { var v = f(x); if (v != null && (b == null || v < f(b))) b = x; }); return b; }
  function maxBy(xs, f) { return minBy(xs, function (x) { var v = f(x); return v == null ? null : -v; }); }
  var CRIT_WORD = { accuracy: "accuracy", latency: "speed", vram: "GPU memory", tokens: "tokens" };

  function reportAnswers(res, out) {
    var pm = res.per_model || [], many = pm.length > 1, rel = res.relative_comparison || null;
    var orl = ((res.output_reliability || {}).per_model) || [];
    var demo = (res.session || {}).provider === "mock" || (res.environment || {}).provider === "mock";
    var e2e = function (m) { return ((m.efficiency || {}).end_to_end) || {}; };

    // Overview
    var sc = scorecard(res), dims = sc.dims.filter(function (d) { return d.cells.some(function (c) { return c.grade !== "no_data"; }); });
    if (many && dims.length) {
      var wins = sc.models.map(function (m) {
        return { model: m, n: dims.filter(function (d) { return d.cells.some(function (c) { return c.model === m && c.grade === "best"; }); }).length };
      }).sort(function (a, b) { return b.n - a.n; });
      var lead = wins.filter(function (w) { return w.n === wins[0].n; }), next = wins.filter(function (w) { return w.n < wins[0].n; })[0];
      out["How do the models compare, criterion by criterion?"] = lead.length === wins.length
        ? "Every model is best (or within 5% of it) on " + (wins[0].n === dims.length ? "all " + dims.length : wins[0].n + " of " + dims.length) + " measured criteria."
        : names(lead.map(function (w) { return w.model; })) + (lead.length > 1 ? " are" : " is") + " best (or within 5% of it) on " +
          (wins[0].n === dims.length ? "all " + dims.length : wins[0].n + " of " + dims.length) + " measured criteria" +
          (next ? ", and " + nick(next.model) + " on " + next.n : "") + ".";
    }
    var cp = criteriaProfile(res), vv = (res.session || {}).variant;
    if (cp.rows.length && vv && vv.standard === false) {
      out["How does each model score on each criterion?"] = "Not graded. The score targets are set for the standard pipeline (4-bit, 4 agents), and this run is " +
        sizeAgents(vv) + ".";
    } else if (cp.rows.length) {
      var crit = cp.criteria.filter(function (k) { return !cp.missing[k]; }), nm = cp.rows.length;
      var met = function (k) { return cp.rows.filter(function (r) { return r.scores[k] != null && r.scores[k] >= 0.999; }).length; };
      if (crit.length && nm === 1) {
        var yes = crit.filter(function (k) { return met(k) === 1; }).map(function (k) { return CRIT_WORD[k]; });
        var no = crit.filter(function (k) { return met(k) === 0; }).map(function (k) { return CRIT_WORD[k]; });
        out["How does each model score on each criterion?"] = !yes.length ? "It misses the study target on " + andList(no) + "."
          : !no.length ? "It meets the study target on " + andList(yes) + "."
          : "It meets the study target on " + andList(yes) + ", but not on " + andList(no) + ".";
      } else if (crit.length) {
        out["How does each model score on each criterion?"] = "Models meeting the study target are " + andList(crit.map(function (k) {
          var n = met(k); return (n === nm ? "all " + n : n ? n + " of " + nm : "none") + " on " + CRIT_WORD[k];
        })) + ".";
      }
    }
    var gh = res.gpu_health || {}, nFlows = num((res.session || {}).n_flows);
    var small = nFlows != null && nFlows < 50 ? " With " + nFlows + " flows, small differences could still be chance." : "";
    if (demo) out["Can these results be trusted?"] = "Not as measurements. This is a demo run with no GPU, so the numbers are simulated.";
    else if (gh.available && gh.status === "check") {
      var bad = (gh.per_model || []).filter(function (m) { return m.status === "check"; }).map(function (m) { return m.model; });
      out["Can these results be trusted?"] = "With care. The GPU was not in a normal state while " + names(bad) + " ran, so " + (bad.length > 1 ? "their" : "its") + " timings may reflect the GPU." + small;
    } else if (gh.available) out["Can these results be trusted?"] = "Yes. The GPU ran normally for every model, and every model saw the same flows." + small;
    else out["Can these results be trusted?"] = "Every model saw the same flows on the same GPU. The GPU's state was not recorded, so a slowdown on its side cannot be ruled out." + small;

    // Ranking
    var w = ((res.phase8_efficiency_only || {}).weights) || null;
    if (w) {
      var ws = Object.keys(w).filter(function (k) { return num(w[k]); }).sort(function (a, b) { return w[b] - w[a]; });
      if (ws.length) out["How much does each criterion count?"] = (CRIT_WORD[ws[0]] || ws[0]).replace(/^./, function (c) { return c.toUpperCase(); }) + " counts most (" + pct(w[ws[0]], 0) + ")" +
        (ws.length > 1 ? ", then " + andList(ws.slice(1).map(function (k) { return (CRIT_WORD[k] || k) + " (" + pct(w[k], 0) + ")"; })) : "") + ".";
    }
    var rs = res.rank_stability;
    if (rs && (rs.per_model || []).length > 1) {
      var top = (rs.per_model || []).slice().sort(function (a, b) { return (b.p_first || 0) - (a.p_first || 0); });
      var nb = rs.n_boot ? int(rs.n_boot) + " " : "";
      out["How sure is the ranking?"] = (top[0].p_first || 0) >= 0.95 ? "Very sure. " + nick(top[0].model) + " comes first in " + pct(top[0].p_first, 0) + " of " + nb + "reshuffles of the flows."
        : (top[0].p_first || 0) >= 0.5 ? "Fairly sure. " + nick(top[0].model) + " comes first in " + pct(top[0].p_first, 0) + " of " + nb + "reshuffles of the flows, and " + nick(top[1].model) + " in " + pct(top[1].p_first, 0) + "."
        : "Not sure. No model comes first in most reshuffles of the flows (" + nick(top[0].model) + " leads in " + pct(top[0].p_first, 0) + ").";
    }
    var st = weightStability(res), live = st.rows.filter(function (r) { return !r.no_data; });
    if (st.models.length > 1 && live.length) {
      var flips = live.filter(function (r) { return r.changes; });
      out["How far can the weights move?"] = !flips.length ? "Any distance. No single weight, moved anywhere from 0 to 1, changes who comes first."
        : "Only " + andList(flips.map(function (r) { return CRIT_WORD[r.criterion]; })) + " can change who comes first, and only if " + (flips.length > 1 ? "those weights move" : "that weight moves") + " a long way from the stored value.";
      var near = flips.filter(function (r) { return r.stable && (r.stored - r.stable[0] < 0.1 || r.stable[1] - r.stored < 0.1); });
      if (near.length) out["How far can the weights move?"] = "Not far. A small change to the " + CRIT_WORD[near[0].criterion] + " weight already changes who comes first.";
    }
    var fr = efficiencyFrontier(res);
    if (fr.points.length > 1) {
      var on = fr.points.filter(function (p) { return p.frontier; }).map(function (p) { return p.model; });
      out["Which models are never beaten on two costs at once?"] = on.length === fr.points.length ? "All of them. Each model is better than the others on speed or on " + fr.y_label.toLowerCase().replace(/\s*\(.*\)$/, "") + "."
        : names(on) + (on.length > 1 ? " are" : " is") + " never beaten on both speed and " + fr.y_label.toLowerCase().replace(/\s*\(.*\)$/, "") + "; every other model is.";
    }

    // Output reliability
    if (orl.length) {
      var lowv = minBy(orl, function (m) { return num(m.valid_rate); });
      if (lowv) out["Did every flow get a usable answer?"] = orl.every(function (m) { return m.valid_rate === 1; }) ? (many ? "Yes. Every model" : "Yes. The model") + " gave a usable answer for every flow."
        : "Not always. " + nick(lowv.model) + " gave a usable answer for " + pct(lowv.valid_rate, 0) + " of flows" + (many ? ", the lowest" : "") + ". The rest came back empty, cut off or with an unknown label.";
      var cons = orl.filter(function (m) { return m.verdict_consistency && m.verdict_consistency.checked; });
      if (cons.length) {
        var lc = minBy(cons, function (m) { return num(m.verdict_consistency.rate); }), vc = lc && lc.verdict_consistency;
        if (vc) out["Do the explanations match the verdict?"] = vc.rate === 1 ? (many ? "Yes. Every model's" : "Yes. Every") + " explanation names the class that was chosen."
          : "Mostly. " + (many ? "At worst, " : "") + nick(lc.model) + "'s explanation names a different class in " + vc.disagree + " of " + vc.checked + " flows.";
      }
      var fails = orl.map(function (m) { return { model: m.model, n: (m.empty || 0) + (m.truncated || 0) + (m.unparseable || 0), t: m.truncated || 0 }; });
      var wf = maxBy(fails, function (f) { return f.n; });
      out["Where do answers fail?"] = !wf || !wf.n ? "Nowhere. There are no empty answers, no answers cut off at the token budget and no unknown labels."
        : nick(wf.model) + " fails most, with " + wf.n + " answer" + (wf.n === 1 ? "" : "s") + " empty, cut off or unreadable" + (wf.t ? " (" + wf.t + " hit the token budget)" : "") + ".";
      var fm = orl.filter(function (m) { return m.format && m.format.checked; });
      if (fm.length) {
        var lf = minBy(fm, function (m) { return num(m.format.exact_rate); }) || fm[0], mi = orl.filter(function (m) { return m.mitre && m.mitre.checked; });
        var mitreOk = mi.length && mi.every(function (m) { return m.mitre.consistent_rate === 1; });
        if (num(lf.format.exact_rate) != null) out["Are the answers consistent?"] = (lf.format.exact_rate === 1 ? "The label came back exactly as asked every time" : "The label needed tidying before it matched in " + pct(1 - lf.format.exact_rate, 0) + " of flows" + (many ? " (" + nick(lf.model) + ", the most)" : "")) +
          (mi.length ? (mitreOk ? "; the same label always got the same ATT&CK technique." : "; the ATT&CK technique for a label sometimes changed.") : ".");
      }
    }
    var ids = res.ids;
    var gt = ids && !ids.sampled ? gateTotals(res) : null;
    if (gt) out["How did the IDS and the LLM split the work?"] = "The gate checked " + int(gt.total) + " flows, cleared " + gt.cleared_text + " of them and flagged " + int(gt.flagged) + "." +
      (gt.sent != null ? " This run sent " + int(gt.sent) + " of the flagged flows to the LLMs." : "");
    else if (ids && num(ids.n_flows_in)) out["How did the IDS and the LLM split the work?"] = ids.sampled
      ? "The IDS flagged " + int(ids.n_alerts || 0) + " of the upload's " + int(ids.n_flows_in) + " flows and cleared the rest, saving " + pct(ids.llm_calls_saved_share, 0) +
        " of LLM calls. This run triaged " + int(ids.n_triaged || 0) + " of the alerts."
      : "The IDS cleared " + int(ids.n_flows_in - (ids.n_alerts || 0)) + " of " + int(ids.n_flows_in) +
        " flows on its own and sent " + int(ids.n_alerts || 0) + " to the LLM, saving " + pct(ids.llm_calls_saved_share, 0) + " of LLM calls.";
    var as = res.accuracy_stats;
    if (as && as.labelled && (as.per_model || []).length) {
      var ba = maxBy(as.per_model, function (m) { return num(m.accuracy); }) || { model: as.per_model[0].model, accuracy: null }, real = (as.pairs || []).filter(function (p) { return p.differ; });
      var ci = ba.ci95 ? " (likely between " + pct(ba.ci95[0], 0) + " and " + pct(ba.ci95[1], 0) + ")" : "";
      if (ba.accuracy != null) out["Are the accuracy differences real?"] = !many ? nick(ba.model) + " is right on " + pct(ba.accuracy, 0) + " of flows" + ci + "."
        : real.length ? nick(ba.model) + " is most accurate at " + pct(ba.accuracy, 0) + ci + "; " + real.length + " of " + as.pairs.length + " model pairs differ by more than chance."
        : nick(ba.model) + " scores highest at " + pct(ba.accuracy, 0) + ci + ", but no difference between models is beyond chance on these flows.";
    }
    var cf = (res.phase7 || {}).confusion;
    if (cf && Object.keys(cf).length) {
      var mix = {};
      Object.keys(cf).forEach(function (m) { Object.keys(cf[m]).forEach(function (t) { Object.keys(cf[m][t]).forEach(function (p) {
        if (p !== t && cf[m][t][p]) mix[t + "\u0000" + p] = (mix[t + "\u0000" + p] || 0) + cf[m][t][p]; }); }); });
      var mk = Object.keys(mix).sort(function (a, b) { return mix[b] - mix[a]; })[0];
      if (mk) { var tp = mk.split("\u0000"); out["Which classes does each model mix up?"] = "The most common mistake is " + tp[0] + " flows answered as " + tp[1] + " (" + mix[mk] + " times" + (Object.keys(cf).length > 1 ? " across the models" : "") + ")."; }
      else out["Which classes does each model mix up?"] = "None. Every answer matched its flow's class.";
    }
    var tri = ((res.triage || {}).per_model || []).filter(function (m) { return num(m.n_attacks); });
    if (tri.length) {
      var bm = minBy(tri, function (m) { return num(m.missed_attack_rate); }) || tri[0];
      var few = num((res.session || {}).n_flows) != null && num(res.session.n_flows) < SMALL_N;  // the gate is checked from SMALL_N flows
      var gated = few ? [] : tri.filter(function (m) { return m.gate; }), passed = gated.filter(function (m) { return m.gate.passed === true; });
      out["What would an analyst have to do?"] = (many ? nick(bm.model) + " misses the fewest attacks, " : "") + bm.missed_attacks + " of " + bm.n_attacks + " attacks would be dismissed." +
        (gated.length ? " " + (passed.length ? names(passed.map(function (m) { return m.model; })) + (passed.length > 1 ? " pass" : " passes") : (gated.length > 1 ? "No model passes" : "It does not pass")) + " the triage gate." : "");
      var soc = tri.map(function (m) { return socProjection(m, 0.99, 10000); }).filter(Boolean);
      if (soc.length) {
        var sq = minBy(soc, function (r) { return r.analyst_queue; });
        if (sq) out["What would this look like in a real SOC?"] = "Out of 10,000 flows with 1% attacks, " + nick(sq.model) + " would put the fewest in front of an analyst, about " + int(sq.analyst_queue) +
          ", with about " + int(sq.missed_attacks) + " of the 100 attacks missed.";
      }
    }

    // Performance
    var lat = rel && (rel.metrics || []).filter(function (m) { return m.metric === "mean_latency_s"; })[0];
    if (lat && lat.available) out["Which model is faster, and by how much?"] = lat.winner === "tie" ? "Neither. No model is clearly faster per flow" + (/significant/.test(lat.note || "") ? ", and the small gap could be chance." : " (" + (lat.note || "within the tie range") + ").")
      : nick(lat.winner) + " is " + Math.round(lat.pct_better) + "% faster per flow than " + nick(lat.runner_up || rel.models.filter(function (m) { return m !== lat.winner; })[0]) + ".";
    var caps = pm.map(function (m) { return { model: m.model, mean: num(e2e(m).mean_latency_s) }; }).filter(function (x) { return x.mean; });
    if (caps.length && !demo) {
      var cf1 = minBy(caps, function (x) { return x.mean; }), cs1 = maxBy(caps, function (x) { return x.mean; });
      out["How many flows can one GPU handle?"] = "One flow at a time, about " + int(86400 / cf1.mean) + " flows a day with " + nick(cf1.model) +
        (many && cs1 !== cf1 ? " and " + int(86400 / cs1.mean) + " with " + nick(cs1.model) : "") + ". Try your own arrival rate below.";
    }
    var cs = ((res.cold_start || {}).per_model || []).filter(function (m) { return num(m.first_flow_ratio); });
    if (cs.length) {
      var slowFirst = maxBy(cs, function (m) { return m.first_flow_ratio; }), load = maxBy(cs, function (m) { return num(m.load_s); });
      if (slowFirst) out["How much does the first flow cost?"] = (load && num(load.load_s) >= 1 ? "Loading took up to " + time(load.load_s) + " (" + nick(load.model) + "). " : "") +
        (slowFirst.first_flow_ratio >= 1.5 ? "The first flow was " + slowFirst.first_flow_ratio.toFixed(1) + "× slower than the rest for " + nick(slowFirst.model) + ", so warm the model up before real traffic."
          : "The first flow was about as fast as the rest.");
    }
    var dr = ((res.drivers || {}).per_model || []);
    if (dr.length) {
      var tally = {};
      dr.forEach(function (m) {
        var f = (m.features || []).filter(function (x) { return x.p_latency != null && x.p_latency < 0.05; })
          .sort(function (a, b) { return Math.abs(b.rho_latency) - Math.abs(a.rho_latency); })[0];
        if (f) { var k = f.feature + (f.rho_latency > 0 ? "\u0001+" : "\u0001-"); tally[k] = (tally[k] || 0) + 1; }
      });
      var tk = Object.keys(tally).sort(function (a, b) { return tally[b] - tally[a]; })[0];
      if (tk) { var fp = tk.split("\u0001"); out["Which flows are slow, and why?"] = "Flows with " + (fp[1] === "+" ? "a higher" : "a lower") + " " + fp[0] + " tend to take longer" + (dr.length > 1 ? " (the strongest link for " + tally[tk] + " of " + dr.length + " models)" : "") + ". A link, not proof of cause."; }
      else out["Which flows are slow, and why?"] = "No flow feature goes with a longer answer time beyond chance. Slow flows look like the rest.";
      var sl = dr.filter(function (m) { return m.input_scaling && num(m.input_scaling.slope_s_per_1k_tokens) != null; });
      if (sl.length) {
        var ss = maxBy(sl, function (m) { return m.input_scaling.slope_s_per_1k_tokens; }) || sl[0], s1 = ss.input_scaling.slope_s_per_1k_tokens;
        out["Do bigger prompts make it slower?"] = s1 <= 0 ? "No. Longer prompts did not take longer on these flows." : "Slightly. 1,000 more input tokens add about " + time(s1) + " per flow" + (many ? " for " + nick(ss.model) + ", the most sensitive" : "") + ".";
      }
    }
    var mem = ((res.memory || {}).per_model || []).filter(function (m) { return num(m.total_peak_mb); });
    if (mem.length) {
      var ml = minBy(mem, function (m) { return m.total_peak_mb; }), mh = maxBy(mem, function (m) { return m.total_peak_mb; });
      out["How much GPU memory does it need?"] = nick(ml.model) + (many && mh !== ml ? " needs the least, " + gb(ml.total_peak_mb) + " at its peak, and " + nick(mh.model) + " the most, " + gb(mh.total_peak_mb) + "." : " needs " + gb(ml.total_peak_mb) + " at its peak.");
    } else if (((res.memory || {}).per_model || []).length) out["How much GPU memory does it need?"] = "Not measured in this run (" + (((res.memory.per_model[0] || {}).reason) || "no GPU memory readings") + ").";
    var es = effectSizes(res), el = es && es.rows.filter(function (r) { return r.metric === "latency_s" && r.available; })[0];
    if (el) {
      var fa = el.diff > 0 ? es.model_b : es.model_a, sa = el.diff > 0 ? es.model_a : es.model_b;
      out["Is the difference real?"] = !el.excludes_zero ? "Not clearly. " + nick(es.model_a) + " and " + nick(es.model_b) + " differ by " + ftime(el.diff) + " per flow, which could be chance."
        : nick(fa) + " is faster than " + nick(sa) + " by about " + ftime(el.diff) + " per flow, a " + el.magnitude + " difference that is not chance.";
    }
    var ssz = sampleSize(res);
    if (ssz && !ssz.single) {
      var n5 = (ssz.needed.filter(function (x) { return x.target === 0.05; })[0] || {}).flows;
      out["How many flows are needed to tell models apart?"] = (ssz.gap_detectable ? "Enough here. The two fastest models differ by " + pct(ssz.gap_rel, 0) + ", more than the " + pct(ssz.mde_rel, 0) + " these flows can detect."
        : "More than this run has. The two fastest models differ by " + pct(ssz.gap_rel, 0) + ", below the " + pct(ssz.mde_rel, 0) + " these flows can detect.") +
        (n5 ? " Telling apart a 5% gap takes about " + int(n5) + " flows per model." : "");
    }

    // Agent analysis
    var pa = ((res.per_agent || {}).table) || [], byM = {};
    pa.forEach(function (r) { var k = bare(r.model); (byM[k] = byM[k] || []).push(r); });
    Object.keys(byM).forEach(function (k) {
      var rows = byM[k], tot = rows.reduce(function (s, r) { return s + (num(r.mean_wall_s) || 0); }, 0), d = maxBy(rows, function (r) { return num(r.mean_wall_s); });
      if (d && tot) out["@agent:" + k] = "The " + d.agent_name + " step takes the most time, " + pct(d.mean_wall_s / tot, 0) + " of each flow (" + time(d.mean_wall_s) + ").";
    });
    var hg = handoffGraph(res);
    if (hg && hg.per_model.length) {
      var hx = maxBy(hg.per_model, function (m) { return m.resent_tokens; }), hn = minBy(hg.per_model, function (m) { return m.resent_tokens; });
      if (hx && hn && ((res.agents || {}).agent_order || []).length > 1) out["What do agents pass to each other?"] = "Each flow re-sends about " + int(hx.resent_tokens) + " tokens of earlier answers to later agents" +
        (many && Math.round(hn.resent_tokens) !== Math.round(hx.resent_tokens) ? " with " + nick(hx.model) + " (" + int(hn.resent_tokens) + " with " + nick(hn.model) + ")" : "") + ".";
    }
    var pc = ((res.prompt_composition || {}).per_model || []);
    if (pc.length) {
      var t = { input: 0, feat: 0, sys: 0, ho: 0 };
      pc.forEach(function (m) { (m.agents || []).forEach(function (a) { t.input += a.input_tokens || 0; t.feat += a.feature_tokens || 0; t.sys += a.system_tokens || 0; t.ho += a.handoff_tokens || 0; }); });
      if (t.input) {
        // the headline names the largest part; the sentence gives the other two
        var parts = [["the flow's features", t.feat], ["the agents' instructions", t.sys], ["earlier agents' answers", t.ho]].sort(function (a, b) { return b[1] - a[1]; });
        var lead = parts[0][0] === "the flow's features" ? "Mostly the flow itself" : parts[0][0] === "earlier agents' answers" ? "Mostly earlier agents' answers" : "Mostly the agents' instructions";
        out["What are the prompts made of?"] = lead + ", " + pct(parts[0][1] / t.input, 0) + " of every prompt. " + parts[1][0].charAt(0).toUpperCase() + parts[1][0].slice(1) + " are " +
          pct(parts[1][1] / t.input, 0) + " and " + parts[2][0] + " " + pct(parts[2][1] / t.input, 0) + ".";
      }
    }
    var ra = removeAgent(res);
    if (ra.per_model.length) {
      var bestCut = null;
      // its own call's share of the flow: the part of the estimate that is measured, not modelled
      var own = {}; (((res.agents || {}).per_model) || []).forEach(function (m) { (m.agents || []).forEach(function (a) { own[bare(m.model) + "|" + a.agent] = num(a.latency_share); }); });
      ra.per_model.forEach(function (m) { m.agents.forEach(function (a) {
        var sh = own[m.model + "|" + a.agent] != null ? own[m.model + "|" + a.agent] : (m.flow_s ? (a.saves_s || 0) / m.flow_s : null);
        if (a.removable && sh != null && sh <= 1 && (!bestCut || sh > bestCut.saves_share)) bestCut = { model: m.model, agent: a.agent, saves_share: sh }; }); });
      if (bestCut) out["What if one agent were removed?"] = "Removing the " + bestCut.agent + " agent would save the most, at least " + pct(bestCut.saves_share, 0) + " of each flow" +
        (many ? " (" + nick(bestCut.model) + ")" : "") + ". The " + ra.label_agent + " agent gives the answer, so it cannot go.";
    }
    var bt = budgetTuning(res), adv = { raise: [], lower: [] };
    bt.forEach(function (m) { m.agents.forEach(function (a) { if (adv[a.advice]) adv[a.advice].push(a.agent); }); });
    var uniq = function (xs) { return xs.filter(function (x, i) { return xs.indexOf(x) === i; }); };
    if (bt.length) out["Are the token budgets right?"] = adv.raise.length ? "Raise the budget for " + andList(uniq(adv.raise)) + ", because answers there get cut off." + (adv.lower.length ? " " + andList(uniq(adv.lower)) + " could have a smaller one." : "")
      : adv.lower.length ? "They are generous. " + andList(uniq(adv.lower)) + " never use half of theirs, so a smaller budget would do." : "Yes. No answer is cut off and no budget is far too big.";

    // Cost & energy
    var ce = ((res.cost_energy || {}).per_model || []), cm = ce.filter(function (r) { return num(r.cost_per_1k_flows_usd) != null; });
    if (cm.length) {
      var cc = minBy(cm, function (r) { return r.cost_per_1k_flows_usd; }), cx = maxBy(cm, function (r) { return r.cost_per_1k_flows_usd; });
      out["What does it cost per 1,000 flows?"] = nick(cc.model) + (many && cx !== cc ? " is cheapest at " + usd(cc.cost_per_1k_flows_usd) + " per 1,000 flows; " + nick(cx.model) + " costs " + usd(cx.cost_per_1k_flows_usd) + "." : " costs " + usd(cc.cost_per_1k_flows_usd) + " per 1,000 flows.");
    } else if (ce.length) out["What does it cost per 1,000 flows?"] = "Not measured in this run (" + (ce[0].cost_reason || ce[0].cost_status || "no price") + ").";
    var ee = energyEfficiency(res);
    if (ee.measured) {
      var eb = maxBy(ee.models, function (r) { return r.flows_per_kwh; });
      if (eb) out["How energy-efficient is each model?"] = nick(eb.model) + (many ? " does the most work per unit of energy: " : " handles ") + int(eb.flows_per_kwh) + " flows per kWh.";
    } else if (ee.models.length) out["How energy-efficient is each model?"] = "Not measured in this run (" + (ee.models[0].reason || "no GPU power readings") + ").";
    var ic = idleCost(res);
    if (ic.measured && ic.models.length) {
      var iw = maxBy(ic.models, function (m) { return m.low_util_share; });
      if (iw) out["How much does an idle GPU cost?"] = iw.low_util_share != null && iw.low_util_share >= 0.1 ? "The GPU sat nearly idle for " + pct(iw.low_util_share, 0) + " of " + nick(iw.model) + "'s run. That is time paid for but not used."
        : "Very little. The GPU was busy for almost all of every model's run.";
    }
    var cpv = costPerValid(res);
    if (cpv && cpv.length) {
      var lowValid = minBy(cpv, function (r) { return r.valid_rate; });
      if (lowValid) out["What does each usable answer cost?"] = lowValid.valid_rate === 1 ? "The same as a flow. Every flow ended with a usable answer."
        : lowValid.flows_per_valid ? nick(lowValid.model) + " needs " + lowValid.flows_per_valid.toFixed(2) + " flows per usable answer, so each one costs " + pct(lowValid.flows_per_valid - 1, 0) + " more than a flow." : null;
    }

    // Recommendations
    var df = deploymentFit(res), dm = df.models.filter(function (m) { return m.cells.some(function (c) { return c.result !== "no_data"; }); });
    if (dm.length) {
      var dbest = maxBy(dm, function (m) { return m.passes; }), checked = dbest.cells.filter(function (c) { return c.result !== "no_data"; }).length;
      var allSame = dm.every(function (m) { return m.passes === dbest.passes; });
      out["Which deployment setups does each model fit?"] = allSame ? ((df.models || []).length > 1 ? "Every model fits " : "It fits ") + (dbest.passes === checked ? "all " : dbest.passes + " of the ") + checked + " setups that could be checked."
        : nick(dbest.model) + " fits the most, " + dbest.passes + " of the " + checked + " setups that could be checked.";
    }
    Object.keys(out).forEach(function (k) { if (out[k] == null) delete out[k]; else out[k] = String(out[k]).replace(/\s+—\s+/g, ": "); });
  }

  // The takeaway at the top of each session tab: the answer in one short sentence (h), what it means (s),
  // and one chip per model with its number (the best one marked). Restates stored numbers only.
  function tabSummaries(res) {
    var out = {}, rel = res.relative_comparison, pm = res.per_model || [];
    // one row per model: its label, the number as text, the best one marked, and n for the bar's length
    var chip = function (model, value, best, n) { return { label: nick(model), value: value, best: !!best, n: num(n) }; };
    // ranking: the stored efficiency score leader and how robust that is
    var saw = pm.map(function (m) { return { model: m.model, v: num((m.saw_efficiency_only || m.saw || {}).composite_100) }; }).filter(function (x) { return x.v != null; })
      .sort(function (a, b) { return b.v - a.v; });
    if (saw.length > 1) {
      var tie = Math.abs(saw[0].v - saw[1].v) < 0.05;
      var st = weightStability(res), flips = st.rows.filter(function (r) { return r.changes && !r.no_data; }).map(function (r) { return r.criterion; });
      out.ranking = {
        h: tie ? (saw.length > 2 ? "The top two models tie" : "The two models tie") + " on the efficiency score (" + saw[0].v.toFixed(1) + ")."
               : nick(saw[0].model) + " ranks first on the efficiency score, " + saw[0].v.toFixed(1) + " against " + saw[1].v.toFixed(1) + ".",
        s: tie ? "Neither is ahead on these flows." : flips.length ? "Weighting " + flips.join(" or ") + " much more heavily could change the order."
               : "No single change to the weights overturns the order.",
        chips: saw.map(function (x, i) { return chip(x.model, x.v.toFixed(1), i === 0 && !tie, x.v); }) };
    } else if (saw.length) out.ranking = { h: nick(saw[0].model) + " scores " + saw[0].v.toFixed(1) + " on the efficiency score.", s: "One model in this run, so there is no ranking.", chips: [] };
    // output reliability: did every flow end with a usable answer?
    var rl = ((res.output_reliability || {}).per_model || []).filter(function (m) { return num(m.valid_rate) != null; });
    if (rl.length) {
      var worst = rl.slice().sort(function (a, b) { return a.valid_rate - b.valid_rate; })[0], all = rl.every(function (m) { return m.valid_rate === 1; });
      out.reliability = {
        h: all ? (rl.length === 1 ? nick(rl[0].model) + " gave" : "Every model gave") + " a usable answer on every flow."
               : nick(worst.model) + " gave a usable answer on " + pct(worst.valid_rate) + " of flows, the lowest.",
        s: all ? "So the timings measure complete work." : "Check where its answers fail before trusting its timings.",
        chips: rl.slice().sort(function (a, b) { return b.valid_rate - a.valid_rate; }).map(function (m) { return chip(m.model, pct(m.valid_rate) + " usable", false, m.valid_rate); }) };
    }
    // performance: the measured latency comparison
    var lat = rel && (rel.metrics || []).filter(function (m) { return m.metric === "mean_latency_s"; })[0];
    var lats = pm.map(function (m) { return { model: m.model, v: num((((m.efficiency || {}).end_to_end) || {}).mean_latency_s) }; }).filter(function (x) { return x.v != null; })
      .sort(function (a, b) { return a.v - b.v; });
    var latChips = lats.map(function (x, i) { return chip(x.model, time(x.v) + " per flow", i === 0 && lats.length > 1, x.v); });
    if (lat && lat.available) {
      var sig = lat.p_value == null ? "" : (+lat.p_value < 0.05 ? "The gap is larger than chance (p = " : "The gap could be chance (p = ") + (+lat.p_value).toPrecision(2) + ").";
      out.performance = lat.winner === "tie"
        ? { h: "The models are about equally fast.", s: lat.note ? "The gap is small (" + plainText(lat.note) + ")." : "No clear difference between them.", chips: latChips.map(function (c) { c.best = false; return c; }) }
        : { h: nick(lat.winner) + " is the fastest, " + lat.pct_better + "% quicker per flow" + (lat.runner_up ? " than " + nick(lat.runner_up) : "") + ".", s: sig || null, chips: latChips };
    } else if (pm.length === 1) {
      var e = ((pm[0].efficiency || {}).end_to_end) || {};
      if (e.mean_latency_s != null) out.performance = { h: nick(pm[0].model) + " takes " + time(e.mean_latency_s) + " per flow on average.", s: "The slowest 5% of flows take " + time(e.p95_latency_s) + " or more.", chips: [] };
    }
    // agents: where the time goes
    var tops = ((res.agents || {}).per_model || []).map(function (m) {
      var top = (m.agents || []).slice().sort(function (a, b) { return (b.latency_share || 0) - (a.latency_share || 0); })[0];
      return top ? { model: m.model, agent: top.agent, share: top.latency_share } : null;
    }).filter(Boolean);
    var oneAg = ((res.agents || {}).agent_order || []).length === 1;
    if (tops.length && oneAg) {
      out.agents = { h: "One agent does the whole triage.", s: "It reads the flow and answers in one call, so nothing is passed between agents.",
                     chips: tops.map(function (t) { return chip(t.model, agTitle(t.agent) + ": the whole flow", false, 1); }) };
    } else if (tops.length) {
      var same = tops.every(function (t) { return t.agent === tops[0].agent; }), cap = function (a) { return String(a).charAt(0).toUpperCase() + String(a).slice(1); };
      out.agents = { h: same ? cap(tops[0].agent) + " is the slowest step" + (tops.length > 1 ? " for every model." : ".") : "The slowest step differs from model to model.",
                     s: "Later agents re-read earlier answers, so their prompts grow along the pipeline.",
                     chips: tops.map(function (t) { return chip(t.model, cap(t.agent) + ": " + pct(t.share, 0) + " of the time", false, t.share); }) };
    }
    // cost
    var ce = ((res.cost_energy || {}).per_model || []).filter(function (r) { return r.cost_per_1k_flows_usd != null; })
      .sort(function (a, b) { return a.cost_per_1k_flows_usd - b.cost_per_1k_flows_usd; });
    var usd2 = function (v) { return "$" + v.toFixed(v >= 0.1 ? 2 : 4); };
    if (ce.length) out.cost = { h: ce.length > 1 ? nick(ce[0].model) + " is the cheapest: " + usd2(ce[0].cost_per_1k_flows_usd) + " per 1,000 flows." : nick(ce[0].model) + " costs " + usd2(ce[0].cost_per_1k_flows_usd) + " per 1,000 flows.",
                                s: ce[0].wh_per_flow != null ? "It uses " + (ce[0].wh_per_flow * 1000).toFixed(0) + " Wh of GPU energy per 1,000 flows." : null,
                                chips: ce.map(function (r, i) { return chip(r.model, "$" + r.cost_per_1k_flows_usd.toFixed(4) + " per 1,000", i === 0 && ce.length > 1, r.cost_per_1k_flows_usd); }) };
    else if (res.cost_energy) out.cost = { h: "Cost and energy were not measured in this run.", s: "There was no GPU price or power reading. The projection below still shows the method.", chips: [] };
    // recommendations
    var fit = deploymentFit(res);
    if (fit.models.length) {
      var byFit = fit.models.slice().sort(function (a, b) { return b.passes - a.passes; }), n = fit.profiles.length;
      var allSame = byFit.every(function (m) { return m.passes === byFit[0].passes; });
      out.recommendations = { h: allSame ? (byFit.length > 1 ? "Every model fits " : nick(byFit[0].model) + " fits ") + byFit[0].passes + " of " + n + " common deployment profiles."
                                         : nick(byFit[0].model) + " fits the most deployment profiles, " + byFit[0].passes + " of " + n + ".",
                              s: "Checked against " + n + " common setups for memory, speed, daily volume and cost.",
                              chips: byFit.map(function (m) { return chip(m.model, m.passes + " of " + n, !allSame && m.passes === byFit[0].passes, m.passes / n); }) };
    }
    Object.keys(out).forEach(function (k) { if (!out[k]) delete out[k]; });
    return out;
  }

  // ---- History & Trends: the same model on the same setup across sessions (stored numbers only) ----
  // A series = one model on one setup (same prepared set, same GPU, same settings), so every point
  // is like-for-like; a model is never compared across GPUs here.
  var TREND_METRICS = [
    ["mean_latency_s", "Mean latency per flow", "s", true], ["p95_latency_s", "p95 latency per flow", "s", true],
    ["mean_tokens_per_flow", "Tokens per flow", "tokens", true], ["max_peak_vram_mb", "Peak working VRAM", "MB", true],
    ["wh_per_flow", "Energy per flow", "Wh", true], ["cost_per_1k_flows_usd", "Cost per 1,000 flows", "USD", true],
    ["valid_rate", "Usable answers", "share", false], ["saw_eff_composite_100", "SAW score (efficiency)", "points", false]];
  var DRIFT_MIN = 0.10;                               // a change under 10% is never flagged
  function setupOf(s) {
    var i = s.identity || {};
    return { prepared_set_sha256: i.prepared_set_sha256 || s.prepared_set_sha256 || null, gpu: i.gpu_label || s.gpu || null,
             settings_fingerprint: i.settings_fingerprint || s.settings_fingerprint || null, input_type: s.input_type || null,
             input_format: s.input_format || null, class_scheme: s.class_scheme || null,
             n_flows: s.n_flows == null ? null : s.n_flows, demo: !!s.demo, variant: variantOf(s) };
  }
  function median(vs) {
    var a = vs.slice().sort(function (x, y) { return x - y; }), n = a.length;
    return n ? (n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2) : null;
  }
  function drift(points, key, lowerBetter) {
    var vs = points.map(function (p) { return num((p.metrics || {})[key]); }).filter(function (v) { return v != null; });
    if (vs.length < 3) return { n: vs.length, enough: false };
    var before = vs.slice(0, -1), latest = vs[vs.length - 1], base = median(before);
    if (!base) return { n: vs.length, enough: false };
    var mad = median(before.map(function (v) { return Math.abs(v - base); })) * 1.4826;
    var change = (latest - base) / Math.abs(base), noise = mad / Math.abs(base), band = Math.max(DRIFT_MIN, 3 * noise);
    return { n: vs.length, enough: true, baseline: base, latest: latest, change: change, noise: noise, band: band,
             flagged: Math.abs(change) > band, worse: lowerBetter ? change > 0 : change < 0 };
  }
  function trends(sessions, opts) {
    opts = opts || {};
    var by = {}, skipped = 0;
    (sessions || []).forEach(function (s) {
      var ok = s.status === "Done" || (opts.includeDemo && s.status === "Demo");
      if (!ok || !s.metrics) return;
      var st = setupOf(s);
      if (!st.prepared_set_sha256 || !st.gpu || !st.settings_fingerprint) { skipped++; return; }
      var sk = [st.prepared_set_sha256, st.gpu, st.settings_fingerprint].join("|");
      Object.keys(s.metrics).forEach(function (m) {
        var k = m + "||" + sk;
        if (!by[k]) by[k] = { id: k, model: m, setup: st, points: [] };
        by[k].points.push({ session_id: s.session_id, at: s.finished_at || s.created_at, scheduled: !!s.schedule_id, metrics: s.metrics[m],
                            env: s.env || null, health: s.gpu_health || null });
      });
    });
    var series = Object.keys(by).map(function (k) {
      var s = by[k];
      s.points.sort(function (a, b) { return String(a.at).localeCompare(String(b.at)); });
      s.label = short(s.model) + ", " + (s.setup.gpu || "GPU") + ", " + (s.setup.input_type || "") + " " + (s.setup.n_flows == null ? "" : s.setup.n_flows + " flows") +
        ", set " + String(s.setup.prepared_set_sha256).slice(0, 8);
      return s;
    }).sort(function (a, b) { return b.points.length - a.points.length || a.label.localeCompare(b.label); });
    var drifts = [];
    series.forEach(function (s) {
      TREND_METRICS.forEach(function (m) {
        var d = drift(s.points, m[0], m[3]);
        if (d.enough && d.flagged) drifts.push({ series: s.id, model: s.model, label: s.label, metric: m[0], metric_label: m[1], unit: m[2],
                                                 baseline: d.baseline, latest: d.latest, change: d.change, band: d.band, worse: d.worse, n: d.n });
      });
    });
    drifts.sort(function (a, b) { return (b.worse - a.worse) || Math.abs(b.change) - Math.abs(a.change); });
    return { metrics: TREND_METRICS.map(function (m) { return { key: m[0], label: m[1], unit: m[2], lower_is_better: m[3] }; }),
             series: series, drifts: drifts, skipped: skipped, min_points: 3, drift_min: DRIFT_MIN,
             rule: "A series is one model on one setup (same prepared set, GPU and settings). The latest run is flagged when it differs from the median of the earlier runs by more than 10% and by more than three times their usual spread." };
  }
  function trendSeries(series, key) {
    var m = TREND_METRICS.filter(function (x) { return x[0] === key; })[0] || TREND_METRICS[0];
    var pts = series.points.map(function (p, i) { return { session_id: p.session_id, at: p.at, scheduled: p.scheduled, v: num((p.metrics || {})[m[0]]),
                                                           health: p.health || null, changed: i ? envChanges(p, series.points.slice(0, i)) : [] }; });
    var prev = null;
    pts.forEach(function (p) { p.delta = p.v != null && prev != null && prev ? (p.v - prev) / Math.abs(prev) : null; if (p.v != null) prev = p.v; });
    return { key: m[0], label: m[1], unit: m[2], lower_is_better: m[3], points: pts, drift: drift(series.points, m[0], m[3]) };
  }

  // ---- Compare: a setup = the same prepared set (flows), GPU and settings; only the model may differ ----
  function setupKey(s) {
    var st = setupOf(s);
    return st.prepared_set_sha256 && st.gpu && st.settings_fingerprint ? [st.prepared_set_sha256, st.gpu, st.settings_fingerprint].join("|") : null;
  }
  function pipeLabel(s) { return s.pipeline && s.pipeline.length ? s.pipeline.join(" → ") : "Default (4 agents)"; }
  function compareSetups(sessions) {
    var by = {}, unknown = [];
    (sessions || []).forEach(function (s) {
      if (!(s.status === "Done" || s.status === "Demo")) return;
      var k = setupKey(s);
      if (!k) { unknown.push(s); return; }
      if (!by[k]) by[k] = { key: k, setup: setupOf(s), name: null, pipeline: pipeLabel(s), sessions: [], models: {} };
      by[k].sessions.push(s);
    });
    var setups = Object.keys(by).map(function (k) {
      var g = by[k], at = function (x) { return String(x.finished_at || x.created_at || ""); };
      g.sessions.sort(function (a, b) { return at(b).localeCompare(at(a)); });           // newest first
      g.name = (g.sessions.filter(function (x) { return x.run_name; })[0] || {}).run_name || null;
      g.sessions.forEach(function (x) {
        (x.models || []).forEach(function (m) {
          if (!g.models[m]) g.models[m] = { model: m, runs: [] };
          g.models[m].runs.push({ session_id: x.session_id, at: at(x) });
        });
      });
      g.models = Object.keys(g.models).map(function (m) { var o = g.models[m]; o.latest = o.runs[0].session_id; return o; })
        .sort(function (a, b) { return short(a.model).localeCompare(short(b.model)); });
      g.latest_at = at(g.sessions[0]);
      return g;
    }).sort(function (a, b) { return (b.models.length > 1) - (a.models.length > 1) || b.latest_at.localeCompare(a.latest_at); });
    return { setups: setups, unknown: unknown, max_models: 4,
             rule: "A setup is one prepared set (the same flows, by hash), one GPU and one group of settings (4-bit NF4, token caps, engine, agents). Only models measured on the same setup are compared, so the only difference is the model." };
  }
  /** Why each finished session outside `setup` cannot join it (the first difference that matters). */
  function excludedFrom(setup, sessions) {
    var out = [];
    (sessions || []).forEach(function (s) {
      if (!(s.status === "Done" || s.status === "Demo")) return;
      var k = setupKey(s);
      if (k === setup.key) return;
      var st = setupOf(s), why = [];
      if (!k) why.push("no recorded setup (an older session)");
      else {
        if (st.prepared_set_sha256 !== setup.setup.prepared_set_sha256) why.push("different flows");
        if (st.gpu !== setup.setup.gpu) why.push("different GPU (" + st.gpu + ")");
        if (st.settings_fingerprint !== setup.setup.settings_fingerprint)
          why.push(pipeLabel(s) !== setup.pipeline ? "different pipeline (" + pipeLabel(s) + ")" : "different settings");
      }
      out.push({ session: s, reasons: why });
    });
    return out;
  }

  // ---- Compare over every run: mean ± 95% CI per model and Welch's t-test between models ----
  var T95 = [[1, 12.706], [2, 4.303], [3, 3.182], [4, 2.776], [5, 2.571], [6, 2.447], [7, 2.365], [8, 2.306], [9, 2.262], [10, 2.228],
             [12, 2.179], [15, 2.131], [20, 2.086], [30, 2.042], [60, 2.0], [120, 1.98]];
  function t95(df) {                                  // two-sided 95% critical value (conservative: the next smaller df)
    var c = 1.96;
    for (var i = T95.length - 1; i >= 0; i--) if (df >= T95[i][0]) { c = T95[i][1]; break; }
    return df < 1 ? null : c;
  }
  function runStats(vals) {
    var v = (vals || []).map(num).filter(function (x) { return x != null; }), n = v.length;
    if (!n) return { n: 0 };
    var mean = v.reduce(function (a, x) { return a + x; }, 0) / n;
    if (n < 2) return { n: 1, mean: mean };
    var sd = Math.sqrt(v.reduce(function (a, x) { return a + (x - mean) * (x - mean); }, 0) / (n - 1));
    return { n: n, mean: mean, sd: sd, ci: t95(n - 1) * sd / Math.sqrt(n) };
  }
  function lgam(x) {                                  // Lanczos log-gamma
    var c = [76.18009172947146, -86.50532032941677, 24.01409824083091, -1.231739572450155, 0.1208650973866179e-2, -0.5395239384953e-5];
    var y = x, t = x + 5.5, s = 1.000000000190015;
    t -= (x + 0.5) * Math.log(t);
    for (var j = 0; j < 6; j++) s += c[j] / ++y;
    return -t + Math.log(2.5066282746310005 * s / x);
  }
  function betacf(a, b, x) {
    var qab = a + b, qap = a + 1, qam = a - 1, c = 1, d = 1 - qab * x / qap, m, m2, aa, del, h;
    if (Math.abs(d) < 1e-30) d = 1e-30;
    d = 1 / d; h = d;
    for (m = 1; m <= 200; m++) {
      m2 = 2 * m;
      aa = m * (b - m) * x / ((qam + m2) * (a + m2));
      d = 1 + aa * d; if (Math.abs(d) < 1e-30) d = 1e-30; c = 1 + aa / c; if (Math.abs(c) < 1e-30) c = 1e-30; d = 1 / d; h *= d * c;
      aa = -(a + m) * (qab + m) * x / ((a + m2) * (qap + m2));
      d = 1 + aa * d; if (Math.abs(d) < 1e-30) d = 1e-30; c = 1 + aa / c; if (Math.abs(c) < 1e-30) c = 1e-30; d = 1 / d;
      del = d * c; h *= del;
      if (Math.abs(del - 1) < 3e-12) break;
    }
    return h;
  }
  function ibeta(a, b, x) {                           // regularized incomplete beta I_x(a, b)
    if (x <= 0) return 0;
    if (x >= 1) return 1;
    var bt = Math.exp(lgam(a + b) - lgam(a) - lgam(b) + a * Math.log(x) + b * Math.log(1 - x));
    return x < (a + 1) / (a + b + 2) ? bt * betacf(a, b, x) / a : 1 - bt * betacf(b, a, 1 - x) / b;
  }
  function tTwoSided(t, df) { return ibeta(df / 2, 0.5, df / (df + t * t)); }
  function welch(a, b) {
    var A = runStats(a), B = runStats(b);
    if (A.n < 2 || B.n < 2) return null;
    var va = A.sd * A.sd / A.n, vb = B.sd * B.sd / B.n;
    if (va + vb === 0) return { t: A.mean === B.mean ? 0 : Infinity, df: A.n + B.n - 2, p: A.mean === B.mean ? 1 : 0 };
    var t = (A.mean - B.mean) / Math.sqrt(va + vb), df = (va + vb) * (va + vb) / (va * va / (A.n - 1) + vb * vb / (B.n - 1));
    return { t: t, df: df, p: tTwoSided(Math.abs(t), df) };
  }
  /** Every run of each model on one setup: mean ± 95% CI, and each model against the best one.
   *  runsByModel: {model: [value of each run]}. A difference is "real" when Welch's t-test gives
   *  p < 0.05 and it is more than 2%; with fewer than 2 runs on either side there is no verdict. */
  function compareRuns(runsByModel, lowerBetter) {
    var rows = Object.keys(runsByModel).map(function (m) { var st = runStats(runsByModel[m]); st.model = m; st.values = runsByModel[m]; return st; })
      .filter(function (r) { return r.n > 0; })
      .sort(function (a, b) { return lowerBetter ? a.mean - b.mean : b.mean - a.mean; });
    var best = rows[0];
    rows.forEach(function (r, i) {
      if (!i) { r.verdict = "best"; return; }
      r.diff = best.mean ? (r.mean - best.mean) / Math.abs(best.mean) : null;
      var w = welch(r.values, best.values);
      r.p = w ? w.p : null;
      r.verdict = !w ? "too few runs" : w.p < 0.05 && Math.abs(r.diff || 0) > 0.02 ? "real difference" : "within noise";
    });
    return { rows: rows, best: best ? best.model : null,
             rule: "Each model's runs on this setup are shown as the mean ± 95% confidence interval (t distribution). Against the best model, a difference is called real when Welch's t-test on the run values gives p < 0.05 and the gap is over 2%. With fewer than two runs on either side there is no verdict." };
  }

  // ---- what changed: the versions of one run against the runs before it (session summaries' env) ----
  var ENV_LABEL = { driver_version: "NVIDIA driver", cuda_runtime_version: "CUDA", torch: "torch", transformers: "transformers",
                    bitsandbytes: "bitsandbytes", vllm: "vLLM", python: "Python", host: "host", engine: "engine" };
  function envChanges(point, before) {
    var env = point && point.env, out = [];
    if (!env) return out;
    var prev = (before || []).filter(function (p) { return p.env; });
    if (!prev.length) return out;
    var last = prev[prev.length - 1].env;
    Object.keys(ENV_LABEL).forEach(function (k) {
      var seen = prev.map(function (p) { return p.env[k]; }).filter(function (v) { return v != null; });
      if (env[k] == null || !seen.length || seen.indexOf(env[k]) >= 0) return;
      out.push({ key: k, label: ENV_LABEL[k], from: last[k] != null ? last[k] : seen[seen.length - 1], to: env[k] });
    });
    return out;
  }
  function changeText(c) { return c.label + " " + c.from + " → " + c.to; }

  // ---- Repeatability: is a model's result on one setup the same each time it is run? ----
  var STABLE_WITHIN = 0.10;
  // "Stable" per measure: latency on a GPU varies by nature; token counts and memory barely do, so
  // they must hold tighter. A user can replace these with one threshold for all (opts.within).
  var STABLE_BY = { mean_latency_s: 0.10, mean_tokens_per_flow: 0.05, max_peak_vram_mb: 0.05 };
  var STABILITY_KEYS = ["mean_latency_s", "mean_tokens_per_flow", "max_peak_vram_mb"];
  function spreadOf(points, key) {
    var vs = points.map(function (p) { return num((p.metrics || {})[key]); }).filter(function (v) { return v != null; });
    if (vs.length < 2) return null;
    var m = median(vs);
    return m ? Math.max.apply(null, vs.map(function (v) { return Math.abs(v - m) / Math.abs(m); })) : null;
  }
  /** One row per model and setup: Stable (every run within 10% of the median), Varies, or Moved
   *  (the latest run broke the drift rule above); fewer than 3 runs gives no verdict yet. */
  function repeatSummary(t, opts) {
    opts = opts || {};
    var limit = function (k) { return opts.within != null ? opts.within : STABLE_BY[k]; };
    var moved = {};
    (t.drifts || []).forEach(function (d) { (moved[d.series] = moved[d.series] || []).push(d); });
    return (t.series || []).map(function (s) {
      var n = s.points.length, lat = spreadOf(s.points, "mean_latency_s");
      var by = {}, over = [];
      STABILITY_KEYS.forEach(function (k) { var v = spreadOf(s.points, k); if (v != null) { by[k] = v; if (v > limit(k)) over.push(k); } });
      var spreads = Object.keys(by).map(function (k) { return by[k]; });
      var worst = spreads.length ? Math.max.apply(null, spreads) : null;
      var status = n < 3 ? "few" : moved[s.id] ? "moved" : over.length ? "varies" : "stable";
      var lastP = n ? s.points[n - 1] : null;
      return { series: s.id, model: s.model, setup: s.setup, label: s.label, runs: n, status: status, latency_spread: lat, spread: worst, spread_by: by, over: over,
               changed: n > 1 ? envChanges(lastP, s.points.slice(0, -1)) : [], last_health: lastP && lastP.health,
               checked_runs: s.points.filter(function (p) { return p.health && p.health.status === "check"; }).length,
               moved: moved[s.id] || [], last_at: n ? s.points[n - 1].at : null, sessions: s.points.map(function (p) { return p.session_id; }) };
    }).sort(function (a, b) { return ({ moved: 0, varies: 1, stable: 2, few: 3 })[a.status] - ({ moved: 0, varies: 1, stable: 2, few: 3 })[b.status] || b.runs - a.runs; });
  }

  // ---- Analyse traffic (no GPU): the IDS over the whole uploaded pool, at a threshold the user picks ----
  // rows: [{flow_id, score, label (null when unlabelled), selected}]. A label other than "Benign" is an
  // attack. Every number restates the stored scores at tau; nothing is re-scored.
  function trafficAnalysis(rows, tau) {
    rows = rows || [];
    var n = rows.length, flagged = 0, inSample = 0, labelled = n > 0 && rows.every(function (r) { return r.label != null && r.label !== ""; });
    var tp = 0, fp = 0, fn = 0, tn = 0, byClass = {};
    rows.forEach(function (r) {
      var f = r.score >= tau;
      if (f) { flagged++; if (r.selected) inSample++; }
      if (!labelled) return;
      var attack = r.label !== "Benign";
      if (attack && f) tp++; else if (attack) fn++; else if (f) fp++; else tn++;
      if (attack) {
        var c = byClass[r.label] || (byClass[r.label] = { cls: r.label, n: 0, caught: 0 });
        c.n++; if (f) c.caught++;
      }
    });
    var div = function (a, b) { return b ? a / b : null; };
    return {
      n_flows: n, threshold: tau, flagged: flagged, cleared: n - flagged, flagged_share: div(flagged, n),
      alerts_in_benchmark_sample: inSample, labelled: labelled,
      recall: labelled ? div(tp, tp + fn) : null, precision: labelled ? div(tp, tp + fp) : null,
      false_positive_rate: labelled ? div(fp, fp + tn) : null,
      missed_attacks: labelled ? fn : null, false_alarms: labelled ? fp : null,
      per_class: Object.keys(byClass).map(function (k) { var c = byClass[k]; return { cls: c.cls, n: c.n, recall: div(c.caught, c.n) }; })
        .sort(function (a, b) { return (a.recall == null ? 2 : a.recall) - (b.recall == null ? 2 : b.recall) || b.n - a.n; })
    };
  }

  // The latest finished, non-demo session of each model on a GPU (default pipeline only: another
  // pipeline costs differently): per-flow latency, cost and energy, the basis of a projection.
  // ---- measured cells: every finished real run of a model, by its full identity ----
  // A cell is one model measured on one GPU at one model size (4/8/16-bit) with one number of
  // agents, on one prepared set. The planner and the estimates read the standard cells (4-bit,
  // 4 agents); a cost model fitted on every cell (phase 2) and cell reuse read the others.
  var STD = { precision: "4bit", agents: 4 };
  function variantOf(s) {
    var v = (s && s.variant) || {};
    return { precision: v.precision || STD.precision, agents: num(v.agents) || STD.agents };
  }
  function isStandard(s) {
    var v = variantOf(s);
    return v.precision === STD.precision && v.agents === STD.agents && !(s.pipeline && s.pipeline.length);
  }
  function measuredCells(summaries, opts) {
    opts = opts || {};
    var out = [];
    (summaries || []).forEach(function (s) {
      if (s.status !== "Done" || s.demo || (opts.gpu && s.gpu !== opts.gpu) || (s.pipeline && s.pipeline.length)) return;
      var v = variantOf(s), std = isStandard(s);
      if (opts.standard && !std) return;
      Object.keys(s.metrics || {}).forEach(function (m) {
        var x = s.metrics[m] || {};
        if (num(x.mean_latency_s) == null) return;
        out.push({ model: m, gpu: s.gpu, precision: v.precision, agents: v.agents, standard: std,
          prepared_set: (s.identity || {}).prepared_set_sha256 || s.prepared_set_sha256 || null,
          at: s.finished_at || s.created_at || "", session_id: s.session_id, n_flows: x.n_flows,
          latency_s: num(x.mean_latency_s), cost_per_1k_usd: num(x.cost_per_1k_flows_usd), wh_per_flow: num(x.wh_per_flow),
          valid_rate: num(x.valid_rate), tokens_per_flow: num(x.mean_tokens_per_flow) });
      });
    });
    return out;
  }
  // each model's latest STANDARD cell per GPU: what the planner and the projected cost use
  function measuredModels(summaries, gpu, set) {
    var by = {};
    measuredCells(summaries, { gpu: gpu, standard: true }).forEach(function (c) {
      if (set && c.prepared_set !== set) return;
      var k = c.model + "||" + c.gpu;
      if (!by[k] || c.at > by[k].at) by[k] = c;
    });
    return Object.keys(by).map(function (k) { return by[k]; }).sort(function (a, b) { return a.latency_s - b.latency_s; });
  }
  // the prepared sets that have standard runs: models are only compared on the same alerts.
  // The latest set comes first, so the planner opens on the newest benchmark.
  function plannerSets(summaries, gpu) {
    var by = {}, names = {};
    (summaries || []).forEach(function (s) {
      var k = (s.identity || {}).prepared_set_sha256 || s.prepared_set_sha256;
      if (k && s.run_name && !names[k]) names[k] = String(s.run_name).split("/").pop().replace(/_\d{8}-\d{6}_[0-9a-f]+$/, "");
    });
    measuredCells(summaries, { gpu: gpu, standard: true }).forEach(function (c) {
      if (!c.prepared_set) return;
      var g = by[c.prepared_set] || (by[c.prepared_set] = { id: c.prepared_set, models: [], at: "", n_flows: c.n_flows });
      if (g.models.indexOf(c.model) < 0) g.models.push(c.model);
      if (c.at > g.at) g.at = c.at;
    });
    return Object.keys(by).map(function (k) { var g = by[k]; g.name = names[k] || "set " + k.slice(0, 8); return g; })
      .sort(function (a, b) { return (b.at > a.at ? 1 : b.at < a.at ? -1 : 0) || b.models.length - a.models.length; });
  }
  // flows triaged per day (or the alerts of one analysis) -> GPU time, cost and energy per model, from
  // what was measured. A projection: the same GPU, settings and flow mix as the source session.
  function projectCost(summaries, opts) {
    opts = opts || {};
    var n = num(opts.flows), want = opts.models && opts.models.length ? opts.models : null;
    return measuredModels(summaries, opts.gpu, opts.set).filter(function (m) { return !want || want.indexOf(m.model) >= 0; }).map(function (m) {
      return { model: m.model, gpu: m.gpu, source_session: m.session_id, measured_at: m.at, measured_flows: m.n_flows, flows: n,
               latency_s_per_flow: m.latency_s, gpu_hours: n == null ? null : n * m.latency_s / 3600,
               cost_usd: n == null || m.cost_per_1k_usd == null ? null : n / 1000 * m.cost_per_1k_usd,
               energy_wh: n == null || m.wh_per_flow == null ? null : n * m.wh_per_flow,
               fits_in_a_day: n == null ? null : n * m.latency_s <= 86400, valid_rate: m.valid_rate,
               // the GPU price per hour that benchmark paid: its cost per flow over its GPU time per flow
               usd_per_gpu_hour: m.cost_per_1k_usd == null || !m.latency_s ? null : m.cost_per_1k_usd / (1000 * m.latency_s / 3600),
               gpus_all_day: n == null ? null : Math.max(1, Math.ceil(n * m.latency_s / 86400)) };
    });
  }

  // ---- Realistic SOC projection: the test set is balanced, a SOC's traffic is mostly benign ----
  // From one model's measured triage (rates per true attack / true benign flow, read off the stored
  // priority confusion: truth Escalate + Investigate = attacks, truth Dismiss = benign), the analyst
  // queue for n flows at a chosen benign share. A projection: the same per-class behaviour, another mix.
  function socProjection(row, benignShare, n) {
    var c = (row || {}).confusion, na = num((row || {}).n_attacks), nb = num((row || {}).n_benign);
    if (!c || !na || !nb) return null;
    var g = function (t, p) { return num(((c[t] || {})[p])) || 0; };
    var atk = function (p) { return (g("Escalate", p) + g("Investigate", p)) / na; };
    var ben = function (p) { return g("Dismiss", p) / nb; };
    var b = Math.min(1, Math.max(0, num(benignShare) == null ? 0.99 : num(benignShare))), N = num(n) || 10000;
    var A = N * (1 - b), B = N * b;
    var escA = A * atk("Escalate"), escB = B * ben("Escalate");
    var invA = A * atk("Investigate"), invB = B * ben("Investigate");
    var esc = escA + escB, inv = invA + invB;
    return { model: row.model, flows: N, benign_share: b, attacks: A, benign: B,
             escalations: esc, escalate_attacks: escA, escalate_benign: escB,
             investigations: inv, investigate_benign: invB, missed_attacks: A * atk("Dismiss"),
             analyst_queue: esc + inv, escalation_precision: esc ? escA / esc : null,
             measured_on: { attacks: na, benign: nb } };
  }

  // ---- Fair setup comparison (Leaderboard "Size & agents", Cost planner "Plan from") ----
  // Setups are compared only inside one Size & agents group: one upload, run together, so the same alerts,
  // GPU and settings, and only the model size and the number of agents differ. A run whose GPU, prepared set
  // or number of alerts differs from the group's is left out (and listed). Cost is GPU time x one price per hour.
  var SETUP_BAND = { latency_s: 0.10, cost_per_1k_usd: 0.10, wh_per_flow: 0.10, tokens_per_flow: 0.05, total_mb: 0.05 };
  var SETUP_LOWER = { latency_s: true, cost_per_1k_usd: true, wh_per_flow: true, tokens_per_flow: true, total_mb: true };
  function median(a) { a = a.slice().sort(function (x, y) { return x - y; }); var n = a.length; return n ? (n % 2 ? a[(n - 1) / 2] : (a[n / 2 - 1] + a[n / 2]) / 2) : null; }
  function setupGroups(summaries, opts) {
    opts = opts || {};
    var by = {};
    (summaries || []).forEach(function (s) {
      var x = s.experiment;
      if (!x || !x.id || (s.status !== "Done" && s.status !== "Demo") || !s.metrics || !Object.keys(s.metrics).length) return;
      (by[x.id] = by[x.id] || []).push(s);
    });
    var out = [];
    Object.keys(by).forEach(function (id) {
      var runs = by[id].slice().sort(function (a, b) { return (a.experiment.index || 0) - (b.experiment.index || 0); });
      var ps = function (s) { return (s.identity || {}).prepared_set_sha256 || s.prepared_set_sha256 || null; };
      var base = runs[0], keep = [], left = [];
      runs.forEach(function (s) {
        (s.gpu === base.gpu && ps(s) === ps(base) && num(s.n_flows) === num(base.n_flows) && !!s.demo === !!base.demo ? keep : left).push(s);
      });
      var cells = [];
      keep.forEach(function (s) {
        var v = variantOf(s);
        Object.keys(s.metrics).forEach(function (m) {
          var x = s.metrics[m] || {}, lat = num(x.mean_latency_s);
          if (lat == null) return;
          var paid = num(x.cost_per_1k_flows_usd);
          cells.push({ model: m, precision: v.precision, agents: v.agents, standard: v.precision === STD.precision && v.agents === STD.agents,
            session_id: s.session_id, at: s.finished_at || s.created_at || "", n_flows: num(x.n_flows) || num(s.n_flows),
            latency_s: lat, total_mb: num(x.total_peak_mb), tokens_per_flow: num(x.mean_tokens_per_flow), wh_per_flow: num(x.wh_per_flow),
            valid_rate: num(x.valid_rate), accuracy: num(x.accuracy),
            paid_per_hour: paid == null ? null : paid / (1000 * lat / 3600) });
        });
      });
      var setups = {};
      cells.forEach(function (c) { setups[c.precision + "/" + c.agents] = true; });
      if (Object.keys(setups).length < 2) return;
      var price = median(cells.map(function (c) { return c.paid_per_hour; }).filter(function (v) { return v != null && isFinite(v); }));
      out.push({ id: id, name: String(base.run_name || "").split("/").pop().replace(/_\d{8}-\d{6}_[0-9a-f]+$/, "") || "upload " + id.slice(-6),
        gpu: base.gpu, input_type: base.input_type, n_flows: num(base.n_flows), demo: !!base.demo, owner: base.owner || base.owner_username || null,
        at: keep.map(function (s) { return s.finished_at || s.created_at || ""; }).sort().pop(),
        models: cells.reduce(function (a, c) { if (a.indexOf(c.model) < 0) a.push(c.model); return a; }, []),
        n_setups: Object.keys(setups).length, sessions: keep.map(function (s) { return s.session_id; }),
        left_out: left.map(function (s) { return s.session_id; }), price_per_hour: price, not_ranked: keep.some(wrongClasses),
        cells: setPrice(cells, price) });
    });
    return out.sort(function (a, b) { return b.n_setups - a.n_setups || (b.at > a.at ? 1 : b.at < a.at ? -1 : 0); });
  }
  function setPrice(cells, price) {
    return cells.map(function (c) { return Object.assign({}, c, { cost_per_1k_usd: price == null ? null : 1000 * c.latency_s / 3600 * price }); });
  }
  // usable first (R6): more than 5 points below the group's best usable-answer rate
  function lowUsable(cells) {
    var best = Math.max.apply(null, cells.map(function (c) { return c.valid_rate == null ? -1 : c.valid_rate; }));
    return function (c) { return best >= 0 && c.valid_rate != null && c.valid_rate < best - 0.05 - 1e-9; };
  }
  // one model's setups ranked on one measure: places shared within the tie band (R5), low-usable flagged (R6)
  function rankSetups(group, key, model) {
    var cells = group.cells.filter(function (c) { return !model || c.model === model; }), low = lowUsable(cells), lower = SETUP_LOWER[key] !== false;
    var ok = cells.filter(function (c) { return c[key] != null; }).sort(function (a, b) { return lower ? a[key] - b[key] : b[key] - a[key]; });
    var rows = [], lead = null, place = 0;
    ok.forEach(function (c, i) {
      if (lead == null || Math.abs(c[key] - lead) > Math.abs(lead) * (SETUP_BAND[key] || 0)) { lead = c[key]; place = i + 1; }
      rows.push(Object.assign({ place: place, low_usable: low(c) }, c));
    });
    rows.forEach(function (r) { r.tied = rows.filter(function (x) { return x.place === r.place; }).length > 1; });
    cells.filter(function (c) { return c[key] == null; }).forEach(function (c) { rows.push(Object.assign({ place: null, low_usable: low(c), tied: false }, c)); });
    var usable = rows.filter(function (r) { return r.place != null && !r.low_usable; }), top = usable.length ? usable[0].place : null;
    rows.forEach(function (r) { r.best = top != null && r.place === top && !r.low_usable; });
    if (group.not_ranked) rows.forEach(function (r) { r.place = null; r.tied = r.best = false; });      // wrong attack names: values only, no places
    return { key: key, model: model || null, rows: rows, small: (group.n_flows || 0) < SMALL_N };
  }
  // the Cost planner from a group: one row per model and setup at one price per hour
  function projectSetups(group, opts) {
    opts = opts || {};
    var n = num(opts.flows), price = num(opts.price) != null ? num(opts.price) : group.price_per_hour;
    var cells = setPrice(group.cells, price), low = lowUsable(cells);
    var rows = cells.map(function (c) {
      var gpus = n == null ? null : Math.max(1, Math.ceil(n * c.latency_s / 86400));
      return { model: c.model, precision: c.precision, agents: c.agents, standard: c.standard, source_session: c.session_id, measured_at: c.at,
        measured_flows: c.n_flows, latency_s_per_flow: c.latency_s, gpu_hours: n == null ? null : n * c.latency_s / 3600, gpus_all_day: gpus,
        usd_per_gpu_hour: price, day_usd: price == null || gpus == null ? null : gpus * 24 * price,
        cost_usd: n == null || c.cost_per_1k_usd == null ? null : n / 1000 * c.cost_per_1k_usd,
        energy_wh: n == null || c.wh_per_flow == null ? null : n * c.wh_per_flow, valid_rate: c.valid_rate, low_usable: low(c) };
    });
    var use = rows.filter(function (r) { return !r.low_usable; });
    var minDay = use.filter(function (r) { return r.day_usd != null; }).reduce(function (m, r) { return m == null || r.day_usd < m ? r.day_usd : m; }, null);
    var minLat = use.reduce(function (m, r) { return m == null || r.latency_s_per_flow < m ? r.latency_s_per_flow : m; }, null);
    rows.forEach(function (r) {
      r.cheapest = !r.low_usable && minDay != null && Math.abs(r.day_usd - minDay) < 1e-9;
      r.fastest = !r.low_usable && minLat != null && r.latency_s_per_flow <= minLat * (1 + SETUP_BAND.latency_s);
    });
    // a tag every usable row shares says nothing: no tag, and the planner says they cost the same
    ["cheapest", "fastest"].forEach(function (k) {
      if (use.length > 1 && use.every(function (r) { return r[k]; })) rows.forEach(function (r) { r[k] = false; r["all_" + k] = true; });
    });
    return rows.sort(function (a, b) { return (a.model < b.model ? -1 : a.model > b.model ? 1 : 0) || a.latency_s_per_flow - b.latency_s_per_flow; });
  }

  // Best for triage (2026-12-02 design): the triage gate first, then SAW efficiency ranks the setups
  // that pass. None pass: the closest is the fewest alerts away from passing, then the higher SAW.
  // cells: [{ key, missed, n_attacks, fe, n_benign, valid_rate, n_flows, saw }]
  // limits: { max_missed_attack_rate, max_false_escalation_rate, min_valid_rate }
  function triageGate(cells, limits) {
    limits = limits || {};
    var lm = num(limits.max_missed_attack_rate), lf = num(limits.max_false_escalation_rate), lv = num(limits.min_valid_rate);
    if (lm == null || lf == null || lv == null) return null;
    var rows = (cells || []).filter(function (c) { return c && num(c.n_attacks) != null && num(c.n_benign) != null && num(c.missed) != null && num(c.fe) != null; }).map(function (c) {
      var na = num(c.n_attacks), nb = num(c.n_benign), n = num(c.n_flows), vr = num(c.valid_rate);
      var usable = vr == null || n == null ? null : Math.round(vr * n);
      var missed = { value: na ? c.missed / na : null, na: !na }, fe = { value: nb ? c.fe / nb : null, na: !nb }, valid = { value: vr, na: vr == null };
      missed.ok = missed.na || missed.value <= lm + 1e-9;
      fe.ok = fe.na || fe.value <= lf + 1e-9;
      valid.ok = valid.na || vr >= lv - 1e-9;
      missed.away = missed.ok ? 0 : c.missed - Math.floor(lm * na + 1e-9);
      fe.away = fe.ok ? 0 : c.fe - Math.floor(lf * nb + 1e-9);
      valid.away = valid.ok ? 0 : Math.max(1, Math.ceil(lv * n - 1e-9) - usable);
      var failed = [["missed", missed], ["fe", fe], ["valid", valid]].filter(function (x) { return !x[1].ok; }).map(function (x) { return x[0]; });
      return Object.assign({}, c, { checks: { missed: missed, fe: fe, valid: valid }, failed: failed, pass: !failed.length,
        away: missed.away + fe.away + valid.away, saw: num(c.saw) });
    });
    if (!rows.length) return null;
    var bySaw = function (a, b) { return (b.saw == null ? -1 : b.saw) - (a.saw == null ? -1 : a.saw); };
    var pass = rows.filter(function (r) { return r.pass; }).sort(bySaw);
    var near = rows.filter(function (r) { return !r.pass; }).sort(function (a, b) { return a.away - b.away || bySaw(a, b); });
    var best = pass[0] || null, closest = best ? null : near[0];
    // the next setup the same number of alerts away (named next to the closest)
    var also = best ? pass[1] || null : near.filter(function (r) { return r !== closest && r.away === closest.away; })[0] || null;
    var nf = Math.max.apply(null, rows.map(function (r) { return num(r.n_flows) || 0; }));
    var nb = Math.max.apply(null, rows.map(function (r) { return num(r.n_benign) || 0; }));
    return { rows: pass.concat(near), pass: pass, best: best, closest: closest, also: also, limits: { missed: lm, fe: lf, valid: lv },
      small: nf < SMALL_N, n_flows: nf, n_attacks: Math.max.apply(null, rows.map(function (r) { return num(r.n_attacks) || 0; })), n_benign: nb, few_benign: nb > 0 && nb <= 3 };
  }

  // The triage gate of one session, per model (the same rule as a Size & agents group): a model
  // must meet every gate limit, then the SAW efficiency score ranks those that do. The session
  // page and the PDF report lead with it. null without labels (the gate cannot be checked).
  function gateCells(res) {
    var o = {}, s = {}, nf = ((res || {}).session || {}).n_flows;
    (((res || {}).output_reliability || {}).per_model || []).forEach(function (m) { o[m.model] = m; });
    ((res || {}).per_model || []).forEach(function (m) { s[m.model] = m; });
    return (((res || {}).triage || {}).per_model || []).map(function (m) {
      var p = s[m.model] || {}, e = (p.efficiency || {}).end_to_end || {};
      return { key: m.model, missed: m.missed_attacks, n_attacks: m.n_attacks, fe: m.false_escalations, n_benign: m.n_benign,
        valid_rate: (o[m.model] || {}).valid_rate, n_flows: nf, saw: (p.saw_efficiency_only || p.saw || {}).composite_100, latency: e.mean_latency_s };
    });
  }
  function sessionGate(res) { return triageGate(gateCells(res), ((res || {}).triage || {}).gate); }
  function gateAwayText(n) { return n === 1 ? "one alert away" : n + " alerts away"; }
  // what a gate row did, failures first: "It escalated 1 of 2 benign alerts. It caught all 8 attacks and every answer was usable."
  function gateDetail(r) {
    var bad = [], good = [], k = r.checks, pl = function (n, w) { return n + " " + w + (n === 1 ? "" : "s"); };
    if (!k.missed.na) {
      if (k.missed.ok) good.push(r.missed === 0 ? (r.n_attacks === 1 ? "caught the 1 attack" : "caught all " + pl(r.n_attacks, "attack")) : "caught " + (r.n_attacks - r.missed) + " of " + pl(r.n_attacks, "attack"));
      else bad.push("missed " + r.missed + " of " + pl(r.n_attacks, "attack"));
    }
    if (!k.fe.na) (k.fe.ok ? good : bad).push(r.fe === 0 ? (r.n_benign === 1 ? "did not escalate the 1 benign alert" : "escalated none of the " + pl(r.n_benign, "benign alert")) : "escalated " + r.fe + " of " + pl(r.n_benign, "benign alert"));
    if (!k.valid.na) {
      if (k.valid.ok) good.push(r.valid_rate >= 1 - 1e-9 ? "every answer was usable" : pct(r.valid_rate) + " of answers were usable");
      else bad.push("gave usable answers for only " + pct(r.valid_rate) + " of flows");
    }
    var it = function (xs) { return xs.length ? "It " + andList(xs) + "." : ""; };
    return [it(bad), it(good)].filter(Boolean).join(" ");
  }
  // The headline of a session: {head, sub, g}. name names the subject of a one-model session
  // ("Qwen2.5 7B, 4-bit, 2 agents"); without it the headline starts with the verb.
  function gateVerdict(res, name) {
    var g = sessionGate(res);
    if (!g) return null;
    var cap = function (t) { return t.charAt(0).toUpperCase() + t.slice(1); };
    if (g.rows.length === 1) {
      var r = g.rows[0], v = r.pass ? "meets the triage gate." : "does not meet the triage gate. " + cap(gateAwayText(r.away)) + ".";
      return { head: name ? name + " " + v : cap(v), sub: gateDetail(r), g: g, row: r };
    }
    var n = g.rows.length;
    if (g.best) {
      return { head: nick(g.best.key) + " is the best model for triage.", g: g, row: g.best,
        sub: (g.pass.length > 1 ? "It meets every triage limit and has the best SAW efficiency of the " + g.pass.length + " models that do. "
          : "It meets every triage limit, the only one of the " + n + " models that does. ") + gateDetail(g.best) };
    }
    var c = g.closest;
    return { head: "No model meets the triage gate. Closest: " + nick(c.key) + ", " + gateAwayText(c.away) + ".", g: g, row: c,
      sub: gateDetail(c) };
  }
  // ---- The Balanced score: efficiency and correct answers together ----
  // 2 x efficiency x correctness / (efficiency + correctness), both out of 100. Efficiency is the stored SAW
  // efficiency score, correctness is macro-F1 (every attack type counts the same). A low value on either side
  // pulls it down. The formula is fixed (chosen 2026-12-28, after the first lab benchmarks). The same rule as
  // agentmeter/server/sessions.py balanced_score and the control plane's analytics.ts.
  function balancedScore(eff, f1) {
    eff = num(eff); f1 = num(f1);
    if (eff == null || f1 == null) return null;
    var c = 100 * f1;
    return eff + c > 0 ? 2 * eff * c / (eff + c) : 0;
  }
  function balanceRows(res) {
    var f = {}, g = sessionGate(res), gr = {};
    classMetrics(res).models.forEach(function (m) { f[bare(m.model)] = (m.macro || {}).f1; });
    if (g) g.rows.forEach(function (r) { gr[r.key] = r; });
    return ((res || {}).per_model || []).map(function (m) {
      var e = (m.efficiency || {}).end_to_end || {}, lab = !!((res.session || {}).accuracy_available);
      var eff = num((m.saw_efficiency_only || (lab ? {} : m.saw) || {}).composite_100), f1 = lab ? num(f[bare(m.model)]) : null;
      return { key: m.model, name: nick(m.model), efficiency: eff, f1: f1, balanced: balancedScore(eff, f1),
        accuracy: lab ? num((m.accuracy || {}).accuracy) : null, latency: num(e.mean_latency_s), gate: gr[m.model] || null };
    });
  }
  // what a row did wrong on the safety check (the triage gate), in percentages with each limit
  function safetyText(r, limits) {
    if (!r || r.pass) return "";
    var p = function (v, lim) { var t = pct(v, 0); return t === pct(lim, 0) ? pct(v, 1) : t; }, k = r.checks, out = [];
    if (!k.missed.ok) out.push("misses " + p(k.missed.value, limits.missed) + " of attacks (limit " + pct(limits.missed, 0) + ")");
    if (!k.fe.ok) out.push("raises false alarms on " + p(k.fe.value, limits.fe) + " of normal traffic (limit " + pct(limits.fe, 0) + ")");
    if (!k.valid.ok) out.push("gives usable answers for only " + p(k.valid.value, limits.valid) + " of alerts (needs " + pct(limits.valid, 0) + ")");
    return andList(out);
  }
  // The headline of any set of rows measured on the same alerts: the models of a session, or the setups of a group.
  // {kind, eyebrow, head, sub, score, label, warn, warn_ok, rows (best first), tiles: [[label, value, note]]}
  function balanceView(rows, opts) {
    opts = opts || {};
    var noun = opts.noun || "model", limits = opts.limits, n = rows.length, one = n === 1;
    var by = function (k) { return function (a, b) { return (b[k] == null ? -1 : b[k]) - (a[k] == null ? -1 : a[k]); }; };
    var show = function (v) { return v == null ? "not measured" : v.toFixed(1); };
    var small = opts.n_flows != null && opts.n_flows < SMALL_N ? " Only " + int(opts.n_flows) + " alerts were tested, so this can change with more." : "";
    var key = rows.some(function (r) { return r.balanced != null; }) ? "balanced" : "efficiency";
    rows = rows.slice().sort(by(key));
    var top = rows[0], level = rows.filter(function (r) { return top && r[key] != null && show(r[key]) === show(top[key]); });
    var fast = minBy(rows, function (r) { return r.latency; }), eff = maxBy(rows, function (r) { return r.efficiency; }), cor = maxBy(rows, function (r) { return r.f1; });
    var bestIs = function (b, v) { return one || !b ? "" : b === top ? "the best of the " + n + " " + noun + "s" : "best is " + b.name + ", " + v; };
    var speed = fast ? [one ? "Time per alert" : "Fastest " + noun, ftime(fast.latency), one ? "" : fast.name + ", per alert"] : null;
    if (opts.not_ranked) return { kind: "not_ranked", eyebrow: "Not ranked", score: null, label: "Balanced score", rows: rows, tiles: speed ? [speed] : [], warn: "",
      head: "No Balanced score, because the attack names were wrong.",
      sub: "The models chose from an older list of attack names, so their answers cannot be scored fairly. The speed, memory and cost readings are still measured." };
    if (!top || top[key] == null) return { kind: "none", eyebrow: "Main result", score: null, label: "Balanced score", rows: rows, tiles: speed ? [speed] : [], warn: "",
      head: fast ? (one ? top.name + " takes " + ftime(fast.latency) + " per alert." : fast.name + " is the fastest of the " + n + " " + noun + "s.") : "No score was measured.",
      sub: "An efficiency score was not measured in this session, so there is no Balanced score." };
    if (key === "efficiency") return { kind: "efficiency", eyebrow: "Efficiency only", score: top.efficiency, label: "Efficiency score", rows: rows, tiles: speed ? [speed] : [], warn: "",
      head: one ? top.name + " scores " + show(top.efficiency) + " of 100 on efficiency." : level.length > 1 ? andList(level.map(function (r) { return r.name; })) + " tie on efficiency." : top.name + " is the most efficient " + noun + ".",
      sub: "Correct answers could not be checked, because this capture has no labels. The Balanced score needs labels." + small };
    var g = top.gate, clause = !g || level.length > 1 ? "" : g.pass ? ", and it passes the safety check" : ", but it fails the safety check";
    var head = top.balanced <= 0 ? (one ? top.name + " has a Balanced score of 0" : "No " + noun + " has a Balanced score above 0") + ", because no answer was correct"
      : one ? top.name + " has a Balanced score of " + show(top.balanced) + " of 100" + clause
      : level.length > 1 ? andList(level.map(function (r) { return r.name; })) + " tie for the best balance" : top.name + " has the best balance" + clause;
    var topE = eff === top || top.efficiency === eff.efficiency, topC = cor === top || top.f1 === cor.f1;
    var slow = maxBy(rows, function (r) { return r.latency; }) === top && fast !== top;
    var sub = one || top.balanced <= 0 || level.length > 1 ? "It combines efficiency and correct answers in one score."
      : topE && topC ? "It is first on both efficiency and correctness."
      : topC ? "It has the best correctness across the attack types, and that outweighs " + (slow ? "being the slowest " + noun + "." : "its lower efficiency.")
      : topE ? "It is the most efficient, and that outweighs its lower correctness."
      : "It is not first on efficiency or correctness, but it does well enough on both.";
    var gated = rows.filter(function (r) { return r.gate; }), pass = gated.filter(function (r) { return r.gate.pass; }), warn = "";
    if (gated.length && !(g && g.pass)) {
      warn = (one ? "" : pass.length ? andList(pass.map(function (r) { return r.name; })) + (pass.length === 1 ? " passes" : " pass") + " the safety check. " : "No " + noun + " passes the safety check yet. ") +
        (g ? top.name + " " + safetyText(g, limits) + "." : "");
    }
    return { kind: "balanced", eyebrow: "Best balance of efficiency and correct answers", head: head + ".", sub: sub + small, score: top.balanced, label: "Balanced score",
      warn: warn.trim(), rows: rows, tiles: [
        ["Efficiency", show(top.efficiency), bestIs(eff, show(eff.efficiency))],
        ["Correctness (macro-F1)", show(100 * top.f1), bestIs(cor, show(100 * cor.f1))],
        ["Accuracy", top.accuracy == null ? "—" : pct(top.accuracy, 0), "shown beside it, not in the score"]].concat(speed ? [speed] : []) };
  }
  function balance(res) {
    var g = sessionGate(res);
    return balanceView(balanceRows(res), { limits: g && g.limits, not_ranked: wrongClasses(res), n_flows: ((res || {}).session || {}).n_flows });
  }

  // A Size & agents group's gate, said about one of its runs (me: the cell key of this run).
  // cells: {key, label, missed, n_attacks, fe, n_benign, valid_rate, n_flows, saw}.
  function groupGateLine(cells, limits, me) {
    var g = triageGate(cells, limits);
    if (!g || g.rows.length < 2) return null;
    var lab = function (r) { return r.label || nick(r.key); }, mine = g.rows.filter(function (r) { return r.key === me; })[0];
    var line;
    if (g.best) {
      line = g.best === mine ? (g.pass.length > 1 ? "This setup is the best for triage in its group. It meets every limit and has the best SAW efficiency of the " + g.pass.length + " setups that do."
          : "This setup is the best for triage in its group, the only one of the " + g.rows.length + " setups that meets every limit.")
        : lab(g.best) + " is the best setup for triage in this group." + (mine ? (mine.pass ? " This one also passes, with a lower SAW efficiency." : " This one is " + gateAwayText(mine.away) + ".") : "");
    } else {
      var c = g.closest;
      line = "No setup meets the triage gate. " + (c === mine
        ? "This one is the closest, " + gateAwayText(c.away) + "." + (g.also ? " " + lab(g.also) + " is also " + gateAwayText(g.also.away) + ", and this one has the better SAW efficiency" +
            (c.saw != null && g.also.saw != null ? " (" + Math.round(c.saw) + " against " + Math.round(g.also.saw) + ")." : ".") : "")
        : "The closest is " + lab(c) + ", " + gateAwayText(c.away) + "." + (!mine ? "" : mine.away === c.away ? " This one is also " + gateAwayText(mine.away) + ", with a lower SAW efficiency." : " This one is " + gateAwayText(mine.away) + "."));
    }
    return { line: line, g: g, me: mine || null };
  }

  // ---- Written text against the measured values ----
  // "Fastest", "cheapest" and "X% faster than Y" in a saved explanation, checked against this session's
  // numbers. The same rule as agentmeter/session/explain.py claim_problem, which checks new explanations
  // while they are written (tests/test_claims.py runs both on one list of sentences).
  var SUPER_RX = /\b(fastest|quickest|slowest|cheapest|most expensive|least expensive)\b(?!\s+(?:step|agent|part|stage|phase|flow|alert|answer|request|setup|run|\d))/gi;
  var THAN_RX = /(?:(\d+(?:\.\d+)?)\s?(?:%|percent)\s+)?\b(faster|quicker|slower|cheaper|less expensive|more expensive|(?:fewer|more)\s+(?:\w+\s+)?tokens|(?:less|more)\s+(?:(?:working|total|peak|GPU)\s+)*(?:memory|VRAM)|(?:less|more)\s+energy)\b/gi;
  var CLAIM_LOW = { fastest: "latency", quickest: "latency", cheapest: "cost", "least expensive": "cost" }, CLAIM_HIGH = { slowest: "latency", "most expensive": "cost" };
  function claimRows(res) {
    var by = function (block) { var o = {}; (((res[block] || {}).per_model) || []).forEach(function (r) { o[bare(r.model)] = r; }); return o; };
    var ce = by("cost_energy"), mem = by("memory"), rows = {};
    (res.per_model || []).forEach(function (m) {
      var e = ((m.efficiency || {}).end_to_end) || {}, c = ce[bare(m.model)] || {}, g = mem[bare(m.model)] || {};
      rows[nick(m.model)] = { latency: [num(e.mean_latency_s)], p95: [num(e.p95_latency_s)], cost: [num(c.cost_per_1k_flows_usd)], tokens: [num(e.mean_tokens_per_flow)],
        memory: [num(g.working_mean_mb), num(g.total_peak_mb)], energy: [num(c.wh_per_1k_flows)] };
    });
    return rows;
  }
  function capFirst(s) { return s.charAt(0).toUpperCase() + s.slice(1); }
  function sentencesOf(text) { return String(text || "").replace(/([.!?])\s+/g, "$1\u0001").split("\u0001").filter(Boolean); }
  /** Why the text's speed, cost or percentage claims do not match this session's measurements, or null. */
  function claimProblem(res, text) {
    var rows = claimRows(res || {}), list = sentencesOf(text);
    if (Object.keys(rows).length < 2) return null;
    var steps = { Perceive: 1, Reason: 1, Decide: 1, Act: 1 };
    (((res.agents || {}).agent_order) || []).forEach(function (a) { steps[capFirst(String(a))] = 1; });
    for (var i = 0; i < list.length; i++) { var why = sentenceClaims(list[i], rows, Object.keys(steps)); if (why) return why; }
    return null;
  }
  function sentenceClaims(t, rows, steps) {
    if (/\b(p99|median|tail)\b/i.test(t)) return null;                   // another statistic: not in these values
    var p95 = /\bp95\b/i.test(t), hits = [], isM = function (n) { return Object.prototype.hasOwnProperty.call(rows, n); };
    Object.keys(rows).concat(steps).forEach(function (n) {
      for (var at = t.indexOf(n); at >= 0; at = t.indexOf(n, at + 1)) {
        if (!/[\w-]/.test(t.charAt(at - 1)) && !/[\w-]/.test(t.charAt(at + n.length))) hits.push({ a: at, b: at + n.length, n: n });
      }
    });
    hits.sort(function (x, y) { return x.a - y.a; });
    var listed = function (i, d) {                                       // the models joined to hit i by commas and "and"
      var out = [hits[i].n];
      while (hits[i + d] && isM(hits[i + d].n)) {
        var l = d < 0 ? hits[i + d] : hits[i], r = d < 0 ? hits[i] : hits[i + d];
        if (!/^\s*(?:,|and|,\s*and|&)\s*$/.test(t.slice(l.b, r.a))) break;
        i += d; out.push(hits[i].n);
      }
      return d < 0 ? out.reverse() : out;
    };
    var subjects = function (at, end) {
      var m = /^(?:\s+(?:models?|ones?|option|choice))?(?:\s+(?:here|overall|of all))?\s+(?:is|are|was|were)\s+/.exec(t.slice(end)), i;
      if (m) for (i = 0; i < hits.length; i++) if (hits[i].a === end + m[0].length && isM(hits[i].n)) return listed(i, 1);
      var last = -1;
      hits.forEach(function (h, k) { if (h.a < at) last = k; });
      if (last >= 0) {
        if (!isM(hits[last].n)) return [];                               // the claim is about a step
        return /^,?\s*(?:are|were|both)\b/.test(t.slice(hits[last].b)) ? listed(last, -1) : [hits[last].n];
      }
      return hits.length && isM(hits[0].n) ? listed(0, 1) : [];
    };
    var all = function (rx) { var out = [], m; rx.lastIndex = 0; while ((m = rx.exec(t))) out.push(m); return out; };
    var sups = all(SUPER_RX).filter(function (m) { return !/\b(not|never|no longer|second|third|next|among|one of)\b[^.,]{0,14}$/i.test(t.slice(0, m.index)); });
    var subs = sups.map(function (m) { return subjects(m.index, m.index + m[0].length); });
    if (sups.length > 1 && /respectively/i.test(t) && subs[0].length === sups.length) subs = subs[0].map(function (n) { return [n]; });
    for (var i = 0; i < sups.length; i++) {
      var w = sups[i][1].toLowerCase(), high = !!CLAIM_HIGH[w], kind = CLAIM_LOW[w] || CLAIM_HIGH[w], names = subs[i];
      var f = kind === "latency" ? 100 : 10000, val = function (n) { var v = rows[n][p95 && kind === "latency" ? "p95" : kind][0]; return v == null ? null : Math.round(v * f); };
      var vals = Object.keys(rows).map(val);
      if (!names.length || vals.some(function (v) { return v == null; })) continue;
      vals.sort(function (a, b) { return high ? b - a : a - b; });
      var edge = vals[names.length - 1];
      for (var k = 0; k < names.length; k++) {
        var v = val(names[k]);
        if (high ? v < edge : v > edge) return "calls " + names[k] + " the " + w + ", but the measured values say otherwise";
      }
    }
    var cmp = all(THAN_RX);
    for (i = 0; i < cmp.length; i++) {
      var c = cmp[i], cw = c[2].toLowerCase(), end = c.index + c[0].length, x = null, y = null;
      var ck = /^(faster|quicker|slower)$/.test(cw) ? "latency" : /token/.test(cw) ? "tokens" : /energy/.test(cw) ? "energy" : /memory|vram/.test(cw) ? "memory" : "cost";
      var low = /^(faster|quicker|cheaper|less|fewer)/.test(cw);
      hits.forEach(function (h) { if (h.a < c.index) x = h.n; });
      if (!x || !isM(x)) continue;
      hits.forEach(function (h) { if (!y && isM(h.n) && h.a >= end && /^(?:[\s\S]*?\s)?than\s+(?:the\s+)?$/.test(t.slice(end, h.a))) y = h.n; });
      if (y === x || (!y && c[1] == null)) continue;
      var key = p95 && ck === "latency" ? "p95" : ck, pairs = [];
      (y ? [y] : Object.keys(rows)).forEach(function (o) {
        if (o !== x) rows[x][key].forEach(function (a, j) { var b = rows[o][key][j]; if (a && b) pairs.push([a, b]); });
      });
      var holds = pairs.some(function (p) {
        if (low ? p[0] >= p[1] : p[0] <= p[1]) return false;
        return c[1] == null || p.some(function (base) { return Math.abs(100 * Math.abs(p[0] - p[1]) / base - c[1]) <= 0.6; });
      });
      if (pairs.length && !holds) return "says " + x + " is " + c[0].trim() + (y ? " than " + y : "") + ", but the measured values say otherwise";
    }
    return null;
  }
  // the standard sentence that takes the place of a wrong one
  function speedLine(res) {
    var rows = claimRows(res || {}), n = Object.keys(rows).filter(function (k) { return rows[k].latency[0] != null; })
      .sort(function (a, b) { return rows[a].latency[0] - rows[b].latency[0]; });
    if (n.length < 2) return "";
    var a = n[0], z = n[n.length - 1], ta = time(rows[a].latency[0]), tz = time(rows[z].latency[0]);
    return ta === tz ? "Every model takes about " + ta + " per flow." : a + " is the fastest model at " + ta + " per flow, and " + z + " is the slowest at " + tz + ".";
  }
  /** A saved explanation with its wrong claims taken out. A tab's headline that is wrong is removed, so the
   *  page keeps its standard one. In the summary a wrong sentence gives way to the measured speeds. */
  function checkExplanation(res, expl) {
    var out = Object.assign({}, expl, { sections: {} }), src = (expl || {}).sections || {}, fixed = 0;
    Object.keys(src).forEach(function (k) {
      if (k !== "summary") { if (claimProblem(res, src[k])) fixed++; else out.sections[k] = src[k]; return; }
      var said = false, keep = [];
      sentencesOf(src[k]).forEach(function (s) {
        if (!claimProblem(res, s)) { keep.push(s); return; }
        fixed++;
        if (!said) { said = true; var l = speedLine(res); if (l) keep.push(l); }
      });
      if (keep.length) keep[0] = capFirst(keep[0].replace(/^(However|Also|Additionally|In addition|Moreover|In contrast|But),?\s+/, ""));
      out.sections[k] = keep.join(" ");
    });
    out.fixed = fixed;
    return out;
  }

  // ---- Sessions that cannot be ranked ----
  // An own capture (lab-6) scored with another list of attack names: no answer could match its labels.
  // The same rule as agentmeter/server/sessions.py wrong_classes.
  var LAB6 = ["Benign", "Brute Force", "HTTP Flood", "Port Scan", "Slow DoS", "Web Attack"];
  function wrongClasses(s) {
    var id = (s || {}).identity || (s || {}).session_identity || {}, scheme = (s || {}).class_scheme || ((s || {}).session || {}).class_scheme;
    var c = (id.settings || {}).classes;
    return scheme === "lab-6" && Array.isArray(c) && c.slice().sort().join("|") !== LAB6.join("|");
  }

  // ---- The IDS gate over the whole capture ----
  // An own capture is gated before it is prepared, so the benchmarked set holds alerts only and res.ids
  // counts none saved. The capture's own totals are kept with the data set.
  function gateTotals(res) {
    var g = ((res || {}).lab_dataset || {}).gate || {}, total = num(g.total_flows), flagged = num(g.flagged), sent = num(((res || {}).session || {}).n_flows);
    if (!total || flagged == null || flagged > total) return null;
    var kept = 1 - flagged / total;
    return { total: total, flagged: flagged, sent: sent, rf: num(g.flagged_rf), suricata: num(g.flagged_suricata), both: num(g.flagged_both), cleared_share: kept,
      cleared_text: kept < 1 && kept > 0.99 ? "over 99%" : pct(kept, 0), line: int(total) + " flows checked, " + int(flagged) + " flagged" + (sent != null ? ", " + int(sent) + " sent to the LLMs" : "") };
  }

  var api = { claimProblem: claimProblem, checkExplanation: checkExplanation, speedLine: speedLine, wrongClasses: wrongClasses, gateTotals: gateTotals, SMALL_N: SMALL_N, setupGroups: setupGroups, triageGate: triageGate, sessionGate: sessionGate, gateVerdict: gateVerdict, balancedScore: balancedScore, balanceRows: balanceRows, balanceView: balanceView, balance: balance, safetyText: safetyText, gateDetail: gateDetail, groupGateLine: groupGateLine,rankSetups: rankSetups, projectSetups: projectSetups, CRIT: CRIT, socProjection: socProjection, trafficAnalysis: trafficAnalysis, measuredModels: measuredModels, plannerSets: plannerSets, projectCost: projectCost, bare: bare, short: short, criteriaProfile: criteriaProfile, keyFindings: keyFindings,
              weightStability: weightStability, stabilitySentence: stabilitySentence, classMetrics: classMetrics,
              latencyHistogram: latencyHistogram, effectSizes: effectSizes, handoffGraph: handoffGraph, classAgentTime: classAgentTime,
              workloadProjection: workloadProjection, costPerValid: costPerValid, queueSim: queueSim, energyEfficiency: energyEfficiency, priceCompare: priceCompare, idleCost: idleCost, recommend: recommend, removeAgent: removeAgent, budgetTuning: budgetTuning, scorecard: scorecard, whatChanged: whatChanged, efficiencyFrontier: efficiencyFrontier, deploymentFit: deploymentFit,
              latencyTrend: latencyTrend, gpuTimeline: gpuTimeline, runningAt: runningAt, repeatability: repeatability,
              trends: trends, trendSeries: trendSeries, setupKey: setupKey, compareSetups: compareSetups, excludedFrom: excludedFrom, repeatSummary: repeatSummary, STABLE_WITHIN: STABLE_WITHIN, STABLE_BY: STABLE_BY, envChanges: envChanges, changeText: changeText, runStats: runStats, welch: welch, compareRuns: compareRuns, tTwoSided: tTwoSided, runEstimate: runEstimate, flowGuidance: flowGuidance, sizeAgents: sizeAgents, measuredCells: measuredCells, isStandard: isStandard, variantOf: variantOf, sampleSize: sampleSize, tabSummaries: tabSummaries, verdictVsScore: verdictVsScore, nick: nick, plainText: plainText, sectionAnswers: sectionAnswers };
  if (typeof module !== "undefined" && module.exports) module.exports = api;
  global.INSIGHTS = api;
})(typeof window !== "undefined" ? window : globalThis);
