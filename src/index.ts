#!/usr/bin/env node
import { join } from "node:path";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { CertificateAuth, DelegatedAuth, type AuthProvider } from "./auth.js";
import { loadConfig } from "./config.js";
import { log } from "./errors.js";
import { createServer } from "./server.js";
import { TenantSession, tenantDir } from "./session.js";

async function main(): Promise<void> {
  const cfg = loadConfig();
  const auth: AuthProvider =
    cfg.authMode === "certificate" ? new CertificateAuth(cfg) : new DelegatedAuth(cfg, join(tenantDir(cfg), "token-cache.json"));
  const session = new TenantSession(cfg, auth);
  const { server, tools } = createServer(session);
  await server.connect(new StdioServerTransport());
  log(`pinned to tenant ${cfg.tenantId}, auth=${cfg.authMode}, writes=${cfg.allowWrites ? "on" : "off"}, tools=${tools.read.length + tools.write.length}`);
}

main().catch((e) => {
  log(`fatal: ${(e as Error).message}`);
  process.exit(1);
});
