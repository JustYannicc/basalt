/**
 * The exit-node run's throwaway certificate authority. It lives only in one directory of the
 * runner for one run: it signs the control server's certificate from a CSR the machine made, so
 * the machine's TLS key never leaves the machine and this key never leaves the runner. Its name
 * constraints admit IPv4 addresses and one `.invalid` name only, so even a leaked key could not
 * vouch for any real host name.
 */
import { execFile } from "node:child_process";
import { randomBytes } from "node:crypto";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { promisify } from "node:util";

const run = promisify(execFile);
const ipv4 = /^(?:(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)\.){3}(?:25[0-5]|2[0-4]\d|1\d\d|[1-9]?\d)$/u;
const pem = (label: string) =>
  new RegExp(`^-----BEGIN ${label}-----\\n[A-Za-z0-9+/=\\n]+-----END ${label}-----\\n?$`, "u");
export const isCertificate = (text: string) => pem("CERTIFICATE").test(text);
export const isCertificateRequest = (text: string) => pem("CERTIFICATE REQUEST").test(text);

export interface ScratchAuthority {
  /** The CA certificate, the only trust root the scratch gateway image and exit node get. */
  readonly certificate: string;
  /** A server certificate for the machine's address, for the key behind `request`. */
  sign(request: string, address: string): Promise<string>;
  /** Deletes the key and everything else the authority wrote. */
  remove(): Promise<void>;
}

/** Failures name the step only: openssl's own output can quote the address. */
async function openssl(openssl: string, step: string, args: string[], cwd: string) {
  try {
    await run(openssl, args, { cwd, timeout: 30_000 });
  } catch {
    throw new Error(`route_scratch_ca_${step}_failed`);
  }
}

export async function scratchAuthority(
  base: string,
  options: { openssl?: string } = {},
): Promise<ScratchAuthority> {
  const binary = options.openssl ?? "openssl";
  const dir = await mkdtemp(join(base, "route-scratch-ca-"));
  try {
    await openssl(
      binary,
      "create",
      [
        "req",
        "-x509",
        "-newkey",
        "ec",
        "-pkeyopt",
        "ec_paramgen_curve:P-256",
        "-nodes",
        "-keyout",
        "ca.key",
        "-out",
        "ca.pem",
        "-days",
        "1",
        "-subj",
        "/CN=route scratch run authority",
        "-addext",
        "basicConstraints=critical,CA:TRUE,pathlen:0",
        "-addext",
        "keyUsage=critical,keyCertSign,cRLSign",
        "-addext",
        "nameConstraints=critical,permitted;DNS:route-scratch.invalid,permitted;IP:0.0.0.0/0.0.0.0",
      ],
      dir,
    );
  } catch (error) {
    await rm(dir, { recursive: true, force: true });
    throw error;
  }
  const certificate = await readFile(join(dir, "ca.pem"), "utf8");
  let signed = 0;
  return {
    certificate,
    async sign(request, address) {
      if (!isCertificateRequest(request)) throw new Error("route_scratch_ca_request_invalid");
      if (!ipv4.test(address)) throw new Error("route_scratch_ca_address_invalid");
      signed += 1;
      const name = `leaf-${signed}`;
      await writeFile(join(dir, `${name}.csr`), request, { mode: 0o600 });
      await writeFile(
        join(dir, `${name}.ext`),
        [
          `subjectAltName=IP:${address}`,
          "basicConstraints=critical,CA:FALSE",
          "keyUsage=critical,digitalSignature",
          "extendedKeyUsage=serverAuth",
          "",
        ].join("\n"),
        { mode: 0o600 },
      );
      await openssl(
        binary,
        "sign",
        [
          "x509",
          "-req",
          "-in",
          `${name}.csr`,
          "-CA",
          "ca.pem",
          "-CAkey",
          "ca.key",
          "-set_serial",
          `0x${randomBytes(16).toString("hex")}`,
          "-days",
          "1",
          "-extfile",
          `${name}.ext`,
          "-out",
          `${name}.pem`,
        ],
        dir,
      );
      const leaf = await readFile(join(dir, `${name}.pem`), "utf8");
      if (!isCertificate(leaf)) throw new Error("route_scratch_ca_sign_failed");
      return leaf;
    },
    remove: () => rm(dir, { recursive: true, force: true }),
  };
}
