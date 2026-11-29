import assert from "node:assert/strict";
import { spawnSync } from "node:child_process";
import { chmodSync, mkdtempSync, rmSync, writeFileSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { RouteStorage } from "../../src/pool/route-assignments.ts";

/** What the route rig and the route confirmation test share: docker, waits, the vendor's CA. */
export function docker(args: string[], timeout = 60_000): string {
  const result = spawnSync("docker", args, { encoding: "utf8", timeout });
  assert.equal(result.status, 0, result.stderr);
  return result.stdout.trim();
}
export async function until<T>(probe: () => Promise<T | undefined>, timeout = 90_000): Promise<T> {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    try {
      const value = await probe();
      if (value !== undefined) return value;
    } catch {}
    await new Promise((resolve) => setTimeout(resolve, 500));
  }
  throw new Error("The route rig did not reach the expected state within the test budget");
}
/**
 * A CA made for this run only, and a certificate it signs for the vendor's token host. Only the
 * pool container trusts it, as its system root bundle, so a sign-in can finish against the stand-in.
 */
export function throwawayVendorCertificates(): string {
  const directory = mkdtempSync(join(tmpdir(), "basalt-route-vendor-"));
  try {
    return signVendorCertificates(directory);
  } catch (error) {
    rmSync(directory, { recursive: true, force: true });
    throw error;
  }
}
function signVendorCertificates(directory: string): string {
  const ssl = (...args: string[]) => {
    const result = spawnSync("openssl", args, { cwd: directory, encoding: "utf8" });
    assert.equal(result.status, 0, result.stderr);
  };
  writeFileSync(
    join(directory, "ca.ext"),
    // It can only ever vouch for the one host the stand-in plays.
    "basicConstraints=critical,CA:TRUE\nkeyUsage=critical,keyCertSign\n" +
      "nameConstraints=critical,permitted;DNS:api.anthropic.com,permitted;DNS:api.typesafe.ai\n",
  );
  writeFileSync(
    join(directory, "vendor.ext"),
    "subjectAltName=DNS:api.anthropic.com,DNS:api.typesafe.ai\nextendedKeyUsage=serverAuth\nbasicConstraints=CA:FALSE\n",
  );
  ssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "ca-key.pem");
  ssl("req", "-new", "-key", "ca-key.pem", "-subj", "/CN=route rig throwaway CA", "-out", "ca.csr");
  ssl(
    "x509",
    "-req",
    "-in",
    "ca.csr",
    "-signkey",
    "ca-key.pem",
    "-sha256",
    "-days",
    "1",
    "-extfile",
    "ca.ext",
    "-out",
    "ca.pem",
  );
  ssl("ecparam", "-name", "prime256v1", "-genkey", "-noout", "-out", "vendor-key.pem");
  ssl(
    "req",
    "-new",
    "-key",
    "vendor-key.pem",
    "-subj",
    "/CN=api.anthropic.com",
    "-out",
    "vendor.csr",
  );
  ssl(
    "x509",
    "-req",
    "-in",
    "vendor.csr",
    "-CA",
    "ca.pem",
    "-CAkey",
    "ca-key.pem",
    "-sha256",
    "-set_serial",
    "2",
    "-days",
    "1",
    "-extfile",
    "vendor.ext",
    "-out",
    "vendor.pem",
  );
  // Nothing can sign with this CA again once the run has its certificate.
  rmSync(join(directory, "ca-key.pem"));
  // The pool's own user reads the CA through a bind mount; only the stand-in (root) reads the key.
  chmodSync(directory, 0o755);
  for (const file of ["ca.pem", "vendor.pem"]) chmodSync(join(directory, file), 0o644);
  chmodSync(join(directory, "vendor-key.pem"), 0o600);
  return directory;
}
export function rows(value: unknown): Record<string, unknown>[] {
  return Array.isArray(value)
    ? value.filter((row): row is Record<string, unknown> => !!row && typeof row === "object")
    : [];
}
export function memory(): RouteStorage {
  const map = new Map<string, unknown>();
  return {
    get: async (key) => structuredClone(map.get(key)),
    put: async (key, value) => void map.set(key, structuredClone(value)),
    delete: async (key) => map.delete(key),
    list: async ({ prefix }) => new Map([...map].filter(([key]) => key.startsWith(prefix))),
  };
}
