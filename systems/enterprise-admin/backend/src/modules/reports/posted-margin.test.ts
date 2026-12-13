import { describe, expect, it, vi } from 'vitest';
import { tenantContext } from '../../lib/tenant.context';
import { postedMarginQuery, postedMarginSql, readPostedMargin } from './posted-margin.service';

vi.mock('../../lib/prisma', () => ({ basePrisma: { $transaction: () => { throw new Error('unexpected database read'); } } }));
const scope = { tenantId: 'tenant-bound', storeId: 'store-bound', actorId: 'viewer' };
const input = { period: '2024-02' };

describe('posted margin read contract', () => {
  it('requests a single bound Taipei month and a deterministic first page', () => {
    const params = postedMarginQuery.parse(input);
    expect(params).toEqual({ ...input, sort: 'margin', page: 1, limit: 25 });
    const sql = postedMarginSql(scope,params);
    expect(sql.text).toContain('ORDER BY margin DESC NULLS LAST,sku,id');
    expect(sql.text).not.toContain(scope.tenantId);
    expect(sql.text).not.toContain(scope.storeId);
    expect(sql.text).not.toMatch(/\b(?:INSERT|UPDATE|DELETE|TRUNCATE|cost_price)\b/i);
    expect(sql.values).toEqual(expect.arrayContaining([
      scope.tenantId,scope.storeId,'2024-02-01','2024-03-01',
      new Date('2024-01-31T16:00:00.000Z'),new Date('2024-02-29T16:00:00.000Z'),
    ]));
  });

  it('requires paired equal and opposite bin effects before treating a transfer as zero capital flow', () => {
    const sql = postedMarginSql(scope, postedMarginQuery.parse(input)).text;
    expect(sql).toContain("m.type='LOCATION_TRANSFER' AND m.source_type='STOCK_MOVE' AND e.bin_pair AND e.qty=0");
    expect(sql).toContain("bool_and(disposition='RELEASED') AND count(DISTINCT stock_location_id)=2");
    expect(sql).toContain('m.stock_location_id=e.from_bin AND m.reference_id=e.to_bin THEN 0');
    expect(sql).not.toContain('transfer_cost_evidence');
  });

  it.each([
    { period: '2024-13' }, { period: '2024-2' }, { period: '2024-02-01' }, { period: ['2024-02'] },
    { storeId: 'other' }, { tenantId: 'other' }, { sort: 'price' }, { sort: ['margin','revenue'] },
    { limit: '101' }, { limit: '3.1' }, { limit: '2e1' }, { page: '1000001' }, { page: '0' }, { page: -1 },
  ])('rejects an ambiguous, foreign or out of range read %#', value => {
    expect(postedMarginQuery.safeParse({ ...input, ...value }).success).toBe(false);
  });

  it('cannot reach financial data without a complete request scope or with a future date', async () => {
    const params = postedMarginQuery.parse(input);
    await expect(readPostedMargin(params)).rejects.toThrow('Tenant context missing');
    await expect(tenantContext.run({ tenantId: scope.tenantId,plan:'pro' },
      () => readPostedMargin(params))).rejects.toThrow('Authenticated store membership required');
    await expect(tenantContext.run({ ...scope,plan:'pro' },
      () => readPostedMargin({ ...params,period:'9998-12' }))).rejects.toThrow('請選擇已開始的台北營業月份');
  });
});
