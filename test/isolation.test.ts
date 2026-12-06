import { mkdirSync, writeFileSync } from "node:fs";
import { join } from "node:path";
import { describe, expect, it } from "vitest";
import { verifyToken } from "../src/auth.js";
import { loadConfig } from "../src/config.js";
import { TenantSession } from "../src/session.js";
import { FakeAuth, fakeJwt, OTHER_TENANT, setup, TENANT, testConfig } from "./helpers.js";

describe("tenant isolation", () => {
  it("refuses a call that names another tenant", () => {
    const { session } = setup();
    expect(() => session.assertTenant(OTHER_TENANT)).toThrow(/pinned to tenant/);
    expect(() => session.assertTenant(TENANT.toUpperCase())).not.toThrow();
  });

  it("refuses a token issued for another tenant", async () => {
    const { session } = setup({}, new FakeAuth({ read: { tid: OTHER_TENANT, roles: [] } }));
    await expect(session.readGraph.request("GET", "/users")).rejects.toThrow(/token is for tenant/);
  });

  it("refuses a read app that holds write permissions", () => {
    const t = fakeJwt({ tid: TENANT, roles: ["Policy.Read.All", "Policy.ReadWrite.ConditionalAccess"] });
    expect(() => verifyToken(t, TENANT, "read", "certificate")).toThrow(/read-only app holds write permissions/);
    expect(() => verifyToken(t, TENANT, "admin", "certificate")).not.toThrow();
  });

  it("refuses to reuse a data folder pinned to another tenant", () => {
    const cfg = testConfig();
    const dir = join(cfg.dataDir, "tenants", TENANT);
    mkdirSync(dir, { recursive: true });
    writeFileSync(join(dir, "tenant.json"), JSON.stringify({ tenantId: OTHER_TENANT }));
    expect(() => new TenantSession(cfg, new FakeAuth())).toThrow(/pinned to/);
  });

  it("does not load the admin credential when writes are off", () => {
    const { session } = setup({ allowWrites: false });
    expect(() => session.adminGraph()).toThrow(/Writes are disabled/);
  });
});

describe("config", () => {
  const base = { G31_READ_CLIENT_ID: "00000000-0000-0000-0000-000000000001", G31_READ_CERT_PATH: "read.pem" };

  it("rejects placeholders and domains as tenant ID", () => {
    expect(() => loadConfig({ ...base, G31_TENANT_ID: "<TENANT_ID>" })).toThrow(/GUID/);
    expect(() => loadConfig({ ...base, G31_TENANT_ID: "example.onmicrosoft.com" })).toThrow(/GUID/);
  });

  it("needs the admin app only when writes are on", () => {
    expect(loadConfig({ ...base, G31_TENANT_ID: TENANT }).allowWrites).toBe(false);
    expect(() => loadConfig({ ...base, G31_TENANT_ID: TENANT, G31_ALLOW_WRITES: "true" })).toThrow(/admin app/);
  });

  it("rejects using one app registration for both roles", () => {
    expect(() =>
      loadConfig({ ...base, G31_TENANT_ID: TENANT, G31_ADMIN_CLIENT_ID: base.G31_READ_CLIENT_ID, G31_ADMIN_CERT_PATH: "admin.pem" }),
    ).toThrow(/two different app registrations/);
  });

  it("delegated mode needs a public client ID", () => {
    expect(() => loadConfig({ G31_TENANT_ID: TENANT, G31_AUTH_MODE: "delegated" })).toThrow(/G31_DELEGATED_CLIENT_ID/);
    expect(loadConfig({ G31_TENANT_ID: TENANT, G31_AUTH_MODE: "delegated", G31_DELEGATED_CLIENT_ID: base.G31_READ_CLIENT_ID }).delegated?.flow).toBe("device_code");
  });
});
