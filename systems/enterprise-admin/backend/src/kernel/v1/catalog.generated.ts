// Generated from packages/contracts/src/v1/catalog.ts.
import { z } from 'zod';

// Legacy v1 writes still use JSON numbers. Reject non-representable values
// before Decimal(12,4) could silently round them or raise a persistence error.
const price = z.number().finite().min(0).lt(100_000_000)
    .refine(n => /^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/.test(String(n)), 'Use at most four decimal places');
const int = z.int().min(0).max(2_147_483_647);
const supplierPercent = z.number().min(0).max(100).nullish();

export const createSupplierSchema = z.strictObject({
    name: z.string().trim().min(1, 'Name is required'),
    contactName: z.string().nullish(),
    email: z.string().email().or(z.literal('')).nullish(),
    phone: z.string().nullish(),
    address: z.string().nullish(),
    deliveryReliability: supplierPercent,
    defectRate: supplierPercent,
});

export const updateSupplierSchema = createSupplierSchema.partial().extend({
    rating: z.number().int().min(0).max(100).nullish(),
}).strict().refine(fields => Object.values(fields).some(field => field !== undefined), 'At least one supplier field is required');

export type CreateSupplierInput = z.infer<typeof createSupplierSchema>;
export type UpdateSupplierInput = z.infer<typeof updateSupplierSchema>;

const medicineText = (max: number) => z.string().trim().min(1).max(max)
    .refine(value => [...value].every(char => char.charCodeAt(0) > 31 && char.charCodeAt(0) !== 127), 'Single-line text is required');

export const createProductSchema = z.object({
    body: z.strictObject({
        sku: z.string().min(1, 'SKU is required'),
        name: z.string().min(1, 'Name is required'),
        englishName: medicineText(120).optional(),
        description: z.string().optional(),
        strength: medicineText(40).optional(),
        dosageForm: medicineText(40).optional(),
        genericName: medicineText(120).optional(),
        nhiCode: medicineText(40).optional(),
        licenseNumber: medicineText(120).optional(),
        categoryId: z.string().optional(),
        supplierId: z.string().optional(),
        costPrice: price,
        retailPrice: price,
        stockQuantity: z.literal(0).optional(),
        safetyStock: int.default(10),
    }),
});

export const updateProductSchema = z.object({
    body: z.strictObject({
        sku: z.string().min(1).optional(),
        name: z.string().min(1).optional(),
        englishName: medicineText(120).nullable().optional(),
        description: z.string().optional(),
        strength: medicineText(40).nullable().optional(),
        dosageForm: medicineText(40).nullable().optional(),
        genericName: medicineText(120).nullable().optional(),
        nhiCode: medicineText(40).nullable().optional(),
        licenseNumber: medicineText(120).nullable().optional(),
        categoryId: z.string().optional(),
        supplierId: z.string().optional(),
        costPrice: price.optional(),
        retailPrice: price.optional(),
        stockQuantity: z.never().optional(),
        safetyStock: int.optional(),
    }).refine(v => Object.values(v).some(field => field !== undefined), 'No product fields supplied'),
});

const batchStatus = z.enum(['RELEASED', 'QUARANTINE', 'BLOCKED']);
const cost = price.refine(n => n > 0, 'costPrice must be a positive number');

export const createProductBatchSchema = {
  body: z.strictObject({
    productId: z.string().min(1, 'productId is required'),
    batchNumber: z.string().min(1, 'batchNumber is required'),
    expiryDate: z.string().datetime({ message: 'expiryDate must be a valid ISO 8601 datetime string' }),
    quantity: z.number().int().positive('quantity must be a positive integer').max(2_147_483_647),
    costPrice: cost,
    status: batchStatus.optional(),
    reason: z.unknown().optional(),
  }).superRefine((data, ctx) => {
    if (data.status === 'RELEASED' && (typeof data.reason !== 'string' || !data.reason.trim() || data.reason.trim().length > 1000)) {
      ctx.addIssue({ code: 'custom', path: ['reason'], message: '初次放行必須填寫原因' });
    }
  }).transform(data => ({ ...data, reason: data.status === 'RELEASED' ? (data.reason as string).trim() : undefined })),
};

export const updateProductBatchSchema = {
  body: z.object({
    quantity: z.never().optional(),
    costPrice: z.never().optional(),
    expiryDate: z.never().optional(),
    status: z.never().optional(),
  }).strict(),
};

export const getProductBatchesSchema = {
  query: z.object({
    productId: z.string().min(1).optional(),
    expiringSoon: z.enum(['true', 'false']).optional().transform(v => v === 'true'),
  }).strict(),
};

const reason = z.string().trim().min(1, '請填寫更正原因').max(1000);
export const changeBatchStatusSchema = { body: z.object({
  status: batchStatus, reason,
}).strict() };
export const correctBatchExpirySchema = { body: z.object({
  expiryDate: z.string().datetime(), reason,
}).strict() };
export const correctBatchCostSchema = { body: z.object({
  costPrice: cost, reason,
}).strict() };
export const batchHistorySchema = { query: z.object({ cursor: z.string().min(1).optional() }).strict() };

const key = z.string().min(1); // Historical fixtures include pre-UUID identifiers.
const stamp = z.iso.datetime({ precision: 3 });
// CSV and workbook exports may contain unavailable cells. The importer
// must not turn a masked cost or an invalid decimal into a new price.
export function importNumber(input: unknown, quantity = false): number | undefined {
    if (typeof input !== 'string' && typeof input !== 'number') return undefined;
    const text = String(input).trim();
    if (!(quantity ? /^\d+$/ : /^\d+(?:\.\d{1,4})?$/).test(text)) return undefined;
    const parsed = (quantity ? int : price).safeParse(Number(text));
    return parsed.success ? parsed.data : undefined;
}
const money = z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?$/);
export const catalogParams = z.strictObject({ id: key });
export const emptyQuery = z.strictObject({});
export const productQuery = z.strictObject({
    search: z.string().max(120).optional(),
    lowStock: z.enum(['', 'false', 'true']).optional(),
    page: z.string().regex(/^[1-9]\d{0,9}$/).optional(),
    limit: z.string().regex(/^[1-9]\d{0,2}$/).refine(n => Number(n) <= 500).optional(),
}).refine(q => (Number(q.page ?? 1) - 1) * Number(q.limit ?? 50) <= 2_147_483_647);

const named = { id: key, name: z.string() };
const dates = { createdAt: stamp, updatedAt: stamp };
const row = { ...named, ...dates, tenantId: key };
const nullableText = z.string().nullable();
const supplier = z.object({ ...row, contactName: nullableText, email: nullableText, phone: nullableText,
    address: nullableText, rating: z.int().nullable(), deliveryReliability: z.number().nullable(), defectRate: z.number().nullable() });
const supplierName = z.object(named);
const category = z.object({ ...row, description: nullableText });
const product = z.object({
    ...row, sku: key, englishName: nullableText, description: nullableText, strength: nullableText,
    dosageForm: nullableText, genericName: nullableText, nhiCode: nullableText, licenseNumber: nullableText,
    categoryId: nullableText, supplierId: nullableText, stockUnitLabel: nullableText, retailPrice: money,
    costPrice: money.optional(), stockQuantity: z.int(), safetyStock: int, isLowStock: z.boolean().optional(),
    supplier: z.union([supplier, supplierName]).nullable().optional(), category: category.nullable().optional(),
});

const allocation = z.object({
    id: key, storeId: key, tenantId: key, productId: key, batchId: key, movementId: key,
    quantity: int, expiryDateAtSale: stamp, createdAt: stamp,
    orderId: key, orderItemId: key,
    order: z.object({ id: key, orderNumber: nullableText, createdAt: stamp }),
});
const movement = z.object({
    id: key, storeId: key, tenantId: key, productId: key, batchId: key, quantity: z.int(),
    type: z.literal('IN'), createdAt: stamp, stockLocationId: nullableText, costPriceAtReceipt: money.nullable().optional(),
});
const batch = z.object({
    id: key, tenantId: key, storeId: key, productId: key, batchNumber: key, expiryDate: stamp, quantity: z.int(),
    status: batchStatus, costPrice: money.optional(), receivedAt: stamp,
    product: z.object({ ...named, sku: key }).optional(),
    saleAllocations: z.array(allocation).max(100).optional(),
    _count: z.object({ saleAllocations: int }).optional(), receiptMovements: z.array(movement).optional(),
});
const snapshot = z.object({ status: batchStatus, expiryDate: stamp, costPrice: money.optional() });
const change = z.object({ id: key, tenantId: key, productId: key, batchId: key, actorId: key,
    operation: z.enum(['INITIAL_RELEASE', 'STATUS', 'COST', 'EXPIRY']),
    before: z.union([snapshot, z.object({ exists: z.literal(false) })]), after: snapshot,
    reason: z.string().optional(), createdAt: stamp });

export function catalogRights(permissions: readonly string[] = []) {
    return {
        cost: ['create:products', 'update:products', 'read:reports'].some(name => permissions.includes(name)),
        orders: permissions.includes('read:orders'), products: permissions.includes('read:products'),
        crm: permissions.includes('read:crm'), suppliers: permissions.includes('read:suppliers'),
    };
}

// Make missing fields unavailable at the HTTP boundary, including historical
// snapshots and supplier/product joins. Never use an invented zero cost.
export function catalogProjection(permissions: readonly string[] = []) {
    const rights = catalogRights(permissions);
    const item = (rights.cost ? product : product.omit({ costPrice: true })).extend({
        supplier: (rights.suppliers ? supplier : supplierName).nullable().optional(),
    });
    const vendor = rights.products ? supplier.extend({ products: z.array(item).optional() }) : supplier;
    // Physical trace v1 includes the existing order/line reference even for
    // product-only readers. It must never include the customer or payment.
    const incoming = rights.cost ? movement : movement.omit({ costPriceAtReceipt: true });
    const lot = (rights.cost ? batch : batch.omit({ costPrice: true })).extend({
        saleAllocations: z.array(allocation).max(100).optional(), receiptMovements: z.array(incoming).optional(),
    });
    const visible = snapshot.omit({ costPrice: true });
    const audit = rights.cost ? change : change.omit({ reason: true }).extend({
        before: z.union([visible, z.object({ exists: z.literal(false) })]), after: visible,
    });
    return { item, vendor, lot, audit };
}

const success = <T extends z.ZodType>(data: T) => z.object({ success: z.literal(true), data });
export const catalogPage = z.object({
    data: z.array(product).max(500), page: int.positive(), limit: int.positive().max(500), total: int,
    observedAt: stamp.optional(), filter: z.object({ search: z.string().nullable(), lowStock: z.boolean() }).optional(),
}).refine(p => p.data.length <= p.limit && new Set(p.data.map(r => r.id)).size === p.data.length
    && (p.filter === undefined) === (p.observedAt === undefined)
    && p.data.every(r => (r.isLowStock === undefined || r.isLowStock === (r.stockQuantity <= r.safetyStock))
        && (!p.filter?.lowStock || r.stockQuantity <= r.safetyStock)));
export const batchPage = z.object({ items: z.array(change).max(50), nextCursor: key.nullable() })
    .refine(page => (!page.nextCursor || (page.items.length === 50 && page.nextCursor === page.items[49].id))
        && new Set(page.items.map(x => x.id)).size === page.items.length);
export const catalogResponses = {
    suppliers: success(z.array(supplier)),
    supplier: success(supplier.extend({ products: z.array(product).optional() })),
    products: success(catalogPage),
    product: success(product),
    batches: success(z.array(batch)),
    batch: success(batch),
    history: success(batchPage),
    deleted: success(z.null()),
};

export function supportedV1(value: unknown) {
    if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
    const input = value as Record<string, unknown>;
    return ['schemaVersion', 'version', 'resultVersion', 'payloadVersion'].every(k => input[k] === undefined || input[k] === 1);
}
export function requireV1Reply(raw: unknown, scope: { tenantId?: string; storeId?: string } = {}) {
    if (!supportedV1(raw) || (raw as { error?: unknown }).error != null) throw new Error('無法識別資料版本或回應狀態');
    // Check version markers before projecting away unknown fields. Nested product,
    // package and paging rows can have independent wire versions.
    // Older payloads omit scope. Explicit selectors in a relation must never
    // disagree with their parent, another row or the authenticated request.
    const observed = { ...scope };
    const pending: unknown[] = [raw];
    const seen = new Set<object>();
    while (pending.length) {
        const value = pending.pop();
        if (!value || typeof value !== 'object') continue;
        if (seen.has(value)) continue;
        seen.add(value);
        if (!Array.isArray(value) && !supportedV1(value)) throw new Error('無法識別資料版本');
        for (const key of ['tenantId', 'storeId'] as const) {
            if (!Object.prototype.hasOwnProperty.call(value, key)) continue;
            const id: unknown = Reflect.get(value, key);
            if (typeof id !== 'string' || !id.trim() || (observed[key] !== undefined && observed[key] !== id)) {
                throw new Error('資料所屬範圍不符');
            }
            observed[key] = id;
        }
        for (const field of Object.values(value)) if (field && typeof field === 'object') pending.push(field);
    }
}

export function readCatalog<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
    requireV1Reply(raw);
    return schema.parse(raw);
}

// The original consumer accepted a narrower record. Keep null quantities
// as unknown and visible for reconciliation. Never coerce null into zero.
const legacyMoney = z.union([money, price]);
const legacyVendor = supplier.partial().extend(named);
const legacyProduct = product.partial().extend({
    ...named, sku: key, costPrice: legacyMoney.optional(), retailPrice: legacyMoney,
    stockQuantity: z.int().nullable(), safetyStock: int.nullable(),
    supplier: legacyVendor.nullable().optional(), category: z.object(named).nullable().optional(),
});
export const legacySuppliers = success(z.array(legacyVendor)
    .refine(rows => new Set(rows.map(row => row.id)).size === rows.length));
export const supplierReply = success(legacyVendor.extend({ products: z.array(legacyProduct).optional() }));
export const productReply = success(legacyProduct);
// Reapply the current session's grants to historical responses before they
// enter the browser cache. The server independently projects all new responses.
export function visibleProduct(row: z.output<typeof legacyProduct>, permissions: readonly string[] = []) {
    for (const kind of ['supplier', 'category'] as const) {
        const ref = kind === 'supplier' ? row.supplierId : row.categoryId;
        if (row[kind] && ref !== undefined && row[kind]?.id !== ref) throw new Error('商品關聯與原編號不符');
    }
    const visible = { ...row };
    const rights = catalogRights(permissions);
    if (!rights.cost) delete visible.costPrice;
    if (visible.supplier && !rights.suppliers) visible.supplier = supplierName.parse(visible.supplier);
    return visible;
}
// A legacy row can use decimal strings while the original request used
// JSON numbers. Compare only validated prices numerically, never identifiers.
function verifySubmittedFields(row: object, input: object) {
    for (const [field, value] of Object.entries(input)) {
        if (value === undefined) continue;
        const saved: unknown = Reflect.get(row, field);
        if ((field === 'costPrice' || field === 'retailPrice' ? importNumber(saved) : saved) !== value) {
            throw new Error('回傳資料和送出的內容不符，請先查回原紀錄');
        }
    }
}
export function verifyProductWrite(row: z.output<typeof legacyProduct>,
    input: z.output<typeof updateProductSchema.shape.body> | z.output<typeof createProductSchema.shape.body>,
    expectedId?: string) {
    if (expectedId === undefined ? row.stockQuantity !== 0 : row.id !== expectedId) {
        throw new Error('商品回條與原操作不符，請先查回原紀錄');
    }
    verifySubmittedFields(row, input);
    // No supplier contact data is needed to confirm a product write.
    return visibleProduct(row, [expectedId === undefined ? 'create:products' : 'update:products']);
}
export function verifySupplierWrite(row: z.output<typeof supplierReply>['data'],
    input: CreateSupplierInput | UpdateSupplierInput, expectedId?: string) {
    if (expectedId !== undefined && row.id !== expectedId) throw new Error('回傳資料與指定編號不符');
    verifySubmittedFields(row, input);
    return legacyVendor.parse(row);
}

export function readBatchList(raw: unknown, productId?: string, permissions: readonly string[] = []) {
    const reply = readCatalog(catalogResponses.batches, raw);
    const rows = reply.data;
    if (new Set(rows.map(r => r.id)).size !== rows.length
        || new Set(rows.map(r => r.tenantId)).size > 1 || new Set(rows.map(r => r.storeId)).size > 1
        || rows.some(r => (productId && r.productId !== productId) || (r.product && r.product.id !== r.productId))) {
        throw new Error('批次與查詢範圍不符');
    }
    const projection = catalogProjection(permissions);
    return { ...reply, data: rows.map(row => projection.lot.parse(row)) };
}
export function readBatchChange(raw: unknown, batchId: string, cursor?: string, permissions: readonly string[] = []) {
    const result = readCatalog(catalogResponses.history, raw).data;
    if (result.items.some(item => item.batchId !== batchId || item.id === cursor)
        || new Set(result.items.map(item => item.tenantId)).size > 1
        || new Set(result.items.map(item => item.productId)).size > 1) throw new Error('批次紀錄不符');
    const projection = catalogProjection(permissions);
    return { ...result, items: result.items.map(row => projection.audit.parse(row)) };
}
const legacyPage = success(z.object({
    data: z.array(legacyProduct).max(500), page: int.positive(), limit: int.positive().max(500), total: int,
    filter: z.undefined().optional(), observedAt: z.undefined().optional(),
}));
export function readProducts(raw: unknown, query: unknown = {}, permissions: readonly string[] = []) {
    const req = productQuery.parse(query);
    const result = readCatalog(z.union([catalogResponses.products, legacyPage]), raw).data;
    if (result.page !== Number(req.page ?? 1) || (req.limit && result.limit !== Number(req.limit))
        || result.data.length !== Math.min(result.limit, Math.max(0, result.total - (result.page - 1) * result.limit))
        || new Set(result.data.map(p => p.id)).size !== result.data.length
        || (result.filter && (result.filter.search !== (req.search?.trim() || null)
        || result.filter.lowStock !== (req.lowStock === 'true')))) throw new Error('商品資料與查詢條件不符');
    return { ...result, data: result.data.map(row => visibleProduct(row, permissions)) };
}
export const exportProjectionHeader = 'x-pharmacy-projection';
export type ExportSubject = 'products' | 'customers' | 'orders' | 'inventory';
export function exportProjection(subject: ExportSubject, format: 'xlsx' | 'csv') {
    return 'v1.' + subject + '.' + format;
}


const ordered = <T extends { start?: string; end?: string; from?: string; to?: string }>(v: T) => {
    const start = v.start ?? v.from, end = v.end ?? v.to;
    return !start || !end || Date.parse(start) <= Date.parse(end);
};
const endpoint = z.union([z.iso.date(), z.iso.datetime({ offset: true })]);
export const csvDateRange = z.strictObject({ start: endpoint.optional(), end: endpoint.optional() })
    .refine(q => Boolean(q.start) === Boolean(q.end) && ordered(q));
export const xlsxDateRange = z.strictObject({ from: endpoint.optional(), to: endpoint.optional() }).refine(ordered);
const digest = z.string().regex(/^[a-f0-9]{64}$/);
const importCounts = z.object({
    created: int, updated: int, errors: z.array(z.object({ row: int, message: z.string() })),
    warnings: z.array(z.string()),
});
export const previewResponse = success(importCounts.extend({
    previewToken: key, fileHash: digest, normalizedRevision: digest, expiresAt: z.int().positive(),
}));
export const importedResponse = success(importCounts);
export const csvImportResponse = success(z.object({
    created: int, skipped: int, errors: z.array(z.string()), warnings: z.array(z.string()),
}));

const c = catalogResponses;
const params = catalogParams;
const noQuery = { query: emptyQuery };
const legacyWrite = 'Single v1 write. Check the original before repeating if the outcome is unknown.';
const batchUpdate = 'Separate, reasoned correction. No change to historical sales or the physical quantity.';
const csv = 'text/csv';
const xlsx = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
export const catalogOperations = [
    { method: 'get', path: '/inventory/suppliers', operationId: 'listSuppliersV1', ...noQuery, result: c.suppliers,
        description: 'Supplier metadata by name and ID.' },
    { method: 'get', path: '/inventory/suppliers/{id}', operationId: 'readSupplierV1', params, ...noQuery, result: c.supplier,
        description: 'Related products require product access. Cost fields follow the stock workspace.' },
    { method: 'post', path: '/inventory/suppliers', operationId: 'createSupplierV1', body: createSupplierSchema,
        code: 201, result: c.supplier, description: legacyWrite },
    { method: 'put', path: '/inventory/suppliers/{id}', operationId: 'changeSupplierV1', params, body: updateSupplierSchema,
        result: c.supplier, description: legacyWrite },
    { method: 'get', path: '/inventory/products', operationId: 'listProductsV1', query: productQuery, result: c.products,
        description: 'By name and ID. Page starts at 1, default 50, maximum 500. Observation is not a stock guarantee.' },
    { method: 'get', path: '/inventory/products/{id}', operationId: 'readProductV1', params, ...noQuery, result: c.product,
        description: 'Supplier contact and original cost are permission-dependent.' },
    { method: 'post', path: '/inventory/products', operationId: 'createProductV1', body: createProductSchema.shape.body,
        code: 201, result: c.product, description: 'New SKU with zero physical units. ' + legacyWrite },
    { method: 'put', path: '/inventory/products/{id}', operationId: 'changeProductV1', params, body: updateProductSchema.shape.body,
        result: c.product, description: 'Stock quantity is not writable. ' + legacyWrite },
    { method: 'get', path: '/product-batches', operationId: 'listBatchesV1', ...getProductBatchesSchema, result: c.batches,
        description: 'Expiry then ID. All matching lots, including expired and not released.' },
    { method: 'get', path: '/product-batches/{id}', operationId: 'readBatchV1', params, ...noQuery, result: c.batch,
        description: 'Most recent 100 allocations and count. Order reference only. Receipt costs require a separate grant.' },
    { method: 'get', path: '/product-batches/{id}/history', operationId: 'readBatchChangesV1', params,
        ...batchHistorySchema, result: c.history, description: 'Most recent 50 changes by timestamp and ID. Exclusive cursor.' },
    { method: 'post', path: '/product-batches', operationId: 'receiveBatchV1', ...createProductBatchSchema, code: 201,
        result: c.batch, description: 'Received by batch, initially quarantined unless explicitly released. ' + legacyWrite },
    { method: 'patch', path: '/product-batches/{id}', operationId: 'refuseDirectBatchChangesV1', params, ...updateProductBatchSchema,
        rejection: 400, description: 'Retired direct mutation channel. Always rejects. Use the audited operation.' },
    { method: 'delete', path: '/product-batches/{id}', operationId: 'deleteEmptyBatchV1', params,
        result: c.deleted, description: 'Rejects referenced or nonempty lots. ' + legacyWrite },
    { method: 'post', path: '/product-batches/{id}/status', operationId: 'changeBatchDispositionV1', params,
        ...changeBatchStatusSchema, result: c.batch, description: batchUpdate },
    { method: 'post', path: '/product-batches/{id}/expiry-corrections', operationId: 'correctBatchExpiryV1', params,
        ...correctBatchExpirySchema, result: c.batch, description: batchUpdate },
    { method: 'post', path: '/product-batches/{id}/cost-corrections', operationId: 'correctBatchCostV1', params,
        ...correctBatchCostSchema, result: c.batch, description: batchUpdate },
    { method: 'get', path: '/inventory/products/export/csv', operationId: 'exportProductsCsvV1', projection: exportProjection('products', 'csv'), ...noQuery,
        media: csv, description: 'Product metadata. Redacted cost cells are not zero or importable estimates.' },
    { method: 'get', path: '/orders/export/csv', operationId: 'exportOrdersCsvV1', projection: exportProjection('orders', 'csv'), query: csvDateRange,
        media: csv, description: 'Both range endpoints or neither. Customer names require CRM read access.' },
    { method: 'get', path: '/crm/customers/export/csv', operationId: 'exportCustomersCsvV1', projection: exportProjection('customers', 'csv'), ...noQuery,
        media: csv, description: 'Restricted CRM export.' },
    { method: 'post', path: '/inventory/products/import/csv', operationId: 'importProductsCsvV1',
        upload: { field: 'file', maxBytes: 5242880 }, result: csvImportResponse, description: 'Stock quantities are never imported.' },
    { method: 'get', path: '/excel/export/orders', operationId: 'exportOrdersWorkbookV1', projection: exportProjection('orders', 'xlsx'), query: xlsxDateRange,
        media: xlsx, description: 'Order headers and items. Customer details require CRM read access.' },
    { method: 'get', path: '/excel/export/products', operationId: 'exportProductsWorkbookV1', projection: exportProjection('products', 'xlsx'), ...noQuery,
        media: xlsx, description: 'Product, supplier and category sheets. Redacted amounts are unavailable.' },
    { method: 'get', path: '/excel/export/customers', operationId: 'exportCustomersWorkbookV1', projection: exportProjection('customers', 'xlsx'), ...noQuery,
        media: xlsx, description: 'Restricted CRM export.' },
    { method: 'get', path: '/excel/export/inventory', operationId: 'exportInventoryWorkbookV1', projection: exportProjection('inventory', 'xlsx'), ...noQuery,
        media: xlsx, description: 'Inventory status. No write or stock reconciliation.' },
    { method: 'post', path: '/excel/import/products/preview', operationId: 'previewProductImportV1',
        upload: { field: 'file', maxBytes: 10485760 }, result: previewResponse, description: 'Preview only. File and parser identity are bound to the confirmation.' },
    { method: 'post', path: '/excel/import/products/confirm', operationId: 'confirmProductImportV1',
        upload: { field: 'file', maxBytes: 10485760, token: 'previewToken' }, result: importedResponse,
        description: 'Same workbook and preview token only. Does not import stock levels.' },
] as const;
