import { describe, expect, it } from 'vitest';
import { catalogFiles as files } from './catalog-files';

describe('catalog release projections', () => {
  it.each(['create:products', 'update:products', 'read:reports'])('retains the existing %s cost entitlement', grant => {
    for (const rule of [files.productsCsv, files.productsXlsx, files.inventoryXlsx]) {
      expect(rule.fields(['read:products'])).toEqual([]);
      expect(rule.fields(['read:products', grant])).toEqual(['cost']);
    }
    expect(files.productsXlsx.fields([grant, 'read:suppliers'])).toEqual(['cost', 'supplierContacts']);
  });

  it('keeps contact sheets separate from a supplier display name', () => {
    expect(files.productsXlsx.fields(['read:suppliers'])).toEqual(['supplierContacts']);
    expect(files.productsCsv.fields(['read:suppliers'])).toEqual([]);
    expect(files.inventoryXlsx.fields(['read:suppliers'])).toEqual([]);
  });

  it('rechecks order contacts only when the submitted export included that projection', () => {
    for (const rule of [files.ordersCsv, files.ordersXlsx]) {
      expect(rule.fields(['read:orders', 'read:reports'])).toEqual([]);
      expect(rule.fields(['read:orders', 'read:crm'])).toEqual(['customers']);
    }
    for (const rule of [files.customersCsv, files.customersXlsx]) {
      expect(rule.required).toEqual(['read:crm']);
      expect(rule.fields()).toEqual(['customers']);
    }
  });

  it('keeps the starter gate on the four workbooks only', () => {
    expect(Object.values(files).filter(rule => 'starter' in rule && rule.starter)
      .map(rule => rule.target).sort()).toEqual(['customers.xlsx', 'inventory.xlsx', 'orders.xlsx', 'products.xlsx']);
  });
});
