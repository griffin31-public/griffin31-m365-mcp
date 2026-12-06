import { spawn } from "node:child_process";
import { createPrivateKey, X509Certificate } from "node:crypto";
import { existsSync, readFileSync, writeFileSync } from "node:fs";
import {
  ConfidentialClientApplication,
  InteractionRequiredAuthError,
  PublicClientApplication,
  type AuthenticationResult,
  type ICachePlugin,
} from "@azure/msal-node";
import type { AuthMode, CertAppConfig, Config } from "./config.js";
import { log, SafetyError } from "./errors.js";

export type Role = "read" | "admin";

export interface AuthProvider {
  readonly mode: AuthMode;
  getToken(role: Role): Promise<string>;
  /** True once the admin credential (or admin scopes) has been loaded in this process. */
  adminLoaded(): boolean;
  /** Delegated mode only: start a device-code sign-in and return the message to show the user. */
  startSignIn?(role: Role): Promise<string>;
}

const GRAPH_DEFAULT = "https://graph.microsoft.com/.default";

/** Delegated scopes. Keep in sync with docs/permissions.md. */
export const DELEGATED_SCOPES: Record<Role, string[]> = {
  read: [
    "https://graph.microsoft.com/User.Read.All",
    "https://graph.microsoft.com/GroupMember.Read.All",
    "https://graph.microsoft.com/Policy.Read.All",
    "https://graph.microsoft.com/DeviceManagementConfiguration.Read.All",
    "https://graph.microsoft.com/SharePointTenantSettings.Read.All",
    "https://graph.microsoft.com/SecurityEvents.Read.All",
    "https://graph.microsoft.com/SecurityIncident.Read.All",
  ],
  admin: [
    "https://graph.microsoft.com/Policy.Read.All",
    "https://graph.microsoft.com/Policy.ReadWrite.ConditionalAccess",
    "https://graph.microsoft.com/DeviceManagementConfiguration.ReadWrite.All",
  ],
};

export interface LoadedCertificate {
  thumbprintSha256: string;
  privateKey: string;
  x5c: string;
  validTo: Date;
}

/** Read a PEM certificate + private key. Never logs key material. */
export function loadCertificate(app: CertAppConfig, now = new Date()): LoadedCertificate {
  if (!existsSync(app.certificatePath)) throw new Error(`Certificate file not found: ${app.certificatePath}`);
  const certPem = readFileSync(app.certificatePath, "utf8");
  const keyPem = app.privateKeyPath ? readFileSync(app.privateKeyPath, "utf8") : certPem;
  const certBlock = certPem.match(/-----BEGIN CERTIFICATE-----[\s\S]+?-----END CERTIFICATE-----/)?.[0];
  if (!certBlock) throw new Error(`No PEM certificate block in ${app.certificatePath}`);
  const keyBlock = keyPem.match(/-----BEGIN (?:ENCRYPTED |RSA |EC )?PRIVATE KEY-----[\s\S]+?-----END (?:ENCRYPTED |RSA |EC )?PRIVATE KEY-----/)?.[0];
  if (!keyBlock) throw new Error("No PEM private key block found (set privateKeyPath if the key is in its own file).");
  const x509 = new X509Certificate(certBlock);
  const validTo = new Date(x509.validTo);
  if (validTo < now) throw new Error(`Certificate expired on ${validTo.toISOString()}. Create and upload a new one.`);
  const daysLeft = Math.floor((validTo.getTime() - now.getTime()) / 86_400_000);
  if (daysLeft < 30) log(`warning: certificate ${x509.subject} expires in ${daysLeft} days`);
  const key = createPrivateKey({ key: keyBlock, format: "pem", passphrase: app.privateKeyPassphrase });
  return {
    thumbprintSha256: x509.fingerprint256.replace(/:/g, "").toLowerCase(),
    privateKey: key.export({ format: "pem", type: "pkcs8" }).toString(),
    x5c: certBlock,
    validTo,
  };
}

/**
 * App-only (client credentials) with two separate app registrations.
 * The admin credential is read from disk only the first time an approved change is applied.
 */
export class CertificateAuth implements AuthProvider {
  readonly mode = "certificate" as const;
  private clients: Partial<Record<Role, ConfidentialClientApplication>> = {};

  constructor(private readonly cfg: Config) {}

  adminLoaded(): boolean {
    return Boolean(this.clients.admin);
  }

  private client(role: Role): ConfidentialClientApplication {
    const existing = this.clients[role];
    if (existing) return existing;
    const app = role === "admin" ? this.cfg.adminApp : this.cfg.readApp;
    if (!app) throw new SafetyError(`No ${role} app is configured.`);
    const cert = loadCertificate(app);
    const client = new ConfidentialClientApplication({
      auth: {
        clientId: app.clientId,
        authority: `https://login.microsoftonline.com/${this.cfg.tenantId}`,
        clientCertificate: { thumbprintSha256: cert.thumbprintSha256, privateKey: cert.privateKey, x5c: cert.x5c },
      },
    });
    this.clients[role] = client;
    if (role === "admin") log("admin credential loaded for an approved change");
    return client;
  }

  async getToken(role: Role): Promise<string> {
    const result = await this.client(role).acquireTokenByClientCredential({ scopes: [GRAPH_DEFAULT] });
    if (!result?.accessToken) throw new Error(`No token returned for the ${role} app.`);
    return result.accessToken;
  }
}

function fileCachePlugin(path: string): ICachePlugin {
  return {
    async beforeCacheAccess(ctx) {
      if (existsSync(path)) ctx.tokenCache.deserialize(readFileSync(path, "utf8"));
    },
    async afterCacheAccess(ctx) {
      if (ctx.cacheHasChanged) writeFileSync(path, ctx.tokenCache.serialize(), { mode: 0o600 });
    },
  };
}

function openUrl(url: string): Promise<void> {
  const cmd = process.platform === "darwin" ? "open" : process.platform === "win32" ? "explorer" : "xdg-open";
  spawn(cmd, [url], { stdio: "ignore", detached: true }).unref();
  return Promise.resolve();
}

/** Signed-in admin (device code or interactive). Token cache is one file per tenant. */
export class DelegatedAuth implements AuthProvider {
  readonly mode = "delegated" as const;
  private readonly pca: PublicClientApplication;
  private adminUsed = false;
  private pending: Partial<Record<Role, Promise<AuthenticationResult | null>>> = {};

  constructor(private readonly cfg: Config, cacheFile: string) {
    if (!cfg.delegated) throw new Error("Delegated config missing.");
    this.pca = new PublicClientApplication({
      auth: { clientId: cfg.delegated.clientId, authority: `https://login.microsoftonline.com/${cfg.tenantId}` },
      cache: { cachePlugin: fileCachePlugin(cacheFile) },
    });
  }

  adminLoaded(): boolean {
    return this.adminUsed;
  }

  async getToken(role: Role): Promise<string> {
    const scopes = DELEGATED_SCOPES[role];
    if (this.pending[role]) await this.pending[role];
    const accounts = await this.pca.getTokenCache().getAllAccounts();
    const account = accounts.find((a) => a.tenantId?.toLowerCase() === this.cfg.tenantId);
    if (account) {
      try {
        const r = await this.pca.acquireTokenSilent({ account, scopes });
        if (role === "admin") this.adminUsed = true;
        return r.accessToken;
      } catch (e) {
        if (!(e instanceof InteractionRequiredAuthError)) throw e;
      }
    }
    if (this.cfg.delegated!.flow === "interactive") {
      const r = await this.pca.acquireTokenInteractive({ scopes, openBrowser: openUrl });
      if (role === "admin") this.adminUsed = true;
      return r.accessToken;
    }
    throw new SafetyError(
      `Not signed in${role === "admin" ? " with admin scopes" : ""}. Call auth_sign_in with scope "${role}" and follow the device-code message.`,
    );
  }

  startSignIn(role: Role): Promise<string> {
    return new Promise((resolveMessage, reject) => {
      const p = this.pca
        .acquireTokenByDeviceCode({
          scopes: DELEGATED_SCOPES[role],
          deviceCodeCallback: (r) => resolveMessage(r.message),
        })
        .catch((e) => {
          reject(e);
          return null;
        })
        .finally(() => delete this.pending[role]);
      this.pending[role] = p;
    });
  }
}

export function decodeJwtPayload(token: string): Record<string, unknown> {
  const parts = token.split(".");
  if (parts.length < 2) throw new SafetyError("Token is not a JWT.");
  return JSON.parse(Buffer.from(parts[1], "base64url").toString("utf8")) as Record<string, unknown>;
}

const WRITE_ROLE = /ReadWrite|\.Write(\.|$)|\.Manage|FullControl|\.Send|\.Create/i;

/**
 * Every token is checked before use:
 *  - its tenant (tid) must be the tenant this session is pinned to;
 *  - an app-only token from the read app must carry no write permissions.
 */
export function verifyToken(token: string, tenantId: string, role: Role, mode: AuthMode): void {
  const claims = decodeJwtPayload(token);
  const tid = String(claims.tid ?? "").toLowerCase();
  if (tid !== tenantId) {
    throw new SafetyError(`Refused: the token is for tenant ${tid || "(none)"}, but this session is pinned to ${tenantId}.`);
  }
  if (mode === "certificate" && role === "read") {
    const roles = Array.isArray(claims.roles) ? (claims.roles as string[]) : [];
    const writes = roles.filter((r) => WRITE_ROLE.test(r));
    if (writes.length > 0) {
      throw new SafetyError(
        `Refused: the read-only app holds write permissions (${writes.join(", ")}). Remove them from the read app; writes belong to the admin app only.`,
      );
    }
  }
}
