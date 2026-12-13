import type { Prisma, StockReservation, StockReservationEvent } from '@prisma/client';
import { AppError } from '../../lib/errors';
import { saleExpiryCutoff } from '../../lib/batch-expiry';
import { activeLocationIds } from '../../lib/eligible-stock';
import { reservationIneligible, rethrowReservationPostingError, rethrowStockPostingError } from '../../lib/stock-posting-error';
import { InventoryPostingService } from '../../lib/inventory-posting';
import { checkLotProjection, type StockTransaction } from '../../lib/stock-ledger';
import { requireRequestScope, type RequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { requireCapability } from '../../platform/access/capabilities';
import { assertDatabaseWriteOpen } from '../../platform/recovery/runtime-hold';
import { executeScopedCommand, readScopedCommand } from '../../platform/commands/unit-of-work';
import { transition } from './domain/reservation';
import { assertReservationResult, checkReservationConflict, reservationEventReceipt as receipt } from './reservation-proof';
import type { ReservationCommand } from './reservations.schema';

type ReservationTx = StockTransaction & Parameters<typeof requireCapability>[0] & {
  stockReservation: {
    findFirst(args: { where: Prisma.StockReservationWhereInput }): Promise<StockReservation | null>;
  };
  stockReservationEvent: {
    findFirst(args: { where: Prisma.StockReservationEventWhereInput; orderBy?: Prisma.StockReservationEventOrderByWithRelationInput }): Promise<StockReservationEvent | null>;
    create(args: { data: Prisma.StockReservationEventCreateInput }): Promise<StockReservationEvent>;
  };
};
const read = ['read:orders', 'read:products'];
export const fulfillCapabilities = [...read, 'update:orders'] as const;
const store = ({ tenantId, storeId }: RequestScope) => ({ tenantId, storeId });
const conflict = () => new AppError(409, '保留數量、狀態或版本已變更，請重新查詢', 'RESERVATION_CONFLICT');
const notFound = () => new AppError(404, '找不到此門店的保留明細', 'RESERVATION_NOT_FOUND');

async function time(tx: ReservationTx) {
  const [row] = await tx.$queryRaw<{ now: Date }[]>`SELECT clock_timestamp() AS now`;
  return row.now;
}

async function verifyLocked(tx: ReservationTx, scope: RequestScope, grants: readonly string[]) {
  // A writer may have held the product lock until after a role change or deployment.
  for (const name of grants) await requireCapability(tx, scope, name);
  await assertDatabaseWriteOpen(tx);
  const [cutover] = await tx.$queryRaw<{ active: boolean }[]>`
    SELECT EXISTS (SELECT FROM inventory_writer_cutover WHERE generation=2) AS active`;
  if (!cutover.active) throw new AppError(409, '庫存尚待完成期初對帳與過帳切換', 'RESERVATION_WRITER_NOT_ACTIVE');
}

type Position = Pick<StockReservation, 'tenantId' | 'storeId' | 'productId' | 'batchId' | 'stockLocationId'>;
async function position(tx: ReservationTx, key: Position, requireEligible: boolean) {
  const { tenantId, storeId, productId, batchId, stockLocationId } = key;
  const scoped = { tenantId, storeId, productId };
  const balance = await tx.stockBalance.findFirst({ where: { ...scoped, batchId, stockLocationId, disposition: 'RELEASED' } });
  if (!balance) throw new AppError(409, '指定批次與庫位沒有已放行餘額', 'RESERVATION_BALANCE_MISSING');
  if (requireEligible) {
    const batch = await tx.productBatch.findFirst({ where: { ...scoped, id: batchId, status: 'RELEASED' } });
    const bins = await activeLocationIds(tx, scoped, [stockLocationId]);
    if (!bins.has(stockLocationId) || !batch || !(batch.expiryDate >= saleExpiryCutoff(await time(tx)))) {
      throw reservationIneligible();
    }
    await checkLotProjection(tx, scoped, productId, batchId, batch.quantity);
  }
  return balance;
}

// Every mutation locks the same product as POS, orders, receipt and batch correction.
// The header is immutable. Read the latest revision *after* waiting, never before.
async function current(tx: ReservationTx, scope: RequestScope, reservationId: string, expected: number, grants: readonly string[]) {
  const key = store(scope);
  const header = await tx.stockReservation.findFirst({ where: { ...key, id: reservationId } });
  if (!header) throw notFound();
  await InventoryPostingService.lockProduct(tx, scope.tenantId, header.productId);
  await verifyLocked(tx, scope, grants);
  const previous = await tx.stockReservationEvent.findFirst({ where: { ...key, reservationId }, orderBy: { revision: 'desc' } });
  if (!previous || previous.revision !== expected) throw conflict();
  return { header, previous };
}

const permissions = (action: ReservationCommand['action']) =>
  action === 'RESERVE' ? [...read, 'create:orders'] : fulfillCapabilities;

export async function getReservationCommand(commandId: string, action: ReservationCommand['action']) {
  const saved = await readScopedCommand(requireRequestScope(), 'STOCK_RESERVATION', commandId, permissions(action),
    undefined, undefined, assertReservationResult(commandId, action));
  // A caller may not use its grant for one action to view a different receipt.
  if (saved.status !== 'SUCCEEDED' || typeof saved.result !== 'object' || saved.result === null ||
      Array.isArray(saved.result) || saved.result.action !== action) return { commandId, status: 'UNKNOWN' };
  return saved;
}

export function applyReservation(input: ReservationCommand) {
  return postReservation(requireRequestScope(), input);
}

// A worker can request only expiry, never creation, delivery or acknowledgement.
export function expireReservation(scope: RequestScope, input: Extract<ReservationCommand, { action: 'EXPIRE' }>) {
  return postReservation(scope, { ...input, action: 'EXPIRE' });
}

async function postReservation(scope: RequestScope, input: ReservationCommand) {
  const { commandId, ...payload } = input;
  const capability = permissions(input.action);
  const command = await executeScopedCommand({ scope, commandId, payload, capability, kind: 'STOCK_RESERVATION',
    assertCommandResult: assertReservationResult(commandId, input.action),
    checkConflict: checkReservationConflict(commandId, input.action),
    expectedRevision: input.action === 'RESERVE' ? 0 : input.expectedRevision, resultVersion: 2, payloadVersion: 2 }, async tx => {
    const { reservationId, reason, action } = input;
    const key = { ...store(scope), reservationId };
    const audit = { ...key, commandId, reason, actorId: scope.actorId };
    if (input.action === 'RESERVE') {
      const { customerId, productId, batchId, stockLocationId, quantity } = input;
      await InventoryPostingService.lockProduct(tx, scope.tenantId, productId);
      await verifyLocked(tx, scope, capability);
      if (!await tx.customer.findFirst({ where: { tenantId: scope.tenantId, id: customerId } })) throw notFound();
      const item = { ...store(scope), productId, batchId, stockLocationId };
      const balance = await position(tx, item, true);
      const expiresAt = new Date(input.expiresAt);
      if (expiresAt <= await time(tx)) throw conflict();
      const inserted = await tx.stockReservation.createMany({ data: { ...item, id: reservationId, customerId,
        balanceId: balance.id, quantity }, skipDuplicates: true });
      if (inserted.count !== 1) throw conflict();
      await InventoryPostingService.changeReservation(tx, balance, quantity);
      return receipt(await tx.stockReservationEvent.create({ data: { ...audit, revision: 1, action,
        units: quantity, remaining: quantity, delivered: 0, expiresAt } }));
    }
    const { header, previous } = await current(tx, scope, reservationId, input.expectedRevision, capability);
    // Even a blocked or expired lot must remain releasable. A release never makes it eligible.
    const next = transition(previous, input.action === 'RENEW' ? { action: 'RENEW', expiresAt: new Date(input.expiresAt) } : input,
      await time(tx));
    if (!next) throw conflict();
    if (input.action === 'ACK') {
      const order = { ...key, orderId: input.orderId };
      if (!await tx.stockReservationEvent.findFirst({ where: { ...order, action: 'FULFILL' } })
          || await tx.stockReservationEvent.findFirst({ where: { ...order, action: 'ACK' } })) throw conflict();
    } else {
      const balance = await position(tx, header, input.action === 'RENEW');
      if (balance.id !== header.balanceId || balance.reserved < previous.remaining) throw conflict();
      if (next.units) await InventoryPostingService.changeReservation(tx, balance, -next.units);
    }
    return receipt(await tx.stockReservationEvent.create({ data: { ...audit, ...next,
      orderId: input.action === 'ACK' ? input.orderId : null } }));
  }).catch(input.action === 'RESERVE' || input.action === 'RENEW'
    ? rethrowReservationPostingError : rethrowStockPostingError);
  return { ...command.result, commandId };
}

export async function getReservation(reservationId: string, beforeRevision?: number) {
  const scope = requireRequestScope();
  return withScopedTransaction(scope, async tx => {
    for (const name of read) await requireCapability(tx, scope, name);
    const line = await tx.stockReservation.findFirst({ where: { ...store(scope), id: reservationId },
      select: { id: true, tenantId: true, storeId: true, customerId: true, productId: true, batchId: true,
        stockLocationId: true, disposition: true, quantity: true } });
    if (!line) throw notFound();
    const history = await tx.stockReservationEvent.findMany({ where: { ...store(scope), reservationId,
      ...(beforeRevision !== undefined && { revision: { lt: beforeRevision } }) },
      orderBy: { revision: 'desc' }, take: 101,
      select: { tenantId: true, storeId: true, reservationId: true, revision: true, action: true, units: true,
        remaining: true, delivered: true, occurredAt: true, expiresAt: true, orderId: true } });
    return { line, history: history.slice(0, 100), hasEarlier: history.length > 100,
      beforeRevision: history.length > 100 ? history[99].revision : null };
  });
}

// A completed v3 command must still identify one immutable delivery event.
// Read the original revision, even after a cancellation, later delivery or ACK.
export async function matchesDeliveryEvent(tx: Pick<ReservationTx, 'stockReservationEvent'>, scope: RequestScope, expected: {
  commandId: string; reservationId: string; orderId: string; revision: number;
  units: number; delivered: number; remaining: number; expiresAt: string;
}) {
  const event = await tx.stockReservationEvent.findFirst({ where: {
    ...scope, action: 'FULFILL', commandId: expected.commandId, reservationId: expected.reservationId,
    revision: expected.revision, orderId: expected.orderId,
  } });
  return !!event && event.units === expected.units && event.remaining === expected.remaining
    && event.delivered === expected.delivered && event.expiresAt.toISOString() === expected.expiresAt;
}

// Only the existing checkout transaction calls this port. It must post the sale to
// this exact bin and save the link before commit. Failed payment restores the hold.
export async function claimReservedSale(tx: ReservationTx, scope: RequestScope, intent: {
  commandId: string; reservationId: string; expectedRevision: number; customerId: string;
  productId: string; quantity: number;
}) {
  const { reservationId, expectedRevision, customerId, productId, quantity, commandId } = intent;
  const { header, previous } = await current(tx, scope, reservationId, expectedRevision, [...fulfillCapabilities, 'manage:pos']);
  if (header.customerId !== customerId || header.productId !== productId) throw conflict();
  const balance = await position(tx, header, true);
  const next = transition(previous, { action: 'FULFILL', quantity }, await time(tx));
  if (!next || balance.id !== header.balanceId || balance.reserved < previous.remaining) throw conflict();
  await InventoryPostingService.changeReservation(tx, balance, -quantity);
  return {
    batchId: header.batchId, balanceId: balance.id,
    async record(orderId: string) {
      await position(tx, header, true);
      if (await time(tx) >= previous.expiresAt) throw conflict();
      const entry = await tx.stockReservationEvent.create({ data: { ...scope, reservationId, commandId,
        orderId, ...next, reason: 'POS reserved checkout' } }).catch(rethrowReservationPostingError);
      return { commandId, ...receipt(entry) };
    },
  };
}
