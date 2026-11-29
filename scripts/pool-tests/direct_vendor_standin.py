"""The vendor for the route confirmation test, reached directly; never in the pool image.

The route stand-in (containers/pool/route_standin_test.py) reaches its vendor only through a
route and answers NXDOMAIN for every name. A direct sign-in needs the token host itself, so this
serves the same vendor on 443 and is the pool's DNS: the token host resolves here, every other
name is NXDOMAIN and recorded. Each authorization code is its own account, so sign-ins with new
codes are new credentials and a repeated code is a re-sign-in of the same one.

Run as ``python3 -I direct_vendor_standin.py <vendor-cert-dir>`` with route_standin_test.py
mounted beside it at /standin.
"""

from __future__ import annotations

import json
import socket
import ssl
import sys
import threading
from http.server import ThreadingHTTPServer
from urllib.parse import parse_qs

sys.path.insert(0, "/standin")
import route_standin_test as standin  # noqa: E402

TOKEN_HOST = "api.anthropic.com"
ACCOUNTS: dict[int, str] = {}
original_token_answer = standin.token_answer


def account_token_answer(records, issued, raw):
    """The route stand-in's token endpoint, with the account named by the authorization code."""
    try:
        payload = json.loads(raw or b"{}")
    except ValueError:
        payload = {key: values[0] for key, values in parse_qs(raw.decode("latin-1")).items()}
    if not isinstance(payload, dict):
        payload = {}
    status, value = original_token_answer(records, issued, raw)
    if status != 200:
        return status, value
    n = int(str(value["access_token"]).rsplit("-", 1)[1])
    if payload.get("grant_type") == "authorization_code":
        account = f"account-{payload.get('code')}"
    else:
        previous = str(payload.get("refresh_token", "")).rsplit("-", 1)[-1]
        account = ACCOUNTS.get(int(previous)) if previous.isdigit() else None
        account = account or "account-unknown"
    ACCOUNTS[n] = account
    value["account"] = {"uuid": account, "email_address": f"{account}@example.test"}
    return status, value


standin.token_answer = account_token_answer


def own_address() -> bytes:
    return socket.inet_aton(socket.gethostbyname(socket.gethostname()))


def dns(records) -> None:
    server = socket.socket(socket.AF_INET, socket.SOCK_DGRAM)
    server.bind(("0.0.0.0", 53))
    address = own_address()
    while True:
        query, client = server.recvfrom(512)
        labels, offset = [], 12
        while offset < len(query) and query[offset]:
            size = query[offset]
            labels.append(query[offset + 1:offset + 1 + size].decode("ascii", "replace"))
            offset += size + 1
        name = ".".join(labels)
        question = query[12:offset + 5]
        kind = int.from_bytes(query[offset + 1:offset + 3], "big")
        records.add("dns", name)
        if name.lower() != TOKEN_HOST:
            # NXDOMAIN, echoing the question.
            server.sendto(query[:2] + b"\x81\x83" + query[4:6] + b"\x00" * 6 + question, client)
        elif kind == 1:
            answer = b"\xc0\x0c\x00\x01\x00\x01\x00\x00\x00\x3c\x00\x04" + address
            server.sendto(query[:2] + b"\x81\x80" + query[4:6] + b"\x00\x01\x00\x00\x00\x00" + question + answer, client)
        else:
            # The name exists, with no record of this type (AAAA): no answer, not NXDOMAIN.
            server.sendto(query[:2] + b"\x81\x80" + query[4:6] + b"\x00" * 6 + question, client)


def serve_vendor(records, directory: str) -> None:
    context = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    context.load_cert_chain(f"{directory}/vendor.pem", f"{directory}/vendor-key.pem")
    # Home's Claude client speaks only HTTP/2.
    context.set_alpn_protocols(["h2", "http/1.1"])
    listener = socket.create_server(("0.0.0.0", 443), backlog=64)
    issued = {"count": 0}

    def serve(client: socket.socket) -> None:
        try:
            with context.wrap_socket(client, server_side=True) as connection:
                if connection.selected_alpn_protocol() == "h2":
                    standin.h2_vendor(connection, records, issued)
                else:
                    standin.http1_vendor(connection, records, issued)
        except (OSError, EOFError):
            pass

    while True:
        client, _ = listener.accept()
        threading.Thread(target=serve, args=(client,), daemon=True).start()


def main() -> None:
    records = standin.Records()
    threading.Thread(target=dns, args=(records,), daemon=True).start()
    threading.Thread(target=serve_vendor, args=(records, sys.argv[1]), daemon=True).start()
    print("DIRECT_VENDOR_READY", flush=True)
    ThreadingHTTPServer(("0.0.0.0", 9090), standin.control_handler(records)).serve_forever()


if __name__ == "__main__":
    main()
