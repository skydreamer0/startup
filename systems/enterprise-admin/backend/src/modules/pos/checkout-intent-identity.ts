import { createHmac, timingSafeEqual } from 'node:crypto';
import { Prisma } from '@prisma/client';
import { env } from '../../config/env';
import { AppError } from '../../lib/errors';
import type { RequestScope } from '../../platform/access/request-context';
import { checkoutPayloadHash } from './checkout-payload-hash';
import { digest, type Identity } from './checkout-intent.schema';

export function validateIdentity(b: Identity) {
  const p = b.payload;
  if (
    p &&
    (p.commandId !== b.commandId ||
      p.shiftId !== b.shiftId ||
      (p.payloadVersion ?? 1) !== b.payloadVersion ||
      checkoutPayloadHash(p) !== b.payloadHash)
  )
    throw new AppError(400, '保留明細與交易識別或內容摘要不符');
}
export async function saleSummary(tx: Pick<Prisma.TransactionClient, 'product'>, s: RequestScope, b: Identity) {
  if (!b.payload) return null;
  const { cartItems, payments, paymentMethod } = b.payload;
  const sample = cartItems.slice(0, 12);
  const products = await tx.product.findMany({
    where: { tenantId: s.tenantId, id: { in: cartItems.map((line) => line.productId) } },
    select: { id: true, name: true, retailPrice: true },
  });
  const catalog = new Map(products.map((p) => [p.id, p]));
  let amount = b.observedTotal ?? null,
    amountSource = amount ? 'DISPLAY' : 'UNAVAILABLE';
  if (payments?.length) {
    amount = payments.reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0)).toString();
    amountSource = 'PAYMENTS';
  } else if (!amount && cartItems.every((line) => catalog.has(line.productId))) {
    const subtotal = cartItems.reduce(
      (sum, line) =>
        sum.plus(
          catalog
            .get(line.productId)!
            .retailPrice.times(line.quantity)
            .times(new Prisma.Decimal(100).minus(line.discountRate ?? 0))
            .dividedBy(100),
        ),
      new Prisma.Decimal(0),
    );
    amount = Prisma.Decimal.max(0, subtotal.minus(b.payload.orderDiscountAmount ?? 0))
      .toDecimalPlaces(4)
      .toString();
    amountSource = 'CATALOG_ESTIMATE';
  }
  return {
    paymentMethod,
    totalAmount: amount,
    amountSource,
    lineCount: cartItems.length,
    items: sample.map((line) => ({
      productId: line.productId,
      quantity: line.quantity,
      name: catalog.get(line.productId)?.name.slice(0, 100) ?? '',
    })),
    payments: (payments ?? []).slice(0, 10).map((p) => ({ method: p.method, amount: String(p.amount) })),
  };
}

// Visibility in a database snapshot distinguishes a draft already open during
// another sale from a freshly opened one, even across concurrent commits or a clock adjustment.
function sign(scope: RequestScope, snapshot: string) {
  return createHmac('sha256', env.JWT_ACCESS_SECRET)
    .update(JSON.stringify(['POS_CHECKOUT_SNAPSHOT', scope.tenantId, scope.storeId, scope.actorId, snapshot]))
    .digest('hex');
}
export async function draftWatermark(tx: Pick<Prisma.TransactionClient, '$queryRaw'>, s: RequestScope) {
  const [row] = await tx.$queryRaw<{ snapshot: string }[]>`SELECT txid_current_snapshot()::text AS snapshot`;
  return row.snapshot + '.' + sign(s, row.snapshot);
}
export function readWatermark(s: RequestScope, value: string) {
  const parts = value.split('.');
  if (
    parts.length !== 2 ||
    !/^\d+:\d+:(?:\d+(?:,\d+)*)?$/.test(parts[0]) ||
    !digest.safeParse(parts[1]).success ||
    !timingSafeEqual(Buffer.from(parts[1], 'hex'), Buffer.from(sign(s, parts[0]), 'hex'))
  )
    throw new AppError(409, '請重新載入後核對原交易識別', 'CHECKOUT_RELOAD_REQUIRED');
  return parts[0];
}
