import { parseBusinessDate, parseUtcInstant, parseRevision, parseCommandId } from '../platform/commands/command-metadata.generated';
import { checkoutSchema } from '../modules/pos/pos.schema';
import { describe, expect, it } from 'vitest';
import { parseCommandErrorV2 } from '../platform/commands/command-error.generated';
import { addExactDecimals, parseExactDecimal, parseQuantity } from '../platform/commands/exact-decimal.generated';

describe('isolated command components', () => {
  it('validates real calendar days, UTC instants and revision bounds', () => {
    expect(parseBusinessDate('2024-02-29')).toBe('2024-02-29');
    expect(() => parseBusinessDate('2025-02-29')).toThrow();
    expect(() => parseUtcInstant('2024-03-01T00:00:00+08:00')).toThrow();
    expect(() => parseRevision(Number.MAX_SAFE_INTEGER + 1)).toThrow();
    expect(parseRevision(0)).toBe(0);
  });
  it('preserves unversioned v1 and rejects unrecognized checkout input versions', () => {
    const id = parseCommandId('00000000-0000-4000-8000-000000000001');
    const payload = { commandId: id, cartItems: [{ productId: id, quantity: 1 }], shiftId: id, paymentMethod: 'CASH' };
    expect(checkoutSchema.body.safeParse(payload).success).toBe(true);
    for (const key of ['version', 'resultVersion', 'payloadVersion', 'schemaVersion']) {
      expect(checkoutSchema.body.safeParse({ ...payload, [key]: 2 }).success).toBe(false);
    }
  });
  it('adds decimal strings exactly across zero, large integers and carry', () => {
    expect(addExactDecimals('0.1', '0.2')).toBe('0.3');
    expect(addExactDecimals('-0.001', '0.001')).toBe('0');
    expect(addExactDecimals('-1.99', '1')).toBe('-0.99');
    expect(addExactDecimals('9007199254740993.99', '0.01')).toBe('9007199254740994');
    expect(parseExactDecimal('9'.repeat(64))).toHaveLength(64);
    expect(() => addExactDecimals('9'.repeat(64), '1')).toThrow();
    for (const value of ['0.10', '01', '+1', '-0', '0\n', '1e2', 0.1]) {
      expect(() => parseExactDecimal(value)).toThrow();
    }
  });
  it('requires an explicitly supplied unit and its approved precision', () => {
    const units = new Map([['TEST_UNIT', 2]]);
    expect(parseQuantity({ amount: '1.25', unit: 'TEST_UNIT' }, units).amount).toBe('1.25');
    for (const value of [{ amount: '0.001', unit: 'TEST_UNIT' }, { amount: '1', unit: 'other' },
      { amount: '1', unit: 'TEST_UNIT', cost: '0' }]) expect(() => parseQuantity(value, units)).toThrow();
  });
  it('keeps rejected and unknown command outcomes distinct', () => {
    const unknown = { code: 'UNKNOWN', requestId: 'test-1', retryability: 'QUERY_SAME_COMMAND', outcomeStatus: 'UNKNOWN' };
    expect(parseCommandErrorV2(unknown)).toEqual(unknown);
    for (const code of ['CONFLICT', 'VALIDATION', 'DENIED']) {
      const rejected = { ...unknown, code, retryability: 'NONE', outcomeStatus: 'REJECTED' };
      expect(parseCommandErrorV2(rejected)).toEqual(rejected);
      expect(() => parseCommandErrorV2({ ...unknown, code })).toThrow();
    }
    for (const value of [{ ...unknown, code: '__proto__' }, { ...unknown, cost: '1' }, { ...unknown, requestId: 'x\n' }]) {
      expect(() => parseCommandErrorV2(value)).toThrow();
    }
  });
});

describe('v1 checkout HTTP error adapter', () => {
  it('keeps pre-controller authorization and validation codes alongside structured outcomes', async () => {
    const { default: express } = await import('express');
    const { default: request } = await import('supertest');
    const { checkoutErrorContract } = await import('../middleware/checkout-error.middleware');
    const { requirePermission } = await import('../middleware/rbac.middleware');
    const { validate } = await import('../middleware/validate.middleware');
    const app = express();
    app.post('/denied', checkoutErrorContract, requirePermission('manage:pos'));
    app.post('/invalid', checkoutErrorContract, express.json(), validate(checkoutSchema));
    for (const [path, status, legacy, category] of [
      ['/denied', 401, 'UNAUTHORIZED', 'DENIED'], ['/invalid', 400, 'VALIDATION_FAILED', 'VALIDATION'],
    ] as const) {
      const res = await request(app).post(path).send({});
      expect(res.status).toBe(status);
      expect(res.body.error.code).toBe(legacy);
      expect(parseCommandErrorV2(res.body.error.command)).toMatchObject({ code: category, outcomeStatus: 'REJECTED' });
    }
  });
});
