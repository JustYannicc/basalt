/**
 * The exit-node stage's destroy also holds what lives outside Cloudflare (its Boat machine): it is
 * deleted by name and read back after the stage's teardown, also when that teardown stopped.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TeardownStopped } from "./cloudflare.ts";
import { operate } from "./operate.ts";
import { lookalikeCloudflare, refusedAfterDelete } from "./test/fake-cloudflare.ts";

function outside(state: { held: boolean; removable: boolean; readable?: boolean }) {
  let removes = 0;
  return {
    removes: () => removes,
    deps: {
      remains: async () => {
        if (state.readable === false) throw new Error("boat_request_failed 503");
        return state.held;
      },
      remove: async () => {
        removes += 1;
        if (!state.removable) throw new Error("boat_request_failed 503");
        state.held = false;
      },
    },
  };
}

const destroy = (
  machine: ReturnType<typeof outside>,
  lines: string[],
  account = lookalikeCloudflare().account(),
) =>
  operate("test-route-scratch-1", "destroy", {
    account,
    stack: async () => undefined,
    checks: async () => ({}),
    log: (line) => lines.push(line),
    outside: machine.deps,
  });

test("a destroy deletes what the stage still holds outside Cloudflare by name, then reads it back", async () => {
  const held = outside({ held: true, removable: true });
  const lines: string[] = [];
  assert.equal(await destroy(held, lines), true);
  assert.equal(held.removes(), 1);
  assert.ok(lines.includes(JSON.stringify({ outsideLeft: false })));
  const none = outside({ held: false, removable: true });
  assert.equal(await destroy(none, []), true);
  assert.equal(none.removes(), 0, "nothing is deleted when nothing is held");
});

test("a destroy fails when the machine is still there, or when it can't be read, by kind only", async () => {
  const stuck = outside({ held: true, removable: false });
  const lines: string[] = [];
  await assert.rejects(destroy(stuck, lines), /^Error: Scratch resources remain after destroy$/u);
  assert.ok(lines.includes(JSON.stringify({ outsideDelete: "failed" })));
  assert.ok(lines.includes(JSON.stringify({ outsideLeft: true })));
  const unread = outside({ held: false, removable: true, readable: false });
  const unreadLines: string[] = [];
  await assert.rejects(destroy(unread, unreadLines), /remain after destroy/u);
  assert.ok(unreadLines.includes(JSON.stringify({ outsideReadBack: "failed" })));
  for (const line of [...lines, ...unreadLines]) assert.doesNotMatch(line, /503/u);
});

test("a teardown that stops part-way still deletes and reads back the machine", async () => {
  const held = outside({ held: true, removable: true });
  const fake = lookalikeCloudflare();
  const lines: string[] = [];
  await assert.rejects(
    destroy(
      held,
      lines,
      fake.account({ fetcher: refusedAfterDelete(fake.fetcher, /workers\/scripts\?/u, 500) }),
    ),
    TeardownStopped,
  );
  assert.equal(held.removes(), 1);
  assert.ok(lines.includes(JSON.stringify({ outsideLeft: false })));
});
