import { closeSync, constants, fstatSync, openSync } from 'node:fs';

const DIRECTORY_FLAGS = constants.O_RDONLY | constants.O_DIRECTORY | constants.O_NOFOLLOW;

/**
All subsequent operations stay relative to an already opened directory.
*/
export function descriptorPath(fd: number, name: string): string {
  return `/proc/self/fd/${fd}/${name}`;
}

function checkDirectory(fd: number, role: 'ancestor' | 'staging' | 'destination'): void {
  const info = fstatSync(fd);
  const mode = info.mode & 0o7777;
  const isValid =
    role === 'staging'
      ? info.uid !== 0 && mode === 0o700
      : info.uid === 0 &&
        (role === 'destination'
          ? info.gid === process.getgid?.() && mode === 0o750
          : (mode & 0o022) === 0);
  if (!isValid || !info.isDirectory()) throw new Error('Invalid publisher directory.');
}

/**
Reject symlinks at every component, including during directory replacement.
*/
export function openDirectory(path: string, role: 'staging' | 'destination'): number {
  const parts = path.split('/').slice(1);
  if (!path.startsWith('/') || parts.some((part) => ['', '.', '..'].includes(part))) {
    throw new Error('Invalid publisher directory.');
  }
  let fd = openSync('/', DIRECTORY_FLAGS);
  try {
    checkDirectory(fd, 'ancestor');
    for (const [index, part] of parts.entries()) {
      const next = openSync(descriptorPath(fd, part), DIRECTORY_FLAGS);
      closeSync(fd);
      fd = next;
      checkDirectory(fd, index === parts.length - 1 ? role : 'ancestor');
    }
    return fd;
  } catch (error) {
    closeSync(fd);
    throw error;
  }
}
