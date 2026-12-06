import { randomBytes } from "node:crypto";
import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import type { BackupStore } from "./backups.js";
import { deepEqual, diffPatch, hashObject, type DiffEntry } from "./diff.js";
import { SafetyError } from "./errors.js";
import type { GraphClient } from "./graph.js";
import { itemPath, readObject, RESOURCES, writableFields, type ResourceKind } from "./resources.js";

export type Operation = "create" | "update" | "delete";
export type ChangeStatus = "pending" | "applied" | "failed" | "discarded" | "expired";

export interface PlannedChange {
  id: string;
  tenantId: string;
  kind: ResourceKind;
  operation: Operation;
  objectId: string | null;
  displayName: string | null;
  reason: string;
  body: Record<string, unknown> | null;
  beforeHash: string | null;
  diff: DiffEntry[];
  warnings: string[];
  createdAt: string;
  expiresAt: string;
  status: ChangeStatus;
  backupFile?: string;
  error?: string;
}

export interface EngineDeps {
  tenantId: string;
  readGraph: GraphClient;
  /** Loads the admin credential. Called only inside apply(), after confirm=true. */
  adminGraph: () => GraphClient;
  backups: BackupStore;
  auditDir: string;
  ttlMinutes: number;
  now?: () => Date;
}

/**
 * Two-step change gate:
 *   plan*  -> reads the current object with the READ credential, returns a change ID + diff. Nothing is written.
 *   apply  -> needs that change ID AND confirm=true. Loads the admin credential, re-reads the object and refuses
 *             if it changed since the plan, saves a backup (fails closed), writes, re-reads and verifies.
 * Pending changes live in memory only: a restart drops them. Every outcome is appended to the audit folder.
 */
export class ChangeEngine {
  private readonly pending = new Map<string, PlannedChange>();
  private readonly now: () => Date;

  constructor(private readonly d: EngineDeps) {
    this.now = d.now ?? (() => new Date());
    mkdirSync(d.auditDir, { recursive: true, mode: 0o700 });
  }

  /** `warn` may be a function: it then gets the object as it will look after the PATCH (top-level merge). */
  async planUpdate(
    kind: ResourceKind,
    objectId: string,
    patch: Record<string, unknown>,
    reason: string,
    warn: string[] | ((after: Record<string, unknown>) => string[]) = [],
  ) {
    const before = await readObject(this.d.readGraph, kind, objectId);
    const warnings = typeof warn === "function" ? warn({ ...before, ...patch }) : warn;
    const body = writableFields(kind, patch);
    if (RESOURCES[kind].keepODataType && !body["@odata.type"] && before["@odata.type"]) body["@odata.type"] = before["@odata.type"];
    const diff = diffPatch(before, body).filter((e) => e.path !== "@odata.type");
    if (diff.length === 0) throw new SafetyError("No change: the object already has these values.");
    return this.add({ kind, operation: "update", objectId, displayName: str(before.displayName), reason, body, beforeHash: hashObject(before), diff, warnings });
  }

  planCreate(kind: ResourceKind, obj: Record<string, unknown>, reason: string, warnings: string[] = []) {
    const body = writableFields(kind, obj);
    return this.add({ kind, operation: "create", objectId: null, displayName: str(body.displayName), reason, body, beforeHash: null, diff: diffPatch({}, body), warnings });
  }

  async planDelete(kind: ResourceKind, objectId: string, reason: string, warnings: string[] = []) {
    const before = await readObject(this.d.readGraph, kind, objectId);
    return this.add({
      kind,
      operation: "delete",
      objectId,
      displayName: str(before.displayName),
      reason,
      body: null,
      beforeHash: hashObject(before),
      diff: [{ path: "(object)", before: str(before.displayName) ?? objectId, after: "(deleted)" }],
      warnings,
    });
  }

  /** Plan the undo of an earlier change from its backup file. Restores also go through apply(). */
  async planRestore(backupFile: string, reason: string) {
    const rec = this.d.backups.read(backupFile);
    if (rec.tenantId !== this.d.tenantId) throw new SafetyError(`Refused: backup belongs to tenant ${rec.tenantId}, not ${this.d.tenantId}.`);
    const why = `restore from ${backupFile}: ${reason}`;
    if (rec.operation === "create") {
      if (!rec.createdObjectId) throw new SafetyError("This create never completed, so there is nothing to remove.");
      return this.planDelete(rec.kind, rec.createdObjectId, why, ["Restore of a create = delete the object that change created."]);
    }
    if (!rec.object) throw new SafetyError("Backup has no saved object.");
    if (rec.operation === "delete") {
      return this.planCreate(rec.kind, rec.object, why, ["The object will be re-created with a new ID; assignments are not restored."]);
    }
    const current = await readObject(this.d.readGraph, rec.kind, rec.objectId!);
    const saved = writableFields(rec.kind, rec.object);
    const body: Record<string, unknown> = {};
    for (const [k, v] of Object.entries(saved)) if (!deepEqual(current[k], v)) body[k] = v;
    if (Object.keys(body).length === 0) throw new SafetyError("No change: the object already matches the backup.");
    return this.planUpdate(rec.kind, rec.objectId!, body, why);
  }

  list(): PlannedChange[] {
    this.expire();
    return [...this.pending.values()];
  }

  discard(id: string): PlannedChange {
    const c = this.pending.get(id);
    if (!c) throw new SafetyError(`No pending change ${id}.`);
    this.pending.delete(id);
    c.status = "discarded";
    this.audit(c);
    return c;
  }

  async apply(id: string, confirm: boolean): Promise<Record<string, unknown>> {
    if (confirm !== true) throw new SafetyError("Refused: confirm must be true. Show the user the diff from the plan step and get an explicit yes first.");
    this.expire();
    const c = this.pending.get(id);
    if (!c) throw new SafetyError(`No pending change ${id} (unknown, already applied, discarded, or expired). Plan it again.`);
    if (c.tenantId !== this.d.tenantId) throw new SafetyError("Refused: change was planned for another tenant.");
    // single use: remove before doing anything that can fail
    this.pending.delete(id);

    const def = RESOURCES[c.kind];
    const admin = this.d.adminGraph();
    try {
      let current: Record<string, unknown> | null = null;
      if (c.operation !== "create") {
        current = await readObject(admin, c.kind, c.objectId!);
        if (hashObject(current) !== c.beforeHash) {
          throw new SafetyError("Refused: the object changed after this change was planned. Plan it again and review the new diff.");
        }
      }
      const backupRec = {
        tool: "griffin31-m365-mcp" as const,
        tenantId: this.d.tenantId,
        changeId: c.id,
        kind: c.kind,
        operation: c.operation,
        objectId: c.objectId,
        takenAt: this.now().toISOString(),
        object: current,
        plannedBody: c.body,
      };
      c.backupFile = this.d.backups.save(backupRec); // throws -> nothing is written to the tenant

      let objectId = c.objectId;
      if (c.operation === "create") {
        const created = await admin.request<Record<string, unknown>>("POST", def.collection, { version: def.version, body: c.body });
        objectId = str(created?.id);
        if (objectId) this.d.backups.update(c.backupFile, { ...backupRec, createdObjectId: objectId });
      } else if (c.operation === "update") {
        await admin.request("PATCH", itemPath(c.kind, objectId!), { version: def.version, body: c.body });
      } else {
        await admin.request("DELETE", itemPath(c.kind, objectId!), { version: def.version });
      }

      let verification: unknown = "deleted";
      if (c.operation !== "delete" && objectId) {
        const after = await readObject(admin, c.kind, objectId);
        const mismatches = diffPatch(after, c.body ?? {}).filter((e) => e.path !== "@odata.type");
        verification = mismatches.length === 0 ? "re-read matches the planned values" : { note: "re-read differs from the plan (Graph may normalise values)", mismatches };
      }
      c.status = "applied";
      this.audit(c);
      return { status: "applied", changeId: c.id, tenantId: c.tenantId, kind: c.kind, operation: c.operation, objectId, backupFile: c.backupFile, verification };
    } catch (e) {
      c.status = "failed";
      c.error = (e as Error).message;
      this.audit(c);
      throw e;
    }
  }

  private add(p: Omit<PlannedChange, "id" | "tenantId" | "createdAt" | "expiresAt" | "status">) {
    const now = this.now();
    const c: PlannedChange = {
      ...p,
      id: `chg_${randomBytes(6).toString("hex")}`,
      tenantId: this.d.tenantId,
      createdAt: now.toISOString(),
      expiresAt: new Date(now.getTime() + this.d.ttlMinutes * 60_000).toISOString(),
      status: "pending",
    };
    this.pending.set(c.id, c);
    return {
      changeId: c.id,
      tenantId: c.tenantId,
      expiresAt: c.expiresAt,
      target: `${RESOURCES[c.kind].label}${c.displayName ? ` "${c.displayName}"` : ""}${c.objectId ? ` (${c.objectId})` : ""}`,
      operation: c.operation,
      reason: c.reason,
      diff: c.diff,
      warnings: c.warnings,
      next: `Nothing has changed yet. Show this diff to the user. Only after an explicit yes, call change_apply with changeId="${c.id}" and confirm=true. A backup is saved before the write.`,
    };
  }

  private expire(): void {
    const now = this.now().getTime();
    for (const [id, c] of this.pending) {
      if (new Date(c.expiresAt).getTime() <= now) {
        this.pending.delete(id);
        c.status = "expired";
        this.audit(c);
      }
    }
  }

  private audit(c: PlannedChange): void {
    writeFileSync(join(this.d.auditDir, `${c.createdAt.replace(/[:.]/g, "-")}_${c.id}_${c.status}.json`), JSON.stringify(c, null, 2), { mode: 0o600 });
  }
}

function str(v: unknown): string | null {
  return typeof v === "string" && v ? v : null;
}
