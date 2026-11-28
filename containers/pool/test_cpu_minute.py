"""The per-minute CPU record: its window arithmetic, its closed shape, and how /ready carries it."""

from __future__ import annotations

import tempfile
import unittest
from pathlib import Path

from .cpu_minute import CpuMinute, cgroup_cpu, net_counters, process_cpu
from .readiness import Readiness

SECOND = 1_000_000_000
KEYS = {
    "home_ms",
    "node_ms",
    "resume_ms",
    "supervisor_ms",
    "other_ms",
    "cgroup_user_ms",
    "cgroup_system_ms",
    "steal_ms",
    "cpus",
    "net_rx_bytes",
    "net_rx_packets",
    "net_tx_bytes",
    "net_tx_packets",
    "wall_ms",
    "window",
}


class Cell:
    """A cell whose clock, processes, cgroup and steal the test moves by hand."""

    def __init__(self) -> None:
        self.now = 1_000 * SECOND
        # pid -> (start ticks, cpu ms)
        self.processes: dict[int, tuple[int, int]] = {11: (500, 1_000), 12: (510, 2_000), 13: (520, 0), 14: (100, 300)}
        self.cgroup: tuple[int, int] | None = (5_000, 1_000)
        self.steal: tuple[int, int] | None = (400, 1)
        self.net: tuple[int, int, int, int] | None = (10_000, 100, 20_000, 120)
        self.minute = CpuMinute(
            monotonic_ns=lambda: self.now,
            read_process=lambda pid: self.processes.get(pid),
            read_cgroup=lambda: self.cgroup,
            read_steal=lambda: self.steal,
            read_net=lambda: self.net,
        )

    def tick(self, pids: dict[str, int | None] | None = None) -> dict[str, int] | None:
        return self.minute.tick(pids or {"home": 11, "node": 12, "resume": 13, "supervisor": 14})

    def spend(self, pid: int, ms: int) -> None:
        start, cpu = self.processes[pid]
        self.processes[pid] = (start, cpu + ms)


class WindowTests(unittest.TestCase):
    def test_absent_until_the_first_complete_minute(self) -> None:
        cell = Cell()
        self.assertIsNone(cell.tick())
        for _ in range(29):
            cell.now += 2 * SECOND
            self.assertIsNone(cell.tick())

    def test_a_minute_by_part_with_the_rest_of_the_cgroup_as_other(self) -> None:
        cell = Cell()
        cell.tick()
        cell.now += 60 * SECOND
        for pid, ms in ((11, 2_500), (12, 9_000), (13, 1_200), (14, 800)):
            cell.spend(pid, ms)
        cell.cgroup = (5_000 + 12_000, 1_000 + 3_000)
        cell.steal = (400 + 700, 1)
        cell.net = (10_000 + 64_000, 100 + 800, 20_000 + 512_000, 120 + 900)
        record = cell.tick()
        self.assertEqual(
            record,
            {
                "home_ms": 2_500,
                "node_ms": 9_000,
                "resume_ms": 1_200,
                "supervisor_ms": 800,
                "other_ms": 15_000 - 13_500,
                "cgroup_user_ms": 12_000,
                "cgroup_system_ms": 3_000,
                "steal_ms": 700,
                "cpus": 1,
                "net_rx_bytes": 64_000,
                "net_rx_packets": 800,
                "net_tx_bytes": 512_000,
                "net_tx_packets": 900,
                "wall_ms": 60_000,
                "window": 1,
            },
        )

    def test_windows_count_up_and_each_starts_where_the_last_ended(self) -> None:
        cell = Cell()
        cell.tick()
        windows = []
        for _ in range(3):
            cell.now += 61 * SECOND
            cell.spend(11, 100)
            cell.cgroup = (cell.cgroup[0] + 100, cell.cgroup[1])
            windows.append(cell.tick())
        self.assertEqual([w["window"] for w in windows], [1, 2, 3])
        self.assertEqual([w["home_ms"] for w in windows], [100, 100, 100])

    def test_a_child_replaced_mid_minute_counts_from_the_next_window(self) -> None:
        cell = Cell()
        cell.tick()
        cell.now += 30 * SECOND
        # Home restarts: a new pid and start; its first half minute stays in the cgroup's total.
        # The new process's total starts above the old one's, so counting it against its
        # predecessor would show.
        del cell.processes[11]
        cell.processes[21] = (9_000, 1_400)
        cell.cgroup = (cell.cgroup[0] + 900, cell.cgroup[1])
        pids = {"home": 21, "node": 12, "resume": 13, "supervisor": 14}
        self.assertIsNone(cell.tick(pids))
        cell.now += 30 * SECOND
        cell.spend(21, 300)
        cell.cgroup = (cell.cgroup[0] + 300, cell.cgroup[1])
        record = cell.tick(pids)
        self.assertEqual(record["home_ms"], 0)
        self.assertEqual(record["other_ms"], 1_200)
        cell.now += 60 * SECOND
        cell.spend(21, 250)
        cell.cgroup = (cell.cgroup[0] + 250, cell.cgroup[1])
        self.assertEqual(cell.tick(pids)["home_ms"], 250)

    def test_a_reused_pid_with_a_new_start_counts_from_the_next_window(self) -> None:
        cell = Cell()
        cell.tick()
        cell.now += 30 * SECOND
        cell.processes[11] = (9_000, 1_400)
        cell.cgroup = (cell.cgroup[0] + 900, cell.cgroup[1])
        self.assertIsNone(cell.tick())
        cell.now += 30 * SECOND
        record = cell.tick()
        self.assertEqual((record["home_ms"], record["other_ms"]), (0, 900))
        cell.now += 60 * SECOND
        cell.spend(11, 250)
        cell.cgroup = (cell.cgroup[0] + 250, cell.cgroup[1])
        self.assertEqual(cell.tick()["home_ms"], 250)

    def test_an_unreadable_cgroup_or_steal_opens_the_next_window_a_window_later(self) -> None:
        cell = Cell()
        cell.tick()
        cell.now += 60 * SECOND
        cell.cgroup = None
        self.assertIsNone(cell.tick())
        cell.cgroup = (6_000, 1_000)
        cell.now += 2 * SECOND
        self.assertIsNone(cell.tick())
        cell.now += 58 * SECOND
        self.assertIsNone(cell.tick())
        cell.now += 60 * SECOND
        self.assertEqual(cell.tick()["wall_ms"], 60_000)
        cell.steal = None
        cell.now += 60 * SECOND
        self.assertIsNone(cell.tick())

    def test_sources_are_read_only_when_a_window_opens_or_closes(self) -> None:
        cell = Cell()
        reads = []
        cell.minute._read_cgroup = lambda: reads.append(cell.now) or cell.cgroup
        cell.tick()
        for _ in range(29):
            cell.now += 2 * SECOND
            cell.tick()
        cell.now += 2 * SECOND
        self.assertIsNotNone(cell.tick())
        self.assertEqual(len(reads), 2)

    def test_a_source_that_never_reads_is_tried_once_a_window(self) -> None:
        cell = Cell()
        cell.cgroup = None
        reads = []
        cell.minute._read_cgroup = lambda: reads.append(cell.now) or cell.cgroup
        for _ in range(91):
            self.assertIsNone(cell.tick())
            cell.now += 2 * SECOND
        self.assertEqual(len(reads), 4)

    def test_other_is_never_negative_against_coarse_process_ticks(self) -> None:
        cell = Cell()
        cell.tick()
        cell.now += 60 * SECOND
        cell.spend(11, 1_010)
        cell.cgroup = (cell.cgroup[0] + 1_000, cell.cgroup[1])
        self.assertEqual(cell.tick()["other_ms"], 0)

    def test_the_record_passes_the_workers_rule(self) -> None:
        cell = Cell()
        cell.tick()
        cell.now += 60 * SECOND
        record = cell.tick()
        self.assertEqual(set(record), KEYS)
        self.assertLessEqual(len(record), 16)
        for key, value in record.items():
            self.assertRegex(key, r"^[a-z][a-z0-9_]{0,31}$")
            self.assertIs(type(value), int)
            self.assertGreaterEqual(value, 0)


class ReaderTests(unittest.TestCase):
    def test_process_cpu_reads_utime_and_stime_only(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            Path(root, "42").mkdir()
            # comm with a space and a parenthesis; utime 150, stime 50, cutime 9000, cstime 9000.
            fields = ["S", "1", "42", "42", "0", "-1", "0", "0", "0", "0", "0", "150", "50", "9000", "9000"]
            fields += ["20", "0", "1", "0", "777"]
            Path(root, "42", "stat").write_text("42 (cliproxy (x) y) " + " ".join(fields) + "\n", encoding="ascii")
            start, cpu_ms = process_cpu(42, proc_root=root)
        self.assertEqual(start, 777)
        self.assertEqual(cpu_ms, 2_000)

    def test_process_cpu_is_none_for_a_gone_process(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            self.assertIsNone(process_cpu(42, proc_root=root))

    def test_net_counters_leave_out_loopback(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            dev = Path(root, "dev")
            dev.write_text(
                "Inter-|   Receive                                                |  Transmit\n"
                " face |bytes    packets errs drop fifo frame compressed multicast|bytes    packets errs drop fifo colls carrier compressed\n"
                "    lo: 9999 99 0 0 0 0 0 0 9999 99 0 0 0 0 0 0\n"
                "  eth0: 1000 10 0 0 0 0 0 0 4000 40 0 0 0 0 0 0\n"
                "  eth1: 500 5 0 0 0 0 0 0 600 6 0 0 0 0 0 0\n",
                encoding="ascii",
            )
            self.assertEqual(net_counters(str(dev)), (1_500, 15, 4_600, 46))
            self.assertIsNone(net_counters(str(Path(root, "missing"))))

    def test_cgroup_cpu_reads_user_and_system(self) -> None:
        with tempfile.TemporaryDirectory() as root:
            stat = Path(root, "cpu.stat")
            stat.write_text("usage_usec 9000000\nuser_usec 7000400\nsystem_usec 2000600\nnr_periods 3\n", encoding="ascii")
            self.assertEqual(cgroup_cpu((str(stat),)), (7_000, 2_000))
            self.assertIsNone(cgroup_cpu((str(Path(root, "missing")),)))


class ReadyTests(unittest.TestCase):
    def test_ready_carries_the_last_minute_once_there_is_one(self) -> None:
        ready = Readiness("k" * 32)
        self.assertNotIn("cpu_last_minute", ready.snapshot()[1])
        record = {key: 1 for key in KEYS}
        ready.set_cpu_minute(record)
        self.assertEqual(ready.snapshot()[1]["cpu_last_minute"], record)

    def test_ready_keeps_no_record_the_worker_would_drop(self) -> None:
        for bad in ({"home_ms": 1.5}, {"home_ms": -1}, {"home_ms": True}, {"Home": 1}, {"home_ms": {"x": 1}}, {}):
            ready = Readiness("k" * 32)
            ready.set_cpu_minute({key: 1 for key in KEYS})
            ready.set_cpu_minute(bad)
            self.assertNotIn("cpu_last_minute", ready.snapshot()[1], bad)


if __name__ == "__main__":
    unittest.main()
