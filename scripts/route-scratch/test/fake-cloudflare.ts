/**
 * The scratch stage's account for its tests: the stage caller's recorded-shapes account holding a
 * deployed scratch stage beside production's resources and the other scratch stage's, with knobs
 * that fail requests the ways a real account can (a refusal, a garbled body, a runtime error that
 * quotes the request URL).
 */
import { scratchAccount } from "../cloudflare.ts";
import { application, fakeAccount, namespace, refusalBody, script } from "./stage-account.mjs";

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
