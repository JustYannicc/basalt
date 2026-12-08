/**
 * The scratch stage's account for its tests: the stage caller's recorded-shapes account holding a
 * deployed scratch stage beside production's resources and the other scratch stage's, with knobs
 * that fail requests the ways a real account can (a refusal, a garbled body, a runtime error that
 * quotes the request URL).
 */
import { scratchAccount, type Account } from "../cloudflare.ts";
import {
  application,
  fakeAccount,
  namespace,
  refusalBody,
  script,
  type FakeAccountOptions,
} from "./stage-account.mjs";

/** The digest the recorded-shapes registry gives each repository's own index. */
export const indexDigest = `sha256:${"a".repeat(64)}`;
export const gatewayImage = "basalt-route-scratch-1-route-gateway";

export interface FakeOptions {
  readonly accountId?: string;
  readonly token?: string;
  /** Every delete of the stage's image is refused. */
  readonly refuseImageDelete?: boolean;
  /** Requests whose URL matches answer with this HTTP status and a refusal body. */
  readonly refuse?: { readonly match: RegExp; readonly status: number };
  /** Requests whose URL matches answer 200 with a body that is not JSON. */
  readonly garble?: RegExp;
  /** Requests whose URL matches throw the way a failed connection does, URL in the message. */
  readonly reset?: RegExp;
}

export function fakeCloudflare(options: FakeOptions = {}) {
  const accountId = options.accountId ?? "acct";
  const refused = { status: 500 };
  const fake = fakeAccount({
    accountId,
    workersSubdomain: "scratch-sub",
    live: {
      applications: [
        application({ id: "app-1", name: gatewayImage }),
        application({ id: "app-2", name: "basalt-route-scratch-2-route-gateway" }),
        application({ id: "app-3", name: "basalt-production-poolcontainer" }),
      ],
      scripts: [script("basalt-route-scratch-1-pool"), script("basalt-production-poolworker")],
      namespaces: [
        namespace({ id: "ns-1", className: "RouteGateway", script: "basalt-route-scratch-1-pool" }),
        namespace({ id: "ns-2", className: "Pool", script: "basalt-production-poolworker" }),
      ],
    },
    tags: {
      [`${accountId}/${gatewayImage}`]: ["build1"],
      // The other scratch stage's image and production's: neither is this stage's.
      [`${accountId}/basalt-route-scratch-2-route-gateway`]: ["v1"],
      [`${accountId}/basalt-poolcontainer-production`]: ["v1"],
    },
    cloudflare: {
      pageSize: 5,
      ...(options.refuseImageDelete
        ? { refuse: { [indexDigest]: refused }, refuseTag: { build1: refused } }
        : {}),
    },
  });

  const fetcher = (async (input: string | URL | Request, init?: RequestInit) => {
    const url = String(input);
    const method = init?.method ?? "GET";
    if (options.reset?.test(url)) throw new TypeError(`fetch failed: ${method} ${url}`);
    if (options.refuse?.match.test(url))
      return Response.json(refusalBody([{ code: 7003, message: `no route for ${url}` }]), {
        status: options.refuse.status,
      });
    if (options.garble?.test(url)) return new Response(`<html>${url}</html>`);
    return fake.fetcher(input, init);
  }) as typeof fetch;

  const account = (extra: { now?: () => number; deadline?: number } = {}) =>
    scratchAccount(
      {
        accountId,
        token: options.token ?? "fake-token",
        fetcher,
        // A test never waits out a read-back pause.
        wait: async () => undefined,
        ...extra,
      },
      "test-route-scratch-1",
    );
  return { ...fake, account };
}

/** Names that look like the stage's own and are not: other stages, production and odd spellings. */
export const lookalikes = {
  applications: [
    "basalt-route-scratch-10-route-gateway",
    "basalt-route-scratch-1x-route-gateway",
    "basalt-route-scratch-1",
    "Basalt-route-scratch-1-route-gateway",
    "basalt-route-scratch-2-route-gateway",
    "basalt-production-poolcontainer",
    "basalt-test-rehearsal-1-pool-runtime-blue",
    "basalt-preview-pr-1-pool",
    "basalt-test-pr-1-pool",
    "basalt-test-route-scratch-1-poolworker",
    "basalt-180-scale-pool",
    "basalt-emulated-upstream-pool",
    "basalt-route-scratch-routegateway-test-route-scratch-1-abcdefghijklmnop",
    "basalt-route-scratch-1\u2010route-gateway",
    "basalt-route-scratch",
    "basalt-route-scratch-",
  ],
  scripts: [
    "basalt-route-scratch-10-pool",
    "basalt-route-scratch-2-pool",
    "basalt-production-poolworker",
    "basalt-route-scratch-1",
    "basalt-test-route-scratch-1-poolworker",
    "basalt-test-rehearsal-1-poolworker",
  ],
  repositories: [
    "acct/basalt-route-scratch-10-route-gateway",
    "acct/basalt-route-scratch-2-route-gateway",
    "acct/basalt-poolcontainer-production",
    "acct/basalt-poolcontainer-test-route-scratch-1",
    "acct/basalt-test-route-scratch-1-poolworker",
    "acct/basalt-routegateway-production",
    "other/basalt-route-scratch-1-route-gateway",
    "acct/basalt-route-scratch-1",
  ],
};

/**
 * The deployed stage among every look-alike, on a registry that answers as Cloudflare's does.
 * `registry` sets that registry's knobs (stage-cloudflare's fake account).
 */
export function lookalikeCloudflare(registry: FakeAccountOptions["cloudflare"] = {}) {
  const fake = fakeAccount({
    accountId: "acct",
    live: {
      applications: [
        application({ id: "app-own", name: gatewayImage }),
        ...lookalikes.applications.map((name, index) => application({ id: `app-x${index}`, name })),
      ],
      scripts: [script("basalt-route-scratch-1-pool"), ...lookalikes.scripts.map(script)],
      namespaces: [
        namespace({
          id: "ns-own",
          className: "RouteGateway",
          script: "basalt-route-scratch-1-pool",
        }),
        // A look-alike name whose Worker is production's.
        namespace({
          id: "ns-prod",
          className: "Pool",
          script: "basalt-production-poolworker",
          name: "basalt-route-scratch-1-pool_Pool",
        }),
      ],
    },
    tags: {
      [`acct/${gatewayImage}`]: ["build1"],
      ...Object.fromEntries(lookalikes.repositories.map((repository) => [repository, ["v1"]])),
    },
    cloudflare: { pageSize: 5, ...registry },
  });
  const account = (extra: Partial<Omit<Account, "accountId" | "token">> = {}) =>
    scratchAccount(
      {
        accountId: "acct",
        token: "fake-token",
        fetcher: fake.fetcher,
        wait: async () => undefined,
        ...extra,
      },
      "test-route-scratch-1",
    );
  return { ...fake, account };
}

/** `fetcher`, with every request whose URL matches refused with `status` once a delete was sent. */
export function refusedAfterDelete(fetcher: typeof fetch, match: RegExp, status: number) {
  let deleted = false;
  return (async (input: string | URL | Request, init?: RequestInit) => {
    if (init?.method === "DELETE") deleted = true;
    if (deleted && match.test(String(input)) && (init?.method ?? "GET") === "GET")
      return Response.json(refusalBody([{ code: 7003, message: "refused" }]), { status });
    return fetcher(input, init);
  }) as typeof fetch;
}
