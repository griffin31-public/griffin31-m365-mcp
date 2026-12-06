import type { GraphClient, GraphVersion } from "./graph.js";

export type ResourceKind = "ca_policy" | "intune_compliance_policy";

export interface ResourceDef {
  label: string;
  version: GraphVersion;
  collection: string;
  /** Fields Graph sets itself; never sent in a PATCH/POST. */
  readOnly: string[];
  /** Intune derived types need @odata.type in every PATCH. */
  keepODataType: boolean;
}

/**
 * Resources the change engine knows how to back up, change and restore.
 * To add one (e.g. Intune device configurations): add an entry here, a plan tool in tools.ts,
 * the permission rows in docs/permissions.md, and a test.
 */
export const RESOURCES: Record<ResourceKind, ResourceDef> = {
  ca_policy: {
    label: "Conditional Access policy",
    version: "v1.0",
    collection: "/identity/conditionalAccess/policies",
    readOnly: ["id", "createdDateTime", "modifiedDateTime", "templateId", "deletedDateTime"],
    keepODataType: false,
  },
  intune_compliance_policy: {
    label: "Intune device compliance policy",
    version: "v1.0",
    collection: "/deviceManagement/deviceCompliancePolicies",
    readOnly: [
      "id",
      "createdDateTime",
      "lastModifiedDateTime",
      "version",
      "assignments",
      "scheduledActionsForRule",
      "deviceStatuses",
      "userStatuses",
      "deviceStatusOverview",
      "userStatusOverview",
      "deviceSettingStateSummaries",
    ],
    keepODataType: true,
  },
};

export function itemPath(kind: ResourceKind, id: string): string {
  if (!/^[A-Za-z0-9-]+$/.test(id)) throw new Error(`Invalid object ID: ${id}`);
  return `${RESOURCES[kind].collection}/${id}`;
}

export async function readObject(graph: GraphClient, kind: ResourceKind, id: string): Promise<Record<string, unknown>> {
  return graph.request<Record<string, unknown>>("GET", itemPath(kind, id), { version: RESOURCES[kind].version });
}

/** Remove read-only and OData annotation fields (keeps @odata.type where the resource needs it). */
export function writableFields(kind: ResourceKind, obj: Record<string, unknown>): Record<string, unknown> {
  const def = RESOURCES[kind];
  const out: Record<string, unknown> = {};
  for (const [k, v] of Object.entries(obj)) {
    if (def.readOnly.includes(k)) continue;
    if (k.includes("@odata.") && !(k === "@odata.type" && def.keepODataType)) continue;
    out[k] = v;
  }
  return out;
}
