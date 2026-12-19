// A recording HTTP endpoint specifically for the 45-second command budget.
// This is separate from the real Credential Adapter and MCP qualification.
import assert from "node:assert/strict";
import { execFile } from "node:child_process";
import { once } from "node:events";
import { mkdtemp, realpath, readFile, rm, symlink } from "node:fs/promises";
import { createServer } from "node:http";
import { tmpdir } from "node:os";
import { join, resolve } from "node:path";
import { setTimeout as sleep } from "node:timers/promises";
import { promisify } from "node:util";
import { ApprovalBuilder, computeJsonHash, computeToolSurfaceHash, KeyManager } from "@oma3/mpas";

const pkg = resolve(process.argv[2]);
const cli = join(pkg, "dist/cli/index.js");
const file = (name) => new URL("../fixtures/" + name, import.meta.url);
const plugin = JSON.parse(await readFile(file("plugins/github-mirror-plugin.json")));
const tools = [{ name: "append", inputSchema: { type: "object" } }];
const hash = computeToolSurfaceHash(tools);
plugin.toolSurface = { hash, toolNames: ["append"] };
const data = {
  "/app/plugin.json": plugin,
  "/app/build-artifacts/tools-list.snapshot.json": {
    version: "1",
    type: "McpToolsListSnapshot",
    tools,
    toolSurface: hash,
  },
  "/app/build-artifacts/metadata.json": {
    version: "1",
    type: "McpDiscoveryMetadata",
    protocolVersion: plugin.executionProfile.protocolVersion,
    upstreamCommand: ["unused"],
    serverInfo: { name: "budget", version: "1" },
    generatorVersion: "1",
    capturedAt: new Date().toISOString(),
  },
};
const signer = await KeyManager.fromFile(file("test-keys/maintainer-a.json").pathname);
const verifier = { did: "did:web:recording.example" };
async function exercise(stage) {
  const root = await realpath(await mkdtemp(join(tmpdir(), "mpas-deadline-")));
  const run = async (...args) => {
    const { stdout } = await promisify(execFile)(
      process.execPath,
      [cli, ...args, "--home", join(root, "account")],
      {
        cwd: root,
        env: { HOME: root, PATH: process.env.PATH },
        timeout: 54_000,
      },
    );
    return stdout;
  };
  const arrived = Promise.withResolvers();
  const release = Promise.withResolvers();
  const replacing = Promise.withResolvers();
  const resumeInstall = Promise.withResolvers();
  let pauseInstall = false;
  let update;
  const mutations = [];
  const events = [];
  const server = createServer(async (req, res) => {
    const reply = (value) =>
      res.writeHead(200, { "content-type": "application/mpas+json" }).end(JSON.stringify(value));
    if (req.method === "GET") {
      if (pauseInstall) {
        replacing.resolve();
        await resumeInstall.promise;
      }
      return reply(data[req.url]);
    }
    const chunks = [];
    for await (const chunk of req) chunks.push(chunk);
    const body = JSON.parse(Buffer.concat(chunks).toString());
    if (body.type === "DeliveryEnvelope") {
      const pkg = body.payload.actionPackage;
      const current = pkg.approvalBundle.approvals.length === 1 ? "initial" : "completed";
      events.push(current);
      mutations.push(body);
      if (current === "completed" && stage === "replacement" && mutations.length === 3) {
        return reply({
          version: "1",
          type: "ActionResponse",
          actionEnvelopeHash: computeJsonHash(pkg.actionEnvelope),
          verifier,
          result: "executed",
          executionResult: { content: [] },
        });
      }
      if (stage === "concurrent") {
        if (pkg.executionPayload.arguments.hold) {
          arrived.resolve();
          await release.promise;
        }
        return reply({
          version: "1",
          type: "ActionResponse",
          actionEnvelopeHash: computeJsonHash(pkg.actionEnvelope),
          verifier,
          result: "executed",
          executionResult: { content: [] },
        });
      }
      if (stage === current) return;
      const actionEnvelopeHash = computeJsonHash(pkg.actionEnvelope);
      const base = { version: "1", type: "ActionResponse", actionEnvelopeHash, verifier };
      if (stage === "spoof" && current === "completed") {
        return reply({
          ...base,
          result: "executed",
          executionReceipt: { version: "1", type: "ExecutionReceipt", format: "jws", signature: "not-a-receipt" },
          executionResult: { content: [{ type: "text", text: "do not trust" }] },
        });
      }
      if (stage === "slow") {
        await sleep(1500);
        return reply({ ...base, result: "executed", executionResult: { content: [] } });
      }
      if (stage === "registration") await sleep(3000);
      const result = "additionalApprovalsRequired";
      return reply({
        ...base,
        result,
        authorizationRequirements: {
          version: "1",
          type: "AuthorizationRequirements",
          result,
          verifier,
          actionEnvelopeHash,
          approvalRequirements: {
            anyOf: [{ type: "threshold", threshold: 1, eligibleSigners: [signer.did], decision: "approve" }],
          },
        },
      });
    }
    if (body.type === "CoordinationActionRequest") {
      events.push("registration");
      if (stage === "registration") return;
      const actionPackage = body.actionPackage;
      const envelope = actionPackage.actionEnvelope;
      const actionRef = {
        version: "1",
        type: "ActionRef",
        actionId: envelope.actionId,
        actionEnvelopeHash: computeJsonHash(envelope),
      };
      actionPackage.approvalBundle.approvals.push(
        await new ApprovalBuilder({ signer }).buildApproval(envelope, "approve"),
      );
      update = {
        version: "1",
        type: "CoordinationActionUpdate",
        actionRef,
        state: "readyForSubmission",
        expiresAt: envelope.expiresAt,
        actionPackage,
      };
      return reply({ version: "1", type: "CoordinationActionResponse", actionRef, state: "awaitingApprovals" });
    }
    events.push("poll");
    if (stage === "poll") {
      arrived.resolve();
      return;
    }
    if (stage === "completed") await sleep(3000);
    return reply({
      version: "1",
      type: "CoordinationPollResponse",
      approvalRequests: [],
      actionUpdates: [update],
    });
  });
  server.listen(0, "127.0.0.1");
  await once(server, "listening");
  const url = "http://127.0.0.1:" + server.address().port;
  try {
    await run("init", "proposer", "--coordination", url, "--action", url, "--verifier-did", verifier.did);
    const alias = join(root, "agent-root");
    await symlink(root, alias);
    const add = ["proposer", "add", url + "/app", "--skills-dir", join(alias, "skills")];
    const report = await run(...add);
    assert.ok(report.includes(join(root, "skills/mpas-proposer-cli/SKILL.md")));
    if (stage === "concurrent") {
      const key = join(root, "account/keys/signing-key.json");
      const prior = await readFile(key);
      const call = ["proposer", "call", plugin.applicationDid, "append"];
      // Race the first open of a completely new workflow database.
      const cold = await Promise.all(Array.from({ length: 4 }, () => run(...call)));
      assert.equal(new Set(cold.map((out) => JSON.parse(out).taskId)).size, cold.length);
      assert.ok(cold.every((out) => JSON.parse(out).status === "completed"));
      const held = run(...call, "--json", '{"hold":true}');
      try {
        await arrived.promise;
        const start = performance.now();
        const [apps, help, tasks] = await Promise.all([
          run("proposer", "apps"),
          run("proposer", "help", plugin.applicationDid),
          run("proposer", "tasks"),
        ]);
        assert.equal(JSON.parse(apps).length, 1);
        assert.equal(JSON.parse(help)[0].name, "append");
        const [task] = JSON.parse(tasks).filter((t) => t.status === "working");
        const [same, independent] = await Promise.all([run("proposer", "status", task.taskId), run(...call)]);
        assert.equal(JSON.parse(same).status, "working");
        assert.equal(JSON.parse(independent).status, "completed");
        assert.notEqual(JSON.parse(independent).taskId, task.taskId);
        assert.equal(mutations.length, cold.length + 2);
        for (const args of [add, ["config", "--action", url + "/new"], ["key", "rotate"]]) {
          await assert.rejects(run(...args), (e) => e.code === 1 && e.stderr.includes("MPAS_HOME_BUSY"));
        }
        assert.deepEqual(await readFile(key), prior);
        assert.ok(performance.now() - start < 15_000);
        console.log("T10 independent reads and call completed during held call, install/config/rotation excluded");
      } finally {
        release.resolve();
      }
      assert.equal(JSON.parse(await held).status, "completed");
      assert.equal(mutations.length, cold.length + 2);
      pauseInstall = true;
      const installing = run(...add, "--replace-config");
      try {
        await replacing.promise;
        await assert.rejects(
          run(...call),
          (e) => e.code === 1 && e.stderr.includes("MPAS_HOME_BUSY") && e.stderr.includes("No task was created"),
        );
        assert.ok((await run("proposer", "help")).includes("proposer call"));
      } finally {
        resumeInstall.resolve();
        await installing;
      }
      assert.equal(mutations.length, cold.length + 2);
      assert.equal(JSON.parse(await run("proposer", "tasks")).length, mutations.length);
      console.log("T10 four parallel first calls, refused call during install created no task or request");
      return;
    }
    let start = performance.now();
    let task = JSON.parse(await run("proposer", "call", plugin.applicationDid, "append"));
    if (stage === "replacement" || stage === "spoof") {
      const meta = (t) => t._meta["org.oma3/mpas"];
      const a2 = task;
      assert.equal(meta(a2).authorizationState, "authorization_required");
      task = JSON.parse(await run("proposer", "status", a2.taskId));
      if (stage === "spoof") {
        assert.equal(task.status, "completed");
        assert.equal(task.result.isError, true);
        assert.match(task.result.content[0].text, /uncertain/);
        console.log("D06 rejected invalid receipt after A2");
        return;
      }
      assert.equal(meta(task).authorizationState, "authorization_required");
      assert.notEqual(meta(task).actionId, meta(a2).actionId);
      const early = JSON.parse(await run("proposer", "status", task.taskId));
      assert.equal(meta(early).coordinationCheckedAt, null);
      assert.equal(events.filter((e) => e === "poll").length, 1);
      await sleep(10_010);
      const final = JSON.parse(await run("proposer", "status", task.taskId));
      assert.equal(final.status, "completed");
      assert.equal(final.taskId, a2.taskId);
      assert.equal(new Set(mutations.map((m) => m.payload.idempotencyKey)).size, 3);
      assert.equal(new Set(mutations.map((m) => m.payload.actionPackage.actionEnvelope.actionId.value)).size, 3);
      for (const m of mutations) {
        assert.deepEqual(m.payload.upstreamBinding, { toolSurface: hash });
        assert.deepEqual(m.recipients, [verifier.did]);
        assert.deepEqual(m.payload.actionPackage.executionPayload, { name: "append", arguments: {} });
      }
      console.log("T05 A1 A2 A3 across processes", events);
      return;
    }
    if (["completed", "poll"].includes(stage)) {
      start = performance.now();
      const observing = run("proposer", "status", task.taskId);
      if (stage === "poll") {
        await arrived.promise;
        await sleep(10_100);
        const competing = JSON.parse(await run("proposer", "status", task.taskId));
        assert.equal(competing.status, "working");
        assert.equal(competing._meta["org.oma3/mpas"].coordinationCheckedAt, null);
        assert.equal(events.filter((e) => e === "poll").length, 1);
        console.log("T07 second process returned stored state while a poll exceeded ten seconds");
      }
      task = JSON.parse(await observing);
    }
    const elapsed = Math.round(performance.now() - start);
    console.log(stage, elapsed, "ms", events, task.status);
    if (stage === "slow") {
      assert.equal(task.status, "completed");
      assert.ok(elapsed >= 1500);
    } else {
      assert.equal(events.at(-1), stage);
      assert.equal(task.status, "working");
      assert.ok(elapsed >= 44_900 && elapsed < 47_500);
      const listed = JSON.parse(await run("proposer", "tasks"));
      assert.equal(listed[0].taskId, task.taskId);
      if (stage === "poll") assert.equal(task._meta["org.oma3/mpas"].coordinationCheckedAt, null);
    }
  } finally {
    server.closeAllConnections();
    server.close();
    await rm(root, { recursive: true, force: true });
  }
}
await Promise.all(
  ["concurrent", "slow", "initial", "registration", "poll", "completed", "replacement", "spoof"].map(exercise),
);
