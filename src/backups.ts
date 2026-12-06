import { existsSync, mkdirSync, readdirSync, readFileSync, writeFileSync } from "node:fs";
import { join, resolve, sep } from "node:path";
import type { Operation } from "./changes.js";
import type { ResourceKind } from "./resources.js";

export interface BackupRecord {
  tool: "griffin31-m365-mcp";
  tenantId: string;
  changeId: string;
  kind: ResourceKind;
  operation: Operation;
  objectId: string | null;
  takenAt: string;
  /** The object exactly as Graph returned it right before the change (null for a create). */
  object: Record<string, unknown> | null;
  /** The body the change sent. */
  plannedBody: Record<string, unknown> | null;
  /** Set after a create succeeds, so a restore knows what to delete. */
  createdObjectId?: string;
}

const NAME = /^[A-Za-z0-9._-]+\.json$/;

/** One folder per tenant. Files are written 0600 and never overwritten except to add createdObjectId. */
export class BackupStore {
  constructor(readonly dir: string) {
    mkdirSync(dir, { recursive: true, mode: 0o700 });
  }

  save(rec: BackupRecord): string {
    const stamp = rec.takenAt.replace(/[:.]/g, "-");
    const name = `${stamp}_${rec.kind}_${rec.objectId ?? "new"}_${rec.changeId}.json`;
    const path = join(this.dir, name);
    if (existsSync(path)) throw new Error(`Backup already exists: ${name}`);
    writeFileSync(path, JSON.stringify(rec, null, 2), { mode: 0o600, flag: "wx" });
    return name;
  }

  update(name: string, rec: BackupRecord): void {
    writeFileSync(this.path(name), JSON.stringify(rec, null, 2), { mode: 0o600 });
  }

  list(): string[] {
    return readdirSync(this.dir).filter((f) => NAME.test(f)).sort().reverse();
  }

  read(name: string): BackupRecord {
    return JSON.parse(readFileSync(this.path(name), "utf8")) as BackupRecord;
  }

  private path(name: string): string {
    if (!NAME.test(name)) throw new Error(`Invalid backup file name: ${name}`);
    const p = resolve(this.dir, name);
    if (!p.startsWith(resolve(this.dir) + sep)) throw new Error("Backup path escapes the backups folder.");
    if (!existsSync(p)) throw new Error(`Backup not found: ${name}`);
    return p;
  }
}
