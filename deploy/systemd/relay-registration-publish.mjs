// Root-owned release entrypoint; no arguments or environment configure its paths.
import { publishSnapshot } from '../../dist/relay-publisher/publish.js';

try {
  publishSnapshot();
} catch {
  process.stderr.write('Relay snapshot publication failed.\n');
  process.exitCode = 1;
}
