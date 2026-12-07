"""Shared limits for the lab traffic generators.

Every generator checks its target and limits here before sending anything, so a typo or a
changed argument can never point lab traffic outside the lab subnet.
"""
from __future__ import annotations

import ipaddress

LAB_SUBNET = ipaddress.ip_network("10.77.0.0/24")


class LabLimitError(ValueError):
    """A generator was asked to do something outside the lab's fixed limits."""


def check_target(host: str) -> str:
    """Return ``host`` if it is an IPv4 address inside the lab subnet, else raise."""
    try:
        addr = ipaddress.ip_address(host)
    except ValueError as exc:
        raise LabLimitError(f"target must be a lab IP address, got {host!r}") from exc
    if addr not in LAB_SUBNET:
        raise LabLimitError(f"target {host} is outside the lab subnet {LAB_SUBNET}")
    return host


def check_range(name: str, value: float, low: float, high: float) -> float:
    """Return ``value`` if ``low <= value <= high``, else raise."""
    if not (low <= value <= high):
        raise LabLimitError(f"{name} must be between {low} and {high}, got {value}")
    return value
