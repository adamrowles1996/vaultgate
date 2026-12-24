/**
 * Which custom fields are secret in all but name (MCP-18): the one rule the metadata tools and
 * the operator pages share, so a value one withholds is never drawn by the other.
 */
import { isSecretLookingName } from './secret-names.ts';
import { isSecretLookingValue } from './secret-values.ts';

import type { CustomFieldSummary } from './client.ts';

/**
True when a custom field's value is withheld because it is a text field whose name or value looks
secret, as a hidden field's value always is.
*/
export function isRedactedField(field: CustomFieldSummary): boolean {
  return (
    field.kind === 'text' &&
    (isSecretLookingName(field.name) || (field.value !== null && isSecretLookingValue(field.value)))
  );
}
