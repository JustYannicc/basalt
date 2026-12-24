import assert from "node:assert/strict";
import { test } from "node:test";
import { Redacted } from "effect";
import { BoatError, type CommandResult } from "../boat.ts";
import { MachineError, scratchMachine } from "./admin.ts";

const sandbox = "bx_admin001";
const echoPort = 18_080;
const address = "203.0.113.7";
const key = `hskey-auth-AbCdEf012345-${"Zz09_-".repeat(10)}abcd`;
const authId = "hskey-authreq-AbCdEfGhIjKlMnOpQrSt_-09";
const pem = (label: string, body: string) =>
  `-----BEGIN ${label}-----\n${body}\n-----END ${label}-----\n`;
const cert = pem("CERTIFICATE", "TUlJQ0lUSElTSVNBQ0VSVA==");
const ca = pem("CERTIFICATE", "TUlJQ0lUSElTSVNUSEVDQQ==");
const csr = pem("CERTIFICATE REQUEST", "TUlJQ1JFUVVFU1Q=");
// What headscale prints with -o json: encoding/json of its protobuf types.
const headscaleNodes = JSON.stringify([
  {
    id: 3,
    machine_key: "mkey:planted",
    node_key: "nodekey:planted",
    disco_key: "discokey:planted",
    ip_addresses: ["100.64.0.3", "fd7a:115c:a1e0::3"],
    name: "scratch-exit",
    user: { id: 1, name: "scratch" },
    given_name: "scratch-exit",
    online: true,
    approved_routes: ["0.0.0.0/0", "::/0"],
    available_routes: ["0.0.0.0/0", "::/0"],
  },
  {
    id: 4,
    machine_key: "mkey:planted2",
    ip_addresses: ["100.64.0.4"],
    name: "signalbox-route",
    given_name: "signalbox-route",
    user: { id: 1, name: "scratch" },
  },
]);
const users = JSON.stringify([{ id: 1, name: "scratch", created_at: { seconds: 1 } }]);
const verdict = {
  case: "routed",
  requests: { exit: 3, gateway: 0, other: 0 },
  handshakes: { exit: 0, gateway: 1, other: 0 },
  strays: { exit: 0, gateway: 0, other: 2 },
  classesKnown: ["exit", "gateway"],
};

type Answer = (command: string) => Partial<CommandResult> | undefined;

/** Boat's command API as the admin sees it: every command recorded, each answered by `answer`. */
function fakeBoat(answer: Answer = () => undefined) {
  const commands: string[] = [];
  const timeouts: number[] = [];
  let now = 0;
  const boat = {
    exec: async (id: string, command: string, options: { readonly timeoutSeconds: number }) => {
      assert.equal(id, sandbox);
      commands.push(command);
      timeouts.push(options.timeoutSeconds);
      return { exitCode: 0, stdout: "", stderr: "", ...answer(command) };
    },
  };
  const machine = scratchMachine(boat, sandbox, {
    echoPort,
    now: () => now,
    sleep: async (ms) => {
      now += ms;
    },
  });
  return { machine, commands, timeouts };
}

/** A machine with headscale, its user and nodes, and the echo, answering as they would. */
const healthy: Answer = (command) => {
  if (command.includes("users list -o json")) return { stdout: users };
  if (command.includes("nodes list -o json")) return { stdout: headscaleNodes };
  if (command.includes("preauthkeys create")) return { stdout: JSON.stringify({ id: 9, key }) };
  if (command.includes("openssl req -new")) return { stdout: `noise before\n${csr}` };
  if (command.includes("echoctl.py verdict")) return { stdout: `${JSON.stringify(verdict)}\n` };
  if (command.includes("echoctl.py learn"))
    return { stdout: '{"ok": true, "class": "exit", "case": "ref", "addresses": 1}\n' };
  if (command.includes("echoctl.py same")) return { stdout: '{"same": true}\n' };
  if (command.includes("echoctl.py disjoint")) return { stdout: '{"disjoint": false}\n' };
  if (command.includes("echoctl.py")) return { stdout: '{"ok": true}\n' };
  if (command.includes("/ref/")) return { stdout: "ok\n" };
  return undefined;
};

const refused = async (work: () => Promise<unknown>, what: string) => {
  await assert.rejects(work, (error: unknown) => {
    assert.ok(error instanceof MachineError, `${what}: not a MachineError`);
    assert.equal(error.code, "machine_props_refused", what);
    return true;
  });
};

test("bad names, cases, keys, login links, PEM and addresses are refused before any command", async () => {
  const { machine, commands } = fakeBoat(healthy);
  const bad: [string, () => Promise<unknown>][] = [
    ["a name with a shell character", () => machine.deleteNode("exit;reboot")],
    ["an upper-case name", () => machine.setExitRoutes("Scratch-Exit", true)],
    ["a case with a space", () => machine.echo.mark("bad case")],
    ["a case too long", () => machine.echo.verdict("x".repeat(41))],
    ["an unknown class", () => machine.echo.learn("router" as "exit", "ref")],
    ["a case with a quote", () => machine.echo.same("a", "b'c")],
    ["a short key", () => machine.exit.start(Redacted.make("hskey-auth-short"))],
    [
      "another product's key",
      () => machine.exit.start(Redacted.make(`tskey-auth-${"a".repeat(77)}`)),
    ],
    ["a key with a quote", () => machine.exit.start(Redacted.make(key.slice(0, -1) + "'"))],
    [
      "a login link to no id",
      () => machine.approve(Redacted.make("https://example.invalid/register/x")),
    ],
    ["a login text that is no link", () => machine.approve(Redacted.make(authId))],
    [
      "a certificate that is no PEM",
      () => machine.install({ cert: "hello", ca, address: Redacted.make(address) }),
    ],
    [
      "a CA with a command in it",
      () =>
        machine.install({
          cert,
          ca: pem("CERTIFICATE", "$(reboot)"),
          address: Redacted.make(address),
        }),
    ],
    ["a private address", () => machine.install({ cert, ca, address: Redacted.make("10.0.0.7") })],
    [
      "an address with a command after it",
      () => machine.install({ cert, ca, address: Redacted.make(`${address}'; reboot; '`) }),
    ],
    ["a case for the reference call", () => machine.exit.reference("Ref")],
  ];
  for (const [what, work] of bad) await refused(work, what);
  assert.deepEqual(commands, []);
  for (const options of [{ echoPort: 443 }, { echoPort: 80 }, { echoPort: 8911 }])
    assert.throws(() =>
      scratchMachine(
        { exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) },
        sandbox,
        options,
      ),
    );
  assert.throws(() =>
    scratchMachine({ exec: async () => ({ exitCode: 0, stdout: "", stderr: "" }) }, "bx_../x", {
      echoPort,
    }),
  );
});

test("a failing step throws its code and exit code, never the command, its output or its error output", async () => {
  const stdout = `PLANTED_OUT ${key} 100.64.0.3 ${address}`;
  const stderr = "PLANTED_ERR fd7a:115c:a1e0::3";
  const { machine, commands } = fakeBoat(() => ({ exitCode: 7, stdout, stderr }));
  const steps: [string, () => Promise<unknown>][] = [
    ["machine_csr_failed", () => machine.csr()],
    [
      "machine_install_failed",
      () => machine.install({ cert, ca, address: Redacted.make(address) }),
    ],
    ["machine_preauth_failed", () => machine.preauthKey()],
    [
      "machine_approve_failed",
      () => machine.approve(Redacted.make(`https://${address}/register/${authId}`)),
    ],
    ["machine_nodes_failed", () => machine.nodes()],
    ["machine_nodes_failed", () => machine.deleteNode("scratch-exit")],
    ["machine_echo_failed", () => machine.echo.mark("routed")],
    ["machine_echo_failed", () => machine.echo.verdict("routed")],
    ["machine_exit_failed", () => machine.exit.start(Redacted.make(key))],
    ["machine_exit_failed", () => machine.exit.freeze()],
    ["machine_exit_failed", () => machine.exit.relayOnly(true)],
    ["machine_exit_failed", () => machine.exit.gone()],
  ];
  for (const [code, work] of steps) {
    const before = commands.length;
    await assert.rejects(work, (error: unknown) => {
      assert.ok(error instanceof MachineError);
      assert.equal(error.code, code);
      assert.equal(error.exitCode, 7);
      const text = `${error.message} ${error.stack} ${JSON.stringify(error)} ${String(error)}`;
      for (const leak of [
        "PLANTED_OUT",
        "PLANTED_ERR",
        key,
        address,
        "100.64.0.3",
        "BEGIN CERTIFICATE",
      ])
        assert.ok(!text.includes(leak), `${code} carried ${leak}`);
      for (const command of commands.slice(before))
        assert.ok(!text.includes(command.slice(0, 40)), `${code} carried its command`);
      return true;
    });
  }
});

test("a command Boat refuses keeps Boat's status and code, and nothing of the command", async () => {
  const boat = {
    exec: async () => {
      throw new BoatError("boat_exec_failed", 502);
    },
  };
  const machine = scratchMachine(boat, sandbox, { echoPort });
  await assert.rejects(machine.exit.start(Redacted.make(key)), (error: unknown) => {
    assert.ok(error instanceof MachineError);
    assert.equal(error.message, "machine_exit_failed boat_exec_failed 502");
    return true;
  });
});

test("install writes and checks the certificate, sets the address, starts the server, waits for it, then creates the user", async () => {
  let created = false;
  const { machine, commands } = fakeBoat((command) => {
    if (command.includes("users create scratch")) created = true;
    if (command.includes("users list -o json")) return { stdout: created ? users : "[]" };
    return undefined;
  });
  await machine.install({ cert, ca, address: Redacted.make(address) });
  const at = (pattern: RegExp) => {
    const index = commands.findIndex((command) => pattern.test(command));
    assert.ok(index >= 0, `no command matches ${pattern}`);
    return index;
  };
  const written = at(/tls\.crt/u);
  assert.ok(commands[written]!.includes(cert.trim()) && commands[written]!.includes(ca.trim()));
  const checked = at(/openssl verify/u);
  const located = at(/server_url: https:\/\//u);
  const started = at(/headscale@sha256:[0-9a-f]{64} serve/u);
  const answered = at(/headscale users list >/u);
  const user = at(/users create scratch/u);
  assert.ok(
    written <= checked && checked <= located,
    "the address is set before the certificate is checked",
  );
  assert.ok(located < started && started < answered && answered < user, commands.join("\n---\n"));
  // The address travels in the one command that sets it, and in no other.
  assert.deepEqual(
    commands.flatMap((command, index) => (command.includes(address) ? [index] : [])),
    [located],
  );
  const again = fakeBoat(healthy);
  await again.machine.install({ cert, ca, address: Redacted.make(address) });
  assert.ok(!again.commands.some((command) => command.includes("users create")));
});

test("nodes() returns ids, names, online and exit approval only: no address or key leaves", async () => {
  const { machine } = fakeBoat(healthy);
  const nodes = await machine.nodes();
  assert.deepEqual(nodes, [
    { id: "3", name: "scratch-exit", online: true, exitApproved: true },
    { id: "4", name: "signalbox-route", online: false, exitApproved: false },
  ]);
  const text = JSON.stringify(nodes);
  for (const leak of ["100.64", "fd7a", "mkey", "nodekey", "discokey", "user"])
    assert.ok(!text.includes(leak), leak);
  assert.deepEqual(await fakeBoat(() => ({ stdout: "null\n" })).machine.nodes(), []);
  await assert.rejects(
    fakeBoat(() => ({ stdout: "100.64.0.3 not json" })).machine.nodes(),
    (error: unknown) => {
      assert.ok(error instanceof MachineError);
      assert.equal(error.message, "machine_nodes_failed");
      return true;
    },
  );
});

test("a node is changed by the id headscale gives its name, and a name it lacks is an error", async () => {
  const { machine, commands } = fakeBoat(healthy);
  await machine.deleteNode("scratch-exit");
  assert.match(commands.at(-1)!, /nodes delete --identifier 3 --force/u);
  await machine.setExitRoutes("signalbox-route", true);
  assert.match(
    commands.at(-1)!,
    /nodes approve-routes --identifier 4 --routes '0\.0\.0\.0\/0,::\/0'/u,
  );
  await machine.setExitRoutes("scratch-exit", false);
  assert.match(commands.at(-1)!, /nodes approve-routes --identifier 3 --routes ''/u);
  await assert.rejects(machine.deleteNode("absent-node"), (error: unknown) => {
    assert.ok(error instanceof MachineError);
    assert.equal(error.code, "machine_node_missing");
    return true;
  });
});

test("a pre-auth key is single-use, expires in an hour, and comes back redacted", async () => {
  const { machine, commands } = fakeBoat(healthy);
  const made = await machine.preauthKey();
  assert.equal(Redacted.value(made), key);
  assert.ok(!String(made).includes(key) && !JSON.stringify(made).includes(key));
  const create = commands.find((command) => command.includes("preauthkeys create"))!;
  assert.match(create, /--user 1 --expiration 1h -o json/u);
  assert.doesNotMatch(create, /--reusable|--ephemeral/u);
  const odd = fakeBoat((command) =>
    command.includes("preauthkeys") ? { stdout: '{"key":"not a key"}' } : healthy(command),
  );
  await assert.rejects(odd.machine.preauthKey(), (error: unknown) => {
    assert.ok(error instanceof MachineError);
    assert.equal(error.message, "machine_preauth_failed");
    return true;
  });
});

test("approving a login sends only the id from the link's last segment", async () => {
  const { machine, commands } = fakeBoat(healthy);
  await machine.approve(Redacted.make(`https://${address}/register/${authId}`));
  assert.equal(commands.length, 1);
  assert.match(commands[0]!, new RegExp(`nodes register --user scratch --key '${authId}'`, "u"));
  assert.ok(!commands[0]!.includes(address));
});

test("the exit gets its key through stdin, deletes it after joining, and has its routes approved", async () => {
  const { machine, commands } = fakeBoat(healthy);
  assert.deepEqual(await machine.exit.start(Redacted.make(key)), { name: "scratch-exit" });
  const run = /docker run [^\n]*/u.exec(commands.join("\n"))![0];
  assert.ok(!run.includes(key), "the key is in the container's arguments");
  for (const flag of [
    "--rm",
    "--cap-drop ALL",
    "--cpus 1",
    "--memory 512m",
    "--network route-scratch-exit",
  ])
    assert.ok(run.includes(flag), flag);
  for (const forbidden of ["--privileged", "--cap-add", "--network host", "--publish", "--env"])
    assert.ok(!run.includes(forbidden), forbidden);
  // Its one published port is its WireGuard port, and its one setting the endpoint it advertises,
  // read from the machine's own file so the command carries no address.
  assert.deepEqual(run.match(/ -p \S+/gu), [" -p 41641:41641/udp"]);
  assert.deepEqual(run.match(/ -e /gu), [" -e "]);
  assert.match(
    run,
    / -e TS_DEBUG_PRETENDPOINT="\$\(cut -d\/ -f3 \/home\/user\/route-scratch\/login-server\):41641" /u,
  );
  const mounts = run.match(/-v (\S+)/gu) ?? [];
  assert.deepEqual(mounts, [
    "-v route-scratch-exit-state:/var/lib/route-scratch",
    "-v /home/user/route-scratch/ca.crt:/etc/route-scratch/ca.crt:ro",
  ]);
  const join = commands.find((command) => command.includes(key))!;
  assert.match(join, new RegExp(`printf '%s' '${key}' \\| docker exec -i route-scratch-exit`, "u"));
  assert.match(join, /--auth-key=file:\/run\/route-scratch\/authkey/u);
  assert.match(join, /trap [^\n]*rm -f \/run\/route-scratch\/authkey/u);
  assert.equal(commands.filter((command) => command.includes(key)).length, 1);
  assert.match(
    commands.at(-1)!,
    /nodes approve-routes --identifier 3 --routes '0\.0\.0\.0\/0,::\/0'/u,
  );
});

test("echo verdicts are read strictly, and a learn that found no caller fails", async () => {
  const { machine, commands } = fakeBoat(healthy);
  await machine.echo.mark("routed");
  assert.match(
    commands.at(-1)!,
    /python3 -I \/home\/user\/route-scratch\/echoctl\.py mark 'routed'/u,
  );
  assert.deepEqual(await machine.echo.verdict("routed"), verdict);
  assert.equal(await machine.echo.same("ref", "routed"), true);
  assert.equal(await machine.echo.disjoint("ref", "routed"), false);
  assert.match(commands.at(-1)!, /echoctl\.py disjoint 'ref' 'routed'/u);
  await machine.echo.learn("exit", "ref");
  const empty = fakeBoat((command) =>
    command.includes("learn") ? { stdout: '{"ok": true, "addresses": 0}\n' } : healthy(command),
  );
  await assert.rejects(empty.machine.echo.learn("gateway", "ref"), /machine_echo_failed/u);
  for (const stdout of [
    '{"case":"routed"}',
    '{"case":"routed","requests":{"exit":"3"}}',
    "no json",
  ]) {
    const odd = fakeBoat((command) =>
      command.includes("verdict") ? { stdout } : healthy(command),
    );
    await assert.rejects(
      odd.machine.echo.verdict("routed"),
      /^MachineError: machine_echo_failed$/mu,
    );
  }
});

test("ready() polls the setup marker, fails fast on a failed setup, and gives up after five minutes", async () => {
  let polls = 0;
  const later = fakeBoat(() => ({ stdout: ++polls < 4 ? "waiting\n" : "ready\n" }));
  await later.machine.ready();
  assert.equal(polls, 4);
  await assert.rejects(
    fakeBoat(() => ({ stdout: "failed\n" })).machine.ready(),
    /machine_setup_failed/u,
  );
  const never = fakeBoat(() => ({ stdout: "waiting\n" }));
  await assert.rejects(never.machine.ready(), /machine_not_ready/u);
  assert.ok(
    never.commands.length > 10 && never.commands.length < 100,
    `${never.commands.length} polls`,
  );
});

test("a machine whose agent is still starting is polled again, not failed", async () => {
  let calls = 0;
  const boat = {
    exec: async () => {
      calls += 1;
      if (calls < 3) throw new BoatError("boat_exec_failed", 409);
      return { exitCode: 0, stdout: "ready\n", stderr: "" };
    },
  };
  let now = 0;
  const machine = scratchMachine(boat, sandbox, {
    echoPort,
    now: () => now,
    sleep: async (ms) => void (now += ms),
  });
  await machine.ready();
  assert.equal(calls, 3);
});

test("csr() returns only the request block the machine printed", async () => {
  const { machine, commands } = fakeBoat(healthy);
  assert.equal(await machine.csr(), csr);
  assert.match(commands[0]!, /umask 077/u);
  const none = fakeBoat(() => ({ stdout: cert }));
  await assert.rejects(none.machine.csr(), /machine_csr_failed/u);
});

/** The exit's three parts on the machine, which `remove` deletes and `gone` reads. */
function exitParts(refuse: "network" | undefined = undefined) {
  const parts = { container: true, volume: true, network: true };
  const fake = fakeBoat((command) => {
    if (command.includes("docker rm -f route-scratch-exit")) parts.container = false;
    if (command.includes("docker volume rm")) parts.volume = false;
    if (command.includes("docker network rm") && refuse !== "network") parts.network = false;
    if (command.includes("gone container="))
      return {
        stdout: `gone container=${Number(parts.container)} volume=${Number(parts.volume)} network=${Number(parts.network)}\n`,
      };
    return undefined;
  });
  return { ...fake, parts };
}

test("gone() is false while any of the container, its state or its network remains", async () => {
  for (const left of ["container", "volume", "network"] as const) {
    const { machine, parts } = exitParts();
    parts.container = parts.volume = parts.network = false;
    parts[left] = true;
    assert.equal(await machine.exit.gone(), false, left);
  }
  const { machine, parts } = exitParts();
  assert.equal(await machine.exit.gone(), false);
  parts.container = parts.volume = parts.network = false;
  assert.equal(await machine.exit.gone(), true);
  await assert.rejects(
    fakeBoat(() => ({ stdout: "gone container=yes\n" })).machine.exit.gone(),
    /machine_exit_failed/u,
  );
});

test("remove() deletes all three, can run again, and fails when one stays", async () => {
  const { machine, parts } = exitParts();
  await machine.exit.remove();
  assert.deepEqual(parts, { container: false, volume: false, network: false });
  await machine.exit.remove();
  assert.equal(await machine.exit.gone(), true);
  const stuck = exitParts("network");
  await assert.rejects(stuck.machine.exit.remove(), /machine_exit_remove_failed/u);
});

test("the exit's controls signal tailscaled by its recorded pid and steer it by flag files", async () => {
  const { machine, commands } = fakeBoat(healthy);
  await machine.exit.freeze();
  await machine.exit.thaw();
  await machine.exit.stop();
  await machine.exit.restart();
  await machine.exit.relayOnly(true);
  await machine.exit.relayOnly(false);
  await machine.exit.reference("ref-exit");
  const [freeze, thaw, stop, restart, relayOn, relayOff, reference] = commands;
  assert.match(freeze!, /kill -STOP "\$\(cat \/var\/lib\/route-scratch\/tailscaled\.pid\)"/u);
  assert.match(thaw!, /kill -CONT/u);
  assert.match(stop!, /touch \/var\/lib\/route-scratch\/stop/u);
  assert.match(restart!, /rm -f \/var\/lib\/route-scratch\/stop/u);
  assert.match(relayOn!, /touch \/var\/lib\/route-scratch\/relay/u);
  assert.match(relayOff!, /rm -f \/var\/lib\/route-scratch\/relay/u);
  assert.match(reference!, /docker exec route-scratch-exit wget [^\n]*:18080\/ref\/ref-exit/u);
  assert.ok(commands.every((command) => !command.includes(address)));
});

test("the firewall is read back in one command, and an answer the run can't read is refused", async () => {
  const listed = [
    "--- chain",
    "table inet route_scratch {",
    "\tchain input {",
    "\t\ttype filter hook input priority filter; policy drop;",
    "\t\ttcp dport 8911 accept",
    "\t}",
    "}",
    "--- tunnel",
    "51820",
    "--- published",
    "0.0.0.0:41641->41641/udp",
    "",
  ].join("\n");
  const { machine, commands } = fakeBoat((command) =>
    command.includes("nft list chain") ? { stdout: listed } : healthy(command),
  );
  assert.deepEqual(await machine.firewall(), {
    chain: ["type filter hook input priority filter; policy drop;", "tcp dport 8911 accept"],
    boatTunnelPort: 51820,
    published: ["41641/udp"],
  });
  assert.match(commands.at(-1)!, /sudo nft list chain inet route_scratch input/u);
  assert.match(commands.at(-1)!, /docker ps --format '\{\{\.Ports\}\}'/u);
  const garbled = fakeBoat((command) =>
    command.includes("nft list chain")
      ? { stdout: "Error: No such file or directory" }
      : healthy(command),
  );
  await assert.rejects(garbled.machine.firewall(), /^MachineError: machine_firewall_failed$/u);
});
