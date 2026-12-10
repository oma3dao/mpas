import { homedir } from "node:os";
import { join, resolve } from "node:path";

export function resolveMpasHome(
  flag?: string,
  env: NodeJS.ProcessEnv = process.env,
  userHome = homedir(),
): string {
  return resolve(flag ?? env.MPAS_HOME ?? join(userHome, ".mpas"));
}

export function defaultCredentialDir(accountHome = resolveMpasHome()): string {
  return process.env.MPAS_CREDENTIAL_DIR ?? join(accountHome, "credentials");
}
