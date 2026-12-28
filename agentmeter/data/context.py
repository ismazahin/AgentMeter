"""Related alerts: what else the IDS flagged around an alert (lab sessions, prompt version triage-4).

One connection rarely shows an attack: a login attempt or a web request looks ordinary alone. A SOC
analyst also sees the alerts around it. This counts them from the prepared set's own alerts, using
only addresses, ports and start times. Labels are never read, and only counts reach a prompt: no
address and no client port.
"""
from __future__ import annotations

import numpy as np
import pandas as pd

ALERT_CONTEXT_CSV = "alert_context.csv"
WINDOW_S = 60
EPHEMERAL = 32768           # client ports are usually above this


def alert_context(alerts: pd.DataFrame, window_s: int = WINDOW_S) -> pd.DataFrame:
    """Per alert: the server's port, whether the flow was recorded server-first, and the alerts between
    the same two machines that started within `window_s` seconds (this one included): how many, how
    many to the same server port, and how many different server ports."""
    dst = pd.to_numeric(alerts["Destination Port"], errors="coerce").fillna(0).astype(int).to_numpy()
    src = pd.to_numeric(alerts["src_port"], errors="coerce").fillna(0).astype(int).to_numpy()
    # a long connection split into several flows can start with a server packet: the "destination"
    # is then the client's port
    flipped = (dst >= EPHEMERAL) & (src > 0) & (src < EPHEMERAL)
    port = np.where(flipped, src, dst)
    start = pd.to_datetime(alerts["timestamp"], errors="coerce")
    t = ((start - pd.Timestamp("1970-01-01")) / pd.Timedelta(seconds=1)).to_numpy(dtype="float64")
    pair = np.array(["|".join(sorted(p)) for p in zip(alerts["src_ip"].astype(str), alerts["dst_ip"].astype(str))], dtype=object)
    total, same, ports = (np.ones(len(alerts), dtype=int) for _ in range(3))
    for i in range(len(alerts)):
        near = (pair == pair[i]) & (np.abs(t - t[i]) <= window_s)
        if near.any():                                  # no readable time: only the alert itself
            total[i], same[i], ports[i] = near.sum(), (near & (port == port[i])).sum(), len(np.unique(port[near]))
    return pd.DataFrame({"flow_id": alerts["flow_id"].astype(str).to_numpy(), "protocol": alerts["protocol_name"].astype(str).to_numpy(),
                         "server_port": port, "server_first": flipped.astype(int), "window_s": window_s,
                         "alerts": total, "alerts_same_port": same, "server_ports": ports})
