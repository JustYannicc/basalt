/**
 * What the 1008 and 1013 checks do with a tunnel, in a process of its own as run.ts is: open it to
 * the address given, await only its close, print the close code and end. A rejection nobody
 * handled ends this process with a failure, as it would end run.ts.
 */
import { tunnel } from "../checks.ts";

const refused = tunnel(process.argv[2]!);
console.log((await refused.closed).code);
