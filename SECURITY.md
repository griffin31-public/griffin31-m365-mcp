# Security

## Status

This project is a **skeleton, not production-ready**. The safety core is tested against a mock Microsoft Graph, but it hasn't been independently audited. Use a test tenant first.

## Reporting a vulnerability

Please **don't open a public issue** for a security problem. Use GitHub's **Report a vulnerability** button (private vulnerability reporting) on this repository. Include the steps to reproduce and the impact. We'll acknowledge it and keep you updated until it's fixed.

## What this server protects against

| Risk | Control |
|---|---|
| The model changes something nobody approved | Write tools are off by default. Changes need a plan (change ID and diff), then `change_apply` with that ID **and** `confirm=true`. The server instructions tell the model never to set `confirm` on its own. |
| A stale or replayed approval | Plans are single-use, expire (15 minutes by default) and live only in memory. Apply re-reads the object and refuses if it changed since the plan. |
| A change can't be undone | The full object is backed up **before** every write. If the backup fails, nothing is written. Restores go through the same approval gate. |
| Working in the wrong tenant | One process, one tenant. Every call names the tenant. Every token's `tid` is checked. Each tenant has its own data folder, pinned by `tenant.json`. |
| The read identity can quietly write | Two app registrations. The read app's token is refused if it carries any write permission. The admin key isn't loaded until an approved apply. |
| A token or response leaves Microsoft Graph | Requests and `@odata.nextLink` pages may only go to `https://graph.microsoft.com`. |

## What it does NOT protect against

- **A human approving a bad change.** Read the diff and the warnings. Report-only first is the default for new CA policies, so use it.
- **Prompt injection through tenant data.** Display names, descriptions and other tenant strings come back to the model. A hostile string could try to steer it. The approval step is the guardrail, so don't approve diffs you don't understand.
- **A compromised host.** Anyone who can read your private keys, token cache or backups can act as these apps. Keep keys encrypted (passphrase), `chmod 600`, and off shared or synced folders.
- **A user who sets `confirm=true` themselves through a client that auto-approves tool calls.** Configure your MCP client to ask before running `change_apply`.

## Handling secrets and data

- Never commit certificates, keys, `.env` files, token caches, backups or audit logs. `.gitignore` covers the defaults.
- Backups and audit logs contain tenant configuration (policy JSON, object IDs, display names). Treat them as sensitive.
- Logs go to stderr and never include tokens or key material.
