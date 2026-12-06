import { existsSync, mkdirSync, readFileSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { verifyToken, type AuthProvider, type Role } from "./auth.js";
import { BackupStore } from "./backups.js";
import { ChangeEngine } from "./changes.js";
import type { Config } from "./config.js";
import { SafetyError } from "./errors.js";
import { GraphClient, type FetchLike } from "./graph.js";

export function tenantDir(cfg: Config): string {
  return join(cfg.dataDir, "tenants", cfg.tenantId);
}

/**
 * One server process = one tenant. The session:
 *  - pins the tenant ID (tenant.json in the tenant's own folder);
 *  - refuses any tool call whose tenantId argument differs;
 *  - checks the tid claim of every token before it is used;
 *  - keeps token cache, backups and audit log in that tenant's folder only.
 */
export class TenantSession {
  readonly tenantId: string;
  readonly dir: string;
  readonly readGraph: GraphClient;
  readonly backups: BackupStore;
  readonly changes: ChangeEngine;
  private admin?: GraphClient;

  constructor(
    readonly cfg: Config,
    readonly auth: AuthProvider,
    private readonly fetchImpl?: FetchLike,
  ) {
    this.tenantId = cfg.tenantId.toLowerCase();
    this.dir = tenantDir(cfg);
    mkdirSync(this.dir, { recursive: true, mode: 0o700 });
    this.pin();
    this.readGraph = new GraphClient(() => this.token("read"), fetchImpl);
    this.backups = new BackupStore(join(this.dir, "backups"));
    this.changes = new ChangeEngine({
      tenantId: this.tenantId,
      readGraph: this.readGraph,
      adminGraph: () => this.adminGraph(),
      backups: this.backups,
      auditDir: join(this.dir, "changes"),
      ttlMinutes: cfg.changeTtlMinutes,
    });
  }

  assertTenant(tenantId: unknown): void {
    if (typeof tenantId !== "string" || tenantId.trim().toLowerCase() !== this.tenantId) {
      throw new SafetyError(
        `Refused: this server is pinned to tenant ${this.tenantId}; the call named ${String(tenantId)}. Run a separate server (own config and data folder) for another tenant.`,
      );
    }
  }

  /** The admin Graph client. Only the change engine calls this, inside apply(). */
  adminGraph(): GraphClient {
    if (!this.cfg.allowWrites) throw new SafetyError("Writes are disabled (G31_ALLOW_WRITES is not true).");
    this.admin ??= new GraphClient(() => this.token("admin"), this.fetchImpl);
    return this.admin;
  }

  private async token(role: Role): Promise<string> {
    const t = await this.auth.getToken(role);
    verifyToken(t, this.tenantId, role, this.auth.mode);
    return t;
  }

  private pin(): void {
    const file = join(this.dir, "tenant.json");
    if (existsSync(file)) {
      const pinned = JSON.parse(readFileSync(file, "utf8")) as { tenantId?: string };
      if (pinned.tenantId?.toLowerCase() !== this.tenantId) {
        throw new SafetyError(`Refused: ${file} is pinned to ${pinned.tenantId}, not ${this.tenantId}.`);
      }
      return;
    }
    writeFileSync(file, JSON.stringify({ tenantId: this.tenantId, pinnedAt: new Date().toISOString(), authMode: this.cfg.authMode }, null, 2), {
      mode: 0o600,
    });
  }
}
