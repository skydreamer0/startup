import { describe, expect, it } from 'vitest';
import {
  catalogProjection, createProductSchema, updateProductSchema, createProductBatchSchema,
  createSupplierSchema, updateSupplierSchema, importNumber, productReply, supplierReply,
  readCatalog, readProducts, visibleProduct, verifyProductWrite, verifySupplierWrite,
  requireV1Reply, productQuery, xlsxDateRange, catalogRights, emptyQuery,
} from '../kernel/v1/catalog.generated';

const reply = (data: unknown) => ({ success: true, data });
const privateData = 'OMIT_FROM_WIRE';
const vendor = { id: 'v', tenantId: 't', name: '試算供應商', phone: privateData, address: privateData };
const product = {
  id: 'p', tenantId: 't', sku: '0007', name: '試算商品', safetyStock: 10, stockQuantity: 0,
  costPrice: '0.1000', retailPrice: '0.2', supplier: vendor, supplierId: 'v', password: privateData,
};
const create = { sku: '0007', name: product.name, costPrice: 0.1, retailPrice: 0.2 };
const page = { page: 1, limit: 50, data: [product], total: 1 };
const now = '2026-12-13T10:00:00.000Z';

describe('catalogue and legacy readers', () => {
  it('uses the travelling permission ceiling on old rows before caching, including nested joins', () => {
    const raw = reply(page);
    const [minimum] = readProducts(raw, {}, ['read:products']).data;
    expect(minimum).not.toHaveProperty('costPrice');
    expect(minimum.supplier).toEqual({ id: 'v', name: vendor.name });
    expect(JSON.stringify(minimum)).not.toContain(privateData);
    for (const cost of ['create:products','update:products','read:reports']) {
      expect(readProducts(raw, {}, [cost]).data[0].costPrice).toBe('0.1000');
    }
    const [contact] = readProducts(raw, {}, ['read:suppliers']).data;
    expect(contact.supplier?.phone).toBe(privateData);
    expect(contact).not.toHaveProperty('costPrice');
    expect(catalogRights(['read:orders']).crm).toBe(false);
    expect(readProducts(raw).data[0]).toEqual(minimum);
    expect(product.costPrice).toBe('0.1000');
  });
  it('does not drop a contradictory version, foreign scope or relation just because projection strips it', () => {
    for (const field of ['schemaVersion','version','payloadVersion','resultVersion']) {
      expect(() => readProducts(reply({ ...page, data: [{ ...product, supplier: { ...vendor, [field]: 2 } }] }))).toThrow();
    }
    for (const patch of [{ tenantId: 'foreign' }, { storeId: 'foreign' }, { tenantId: null }, { storeId: 1 }]) {
      expect(() => requireV1Reply(reply({ ...product, storeId: 's', supplier: { ...vendor, ...patch } }))).toThrow();
    }
    expect(() => requireV1Reply(reply(product), { tenantId: 'foreign' })).toThrow();
    expect(() => readProducts({ ...reply(page), error: { code: 'FAILED' } })).toThrow();
    expect(() => readProducts(reply({ ...page, data: [{ ...product, supplierId: 'foreign' }] }))).toThrow();
    expect(() => readProducts(reply({ ...page, data: [product, product], total: 2 }))).toThrow();
    expect(() => readProducts(reply({ ...page, page: 2 }))).toThrow();
    expect(() => readProducts(reply({ ...page, total: 0 }))).toThrow();
    expect(() => readProducts(reply(page), { page: '2' })).toThrow();
    expect(() => readProducts(reply(page), { page: ['1','2'] })).toThrow();
  });
  it('projects a server record without leaking cost via audit reasons or previous states', () => {
    const snapshot = { costPrice: '12.3456', status: 'RELEASED', expiryDate: now };
    const server = { ...product, createdAt: now, updatedAt: now, categoryId: null, category: null,
      stockUnitLabel: null, genericName: null, dosageForm: null, englishName: null,
      strength: null, description: null, licenseNumber: null, nhiCode: null };
    const masked = catalogProjection(['read:products']).item.parse(server);
    expect(masked).not.toHaveProperty('costPrice');
    expect(masked.supplier).toEqual({ name: vendor.name, id: 'v' });
    expect(catalogProjection(['update:products']).item.parse(server)).toHaveProperty('costPrice','0.1000');
    const audit = catalogProjection().audit;
    expect(audit.shape.before.parse(snapshot)).toEqual({ status: 'RELEASED', expiryDate: now });
    expect(audit.shape.after.parse(snapshot)).not.toHaveProperty('costPrice');
    expect(audit.shape).not.toHaveProperty('reason');
    const unavailable = readCatalog(productReply, reply({ ...product, stockQuantity: null }));
    expect(visibleProduct(unavailable.data).stockQuantity).toBeNull();
  });
  it('compares every submitted product field without equating different SKUs or masked and zero prices', () => {
    const body = createProductSchema.shape.body.parse(create);
    const row = readCatalog(productReply, reply(product)).data;
    expect(verifyProductWrite(row, body)).toMatchObject({ sku: '0007', stockQuantity: 0, costPrice: '0.1000' });
    for (const patch of [{ sku: '7' }, { name: 'another' }, { safetyStock: 0 }, { costPrice: undefined },
      { retailPrice: '0.2001' }, { costPrice: 0 }, { stockQuantity: 1 }, { stockQuantity: null }]) {
      expect(() => verifyProductWrite({ ...row, ...patch }, body)).toThrow();
    }
    const update = updateProductSchema.shape.body.parse({ strength: null, costPrice: 0.1 });
    expect(() => verifyProductWrite(row, update, 'p')).toThrow();
    expect(() => verifyProductWrite({ ...row, strength: null }, update, 'q')).toThrow();
    expect(verifyProductWrite({ ...row, strength: null, stockQuantity: 12 }, update, 'p').stockQuantity).toBe(12);
  });
  it('does not mistake another contact or an omitted nullable field for a supplier receipt', () => {
    const input = createSupplierSchema.parse({ name: '  試算供應商  ', deliveryReliability: 99.7, email: '' });
    const row = readCatalog(supplierReply, reply({ ...vendor, ...input, products: [product] })).data;
    expect(verifySupplierWrite(row, input)).not.toHaveProperty('products');
    expect(() => verifySupplierWrite({ ...row, email: null }, input)).toThrow();
    expect(() => verifySupplierWrite(row, { ...input, deliveryReliability: 99 }, 'v')).toThrow();
    expect(() => verifySupplierWrite(row, { name: input.name }, 'other')).toThrow();
    expect(() => verifySupplierWrite(row, { defectRate: null }, 'v')).toThrow();
  });
  it('rejects unsafe price coercion, contradictory edits, overflow and invalid selectors before sending', () => {
    expect(importNumber('0.0000')).toBe(0);
    expect(importNumber('99999999.9999')).toBe(99999999.9999);
    for (const bad of [null, undefined, '未提供', '', ' ', [], true, '0x10','0.00001', '1e3', 100000000, -1, Infinity]) {
      expect(importNumber(bad)).toBeUndefined();
    }
    expect(importNumber('2147483647', true)).toBe(2147483647);
    expect(importNumber('2147483648', true)).toBeUndefined();
    const receive = { productId: 'p', batchNumber: '0001', quantity: 1, expiryDate: now, costPrice: 1 };
    for (const scope of [{ tenantId: 't' }, { storeId: 's' }, { payloadVersion: 2 }, { actorId: 'a' }]) {
      expect(createProductSchema.shape.body.safeParse({ ...create, ...scope }).success).toBe(false);
      expect(createProductBatchSchema.body.safeParse({ ...receive, ...scope }).success).toBe(false);
      expect(updateSupplierSchema.safeParse({ name: 'S', ...scope }).success).toBe(false);
      expect(createSupplierSchema.safeParse({ name: 'S', ...scope }).success).toBe(false);
      expect(emptyQuery.safeParse(scope).success).toBe(false);
    }
    for (const patch of [{}, { stockQuantity: 0 }, { stockQuantity: 9 }, { name: undefined }]) {
      expect(updateProductSchema.shape.body.safeParse(patch).success).toBe(false);
    }
    for (const query of [{ page: ['1'] }, { page: '0' }, { page: '999999999', limit: '500' }, { limit: '501' }]) {
      expect(productQuery.safeParse(query).success).toBe(false);
    }
    expect(xlsxDateRange.safeParse({ from: '2025-02-29' }).success).toBe(false);
    expect(xlsxDateRange.safeParse({ from: '2024-03-01', to: '2024-02-29' }).success).toBe(false);
  });
});
