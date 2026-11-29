"""The stand-in provider, run as the machine runs it: its own process, the loopback addresses as the
two callers (IPv4 plays the exit, IPv6 the gateway), and its control socket as the only reader."""

import http.client
import json
import os
import socket
import subprocess
import sys
import tempfile
import time
import unittest

ECHO = os.path.join(os.path.dirname(os.path.abspath(__file__)), "echo.py")
V4, V6 = "127.0.0.1", "::1"


def ipv6_loopback():
    try:
        with socket.socket(socket.AF_INET6, socket.SOCK_STREAM) as probe:
            probe.bind((V6, 0))
        return True
    except OSError:
        return False


def free_port():
    with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as probe:
        probe.bind((V4, 0))
        return probe.getsockname()[1]


class Echo:
    def __init__(self, handshake_seconds="0.5"):
        self.dir = tempfile.TemporaryDirectory()
        self.control = os.path.join(self.dir.name, "echo.sock")
        self.replies = []
        # A probed port can be taken by another process before the echo binds it, on a busy runner
        # above all; the echo then exits at once, and a fresh port is tried. One that runs and never
        # answers is not retried.
        printed = ""
        for _ in range(5):
            self.port = free_port()
            self.process = subprocess.Popen(
                [sys.executable, "-I", ECHO, "serve", "--port", str(self.port), "--control",
                 self.control, "--handshake-seconds", handshake_seconds],
                stdout=subprocess.PIPE, stderr=subprocess.PIPE,
            )
            deadline = time.monotonic() + 10
            while time.monotonic() < deadline and self.process.poll() is None:
                if os.path.exists(self.control) and self.ctl("ping")[0] == 0:
                    return
                time.sleep(0.05)
            exited = self.process.poll() is not None
            printed = self.end()
            if not exited:
                break
        self.dir.cleanup()
        # The echo prints type names only.
        said = printed.strip() or "nothing printed"
        raise RuntimeError(f"the echo never answered its control socket: {said}")

    def ctl(self, *args):
        done = subprocess.run(
            [sys.executable, "-I", ECHO, "ctl", "--control", self.control, *args],
            capture_output=True, text=True, timeout=10,
        )
        self.replies.append(done.stdout + done.stderr)
        lines = done.stdout.splitlines()
        return done.returncode, json.loads(lines[0]) if len(lines) == 1 else None

    def ok(self, *args):
        code, reply = self.ctl(*args)
        if code != 0:
            raise AssertionError(f"{args[0]} failed: {reply}")
        return reply

    def connection(self, host):
        return http.client.HTTPConnection(host, self.port, timeout=10)

    def get(self, host, path):
        connection = self.connection(host)
        connection.request("GET", path)
        response = connection.getresponse()
        body = response.read()
        connection.close()
        return response.status, body

    def post(self, host, body, path="/v1/messages"):
        connection = self.connection(host)
        connection.request("POST", path, body=json.dumps(body), headers={"content-type": "application/json"})
        return connection, connection.getresponse()

    def raw(self, host):
        family = socket.AF_INET6 if ":" in host else socket.AF_INET
        sock = socket.socket(family, socket.SOCK_STREAM)
        sock.settimeout(10)
        sock.connect((host, self.port))
        return sock

    def end(self):
        self.process.terminate()
        out, err = self.process.communicate(timeout=10)
        return out.decode() + err.decode()

    def stop(self):
        printed = self.end()
        self.dir.cleanup()
        return printed


def events(response):
    """The SSE event names in order, and the text of every delta."""
    names, texts, comments = [], [], 0
    while True:
        line = response.readline()
        if not line:
            return names, texts, comments
        line = line.decode().rstrip("\r\n")
        if line.startswith(":"):
            comments += 1
        elif line.startswith("event: "):
            names.append(line[len("event: "):])
        elif line.startswith("data: "):
            data = json.loads(line[len("data: "):])
            if data["type"] == "content_block_delta":
                texts.append(data["delta"]["text"])


def wait_for(predicate, seconds=5):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        value = predicate()
        if value:
            return value
        time.sleep(0.05)
    return predicate()


class EchoTest(unittest.TestCase):
    def setUp(self):
        self.echo = Echo()
        self.addCleanup(self.finish)
        self.printed = None

    def finish(self):
        if self.echo.process.poll() is None:
            self.printed = self.echo.stop()

    def learn_both(self):
        if not ipv6_loopback():
            self.skipTest("no IPv6 loopback to play the second caller")
        self.echo.ok("mark", "base-exit")
        self.assertEqual(self.echo.get(V4, "/ref/base-exit")[0], 200)
        self.assertEqual(self.echo.ok("learn", "exit", "base-exit")["addresses"], 1)
        self.echo.ok("mark", "base-gateway")
        self.assertEqual(self.echo.get(V6, "/ref/base-gateway")[0], 200)
        self.assertEqual(self.echo.ok("learn", "gateway", "base-gateway")["addresses"], 1)

    def test_requests_count_to_the_class_their_source_learned(self):
        if not ipv6_loopback():
            self.skipTest("no IPv6 loopback to play the second caller")
        self.echo.ok("mark", "base-exit")
        self.echo.get(V4, "/ref/base-exit")
        self.echo.ok("learn", "exit", "base-exit")
        self.echo.ok("mark", "routed")
        for _ in range(2):
            self.echo.get(V4, "/ref/routed")
        self.echo.get(V6, "/ref/routed")
        before = self.echo.ok("verdict", "routed")
        self.assertEqual(before, {
            "case": "routed",
            "requests": {"exit": 2, "gateway": 0, "other": 1},
            "handshakes": {"exit": 0, "gateway": 0, "other": 0},
            "strays": {"exit": 0, "gateway": 0, "other": 0},
            "classesKnown": ["exit"],
        })
        self.echo.ok("mark", "base-gateway")
        self.echo.get(V6, "/ref/base-gateway")
        self.echo.ok("learn", "gateway", "base-gateway")
        after = self.echo.ok("verdict", "routed")
        self.assertEqual(after["requests"], {"exit": 2, "gateway": 1, "other": 0})
        self.assertEqual(after["classesKnown"], ["exit", "gateway"])

    def test_a_connection_without_a_request_line_is_a_handshake(self):
        self.learn_both()
        self.echo.ok("mark", "bare")
        self.echo.raw(V4).close()
        partial = self.echo.raw(V4)
        partial.sendall(b"\x16\x03\x01\x02\x00garbage without a line end")
        partial.close()
        # The handshake limit is half a second here: a silent connection is closed and counted.
        silent = self.echo.raw(V6)
        self.assertEqual(silent.recv(1), b"")
        silent.close()
        verdict = wait_for(lambda: (v := self.echo.ok("verdict", "bare"))["handshakes"]["exit"] == 2
                           and v["handshakes"]["gateway"] == 1 and v)
        self.assertEqual(verdict["handshakes"], {"exit": 2, "gateway": 1, "other": 0})
        self.assertEqual(verdict["requests"], {"exit": 0, "gateway": 0, "other": 0})

    def test_a_malformed_line_is_no_request(self):
        self.learn_both()
        self.echo.ok("mark", "malformed")
        sock = self.echo.raw(V4)
        sock.sendall(b"NOT A REQUEST LINE\r\n\r\n")
        sock.recv(4096)
        sock.close()
        verdict = wait_for(lambda: (v := self.echo.ok("verdict", "malformed"))["handshakes"]["exit"] == 1 and v)
        self.assertEqual(verdict["requests"]["exit"], 0)

    def test_three_requests_on_one_keep_alive_connection_count_three(self):
        self.learn_both()
        self.echo.ok("mark", "kept")
        connection = self.echo.connection(V4)
        for path in ("/ref/kept", "/bulk/10", "/nothing-here"):
            connection.request("GET", path)
            connection.getresponse().read()
        connection.request("POST", "/v1/messages?beta=true", body=json.dumps({"model": "scratch-plain"}))
        self.assertEqual(connection.getresponse().status, 200)
        connection.close()
        verdict = wait_for(lambda: (v := self.echo.ok("verdict", "kept"))["requests"]["exit"] == 3 and v)
        # A provider path with a query string still counts; a path the run never calls is a stray.
        self.assertEqual(verdict["requests"], {"exit": 3, "gateway": 0, "other": 0})
        self.assertEqual(verdict["strays"], {"exit": 1, "gateway": 0, "other": 0})
        self.assertEqual(verdict["handshakes"]["exit"], 0)

    def test_a_request_counts_to_the_case_active_when_its_line_arrived(self):
        self.learn_both()
        self.echo.ok("mark", "opened")
        sock = self.echo.raw(V4)
        self.echo.ok("mark", "sent")
        sock.sendall(b"GET /ref/sent HTTP/1.1\r\nHost: echo\r\nConnection: close\r\n\r\n")
        self.assertIn(b"200", sock.recv(4096))
        sock.close()
        verdict = wait_for(lambda: (v := self.echo.ok("verdict", "sent"))["requests"]["exit"] == 1 and v)
        self.assertEqual(verdict["requests"]["exit"], 1)
        opened = self.echo.ok("verdict", "opened")
        self.assertEqual(opened["requests"]["exit"], 0)
        self.assertEqual(opened["handshakes"]["exit"], 0)

    def test_sixty_deltas_stream_about_fifty_milliseconds_apart(self):
        began = time.monotonic()
        connection, response = self.echo.post(V4, {"model": "scratch-sse-60", "stream": True, "max_tokens": 8})
        self.assertEqual(response.status, 200)
        self.assertEqual(response.getheader("content-type"), "text/event-stream")
        names, texts, _ = events(response)
        elapsed = time.monotonic() - began
        connection.close()
        self.assertEqual(names, ["message_start", "content_block_start"] + ["content_block_delta"] * 60
                         + ["content_block_stop", "message_delta", "message_stop"])
        self.assertEqual(len(texts), 60)
        self.assertGreater(elapsed, 59 * 0.05 * 0.8)

    def test_an_idle_stream_sends_one_delta_then_the_rest_after_its_seconds(self):
        began = time.monotonic()
        connection, response = self.echo.post(V4, {"model": "scratch-idle-1", "stream": True})
        names, texts, _ = events(response)
        connection.close()
        self.assertGreaterEqual(time.monotonic() - began, 1)
        self.assertEqual(len(texts), 2)
        self.assertEqual(names[-3:], ["content_block_stop", "message_delta", "message_stop"])

    def test_plain_bulk_and_everything_else(self):
        connection, response = self.echo.post(V4, {"model": "scratch-plain"})
        message = json.loads(response.read())
        connection.close()
        self.assertEqual((message["type"], message["role"], message["content"][0]["type"]),
                         ("message", "assistant", "text"))
        status, body = self.echo.get(V4, "/bulk/100000")
        self.assertEqual((status, len(body)), (200, 100000))
        self.assertEqual(self.echo.get(V4, f"/bulk/{50 * 1024 * 1024 + 1}")[0], 404)
        self.assertEqual(self.echo.get(V4, "/ref/Not_A_Case")[0], 404)
        self.assertEqual(self.echo.get(V4, "/v1/models")[0], 404)
        connection, response = self.echo.post(V4, {"model": "another-model"})
        self.assertEqual(response.status, 404)
        connection.close()
        connection, response = self.echo.post(V4, {"model": "scratch-sse-60"})
        self.assertEqual(response.status, 400, "a stream model needs stream: true")
        connection.close()

    def test_same_compares_one_source_per_case(self):
        self.learn_both()
        for case, hosts in (("a", [V4]), ("b", [V4, V4]), ("c", [V6]), ("mixed", [V4, V6])):
            self.echo.ok("mark", case)
            for host in hosts:
                self.echo.get(host, f"/ref/{case}")
        self.echo.ok("mark", "empty")
        self.assertEqual(self.echo.ok("same", "a", "b"), {"same": True})
        self.assertEqual(self.echo.ok("same", "a", "c"), {"same": False})
        self.assertEqual(self.echo.ok("same", "a", "mixed"), {"same": False})
        self.assertEqual(self.echo.ok("same", "a", "empty"), {"same": False})

    def test_disjoint_holds_only_when_both_cases_saw_callers_and_none_in_common(self):
        self.learn_both()
        for case, hosts in (("a", [V4]), ("b", [V4]), ("c", [V6]), ("mixed", [V4, V6])):
            self.echo.ok("mark", case)
            for host in hosts:
                self.echo.get(host, f"/ref/{case}")
        self.echo.ok("mark", "empty")
        self.assertEqual(self.echo.ok("disjoint", "a", "c"), {"disjoint": True})
        self.assertEqual(self.echo.ok("disjoint", "a", "b"), {"disjoint": False})
        self.assertEqual(self.echo.ok("disjoint", "mixed", "c"), {"disjoint": False})
        self.assertEqual(self.echo.ok("disjoint", "a", "empty"), {"disjoint": False})

    def test_a_request_to_a_path_the_run_never_calls_is_a_stray_not_a_request(self):
        self.echo.ok("mark", "scanned")
        self.assertEqual(self.echo.get(V4, "/")[0], 404)
        self.assertEqual(self.echo.get(V4, "/ref/scanned")[0], 200)
        verdict = self.echo.ok("verdict", "scanned")
        self.assertEqual(verdict["requests"], {"exit": 0, "gateway": 0, "other": 1})
        self.assertEqual(verdict["strays"], {"exit": 0, "gateway": 0, "other": 1})

    def test_a_new_case_closes_kept_alive_connections_waiting_for_their_next_request(self):
        self.echo.ok("mark", "first")
        connection = self.echo.connection(V4)
        connection.request("GET", "/ref/first")
        self.assertEqual(connection.getresponse().read().strip(), b"ok")
        self.echo.ok("mark", "second")
        # The pipe from the first case is gone; the second case's call must open its own.
        with self.assertRaises((http.client.HTTPException, OSError)):
            connection.request("GET", "/ref/second")
            connection.getresponse().read()
        connection.close()
        self.assertEqual(self.echo.get(V4, "/ref/second")[0], 200)
        self.assertEqual(self.echo.ok("verdict", "second")["requests"]["other"], 1)

    def test_a_class_is_learned_from_the_runs_own_paths_only(self):
        self.echo.ok("mark", "reference")
        self.assertEqual(self.echo.get(V4, "/")[0], 404)
        self.assertEqual(self.echo.ok("learn", "exit", "reference")["addresses"], 0)

    def test_a_source_learned_as_both_classes_is_refused(self):
        self.learn_both()
        self.echo.ok("mark", "again")
        self.echo.get(V4, "/ref/again")
        code, reply = self.echo.ctl("learn", "gateway", "again")
        self.assertEqual((code, reply), (1, {"error": "class_conflict"}))
        self.assertEqual(self.echo.ok("verdict", "again")["requests"]["exit"], 1)

    def test_the_control_refuses_what_it_does_not_know(self):
        for args in (("mark", "Bad_Case"), ("learn", "router", "a"), ("verdict",), ("drop", "a"),
                     ("mark", "x" * 41)):
            code, reply = self.echo.ctl(*args)
            self.assertEqual(code, 1, args)
            self.assertIn("error", reply, args)

    def test_no_address_reaches_its_output(self):
        self.learn_both()
        self.echo.ok("mark", "loud")
        self.echo.get(V4, "/ref/loud")
        self.echo.get(V6, "/nothing")
        sock = self.echo.raw(V4)
        sock.sendall(b"GET /" + b"x" * 20000 + b" HTTP/1.1\r\n")
        sock.recv(4096)
        sock.close()
        sock = self.echo.raw(V6)
        sock.sendall(b"POST /v1/messages HTTP/1.1\r\nContent-Length: 5\r\n\r\n{bad}")
        sock.recv(4096)
        sock.close()
        self.echo.ok("verdict", "loud")
        self.echo.ok("same", "loud", "base-exit")
        printed = self.echo.stop()
        for text in [printed, *self.echo.replies]:
            for address in (V4, V6, "::ffff:"):
                self.assertNotIn(address, text)


if __name__ == "__main__":
    unittest.main(verbosity=2)
