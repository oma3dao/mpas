// Run after building the CLI. Arguments are the installed package directory
// and a read-only publisher folder. Nothing is sent outside loopback.
import assert from "node:assert/strict";
import { spawn } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, mkdir, symlink, readFile, readdir, realpath, writeFile, rm } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { dirname, join, resolve } from "node:path";
import { fileURLToPath } from "node:url";
import { DatabaseSync } from "node:sqlite";
import { setTimeout as sleep } from "node:timers/promises";
import ts from "typescript";
import { generateBridge, generateWorkflowStore } from "../../../bridge-generator/dist/bridge-codegen.js";
import { WebSocket } from "ws";
import {
  ActionRelayClient,
  ApprovalBuilder,
  CoordinationServiceClient,
  KeyManager,
  computeJsonHash,
  computeToolSurfaceHash,
} from "@oma3/mpas";
const pkg = resolve(process.argv[2]);
const { startDaemon } = await import(join(pkg, "dist/adapter/daemon.js"));
const { computeArtifactDid } = await import(join(pkg, "dist/adapter/config-loader.js"));
const { startCoordinationDaemon } = await import(join(pkg, "dist/coordination/daemon.js"));
const { generateMpasKey } = await import(join(pkg, "dist/core/did-jwk.js"));
const { CoordinationStore } = await import(join(pkg, "dist/coordination/store.js"));
const publisher = resolve(process.argv[3]);
const fixtures = join(dirname(fileURLToPath(import.meta.url)), "../fixtures");
const root = await realpath(await mkdtemp(join(tmpdir(), "mpas-proposer-")));
const home = join(root, "account");
const skills = join(root, "agent skills");
const cleanup = [];
const json = async (path) => JSON.parse(await readFile(path, "utf8"));
const save = (path, data) => writeFile(path, JSON.stringify(data), { mode: 0o600 });
const origin = (port) => "http://127.0.0.1:" + port;
const listen = async (server) => {
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  return server.address().port;
};
async function freePort() {
  const server = createServer();
  const port = await listen(server);
  await new Promise((resolve) => server.close(resolve));
  return port;
}
function start(args, input, fault) {
  const preload = fault ? ["--import", join(fixtures, "../scripts/proposer-faults.mjs")] : [];
  const child = spawn(process.execPath, [...preload, join(pkg, "dist/cli/index.js"), ...args, "--home", home], {
    cwd: root,
    env: { HOME: root, PATH: process.env.PATH, PROPOSER_TEST_FAULT: fault },
    stdio: "pipe",
  });
  let stdout = "",
    stderr = "";
  child.stdout.on("data", (chunk) => (stdout += chunk));
  child.stderr.on("data", (chunk) => (stderr += chunk));
  child.stdin.end(input);
  const done = once(child, "close").then(([code, signal]) => ({ code, signal, stdout, stderr }));
  return { child, done };
}
async function cli(args, input) {
  const { code, stdout, stderr } = await start(args, input).done;
  assert.equal(code, 0, stderr);
  return stdout;
}
const read = async (...args) => JSON.parse(await cli(["proposer", ...args]));
const key = async () => {
  const { did, kid, privateJwk, publicJwk } = await generateMpasKey("Ed25519");
  return { did, kid, privateJwk, publicJwk };
};
const meta = (task) => task._meta["org.oma3/mpas"];
const files = ["plugin.json", "build-artifacts/tools-list.snapshot.json", "build-artifacts/metadata.json"];
const reports = [];
const wire = [];
function capture(server) {
  server.prependListener("request", (req, res) => {
    if (!req.url.endsWith("/verifier/action") && !req.url.endsWith("/coordination/workflow")) return;
    const chunks = [];
    req.on("data", (chunk) => chunks.push(Buffer.from(chunk)));
    req.on("end", () =>
      wire.push({
        body: JSON.parse(Buffer.concat(chunks).toString()),
        signature: req.headers["signature-input"],
        res,
      }),
    );
  });
}

try {
  const reviewer = await key();
  const signingKey = KeyManager.fromJwk(reviewer.privateJwk);
  const keys = [await key(), await key()];
  const port = await freePort();
  const relay = origin(port);
  const store = new CoordinationStore();
  const coordination = await startCoordinationDaemon({
    port,
    store,
    relayEnabled: true,
    auth: { enforcement: true, audiences: [relay] },
    authorizedReviewerDids: [reviewer.did],
    notificationOrigin: relay,
  });
  capture(coordination.app.server);
  cleanup.push(() => coordination.app.close());
  const reviews = new CoordinationServiceClient({ url: relay, signer: signingKey });
  await cli(["init", "proposer", "--coordination", relay, "--action", relay, "--verifier-did", keys[0].did]);
  const proposer = await KeyManager.fromFile(join(home, "keys/signing-key.json"));
  const catalog = new Map();
  for (const file of files) catalog.set("/publisher/" + file, await readFile(join(publisher, file)));
  const server = createServer((request, response) => {
    const bytes = catalog.get(request.url);
    response.writeHead(bytes ? 200 : 404).end(bytes);
  });
  const base = origin(await listen(server));
  cleanup.push(() => new Promise((resolve) => server.close(resolve)));
  const add = (folder, ...flags) =>
    cli(["proposer", "add", base + "/" + folder, "--skills-dir", skills, ...flags]);
  const report = await add("publisher");
  const active = join(skills, "mpas-proposer-cli/SKILL.md");
  assert.deepEqual(await readdir(skills), ["mpas-proposer-cli"]);
  assert.deepEqual(await readdir(dirname(active)), ["SKILL.md"]);
  const bundled = await readFile(join(pkg, "dist/bundled/skills/mpas-proposer-cli/SKILL.md"));
  assert.deepEqual(await readFile(active), bundled);
  assert.ok(
    report.includes(active) && report.includes("## Prime Directive") && report.includes("mpas proposer help"),
  );
  const history = await json(join(home, "proposer/skills.jsonl"));
  assert.equal(history.action, "installed");
  assert.equal(history.path, active);
  assert.equal(history.version, (await json(join(pkg, "package.json"))).version);
  // Kill the installer on each side of the real rename. The next command
  // must roll back both application state and the external active file.
  const record = join(home, "proposer/publisher/install.json");
  const prior = await readFile(record);
  const log = join(home, "proposer/skills.jsonl");
  const historyBytes = await readFile(log);
  for (const fault of ["skill-before", "skill-after"]) {
    await writeFile(active, "original");
    const stopped = await start(
      ["proposer", "add", base + "/publisher", "--skills-dir", skills, "--replace-config"],
      undefined,
      fault,
    ).done;
    assert.equal(stopped.code, null);
    assert.deepEqual(await readFile(active), fault === "skill-before" ? Buffer.from("original") : bundled);
    assert.equal(await readFile(join(dirname(active), "SKILL-old.md"), "utf8"), "original");
    await read("apps");
    assert.equal(await readFile(active, "utf8"), "original");
    assert.deepEqual(await readdir(dirname(active)), ["SKILL.md"]);
    assert.deepEqual(await readFile(record), prior);
    assert.deepEqual(await readFile(log), historyBytes);
  }
  console.log("I12 atomic replacement interrupted and recovered on both sides of rename");
  catalog.clear();
  const [installed] = await read("apps");
  const upstream = await json(join(publisher, files[1]));
  const discovered = await read("help", installed.applicationDid);
  assert.deepEqual(
    discovered,
    upstream.tools.map(({ name, description }) => ({ name, description })),
  );
  for (const tool of upstream.tools) {
    assert.deepEqual(await read("help", installed.applicationDid, tool.name), tool);
  }
  await writeFile(active, "retired instructions");
  await add("publisher");
  assert.deepEqual(await readFile(active), bundled);
  assert.equal(await readFile(join(dirname(active), "SKILL-old.md"), "utf8"), "retired instructions");
  console.log("E01 packed installation and offline discovery:", discovered.length, "publisher tools");

  const appPlugin = await json(join(fixtures, "plugins/github-mirror-plugin.json"));
  const app = appPlugin.applicationDid;
  const auto = "create_issue_mirror",
    gated = "delete_branch_mirror",
    denied = "blocked";
  const definitions = [auto, gated, denied].map((name) => ({
    name,
    description: "Append to the local test ledger",
    inputSchema: {
      type: "object",
      properties: {
        owner: { type: "string" },
        repo: { type: "string" },
        title: { type: "string" },
        branch: { type: "string" },
      },
    },
  }));
  const nativeTools = await json(join(fixtures, "installer/proposer-native-tools.json"));
  definitions.push(...nativeTools);
  const toolSurface = computeToolSurfaceHash(definitions);
  appPlugin.toolSurface = { hash: toolSurface, toolNames: definitions.map((t) => t.name).sort() };
  const pluginPath = join(root, "plugin.json");
  const toolsPath = join(root, "tools.json");
  await save(pluginPath, appPlugin);
  await save(toolsPath, definitions);
  const entry = join(fixtures, "adapter/append-mcp-server.mjs");
  const metadata = {
    version: "1",
    type: "McpDiscoveryMetadata",
    protocolVersion: appPlugin.executionProfile.protocolVersion,
    serverInfo: { name: "append", version: "1" },
    upstreamCommand: [process.execPath, entry, "stdio", toolsPath],
    generatorVersion: "1",
    capturedAt: new Date().toISOString(),
  };
  for (const [i, value] of [
    appPlugin,
    { version: "1", type: "McpToolsListSnapshot", tools: definitions, toolSurface },
    metadata,
  ].entries()) {
    catalog.set("/local/" + files[i], JSON.stringify(value));
  }
  const direct = [],
    outputs = [],
    deliveryEvents = [];
  for (const [i, adapter] of keys.entries()) {
    const dir = join(root, "adapter-" + i);
    const configDir = join(dir, "config"),
      credentialDir = join(dir, "credentials");
    await mkdir(configDir, { recursive: true });
    await mkdir(credentialDir);
    const adapterKeyPath = join(dir, "key.json");
    await save(adapterKeyPath, adapter);
    await save(join(credentialDir, "github-mirror-token.json"), { value: "local-only" });
    const output = join(dir, "effects");
    await writeFile(output, "");
    outputs.push(output);
    const config = await json(join(fixtures, "configs/e2e/github-e2e.json"));
    config.plugin = { ...config.plugin, path: pluginPath, artifactDid: await computeArtifactDid(appPlugin) };
    config.policy.signerGroups = {
      all: [proposer.did, reviewer.did],
      proposers: [proposer.did],
      maintainers: [reviewer.did],
    };
    config.signerKeys = [proposer, signingKey].map((k) => ({ did: k.did, publicJwk: k.publicKey, label: "test" }));
    config.policy.policies = {
      [gated]: config.policy.policies[gated],
      [denied]: [{ reject: true, description: "Denied by fixture policy" }],
    };
    const credential = "{{credential:github-mirror-token}}";
    if (i === 0) {
      config.executionTarget = {
        type: "mcp.stdio",
        command: process.execPath,
        args: [entry, "stdio", toolsPath, output],
        env: { MPAS_TEST_CREDENTIAL: credential },
      };
    } else {
      const processHttp = spawn(process.execPath, [entry, "http", toolsPath, output], {
        stdio: ["ignore", "pipe", "inherit"],
      });
      cleanup.push(() => processHttp.kill());
      const [line] = await once(processHttp.stdout, "data");
      config.executionTarget = {
        type: "mcp.http",
        url: String(line).trim(),
        headers: { Authorization: "Bearer " + credential },
      };
    }
    await save(join(configDir, "application.json"), config);
    const adapterPort = await freePort();
    const url = origin(adapterPort);
    const daemon = await startDaemon({
      configDir,
      credentialDir,
      adapterKeyPath,
      journalPath: join(dir, "journal"),
      port: adapterPort,
      auth: { enforcement: true, audiences: [url] },
      trustContext: null,
      confirmPluginUse: async () => true,
      verifierRelayUrl: relay,
      verifierRelayStatePath: join(dir, "relay.json"),
      verifierPollIntervalMs: 100,
      verifierRelayEventSink: (e) => {
        if (e.level !== "info") console.warn("Relay worker", i, e.event, e.errorCode, e.message);
        if (e.deliveryCount) deliveryEvents.push([i, e.deliveryCount]);
      },
    });
    capture(daemon.app.server);
    cleanup.push(() => daemon.app.close());
    direct.push({ url, verifierDid: adapter.did });
  }
  // Keep a second signed notification subscription for each Verifier to
  // check that a delivery never wakes or becomes pollable by its peer.
  const wakes = [0, 0],
    subscriptions = [];
  for (const [i, k] of keys.entries()) {
    const client = new ActionRelayClient({
      url: relay,
      signer: KeyManager.fromJwk(k.privateJwk),
      webSocketFactory: ({ url, headers }) => new WebSocket(url, { headers }),
    });
    const subscription = await client.connectWorkNotifications({
      onWorkAvailable: () => {
        wakes[i]++;
      },
    });
    cleanup.push(() => subscription.socket.close());
    subscriptions.push(client);
  }
  const routes = join(root, "routes.json");
  const effects = async (i) =>
    (await readFile(outputs[i], "utf8"))
      .split("\n")
      .filter(Boolean)
      .map((s) => JSON.parse(s));
  const counts = [0, 0];
  // R07. Compile the unchanged generator output and run it against the
  // same signed receiver endpoints and package dependencies as the CLI.
  const info = {
    command: process.execPath,
    args: metadata.upstreamCommand.slice(1),
    tools: definitions,
    serverName: "append",
    serverVersion: "1",
  };
  await symlink(dirname(dirname(pkg)), join(root, "node_modules"), "dir");
  await save(join(root, "package.json"), { type: "module" });
  for (const [name, source] of [
    ["bridge", generateBridge(info)],
    ["sqlite-workflow-store", generateWorkflowStore()],
  ]) {
    const js = ts.transpileModule(source, {
      compilerOptions: { target: ts.ScriptTarget.ES2022, module: ts.ModuleKind.ESNext },
    }).outputText;
    await writeFile(join(root, name + ".js"), js);
  }
  const { createBridgeFromConfig } = await import(join(root, "bridge.js"));
  const comparison = { title: "bridge comparison" };
  for (const url of [relay, direct[0].url]) {
    for (const additionalRecipients of [[reviewer.did], []]) {
      const before = store.routingAudit().length;
      const path = join(root, "bridge-config.json");
      await save(path, {
        mode: "proposer",
        plugin: pluginPath,
        agent: { keyFile: join(home, "keys/signing-key.json") },
        coordination: { url: relay },
        actionEndpoint: { url, verifierDid: keys[0].did, additionalRecipients },
        workflow: { dbPath: join(home, "workflows/local.db") },
      });
      const bridge = await createBridgeFromConfig(path);
      try {
        assert.deepEqual(bridge.getToolDefinitions(), definitions);
        await bridge.handleToolCall(auto, comparison);
      } finally {
        await bridge.shutdown();
      }
      const { body, res, signature } = wire.at(-1);
      assert.ok(signature);
      assert.deepEqual(body.recipients, [keys[0].did, ...additionalRecipients]);
      assert.equal(res.statusCode, additionalRecipients.length ? 400 : 200);
      if (additionalRecipients.length) assert.equal(store.routingAudit().length, before);
      else counts[0]++;
      assert.equal((await effects(0)).length, counts[0]);
    }
  }
  assert.ok(wakes[0] > 0);
  assert.equal(wakes[1], 0);
  assert.equal((await subscriptions[0].pollDeliveries()).deliveries.length, 1);
  assert.equal((await subscriptions[1].pollDeliveries()).deliveries.length, 0);
  const bridgeRequest = wire.at(-1).body.payload;
  assert.deepEqual(await read("tasks"), []);
  console.log("R07 unmodified generated bridge, both receiving endpoints, multi-recipient rejection and controls");
  const call = (i, name, input) =>
    cli(["proposer", "call", app, name, "--verifier-did", keys[i].did, "--json", "-"], JSON.stringify(input)).then(
      JSON.parse,
    );
  // A killed owner leaves a live lease. Observe the task in new processes
  // before and after that lease without manually clearing the claim.
  const abandoned = [];
  let interruptedPackage;
  for (const via of ["relay", "direct"]) {
    await save(routes, via === "direct" ? direct : direct.map((d) => ({ ...d, url: relay })));
    await add("local", "--routes", routes, ...(via === "direct" ? ["--replace-config"] : []));
    if (via === "relay") {
      const invoke = (fault, name = auto, args = { title: fault }) =>
        start(
          ["proposer", "call", app, name, "--verifier-did", keys[0].did, "--json", "-"],
          JSON.stringify(args),
          fault,
        ).done;
      for (const fault of ["before", "after", "stdout"]) {
        const known = new Set((await read("tasks")).map((t) => t.taskId));
        const interrupted = await invoke(fault);
        assert.equal(interrupted.code, null);
        assert.equal(interrupted.stdout, "");
        const [found] = (await read("tasks")).filter((t) => !known.has(t.taskId));
        assert.ok(found);
        const task = await read("status", found.taskId);
        if (fault === "stdout") assert.equal(task.status, "completed");
        else {
          assert.equal(task.status, "working");
          abandoned.push(found);
        }
        if (fault !== "before") counts[0]++;
        assert.equal((await effects(0)).length, counts[0]);
      }
      const beforeApproval = wire.length;
      const killed = await invoke("before-replacement", gated, { owner: "x", repo: "x", branch: "interrupted" });
      assert.equal(killed.signal, "SIGKILL", killed.stderr);
      assert.equal(killed.stdout, "");
      assert.equal(wire.length, beforeApproval + 1);
      interruptedPackage = wire[beforeApproval].body.payload.actionPackage;
      assert.equal((await effects(0)).length, counts[0]);
      const beforeRetry = wire.length;
      const dropped = JSON.parse((await invoke("drop-action")).stdout);
      assert.equal(dropped.status, "working");
      counts[0]++;
      await sleep(dropped.pollIntervalMs + 50);
      const retried = await read("status", dropped.taskId);
      assert.equal(retried.status, "completed", JSON.stringify(retried));
      assert.equal((await effects(0)).length, counts[0]);
      const [initialRetry, retry] = wire.slice(beforeRetry);
      assert.deepEqual(initialRetry.body, retry.body);
      assert.notEqual(initialRetry.signature, retry.signature);
      const registration = JSON.parse(
        (await invoke("drop-registration", gated, { owner: "x", repo: "x", branch: "x" })).stdout,
      );
      assert.match(registration.statusMessage, /not yet registered/);
      await sleep(registration.pollIntervalMs + 50);
      const registered = await read("status", registration.taskId);
      assert.equal(meta(registered).actionId, meta(registration).actionId);
      assert.equal(registered.statusMessage, "Awaiting MPAS authorization.");
      assert.deepEqual(wire.at(-2).body, wire.at(-1).body);
      assert.notEqual(wire.at(-2).signature, wire.at(-1).signature);
      assert.equal((await effects(0)).length, counts[0]);
      console.log("T01 T06 killed before/after send and stdout, dropped Action and registration responses");
    }
    const ambiguous = await start(["proposer", "call", app, auto]).done;
    assert.notEqual(ambiguous.code, 0);
    assert.match(ambiguous.stderr, /verifier-did/);
    for (const i of [0, 1]) {
      const input = { owner: "local", repo: "test", title: "é " + via + " " + i };
      const beforeWakes = [...wakes];
      const initial = await call(i, auto, input);
      if (via === "relay") {
        assert.equal(wakes[1 - i], beforeWakes[1 - i]);
        assert.ok(wakes[i] > beforeWakes[i]);
        for (const j of [0, 1]) {
          const page = await subscriptions[j].pollDeliveries();
          for (const item of page.deliveries) assert.deepEqual(item.recipients, [keys[j].did]);
        }
      }
      assert.equal(initial.status, "completed", JSON.stringify(initial));
      assert.equal(
        initial.result.content[0].text,
        JSON.stringify({ name: auto, arguments: input }),
        JSON.stringify(initial.result),
      );
      counts[i]++;
      const args = { owner: "local", repo: "test", branch: via + "-" + i };
      const pending = await call(i, gated, args);
      assert.equal(pending.status, "working", JSON.stringify(pending));
      assert.equal(meta(pending).authorizationState, "authorization_required");
      assert.equal(pending.pollIntervalMs, 60000);
      assert.equal((await effects(i)).length, counts[i]);
      const page = await reviews.pollWork();
      const request = page.approvalRequests.find((r) => r.actionRef.actionId.value === meta(pending).actionId);
      assert.ok(request, JSON.stringify(meta(pending)));
      const approve = async (signer) => {
        const approval = await new ApprovalBuilder({ signer }).buildApproval(
          request.signerReviewSet.actionEnvelope,
          "approve",
        );
        return new CoordinationServiceClient({ url: relay, signer }).submitApproval({
          approval,
          actionEnvelopeHash: approval.actionEnvelopeHash,
        });
      };
      await assert.rejects(approve(proposer));
      await approve(signingKey);
      let final;
      if (via === "relay" && i === 0) {
        const lost = await start(["proposer", "status", pending.taskId], undefined, "drop-action").done;
        final = JSON.parse(lost.stdout);
        assert.equal(meta(final).authorizationState, "approvals_collected");
        await sleep(final.pollIntervalMs + 30);
        final = await read("status", pending.taskId);
        assert.deepEqual(wire.at(-2).body, wire.at(-1).body);
        assert.notEqual(wire.at(-2).signature, wire.at(-1).signature);
      } else final = await read("status", pending.taskId);
      if (final.status === "working") {
        await sleep(10_100);
        final = await read("status", pending.taskId);
      }
      assert.equal(final.status, "completed", JSON.stringify(final));
      assert.equal(
        final.result.content[0].text,
        JSON.stringify({ name: gated, arguments: args }),
        JSON.stringify(final),
      );
      assert.deepEqual(await read("status", pending.taskId), final);
      counts[i]++;
      assert.equal((await effects(i)).length, counts[i]);
      assert.equal((await effects(1 - i)).length, counts[1 - i]);
      reports.push([via, i === 0 ? "stdio" : "http", initial.status, final.status]);
      console.log("E02", ...reports.at(-1));
    }
  }
  // The current routes go directly to the two test Verifiers. Check the
  // signed payload at the HTTP boundary and the arguments received by MCP.
  const invalidStart = wire.length;
  const priorTasks = await read("tasks");
  for (const input of ["{", "[]", "null", '"text"']) {
    const invalid = await start([
      "proposer", "call", app, "get_file_contents", "--verifier-did", keys[0].did, "--json", input,
    ]).done;
    assert.notEqual(invalid.code, 0);
  }
  assert.equal(wire.length, invalidStart);
  assert.deepEqual(await read("tasks"), priorTasks);
  for (const [i, name, args] of [
    [0, "get_file_contents", { owner: "example", repo: "demo", path: "README.md" }],
    [1, "list_deployments", { limit: 7, environment_id: null }],
  ]) {
    assert.deepEqual(await read("help", app, name), nativeTools.find((t) => t.name === name));
    const before = wire.length;
    const task = i === 0
      ? JSON.parse(await cli(["proposer", "call", app, name, "--verifier-did", keys[i].did, "--json", JSON.stringify(args)]))
      : await call(i, name, args);
    assert.equal(task.status, "completed");
    assert.equal(wire.length, before + 1);
    const { body, signature } = wire[before];
    assert.ok(signature);
    assert.deepEqual(body.recipients, [keys[i].did]);
    assert.deepEqual(body.payload.upstreamBinding.toolSurface, toolSurface);
    const expected = { name, arguments: args };
    assert.deepEqual(body.payload.actionPackage.executionPayload, expected);
    const entries = await effects(i);
    assert.equal(entries.length, ++counts[i]);
    assert.deepEqual(entries.at(-1), expected);
    assert.deepEqual(JSON.parse(task.result.content[0].text), expected);
  }
  console.log("D04 GitHub and Railway arguments reached the Verifier and upstream MCP unchanged");
  await call(0, auto, comparison);
  const cliRequest = wire.at(-1).body.payload;
  assert.deepEqual(bridgeRequest.upstreamBinding, cliRequest.upstreamBinding);
  assert.deepEqual(bridgeRequest.actionPackage.executionPayload, cliRequest.actionPackage.executionPayload);
  counts[0]++;
  const denial = await call(0, denied, {});
  assert.equal(denial.result.isError, true);
  assert.equal((await effects(0)).length, counts[0]);
  const toolError = await call(1, auto, { title: "tool error" });
  assert.equal(toolError.result.isError, true);
  counts[1]++;
  assert.equal((await effects(1)).length, counts[1]);
  assert.ok(deliveryEvents.some(([i]) => i === 0) && deliveryEvents.some(([i]) => i === 1));
  console.log("E03 two Verifiers, ambiguous destination, denial, self-approval refusal, native error", counts);
  const db = new DatabaseSync(join(home, "workflows/proposer/tasks.db"), { readOnly: true });
  const deadline = db.prepare("SELECT max(claim_expires_ms) AS deadline FROM workflows").get().deadline;
  const a1 = interruptedPackage.actionEnvelope;
  const interrupted = db.prepare(
    "SELECT action_id AS taskId, state, last_action_response FROM workflows WHERE current_action_id = ?",
  ).get(a1.actionId.value);
  db.close();
  assert.equal(interrupted.state, "created");
  const feedback = JSON.parse(interrupted.last_action_response);
  assert.equal(feedback.result, "additionalApprovalsRequired");
  assert.deepEqual(feedback.actionEnvelopeHash, computeJsonHash(a1));
  assert.ok(deadline);
  await sleep(Math.max(0, deadline - Date.now() + 150));
  for (const task of abandoned) {
    const blocked = await start(["proposer", "status", task.taskId]).done;
    assert.notEqual(blocked.code, 0);
    assert.match(blocked.stderr, /no longer authorized/);
  }
  await save(
    routes,
    direct.map((d) => ({ ...d, url: relay })),
  );
  await add("local", "--routes", routes, "--replace-config");
  const beforeRecovery = wire.length;
  const recovered = await read("status", interrupted.taskId);
  assert.deepEqual(wire.slice(beforeRecovery).map(({ body }) => body.type), ["CoordinationActionRequest"]);
  const registration = wire[beforeRecovery].body;
  const a2 = registration.actionPackage.actionEnvelope;
  assert.equal(recovered.taskId, interrupted.taskId);
  assert.equal(meta(recovered).authorizationState, "authorization_required");
  assert.equal(meta(recovered).actionId, a2.actionId.value);
  assert.notEqual(a2.actionId.value, a1.actionId.value);
  assert.deepEqual(registration.actionPackage.executionPayload, interruptedPackage.executionPayload);
  assert.deepEqual(registration.authorizationRequirements.actionEnvelopeHash, computeJsonHash(a2));
  assert.deepEqual(
    registration.authorizationRequirements.approvalRequirements,
    feedback.authorizationRequirements.approvalRequirements,
  );
  assert.equal(registration.expectedReviewArtifact, feedback.expectedReviewArtifact);
  assert.equal((await effects(0)).length, counts[0]);
  console.log("T05 killed after saving approval feedback, registered A2 once without resending A1");
  for (const task of abandoned) {
    const race = await Promise.all([0, 1].map(() => start(["proposer", "status", task.taskId]).done));
    assert.ok(
      race.some((r) => r.code === 0 && JSON.parse(r.stdout).status === "completed"),
      JSON.stringify(race),
    );
    for (const r of race) assert.equal(r.code, 0, r.stderr);
    const result = await read("status", task.taskId);
    assert.equal(result.status, "completed");
    assert.equal(result.result.isError, false);
  }
  counts[0]++;
  assert.equal((await effects(0)).length, counts[0]);
  const audit = store.routingAudit().filter((a) => a.purpose === "initialAction");
  assert.ok(keys.every((key) => audit.some((a) => a.verifierDid === key.did)));
  for (const a of audit) assert.deepEqual(a.recipients, [a.verifierDid]);
  console.log(
    "T09 T10 route removal blocked both tasks, real lease expiry and competing observers reconciled each task once",
    counts,
  );
  // Break only the publisher snapshot. The other app must still support
  // discovery and concurrent submissions. Restore via explicit replacement.
  const publisherRecord = await json(record);
  await rm(publisherRecord.snapshot.path);
  const list = await start(["proposer", "apps"]).done;
  assert.equal(list.code, 0, list.stderr);
  assert.ok(list.stderr.includes(publisherRecord.snapshot.path));
  assert.deepEqual(
    JSON.parse(list.stdout).map((item) => item.applicationDid),
    [app],
  );
  assert.deepEqual(await read("help", app, auto), definitions[0]);
  const parallel = await Promise.all(keys.map((_, i) => call(i, auto, { title: "parallel-" + i })));
  assert.notEqual(parallel[0].taskId, parallel[1].taskId);
  for (const [i, task] of parallel.entries()) {
    assert.equal(task.status, "completed");
    assert.equal(task.result.isError, false);
    assert.equal((await effects(i)).length, ++counts[i]);
    assert.deepEqual((await effects(i)).at(-1).arguments, { title: "parallel-" + i });
  }
  for (const file of files) catalog.set("/publisher/" + file, await readFile(join(publisher, file)));
  await add("publisher", "--replace-config");
  assert.equal((await read("apps")).length, 2);
  console.log("I07 T10 isolated missing snapshot, parallel calls to separate Verifiers, explicit repair");
  // A single authenticated poll can return approvals for different destinations.
  // Competing commands for the first task may only dispatch that task.
  const target = ["proposer", "call", app, auto, "--verifier-did", reviewer.did];
  const beforeWrongDestination = wire.length;
  assert.notEqual((await start(target).done).code, 0);
  assert.equal(wire.length, beforeWrongDestination);
  const waiting = [];
  for (const i of [0, 1]) {
    const args = { owner: "local", repo: "batch", branch: "concurrent-" + i };
    const task = await call(i, gated, args);
    assert.equal(task.status, "working");
    waiting.push({ task, args });
    const page = await reviews.pollWork();
    const request = page.approvalRequests.find((r) => r.actionRef.actionId.value === meta(task).actionId);
    assert.ok(request);
    const approval = await new ApprovalBuilder({ signer: signingKey }).buildApproval(
      request.signerReviewSet.actionEnvelope,
      "approve",
    );
    await reviews.submitApproval({ approval, actionEnvelopeHash: approval.actionEnvelopeHash });
    assert.equal((await effects(i)).length, counts[i]);
  }
  let polls = 0;
  coordination.app.server.on("request", (req) => {
    if (req.url.endsWith("/coordination/poll")) polls++;
  });
  await sleep(10_100);
  await read("tasks");
  assert.equal(polls, 0);
  const first = await Promise.all([0, 1].map(() => start(["proposer", "status", waiting[0].task.taskId]).done));
  assert.ok(
    first.some((r) => r.code === 0 && JSON.parse(r.stdout).status === "completed"),
    JSON.stringify(first),
  );
  for (const r of first) assert.equal(r.code, 0, r.stderr);
  assert.equal(polls, 1);
  assert.equal((await effects(0)).length, ++counts[0]);
  assert.equal((await effects(1)).length, counts[1]);
  assert.equal((await read("status", waiting[1].task.taskId)).status, "completed");
  assert.equal(polls, 1);
  counts[1]++;
  for (const i of [0, 1]) {
    const entries = await effects(i);
    assert.equal(entries.length, counts[i]);
    assert.deepEqual(entries.at(-1).arguments, waiting[i].args);
  }
  console.log("T07 T08 competing observers, one poll for two Verifiers, only selected task submitted", counts);
  // Compare the binding embedded in the generated source to the packed
  // installer's record without running any command from publisher metadata.
  const pin = "image@sha256:" + "B".repeat(64);
  const other = "image@sha256:" + "a".repeat(64);
  const installPath = join(home, "proposer/local/install.json");
  const replace = [
    "proposer",
    "add",
    base + "/local",
    "--skills-dir",
    skills,
    "--routes",
    routes,
    "--replace-config",
  ];
  for (const args of [["image:latest"], [pin], [pin, pin.toLowerCase()], [pin, other]]) {
    catalog.set("/local/" + files[2], JSON.stringify({ ...metadata, upstreamCommand: [other, ...args] }));
    const previous = await readFile(installPath);
    const result = await start(replace).done;
    const generate = () => generateBridge({ ...info, command: other, args });
    if (args.includes(other)) {
      assert.throws(generate, /Ambiguous/);
      assert.notEqual(result.code, 0);
      assert.match(result.stderr, /Ambiguous/);
      assert.deepEqual(await readFile(installPath), previous);
      continue;
    }
    assert.equal(result.code, 0, result.stderr);
    const binding = (await json(installPath)).upstreamBinding;
    const embedded = generate().match(/upstreamBinding: (\{.*\}),/);
    assert.ok(embedded);
    assert.deepEqual(binding, JSON.parse(embedded[1]));
    if (args.includes(pin)) {
      assert.equal(binding.upstreamDigest, pin.split("@")[1].toLowerCase());
      const mismatch = await call(0, auto, { title: "wrong binding" });
      assert.equal(mismatch.result.isError, true);
      assert.equal((await effects(0)).length, counts[0]);
    } else assert.equal(binding.upstreamDigest, undefined);
  }
  console.log("I04 generated and installed bindings agree, mismatched pins produced no upstream call");
} finally {
  for (const close of cleanup.reverse()) await close();
  await rm(root, { recursive: true, force: true });
}
