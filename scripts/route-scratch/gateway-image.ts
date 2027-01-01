/**
 * The exit-node run's gateway image: P1's image exactly as `containers/route-gateway` builds it,
 * plus two scratch-only layers that make the run's throwaway CA the only trust root. The context
 * is written for one run outside the repository, so the CA never becomes part of P1's image.
 */
import { copyFile, mkdir, readdir, readFile, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { fileURLToPath } from "node:url";
import { isCertificate } from "./ca.ts";

export const gatewaySource = fileURLToPath(
  new URL("../../containers/route-gateway/", import.meta.url),
);
export const scratchTrustPath = "/etc/route-scratch/ca.pem";

/** The two layers added after P1's last instruction. Tailscale's Go reads `SSL_CERT_FILE`. */
export const scratchLayers = [
  "",
  "# Scratch stage only: the run's throwaway CA is the only trust root.",
  `COPY scratch-ca.pem ${scratchTrustPath}`,
  `ENV SSL_CERT_FILE=${scratchTrustPath}`,
  "",
].join("\n");

/**
 * Writes the context into `dir`, which must not exist yet: a context left from another run would
 * carry that run's CA. The destroy step names the same path, so it is fixed per job.
 */
export async function gatewayImageContext(
  dir: string,
  caCertificate: string,
  source = gatewaySource,
) {
  if (!isCertificate(caCertificate)) throw new Error("route_scratch_gateway_ca_invalid");
  await mkdir(dir, { mode: 0o700 });
  // Top-level files only: P1's rig and tests stay out of the scratch image, as they do of P1's.
  for (const entry of await readdir(source, { withFileTypes: true }))
    if (entry.isFile()) await copyFile(join(source, entry.name), join(dir, entry.name));
  const dockerfile = await readFile(join(source, "Dockerfile"), "utf8");
  await writeFile(join(dir, "Dockerfile"), dockerfile.replace(/\n*$/u, "\n") + scratchLayers);
  await writeFile(join(dir, "scratch-ca.pem"), caCertificate, { mode: 0o644 });
  return dir;
}
