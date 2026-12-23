<!-- cspell:words oneshot polkit -->

# Relay audit publisher pre-install packet

Proposed for the next planned Vaultgate release only. Nothing here installs,
enables or starts a unit. This supersedes the root-registrar prerequisite in
PR #216 comment 7905024046. Log-only mode and all registrar/dispatcher activation
blocks stay in place. Enforcement and live registration remain separate work.

## Privilege separation

The long-running registrar keeps its own non-root account, private state and
private credentials. It writes **only the manifest** into a separate staging
directory, using atomic replacement and withdrawal on invalidation. No state,
nonce, key, credential, lock or delivery file belongs in this directory.

The fixed root entrypoint is
`/opt/vaultgate/current/deploy/systemd/relay-registration-publish.mjs`; its only
imports are the built publisher and the existing consumer parser. The release
archive already includes `deploy/`, `dist/` and production dependencies. Before
installation, verify the executable, entrypoint, imports, dependencies and every
release-path parent are root-owned, non-symlinked and not group/other writable.
The deployment's existing `current` release symlink must be root-controlled.

`relay-registration-publish.path` watches both the staging directory and its
manifest for replacement and deletion. It starts the root oneshot; the registrar
gets no sudo/polkit rule, root command, root-writable path or service-management
permission. systemd serializes the oneshot. The service has no environment file,
no credentials, no network, a strict read-only filesystem and only the public
directory in `ReadWritePaths`. Its sole capability, `CAP_DAC_READ_SEARCH`, lets it
read the non-root 0700/0600 staging tree; it cannot bypass write permissions.
The primary group is vaultgate, so new root-owned files already have the correct
group. No chown capability, privileged long-running process or chown-after-rename
window is needed. Service hardening does not change any agent's access.

Every directory component is opened with `O_DIRECTORY|O_NOFOLLOW`, checked by
descriptor and retained until the next component is opened. Operations below a
validated directory use `/proc/self/fd/`, so directory renames cannot redirect
them. All ancestors must be root-owned and not group/other writable. The input
directory must be non-root-owned 0700. Its file must be regular, single-link,
same-owner 0600 and at most 1 MiB, opened `O_NOFOLLOW|O_NONBLOCK`. Reads remain
bounded if the file grows. UTF-8 decoding is fatal on malformed bytes.

The root step re-parses the entire document through `parseRegistrations`, the
consumer's strict version-1 schema: at most 1,000 unique nodes, bounded node/session
strings, positive safe-integer expiry and no unknown fields. It additionally
requires every record to have `access: "full"`. It preserves expiry, including
expired records; the consumer independently refuses expired attribution. It never
renews, issues or expands a registration. No scoped/item/collection fields pass.

The publisher writes canonical JSON to an exclusive random 0600 file in the
validated public directory, changes it to 0640, syncs it, atomically renames it
and syncs the directory. Invalid/missing input or publication failure withdraws
the public filename and syncs the directory. Unsuccessful withdrawal is an error,
never success; the fixed journal message contains no path or snapshot bytes.
This is audit attribution only: a missing file preserves rc.41 log-only access.

## Exact proposed paths and configuration

| Path                              | Owner                           | Mode |
| --------------------------------- | ------------------------------- | ---- |
| `/`, `/var`, `/var/lib`           | root:root                       | 0755 |
| `/var/lib/relay-registrar-stage`  | relay-registrar:relay-registrar | 0700 |
| staging `registrations.json`      | relay-registrar:relay-registrar | 0600 |
| `/var/lib/relay-registrar-public` | root:vaultgate                  | 0750 |
| public `registrations.json`       | root:vaultgate                  | 0640 |
| `/etc/vaultgate/vaultgate.env`    | root:root                       | 0600 |
| unit/drop-in files                | root:root                       | 0644 |
| systemd unit/drop-in parents      | root:root                       | 0755 |

Resolve and verify live account IDs at the planned release; do not assume IDs
from earlier observations. The registrar must remain `User=relay-registrar`,
`Group=relay-registrar`; the consumer remains `User=vaultgate`, `Group=vaultgate`.
The publisher's exact units are checked in under `deploy/systemd/`. No installer
change enables them. Its inaccessible paths include the registrar's private
state/config and Vaultgate's state/config. Review the actual credential paths
against this list before any provisioning; isolate additional paths if necessary.

Preserve unrelated environment lines. The proposed consumer lines are:

```ini
VAULTGATE_RELAY_REGISTRATION_MODE=log-only
VAULTGATE_RELAY_REGISTRATIONS_FILE=/var/lib/relay-registrar-public/registrations.json
```

Keep `EnvironmentFile=/etc/vaultgate/vaultgate.env` on `vaultgate.service`. The
proposed `/etc/systemd/system/vaultgate.service.d/relay-registration-audit.conf` is:

```ini
[Service]
ReadOnlyPaths=-/var/lib/relay-registrar-public
```

Mount the directory, never a single-file inode. The optional prefix preserves
startup when attribution is absent. No enforcement variable changes.

## Release prerequisites, read-back and rollback

Jake must read the exact new head, units, script and this packet before
provisioning. A reviewed registrar-side integration must emit the separate
0700/0600 credential-free staging snapshot and withdraw it on invalidation.
Do not point the publisher at the registrar's private state directory. The
existing shared-store 0750/0640 configuration is not this staging contract;
do not relax private-store ownership checks or run that store as root.

The path trigger is asynchronous: a withdrawal/replacement can coalesce and an
older snapshot may remain until the oneshot runs or its original expiry passes.
It is never an enforcement/revocation barrier. Proving crash-safe grant revocation
and the original activation conditions remains a separate blocked prerequisite.
There is no claim of live service hardening, condition clearance or registration.

Before the planned release, save the complete env, prior drop-in or its absence,
units, release symlink targets and prior snapshot in a root-only backup. Never
print secret-bearing env. Use the normal Vaultgate upgrade transaction, its own
controlled handover/restart and its detached rollback procedure. No standalone
restart is authorized. Preserve the previous service until that handover.

At the release, verify root ownership/modes and no symlinks on data paths, the
root-controlled code chain, effective non-root registrar/consumer, effective
publisher hardening/capabilities and no credential mounts. In an isolated fixture,
prove atomic publication, invalid/deleted input withdrawal, network denial and
private credential denial under the actual unit. Start the oneshot once to
reconcile any old public copy before starting its path watcher. Verify current
release SHA, log-only config, health/readiness, fixed missing-file warning and
unchanged relay access. A real registered read must produce matching
nodeId/sessionId/aiSession audit fields. Correlated live audit stays **UNPROVED**
until those post-release rows are read.

If upgrade/read-back fails, stop the new watcher/oneshot within the release
rollback, restore saved env/drop-in/units or absence and prior release targets,
then use only the release rollback's daemon-reload/restart and recheck readiness
and log-only relay access. Do not delete a live bind-mount point or switch to
enforce. Restore an old snapshot only while its unmodified expiry and the old
configuration are still valid; otherwise leave audit attribution absent.
