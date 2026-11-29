/**
 * What a destroy and a deploy do around the stack: the stack's destroy is ended at its share of
 * the budget, a stop prints the teardown's record, and only what runs refuses a deploy.
 */
import assert from "node:assert/strict";
import { test } from "node:test";
import { TeardownStopped } from "./cloudflare.ts";
import { operate, type OperateDependencies } from "./operate.ts";
import { byNameShareMs, StackCut, teardownBudgetMs } from "./stack-child.ts";
import { gatewayImage, lookalikeCloudflare, refusedAfterDelete } from "./test/fake-cloudflare.ts";

const stage = "test-route-scratch-1" as const;

/** A look-alike account on a simulated clock: each request takes two seconds of it. */
function clocked() {
  const clock = { now: 0 };
  const fake = lookalikeCloudflare();
  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    clock.now += 2_000;
    return fake.fetcher(input, init);
  }) as typeof fetch;
  const account = fake.account({
    fetcher,
    now: () => clock.now,
    deadline: teardownBudgetMs,
    wait: async (ms) => {
      clock.now += ms;
    },
  });
  return { clock, fake, account };
}

const destroying = (
  account: OperateDependencies["account"],
  stack: OperateDependencies["stack"],
  lines: string[],
) =>
  operate(stage, "destroy", {
    account,
    stack,
    checks: async () => ({}),
    log: (line) => lines.push(line),
  });

test("a stack destroy that runs out its share is ended, and the by-name delete still finishes inside the budget", async () => {
  const { clock, fake, account } = clocked();
  const ends: Array<number | undefined> = [];
  const lines: string[] = [];
  // The stack's destroy runs until it is ended.
  assert.equal(
    await destroying(
      account,
      async (_action, _stage, _key, endAt) => {
        ends.push(endAt);
        clock.now = endAt ?? Number.MAX_SAFE_INTEGER;
        throw new StackCut();
      },
      lines,
    ),
    true,
    lines.join("\n"),
  );
  assert.deepEqual(ends, [teardownBudgetMs - byNameShareMs]);
  assert.ok(clock.now <= teardownBudgetMs, `ended at ${clock.now}`);
  assert.ok(!fake.live.applications.some((row) => (row as { name: string }).name === gatewayImage));
  assert.deepEqual(JSON.parse(lines[0]!), {
    stackDestroy: "cut at its share of the budget; deleting by name",
  });
});

test("a stack destroy that ignores its end leaves the by-name delete nothing, and the stop still prints its record", async () => {
  const { clock, fake, account } = clocked();
  const lines: string[] = [];
  await assert.rejects(
    destroying(
      account,
      async () => {
        clock.now = teardownBudgetMs - 20_000;
      },
      lines,
    ),
    TeardownStopped,
  );
  assert.equal(fake.calls.length, 0);
  assert.ok(
    lines.some((line) => line.includes('"teardown"') && line.includes("not-completed")),
    lines.join("\n"),
  );
});

test("a stop part-way through the read-back prints the record", async () => {
  const fake = lookalikeCloudflare();
  const lines: string[] = [];
  await assert.rejects(
    destroying(
      fake.account({ fetcher: refusedAfterDelete(fake.fetcher, /workers\/scripts\?/u, 500) }),
      async () => undefined,
      lines,
    ),
    TeardownStopped,
  );
  assert.ok(
    lines.some((line) => line.includes('"teardown"') && line.includes("not-completed")),
    lines.join("\n"),
  );
});

test("only what runs refuses a deploy: the stage's image alone does not", async () => {
  let deploys = 0;
  const deploying = (fake: ReturnType<typeof lookalikeCloudflare>) =>
    operate(stage, "deploy", {
      account: fake.account(),
      stack: async () => {
        deploys += 1;
      },
      checks: async () => ({}),
      log: () => undefined,
    });
  await assert.rejects(deploying(lookalikeCloudflare()), /still holds resources/u);
  assert.equal(deploys, 0);
  // Only the image is left: the deploy runs, and its read-back finds nothing it made.
  const imageOnly = lookalikeCloudflare();
  imageOnly.live.applications.splice(0, 1);
  imageOnly.live.scripts.splice(0, 1);
  imageOnly.live.namespaces.splice(0, 1);
  await assert.rejects(deploying(imageOnly), /missing a named resource/u);
  assert.equal(deploys, 1);
  // A namespace whose Worker is gone still runs.
  const orphan = lookalikeCloudflare();
  orphan.live.applications.splice(0, 1);
  orphan.live.scripts.splice(0, 1);
  await assert.rejects(deploying(orphan), /still holds resources/u);
  assert.equal(deploys, 1);
});
