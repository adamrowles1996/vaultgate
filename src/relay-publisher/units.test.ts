// cspell:words oneshot
import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const unit = (name: string) => readFileSync(`deploy/systemd/${name}`, 'utf8');

describe('root-only publisher units', () => {
  it('confines a root oneshot to one writable public directory without credentials or network', () => {
    const service = unit('relay-registration-publish.service');
    for (const line of [
      'Type=oneshot',
      'User=root',
      'Group=vaultgate',
      'PrivateNetwork=yes',
      'NoNewPrivileges=yes',
      'ProtectSystem=strict',
      'ReadWritePaths=/var/lib/relay-registrar-public',
      'ReadOnlyPaths=/var/lib/relay-registrar-stage',
      'CapabilityBoundingSet=CAP_DAC_READ_SEARCH',
      'AmbientCapabilities=',
      'IPAddressDeny=any',
      'SystemCallFilter=~@network-io',
      'UMask=0077',
    ])
      expect(service.split('\n')).toContain(line);
    expect(service).not.toContain('EnvironmentFile=');
    expect(service).not.toContain('ExecStartPre=');
    expect(service).not.toContain('Restart=always');
    expect(service).toContain(
      'InaccessiblePaths=-/etc/vaultgate -/var/lib/vaultgate -/etc/relay-registrar -/var/lib/relay-registrar',
    );
  });

  it('watches registrar atomic replacement and withdrawal, without giving it root execution rights', () => {
    const path = unit('relay-registration-publish.path');
    expect(path).toContain('PathChanged=/var/lib/relay-registrar-stage');
    expect(path).toContain('PathChanged=/var/lib/relay-registrar-stage/registrations.json');
    expect(path).toContain('Unit=relay-registration-publish.service');
    expect(unit('vaultgate.service')).toContain('User=vaultgate');
  });
});
