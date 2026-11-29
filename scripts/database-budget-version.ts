/**
 * The version the release deployed: the one serving the whole script, read after the apply.
 * Readiness is judged against it, so an entrypoint or controller still on the previous upload is
 * never mistaken for the release.
 */
export const servedVersion =
  (source: NodeJS.ProcessEnv, script: string) =>
  async (signal: AbortSignal): Promise<string> => {
    const [{ servingVersion }, { FetchHttpClient }, { Effect, Redacted }] = await Promise.all([
      import("./release/worker-version.ts"),
      import("effect/http"),
      import("effect"),
    ]);
    return Effect.runPromise(
      servingVersion({
        accountId: source.CLOUDFLARE_ACCOUNT_ID ?? "",
        token: Redacted.make(source.CLOUDFLARE_API_TOKEN ?? ""),
        script,
      }).pipe(Effect.provide(FetchHttpClient.layer)),
      { signal },
    );
  };
