import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { readFileSync } from "node:fs";
import { test } from "node:test";
import { boatAgentPort, images, paths, setupScript } from "./setup.ts";

const echoPort = 18_080;
const script = setupScript({ echoPort });

/** The text a quoted heredoc in the script writes to `target`. */
const written = (target: string) => {
  const start = new RegExp(`^(?:sudo tee|cat >) ${target}[^\\n]*<<'([A-Z_]+)'$`, "mu").exec(script);
  assert.ok(start, `${target} is not written`);
  const body = script.slice(start.index + start[0].length + 1);
  return body.slice(0, body.indexOf(`\n${start[1]}\n`) + 1);
};

test("the boot script is the same text for the same port and fits Boat's limit", () => {
  assert.equal(setupScript({ echoPort }), script);
  assert.notEqual(setupScript({ echoPort: echoPort + 1 }), script);
  assert.ok(script.length < 65_536, `${script.length} characters`);
});

test("an echo port below 1024 or taken by the machine's own services is refused", () => {
  for (const port of [80, 443, 3478, boatAgentPort, 9090, 50_443, 65_536, 18_080.5, Number.NaN])
    assert.throws(() => setupScript({ echoPort: port }), String(port));
});

test("bash parses the boot script and sh parses the exit's supervisor", () => {
  const bash = spawnSync("bash", ["-n"], { input: script, encoding: "utf8" });
  assert.equal(bash.status, 0, bash.stderr);
  const sh = spawnSync("sh", ["-n"], { input: written(paths.exitEntry), encoding: "utf8" });
  assert.equal(sh.status, 0, sh.stderr);
});

test("the machine pulls exactly the three pinned images, by digest", () => {
  const pinned = script.match(/[a-z]+\/?[a-z]*(?::[a-z0-9.-]+)?@sha256:[0-9a-f]{64}/gu) ?? [];
  assert.deepEqual(
    [...new Set(pinned)].sort(),
    [images.headscale, images.python, images.tailscale].sort(),
  );
  assert.match(script, /for image in \S+ \S+ \S+; do\n {2}docker pull -q "\$image"/u);
});

test("it writes the stand-in byte for byte, and the control server's config with no address", () => {
  const echo = readFileSync(new URL("./echo.py", import.meta.url), "utf8");
  assert.equal(written(paths.echo), echo);
  const config = written(paths.config);
  assert.match(config, /^server_url: https:\/\/unset\.invalid$/mu);
  assert.match(config, /^ {4}stun_listen_addr: 0\.0\.0\.0:3478$/mu);
  assert.match(
    config,
    /^ {2}urls: \[\]$/mu,
    "the relay map must hold only the machine's own relay",
  );
});

test("the script holds no address beyond wildcards, loopback and the tailnet's own range", () => {
  const addresses = new Set(script.match(/\b\d{1,3}(?:\.\d{1,3}){3}\b/gu));
  assert.deepEqual([...addresses].sort(), ["0.0.0.0", "100.64.0.0", "127.0.0.1"]);
});

test("the host firewall drops inbound by default and opens only what the machine serves", () => {
  const table = /table inet route_scratch \{\n([\s\S]*?)\n\}\n/u.exec(script)?.[1] ?? "";
  assert.match(table, /type filter hook input priority 0; policy drop;/u);
  const opened = table.match(/^ +(?:tcp|udp) dport [^\n]+ accept$/gmu)?.map((line) => line.trim());
  assert.deepEqual(opened, [
    `tcp dport ${boatAgentPort} accept`,
    `tcp dport { 443, ${echoPort} } accept`,
    "udp dport { 3478, 41641 } accept",
  ]);
  assert.doesNotMatch(table, /dport 22\b/u);
  assert.match(
    script,
    /sudo ufw allow 443\/tcp[\s\S]*sudo ufw allow 3478\/udp[\s\S]*sudo ufw allow 41641\/udp/u,
  );
});

test("only the stand-in listens before install: neither the control server nor the exit starts at boot", () => {
  assert.doesNotMatch(
    script,
    new RegExp(`${images.headscale.replace(/[.*+?^${}()|[\]\\/]/gu, "\\$&")}\\s+serve`, "u"),
  );
  const runs = script.match(/docker run (?:[^\n]*\\\n)*[^\n]*/gu) ?? [];
  assert.equal(runs.length, 1);
  assert.match(runs[0]!, /--network host/u);
  assert.match(runs[0]!, new RegExp(`serve --port ${echoPort}`, "u"));
  assert.ok(
    script.trimEnd().endsWith(`echo ok > ${paths.ready}`),
    "the marker is not written last",
  );
});
