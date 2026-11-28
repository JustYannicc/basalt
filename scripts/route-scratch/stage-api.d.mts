/** The part of scripts/stage-cloudflare/api.mjs the scratch stage uses. */
export interface StageRow {
  readonly id?: string;
  readonly name?: string;
  readonly script?: string;
}
export interface StageImage {
  readonly name: string;
  readonly tags: readonly string[];
}
export interface KeptEntry {
  readonly digest: string;
  readonly type?: string;
}
export interface Standing {
  readonly entries: readonly unknown[];
  readonly gone: boolean;
  readonly kept?: readonly KeptEntry[];
  readonly facts: Readonly<Record<string, unknown>>;
}
export interface RemovedImage {
  readonly kept: readonly KeptEntry[];
  readonly deletes: Readonly<Record<string, unknown>>;
}
export interface StageWorkers {
  readonly applications: StageRow[];
  readonly namespaces: StageRow[];
  readonly scripts: StageRow[];
}
export interface StageCloudflare {
  readonly prefix: string;
  inventory(): Promise<StageWorkers>;
  remove(kind: "applications" | "scripts", row: StageRow): Promise<unknown>;
  images(): Promise<StageImage[]>;
  removeImage(image: StageImage): Promise<RemovedImage>;
  standing(image: StageImage): Promise<Standing>;
  subdomain(): Promise<string | undefined>;
}
export interface StageOptions {
  readonly accountId: string;
  readonly token: string;
  readonly prefix: string;
  readonly fetcher?: typeof fetch;
  readonly deadline?: number;
  readonly now?: () => number;
}
export declare const REQUEST_TIMEOUT_MS: number;
export declare function isCloudflareApiError(error: unknown): error is Error;
export declare function stageCloudflare(options: StageOptions): StageCloudflare;
/** Every stage tool's registered prefix (ownership.mjs). */
export declare const STAGE_PREFIXES: readonly string[];
/** Which names a registered prefix owns; throws on a prefix that could own a release name. */
export declare function stageOwnership(prefix: string): (name: unknown) => boolean;
