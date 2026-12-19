import { randomUUID } from "node:crypto";
import { constants } from "node:fs";
import { mkdir, open } from "node:fs/promises";
import { join } from "node:path";
import {
  computeJsonHash,
  type ActionPackage,
  type Did,
  type UpstreamBinding,
  type WorkflowRecord,
} from "@oma3/mpas";
import { SqliteWorkflowStore } from "../bridge/sqlite-workflow-store.js";
import { type HomePaths } from "../cli/installer/account.js";
import { InstallerError } from "../cli/installer/errors.js";
import type { Destination } from "./catalog.js";

export interface TaskContext {
  applicationDid: Did;
  artifactDid: string;
  upstreamBinding: UpstreamBinding;
  destination: Destination;
  coordinationUrl: string;
}

export class ProposerStore extends SqliteWorkflowStore {
  readonly workerId = randomUUID();
  private constructor(path: string, readonly did: Did, private readonly initial?: TaskContext) {
    super(path);
    this.db.exec(`
      CREATE TABLE IF NOT EXISTS proposer_context (
        task_id TEXT PRIMARY KEY, did TEXT NOT NULL, context TEXT NOT NULL, digest TEXT NOT NULL,
        registration_key TEXT NOT NULL, checked_at TEXT
      );
      CREATE TABLE IF NOT EXISTS proposer_poll_claims (
        did TEXT NOT NULL, service TEXT NOT NULL, owner TEXT NOT NULL, expires_at INTEGER NOT NULL,
        PRIMARY KEY (did, service)
      );
      CREATE TABLE IF NOT EXISTS proposer_polls (
        did TEXT NOT NULL, service TEXT NOT NULL, next_start INTEGER NOT NULL,
        PRIMARY KEY (did, service)
      );
    `);
  }

  static async open(paths: HomePaths, did: Did, initial?: TaskContext) {
    const directory = join(paths.workflows, "proposer");
    await mkdir(directory, { recursive: true, mode: 0o700 });
    const path = join(directory, "tasks.db");
    const file = await open(path, constants.O_RDWR | constants.O_CREAT | constants.O_NOFOLLOW, 0o600);
    try {
      await file.chmod(0o600);
    } finally {
      await file.close();
    }
    const store = new ProposerStore(path, did, initial);
    store.purgeExpiredResults();
    return store;
  }

  protected override onActionStored(taskId: string) {
    const row = this.row(taskId);
    if (!row) {
      if (!this.initial) throw new Error("Missing initial routing context.");
      this.db
        .prepare("INSERT INTO proposer_context (task_id,did,context,digest,registration_key) VALUES (?,?,?,?,?)")
        .run(taskId, this.did, JSON.stringify(this.initial), computeJsonHash(this.initial).value, randomUUID());
      // Publish the first claim in the same commit as the signed package.
      // A status command may discover it before engine.propose resumes.
      if (!this.claimWorkflow(taskId, this.workerId, 60_000)) throw new Error("Cannot reserve the new task.");
    } else {
      this.db
        .prepare("UPDATE proposer_context SET registration_key=?,checked_at=NULL WHERE task_id=?")
        .run(randomUUID(), taskId);
    }
  }

  private row(taskId: string) {
    return this.db.prepare("SELECT * FROM proposer_context WHERE task_id=? AND did=?").get(taskId, this.did) as
      | { context: string; digest: string; registration_key: string; checked_at: string | null }
      | undefined;
  }

  context(taskId: string) {
    const row = this.row(taskId);
    if (!row) throw new InstallerError("Unknown task.");
    const context = JSON.parse(row.context) as TaskContext;
    if (computeJsonHash(context).value !== row.digest)
      throw new InstallerError("Task routing context has changed.");
    return { ...context, registrationKey: row.registration_key, checkedAt: row.checked_at };
  }

  override getWorkflow(taskId: string) {
    if (!this.row(taskId)) return undefined;
    const record = super.getWorkflow(taskId);
    if (!record) return undefined;
    const pkg = record.actionPackage as ActionPackage;
    const envelope = pkg.actionEnvelope;
    if (envelope.proposer.did !== this.did) return undefined;
    if (
      envelope.actionId.value !== record.actionId ||
      envelope.target.applicationDid !== this.context(taskId).applicationDid ||
      envelope.expiresAt !== record.expiresAt ||
      computeJsonHash(envelope).value !== record.actionEnvelopeHash ||
      pkg.approvalBundle.actionEnvelopeHash.value !== record.actionEnvelopeHash ||
      computeJsonHash(pkg.executionPayload).value !== envelope.executionPayloadHash.value
    ) {
      throw new InstallerError("Stored Action Package does not match the task.");
    }
    return record;
  }

  override getWorkflowByActionId(actionId: string) {
    const row = super.getWorkflowByActionId(actionId);
    // The bridge also indexes retired aliases. A poll may only affect the current Action.
    return row?.actionId === actionId ? this.getWorkflow(row.taskId) : undefined;
  }

  records(activeOnly = false): WorkflowRecord[] {
    const rows = this.db
      .prepare(
        `SELECT task_id FROM proposer_context JOIN workflows ON task_id=action_id WHERE did=?
      ${activeOnly ? "AND resolved_at IS NULL" : ""} ORDER BY created_at`,
      )
      .all(this.did);
    return rows.flatMap((row) => this.getWorkflow(String(row.task_id)) ?? []);
  }

  service?: string;
  override listRecoverableWorkflows() {
    return this.records(true).filter((r) => this.context(r.taskId).coordinationUrl === this.service);
  }

  override purgeExpiredResults(retention = 86_400_000) {
    const rows = this.db
      .prepare(
        `SELECT task_id,expires_at,resolved_at FROM proposer_context JOIN workflows ON task_id=action_id
      WHERE did=? AND resolved_at IS NOT NULL`,
      )
      .all(this.did);
    let count = 0;
    for (const row of rows) {
      if (
        Date.now() <= Math.max(Date.parse(String(row.expires_at)), Date.parse(String(row.resolved_at)) + retention)
      )
        continue;
      const id = String(row.task_id);
      if (!this.getWorkflow(id)) continue;
      this.db.exec("BEGIN IMMEDIATE");
      try {
        this.db.prepare("DELETE FROM workflow_action_aliases WHERE task_id=?").run(id);
        this.db.prepare("DELETE FROM workflows WHERE action_id=?").run(id);
        this.db.prepare("DELETE FROM proposer_context WHERE task_id=?").run(id);
        this.db.exec("COMMIT");
        count++;
      } catch (error) {
        this.db.exec("ROLLBACK");
        throw error;
      }
    }
    return count;
  }

  // A poll can last longer than the minimum interval between starts.
  // Claim both in one transaction. A killed owner leaves a bounded lease.
  beginPoll(service: string) {
    this.db.exec("BEGIN IMMEDIATE");
    try {
      const now = Date.now();
      if (
        this.pollDelay(service) > 0 ||
        !this.db
          .prepare(
            `INSERT INTO proposer_poll_claims VALUES(?,?,?,?)
         ON CONFLICT(did,service) DO UPDATE SET owner=excluded.owner, expires_at=excluded.expires_at
         WHERE expires_at<=?`,
          )
          .run(this.did, service, this.workerId, now + 60_000, now).changes
      ) {
        this.db.exec("ROLLBACK");
        return false;
      }
      this.db
        .prepare(
          `INSERT INTO proposer_polls VALUES(?,?,?)
         ON CONFLICT(did,service) DO UPDATE SET next_start=excluded.next_start`,
        )
        .run(this.did, service, now + 10_000);
      this.db.exec("COMMIT");
      return true;
    } catch (error) {
      this.db.exec("ROLLBACK");
      throw error;
    }
  }

  releasePoll() {
    this.db.prepare("DELETE FROM proposer_poll_claims WHERE did=? AND owner=?").run(this.did, this.workerId);
  }

  deferPoll(service: string, ms: number) {
    this.db
      .prepare("UPDATE proposer_polls SET next_start=max(next_start,?) WHERE did=? AND service=?")
      .run(Date.now() + ms, this.did, service);
  }

  pollDelay(service: string) {
    const row = this.db
      .prepare("SELECT next_start FROM proposer_polls WHERE did=? AND service=?")
      .get(this.did, service);
    return Math.max(0, Number(row?.next_start ?? 0) - Date.now());
  }

  markChecked(tasks: Pick<WorkflowRecord, "taskId" | "actionId">[]) {
    const now = new Date().toISOString();
    const update = this.db.prepare(
      `UPDATE proposer_context SET checked_at=? WHERE task_id=? AND did=?
       AND EXISTS (SELECT 1 FROM workflows WHERE action_id=task_id AND current_action_id=?)`,
    );
    for (const task of tasks) update.run(now, task.taskId, this.did, task.actionId);
  }

  override close() {
    try {
      this.releasePoll();
      this.db
        .prepare("UPDATE workflows SET claimed_by=NULL,claim_expires_ms=NULL WHERE claimed_by=?")
        .run(this.workerId);
    } finally {
      super.close();
    }
  }
}
