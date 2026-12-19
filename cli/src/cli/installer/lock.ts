import { randomUUID } from "node:crypto";
import { link, readFile, readdir, rm, writeFile } from "node:fs/promises";
import { join } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { ensureDir, type HomePaths } from "./account.js";
import type { InstallerDependencies } from "./deps.js";
import { InstallerError } from "./errors.js";

interface LockRecord {
  pid: number;
  startedAt: string;
  admittingReader?: boolean;
}

async function readLock(path: string): Promise<{ text: string; record?: LockRecord } | undefined> {
  let text: string;
  try {
    text = await readFile(path, "utf8");
  } catch {
    return undefined;
  }
  try {
    return { text, record: JSON.parse(text) as LockRecord };
  } catch {
    return { text };
  }
}

export class HomeBusy extends InstallerError {
  constructor(reason: string) {
    super(`MPAS_HOME_BUSY: ${reason} Try again after that command finishes.`);
  }
}

const readerPattern = /^update\.reader\.(\d+)\.[a-f0-9-]{36}$/;

// Only the admission lock holder creates a reader entry or examines the
// reader set for a write. Each exiting reader removes only its own entry.
async function requireNoReaders(paths: HomePaths, deps: InstallerDependencies) {
  for (const name of await readdir(paths.home)) {
    const match = readerPattern.exec(name);
    if (!match) continue;
    const pid = Number(match[1]);
    if (pid === deps.pid || deps.isProcessAlive(pid)) {
      throw new HomeBusy(`A Proposer command (process ${pid}) is using ${paths.home}.`);
    }
    await rm(join(paths.home, name), { force: true });
  }
}

export async function registerReader(paths: HomePaths, deps: InstallerDependencies) {
  const path = join(paths.home, `update.reader.${deps.pid}.${randomUUID()}`);
  await writeFile(path, "", { mode: 0o600, flag: "wx" });
  return () => rm(path, { force: true });
}

/** Exclusive for updates. Runtime commands hold this only for admission and recovery. */
export async function acquireHomeLock(
  paths: HomePaths,
  deps: InstallerDependencies,
  admittingReader = false,
): Promise<() => Promise<void>> {
  await ensureDir(paths.home);
  const mine =
    JSON.stringify({
      pid: deps.pid,
      startedAt: deps.now().toISOString(),
      admittingReader,
      token: randomUUID(),
    }) + "\n";
  const until = performance.now() + 5000;
  do {
    try {
      // Publish a complete record. A concurrent reader must never mistake an
      // empty, just-created file for an abandoned lock.
      const temp = paths.lock + "." + randomUUID();
      await writeFile(temp, mine, { flag: "wx", mode: 0o600 });
      try {
        await link(temp, paths.lock);
      } finally {
        await rm(temp, { force: true });
      }
      const release = async () => {
        const current = await readLock(paths.lock);
        if (current?.text === mine) await rm(paths.lock, { force: true });
      };
      try {
        if (!admittingReader) await requireNoReaders(paths, deps);
        return release;
      } catch (error) {
        await release();
        throw error;
      }
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "EEXIST") throw error;
    }
    const held = await readLock(paths.lock);
    if (!held) continue;
    const pid = held.record?.pid;
    if (typeof pid === "number" && (pid === deps.pid || deps.isProcessAlive(pid))) {
      // A second reader can join as soon as the first registers. Never
      // wait out a download, a prompt or a remote workflow operation.
      if (held.record?.admittingReader) {
        await sleep(10);
        continue;
      }
      throw new HomeBusy(`Another mpas command (process ${pid}) is updating ${paths.home}.`);
    }
    // The holder is gone. Remove its lock only if it is still the same file, so a lock another command just took survives.
    const again = await readLock(paths.lock);
    if (again?.text === held.text) await rm(paths.lock, { force: true });
  } while (performance.now() < until);
  throw new HomeBusy(`Another mpas command is opening ${paths.home}.`);
}
