import { DurableObject } from "cloudflare:workers";
// One small module of the deploy library, so the bundle's source map names a patched dependency.
import { isPrimitive } from "alchemy/Util/data";

export class ArtifactsTokenCoordinator extends DurableObject {}

export default { fetch: () => new Response(String(isPrimitive("ok"))) };
