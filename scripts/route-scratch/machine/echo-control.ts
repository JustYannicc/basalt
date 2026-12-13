/**
 * The run's side of the stand-in's control: reached only through `echoctl.py` on the machine,
 * never over TCP, and answering with counts and comparisons, never an address.
 */
import { MachineError, parseJson, quote, record, refused, shapes, type Run } from "./command.ts";
import { paths } from "./setup.ts";

type Counts = { readonly exit: number; readonly gateway: number; readonly other: number };
export interface EchoVerdict {
  readonly case: string;
  /** Complete request lines from each class of caller while the case was active. */
  readonly requests: Counts;
  /** Connections that carried no request line, by the case active when they opened. */
  readonly handshakes: Counts;
  /** Requests to paths the run never calls, such as a scanner's; reported, not counted above. */
  readonly strays: Counts;
  readonly classesKnown: ReadonlyArray<"exit" | "gateway">;
}

export interface EchoControl {
  mark(caseName: string): Promise<void>;
  /** Fails when the case saw no caller, so a lost baseline can't read as a verdict. */
  learn(cls: "exit" | "gateway", caseName: string): Promise<void>;
  verdict(caseName: string): Promise<EchoVerdict>;
  same(a: string, b: string): Promise<boolean>;
  /** Both cases saw callers, and no address called in both, compared on the machine. */
  disjoint(a: string, b: string): Promise<boolean>;
}

const failed = "machine_echo_failed" as const;
const count = (value: unknown) => Number.isInteger(value) && (value as number) >= 0;
const counts = (value: unknown): Counts | undefined => {
  const found = record(value);
  return found && count(found.exit) && count(found.gateway) && count(found.other)
    ? { exit: found.exit as number, gateway: found.gateway as number, other: found.other as number }
    : undefined;
};
const checkCases = (...cases: string[]) => {
  if (!cases.every((name) => shapes.case.test(name))) throw refused();
};

export function echoControl(run: Run): EchoControl {
  const echoctl = async (verb: string, args: readonly string[]) => {
    const command = `python3 -I ${paths.echoctl} ${verb} ${args.map(quote).join(" ")}`;
    const reply = record(parseJson(failed, (await run(failed, command)).trim()));
    if (!reply) throw new MachineError(failed);
    return reply;
  };
  return {
    mark: async (caseName) => {
      checkCases(caseName);
      if ((await echoctl("mark", [caseName])).ok !== true) throw new MachineError(failed);
    },
    learn: async (cls, caseName) => {
      if (cls !== "exit" && cls !== "gateway") throw refused();
      checkCases(caseName);
      const reply = await echoctl("learn", [cls, caseName]);
      if (reply.ok !== true || !count(reply.addresses) || (reply.addresses as number) < 1)
        throw new MachineError(failed);
    },
    verdict: async (caseName) => {
      checkCases(caseName);
      const reply = await echoctl("verdict", [caseName]);
      const requests = counts(reply.requests);
      const handshakes = counts(reply.handshakes);
      const strays = counts(reply.strays);
      const known = reply.classesKnown;
      if (
        reply.case !== caseName ||
        !requests ||
        !handshakes ||
        !strays ||
        !Array.isArray(known) ||
        !known.every((cls) => cls === "exit" || cls === "gateway")
      )
        throw new MachineError(failed);
      return {
        case: caseName,
        requests,
        handshakes,
        strays,
        classesKnown: known as Array<"exit" | "gateway">,
      };
    },
    same: async (a, b) => {
      checkCases(a, b);
      const reply = await echoctl("same", [a, b]);
      if (typeof reply.same !== "boolean") throw new MachineError(failed);
      return reply.same;
    },
    disjoint: async (a, b) => {
      checkCases(a, b);
      const reply = await echoctl("disjoint", [a, b]);
      if (typeof reply.disjoint !== "boolean") throw new MachineError(failed);
      return reply.disjoint;
    },
  };
}
