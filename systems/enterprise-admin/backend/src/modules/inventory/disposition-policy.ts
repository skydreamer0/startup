import { AppError } from '../../lib/errors';
import type { CommandScope, CommandTransaction } from '../../platform/commands/unit-of-work';
import { activePolicy, policyOffice } from '../store-policy/public';

// Enforce the same current policy for a new disposition, replay and lookup.
export async function requireDispositionOffice(tx: CommandTransaction, scope: CommandScope) {
  if (!await activePolicy(tx, scope) || !await policyOffice(tx, scope)) {
    throw new AppError(403, '實物處置須由門市主管核實');
  }
}
