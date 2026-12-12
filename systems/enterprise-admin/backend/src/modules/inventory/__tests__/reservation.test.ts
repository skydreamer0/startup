import { describe, expect, it } from 'vitest';
import { transition } from '../domain/reservation';
import { reservationCommand, reservationFilter, reservationHistory } from '../reservations.schema';
import { randomUUID } from 'node:crypto';

const now = new Date('2026-12-12T12:00:00.000Z');
const deadline = new Date(+now + 1);
const state = { revision: 1, remaining: 7, expiresAt: deadline, delivered: 0 };

describe('stock reservation revisions', () => {
  it('fulfills 7 in two parts and keeps acknowledgement free of stock effects', () => {
    const part = transition(state, { action: 'FULFILL', quantity: 4 }, now)!;
    expect(part).toMatchObject({ remaining: 3, delivered: 4, revision: 2 });
    const full = transition(part, { action: 'FULFILL', quantity: 3 }, now)!;
    expect(full).toMatchObject({ remaining: 0, delivered: 7, revision: 3 });
    expect(transition(full, { action: 'ACK' }, deadline)).toMatchObject({ delivered: 7, remaining: 0, units: 0 });
    expect(transition(full, { action: 'CANCEL' }, now)).toBeNull();
  });
  it('never releases a previously delivered unit', () => {
    const part = transition(state, { action: 'FULFILL', quantity: 4 }, now)!;
    for (const quantity of [4, 0, -1, 1.5, Infinity]) {
      expect(transition(part, { action: 'RELEASE', quantity }, now)).toBeNull();
      expect(transition(part, { action: 'FULFILL', quantity }, now)).toBeNull();
    }
    const freed = transition(part, { action: 'RELEASE', quantity: 1 }, now)!;
    expect(transition(freed, { action: 'CANCEL' }, now)).toMatchObject({ remaining: 0, delivered: 4, units: 2 });
  });
  it('uses an exclusive deadline and cannot resurrect an expired hold', () => {
    expect(transition(state, { action: 'EXPIRE' }, now)).toBeNull();
    expect(transition(state, { action: 'EXPIRE' }, deadline)).toMatchObject({ remaining: 0, units: 7 });
    expect(transition(state, { action: 'FULFILL', quantity: 1 }, deadline)).toBeNull();
    const expiresAt = new Date(+deadline + 1000);
    expect(transition(state, { action: 'RENEW', expiresAt }, deadline)).toBeNull();
    expect(transition(state, { action: 'RENEW', expiresAt: now }, now)).toBeNull();
    expect(transition(state, { action: 'RENEW', expiresAt }, now)).toMatchObject({ remaining: 7, units: 0, expiresAt });
  });
  it('paginates by canonical reservation identifier and strictly positive history cursor', () => {
    const id = randomUUID();
    expect(reservationFilter.parse({ after: id.toUpperCase() })).toEqual({ state: 'open', after: id });
    expect(reservationHistory.parse({ beforeRevision: '25' })).toEqual({ beforeRevision: 25 });
    for (const beforeRevision of ['-1', '0', '1.2', '0002', '2147483648']) {
      expect(reservationHistory.safeParse({ beforeRevision }).success).toBe(false);
    }
    expect(reservationFilter.safeParse({ state: 'paid' }).success).toBe(false);
  });
  it('rejects client scope, implicit location and fractional or excess units', () => {
    const valid = { action: 'RESERVE', commandId: randomUUID(), reservationId: randomUUID(), productId: randomUUID(),
      customerId: randomUUID(), batchId: randomUUID(), stockLocationId: randomUUID(), quantity: 7,
      expiresAt: deadline.toISOString(), reason: 'Scheduled pickup' };
    expect(reservationCommand.parse(valid)).toEqual(valid);
    for (const extra of [{ tenantId: randomUUID() }, { stockLocationId: undefined }, { quantity: 0.1 },
      { quantity: 2_147_483_648 }, { reason: ' ' }, { expiresAt: '2026-12-20' }]) {
      expect(reservationCommand.safeParse({ ...valid, ...extra }).success).toBe(false);
    }
  });
});
