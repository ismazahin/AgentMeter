"""Prompt version triage-5: a public-CSV flow shown with units and a plain connection
summary (build_clear_feature_prompt). Units and structure only, never detection help."""
from agentmeter.data.dataset import build_clear_feature_prompt, build_feature_prompt
from agentmeter.pipeline.agents import prompt_version

FEATS = {"Destination Port": 80, "Flow Duration": 16460000.0, "Total Fwd Packets": 17,
         "Total Backward Packets": 22, "Total Length of Fwd Packets": 2817,
         "Total Length of Bwd Packets": 3691, "Average Packet Size": 165.7,
         "Flow Bytes/s": 395.0, "Flow Packets/s": 2.4, "Flow IAT Max": 3645554,
         "SYN Flag Count": 2, "FIN Flag Count": 2, "RST Flag Count": 0, "PSH Flag Count": 23,
         "ACK Flag Count": 0, "URG Flag Count": 0}


def test_clear_prompt_has_a_summary_with_units_and_a_named_port():
    p = build_clear_feature_prompt(FEATS)
    assert p.startswith("Connection summary")
    assert "- Destination port: 80 (HTTP)" in p
    assert "- Duration: 16.5 seconds" in p            # 16460000 us -> 16.5 s, no sci-notation
    assert "e+" not in p
    assert "- Packets: 17 from the client, 22 from the server" in p
    assert "- Data: 2,817 bytes from the client, 3,691 bytes from the server" in p
    assert "- Longest gap between packets: 3.65 seconds" in p


def test_clear_prompt_lists_only_flags_that_are_present():
    p = build_clear_feature_prompt(FEATS)
    assert "- TCP flags set: 2 SYN, 2 FIN, 23 PSH" in p   # RST/ACK/URG are 0 -> omitted
    assert "RST" not in p.split("All flow features")[0]


def test_clear_prompt_keeps_the_full_feature_list_with_unit_suffixes():
    p = build_clear_feature_prompt(FEATS)
    assert "All flow features:" in p
    assert "- Flow Duration: 16460000 \u00b5s" in p       # raw value kept, unit appended
    assert "- Total Length of Fwd Packets: 2817 bytes" in p
    # every input feature still appears by name (nothing dropped)
    for name in FEATS:
        assert f"- {name}:" in p


def test_clear_prompt_gives_no_detection_help():
    p = build_clear_feature_prompt(FEATS).lower()
    for word in ("attack", "malicious", "scan", "flood", "brute", "ddos",
                 "denial", "benign", "threat", "suspicious", "anomal"):
        assert word not in p


def test_truncation_keeps_the_summary_at_the_top():
    p = build_clear_feature_prompt(FEATS, max_chars=120)
    assert p.startswith("Connection summary")
    assert p.endswith("[truncated]")


def test_clear_is_not_the_raw_default():
    assert build_clear_feature_prompt(FEATS) != build_feature_prompt(FEATS)


def test_prompt_version_reports_triage_5_for_clear_features():
    assert prompt_version({"dataset": {"clear_features": True}}) == "triage-5"
    assert prompt_version({"clear_features": True}) == "triage-5"
    assert prompt_version({}) == "triage-3"
    assert prompt_version({"alert_summary": True}) == "triage-4"   # unchanged
