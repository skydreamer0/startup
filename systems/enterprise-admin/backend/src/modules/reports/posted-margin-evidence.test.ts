import { Prisma } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { packageProof } from '../../platform/commands/package-proof';
import { verifyMarginSources } from './posted-margin-evidence';

const scope = { tenantId: 'tenant', storeId: 'store', actorId: 'viewer' };
const seller = { ...scope, actorId: 'seller' };
const decimal = (value: number | string) => new Prisma.Decimal(value);
const line = (id: string, price: number) => ({
  id, productId: id, quantity: 1, unitPrice: decimal(price), finalUnitPrice: decimal(price),
  discountRate: 0, discountRateExact: decimal(0), netAmount: decimal(price),
  packageRevisionId: null, packageCount: null, unitsPerPackage: null, stockUnitAtSale: null,
});
const first = line('A', 20), second = line('B', 30);
const order = { id: 'original', totalAmount: decimal(50), discountAmount: decimal(0),
  payments: [{ amount: decimal(25) }, { amount: decimal(25) }], items: [first, second], checkoutCommands: [] };
const box = { ...first, packageRevisionId: 'rev', packageCount: 1, unitsPerPackage: 1, stockUnitAtSale: '片' };
const cmd = { commandId: 'id', actorId: 'seller', status: 'SUCCEEDED', resultVersion: 1,
  expectedRevision: 0, packageProofVersion: 1 };
const packed = { ...order, items: [box, second], checkoutCommands: [cmd] };
const audit = { commandId: 'id', userId: 'seller', resourceId: order.id,
  newValue: packageProof([second, box], seller, 'id', order.id) };
const revision = { tenantId: 'tenant', id: 'rev', unitsPerPackage: 1, package: {
  tenantId: 'tenant', productId: 'A', product: { tenantId: 'tenant', stockUnitLabel: '片' },
} };
const observe = (data: object[], records: object[] = [], units = 1) => {
  const tx = {
    order: { findMany: vi.fn(async () => data) },
    auditLog: { findMany: vi.fn(async () => records) },
    productPackageRevision: { findMany: vi.fn(async () => [{ ...revision, unitsPerPackage: units }]) },
  };
  return verifyMarginSources(tx as unknown as Prisma.TransactionClient, scope, [order.id]);
};
const stopped = { statusCode: 503, errorCode: 'POSTED_MARGIN_UNCONFIRMED' };

describe('monthly source verification across all pages and original order dates', () => {
  it('requires the actual allocations even if both the page total and tender agree', async () => {
    await expect(observe([order])).resolves.toBeUndefined();
    await expect(observe([])).rejects.toMatchObject(stopped);
    for (const items of [
      [{ ...first, netAmount: second.netAmount }, { ...second, netAmount: first.netAmount }],
      [{ ...first, netAmount: decimal('20.0001') }, { ...second, netAmount: decimal('29.9999') }],
      [{ ...first, discountRateExact: decimal('0.000001') }, second],
    ]) {
      await expect(observe([{ ...order, items }])).rejects.toMatchObject(stopped);
    }
  });

  it('checks the original package version and selling operator, independent of the viewer', async () => {
    await expect(observe([packed], [audit])).resolves.toBeUndefined();
    const { packageProofVersion: _old, ...legacy } = cmd;
    for (const command of [legacy, { ...legacy, packageProofVersion: null }]) {
      await expect(observe([{ ...packed, checkoutCommands: [command] }])).resolves.toBeUndefined();
      await expect(observe([{ ...packed, checkoutCommands: [command] }], [audit], 2)).rejects.toMatchObject(stopped);
    }
    for (const records of [[], [audit, audit], [{ ...audit, userId: 'viewer' }], [{ ...audit, commandId: 'other' }],
      [{ ...audit, resourceId: 'other' }], [{ ...audit, newValue: 'changed' }]]) {
      await expect(observe([packed], records)).rejects.toMatchObject(stopped);
    }
    for (const checkoutCommands of [[], [cmd, cmd], [{ ...cmd, packageProofVersion: 2 }]]) {
      await expect(observe([{ ...packed, checkoutCommands }], [audit])).rejects.toMatchObject(stopped);
    }
    await expect(observe([order], [audit])).rejects.toMatchObject(stopped);
  });
});
