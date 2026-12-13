import { describe, expect, it, vi } from 'vitest';
import { Prisma } from '@prisma/client';
import { matchesPostedPackages } from '../../catalog/application/posted-packages';
import { matchesPackageProof, recordPackageProof } from '../package-proof';
import type { CheckoutDto } from '../pos.schema';

const scope = { tenantId: 'tenant', storeId: 'store', actorId: 'operator' };
const pack = { id: 'line', productId: 'product', quantity: 12, discountRate: 0, netAmount: '24',
  packageRevisionId: 'six', packageCount: 2, unitsPerPackage: 6, stockUnitAtSale: '片' };
const loose = { ...pack, id: 'loose', packageRevisionId: null, packageCount: null,
  unitsPerPackage: null, stockUnitAtSale: null };
const alternate = { ...pack, packageRevisionId: 'four', packageCount: 3, unitsPerPackage: 4 };
const intent: CheckoutDto = { payloadVersion: 2, commandId: 'cmd', paymentMethod: 'CASH', shiftId: 'shift',
  orderDiscountAmount: 0, cartItems: [
    { productId: 'product', quantity: 12, discountRate: 0 },
    { productId: 'product', quantity: 12, discountRate: 0, packageRevisionId: 'six', packageCount: 2 },
  ] };

describe('original package facts', () => {
  it('requires the referenced conversion, tenant, immutable unit and product, without consulting current availability', async () => {
    const product = { tenantId: 'tenant', stockUnitLabel: '片' };
    const rev = { id: 'six', tenantId: 'tenant', unitsPerPackage: 6,
      package: { tenantId: 'tenant', productId: 'product', product } };
    const query = vi.fn().mockResolvedValue([rev]);
    const tx = { productPackageRevision: { findMany: query } } as unknown as Parameters<typeof matchesPostedPackages>[0];
    expect(await matchesPostedPackages(tx, 'tenant', [loose], false)).toBe(true);
    expect(await matchesPostedPackages(tx, 'tenant', [pack], false)).toBe(false);
    expect(await matchesPostedPackages(tx, 'tenant', [loose], true)).toBe(false);
    expect(query).not.toHaveBeenCalled();
    expect(await matchesPostedPackages(tx, 'tenant', [loose, pack, { ...pack }], true)).toBe(true);
    expect(query).toHaveBeenCalledWith(expect.objectContaining({ where: { tenantId: 'tenant', id: { in: ['six'] } } }));
    expect(JSON.stringify(query.mock.calls)).not.toMatch(/retiredAt|validFrom|validUntil|costPrice|retailPrice/);
    for (const patch of [
      { packageCount: null }, { packageCount: -2 }, { packageCount: 3 }, { unitsPerPackage: 4, packageCount: 3 },
      { stockUnitAtSale: '件' }, { stockUnitAtSale: ' ' }, { productId: 'other' }, { packageRevisionId: null },
    ]) expect(await matchesPostedPackages(tx, 'tenant', [{ ...pack, ...patch }], true)).toBe(false);
    for (const rows of [[], [{ ...rev, tenantId: 'other' }],
      [{ ...rev, package: { ...rev.package, product: { ...product, tenantId: 'other' } } }]]) {
      query.mockResolvedValueOnce(rows);
      expect(await matchesPostedPackages(tx, 'tenant', [pack], true)).toBe(false);
    }
  });

  it('binds the selected revision, converted quantities and exact net by line, including an equal-quantity replacement', async () => {
    const log = { findMany: vi.fn(), create: vi.fn() };
    const legacy = vi.fn().mockResolvedValue(null);
    const tx = { auditLog: log, checkoutCommand: { findFirst: legacy } } as unknown as Parameters<typeof matchesPackageProof>[0];
    const lines = [loose, pack];
    await recordPackageProof(tx, scope, 'cmd', 'order', lines);
    const audit = log.create.mock.calls[0][0].data;
    expect(JSON.parse(audit.newValue)).toEqual({ version: 1, packageDigest: expect.stringMatching(/^[a-f0-9]{64}$/) });
    expect(audit.newValue).not.toMatch(/product|line|operator|six|片/);
    log.findMany.mockResolvedValue([audit]);
    const check = (rows: Parameters<typeof matchesPackageProof>[4], dto?: CheckoutDto) =>
      matchesPackageProof(tx, scope, 'cmd', 'order', rows, dto);
    expect(await check([{ ...pack, netAmount: new Prisma.Decimal('24.0000') }, loose], intent)).toBe(true);
    expect(await check([loose, alternate])).toBe(false);
    expect(await check([loose, { ...pack, netAmount: '23.9999' }])).toBe(false);
    expect(await check([pack, pack])).toBe(false);
    expect(await check([{ ...pack, id: loose.id }, { ...loose, id: pack.id }])).toBe(false);
    for (const rows of [[audit, audit], [{ ...audit, userId: 'other' }], [{ ...audit, commandId: 'other' }]]) {
      log.findMany.mockResolvedValueOnce(rows);
      expect(await check(lines)).toBe(false);
    }
    expect(legacy).not.toHaveBeenCalled();
    log.findMany.mockResolvedValue([]);
    expect(await check(lines)).toBe(false);
    expect(await check(lines, intent)).toBe(false);
    expect(legacy).toHaveBeenCalledWith({
      where: { ...scope, commandId: 'cmd', kind: 'POS_CHECKOUT', orderId: 'order', status: 'SUCCEEDED',
        payloadVersion: 2, resultVersion: 1, expectedRevision: 0, packageProofVersion: null },
      select: { id: true },
    });
    legacy.mockResolvedValue({ id: 'older' });
    // Pre-existing v2 may have no supplemental digest. A replay still has
    // the original request, while a new post must create its proof.
    expect(await check(lines, intent)).toBe(true);
    expect(await check([loose, alternate], intent)).toBe(false);
    expect(await check([loose, loose], intent)).toBe(false);
    expect(await matchesPackageProof(tx, scope, 'cmd', 'order', lines, intent, true)).toBe(false);
    expect(log.create).toHaveBeenCalledTimes(1);
  });
});
