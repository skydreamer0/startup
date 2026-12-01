// Paths are relative to backend/src. Public dependencies point from caller to owner.
export const publicDependencies = {
  pos: ['analytics', 'catalog', 'crm', 'inventory', 'orders', 'shifts', 'users'],
  inventory: ['catalog'],
};

// Remove an entry in the same change that removes its final import. New cross-module
// work uses the owner's public.ts; this is the complete list of legacy exceptions.
export const legacyImports = [
  { from: 'modules/crm/crm.routes.ts', to: 'modules/inventory/csv.controller.ts',
    names: ['CsvController'], owner: 'reporting/export and CRM', retire: '#182: move customer CSV routing to its owner with the versioned contract.' },
  { from: 'modules/orders/order.routes.ts', to: 'modules/inventory/csv.controller.ts',
    names: ['CsvController'], owner: 'reporting/export and fulfillment', retire: '#192: route order CSV reporting via the reporting contract.' },
  { from: 'modules/roles/roles.controller.ts', to: 'modules/users/users.service.ts',
    names: ['ServiceError'], owner: 'access', retire: '#184: share the access error contract when role/user interfaces converge.' },
  { from: 'modules/roles/roles.service.ts', to: 'modules/users/users.service.ts',
    names: ['ServiceError'], owner: 'access', retire: '#184: share the access error contract when role/user interfaces converge.' },
];

// Direct delegate operations on quantity-bearing models. Metadata and initial
// zero-stock writes are included so an undeclared writer cannot claim a metadata exemption.
// Count each source call site once (regardless of the number of rows it can change).
export const inventoryWriters = {
  'lib/inventory-posting.ts': { 'product.updateMany': 1, 'productBatch.create': 1,
    'productBatch.updateMany': 1, 'inventoryTransaction.create': 2, 'saleBatchAllocation.createMany': 1 },
  'lib/sale-stock.ts': { 'product.updateMany': 1 },
  'modules/inventory/csv.controller.ts': { 'product.create': 1 },
  'modules/inventory/inventory.service.ts': { 'product.create': 1, 'product.update': 1 },
  'modules/inventory/product-packages.service.ts': { 'product.updateMany': 1 },
  'modules/product-batches/batch-audit.service.ts': { 'productBatch.updateMany': 1, 'productBatchChange.create': 1 },
  'modules/product-batches/product-batches.service.ts': { 'productBatch.delete': 1, 'productBatchChange.create': 1 },
  'modules/excel/excel.service.ts': { 'product.create': 1, 'product.update': 1 },
};
