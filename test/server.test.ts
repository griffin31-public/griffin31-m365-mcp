import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { InMemoryTransport } from "@modelcontextprotocol/sdk/inMemory.js";
import { describe, expect, it } from "vitest";
import { GraphClient } from "../src/graph.js";
import { createServer } from "../src/server.js";
import { caWarnings } from "../src/tools.js";
import { CA_PATH, OTHER_TENANT, setup, TENANT } from "./helpers.js";

async function connect(over = {}) {
  const ctx = setup(over);
  const { server } = createServer(ctx.session);
  const [a, b] = InMemoryTransport.createLinkedPair();
  const client = new Client({ name: "test", version: "0.0.0" });
  await Promise.all([server.connect(a), client.connect(b)]);
  const call = async (name: string, args: Record<string, unknown> = {}) => {
    const r = (await client.callTool({ name, arguments: args })) as { content: { text: string }[]; isError?: boolean };
    const text = r.content[0].text;
    let data: unknown = text;
    try {
      data = JSON.parse(text);
    } catch {
      /* plain error text */
    }
    return { isError: Boolean(r.isError), data: data as any, text };
  };
  return { ...ctx, client, call };
}

describe("MCP server", () => {
  it("registers no write tools when writes are off", async () => {
    const { client } = await connect({ allowWrites: false });
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toContain("ca_list_policies");
    expect(names.some((n) => n.includes("_plan_") || n === "change_apply")).toBe(false);
  });

  it("lists read and write tools when writes are on", async () => {
    const { client } = await connect();
    const names = (await client.listTools()).tools.map((t) => t.name);
    expect(names).toEqual(expect.arrayContaining(["session_info", "ca_plan_set_policy_state", "change_apply", "backup_plan_restore"]));
  });

  it("refuses a tool call for another tenant", async () => {
    const { call, graph } = await connect();
    const r = await call("ca_list_policies", { tenantId: OTHER_TENANT });
    expect(r.isError).toBe(true);
    expect(r.text).toMatch(/pinned to tenant/);
    expect(graph.calls).toHaveLength(0);
  });

  it("end to end: plan -> refuse without confirm -> apply with confirm", async () => {
    const { call, graph } = await connect();
    const plan = await call("ca_plan_set_policy_state", { tenantId: TENANT, policyId: "pol-1", state: "enabled", reason: "go live" });
    expect(plan.isError).toBe(false);
    expect(plan.data.warnings.join(" ")).toMatch(/break-glass/);
    const noConfirm = await call("change_apply", { tenantId: TENANT, changeId: plan.data.changeId, confirm: false });
    expect(noConfirm.isError).toBe(true);
    const applied = await call("change_apply", { tenantId: TENANT, changeId: plan.data.changeId, confirm: true });
    expect(applied.data.status).toBe("applied");
    expect(graph.objects.get(`${CA_PATH}/pol-1`)!.state).toBe("enabled");
    const backups = await call("backup_list", { tenantId: TENANT });
    expect(backups.data.files).toHaveLength(1);
  });

  it("new CA policies default to report-only", async () => {
    const { call } = await connect();
    const plan = await call("ca_plan_create_policy", { tenantId: TENANT, policy: { displayName: "Block legacy auth" }, reason: "baseline" });
    expect(plan.data.diff).toEqual(expect.arrayContaining([{ path: "state", before: null, after: "enabledForReportingButNotEnforced" }]));
  });

  it("secure score returns a percentage", async () => {
    const { call, graph } = await connect();
    graph.pages["/security/secureScores"] = [[{ currentScore: 45, maxScore: 90, createdDateTime: "2026-01-01T00:00:00Z", controlScores: [{}] }]];
    const r = await call("defender_get_secure_score", { tenantId: TENANT });
    expect(r.data.percentage).toBe(50);
    expect(r.data.controlScores).toBeUndefined();
  });
});

describe("Graph client", () => {
  it("follows nextLink across pages and caps at maxItems", async () => {
    const { graph } = setup();
    graph.pages["/users"] = [[{ id: "a" }, { id: "b" }], [{ id: "c" }]];
    const g = new GraphClient(async () => "t", graph.fetch);
    expect((await g.list("/users", { maxItems: 10 })).items.map((u: any) => u.id)).toEqual(["a", "b", "c"]);
    const capped = await g.list("/users", { maxItems: 2 });
    expect(capped.items).toHaveLength(2);
    expect(capped.truncated).toBe(true);
  });

  it("refuses a nextLink that leaves Graph", async () => {
    const g = new GraphClient(async () => "t", async () =>
      new Response(JSON.stringify({ value: [], "@odata.nextLink": "https://example.invalid/steal" }), { status: 200 }),
    );
    await expect(g.list("/users")).rejects.toThrow(/non-Graph URL/);
  });

  it("turns Graph errors into readable messages", async () => {
    const { graph } = setup();
    graph.failNext = { status: 403, body: { error: { code: "Authorization_RequestDenied", message: "Insufficient privileges" } } };
    const g = new GraphClient(async () => "t", graph.fetch);
    await expect(g.request("GET", "/users")).rejects.toThrow(/403 Authorization_RequestDenied: Insufficient privileges/);
  });
});

describe("CA warnings", () => {
  it("flags all-users policies without exclusions and block controls", () => {
    const w = caWarnings({ state: "enabled", conditions: { users: { includeUsers: ["All"] } }, grantControls: { builtInControls: ["block"] } });
    expect(w).toHaveLength(3);
  });
});
