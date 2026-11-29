import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeSelectedAccountView, SelectedAccountReadFailed } from "apps";
import {
  clearCooldownAsSeen,
  refreshAsSeen,
  resetAttemptAsSeen,
  resetCreditsAsSeen,
  useResetAsSeen,
} from "./account-actions.ts";
import { control } from "./control.ts";
import type { Account, PoolView } from "./contract.ts";

/** The pool's own copy of an account: every figure, as the Worker answers a refresh with it. */
const raw = (id: string): Account => ({
  id,
  provider: "codex",
  label: `${id}-person@source.example`,
  plan: "Pro",
  state: "active",
  message: null,
  windows: [
    {
      id: "weekly",
      label: "Weekly",
      remainingRatio: 0.12,
      resetAt: "2030-01-03T00:00:00Z",
      windowSeconds: 604_800,
      observedAt: "2030-01-01T00:00:00Z",
    },
  ],
  observedAt: "2030-01-01T00:00:00Z",
  freshness: "fresh",
  readingFailed: false,
  nextReadAt: null,
  earliestResetAt: "2030-01-03T00:00:00Z",
  bankedResets: { available: 1, nextExpiresAt: null },
});
const native = (id: string) =>
  decodeSelectedAccountView({
    state: "available",
    account: { id, label: `${id}@source.example`, method: "oauth" },
    sourceApp: { id: "provider-app", version: "1.0.0", name: "Provider" },
    health: { account: id, info: null, infoCheckedAt: null, apps: [] },
    canInspect: true,
    observations: null,
  });

/**
 * A pool member's own context: the pool view lists `a` (theirs to read) and `b` (refused to them),
 * and a refresh of either answers with the pool's raw copy, as the Worker does.
 */
/** The pool's reset routes this context asked, so a refusal can be shown to ask nothing. */
let asked: string[] = [];
/** The pool's own answers to a spend, by the state of the account it's asked about. */
const spends: Record<string, { readonly status: number; readonly body: unknown }> = {
  "a reset already pending": {
    status: 409,
    body: {
      error: "invalid_query",
      message:
        "The previous reset outcome is unknown. Retry with its original request id before starting another reset.",
    },
  },
  "a sign-in the provider refuses": {
    status: 503,
    body: {
      error: "backend_unavailable",
      message: "The pool backend is unavailable. Try again later.",
    },
  },
  "the account at its limit, with a grant the caller holds": {
    status: 200,
    body: {
      requestId: "request-1",
      outcome: "reset",
      cooldownCleared: true,
      usageRefreshQueued: true,
    },
  },
  "the account not at its limit, with a grant the caller holds": {
    status: 409,
    body: { error: "invalid_query", message: "This reset cannot be used right now." },
  },
  "no such credit": {
    status: 404,
    body: { error: "not_found", message: "This reset credit is no longer available." },
  },
};
let spend = spends["no such credit"]!;
/** What the last spend sent the pool. */
let spentWith: unknown;
/** What the pool answers a cooldown clear with: whether there was one to clear, or a failure. */
let cooldown: boolean | "fails" | "gone" | "not owner" = true;
function member(pool: "answers" | "fails" | "misses b" | "read fails" = "answers") {
  asked = [];
  // The pool's copy is an older reading than the refresh's, so an answer shows which it came from.
  const listed = (["a", "b"] as const)
    .filter((id) => pool !== "misses b" || id !== "b")
    .map((id) => ({
      ...raw(id),
      windows: raw(id).windows.map((window) => ({ ...window, remainingRatio: 0.5 })),
      nativeAccountId: `acc_${id}`,
    }));
  const view: PoolView = {
    isOwner: false,
    providers: [{ id: "codex", name: "Codex" }],
    accounts: listed,
  };
  return {
    app: {
      accounts: {
        pool: { headers: () => ({ authorization: "Bearer fixture-pool-account" }) },
        codex: ["a", "b"].map((id) => ({
          id: `acc_${id}`,
          read: async () => {
            if (pool === "read fails")
              throw new SelectedAccountReadFailed({ reason: "failed", retryable: false });
            return id === "b"
              ? decodeSelectedAccountView({ state: "denied", account: { id: "acc_b" } })
              : native(`acc_${id}`);
          },
        })),
      },
    },
    apps: {
      call: async () => {
        throw new Error("no source call without a source connection");
      },
    },
    user: { id: "member" },
    signal: new AbortController().signal,
    fetch: async (input: string | URL | Request, init?: RequestInit) => {
      const path = new URL(input instanceof Request ? input.url : input).pathname;
      const refresh = /\/accounts\/([^/]+)\/refresh$/.exec(path);
      if (refresh && init?.method === "POST") return Response.json(raw(refresh[1]!));
      if (/\/accounts\/[^/]+\/cooldown\/clear$/.test(path) && init?.method === "POST") {
        asked.push(path);
        if (cooldown === "not owner")
          return Response.json(
            { error: "not_owner", message: "Only the pool owner can use this endpoint." },
            { status: 403 },
          );
        if (cooldown === "fails")
          return Response.json(
            { error: "backend_unavailable", message: "The pool backend is unavailable." },
            { status: 503 },
          );
        // Home's own "not found", which may mean there was nothing to clear.
        if (cooldown === "gone")
          return Response.json(
            { error: "not_found", message: "The backend resource no longer exists." },
            { status: 404 },
          );
        return Response.json({ cleared: cooldown });
      }
      if (/\/accounts\/[^/]+\/resets\/use$/.test(path) && init?.method === "POST") {
        asked.push(path);
        spentWith = JSON.parse(String(init.body));
        return Response.json(spend.body, { status: spend.status });
      }
      if (/\/accounts\/[^/]+\/resets$/.test(path)) {
        asked.push(path);
        return Response.json({ credits: [{ id: "credit-1", expiresAt: "2030-02-01T00:00:00Z" }] });
      }
      if (/\/accounts\/[^/]+\/resets\/attempt$/.test(path)) {
        asked.push(path);
        return Response.json({ requestId: "request-1", outcome: "confirmed" });
      }
      if (path.endsWith("/pool") && pool !== "fails") return Response.json(view);
      return new Response(null, { status: 503 });
    },
  } as unknown as Parameters<typeof refreshAsSeen>[0];
}

const figures = (account: Account) => [account.plan, account.windows.length, account.bankedResets];

test("a refresh answers a member with an account refused to them withheld, as the pool view does", async () => {
  const answer = await refreshAsSeen(member(), "b");
  assert.equal(answer.ok, true);
  const account = answer.ok ? answer.value : raw("never");
  assert.deepEqual(figures(account), [null, 0, null]);
  assert.equal(account.label, "Account");
  // Nothing of the pool's copy survives: no label, plan, share, reset or banked reset.
  const text = JSON.stringify(account);
  for (const secret of ["b-person", "Pro", "0.12", "2030-01-03", "available"])
    assert.equal(text.includes(secret), false, secret);
});

test("a refresh answers an account the member may read with its fresh figures", async () => {
  const answer = await refreshAsSeen(member(), "a");
  assert.deepEqual(answer.ok && figures(answer.value), [
    "Pro",
    1,
    { available: 1, nextExpiresAt: null },
  ]);
  // The refresh's own reading, not the pool view's older copy.
  assert.equal(answer.ok && answer.value.windows[0]?.remainingRatio, 0.12);
});

test("without the pool view, or with the account missing from it, a refresh answers withheld", async () => {
  const failed = await refreshAsSeen(member("fails"), "a");
  assert.deepEqual(failed.ok && [...figures(failed.value), failed.value.viewUnavailable], [
    null,
    0,
    null,
    true,
  ]);
  // A view that doesn't list the account yet can't say whose it is.
  const missing = await refreshAsSeen(member("misses b"), "b");
  assert.deepEqual(missing.ok && figures(missing.value), [null, 0, null]);
  // A provider read that fails twice can't show the member may read it either.
  const unread = await refreshAsSeen(member("read fails"), "a");
  assert.deepEqual(unread.ok && [...figures(unread.value), unread.value.viewUnavailable], [
    null,
    0,
    null,
    true,
  ]);
});

// The pool owner's reset reads follow the account's own read rule, as the pool view does.
test("reading the resets of an account refused to the caller is refused before the pool is asked", async () => {
  for (const read of [resetCreditsAsSeen, resetAttemptAsSeen]) {
    const refused = await read(member(), "b");
    assert.deepEqual(refused, {
      ok: false,
      error: "not_readable",
      message: "You may not read this account, so its resets aren't shown.",
    });
    assert.deepEqual(asked, []);
    const readable = await read(member(), "a");
    assert.equal(readable.ok, true);
    assert.equal(asked.length, 1);
    // Without the pool view nobody can say the caller may read it: the pool's own error, unasked.
    const unread = await read(member("fails"), "a");
    assert.deepEqual(unread.ok === false && unread.error, "backend_unavailable");
    // A provider read that fails twice says so, and still asks nothing.
    const lost = await read(member("read fails"), "a");
    assert.deepEqual(lost.ok === false && [lost.error, lost.message], [
      "not_readable",
      "This account couldn't be read on the last check, so its resets aren't shown.",
    ]);
    assert.deepEqual(asked, []);
    assert.deepEqual(asked, []);
  }
});

// Clearing a cooldown stays the owner's to do; whether there was one is the account's to show.
test("clearing the cooldown of an account the caller may not read answers the same either way", async () => {
  const answers = async (id: string, pool?: "fails") => {
    const seen: string[] = [];
    for (const had of [true, false, "fails", "gone"] as const) {
      cooldown = had;
      seen.push(JSON.stringify(await clearCooldownAsSeen(member(pool), id)));
      // The clear itself is sent either way.
      assert.equal(asked.filter((path) => path.endsWith("/cooldown/clear")).length, 1);
    }
    return seen;
  };
  // Cleared, nothing to clear, or Home failing to answer: the same bytes.
  const [cleared, nothing, failing, gone] = await answers("b");
  assert.equal(cleared, nothing);
  assert.equal(cleared, failing);
  assert.equal(cleared, gone);
  assert.equal(cleared, JSON.stringify({ ok: true, value: { requested: true } }));
  // Without the pool view nobody can say they may read it either.
  const [unseen, ...others] = await answers("a", "fails");
  for (const other of others) assert.equal(other, unseen);
  // An account they may read answers whether a cooldown was cleared, and a failure as one.
  const readable = await answers("a");
  assert.deepEqual(readable.slice(0, 2), [
    JSON.stringify({ ok: true, value: { cleared: true } }),
    JSON.stringify({ ok: true, value: { cleared: false } }),
  ]);
  assert.deepEqual([JSON.parse(readable[2]!).ok, JSON.parse(readable[3]!).ok], [false, false]);
  // An account not in the pool at all is refused as such, as the pool view shows every member.
  cooldown = true;
  const outside = await clearCooldownAsSeen(member(), "z");
  assert.deepEqual(outside.ok === false && outside.error, "not_found");
});

// Spending follows the account's read rule: for an account the caller may not read, one refusal
// whatever its state, and the spend route is never asked, so neither its answer nor its time can
// depend on that state.
const spendOf = (id: string) => ({ id, creditId: "credit-1", requestId: "request-1" });
const refusedSpend = JSON.stringify({
  ok: false,
  error: "not_readable",
  message: "You may not read this account, so its resets can't be spent.",
});
for (const [state, answer] of Object.entries(spends))
  test(`a spend for an account the caller may not read is refused the same with ${state}`, async () => {
    spend = answer;
    assert.equal(JSON.stringify(await useResetAsSeen(member(), spendOf("b"))), refusedSpend);
    assert.deepEqual(asked, []);
  });

test("a spend for an account the caller may read answers as the pool does, as before", async () => {
  for (const answer of Object.values(spends)) {
    spend = answer;
    const ctx = member();
    const before = await control(ctx, "/accounts/a/resets/use", {
      method: "POST",
      body: { creditId: "credit-1", requestId: "request-1" },
    });
    const now = await useResetAsSeen(member(), spendOf("a"));
    assert.deepEqual(now, before);
    assert.equal(asked.length, 1);
  }
});

test("a spend for an account the caller may read sends the pool the credit's kind and scope", async () => {
  spend = spends["the account at its limit, with a grant the caller holds"]!;
  await useResetAsSeen(member(), {
    ...spendOf("a"),
    kind: "weekly",
    scope: { kind: "account" },
  });
  assert.deepEqual(spentWith, {
    creditId: "credit-1",
    requestId: "request-1",
    kind: "weekly",
    scope: { kind: "account" },
  });
});

// A refusal about the caller says nothing about the account, so it comes back as it is.
test("a cooldown clear refused for the caller says so, for any account", async () => {
  cooldown = "not owner";
  for (const id of ["a", "b"]) {
    const answer = await clearCooldownAsSeen(member(), id);
    assert.deepEqual(answer.ok === false && answer.error, "not_owner");
  }
  cooldown = true;
});
