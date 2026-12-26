import assert from "node:assert/strict";
import { test } from "node:test";
import { Schema } from "effect";
import { AppCallFailed, decodeSelectedAccountView, SelectedAccountReadFailed } from "apps";
import type { SelectedAccountView } from "apps";
import type { Account, PoolView } from "./contract.ts";
import { providerAccountView } from "./provider-account-view.ts";
import { nativeAccountView } from "../../src/pool/native-account-view.ts";
import type { NativeMembershipSnapshot } from "../../src/pool/membership-contract.ts";

const native = "acc_shared";
const source = "app_source";
const icon = (label: string) => `data:image/svg+xml;base64,${btoa(`<svg id="${label}"/>`)}`;
const view = (): PoolView => ({
  isOwner: true,
  providers: [{ id: "codex", name: "ChatGPT" }],
  subscriptionAccountIds: ["backend-row"],
  accounts: [
    {
      id: "backend-row",
      nativeAccountId: native,
      provider: "codex",
      label: "old-private-label",
      plan: "promax",
      state: "disabled",
      message: "Paused by owner",
      windows: [
        {
          id: "old",
          label: "Old weekly",
          remainingRatio: 0.9,
          resetAt: null,
          windowSeconds: 604_800,
          observedAt: "2026-11-12T10:00:00Z",
        },
      ],
      observedAt: "2026-11-12T10:00:00Z",
      freshness: "fresh",
      readingFailed: false,
      nextReadAt: null,
      earliestResetAt: null,
      bankedResets: { available: 99, nextExpiresAt: null },
    },
  ],
});
const available = (sourceApp = source, icons = [{ src: icon("first") }]) =>
  decodeSelectedAccountView({
    state: "available",
    account: { id: native, label: "Native label", method: "codex" },
    sourceApp: { id: sourceApp, version: "version-one", name: "Native provider", icons },
    health: { account: native, info: null, infoCheckedAt: null, apps: [] },
    canInspect: true,
    observations: {
      account: native,
      reports: [
        {
          source: { kind: "driver", id: "fixture", version: "one", label: "Native reading" },
          credentialGeneration: 2,
          checkedAt: "2026-11-12T11:00:00Z",
          lastAttempt: null,
          freshness: "fresh",
          collecting: false,
          nextAllowedAt: null,
          result: {
            observedAt: "2026-11-12T11:00:00Z",
            observation: {
              offering: "subscription",
              plan: { label: "Native plan", observedAt: "2026-11-12T11:00:00Z" },
              windows: [
                {
                  id: "model-week",
                  label: "Native model week",
                  scope: { kind: "model", id: "model-one" },
                  observedAt: "2026-11-12T11:00:00Z",
                  measure: { unit: "requests", remainingRatio: 0.98 },
                  period: { seconds: 604_800 },
                  resetsAt: "2026-11-19T11:00:00Z",
                },
              ],
              balances: [],
            },
          },
        },
      ],
    },
  });
const binding = (resolved = true) =>
  decodeSelectedAccountView({
    ...available("app_pool"),
    ...(resolved
      ? { sourceConnection: { connection: "accountView", target: source, account: native } }
      : {}),
  });
const json = Schema.decodeUnknownSync(Schema.Json);
const context = (
  read: () => Promise<SelectedAccountView>,
  call: Parameters<typeof providerAccountView>[0]["apps"]["call"],
) => ({
  app: { accounts: { openai: [{ id: available().account.id, read }] } },
  apps: { call },
});
const membership = (
  accounts: readonly { account: string; homeReference: string }[],
): NativeMembershipSnapshot => ({
  pool: "app_pool",
  organization: "fixture",
  native: true,
  accounts: accounts.map((account) => ({
    ...account,
    requirement: "openai",
    provider: "provider",
    method: "codex",
    generation: 2,
    driver: "fixture",
    driverRevision: "one",
    bindingRevision: "one",
  })),
});
// A readable account keeps its routing state and message; a withheld one only its membership.
const routing = (accounts: readonly Account[]) =>
  accounts.map(({ id, provider, state, message }) => ({ id, provider, state, message }));
const members = (accounts: readonly Account[]) =>
  accounts.map(({ id, provider }) => ({ id, provider }));

test("native identity annotations preserve every pool member and routing state", () => {
  const before = view();
  const exact = nativeAccountView(
    before,
    membership([{ account: native, homeReference: "backend-row" }]),
  );
  assert.equal(exact.accounts[0]?.nativeAccountId, native);
  const ambiguous = nativeAccountView(
    before,
    membership([
      { account: native, homeReference: "backend-row" },
      { account: "acc_other", homeReference: "backend-row" },
    ]),
  );
  assert.equal(ambiguous.accounts[0]?.nativeAccountId, null);
  assert.equal(exact.accounts[0]?.viewUnavailable, undefined);
  assert.equal(ambiguous.accounts[0]?.viewUnavailable, undefined);
  // No identities at all: the read failed, so every account is withheld and marked as failed.
  const unavailable = nativeAccountView(before, undefined);
  assert.deepEqual(
    [unavailable.accounts[0]?.nativeAccountId, unavailable.accounts[0]?.viewUnavailable],
    [null, true],
  );
  for (const candidate of [exact, ambiguous, unavailable]) {
    assert.deepEqual(routing(candidate.accounts), routing(before.accounts));
    assert.deepEqual(candidate.subscriptionAccountIds, before.subscriptionAccountIds);
  }
});

test("the pool invokes the exact saved provider source and preserves its native reading", async () => {
  const before = view(),
    latest = available();
  const calls: unknown[] = [];
  const ctx = context(
    async () => binding(),
    async (input) => {
      calls.push(input);
      return json(latest);
    },
  );
  const after = await providerAccountView(ctx, before);
  assert.deepEqual(calls, [
    {
      connection: "accountView",
      target: source,
      tool: "accountView",
      kind: "query",
      input: { account: native },
    },
  ]);
  assert.deepEqual(after.accounts[0]?.nativeView, latest);
  assert.equal(after.accounts[0]?.label, "Native label");
  assert.equal(after.providers[0]?.name, "Native provider");
  assert.equal(after.providers[0]?.icons?.[0]?.src, icon("first"));
  assert.deepEqual(routing(after.accounts), routing(before.accounts));
  assert.deepEqual(after.subscriptionAccountIds, before.subscriptionAccountIds);
  const changed = available(source, [{ src: icon("changed") }]);
  const next = await providerAccountView(
    context(
      async () => binding(),
      async () => json(changed),
    ),
    before,
  );
  assert.equal(next.providers[0]?.icons?.[0]?.src, icon("changed"));
});

test("ambiguous source selection keeps today's presentation and never guesses a target", async () => {
  const before = view();
  const after = await providerAccountView(
    context(
      async () => binding(false),
      async () => {
        throw new Error("must not call");
      },
    ),
    before,
  );
  assert.deepEqual(after, before);
});

test("denied inspection and stale source replies cannot leak the pool's copied identity or allowance", async () => {
  const before = view();
  const denied = decodeSelectedAccountView({ state: "denied", account: { id: native } });
  const contexts = [
    context(
      async () => denied,
      async () => {
        throw new Error("must not call");
      },
    ),
    context(
      async () => binding(),
      async () => json(available("app_replaced")),
    ),
    context(
      async () => binding(),
      async () => {
        throw new Error("revoked");
      },
    ),
    context(
      async () =>
        decodeSelectedAccountView({ ...binding(false), canInspect: false, observations: null }),
      async () => {
        throw new Error("must not call");
      },
    ),
  ];
  for (const ctx of contexts) {
    const after = await providerAccountView(ctx, before),
      account = after.accounts[0]!;
    assert.equal(account.plan, null);
    assert.deepEqual(account.windows, []);
    assert.equal(account.bankedResets, null);
    assert.equal(account.observedAt, null);
    assert.equal(account.label.includes("old-private"), false);
    assert.deepEqual(members(after.accounts), members(before.accounts));
    assert.deepEqual([account.state, account.message], ["withheld", null]);
    assert.deepEqual(after.subscriptionAccountIds, before.subscriptionAccountIds);
  }
});

// Every way an account ends up without figures on this screen, one test each. A FAILURE is marked
// "couldn't be read" once the retry fails too; a REFUSAL is asked once and withheld unmarked, because
// a mark would tell a refused viewer something about an account withheld from them.
type Answer = () => unknown;
interface Row {
  readonly read?: readonly Answer[];
  readonly call?: readonly Answer[];
  /** The Worker's identity annotation for the pool row, in place of the bound one. */
  readonly row?: Partial<Account>;
  readonly outcome: "shown" | "marked" | "refused";
  readonly reads: number;
  readonly calls: number;
}
const raise = (error: () => Error) => () => {
  throw error();
};
const readFailed = (reason: "failed" | "stale" | "invalid_input" | "unavailable") => () =>
  new SelectedAccountReadFailed({ reason, retryable: false });
const callFailed = (reason: AppCallFailed["reason"]) => () =>
  new AppCallFailed({ reason, retryable: false });
const bound = () => binding();
const answer = () => json(available());
const otherAccount = { ...available().account, id: "acc_other" };
const rows: Record<string, Row> = {
  "FAILURE: a read the host reports failed is retried once, and the retry's answer is shown": {
    read: [raise(readFailed("failed")), bound],
    call: [answer],
    outcome: "shown",
    reads: 2,
    calls: 1,
  },
  "FAILURE: a read the host reports failed twice is withheld and marked": {
    read: [raise(readFailed("failed"))],
    outcome: "marked",
    reads: 2,
    calls: 0,
  },
  "FAILURE: a source call whose outcome is unknown twice is withheld and marked": {
    read: [bound],
    call: [raise(callFailed("outcome_unknown"))],
    outcome: "marked",
    reads: 2,
    calls: 2,
  },
  "FAILURE: the pool couldn't read whose accounts these are, so the Worker's mark stays": {
    row: { nativeAccountId: null, viewUnavailable: true },
    outcome: "marked",
    reads: 0,
    calls: 0,
  },
  "the retry's answer decides: lost, then refused, is withheld unmarked": {
    read: [raise(readFailed("failed")), raise(readFailed("stale"))],
    outcome: "refused",
    reads: 2,
    calls: 0,
  },
  "the retry's answer decides: failed, then denied, is withheld unmarked": {
    read: [
      raise(readFailed("failed")),
      () => decodeSelectedAccountView({ state: "denied", account: { id: native } }),
    ],
    outcome: "refused",
    reads: 2,
    calls: 0,
  },
  "the retry's answer decides: a call with unknown outcome, then a refused one, is unmarked": {
    read: [bound],
    call: [raise(callFailed("outcome_unknown")), raise(callFailed("denied"))],
    outcome: "refused",
    reads: 2,
    calls: 2,
  },
  "REFUSAL: an explicit denial": {
    read: [() => decodeSelectedAccountView({ state: "denied", account: { id: native } })],
    outcome: "refused",
    reads: 1,
    calls: 0,
  },
  "REFUSAL: inspection not allowed": {
    read: [
      () => decodeSelectedAccountView({ ...binding(false), canInspect: false, observations: null }),
    ],
    outcome: "refused",
    reads: 1,
    calls: 0,
  },
  "REFUSAL: stale, as when the account's authority, link or credentials changed during the load": {
    read: [raise(readFailed("stale"))],
    outcome: "refused",
    reads: 1,
    calls: 0,
  },
  "REFUSAL: invalid input, an account outside the selection": {
    read: [raise(readFailed("invalid_input"))],
    outcome: "refused",
    reads: 1,
    calls: 0,
  },
  "REFUSAL: unavailable, a host that offers no account reads": {
    read: [raise(readFailed("unavailable"))],
    outcome: "refused",
    reads: 1,
    calls: 0,
  },
  ...Object.fromEntries(
    (
      [
        "denied",
        "stale",
        "connection_missing",
        "invalid_input",
        "invalid_output",
        "in_progress",
        "identity_conflict",
        "depth_exceeded",
        "effects_unavailable",
        "device_offline",
      ] as const
    ).map((reason): [string, Row] => [
      `REFUSAL: a source call refused as ${reason}`,
      { read: [bound], call: [raise(callFailed(reason))], outcome: "refused", reads: 1, calls: 1 },
    ]),
  ),
  "REFUSAL: a source call that answers with a denial": {
    read: [bound],
    call: [() => json({ state: "denied", account: { id: native } })],
    outcome: "refused",
    reads: 1,
    calls: 1,
  },
  "REFUSAL: a source reply that may not be inspected": {
    read: [bound],
    call: [() => json({ ...available(), canInspect: false, observations: null })],
    outcome: "refused",
    reads: 1,
    calls: 1,
  },
  "REFUSAL: a source reply naming another account": {
    read: [bound],
    call: [() => json({ ...available(), account: otherAccount })],
    outcome: "refused",
    reads: 1,
    calls: 1,
  },
  "REFUSAL: a source reply from another app": {
    read: [bound],
    call: [() => json(available("app_replaced"))],
    outcome: "refused",
    reads: 1,
    calls: 1,
  },
  "REFUSAL: a source reply that doesn't decode": {
    read: [bound],
    call: [() => ({ state: "nonsense" })],
    outcome: "refused",
    reads: 1,
    calls: 1,
  },
  "REFUSAL: a source selection pointing at another account": {
    read: [
      () =>
        decodeSelectedAccountView({
          ...available("app_pool"),
          sourceConnection: { connection: "accountView", target: source, account: "acc_other" },
        }),
    ],
    outcome: "refused",
    reads: 1,
    calls: 0,
  },
  "REFUSAL: a throw the host doesn't name": {
    // A connection reset arrives as a failure the host names; an unnamed throw is the app's own.
    read: [raise(() => new TypeError("not a selected account view"))],
    outcome: "refused",
    reads: 1,
    calls: 0,
  },
  "REFUSAL: an identity the pool couldn't prove": {
    row: { nativeAccountId: null },
    outcome: "refused",
    reads: 0,
    calls: 0,
  },
  "REFUSAL: a native account this app has no selection for": {
    row: { nativeAccountId: "acc_unselected" },
    outcome: "refused",
    reads: 0,
    calls: 0,
  },
};
for (const [name, row] of Object.entries(rows))
  test(name, async () => {
    let reads = 0,
      calls = 0;
    const ctx = context(
      async () => {
        const answers = row.read ?? [bound];
        return answers[Math.min(reads++, answers.length - 1)]!() as SelectedAccountView;
      },
      async () => {
        const answers = row.call ?? [answer];
        return answers[Math.min(calls++, answers.length - 1)]!() as never;
      },
    );
    const before = view();
    const input = row.row
      ? { ...before, accounts: [{ ...before.accounts[0]!, ...row.row }] }
      : before;
    const account = (await providerAccountView(ctx, input)).accounts[0]!;
    assert.deepEqual([reads, calls], [row.reads, row.calls]);
    const withheld = account.plan === null && account.windows.length === 0;
    assert.deepEqual(
      [withheld, account.viewUnavailable],
      row.outcome === "shown" ? [false, undefined] : [true, row.outcome === "marked" || undefined],
    );
  });

// Home reports a cooldown and a refused sign-in alike. A viewer who may not read the account is
// shown neither, nor its message or routing, and is never told a made-up state in their place.
test("a withheld account's state is not shown: no cooldown, status message or routing", async () => {
  const cooling = {
    ...view().accounts[0]!,
    state: "unavailable" as const,
    message: "credential_quota",
    credentialFailure: "unauthorized" as const,
    usageRouting: {
      use: "exhausted" as const,
      eligible: false,
      reason: "quota_exhausted" as const,
      policy: "never" as const,
    },
  };
  const denied = context(
    async () => decodeSelectedAccountView({ state: "denied", account: { id: native } }),
    async () => {
      throw new Error("must not call");
    },
  );
  const shown = async (extra: Partial<Account>) =>
    (await providerAccountView(denied, { ...view(), accounts: [{ ...cooling, ...extra }] }))
      .accounts[0]!;
  for (const extra of [
    {},
    { state: "active" as const },
    { state: "disabled" as const },
    { state: "error" as const },
  ]) {
    const account = await shown(extra);
    assert.deepEqual(
      [account.state, account.message, account.usageRouting, account.credentialFailure],
      ["withheld", null, undefined, undefined],
    );
    assert.equal(JSON.stringify(account).includes("quota"), false);
  }
});
