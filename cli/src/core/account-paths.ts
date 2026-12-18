import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveMpasHome(
  flag?: string,
  env: NodeJS.ProcessEnv = process.env,
  userHome = homedir(),
): string {
  const selected = flag ?? env.MPAS_HOME;
  if (selected !== undefined && selected.trim() === "") {
    throw new Error(`${flag !== undefined ? "--home" : "MPAS_HOME"} must not be empty.`);
  }
  return resolve(selected ?? join(userHome, ".mpas"));
}

export function defaultCredentialDir(accountHome = resolveMpasHome()): string {
  return process.env.MPAS_CREDENTIAL_DIR ?? join(accountHome, "credentials");
}
