from __future__ import annotations

import ast
import base64
import hashlib
import json
import os
import pathlib
import socket
import struct
import threading
import unittest
from unittest.mock import patch

from .home_peer import HomePeers, peer_port, pipe_peer
from .home_peer_wire import CHUNK, PEER_HOST, WINDOW, PeerRefused, PeerWire
from .home_identity import HomeIdentity
from .pool_contract import cluster_yaml


def exact(connection: socket.socket, size: int) -> bytes:
    parts = bytearray()
    while len(parts) < size:
        part = connection.recv(size - len(parts))
        if not part:
            raise EOFError()
        parts.extend(part)
    return bytes(parts)


def send_frame(connection: socket.socket, opcode: int, body: bytes) -> None:
    prefix = bytes([0x80 | opcode, len(body)]) if len(body) < 126 else (
        bytes([0x80 | opcode, 126]) + struct.pack("!H", len(body))
    )
    connection.sendall(prefix + body)


def receive_client(connection: socket.socket) -> tuple[int, bytes]:
    first, second = exact(connection, 2)
    if first & 0xF0 != 0x80 or not second & 0x80:
        raise AssertionError("expected a final masked client frame")
    size = second & 127
    if size == 126:
        size = struct.unpack("!H", exact(connection, 2))[0]
    if size > CHUNK:
        raise AssertionError("client exceeded its frame budget")
    mask = exact(connection, 4)
    return first & 15, bytes(value ^ mask[index % 4] for index, value in enumerate(exact(connection, size)))


class HomePeerTests(unittest.TestCase):
    def test_fleet_homes_have_distinct_advertisements_and_database_names(self):
        configurations = []
        for ordinal in (1, 2, 128):
            with patch.dict(os.environ, {"POOL_HOME_PEER_ORDINAL": str(ordinal)}):
                identity = HomeIdentity.parse(str(ordinal))
                self.assertEqual(identity.port, 8329)
                config = cluster_yaml("postgresql://fixture@database.invalid/pool")
                self.assertIn(f"external-port: {20000 + ordinal}\n", config)
                self.assertIn("  port: 8329\n", config)
                self.assertIn(f"application_name=basalt-home-{ordinal}", config)
                self.assertIn("  max-open-conns: 6\n", config)
                configurations.append(config)
        self.assertEqual(len(set(configurations)), 3)
        self.assertEqual(HomeIdentity.parse(None).port, 8327)
        for value in ("", "0", "129", "-1", "1.0", "01", " 1", "١"):
            with self.subTest(value=value), self.assertRaises(ValueError):
                HomeIdentity.parse(value)

    def test_named_ports_preserve_legacy_without_colliding_with_actual_home(self):
        ports = [peer_port(ordinal) for ordinal in range(129)]
        self.assertEqual(ports[0], 8327)
        self.assertEqual(len(set(ports)), 129)
        self.assertNotIn(8329, ports)
        for ordinal in (-1, 129):
            with self.assertRaises(PeerRefused):
                peer_port(ordinal)

    def test_masked_wire_roundtrips_a_megabyte_and_preserves_tcp_half_close(self):
        client, backend = socket.socketpair()
        wire_client, wire_backend = socket.socketpair()
        for connection in (client, backend, wire_client, wire_backend):
            connection.settimeout(5)
            self.addCleanup(connection.close)
        payload = bytes(range(251)) * 4096
        errors: list[BaseException] = []

        def peer() -> None:
            try:
                send_frame(wire_backend, 1, json.dumps({"credit": WINDOW}).encode())
                reply_credit = 0
                pending = bytearray()
                ended = False
                while True:
                    opcode, body = receive_client(wire_backend)
                    if opcode == 1:
                        message = json.loads(body)
                        if "credit" in message:
                            reply_credit += message["credit"]
                        elif message == {"fin": True}:
                            ended = True
                    else:
                        pending.extend(body)
                        send_frame(wire_backend, 1, json.dumps({"credit": len(body)}).encode())
                    while reply_credit and pending:
                        size = min(CHUNK, reply_credit, len(pending))
                        send_frame(wire_backend, 2, bytes(pending[:size]))
                        del pending[:size]
                        reply_credit -= size
                    if ended and not pending:
                        send_frame(wire_backend, 1, b'{"fin":true}')
                        return
            except BaseException as error:
                errors.append(error)

        def upload() -> None:
            try:
                client.sendall(payload)
                client.shutdown(socket.SHUT_WR)
            except BaseException as error:
                errors.append(error)

        peer_thread = threading.Thread(target=peer)
        relay_thread = threading.Thread(target=pipe_peer, args=(backend, PeerWire(wire_client)))
        upload_thread = threading.Thread(target=upload)
        peer_thread.start()
        relay_thread.start()
        upload_thread.start()
        result = bytearray()
        while True:
            chunk = client.recv(CHUNK)
            if not chunk:
                break
            result.extend(chunk)
        upload_thread.join()
        peer_thread.join()
        relay_thread.join()
        self.assertEqual(errors, [])
        self.assertEqual(bytes(result), payload)

    def test_wire_refuses_oversized_and_fragmented_frames_before_reading_payload(self):
        for frame in (bytes([0x82, 127]), bytes([0x02, 1]), bytes([0x82, 126]) + struct.pack("!H", CHUNK + 1)):
            with self.subTest(frame=frame):
                client, server = socket.socketpair()
                self.addCleanup(server.close)
                wire = PeerWire(client)
                self.addCleanup(wire.close)
                server.sendall(frame)
                with self.assertRaises(PeerRefused):
                    wire.receive()

    def test_wire_answers_ping_without_exposing_it_as_home_bytes(self):
        client, server = socket.socketpair()
        self.addCleanup(server.close)
        wire = PeerWire(client)
        self.addCleanup(wire.close)
        send_frame(server, 9, b"heartbeat")
        send_frame(server, 2, b"home-bytes")
        self.assertEqual(wire.receive(), (2, b"home-bytes"))
        self.assertEqual(receive_client(server), (10, b"heartbeat"))


RELAYS = ("home_peer.py", "home_peer_wire.py", "route_peer.py")


def nodelay(connection: socket.socket) -> bool:
    return connection.getsockopt(socket.IPPROTO_TCP, socket.TCP_NODELAY) != 0


def called(node: ast.AST, name: str) -> bool:
    return isinstance(node, ast.Call) and (
        (isinstance(node.func, ast.Attribute) and node.func.attr == name)
        or (isinstance(node.func, ast.Name) and node.func.id == name)
    )


class ForwardingSocketTests(unittest.TestCase):
    def test_the_relay_to_its_own_home_sends_each_write_at_once(self):
        home = socket.create_server(("127.0.0.1", 0))
        listener = socket.create_server(("127.0.0.1", 0))
        for server in (home, listener):
            self.addCleanup(server.close)
        node = socket.create_connection(listener.getsockname(), timeout=10)
        local, _ = listener.accept()
        dial = socket.create_connection
        opened: list[socket.socket] = []

        def to_home(address, timeout=None):
            if address != ("127.0.0.1", 8329):
                return dial(address, timeout=timeout)
            opened.append(dial(home.getsockname(), timeout=timeout))
            return opened[-1]

        with patch("socket.create_connection", to_home):
            relay = threading.Thread(target=HomePeers(1).serve, args=(local, 1), daemon=True)
            relay.start()
            served, _ = home.accept()
        with served:
            node.sendall(b"*1\r\n$4\r\nPING\r\n")
            self.assertEqual(exact(served, 14), b"*1\r\n$4\r\nPING\r\n")
            self.assertEqual(len(opened), 1)
            self.assertEqual((nodelay(local), nodelay(opened[0])), (True, True))
        node.close()
        relay.join(5)

    def test_the_wire_to_another_cell_sends_each_write_at_once(self):
        gateway = socket.create_server(("127.0.0.1", 0))
        self.addCleanup(gateway.close)

        def upgrade() -> None:
            connection, _ = gateway.accept()
            with connection:
                request = connection.makefile("rb")
                key = next(line.split(b":", 1)[1].strip() for line in iter(request.readline, b"\r\n")
                           if line.lower().startswith(b"sec-websocket-key:"))
                accept = base64.b64encode(hashlib.sha1(key + b"258EAFA5-E914-47DA-95CA-C5AB0DC85B11").digest())
                connection.sendall(b"HTTP/1.1 101 Switching Protocols\r\nUpgrade: websocket\r\n"
                                   b"Connection: Upgrade\r\nSec-WebSocket-Accept: " + accept + b"\r\n\r\n")
                connection.recv(1)

        threading.Thread(target=upgrade, daemon=True).start()
        dial = socket.create_connection

        def to_gateway(address, timeout=None):
            return dial(gateway.getsockname() if address == (PEER_HOST, 80) else address, timeout=timeout)

        with patch("socket.create_connection", to_gateway):
            wire = PeerWire.connect(2)
        self.addCleanup(wire.close)
        self.assertTrue(nodelay(wire.connection))

    def test_every_socket_a_relay_opens_or_accepts_goes_through_forwarding(self):
        # A connect or accept added to a relay later must send each write at once too.
        here = pathlib.Path(__file__).parent
        for name in RELAYS:
            tree = ast.parse((here / name).read_text())
            nodes = list(ast.walk(tree))
            wrapped = [call.args[0] for call in nodes if called(call, "forwarding") and call.args]
            for node in nodes:
                if called(node, "create_connection"):
                    self.assertTrue(any(node is argument for argument in wrapped),
                                    f"{name}:{node.lineno} connects without forwarding()")
                if isinstance(node, ast.FunctionDef) and node.name == "serve":
                    accepted = node.args.args[1].arg
                    inside = [call.args[0] for call in ast.walk(node) if called(call, "forwarding") and call.args]
                    self.assertTrue(any(isinstance(argument, ast.Name) and argument.id == accepted for argument in inside),
                                    f"{name}:{node.lineno} serves {accepted} without forwarding()")
            accepts = sum(called(node, "accept") for node in nodes)
            serves = sum(isinstance(node, ast.FunctionDef) and node.name == "serve" for node in nodes)
            self.assertEqual(accepts, serves, f"{name}: an accepted socket that no serve() takes")


if __name__ == "__main__":
    unittest.main()
