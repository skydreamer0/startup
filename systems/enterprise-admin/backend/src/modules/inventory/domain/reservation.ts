export type ReservationState = {
  revision: number;
  remaining: number;
  delivered: number;
  expiresAt: Date;
};
export type Transition =
  | { action: 'RENEW'; expiresAt: Date }
  | { action: 'RELEASE' | 'FULFILL'; quantity: number }
  | { action: 'EXPIRE' | 'CANCEL' | 'ACK' };

// Time comes from the transaction after acquiring the product lock. The deadline
// is exclusive. Expiry stays a recorded release, never an unrecorded read-side discount.
export function transition(state: ReservationState, change: Transition, now: Date) {
  const { remaining, delivered, expiresAt } = state;
  const { action } = change;
  if (action !== 'ACK') {
    if (remaining <= 0) return null;
    if ((action === 'EXPIRE') !== (now >= expiresAt)) return null;
  }
  if (change.action === 'RENEW' && !(change.expiresAt > expiresAt)) return null;
  const units = 'quantity' in change ? change.quantity : action === 'CANCEL' || action === 'EXPIRE' ? remaining : 0;
  if (!Number.isSafeInteger(units) || units > remaining || ('quantity' in change && units <= 0)) return null;
  return { action, revision: state.revision + 1, units, remaining: remaining - units,
    delivered: delivered + (action === 'FULFILL' ? units : 0),
    expiresAt: change.action === 'RENEW' ? change.expiresAt : expiresAt };
}
