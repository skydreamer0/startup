import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { ReceiptService } from './receipt.service';

const { findOrder } = vi.hoisted(() => ({ findOrder: vi.fn() }));
vi.mock('../../lib/prisma', () => ({
  prisma: { order: { findFirst: findOrder }, tenant: { findUnique: async () => null } },
}));
vi.mock('../../lib/tenant.context', () => ({ requireTenantId: () => 'synthetic-store' }));

describe('ESC/POS sale amounts', () => {
  it('prints persisted unit prices, extended amounts, order discount and total at their stored precision', async () => {
    const D = Prisma.Decimal;
    findOrder.mockResolvedValue({
      id: 'original', createdAt: new Date(0), paymentMethod: 'CASH',
      items: [
        { product: { name: 'Original item' }, unitPrice: new D('1.10'), finalUnitPrice: null, quantity: 3, discountRate: 0 },
        { product: { name: 'Reduced item' }, unitPrice: new D('2.05'), finalUnitPrice: new D('1.5375'), quantity: 2, discountRate: 25 },
      ],
      discountAmount: new D('0.3333'), totalAmount: new D('6.0417'),
    });
    const raw = Buffer.from(await ReceiptService.generateBuffer('original'), 'base64').toString('latin1');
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
    const D = Prisma.Decimal;
    findOrder.mockResolvedValue({
      id: 'historic', createdAt: new Date(0), paymentMethod: 'CASH',
      items: [{ product: { name: 'Legacy' }, unitPrice: new D('1.0001'), finalUnitPrice: new D(1), quantity: 3, discountRate: 0.005 }],
      discountAmount: new D(discount), totalAmount: new D(storedTotal),
    });
    const raw = Buffer.from(await ReceiptService.generateBuffer('historic'), 'base64').toString('latin1');
    expect(raw).toMatch(/@1 +3\n/);
    expect(raw).toContain(difference + '\n');
    expect(raw).toContain(storedTotal + ' ');
  });
});
