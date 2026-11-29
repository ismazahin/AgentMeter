"""The IDS -> LLM pipeline's results: the IDS as detector, the LLM as triage of its alerts.

Per session (labelled input):
  ids          what the IDS caught and missed: recall, precision, false-positive rate, flagged
               share, recall per attack class, scoring time
Per model (the LLM agents triage the flagged flows only):
  alerts       how the model triaged the IDS's alerts: false alarms (benign flows the IDS flagged)
               it dismissed, true attacks it dismissed
  end_to_end   what the SOC gets: attacks missed by the IDS + attacks the model dismissed, the
               analyst queue, and the time / cost / energy per 1,000 INCOMING flows
  tau_curve    the same for every threshold at or above the session's (a higher threshold only
               removes alerts, whose triage is already known; a lower one would need new runs)
"""
from __future__ import annotations

from typing import Any, Optional

import numpy as np
import pandas as pd

from ..pipeline.triage import DISMISS, ESCALATE, INVESTIGATE, priority_of

BENIGN = "Benign"


def _ids_metrics(df: pd.DataFrame, tau: float) -> dict[str, Any]:
    flag = (df["score"] >= tau).to_numpy()
    att = (df["label"] != BENIGN).to_numpy()
    tp, fp = int((flag & att).sum()), int((flag & ~att).sum())
    fn, tn = int((~flag & att).sum()), int((~flag & ~att).sum())
    per = {str(c): {"n": int((df["label"] == c).sum()), "recall": float(flag[(df["label"] == c).to_numpy()].mean())}
           for c in sorted(df.loc[att, "label"].unique())}
    return {"attacks": int(att.sum()), "benign": int((~att).sum()), "tp": tp, "fp": fp, "fn": fn, "tn": tn,
            "recall": tp / (tp + fn) if tp + fn else None,
            "precision": tp / (tp + fp) if tp + fp else None,
            "false_positive_rate": fp / (fp + tn) if fp + tn else None,
            "flagged_share": float(flag.mean()) if len(flag) else None,
            "recall_by_class": per}


def _per_1k(n_in: int, n_alerts: int, ids_s_per_flow: Optional[float], llm_s_per_alert: Optional[float],
            usd_per_hour: Optional[float], wh_per_alert: Optional[float]) -> dict[str, Any]:
    share = n_alerts / n_in if n_in else 0.0
    t = None if llm_s_per_alert is None else 1000.0 * ((ids_s_per_flow or 0.0) + share * llm_s_per_alert)
    return {"time_s": t,
            "cost_usd": None if (t is None or usd_per_hour is None) else t / 3600.0 * usd_per_hour,
            "energy_wh": None if wh_per_alert is None else 1000.0 * share * wh_per_alert}


def ids_block(info: dict[str, Any], ids_df: pd.DataFrame, sr: list[dict], label_of: dict[str, str],
              table: dict[str, str], *, cost: Optional[dict] = None, pool: Optional[pd.DataFrame] = None) -> dict[str, Any]:
    """The IDS and the LLM, end to end. `ids_df` holds the session's prepared flows with their
    scores; `pool` (ids_scores.csv of the traffic analysis: every flow of the upload's pool) is
    the IDS's own population when the prepared set holds alerts only. Detection numbers then come
    from the pool, triage numbers from the alerts the LLM really triaged (the flows in `sr`), and
    rates over incoming flows combine the two (the triaged alerts are a sample of the alerts)."""
    tau = float(info["threshold"])
    labelled = bool(info.get("labelled"))
    triaged = {str(r["scenario_id"]) for r in sr}
    base = ids_df
    if pool is not None and len(pool) > len(ids_df) and {"flow_id", "score"} <= set(pool.columns):
        base = pool.assign(flow_id=pool["flow_id"].astype(str))
        if labelled and "label" not in base.columns:
            base = ids_df
    sampled = base is not ids_df
    n_in = int(len(base))
    alerts = ids_df[ids_df["flagged"].astype(bool) & ids_df["flow_id"].astype(str).isin(triaged)]
    base_score = base["score"].astype(float)
    price = ((cost or {}).get("price") or {}).get("usd_per_hour")
    cost_of = {r["model"]: r for r in ((cost or {}).get("per_model") or [])}
    model_of = {dbm: m for m, dbm in label_of.items()}
    pred: dict[str, dict[str, str]] = {}
    for r in sr:
        if r["model"] in model_of:
            pred.setdefault(model_of[r["model"]], {})[str(r["scenario_id"])] = r.get("predicted_label")
    truth = dict(zip(ids_df["flow_id"].astype(str), ids_df["label"])) if labelled else {}
    score = dict(zip(ids_df["flow_id"].astype(str), ids_df["score"]))
    base_att = (base["label"] != BENIGN).to_numpy() if labelled else None

    def model_view(m: str, t: float) -> dict[str, Any]:
        ids_ = [f for f in alerts["flow_id"].astype(str) if score[f] >= t]        # the triaged alerts
        n_flag = int((base_score >= t).sum())                                       # every alert at t
        share = n_flag / n_in if n_in else 0.0
        p = pred.get(m, {})
        prio = {f: priority_of(p.get(f), table) for f in ids_}
        queue = {k: sum(1 for v in prio.values() if v == k) for k in (ESCALATE, INVESTIGATE, DISMISS)}
        c = cost_of.get(m) or {}
        out: dict[str, Any] = {"alerts": len(ids_), "queue": queue,
                               "per_1k_incoming": _per_1k(n_in, n_flag, info.get("scoring_s_per_flow"),
                                                          c.get("mean_latency_s"), price, c.get("wh_per_flow"))}
        if labelled:
            att_all = int(base_att.sum())
            ids_missed = int((base_att & (base_score < t).to_numpy()).sum())
            fa = [f for f in ids_ if truth[f] == BENIGN]               # the IDS's false alarms
            ta = [f for f in ids_ if truth[f] != BENIGN]               # true attacks it flagged
            fa_dis = sum(1 for f in fa if prio[f] == DISMISS)
            ta_dis = sum(1 for f in ta if prio[f] == DISMISS)
            queue_n = queue[ESCALATE] + queue[INVESTIGATE]
            if sampled:
                # the triaged alerts are a sample: the IDS's misses over the pool, then the model's
                # dismissals over the flagged attacks it saw (rates, no counts across the two)
                ids_rate = ids_missed / att_all if att_all else None
                llm_rate = ta_dis / len(ta) if ta else None
                missed, missed_rate = None, (None if ids_rate is None or llm_rate is None
                                             else ids_rate + (1.0 - ids_rate) * llm_rate)
                queue_share = queue_n / len(ids_) * share if ids_ else None
            else:
                missed = ids_missed + ta_dis
                missed_rate = missed / att_all if att_all else None
                queue_share = queue_n / n_in if n_in else None
            out.update({
                "false_alarms": len(fa), "false_alarms_dismissed": fa_dis,
                "false_alarms_dismissed_rate": fa_dis / len(fa) if fa else None,
                "attacks_flagged": len(ta), "attacks_dismissed_by_llm": ta_dis,
                "attacks_dismissed_by_llm_rate": ta_dis / len(ta) if ta else None,
                "missed_by_ids": ids_missed, "missed_total": missed, "missed_total_rate": missed_rate,
                "analyst_queue": queue_n, "analyst_queue_share_of_incoming": queue_share,
            })
        return out

    grid = sorted({round(tau, 4)} | {round(float(x), 2) for x in np.arange(0.05, 1.0, 0.05) if x > tau})
    per = []
    for m in label_of:
        v = model_view(m, tau)
        v["model"] = m
        v["tau_curve"] = [{"threshold": t, **{k: x for k, x in model_view(m, t).items() if k in
                                              ("alerts", "missed_total_rate", "per_1k_incoming", "analyst_queue")}}
                          for t in grid]
        per.append(v)
    ids_curve = [{"threshold": t, **({k: x for k, x in _ids_metrics(base, t).items()
                                      if k in ("recall", "false_positive_rate", "flagged_share")}
                                     if labelled else {"flagged_share": float((base_score >= t).mean())})}
                 for t in grid]
    n_alerts = int((base_score >= tau).sum())
    return {
        "model": info.get("model"), "threshold": tau, "threshold_source": info.get("threshold_source"),
        "labelled": labelled, "n_flows_in": n_in, "n_alerts": n_alerts,
        # the alerts the LLM agents really triaged in this session (a sample of n_alerts when the
        # prepared set holds alerts only), and how many alerts were prepared
        "n_triaged": int(len(alerts)), "n_prepared": int(len(ids_df)), "sampled": sampled,
        "population": "the upload's pool (every flow scored at data preparation)" if sampled else "the prepared flows",
        "llm_calls_saved_share": 1.0 - n_alerts / n_in if n_in else None,
        "scoring_s_per_flow": info.get("scoring_s_per_flow"),
        "training_overlap": info.get("training_overlap"),
        "features_missing": info.get("features_missing") or [],
        "ids": _ids_metrics(base, tau) if labelled else {"flagged_share": n_alerts / n_in if n_in else None},
        "ids_curve": ids_curve,
        "per_model": per,
        "notes": {
            "roles": "The IDS (a Random Forest on the flow features) DETECTS; only the flows it flags reach the "
                     "LLM agents, which TRIAGE them. Cleared flows are dismissed without an LLM call.",
            "per_1k": "Per 1,000 incoming flows = the IDS's scoring time for every flow + the LLM pipeline's measured "
                      "mean time per alert x the share of flows flagged. Cost uses the GPU's hourly price for both "
                      "(the IDS runs on the same server's CPU); energy counts the GPU during the LLM work only.",
            "missed": "Missed attacks (end to end) = attacks the IDS cleared + flagged attacks the model dismissed, "
                      "over all incoming attacks.",
            "false_alarms": "False alarms = benign flows the IDS flagged; dismissing them is the triage work that "
                            "relieves the analyst.",
            "tau_curve": "Thresholds at or above the session's only: a higher threshold removes alerts whose triage "
                         "is already measured; a lower one would send new flows to the LLM (a new run).",
            "overlap": "Training overlap = selected flows whose features equal a flow the IDS was trained on; it "
                       "should be 0 (use the hold-out CSV written by scripts/train_ids.py).",
        },
    }
