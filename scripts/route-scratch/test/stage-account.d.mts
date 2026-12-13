/** The part of scripts/stage-cloudflare/test the scratch stage's tests use. */
export interface Call {
  readonly method: string;
  readonly host: string;
  readonly path: string;
  readonly url: string;
  readonly body?: string;
}
export interface RegistryRefusal {
  readonly status?: number;
  readonly code?: string;
  /** Accepted, yet the manifest stays listed. */
  readonly stays?: boolean;
}
/** A manifest the registry made itself. */
export interface RegistryArtifact {
  readonly digest: string;
  readonly type?: string;
  readonly body?: object;
  readonly refuse?: RegistryRefusal;
  readonly read?: number;
}
export interface FakeAccountOptions {
  readonly accountId?: string;
  readonly live?: Readonly<Record<string, readonly object[]>>;
  readonly tags?: Readonly<Record<string, readonly string[]>>;
  readonly workersSubdomain?: string;
  readonly cloudflare?: {
    readonly pageSize?: number;
    readonly refuse?: Readonly<Record<string, RegistryRefusal>>;
    readonly refuseTag?: Readonly<Record<string, RegistryRefusal>>;
    readonly collectAfter?: number;
    readonly artifacts?: readonly RegistryArtifact[];
    /** The registry ends a tag list with an empty page that still links on. */
    readonly emptyEnd?: boolean;
  };
}
export interface FakeAccount {
  readonly live: Record<string, object[]> & { tags: Record<string, string[]> };
  readonly calls: Call[];
  readonly fetcher: typeof fetch;
}
export declare function fakeAccount(options?: FakeAccountOptions): FakeAccount;
export declare function application(row: { id: string; name: string }): object;
export declare function namespace(row: {
  id: string;
  className: string;
  script: string;
  name?: string;
}): object;
export declare function script(id: string): object;
export declare function refusalBody(errors: readonly object[]): object;
