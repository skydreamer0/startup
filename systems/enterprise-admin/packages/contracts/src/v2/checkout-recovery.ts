import { parseCommandId } from '../common/command-metadata';

// New clients can query a pre-upgrade intent against both old and new v1 servers.
// The adapter has no writer and never serializes or hashes the original payload.
export function checkoutRecoveryPathV2(intent: { resultVersion: number; commandId: string }): string {
  if (intent.resultVersion !== 1 || typeof intent.commandId !== 'string') {
    throw new Error('Unsupported stored checkout result version');
  }
  const id = parseCommandId(intent.commandId.toLowerCase());
  return '/pos/checkout-commands/' + id;
}
