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
