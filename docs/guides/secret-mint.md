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

Windmill uses the existing pinned HTTP connector under the dedicated registered
client's live target grant. Register that target through the operator console
and run its check before saving. Grant only the fixed variable paths needed by
the adapters. Do not give ordinary clients generic HTTP access to these paths:
the adapter's decrypted read-back is in-process verification, not a read tool.
Use Windmill's built-in workspace secret storage; external secret backends are
not part of this create-only proof. A missing client or connector is a startup
error. The create endpoint uses an INSERT, so an existing variable is refused.

Templates are single-use across all callers and request keys. To perform another
operation, an operator registers a new exact template and new destination. Do
not recycle template IDs or edit the journal to repeat a write.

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
Never trust a fingerprint supplied by the same unverified endpoint. Encryption
and secret capture happen inside the calling helper, using a pipe; no plaintext
tool argument, command argument, environment export or temporary file is needed.

## Journal and recovery

SQLite migration 9 adds `mint_journal`. A transaction reserves caller/key and
the globally unique template before any sink writes. Every sink has a durable
pre-write checkpoint, an owned object ID when known, a state and a keyed
read-back fingerprint. The fresh fingerprint key is never persisted, preventing
offline guessing of imported values. Returned fingerprints compare the sinks
within that operation; they are not reusable secret digests.

An exact replay returns the checkpoint, without writing again. Changed payloads
with the same key fail. A recovered running operation becomes uncertain. Failed
read-back, timeout or an unconfirmed write never retries or deletes an object.
The remaining sinks stay pending and the journal retains all known IDs. A
failure audit event and `mint_requires_attention` log signal reconciliation.

The operator examines only the objects this operation created, verifies their
ownership and completes the owning disposal procedure. Vault trash is a soft
delete; verified permanent purge is a separate operation. Uncertain objects are
never claimed disposed merely because no ID was returned.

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
