"""Phase 1 — dataset loader, data isolation, and feature-only prompt builder.

Contract (from the build plan, sec 4.1):
  - Input: a network-flow CSV with a Label column.
  - On load, STRIP the Label column from what the model sees; keep labels in
    memory only, as the validation reference (blind zero-shot).
  - Produce a compact, structured feature-only text prompt per row.
  - Output: a list of Scenario(scenario_id, feature_prompt, held_out_label).

Data isolation is the important guarantee here: the label (and any configured
id / drop columns) must never appear in feature_prompt.
"""
from __future__ import annotations

from dataclasses import dataclass, field
from pathlib import Path
from typing import Any

import pandas as pd

from ..config import Config


@dataclass
class Scenario:
    """One CSV row turned into a blind zero-shot test case."""

    scenario_id: str
    feature_prompt: str          # feature-only text the model sees (NO label)
    held_out_label: str          # ground-truth class (after mapping), memory only
    raw_features: dict[str, Any] = field(default_factory=dict)  # for storage/debug
    raw_label: str = ""          # original CSV label before any mapping


def _format_value(value: Any) -> str:
    """Render a feature value compactly and deterministically."""
    if isinstance(value, float):
        # Trim floats: integers as ints, otherwise up to 4 sig figs, no sci-notation noise.
        if value.is_integer():
            return str(int(value))
        return f"{value:.4g}"
    return str(value)


# The only request fields the agents may see (lab-v1), and the label shown for each.
# IPs, ports, user agents and the raw URI never appear: the path is already trimmed
# and normalised upstream (ingest/lab.py normalise_path).
_REQUEST_FIELDS = (("method", "method"), ("path", "path"), ("query_len", "query length"),
                   ("status", "status"), ("bytes", "response bytes"),
                   ("request_time", "request time"), ("request_count", "requests in flow"))
# The only Suricata fields the agents may see (lab-v1): the category and the numeric
# severity. The signature id and the full signature text are held out (design 2.2-1),
# so the sensor gives context without naming the class.
_SURICATA_FIELDS = (("category", "alert category"), ("severity", "alert severity"),
                    ("alert_count", "alerts in flow"))


def _detail_block(title: str, source: dict[str, Any] | None, fields) -> list[str]:
    """Render a whitelisted block from `source`, reading only `fields`. Returns no
    lines when there is nothing to show, so a flow without the source stays unchanged."""
    if not source:
        return []
    lines: list[str] = []
    for key, label in fields:
        if key not in source:
            continue
        value = source[key]
        if value is None or (isinstance(value, str) and value == ""):
            continue
        lines.append(f"- {label}: {_format_value(value)}")
    return [title, *lines] if lines else []


def build_feature_prompt(features: dict[str, Any], max_chars: int | None = None,
                         *, request: dict[str, Any] | None = None,
                         suricata: dict[str, Any] | None = None) -> str:
    """Build a compact, structured, feature-only description of one flow.

    Ordering follows the dict insertion order (i.e. CSV column order), so prompts
    are stable and reproducible across runs.

    For a lab flow (lab-v1), `request` adds a "Request details" block from the Nginx
    log and `suricata` adds a short sensor-context block. Only the whitelisted fields
    in `_REQUEST_FIELDS` / `_SURICATA_FIELDS` are ever read, so no address, port,
    label, tool or signature text can reach the prompt.
    """
    lines = ["Network flow features:"]
    for name, value in features.items():
        lines.append(f"- {name}: {_format_value(value)}")
    lines += _detail_block("Request details (web flow):", request, _REQUEST_FIELDS)
    lines += _detail_block("Network sensor context:", suricata, _SURICATA_FIELDS)
    prompt = "\n".join(lines)
    if max_chars is not None and len(prompt) > max_chars:
        prompt = prompt[:max_chars].rstrip() + "\n- [truncated]"
    return prompt


class DatasetLoader:
    """Loads a network-flow CSV and produces isolated, blind test scenarios."""

    def __init__(self, config: Config):
        self.config = config
        self.path: Path = config.resolve_path("dataset.path")
        self.label_column: str = config.get("dataset.label_column", "Label")
        self.id_column: str | None = config.get("dataset.id_column")
        self.drop_columns: list[str] = list(config.get("dataset.drop_columns", []) or [])
        self.limit: int | None = config.get("dataset.limit")
        self.max_feature_chars: int | None = config.get("dataset.max_feature_chars")
        self.known_classes: list[str] = list(config.get("classes", []) or [])
        # Ground-truth normalization for real datasets (memory only; never seen
        # by the model). Applied to the held-out label, not the features.
        self.label_map: dict[str, str] = dict(config.get("dataset.label_map", {}) or {})
        self.drop_labels: set[str] = set(config.get("dataset.drop_labels", []) or [])
        # lab-v1: a lab prepared set carries per-flow Nginx and Suricata joins beside
        # the flows CSV. When present they add the Request details / sensor blocks.
        self.lab_details: bool = bool(config.get("dataset.lab_details", False))

    def load(self) -> list[Scenario]:
        if not self.path.exists():
            raise FileNotFoundError(f"Dataset not found: {self.path}")

        df = pd.read_csv(self.path)

        if self.label_column not in df.columns:
            raise ValueError(
                f"Label column '{self.label_column}' not found in {self.path.name}. "
                f"Columns: {list(df.columns)}"
            )

        # Drop rows whose raw label is excluded (e.g. classes out of taxonomy),
        # BEFORE applying the pilot row limit.
        if self.drop_labels:
            df = df[~df[self.label_column].astype(str).isin(self.drop_labels)]

        df = df.reset_index(drop=True)
        if self.limit is not None:
            df = df.head(int(self.limit))

        # --- DATA ISOLATION -------------------------------------------------
        # Labels are pulled out FIRST and never re-attached to the model view.
        raw_labels = df[self.label_column].astype(str).tolist()
        # Map raw dataset labels onto the canonical taxonomy (memory only).
        labels = [self.label_map.get(lbl, lbl) for lbl in raw_labels]

        id_values = None
        if self.id_column and self.id_column in df.columns:
            id_values = df[self.id_column].astype(str).tolist()

        # Columns hidden from the model: the label, the id column, and any extras.
        hidden = {self.label_column}
        if self.id_column:
            hidden.add(self.id_column)
        hidden.update(self.drop_columns)

        feature_df = df.drop(columns=[c for c in hidden if c in df.columns])

        # Hard guarantee: the label must not survive into the feature view.
        assert self.label_column not in feature_df.columns, "label leaked into features"

        # lab-v1: per-flow Nginx and Suricata joins, keyed by flow_id (the id column).
        http_by_flow, suri_by_flow = self._load_lab_details()

        scenarios: list[Scenario] = []
        for i, (_, row) in enumerate(feature_df.iterrows()):
            features = row.to_dict()
            scenario_id = id_values[i] if id_values is not None else f"row_{i:04d}"
            request = http_by_flow.get(scenario_id)
            suricata = suri_by_flow.get(scenario_id)
            prompt = build_feature_prompt(features, self.max_feature_chars,
                                          request=request, suricata=suricata)
            scenarios.append(
                Scenario(
                    scenario_id=scenario_id,
                    feature_prompt=prompt,
                    held_out_label=labels[i],
                    raw_features=features,
                    raw_label=raw_labels[i],
                )
            )
        return scenarios

    def _load_lab_details(self) -> tuple[dict[str, dict], dict[str, dict]]:
        """Read the lab prepared set's http_details.csv and suricata_alerts.csv (they
        sit beside the flows CSV) into {flow_id: row}. Returns empty maps unless the
        session enabled lab details, so public datasets are unaffected. Only the
        whitelisted fields reach a prompt (build_feature_prompt), never these raw rows."""
        if not self.lab_details:
            return {}, {}
        base = self.path.parent

        def _read(name: str) -> dict[str, dict]:
            p = base / name
            if not p.exists():
                return {}
            try:
                df = pd.read_csv(p, dtype={"flow_id": str})
            except (OSError, ValueError):
                return {}
            if "flow_id" not in df.columns:
                return {}
            out: dict[str, dict] = {}
            for _, r in df.iterrows():
                out[str(r["flow_id"])] = r.to_dict()
            return out

        return _read("http_details.csv"), _read("suricata_alerts.csv")

    def summarize(self, scenarios: list[Scenario]) -> dict[str, Any]:
        """Small summary for the CLI: counts, label distribution, unknown labels."""
        label_counts: dict[str, int] = {}
        raw_counts: dict[str, int] = {}
        for s in scenarios:
            label_counts[s.held_out_label] = label_counts.get(s.held_out_label, 0) + 1
            raw_counts[s.raw_label] = raw_counts.get(s.raw_label, 0) + 1
        # After mapping, which effective labels are still outside the taxonomy?
        unknown = sorted(
            {lbl for lbl in label_counts if self.known_classes and lbl not in self.known_classes}
        )
        return {
            "n_scenarios": len(scenarios),
            "label_distribution": dict(sorted(label_counts.items())),
            "raw_label_distribution": dict(sorted(raw_counts.items())),
            "labels_not_in_config_classes": unknown,
            "label_map_applied": dict(self.label_map),
            "dataset_path": str(self.path),
        }
