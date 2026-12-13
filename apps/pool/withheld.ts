import type { Account } from "./contract.ts";

/**
 * Whether this viewer may not read the account's figures: its identity is unproved, or its provider
 * app refused them or doesn't let them inspect it. A read that failed counts too, because it can't
 * show the viewer may read it. The App tab and every answer about one account use this.
 */
export function withheldFromViewer(account: Account) {
  const view = account.nativeView;
  return (
    account.nativeAccountId === null ||
    (view !== undefined && (view.state === "denied" || !view.canInspect))
  );
}
