# token-svc MCP Setup Guide

`token-svc-standalone` exposes its full platform configuration and org self-service surface over Streamable HTTP MCP at:

```text
https://<your-token-svc-host>/v1/mcp
```

Enable it by setting:

```bash
AI_MCP_ENABLED=true
```

## Authentication Modes (`MCP_AUTH_MODE`)

| Mode | Behavior |
| --- | --- |
| `auto` (default) | (1) Injected `MCP_AUTH_VALIDATOR` if present → (2) OAuth JWT if `MCP_OAUTH_ISSUER` is configured and bearer token is a JWT → (3) Standalone API key. |
| `custom` | Host-injected `MCP_AUTH_VALIDATOR` only (fail-closed if unset). |
| `oauth` | OAuth 2.1 / OIDC JWKS JWT verification only. |
| `standalone` | `token-svc` API keys (`X-Admin-Key: tok_admin_*`, `Authorization: Bearer tok_admin_*`, `Authorization: Bearer tok_live_*`) only. |

### Option 1: OAuth 2.1 / OIDC Resource Server (Recommended for Multi-User Teams)

Configure:

```bash
AI_MCP_ENABLED=true
MCP_AUTH_MODE=oauth
MCP_OAUTH_ISSUER=https://auth.example.com
MCP_OAUTH_RESOURCE=https://token-svc.example.com/v1/mcp
# Optional overrides:
MCP_OAUTH_JWKS_URI=https://auth.example.com/.well-known/jwks.json
MCP_OAUTH_AUDIENCE=https://token-svc.example.com/v1/mcp
MCP_OAUTH_SCOPES_CLAIM=scope
MCP_OAUTH_ROLE_CLAIM=role
MCP_OAUTH_ORG_CLAIM=org_id
```

When `MCP_OAUTH_ISSUER` and `MCP_OAUTH_RESOURCE` are both set, RFC 9728 protected resource metadata is automatically served at `/.well-known/oauth-protected-resource` (and the path-aware location). Clients receive standard `401`/`403` `WWW-Authenticate` challenges.

Supported JWT signing algorithms: `RS256`, `RS384`, `RS512`, `ES256`, `ES384`, `ES512`, `EdDSA`.

### Option 2: Custom Host Platform Validator (NestJS Embedding)

When embedding `TokenAiModule` inside a host NestJS app (such as `kineticflux/svc`), pass an `authValidator` directly:

```ts
TokenAiModule.register({
  authValidator: HostMcpAuthValidator, // class or instance implementing { validate(req): Promise<McpPrincipal | null> }
})
```

### Option 3: Standalone API-Key RBAC

Assign an optional `mcp_role` (`org_viewer`, `viewer`, `operator`, `billing_admin`) and/or explicit `mcp_scopes` array on rows in `api_keys` (added by migration `1700000000009-api-key-mcp-rbac.ts`).

| Role | Scopes |
| --- | --- |
| `org_viewer` | `token:org:read` |
| `viewer` | `token:admin:read` |
| `operator` | `token:admin:read`, `token:admin:write` |
| `billing_admin` | `token:admin:read`, `token:admin:write`, `token:billing:admin` |

Set `MCP_ADMIN_READONLY=true` to clamp all standalone admin keys to `token:admin:read` as a kill switch.

## Client Configurations

### Antigravity (`~/.gemini/antigravity/mcp_config.json`)

```json
{
  "mcpServers": {
    "token-svc": {
      "serverUrl": "https://token-svc.example.com/v1/mcp",
      "headers": {
        "Authorization": "Bearer tok_admin_REPLACE_ME"
      }
    }
  }
}
```

### Claude Desktop / Claude Code

```bash
claude mcp add --transport http token-svc https://token-svc.example.com/v1/mcp \
  --header "Authorization: Bearer tok_admin_REPLACE_ME"
```

### Cursor (`.cursor/mcp.json`)

```json
{
  "mcpServers": {
    "token-svc": {
      "url": "https://token-svc.example.com/v1/mcp",
      "headers": {
        "Authorization": "Bearer tok_admin_REPLACE_ME"
      }
    }
  }
}
```

### Gemini CLI (`~/.gemini/settings.json`)

```json
{
  "mcpServers": {
    "token-svc": {
      "httpUrl": "https://token-svc.example.com/v1/mcp",
      "headers": {
        "Authorization": "Bearer tok_admin_REPLACE_ME"
      }
    }
  }
}
```

For OAuth 2.1 deployments, omit the static `Authorization` header and let your MCP client complete the browser OAuth flow advertised by `/.well-known/oauth-protected-resource`.
