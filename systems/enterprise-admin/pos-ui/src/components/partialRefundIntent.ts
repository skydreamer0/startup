import { readPendingPost } from '../../../packages/contracts/src/v2/browser-command';

export const refundPath = '/pos/refund-commands';
export const refundPaths = [refundPath];
export const refundKey = (scope: string, orderId: string) => JSON.stringify(['partial-refund-v2', scope, orderId]);

export function needsRefundRecovery(scope: string | null | undefined, orderId: string) {
  if (!scope) return false;
  try {
    return readPendingPost(refundKey(scope, orderId), refundPaths) !== null;
  } catch {
    // Unreadable storage must not unlock the independent whole-order refund.
    return true;
  }
}

const orderIdPattern = /^[a-f0-9]{8}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{4}-[a-f0-9]{12}$/;
export function readScopedRefunds(scope: string) {
  const intents: Array<{ orderId: string; intent: NonNullable<ReturnType<typeof readPendingPost>> }> = [];
  let unreadable = false;
  try {
    for (let i = 0; i < sessionStorage.length; i++) {
      const rawKey = sessionStorage.key(i);
      if (!rawKey?.startsWith('["partial-refund-v2",')) continue;
      let key;
      try { key = JSON.parse(rawKey); } catch { continue; }
      if (!Array.isArray(key) || key[0] !== 'partial-refund-v2' || key[1] !== scope) continue;
      const orderId = key[2];
      try {
        if (typeof orderId !== 'string' || !orderIdPattern.test(orderId) || rawKey !== refundKey(scope, orderId)) throw new Error();
        const intent = readPendingPost(rawKey, refundPaths);
        if (!intent || intent.body.orderId !== orderId || intent.body.payloadVersion !== 2) throw new Error();
        intents.push({ orderId, intent });
      } catch {
        unreadable = true;
      }
    }
  } catch {
    unreadable = true;
  }
  return { intents, unreadable };
}
