// Paths are relative to backend/src. Public dependencies point from caller to owner.
export const publicDependencies = {
  pos: ['analytics', 'catalog', 'crm', 'inventory', 'orders', 'shifts', 'store-policy', 'users'],
  inventory: ['catalog', 'receiving-drafts', 'store-policy'],
  reports: ['catalog'],
  excel: ['inventory'],
  'daily-settlements': ['store-policy'],
  organization: ['store-policy'],
  shifts: ['store-policy'],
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
  'lib/inventory-posting.ts': { 'productBatch.create': 2, 'productBatch.updateMany': 3,
    'saleBatchAllocation.createMany': 1, 'receiptCostLayer.create': 1 },
  'lib/stock-ledger.ts': { 'inventoryTransaction.create': 1, 'product.updateMany': 1,
    'stockBalance.create': 1, 'stockBalance.updateMany': 2, 'stockEntry.createMany': 1 },
  'modules/inventory/reservations.service.ts': { 'stockReservation.createMany': 1, 'stockReservationEvent.create': 3 },
  'lib/sale-stock.ts': { 'product.updateMany': 1 },
  'modules/inventory/inventory.service.ts': { 'product.create': 1, 'product.update': 1 },
  'modules/inventory/product-packages.service.ts': { 'product.updateMany': 1 },
  'modules/product-batches/batch-audit.service.ts': { 'productBatch.updateMany': 1, 'productBatchChange.create': 1 },
  'modules/product-batches/product-batches.service.ts': { 'productBatch.delete': 1, 'productBatchChange.create': 1 },
};
