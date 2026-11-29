import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { mkdtemp, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { test } from "node:test";
import { promisify } from "node:util";
import { isCertificate, scratchAuthority } from "./ca.ts";
import { cellModels, cellNodeConfig, cellProgram } from "./cell.ts";
import { gatewayImageContext, scratchLayers } from "./gateway-image.ts";
import { scratchRoute } from "./identity.ts";
import { applicationNames, cellName, gatewayName, machineName } from "./settings.ts";
import { socksConnect, sseCounter } from "./stage-client.ts";

const run = promisify(execFile);
const scratch = () => mkdtemp(join(tmpdir(), "route-scratch-test-"));

test("the run's CA signs a server certificate for the machine's address from the machine's CSR", async () => {
  const dir = await scratch();
  try {
    const authority = await scratchAuthority(dir);
    assert.ok(isCertificate(authority.certificate));
    // The machine's side: its own key, and only the CSR leaves it.
    await run(
      "openssl",
      [
        "req",
        "-new",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-keyout",
        "machine.key",
        "-out",
        "machine.csr",
        "-subj",
        "/CN=control",
      ],
      { cwd: dir },
    );
    const leaf = await authority.sign(
      await readFile(join(dir, "machine.csr"), "utf8"),
      "192.0.2.10",
    );
    await writeFile(join(dir, "leaf.pem"), leaf);
    await writeFile(join(dir, "root.pem"), authority.certificate);
    const verified = await run("openssl", ["verify", "-CAfile", "root.pem", "leaf.pem"], {
      cwd: dir,
    });
    assert.match(verified.stdout, /leaf\.pem: OK/u);
    const text = (
      await run("openssl", ["x509", "-in", "leaf.pem", "-noout", "-text"], { cwd: dir })
    ).stdout;
    assert.match(text, /IP Address:192\.0\.2\.10/u);
    assert.doesNotMatch(text, /DNS:/u);
    const root = (
      await run("openssl", ["x509", "-in", "root.pem", "-noout", "-text"], { cwd: dir })
    ).stdout;
    // Even a leaked key could not vouch for a real host name.
    assert.match(root, /Name Constraints: critical/u);
    assert.match(root, /DNS:route-scratch\.invalid/u);
    assert.match(root, /IP:0\.0\.0\.0\/0\.0\.0\.0/u);
    await authority.remove();
    const left = await readdir(dir);
    assert.ok(
      !left.some((name) => name.startsWith("route-scratch-ca-")),
      "the CA's directory is gone",
    );
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the CA refuses anything but a CSR and an IPv4 address, and its errors quote neither", async () => {
  const dir = await scratch();
  try {
    const authority = await scratchAuthority(dir);
    await assert.rejects(
      authority.sign("not a request", "192.0.2.10"),
      /^Error: route_scratch_ca_request_invalid$/u,
    );
    const csr = "-----BEGIN CERTIFICATE REQUEST-----\nAAAA\n-----END CERTIFICATE REQUEST-----\n";
    await assert.rejects(
      authority.sign(csr, "host.example.invalid"),
      /^Error: route_scratch_ca_address_invalid$/u,
    );
    // A request openssl cannot read fails with the step's code only.
    await assert.rejects(
      authority.sign(csr, "198.51.100.4"),
      (error: Error) =>
        error.message === "route_scratch_ca_sign_failed" && !error.message.includes("198.51"),
    );
    await authority.remove();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("the gateway context is P1's image plus the CA as its only trust root, written once", async () => {
  const dir = await scratch();
  try {
    const authority = await scratchAuthority(dir);
    const context = await gatewayImageContext(join(dir, "gateway"), authority.certificate);
    const files = (await readdir(context)).sort();
    assert.ok(
      files.includes("forwarder.py") &&
        files.includes("control.py") &&
        files.includes("scratch-ca.pem"),
    );
    assert.ok(!files.includes("e2e"), "P1's rig stays out");
    const dockerfile = await readFile(join(context, "Dockerfile"), "utf8");
    const original = await readFile(
      new URL("../../containers/route-gateway/Dockerfile", import.meta.url),
      "utf8",
    );
    assert.ok(
      dockerfile.startsWith(original.replace(/\n*$/u, "\n")),
      "P1's instructions come first, unchanged",
    );
    assert.ok(dockerfile.endsWith(scratchLayers));
    assert.equal(await readFile(join(context, "scratch-ca.pem"), "utf8"), authority.certificate);
    // A context left from another run would carry that run's CA.
    await assert.rejects(gatewayImageContext(join(dir, "gateway"), authority.certificate));
    await assert.rejects(
      gatewayImageContext(join(dir, "other"), "not a certificate"),
      /route_scratch_gateway_ca_invalid/u,
    );
    await authority.remove();
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

test("only the cell's routed credential carries the route's proxy, and both are synthetic", () => {
  const config = cellNodeConfig("http://192.0.2.10:61443");
  const [routed, direct] = config.split("  - api-key: ").slice(1);
  assert.match(
    routed!,
    new RegExp(`proxy-url: "socks5://${scratchRoute}:x@127\\.0\\.0\\.1:20990"`, "u"),
  );
  for (const alias of [cellModels.routedPlain, cellModels.routedStream, cellModels.routedIdle])
    assert.match(routed!, new RegExp(`alias: "${alias}"`, "u"));
  assert.doesNotMatch(direct!, /proxy-url/u);
  assert.match(direct!, new RegExp(`alias: "${cellModels.directPlain}"`, "u"));
  assert.match(config, /^request-retry: 0$/mu);
  assert.doesNotMatch(config, /sk-|ant-/u);
  assert.throws(() => cellNodeConfig("https://echo.example.invalid"), /cell_echo_base_invalid/u);
  // The image's own route peer, and a node with nothing else in its environment.
  assert.match(cellProgram, /from pool\.route_peer import RoutePeers/u);
  assert.match(cellProgram, /env=\{"HOME"/u);
});

test("the stage names its applications and its one machine per attempt", () => {
  assert.deepEqual(applicationNames("test-route-scratch-1"), [gatewayName("test-route-scratch-1")]);
  assert.deepEqual(applicationNames("test-route-scratch-2"), [
    gatewayName("test-route-scratch-2"),
    cellName("test-route-scratch-2"),
  ]);
  assert.equal(machineName("123456", "2"), "basalt-route-scratch-123456-2");
  for (const [id, attempt] of [
    [undefined, "1"],
    ["12", undefined],
    ["0", "1"],
    ["12x", "1"],
    ["12", "-1"],
  ])
    assert.throws(() => machineName(id, attempt), /route_scratch_run_id_missing/u);
});

test("streamed deltas are counted across chunk boundaries, and the stream ends only on message_stop", () => {
  const counter = sseCounter();
  counter.push("event: content_block_delta\ndata: {}\n\nevent: content_blo");
  counter.push("ck_delta\ndata: {}\n\n");
  assert.equal(counter.deltas, 2);
  assert.equal(counter.completed, false);
  counter.push("event: message_stop\ndata: {}\n\n");
  assert.equal(counter.completed, true);
});

test("the tunnel's CONNECT carries the echo's IPv4 and port, and refuses anything else", () => {
  assert.deepEqual([...socksConnect("192.0.2.10", 61443)], [5, 1, 0, 1, 192, 0, 2, 10, 0xf0, 0x03]);
  assert.throws(
    () => socksConnect("echo.example.invalid", 80),
    /route_scratch_echo_address_invalid/u,
  );
  assert.throws(() => socksConnect("192.0.2.300", 80), /route_scratch_echo_address_invalid/u);
});
