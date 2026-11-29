import { spawnSync } from "node:child_process";
import { existsSync } from "node:fs";
import { join } from "node:path";
import { run } from "../process.ts";

export function e2eCorrections(root: string) {
  return [
    "hitl-inventory-lifetime",
    "resource-prefetch-settled",
    "listed-account-bindings-readiness",
    "webhook-removal-recovery",
    "atlassian-fixture-preparation",
    "sso-billing-settlement",
    "retained-pool-overview",
    "enough-accounts-presentation",
    "topic-scoped-pool-fixtures",
    "executor-v2-fixtures",
    "embedded-app-assertion-diagnostics",
    "embedded-browser-boundaries",
    "setup-http-status",
    "accounts-traffic-pending",
    "accounts-traffic-unavailable",
    "accounts-traffic-complete",
    "held-reads-answer",
  ]
    .map((name) => join(root, `e2e/${name}.patch`))
    .filter(existsSync);
}

/** Test-only corrections follow the carried scenarios without rewriting an immutable carry. */
export function prepareE2e(root: string, upstream: string) {
  for (const patch of e2eCorrections(root)) {
    const applied = spawnSync("git", ["apply", "--reverse", "--check", patch], {
      cwd: upstream,
      stdio: "ignore",
    });
    if (applied.status === 0) continue;
    run("git", ["apply", "--check", "--whitespace=error-all", patch], upstream);
    run("git", ["apply", "--whitespace=error-all", patch], upstream);
  }
}
