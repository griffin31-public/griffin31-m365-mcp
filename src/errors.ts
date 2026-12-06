/** Raised when a safety rule blocks an action (wrong tenant, missing approval, drift, ...). */
export class SafetyError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "SafetyError";
  }
}

export function log(...parts: unknown[]): void {
  // stdout carries the MCP protocol; all logging goes to stderr.
  process.stderr.write(`[griffin31-m365-mcp] ${parts.map(String).join(" ")}\n`);
}
