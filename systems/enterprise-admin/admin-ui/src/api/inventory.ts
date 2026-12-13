import { catalogParams, createSupplierSchema, updateSupplierSchema, createProductSchema, updateProductSchema,
    verifyProductWrite, verifySupplierWrite, readCatalog, readProducts, visibleProduct, catalogRights, legacySuppliers, supplierReply, productReply } from '../../../packages/contracts/src/v1/catalog';
import { confirmed, once } from './confirmed';
import { listSuppliersV1, readSupplierV1, createSupplierV1, changeSupplierV1,
    listProductsV1, readProductV1, createProductV1, changeProductV1 } from './contract-client.generated';
import type { InventoryProductPage, Product, Supplier } from '@pharmasaas/types';

export type { Product, Supplier };

export const inventoryApi = {
    // Suppliers
    getSuppliers: async (signal?: AbortSignal): Promise<Supplier[]> => {
        const { data } = confirmed(await listSuppliersV1({ signal }));
        return readCatalog(legacySuppliers, data).data;
    },
    getSupplierById: async (id: string, permissions: readonly string[] = []) => {
        const { data } = confirmed(await readSupplierV1(catalogParams.parse({ id })));
        const row = readCatalog(supplierReply, data).data;
        if (row.id !== id) throw new Error('回傳資料與指定編號不符');
        if (row.products && catalogRights(permissions).products) {
            if (new Set(row.products.map(p => p.id)).size !== row.products.length
                || row.products.some(p => p.supplierId !== undefined && p.supplierId !== id)) {
                throw new Error('供應商與所屬商品不符');
            }
            row.products = row.products.map(p => visibleProduct(p, permissions));
        }
        else delete row.products;
        return row;
    },
    createSupplier: async (payload: Partial<Supplier>) => {
        const input = createSupplierSchema.parse(payload);
        const { data } = confirmed(await createSupplierV1(input, once), 201);
        return verifySupplierWrite(readCatalog(supplierReply, data).data, input);
    },
    updateSupplier: async (id: string, payload: Partial<Supplier>) => {
        const input = updateSupplierSchema.parse(payload);
        const { data } = confirmed(await changeSupplierV1(catalogParams.parse({ id }), input, once));
        return verifySupplierWrite(readCatalog(supplierReply, data).data, input, id);
    },

    // Products
    getProducts: async (params?: { lowStock?: string; page?: string; search?: string }, signal?: AbortSignal, permissions: readonly string[] = []): Promise<InventoryProductPage> => {
        const { data } = confirmed(await listProductsV1({ params, ...(signal && { signal }) }));
        return readProducts(data, params, permissions);
    },
    getProductById: async (id: string, permissions: readonly string[] = []) => {
        const { data } = confirmed(await readProductV1(catalogParams.parse({ id })));
        const row = readCatalog(productReply, data).data;
        if (row.id !== id) throw new Error('回傳資料與指定編號不符');
        return visibleProduct(row, permissions);
    },
    createProduct: async (payload: Partial<Product>) => {
        const input = createProductSchema.shape.body.parse(payload);
        const { data } = confirmed(await createProductV1(input, once), 201);
        return verifyProductWrite(readCatalog(productReply, data).data, input);
    },
    updateProduct: async (id: string, payload: Partial<Product>) => {
        const input = updateProductSchema.shape.body.parse(payload);
        const { data } = confirmed(await changeProductV1(catalogParams.parse({ id }), input, once));
        return verifyProductWrite(readCatalog(productReply, data).data, input, id);
    },
};
