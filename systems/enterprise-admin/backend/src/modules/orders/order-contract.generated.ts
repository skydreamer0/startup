// Generated from packages/contracts/src/v1/orders.ts.
// Keep pending general orders separate from POS receipts and refund events.
// These adapters work at the JSON boundary, never on Prisma internal rows.
import { z } from 'zod';
import { scaledInteger } from '../../kernel/common/exact-decimal.generated';

const id = z.string().min(1);
const count = z.int().positive().max(2_147_483_647);
const decimal = z.union([z.string().regex(/^(?:0|[1-9]\d*)(?:\.\d+)?(?![\s\S])/), z.number().nonnegative()]);
// Legacy decimals may be numbers or strings. Check the corresponding
// stored column bounds before showing a figure, keeping six places for rates.
const money = decimal.refine(value => /^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?(?![\s\S])/.test(String(value)));
const discountRateExact = decimal.refine(value => /^(?:0|[1-9]\d{0,5})(?:\.\d{1,6})?(?![\s\S])/.test(String(value)));
const lifecycle = z.enum(['pending', 'paid', 'shipped', 'completed', 'cancelled']);
export const orderParams = z.strictObject({ id });
export const todayOrdersQuery = z.strictObject({ shiftId: id.optional() });
const orderState = id.refine(value => value === 'refunded' || lifecycle.safeParse(value).success, 'Unknown order status');
const paymentState = id.refine(value => ['unpaid', 'paid', 'partially_refunded', 'refunded'].includes(value));
export const orderFilter = z.strictObject({ customerId: id.optional(), status: orderState.optional() });
export const createOrderBody = z.strictObject({
  customerId: id,
  items: z.array(z.strictObject({ productId: id, quantity: count })).min(1),
  shippingAddress: z.string().optional(),
});
export const updateOrderBody = z.strictObject({ status: lifecycle });
export const posOrderParams = z.strictObject({ orderId: id });
export type CreateOrderDto = z.infer<typeof createOrderBody>;

const timestamp = z.iso.datetime({ offset: true });
const contact = z.object({ name: z.string().nullable(), phone: z.string().nullable() });
const product = z.object({ id, name: z.string(), sku: z.string() });
const allocation = z.object({
  id, orderId: id, orderItemId: id, productId: id, batchId: id, movementId: id,
  quantity: count, expiryDateAtSale: timestamp, createdAt: timestamp,
  batch: z.object({ id, batchNumber: id, expiryDate: timestamp }),
});
const line = z.object({
  id, orderId: id.optional(), productId: id, quantity: count, unitPrice: money,
  finalUnitPrice: money.nullable(), discountRate: z.number().optional(),
  discountRateExact: discountRateExact.nullable().optional(), netAmount: money.nullable().optional(),
  packageRevisionId: id.nullable().optional(), packageCount: count.nullable().optional(),
  unitsPerPackage: count.nullable().optional(), stockUnitAtSale: z.string().nullable().optional(),
});
const detailLine = line.extend({ product, batchAllocations: z.array(allocation).optional() });
const sale = z.object({
  id, orderNumber: id.nullable(), status: orderState, totalAmount: money,
  paymentMethod: id, discountAmount: money, financePolicyVersion: id.nullable().optional(),
  createdAt: timestamp, updatedAt: timestamp.optional(), paymentStatus: paymentState.optional(),
  orderType: id.optional(), shiftId: id.nullable().optional(), businessDate: timestamp.nullable().optional(),
});
const general = sale.extend({
  customerId: id, paymentStatus: paymentState, shippingAddress: z.string().nullable().optional(),
});
const withContact = general.extend({ customer: contact });
function response<T extends z.ZodType>(data: T) {
  return z.object({ success: z.literal(true), data });
}
function validDetail(order: z.infer<typeof sale> & { items: z.infer<typeof detailLine>[] }) {
  const seen = new Set<string>();
  const allocations = new Set<string>();
  for (const item of order.items) {
    if (seen.has(item.id) || item.product.id !== item.productId ||
        (item.orderId !== undefined && item.orderId !== order.id)) return false;
    seen.add(item.id);
    for (const row of item.batchAllocations ?? []) {
      if (allocations.has(row.id) || row.orderId !== order.id || row.orderItemId !== item.id
        || row.productId !== item.productId || row.batch.id !== row.batchId) return false;
      allocations.add(row.id);
    }
  }
  return true;
}
const pos = sale.extend({ items: z.array(detailLine) }).refine(validDetail);
const listRow = withContact.extend({ _count: z.object({ items: z.int().nonnegative() }) });
const distinct = (rows: {id: string}[]) => rows.length === new Set(rows.map(row => row.id)).size;
export const posOrderResponse = response(pos);
export const posTodayResponse = response(z.array(pos).max(200).refine(distinct));
export const orderListResponse = response(z.array(listRow).refine(distinct));
export type OrderListRow = z.infer<typeof listRow>;
export const orderCreatedResponse = response(general.extend({ items: z.array(line).min(1) }));
export const orderDetailResponse = response(withContact.extend({ items: z.array(detailLine) }).refine(validDetail));
export const orderStatusResponse = response(withContact);

export function readSameOrder<T extends { data: { id: string } }>(response: T, expectedId: string) {
  if (response.data.id !== expectedId) throw new Error('訂單識別碼與原查詢不符');
  return response;
}
export function readTodayOrders(raw: unknown, shiftId?: string) {
  const result = posTodayResponse.parse(raw);
  if (shiftId && result.data.some(order => order.shiftId !== shiftId)) {
    throw new Error('訂單班別與原查詢不符');
  }
  return result;
}

type GeneralOrder = z.infer<typeof general> & { customer?: z.infer<typeof contact> };

// Keep the legacy object shape. An order permission alone does not grant
// customer contact or home delivery details. Apply before either SPA cache.
export function visibleOrder<T extends GeneralOrder>(row: T, permissions: readonly string[] = []): T {
  if (permissions.includes('read:crm')) return row;
  return { ...row, shippingAddress: null,
    ...(row.customer ? { customer: { name: null, phone: null } } : {}) };
}

export function verifyOrderJoins(raw: unknown) {
  const rows = Array.isArray(raw) ? raw : [raw];
  for (const row of rows) {
    if (!row || typeof row !== 'object') throw new Error('訂單格式不符');
    if (row.customer?.id !== undefined && row.customer.id !== row.customerId) {
      throw new Error('訂單顧客與原資料不符');
    }
    if (!Array.isArray(row.items)) continue;
    for (const item of row.items) {
      if (!Array.isArray(item?.batchAllocations)) continue;
      for (const entry of item.batchAllocations) {
        if (entry?.batch?.productId !== undefined && entry.batch.productId !== item.productId) {
          throw new Error('訂單批號與原商品不符');
        }
      }
    }
  }
}

export function readOrderList(raw: unknown, filters: z.infer<typeof orderFilter>, permissions: readonly string[] = []) {
  const response = orderListResponse.parse(raw);
  verifyOrderJoins((raw as { data: unknown }).data);
  if (response.data.some(row => (filters.status && row.status !== filters.status)
      || (filters.customerId && row.customerId !== filters.customerId))) {
    throw new Error('訂單清單與原查詢不符');
  }
  return { ...response, data: response.data.map(row => visibleOrder(row, permissions)) };
}

function pendingAmount(raw: string | number) {
  const text = String(raw);
  if (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?(?![\s\S])/.test(text)) {
    throw new Error('一般訂單金額精度不符');
  }
  const [integer, fraction = ''] = text.split('.');
  const significant = fraction.replace(/0+$/, '');
  return scaledInteger(integer + (significant ? '.' + significant : ''), 4);
}

// Unnumbered pending orders retain one line per submitted item, even for a
// repeated SKU. Nested Prisma creates do not guarantee a stable row order.
export function verifyPendingOrder(order: z.infer<typeof orderCreatedResponse>['data'], input: CreateOrderDto) {
  const mismatch = () => { throw new Error('無法核對建立結果，請先查回原訂單'); };
  if (order.customerId !== input.customerId || order.orderNumber !== null || order.status !== 'pending'
      || order.paymentStatus !== 'unpaid' || order.shiftId != null || order.financePolicyVersion != null
      || order.items.length !== input.items.length || !distinct(order.items)
      || (order.shippingAddress != null && order.shippingAddress !== input.shippingAddress)) mismatch();
  if (pendingAmount(order.discountAmount) !== 0n) mismatch();
  let total = 0n;
  const expected = new Map<string, number>();
  const key = (item: CreateOrderDto['items'][number]) => JSON.stringify([item.productId, item.quantity]);
  for (const item of input.items) expected.set(key(item), (expected.get(key(item)) ?? 0) + 1);
  for (const item of order.items) {
    const remaining = expected.get(key(item)) ?? 0;
    if (!remaining || (item.orderId !== undefined && item.orderId !== order.id)
        || (item.discountRate ?? 0) !== 0 || item.finalUnitPrice != null || item.packageRevisionId != null) mismatch();
    total += pendingAmount(item.unitPrice) * BigInt(item.quantity);
    expected.set(key(item), remaining - 1);
  }
  if (total !== pendingAmount(order.totalAmount)) mismatch();
  return order;
}
