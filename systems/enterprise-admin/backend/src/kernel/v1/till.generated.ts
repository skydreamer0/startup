// Generated from packages/contracts/src/v1/till.ts.
import { z } from 'zod';
import { receiptPreviewHandshake as preview } from './receipt-print.generated';
import { productIdentifierSchema } from './identifier.generated';
import { forecastQuery, reorderForecastResult } from './customer.generated';
import { emptyQuery, readCatalog } from './catalog.generated';

const text = z.string().trim().min(1).max(1000);
export const packageIdentifierSchema = z.strictObject({
  namespace: z.enum(['MANUFACTURER', 'GTIN']),
  value: z.string().min(1).max(256).refine(value => !value.includes('\u0000')),
}).refine(value => productIdentifierSchema.safeParse(value).success, 'Invalid manufacturer code or GTIN');
export const packageRevisionBody = z.object({
  label: text,
  contents: text,
  stockUnitLabel: z.string().trim().min(1).max(80),
  unitsPerPackage: z.number().int().min(1).max(2147483647).nullable(),
  source: text,
  reason: text,
  validFrom: z.string().datetime({ offset: true }),
  validUntil: z.string().datetime({ offset: true }).nullable(),
  identifiers: z.array(packageIdentifierSchema).min(1).max(50),
}).strict().superRefine((data, context) => {
  if (data.validUntil && Date.parse(data.validUntil) <= Date.parse(data.validFrom)) {
    context.addIssue({ code: 'custom', path: ['validUntil'], message: 'End must be later than start' });
  }
  const keys = data.identifiers.map(item => JSON.stringify([item.namespace, item.value]));
  if (new Set(keys).size !== keys.length) {
    context.addIssue({ code: 'custom', path: ['identifiers'], message: 'Duplicate identifier in one package revision' });
  }
});
export const packageLookupSchema = { query: packageIdentifierSchema };
export const packageProductParams = z.object({ productId: z.string().uuid() }).strict();
export const packageParams = z.object({ productId: z.string().uuid(), packageId: z.string().uuid() }).strict();
export const packageRevisionSchema = { params: packageParams, body: z.object({
  expectedRevision: z.number().int().min(1), expectedRetired: z.boolean().default(false), data: packageRevisionBody,
}).strict() };
export const packageRetireSchema = { params: packageParams, body: z.object({
  expectedRevision: z.number().int().min(1), reason: text,
}).strict() };
export const packageResolveSchema = { body: z.object({
  identifier: packageIdentifierSchema,
  packageId: z.string().uuid(), revision: z.number().int().min(1),
}).strict() };
export type PackageRevisionInput = z.infer<typeof packageRevisionBody>;

// Preserve the literal identifier, including case, whitespace and leading zeroes.
export const productLookupSchema = {
  query: z.strictObject({ code: z.string().min(1) }).strict(),
};

export const posProductsSchema = {
  query: z.strictObject({
    q: z.string().optional(),
    categoryId: z.string().uuid().transform((id) => id.toLowerCase()).optional(),
    inStockOnly: z.enum(['true', 'false']).optional(),
  }),
};

// Older category controls sent a free-form filter that the endpoint ignores.
export const categoryQuery = posProductsSchema.query.extend({ categoryId: z.string().optional() });
export { emptyQuery, forecastQuery };

export const customerLookupSchema = {
  query: z.strictObject({
    q: z.string().trim().min(1),
  }),
};

export const customerRecommendationsSchema = {
  params: z.strictObject({
    customerId: z.string().uuid().transform((id) => id.toLowerCase()),
  }),
};

export const createPosCustomerSchema = {
  body: z.strictObject({
    phone: z.string().trim().min(1),
    name: z.string().trim().optional(),
  }),
};

export type CreatePosCustomerDto = z.infer<typeof createPosCustomerSchema.body>;

export const staffLoginBody = z.strictObject({ employeeCode: z.string().trim().min(1) });
const id = z.string().min(1);
export const receiptParams = z.strictObject({ orderId: id });
const positive = z.int().positive().max(2_147_483_647);
const quantity = z.int().nonnegative();
const when = z.iso.datetime({ offset: true });
const price = z.union([
  z.number().nonnegative().max(99_999_999.9999),
  z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?(?![\s\S])/),
]);
const ok = <T extends z.ZodType>(data: T) => z.object({ success: z.literal(true), data });
const staff = z.object({ id, fullName: z.string() });
const category = z.object({ id, name: z.string() });
const unique = <T extends { id: string }>(rows: T[]) => new Set(rows.map(row => row.id)).size === rows.length;
const product = z.object({
  id, sku: z.string(), name: z.string(), retailPrice: price, stockQuantity: z.int(),
  safetyStock: z.int().optional(), category: category.nullable().optional(), stockUnitLabel: id.nullable().optional(),
  // This field is gross released quantity. Never derive availability, price or an allocation from the absence of a field.
  eligibleReleasedQuantity: quantity.optional(),
});
const catalogue = product.extend({ eligibleReleasedQuantity: quantity });
const customerItem = { productId: id, name: z.string(), sku: z.string() };
const customer = z.object({
  id, name: z.string().nullable(), phone: z.string().nullable(),
  rfmSegment: z.enum(['vip', 'loyal', 'new', 'at_risk']),
  totalSpent: z.number(), purchaseCount: quantity, lastPurchaseDate: when.nullable(), daysSinceLastPurchase: quantity.nullable(),
  recentPurchases: z.array(z.object({ ...customerItem, quantity: positive, purchasedAt: when })).max(5),
  supplementDueItems: z.array(z.object({ ...customerItem, daysSincePurchase: quantity })).max(3),
});
const recommendation = { ...customerItem, retailPrice: z.number().nonnegative(), stockQuantity: positive };
const packageFields = {
  packageId: id, revision: positive, label: id, contents: id, unitsPerPackage: positive.nullable(),
  source: id, validFrom: when, validUntil: when.nullable(),
};
const candidate = z.object({
  ...packageFields, revisionId: id, stockUnitLabel: id.nullable(), product: product.extend({ stockQuantity: quantity }),
}).refine(row => (!row.validUntil || Date.parse(row.validUntil) > Date.parse(row.validFrom))
  && (row.product.stockUnitLabel === undefined || row.product.stockUnitLabel === row.stockUnitLabel));
const revisionIdentifier = z.object(packageIdentifierSchema.shape)
  .refine(value => productIdentifierSchema.safeParse(value).success);
const revision = z.object({
  ...packageFields, id, tenantId: id, actorId: id, reason: id, createdAt: when,
  retiredAt: when.nullable(), retiredById: id.nullable(), retirementReason: id.nullable(),
  identifierCount: positive.max(50), identifiers: z.array(revisionIdentifier).min(1).max(50),
}).refine(row => row.identifierCount === row.identifiers.length
  && new Set(row.identifiers.map(key => JSON.stringify([key.namespace, key.value]))).size === row.identifierCount
  && (!row.validUntil || Date.parse(row.validUntil) > Date.parse(row.validFrom))
  && (row.retiredAt === null ? !row.retiredById && !row.retirementReason : !!row.retiredById && !!row.retirementReason));
const packageRow = z.object({
  id, revision: positive, revisions: z.array(revision).min(1),
}).refine(row => row.revisions.length === row.revision && unique(row.revisions)
  && row.revisions.every((item, i) => item.packageId === row.id && item.revision === row.revision - i
    && (i === 0 || item.retiredAt !== null)));
const packages = z.object({
  product: product.extend({ stockUnitLabel: id.nullable(), safetyStock: z.int() }),
  packages: z.array(packageRow).refine(unique),
}).refine(history => new Set(history.packages.flatMap(row => row.revisions.map(r => r.tenantId))).size <= 1);

export const tillResponses = {
  login: ok(z.object({ accessToken: id, user: staff })),
  categories: ok(z.array(category).refine(unique)),
  products: ok(z.array(catalogue).max(100).refine(unique)),
  lookup: ok(z.array(catalogue).refine(unique)),
  // Keep the property read by the old switch dialog. Neither an address nor a sign-in barcode belongs here.
  staff: ok(z.array(staff.extend({ email: z.literal('') })).refine(unique)),
  customer: ok(customer.nullable()),
  created: ok(customer),
  hot: ok(z.array(z.object({ ...recommendation, reason: z.literal('HOT_SELLER'), quantitySold: positive })).max(3)),
  due: ok(z.array(z.object({
    ...recommendation, reason: z.literal('REPLENISHMENT_DUE'), lastPurchasedAt: when, daysSincePurchase: quantity,
  })).max(3)),
  forecast: reorderForecastResult,
  active: ok(z.object({ id, status: z.literal('OPEN'), openedAt: when, staff }).nullable()),
  receipt: ok(z.object({ buffer: z.string().min(1).base64() })),
  packages: ok(packages),
  saved: ok(revision),
  retired: ok(z.object({ packageId: id, revision: positive, retired: z.literal(true) })),
  candidates: ok(z.array(candidate).refine(rows => new Set(rows.map(row => row.packageId)).size === rows.length)),
  resolved: ok(candidate.refine(row => row.unitsPerPackage !== null && !!row.stockUnitLabel)),
};

export const tillCompat = {
  products: ok(z.array(product).max(100).refine(unique)),
  lookup: ok(z.array(product).refine(unique)),
  staff: ok(z.array(staff.transform(row => ({ ...row, email: '' }))).refine(unique)),
};

export function readTill<T extends z.ZodType>(schema: T, response: { status: number; data: unknown }, status = 200): z.output<T> {
  if (response.status !== status) throw new Error('未收到預期的回應狀態');
  return readCatalog(schema, response.data);
}
export function readStaffLogin(raw: unknown) {
  return readCatalog(tillResponses.login, raw).data;
}
export class SkuMismatchError extends Error {
  constructor(readonly mixed: boolean) {
    super('商品回條與查詢代碼不符');
  }
}

export function readSku(raw: unknown, code: string) {
  const result = readCatalog(tillCompat.lookup, raw);
  if (result.data.some(row => row.sku !== code)) throw new SkuMismatchError(result.data.some(row => row.sku === code));
  return result;
}
export function readPackageHistory(raw: unknown, productId: string) {
  const result = readCatalog(tillResponses.packages, raw).data;
  if (result.product.id !== productId) throw new Error('包裝資料與商品不符');
  return result;
}
export function readSavedPackage(raw: unknown, submitted: PackageRevisionInput, prior?: {
  packageId: string; expectedRevision: number;
}) {
  const row = readCatalog(tillResponses.saved, raw).data;
  const key = (v: { namespace: string; value: string }) => JSON.stringify([v.namespace, v.value]);
  const expected = new Set(submitted.identifiers.map(key));
  if (row.revision !== (prior?.expectedRevision ?? 0) + 1 || (prior && row.packageId !== prior.packageId)
      || row.retiredAt !== null || row.label !== submitted.label || row.contents !== submitted.contents
      || row.unitsPerPackage !== submitted.unitsPerPackage || row.reason !== submitted.reason || row.source !== submitted.source
      || row.identifierCount !== expected.size || row.identifiers.some(item => !expected.has(key(item)))
      || Date.parse(row.validFrom) !== Date.parse(submitted.validFrom)
      || (row.validUntil && Date.parse(row.validUntil)) !== (submitted.validUntil && Date.parse(submitted.validUntil))) {
    throw new Error('包裝回條與送出的版本不符，請先查閱歷程');
  }
  return row;
}
export function readResolvedPackage(raw: unknown, selected: z.output<typeof candidate>) {
  const row = readCatalog(tillResponses.resolved, raw).data;
  if (row.packageId !== selected.packageId || row.revision !== selected.revision
      || row.revisionId !== selected.revisionId || row.product.id !== selected.product.id
      || row.unitsPerPackage !== selected.unitsPerPackage || row.stockUnitLabel !== selected.stockUnitLabel
      || row.label !== selected.label || row.contents !== selected.contents || row.source !== selected.source
      || Date.parse(row.validFrom) !== Date.parse(selected.validFrom)
      || (row.validUntil && Date.parse(row.validUntil)) !== (selected.validUntil && Date.parse(selected.validUntil))) {
    throw new Error('包裝對照已變更，請重新查找');
  }
  return row;
}

const noQuery = { query: emptyQuery };
const historyPath = '/inventory/products/{productId}/packages';
export const tillOperations = [
  { method: 'post', path: '/pos/staff-login', operationId: 'loginPosStaffV1', public: true, ...noQuery,
    body: staffLoginBody, result: tillResponses.login, description: 'Start a kiosk session. Do not echo the submitted code.' },
  { method: 'get', path: '/pos/categories', operationId: 'listPosCategoriesV1',
    query: categoryQuery, result: tillResponses.categories, description: 'Read all categories independently of the current legacy product filters.' },
  { method: 'get', path: '/pos/products', operationId: 'listPosProductsV1', ...posProductsSchema,
    result: tillResponses.products, description: 'Read at most 100 products. Gross stock does not guarantee fulfilment.' },
  { method: 'get', path: '/pos/products/lookup', operationId: 'lookupPosProductV1', ...productLookupSchema,
    result: tillResponses.lookup, description: 'Exact SKU only, preserving spelling, whitespace and leading zeroes.' },
  { method: 'get', path: '/pos/staff', operationId: 'listPosStaffV1', ...noQuery, result: tillResponses.staff,
    description: 'Read staff names for sales attribution. The email placeholder is always empty.' },
  { method: 'get', path: '/pos/shift/active', operationId: 'readActivePosShiftV1', ...noQuery, result: tillResponses.active,
    description: 'Read an active shift, or null if none.' },
  { method: 'get', path: '/pos/receipt/{orderId}', operationId: 'readPosReceiptV1', ...noQuery,
    params: receiptParams, result: tillResponses.receipt,
    headers: z.object({ [preview.header]: z.literal(preview.version) }),
    responseHeaders: z.object({ [preview.header]: z.literal(preview.version) }), errorStatuses: [409],
    description: 'Read a Base64 UTF-8 preview of the original sale and tenders. Both peers must confirm preview version 1. No automatic print, retry or drawer action. Legacy callers lacking the preview header receive 409.' },
  { method: 'get', path: '/pos/customer-lookup', operationId: 'lookupPosCustomerV1', ...customerLookupSchema,
    result: tillResponses.customer, description: 'Read a bounded customer summary or null for no match.' },
  { method: 'post', path: '/pos/customers', operationId: 'createPosCustomerV1', ...noQuery, ...createPosCustomerSchema,
    code: 201, result: tillResponses.created, description: 'Create a customer from phone and optional name, without automatic replay.' },
  { method: 'get', path: '/pos/recommendations', operationId: 'readHotProductsV1', ...noQuery,
    result: tillResponses.hot, description: 'Read up to three hot sellers.' },
  { method: 'get', path: '/pos/recommendations/{customerId}', operationId: 'readDueProductsV1', ...noQuery,
    ...customerRecommendationsSchema, result: tillResponses.due, description: 'Read up to three replenishment suggestions.' },
  { method: 'get', path: '/pos/reorder-forecast', operationId: 'readPosReorderForecastV1', query: forecastQuery,
    result: tillResponses.forecast, description: 'Read the existing Pro reorder estimate.' },
  { method: 'get', path: '/pos/packages/lookup', operationId: 'lookupPosPackagesV1', ...packageLookupSchema,
    result: tillResponses.candidates, description: 'Look up a reviewed namespace. An unknown conversion cannot be sold.' },
  { method: 'post', path: '/pos/packages/resolve', operationId: 'resolvePosPackageV1', ...noQuery, ...packageResolveSchema,
    result: tillResponses.resolved, description: 'Confirm the selected, active and convertible revision before adding it to the cart.' },
  { method: 'get', path: historyPath, operationId: 'listProductPackagesV1', ...noQuery, params: packageProductParams,
    result: tillResponses.packages, description: 'Read revision history for one product, newest first per package.' },
  { method: 'post', path: historyPath, operationId: 'createProductPackageV1', ...noQuery, params: packageProductParams,
    code: 201, body: packageRevisionBody, result: tillResponses.saved, description: 'Record a first package revision and observed unit.' },
  { method: 'post', path: historyPath + '/{packageId}/revisions', operationId: 'reviseProductPackageV1', ...noQuery,
    ...packageRevisionSchema, code: 201, result: tillResponses.saved, description: 'Create a revision against the observed state.' },
  { method: 'post', path: historyPath + '/{packageId}/retire', operationId: 'retireProductPackageV1', ...noQuery,
    ...packageRetireSchema, result: tillResponses.retired, description: 'Retire the observed package revision.' },
] as const;
