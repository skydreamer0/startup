import { randomUUID } from 'node:crypto';
import type { StockReservationEvent } from '@prisma/client';
import { describe, expect, it, vi } from 'vitest';
import { scopedCommandIdentity, type CommandTransaction } from '../../../platform/commands/unit-of-work';
import { assertReservationResult, checkReservationConflict, reservationEventReceipt } from '../reservation-proof';
import type { ReservationCommand } from '../reservations.schema';

const scope = { tenantId: randomUUID(), storeId: randomUUID(), actorId: randomUUID() };
const reservationId = randomUUID(), commandId = randomUUID(), orderId = randomUUID();
const reason = '合成單一筆';
const line = { id: reservationId, quantity: 7, customerId: randomUUID(), productId: randomUUID(),
  stockLocationId: randomUUID(), batchId: randomUUID(), disposition: 'RELEASED' };
const expired = new Date('2024-01-01T01:02:03.456Z');
const base = { ...scope, reservationId, commandId, reason, orderId: null, expiresAt: expired,
  occurredAt: new Date('2023-12-10T01:02:03.456Z') };
const first = { ...base, action: 'RESERVE', revision: 1, remaining: 7, units: 7, delivered: 0 };
const ship = { ...base, commandId: randomUUID(), orderId, action: 'FULFILL', revision: 2,
  remaining: 3, units: 4, delivered: 4 };
const ack = { ...base, orderId, action: 'ACK', revision: 3, remaining: 3, units: 0, delivered: 4 };
const renewal = { ...base, action: 'RENEW', revision: 2, remaining: 7, units: 0, delivered: 0,
  expiresAt: new Date('2024-01-02T01:02:03.456Z') };
const refused = { statusCode: 503, errorCode: 'COMMAND_UNKNOWN' };

function fixture(event: StockReservationEvent, original: object) {
  const action = event.action as ReservationCommand['action'];
  const expectedRevision = event.revision - 1;
  const payload = { action, reservationId, reason, ...(expectedRevision ? { expectedRevision } : {}), ...original };
  const source = scopedCommandIdentity({ scope, kind: 'STOCK_RESERVATION', commandId, payload,
    payloadVersion: 2, resultVersion: 2, expectedRevision });
  const stored = [event];
  const events = {
    findMany: vi.fn().mockResolvedValue(stored),
    findFirst: vi.fn().mockImplementation(async ({ where }) =>
      where.commandId ? event : where.revision === 1 ? first : ship),
  };
  const header = { ...line };
  const command = vi.fn().mockResolvedValue({ id: 'original' });
  const tx = { stockReservationEvent: events, stockReservation: { findFirst: vi.fn().mockResolvedValue(header) },
    checkoutCommand: { findFirst: command } } as unknown as CommandTransaction;
  const result = reservationEventReceipt(event);
  const validate = (reply: unknown = result, digest = source.payloadHash) =>
    assertReservationResult(commandId, action)(tx, scope, reply, null, { ...source, payloadHash: digest });
  return { events, stored, header, command, validate, result, digest: source.payloadHash,
    conflict: (hash: string) => checkReservationConflict(commandId, action)(tx, scope, hash) };
}

describe('stored reservation commands are proven by the original revision', () => {
  it('recovers all six operations without checking the current stock or deadline', async () => {
    const { quantity, customerId, productId, stockLocationId, batchId } = line;
    const cases: [StockReservationEvent, object][] = [
      [first, { quantity, customerId, productId, stockLocationId, batchId, expiresAt: expired.toISOString() }],
      [renewal, { expiresAt: renewal.expiresAt.toISOString() }],
      [{ ...renewal, action: 'RELEASE', expiresAt: expired, remaining: 4, units: 3 }, { quantity: 3 }],
      ...['CANCEL', 'EXPIRE'].map((action): [StockReservationEvent, object] =>
        [{ ...renewal, action, expiresAt: expired, remaining: 0, units: 7 }, {}]),
      [ack, { orderId }],
    ];
    for (const [event, input] of cases) await expect(fixture(event, input).validate()).resolves.toBeUndefined();
  });

  it('withholds a lost, duplicated, misbound or contradictory acknowledgement', async () => {
    const f = fixture(ack, { orderId });
    for (const change of [{ error: {} }, { remaining: 2 }, { orderId: randomUUID() }, { commandId }]) {
      await expect(f.validate({ ...f.result, ...change })).rejects.toMatchObject(refused);
    }
    await expect(f.validate(f.result, '0'.repeat(64))).rejects.toMatchObject(refused);
    f.events.findFirst.mockResolvedValueOnce(ship).mockResolvedValueOnce(null);
    await expect(f.validate()).rejects.toMatchObject(refused);
    for (const rows of [[], [ack, ack], [{ ...ack, actorId: randomUUID() }], [{ ...ack, reason: '另一份' }]]) {
      f.events.findMany.mockResolvedValueOnce(rows);
      await expect(f.validate()).rejects.toMatchObject(refused);
    }
  });

  it('rejects renewal at or before the earlier deadline, and renewal of empty holds', async () => {
    for (const previous of [{ ...first, expiresAt: renewal.expiresAt },
      { ...first, expiresAt: new Date('2024-02-01') }, { ...first, remaining: 0 }]) {
      const f = fixture(renewal, { expiresAt: renewal.expiresAt.toISOString() });
      f.events.findFirst.mockResolvedValueOnce(previous);
      await expect(f.validate()).rejects.toMatchObject(refused);
    }
  });

  it('distinguishes an original event with a damaged command hash from an unrelated key owner', async () => {
    const f = fixture(ack, { orderId });
    await expect(f.conflict(f.digest)).rejects.toMatchObject(refused);
    await expect(f.conflict('0'.repeat(64))).resolves.toBeUndefined();
    f.command.mockResolvedValueOnce(null);
    f.events.findFirst.mockClear();
    await expect(f.conflict(f.digest)).resolves.toBeUndefined();
    expect(f.events.findFirst).not.toHaveBeenCalled();
  });
});
