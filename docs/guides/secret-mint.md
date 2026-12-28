# One-shot secret minting

This private relay extension creates new objects without putting secret values
in MCP arguments or tool output. It never replaces, resets, revokes or rotates
an existing credential. It is disabled by default.

## Operator registration

Enable the existing relay and deployment write switch. Set
`VAULTGATE_MINT_REGISTRY_FILE` to an absolute operator-owned JSON file that is
not writable by a group or other users. Symlinks, non-regular files and files
larger than 64 KiB are refused at startup. The registry contains fixed objects,
not caller-controlled destinations:

```json
{
  "clientId": "dedicated-mint-client",
  "templates": [
    {
      "id": "owned-disposable-test",
      "callers": ["nRegisteredStableNode"],
      "sinks": [
        {
          "id": "vault-copy",
          "kind": "vault",
          "organizationId": "00000000-0000-4000-8000-000000000001",
          "collectionId": "00000000-0000-4000-8000-000000000002",
          "name": "owned-disposable-mint-test",
          "field": "password"
        },
        {
          "id": "variable-copy",
          "kind": "windmill",
          "target": "mint-variable-target",
          "workspace": "test",
          "path": "f/mint/owned_disposable_test"
        }
      ]
    }
  ]
}
```

Use the Tailscale LocalAPI `Node.StableID`, not a reusable DNS name. Relay tags
and network admission still apply, but only the explicit node grant allows a
write. The vault collection must belong to the declared organisation and that
organisation must be in `VAULTGATE_WRITE_ORGANIZATIONS`. Fields are password,
notes, or an exact hidden-field name. All fields are written in the create.

The relay's [node registration policy](../relay-registrations.md) runs before
mint authorization. Mint enables only when relay registration mode is `enforce`,
so the node must also have an unexpired relay registration. That registration
does not grant a mint template: the template's caller list remains required.

The template caller list is the mint grant. Relay registration collection/item
scopes govern reading existing vault items; they do not describe creation of
new objects. Mint instead uses the template's exact new-object coordinates,
write organisation checks and dedicated HTTP target grants. Any other mode,
including log-only, unset or unreadable, leaves mint unavailable with reason
`mint_registration_not_enforced`, using the fixed failure behavior below.
Enforcement remains a pre-install condition for VM130. A scoped relay
registration never grants access to a mint template on its own.

Windmill uses the existing pinned HTTP connector under the dedicated registered
client's live target grant. Register that target through the operator console
and run its check before saving. Grant only the fixed variable paths needed by
the adapters. Do not give ordinary clients generic HTTP access to these paths:
the adapter's decrypted read-back is in-process verification, not a read tool.
Startup pins the target ID, revision and base URL; each request checks that pin
and the current grant, so edits and revocation stop later calls.

The reviewed Windmill versions are `CE v1.855.1`, `EE v1.855.1`,
`CE v1.915.0` and `CE v1.921.1`. The adapter refuses every other version before any write.
The policy must allow `GET /version`, the fixed
existence and read-back paths, `POST /w/<workspace>/variables/encrypt` with
`content-type: application/json`, and the create path with
`already_encrypted=true`. The adapter encrypts in-process through that workspace
endpoint, then inserts only the returned ciphertext. This skips external secret
backend writes and cannot overwrite an existing variable's metadata. Complete
read-back requires database-backed storage. A missing client, connector or live
write grant disables mint at startup. The reviewed provider source defines this
contract for [v1.855.1](https://github.com/windmill-labs/windmill/blob/v1.855.1/backend/windmill-store/src/variables.rs#L643-L755)
and [CE v1.915.0](https://github.com/windmill-labs/windmill/blob/v1.915.0/backend/windmill-store/src/variables.rs).
The variable, resource and secret-backend sources in
[CE v1.921.1](https://github.com/windmill-labs/windmill/blob/v1.921.1/backend/windmill-store/src/variables.rs)
are unchanged from CE v1.915.0.
A provider upgrade requires another compatibility review.
Before installation, prove the target workspace uses database-native secret
storage and run a disposable encrypt/create/read-back canary against its pinned
version. Fixture tests alone do not prove `already_encrypted=true` on a target.
The fixed resource-existence path is also checked before creation; a resource
already using the variable path makes the operation refuse without writing.

Templates are single-use across all callers and request keys. To perform another
operation, an operator registers a new exact template and new destination. Do
not recycle template IDs or edit the journal to repeat a write.

The registry is read once, at startup, so a new template takes effect only after
a restart. A caller is one exact Tailscale node: an ephemeral node gets a new
StableID each time it joins and needs a new template entry. One operation writes
one value to new objects. It cannot fill two fields of one item with different
values or change an existing item.

Any mint initialization failure, including a journal open failure, leaves MCP,
actions and the credential relay available. After normal relay admission,
`/mint` and every `/mint/*` route return fixed `503 {"code":"mint_unavailable"}`.
Startup records one `relay.mint_unavailable` audit event and one error, with
no exception text or registry contents. Fix the operator configuration before
restarting to enable mint; an absent registry retains the normal 404 behavior.

## Protocol

The following JSON routes have no `bw serve` envelope and answer with
`Cache-Control: no-store`:

- `GET /mint/key` returns `kid` and `publicKeyPem` only to a granted node.
- `POST /mint` takes `{template,idempotencyKey,mode:"generate"}` or
  `{template,idempotencyKey,mode:"sealed",sealed:{kid,wrappedKey,iv,ciphertext,tag}}`.
- `GET /mint/status/:template/:idempotencyKey` returns the recorded status.

IDs are restricted strings; request keys are 16–128 URL-safe characters. The
body is limited to 8192 bytes, decrypted text to 4096 bytes. Sealed values must
be non-empty UTF-8 without NUL. A 3072-bit RSA-OAEP key with SHA-256 wraps a
32-byte AES key. AES-256-GCM uses a 12-byte IV and 16-byte tag. Binary fields use
canonical unpadded base64url. The UTF-8 associated data is:

```text
vaultgate-mint-v1
<template>
<idempotencyKey>
<kid>
```

No trailing newline is included. The key ID also binds the admitted node.
Independently provision and verify the public key's SPKI SHA-256 fingerprint
before importing a captured value. The key pair is ephemeral: after restart,
obtain its new public fingerprint through the trusted deployment channel.
Startup emits only that public fingerprint in the service log message
`mint envelope public key ready`, under `keyFingerprint`.
Never trust a fingerprint supplied by the same unverified endpoint. Encryption
and secret capture happen inside the calling helper, using a pipe; no plaintext
tool argument, command argument, environment export or temporary file is needed.

Buffer zeroing is best-effort. Provider calls and read-back also use JavaScript
strings, which cannot be reliably erased and may survive until garbage
collection. This implementation does not promise complete memory erasure.

## Journal and recovery

The separate `mint-journal.sqlite` uses FULL synchronous durability and private
file permissions; it leaves the core database schema unchanged. A transaction
reserves caller/key and the globally unique template before any sink writes. Every sink has a durable
pre-write checkpoint, an owned object ID when known, a state and a keyed
read-back fingerprint. The fresh fingerprint key is never persisted, preventing
offline guessing of imported values. Returned fingerprints compare the sinks
within that operation; they are not reusable secret digests.

An exact replay returns the checkpoint, without writing again. Changed payloads
with the same key fail. A recovered running operation becomes uncertain. Failed
read-back, timeout or an unconfirmed write never retries or deletes an object.
The remaining sinks stay pending and the journal retains all known IDs. A
failure audit event and `mint_requires_attention` log signal reconciliation.
Even a partial multi-sink failure consumes the single-use template. Reconcile
the recorded objects before registering a new template with new destinations;
never replay the remaining writes by editing or removing the journal claim.
Startup also reports the aggregate count of unfinished or uncertain operations,
including those whose templates have been retired. The private journal retains
the original sink coordinates and target pins; caller receipts omit them.

The operator examines only the objects this operation created, verifies their
ownership and completes the owning disposal procedure. Vault trash is a soft
delete; verified permanent purge is a separate operation. Uncertain objects are
never claimed disposed merely because no ID was returned.

For a disposable Windmill canary, reserve a random, exclusive test path. Check
both variable and resource absence before creation. Immediately before teardown,
recheck resource absence and the pinned runtime version. The reviewed CE build
uses database-native secret storage. EE teardown additionally needs positive,
secret-free evidence that its backend is database-native; never fetch the raw
global backend settings into a tool response. Stop if either proof is missing.
Windmill's delete endpoint also deletes same-path resources and drafts, and can
invoke an external backend's delete operation. Delete only the recorded owned
test variable once these guards pass, then verify variable and resource absence.
Windmill's metadata trash is distinct from verified permanent vault disposal.

Include this journal and its WAL in consistent backups. Disabling mint routes
or rolling back server binaries never permits restoring an older journal once
a mint write may have landed; retain its checkpoints and reconcile forward.

## Proof boundaries

Unit adapters cover vault password, notes and hidden fields; Windmill create
and decrypted read-back; template containment, grants, size and replay limits;
cryptographic binding; and partial failures, crashes and secret-free trails.
Tests use synthetic values and do not establish a deployment's live access.

Azure's documented Web Apps and Static Sites settings APIs replace a whole
map without a documented create-only condition. Azure registry entries are
refused before work begins until a provider adapter can guarantee the new-only
contract. Azure fake-adapter tests prove journal behaviour only. Tenant-token
hashing is excluded from server SQL and needs its owning in-process routine;
this release provides no tenant-token mint adapter. Never mark a multi-sink
fallback row resolved on this fixture evidence.
