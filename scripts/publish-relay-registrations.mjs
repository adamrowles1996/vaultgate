/**
RELAY-19: trusted operator entrypoint; requires Node 26 type stripping.
*/
import { publishRelayRegistrations } from '../src/auth/relay-registration-publisher.ts';

const arguments_ = process.argv.slice(2);
if (arguments_.length === 2) {
  try {
    publishRelayRegistrations(arguments_[0], arguments_[1]);
  } catch {
    process.stderr.write('Relay registration publication failed.\n');
    process.exitCode = 1;
  }
} else {
  process.stderr.write(
    'Usage: node scripts/publish-relay-registrations.mjs <candidate> <destination>\n',
  );
  process.exitCode = 1;
}
