import { describe, expect, it } from 'vitest';
import { changeBatchStatusSchema, createProductBatchSchema } from '../product-batches.schema';

const receipt = { productId: 'product', batchNumber: 'LOT-1', expiryDate: '2099-01-01T00:00:00Z',
  quantity: 3, costPrice: 20 };
const reason = '  Label inspected  ';

describe('batch status input', () => {
  it.each(['RELEASED', 'QUARANTINE', 'BLOCKED'])('accepts %s on receipt and on status change', (status) => {
    expect(createProductBatchSchema.body.parse({ ...receipt, status, reason })).toMatchObject({
      status, reason: status === 'RELEASED' ? reason.trim() : undefined,
    });
    expect(changeBatchStatusSchema.body.parse({ status, reason })).toEqual({ status, reason: reason.trim() });
  });

  it('allows omission only on receipt', () => {
    expect(createProductBatchSchema.body.parse(receipt).status).toBeUndefined();
    expect(changeBatchStatusSchema.body.safeParse({ reason }).success).toBe(false);
  });

  it.each(['released', 'UNKNOWN', null, 1])('rejects invalid status %j on both inputs', (status) => {
    expect(createProductBatchSchema.body.safeParse({ ...receipt, status, reason }).success).toBe(false);
    expect(changeBatchStatusSchema.body.safeParse({ status, reason }).success).toBe(false);
  });
});
