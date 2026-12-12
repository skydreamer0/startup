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
const page = { schemaVersion: 2, scope, observedAt, filter, policy, items: [row], after: null };

describe('bounded reservation page shared by Admin, POS and the inventory reader', () => {
  it('separates legacy visibility from eligibility and strips unrelated data', () => {
    const { stockEligible, ...before } = row;
    expect(stockEligible).toBe(true);
    const old = { scope, items: [before], policy, after: null };
    expect(readReservationPage(old, { state: 'open' }).items[0].stockEligible).toBeUndefined();
    const extra = { ...row, patient: 'private', unitCost: 7, token: 'private' };
    expect(readReservationPage({ ...page, items: [extra] }, { state: 'open' })).toEqual(page);
    expect(() => readReservationPage({ ...old, items: [row] }, { state: 'open' })).toThrow();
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
