# 12 Compatibility

## 12.1 Protocol

| Item                 | Supported                                                                                                                    |
| -------------------- | ---------------------------------------------------------------------------------------------------------------------------- |
| MCP protocol version | `2026-07-28` (primary); earlier versions the SDK negotiates, down to `2025-06-18`.                                           |
| Transport            | Streamable HTTP. One JSON-RPC message per request (MCP-22). No SSE-only legacy transport, no stdio.                          |
| Authorization        | OAuth 2.1 (draft-ietf-oauth-v2-1-13), RFC 6750, 8414, 8707, 9728, 9207, 7591, 7009, Client ID Metadata Documents (draft-00). |
| Client registration  | CIMD, pre-registered, DCR (public clients only).                                                                             |
| Token formats        | Opaque reference tokens only. No JWT access tokens.                                                                          |

## 12.2 Clients

Verified in the compatibility suite before each release (manual checklist with
recorded evidence in the release PR):

| Client                        | Registration path            | Notes                                                                                                                                         |
| ----------------------------- | ---------------------------- | --------------------------------------------------------------------------------------------------------------------------------------------- |
| Claude (web, desktop, Cowork) | DCR today; CIMD when shipped | Custom connector with the standard OAuth flow. Connections originate from Anthropic infrastructure, so the server must be publicly reachable. |
| Claude Code                   | DCR / CIMD                   | `claude mcp add --transport http …`                                                                                                           |
| Codex CLI and cloud           | DCR                          |                                                                                                                                               |
| MCP Inspector                 | DCR                          | Used in CI for a scripted handshake.                                                                                                          |
| VS Code, Cursor               | DCR                          |                                                                                                                                               |

### 12.2.1 Approval of a call

No vaultgate tool asks the client anything in the middle of a call: the server sends no form-mode
or URL-mode elicitation, so no client needs to render either. Whether a person approves a call is
the client's own feature (spec 13 §13.8) — Claude Code's per-tool permission prompt, for one —
keyed on the tool annotations of ACT-18, which every client receives in `tools/list` on whichever
revision it negotiates. An earlier release asked for a confirmation itself on targets with
`policy.confirm_writes`, refused those writes to a client that could not render form-mode
elicitation on `2026-07-28`, and kept a table here of which clients could; the table went with the
confirmation, because no client in use had been shown to answer it.

## 12.3 Bitwarden servers

| Server                | Supported | Notes                                                              |
| --------------------- | --------- | ------------------------------------------------------------------ |
| bitwarden.com (US)    | yes       | default                                                            |
| bitwarden.eu          | yes       | server `bitwarden.eu` (Vault page or `VAULTGATE_BW_SERVER`)        |
| Self-hosted Bitwarden | yes       | server `https://…` (Vault page or `VAULTGATE_BW_SERVER`)           |
| Vaultwarden           | yes       | server `https://…` (Vault page or seed); personal API key required |

- **COMPAT-1** The minimum Bitwarden CLI version is recorded in `src/bitwarden/versions.ts`; the
  release pinned in the Dockerfile and in `install.sh` is kept equal, and at or above that
  minimum, by a test, which also keeps the two download file names equal.

## 12.4 Runtime

- **COMPAT-2** Node 26 or newer (the line that becomes LTS on 28 October 2026; `node:sqlite` is
  stable there). Older lines are not supported. Linux x64 and arm64. macOS works for development.

## 12.5 Backwards compatibility promises

- Tool names, scope names, environment variable names and the database schema are stable within
  a major version. Removing or renaming any of them is a major release.
- The `/.well-known` documents and OAuth endpoints only gain fields.
