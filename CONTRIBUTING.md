# Contributing

Thanks for helping build this. The project is a **skeleton**: the safety core is done, and most of the useful tools are still waiting to be written (see the [roadmap](README.md#roadmap)). Small, focused pull requests are the easiest to review.

## Ground rules

1. **No real identifiers, ever.** No tenant IDs, client IDs, object IDs, certificate thumbprints, certificates, keys, secrets, real domains, customer or company names, or people's emails. This applies to code, tests, docs, issues and commit messages. Use placeholders like `<TENANT_ID>`, and in tests the all-zero GUIDs from `test/helpers.ts`.
2. **Least privilege.** Every tool documents its exact Microsoft Graph permissions in [docs/permissions.md](docs/permissions.md), per mode (read app, admin app, delegated), with the least-privileged option from the Graph API reference page. A PR that adds a tool without its permission row won't be merged.
3. **Reads stay read-only.** Read tools use `s.readGraph` only. Never add a write permission to the read app.
4. **Writes go through the change engine.** No tool calls `POST`, `PATCH` or `DELETE` directly. Write tools are `*_plan_*` tools that call `s.changes.planUpdate` / `planCreate`, and the change is applied only through `change_apply`. This is how every change gets approval, a backup, drift detection and an audit record.
5. **Tests run without a tenant.** Use the mock Graph in `test/helpers.ts`. CI never talks to a real tenant.

## Development

```bash
npm install
npm test          # vitest, mock Graph
npm run typecheck
npm run build
```

## Adding a read tool

1. In `src/tools.ts`, add a `tool("read", "<area>_<verb>_<thing>", "<one-line description>", { ...zod args }, READ, async (a) => s.readGraph...)`. The `tenantId` argument and the tenant check are added for you.
2. Prefer `$select` with a sensible default field list, and cap results with `top`.
3. Add the permission row to `docs/permissions.md` and the tool to the README tool table.
4. Add a test: put the response in `MockGraph.pages` or `MockGraph.objects` and call the tool through the in-memory MCP client (see `test/server.test.ts`).

## Adding a write tool

1. If the resource is new, add it to `RESOURCES` in `src/resources.ts`: Graph version, collection path, read-only fields, and whether PATCH needs `@odata.type`.
2. Add a `tool("write", "<area>_plan_<action>", ...)` that calls `s.changes.planUpdate(kind, id, patch, reason, warnings)` or `planCreate`. Add warnings for anything that could lock people out or have wide impact.
3. Add the **read** permission (for the plan) and the **write** permission (for apply) to `docs/permissions.md`, and list the write permission under the admin app. Update `DELEGATED_SCOPES` in `src/auth.ts`.
4. Add tests for: plan writes nothing, apply makes a backup before the write, and restore undoes it.

## Pull requests

1. Fork, branch from `main`, keep the PR to one topic.
2. `npm test` and `npm run typecheck` must pass.
3. Describe what changed and which Graph permissions it needs.
4. Run a secret scan before you push (for example `gitleaks detect --source .`).
5. A maintainer reviews it. Changes to `src/changes.ts`, `src/session.ts` or `src/auth.ts` (the safety core) get a more careful review.

By contributing, you agree that your contributions are licensed under the [MIT License](LICENSE).
