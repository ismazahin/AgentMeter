"""Alerts to triage: the benchmark sample is drawn from the flows the IDS flags, so the number the
user asks for is the number of alerts the LLM agents triage."""
from __future__ import annotations

import pandas as pd
import pytest

from agentmeter.config import PROJECT_ROOT
from agentmeter.ids.model import load_model, model_available
from agentmeter.server.prepare import PrepareError, alerts_filter, prepare_file
from agentmeter.server.service_api import service_limits as resolve_limits

SAMPLE = PROJECT_ROOT / "data" / "sample_csv" / "cicids2017_sample.csv"
pytestmark = pytest.mark.skipif(not model_available(), reason="no IDS model (the bundled demo IDS is missing)")


def _prep(tmp_path, n, **kw):
    sid = prepare_file(SAMPLE, source={"kind": "upload", "filename": SAMPLE.name}, results_root=tmp_path,
                       name="alerts_test", max_flows=n, other_attack=False, limits=resolve_limits(), **kw)
    sel = pd.read_csv(tmp_path / sid / "selected_flows.csv", dtype={"flow_id": str})
    return sid, sel


def test_every_selected_flow_is_an_alert(tmp_path):
    _, sel = _prep(tmp_path, 10)
    model = load_model()
    scores, _ = model.score(sel)
    assert len(sel) == 10 and (scores >= model.threshold).all()


def test_a_file_with_fewer_alerts_gives_all_of_them(tmp_path):
    flagged = int(alerts_filter()(pd.read_csv(SAMPLE).rename(columns=lambda c: c.strip())).sum())
    _, sel = _prep(tmp_path, 500)
    assert 10 < len(sel) <= flagged < 43           # every usable alert (a few rows of the file are not usable flows)


def test_no_alert_is_a_clear_error(tmp_path, monkeypatch):
    import agentmeter.server.prepare as P
    monkeypatch.setattr(P, "alerts_filter", lambda path=None: (lambda df: [False] * len(df)))
    with pytest.raises(PrepareError) as e:
        _prep(tmp_path, 10)
    assert e.value.code == "no_alerts" and "flagged none" in str(e.value)


def test_a_gzip_upload_is_opened_and_prepared(tmp_path):
    """The browser compresses uploads; preparation opens them, whatever the file is called."""
    import gzip
    import shutil
    gz = tmp_path / "upload" / "cicids2017_sample.csv"
    gz.parent.mkdir()
    with open(SAMPLE, "rb") as f, gzip.open(gz, "wb") as o:
        shutil.copyfileobj(f, o)
    sid = prepare_file(gz, source={"kind": "upload", "filename": SAMPLE.name}, results_root=tmp_path / "res",
                       name="gz_test", max_flows=5, other_attack=False, limits=resolve_limits())
    assert len(pd.read_csv(tmp_path / "res" / sid / "selected_flows.csv")) == 5
    import json
    man = json.loads((tmp_path / "res" / sid / "manifest.json").read_text())
    assert man["source_file"] == "cicids2017_sample.csv"          # not "....raw"
    src = man["prepared_set"]["source"]
    assert src["size_bytes"] == SAMPLE.stat().st_size and src["uploaded_bytes"] == gz.stat().st_size


def test_a_decompression_bomb_is_refused(tmp_path, monkeypatch):
    import gzip
    import agentmeter.server.prepare as P
    monkeypatch.setattr(P, "MAX_GUNZIP_RATIO", 2)
    bomb = tmp_path / "bomb.csv.gz"
    with gzip.open(bomb, "wb") as o:
        o.write(b"0" * 5_000_000)
    with pytest.raises(PrepareError) as e:
        P.gunzip_if_needed(bomb)
    assert e.value.code == "too_large"
