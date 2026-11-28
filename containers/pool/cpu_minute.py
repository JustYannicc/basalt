"""The cell's CPU per minute by part, for the record the fleet reads.

The platform reports a cell's CPU as one number. Only the cell can say how much of it Home, the
node, the resume layer and this supervisor spent, how much went to everything else in its cgroup,
and how much the host took (steal). Set beside the platform's own series for the same minute, the
difference is what ran outside the cell's cgroup; the network counters let a reader set that minute's
traffic against its CPU.
"""

from __future__ import annotations

import os
import time
from collections.abc import Callable, Mapping
from dataclasses import dataclass

from .policy_monitor import CGROUP_CPU_STATS, PROC_STAT, host_steal

WINDOW_NS = 60 * 1_000_000_000
PARTS = ("home", "node", "resume", "supervisor")


def _ticks_per_second() -> int:
    try:
        return int(os.sysconf("SC_CLK_TCK")) or 100
    except (AttributeError, OSError, ValueError):
        return 100


def process_cpu(pid: int, proc_root: str = "/proc") -> tuple[int, int] | None:
    """A process's start (clock ticks after boot) and its own CPU in ms, user plus system.

    Only utime and stime (fields 14 and 15): cutime and cstime would add the children it has
    reaped, so a restarted Home's whole life would land on the supervisor that reaped it.
    """
    try:
        with open(f"{proc_root}/{pid}/stat", encoding="ascii") as stat:
            text = stat.read()
        # The command name is in parentheses and may hold spaces; fields count from after it.
        fields = text[text.rindex(")") + 2 :].split()
        ticks = int(fields[11]) + int(fields[12])
        return int(fields[19]), ticks * 1000 // _ticks_per_second()
    except (OSError, ValueError, IndexError):
        return None


def cgroup_cpu(paths: tuple[str, ...] = CGROUP_CPU_STATS) -> tuple[int, int] | None:
    """The cell's user and system CPU in ms, as its cgroup (v2) charges them."""
    for path in paths:
        try:
            with open(path, encoding="ascii") as stat:
                values = dict(line.split(None, 1) for line in stat if len(line.split()) == 2)
            return int(values["user_usec"]) // 1000, int(values["system_usec"]) // 1000
        except (OSError, ValueError, KeyError):
            continue
    return None


def net_counters(path: str = "/proc/net/dev") -> tuple[int, int, int, int] | None:
    """Bytes and packets received and sent by the cell's interfaces, loopback left out: the
    traffic that leaves the cell, which the platform carries."""
    try:
        with open(path, encoding="ascii") as dev:
            lines = dev.read().splitlines()[2:]
        rx_bytes = rx_packets = tx_bytes = tx_packets = 0
        for line in lines:
            name, _, counters = line.partition(":")
            if name.strip() == "lo":
                continue
            fields = counters.split()
            rx_bytes += int(fields[0])
            rx_packets += int(fields[1])
            tx_bytes += int(fields[8])
            tx_packets += int(fields[9])
        return rx_bytes, rx_packets, tx_bytes, tx_packets
    except (OSError, ValueError, IndexError):
        return None


@dataclass(frozen=True)
class _Sample:
    at_ns: int
    processes: Mapping[str, tuple[int, int, int]]
    """part -> (pid, start ticks, cpu ms)"""
    cgroup: tuple[int, int]
    steal: tuple[int, int]
    net: tuple[int, int, int, int]


class CpuMinute:
    """Keeps one window open and closes it when a minute has passed.

    `tick` is called every few seconds with the live pids; it returns the closed window's record,
    or None. It reads its sources only when a window opens or closes, about once a minute. A
    process first seen inside a window, or replaced by a new one, counts from the next window: its
    CPU until then stays in the cgroup total and so in other_ms. The record is made only when every
    source was readable at both ends; otherwise a new window opens one window later, so an
    unreadable source is tried once a window, not on every tick.
    """

    def __init__(
        self,
        *,
        window_ns: int = WINDOW_NS,
        monotonic_ns: Callable[[], int] = time.monotonic_ns,
        read_process: Callable[[int], tuple[int, int] | None] = process_cpu,
        read_cgroup: Callable[[], tuple[int, int] | None] = cgroup_cpu,
        read_steal: Callable[[], tuple[int, int] | None] = lambda: host_steal(PROC_STAT),
        read_net: Callable[[], tuple[int, int, int, int] | None] = net_counters,
    ) -> None:
        self._window_ns = window_ns
        self._monotonic_ns = monotonic_ns
        self._read_process = read_process
        self._read_cgroup = read_cgroup
        self._read_steal = read_steal
        self._read_net = read_net
        self._start: _Sample | None = None
        self._retry_ns: int | None = None
        self._windows = 0

    def _sample(self, pids: Mapping[str, int | None]) -> _Sample | None:
        cgroup = self._read_cgroup()
        steal = self._read_steal()
        net = self._read_net()
        if cgroup is None or steal is None or net is None:
            return None
        processes: dict[str, tuple[int, int, int]] = {}
        for part in PARTS:
            pid = pids.get(part)
            reading = None if pid is None else self._read_process(pid)
            if pid is not None and reading is not None:
                processes[part] = (pid, reading[0], reading[1])
        return _Sample(self._monotonic_ns(), processes, cgroup, steal, net)

    def tick(self, pids: Mapping[str, int | None]) -> dict[str, int] | None:
        now = self._monotonic_ns()
        start = self._start
        if start is not None and now - start.at_ns < self._window_ns:
            return None
        if start is None and self._retry_ns is not None and now < self._retry_ns:
            return None
        sample = self._sample(pids)
        self._start = sample
        self._retry_ns = None if sample is not None else now + self._window_ns
        if sample is None or start is None:
            return None
        parts: dict[str, int] = {}
        for part in PARTS:
            before, after = start.processes.get(part), sample.processes.get(part)
            same = before is not None and after is not None and before[:2] == after[:2]
            parts[part] = max(0, after[2] - before[2]) if same and after and before else 0
        user = max(0, sample.cgroup[0] - start.cgroup[0])
        system = max(0, sample.cgroup[1] - start.cgroup[1])
        self._windows += 1
        return {
            "home_ms": parts["home"],
            "node_ms": parts["node"],
            "resume_ms": parts["resume"],
            "supervisor_ms": parts["supervisor"],
            # Process ticks are 10 ms coarse against the cgroup's microseconds: never below zero.
            "other_ms": max(0, user + system - sum(parts.values())),
            "cgroup_user_ms": user,
            "cgroup_system_ms": system,
            "steal_ms": max(0, sample.steal[0] - start.steal[0]),
            "cpus": sample.steal[1],
            "net_rx_bytes": max(0, sample.net[0] - start.net[0]),
            "net_rx_packets": max(0, sample.net[1] - start.net[1]),
            "net_tx_bytes": max(0, sample.net[2] - start.net[2]),
            "net_tx_packets": max(0, sample.net[3] - start.net[3]),
            "wall_ms": (sample.at_ns - start.at_ns) // 1_000_000,
            "window": self._windows,
        }
