import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  currentReservationPage, readReservationPage, reservationDetail, reservationPosted, reservationRecovered, reservationReplay,
} from '../reservations.schema';

const scope = { tenantId: randomUUID(), storeId: randomUUID(), actorId: randomUUID() };
const row = { reservationId: randomUUID(), productId: randomUUID(), batchId: randomUUID(), customerId: randomUUID(),
  stockLocationId: randomUUID(), batchNumber: 'L1', locationCode: 'A', name: 'sample', sku: '00001',
  stockUnitLabel: '件', unitPrice: '0.1000', batchExpiryDate: '2027-01-01T00:00:00.000Z',
  revision: 2, quantity: 7, remaining: 3, delivered: 4, expiresAt: '2026-12-31T16:00:00.000Z',
  due: false, stockEligible: true };
const observedAt = '2026-12-12T18:00:00.000Z';
const filter = { productId: null, state: 'open', after: null };
const policy = { canCreate: true, canUpdate: true, canFulfill: true };
const page = { availabilityVersion: 2, scope, observedAt, filter, policy, items: [row], after: null };

describe('bounded reservation page shared by Admin, POS and the inventory reader', () => {
  it('separates legacy visibility from eligibility and strips unrelated data', () => {
    const { stockEligible, ...before } = row;
    expect(stockEligible).toBe(true);
    const old = { scope, items: [before], policy, after: null };
    expect(readReservationPage(old, { state: 'open' }).items[0].stockEligible).toBeUndefined();
    const extra = { ...row, patient: 'private', unitCost: 7, token: 'private' };
    expect(readReservationPage({ ...page, items: [extra] }, { state: 'open' })).toEqual(page);
    const read = (value: unknown) => readReservationPage(JSON.parse(JSON.stringify(value)), { state: 'open' });
    expect(read({ ...old, items: [] })).toEqual({ ...old, items: [] });
    for (const patch of [{ items: [row] }, { filter }, { observedAt }, { availabilityVersion: 2 },
      { schemaVersion: 2 }, { version: 3 }, { resultVersion: null }]) expect(() => read({ ...old, ...patch })).toThrow();
    const complete = Array.from({ length: 25 }, (_, i) => ({
      ...before, reservationId: '00000000-0000-4000-8000-' + String(i + 1).padStart(12, '0'),
    }));
    const full = { ...old, items: complete, after: complete[24].reservationId };
    expect(read(full)).toEqual(full);
    expect(() => readReservationPage({ ...page, availabilityVersion: 3 }, { state: 'open' })).toThrow();
    expect(() => readReservationPage({ ...page, schemaVersion: 3 }, { state: 'open' })).toThrow();
    expect(() => readReservationPage(page, { state: 'all' })).toThrow();
    expect(() => readReservationPage(page, { productId: row.productId, state: 'open' })).toThrow();
  });

  it('retains historical lines without presenting expiry, conflicting quantities or stale pages as eligible', () => {
    for (const patch of [
      { stockEligible: undefined }, { delivered: 5 }, { due: true }, { unitPrice: 0.1 }, { expiresAt: observedAt },
      { batchExpiryDate: '2026-12-13T00:00:00.000Z' }, { batchExpiryDate: '2026-12-13T15:59:59.999Z' },
    ]) expect(currentReservationPage.safeParse({ ...page, items: [{ ...row, ...patch }] }).success).toBe(false);
    const notAvailable = { ...row, stockEligible: false };
    expect(currentReservationPage.parse({ ...page, items: [notAvailable] }).items).toEqual([notAvailable]);
    const overdue = { ...notAvailable, expiresAt: observedAt, due: true };
    expect(currentReservationPage.parse({ ...page, items: [overdue] }).items).toEqual([overdue]);
    expect(currentReservationPage.safeParse({ ...page, items: [row, row] }).success).toBe(false);
    expect(currentReservationPage.safeParse({ ...page, after: row.reservationId }).success).toBe(false);
    expect(currentReservationPage.safeParse({ ...page, items: [{ ...row, batchExpiryDate: '2026-12-13T16:00:00.000Z' }] }).success).toBe(true);
  });

  it('projects history and keeps delivery events distinct from user command receipts', () => {
    const { reservationId, productId, stockLocationId, batchId, customerId, quantity, expiresAt } = row;
    const commandId = randomUUID();
    const line = { ...scope, id: reservationId, productId, stockLocationId, batchId, customerId,
      quantity, disposition: 'RELEASED', balanceId: 'internal' };
    const created = { reservationId, revision: 1, action: 'RESERVE', units: 7, remaining: 7, delivered: 0, expiresAt, orderId: null };
    const sent = { ...created, action: 'FULFILL', units: 4, orderId: randomUUID(), revision: 2, remaining: 3, delivered: 4 };
    const history = [sent, created].map(r => ({ ...r, ...scope, reason: 'sensitive', commandId, occurredAt: observedAt }));
    const data = { line, history, hasEarlier: false, beforeRevision: null };
    const detail = reservationDetail.parse(data);
    expect(detail.line).not.toHaveProperty('balanceId');
    for (const event of detail.history) {
      expect(event).not.toHaveProperty('actorId');
      expect(event).not.toHaveProperty('reason');
      expect(event).not.toHaveProperty('commandId');
    }
    expect(reservationDetail.safeParse({ ...data, history: [...history].reverse() }).success).toBe(false);
    expect(reservationDetail.safeParse({ ...data, line: { ...line, storeId: randomUUID() } }).success).toBe(false);
    const [fulfilled, start] = history;
    const ack = { ...fulfilled, action: 'ACK', units: 0, revision: 3 };
    const valid = (...events: typeof history) => reservationDetail.safeParse({ ...data, history: events }).success;
    expect(valid(ack, fulfilled, start)).toBe(true);
    expect(valid({ ...ack, orderId: randomUUID() }, fulfilled, start)).toBe(false);
    expect(valid({ ...ack, revision: 4 }, ack, fulfilled, start)).toBe(false);
    expect(valid({ ...ack, revision: 2, delivered: 0, remaining: 7 }, start)).toBe(false);
    const more = { ...fulfilled, revision: 3, units: 2, delivered: 6, remaining: 1 };
    expect(valid(more, fulfilled, start)).toBe(false);
    expect(valid({ ...more, orderId: randomUUID() }, fulfilled, start)).toBe(true);
    for (const patch of [{ remaining: 2 }, { delivered: 3 }, { units: 3 }, { expiresAt: observedAt }]) {
      expect(valid({ ...fulfilled, ...patch }, start)).toBe(false);
    }
    const renew = { ...ack, action: 'RENEW', orderId: null };
    expect(valid(renew, fulfilled, start)).toBe(false);
    expect(valid({ ...renew, expiresAt: '2098-01-01T00:00:00.000Z' }, fulfilled, start)).toBe(true);
    const close = { ...renew, action: 'CANCEL', units: 3, remaining: 0 };
    expect(valid(close, fulfilled, start)).toBe(true);
    expect(valid({ ...close, units: 2 }, fulfilled, start)).toBe(false);
    expect(valid({ ...ack, revision: 4, remaining: 0 }, close, fulfilled, start)).toBe(true);
    const truncated = Array.from({ length: 100 }, (_, index) => ({
      ...(index === 0 ? ack : renew), revision: 102 - index,
      expiresAt: new Date(Date.parse(expiresAt) + (100 - Math.max(index, 1)) * 60000).toISOString(),
    }));
    expect(reservationDetail.safeParse({ line, history: truncated, hasEarlier: true, beforeRevision: 3 }).success).toBe(true);
    expect(reservationPosted.safeParse({ ...sent, commandId }).success).toBe(false);
    const saved = { commandId, status: 'SUCCEEDED', payloadHash: 'e'.repeat(64), resultVersion: 2, result: created };
    expect(reservationRecovered.parse(saved)).toEqual(saved);
    for (const patch of [{ status: 'PENDING' }, { result: sent }, { payloadHash: 'unbound' }, { resultVersion: 3 }]) {
      expect(reservationRecovered.safeParse({ ...saved, ...patch }).success).toBe(false);
    }
    expect(reservationRecovered.parse({ ...saved, status: 'UNKNOWN' })).toEqual({ commandId, status: 'UNKNOWN' });
  });

  it('checks exact strings including quantities beyond JS safe integer and does not expose reservation subjects', () => {
    const { productId, batchId, stockLocationId } = row;
    const balance = { balanceId: 'bin', batchId, stockLocationId, stored: '9007199254740993',
      rebuilt: '9007199254740992', difference: '1', trailMatches: true };
    const data = { productId, matches: false, rows: [balance] };
    expect(reservationReplay.parse({ ...data, rows: [{ ...balance, customerId: row.customerId }] })).toEqual(data);
    expect(reservationReplay.safeParse({ ...data, matches: true }).success).toBe(false);
    expect(reservationReplay.safeParse({ ...data, rows: [{ ...balance, difference: '0' }] }).success).toBe(false);
  });
});
