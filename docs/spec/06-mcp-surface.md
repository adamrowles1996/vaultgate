# 06 MCP surface

<!-- cspell:ignore AKIA dckr gldt glpat glrt GOCSPX pypi scim shpat shppa svcacct tskey whsec xapp xoxa xoxb xoxe xoxp xoxr xoxs -->

## 6.1 Transport

- **MCP-1** Streamable HTTP at `POST /mcp` using `@modelcontextprotocol/server` v2 via
  `@modelcontextprotocol/node`. The handler is stateless: a fresh `McpServer` is built per request
  from the verified `AuthInfo`, so horizontal scaling needs no shared session state.
- **MCP-2** The server advertises protocol version `2026-07-28` and accepts the versions the SDK
  supports for backwards compatibility.
- **MCP-3** `Origin` validation: when a request carries an `Origin` header it must be
  `VAULTGATE_PUBLIC_URL`'s origin or an entry in `VAULTGATE_ALLOWED_ORIGINS`, otherwise `403`
  (DNS-rebinding defence). `Host` must match the public URL host unless `VAULTGATE_TRUST_PROXY`
  is set and `X-Forwarded-Host` matches.
- **MCP-4** Request bodies are capped at 256 KiB; larger bodies get `413`.
- **MCP-5** Per-token rate limit: 120 tool calls per minute, `429` with `Retry-After` beyond it.
- **MCP-22** One `POST /mcp` carries one JSON-RPC message, as the protocol has required since
  `2025-06-18`. The body is parsed once: an array gets `400` with a JSON-RPC `-32600` error, on
  every protocol version, and a body that is not one JSON value gets `400` with `-32700`.

## 6.2 Tools

All tools declare `inputSchema` and `outputSchema` with zod; every result also carries a
human-readable `content` text. Names are stable API.

| Tool                      | Scope            | Purpose                                                                                                                                                                                                                         |
| ------------------------- | ---------------- | ------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------------- |
| `vault_status`            | `vault:read`     | Server URL, account e-mail (masked), lock state, last sync time, item count.                                                                                                                                                    |
| `search_items`            | `vault:read`     | Full-text search with optional `type`, `folder_id`, `collection_id`, `url`, `include_trash`; pages of 100 (MCP-21); returns id, name, type, username, URIs, folder, favourite, revision date.                                   |
| `get_item`                | `vault:read`     | One item's metadata. Secret fields are reported as `{ present: true }`, never their value.                                                                                                                                      |
| `list_folders`            | `vault:read`     | Folder ids and names.                                                                                                                                                                                                           |
| `list_collections`        | `vault:read`     | Collection ids, names and organisation ids.                                                                                                                                                                                     |
| `get_secret`              | `vault:reveal`   | The value of exactly one secret field: `password`, `totp` (current code + seconds remaining), `notes`, `card.number`, `card.code`, `identity.*`, `sshKey.privateKey`, `login.uri.<n>` (MCP-23), or a named hidden custom field. |
| `generate_password`       | `vault:generate` | Random password with length and character-class options; nothing is stored.                                                                                                                                                     |
| `generate_passphrase`     | `vault:generate` | Diceware-style passphrase with word count and separator options.                                                                                                                                                                |
| `create_item`             | `vault:write`    | Create a login or secure note. Accepts an optional `generate_password: true` to have vaultgate fill the password without the agent ever seeing it, an optional `totp` seed (MCP-24) and an optional `collection_id` (MCP-19).   |
| `update_item`             | `vault:write`    | Partial update of name, username, URIs, notes, folder, favourite and custom fields (MCP-17); `password` only via `generate_password: true` or explicit value with `vault:reveal` also held, and `totp` the same (MCP-24).       |
| `move_item_to_collection` | `vault:write`    | Move an item from the account's own vault into an organisation collection (MCP-20).                                                                                                                                             |
| `add_item_to_collection`  | `vault:write`    | Add an organisation's item to one more collection of the same organisation (MCP-25).                                                                                                                                            |
| `trash_item`              | `vault:write`    | Soft delete (moves to trash).                                                                                                                                                                                                   |
| `delete_trashed_item`     | `vault:write`    | Permanently delete one item in the trash for at least 7 days, named by id and exact name. Exists only when `VAULTGATE_ENABLE_PERMANENT_DELETE` is on (MCP-26).                                                                  |
| `create_folder`           | `vault:write`    | Create a folder.                                                                                                                                                                                                                |

The actions tools (`actions_list_targets` and the connector tools) live in section 13 (13.6) and
join this surface only on a deployment that enables the layer, for tokens with an `actions:*` scope.

- **MCP-6** Tool descriptions are written for an LLM audience: they state what the tool returns,
  what it never returns, and when to prefer another tool (for example, "use `search_items` first;
  `get_secret` requires an item id").
- **MCP-7** `tools/list` returns only the tools the token's scopes allow, so an agent is never
  shown a tool it cannot call. Calling a tool outside scope anyway returns the OAUTH-33 challenge.
- **MCP-8** There are no MCP resources or prompts in v1; the capability advertisement says so.
- **MCP-16** The handshake's `instructions` depend on the token. A token that holds an
  `actions:*` scope on a deployment with the actions layer enabled is told to call
  `actions_list_targets` and then the action tool for a target, and to prefer an action to
  `get_secret` so that no secret it only needs to use enters the conversation. A token that also
  holds `actions:code` is given `semble`'s own guidance for the code tools (14.8.6): search once
  with a focused query, go straight to the returned file and line, use `code_find_related` after
  a search, and ask for `max_snippet_lines: null` when a snippet is not enough. Any other token is
  told that read tools return metadata only and that `get_secret` is the sole, audited way to read
  a secret value.
- **MCP-17** `update_item` edits custom fields by exact name, as `get_secret`'s `custom.<name>`
  names them. `set_fields` writes values (the empty string leaves a field empty), creating a
  missing field as `hidden` unless its `kind` is `text` or `boolean`; `rename_fields` renames a
  field, which keeps its kind and value; `remove_fields` deletes one. A call names each field at
  most once, and a field it renames, removes or sets must be the only one of that name. A rename
  onto a name the item already has, a `kind` other than an existing field's own, a value for a
  `linked` field and a `boolean` value other than `true` or `false` are refused with
  `invalid_item`, and a refused call changes nothing. A field's kind never changes in place, so a
  hidden value can never be made readable through `get_item`. A non-empty `set_fields` value
  whose `kind` is neither `text` nor `boolean` is secret material and, like an explicit password,
  needs `vault:reveal` as well; renaming or removing a field does not. A call makes at most 50
  changes of each kind.
- **MCP-19** `create_item` with a `collection_id` creates the item in an organisation: vaultgate
  looks the collection up in `list_collections` and creates the item in that collection's
  organisation with that one collection. The organisation must be one the operator lists in
  `VAULTGATE_WRITE_ORGANIZATIONS`; with the setting empty (the default) no organisation is
  writable. A collection the account cannot see is `not_found`, and one in an organisation the
  operator has not listed is `policy_denied`; either way nothing is written. Without a
  `collection_id` the item is created in the account's own vault, as before. An organisation
  is where a team keeps shared items, so the operator decides which one an agent may add to,
  not the agent.
- **MCP-20** `move_item_to_collection` takes an `item_id` and a `collection_id` and moves the
  item from the account's own vault into that collection's organisation, in that one
  collection (Bitwarden's "move to organisation"). The collection is checked exactly as in
  MCP-19, first. An item already in an organisation is refused with `item_in_organization`,
  because moving between organisations or collections is managed in the organisation itself,
  and a trashed item is refused with `item_in_trash`; neither changes anything. The result is
  the moved item's summary, never a secret value. A moved item belongs to the organisation and
  cannot be moved back by vaultgate.
- **MCP-26** `delete_trashed_item` deletes one item for good. It exists only when the operator sets
  `VAULTGATE_ENABLE_PERMANENT_DELETE`; otherwise it is neither listed nor callable, whatever scopes
  a token holds. It takes an `item_id` and the item's exact `name`. Vaultgate syncs the vault first,
  so an item restored elsewhere is seen as restored, then refuses, changing nothing: an id that is
  not exactly the item's (`not_found`), an organisation's item whose organisation is not in
  `VAULTGATE_WRITE_ORGANIZATIONS` (`policy_denied`), an item that is not in the trash
  (`item_not_in_trash`), an item that has been there for less than 7 days, or whose date cannot be
  read (`item_recently_trashed`), and a name that differs in any character (`name_mismatch`). The 7
  days give a person time to notice and restore an item an agent was tricked into trashing. If the
  sync fails nothing is deleted. It answers `deleted: true` only once the item can no longer be read;
  if it still can after five seconds the call is a `vault_protocol_error`. Every call, refused or
  not, is audited with the item id (MCP-13).
- **MCP-24** `create_item` and `update_item` take `totp`, the seed for a login's one-time codes: a
  base32 key of at least 16 characters (spaces and hyphens between groups are allowed), an
  `otpauth://totp` address with such a key as its `secret`, or a `steam://` key. Anything else is
  refused as invalid input, without being repeated, because a mistyped seed would be stored and
  then give wrong codes. A seed is secret material: like an explicit password it needs
  `vault:reveal` as well, and no tool returns it (MCP-11). Only a login holds a seed; for any other
  item the call is refused with `conflicting_arguments` and changes nothing. `update_item` syncs the
  vault before it looks at the item. When the item already has a seed it refuses with
  `totp_already_set`, changing nothing, unless the call also gives `replace_totp: true`: nothing
  keeps the old seed, and losing it can lock an account out for good. If the sync fails nothing is
  written. The username, password and addresses stay as they are.
- **MCP-25** `add_item_to_collection` takes an `item_id` and a `collection_id` and adds an
  organisation's item to one more collection of the same organisation. The collection is checked
  exactly as in MCP-19, first. An item that is not in that collection's organisation, one in the
  account's own vault included, is refused with `item_not_in_organization`, and a trashed one with
  `item_in_trash`; neither changes anything. The item stays in every collection it is in: `bw`
  replaces the whole list, so vaultgate syncs the vault, reads the list and sends it back with the
  new one. Without the sync, a collection somebody added or removed since the last one would be
  undone. If the sync fails nothing is written. An item already in the collection is returned
  unchanged, without a write. The result is the item's summary, never a secret value. No tool removes an item from a collection.
- **MCP-27** A tool that syncs the vault before it writes (`update_item` when it is given `totp`,
  `add_item_to_collection` and `delete_trashed_item`) draws on one budget shared by every client and
  by the credential relay's `/sync` (RELAY-13): five syncs, then one more every 90 seconds. Past it
  the tool is refused with `rate_limited`, before the sync, and changes nothing. `bw` signs in again
  for every sync that finds a change, and a server limits sign-ins (Vaultwarden: ten, then one a
  minute). Past that limit `bw serve` exits, and the vault is unavailable to everyone until it is
  back. Scheduled syncs and the operator's own "sync now" do not draw on it.
- **MCP-21** `search_items` pages through every item a search matches. Results are ordered by
  item id, compared code unit by code unit; `limit` sets the page size (default 50, at most
  100). When more items match, the result has `truncated: true` and a `next_cursor`; calling
  again with the same filters and that `cursor` returns the matching items whose id sorts after
  the last one returned, and the last page has `next_cursor: null`. The cursor is opaque to the
  caller and carries only that item id and the search it belongs to: with any other filters, or
  if it is malformed, it is refused with `invalid_cursor`. Because each page is computed afresh
  from the vault's current contents, a sweep always terminates, never returns an item twice and
  never skips an item that existed for the whole sweep; an item added behind the cursor is not
  seen, and one removed ahead of it is not returned. Search filters are the only narrowing:
  every token with `vault:read` sees the whole vault, so the union of the pages of an unfiltered
  search equals `vault_status`'s `item_count`. Items carry the same summary as before, with the
  MCP-18 redaction, so paging reveals no value a single search could not.

## 6.3 Secret-handling rules

- **MCP-9** Only `get_secret` returns secret values. Every other tool's `outputSchema` is
  structurally incapable of carrying them (no free-form pass-through of vault objects), and
  contract tests assert that a fixture item full of canary strings yields no canary in any
  non-`get_secret` result.
- **MCP-23** A login address that carries a login, or that looks secret by the value rule of
  MCP-18, MUST NOT be returned whole by any tool but `get_secret`. `login.uris` gives its safe
  part instead (a web address without its login, query and fragment, any other its host and port),
  or leaves it out when that part still looks secret or cannot be told apart. `login.redacted_uris`
  then lists the `get_secret` field of each such address, `login.uri.<n>`, counted from 1 in the
  item's own order; the key is absent when nothing was withheld. `get_secret` reads any address of
  the item by that name, audited. `update_item` replaces the whole list, so a client reads a
  withheld address before it writes the list back. The operator pages draw the same safe part
  (ACT-2, ACT-5).
- **MCP-18** A text custom field whose name looks like it holds a secret is treated as one by
  every tool but `get_secret`: its value is withheld (`value: null`, `redacted: true`) wherever
  an item summary carries custom fields, and `get_item` lists its name under
  `secrets.redacted_text_fields`. A name looks secret when, ignoring case and every
  non-alphanumeric character, it contains `secret`, `password`, `passwd`, `pwd`, `token`,
  `apikey`, `private`, `credential` or `connectionstring`, or has `key`, `keys`, `pat`, `pats`
  or `conn` as a whole word (camel case splits words). A text field is treated the same way,
  whatever its name, when its value embeds a credential: a `key=value` or `key: value` pair
  (connection, PostgreSQL keyword, SAS and query strings, JSON, HTTP headers; a bare value ends
  at whitespace, `;`, `&`, `?` or `,`) whose key looks secret by the rule above, or has `pass`,
  `sig`, `signature`, `sas`, `auth`, `authorization`, `bearer` or `code` as a word, and whose
  value is non-empty once quotes and braces are dropped (a `key=value` pair counts wherever it
  starts, inside another pair's value or after the `#` of a URL included); or an address with a
  password in it (`scheme://user:password@host`, with or without the scheme, whose password may
  hold `;`, `=` and `,`, or
  `user:password@host` and `user/password@host` at the start of the value or after a space, `:`,
  `;`, `=` or `,`); or a PEM or PGP private-key armour line; or a bare token of a shape listed
  below. A value longer than 8,192 characters is withheld unread. Every pattern is bounded so the check is linear in the value's length. This
  applies to trashed items exactly as to live ones. People store secrets in text fields
  (a "Secret Value" or "API Key" created visible), and metadata must never be able to print
  one; ordinary text values such as usernames, hosts and ids stay readable. `get_secret`
  `custom.<name>` still reads the value, audited. The operator pages withhold the same fields
  (ACT-2, ACT-5).

  The bare tokens are a finite list; a token of any other shape is found only by its field's name
  or a label in the value. Each counts only when no letter, digit, `_` or `-` comes before the
  prefix and at least the given number of characters follow it, so the prefix alone, in a
  sentence, in a placeholder or inside a longer word stays readable:

  | Issuer       | Prefix and length                                                                                                                              |
  | ------------ | ---------------------------------------------------------------------------------------------------------------------------------------------- |
  | GitHub       | `ghp_`, `gho_`, `ghu_`, `ghs_`, `ghr_` + 36; `github_pat_` + 40                                                                                |
  | GitLab       | `glpat-`, `gldt-`, `glrt-` + 20                                                                                                                |
  | `sk-` keys   | `sk-` + 32 letters or digits; `sk-proj-`, `sk-svcacct-`, `sk-admin-`, `sk-ant-`, `sk-or-` + 32                                                 |
  | Slack        | `xoxa-`, `xoxb-`, `xoxe-`, `xoxp-`, `xoxr-`, `xoxs-`, `xapp-` + 20                                                                             |
  | AWS          | `AKIA`, `ASIA` + exactly 16 of `A`–`Z` and `2`–`7`                                                                                             |
  | Google       | `AIza` + exactly 35; `GOCSPX-` + exactly 28                                                                                                    |
  | Stripe       | `sk_live_`, `sk_test_`, `rk_live_`, `rk_test_`, `whsec_` + 24                                                                                  |
  | SendGrid     | `SG.` + 22 + `.` + 43                                                                                                                          |
  | Tailscale    | `tskey-api-`, `tskey-auth-`, `tskey-client-`, `tskey-scim-`, `tskey-webhook-` + 20                                                             |
  | HubSpot      | `pat-eu1-`, `pat-na1-` + a UUID                                                                                                                |
  | Shopify      | `shpat_`, `shppa_` + 20                                                                                                                        |
  | Registries   | `npm_` + 36; `pypi-` + 50; `hf_` + 34; `dckr_pat_` + 27                                                                                        |
  | vaultgate    | `vg_ac_`, `vg_at_`, `vg_rt_` + 43                                                                                                              |
  | Any (signed) | A JSON Web Token: three parts, the first two starting `eyJ`, the first decoding to a JSON object with a string `alg`, the signature 16 or more |

- **MCP-10** Tool inputs that may contain a secret (`password` and `totp` in `create_item` and
  `update_item`, and the values in `update_item.set_fields`) are marked and
  excluded from logs and audit payloads.
- **MCP-11** `get_secret` for `totp` returns the current code and its remaining validity, never the
  TOTP seed.
- **MCP-12** Item `notes` count as secret (secure notes are secrets by definition), so notes are
  reachable only through `get_secret`.

## 6.4 Audit

- **MCP-13** Every tool call appends one audit event: timestamp, client id, client name, operator
  id, token id (first 12 hex of the hash), tool, outcome (`ok` | `denied` | `error:<code>`),
  item id if any, field name for `get_secret`, duration in ms, request id, source IP. Never the
  other arguments, and never the results. `move_item_to_collection` and `add_item_to_collection`
  record their item id like `update_item` and `trash_item`, and the collection id in the event's
  details, so the trail shows where an item was shared.
- **MCP-14** Authorization events are audited too: login success/failure, consent granted/denied,
  token issued/refreshed/revoked, client registered, recovery code used, bootstrap consumed.
- **MCP-15** Audit rows are append-only from the application's point of view (no update/delete
  path in code) and retained for `VAULTGATE_AUDIT_RETENTION_DAYS` (default 365).
