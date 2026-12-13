import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { matchesPostedAmounts } from '../../kernel/money/posted-sale';
import { v1OrderReceiptSelect, v1PaymentReceiptSelect } from './v1-order-receipt';
import { AppError } from '../../lib/errors';
import type { RequestScope } from '../../platform/access/request-context';
import { matchesPostedPackages } from '../catalog/public';
import { matchesPackageProof } from './package-proof';
import type { CheckoutDto } from './pos.schema';

// Frozen JSON from the first persisted POS command. The business-date
// migration was additive. Older receipts can omit this field entirely.
// Validate without transforming, padding, re-pricing or reordering any data.
const id = z.string().min(1).refine(value => value.trim().length > 0);
const stamp = z.iso.datetime({ offset: true });
const amount = z.string().regex(/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?(?![\s\S])/);
const method = z.enum(['CASH', 'CARD', 'LINE_PAY', 'TRANSFER', 'OTHER']);
const item = z.strictObject({
  id, orderId: id, productId: id, quantity: z.int().positive().max(2_147_483_647),
  unitPrice: amount, discountRate: z.number().min(0).max(100), finalUnitPrice: amount,
});
const payment = z.strictObject({ id, orderId: id, tenantId: id, method, amount });
const sale = z.strictObject({
  id, tenantId: id, customerId: id, status: z.literal('completed'), paymentStatus: z.literal('paid'),
  totalAmount: amount, shippingAddress: z.null(), orderNumber: id,
  businessDate: stamp.nullable().optional(), orderType: z.literal('WALK_IN'), paymentMethod: method,
  shiftId: id, discountAmount: amount, discountNote: z.string().nullable(), salesStaffId: id.nullable(),
  createdAt: stamp, updatedAt: stamp, items: z.array(item).min(1), payments: z.array(payment).min(1),
});

function unverified(): never {
  throw new AppError(503, '無法核對原結帳回條，請以原指令查回', 'COMMAND_UNKNOWN');
}

type Link = { orderId: string | null; tenantId: string; payloadHash: string };
const unique = (rows: {id: string}[]) => new Set(rows.map(row => row.id)).size === rows.length;

export function verifyStoredSale(raw: unknown, link: Link, input?: CheckoutDto): asserts raw is z.output<typeof sale> {
  const parsed = sale.safeParse(raw);
  if (!parsed.success || !/^[a-f0-9]{64}(?![\s\S])/.test(link.payloadHash)) unverified();
  const row = parsed.data;
  if (row.id !== link.orderId || row.tenantId !== link.tenantId || !unique(row.items) || !unique(row.payments)
      || row.items.some(line => line.orderId !== row.id)
      || row.payments.some(line => line.orderId !== row.id || line.tenantId !== row.tenantId)) unverified();
  // Old split tenders could use a cent tolerance. No new payment policy is
  // retroactive. A GET also lacks the original inputs for re-computing a hash.
  if (input) {
    const key = (line: { productId: string; quantity: number; discountRate?: number }) =>
      JSON.stringify([line.productId, line.quantity, line.discountRate ?? 0]);
    const actual = row.items.map(key).sort();
    const expected = input.cartItems.map(key).sort();
    if (row.paymentMethod !== input.paymentMethod || row.shiftId !== input.shiftId
        || (input.customerId !== undefined && row.customerId !== input.customerId)
        || (input.salesStaffId !== undefined && row.salesStaffId !== input.salesStaffId)
        || (row.discountNote ?? '') !== (input.orderDiscountNote ?? '')
        || new Prisma.Decimal(row.discountAmount).toFixed(4) !== posted(input.orderDiscountAmount ?? 0)
        || expected.length !== actual.length || actual.some((value, index) => value !== expected[index])) unverified();

    // Legacy explicit splits could differ from the order by a cent. Bind
    // each original tender, with multiplicity and no new allocation rules.
    const tender = (p: { method: string; amount: string | number }) => JSON.stringify([p.method, posted(p.amount)]);
    const requested = (input.payments?.length ? input.payments : [{ method: input.paymentMethod, amount: row.totalAmount }])
      .map(tender).sort();
    const paid = row.payments.map(tender).sort();
    if (requested.length !== paid.length || requested.some((value, i) => value !== paid[i])) unverified();
  }
}

// Compare with the existing NUMERIC(12,4) columns. This never serializes a
// replacement payload, updates the command hash or recalculates a sale.
function posted(value: string | number) {
  return new Prisma.Decimal(value).toFixed(4, Prisma.Decimal.ROUND_HALF_UP);
}

// Check only original facts. Refunds can change current order status,
// payment status, notes and update time. Current products, package rules,
// price lists and mutable balances are not receipt evidence.
type PackageCommand = { scope: RequestScope; commandId: string; fresh: boolean };
// Accept either the scoped runtime transaction or the legacy tenant extension.
// Only the immutable receipt projection is needed; no second transaction is opened.
const postedSaleSelect = {
      id: true, tenantId: true, storeId: true, customerId: true, orderNumber: true, businessDate: true,
      createdAt: true, orderType: true, paymentMethod: true, shiftId: true, salesStaffId: true,
      totalAmount: true, discountAmount: true, financePolicyVersion: true,
      items: { select: { ...v1OrderReceiptSelect.items.select, tenantId: true, storeId: true, netAmount: true, discountRateExact: true,
        packageRevisionId: true, packageCount: true, unitsPerPackage: true, stockUnitAtSale: true } },
      payments: { select: { ...v1PaymentReceiptSelect, storeId: true } },
    } as const satisfies Prisma.OrderSelect;
type SaleReader = Parameters<typeof matchesPostedPackages>[0] & Parameters<typeof matchesPackageProof>[0] & {
  order: {
    findFirst(args: { where: { id: string; tenantId: string; storeId: string }; select: typeof postedSaleSelect }):
      PromiseLike<Prisma.OrderGetPayload<{ select: typeof postedSaleSelect }> | null>;
  };
};
export async function confirmPostedSale(tx: SaleReader,
  raw: unknown, link: Link & { storeId: string; packageCommand?: PackageCommand }, input?: CheckoutDto) {
  verifyStoredSale(raw, link, input);
  const { tenantId, storeId } = link;
  const order = await tx.order.findFirst({
    where: { id: raw.id, tenantId, storeId },
    select: postedSaleSelect,
  });
  const outside = (row: { tenantId: string; storeId: string }) => row.tenantId !== tenantId || row.storeId !== storeId;
  if (!order || outside(order) || order.id !== raw.id || order.orderNumber !== raw.orderNumber
      || order.customerId !== raw.customerId || order.shiftId !== raw.shiftId || order.salesStaffId !== raw.salesStaffId
      || order.orderType !== raw.orderType || order.paymentMethod !== raw.paymentMethod
      || order.createdAt.getTime() !== Date.parse(raw.createdAt)
      || order.businessDate?.getTime() !== (raw.businessDate ? Date.parse(raw.businessDate) : undefined)
      || !order.totalAmount.equals(raw.totalAmount) || !order.discountAmount.equals(raw.discountAmount)
      || order.items.length !== raw.items.length || order.payments.length !== raw.payments.length) unverified();

  const items = new Map(raw.items.map(row => [row.id, row]));
  for (const item of order.items) {
    const line = items.get(item.id);
    if (!line || outside(item) || item.orderId !== raw.id || item.productId !== line.productId
        || item.quantity !== line.quantity || item.discountRate !== line.discountRate
        || !item.unitPrice.equals(line.unitPrice) || !item.finalUnitPrice?.equals(line.finalUnitPrice)) unverified();
    items.delete(item.id);
  }
  const payments = new Map(raw.payments.map(row => [row.id, row]));
  for (const payment of order.payments) {
    const original = payments.get(payment.id);
    if (!original || outside(payment) || payment.orderId !== raw.id || payment.method !== original.method
        || !payment.amount.equals(original.amount)) unverified();
    payments.delete(payment.id);
  }
  if (items.size || payments.size || (order.financePolicyVersion && !matchesPostedAmounts(order))) unverified();
  const pack = link.packageCommand;
  if ((input && (input.payloadVersion === 2) !== Boolean(pack))
      || !await matchesPostedPackages(tx, tenantId, order.items, Boolean(pack))) unverified();
  if (pack && (pack.scope.tenantId !== tenantId || pack.scope.storeId !== storeId
      || (input && pack.commandId !== input.commandId)
      || !await matchesPackageProof(tx, pack.scope, pack.commandId, order.id, order.items, input, pack.fresh))) unverified();
}
