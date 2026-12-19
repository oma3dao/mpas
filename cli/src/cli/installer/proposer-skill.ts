import { constants } from "node:fs";
import { lstat, open, readFile, realpath } from "node:fs/promises";
import { basename, dirname, join, resolve, sep, parse } from "node:path";
import type { HomePaths } from "./account.js";
import { warn, type InstallerContext } from "./context.js";
import { InstallerError } from "./errors.js";
import { extractPreamble } from "./skills.js";
import type { FileChange } from "./txn.js";

const skill = join("mpas-proposer-cli", "SKILL.md");

async function inspect(path: string) {
  const info = await lstat(path).catch((error: NodeJS.ErrnoException) => {
    if (error.code !== "ENOENT") throw error;
    return undefined;
  });
  if (info?.isSymbolicLink()) {
    throw new InstallerError(
      `Symlink at ${path}. Check the harness's skills directory and choose a path without symlinks.`,
    );
  }
  return info;
}

export async function checkSkillPath(path: string) {
  const absolute = resolve(path);
  let parent = parse(absolute).root;
  const parts = absolute.slice(parent.length).split(sep);
  while (parts.length) {
    parent = join(parent, parts.shift()!);
    const info = await inspect(parent);
    if (info && parts.length && !info.isDirectory())
      throw new InstallerError(`Expected a directory at ${parent}.`);
    if (!parts.length) return info;
  }
}

// Resolve only the operator's root, before appending any installer-owned
// names. Keep that physical path for staging, recovery, reporting and history.
async function skillsRoot(dir: string): Promise<string> {
  let parent = resolve(dir);
  const missing: string[] = [];
  for (;;) {
    try {
      const resolved = await realpath(parent);
      if (!(await lstat(resolved)).isDirectory()) throw new InstallerError(`Expected a directory at ${parent}.`);
      return join(resolved, ...missing);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== "ENOENT") throw error;
      // A dangling link is not an absent folder we are free to create.
      await inspect(parent);
      if (dirname(parent) === parent) throw error;
      missing.unshift(basename(parent));
      parent = dirname(parent);
    }
  }
}

export async function prepareSkill(dir: string, ctx: InstallerContext) {
  const path = join(await skillsRoot(dir), skill);
  const info = await checkSkillPath(path);
  if (info && !info.isFile()) throw new InstallerError(`Expected a regular file at ${path}.`);
  const contents = await readFile(join(ctx.deps.skillsDir, skill));
  const preamble = extractPreamble(contents.toString("utf8"));
  let backup: string | undefined;
  let previous: Buffer | undefined;
  if (info) {
    const handle = await open(path, constants.O_RDONLY | constants.O_NOFOLLOW);
    try {
      previous = await handle.readFile();
      if (previous.equals(contents)) {
        return { preamble, report: `Reused mpas-proposer-cli at ${path}` };
      }
    } finally {
      await handle.close();
    }
    for (let i = 1; ; i++) {
      backup = join(dirname(path), i === 1 ? "SKILL-old.md" : `SKILL-old-${i}.md`);
      if (!(await inspect(backup))) break;
    }
  }
  const report = backup
    ? `Previous SKILL.md saved as ${basename(
        backup,
      )}.\nUpdated mpas-proposer-cli at ${path}\nPrevious instructions are no longer active.`
    : `Installed mpas-proposer-cli at ${path}`;
  const change: FileChange = {
    path,
    contents,
    mode: info ? info.mode & 0o777 : 0o600,
    skill: { backup, previous },
  };
  return { change, report, preamble };
}

export async function logSkill(paths: HomePaths, change: FileChange, ctx: InstallerContext) {
  const log = join(paths.home, "proposer", "skills.jsonl");
  const backup = change.skill?.backup;
  const entry = {
    timestamp: ctx.deps.now().toISOString(),
    action: backup ? "updated" : "installed",
    path: change.path,
    version: ctx.deps.packageVersion,
    backup: backup && basename(backup),
  };
  try {
    await checkSkillPath(join(await realpath(paths.home), "proposer"));
    const file = await open(
      log,
      constants.O_APPEND | constants.O_CREAT | constants.O_WRONLY | constants.O_NOFOLLOW | constants.O_NONBLOCK,
      0o600,
    );
    try {
      if (!(await file.stat()).isFile()) throw new Error("not a regular file");
      await file.write(JSON.stringify(entry) + "\n");
    } finally {
      await file.close();
    }
  } catch {
    warn(ctx, `Could not append skill installation history to ${log}.`);
  }
}
