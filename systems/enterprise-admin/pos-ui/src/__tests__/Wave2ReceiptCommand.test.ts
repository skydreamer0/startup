import { afterEach, expect, it } from 'vitest';
import { readPendingPost, recordPostFailure, type PendingPost } from '../../../packages/contracts/src/v2/browser-command';

const key = 'wave2-receipt-command-test';
const body = { commandId: '11111111-1111-4111-8111-111111111111' };
afterEach(() => sessionStorage.removeItem(key));

function fail(path: string, code: string, status=409, replay=true) {
  const sent: PendingPost = { path, body };
  sessionStorage.setItem(key, JSON.stringify(sent));
  const message = recordPostFailure(key, sent, replay, {
    response: { status, data: { success: false, error: { code, message: 'Synthetic rejection' } } },
  });
  return { message, saved: readPendingPost(key, [path]) };
}

it.each(['receipt-approvals', 'deliveries'])('clears confirmed package rollback for %s', path => {
  for (const code of ['RECEIPT_PACKAGE_UNKNOWN', 'RECEIPT_PACKAGE_MISMATCH', 'PACKAGE_REVISION_UNAVAILABLE']) {
    expect(fail(path, code)).toEqual({ message: expect.stringContaining('作業已拒絕'), saved: null });
  }
});
it('keeps unknown conflicts and package errors outside receipt handlers frozen', () => {
  expect(fail('deliveries', 'UNRECOGNIZED').saved).not.toBeNull();
  expect(fail('purchase-lines', 'PACKAGE_REVISION_UNAVAILABLE').saved).not.toBeNull();
});

it.each([false,true])('releases only definitive in-transaction policy rejections (replay=%s)',replay=>{
  for(const [code,status] of [['PARTIAL_REFUND_DISABLED',409],['REFUND_WINDOW_EXPIRED',403],['DAY_ALREADY_CLOSED',409]] as const){
    expect(fail('/pos/refund-commands',code,status,replay)).toEqual({message:expect.stringContaining('已拒絕'),saved:null});
    expect(fail('deliveries',code,status,replay).saved).not.toBeNull();
    expect(fail('/pos/refund-commands',code,500,replay).saved).not.toBeNull();
  }
});
