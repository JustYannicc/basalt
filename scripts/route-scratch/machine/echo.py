"""The stand-in model provider on the scratch machine, and the control that reads who called it.

  python3 echo.py serve --port PORT [--control SOCKET] [--handshake-seconds 10]
  python3 echo.py ctl [--control SOCKET] <verb> [<argument> ...]

It answers in the provider's Messages shape and keeps, in memory only, how many requests and bare
handshakes each source address made in each case. It prints and logs no address: the run reads
counts and comparisons through the control socket, which is never on TCP.
"""

import argparse
import asyncio
import json
import logging
import os
import re
import signal
import sys

CONTROL = "/home/user/route-scratch/echo.sock"
CLASSES = ("exit", "gateway")
VERBS = ("ping", "mark", "learn", "verdict", "same", "disjoint")
CASE = re.compile(r"[a-z0-9-]{1,40}")
REQUEST_LINE = re.compile(rb"(GET|HEAD|POST|PUT|PATCH|DELETE|OPTIONS) (/[!-~]*) HTTP/1\.([01])\r?\n")
MAX_LINE = 8192
MAX_HEADERS = 100
MAX_BODY = 1 << 20
MAX_BULK = 50 * 1024 * 1024
MAX_CONNECTIONS = 1024
MAX_IDLE_MODEL_SECONDS = 3600
# A kept-alive connection waits this long for its next request, as common proxies' pools expect.
IDLE_SECONDS = 75
READ_SECONDS = 30
DELTA_SECONDS = 0.05
# Proxies drop a stream that is silent for about a minute; a comment every 15 s keeps it open.
PING_SECONDS = 15
REASONS = {200: "OK", 400: "Bad Request", 404: "Not Found", 413: "Content Too Large", 414: "URI Too Long"}
# Python before 3.11 has its own asyncio timeout class.
TIMEOUTS = (asyncio.TimeoutError, TimeoutError)


class Records:
    """Counts per case and source, and the class each learned source belongs to."""

    def __init__(self):
        self.case = None
        self.requests = {}  # (case, source, path class) -> count
        self.handshakes = {}  # (case, source) -> count
        self.classes = {}  # source -> class

    def request(self, source, path_class):
        # A request belongs to the case active when its request line arrived, whatever the
        # connection carried before: a proxy reuses one connection across cases.
        if self.case is not None:
            key = (self.case, source, path_class)
            self.requests[key] = self.requests.get(key, 0) + 1

    def handshake(self, case, source):
        if case is not None:
            self.handshakes[(case, source)] = self.handshakes.get((case, source), 0) + 1

    def _sources(self, case):
        found = {source for (seen, source, _) in self.requests if seen == case}
        return found | {source for (seen, source) in self.handshakes if seen == case}

    def _callers(self, case):
        # A class is learned only from requests to the run's own paths: a scanner's stray or a
        # bare handshake in the same window must not become the exit or the gateway.
        return {source for (seen, source, kind) in self.requests if seen == case and kind != "other"}

    def _verdict(self, case):
        requests = {"exit": 0, "gateway": 0, "other": 0}
        handshakes = dict(requests)
        # The port is open to the internet: a scanner's request to a path the run never calls is a
        # stray, reported on its own, so it can't fail a case. Every path the route carries counts.
        strays = dict(requests)
        for (seen, source, kind), count in self.requests.items():
            if seen == case:
                (strays if kind == "other" else requests)[self.classes.get(source, "other")] += count
        for (seen, source), count in self.handshakes.items():
            if seen == case:
                handshakes[self.classes.get(source, "other")] += count
        known = set(self.classes.values())
        return {"case": case, "requests": requests, "handshakes": handshakes, "strays": strays,
                "classesKnown": [name for name in CLASSES if name in known]}

    def control(self, verb, args):
        named = args[-2:] if verb == "same" else args[-1:]
        cases = all(isinstance(arg, str) and CASE.fullmatch(arg) for arg in named)
        if verb == "ping" and not args:
            return {"ok": True}
        if verb == "mark" and len(args) == 1 and cases:
            self.case = args[0]
            return {"ok": True, "case": args[0]}
        if verb == "learn" and len(args) == 2 and args[0] in CLASSES and cases:
            sources = self._callers(args[1])
            if any(self.classes.get(source, args[0]) != args[0] for source in sources):
                return {"error": "class_conflict"}
            for source in sources:
                self.classes[source] = args[0]
            return {"ok": True, "class": args[0], "case": args[1], "addresses": len(sources)}
        if verb == "verdict" and len(args) == 1 and cases:
            return self._verdict(args[0])
        if verb == "same" and len(args) == 2 and cases:
            first, second = self._sources(args[0]), self._sources(args[1])
            return {"same": len(first) == 1 and first == second}
        if verb == "disjoint" and len(args) == 2 and cases:
            first, second = self._sources(args[0]), self._sources(args[1])
            return {"disjoint": bool(first) and bool(second) and not (first & second)}
        return {"error": "bad_arguments" if verb in VERBS else "unknown_verb"}


def path_class(path):
    # The node adds query parameters (such as `?beta=true`) to the provider's own paths.
    path = path.split("?", 1)[0]
    if path == "/v1/messages":
        return "messages"
    if path.startswith("/ref/"):
        return "ref"
    if path.startswith("/bulk/"):
        return "bulk"
    return "other"


def left(deadline):
    remaining = deadline - asyncio.get_running_loop().time()
    if remaining <= 0:
        raise asyncio.TimeoutError
    return remaining


async def line_before(reader, deadline):
    # A deadline for the whole line, so a trickle of bytes can't outlast it.
    return await asyncio.wait_for(reader.readuntil(b"\n"), left(deadline))


async def read_headers(reader, deadline):
    headers = {}
    for _ in range(MAX_HEADERS):
        line = await line_before(reader, deadline)
        if line in (b"\r\n", b"\n"):
            return headers
        name, separator, value = line.decode("latin-1").partition(":")
        if not separator:
            raise ValueError("header")
        headers[name.strip().lower()] = value.strip()
    raise ValueError("headers")


async def read_body(reader, writer, headers, deadline):
    if headers.get("expect", "").lower() == "100-continue":
        writer.write(b"HTTP/1.1 100 Continue\r\n\r\n")
    if "chunked" in headers.get("transfer-encoding", "").lower():
        body = b""
        while True:
            size = int((await line_before(reader, deadline)).split(b";")[0].strip(), 16)
            if size == 0:
                while await line_before(reader, deadline) not in (b"\r\n", b"\n"):
                    pass
                return body
            body += await asyncio.wait_for(reader.readexactly(size), left(deadline))
            await line_before(reader, deadline)
            if len(body) > MAX_BODY:
                raise OverflowError
    length = int(headers.get("content-length") or "0")
    if length < 0 or length > MAX_BODY:
        raise OverflowError
    return await asyncio.wait_for(reader.readexactly(length), left(deadline))


class Reply:
    def __init__(self, writer):
        self.writer = writer

    async def write(self, data):
        self.writer.write(data)
        await asyncio.wait_for(self.writer.drain(), READ_SECONDS)

    async def head(self, status, fields, keep):
        lines = [f"HTTP/1.1 {status} {REASONS[status]}", *fields, f"Connection: {'keep-alive' if keep else 'close'}"]
        await self.write(("\r\n".join(lines) + "\r\n\r\n").encode())

    async def send(self, status, body, content_type="application/json", keep=True, head=False):
        await self.head(status, [f"Content-Type: {content_type}", f"Content-Length: {len(body)}"], keep)
        if not head:
            await self.write(body)
        return keep

    async def error(self, status, kind, keep=True, head=False):
        body = json.dumps({"type": "error", "error": {"type": kind, "message": kind.replace("_", " ")}})
        return await self.send(status, body.encode(), keep=keep, head=head)


def message(model, text, stop_reason="end_turn"):
    return {"id": "msg_scratch", "type": "message", "role": "assistant", "model": model,
            "content": [{"type": "text", "text": text}] if text is not None else [],
            "stop_reason": stop_reason, "stop_sequence": None,
            "usage": {"input_tokens": 1, "output_tokens": 1}}


async def stream(reply, model, deltas, idle_seconds, keep):
    await reply.head(200, ["Content-Type: text/event-stream", "Cache-Control: no-cache",
                           "Transfer-Encoding: chunked"], keep)

    async def chunk(text):
        data = text.encode()
        await reply.write(b"%x\r\n" % len(data) + data + b"\r\n")

    async def event(name, data):
        await chunk(f"event: {name}\ndata: {json.dumps({'type': name, **data}, separators=(',', ':'))}\n\n")

    async def delta(text):
        await event("content_block_delta", {"index": 0, "delta": {"type": "text_delta", "text": text}})

    await event("message_start", {"message": message(model, None, None)})
    await event("content_block_start", {"index": 0, "content_block": {"type": "text", "text": ""}})
    for index in range(deltas):
        if index:
            await asyncio.sleep(DELTA_SECONDS)
        await delta(f"{index + 1} ")
    if idle_seconds:
        loop = asyncio.get_running_loop()
        end = loop.time() + idle_seconds
        while end - loop.time() > 0:
            await asyncio.sleep(min(PING_SECONDS, end - loop.time()))
            if end - loop.time() > 0:
                await chunk(": ping\n\n")
        await delta("done")
    await event("content_block_stop", {"index": 0})
    await event("message_delta", {"delta": {"stop_reason": "end_turn", "stop_sequence": None},
                                  "usage": {"output_tokens": deltas + (1 if idle_seconds else 0)}})
    await event("message_stop", {})
    await reply.write(b"0\r\n\r\n")
    return keep


async def messages(reply, body, keep):
    try:
        request = json.loads(body)
    except ValueError:
        return await reply.error(400, "invalid_request_error", keep)
    model = request.get("model") if isinstance(request, dict) else None
    if model == "scratch-plain":
        return await reply.send(200, json.dumps(message(model, "ok")).encode(), keep=keep)
    idle = re.fullmatch(r"scratch-idle-([0-9]{1,4})", model) if isinstance(model, str) else None
    if model == "scratch-sse-60":
        deltas, idle_seconds = 60, 0
    elif idle and 1 <= int(idle.group(1)) <= MAX_IDLE_MODEL_SECONDS:
        deltas, idle_seconds = 1, int(idle.group(1))
    else:
        return await reply.error(404, "not_found_error", keep)
    if request.get("stream") is not True:
        return await reply.error(400, "invalid_request_error", keep)
    return await stream(reply, model, deltas, idle_seconds, keep)


async def respond(reply, method, path, body, keep):
    if method == "GET" and re.fullmatch(r"/ref/[a-z0-9-]{1,40}", path):
        return await reply.send(200, b"ok\n", "text/plain", keep)
    sized = re.fullmatch(r"/bulk/([0-9]{1,9})", path) if method == "GET" else None
    if sized and int(sized.group(1)) <= MAX_BULK:
        size = int(sized.group(1))
        await reply.head(200, ["Content-Type: application/octet-stream", f"Content-Length: {size}"], keep)
        block = bytes(65536)
        while size > 0:
            await reply.write(block[: min(size, len(block))])
            size -= len(block)
        return keep
    if method == "POST" and path == "/v1/messages":
        return await messages(reply, body, keep)
    return await reply.error(404, "not_found_error", keep, head=method == "HEAD")


class Echo:
    def __init__(self, handshake_seconds):
        self.records = Records()
        self.handshake_seconds = handshake_seconds
        self.open = 0
        # Kept-alive connections waiting for their next request. A new case closes them, so a pipe
        # opened in one case (through the exit, or direct) never carries the next case's calls:
        # every case's calls open fresh connections, which the gateway checks one by one.
        self.idle = set()

    async def connection(self, reader, writer):
        peer = writer.get_extra_info("peername")
        source = str(peer[0]).lower() if peer else "unknown"
        opened_in = self.records.case
        served = 0
        reply = Reply(writer)
        self.open += 1
        try:
            if self.open > MAX_CONNECTIONS:
                return
            loop = asyncio.get_running_loop()
            deadline = loop.time() + self.handshake_seconds
            while True:
                if served:
                    self.idle.add(writer)
                try:
                    line = await line_before(reader, deadline)
                except asyncio.LimitOverrunError:
                    await reply.send(414, b"", keep=False)
                    return
                finally:
                    self.idle.discard(writer)
                matched = REQUEST_LINE.fullmatch(line)
                if not matched:
                    await reply.send(400, b"", keep=False)
                    return
                method, target = matched.group(1).decode(), matched.group(2).decode()
                path = target.split("?", 1)[0]
                self.records.request(source, path_class(path))
                served += 1
                read_until = loop.time() + READ_SECONDS
                headers = await read_headers(reader, read_until)
                connection = headers.get("connection", "").lower()
                keep = "close" not in connection if matched.group(3) == b"1" else "keep-alive" in connection
                try:
                    body = await read_body(reader, writer, headers, read_until)
                except OverflowError:
                    await reply.send(413, b"", keep=False)
                    return
                if not await respond(reply, method, path, body, keep):
                    return
                deadline = loop.time() + IDLE_SECONDS
        except (OSError, EOFError, ValueError, asyncio.IncompleteReadError, asyncio.LimitOverrunError, *TIMEOUTS):
            pass
        finally:
            # A connection that carried no request line, whether closed or timed out, is a
            # handshake of the case active when it opened.
            if served == 0:
                self.records.handshake(opened_in, source)
            self.open -= 1
            self.idle.discard(writer)
            writer.close()

    async def control(self, reader, writer):
        try:
            request = json.loads(await asyncio.wait_for(reader.readline(), 5))
            verb, args = request.get("verb"), request.get("args")
            if not isinstance(verb, str) or not isinstance(args, list) or len(args) > 2:
                reply = {"error": "bad_request"}
            else:
                reply = self.records.control(verb, args)
                if verb == "mark" and reply.get("ok") is True:
                    for idle in list(self.idle):
                        idle.close()
            writer.write((json.dumps(reply) + "\n").encode())
            await asyncio.wait_for(writer.drain(), 5)
        except (OSError, ValueError, AttributeError, *TIMEOUTS):
            pass
        finally:
            writer.close()


def quiet(kind):
    # A traceback or a transport's description might quote an address; only a type is printed.
    sys.stderr.write(f"echo: {kind.__name__}\n")


async def serve_forever(options):
    loop = asyncio.get_running_loop()
    loop.set_exception_handler(lambda _, context: quiet(type(context.get("exception"))))
    echo = Echo(options.handshake_seconds)
    try:
        server = await asyncio.start_server(echo.connection, ["0.0.0.0", "::"], options.port, limit=MAX_LINE)
    except OSError:
        # A host without IPv6 still serves IPv4.
        server = await asyncio.start_server(echo.connection, "0.0.0.0", options.port, limit=MAX_LINE)
    try:
        os.unlink(options.control)
    except FileNotFoundError:
        pass
    previous = os.umask(0o177)
    try:
        control = await asyncio.start_unix_server(echo.control, path=options.control)
    finally:
        os.umask(previous)
    async with server, control:
        await asyncio.Event().wait()


def serve(argv):
    parser = argparse.ArgumentParser(prog="echo.py serve")
    parser.add_argument("--port", type=int, required=True)
    parser.add_argument("--control", default=CONTROL)
    parser.add_argument("--handshake-seconds", type=float, default=10.0)
    options = parser.parse_args(argv)
    logging.getLogger("asyncio").disabled = True
    sys.excepthook = lambda kind, value, trace: quiet(kind)
    # As a container's first process it has no default signal handling; a stop must still end it.
    signal.signal(signal.SIGTERM, lambda *_: os._exit(0))
    asyncio.run(serve_forever(options))


async def ask(path, verb, args):
    reader, writer = await asyncio.wait_for(asyncio.open_unix_connection(path), 10)
    try:
        writer.write((json.dumps({"verb": verb, "args": args}) + "\n").encode())
        await asyncio.wait_for(writer.drain(), 10)
        return json.loads(await asyncio.wait_for(reader.readline(), 10))
    finally:
        writer.close()


def ctl(argv):
    parser = argparse.ArgumentParser(prog="echoctl")
    parser.add_argument("--control", default=CONTROL)
    parser.add_argument("verb")
    parser.add_argument("args", nargs="*")
    options = parser.parse_args(argv)
    try:
        reply = asyncio.run(ask(options.control, options.verb, options.args))
    except (OSError, ValueError, *TIMEOUTS):
        reply = {"error": "echo_unreachable"}
    print(json.dumps(reply))
    return 1 if not isinstance(reply, dict) or "error" in reply else 0


def main(argv):
    if argv[:1] == ["serve"]:
        return serve(argv[1:])
    if argv[:1] == ["ctl"]:
        return ctl(argv[1:])
    sys.stderr.write(__doc__)
    return 2


if __name__ == "__main__":
    sys.exit(main(sys.argv[1:]))
