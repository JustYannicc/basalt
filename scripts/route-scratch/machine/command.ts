/**
 * How the run talks to its machine: fixed command text around values that passed a strict shape
 * check, and failures that carry codes only. A command may hold a certificate or a pre-auth key,
 * and its output tailnet addresses, so neither ever reaches an error.
 */
import { BoatError, type BoatClient, type CommandResult } from "../boat.ts";

export type MachineErrorCode =
  | "machine_props_refused"
  | "machine_not_ready"
  | "machine_firewall_failed"
  | "machine_agent_failed"
  | "machine_setup_failed"
  | "machine_csr_failed"
  | "machine_install_failed"
  | "machine_preauth_failed"
  | "machine_approve_failed"
  | "machine_nodes_failed"
  | "machine_node_missing"
  | "machine_delete_failed"
  | "machine_routes_failed"
  | "machine_echo_failed"
  | "machine_exit_failed"
  | "machine_exit_remove_failed";

/** Its message holds the code, the command's exit code and Boat's own codes, and nothing else. */
export class MachineError extends Error {
  readonly code: MachineErrorCode;
  readonly exitCode: number | null | undefined;
  readonly boatStatus: number | undefined;
  readonly boatCode: string | undefined;
  constructor(code: MachineErrorCode, exitCode?: number | null, boat?: BoatError) {
    super(
      [code, exitCode === undefined ? undefined : `exit ${exitCode}`, boat?.message]
        .filter((part) => part !== undefined)
        .join(" "),
    );
    this.name = "MachineError";
    this.code = code;
    this.exitCode = exitCode;
    this.boatStatus = boat?.status;
    this.boatCode = boat?.boatCode;
  }
}

export const refused = () => new MachineError("machine_props_refused");

export const shapes = {
  /** A DNS label, as headscale gives node names. */
  name: /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/u,
  case: /^[a-z0-9-]{1,40}$/u,
  id: /^[0-9]{1,20}$/u,
  // headscale 0.28 and later: hskey-auth-<12>-<64>, both URL-safe base64 (hscontrol/db/preauth_keys.go).
  preauthKey: /^hskey-auth-[A-Za-z0-9_-]{12}-[A-Za-z0-9_-]{64}$/u,
  // headscale 0.29: hskey-authreq-<24>, URL-safe base64 (hscontrol/types/common.go).
  authId: /^hskey-authreq-[A-Za-z0-9_-]{24}$/u,
};

/** Single-quoted for bash; anything outside a narrow alphabet is refused, never escaped. */
export const quote = (value: string) => {
  if (!/^[A-Za-z0-9_.,:/+=@%\n -]*$/u.test(value)) throw refused();
  return `'${value}'`;
};

/** One or more PEM blocks of this label, normalised to LF with a final newline. */
export const pem = (text: string, label: "CERTIFICATE" | "CERTIFICATE REQUEST") => {
  const lines = text.replace(/\r\n/gu, "\n");
  const normal = lines.endsWith("\n") ? lines : `${lines}\n`;
  const block = `-----BEGIN ${label}-----\\n(?:[A-Za-z0-9+/=]{1,76}\\n)+-----END ${label}-----\\n`;
  if (normal.length > 16_384 || !new RegExp(`^(?:${block})+$`, "u").test(normal)) throw refused();
  return normal;
};

export const record = (value: unknown): Record<string, unknown> | undefined =>
  value !== null && typeof value === "object" && !Array.isArray(value)
    ? (value as Record<string, unknown>)
    : undefined;

export const parseJson = (code: MachineErrorCode, text: string): unknown => {
  try {
    return JSON.parse(text);
  } catch {
    throw new MachineError(code);
  }
};

export type Run = (
  code: MachineErrorCode,
  command: string,
  timeoutSeconds?: number,
) => Promise<string>;

/** Runs a command; a refusal, a lost answer or a non-zero exit becomes `code` and nothing more. */
export const runner =
  (boat: Pick<BoatClient, "exec">, sandboxId: string): Run =>
  async (code, command, timeoutSeconds = 60) => {
    let result: CommandResult;
    try {
      result = await boat.exec(sandboxId, command, { timeoutSeconds });
    } catch (error) {
      throw new MachineError(code, undefined, error instanceof BoatError ? error : undefined);
    }
    if (result.exitCode !== 0) throw new MachineError(code, result.exitCode);
    return result.stdout;
  };
