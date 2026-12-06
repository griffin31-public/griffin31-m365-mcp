# Set up the app registrations

Certificate mode uses **two** app registrations in your tenant:

| App | Purpose | Permissions |
|---|---|---|
| `Griffin31 M365 MCP (read)` | Every read and every plan | Read-only application permissions |
| `Griffin31 M365 MCP (admin)` | Only `change_apply`, after a human approves | Just the write permissions the write tools need |

Delegated mode uses **one** public client app instead (see [Delegated mode](#delegated-mode)).

Use a test tenant first. Exact permissions are in [permissions.md](permissions.md).

## 1. Make a certificate for each app

Make one key pair per app **on the machine that will run the server**. The private key never leaves that machine. You upload only the public certificate.

```bash
mkdir -p ~/.griffin31-m365-mcp/certs && chmod 700 ~/.griffin31-m365-mcp/certs
cd ~/.griffin31-m365-mcp/certs

# read app (key encrypted with a passphrase you choose)
openssl req -x509 -newkey rsa:3072 -sha256 -days 365 \
  -keyout read.key -out read.crt -subj "/CN=griffin31-m365-mcp-read"

# admin app
openssl req -x509 -newkey rsa:3072 -sha256 -days 365 \
  -keyout admin.key -out admin.crt -subj "/CN=griffin31-m365-mcp-admin"

chmod 600 *.key
```

Configure:

```bash
G31_READ_CERT_PATH=~/.griffin31-m365-mcp/certs/read.crt
G31_READ_KEY_PATH=~/.griffin31-m365-mcp/certs/read.key
G31_READ_KEY_PASSPHRASE=<from your secret store, not a file in the repo>
```

Do the same with `G31_ADMIN_*` for the admin app. Use a short validity (one year or less) and set a reminder. The server warns 30 days before a certificate expires and refuses to use an expired one.

## 2. Register the read-only app

In the [Microsoft Entra admin center](https://entra.microsoft.com):

1. **Identity › Applications › App registrations › New registration**
   - Name: `Griffin31 M365 MCP (read)`
   - Supported account types: **Accounts in this organizational directory only** (single tenant)
   - Redirect URI: none
2. On the app's **Overview**, copy the **Application (client) ID**. This is `G31_READ_CLIENT_ID`. The **Directory (tenant) ID** is `G31_TENANT_ID`.
3. **Certificates & secrets › Certificates › Upload certificate** and upload `read.crt`. Don't create a client secret.
4. **API permissions › Add a permission › Microsoft Graph › Application permissions**, then add:
   `User.Read.All`, `GroupMember.Read.All`, `Policy.Read.All`, `DeviceManagementConfiguration.Read.All`, `SharePointTenantSettings.Read.All`, `SecurityEvents.Read.All`, `SecurityIncident.Read.All`
5. Remove the default delegated `User.Read` (not needed).
6. **Grant admin consent for <your tenant>** and confirm. This needs a Privileged Role Administrator, Cloud Application Administrator or Application Administrator. Check that every row shows **Granted**.

## 3. Register the admin app

Same steps, with these differences:

- Name: `Griffin31 M365 MCP (admin)`. This client ID is `G31_ADMIN_CLIENT_ID`.
- Upload `admin.crt`.
- Application permissions: `Policy.Read.All`, `Policy.ReadWrite.ConditionalAccess`, `DeviceManagementConfiguration.ReadWrite.All`.
- Grant admin consent.

The read and admin apps **must** be different registrations. The server refuses to start if both client IDs are the same.

## 4. Roles

Neither app needs an Entra directory role for the Graph calls this server makes. Application permissions are enough. Don't assign Global Administrator to either app.

## 5. Harden the apps (recommended)

- **Owners:** give each app at least two named owners, so it isn't orphaned.
- **App instance property lock:** enable it (app registration › **Authentication** or **Overview**, depending on portal version) so the credentials can't be changed on copies of the app.
- **Monitor:** review **Sign-in logs › Service principal sign-ins** for both apps, and **Audit logs** for changes to them.
- **Workload identity Conditional Access** (needs Microsoft Entra Workload ID licences): restrict where the **admin** app can sign in from.
- **Rotate:** upload the new certificate, switch the config, test, then delete the old certificate row.
- **Lost machine:** delete that machine's certificate rows in both apps right away.

## Delegated mode

Use this when you want every change to run as a named admin, for example with roles activated just-in-time through PIM.

1. **New registration** › `Griffin31 M365 MCP (delegated)`, single tenant.
2. **Authentication**:
   - **Allow public client flows: Yes** (needed for device code).
   - For `G31_DELEGATED_FLOW=interactive`: **Add a platform › Mobile and desktop applications**, with a custom redirect URI of `http://localhost`.
3. **API permissions › Microsoft Graph › Delegated permissions:** add the `read` and `admin` sets from [permissions.md](permissions.md), then **Grant admin consent**. If you don't grant tenant-wide consent, each admin consents for themselves at first sign-in. Never tick *Consent on behalf of your organization* unless you mean it.
4. Configure `G31_AUTH_MODE=delegated`, `G31_DELEGATED_CLIENT_ID=<DELEGATED_APP_CLIENT_ID>` and `G31_TENANT_ID=<TENANT_ID>`.
5. In your MCP client, call `auth_sign_in` (scope `read`). Open the URL it returns, enter the code and sign in. Before applying an approved change, call `auth_sign_in` with scope `admin`.

The signed-in account needs the right Entra role: Global Reader for reads, Conditional Access Administrator or Intune Administrator for changes. The token cache is stored per tenant in `<data dir>/tenants/<tenant id>/token-cache.json` (mode 0600).
