import { z } from 'zod';
import { describe, expect, it } from 'vitest';
import {
  calculateSettlementBody, closeShiftBody, correctionBody, createSettlementBody, expenseBody,
  expenseQuery, expenseUpdateBody, legacySettlementInstant, openShiftBody, rankingQuery,
  registerOperations, reportQuery, reportTrendQuery, settlementQuery, shiftQuery,
  storeDayLedger, storeDayParams, storeDayQuery,
} from '../kernel/v1/register.generated';

const staffId = '11111111-1111-4111-8111-111111111111';
const day = '2028-02-29';
const fingerprint = 'a'.repeat(64);
const signed = {
  shiftId: 'shift-one', date: '2028-02-29T00:00:00.000Z', totalOrders: 0, totalSales: -10.0001,
  cashAmount: -8.0001, cardAmount: -1, linePayAmount: -1, otherAmount: 0,
};
const correction = {
  id: staffId, closeId: '22222222-2222-4222-8222-222222222222', expectedRevision: 0,
  correctedCashNet: '-0.0001', evidenceRef: ' Local 0001 ', reason: ' Correction ', fingerprint,
};

describe('existing register wire contracts', () => {
  it('has 25 distinct method/path and operation IDs, with JSON Schema input for each shape', () => {
    expect(registerOperations).toHaveLength(25);
    expect(new Set(registerOperations.map(operation => operation.method + ' ' + operation.path)).size).toBe(25);
    expect(new Set(registerOperations.map(operation => operation.operationId)).size).toBe(25);
    for (const operation of registerOperations) {
      for (const schema of [operation.result, 'params' in operation && operation.params,
        'body' in operation && operation.body, 'query' in operation && operation.query]) {
        if (schema) expect(z.toJSONSchema(schema, { io: 'input' }).type).toBe('object');
      }
    }
  });

  it('distinguishes Taipei day labels, UTC legacy instants and explicit offsets across a leap month', () => {
    expect(legacySettlementInstant(day)).toBe(signed.date);
    expect(legacySettlementInstant('2028-03-01')).toBe('2028-03-01T00:00:00.000Z');
    expect(() => legacySettlementInstant('2027-02-29')).toThrow();
    expect(() => legacySettlementInstant('2028-02-30')).toThrow();
    expect(() => legacySettlementInstant('2028-02-29T16:00:00Z')).toThrow();
    expect(storeDayParams.parse({ day })).toEqual({ day });
    expect(storeDayParams.safeParse({ day: signed.date }).success).toBe(false);
    expect(createSettlementBody.safeParse({ ...signed, date: day }).success).toBe(false);
    expect(createSettlementBody.safeParse({ ...signed, date: day + 'T23:59:59' }).success).toBe(false);
    expect(settlementQuery.safeParse({ startDate: day, endDate: day + 'T08:00:00+08:00' }).success).toBe(true);
    expect(settlementQuery.safeParse({ startDate: day, endDate: day + 'T07:59:59.999+08:00' }).success).toBe(false);
    expect(settlementQuery.safeParse({ startDate: day, endDate: '2028-02-30' }).success).toBe(false);
  });

  it('supports signed four-place v1 settlement and v2 correction values without changing drawer rules', () => {
    expect(createSettlementBody.parse(signed)).toEqual(signed);
    expect(openShiftBody.parse({ staffId, openingCash: 99999999.9999 }).openingCash).toBe(99999999.9999);
    expect(closeShiftBody.parse({ closingCash: 0 }).closingCash).toBe(0);
    expect(correctionBody.parse(correction)).toEqual({ ...correction, evidenceRef: 'Local 0001', reason: 'Correction' });
    expect(createSettlementBody.safeParse({ ...signed, totalOrders: -1 }).success).toBe(false);
    expect(createSettlementBody.safeParse({ ...signed, totalOrders: 2147483648 }).success).toBe(false);
    for (const value of [1.00001, 100000000, Infinity, NaN, '0', null]) {
      expect(openShiftBody.safeParse({ staffId, openingCash: value }).success).toBe(false);
      expect(closeShiftBody.safeParse({ closingCash: value }).success).toBe(false);
      expect(createSettlementBody.safeParse({ ...signed, cardAmount: value }).success).toBe(false);
      expect(expenseBody.safeParse({ type: 'OTHER', amount: value, period: '2028-02' }).success).toBe(false);
    }
    for (const value of ['-0.00001', '100000000', '1e2', '5\n', 1]) {
      expect(correctionBody.safeParse({ ...correction, correctedCashNet: value }).success).toBe(false);
    }
    expect(closeShiftBody.safeParse({ closingCash: -0.0001 }).success).toBe(false);
    expect(openShiftBody.safeParse({ staffId, openingCash: -1 }).success).toBe(false);
  });

  it('rejects repeated parameters and ambiguous filters before applying existing defaults', () => {
    for (const value of ['2028-13', '2028-2', '2028-12\n', ['2028-02', '2028-03']]) {
      expect(reportQuery.safeParse({ period: value }).success).toBe(false);
      expect(reportTrendQuery.safeParse({ to: value }).success).toBe(false);
      expect(expenseQuery.safeParse({ period: value }).success).toBe(false);
    }
    for (const value of ['2.1', '2x', '0', '01', '1e2', '-1', '2147483648', ['1', '2']]) {
      expect(rankingQuery.safeParse({ period: '2028-02', limit: value }).success).toBe(false);
      expect(expenseQuery.safeParse({ page: value }).success).toBe(false);
      expect(storeDayQuery.safeParse({ page: value }).success).toBe(false);
    }
    expect(expenseQuery.safeParse({ page: '100001', limit: '100000' }).success).toBe(false);
    expect(rankingQuery.safeParse({ period: '2028-02', sort: 'bad' }).success).toBe(false);
    expect(shiftQuery.safeParse({ status: ['OPEN', 'OPEN'] }).success).toBe(false);
    expect(settlementQuery.safeParse({ shiftId: ['first', 'other'] }).success).toBe(false);
    expect(calculateSettlementBody.safeParse({ shiftId: 'shift', storeId: 'other' }).success).toBe(false);
    expect(expenseUpdateBody.safeParse({ tenantId: 'other', amount: 0 }).success).toBe(false);
    expect(expenseUpdateBody.safeParse({}).success).toBe(false);
    expect(correctionBody.safeParse({ ...correction, actorId: staffId }).success).toBe(false);
  });

  it('does not infer a net amount for an unreconciled day or bless a partial page as complete', () => {
    const ledger = {
      version: 2, date: day, storeId: 'store', paid: '100', refunded: '0', netCash: null, unresolved: 1,
      fingerprint, closedId: null, closedAt: null, changedAfterClose: false, total: 1, page: 1, pageSize: 50,
      events: [{ kind: 'UNRECONCILED_ORDER', id: 'o', orderId: 'o', orderNumber: null,
        method: null, amount: null, occurredAt: '2028-02-28T16:00:00Z' }],
    };
    expect(storeDayLedger.parse(ledger)).toEqual(ledger);
    for (const invalid of [{ netCash: '0' }, { version: 3 }, { closedAt: signed.date }, { events: [] },
      { events: [{ ...ledger.events[0], amount: '1' }] }, { paid: '1.00001' }, { fingerprint: 'bad' }]) {
      expect(storeDayLedger.safeParse({ ...ledger, ...invalid }).success).toBe(false);
    }
  });
});
