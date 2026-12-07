"""Live lab, Phase 1: the Docker lab's safety rules hold in its files (no Docker needed).

* The lab network is internal, on 10.77.0.0/24, with the bridge named lab-br.
* No service publishes a port, only the two sensors use host networking, and every role
  has its fixed IP.
* Every image is pinned and every container has a memory limit within about 3 GB.
* Nginx logs JSON with the client port, so requests can be joined to flows.
* The traffic generators refuse targets outside the lab and limits above their caps.
"""
from __future__ import annotations

import importlib
import re
import sys

import pytest
import yaml

from agentmeter.config import PROJECT_ROOT

LAB = PROJECT_ROOT / "lab"
COMPOSE = yaml.safe_load((LAB / "docker-compose.yml").read_text(encoding="utf-8"))
SERVICES = COMPOSE["services"]
ROLES = {"nginx": "10.77.0.10", "juice": "10.77.0.11", "ssh": "10.77.0.12",
         "benign": "10.77.0.20", "attacker": "10.77.0.66"}


def _bytes(limit: str) -> int:
    m = re.fullmatch(r"(\d+)([kmg])", str(limit).lower())
    assert m, f"memory limit {limit!r} should look like 512m"
    return int(m.group(1)) * {"k": 1024, "m": 1024 ** 2, "g": 1024 ** 3}[m.group(2)]


def test_network_is_internal_with_fixed_subnet_and_bridge():
    net = COMPOSE["networks"]["lab"]
    assert net["internal"] is True
    assert net["driver_opts"]["com.docker.network.bridge.name"] == "lab-br"
    assert [c["subnet"] for c in net["ipam"]["config"]] == ["10.77.0.0/24"]


def test_no_service_publishes_a_port():
    for name, svc in SERVICES.items():
        assert "ports" not in svc, f"{name} must not publish a port"


def test_only_sensors_use_host_networking():
    host = {n for n, s in SERVICES.items() if s.get("network_mode") == "host"}
    assert host == {"capture", "suricata"}
    for name in host:
        assert "networks" not in SERVICES[name]


def test_every_role_has_its_fixed_ip():
    for name, ip in ROLES.items():
        assert SERVICES[name]["networks"]["lab"]["ipv4_address"] == ip


def test_images_are_pinned():
    for name, svc in SERVICES.items():
        image = svc["image"]
        tag = image.rsplit(":", 1)[-1] if ":" in image else ""
        assert tag and tag != "latest", f"{name} image {image!r} must be pinned"
    for dockerfile in LAB.glob("images/*/Dockerfile"):
        for line in dockerfile.read_text(encoding="utf-8").splitlines():
            if line.startswith("FROM "):
                ref = line.split()[1]
                assert ":" in ref and not ref.endswith(":latest"), f"{dockerfile}: {ref} must be pinned"


def test_memory_limits_fit_the_budget():
    total = 0
    for name, svc in SERVICES.items():
        assert "mem_limit" in svc, f"{name} needs a memory limit"
        total += _bytes(svc["mem_limit"])
    assert total <= 3 * 1024 ** 3


def test_nginx_logs_json_with_client_port():
    conf = (LAB / "nginx" / "nginx.conf").read_text(encoding="utf-8")
    assert "escape=json" in conf
    for field in ("remote_addr", "remote_port", "server_port", "time_iso8601", "request_method",
                  "request_uri", "status", "body_bytes_sent", "request_time", "http_user_agent"):
        assert f'"{field}":"${field}"' in conf, field
    assert "access_log /var/log/nginx/lab/access.json labjson;" in conf


def test_suricata_treats_the_lab_as_home_and_any_as_external():
    df = (LAB / "images" / "suricata" / "Dockerfile").read_text(encoding="utf-8")
    assert "HOME_NET=[10.77.0.0/24]" in df and "EXTERNAL_NET=any" in df
    assert '"--pcap=lab-br"' in df
    assert '"detect.profile=low"' in df


def test_lab_files_use_lf_line_endings():
    assert "eol=lf" in (LAB / ".gitattributes").read_text(encoding="utf-8")


@pytest.fixture()
def generators(monkeypatch):
    for sub in ("shared", "attacker", "benign"):
        monkeypatch.syspath_prepend(str(LAB / "images" / sub))
    mods = {n: importlib.import_module(n) for n in ("labnet", "flood", "benign")}
    yield mods
    for n in mods:
        sys.modules.pop(n, None)


@pytest.mark.parametrize("host", ["8.8.8.8", "10.77.1.5", "192.168.1.1", "example.com", "127.0.0.1"])
def test_generators_refuse_targets_outside_the_lab(generators, host):
    with pytest.raises(generators["labnet"].LabLimitError):
        generators["flood"].parse_args(["--target", host])
    with pytest.raises(generators["labnet"].LabLimitError):
        generators["benign"].parse_args(["--web", host])


@pytest.mark.parametrize("args", [["--rate", "301"], ["--seconds", "121"], ["--workers", "33"], ["--rate", "0"]])
def test_flood_refuses_limits_above_its_caps(generators, args):
    with pytest.raises(generators["labnet"].LabLimitError):
        generators["flood"].parse_args(args)


def test_benign_refuses_long_runs_and_tiny_think_times(generators):
    with pytest.raises(generators["labnet"].LabLimitError):
        generators["benign"].parse_args(["--seconds", "601"])
    with pytest.raises(generators["labnet"].LabLimitError):
        generators["benign"].parse_args(["--think-min", "0.1"])
    a = generators["benign"].parse_args([])
    assert a.web == "10.77.0.10" and a.ssh == "10.77.0.12"


def test_labctl_helpers():
    sys.path.insert(0, str(LAB))
    try:
        labctl = importlib.import_module("labctl")
    finally:
        sys.path.remove(str(LAB))
    assert labctl.parse_mem("512MiB / 1GiB") == 512 * 1024 ** 2
    assert labctl.parse_mem("1.5GiB") == int(1.5 * 1024 ** 3)
    assert labctl.parse_mem("10kB / 1MB") == 10_000
    with pytest.raises(ValueError):
        labctl.parse_mem("lots")
    one = '{"Service":"nginx","State":"running","Publishers":[{"PublishedPort":0}]}'
    assert labctl.parse_ps(one + "\n" + one)[1]["Service"] == "nginx"
    assert labctl.parse_ps("[" + one + "]")[0]["State"] == "running"
    assert labctl.published_ports(labctl.parse_ps(one)[0]) == []
    assert labctl.published_ports({"Publishers": [{"PublishedPort": 8080}]}) == [8080]
    assert labctl.HOSTS == ROLES
    assert all(g.name in {"benign", "port_scan", "brute_force", "http_flood", "slow_dos", "web_attack"}
               for g in labctl.GENERATORS)
