# 15 The credential relay

> **Status: added in 0.1.0-rc.24.** Decided in
> [ADR 0009](../adr/0009-tailnet-credential-relay.md). Off unless `VAULTGATE_RELAY_LISTEN` is set.
> Requirement identifiers are `RELAY-n`.

## 15.1 Purpose and trust

Some programs need a credential's value in their own process: a `psql` wrapper that sets
`PGPASSWORD`, a script that signs in to an API, a test harness that logs in to a staging site.
The actions layer (spec 13) cannot serve them, because it never hands a value out. Such programs
usually run where a full vault client is installed and signed in, which means a master password
on every machine that runs them.

The relay serves those programs on machines that join the operator's [Tailscale](https://tailscale.com)
tailnet as **tagged** nodes, such as short-lived build or agent sandboxes. It answers the read
subset of the `bw serve` Vault Management API, so a client written for a local `bw serve` works
unchanged when pointed at the relay, and it answers only for the items the operator put in its
scope.

The trust an operator extends by enabling the relay is **every in-scope secret, in plaintext, to
any process on any node carrying a listed tag**. Unlike an action or `get_secret`, the value
leaves vaultgate and enters the caller's process memory, and vaultgate cannot see what happens to
it next. The scope (RELAY-4), the tags (RELAY-3) and the audit trail (RELAY-8) are the controls;
where another local user on an admitted node must be kept out, so are caller tokens
(RELAY-30 to RELAY-33). The threat model (T51 to T60) states what they do not cover.

## 15.2 Configuration

- **RELAY-1** The relay MUST be off unless `VAULTGATE_RELAY_LISTEN` is set. With it set, start-up
  MUST refuse a configuration without at least one tag in `VAULTGATE_RELAY_TAGS` and at least one
  id in `VAULTGATE_RELAY_COLLECTIONS` or `VAULTGATE_RELAY_ITEMS`, unless
  `VAULTGATE_RELAY_ALL_ITEMS` is true (RELAY-12). Tags MUST have the form
  `tag:name` and ids MUST be UUIDs; both are compared without regard to case.

| Variable                           | Default                              | Meaning                                                                                                                           |
| ---------------------------------- | ------------------------------------ | --------------------------------------------------------------------------------------------------------------------------------- |
| `VAULTGATE_RELAY_LISTEN`           |                                      | `address:port` (IPv6 in brackets) of the relay's own listener, normally the host's tailnet address.                               |
| `VAULTGATE_RELAY_TAGS`             |                                      | Comma-separated Tailscale tags; a caller's node must carry at least one.                                                          |
| `VAULTGATE_RELAY_COLLECTIONS`      |                                      | Comma-separated collection ids; their items are in scope.                                                                         |
| `VAULTGATE_RELAY_ITEMS`            |                                      | Comma-separated item ids in scope whatever their collections.                                                                     |
| `VAULTGATE_RELAY_ALL_ITEMS`        | `false`                              | Puts every live login and secure note in scope, whatever its collections (RELAY-12). The widest setting; start-up logs a warning. |
| `VAULTGATE_RELAY_TAILSCALE_SOCKET` | `/var/run/tailscale/tailscaled.sock` | The local Tailscale daemon's LocalAPI socket, which the relay asks who each caller is. An absolute path.                          |
| `VAULTGATE_RELAY_MCP_CLIENT`       |                                      | The OAuth `client_id` whose live consent `/mcp/token` issues access tokens under (RELAY-14). Unset, the route does not exist.     |

## 15.3 Listener and admission

- **RELAY-2** The relay MUST listen on its own listener, bound to the one IP address the operator
  configured; a wildcard address (`0.0.0.0`, `::`) and a host name MUST be refused at start-up.
  None of the OAuth, MCP, console or health routes MAY be served on it, and none of the relay's
  routes on the main listener. A failed bind (the tailnet interface not yet up) MUST be retried
  and MUST NOT end the process. A request whose `Host` header is not the listen address and port
  (or the bare address when the port is 80) MUST be refused.
- **RELAY-3** Every request MUST be admitted before any route runs, in this order: a request
  carrying an `Origin` header is refused; the socket's remote address (never a header such as
  `X-Forwarded-For`, and an IPv4-mapped IPv6 address read as its IPv4 form) is resolved by the
  local Tailscale daemon's LocalAPI `whois`, bounded by a 2 s timeout; an address the daemon does
  not name and a failed or malformed answer are refused; and the node it names MUST carry at
  least one listed tag (so a node a user owns, which has no tags, is always refused), MUST NOT
  route for any address but its own (a subnet router or an exit node: any route among its
  allowed IPs beyond its own addresses, or any primary route), because traffic it forwards
  reaches the relay under its identity, and MUST have the socket address among its own
  addresses. Every refusal is `403` with `{"success":false,"message":"Forbidden."}` and reaches
  neither a route nor the vault.

## 15.4 Scope

- **RELAY-4** An item MUST be answered only when it is a login or a secure note, is not in the
  trash, and either its id is listed in `VAULTGATE_RELAY_ITEMS` or one of its collections is listed
  in `VAULTGATE_RELAY_COLLECTIONS`. Every other item MUST be answered exactly as an item that does
  not exist, on every route, so a caller cannot learn that it exists.

- **RELAY-12** With `VAULTGATE_RELAY_ALL_ITEMS` true, every live login and secure note MUST be in
  scope, whatever its organisation or collections, including items in a personal vault that no
  collection can name. The other rules of RELAY-4 still apply (no trash, no other item types), and
  start-up MUST log a warning naming the setting while the relay listens. It is the widest scope
  the relay offers: every admitted node can read every such secret.

## 15.5 Routes

- **RELAY-5** The relay MUST answer only these routes, each in `bw serve`'s envelope
  (`{"success":true,"data":…}` or `{"success":false,"message":…}`):

  | Route                                                         | Answer                                                                          |
  | ------------------------------------------------------------- | ------------------------------------------------------------------------------- |
  | `GET /status`                                                 | `{"object":"template","template":{…}}` (RELAY-10)                               |
  | `POST /sync`                                                  | `{"object":"message","title":"Syncing complete.","message":null}` (RELAY-13)    |
  | `POST /mcp/token`                                             | `{"object":"token","access_token":…}`, only when configured (RELAY-14)          |
  | `GET /list/object/items?search=<term>`                        | `{"object":"list","data":[<item>…]}` (RELAY-6)                                  |
  | `GET /object/item/<id or term>`                               | `<item>` (RELAY-7)                                                              |
  | `GET /object/{username,password,notes,totp,uri}/<id or term>` | `{"object":"string","data":<value>}`; the empty string when the item holds none |
  | `GET /metadata/list/object/items?search=<term>`               | `{"object":"list","data":[<item metadata>…]}` (RELAY-6, RELAY-18)               |
  | `GET /metadata/object/item/<id or term>`                      | `<item metadata>` (RELAY-18)                                                    |

  Any other path or method, `/unlock`, `/lock`, writes, `/generate` and the folder and collection
  lists included, MUST be answered `404` with `{"success":false,"message":"Unknown route."}`.

- **RELAY-6** A term that is a UUID MUST read that item; any other term MUST be the vault's own
  search filtered to the scope. The search is loose: it also matches part of a name, a username, a
  URI or a note. So an item or scalar route MUST answer only an item whose name is the term,
  ignoring case and surrounding space, even when the search finds a single item. Two or more items
  of that name are `400` with `bw serve`'s own message, beginning
  `More than one result was found.` and listing their ids. No item of that name is `404`
  `Not found.`, whatever else the search found. A term
  MUST be non-blank and at most 200 characters (`400` otherwise). The list route MUST require a
  term and MUST refuse with `400` a search matching more than 20 in-scope items.
- **RELAY-7** An item MUST be answered as `bw serve` answers it for the fields vaultgate models
  (spec 05): `object`, `id`, `organizationId`, `folderId`, `type` (1 login, 2 secure note),
  `name`, `notes`, `favorite`, `fields` (each with `name`, `value`, `type` 0 to 3 and `linkedId`),
  `login` (`uris`, `username`, `password`, `totp`) or `secureNote`, `collectionIds`,
  `revisionDate`. `login.totp` MUST always be `null`: a TOTP seed never leaves vaultgate, and the
  current code is answered on the `totp` route only.
- **RELAY-18** The `/metadata` routes MUST answer as the item and list routes do (RELAY-4,
  RELAY-6, RELAY-7), from the item's summary alone and without reading any secret: `notes`,
  `login.password` and every hidden field's `value` MUST be `null` whether or not the item holds
  one. They serve a client that compares views of the vault, such as a drift monitor, without
  handing it the secrets it does not need.
- **RELAY-13** `POST /sync` MUST ask for the operator's own sync (VAULT-19), which joins a sync
  already running, and MUST answer only once that sync has finished: `Syncing complete.` when it
  succeeded, otherwise as RELAY-10 (`503` while the vault is unavailable, `500` for any other
  failure). Relay callers together MUST start at most one sync every 10 seconds: a request within
  10 s of the start of the last sync a relay request started MUST answer with that sync's outcome
  instead of starting another, whichever node asks, and its `relay.sync` event records
  `shared: true`. A node can so pick up a change made outside vaultgate at once, instead of
  waiting up to `VAULTGATE_BW_SYNC_INTERVAL` for the next scheduled sync (VAULT-9), but cannot
  make vaultgate ask the vault server more often than once every 10 s.

## 15.5a Access tokens for `/mcp`

An agent sandbox that joins the tailnet can speak to `/mcp` itself, instead of through a client
that holds an OAuth grant on its behalf. Such sandboxes are many, short-lived and concurrent, so
none of them can hold a refresh token: a refresh token rotates on every use, and a reused one
revokes its whole family (OAUTH-25). The relay is the one holder instead, and it never needs a
refresh token at all, because it mints each access token directly under a consent the operator
already gave.

- **RELAY-14** With `VAULTGATE_RELAY_MCP_CLIENT` set, `POST /mcp/token` MUST issue an admitted
  caller (RELAY-3) one access token exactly as the token endpoint issues one (OAUTH-24: `vg_at_`,
  stored as its SHA-256 only, the configured access-token lifetime, bound to this deployment's
  canonical resource), recorded against that client and that client's newest live consent, with
  every scope in the registry (§03.8, §13.5), so the whole tool surface is reachable and a tool
  added in a later release needs no new consent, and with no refresh token. The answer is
  `{"object":"token","access_token":…,"token_type":"Bearer","expires_in":…,"scope":…,"resource":…}`
  in the relay's envelope. Without the setting the route MUST be an unknown route (RELAY-5). The
  value MUST be at most 512 characters with no whitespace; start-up MUST refuse it otherwise.
- **RELAY-15** A relay token MUST NOT bypass the operator's controls: `/mcp` verifies it as any
  other access token (OAUTH-32), its scopes are intersected with the scopes the deployment
  enables at use as every token's are (so `VAULTGATE_ENABLE_WRITE_SCOPE` and the connector
  switches still decide), and every action stays bound by that client's target grants, read-only
  ceilings and target policy (ACT-9). The consent's own scope list is deliberately not a ceiling:
  the consent is the anchor that revocation and the token's subject (that consent's operator)
  hang on, and the deployment's enabled scopes, grants and policy are the ceiling. When the
  client is unknown or revoked, or has no live consent, the route MUST answer `503` `No consent to issue under.` and issue nothing.
  Revoking the consent (OAUTH-30) MUST make every relay token issued under it fail verification,
  as it does every other token of that consent; `/oauth/revoke` revokes one.
- **RELAY-16** Every issue MUST be audited twice: `relay.mcp_token` in category `relay` with the
  node name and address, the client id and the token's 12-character prefix (or the refusal), and
  `token_issued` in category `oauth` with the same client, prefix and node, so a call on `/mcp`
  (MCP-13) traces back to the node the token was issued to. No event MAY carry the token.
- **RELAY-17** The token row MUST keep the admitted node's name (`tokens.relay_node`), and the
  verified token MUST carry it to `/mcp`, so the caller tag of every call made with a relay
  token names that node (ACT-131 `n=`) without a join through the audit log. A token the token
  endpoint issues MUST carry none.

## 15.6 Audit, limits and failures

- **RELAY-8** Every request MUST be audited in category `relay`: `relay.denied` for every refusal
  of 15.3 with its reason, and `relay.status`, `relay.sync`, `relay.list`, `relay.item`,
  `relay.list_metadata`, `relay.item_metadata` or `relay.secret` for every routed request, each
  with the caller's node name and address, and for item reads the item id and, for scalars, the
  field. Each list route records one event per item it answers. A lookup that answers no item
  records the term and the reason: `not_found`, `other_name` when the search found only items with
  another name, or `ambiguous`. No event MAY carry a secret value.
- **RELAY-9** Each node MUST be limited to 300 requests per minute (a token bucket); a request over
  the limit MUST be answered `429` with `Retry-After` and recorded as `relay.denied`.
- **RELAY-10** `/status` MUST report the vault's lock state (`unlocked`, `locked` or
  `unauthenticated`) and its last sync, with `serverUrl` and `userEmail` always `null`. A vault
  that is unavailable MUST be answered `503` `Vault is unavailable.`, so a client retries; any
  other vault failure is `500` `Vault error.` An item or list answer MUST fail whole if any one
  of its secrets cannot be read: no partial item is ever answered.
- **RELAY-11** `src/relay/` MUST read the vault through the `VaultClient` interface only, with
  every secret read through `getSecret`, ask for a sync only through the function the
  composition layer passes it (RELAY-13), and issue an `/mcp` access token only through the
  function the composition layer passes it (RELAY-14); it MUST NOT import `src/bitwarden/`, `src/storage/` or
  another feature, and no feature but the composition layer MAY import it.

## 15.7 Registered fleet nodes (RELAY-19 to RELAY-22)

The following requirements supersede the tag-only and full-scope clauses
above in enforcement mode. See [registration and rollout](../relay-registrations.md)
for the trusted publisher contract and the explicit log-only migration.

- **RELAY-19** Every request MUST resolve the daemon's StableID to an
  unexpired trusted registration. Missing, unknown and expired nodes and
  unavailable or invalid registration files MUST be denied and audited.
  Registration is operator supplied; a tag, name, header or client-side
  marker MUST NOT establish it. Explicit log-only mode MUST record what
  enforcement would refuse while preserving legacy admission.
- **RELAY-20** Enforcement MUST intersect the global item/collection scope
  with a scoped registration's items and collections on every read route.
  Tailnet-control names MUST be excluded in both modes.
- **RELAY-21** A scoped registration's MCP tokens MUST be bounded by its
  `mcpScopes`, live consent and registration expiry. Item-unrestricted MCP
  vault scopes MUST NOT be issued to a scoped registration. No refresh token
  is issued.
- **RELAY-22** A registration MAY instead be `"access": "full"`, carrying no
  item, collection or scope list. It MUST read the whole global scope on
  every read route (still excluding tailnet-control names), and its
  `/mcp/token` MUST carry every registry scope, as an unregistered caller's
  token does in log-only mode, under live consent and capped at the
  registration's expiry. A full-access record MUST be refused if it carries
  any list. Enforcement MUST accept a whole-vault global scope
  (`VAULTGATE_RELAY_ALL_ITEMS`): admission still needs a registration.

## 15.7a Caller tokens (RELAY-30 to RELAY-33)

The tailnet names a node, not a process. Where an agent and an unprivileged local user that runs
untrusted code (a test runner executing a pull request's dependencies) share one node, both reach
the relay with the node's identity. A caller token is an additional factor bound to the node's
StableID: the agent asks for it first, keeps it from the other user, and presents it on every
request. It is not an identity, it is not a registration (RELAY-19 still holds: no header
establishes a registration), and it narrows nothing for a caller that holds it.

| Variable                                      | Default                                         | Meaning                                                                                                     |
| --------------------------------------------- | ----------------------------------------------- | ----------------------------------------------------------------------------------------------------------- |
| `VAULTGATE_RELAY_CALLER_TOKEN_MODE`           | `off`                                           | `off`, `log-only` or `enforce` (RELAY-32).                                                                  |
| `VAULTGATE_RELAY_CALLER_TOKENS_FILE`          | `<VAULTGATE_DATA_DIR>/relay-caller-tokens.json` | The store: an absolute path, written only by the relay (and the reset command) by atomic rename, mode 0600. |
| `VAULTGATE_RELAY_CALLER_TOKEN_TTL_DAYS`       | `30`                                            | Days after its mint a node's binding lapses and is pruned, from 1 to 3650.                                  |
| `VAULTGATE_RELAY_CALLER_TOKEN_REQUIRED_NODES` | empty                                           | Comma-separated StableIDs of nodes that must always present their token (RELAY-33).                         |

- **RELAY-30** With the mode `log-only` or `enforce`, `POST /caller-token` MUST exist; with `off`
  it MUST be an unknown route, exactly as before. The request MUST pass every check of 15.3 and
  15.6 (Origin, Host, `whois`, tag, router, address, rate limit) and the registration check of
  RELAY-19 in its configured mode, and MUST NOT need a caller token itself. A node without a
  StableID MUST be refused `403`. The first mint for a StableID MUST store only the token's
  SHA-256, the node name and the time, and MUST answer once
  `{"success":true,"data":{"object":"caller_token","token":"vg_rc_…","nodeId":"…"}}` with
  `Cache-Control: no-store`; the token is `vg_rc_` and 43 base64url characters from 32 random
  bytes. Any later mint for the same StableID MUST be answered `409`
  `Caller token already issued.`; a store that is busy, full or unreadable MUST be answered `503`
  and mint nothing. Every mint MUST be audited as `relay.caller_token` with outcome `ok` or
  `failure`, the reason of a failure (`already_minted`, `no_node_id`, `store_busy`, `store_full`,
  `store_unavailable`), and at most the first 12 hex characters of the token's hash, never the
  token. The store MUST be written only under an exclusive lock by atomic rename of a flushed,
  private file, MUST refuse a symlink, a device or an oversized file, and MUST NOT need a database
  migration. Before the store is first put in place, an empty marker file,
  `<VAULTGATE_DATA_DIR>/relay-caller-tokens.created`, MUST be left; it holds nothing and is never
  removed by vaultgate. Unless the mode is `off`, start-up MUST put a missing marker back when the
  store exists or, with neither file there, when the audit trail records a caller token as issued.
  Neither a path or audit trail that cannot be read nor a marker that cannot be left may stop
  start-up; each MUST be logged and MUST make a missing store count as lost for as long as that process runs, as MUST a store
  that the process has read or written. A
  binding older than the configured lifetime MUST count as absent and MUST be pruned on the next
  write.
- **RELAY-31** Unless the mode is `off`, every request but `POST /caller-token` MUST be checked
  after the rate limit and before the registration check: the `X-Vaultgate-Caller-Token` header's
  SHA-256 is compared in constant time with the hash stored for the node's StableID. A node with
  a live binding that presents no token (`caller_token_missing`) or another one
  (`caller_token_invalid`), and any node with a StableID while the store is lost or cannot be
  read (`caller_token_store_unavailable`), MUST in `enforce` be refused `403` and recorded as
  `relay.denied` with that reason before any route runs or the vault is touched, `/mcp/token`
  included. A node that never minted, or that has no StableID, MUST be admitted in every mode and
  recorded as `relay.caller_token_unbound` once, not on every request. A store that does not
  exist MUST count as empty only while its marker (RELAY-30) does not exist and none is due, which
  is a first start; a missing store beside its marker, or a missing directory for either, MUST
  count as unreadable.
- **RELAY-32** The mode MUST default to `off`, in which the header is ignored and the store never
  read, so admission is exactly what it was. `log-only` MUST admit what `enforce` would refuse,
  recording `relay.caller_token_would_deny` with the reason and logging a warning. Start-up MUST
  check each caller-token setting's own value, as it does every other setting's, and MUST NOT add a
  rule that ties one to another or to the state of the store; rolling back is
  setting the mode to `off` and restarting. `vaultgate relay reset-caller-token <StableID>` MUST
  remove that one binding and nothing else. A future mode that also refuses unbound nodes is an
  extension of this requirement, not part of it.
- **RELAY-33** `VAULTGATE_RELAY_CALLER_TOKEN_REQUIRED_NODES` MAY list the StableIDs of nodes that
  must always present their token. An empty list MUST change nothing, and a node that is not listed
  MUST be treated exactly as RELAY-30 to RELAY-32 say, except that while the list names any node a
  peer without a StableID MUST be refused `403` with the reason `caller_token_node_unknown`,
  because it cannot be told apart from a listed one. In `log-only` and in `enforce` alike, every
  request from a listed node MUST carry its token: any verdict of RELAY-31 but a match, and a node
  with no token on record (`caller_token_required`), MUST be refused `403` and recorded as
  `relay.denied` before any route runs or the vault is touched. `POST /caller-token` from a listed
  node MUST be refused `403` with the reason `caller_token_mint_closed` and change nothing, so a
  listed node mints before it is listed. A listed node's binding MUST NOT lapse and MUST NOT be
  pruned while it is listed. With the mode `off` the list MUST be ignored and start-up MUST warn
  that it is. An entry that is not a StableID (1 to 32 letters
  and digits, not all of them lower-case letters) MUST be ignored with a start-up warning that gives
  its position and never its text; the other entries still apply.

## 15.8 Non-goals

- No writes, no unlock and no vault administration on the relay, ever.
- No authentication other than the tailnet identity and no OAuth on this listener. The caller
  token (RELAY-30) is an additional factor bound to a node's StableID, never an identity or a
  registration on its own: without the node's tailnet identity it admits nothing, and the agent on
  that node holds it, so a leaked token is worth only as much as a foothold on that node.
  `/mcp/token` (RELAY-14) hands out access tokens for the main listener; it is not an OAuth
  endpoint, and it never issues or accepts a refresh token.
- No TOTP seeds, attachments, password history, cards, identities or SSH key items.
- No access over Tailscale Funnel or any public address: the relay is for tailnet peers.
