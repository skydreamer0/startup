import { catalogRights } from '../../kernel/v1/catalog.generated';
import type { FileRule } from './file-release';

const products = ['read:products'] as const;
const orders = ['read:orders'] as const;
const customers = ['read:crm'] as const;
const productCost: FileRule['fields'] = grants => catalogRights(grants).cost ? ['cost'] : [];
const orderCustomers: FileRule['fields'] = grants => catalogRights(grants).crm ? ['customers'] : [];

// Match the actual CSV and XLSX projections, including the optional Suppliers sheet.
// A change between equivalent cost grants is fine within the initial request ceiling.
export const catalogFiles = {
  productsCsv: { target: 'products.csv', required: products, fields: productCost },
  customersCsv: { target: 'customers.csv', required: customers, fields: () => ['customers'] },
  ordersCsv: { target: 'orders.csv', required: orders, fields: orderCustomers },
  productsXlsx: {
    target: 'products.xlsx', required: products, starter: true,
    fields: grants => catalogRights(grants).suppliers
      ? [...productCost(grants), 'supplierContacts'] : productCost(grants),
  },
  customersXlsx: { target: 'customers.xlsx', required: customers, starter: true, fields: () => ['customers'] },
  ordersXlsx: { target: 'orders.xlsx', required: orders, starter: true, fields: orderCustomers },
  inventoryXlsx: { target: 'inventory.xlsx', required: products, starter: true, fields: productCost },
} satisfies Record<string, FileRule>;
