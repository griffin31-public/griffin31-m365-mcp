import { existsSync, readFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { CA_PATH, setup, TENANT } from "./helpers.js";

describe("two-step approval and backups", () => {
  it("plan writes nothing and uses only the read credential", async () => {
    const { graph, session, auth } = setup();
    const plan = await session.changes.planUpdate("ca_policy", "pol-1", { state: "enabled" }, "go live");
    expect(plan.changeId).toMatch(/^chg_[0-9a-f]{12}$/);
    expect(plan.diff).toEqual([{ path: "state", before: "enabledForReportingButNotEnforced", after: "enabled" }]);
    expect(graph.writes()).toHaveLength(0);
    expect(auth.calls).not.toContain("admin");
  });

  it("apply refuses without confirm=true", async () => {
    const { graph, session, auth } = setup();
    const plan = await session.changes.planUpdate("ca_policy", "pol-1", { state: "enabled" }, "go live");
    await expect(session.changes.apply(plan.changeId, false)).rejects.toThrow(/confirm must be true/);
    expect(graph.writes()).toHaveLength(0);
    expect(auth.calls).not.toContain("admin");
    // still pending, can be applied after a real yes
    expect(session.changes.list()).toHaveLength(1);
  });

  it("apply saves a backup BEFORE the write, then verifies", async () => {
    const { graph, session } = setup();
    const plan = await session.changes.planUpdate("ca_policy", "pol-1", { state: "enabled" }, "go live");
    const res = await session.changes.apply(plan.changeId, true);
    expect(res.status).toBe("applied");
    expect(res.verification).toBe("re-read matches the planned values");
    const file = join(session.backups.dir, String(res.backupFile));
    expect(existsSync(file)).toBe(true);
    const backup = JSON.parse(readFileSync(file, "utf8"));
    expect(backup.tenantId).toBe(TENANT);
    expect(backup.object.state).toBe("enabledForReportingButNotEnforced");
    expect(graph.writes()).toEqual([{ method: "PATCH", path: `${CA_PATH}/pol-1`, body: { state: "enabled" } }]);
  });

  it("a change ID works only once", async () => {
    const { session } = setup();
    const plan = await session.changes.planUpdate("ca_policy", "pol-1", { state: "disabled" }, "pause");
    await session.changes.apply(plan.changeId, true);
    await expect(session.changes.apply(plan.changeId, true)).rejects.toThrow(/No pending change/);
  });

  it("refuses when the object changed after the plan (drift)", async () => {
    const { graph, session } = setup();
    const plan = await session.changes.planUpdate("ca_policy", "pol-1", { state: "enabled" }, "go live");
    graph.objects.set(`${CA_PATH}/pol-1`, { ...graph.objects.get(`${CA_PATH}/pol-1`)!, displayName: "edited in the portal" });
    await expect(session.changes.apply(plan.changeId, true)).rejects.toThrow(/changed after this change was planned/);
    expect(graph.writes()).toHaveLength(0);
  });

  it("expired plans are refused", async () => {
    const { session } = setup({ changeTtlMinutes: 1 });
    const plan = await session.changes.planUpdate("ca_policy", "pol-1", { state: "enabled" }, "go live");
    // move the expiry into the past instead of waiting
    session.changes.list()[0].expiresAt = new Date(Date.now() - 1000).toISOString();
    await expect(session.changes.apply(plan.changeId, true)).rejects.toThrow(/No pending change/);
  });

  it("no-op plans are refused", async () => {
    const { session } = setup();
    await expect(session.changes.planUpdate("ca_policy", "pol-1", { state: "enabledForReportingButNotEnforced" }, "x")).rejects.toThrow(/No change/);
  });

  it("restore of an update PATCHes back only the fields that differ", async () => {
    const { graph, session } = setup();
    const plan = await session.changes.planUpdate("ca_policy", "pol-1", { state: "enabled", displayName: "MFA admins v2" }, "go live");
    const res = await session.changes.apply(plan.changeId, true);
    const restore = await session.changes.planRestore(String(res.backupFile), "rollback");
    expect(restore.diff.map((d) => d.path).sort()).toEqual(["displayName", "state"]);
    await session.changes.apply(restore.changeId, true);
    const obj = graph.objects.get(`${CA_PATH}/pol-1`)!;
    expect(obj.state).toBe("enabledForReportingButNotEnforced");
    expect(obj.displayName).toBe("Require MFA for admins");
    // the restore itself was backed up too
    expect(session.backups.list()).toHaveLength(2);
  });

  it("restore of a create plans a delete of the created object", async () => {
    const { graph, session } = setup();
    const plan = session.changes.planCreate("ca_policy", { displayName: "Block legacy auth", state: "disabled" }, "new");
    const res = await session.changes.apply(plan.changeId, true);
    expect(res.objectId).toBe("new-1");
    const restore = await session.changes.planRestore(String(res.backupFile), "rollback");
    expect(restore.operation).toBe("delete");
    await session.changes.apply(restore.changeId, true);
    expect(graph.objects.has(`${CA_PATH}/new-1`)).toBe(false);
  });

  it("refuses unsafe backup file names", async () => {
    const { session } = setup();
    await expect(session.changes.planRestore("../../etc/passwd", "x")).rejects.toThrow(/Invalid backup file name/);
  });

  it("Intune PATCH keeps @odata.type", async () => {
    const { graph, session } = setup();
    const p = "/deviceManagement/deviceCompliancePolicies/cmp-1";
    graph.objects.set(p, { "@odata.type": "#microsoft.graph.windows10CompliancePolicy", id: "cmp-1", displayName: "Win", bitLockerEnabled: false });
    const plan = await session.changes.planUpdate("intune_compliance_policy", "cmp-1", { bitLockerEnabled: true }, "require BitLocker");
    await session.changes.apply(plan.changeId, true);
    expect(graph.writes()[0].body).toEqual({ bitLockerEnabled: true, "@odata.type": "#microsoft.graph.windows10CompliancePolicy" });
  });
});
