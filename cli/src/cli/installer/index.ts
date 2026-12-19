import { runProposer, parseProposer } from "./proposer.js";
import { existsSync } from "node:fs";
import type { CliIo, CliResult } from "../index.js";
import { homePaths, resolveHome } from "./account.js";
import { runConfig } from "./config.js";
import { createContext, type InstallerContext } from "./context.js";
import { defaultInstallerDependencies, type InstallerDependencies } from "./deps.js";
import { InstallerError, usageError } from "./errors.js";
import { runInit } from "./init.js";
import { runKeyRotate } from "./key-rotate.js";
import { acquireHomeLock, HomeBusy, registerReader } from "./lock.js";
import { runMcpAdd } from "./mcp-add.js";
import { runSigner } from "./signer.js";
import { recoverInterruptedUpdate } from "./txn.js";
import { runValidate } from "./validate.js";

export type { InstallerDependencies } from "./deps.js";

type InstallerCommand = (args: string[], ctx: InstallerContext) => Promise<number>;

const INSTALLER_ROOTS = new Set(["init", "config", "key", "mcp", "signer", "proposer"]);
const LEGACY_VALIDATE_FLAGS = ["--config-dir", "--credential-dir", "--bridge-dir"];

function flagValue(args: string[], flag: string): string | undefined {
  const index = args.indexOf(flag);
  if (index < 0) return undefined;
  if (args.indexOf(flag, index + 1) >= 0) throw usageError(`${flag} may be given only once.`);
  const value = args[index + 1];
  if (!value || value.startsWith("--")) throw usageError(`${flag} requires a value.`);
  return value;
}

/** Returns the installer command for these arguments, or undefined when another CLI command handles them. */
function selectCommand(args: string[], deps: InstallerDependencies): { command: InstallerCommand; rest: string[] } | undefined {
  const [first, second] = args;
  if (first === "proposer") return { command: runProposer, rest: args.slice(1) };
  if (first === "init") return { command: runInit, rest: args.slice(1) };
  if (first === "signer") return { command: runSigner, rest: args.slice(1) };
  if (first === "key" && second === "rotate") return { command: runKeyRotate, rest: args.slice(2) };
  if (first === "mcp" && second === "add") return { command: runMcpAdd, rest: args.slice(2) };
  if (first === "config" && second === "validate") {
    // The original command keeps its meaning whenever its flags or environment select the configs.
    if (LEGACY_VALIDATE_FLAGS.some((flag) => args.includes(flag))) return undefined;
    if (deps.env.MPAS_CONFIG_DIR || deps.env.MPAS_CREDENTIAL_DIR) return undefined;
    const paths = homePaths(resolveHome(flagValue(args, "--home"), deps));
    return existsSync(paths.account) ? { command: runValidate, rest: args.slice(2) } : undefined;
  }
  if (first === "config" && (second === undefined || second.startsWith("--"))) return { command: runConfig, rest: args.slice(1) };
  return undefined;
}

/**
 * Runs `mpas init`, `mpas config`, `mpas config validate`, `mpas key rotate`,
 * `mpas mcp add`, `mpas proposer`, and `mpas signer`. Returns undefined for every other command.
 */
export async function runInstallerCommand(
  args: string[],
  io: CliIo,
  overrides: Partial<InstallerDependencies> | undefined,
): Promise<CliResult | undefined> {
  if (!INSTALLER_ROOTS.has(args[0] ?? "")) return undefined;
  const deps = { ...defaultInstallerDependencies(), ...overrides };
  let release: (() => Promise<void>) | undefined;
  try {
    // Validate the selection before command routing, locking, or recovery can write.
    const paths = homePaths(resolveHome(flagValue(args, "--home"), deps));
    const selected = selectCommand(args, deps);
    if (!selected) return undefined;
    const ctx = createContext(deps, io);
    const proposer = selected.command === runProposer ? parseProposer(selected.rest) : undefined;
    const usage = proposer?.command === "help" && proposer.positionals.length === 0;
    if (!usage && (selected.command === runInit || existsSync(paths.home))) {
      const shared = proposer !== undefined && proposer.command !== "add";
      release = await acquireHomeLock(paths, deps, shared);
      const recovered = await recoverInterruptedUpdate(paths);
      if (recovered) io.stderr.write(`Note: ${recovered}\n`);
      if (shared) {
        const unlock = release;
        release = await registerReader(paths, deps);
        await unlock();
      }
    }
    return { exitCode: await selected.command(selected.rest, ctx) };
  } catch (error) {
    const message = args[0] === "proposer" && !(error instanceof InstallerError)
      ? "Proposer command failed. Check the installation, permissions and account. Use mpas proposer tasks to reconcile interrupted work."
      : error instanceof Error ? error.message : String(error);
    const refusedCall = error instanceof HomeBusy && args[0] === "proposer" && args[1] === "call";
    io.stderr.write(`${message}${refusedCall ? " No task was created. No request was sent." : ""}\n`);
    return { exitCode: error instanceof InstallerError ? error.exitCode : 1 };
  } finally {
    await release?.();
  }
}
