import { randomUUID } from "node:crypto";
import {
  ActionPackageBuilder,
  BridgeWorkflowEngine,
  buildGetTaskResult,
  computeJsonHash,
  KeyManager,
  verifyApproval,
  type ActionPackage,
  type WorkflowRecord,
  CoordinationUnavailableError,
} from "@oma3/mpas";
import type { Account, HomePaths } from "../cli/installer/account.js";
import { InstallerError } from "../cli/installer/errors.js";
import { baseUrl, catalog, type Application, type Destination } from "./catalog.js";
import { ProposerStore, type TaskContext } from "./store.js";
import { WorkflowTransport } from "./transport.js";

function context(account: Account, app: Application, destination: Destination): TaskContext {
  const { applicationDid, artifactDid, upstreamBinding } = app;
  return {
    applicationDid,
    artifactDid,
    upstreamBinding,
    destination,
    coordinationUrl: baseUrl(account.coordinationUrl, "Coordination URL"),
  };
}

async function identity(paths: HomePaths, account: Account) {
  const signer = await KeyManager.fromFile(paths.key);
  if (signer.did !== account.did) throw new InstallerError("Account and signing identity do not match.");
  return signer;
}

function workflow(store: ProposerStore, signer: KeyManager, route: TaskContext) {
  const builder = new ActionPackageBuilder({
    signer,
    applicationDid: route.applicationDid,
    executionProfile: { id: "did:web:profiles.oma3.org:mcp", format: "mcp.toolsCall" },
  });
  const transport = new WorkflowTransport(store, route, signer);
  store.service = route.coordinationUrl;
  const engine = new BridgeWorkflowEngine({
    store,
    workerId: store.workerId,
    proposerDid: signer.did,
    upstreamBinding: route.upstreamBinding,
    actionEndpoint: transport,
    coordinationService: transport,
    buildCoordinationReplacement: (prior, requirements) =>
      builder.buildCoordinationReplacement(prior, requirements),
  });
  return { engine, builder, transport };
}

function render(store: ProposerStore, record: WorkflowRecord, engine?: BridgeWorkflowEngine) {
  const { checkedAt, coordinationUrl } = store.context(record.taskId);
  const task = buildGetTaskResult(record, {
    resultRetentionSeconds: 86_400,
    coordinationCheckedAt: checkedAt,
    retryNotBefore: engine?.retryNotBefore(record),
    retrying: engine?.awaitingRetry(record),
    now: Date.now(),
  });
  if (record.state === "awaitingApprovals")
    task.pollIntervalMs = Math.max(task.pollIntervalMs ?? 60_000, store.pollDelay(coordinationUrl));
  return task;
}

export async function propose(
  paths: HomePaths,
  account: Account,
  app: Application,
  destination: Destination,
  toolName: string,
  args: object,
) {
  const signer = await identity(paths, account);
  const route = context(account, app, destination);
  const store = await ProposerStore.open(paths, signer.did, route);
  try {
    const { engine, builder } = workflow(store, signer, route);
    const actionPackage = await builder.buildFromToolCall(toolName, args);
    const envelope = actionPackage.actionEnvelope;
    const taskId = `urn:uuid:${randomUUID()}`;
    await engine.propose({
      taskId,
      toolName,
      actionPackage,
      actionId: envelope.actionId.value,
      actionIdempotencyKey: randomUUID(),
      actionEnvelopeHash: computeJsonHash(envelope).value,
      expiresAt: envelope.expiresAt,
    });
    return render(store, store.getWorkflow(taskId)!, engine);
  } finally {
    store.close();
  }
}

async function owned(record: WorkflowRecord, signer: KeyManager) {
  const pkg = record.actionPackage as ActionPackage;
  const approval = pkg.approvalBundle.approvals.find((a) => a.decision === "propose");
  return (
    !!approval &&
    approval.actionEnvelopeHash.value === record.actionEnvelopeHash &&
    (await verifyApproval(approval, signer.publicKey, signer.did))
  );
}

export async function observe(paths: HomePaths, account: Account, taskId?: string) {
  const signer = await identity(paths, account);
  const store = await ProposerStore.open(paths, signer.did);
  try {
    if (!taskId) {
      const tasks = [];
      for (const item of store.records()) {
        if (!(await owned(item, signer))) continue;
        const { applicationDid, destination } = store.context(item.taskId);
        const { taskId, actionId, toolName, createdAt } = item;
        tasks.push({
          taskId,
          actionId,
          applicationDid,
          destination,
          toolName,
          createdAt,
          status: render(store, item).status,
        });
      }
      return tasks;
    }
    const record = store.getWorkflow(taskId);
    if (!record || !(await owned(record, signer))) throw new InstallerError("Unknown task.");
    if (record.resolution) return render(store, record);
    const saved = store.context(taskId);
    const { engine, transport } = workflow(store, signer, saved);
    if (Date.parse(record.expiresAt) <= Date.now()) {
      engine.expireIfOverdue(taskId);
      return render(store, store.getWorkflow(taskId)!, engine);
    }
    const app = (await catalog(paths, account, saved.applicationDid)).find(
      (a) => a.applicationDid === saved.applicationDid,
    );
    if (
      !app ||
      app.artifactDid !== saved.artifactDid ||
      computeJsonHash(app.upstreamBinding).value !== computeJsonHash(saved.upstreamBinding).value ||
      !app.destinations.some(
        (d) => d.verifierDid === saved.destination.verifierDid && d.url === saved.destination.url,
      ) ||
      baseUrl(account.coordinationUrl, "Coordination URL") !== saved.coordinationUrl
    ) {
      throw new InstallerError(
        "The original installation or route is no longer authorized. Task retained for reconciliation.",
      );
    }
    if (record.state === "awaitingApprovals" && store.beginPoll(saved.coordinationUrl)) {
      const waiting = store.listRecoverableWorkflows().filter((r) => r.state === "awaitingApprovals");
      try {
        await engine.refreshCoordination({ advanceReady: false });
        if (transport.polled) store.markChecked(waiting);
      } catch (error) {
        if (!(error instanceof CoordinationUnavailableError))
          throw new InstallerError("Could not validate the Coordination update. Task retained.");
        store.deferPoll(saved.coordinationUrl, error.retryAfterMs ?? 0);
      } finally {
        store.releasePoll();
      }
    }
    // Obtain ownership before the SDK reads the retry schedule. A competing
    // observer can always return the durable state without starting work.
    const current = store.getWorkflow(taskId)!;
    if (
      !current.resolution &&
      current.state !== "awaitingApprovals" &&
      store.claimWorkflow(taskId, store.workerId, 60_000)
    ) {
      await engine.advanceTask(taskId);
    }
    return render(store, store.getWorkflow(taskId)!, engine);
  } finally {
    store.close();
  }
}
