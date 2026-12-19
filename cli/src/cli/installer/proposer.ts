import { Ajv } from "ajv";
import { Ajv2020 } from "ajv/dist/2020.js";
import { buffer } from "node:stream/consumers";
import { baseUrl, catalog, parseBytes, prepareApplication, type Tool } from "../../proposer/catalog.js";
import { homePaths, requireAccount, resolveHome } from "./account.js";
import { parseInstallerArgs, type FlagKind } from "./args.js";
import { say, warn, type InstallerContext } from "./context.js";
import { InstallerError, usageError } from "./errors.js";
import { logSkill, prepareSkill } from "./proposer-skill.js";
import { homeFlag } from "./shell.js";
import { checkApplicationName, parseSourceUrl } from "./source.js";
import { commitChanges } from "./txn.js";

export const proposerUsage = [
  "mpas proposer add <source-url> --skills-dir <dir> [--name <name>] [--routes <file>] [--replace-config]",
  "mpas proposer apps",
  "mpas proposer help [<application-did> [<tool>]]",
  "mpas proposer call <application-did> <tool> [--verifier-did <did>] [--json <object|->]",
  "mpas proposer tasks",
  "mpas proposer status <task-id>",
  "Append --home <dir> to use another account. Discover with apps and help, call once, then follow status.",
  "If output is lost, find the existing task with tasks before taking further action.",
];

const commands = new Map<string, [number, number, Record<string, FlagKind>]>([
  [
    "add",
    [1, 1, { "--skills-dir": "value", "--name": "value", "--routes": "value", "--replace-config": "boolean" }],
  ],
  ["apps", [0, 0, {}]],
  ["help", [0, 2, {}]],
  ["call", [2, 2, { "--verifier-did": "value", "--json": "value" }]],
  ["tasks", [0, 0, {}]],
  ["status", [1, 1, {}]],
]);

/** Check usage before taking a lock or recovering a pending update. */
export function parseProposer([command, ...args]: string[]) {
  const spec = commands.get(command);
  if (!spec) throw usageError(proposerUsage.join("\n"));
  if (command === "add") {
    const i = args.indexOf("--skills-dir");
    if (i === -1 || !args[i + 1]?.trim() || args[i + 1].startsWith("--")) {
      throw usageError("mpas proposer add requires --skills-dir <dir>.");
    }
  }
  const [min, max, flags] = spec;
  const parsed = parseInstallerArgs(args, { "--home": "value", ...flags }, `mpas proposer ${command}`);
  if (
    parsed.positionals.length < min ||
    parsed.positionals.length > max ||
    parsed.positionals.some((arg) => !arg.trim())
  ) {
    throw usageError(proposerUsage.join("\n"));
  }
  return { command, ...parsed };
}

export async function toolArguments(tool: Tool, input: string | undefined) {
  const args = parseBytes(
    input === "-" ? await buffer(process.stdin) : Buffer.from(input ?? "{}"),
    "tool arguments",
  );
  if (!args || typeof args !== "object" || Array.isArray(args))
    throw usageError("Expected a JSON object for the tool arguments.");
  // JCS cannot sign non-finite values or unpaired UTF-16 surrogates.
  const check = (value: unknown): void => {
    if (
      (typeof value === "number" && !Number.isFinite(value)) ||
      (typeof value === "string" && /[\uD800-\uDFFF]/u.test(value))
    ) {
      throw usageError("Expected finite numbers and well-formed Unicode in tool arguments.");
    }
    if (value && typeof value === "object")
      for (const [key, child] of Object.entries(value)) {
        check(key);
        check(child);
      }
  };
  check(args);
  const schema = tool.inputSchema;
  const options = {
    strictSchema: true,
    strictTypes: false,
    strictTuples: false,
    ownProperties: true,
    logger: false as const,
  };
  const ajv =
    schema.$schema === "http://json-schema.org/draft-07/schema#" ||
    schema.$schema === "http://json-schema.org/draft-07/schema"
      ? new Ajv(options)
      : new Ajv2020(options);
  try {
    // Synchronous compilation only. No remote references, transforms or default values.
    const validate = ajv.compile(schema);
    if ("$async" in validate || !validate(args)) throw new Error();
  } catch {
    throw usageError(
      "Tool arguments do not match the installed schema or the schema requires unsupported validation.",
    );
  }
  return args;
}

export async function runProposer(args: string[], ctx: InstallerContext): Promise<number> {
  const {
    command,
    positionals: [first, second],
    values,
    booleans,
  } = parseProposer(args);
  if (command === "help" && !first) {
    say(ctx, proposerUsage.join("\n"));
    return 0;
  }
  const paths = homePaths(resolveHome(values.get("--home"), ctx.deps));
  const account = await requireAccount(paths, homeFlag(paths, ctx.deps));
  if (!account.roles.includes("proposer"))
    throw new InstallerError("Initialize the Proposer role with mpas init proposer.");
  const output = (result: unknown) => {
    say(ctx, JSON.stringify(result));
    return 0;
  };
  if (command === "add") {
    const source = parseSourceUrl(baseUrl(first, "source URL"));
    const name = checkApplicationName(values.get("--name") ?? source.defaultName);
    const skill = await prepareSkill(values.get("--skills-dir")!, ctx);
    const { app, changes } = await prepareApplication(
      ctx,
      paths,
      account,
      source,
      name,
      values.get("--routes"),
      booleans.has("--replace-config"),
    );
    if (skill.change) changes.push(skill.change);
    if (changes.length) await commitChanges(paths, changes, ctx.deps);
    if (skill.change) await logSkill(paths, skill.change, ctx);
    say(
      ctx,
      [
        `Source: ${app.source}`,
        `Application DID: ${app.applicationDid}`,
        `Plugin artifact DID: ${app.artifactDid}`,
        `Destinations: ${JSON.stringify(app.destinations)}`,
        `README: ${source.readmeUrl}`,
        skill.report,
        skill.preamble,
        `Inspect tools with mpas proposer help ${app.applicationDid}${homeFlag(paths, ctx.deps)}`,
      ].join("\n"),
    );
    return 0;
  }
  if (command === "tasks" || command === "status") {
    const { observe } = await import("../../proposer/tasks.js");
    return output(await observe(paths, account, first));
  }
  const apps = await catalog(paths, account, first, (problem) => warn(ctx, problem));
  if (command === "apps")
    return output(
      apps.map(({ name, applicationDid, executionProfile, destinations }) => ({
        name,
        applicationDid,
        executionProfile,
        destinations,
      })),
    );
  const app = apps.find((item) => item.applicationDid === first);
  if (!app) throw usageError("Unknown application DID. Use mpas proposer apps.");
  if (!second) return output(app.tools.map(({ name, description }) => ({ name, description })));
  const tool = app.tools.find((t) => t.name === second);
  if (!tool) throw usageError("Unknown tool. Use its exact name from mpas proposer help.");
  if (command === "help") return output(tool);
  const selected = values.get("--verifier-did");
  const routes = app.destinations.filter((route) => selected === undefined || route.verifierDid === selected);
  if (routes.length !== 1) throw usageError("Choose one configured --verifier-did from mpas proposer apps.");
  const input = await toolArguments(tool, values.get("--json"));
  const { propose } = await import("../../proposer/tasks.js");
  return output(await propose(paths, account, app, routes[0], tool.name, input));
}
