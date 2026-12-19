"""Labelling and joins for a labelled capture (Phase 4): turn a capture's flows into a
labelled, gated candidate set using the capture's own ground truth.

Everything here works on the extracted flow table (ingest/flows.py columns) plus
the JSON artifacts uploaded with the capture, so it is pure pandas + stdlib and
is tested without scapy, CICFlowMeter or Docker (tests/test_lab_ingest.py).

The artifacts of a capture (made by hand, docs/LAB_MANUAL.md; manifest from scripts/make_manifest.py):

    capture.pcap        every packet seen on the victim (flows extracted upstream)
    nginx_access.json   (earlier laptop-lab captures only) one JSON object per line: remote_addr, remote_port,
                        server_port, msec, request_method, request_uri, status,
                        body_bytes_sent, request_time, http_user_agent, ...
    eve.json            Suricata events, one JSON object per line (alerts used)
    manifest.json       the GROUND TRUTH: hosts, windows (class, src, dst, real
                        start/end in UTC), capture facts. Labels come from here,
                        never from a detector.

Steps, in order (design 4.2 to 4.4):

    label_flows   a flow takes a window's class when its endpoints match the
                  window's hosts (either direction) and its time overlaps the
                  window. Benign-host flows are Benign. A flow that matches
                  nothing, or two windows of different classes, is EXCLUDED and
                  counted (never benchmarked: it has no trustworthy label).
    join_nginx    web flows get their Nginx request details (method, path,
                  query length, status, bytes, timing, request count).
    join_suricata flows get their Suricata alerts (signature, category, severity).
    hybrid_gate   a flow is a candidate when the Random Forest flags it OR it has
                  a Suricata alert; the detector (rf / suricata / both) is recorded.

The labels are held out (labels.csv), exactly as for a labelled CSV. Nothing in
the model-visible table or the agents' prompt comes from the manifest.
"""
from __future__ import annotations

import json
import re
from dataclasses import dataclass, field
from datetime import datetime
from pathlib import Path
from typing import Any, Optional

import numpy as np
import pandas as pd


def read_jsonl(path: str | Path) -> list[dict]:
    """One JSON object per line (nginx_access.json, eve.json). Blank and broken lines
    are skipped, so a partially written artifact still reads."""
    p = Path(path)
    if not p.is_file():
        return []
    out: list[dict] = []
    with p.open(encoding="utf-8", errors="replace") as fh:
        for line in fh:
            line = line.strip()
            if not line:
                continue
            try:
                obj = json.loads(line)
            except json.JSONDecodeError:
                continue
            if isinstance(obj, dict):
                out.append(obj)
    return out

# The six lab classes (design D7 / section 5). Also the class scheme name used in input.json.
LAB_CLASSES = ["Benign", "Port Scan", "Brute Force", "HTTP Flood", "Slow DoS", "Web Attack"]

# MITRE ATT&CK technique per attack class (shown with the class on reports; the same map as
# scripts/make_manifest.py, which stays standalone, and web/js/core.js ATTACK_TECHNIQUE).
ATTACK_TECHNIQUE: dict[str, tuple[str, str]] = {
    "Port Scan": ("T1046", "Network Service Discovery"),
    "Brute Force": ("T1110.001", "Password Guessing"),
    "HTTP Flood": ("T1499.002", "Service Exhaustion Flood"),
    "Slow DoS": ("T1499.002", "Service Exhaustion Flood"),
    "Web Attack": ("T1190", "Exploit Public-Facing Application"),
}


def class_with_technique(label: str) -> str:
    """'Brute Force · T1110.001' for an attack class, the class alone otherwise."""
    t = ATTACK_TECHNIQUE.get(label)
    return f"{label} · {t[0]}" if t else str(label)
LAB_CLASS_SCHEME = {"name": "lab-6", "classes": LAB_CLASSES}
BENIGN = "Benign"

# A window's traffic may start a touch before its stamped start (SYN) and trail its end
# (FIN, RST, retries); the runner counts with the same lead and grace.
WINDOW_LEAD_S = 1.0
WINDOW_GRACE_S = 5.0
FLOW_TS_FORMAT = "%Y-%m-%d %H:%M:%S"     # cicflowmeter's per-flow start stamp (local time)

# Exclusion reasons, reported in the preparation report.
EXCL_NO_TIME = "no_timestamp"            # the flow has no parseable start time
EXCL_UNMATCHED = "no_window"             # matched no window and no lab host
EXCL_AMBIGUOUS = "two_classes"           # overlapped two windows of different classes
EXCL_STRAY_ATTACKER = "stray_attacker"   # from/to the attacker host outside every window

HTTP_DETAILS_COLUMNS = ["flow_id", "request_count", "method", "path", "query_len",
                        "status", "bytes", "request_time"]
SURICATA_COLUMNS = ["flow_id", "alert_count", "signature_id", "category", "severity", "signature"]
GATE_COLUMNS = ["flow_id", "detector", "rf_score"]

# Lab-only files that travel with the prepared set beside features.csv / labels.csv / manifest.json.
# The flow-level joins the agents' prompt reads (Phase 6), and a held-out copy of the ground truth.
HTTP_DETAILS_CSV = "http_details.csv"
SURICATA_CSV = "suricata_alerts.csv"
LAB_MANIFEST = "lab_manifest.json"
LAB_EXTRA_FILES = (HTTP_DETAILS_CSV, SURICATA_CSV, LAB_MANIFEST)


class LabManifestError(ValueError):
    """manifest.json is not a usable lab ground-truth manifest."""


# --------------------------------------------------------------------------- time
def iso_epoch(text: str) -> Optional[float]:
    """UTC ISO-8601 (the manifest's `...Z`) -> epoch seconds. None when unparseable."""
    if not text:
        return None
    try:
        return datetime.fromisoformat(str(text).replace("Z", "+00:00")).timestamp()
    except (TypeError, ValueError):
        return None


def flow_epoch(ts: str) -> Optional[float]:
    """A flow's start stamp -> epoch seconds. CICFlowMeter writes it as
    datetime.fromtimestamp(t).strftime('%Y-%m-%d %H:%M:%S') in LOCAL time; parsing it
    back as a naive local time round-trips to the same epoch second, so the lab's UTC
    window epochs and these flow epochs share one absolute timeline."""
    if ts is None:
        return None
    s = str(ts).strip()
    if not s or s.lower() in ("nan", "nat", "none"):
        return None
    try:
        return datetime.strptime(s[:19], FLOW_TS_FORMAT).timestamp()
    except (TypeError, ValueError):
        return None


def flow_bounds(flows: pd.DataFrame) -> tuple[np.ndarray, np.ndarray]:
    """(start_epoch, end_epoch) per flow. end = start + Flow Duration (microseconds).
    NaN where the start stamp is missing or unparseable."""
    starts = np.array([flow_epoch(t) if t is not None else None
                       for t in flows.get("timestamp", pd.Series([None] * len(flows)))],
                      dtype="float64")
    dur_us = pd.to_numeric(flows.get("Flow Duration", 0), errors="coerce").to_numpy(dtype="float64")
    dur_us = np.where(np.isfinite(dur_us) & (dur_us > 0), dur_us, 0.0)
    ends = starts + dur_us / 1e6
    return starts, ends


# --------------------------------------------------------------------------- windows
@dataclass
class Window:
    scenario: str
    label: str
    src: str
    dst: frozenset[str]
    start: float
    end: float
    benign: bool = False

    def touches(self, a: str, b: str) -> bool:
        """The window's two hosts are this flow's endpoints (either direction)."""
        if a == self.src and b in self.dst:
            return True
        return b == self.src and a in self.dst

    def overlaps(self, start: float, end: float) -> bool:
        return start <= self.end + WINDOW_GRACE_S and end >= self.start - WINDOW_LEAD_S


def windows_from_manifest(manifest: dict) -> tuple[list[Window], str]:
    """The manifest's windows as Window objects, plus the attacker host IP. Raises
    LabManifestError when the manifest cannot be trusted as ground truth."""
    if not isinstance(manifest, dict):
        raise LabManifestError("manifest.json is not a JSON object")
    hosts = manifest.get("hosts") or {}
    attacker = str(hosts.get("attacker") or "")
    raw = manifest.get("windows")
    if not isinstance(raw, list) or not raw:
        raise LabManifestError("manifest.json has no windows")
    out: list[Window] = []
    for w in raw:
        if not isinstance(w, dict):
            continue
        label = w.get("class")
        src = str(w.get("src") or "")
        dst = w.get("dst") or []
        start, end = iso_epoch(w.get("start")), iso_epoch(w.get("end"))
        if label not in LAB_CLASSES or not src or not dst or start is None or end is None:
            continue
        out.append(Window(scenario=str(w.get("scenario") or label), label=label, src=src,
                          dst=frozenset(str(d) for d in dst), start=start, end=end,
                          benign=(label == BENIGN)))
    if not out:
        raise LabManifestError("manifest.json has no usable windows (class, src, dst, start, end)")
    return out, attacker


# --------------------------------------------------------------------------- labelling
@dataclass
class LabelResult:
    labels: pd.DataFrame                       # flow_id, label (only the kept, labelled flows)
    kept: pd.Index                             # positions in `flows` that were labelled
    excluded: dict[str, int] = field(default_factory=dict)
    class_counts: dict[str, int] = field(default_factory=dict)


def label_flows(flows: pd.DataFrame, manifest: dict) -> LabelResult:
    """Apply the deterministic labelling rule (design 4.2). Returns the labels of the
    flows that get a trustworthy class (keyed by flow_id, in `flows` order) and the
    count of every excluded flow by reason. Excluded flows are dropped from the set:
    they have no ground truth, so they are never benchmarked."""
    windows, attacker = windows_from_manifest(manifest)
    starts, ends = flow_bounds(flows)
    src_ip = flows["src_ip"].astype(str).to_numpy()
    dst_ip = flows["dst_ip"].astype(str).to_numpy()
    flow_ids = flows["flow_id"].astype(str).to_numpy()

    kept_pos: list[int] = []
    kept_labels: list[str] = []
    excluded: dict[str, int] = {}
    counts: dict[str, int] = {c: 0 for c in LAB_CLASSES}

    def excl(reason: str) -> None:
        excluded[reason] = excluded.get(reason, 0) + 1

    for i in range(len(flows)):
        s0, e0 = starts[i], ends[i]
        if not np.isfinite(s0):
            excl(EXCL_NO_TIME)
            continue
        if not np.isfinite(e0) or e0 < s0:
            e0 = s0
        a, b = src_ip[i], dst_ip[i]
        matched: set[str] = set()
        for w in windows:
            if w.touches(a, b) and w.overlaps(s0, e0):
                matched.add(w.label)
        if len(matched) == 1:
            label = next(iter(matched))
            kept_pos.append(i)
            kept_labels.append(label)
            counts[label] += 1
        elif len(matched) >= 2:
            excl(EXCL_AMBIGUOUS)
        elif attacker and attacker in (a, b):
            excl(EXCL_STRAY_ATTACKER)
        else:
            excl(EXCL_UNMATCHED)

    labels = pd.DataFrame({"flow_id": flow_ids[kept_pos], "label": kept_labels})
    return LabelResult(labels=labels, kept=pd.Index(kept_pos),
                       excluded=excluded, class_counts={k: v for k, v in counts.items() if v})


# --------------------------------------------------------------------------- Nginx join
_ID_RUN = re.compile(r"(?<=/)(?:[0-9]{2,}|[0-9a-fA-F]{8,}|[0-9a-fA-F-]{16,})(?=/|$)")
_MAX_PATH = 80


def normalise_path(uri: str) -> tuple[str, int]:
    """(path, query_length) from a request URI. The path is trimmed of its query,
    long numeric/hex id segments are replaced with '#', and it is capped so nothing
    that could give the answer away (or bloat the prompt) survives."""
    uri = str(uri or "")
    path, _, query = uri.partition("?")
    path = _ID_RUN.sub("#", path) or "/"
    if len(path) > _MAX_PATH:
        path = path[:_MAX_PATH] + "..."
    return path, len(query)


def join_nginx(flows: pd.DataFrame, nginx_rows: list[dict], nginx_host: str = "") -> tuple[pd.DataFrame, dict]:
    """Attach Nginx request details to flows. A log line matches a flow when its
    client (remote_addr, remote_port) and server (the Nginx host, server_port) are the
    flow's two endpoints and its time (msec) falls inside the flow's range. Returns the
    per-flow http_details table and {matched, unmatched, flows_with_http}."""
    cols = HTTP_DETAILS_COLUMNS
    if not nginx_rows:
        return pd.DataFrame(columns=cols), {"matched": 0, "unmatched": 0, "flows_with_http": 0}
    starts, ends = flow_bounds(flows)
    by_endpoint: dict[tuple, list[int]] = {}
    src_ip = flows["src_ip"].astype(str).to_numpy()
    dst_ip = flows["dst_ip"].astype(str).to_numpy()
    src_port = pd.to_numeric(flows.get("src_port"), errors="coerce").to_numpy()
    dst_port = pd.to_numeric(flows.get("dst_port_meta", flows.get("Destination Port")), errors="coerce").to_numpy()
    for i in range(len(flows)):
        # index by (clientIP, clientPort, serverPort) for both possible orientations
        by_endpoint.setdefault((src_ip[i], _int(src_port[i]), _int(dst_port[i])), []).append(i)
        by_endpoint.setdefault((dst_ip[i], _int(dst_port[i]), _int(src_port[i])), []).append(i)

    per_flow: dict[int, list[dict]] = {}
    matched = unmatched = 0
    for row in nginx_rows:
        ts = _float(row.get("msec"))
        if ts is None:
            ts = iso_epoch(row.get("time_iso8601"))
        key = (str(row.get("remote_addr") or ""), _int(row.get("remote_port")), _int(row.get("server_port")))
        hit = None
        for i in by_endpoint.get(key, []):
            s0, e0 = starts[i], ends[i]
            if np.isfinite(s0) and ts is not None and s0 - WINDOW_LEAD_S <= ts <= (e0 if np.isfinite(e0) else s0) + WINDOW_GRACE_S:
                hit = i
                break
        if hit is None:
            unmatched += 1
            continue
        matched += 1
        path, qlen = normalise_path(row.get("request_uri"))
        per_flow.setdefault(hit, []).append({
            "method": str(row.get("request_method") or "")[:8], "path": path, "query_len": qlen,
            "status": _int(row.get("status")) or 0, "bytes": _int(row.get("body_bytes_sent")) or 0,
            "request_time": _float(row.get("request_time")) or 0.0})

    flow_ids = flows["flow_id"].astype(str).to_numpy()
    out = []
    for i, reqs in sorted(per_flow.items()):
        first = reqs[0]
        out.append({"flow_id": flow_ids[i], "request_count": len(reqs),
                    "method": first["method"], "path": first["path"], "query_len": first["query_len"],
                    "status": first["status"], "bytes": sum(r["bytes"] for r in reqs),
                    "request_time": round(max(r["request_time"] for r in reqs), 6)})
    df = pd.DataFrame(out, columns=cols)
    return df, {"matched": matched, "unmatched": unmatched, "flows_with_http": len(df)}


# --------------------------------------------------------------------------- Suricata join
def join_suricata(flows: pd.DataFrame, eve_rows: list[dict]) -> tuple[pd.DataFrame, dict]:
    """Attach Suricata alerts to flows on the 5-tuple plus time. Decode events
    ('IPv4 truncated packet' and the like) are not alerts and are ignored. Returns the
    per-flow table (its most severe alert, plus the alert count) and
    {alerts, matched, unmatched, flows_with_alert}."""
    cols = SURICATA_COLUMNS
    alerts = [e for e in (eve_rows or []) if isinstance(e, dict) and e.get("event_type") == "alert"]
    if not alerts:
        return pd.DataFrame(columns=cols), {"alerts": 0, "matched": 0, "unmatched": 0, "flows_with_alert": 0}
    starts, ends = flow_bounds(flows)
    proto = pd.to_numeric(flows.get("protocol"), errors="coerce").to_numpy()
    src_ip = flows["src_ip"].astype(str).to_numpy()
    dst_ip = flows["dst_ip"].astype(str).to_numpy()
    src_port = pd.to_numeric(flows.get("src_port"), errors="coerce").to_numpy()
    dst_port = pd.to_numeric(flows.get("dst_port_meta", flows.get("Destination Port")), errors="coerce").to_numpy()
    index: dict[tuple, list[int]] = {}
    for i in range(len(flows)):
        a = (src_ip[i], _int(src_port[i]))
        b = (dst_ip[i], _int(dst_port[i]))
        index.setdefault((_int(proto[i]), a, b), []).append(i)
        index.setdefault((_int(proto[i]), b, a), []).append(i)

    per_flow: dict[int, list[dict]] = {}
    matched = unmatched = 0
    for ev in alerts:
        p = _proto_num(ev.get("proto"))
        a = (str(ev.get("src_ip") or ""), _int(ev.get("src_port")))
        b = (str(ev.get("dest_ip") or ""), _int(ev.get("dest_port")))
        ts = iso_epoch(ev.get("timestamp"))
        hit = None
        for i in index.get((p, a, b), []):
            s0, e0 = starts[i], ends[i]
            if np.isfinite(s0) and ts is not None and s0 - WINDOW_LEAD_S <= ts <= (e0 if np.isfinite(e0) else s0) + WINDOW_GRACE_S:
                hit = i
                break
        if hit is None:
            unmatched += 1
            continue
        matched += 1
        al = ev.get("alert") or {}
        per_flow.setdefault(hit, []).append({
            "signature_id": _int(al.get("signature_id")) or 0,
            "category": str(al.get("category") or ""), "severity": _int(al.get("severity")) or 0,
            "signature": str(al.get("signature") or "")})

    flow_ids = flows["flow_id"].astype(str).to_numpy()
    out = []
    for i, als in sorted(per_flow.items()):
        worst = min(als, key=lambda a: a["severity"] if a["severity"] else 99)  # severity 1 = most severe
        out.append({"flow_id": flow_ids[i], "alert_count": len(als), **worst})
    df = pd.DataFrame(out, columns=cols)
    return df, {"alerts": len(alerts), "matched": matched, "unmatched": unmatched, "flows_with_alert": len(df)}


# --------------------------------------------------------------------------- hybrid gate
@dataclass
class GateResult:
    table: pd.DataFrame                        # flow_id, detector, rf_score
    mask: np.ndarray                           # candidate mask over `flows`
    report: dict[str, Any] = field(default_factory=dict)


def hybrid_gate(flows: pd.DataFrame, suricata: pd.DataFrame, *, rf_scores: Optional[np.ndarray] = None,
                rf_threshold: Optional[float] = None, labels: Optional[pd.DataFrame] = None) -> GateResult:
    """A flow is a candidate when the Random Forest flags it (rf_score >= threshold) OR it
    has a Suricata alert (design 4.4). Records the detector per flow (rf / suricata / both)
    and, when labels are given, recall / precision / false-positive rate per detector and
    combined (the attack-vs-benign view the report shows)."""
    flow_ids = flows["flow_id"].astype(str).to_numpy()
    n = len(flows)
    suri_ids = set(suricata["flow_id"].astype(str)) if len(suricata) else set()
    suri_mask = np.array([fid in suri_ids for fid in flow_ids], dtype=bool)
    if rf_scores is not None and rf_threshold is not None:
        rf_mask = np.asarray(rf_scores, dtype="float64") >= float(rf_threshold)
    else:
        rf_mask = np.zeros(n, dtype=bool)
    mask = rf_mask | suri_mask

    detector = np.full(n, "", dtype=object)
    detector[rf_mask & ~suri_mask] = "rf"
    detector[suri_mask & ~rf_mask] = "suricata"
    detector[rf_mask & suri_mask] = "both"
    scores = np.asarray(rf_scores, dtype="float64") if rf_scores is not None else np.full(n, np.nan)
    table = pd.DataFrame({"flow_id": flow_ids[mask], "detector": detector[mask],
                          "rf_score": np.round(scores[mask], 6)})

    report: dict[str, Any] = {
        "rf_available": rf_scores is not None and rf_threshold is not None,
        "rf_threshold": rf_threshold,
        "flagged": int(mask.sum()), "flagged_rf": int(rf_mask.sum()),
        "flagged_suricata": int(suri_mask.sum()), "flagged_both": int((rf_mask & suri_mask).sum()),
        "total_flows": n,
    }
    if labels is not None and len(labels):
        report["detectors"] = _gate_accuracy(flow_ids, rf_mask, suri_mask, mask, labels)
    return GateResult(table=table, mask=mask, report=report)


def _gate_accuracy(flow_ids: np.ndarray, rf_mask, suri_mask, both_mask, labels: pd.DataFrame) -> dict:
    """recall / precision / false-positive rate per detector, attack (not Benign) vs Benign."""
    lab = labels.set_index("flow_id")["label"].astype(str)
    is_attack = np.array([lab.get(fid, BENIGN) != BENIGN for fid in flow_ids], dtype=bool)
    n_attack, n_benign = int(is_attack.sum()), int((~is_attack).sum())
    out = {}
    for name, flagged in (("rf", rf_mask), ("suricata", suri_mask), ("combined", both_mask)):
        tp = int((flagged & is_attack).sum())
        fp = int((flagged & ~is_attack).sum())
        out[name] = {
            "recall": round(tp / n_attack, 4) if n_attack else None,
            "precision": round(tp / (tp + fp), 4) if (tp + fp) else None,
            "false_positive_rate": round(fp / n_benign, 4) if n_benign else None,
            "flagged": int(flagged.sum()),
        }
    return out


def _int(v: Any) -> Optional[int]:
    try:
        if v is None or (isinstance(v, float) and not np.isfinite(v)):
            return None
        return int(v)
    except (TypeError, ValueError):
        return None


def _float(v: Any) -> Optional[float]:
    try:
        if v is None:
            return None
        f = float(v)
        return f if np.isfinite(f) else None
    except (TypeError, ValueError):
        return None


_PROTO_NUM = {"TCP": 6, "UDP": 17, "ICMP": 1}


def _proto_num(v: Any) -> Optional[int]:
    if isinstance(v, str):
        return _PROTO_NUM.get(v.upper(), _int(v))
    return _int(v)
