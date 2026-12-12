import { describe, expect, it } from 'vitest';
import {
  packageRevisionBody, readPackageHistory, readResolvedPackage, readSavedPackage, readSku,
  readStaffLogin, readTill, tillCompat, tillResponses,
} from '../kernel/v1/till.generated';

const ok = (data: unknown) => ({ success: true, data });
const start = '2026-12-13T00:00:00.000Z';
const end = '2027-12-13T00:00:00.000Z';
const secret = 'SYNTHETIC_PRIVATE_VALUE';
const product = {
  id: 'p', sku: '0001', name: '合成商品', stockQuantity: 12, retailPrice: '0.1',
  safetyStock: 1, stockUnitLabel: '顆', costPrice: secret, supplier: { phone: secret },
};
const fields = { label: '小盒', contents: '六顆', stockUnitLabel: '顆', unitsPerPackage: 6,
  reason: '核對', source: '合成', validFrom: start, validUntil: end,
  identifiers: [{ namespace: 'MANUFACTURER' as const, value: '0001' }] };
const submission = packageRevisionBody.parse(fields);
const candidate = { ...fields, product, packageId: 'box', revisionId: 'r1', revision: 1 };
const revision = { ...fields, packageId: 'box', revision: 1, id: 'r1', tenantId: 't', actorId: 'a',
  createdAt: start, retiredAt: null, retiredById: null, retirementReason: null, identifierCount: 1 };
const body = { product, packages: [{ id: 'box', revision: 1, revisions: [revision] }] };

describe('POS readers and package revision proofs', () => {
  it('limits the old switcher to names and ids, keeping the legacy email placeholder only', () => {
    const user = { id: 'u', fullName: '測試者', employeeCode: secret, email: secret, passwordHash: secret };
    const saved = readTill(tillCompat.staff, { status: 200, data: ok([user]) });
    expect(saved.data).toEqual([{ id: 'u', fullName: user.fullName, email: '' }]);
    expect(JSON.stringify(readStaffLogin(ok({ user, accessToken: 'session', refreshToken: secret })))).not.toContain(secret);
    expect(() => readStaffLogin(ok({ user, accessToken: '' }))).toThrow();
    expect(() => readTill(tillCompat.staff, { status: 200, data: ok([user,user]) })).toThrow();
    for (const status of [202,204,206,401,403,409,500]) {
      expect(() => readTill(tillCompat.staff, { status, data: ok([user]) })).toThrow();
    }
    expect(() => readTill(tillCompat.staff, { status: 200, data: { ...ok([user]), error: { code: 'FAILED' } } })).toThrow();
  });
  it('preserves missing gross quantity on historical replies and checks exact SKU and scope', () => {
    const old = readSku(ok([product]), '0001').data[0];
    expect(old).not.toHaveProperty('eligibleReleasedQuantity');
    expect(JSON.stringify(old)).not.toContain(secret);
    expect(() => readSku(ok([product]), '1')).toThrow();
    expect(tillResponses.products.safeParse(ok([product])).success).toBe(false);
    expect(tillResponses.products.parse(ok([{ ...product, eligibleReleasedQuantity: 0 }])).data[0])
      .toMatchObject({ stockQuantity: 12, eligibleReleasedQuantity: 0 });
    for (const patch of [{ version: 0 }, { tenantId: 'a', category: { id: 'c', name: '分類', tenantId: 'b' } }]) {
      expect(() => readSku(ok([{ ...product, ...patch }]), '0001')).toThrow();
    }
  });
  it('binds package selection to the immutable revision while allowing live stock to move', () => {
    const selected = tillResponses.candidates.parse(ok([candidate])).data[0];
    const current = { ...candidate, product: { ...product, stockQuantity: 11 } };
    expect(readResolvedPackage(ok(current), selected).product.stockQuantity).toBe(11);
    expect(JSON.stringify(selected)).not.toContain(secret);
    for (const change of [
      { packageId: 'other' }, { revisionId: 'other' }, { revision: 2 }, { label: '別盒' },
      { unitsPerPackage: null }, { unitsPerPackage: 2 }, { contents: '不同內容' }, { stockUnitLabel: '包' },
      { source: '別處' }, { validUntil: null }, { validFrom: end }, { product: { ...product, id: 'other' } },
    ]) expect(() => readResolvedPackage(ok({ ...candidate, ...change }), selected)).toThrow();
  });
  it('protects history, revision cardinality, exact identifiers and timestamps on create and edit', () => {
    expect(readPackageHistory(ok(body), 'p').packages[0].revisions).toHaveLength(1);
    expect(() => readPackageHistory(ok(body), 'other')).toThrow();
    expect(() => readPackageHistory(ok({ ...body, packages: [{ ...body.packages[0], revision: 2 }] }), 'p')).toThrow();
    expect(readSavedPackage(ok(revision), submission).id).toBe('r1');
    const prior = { packageId: 'box', expectedRevision: 1 };
    expect(() => readSavedPackage(ok(revision), submission, prior)).toThrow();
    expect(readSavedPackage(ok({ ...revision, id: 'r2', revision: 2 }), submission, prior).id).toBe('r2');
    for (const change of [{ identifierCount: 2 }, { source: 'other' }, { validUntil: null }, { actorId: '' },
      { reason: '另一原因' }, { identifiers: [{ namespace: 'MANUFACTURER', value: '1' }] }]) {
      expect(() => readSavedPackage(ok({ ...revision, ...change }), submission)).toThrow();
    }
    expect(packageRevisionBody.safeParse({ ...fields, identifiers: [...fields.identifiers, ...fields.identifiers] }).success).toBe(false);
    expect(packageRevisionBody.safeParse({ ...fields, validUntil: start }).success).toBe(false);
  });
});
