import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ReceiptService } from './receipt.service';

const { findOrder, grant } = vi.hoisted(() => ({ findOrder: vi.fn(), grant: vi.fn() }));
vi.mock('../../platform/access/request-context', () => ({
  requireRequestScope: () => ({ tenantId: 't', storeId: 's', actorId: 'a' }),
}));
vi.mock('../../platform/access/scoped-db', () => ({
  withScopedTransaction: async (_scope: unknown, read: (tx: unknown) => unknown) =>
    read({ order: { findFirst: findOrder } }),
}));
vi.mock('../../platform/access/capabilities', () => ({ requireCapability: grant }));

const scope = { tenantId: 't', storeId: 's' };
const original = {
  status: 'completed', paymentStatus: 'paid', tenant: { name: '合成門市' }, payments: [],
};
const D = Prisma.Decimal;
const sale = () => ({
  ...original, id: 'sample', orderNumber: 'O-1', createdAt: new Date(0), paymentMethod: 'CASH',
  items: [{ ...scope, product: { tenantId: 't', name: '長藥名測試共二十一個字請勿截斷尾端成份與劑量' },
    unitPrice: new D('10'), finalUnitPrice: new D('10'), quantity: 1, discountRate: 0, discountRateExact: new D(0), netAmount: new D(10) }],
  discountAmount: new D(0), totalAmount: new D(10),
  payments: [{ ...scope, method: 'CASH', amount: new D('4.0001') }, { ...scope, method: 'CARD', amount: new D('5.9999') }],
});
const print = async () => Buffer.from(await ReceiptService.generateBuffer('sample'), 'base64').toString('utf8');

describe('ESC/POS sale amounts', () => {
  it('prints persisted unit prices, extended amounts, order discount and total at their stored precision', async () => {
    findOrder.mockResolvedValue({
      ...original, id: 'original', createdAt: new Date(0), paymentMethod: 'CASH',
      items: [
        { ...scope, product: { tenantId: 't', name: 'Original item' }, unitPrice: new D('1.10'), finalUnitPrice: null, quantity: 3, discountRate: 0 },
        { ...scope, product: { tenantId: 't', name: 'Reduced item' }, unitPrice: new D('2.05'), finalUnitPrice: new D('1.5375'), quantity: 2, discountRate: 25 },
      ],
      discountAmount: new D('0.3333'), totalAmount: new D('6.0417'),
    });
    const raw = Buffer.from(await ReceiptService.generateBuffer('original'), 'base64').toString('utf8');
    expect(raw).toMatch(/@1\.1 +3\.3\n/);
    expect(raw).toMatch(/@1\.5375 +3\.075\n/);
    expect(raw).toContain('6.375\n');
    expect(raw).toContain('-0.3333\n');
    expect(raw).toContain('6.0417 ');
    expect(raw).not.toContain('+0');
  });

  it.each([
    { storedTotal: '3.0001', discount: '0', difference: '+0.0001' },
    { storedTotal: '2.9999', discount: '0', difference: '-0.0001' },
    { storedTotal: '0', discount: '4', difference: '+1' },
  ])('reconciles historical line snapshots to posted total $storedTotal', async ({ storedTotal, discount, difference }) => {
    findOrder.mockResolvedValue({
      ...original, id: 'historic', createdAt: new Date(0), paymentMethod: 'CASH',
      items: [{ ...scope, product: { tenantId: 't', name: 'Legacy' }, unitPrice: new D('1.0001'), finalUnitPrice: new D(1), quantity: 3, discountRate: 0.005 }],
      discountAmount: new D(discount), totalAmount: new D(storedTotal),
    });
    const raw = Buffer.from(await ReceiptService.generateBuffer('historic'), 'base64').toString('utf8');
    expect(raw).toMatch(/@1 +3\n/);
    expect(raw).toContain(difference + '\n');
    expect(raw).toContain(storedTotal + ' ');
  });
});

describe('scoped original tender details', () => {
  it('preserves the split and UTF-8 text without borrowing buyer, note or catalog costs', async () => {
    const row = sale();
    findOrder.mockResolvedValue({ ...row, financePolicyVersion: 'SYNTHETIC',
      paymentStatus: 'partially_refunded', discountNote: 'PRIVATE', salesStaff: { tenantId: 'other', fullName: 'PRIVATE' } });
    const content = await print();
    expect(content).toContain('合成門市');
    expect(content.replace(/\n/g, '')).toContain(row.items[0].product.name);
    expect(content).toContain('本機紀錄：原單已部分退款');
    expect(content).toContain('實際退現或外部退款狀態未確認');
    expect(content).toMatch(/CASH +4\.0001\nCARD +5\.9999/);
    expect(content).toMatch(/原付款合計 +10/);
    expect(content).not.toContain('PRIVATE');
    expect(findOrder).toHaveBeenLastCalledWith(expect.objectContaining({ where: { id: 'sample', ...scope } }));
    expect(JSON.stringify(findOrder.mock.calls[findOrder.mock.calls.length - 1])).not.toMatch(/costPrice|shippingAddress|discountNote|customer/);
  });

  it('does not inject catalog or store text as a second printer command or footer', async () => {
    const row = sale();
    row.tenant.name = '甲\n乙\u001b@';
    row.items[0].product.name = '中文\u001dV\u0000\n名稱';
    findOrder.mockResolvedValue(row);
    const content = await print();
    expect(content).toContain('甲 乙 @');
    expect(content).toContain('中文 V  名稱');
    expect(content.split('\u001b@')).toHaveLength(2);
    expect(content.split('\u001dV')).toHaveLength(2);
  });

  it('keeps legacy tender differences visible without repricing or fabricating missing rows', async () => {
    const row = sale();
    row.payments[0].amount = new D('4');
    findOrder.mockResolvedValue(row);
    expect(await print()).toMatch(/付款減原單，待核對 +-0\.0001/);
    findOrder.mockResolvedValue({ ...row, payments: [] });
    expect(await print()).toContain('缺少原付款分錄');
  });

  it('allows nine digits only in a derived legacy tender sum, never in a money field', async () => {
    const row = sale();
    row.totalAmount = new D('99999999.9999');
    row.items[0].unitPrice = row.totalAmount;
    row.items[0].finalUnitPrice = row.totalAmount;
    row.payments.forEach(payment => { payment.amount = new D('50000000'); });
    findOrder.mockResolvedValue(row);
    const text = await print();
    expect(text).toMatch(/原付款合計 +100000000\n/);
    expect(text).toMatch(/付款減原單，待核對 +0\.0001\n/);
    row.payments = [{ ...row.payments[0], amount: new D('100000000') }];
    await expect(print()).rejects.toThrow();
  });

  it('distinguishes original sales, legacy flags and local refunds from verified payouts', async () => {
    findOrder.mockResolvedValue(sale());
    expect(await print()).not.toContain('退款');
    for (const paymentStatus of ['paid', 'partially_refunded']) {
      findOrder.mockResolvedValue({ ...sale(), status: 'refunded', paymentStatus });
      const legacy = await print();
      expect(legacy).toContain('原單有退款標記，付款狀態待核對');
      expect(legacy).not.toContain('原單已退款');
      expect(legacy).toContain('實際退現或外部退款狀態未確認');
    }
    findOrder.mockResolvedValue({ ...sale(), paymentStatus: 'refunded' });
    const full = await print();
    expect(full).toContain('本機紀錄：原單已退款');
    expect(full).toContain('實際退現或外部退款狀態未確認');
    expect(full).toMatch(/CASH +4\.0001\nCARD +5\.9999/);
    findOrder.mockResolvedValue({ ...sale(), status: 'refunded', paymentStatus: 'unpaid', payments: [] });
    await expect(print()).rejects.toMatchObject({ statusCode: 409 });
  });

  it('blocks unpaid, mixed scope, unknown method and incomplete versioned receipts', async () => {
    const row = sale();
    for (const patch of [
      { paymentStatus: 'unpaid' }, { status: 'pending' }, { items: [] },
      { items: [{ ...row.items[0], product: { tenantId: 'other', name: 'HIDDEN' } }] },
      { payments: [{ ...row.payments[0], storeId: 'other' }] },
      { payments: [{ ...row.payments[0], method: 'future' }] },
      { financePolicyVersion: 'TEST', payments: row.payments.slice(1) },
      { financePolicyVersion: 'TEST', items: [{ ...row.items[0], netAmount: null }] },
      { financePolicyVersion: 'TEST', items: [{ ...row.items[0], discountRateExact: new D('0.01') }] },
      { financePolicyVersion: 'TEST', items: [
        { ...row.items[0], unitPrice: new D(3), finalUnitPrice: new D(3), netAmount: new D(7) },
        { ...row.items[0], unitPrice: new D(7), finalUnitPrice: new D(7), netAmount: new D(3) },
      ] },
      { financePolicyVersion: 'TEST', items: [{ ...row.items[0], finalUnitPrice: new D('99') }] },
      { financePolicyVersion: 'TEST', discountAmount: new D('0.0001') },
    ]) {
      findOrder.mockResolvedValue({ ...row, ...patch });
      await expect(print()).rejects.toThrow();
    }
  });

  it('rechecks the reader after the order lookup', async () => {
    grant.mockResolvedValueOnce(undefined).mockRejectedValueOnce(new Error('revoked'));
    findOrder.mockResolvedValue(sale());
    await expect(print()).rejects.toThrow('revoked');
  });
});

it('labels the original sales attribution without claiming it identifies the cashier', async () => {
  findOrder.mockResolvedValue({ ...sale(), salesStaff: { tenantId: 't', fullName: '乙銷售員' } });
  const content = await print();
  expect(content).toContain('銷售人員：乙銷售員');
  expect(content).not.toContain('收銀：乙銷售員');
});
