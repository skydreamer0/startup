import { describe, expect, it } from 'vitest';
import { randomUUID } from 'node:crypto';
import { tenantContext } from '../../lib/tenant.context';
import { recoverDeadReceiptIndex, lookupReceiptIndexRecovery } from './receipt-index-recovery';

const request = { action: 'RECOVER_RECEIPT_INDEX', commandId: randomUUID(), eventId: randomUUID(),
  sourceCommandId: randomUUID(), expectedFence: 5, reason: 'LOCAL_WORKER_RESTORED' } as const;
const tenantId = randomUUID();
const operator = { tenantId, storeId: tenantId, actorId: randomUUID(), plan: 'pro', passwordAuthenticated: true,
  requestPermissions: ['read:reports', 'manage:reports'] };

describe('manual receipt-index recovery boundary', () => {
  it.each([
    { action: 'RETRY' }, { commandId: request.eventId }, { commandId: request.sourceCommandId },
    { commandId: 'not-an-id' }, { eventId: '0'.repeat(36) }, { sourceCommandId: '' },
    { expectedFence: 4 }, { expectedFence: '5' }, { actorId: operator.actorId }, { storeId: tenantId },
    { queue: 'receipt-ocr' }, { body: 'free text' }, { reason: 'unreviewed' }, { reason: undefined },
  ])('refuses ambiguous or unsupported input %j before opening a transaction', async patch => {
    const raw = { ...request, ...patch } as typeof request;
    await expect(recoverDeadReceiptIndex(raw)).rejects.toMatchObject({ name: 'ZodError' });
    await expect(lookupReceiptIndexRecovery(raw)).rejects.toMatchObject({ name: 'ZodError' });
  });

  it('requires the active human context and its permission ceiling for writes and reads', async () => {
    for (const run of [recoverDeadReceiptIndex, lookupReceiptIndexRecovery]) {
      await expect(run(request)).rejects.toMatchObject({ statusCode: 401 });
      for (const patch of [{ passwordAuthenticated: false }, { storeId: randomUUID() }, { requestPermissions: undefined }]) {
        await expect(tenantContext.run({ ...operator, ...patch }, () => run(request))).rejects.toMatchObject({ statusCode: 403 });
      }
    }
  });
});
