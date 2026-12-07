import { execFile } from "node:child_process";
import { X509Certificate } from "node:crypto";
import { readFileSync } from "node:fs";
import { mkdtemp, readFile, rm, writeFile } from "node:fs/promises";
import { isIP } from "node:net";
import { tmpdir } from "node:os";
import { join } from "node:path";
import { createSecureContext } from "node:tls";
import { promisify } from "node:util";
import { maxPemSize } from "../shared/contracts";

export type TlsCredential = { pem: string } | { certFile: string; keyFile: string };
const run = promisify(execFile);
const certificateBlock = /-----BEGIN CERTIFICATE-----[\s\S]*?-----END CERTIFICATE-----/g;

export function certificatePem(input: string) {
  const chain = input.match(certificateBlock);
  if (!chain?.length) throw new Error("No TLS certificate is configured.");
  try {
    return chain.map((block) => new X509Certificate(block).toString()).join("");
  } catch {
    throw new Error("Could not export the TLS certificate chain.");
  }
}

export function validatePem(input: string) {
  if (Buffer.byteLength(input) > maxPemSize) throw new Error("The TLS PEM exceeds 128 KiB.");
  const chain = input.match(certificateBlock);
  const keys = input.match(/-----BEGIN ((?:RSA |EC )?PRIVATE KEY)-----[\s\S]*?-----END \1-----/g);
  if (!chain?.length || keys?.length !== 1) {
    throw new Error("The PEM must contain a certificate chain and one unencrypted private key.");
  }
  const pem = [...chain, keys[0]].join("\n") + "\n";
  try { createSecureContext({ cert: pem, key: pem, minVersion: "TLSv1.2" }); }
  catch { throw new Error("The TLS certificate and private key are invalid or do not match."); }
  return pem;
}

export function credentialPem(credential: TlsCredential) {
  if ("pem" in credential) return credential.pem;
  let input: string;
  try {
    input = readFileSync(credential.certFile, "utf8");
    if (credential.certFile !== credential.keyFile) input += "\n" + readFileSync(credential.keyFile, "utf8");
  } catch {
    throw new Error("Could not read the saved TLS certificate and private key files.");
  }
  return validatePem(input);
}

export async function generatePem(publicUrl: string) {
  const url = publicUrl ? new URL(publicUrl) : undefined;
  if (!url || url.protocol !== "https:") throw new Error("Enter an HTTPS client access URL to generate a certificate.");
  const host = url.hostname.replace(/^\[|\]$/g, "");
  const san = isIP(host) ? "IP:" + host : "DNS:" + host;
  if (!isIP(host) && !/^[a-z0-9-]+(?:\.[a-z0-9-]+)*\.?$/i.test(host)) {
    throw new Error("Use a valid hostname or IP address in the HTTPS client access URL.");
  }
  const directory = await mkdtemp(join(tmpdir(), "paseo-a2a-tls-"));
  const cert = join(directory, "cert.pem");
  const key = join(directory, "key.pem");
  const config = join(directory, "openssl.cnf");
  try {
    // Avoid inheriting the host's default CA extensions for a server certificate.
    await writeFile(config, "[req]\ndistinguished_name = dn\n[dn]\n");
    await run("openssl", ["req", "-config", config, "-x509", "-newkey", "rsa:2048", "-nodes", "-sha256", "-days", "365",
      "-subj", "/CN=Paseo A2A", "-addext", "subjectAltName=" + san,
      "-addext", "extendedKeyUsage=serverAuth", "-keyout", key, "-out", cert], { timeout: 15_000 });
    return validatePem(await readFile(cert, "utf8") + "\n" + await readFile(key, "utf8"));
  } catch {
    throw new Error("Could not generate the TLS PEM. Check that OpenSSL is available on the Paseo host.");
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
}
