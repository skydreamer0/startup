import { readPendingPost } from '../../../packages/contracts/src/v2/browser-command';

export const refundPath = '/pos/refund-commands';
export const refundPaths = [refundPath];
export const refundKey = (scope: string, orderId: string) => JSON.stringify(['partial-refund-v2', scope, orderId]);

// null is a verified empty slot; undefined is unreadable and must remain held.
export function readRefundSnapshot(scope: string, orderId: string): string | null | undefined {
  try {
    const intent = readPendingPost(refundKey(scope, orderId), refundPaths);
    return intent ? JSON.stringify(intent) : null;
  } catch {
    return undefined;
  }
}

export function needsRefundRecovery(scope: string | null | undefined, orderId: string) {
  return !!scope && readRefundSnapshot(scope, orderId) !== null;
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
