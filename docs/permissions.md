# Microsoft Graph permissions

Least privilege for each tool and each auth mode. The source for every row is the **Permissions** section of the Microsoft Graph API reference page linked in the table. When you add a tool, add its row here in the same pull request.

## Summary: what to grant

### Certificate mode: read-only app (application permissions)

| Permission | Used by |
|---|---|
| `User.Read.All` | `entra_list_users` |
| `GroupMember.Read.All` | `entra_list_groups` |
| `Policy.Read.All` | `ca_list_policies`, `ca_get_policy`, all CA plan tools (plan reads the current policy) |
| `DeviceManagementConfiguration.Read.All` | `intune_list_compliance_policies`, `intune_list_device_configurations`, Intune plan tools |
| `SharePointTenantSettings.Read.All` | `sharepoint_get_tenant_settings` |
| `SecurityEvents.Read.All` | `defender_get_secure_score` |
| `SecurityIncident.Read.All` | `defender_list_incidents` |

The read app must have **no** permission containing `ReadWrite`, `.Write`, `.Manage`, `.Send` or `.Create`. If its token carries one, the server refuses to use it.

### Certificate mode: admin app (application permissions)

Only needed when `G31_ALLOW_WRITES=true`. The server loads this app's key the first time `change_apply` runs.

| Permission | Used by |
|---|---|
| `Policy.Read.All` | CA create/update/state changes (required together with the next row), and the re-read before and after a change |
| `Policy.ReadWrite.ConditionalAccess` | `ca_plan_create_policy`, `ca_plan_update_policy`, `ca_plan_set_policy_state`, and restores of those |
| `DeviceManagementConfiguration.ReadWrite.All` | `intune_plan_update_compliance_policy` and its restore |

Don't add anything else to the admin app. In particular, don't add `Directory.ReadWrite.All`, `RoleManagement.ReadWrite.Directory` or `Application.ReadWrite.All`.

Neither app needs an Entra directory role for these calls. Application permissions are enough.

### Delegated mode (one public client app, delegated permissions)

The signed-in admin's **Entra role** limits what they can do. The permission only lets the app act on their behalf.

| Scope set | Delegated permissions | Least-privileged role for the signed-in user |
|---|---|---|
| `read` (requested at sign-in) | `User.Read.All`, `GroupMember.Read.All`, `Policy.Read.All`, `DeviceManagementConfiguration.Read.All`, `SharePointTenantSettings.Read.All`, `SecurityEvents.Read.All`, `SecurityIncident.Read.All` | **Global Reader** covers every read tool. Security Reader covers the Defender and CA reads. |
| `admin` (requested only for `change_apply`, with `auth_sign_in` scope `admin`) | `Policy.Read.All`, `Policy.ReadWrite.ConditionalAccess`, `DeviceManagementConfiguration.ReadWrite.All` | **Conditional Access Administrator** for CA changes. **Intune Administrator** for Intune changes. Activate them just-in-time with PIM. |

## Per tool

| Tool | Graph call | Read app (application) | Admin app (application) | Delegated | Reference |
|---|---|---|---|---|---|
| `entra_list_users` | `GET /users` | `User.Read.All` | n/a | `User.Read.All` | [List users](https://learn.microsoft.com/graph/api/user-list) |
| `entra_list_groups` | `GET /groups` | `GroupMember.Read.All` | n/a | `GroupMember.Read.All` | [List groups](https://learn.microsoft.com/graph/api/group-list) |
| `ca_list_policies` | `GET /identity/conditionalAccess/policies` | `Policy.Read.All` | n/a | `Policy.Read.All` | [List policies](https://learn.microsoft.com/graph/api/conditionalaccessroot-list-policies) |
| `ca_get_policy` | `GET /identity/conditionalAccess/policies/{id}` | `Policy.Read.All` | n/a | `Policy.Read.All` | [Get policy](https://learn.microsoft.com/graph/api/conditionalaccesspolicy-get) |
| `intune_list_compliance_policies` | `GET /deviceManagement/deviceCompliancePolicies` | `DeviceManagementConfiguration.Read.All` | n/a | `DeviceManagementConfiguration.Read.All` | [List deviceCompliancePolicies](https://learn.microsoft.com/graph/api/intune-deviceconfig-devicecompliancepolicy-list) |
| `intune_list_device_configurations` | `GET /deviceManagement/deviceConfigurations` | `DeviceManagementConfiguration.Read.All` | n/a | `DeviceManagementConfiguration.Read.All` | [List deviceConfigurations](https://learn.microsoft.com/graph/api/intune-deviceconfig-deviceconfiguration-list) |
| `sharepoint_get_tenant_settings` | `GET /admin/sharepoint/settings` | `SharePointTenantSettings.Read.All` | n/a | `SharePointTenantSettings.Read.All` (user: Global Reader or SharePoint Administrator) | [Get settings](https://learn.microsoft.com/graph/api/sharepointsettings-get) |
| `defender_get_secure_score` | `GET /security/secureScores?$top=1` | `SecurityEvents.Read.All` | n/a | `SecurityEvents.Read.All` | [List secureScores](https://learn.microsoft.com/graph/api/security-list-securescores) |
| `defender_list_incidents` | `GET /security/incidents` | `SecurityIncident.Read.All` | n/a | `SecurityIncident.Read.All` (user: Security Reader, Global Reader, Security Operator or Security Administrator) | [List incidents](https://learn.microsoft.com/graph/api/security-list-incidents) |
| `ca_plan_create_policy` (plan) | none (validation only) | n/a | n/a | n/a | n/a |
| `ca_plan_update_policy`, `ca_plan_set_policy_state` (plan) | `GET` policy | `Policy.Read.All` | n/a | `Policy.Read.All` | [Get policy](https://learn.microsoft.com/graph/api/conditionalaccesspolicy-get) |
| `change_apply`: CA create | `POST /identity/conditionalAccess/policies` | n/a | `Policy.Read.All` + `Policy.ReadWrite.ConditionalAccess` | same (user: Conditional Access Administrator or Security Administrator) | [Create policy](https://learn.microsoft.com/graph/api/conditionalaccessroot-post-policies) |
| `change_apply`: CA update or state | `PATCH /identity/conditionalAccess/policies/{id}` | n/a | `Policy.Read.All` + `Policy.ReadWrite.ConditionalAccess` | same | [Update policy](https://learn.microsoft.com/graph/api/conditionalaccesspolicy-update) |
| `change_apply`: CA restore of a create | `DELETE /identity/conditionalAccess/policies/{id}` | n/a | `Policy.Read.All` + `Policy.ReadWrite.ConditionalAccess` | same | [Delete policy](https://learn.microsoft.com/graph/api/conditionalaccesspolicy-delete) |
| `intune_plan_update_compliance_policy` (plan) | `GET` policy | `DeviceManagementConfiguration.Read.All` | n/a | `DeviceManagementConfiguration.Read.All` | [Get deviceCompliancePolicy](https://learn.microsoft.com/graph/api/intune-deviceconfig-devicecompliancepolicy-get) |
| `change_apply`: Intune compliance update | `PATCH /deviceManagement/deviceCompliancePolicies/{id}` | n/a | `DeviceManagementConfiguration.ReadWrite.All` | same (user: Intune Administrator) | [Update deviceCompliancePolicy](https://learn.microsoft.com/graph/api/intune-deviceconfig-devicecompliancepolicy-update) |
| `backup_plan_restore` (plan) | `GET` the object | as for the object's read | n/a | as for the object's read | n/a |
| `session_info`, `backup_list`, `change_list`, `change_discard` | none | none | none | none | n/a |

## Known issue: Conditional Access and app references

Microsoft documents a [known issue](https://learn.microsoft.com/graph/known-issues#conditional-access-policy-requires-consent-to-additional-permission): creating or updating a CA policy that references specific applications can require `Application.Read.All` as well. Add it to the **admin** app (the app that makes that call) only if you hit that error.
