import { mkdtempSync } from "node:fs";
import { tmpdir } from "node:os";
import { join } from "node:path";
import type { AuthProvider, Role } from "../src/auth.js";
import type { Config } from "../src/config.js";
import type { FetchLike } from "../src/graph.js";
import { TenantSession } from "../src/session.js";

// Obvious test-only placeholder IDs. No real tenant is ever contacted.
export const TENANT = "00000000-0000-0000-0000-00000000aaaa";
export const OTHER_TENANT = "00000000-0000-0000-0000-00000000bbbb";

export function fakeJwt(claims: Record<string, unknown>): string {
  const enc = (o: unknown) => Buffer.from(JSON.stringify(o)).toString("base64url");
  return `${enc({ alg: "none", typ: "JWT" })}.${enc(claims)}.sig`;
}

export class FakeAuth implements AuthProvider {
  readonly mode = "certificate" as const;
  calls: Role[] = [];
  constructor(public claims: Partial<Record<Role, Record<string, unknown>>> = {}) {}
  adminLoaded() {
    return this.calls.includes("admin");
  }
  async getToken(role: Role) {
    this.calls.push(role);
    return fakeJwt(this.claims[role] ?? { tid: TENANT, roles: role === "read" ? ["Policy.Read.All"] : ["Policy.ReadWrite.ConditionalAccess"] });
  }
}

export interface Call {
  method: string;
  path: string;
  body?: unknown;
}

/** In-memory Microsoft Graph: enough of CA policies, Intune compliance, users and secure score. */
export class MockGraph {
  calls: Call[] = [];
  objects = new Map<string, Record<string, unknown>>();
  pages: Record<string, unknown[][]> = {};
  failNext?: { status: number; body: unknown };
  private nextId = 1;

  fetch: FetchLike = async (url, init) => {
    const u = new URL(url);
    const path = u.pathname.replace(/^\/(v1\.0|beta)/, "");
    const method = init.method ?? "GET";
    const body = init.body ? JSON.parse(String(init.body)) : undefined;
    this.calls.push({ method, path, body });
    const json = (status: number, data?: unknown) =>
      new Response(data === undefined ? null : JSON.stringify(data), { status, headers: { "content-type": "application/json" } });
    if (this.failNext) {
      const f = this.failNext;
      this.failNext = undefined;
      return json(f.status, f.body);
    }
    if (this.pages[path]) {
      const page = Number(u.searchParams.get("page") ?? 0);
      const pages = this.pages[path];
      const next = page + 1 < pages.length ? `https://graph.microsoft.com/v1.0${path}?page=${page + 1}` : undefined;
      return json(200, { value: pages[page], ...(next ? { "@odata.nextLink": next } : {}) });
    }
    const collection = [...this.objects.keys()].find((k) => path === k.slice(0, k.lastIndexOf("/")));
    if (method === "POST" && collection !== undefined) {
      const id = `new-${this.nextId++}`;
      const obj = { ...body, id };
      this.objects.set(`${path}/${id}`, obj);
      return json(201, obj);
    }
    const obj = this.objects.get(path);
    if (!obj) return json(404, { error: { code: "ResourceNotFound", message: "not found" } });
    if (method === "GET") return json(200, obj);
    if (method === "PATCH") {
      this.objects.set(path, { ...obj, ...body, modifiedDateTime: "2026-01-02T00:00:00Z" });
      return json(204);
    }
    if (method === "DELETE") {
      this.objects.delete(path);
      return json(204);
    }
    return json(405, { error: { code: "MethodNotAllowed", message: method } });
  };

  writes(): Call[] {
    return this.calls.filter((c) => c.method !== "GET");
  }
}

export function testConfig(over: Partial<Config> = {}): Config {
  return {
    tenantId: TENANT,
    authMode: "certificate",
    dataDir: mkdtempSync(join(tmpdir(), "g31-m365-mcp-test-")),
    allowWrites: true,
    changeTtlMinutes: 15,
    readApp: { clientId: "00000000-0000-0000-0000-000000000001", certificatePath: "unused.pem" },
    adminApp: { clientId: "00000000-0000-0000-0000-000000000002", certificatePath: "unused.pem" },
    ...over,
  };
}

export const CA_PATH = "/identity/conditionalAccess/policies";

export function setup(over: Partial<Config> = {}, auth = new FakeAuth()) {
  const graph = new MockGraph();
  graph.objects.set(`${CA_PATH}/pol-1`, {
    "@odata.context": "https://graph.microsoft.com/v1.0/$metadata#policies/$entity",
    id: "pol-1",
    displayName: "Require MFA for admins",
    state: "enabledForReportingButNotEnforced",
    createdDateTime: "2026-01-01T00:00:00Z",
    modifiedDateTime: "2026-01-01T00:00:00Z",
    conditions: { users: { includeUsers: ["All"], excludeUsers: [] } },
    grantControls: { operator: "OR", builtInControls: ["mfa"] },
  });
  const cfg = testConfig(over);
  const session = new TenantSession(cfg, auth, graph.fetch);
  return { graph, cfg, session, auth };
}
