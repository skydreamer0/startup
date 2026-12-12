import type { StockReservation, StockReservationEvent } from '@prisma/client';
import { AppError } from '../../lib/errors';
import {
  scopedCommandIdentity, type CommandResultAssertion, type CommandScope, type CommandTransaction,
} from '../../platform/commands/unit-of-work';
import { reservationCommand, reservationReceipt, type ReservationCommand } from './reservations.schema';

export function reservationEventReceipt(row: StockReservationEvent) {
  const { reservationId, revision, action, units, remaining, delivered, expiresAt, orderId } = row;
  return { reservationId, revision, action, units, remaining, delivered, expiresAt: expiresAt.toISOString(), orderId };
}

function unknown(): never {
  throw new AppError(503, '無法核對原保留紀錄，請保留命令並查回', 'COMMAND_UNKNOWN');
}

function originalPayload(line: StockReservation, event: StockReservationEvent) {
  const { action, reservationId, commandId, reason, orderId, units, revision } = event;
  const base = { commandId, action, reservationId, reason };
  const change = { ...base, expectedRevision: revision - 1 };
  const expiresAt = event.expiresAt.toISOString();
  const { customerId, productId, batchId, stockLocationId, quantity } = line;
  const raw = action === 'RESERVE'
    ? { ...base, customerId, productId, batchId, stockLocationId, quantity, expiresAt }
    : action === 'RELEASE' ? { ...change, quantity: units }
    : action === 'RENEW' ? { ...change, expiresAt }
    : action === 'ACK' ? { ...change, orderId } : change;
  const parsed = reservationCommand.safeParse(raw);
  if (!parsed.success || parsed.data.reason !== reason) return unknown();
  const { commandId: _id, ...payload } = parsed.data;
  return payload;
}

// Check the immutable predecessor, not today's stock, deadline or customer
// profile. Later deliveries and releases must not invalidate a prior receipt.
async function checkTransition(tx: CommandTransaction, line: StockReservation, event: StockReservationEvent) {
  const { tenantId, storeId, reservationId, revision, remaining, delivered, units, action, expiresAt, orderId } = event;
  if (remaining + delivered > line.quantity) return unknown();
  if (action === 'RESERVE') {
    if (revision !== 1 || units !== line.quantity || remaining !== units || delivered !== 0) return unknown();
    return;
  }
  const key = { tenantId, storeId, reservationId };
  const prior = await tx.stockReservationEvent.findFirst({ where: { ...key, revision: revision - 1 } });
  if (!prior || prior.remaining - units !== remaining || prior.delivered !== delivered
      || (action !== 'ACK' && prior.remaining <= 0)
      || (action === 'RENEW' ? expiresAt <= prior.expiresAt : expiresAt.getTime() !== prior.expiresAt.getTime())) {
    return unknown();
  }
  if (action === 'ACK' && !await tx.stockReservationEvent.findFirst({
    where: { ...key, action: 'FULFILL', orderId, revision: { lt: revision } },
    select: { revision: true },
  })) return unknown();
}

// Only inspect a conflict after a scoped command has been found for this
// operator. A different actor, intent or action keeps the original 409. A
// damaged command record with a provably identical event remains unresolved.
export function checkReservationConflict(commandId: string, action: ReservationCommand['action']) {
  return async (tx: CommandTransaction, scope: CommandScope, payloadHash: string) => {
    const where = { ...scope, commandId, kind: 'STOCK_RESERVATION' };
    if (!await tx.checkoutCommand.findFirst({ where, select: { id: true } })) return;
    const event = await tx.stockReservationEvent.findFirst({ where: { ...scope, commandId, action } });
    if (!event) return;
    const line = await tx.stockReservation.findFirst({
      where: { tenantId: scope.tenantId, storeId: scope.storeId, id: event.reservationId },
    });
    if (!line) return unknown();
    const original = scopedCommandIdentity({
      scope, commandId, kind: where.kind, payloadVersion: 2, resultVersion: 2,
      expectedRevision: event.revision - 1, payload: originalPayload(line, event),
    });
    if (original.payloadHash === payloadHash) return unknown();
  };
}

// POST (including a duplicate claim) and GET run this exact check in the
// command transaction. The POS delivery kind has its own independent keyspace.
export function assertReservationResult(commandId: string, action: ReservationCommand['action']): CommandResultAssertion {
  return async (tx, scope, result, orderId, origin) => {
    const decoded = reservationReceipt.safeParse(result);
    if (!decoded.success || !origin || origin.commandId !== commandId || orderId !== null
        || decoded.data.action !== action || decoded.data.revision - 1 !== origin.expectedRevision
        || !result || typeof result !== 'object' || Object.keys(result).length !== Object.keys(decoded.data).length) {
      return unknown();
    }
    const { tenantId, storeId, actorId } = scope;
    const events = await tx.stockReservationEvent.findMany({
      where: { tenantId, storeId, commandId, action: { not: 'FULFILL' } }, take: 2,
    });
    const [event] = events;
    if (events.length !== 1 || event.actorId !== actorId || event.action !== action) return unknown();
    const recorded = reservationEventReceipt(event);
    for (const field of Object.keys(recorded) as (keyof typeof recorded)[]) {
      if (recorded[field] !== decoded.data[field]) return unknown();
    }
    const line = await tx.stockReservation.findFirst({ where: { tenantId, storeId, id: event.reservationId } });
    if (!line || line.disposition !== 'RELEASED') return unknown();
    const identity = scopedCommandIdentity({
      scope, commandId, kind: 'STOCK_RESERVATION', expectedRevision: event.revision - 1,
      payloadVersion: 2, resultVersion: 2, payload: originalPayload(line, event),
    });
    if (identity.payloadHash !== origin.payloadHash) return unknown();
    await checkTransition(tx, line, event);
  };
}
