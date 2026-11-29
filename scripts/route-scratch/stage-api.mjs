// The shared stage caller, typed for this stage's TypeScript in stage-api.d.mts. Every Cloudflare
// read and delete the scratch stage makes goes through it.
export {
  REQUEST_TIMEOUT_MS,
  isCloudflareApiError,
  stageCloudflare,
} from "../stage-cloudflare/api.mjs";
export { STAGE_PREFIXES, stageOwnership } from "../stage-cloudflare/ownership.mjs";
