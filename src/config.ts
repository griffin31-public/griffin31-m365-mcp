import { existsSync, readFileSync } from "node:fs";
import { homedir } from "node:os";
import { join, resolve } from "node:path";

export type AuthMode = "certificate" | "delegated";

export interface CertAppConfig {
  /** Application (client) ID of the app registration. */
  clientId: string;
  /** PEM file with the certificate (and the private key, unless privateKeyPath is set). */
  certificatePath: string;
  /** Optional separate PEM file with the private key. */
  privateKeyPath?: string;
  /** Optional passphrase for an encrypted private key. Prefer the environment variable. */
  privateKeyPassphrase?: string;
}

export interface DelegatedConfig {
  /** Application (client) ID of a public client app registration. */
  clientId: string;
  /** device_code (default, works headless) or interactive (opens a browser, loopback redirect). */
  flow: "device_code" | "interactive";
}

export interface Config {
  tenantId: string;
  authMode: AuthMode;
  /** Root for token cache, backups and the change audit log. One sub-folder per tenant. */
  dataDir: string;
  /** Write (plan/apply) tools are only registered when this is true. */
  allowWrites: boolean;
  /** Minutes a planned change stays valid before it must be planned again. */
  changeTtlMinutes: number;
  readApp?: CertAppConfig;
  adminApp?: CertAppConfig;
  delegated?: DelegatedConfig;
}

const GUID = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;

export class ConfigError extends Error {}

export function isGuid(value: string): boolean {
  return GUID.test(value);
}

type Env = Record<string, string | undefined>;

function bool(v: string | undefined): boolean | undefined {
  if (v === undefined || v === "") return undefined;
  return ["1", "true", "yes", "on"].includes(v.toLowerCase());
}

function certFromEnv(env: Env, prefix: "READ" | "ADMIN", base?: CertAppConfig): CertAppConfig | undefined {
  const clientId = env[`G31_${prefix}_CLIENT_ID`] ?? base?.clientId;
  const certificatePath = env[`G31_${prefix}_CERT_PATH`] ?? base?.certificatePath;
  if (!clientId && !certificatePath) return undefined;
  return {
    clientId: clientId ?? "",
    certificatePath: certificatePath ?? "",
    privateKeyPath: env[`G31_${prefix}_KEY_PATH`] ?? base?.privateKeyPath,
    privateKeyPassphrase: env[`G31_${prefix}_KEY_PASSPHRASE`] ?? base?.privateKeyPassphrase,
  };
}

/**
 * Load configuration from an optional JSON file (G31_M365_CONFIG) and environment variables.
 * Environment variables win over the file.
 */
export function loadConfig(env: Env = process.env): Config {
  let file: Partial<Config> = {};
  const configPath = env.G31_M365_CONFIG;
  if (configPath) {
    const p = resolve(configPath);
    if (!existsSync(p)) throw new ConfigError(`Config file not found: ${p}`);
    file = JSON.parse(readFileSync(p, "utf8")) as Partial<Config>;
  }

  const cfg: Config = {
    tenantId: (env.G31_TENANT_ID ?? file.tenantId ?? "").trim().toLowerCase(),
    authMode: (env.G31_AUTH_MODE ?? file.authMode ?? "certificate") as AuthMode,
    dataDir: resolve(env.G31_DATA_DIR ?? file.dataDir ?? join(homedir(), ".griffin31-m365-mcp")),
    allowWrites: bool(env.G31_ALLOW_WRITES) ?? file.allowWrites ?? false,
    changeTtlMinutes: Number(env.G31_CHANGE_TTL_MINUTES ?? file.changeTtlMinutes ?? 15),
    readApp: certFromEnv(env, "READ", file.readApp),
    adminApp: certFromEnv(env, "ADMIN", file.adminApp),
    delegated:
      env.G31_DELEGATED_CLIENT_ID || file.delegated
        ? {
            clientId: env.G31_DELEGATED_CLIENT_ID ?? file.delegated?.clientId ?? "",
            flow: (env.G31_DELEGATED_FLOW ?? file.delegated?.flow ?? "device_code") as DelegatedConfig["flow"],
          }
        : undefined,
  };
  validateConfig(cfg);
  return cfg;
}

export function validateConfig(cfg: Config): void {
  if (!isGuid(cfg.tenantId)) {
    throw new ConfigError(
      "G31_TENANT_ID must be the tenant ID (a GUID), not a domain or a placeholder. Sessions are pinned by tenant ID.",
    );
  }
  if (cfg.authMode !== "certificate" && cfg.authMode !== "delegated") {
    throw new ConfigError(`G31_AUTH_MODE must be "certificate" or "delegated", got "${cfg.authMode}".`);
  }
  if (!Number.isFinite(cfg.changeTtlMinutes) || cfg.changeTtlMinutes < 1 || cfg.changeTtlMinutes > 120) {
    throw new ConfigError("changeTtlMinutes must be between 1 and 120.");
  }
  if (cfg.authMode === "certificate") {
    checkApp("read", cfg.readApp, true);
    if (cfg.allowWrites) checkApp("admin", cfg.adminApp, true);
    else if (cfg.adminApp) checkApp("admin", cfg.adminApp, false);
    if (cfg.readApp && cfg.adminApp && cfg.readApp.clientId.toLowerCase() === cfg.adminApp.clientId.toLowerCase()) {
      throw new ConfigError("The read-only app and the admin app must be two different app registrations.");
    }
  } else {
    if (!cfg.delegated || !isGuid(cfg.delegated.clientId)) {
      throw new ConfigError("Delegated mode needs G31_DELEGATED_CLIENT_ID (the public client app ID, a GUID).");
    }
    if (cfg.delegated.flow !== "device_code" && cfg.delegated.flow !== "interactive") {
      throw new ConfigError('G31_DELEGATED_FLOW must be "device_code" or "interactive".');
    }
  }
}

function checkApp(name: string, app: CertAppConfig | undefined, required: boolean): void {
  if (!app) {
    if (required) throw new ConfigError(`Certificate mode needs the ${name} app (G31_${name.toUpperCase()}_CLIENT_ID and G31_${name.toUpperCase()}_CERT_PATH).`);
    return;
  }
  if (!isGuid(app.clientId)) throw new ConfigError(`G31_${name.toUpperCase()}_CLIENT_ID must be a GUID.`);
  if (!app.certificatePath) throw new ConfigError(`G31_${name.toUpperCase()}_CERT_PATH is required.`);
}
