import assert from "node:assert/strict";
import { test } from "node:test";
import { decodeSelectedAccountView, SelectedAccountReadFailed } from "apps";
import { refreshAsSeen, resetAttemptAsSeen, resetCreditsAsSeen } from "./account-actions.ts";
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
