"""Prompt version triage-4: lab sessions get an alert summary with units and related alerts.
It never tells the models what an attack looks like or which label to choose."""
import pandas as pd
import pytest
from test_lab_phase6 import FORBIDDEN, LAB_CFG, _make_lab_set

from agentmeter.config import load_config
from agentmeter.data.context import ALERT_CONTEXT_CSV, alert_context
from agentmeter.data.dataset import DatasetLoader, build_alert_prompt
from agentmeter.pipeline.agents import LADDERS, SYSTEM_PROMPTS, _user_prompt, prompt_version
from agentmeter.session.benchmark import prepare_session

FEATS = {"Flow Duration": 16460000.0, "Total Fwd Packets": 17, "Total Backward Packets": 22,
         "Total Length of Fwd Packets": 2817, "Total Length of Bwd Packets": 3691,
         "Fwd Packet Length Mean": 165.7, "Bwd Packet Length Mean": 167.8, "Flow IAT Max": 3645554,
         "SYN Flag Count": 2, "FIN Flag Count": 2, "RST Flag Count": 0, "PSH Flag Count": 23}


def _alerts(rows):
    return pd.DataFrame([{"flow_id": f"f{i}", "src_ip": s, "src_port": sp, "dst_ip": d, "Destination Port": dp,
                          "protocol_name": "TCP", "timestamp": t} for i, (s, sp, d, dp, t) in enumerate(rows)])


def test_related_alerts_are_counted_per_machine_pair_and_window():
    c = alert_context(_alerts([
        ("a", 50001, "v", 22, "2026-12-07 10:00:00"), ("a", 50002, "v", 22, "2026-12-07 10:01:00"),
        ("a", 50003, "v", 80, "2026-12-07 10:01:01"),
        ("v", 22, "a", 50009, "2026-12-07 10:00:30"),          # recorded server-first: still port 22, same pair
        ("b", 50004, "v", 22, "2026-12-07 10:00:00"),          # another machine
        ("a", 50005, "v", 22, "not a time")])).set_index("flow_id")
    assert c.loc["f0", ["alerts", "alerts_same_port", "server_ports"]].tolist() == [3, 3, 1]      # 61 s away is left out
    assert c.loc["f1", ["alerts", "alerts_same_port", "server_ports"]].tolist() == [4, 3, 2]
    assert c.loc["f3", ["server_port", "server_first"]].tolist() == [22, 1]
    assert c.loc["f4", "alerts"] == 1 and c.loc["f5", "alerts"] == 1


def test_the_alert_summary_has_units_and_turns_a_server_first_flow_round():
    ctx = {"server_port": 22, "server_first": 0, "protocol": "TCP", "window_s": 60, "alerts": 25, "alerts_same_port": 25, "server_ports": 1}
    p = build_alert_prompt(FEATS, ctx)
    assert "- Server port: 22 (SSH)" in p and "- Duration: 16.5 seconds" in p and "e+" not in p
    assert "- Packets: 17 from the client, 22 from the server" in p and "- Alerts to the same server port: 25" in p
    assert "- Packets: 22 from the client, 17 from the server" in build_alert_prompt(FEATS, {**ctx, "server_first": 1})
    assert "Duration" not in build_alert_prompt({"Flow Duration": float("nan")}, ctx)


@pytest.fixture(scope="module")
def lab(tmp_path_factory):
    d = _make_lab_set(tmp_path_factory.mktemp("g") / "labset", ["Benign", "Web Attack", "Port Scan", "Benign"])
    prepare_session(d, ["m/a"], base_config=LAB_CFG, provider="mock", sample={"n": 2})
    return d, load_config(d / "session_config.yaml")


def test_a_lab_session_uses_the_summary_and_leaks_nothing(lab):
    d, cfg = lab
    assert cfg.get("pipeline.prompt_version") == "triage-4" == prompt_version(cfg.data)
    sc = DatasetLoader(cfg).load()
    assert len(sc) == 2 and len(pd.read_csv(d / ALERT_CONTEXT_CSV)) == 4      # counted before the sample was taken
    for s in sc:
        assert s.feature_prompt.startswith("Alert: one network connection")
        assert not [b for b in FORBIDDEN if b in s.feature_prompt]
    (d / ALERT_CONTEXT_CSV).rename(d / "moved.csv")
    with pytest.raises(FileNotFoundError):                                    # never a silent change of prompt
        DatasetLoader(cfg).load()
    (d / "moved.csv").rename(d / ALERT_CONTEXT_CSV)


def test_no_prompt_gives_detection_help(lab):
    """The owner's rule: label names appear only in the allowed list, and the version adds nothing but a length limit."""
    cfg = lab[1]
    study = type(cfg)({**cfg.data, "alert_summary": False}, cfg.path)
    assert "class_guide" not in cfg.data
    for order in LADDERS.values():
        for n in order:
            p = _user_prompt(n, {"feature_prompt": "X"}, order, cfg)
            assert p.replace("\n\nUse at most 60 words.", "").replace("Use at most 60 words.", "") == _user_prompt(n, {"feature_prompt": "X"}, order, study)
            rest = "\n".join(x for x in p.split("\n") if not x.startswith("Allowed labels"))
            assert not [c for c in cfg.get("classes") if c in rest + SYSTEM_PROMPTS[n]]


def test_a_public_data_config_keeps_the_study_prompts():
    cfg = load_config("configs/run_full_l4.yaml")
    assert prompt_version(cfg.data) == "triage-3"
    p = _user_prompt("decide", {"feature_prompt": "F", "perceive": "P"}, ["perceive", "decide"], cfg)
    assert p == (f"Allowed labels (copy one verbatim): {' | '.join(cfg.get('classes'))}\n\nEarlier agents:\n[Perceive]\nP\n\n"
                 "Raw features:\nF\n\nYour entire answer must be exactly one label from the list above.")
    assert _user_prompt("perceive", {"feature_prompt": "F"}, ["perceive", "decide"], cfg) == "F"
