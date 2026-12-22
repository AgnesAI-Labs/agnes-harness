// generated from schema by tools/gen.ts — do not edit
import { Type, type Static, type TImport, type TModule, type TProperties } from '@sinclair/typebox'
import { FormatRegistry } from '@sinclair/typebox'

if (!FormatRegistry.Has('date-time')) FormatRegistry.Set('date-time', (value) => { const parts = value.split(/t/i); if (parts.length !== 2) return false; const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(parts[0] ?? ''); const time = /^(\d{2}):(\d{2}):(\d{2}(?:\.\d+)?)(z|([+-])(\d{2}):(\d{2}))$/i.exec(parts[1] ?? ''); if (!date || !time) return false; const year = Number(date[1]), month = Number(date[2]), day = Number(date[3]); const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0); const days = [0, 31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31]; if (month < 1 || month > 12 || day < 1 || day > (days[month] ?? 0)) return false; const hour = Number(time[1]), minute = Number(time[2]), second = Number(time[3]); const offsetHour = Number(time[6] || 0), offsetMinute = Number(time[7] || 0); if (hour > 23 || minute > 59 || offsetHour > 23 || offsetMinute > 59) return false; if (second < 60) return true; const sign = time[5] === '-' ? -1 : 1; const utcMinute = minute - offsetMinute * sign; const utcHour = hour - offsetHour * sign - (utcMinute < 0 ? 1 : 0); return (utcHour === 23 || utcHour === -1) && (utcMinute === 59 || utcMinute === -1) && second < 61; })

export const JsonValue = Type.Recursive((This) => Type.Union([Type.Null(), Type.Boolean(), Type.Number(), Type.String(), Type.Array(This), Type.Record(Type.String(), This)]))
export type JsonValue = Static<typeof JsonValue>

export const ResourceControlSchema = Type.Module({
  "ResourcePermission": Type.Union([Type.Literal('resources.read'), Type.Literal('resources.skills.write'), Type.Literal('resources.reconcile'), Type.Literal('skills.refresh'), Type.Literal('skills.trust'), Type.Literal('mcp.read'), Type.Literal('mcp.tools.read'), Type.Literal('mcp.manage'), Type.Literal('mcp.trust'), Type.Literal('mcp.test'), Type.Literal('mcp.activate'), Type.Literal('mcp.reconnect'), Type.Literal('secrets.use')]),
  "ProfileId": Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-z][a-z0-9._-]{0,127}$" }),
  "ResourceId": Type.String({ minLength: 1, maxLength: 384, pattern: "^(?:skill|mcp)/[a-z0-9][a-z0-9._/-]{0,255}$" }),
  "ServerId": Type.String({ minLength: 1, maxLength: 128, pattern: "^[a-z][a-z0-9._-]{0,127}$" }),
  "Revision": Type.String({ pattern: "^[a-f0-9]{64}$" }),
  "WorkspaceId": Type.String({ pattern: "^[a-f0-9]{64}$" }),
  "CommandId": Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" }),
  "ClientId": Type.String({ minLength: 1, maxLength: 128, pattern: "^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$" }),
  "SourceScope": Type.Union([Type.Literal('workspace'), Type.Literal('user'), Type.Literal('package'), Type.Literal('runtime')]),
  "SkillRootKey": Type.Union([Type.Literal('workspace-agnes'), Type.Literal('user-agnes'), Type.Literal('user-agents'), Type.Literal('user-claude'), Type.Literal('user-codex'), Type.Literal('package'), Type.Literal('runtime')]),
  "SkillRootDiagnostic": Type.Object({ "code": Type.Union([Type.Literal('root-unreadable'), Type.Literal('root-unresolvable'), Type.Literal('entry-limit'), Type.Literal('root-bytes-limit'), Type.Literal('workspace-key-missing'), Type.Literal('entry-outside-root'), Type.Literal('skill-file-unreadable'), Type.Literal('skill-body-too-large'), Type.Literal('invalid-frontmatter'), Type.Literal('entries-skipped')]) }, { additionalProperties: false }),
  "SkillRootStatus": Type.Object({ "rootKey": Type.Ref('SkillRootKey'), "scope": Type.Ref('SourceScope'), "state": Type.Union([Type.Literal('ready'), Type.Literal('empty'), Type.Literal('stale'), Type.Literal('unavailable')]), "workspaceId": Type.Optional(Type.Ref('WorkspaceId')), "diagnostic": Type.Optional(Type.Ref('SkillRootDiagnostic')) }, { additionalProperties: false }),
  "SkillScanIssue": Type.Object({ "code": Type.Union([Type.Literal('root-unreadable'), Type.Literal('root-unresolvable'), Type.Literal('entry-limit'), Type.Literal('root-bytes-limit'), Type.Literal('entry-outside-root'), Type.Literal('skill-file-unreadable'), Type.Literal('skill-body-too-large'), Type.Literal('invalid-frontmatter'), Type.Literal('directory-missing'), Type.Literal('not-directory'), Type.Literal('permission-denied')]), "stage": Type.Union([Type.Literal('list'), Type.Literal('stat'), Type.Literal('realpath'), Type.Literal('read'), Type.Literal('parse'), Type.Literal('budget')]), "osCode": Type.Optional(Type.Union([Type.Literal('ENOENT'), Type.Literal('ENOTDIR'), Type.Literal('EACCES'), Type.Literal('EPERM'), Type.Literal('ELOOP'), Type.Literal('OTHER')])) }, { additionalProperties: false }),
  "SkillDirectoryScan": Type.Object({ "directoryId": Type.Ref('Revision'), "rootKey": Type.Literal('user-agnes'), "state": Type.Union([Type.Literal('ready'), Type.Literal('empty'), Type.Literal('partial'), Type.Literal('unavailable')]), "complete": Type.Boolean(), "foundCount": Type.Integer({ minimum: 0 }), "skippedCount": Type.Integer({ minimum: 0 }), "unreadable": Type.Boolean(), "truncated": Type.Boolean(), "issues": Type.Array(Type.Ref('SkillScanIssue'), { maxItems: 128 }) }, { additionalProperties: false }),
  "SkillScanObservation": Type.Object({ "configurationRevision": Type.Ref('Revision'), "complete": Type.Boolean(), "foundCount": Type.Integer({ minimum: 0 }), "skippedCount": Type.Integer({ minimum: 0 }), "unreadableDirectoryCount": Type.Integer({ minimum: 0, maximum: 16 }), "truncated": Type.Boolean(), "directories": Type.Array(Type.Ref('SkillDirectoryScan'), { maxItems: 16 }) }, { additionalProperties: false }),
  "SkillScanReport": Type.Object({ "operationId": Type.String({ minLength: 1, maxLength: 128 }), "generation": Type.Integer({ minimum: 1 }), "observedAt": Type.String({ format: "date-time" }), "configurationRevision": Type.Ref('Revision'), "complete": Type.Boolean(), "foundCount": Type.Integer({ minimum: 0 }), "skippedCount": Type.Integer({ minimum: 0 }), "unreadableDirectoryCount": Type.Integer({ minimum: 0, maximum: 16 }), "truncated": Type.Boolean(), "directories": Type.Array(Type.Ref('SkillDirectoryScan'), { maxItems: 16 }) }, { additionalProperties: false }),
  "SkillSourceIdentity": Type.Object({ "scope": Type.Ref('SourceScope'), "rootKey": Type.Ref('SkillRootKey'), "sourceId": Type.String({ pattern: "^[a-f0-9]{64}$" }) }, { additionalProperties: false }),
  "SkillResolution": Type.Object({ "winner": Type.Boolean(), "shadowed": Type.Array(Type.Object({ "resourceId": Type.Ref('ResourceId'), "sourceIdentity": Type.Ref('SkillSourceIdentity'), "revision": Type.Ref('Revision'), "reason": Type.Literal('lower-priority') }, { additionalProperties: false }), { maxItems: 32 }) }, { additionalProperties: false }),
  "TrustState": Type.Union([Type.Literal('untrusted'), Type.Literal('trusted'), Type.Literal('rejected')]),
  "DesiredState": Type.Union([Type.Literal('enabled'), Type.Literal('disabled')]),
  "ActualState": Type.Union([Type.Literal('unavailable'), Type.Literal('disabled'), Type.Literal('preparing'), Type.Literal('ready'), Type.Literal('degraded')]),
  "SafeError": Type.Object({ "code": Type.String({ minLength: 1, maxLength: 64, pattern: "^[A-Z][A-Z0-9_]{0,63}$" }), "message": Type.String({ minLength: 1, maxLength: 256 }) }, { additionalProperties: false }),
  "SkillDescriptor": Type.Object({ "kind": Type.Literal('skill'), "reviewRequired": Type.Optional(Type.Boolean()), "resourceId": Type.Ref('ResourceId'), "name": Type.String({ minLength: 1, maxLength: 128 }), "description": Type.Optional(Type.String({ maxLength: 2048 })), "revision": Type.Ref('Revision'), "sourceIdentity": Type.Ref('SkillSourceIdentity'), "priority": Type.Integer({ minimum: 50, maximum: 500 }), "resolution": Type.Ref('SkillResolution'), "trust": Type.Ref('TrustState'), "desired": Type.Ref('DesiredState'), "actual": Type.Ref('ActualState'), "stale": Type.Boolean(), "lastSafeError": Type.Optional(Type.Ref('SafeError')), "workspaceId": Type.Optional(Type.Ref('WorkspaceId')) }, { additionalProperties: false }),
  "McpEnvName": Type.String({ pattern: "^(?!(?:PATH|HOME|SHELL|NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES)$)[A-Z][A-Z0-9_]{0,63}$" }),
  "McpStdioTransport": Type.Object({ "kind": Type.Literal('stdio'), "executable": Type.String({ minLength: 1, maxLength: 512, pattern: "^(?!(?:.*[/\\\\])?(?:[sS][hH]|[bB][aA][sS][hH]|[zZ][sS][hH]|[fF][iI][sS][hH]|[cC][mM][dD]|[pP][oO][wW][eE][rR][sS][hH][eE][lL][lL]|[pP][wW][sS][hH])(?:\\.[eE][xX][eE])?$)(?:[^\\x00-\\x1f\\x7f\\s]+|(?:/|[a-zA-Z]:[/\\\\]|\\\\\\\\)[^\\x00-\\x1f\\x7f]+)$" }), "args": Type.Array(Type.String({ maxLength: 512, pattern: "^(?!-c$|/c$)[^\\x00\\r\\n]+$" }), { maxItems: 32 }) }, { additionalProperties: false }),
  "McpHttpTransport": Type.Object({ "kind": Type.Literal('http'), "url": Type.String({ minLength: 8, maxLength: 2048, pattern: "^https?://(?![^/]*@)(?![^#?]*\\?(?:[^#]*&)?(?:token|key|secret|credential|password)=)[^\\s#?]+(?:/[^\\s#?]*)?(?:\\?[^\\s#]*)?$" }) }, { additionalProperties: false }),
  "McpSseTransport": Type.Object({ "kind": Type.Literal('sse'), "url": Type.String({ minLength: 8, maxLength: 2048, pattern: "^https?://(?![^/]*@)(?![^#?]*\\?(?:[^#]*&)?(?:token|key|secret|credential|password)=)[^\\s#?]+(?:/[^\\s#?]*)?(?:\\?[^\\s#]*)?$" }) }, { additionalProperties: false }),
  "McpSecretBinding": Type.Union([Type.Object({ "kind": Type.Literal('none') }, { additionalProperties: false }), Type.Object({ "kind": Type.Literal('stdio-env'), "env": Type.Record(Type.String({ pattern: '^(?!(?:PATH|HOME|SHELL|NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES)$)[A-Z][A-Z0-9_]{0,63}$' }), Type.Ref('SecretRef'), { additionalProperties: false, minProperties: 1, maxProperties: 16 }) }, { additionalProperties: false }), Type.Object({ "kind": Type.Literal('http-bearer'), "credentialRef": Type.Ref('SecretRef') }, { additionalProperties: false }), Type.Object({ "kind": Type.Literal('http-header'), "headerName": Type.Union([Type.Literal('x-api-key'), Type.Literal('x-api-token')]), "credentialRef": Type.Ref('SecretRef') }, { additionalProperties: false })]),
  "McpStdioSecretBinding": Type.Union([Type.Object({ "kind": Type.Literal('none') }, { additionalProperties: false }), Type.Object({ "kind": Type.Literal('stdio-env'), "env": Type.Record(Type.String({ pattern: '^(?!(?:PATH|HOME|SHELL|NODE_OPTIONS|LD_PRELOAD|DYLD_INSERT_LIBRARIES)$)[A-Z][A-Z0-9_]{0,63}$' }), Type.Ref('SecretRef'), { additionalProperties: false, minProperties: 1, maxProperties: 16 }) }, { additionalProperties: false })]),
  "McpOAuthSecretBinding": Type.Object({ "kind": Type.Literal('oauth'), "staticClientId": Type.Optional(Type.String({ minLength: 1, maxLength: 512 })), "clientSecretRef": Type.Optional(Type.Ref('SecretRef')), "callbackPort": Type.Optional(Type.Integer({ minimum: 1024, maximum: 65535 })) }, { additionalProperties: false }),
  "McpHttpSecretBinding": Type.Union([Type.Object({ "kind": Type.Literal('none') }, { additionalProperties: false }), Type.Object({ "kind": Type.Literal('http-bearer'), "credentialRef": Type.Ref('SecretRef') }, { additionalProperties: false }), Type.Object({ "kind": Type.Literal('http-header'), "headerName": Type.Union([Type.Literal('x-api-key'), Type.Literal('x-api-token')]), "credentialRef": Type.Ref('SecretRef') }, { additionalProperties: false }), Type.Ref('McpOAuthSecretBinding')]),
  "McpToolPolicy": Type.Object({ "allow": Type.Optional(Type.Array(Type.String({ minLength: 1, maxLength: 256, pattern: "^[A-Za-z][A-Za-z0-9_.-]{0,255}$" }), { maxItems: 128, uniqueItems: true })) }, { additionalProperties: false }),
  "McpToolDisclosure": Type.Union([Type.Literal('auto'), Type.Literal('always'), Type.Literal('on-demand')]),
  "McpToolReviewDigest": Type.String({ pattern: "^[a-f0-9]{64}$" }),
  "McpToolReviewRecord": Type.Object({ "digest": Type.Ref('McpToolReviewDigest'), "decision": Type.Union([Type.Literal('approved'), Type.Literal('rejected')]), "reason": Type.String({ minLength: 1, maxLength: 512, pattern: "\\S" }), "readOnly": Type.Optional(Type.Boolean()) }, { additionalProperties: false }),
  "McpToolReviews": Type.Array(Type.Ref('McpToolReviewRecord'), { maxItems: 1000 }),
  "McpToolReview": Type.Object({ "digest": Type.Ref('McpToolReviewDigest'), "state": Type.Union([Type.Literal('pending'), Type.Literal('approved'), Type.Literal('rejected')]), "publicName": Type.Optional(Type.String({ minLength: 1, maxLength: 128 })), "reason": Type.Optional(Type.String({ minLength: 1, maxLength: 512 })), "annotations": Type.Optional(Type.Object({ "readOnlyHint": Type.Optional(Type.Boolean()), "destructiveHint": Type.Optional(Type.Boolean()), "idempotentHint": Type.Optional(Type.Boolean()) }, { additionalProperties: false })) }, { additionalProperties: false }),
  "McpServerDefinitionInput": Type.Union([Type.Object({ "serverId": Type.Ref('ServerId'), "displayName": Type.String({ minLength: 1, maxLength: 128 }), "transport": Type.Ref('McpStdioTransport'), "secretBinding": Type.Ref('McpStdioSecretBinding'), "toolPolicy": Type.Optional(Type.Ref('McpToolPolicy')), "toolDisclosure": Type.Optional(Type.Ref('McpToolDisclosure')), "toolReviews": Type.Optional(Type.Ref('McpToolReviews')), "sandboxProfile": Type.Optional(Type.Union([Type.Literal('strict'), Type.Literal('workspace-write'), Type.Literal('network'), Type.Literal('off-with-warning')])), "workspacePath": Type.Optional(Type.String({ minLength: 1, maxLength: 4096, pattern: "^(?:/|[A-Za-z]:\\\\)[^\\x00-\\x1f\\x7f]*$" })) }, { additionalProperties: false }), Type.Object({ "serverId": Type.Ref('ServerId'), "displayName": Type.String({ minLength: 1, maxLength: 128 }), "transport": Type.Ref('McpHttpTransport'), "secretBinding": Type.Ref('McpHttpSecretBinding'), "toolPolicy": Type.Optional(Type.Ref('McpToolPolicy')), "toolDisclosure": Type.Optional(Type.Ref('McpToolDisclosure')), "toolReviews": Type.Optional(Type.Ref('McpToolReviews')) }, { additionalProperties: false }), Type.Object({ "serverId": Type.Ref('ServerId'), "displayName": Type.String({ minLength: 1, maxLength: 128 }), "transport": Type.Ref('McpSseTransport'), "secretBinding": Type.Ref('McpHttpSecretBinding'), "toolPolicy": Type.Optional(Type.Ref('McpToolPolicy')), "toolDisclosure": Type.Optional(Type.Ref('McpToolDisclosure')), "toolReviews": Type.Optional(Type.Ref('McpToolReviews')) }, { additionalProperties: false })]),
  "McpServerDescriptor": Type.Object({ "kind": Type.Literal('mcp'), "resourceId": Type.Ref('ResourceId'), "serverId": Type.Ref('ServerId'), "displayName": Type.String({ minLength: 1, maxLength: 128 }), "revision": Type.Ref('Revision'), "definition": Type.Ref('McpServerDefinitionInput'), "transportKind": Type.Union([Type.Literal('stdio'), Type.Literal('http'), Type.Literal('sse')]), "secretBindingKind": Type.Union([Type.Literal('none'), Type.Literal('stdio-env'), Type.Literal('http-bearer'), Type.Literal('http-header'), Type.Literal('oauth')]), "trust": Type.Ref('TrustState'), "desired": Type.Ref('DesiredState'), "actual": Type.Ref('ActualState'), "source": Type.Union([Type.Literal('managed'), Type.Literal('legacy-preset')]), "lastSafeError": Type.Optional(Type.Ref('SafeError')), "authorizationStatus": Type.Optional(Type.Union([Type.Union([Type.Literal('pending'), Type.Literal('authorized'), Type.Literal('needs-reconnect'), Type.Literal('error')]), Type.Null()])), "sandboxProfile": Type.Optional(Type.Union([Type.Literal('strict'), Type.Literal('workspace-write'), Type.Literal('network'), Type.Literal('off-with-warning')])) }, { additionalProperties: false }),
  "McpStatus": Type.Object({ "serverId": Type.Ref('ServerId'), "connectionState": Type.Union([Type.Literal('disabled'), Type.Literal('connecting'), Type.Literal('ready'), Type.Literal('degraded'), Type.Literal('unavailable')]), "observedRevision": Type.Union([Type.Ref('Revision'), Type.Null()]), "catalogRevision": Type.Union([Type.Ref('Revision'), Type.Null()]), "toolCount": Type.Integer({ minimum: 0, maximum: 10000 }), "observedAt": Type.String({ format: "date-time" }), "lastSafeError": Type.Optional(Type.Ref('SafeError')), "skippedToolCount": Type.Optional(Type.Integer({ minimum: 0, maximum: 10000 })), "skippedTools": Type.Optional(Type.Array(Type.Object({ "code": Type.Union([Type.Literal('superseded'), Type.Literal('malformed'), Type.Literal('invalid-name'), Type.Literal('invalid-schema'), Type.Literal('schema-too-large'), Type.Literal('description-too-long')]), "name": Type.Optional(Type.String({ minLength: 1, maxLength: 256 })), "declarationIndex": Type.Optional(Type.Integer({ minimum: 0 })), "winnerIndex": Type.Optional(Type.Integer({ minimum: 0 })), "schemaJson": Type.Optional(Type.String({ maxLength: 4096 })) }, { additionalProperties: false }), { maxItems: 32 })), "sandboxProfile": Type.Optional(Type.Union([Type.Literal('strict'), Type.Literal('workspace-write'), Type.Literal('network'), Type.Literal('off-with-warning')])) }, { additionalProperties: false }),
  "McpInputSchema": Type.Object({ "type": Type.Literal('object'), "properties": Type.Optional(Type.Record(Type.String(), JsonValue)), "required": Type.Optional(Type.Array(Type.String())), "description": Type.Optional(Type.String({ maxLength: 2048 })) }, { additionalProperties: JsonValue }),
  "McpTool": Type.Object({ "name": Type.String({ minLength: 1, maxLength: 256 }), "description": Type.String({ maxLength: 4096 }), "inputSchema": Type.Ref('McpInputSchema'), "review": Type.Optional(Type.Ref('McpToolReview')) }, { additionalProperties: false }),
  "McpToolCatalogPage": Type.Object({ "serverId": Type.Ref('ServerId'), "catalogRevision": Type.Ref('Revision'), "items": Type.Array(Type.Ref('McpTool'), { maxItems: 100 }), "nextCursor": Type.Optional(Type.String({ maxLength: 256 })) }, { additionalProperties: false }),
  "ResourceOperationReceipt": Type.Object({ "operationId": Type.String({ minLength: 1, maxLength: 128 }), "state": Type.Union([Type.Literal('received'), Type.Literal('running'), Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('cancelled')]) }, { additionalProperties: false }),
  "ResourceOperation": Type.Object({ "operationId": Type.String({ minLength: 1, maxLength: 128 }), "kind": Type.String({ minLength: 1, maxLength: 64 }), "state": Type.Union([Type.Literal('received'), Type.Literal('running'), Type.Literal('succeeded'), Type.Literal('failed'), Type.Literal('cancelled')]), "profile": Type.Ref('ProfileId'), "target": Type.Ref('ResourceId'), "revision": Type.Ref('Revision'), "createdAt": Type.String({ format: "date-time" }), "updatedAt": Type.String({ format: "date-time" }), "progress": Type.Optional(Type.Integer({ minimum: 0, maximum: 100 })), "result": Type.Optional(Type.Object({ "toolCount": Type.Optional(Type.Integer({ minimum: 0 })), "catalogRevision": Type.Optional(Type.Ref('Revision')) }, { additionalProperties: false })), "lastSafeError": Type.Optional(Type.Ref('SafeError')) }, { additionalProperties: false }),
  "ResourceDescriptor": Type.Union([Type.Ref('SkillDescriptor'), Type.Ref('McpServerDescriptor')]),
  "ResourceListParams": Type.Object({ "profile": Type.Ref('ProfileId'), "kind": Type.Optional(Type.Union([Type.Literal('skill'), Type.Literal('mcp')])), "cursor": Type.Optional(Type.String({ maxLength: 256 })), "workspaceId": Type.Optional(Type.Ref('WorkspaceId')) }, { additionalProperties: false }),
  "ResourceListResult": Type.Object({ "items": Type.Array(Type.Ref('ResourceDescriptor'), { maxItems: 100 }), "nextCursor": Type.Optional(Type.String({ maxLength: 256 })), "skillScanReport": Type.Optional(Type.Ref('SkillScanReport')), "skillRoots": Type.Optional(Type.Array(Type.Ref('SkillRootStatus'), { maxItems: 64 })) }, { additionalProperties: false }),
  "ResourceGetParams": Type.Object({ "profile": Type.Ref('ProfileId'), "resourceId": Type.Ref('ResourceId') }, { additionalProperties: false }),
  "ResourceDesiredSetParams": Type.Object({ "profile": Type.Ref('ProfileId'), "resourceId": Type.String({ pattern: "^skill/" }), "state": Type.Ref('DesiredState'), "expectedRevision": Type.Optional(Type.Ref('Revision')), "config": Type.Optional(Type.Object({ "kind": Type.Literal('none') }, { additionalProperties: false })), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "ResourceOperationGetParams": Type.Object({ "profile": Type.Ref('ProfileId'), "operationId": Type.String({ minLength: 1, maxLength: 128 }) }, { additionalProperties: false }),
  "ResourceOperationCancelParams": Type.Object({ "profile": Type.Ref('ProfileId'), "operationId": Type.String({ minLength: 1, maxLength: 128 }), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "SkillRefreshParams": Type.Object({ "profile": Type.Ref('ProfileId'), "rootKey": Type.Optional(Type.Ref('SkillRootKey')), "workspaceId": Type.Optional(Type.Ref('WorkspaceId')), "reinstall": Type.Optional(Type.Object({ "resourceId": Type.String({ pattern: "^skill/" }), "expectedRevision": Type.Ref('Revision') }, { additionalProperties: false })), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "SkillTrustSetParams": Type.Object({ "profile": Type.Ref('ProfileId'), "resourceId": Type.String({ pattern: "^skill/" }), "expectedRevision": Type.Ref('Revision'), "trust": Type.Union([Type.Literal('trusted'), Type.Literal('rejected')]), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "SkillRemoveParams": Type.Object({ "profile": Type.Ref('ProfileId'), "resourceId": Type.String({ pattern: "^skill/" }), "expectedRevision": Type.Ref('Revision'), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "SkillPrioritySetParams": Type.Object({ "profile": Type.Ref('ProfileId'), "resourceId": Type.String({ pattern: "^skill/" }), "expectedRevision": Type.Ref('Revision'), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId'), "priority": Type.Union([Type.Integer({ minimum: 50, maximum: 500 }), Type.Null()]), "expectedPriority": Type.Integer({ minimum: 50, maximum: 500 }) }, { additionalProperties: false }),
  "McpServerListParams": Type.Object({ "profile": Type.Ref('ProfileId'), "cursor": Type.Optional(Type.String({ maxLength: 256 })) }, { additionalProperties: false }),
  "McpServerListResult": Type.Object({ "items": Type.Array(Type.Ref('McpServerDescriptor'), { maxItems: 100 }), "nextCursor": Type.Optional(Type.String({ maxLength: 256 })) }, { additionalProperties: false }),
  "McpServerGetParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId') }, { additionalProperties: false }),
  "McpServerCreateParams": Type.Object({ "profile": Type.Ref('ProfileId'), "definition": Type.Ref('McpServerDefinitionInput'), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "McpServerUpdateParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId'), "expectedRevision": Type.Ref('Revision'), "definition": Type.Ref('McpServerDefinitionInput'), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "McpServerRemoveParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId'), "expectedRevision": Type.Ref('Revision'), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "McpTrustSetParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId'), "expectedRevision": Type.Ref('Revision'), "trust": Type.Union([Type.Literal('trusted'), Type.Literal('rejected')]), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "McpServerTestParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId'), "expectedRevision": Type.Ref('Revision'), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "McpServerEnableParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId'), "expectedRevision": Type.Ref('Revision'), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "McpServerDisableParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId'), "expectedRevision": Type.Ref('Revision'), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "McpServerReconnectParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId'), "expectedRevision": Type.Ref('Revision'), "clientId": Type.Ref('ClientId'), "commandId": Type.Ref('CommandId') }, { additionalProperties: false }),
  "McpToolsListParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId'), "cursor": Type.Optional(Type.String({ maxLength: 256 })) }, { additionalProperties: false }),
  "McpOAuthStatusSetParams": Type.Object({ "profile": Type.Ref('ProfileId'), "serverId": Type.Ref('ServerId'), "status": Type.Union([Type.Literal('authorized'), Type.Literal('needs-reconnect'), Type.Literal('error')]) }, { additionalProperties: false }),
  "McpOAuthStatusResult": Type.Object({ "authorizationStatus": Type.Union([Type.Union([Type.Literal('pending'), Type.Literal('authorized'), Type.Literal('needs-reconnect'), Type.Literal('error')]), Type.Null()]), "lastSafeError": Type.Optional(Type.Ref('SafeError')) }, { additionalProperties: false }),
  "SecretRef": Type.String({ pattern: "^secret://[a-z0-9-]+/[a-z0-9._-]+$" }),
})

export type ResourceControlSchemaDefinitions = typeof ResourceControlSchema extends TModule<TProperties, infer Definitions> ? Definitions : never

export const ResourcePermission: TImport<ResourceControlSchemaDefinitions, 'ResourcePermission'> = ResourceControlSchema.Import('ResourcePermission')
export type ResourcePermission = Static<typeof ResourcePermission>
export const ProfileId: TImport<ResourceControlSchemaDefinitions, 'ProfileId'> = ResourceControlSchema.Import('ProfileId')
export type ProfileId = Static<typeof ProfileId>
export const ResourceId: TImport<ResourceControlSchemaDefinitions, 'ResourceId'> = ResourceControlSchema.Import('ResourceId')
export type ResourceId = Static<typeof ResourceId>
export const ServerId: TImport<ResourceControlSchemaDefinitions, 'ServerId'> = ResourceControlSchema.Import('ServerId')
export type ServerId = Static<typeof ServerId>
export const Revision: TImport<ResourceControlSchemaDefinitions, 'Revision'> = ResourceControlSchema.Import('Revision')
export type Revision = Static<typeof Revision>
export const WorkspaceId: TImport<ResourceControlSchemaDefinitions, 'WorkspaceId'> = ResourceControlSchema.Import('WorkspaceId')
export type WorkspaceId = Static<typeof WorkspaceId>
export const CommandId: TImport<ResourceControlSchemaDefinitions, 'CommandId'> = ResourceControlSchema.Import('CommandId')
export type CommandId = Static<typeof CommandId>
export const ClientId: TImport<ResourceControlSchemaDefinitions, 'ClientId'> = ResourceControlSchema.Import('ClientId')
export type ClientId = Static<typeof ClientId>
export const SourceScope: TImport<ResourceControlSchemaDefinitions, 'SourceScope'> = ResourceControlSchema.Import('SourceScope')
export type SourceScope = Static<typeof SourceScope>
export const SkillRootKey: TImport<ResourceControlSchemaDefinitions, 'SkillRootKey'> = ResourceControlSchema.Import('SkillRootKey')
export type SkillRootKey = Static<typeof SkillRootKey>
export const SkillRootDiagnostic: TImport<ResourceControlSchemaDefinitions, 'SkillRootDiagnostic'> = ResourceControlSchema.Import('SkillRootDiagnostic')
export type SkillRootDiagnostic = Static<typeof SkillRootDiagnostic>
export const SkillRootStatus: TImport<ResourceControlSchemaDefinitions, 'SkillRootStatus'> = ResourceControlSchema.Import('SkillRootStatus')
export type SkillRootStatus = Static<typeof SkillRootStatus>
export const SkillScanIssue: TImport<ResourceControlSchemaDefinitions, 'SkillScanIssue'> = ResourceControlSchema.Import('SkillScanIssue')
export type SkillScanIssue = Static<typeof SkillScanIssue>
export const SkillDirectoryScan: TImport<ResourceControlSchemaDefinitions, 'SkillDirectoryScan'> = ResourceControlSchema.Import('SkillDirectoryScan')
export type SkillDirectoryScan = Static<typeof SkillDirectoryScan>
export const SkillScanObservation: TImport<ResourceControlSchemaDefinitions, 'SkillScanObservation'> = ResourceControlSchema.Import('SkillScanObservation')
export type SkillScanObservation = Static<typeof SkillScanObservation>
export const SkillScanReport: TImport<ResourceControlSchemaDefinitions, 'SkillScanReport'> = ResourceControlSchema.Import('SkillScanReport')
export type SkillScanReport = Static<typeof SkillScanReport>
export const SkillSourceIdentity: TImport<ResourceControlSchemaDefinitions, 'SkillSourceIdentity'> = ResourceControlSchema.Import('SkillSourceIdentity')
export type SkillSourceIdentity = Static<typeof SkillSourceIdentity>
export const SkillResolution: TImport<ResourceControlSchemaDefinitions, 'SkillResolution'> = ResourceControlSchema.Import('SkillResolution')
export type SkillResolution = Static<typeof SkillResolution>
export const TrustState: TImport<ResourceControlSchemaDefinitions, 'TrustState'> = ResourceControlSchema.Import('TrustState')
export type TrustState = Static<typeof TrustState>
export const DesiredState: TImport<ResourceControlSchemaDefinitions, 'DesiredState'> = ResourceControlSchema.Import('DesiredState')
export type DesiredState = Static<typeof DesiredState>
export const ActualState: TImport<ResourceControlSchemaDefinitions, 'ActualState'> = ResourceControlSchema.Import('ActualState')
export type ActualState = Static<typeof ActualState>
export const SafeError: TImport<ResourceControlSchemaDefinitions, 'SafeError'> = ResourceControlSchema.Import('SafeError')
export type SafeError = Static<typeof SafeError>
export const SkillDescriptor: TImport<ResourceControlSchemaDefinitions, 'SkillDescriptor'> = ResourceControlSchema.Import('SkillDescriptor')
export type SkillDescriptor = Static<typeof SkillDescriptor>
export const McpEnvName: TImport<ResourceControlSchemaDefinitions, 'McpEnvName'> = ResourceControlSchema.Import('McpEnvName')
export type McpEnvName = Static<typeof McpEnvName>
export const McpStdioTransport: TImport<ResourceControlSchemaDefinitions, 'McpStdioTransport'> = ResourceControlSchema.Import('McpStdioTransport')
export type McpStdioTransport = Static<typeof McpStdioTransport>
export const McpHttpTransport: TImport<ResourceControlSchemaDefinitions, 'McpHttpTransport'> = ResourceControlSchema.Import('McpHttpTransport')
export type McpHttpTransport = Static<typeof McpHttpTransport>
export const McpSseTransport: TImport<ResourceControlSchemaDefinitions, 'McpSseTransport'> = ResourceControlSchema.Import('McpSseTransport')
export type McpSseTransport = Static<typeof McpSseTransport>
export const McpSecretBinding: TImport<ResourceControlSchemaDefinitions, 'McpSecretBinding'> = ResourceControlSchema.Import('McpSecretBinding')
export type McpSecretBinding = Static<typeof McpSecretBinding>
export const McpStdioSecretBinding: TImport<ResourceControlSchemaDefinitions, 'McpStdioSecretBinding'> = ResourceControlSchema.Import('McpStdioSecretBinding')
export type McpStdioSecretBinding = Static<typeof McpStdioSecretBinding>
export const McpOAuthSecretBinding: TImport<ResourceControlSchemaDefinitions, 'McpOAuthSecretBinding'> = ResourceControlSchema.Import('McpOAuthSecretBinding')
export type McpOAuthSecretBinding = Static<typeof McpOAuthSecretBinding>
export const McpHttpSecretBinding: TImport<ResourceControlSchemaDefinitions, 'McpHttpSecretBinding'> = ResourceControlSchema.Import('McpHttpSecretBinding')
export type McpHttpSecretBinding = Static<typeof McpHttpSecretBinding>
export const McpToolPolicy: TImport<ResourceControlSchemaDefinitions, 'McpToolPolicy'> = ResourceControlSchema.Import('McpToolPolicy')
export type McpToolPolicy = Static<typeof McpToolPolicy>
export const McpToolDisclosure: TImport<ResourceControlSchemaDefinitions, 'McpToolDisclosure'> = ResourceControlSchema.Import('McpToolDisclosure')
export type McpToolDisclosure = Static<typeof McpToolDisclosure>
export const McpToolReviewDigest: TImport<ResourceControlSchemaDefinitions, 'McpToolReviewDigest'> = ResourceControlSchema.Import('McpToolReviewDigest')
export type McpToolReviewDigest = Static<typeof McpToolReviewDigest>
export const McpToolReviewRecord: TImport<ResourceControlSchemaDefinitions, 'McpToolReviewRecord'> = ResourceControlSchema.Import('McpToolReviewRecord')
export type McpToolReviewRecord = Static<typeof McpToolReviewRecord>
export const McpToolReviews: TImport<ResourceControlSchemaDefinitions, 'McpToolReviews'> = ResourceControlSchema.Import('McpToolReviews')
export type McpToolReviews = Static<typeof McpToolReviews>
export const McpToolReview: TImport<ResourceControlSchemaDefinitions, 'McpToolReview'> = ResourceControlSchema.Import('McpToolReview')
export type McpToolReview = Static<typeof McpToolReview>
export const McpServerDefinitionInput: TImport<ResourceControlSchemaDefinitions, 'McpServerDefinitionInput'> = ResourceControlSchema.Import('McpServerDefinitionInput')
export type McpServerDefinitionInput = Static<typeof McpServerDefinitionInput>
export const McpServerDescriptor: TImport<ResourceControlSchemaDefinitions, 'McpServerDescriptor'> = ResourceControlSchema.Import('McpServerDescriptor')
export type McpServerDescriptor = Static<typeof McpServerDescriptor>
export const McpStatus: TImport<ResourceControlSchemaDefinitions, 'McpStatus'> = ResourceControlSchema.Import('McpStatus')
export type McpStatus = Static<typeof McpStatus>
export const McpInputSchema: TImport<ResourceControlSchemaDefinitions, 'McpInputSchema'> = ResourceControlSchema.Import('McpInputSchema')
export type McpInputSchema = Static<typeof McpInputSchema>
export const McpTool: TImport<ResourceControlSchemaDefinitions, 'McpTool'> = ResourceControlSchema.Import('McpTool')
export type McpTool = Static<typeof McpTool>
export const McpToolCatalogPage: TImport<ResourceControlSchemaDefinitions, 'McpToolCatalogPage'> = ResourceControlSchema.Import('McpToolCatalogPage')
export type McpToolCatalogPage = Static<typeof McpToolCatalogPage>
export const ResourceOperationReceipt: TImport<ResourceControlSchemaDefinitions, 'ResourceOperationReceipt'> = ResourceControlSchema.Import('ResourceOperationReceipt')
export type ResourceOperationReceipt = Static<typeof ResourceOperationReceipt>
export const ResourceOperation: TImport<ResourceControlSchemaDefinitions, 'ResourceOperation'> = ResourceControlSchema.Import('ResourceOperation')
export type ResourceOperation = Static<typeof ResourceOperation>
export const ResourceDescriptor: TImport<ResourceControlSchemaDefinitions, 'ResourceDescriptor'> = ResourceControlSchema.Import('ResourceDescriptor')
export type ResourceDescriptor = Static<typeof ResourceDescriptor>
export const ResourceListParams: TImport<ResourceControlSchemaDefinitions, 'ResourceListParams'> = ResourceControlSchema.Import('ResourceListParams')
export type ResourceListParams = Static<typeof ResourceListParams>
export const ResourceListResult: TImport<ResourceControlSchemaDefinitions, 'ResourceListResult'> = ResourceControlSchema.Import('ResourceListResult')
export type ResourceListResult = Static<typeof ResourceListResult>
export const ResourceGetParams: TImport<ResourceControlSchemaDefinitions, 'ResourceGetParams'> = ResourceControlSchema.Import('ResourceGetParams')
export type ResourceGetParams = Static<typeof ResourceGetParams>
export const ResourceDesiredSetParams: TImport<ResourceControlSchemaDefinitions, 'ResourceDesiredSetParams'> = ResourceControlSchema.Import('ResourceDesiredSetParams')
export type ResourceDesiredSetParams = Static<typeof ResourceDesiredSetParams>
export const ResourceOperationGetParams: TImport<ResourceControlSchemaDefinitions, 'ResourceOperationGetParams'> = ResourceControlSchema.Import('ResourceOperationGetParams')
export type ResourceOperationGetParams = Static<typeof ResourceOperationGetParams>
export const ResourceOperationCancelParams: TImport<ResourceControlSchemaDefinitions, 'ResourceOperationCancelParams'> = ResourceControlSchema.Import('ResourceOperationCancelParams')
export type ResourceOperationCancelParams = Static<typeof ResourceOperationCancelParams>
export const SkillRefreshParams: TImport<ResourceControlSchemaDefinitions, 'SkillRefreshParams'> = ResourceControlSchema.Import('SkillRefreshParams')
export type SkillRefreshParams = Static<typeof SkillRefreshParams>
export const SkillTrustSetParams: TImport<ResourceControlSchemaDefinitions, 'SkillTrustSetParams'> = ResourceControlSchema.Import('SkillTrustSetParams')
export type SkillTrustSetParams = Static<typeof SkillTrustSetParams>
export const SkillRemoveParams: TImport<ResourceControlSchemaDefinitions, 'SkillRemoveParams'> = ResourceControlSchema.Import('SkillRemoveParams')
export type SkillRemoveParams = Static<typeof SkillRemoveParams>
export const SkillPrioritySetParams: TImport<ResourceControlSchemaDefinitions, 'SkillPrioritySetParams'> = ResourceControlSchema.Import('SkillPrioritySetParams')
export type SkillPrioritySetParams = Static<typeof SkillPrioritySetParams>
export const McpServerListParams: TImport<ResourceControlSchemaDefinitions, 'McpServerListParams'> = ResourceControlSchema.Import('McpServerListParams')
export type McpServerListParams = Static<typeof McpServerListParams>
export const McpServerListResult: TImport<ResourceControlSchemaDefinitions, 'McpServerListResult'> = ResourceControlSchema.Import('McpServerListResult')
export type McpServerListResult = Static<typeof McpServerListResult>
export const McpServerGetParams: TImport<ResourceControlSchemaDefinitions, 'McpServerGetParams'> = ResourceControlSchema.Import('McpServerGetParams')
export type McpServerGetParams = Static<typeof McpServerGetParams>
export const McpServerCreateParams: TImport<ResourceControlSchemaDefinitions, 'McpServerCreateParams'> = ResourceControlSchema.Import('McpServerCreateParams')
export type McpServerCreateParams = Static<typeof McpServerCreateParams>
export const McpServerUpdateParams: TImport<ResourceControlSchemaDefinitions, 'McpServerUpdateParams'> = ResourceControlSchema.Import('McpServerUpdateParams')
export type McpServerUpdateParams = Static<typeof McpServerUpdateParams>
export const McpServerRemoveParams: TImport<ResourceControlSchemaDefinitions, 'McpServerRemoveParams'> = ResourceControlSchema.Import('McpServerRemoveParams')
export type McpServerRemoveParams = Static<typeof McpServerRemoveParams>
export const McpTrustSetParams: TImport<ResourceControlSchemaDefinitions, 'McpTrustSetParams'> = ResourceControlSchema.Import('McpTrustSetParams')
export type McpTrustSetParams = Static<typeof McpTrustSetParams>
export const McpServerTestParams: TImport<ResourceControlSchemaDefinitions, 'McpServerTestParams'> = ResourceControlSchema.Import('McpServerTestParams')
export type McpServerTestParams = Static<typeof McpServerTestParams>
export const McpServerEnableParams: TImport<ResourceControlSchemaDefinitions, 'McpServerEnableParams'> = ResourceControlSchema.Import('McpServerEnableParams')
export type McpServerEnableParams = Static<typeof McpServerEnableParams>
export const McpServerDisableParams: TImport<ResourceControlSchemaDefinitions, 'McpServerDisableParams'> = ResourceControlSchema.Import('McpServerDisableParams')
export type McpServerDisableParams = Static<typeof McpServerDisableParams>
export const McpServerReconnectParams: TImport<ResourceControlSchemaDefinitions, 'McpServerReconnectParams'> = ResourceControlSchema.Import('McpServerReconnectParams')
export type McpServerReconnectParams = Static<typeof McpServerReconnectParams>
export const McpToolsListParams: TImport<ResourceControlSchemaDefinitions, 'McpToolsListParams'> = ResourceControlSchema.Import('McpToolsListParams')
export type McpToolsListParams = Static<typeof McpToolsListParams>
export const McpOAuthStatusSetParams: TImport<ResourceControlSchemaDefinitions, 'McpOAuthStatusSetParams'> = ResourceControlSchema.Import('McpOAuthStatusSetParams')
export type McpOAuthStatusSetParams = Static<typeof McpOAuthStatusSetParams>
export const McpOAuthStatusResult: TImport<ResourceControlSchemaDefinitions, 'McpOAuthStatusResult'> = ResourceControlSchema.Import('McpOAuthStatusResult')
export type McpOAuthStatusResult = Static<typeof McpOAuthStatusResult>
export const SecretRef: TImport<ResourceControlSchemaDefinitions, 'SecretRef'> = ResourceControlSchema.Import('SecretRef')
export type SecretRef = Static<typeof SecretRef>
