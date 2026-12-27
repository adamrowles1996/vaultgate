# Credential relay

The credential relay lets programs on **tagged nodes of your Tailscale tailnet** read the secrets
you choose, through the same API a local `bw serve` offers. A script that already reads its
database password from `bw serve` on `127.0.0.1:8087` reads it from the relay by changing one URL,
and the machine it runs on needs no vault login of its own.

Normative detail: [spec 15](../spec/15-credential-relay.md). Why it exists and what it trades
away: [ADR 0009](../adr/0009-tailnet-credential-relay.md).

## Before you enable it

The relay hands secret values out. Prefer an [action](actions.md) wherever the work can be
expressed as one, because then nothing leaves vaultgate at all. Use the relay for programs that
must hold the value themselves, on machines you are content to trust with every secret in its
scope.

Enabling it extends this trust: **every in-scope secret, in plaintext, to any process on any node
that carries one of the tags you list.** Keep the scope to the items those programs need, and keep
the tag to the nodes that run them.

## Requirements

- The [Debian or Ubuntu install](install-linux.md) (systemd). The relay must see each caller's
  tailnet address, so it shares the host's network; in a container behind a published port every
  caller appears as the bridge's address and is refused.
- Tailscale on the vaultgate host, joined to the tailnet. The relay asks the local daemon who
  each caller is over its LocalAPI socket (`/var/run/tailscale/tailscaled.sock` by default), which
  any local user may read.
- An organisation collection for the items in scope, or the items' ids.

## 1. Prepare the tailnet

Give the callers a tag of their own, owned by you alone, and let it reach the vaultgate host on the
relay's port only. In the tailnet policy file:

```json
{
  "tagOwners": { "tag:sandbox": ["autogroup:admin"] },
  "grants": [{ "src": ["tag:sandbox"], "dst": ["tag:vaultgate"], "ip": ["tcp:8087"] }]
}
```

Join the callers with **ephemeral, pre-authorised** keys or an OAuth client that assigns that tag,
so a node disappears when its machine does. Anyone who can create a node with the tag is an
admitted caller, so treat the key like a credential.

The relay never admits a subnet router or an exit node, even one carrying the tag: devices behind
it reach the tailnet under its identity, so admitting it would admit them. Give routers a tag of
their own; a router that carries the callers' tag is refused, and the audit log says `router`.

## 2. Choose the scope

Create a collection in your organisation (for example _Relay_), add only the items the callers
need, and note its id: it is the `collectionId` in the web vault's address bar when the collection
is open. An item can sit in several collections, so adding it to this one changes nothing else.
You can also list individual items by id.

Items in a personal vault belong to no collection, so a collection scope cannot reach them. To
serve the whole vault, personal items included, set `VAULTGATE_RELAY_ALL_ITEMS=true` instead of
listing collections or ids. It is the widest scope there is: every admitted node can then read
every login and secure note, and start-up logs a warning saying so.

The relay answers logins and secure notes that are not in the trash. Everything else is answered
exactly as an item that does not exist, so a caller cannot learn what lies outside the scope.

## 3. Configure vaultgate

Add to `/etc/vaultgate/vaultgate.env`, using the host's tailnet address (`tailscale ip -4`):

```sh
VAULTGATE_RELAY_LISTEN=100.64.0.10:8087
VAULTGATE_RELAY_TAGS=tag:sandbox
VAULTGATE_RELAY_COLLECTIONS=00000000-0000-0000-0000-000000000000
#VAULTGATE_RELAY_ITEMS=
#VAULTGATE_RELAY_TAILSCALE_SOCKET=/var/run/tailscale/tailscaled.sock
```

Then `sudo systemctl restart vaultgate`. The log shows `credential relay listening`. If the
tailnet interface is not up yet, it shows `credential relay could not listen; retrying` and tries
again every 10 seconds; the rest of vaultgate is unaffected.

## 4. Verify

From a tagged node:

```sh
curl -s http://100.64.0.10:8087/status
# {"success":true,"data":{"object":"template","template":{…,"status":"unlocked"}}}
curl -s http://100.64.0.10:8087/object/username/<item id>
```

From any other node the answer is `403` `Forbidden.`, and so is a request that sends an `Origin`
header or addresses the relay by a name instead of its address. Each request appears in the
audit log in category `relay` (`vaultgate audit export`), with the caller's node name.

## Clients

Any client of `bw serve`'s read API works. Point it at `http://<address>:<port>` and drop any
unlock step: the relay has no `/unlock` and never needs one. Lookups take an item id or the
item's whole name, ignoring case. This is stricter than `bw serve`, which answers a lone match
whatever it is called: part of a name, a username or an address is `Not found.` here, so a script
never receives another item's secret. Two items of the same name report
`More than one result was found.`; use the id. To search, use the list route. TOTP seeds are never returned; the `totp`
route answers the current code.

## Access tokens for `/mcp`

An agent sandbox on the tailnet can also use vaultgate's MCP endpoint directly, without a client
that holds an OAuth grant for it. Set `VAULTGATE_RELAY_MCP_CLIENT` to the `client_id` of a client
you have already connected and approved (the Agents page lists them), and restart. An admitted
node then asks for a token:

```sh
curl -s -X POST http://<address>:<port>/mcp/token
# {"success":true,"data":{"object":"token","access_token":"vg_at_…","token_type":"Bearer",
#  "expires_in":3600,"scope":"vault:read …","resource":"https://vault.example.com/mcp"}}
```

and sends it as `Authorization: Bearer …` to `/mcp`. What it gets:

- **An ordinary access token**, the same as the token endpoint issues: one hour, stored only as a
  hash, bound to this deployment. Ask again before it expires; there is no refresh token, so
  nothing rotates and any number of sandboxes can hold tokens at once (RELAY-14).
- **Every tool, within your controls.** The token carries every scope vaultgate has, so the whole
  tool surface is available and a tool added in a later release needs nothing from you; the
  scopes you have switched off (`VAULTGATE_ENABLE_WRITE_SCOPE`, the connector switches) stay off,
  and every action stays bound by the client's target grants, read-only ceilings and target
  policy. It is recorded against the client, so the Agents page shows its use (RELAY-15).
- **Revocation.** Revoking the client's consent on the Agents page ends every relay token at
  once; `/oauth/revoke` ends one. Until the client is approved again the route answers `503`
  `No consent to issue under.`
- **Audit.** Each issue records `relay.mcp_token` and `token_issued` with the node name and the
  token's prefix, which is also the prefix on every `/mcp` call the token makes (RELAY-16).

This extends what the relay already trusts its nodes with: a node that can read your secrets can
now also act as that client. Choose the client, and its grants, with that in mind; a dedicated
client with only the grants your sandboxes need is the narrowest choice.

## Caller tokens: keeping other local users out

The relay knows nodes, not processes. When a sandbox runs your agent as one Unix user and
untrusted code (a pull request's test runner and every package it installs) as another, both
reach the relay as the same node. A caller token keeps the second out without narrowing the
first (spec 15.7a, RELAY-30 to RELAY-33).

```sh
VAULTGATE_RELAY_CALLER_TOKEN_MODE=off            # off | log-only | enforce
#VAULTGATE_RELAY_CALLER_TOKENS_FILE=/var/lib/vaultgate/relay-caller-tokens.json
#VAULTGATE_RELAY_CALLER_TOKEN_TTL_DAYS=30
```

On the node, the agent asks for the token **before any untrusted code runs**, keeps it in a file
only its own user can read (mode 0600), and sends it on every request:

```sh
curl -s -X POST http://<address>:<port>/caller-token
# {"success":true,"data":{"object":"caller_token","token":"vg_rc_…","nodeId":"n…"}}
curl -s -H "X-Vaultgate-Caller-Token: vg_rc_…" http://<address>:<port>/status
```

The token is answered once. A second ask from the same node, whoever makes it, is `409`
`Caller token already issued.`: an agent that sees `409` at start-up has lost the race to
something else on its node and should stop, not carry on without the token. Once a node has a
token, `enforce` refuses every request from it that lacks the token, `/mcp/token` included; a node
that never asked is served as before. The store holds only hashes, is written by atomic rename
and needs no database migration.

Roll out in steps, each one reversible by setting the mode back to `off` and restarting:

1. Deploy with the mode `off` (the default): nothing changes.
2. Set `log-only` and restart. `POST /caller-token` now exists; requests that `enforce` would
   refuse are audited as `relay.caller_token_would_deny` and logged as
   `relay caller token alert`, and still answered.
3. Update the clients to mint at start-up and send the header. Wait until
   `relay.caller_token_would_deny` stops appearing for the agents' own traffic.
4. Set `enforce` and restart. Watch `relay.denied` with reasons `caller_token_missing`,
   `caller_token_invalid` and `caller_token_store_unavailable`.

A fleet host whose StableID outlives a token (a long-lived machine, or one whose agent lost its
copy) is reset by the operator, under the same configuration as the server and as the service's
own user, so the rewritten store stays readable by the service:

```sh
node dist/cli.js relay reset-caller-token <StableID>
```

The next mint for that node then succeeds. Bindings older than
`VAULTGATE_RELAY_CALLER_TOKEN_TTL_DAYS` lapse on their own. What a caller token cannot do: code
running as the agent's own user can read its copy, root on the node defeats it, and whatever runs
before the agent's mint wins it (threat model T60).

If a mint keeps answering `503` and the reset command keeps failing, a process that stopped halfway
may have left `<store>.lock` behind: check that nothing is using it, then remove that directory.
Nodes that already hold a token are not affected.

### A first start, or a lost store

The first mint also leaves an empty file, `relay-caller-tokens.created`, in the data directory. It
is how the relay tells a store that never existed from one that has gone missing. When vaultgate
starts with the mode `log-only` or `enforce`, it puts that file back if the store is there, or if
the audit trail records a caller token as issued. A database restored without the store is
therefore not taken for a first start.

To see which you have, look for both files. If you set `VAULTGATE_RELAY_CALLER_TOKENS_FILE`, look
for the store there instead; `relay-caller-tokens.created` is always in the data directory.

```sh
sudo ls -l /var/lib/vaultgate/relay-caller-tokens.json /var/lib/vaultgate/relay-caller-tokens.created
```

| Store   | `.created` | What it means                                           | What `enforce` does                                                                                     |
| ------- | ---------- | ------------------------------------------------------- | ------------------------------------------------------------------------------------------------------- |
| missing | missing    | A first start: no token is on record                    | Serves every node; each is audited once as `relay.caller_token_unbound`                                 |
| present | present    | Normal running                                          | Refuses a node that has a token and does not send it                                                    |
| present | missing    | A store put back by hand; restart to get the other file | The same as normal running                                                                              |
| missing | present    | A lost store                                            | Refuses every node that has a StableID, with `relay.denied` and reason `caller_token_store_unavailable` |

If the directory of either file is missing, that is a lost store too, even with neither file there:
`enforce` refuses every node that has a StableID until the directory is back or the setting is
corrected.

If vaultgate cannot check for the files or read the audit trail when it starts, it logs `relay caller
token store could not be checked` and treats a missing store as lost until it is restarted. So does
a running vaultgate whose files are both deleted: it refuses, although neither file is there.

A store is lost when it was deleted, when its volume is not mounted, when only the database was
restored, or when `VAULTGATE_RELAY_CALLER_TOKENS_FILE` was changed without moving the file. A
process that stopped during the very first mint looks the same, with `<store>.lock` left behind.

Put the store back from a backup, mount its volume or correct the setting: the relay reads the
store again on the next request, and only a changed setting needs a restart. If there is nothing to
put back, start again with an empty store, as the service's own user, after removing any abandoned
`<store>.lock` as above:

```sh
sudo -u vaultgate sh -c 'umask 077; printf "%s" "{\"version\":1,\"tokens\":[]}" \
  > /var/lib/vaultgate/relay-caller-tokens.json'
```

In Docker, from the host, with the volume's name as `docker volume ls` shows it (Compose puts the
project's name in front, such as `vaultgate_vaultgate-data`):

```sh
docker run --rm -u 10001 -v <volume>:/data alpine \
  sh -c 'umask 077; printf "%s" "{\"version\":1,\"tokens\":[]}" > /data/relay-caller-tokens.json'
```

Every node is then served without a token until it mints, and whatever asks first on a node wins,
so do it only when no untrusted code is running on your nodes, and have each agent mint at once.
Removing `relay-caller-tokens.created` instead is not enough: the next start puts it back.

One case cannot be told from a first start: vaultgate starts with both files gone and an audit
trail that has no record of a token, because the database is gone too, was backed up before the
first token was issued, no longer keeps events that old, or could not be written at the time. [Back the store up with the database](backup-and-restore.md).

A node listed below is never served without its token in any of these states. If the store is lost
it is refused until its token is back on record, and it cannot mint while it is listed: take it off
the list, mint, then list it again, as described below.

### Nodes that must always present a token

A long-lived node whose programs all send the token can be listed, so that the relay never serves
it without one (RELAY-33):

```sh
VAULTGATE_RELAY_CALLER_TOKEN_REQUIRED_NODES=<StableID>,<StableID>
```

The list applies in `log-only` as well as `enforce`. It changes nothing for a node that is not on
it, unless Tailscale gives the relay no StableID for that node (step 3). A listed node's
token does not lapse, and `POST /caller-token` is refused for it, so do this in order:

1. With the node not yet listed, mint its token and give it to every program that calls the relay.
2. Wait until neither `relay.caller_token_would_deny` nor `relay.caller_token_unbound` appears for
   the node. The second, recorded once after each restart, means it has no token on record, and
   listing it would refuse everything it sends. List it before its token reaches `VAULTGATE_RELAY_CALLER_TOKEN_TTL_DAYS`.
3. Add its StableID to the list and restart. Check that a request from the node without the token
   is refused: a mistyped entry protects nothing. Watch `relay.denied` for `caller_token_missing`,
   `caller_token_invalid`, `caller_token_required` (no token on record),
   `caller_token_mint_closed` and `caller_token_node_unknown` (Tailscale gave the peer no StableID,
   which is refused while the list names any node).

To replace a listed node's token, take the node off the list and restart, reset its binding, mint
again, then put it back.

To undo the listing, take the node off the list and restart. Its token's age counts again from then
on: one older than `VAULTGATE_RELAY_CALLER_TOKEN_TTL_DAYS` lapses at once, so the node is served
without a token and the next asker can mint one.

A node that joins the tailnet again gets a new StableID, which has to be listed in place of the old
one.

## Operating it

- **Remove an item from the scope** by taking it out of the collection. The relay sees the
  change at the vault's next sync (`VAULTGATE_BW_SYNC_INTERVAL`, or **Sync now** on the Vault page).
- **Switch the relay off** by removing `VAULTGATE_RELAY_LISTEN` and restarting; remove only
  `VAULTGATE_RELAY_MCP_CLIENT` to stop issuing `/mcp` tokens while keeping the relay.
- **Shut out one node** by removing it, or its tag, in the Tailscale admin console; the relay
  refuses it from its next request.
- Each node may make 300 requests a minute; past that the relay answers `429` with `Retry-After`.
