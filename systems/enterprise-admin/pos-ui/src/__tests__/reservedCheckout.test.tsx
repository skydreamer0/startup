import { webcrypto } from 'node:crypto';
import { AxiosError, AxiosHeaders } from 'axios';
import { act, renderHook, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { CheckoutPayload, PosCustomerLookup } from '@pharmasaas/types';
import { checkoutResponseDataV1 } from '../../../packages/contracts/src/v1/checkout-result';
import { pickupReplies } from '../api/reservationReply';
import api from '../api/client';
import { posApi } from '../api/pos';
import { useCheckout } from '../hooks/useCheckout';
import { buildReservedIntent } from '../services/checkoutIntent';
import { checkoutPayloadHash } from '../services/checkoutPayloadHash';
import {
  matchesPickupDetail, ownsShift, parsePickupPage, parseReservedReceipt, pickupBlock, quotePickup, readReservedIntent,
  type ReservationLine, type ReservedIntent,
} from '../services/reservedCheckout';
import { useCartStore } from '../store/cartStore';
import { storageKey, useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const tenantId = id(1), actorId = id(2), shiftId = id(3), customerId = id(4);
const scope = tenantId + ':' + actorId;
const key = storageKey(scope);
const line: ReservationLine = {
  reservationId: id(5), customerId, productId: id(6), revision: 2,
  sku: 'SYNTHETIC', name: '合成', stockUnitLabel: '片', unitPrice: '25.0001',
  batchId: id(7), stockLocationId: id(8), batchNumber: 'B', locationCode: 'A',
  batchExpiryDate: '2099-10-01T00:00:00.000Z', expiresAt: '2099-04-01T00:00:00.000Z', due: false,
  remaining: 7, delivered: 0, quantity: 7, stockEligible: true,
};
const quote = quotePickup(line, '4')!;
const draft = () => buildReservedIntent(quote, scope, shiftId, 'CASH');
const makeReceipt = (intent: ReservedIntent) => ({
  id: id(9), orderNumber: 'SYNTHETIC', status: 'completed', tenantId, salesStaffId: actorId, shiftId,
  customerId, paymentStatus: 'paid', paymentMethod: 'CASH', totalAmount: '100.0004', discountAmount: '0',
  orderType: 'WALK_IN', businessDate: '2026-12-13T00:00:00.000Z', discountNote: null, shippingAddress: null,
  createdAt: '2026-12-13T08:15:00.000Z', updatedAt: '2026-12-13T08:15:00.000Z',
  payments: [{ id: id(10), orderId: id(9), tenantId, method: 'CASH', amount: '100.0004' }],
  items: [{ id: id(11), productId: line.productId, orderId: id(9), quantity: 4, unitPrice: '25.0001',
    finalUnitPrice: '25.0001', discountRate: 0 }],
  reservation: { commandId: intent.payload.commandId, reservationId: line.reservationId, action: 'FULFILL',
    revision: 3, units: 4, remaining: 3, delivered: 4, expiresAt: line.expiresAt, orderId: id(9) },
});
const success = vi.fn();
const cart = useCartStore;
const recovery = useCheckoutRecoveryStore;
const reply = <T,>(data: T, status = 200) => ({
  status, statusText: 'OK', headers: new AxiosHeaders(), config: { headers: new AxiosHeaders() },
  data: { success: true as const, data },
});
beforeEach(() => {
  localStorage.clear(); localStorage.setItem('pos_accessToken', 'synthetic');
  vi.stubGlobal('crypto', webcrypto);
  recovery.setState({ scope: null, pending: null });
  cart.setState({ items: [], heldCarts: [], currentSalesStaffId: actorId, selectedCustomer: {
    id: customerId, name: 'Synthetic member', phone: '5555',
  } as PosCustomerLookup, customerId, draftScope: scope, orderDiscountAmount: 0, orderDiscountNote: '', paymentMethod: 'CASH' });
  vi.spyOn(posApi, 'getCheckoutContext').mockResolvedValue(reply({ tenantId, userId: actorId }) as Awaited<ReturnType<typeof posApi.getCheckoutContext>>);
});
afterEach(() => { vi.restoreAllMocks(); vi.clearAllMocks(); vi.unstubAllGlobals(); localStorage.clear(); });

describe('pickup transport and original reply', () => {
  it('requires the exact status, version and command format before display', () => {
    const intent = draft();
    const sale = makeReceipt(intent);
    expect(pickupReplies.sale(reply(sale, 201)).data.data).toEqual(sale);
    expect(() => pickupReplies.sale(reply(sale))).toThrow();
    const unknown = { status: 'UNKNOWN', commandId: intent.payload.commandId };
    expect(pickupReplies.command(reply(unknown)).data.data).toEqual(unknown);
    expect(() => pickupReplies.command(reply(unknown, 202))).toThrow();
    for (const extra of [{ success: false }, { error: {} }, { schemaVersion: 2 }, { payloadVersion: 1 }]) {
      const result = reply(unknown);
      expect(() => pickupReplies.command({ ...result, data: { ...result.data, ...extra } })).toThrow();
    }
    for (const extra of [{ resultVersion: 2 }, { status: 'WAIT' }, { result: sale }, { commandId: 'x' }]) {
      expect(() => pickupReplies.command(reply({ ...unknown, ...extra }))).toThrow();
    }
  });
});

describe('reservation selection and exact quote', () => {
  it('accepts only an open primary-store page with current rights and a linked last event', () => {
    const page = { scope: { tenantId, storeId: tenantId, actorId }, policy: { canCreate: false, canFulfill: true, canUpdate: true },
      availabilityVersion: 2, observedAt: '2026-12-13T08:00:00.000Z', filter: { state: 'open', productId: null, after: null },
      items: [line, { ...line, reservationId: id(23), customerId: id(24) }], after: null };
    // Old transport still accepts the additive availability fields.
    const oldTransport = checkoutResponseDataV1({ success: true, data: page });
    expect(parsePickupPage(oldTransport, scope, customerId).items).toEqual([line]);
    for (const patch of [{ storeId: id(21) }, { actorId: id(22) }, { tenantId: id(23) }]) {
      expect(() => parsePickupPage({ ...page, scope: { ...page.scope, ...patch } }, scope, customerId)).toThrow();
    }
    expect(() => parsePickupPage({ ...page, policy: { ...page.policy, canFulfill: false } }, scope, customerId)).toThrow();
    const event = { ...line, tenantId, storeId: tenantId, action: 'RENEW', orderId: null, occurredAt: page.observedAt, units: 0 };
    const detail = { line: { ...line, id: line.reservationId, tenantId, storeId: tenantId, disposition: 'RELEASED' },
      history: [event, { ...event, revision: 1, action: 'RESERVE', units: 7, expiresAt: '2098-12-31T00:00:00.000Z' }],
      hasEarlier: false, beforeRevision: null };
    expect(matchesPickupDetail(detail, scope, line)).toBe(true);
    expect(() => pickupReplies.page(reply(page))).not.toThrow();
    expect(() => pickupReplies.detail(reply(detail))).not.toThrow();
    for (const extra of [{ success: false }, { result: {} }, { error: { code: 'REJECTED' } }, { schemaVersion: 9 }]) {
      expect(() => pickupReplies.page(reply({ ...page, ...extra }))).toThrow();
      expect(() => pickupReplies.page(reply({ ...page, items: [{ ...line, ...extra }] }))).toThrow();
      expect(() => pickupReplies.detail(reply({ ...detail, line: { ...detail.line, ...extra } }))).toThrow();
      expect(() => pickupReplies.detail(reply({ ...detail, history: [{ ...event, ...extra }, detail.history[1]] }))).toThrow();
    }
    for (const patch of [{ revision: 3 }, { batchId: id(10) }, { stockLocationId: id(11) }, { remaining: 1 }, { customerId: id(20) }]) {
      expect(matchesPickupDetail(detail, scope, { ...line, ...patch })).toBe(false);
    }
    const rows = Array.from({ length: 25 }, (_, i) => ({ ...line, reservationId: id(101 + i), customerId: id(88) }));
    const empty = parsePickupPage({ ...page, items: rows, after: id(125) }, scope, customerId);
    expect(empty).toEqual({ items: [], after: id(125) });
    expect(() => parsePickupPage(page, scope, customerId, id(125))).toThrow();
  });
  it('keeps old and archived holds visible but never prices them for new pickup', () => {
    const policy = { canCreate: false, canFulfill: true, canUpdate: true };
    const { stockEligible, ...original } = line;
    expect(stockEligible).toBe(true);
    const legacy = { scope: { tenantId, storeId: tenantId, actorId }, policy, after: null, items: [original] };
    const guard = { ...legacy, availabilityVersion: 2, observedAt: '2026-12-13T08:00:00.000Z',
      filter: { state: 'open', productId: null, after: null }, items: [{ ...line, stockEligible: false }] };
    for (const page of [legacy, guard]) {
      const row = parsePickupPage(page, scope, customerId).items[0];
      expect(row.reservationId).toBe(line.reservationId);
      expect(pickupBlock(row)).toMatch(/暫停交付/);
      expect(quotePickup(row, '1')).toBeNull();
      expect(() => buildReservedIntent({ ...quote, line: row }, scope, shiftId, 'CASH')).toThrow();
    }
    for (const patch of [{ availabilityVersion: 3 }, { observedAt: undefined }, { schemaVersion: 2 },
      { filter: { ...guard.filter, state: 'all' } }, { items: [{ ...line, due: true }] }]) {
      expect(() => parsePickupPage({ ...guard, ...patch }, scope, customerId)).toThrow();
    }
  });
  it('never accepts another employee, a different shift, a closed or a previous business day', () => {
    const shift = { id: shiftId, openedAt: new Date().toISOString(), status: 'OPEN', staff: { id: actorId, fullName: '合成' } };
    expect(ownsShift(shift, scope, shiftId)).toBe(true);
    expect(ownsShift(shift, tenantId + ':' + id(15), shiftId)).toBe(false);
    expect(ownsShift(shift, scope, id(15))).toBe(false);
    expect(ownsShift({ ...shift, status: 'CLOSED' }, scope, shiftId)).toBe(false);
    expect(ownsShift({ ...shift, openedAt: '2022-01-01T00:00:00.000Z' }, scope, shiftId)).toBe(false);
  });
  it('blocks ambiguous units, due allocations and expired lots without converting or rounding', () => {
    for (const patch of [{ stockUnitLabel: null }, { due: true }, { expiresAt: '2021-01-01T00:00:00.000Z' },
      { batchExpiryDate: '2021-01-01T00:00:00.000Z' }]) expect(pickupBlock({ ...line, ...patch })).toBeTruthy();
    for (const raw of ['0', '8', '-1', '1e0', '4.0', '', ' 2 ', '1,000']) expect(quotePickup(line, raw)).toBeNull();
    expect(quotePickup({ ...line, unitPrice: '99999999.9999' }, '2')).toBeNull();
    expect(quotePickup({ ...line, unitPrice: '0.0001' }, '7')?.total).toBe(7n);
    expect(quote.total).toBe(1000004n);
  });
  it('normalizes v3 as the server does and refuses accidental default checkout routing', async () => {
    const { payload } = draft();
    const hash = 'c3be0e696bf25994845f02de38cb55ac0a17292686b24961676c35be70a1fa4e';
    expect(await checkoutPayloadHash(payload)).toBe(hash);
    expect(await checkoutPayloadHash({ ...payload, expectedAmount: '100.0000' })).toBe(await checkoutPayloadHash({ ...payload, expectedAmount: '100' }));
    expect(await checkoutPayloadHash({ ...payload, expectedRevision: 3 })).not.toBe(hash);
    expect(() => posApi.checkout(payload as unknown as CheckoutPayload)).toThrow();
  });
});

describe('v3 frozen record and original monetary receipt', () => {
  const failures: [string, (r: ReturnType<typeof makeReceipt>) => void][] = [
    ['payment missing', r => { r.payments = []; }],
    ['split payment', r => { r.payments.push(r.payments[0]); }],
    ['wrong tenant', r => { r.tenantId = id(16); }],
    ['wrong payment store', r => { r.payments[0].tenantId = id(16); }],
    ['wrong payment order', r => { r.payments[0].orderId = id(16); }],
    ['payment amount', r => { r.payments[0].amount = '100.0003'; }],
    ['tender', r => { r.payments[0].method = 'CARD'; }],
    ['unpaid', r => { r.paymentStatus = 'unpaid'; }],
    ['wrong shift', r => { r.shiftId = id(14); }],
    ['wrong customer', r => { r.customerId = id(15); }],
    ['wrong staff', r => { r.salesStaffId = id(15); }],
    ['item link', r => { r.items[0].orderId = id(14); }],
    ['item pricing', r => { r.items[0].unitPrice = '25'; }],
    ['line quantity', r => { r.items[0].quantity = 3; }],
    ['line substitution', r => { r.items[0].productId = id(18); }],
    ['wrong command', r => { r.reservation.commandId = id(11); }],
    ['wrong order', r => { r.reservation.orderId = id(11); }],
    ['wrong action', r => { r.reservation.action = 'ACK'; }],
    ['wrong version', r => { r.reservation.revision++; }],
    ['wrong reservation', r => { r.reservation.reservationId = id(15); }],
    ['different quantity', r => { r.reservation.units = 3; }],
    ['different remainder', r => { r.reservation.remaining = 4; }],
    ['different delivered', r => { r.reservation.delivered = 3; }],
    ['different expiry', r => { r.reservation.expiresAt = '2099-04-02T00:00:00.000Z'; }],
  ];
  it.each(failures)('refuses %s', (_, corrupt) => {
    const intent = draft(), receipt = makeReceipt(intent);
    corrupt(receipt);
    expect(() => parseReservedReceipt(receipt, intent)).toThrow();
  });
  it('does not retain CRM, packaging, credentials or a fabricated normal cart', () => {
    const intent = draft();
    const saved = readReservedIntent(intent, scope);
    expect(parseReservedReceipt(makeReceipt(saved), saved).reservation).toEqual({ units: 4, delivered: 4, remaining: 3 });
    for (const patch of [{ payloadVersion: 1 }, { payloadVersion: 2 }, { expectedAmount: '1.00001' },
      { expectedAmount: '100.0003' }, { expectedRevision: 0 }, { payments: [] }, { adminPin: 'forbidden' },
      { cartItems: [{ ...intent.payload.cartItems[0], packageCount: 1 }] }]) {
      const raw = JSON.stringify({ ...intent, payload: { ...intent.payload, ...patch } });
      localStorage.setItem(key, raw);
      expect(() => recovery.getState().hydrate(scope)).toThrow();
      expect(localStorage.getItem(key)).toBe(raw);
    }
    expect(() => readReservedIntent(intent, tenantId + ':' + id(15))).toThrow();
  });
});

async function start(showToast = vi.fn()) {
  const h = renderHook(() => useCheckout({ shiftId, onSuccess: success, showToast }));
  await waitFor(() => expect(h.result.current.contextReady).toBe(true));
  return h;
}
const rejected = (code: string, intent: ReservedIntent) => {
  const config = { method: 'post', url: '/pos/reserved-checkouts', data: JSON.stringify(intent.payload), headers: new AxiosHeaders() };
  const response = { status: 409, config: { ...config }, headers: new AxiosHeaders(), statusText: 'Conflict',
    data: { success: false, error: { code, command: { requestId: 'fixture', code: 'CONFLICT',
      outcomeStatus: 'REJECTED', retryability: 'NONE' } } },
  };
  return Object.assign(new AxiosError('fixture', 'ERR_BAD_REQUEST', config, {}, response), { response, config });
};
describe('delivery through the real HTTP adapter', () => {
  it.each(['wrong hash', 'wrong receipt', 'misbound', 'ambiguous', 'UNKNOWN', 'not 200'])(
    'keeps the original key and classifies %s before a second lookup', async kind => {
      const frozen = draft();
      localStorage.setItem(key, JSON.stringify(frozen));
      const h = await start();
      const receipt = makeReceipt(frozen);
      const commandId = frozen.payload.commandId;
      const canonical = { commandId, status: 'SUCCEEDED', payloadHash: await checkoutPayloadHash(frozen.payload),
        result: makeReceipt(frozen) };
      if (kind === 'wrong receipt') receipt.totalAmount = '0';
      const observed = kind === 'UNKNOWN' ? { commandId, status: 'UNKNOWN' } : {
        ...canonical, commandId: kind === 'misbound' ? id(22) : commandId, result: receipt,
        status: kind === 'ambiguous' ? 'UNKNOWN' : 'SUCCEEDED',
        payloadHash: kind === 'wrong hash' ? 'wrong' : canonical.payloadHash,
      };
      const get = vi.spyOn(api, 'get').mockResolvedValueOnce(reply(observed, kind === 'not 200' ? 202 : 200))
        .mockResolvedValueOnce(reply(canonical));
      const post = vi.spyOn(api, 'post').mockRejectedValue(new Error('no resubmission'));
      await act(() => h.result.current.queryCheckout());
      expect(get.mock.calls[0][0]).toBe('/pos/reserved-checkouts/' + commandId);
      const expected = ['UNKNOWN', 'not 200'].includes(kind) ? 'unknown' : 'conflict';
      expect(h.result.current.pending?.status).toBe(expected);
      if (expected === 'conflict') {
        await act(() => h.result.current.queryCheckout());
        expect(h.result.current.pending?.status).toBe('conflict');
      }
      expect(JSON.parse(localStorage.getItem(key)!).payload).toEqual(frozen.payload);
      expect(success).not.toHaveBeenCalled();
      expect(post).not.toHaveBeenCalled();
    });

  it.each([{ status: 'UNKNOWN' }, { result: {} }, { commandId: id(16) }, { dataVersion: 2 }])(
    'cannot settle a lookup with a contradictory outer reply %j', async extra => {
      const frozen = draft();
      localStorage.setItem(key, JSON.stringify(frozen));
      const h = await start();
      const received = reply({ commandId: frozen.payload.commandId, status: 'SUCCEEDED',
        payloadHash: await checkoutPayloadHash(frozen.payload), result: makeReceipt(frozen) });
      Object.assign(received.data, extra);
      const get = vi.spyOn(api, 'get').mockResolvedValueOnce(received);
      await act(() => h.result.current.queryCheckout());
      expect(get).toHaveBeenCalledOnce();
      expect(h.result.current.pending?.status).toBe('conflict');
      expect(JSON.parse(localStorage.getItem(key)!)).toEqual({ ...frozen, status: 'conflict' });
      expect(success).not.toHaveBeenCalled();
    });

  it.each(['outer data', 'outer result', 'outer version', 'nested success', 'nested result', 'nested data',
    'invalid message', 'nested version', 'mismatched config', 'malformed command', 'plain error',
    'missing source', 'wrong source', 'wrong source method', 'wrong source path', 'valid'])(
    'retains the exact initial POST unless a business rejection is coherent (%s)', async kind => {
      const toast = vi.fn();
      const h = await start(toast);
      const post = vi.spyOn(api, 'post').mockImplementationOnce(async (_url, data) => {
        const payload = data as ReservedIntent['payload'];
        const intent = JSON.parse(localStorage.getItem(key)!);
        expect(intent.payload).toEqual(payload);
        const error = rejected('RESERVATION_CONFLICT', { ...intent, payload });
        const { data: wire, config } = error.response;
        if (kind === 'outer data') Object.assign(wire, { data: { status: 'SUCCEEDED', result: {} } });
        if (kind === 'outer result') Object.assign(wire, { result: {} });
        if (kind === 'outer version') Object.assign(wire, { schemaVersion: 9 });
        if (kind === 'nested success') Object.assign(wire.error, { success: true });
        if (kind === 'nested result') Object.assign(wire.error, { result: {} });
        if (kind === 'nested data') Object.assign(wire.error, { data: { status: 'SUCCEEDED' } });
        if (kind === 'invalid message') Object.assign(wire.error, { message: { status: 'SUCCEEDED' } });
        if (kind === 'nested version') Object.assign(wire.error, { resultVersion: 9 });
        if (kind === 'plain error') throw { response: error.response, config: error.config };
        if (kind === 'missing source') Reflect.deleteProperty(error, 'config');
        if (kind === 'wrong source') error.config.data = JSON.stringify({ ...payload, commandId: id(19) });
        if (kind === 'wrong source method') error.config.method = 'get';
        if (kind === 'wrong source path') error.config.url = '/pos/checkout';
        if (kind === 'mismatched config') config.data = JSON.stringify({ ...payload, commandId: id(19) });
        if (kind === 'malformed command') Object.assign(wire.error.command, { extra: 'unexpected' });
        throw error;
      });
      await act(async () => { await h.result.current.handleReservedCheckout(quote, 'CASH'); });
      expect(post).toHaveBeenCalledOnce();
      expect(post.mock.calls[0][0]).toBe('/pos/reserved-checkouts');
      expect(success).not.toHaveBeenCalled();
      if (kind === 'valid') {
        expect(localStorage.getItem(key)).toBeNull();
        expect(h.result.current.pending).toBeFalsy();
        expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('未收款') }));
      } else {
        expect(h.result.current.pending?.status).toBe('conflict');
        expect(JSON.parse(localStorage.getItem(key)!)).toMatchObject({ payload: post.mock.calls[0][1], status: 'conflict' });
        expect(JSON.stringify(toast.mock.calls)).not.toContain('未收款');
      }
    });

  it.each(['ineligible', 'generic', 'lost', 'unknown', 'wrong command', 'wrong request', 'wrong status'])(
    'handles the initial stock result without reissuing the delivery or falling back to checkout (%s)', async kind => {
      const toast = vi.fn();
      const h = await start(toast);
      const ordinary = vi.spyOn(posApi, 'checkout');
      const post = vi.spyOn(api, 'post').mockImplementationOnce(async (_url, data) => {
        if (kind === 'lost') throw new Error('lost response');
        const payload = data as ReservedIntent['payload'];
        const intent = JSON.parse(localStorage.getItem(key)!);
        const code = kind === 'generic' ? 'CONFLICT' : kind === 'unknown' ? 'COMMAND_UNKNOWN' : 'RESERVATION_INELIGIBLE';
        const error = rejected(code, { ...intent, payload });
        if (kind === 'wrong request') error.response.config.data = JSON.stringify({ ...payload, commandId: id(19) });
        if (kind === 'wrong status' || kind === 'unknown') error.response.status = 503;
        if (kind === 'wrong command' || kind === 'unknown') {
          Object.assign(error.response.data.error.command,
            { code: 'UNKNOWN', outcomeStatus: 'UNKNOWN', retryability: 'QUERY_SAME_COMMAND' });
        }
        throw error;
      });
      await act(async () => { await h.result.current.handleReservedCheckout(quote, 'CASH'); });
      expect(post).toHaveBeenCalledOnce();
      expect(post.mock.calls[0][0]).toBe('/pos/reserved-checkouts');
      const payload = post.mock.calls[0][1];
      if (kind === 'ineligible') {
        expect(localStorage.getItem(key)).toBeNull();
        expect(h.result.current.pending).toBeFalsy();
        expect(toast).toHaveBeenCalledWith(expect.objectContaining({ message: expect.stringContaining('未收款') }));
      } else {
        const status = ['lost', 'unknown', 'wrong status'].includes(kind) ? 'unknown' : 'conflict';
        expect(h.result.current.pending?.status).toBe(status);
        const frozen = localStorage.getItem(key)!;
        expect(JSON.parse(frozen)).toMatchObject({ payload, status });
        expect(JSON.stringify(toast.mock.calls)).not.toContain('未收款');
        await act(async () => {
          await h.result.current.handleCheckout();
          await h.result.current.handleReservedCheckout(quote, 'CARD');
        });
        expect(localStorage.getItem(key)).toBe(frozen);
      }
      expect(post).toHaveBeenCalledOnce();
      expect(ordinary).not.toHaveBeenCalled();
      expect(success).not.toHaveBeenCalled();
    });

  it('retains a contradiction when HTTP 201 advertises an inconsistent receipt', async () => {
    const h = await start();
    const post = vi.spyOn(api, 'post').mockResolvedValueOnce(reply({ totalAmount: '0' }, 201));
    await act(async () => { await h.result.current.handleReservedCheckout(quote, 'CASH'); });
    expect(post).toHaveBeenCalledTimes(1);
    expect(h.result.current.pending?.status).toBe('conflict');
    expect(JSON.parse(localStorage.getItem(key)!).status).toBe('conflict');
    expect(success).not.toHaveBeenCalled();
  });
});

describe('query-only recovery', () => {
  it('saves before POST, cannot retry or clear unknown, and checks the original after re-login', async () => {
    const checkout = vi.spyOn(posApi, 'checkout');
    const issue = vi.spyOn(posApi, 'checkoutReserved').mockImplementation(async dto => {
      expect(JSON.parse(localStorage.getItem(key)!).payload).toEqual(dto);
      throw Error('lost response');
    });
    const h = await start();
    await act(async () => { await Promise.all([h.result.current.handleReservedCheckout(quote, 'CASH'),
      h.result.current.handleReservedCheckout(quote, 'CASH')]); });
    const frozen = h.result.current.pending as ReservedIntent;
    expect(frozen.status).toBe('unknown');
    await act(async () => { await h.result.current.handleCheckout(); await h.result.current.handleReservedCheckout(quote, 'CARD'); });
    expect(issue).toHaveBeenCalledTimes(1);
    expect(checkout).not.toHaveBeenCalled();
    const lookup = vi.spyOn(posApi, 'getReservedCheckoutCommand');
    lookup.mockRejectedValueOnce(rejected('RESERVED_SALE_PRICE_CHANGED', frozen));
    await act(() => h.result.current.queryCheckout());
    expect(h.result.current.pending?.status).toBe('conflict');
    h.unmount();
    localStorage.setItem('pos_accessToken', 'new login');
    const restored = await start();
    lookup.mockResolvedValueOnce(reply({ commandId: frozen.payload.commandId, status: 'SUCCEEDED',
      payloadHash: await checkoutPayloadHash(frozen.payload), result: makeReceipt(frozen) }) as Awaited<ReturnType<typeof posApi.getReservedCheckoutCommand>>);
    await act(() => restored.result.current.queryCheckout());
    expect(restored.result.current.pending?.status).toBe('conflict');
    expect(success).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(key)!).status).toBe('conflict');
  });
  it.each(['wrong hash', 'wrong receipt', 'UNKNOWN', 'denied', 'misbound'])('keeps the original key on %s', async kind => {
    const frozen = draft();
    localStorage.setItem(key, JSON.stringify(frozen));
    const h = await start();
    const receipt = makeReceipt(frozen);
    if (kind === 'wrong receipt') receipt.totalAmount = '0';
    const lookup = vi.spyOn(posApi, 'getReservedCheckoutCommand');
    if (kind === 'denied') lookup.mockRejectedValueOnce({ response: { status: 403 } });
    else if (kind === 'UNKNOWN') {
      lookup.mockResolvedValueOnce(reply({ commandId: frozen.payload.commandId, status: 'UNKNOWN' as const }));
    } else lookup.mockResolvedValueOnce(reply({ commandId: kind === 'misbound' ? id(22) : frozen.payload.commandId,
      status: 'SUCCEEDED',
      payloadHash: kind === 'wrong hash' ? 'wrong' : await checkoutPayloadHash(frozen.payload), result: receipt,
    }) as Awaited<ReturnType<typeof posApi.getReservedCheckoutCommand>>);
    await act(() => h.result.current.queryCheckout());
    expect(h.result.current.pending?.status).toBe(['UNKNOWN', 'denied'].includes(kind) ? 'unknown' : 'conflict');
    expect(success).not.toHaveBeenCalled();
    expect(JSON.parse(localStorage.getItem(key)!).payload).toEqual(frozen.payload);
    expect(cart.getState().items).toHaveLength(0);
  });
  it.each(['RESERVATION_CONFLICT', 'SHIFT_NOT_OPEN', 'RESERVED_SALE_PRICE_CHANGED', 'COMMAND_PAYLOAD_CONFLICT'])(
    'only releases a verified first business rejection on %s', async code => {
      vi.spyOn(posApi, 'checkoutReserved').mockImplementation(async payload => { throw rejected(code, { ...draft(), payload }); });
      const h = await start();
      await act(async () => { await h.result.current.handleReservedCheckout(quote, 'CASH'); });
      expect(!!h.result.current.pending).toBe(code === 'COMMAND_PAYLOAD_CONFLICT');
      expect(cart.getState().customerId).toBe(customerId);
      expect(success).not.toHaveBeenCalled();
    });
  it('blocks submission if another tab already owns the recovery slot', async () => {
    const h = await start();
    const other = JSON.stringify(draft());
    localStorage.setItem(key, other);
    const post = vi.spyOn(posApi, 'checkoutReserved');
    await act(async () => { expect(await h.result.current.handleReservedCheckout(quote, 'CASH')).toBe(false); });
    expect(localStorage.getItem(key)).toBe(other);
    expect(post).not.toHaveBeenCalled();
  });
  it('does not allow a delayed same-key receipt to clear a newer login after an ABA transition', async () => {
    const h = await start();
    let resolve!: () => void;
    const gate = new Promise<void>(done => { resolve = done; });
    vi.spyOn(posApi, 'checkoutReserved').mockImplementation(async payload => {
      await gate;
      return reply(makeReceipt({ ...draft(), payload }), 201) as Awaited<ReturnType<typeof posApi.checkoutReserved>>;
    });
    let work!: Promise<boolean>;
    act(() => { work = h.result.current.handleReservedCheckout(quote, 'CASH'); });
    const prior = localStorage.getItem(key);
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: 'pos_accessToken', newValue: 'other' }));
      window.dispatchEvent(new StorageEvent('storage', { key: 'pos_accessToken', newValue: 'synthetic' }));
    });
    await act(async () => { resolve(); await work; });
    expect(success).not.toHaveBeenCalled();
    expect(h.result.current.contextReady).toBe(false);
    expect(localStorage.getItem(key)).toBe(prior);
  });
});
