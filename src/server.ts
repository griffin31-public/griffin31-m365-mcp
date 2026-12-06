import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import type { TenantSession } from "./session.js";
import { registerTools, type ToolList } from "./tools.js";

export const SERVER_NAME = "griffin31-m365-mcp";
export const SERVER_VERSION = "0.1.0";

export function createServer(session: TenantSession): { server: McpServer; tools: ToolList } {
  const server = new McpServer(
    { name: SERVER_NAME, version: SERVER_VERSION },
    {
      instructions: [
        `This server is pinned to one Microsoft 365 tenant (${session.tenantId}). Pass that tenantId to every tool.`,
        "Reads are safe. Changes are two steps: a *_plan_* tool returns a change ID and a diff and writes nothing;",
        "show the diff to the user, and only after an explicit yes call change_apply with that change ID and confirm=true.",
        "Never set confirm=true on your own. A backup is saved before every change; backup_plan_restore undoes one.",
      ].join(" "),
    },
  );
  const tools = registerTools(server, session);
  return { server, tools };
}
