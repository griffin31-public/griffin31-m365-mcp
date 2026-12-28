import type { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { z } from "zod";
import type { TenantSession } from "./session.js";

type Json = Record<string, unknown>;
type Result = { content: { type: "text"; text: string }[]; isError?: boolean };

const ok = (data: unknown): Result => ({ content: [{ type: "text", text: JSON.stringify(data, null, 2) }] });
const fail = (e: unknown): Result => ({ isError: true, content: [{ type: "text", text: (e as Error).message ?? String(e) }] });

const tenantId = z.string().describe("Tenant ID (GUID) this server is pinned to. Calls naming any other tenant are refused.");
const top = z.number().int().min(1).max(500).default(50).describe("Maximum items to return (1-500).");
const filter = z.string().optional().describe("OData $filter, e.g. accountEnabled eq false");
const reason = z.string().min(3).describe("Why this change is made. Saved in the audit log.");

/**
 * Builds a tool's input schema and tells clients that no other arguments exist.
 * @param shape - the tool's arguments
 * @returns the input schema
 */
const input = <S extends z.ZodRawShape>(shape: S) => z.object(shape).meta({ additionalProperties: false });

/** Read-only annotation shared by every read tool. */
const READ = { readOnlyHint: true, openWorldHint: true } as const;
const PLAN = { readOnlyHint: true, openWorldHint: true } as const; // plans write nothing to the tenant

export interface ToolList {
  read: string[];
  write: string[];
}

export function registerTools(server: McpServer, s: TenantSession): ToolList {
  const read: string[] = [];
  const write: string[] = [];

  /** Every tenant-bound tool goes through here: tenant check first, errors returned as tool errors. */
  function tool<S extends z.ZodRawShape>(
    group: "read" | "write",
    name: string,
    description: string,
    shape: S,
    annotations: Json,
    run: (args: z.infer<z.ZodObject<S & { tenantId: typeof tenantId }>>) => Promise<unknown>,
  ) {
    (group === "read" ? read : write).push(name);
    server.registerTool(name, { description, inputSchema: input({ tenantId, ...shape }), annotations }, (async (args: Json) => {
      try {
        s.assertTenant(args.tenantId);
        return ok(await run(args as never));
      } catch (e) {
        return fail(e);
      }
    }) as never);
  }

  // ---------- session ----------
  read.push("session_info");
  server.registerTool(
    "session_info",
    { description: "Show which tenant this server is pinned to, the auth mode, and whether writes are enabled. Call this first.", annotations: READ },
    async () =>
      ok({
        tenantId: s.tenantId,
        authMode: s.auth.mode,
        writesEnabled: s.cfg.allowWrites,
        adminCredentialLoaded: s.auth.adminLoaded(),
        pendingChanges: s.cfg.allowWrites ? s.changes.list().length : 0,
        dataFolder: s.dir,
      }),
  );

  if (s.auth.startSignIn) {
    read.push("auth_sign_in");
    server.registerTool(
      "auth_sign_in",
      {
        description: 'Delegated mode: start a device-code sign-in. Returns the message to show the user (URL + code). Use scope "admin" only right before applying an approved change.',
        inputSchema: input({ tenantId, scope: z.enum(["read", "admin"]).default("read") }),
      },
      async (args) => {
        try {
          s.assertTenant(args.tenantId);
          return ok({ message: await s.auth.startSignIn!(args.scope), tenantId: s.tenantId });
        } catch (e) {
          return fail(e);
        }
      },
    );
  }

  // ---------- Entra ----------
  tool("read", "entra_list_users", "List Entra ID users (default fields: id, displayName, userPrincipalName, accountEnabled, userType).", { top, filter }, READ, async (a) =>
    s.readGraph.list("/users", {
      maxItems: a.top,
      query: { $select: "id,displayName,userPrincipalName,accountEnabled,userType,createdDateTime", $filter: a.filter, $top: Math.min(a.top, 999) },
    }),
  );

  tool("read", "entra_list_groups", "List Entra ID groups.", { top, filter }, READ, async (a) =>
    s.readGraph.list("/groups", {
      maxItems: a.top,
      query: { $select: "id,displayName,groupTypes,securityEnabled,mailEnabled,membershipRule,isAssignableToRole", $filter: a.filter, $top: Math.min(a.top, 999) },
    }),
  );

  // ---------- Conditional Access ----------
  tool("read", "ca_list_policies", "List Conditional Access policies (summary). Use ca_get_policy for the full JSON.", { top }, READ, async (a) =>
    s.readGraph.list("/identity/conditionalAccess/policies", { maxItems: a.top, query: { $select: "id,displayName,state,createdDateTime,modifiedDateTime" } }),
  );

  tool("read", "ca_get_policy", "Get one Conditional Access policy (full JSON).", { policyId: z.string() }, READ, async (a) =>
    s.readGraph.request("GET", `/identity/conditionalAccess/policies/${encodeURIComponent(a.policyId)}`),
  );

  // ---------- Intune ----------
  tool("read", "intune_list_compliance_policies", "List Intune device compliance policies.", { top }, READ, async (a) =>
    s.readGraph.list("/deviceManagement/deviceCompliancePolicies", { maxItems: a.top }),
  );

  tool("read", "intune_list_device_configurations", "List Intune device configuration profiles (templates, v1.0). Settings-catalog policies are on the roadmap.", { top }, READ, async (a) =>
    s.readGraph.list("/deviceManagement/deviceConfigurations", {
      maxItems: a.top,
      query: { $select: "id,displayName,description,createdDateTime,lastModifiedDateTime,version" },
    }),
  );

  // ---------- SharePoint ----------
  tool("read", "sharepoint_get_tenant_settings", "Get tenant-wide SharePoint and OneDrive settings (sharing capability, domain restrictions, sync, ...).", {}, READ, async () =>
    s.readGraph.request("GET", "/admin/sharepoint/settings"),
  );

  // ---------- Defender ----------
  tool("read", "defender_get_secure_score", "Get the latest Microsoft Secure Score (current vs max, and per-control scores if asked).", { includeControls: z.boolean().default(false) }, READ, async (a) => {
    const r = await s.readGraph.request<{ value?: Json[] }>("GET", "/security/secureScores", { query: { $top: 1 } });
    const latest = r.value?.[0];
    if (!latest) return { message: "No secure score returned." };
    const { controlScores, ...summary } = latest;
    const pct = typeof summary.currentScore === "number" && typeof summary.maxScore === "number" && summary.maxScore > 0
      ? Math.round((summary.currentScore / summary.maxScore) * 1000) / 10
      : null;
    return { ...summary, percentage: pct, ...(a.includeControls ? { controlScores } : {}) };
  });

  tool("read", "defender_list_incidents", "List Microsoft Defender XDR incidents (newest first).", { top, filter: z.string().optional().describe("OData $filter, e.g. status eq 'active'") }, READ, async (a) =>
    s.readGraph.list("/security/incidents", { maxItems: a.top, query: { $filter: a.filter, $top: Math.min(a.top, 50) } }),
  );

  // ---------- backups (read) ----------
  tool("read", "backup_list", "List backups saved before changes in this tenant (newest first).", {}, READ, async () => ({ folder: s.backups.dir, files: s.backups.list() }));

  if (!s.cfg.allowWrites) return { read, write };

  // ---------- write: plan ----------
  tool(
    "write",
    "ca_plan_create_policy",
    "PLAN a new Conditional Access policy. Writes nothing; returns a change ID and diff. If state is not given it is set to report-only.",
    { policy: z.looseObject({}).describe("conditionalAccessPolicy JSON"), reason },
    PLAN,
    async (a) => {
      const policy = { ...(a.policy as Json) };
      const warnings: string[] = [];
      if (!policy.state) {
        policy.state = "enabledForReportingButNotEnforced";
        warnings.push("No state given: created as report-only (enabledForReportingButNotEnforced).");
      }
      warnings.push(...caWarnings(policy));
      return s.changes.planCreate("ca_policy", policy, a.reason, warnings);
    },
  );

  tool(
    "write",
    "ca_plan_update_policy",
    "PLAN a change to a Conditional Access policy (partial JSON, PATCH semantics). Writes nothing; returns a change ID and diff.",
    { policyId: z.string(), patch: z.looseObject({}), reason },
    PLAN,
    async (a) => {
      return s.changes.planUpdate("ca_policy", a.policyId, a.patch as Json, a.reason, caWarnings);
    },
  );

  tool(
    "write",
    "ca_plan_set_policy_state",
    "PLAN turning a Conditional Access policy on, off, or to report-only. Writes nothing; returns a change ID and diff.",
    { policyId: z.string(), state: z.enum(["enabled", "disabled", "enabledForReportingButNotEnforced"]), reason },
    PLAN,
    async (a) => s.changes.planUpdate("ca_policy", a.policyId, { state: a.state }, a.reason, caWarnings),
  );

  tool(
    "write",
    "intune_plan_update_compliance_policy",
    "PLAN a change to an Intune device compliance policy (partial JSON). @odata.type is added for you. Writes nothing; returns a change ID and diff.",
    { policyId: z.string(), patch: z.looseObject({}), reason },
    PLAN,
    async (a) => s.changes.planUpdate("intune_compliance_policy", a.policyId, a.patch as Json, a.reason),
  );

  tool(
    "write",
    "backup_plan_restore",
    "PLAN undoing an earlier change from its backup file (from backup_list). Writes nothing; the restore is applied with change_apply like any change.",
    { file: z.string(), reason },
    PLAN,
    async (a) => s.changes.planRestore(a.file, a.reason),
  );

  // ---------- write: manage + apply ----------
  tool("write", "change_list", "List planned changes that are waiting for approval.", {}, READ, async () =>
    s.changes.list().map((c) => ({ changeId: c.id, kind: c.kind, operation: c.operation, objectId: c.objectId, displayName: c.displayName, expiresAt: c.expiresAt, diff: c.diff })),
  );

  tool("write", "change_discard", "Discard a planned change.", { changeId: z.string() }, { readOnlyHint: false, destructiveHint: false }, async (a) => {
    const c = s.changes.discard(a.changeId);
    return { changeId: c.id, status: c.status };
  });

  tool(
    "write",
    "change_apply",
    "APPLY a planned change. Needs the change ID from a plan tool AND confirm=true, given only after the user explicitly approved the shown diff. Saves a backup first, then writes, then re-reads to verify.",
    { changeId: z.string(), confirm: z.boolean().describe("Must be true. Set it only after the user said yes to this exact diff.") },
    { readOnlyHint: false, destructiveHint: true, idempotentHint: false, openWorldHint: true },
    async (a) => s.changes.apply(a.changeId, a.confirm),
  );

  return { read, write };
}

/** Lock-out and impact warnings for Conditional Access changes. */
export function caWarnings(policy: Json): string[] {
  const w: string[] = [];
  if (policy.state === "enabled") w.push("State 'enabled' enforces the policy immediately. Consider report-only first.");
  const cond = (policy.conditions ?? {}) as Json;
  const users = (cond.users ?? {}) as Json;
  const include = (users.includeUsers ?? []) as string[];
  const excludeUsers = (users.excludeUsers ?? []) as string[];
  const excludeGroups = (users.excludeGroups ?? []) as string[];
  if (include.includes("All") && excludeUsers.length === 0 && excludeGroups.length === 0) {
    w.push("Targets ALL users with no exclusions. Exclude your emergency-access (break-glass) accounts to avoid lock-out.");
  }
  const grant = (policy.grantControls ?? {}) as Json;
  if (Array.isArray(grant.builtInControls) && grant.builtInControls.includes("block")) w.push("This policy BLOCKS access for everyone it targets.");
  return w;
}
