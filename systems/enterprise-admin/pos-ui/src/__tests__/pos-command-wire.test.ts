import { afterEach, describe, expect, it, vi } from 'vitest';
import client from '../api/client';
import { posApi } from '../api/pos';
import { CheckoutResultConflict, parseCheckoutReceiptV1, verifyCheckoutLines } from '../../../packages/contracts/src/v1/checkout-result';
import { readMatchingRefund, readRefundOptions } from '../../../packages/contracts/src/v2/refund';

const orderId = '11111111-1111-4111-8111-111111111111';
const commandId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const itemId = '33333333-3333-4333-8333-333333333333';
const paymentId = '44444444-4444-4444-8444-444444444444';
const productId = '55555555-5555-4555-8555-555555555555';
const item = { productId, quantity: 2, unitPrice: '10.0001', finalUnitPrice: '10.0001' };
const receipt = { id: orderId, orderNumber: 'POS-20260131-00001', totalAmount: '20.0002', paymentMethod: 'CASH', items: [item] };
const success = { commandId, status: 'SUCCEEDED', payloadHash: 'a'.repeat(64), result: receipt };
const options = { orderId, revision: 0, policyVersion: 'TEST_ONLY_V1', currency: 'TWD', remainingAmount: '20.0002',
  lines: [{ orderItemId: itemId, productId, remainingQuantity: '2', remainingAmount: '20.0002' }],
  payments: [{ paymentId, method: 'CASH', remainingAmount: '20.0002' }] };
const wrapper = (data: unknown, status = 200) => ({ status, data: { success: true, data } });
afterEach(() => { vi.restoreAllMocks(); });

describe.each([1, 2] as const)('POS checkout lookup with v%i request and v1 receipt', version => {
  const lookup = version === 1 ? posApi.getCheckoutCommand : posApi.getPackageCheckoutCommand;
  const path = version === 1 ? '/pos/checkout-commands/' : '/pos/package-checkouts/';
  it('binds the route and exposes only the receipt projection including exact prices', async () => {
    const get = vi.spyOn(client, 'get').mockResolvedValue(wrapper({
      ...success, payloadVersion: version, scope: 'private',
      result: { ...receipt, resultVersion: 1, tenantId: 'private', customerId: 'private', shippingAddress: 'private',
        payments: [{ method: 'CASH' }], items: [{ ...item, costEvidence: 'private' }] },
    }));
    expect((await lookup(commandId.toUpperCase())).data).toEqual({ success: true, data: success });
    expect(get).toHaveBeenCalledWith(path + commandId);
  });
  it('preserves UNKNOWN without exposing extra fields', async () => {
    vi.spyOn(client, 'get').mockResolvedValue(wrapper({ status: 'UNKNOWN', commandId, actor: 'private' }));
    expect((await lookup(commandId)).data.data).toEqual({ status: 'UNKNOWN', commandId });
  });
  it.each([
    { ...success, commandId: orderId },
    { ...success, payloadHash: 'A'.repeat(64) },
    { ...success, status: 'UNKNOWN' },
    { ...success, status: 'PENDING' },
  ])('preserves the conflict branch for a contradictory command, case %#', async value => {
    vi.spyOn(client, 'get').mockResolvedValue(wrapper(value));
    await expect(lookup(commandId)).rejects.toThrow(CheckoutResultConflict);
  });
  it.each([
    wrapper({ ...success, payloadVersion: version === 1 ? 2 : 1 }),
    wrapper({ ...success, result: { ...receipt, resultVersion: 2 } }),
    wrapper({ ...success, result: { ...receipt, items: [{ ...item, quantity: 0 }] } }),
    wrapper({ ...success, result: { ...receipt, totalAmount: '1e3' } }),
    wrapper({ ...success, result: { ...receipt, reservation: { commandId } } }),
    wrapper({ ...success, reservationId: commandId }),
    wrapper({ ...success, result: { ...receipt, tenantId: 't', payments: [{ tenantId: 'other' }] } }),
    wrapper({ ...success, result: { ...receipt, payments: [{ orderId: productId }] } }),
    wrapper({ ...success, result: { ...receipt, payments: [{ resultVersion: 3 }] } }),
    wrapper(success, 202),
  ])('rejects a malformed lookup, case %#', async response => {
    vi.spyOn(client, 'get').mockResolvedValue(response);
    await expect(lookup(commandId)).rejects.toThrow();
  });
});

it('compares mixed lines independently of row order, retaining multiplicity', () => {
  const sale = { ...receipt, items: [item, { ...item, quantity: 1 }, item] };
  const original = { paymentMethod: 'CASH' as const,
    cartItems: [2, 2, 1].map(quantity => ({ productId, quantity, discountRate: 0 })) };
  expect(() => verifyCheckoutLines(sale, original)).not.toThrow();
  expect(() => verifyCheckoutLines({ ...sale, items: [item, { ...item, quantity: 3 }] }, original)).toThrow();
  expect(() => verifyCheckoutLines({ ...sale, paymentMethod: 'CARD' }, original)).toThrow();
});

it('acknowledges only the matching refunded status and never retains notes, address or raw order data', async () => {
  const post = vi.spyOn(client, 'post').mockResolvedValue(wrapper({ ...receipt, status: 'refunded', discountNote: 'private',
    shippingAddress: 'private', customerId: 'private' }));
  const response = await posApi.refundOrder(orderId, ' 合成測具 ');
  expect(response.data).toEqual({ success: true, data: { id: orderId, status: 'refunded' } });
  expect(post).toHaveBeenCalledWith('/pos/orders/' + orderId + '/refund', { reason: '合成測具' }, { timeout: 15_000 });
});

it.each([
  wrapper({ id: commandId, status: 'refunded' }),
  wrapper({ id: orderId, status: 'completed' }),
  wrapper({ id: orderId, status: 'refunded' }, 202),
  { status: 200, data: { success: false, data: { id: orderId, status: 'refunded' } } },
])('does not acknowledge an unverified legacy refund, case %#', async response => {
  vi.spyOn(client, 'post').mockResolvedValue(response);
  await expect(posApi.refundOrder(orderId)).rejects.toThrow();
});

it('does not send invalid legacy order parameters or an overlong reason', async () => {
  const post = vi.spyOn(client, 'post');
  await expect(posApi.refundOrder('invalid')).rejects.toThrow();
  await expect(posApi.refundOrder(orderId, '測'.repeat(1001))).rejects.toThrow();
  expect(post).not.toHaveBeenCalled();
});

it('projects refund options and rejects mismatched policy, order, duplicate identities and malformed exact amounts', () => {
  expect(readRefundOptions(wrapper({ ...options, rules: { private: true }, mode: 'private' }).data, orderId).data).toEqual(options);
  expect(() => readRefundOptions(wrapper(options).data, orderId, 'RC1:' + commandId)).toThrow();
  for (const value of [{ ...options, orderId: commandId }, { ...options, lines: [...options.lines, ...options.lines] },
    { ...options, payments: [...options.payments, ...options.payments] }, { ...options, remainingAmount: '20.00001' }]) {
    expect(() => readRefundOptions(wrapper(value).data, orderId)).toThrow();
  }
});

it('requires an exact, anchored, uniquely identified whole-order refund even across a Taipei month boundary', () => {
  const policyVersion = 'RC1:' + commandId;
  const body = { orderId, orderItemId: itemId, paymentId, policyVersion, payloadVersion: 2, commandId, wholeOrder: true,
    expectedRevision: 7, amount: '20.0002', quantity: '2', reason: '合成' };
  const first = { orderItemId: itemId, refundId: productId, quantity: '2', amount: '19.9999' };
  const other = { orderItemId: orderId, refundId: paymentId, quantity: '1', amount: '0.0003' };
  const result = { ...body, refundId: first.refundId, revision: 9, method: 'CASH', currency: 'TWD',
    remainingAmount: '0', occurredAt: '2026-01-31T16:00:00.000Z', businessDate: '2026-02-01', lines: [first, other] };
  const read = (lines: typeof result.lines) => readMatchingRefund(wrapper({ ...success, resultVersion: 2,
    result: { ...result, lines } }).data, body, orderId);
  const confirmed = read(result.lines);
  expect(confirmed.status).toBe('SUCCEEDED');
  expect(confirmed).not.toHaveProperty('result.reason');
  for (const lines of [[first, { ...other, amount: '0.0002' }], [first, { ...other, refundId: first.refundId }],
    [{ ...first, quantity: '1' }, other], [first, { ...other, orderItemId: first.orderItemId }], [other, first]]) {
    expect(() => read(lines)).toThrow();
  }
});

const payload = {
  commandId, shiftId: productId, paymentMethod: 'CASH' as const, orderDiscountAmount: 0,
  cartItems: [{ productId, quantity: 2, discountRate: 0 }],
};
it('rejects wrong versions, reserved commands and unpaired packages before making a request', () => {
  const post = vi.spyOn(client, 'post');
  for (const bad of [
    { ...payload, payloadVersion: 3 }, { ...payload, reservationId: paymentId },
    { ...payload, version: 2 }, { ...payload, payloadVersion: 2 },
    { ...payload, expectedAmount: '20' }, { ...payload, expectedRevision: 1 },
    { ...payload, tenantId: commandId }, { ...payload, storeId: commandId },
    { ...payload, payments: [{ method: 'CASH', amount: 20, reservationId: paymentId }] },
    { ...payload, cartItems: [{ ...payload.cartItems[0], packageCount: 1 }] },
    { ...payload, payloadVersion: 2, cartItems: [{ ...payload.cartItems[0], packageRevisionId: paymentId }] },
  ]) expect(() => posApi.checkout(bad as typeof payload)).toThrow();
  expect(post).not.toHaveBeenCalled();
});

it.each([1, 2] as const)('sends the unmodified v%i body and consumes a projected result only', async version => {
  const original = version === 1 ? payload : { ...payload, payloadVersion: 2 as const,
    cartItems: [{ ...payload.cartItems[0], packageRevisionId: paymentId, packageCount: 1 }] };
  const before = JSON.stringify(original);
  const post = vi.spyOn(client, 'post').mockResolvedValue(wrapper({ ...receipt,
    payloadVersion: version, status: 'completed', paymentStatus: 'paid',
    customerId: 'private', discountNote: 'private', items: [{ ...item, orderId, netAmount: 'private' }] }, 201));
  expect((await posApi.checkout(original)).data).toEqual({ success: true, data: receipt });
  expect(post.mock.calls[0][1]).toBe(original);
  expect(JSON.stringify(original)).toBe(before);
  post.mockResolvedValueOnce(wrapper({ ...receipt, payloadVersion: version === 1 ? 2 : 1 }, 201));
  await expect(posApi.checkout(original)).rejects.toThrow();
  post.mockResolvedValueOnce(wrapper({ ...receipt, reservation: { commandId } }, 201));
  await expect(posApi.checkout(original)).rejects.toThrow();
  post.mockResolvedValueOnce(wrapper({ ...receipt, paymentStatus: 'unpaid' }, 201));
  await expect(posApi.checkout(original)).rejects.toThrow();
  post.mockResolvedValueOnce(wrapper({ ...receipt, items: [{ ...item, orderId: productId }] }, 201));
  await expect(posApi.checkout(original)).rejects.toThrow();
});

it('loads checkout context through the generated GET and projects only the scope identifiers', async () => {
  const context = { tenantId: 'tenant-id', userId: 'user-id' };
  const get = vi.spyOn(client, 'get').mockResolvedValueOnce(wrapper({ ...context, token: 'private' }));
  expect((await posApi.getCheckoutContext()).data).toEqual({ success: true, data: context });
  expect(get).toHaveBeenCalledWith('/pos/checkout-context');
  for (const response of [wrapper(context, 202), wrapper({ ...context, schemaVersion: 2 }),
    wrapper({ userId: 'id' }), wrapper({ ...context, tenantId: 'other:scope' }),
    { status: 200, data: { success: false, data: context } }]) {
    get.mockResolvedValueOnce(response);
    await expect(posApi.getCheckoutContext()).rejects.toThrow();
  }
});

describe('recovered ordinary and package split payment decimal residues', () => {
  const cash = 'CASH' as const;
  const card = 'CARD' as const;
  const payload = { paymentMethod: cash, cartItems: [{ productId, quantity: 2, discountRate: 0 }] };
  const sale = (amount: string, totalAmount = amount) => parseCheckoutReceiptV1({
    ...receipt, totalAmount, payments: [{ method: cash, amount }],
  }, 1);
  it('compares both old split paths in posted units without changing the pending payload', () => {
    const result = parseCheckoutReceiptV1({ ...receipt, totalAmount: '0.3',
      payments: [{ method: card, amount: '0.2' }, { method: cash, amount: '0.1000' }] }, 1);
    const original = { ...payload, payments: [{ method: cash, amount: 0.1 }, { method: card, amount: 0.3 - 0.1 }] };
    const frozen = JSON.stringify(original);
    verifyCheckoutLines(result, original);
    verifyCheckoutLines(result, { ...original, payloadVersion: 1 });
    expect(JSON.stringify(original)).toBe(frozen);
    const single = { ...payload, payments: [{ method: cash, amount: 0.1 + 0.2 }] };
    verifyCheckoutLines(sale('0.3'), single);
    expect(() => verifyCheckoutLines(sale('0.3001'), single)).toThrow(CheckoutResultConflict);
    const packaged = { ...single, payloadVersion: 2 as const, cartItems: [
      { ...single.cartItems[0], packageRevisionId: itemId, packageCount: 1 },
    ] };
    verifyCheckoutLines(sale('0.3'), packaged);
    expect(() => verifyCheckoutLines(sale('0.2999'), packaged)).toThrow(CheckoutResultConflict);
    expect(() => verifyCheckoutLines(sale('0.3'), { ...single, payloadVersion: 3 as 2 })).toThrow(CheckoutResultConflict);
    expect(() => verifyCheckoutLines(result, { ...original, payments: original.payments.map(p => ({ ...p, method: cash })) }))
      .toThrow(CheckoutResultConflict);
  });
  it.each([
    [0.0000001, '0'], [0.000049999, '0'], [0.00005, '0.0001'], [1.23445, '1.2345'], [99_999_999.9999, '99999999.9999'],
  ] as const)('matches decimal HALF_UP at four places for %s', (amount, posted) => {
    verifyCheckoutLines(sale(posted), { ...payload, payments: [{ method: cash, amount }] });
  });
  it('keeps the legacy total boundary and never rounds a receipt or an invalid request', () => {
    const original = { ...payload, payments: [{ method: cash, amount: 0.1 + 0.2 }] };
    verifyCheckoutLines(sale('0.3', '0.29'), original);
    expect(() => verifyCheckoutLines(sale('0.3', '0.2899'), original)).toThrow(CheckoutResultConflict);
    expect(() => sale('0.30000000000000004', '0.3')).toThrow();
    for (const amount of [-0.00000001, Number.NaN, Infinity, 100_000_000, 99_999_999.99999]) {
      expect(() => verifyCheckoutLines(sale('0'), { ...payload, payments: [{ method: cash, amount }] }))
        .toThrow(CheckoutResultConflict);
    }
  });
});

describe.each([1, 2] as const)('preserved tender details on v%i recovery', version => {
  const lookup = version === 1 ? posApi.getCheckoutCommand : posApi.getPackageCheckoutCommand;
  const cash = { id: paymentId, orderId, tenantId: 't', method: 'CASH', amount: '4.0000' };
  const card = { id: 'card', orderId, tenantId: 't', method: 'CARD', amount: '16.0002' };
  const intent = { paymentMethod: 'CASH' as const,
    payments: [{ method: 'CASH' as const, amount: 4 }, { method: 'CARD' as const, amount: 16.0002 }],
    cartItems: [{ productId, quantity: 2, discountRate: 0 }] };
  it('binds methods and amounts with multiplicity, disclosing only display fields', async () => {
    vi.spyOn(client, 'get').mockResolvedValue(wrapper({ ...success,
      result: { ...receipt, tenantId: 't', payments: [{ ...card, extra: 'private' }, cash] } }));
    const response = (await lookup(commandId)).data.data;
    if (response.status !== 'SUCCEEDED') throw new Error('missing receipt');
    const sale = response.result;
    expect(sale.payments).toEqual([{ method: 'CARD', amount: '16.0002' }, { method: 'CASH', amount: '4.0000' }]);
    expect(() => verifyCheckoutLines(sale, intent)).not.toThrow();
    expect(() => verifyCheckoutLines(sale, { ...intent, payments: [intent.payments[0], intent.payments[0]] }))
      .toThrow(CheckoutResultConflict);
    expect(() => verifyCheckoutLines({ ...sale, payments: undefined }, intent)).toThrow(CheckoutResultConflict);
    expect(() => verifyCheckoutLines(sale, { ...intent, payments: undefined })).toThrow(CheckoutResultConflict);
  });
  it('requires a single implicit payment to equal the posted amount before clearing the intent', () => {
    const implicit = { ...intent, payments: undefined };
    const sale = parseCheckoutReceiptV1(receipt, version);
    expect(() => verifyCheckoutLines({ ...sale, payments: [{ method: 'CASH', amount: '20.0002' }] }, implicit)).not.toThrow();
    for (const amount of ['1', '20.0001', '20.00020', '100000000']) {
      expect(() => verifyCheckoutLines({ ...sale, payments: [{ method: 'CASH', amount }] }, implicit))
        .toThrow(CheckoutResultConflict);
    }
  });
  it('retains only the original explicit split tolerance, in both directions', () => {
    const sale = parseCheckoutReceiptV1({ ...receipt, payments: [cash, card] }, version);
    for (const totalAmount of ['19.9902', '20.0102']) {
      expect(() => verifyCheckoutLines({ ...sale, totalAmount }, intent)).not.toThrow();
    }
    for (const totalAmount of ['19.9901', '20.0103']) {
      expect(() => verifyCheckoutLines({ ...sale, totalAmount }, intent)).toThrow(CheckoutResultConflict);
    }
  });
  it('checks the stored quantity and decimal ranges before accepting a sale', () => {
    for (const amount of ['1.00001', '100000000', -1, '00012', '1\n', '1e2', [1]]) {
      expect(() => parseCheckoutReceiptV1({ ...receipt, totalAmount: amount }, version)).toThrow();
      expect(() => parseCheckoutReceiptV1({ ...receipt, items: [{ ...item, finalUnitPrice: amount }] }, version)).toThrow();
    }
    for (const quantity of [0, -1, 1.1, 2_147_483_648]) {
      expect(() => parseCheckoutReceiptV1({ ...receipt, items: [{ ...item, quantity }] }, version)).toThrow();
    }
    expect(() => parseCheckoutReceiptV1({ ...receipt, totalAmount: '99999999.9999' }, version)).not.toThrow();
  });
  it('refuses duplicate IDs, unknown methods and partly missing tender amounts', async () => {
    const get = vi.spyOn(client, 'get');
    for (const row of [{ ...card, id: paymentId }, { ...card, method: 'FUTURE' }, { ...card, amount: undefined }]) {
      get.mockResolvedValue(wrapper({ ...success, result: { ...receipt, payments: [cash, row] } }));
      await expect(lookup(commandId)).rejects.toThrow();
    }
  });
});

describe('negotiated receipt preview', () => {
  it('requires the explicit preview response before passing bytes to the UI', async () => {
    const get = vi.spyOn(client, 'get');
    for (const value of [undefined, '2', '1, 1', '1 ']) {
      get.mockResolvedValueOnce({ ...wrapper({ buffer: 'YWJj' }), headers: { 'x-receipt-preview': value } });
      await expect(posApi.getReceipt(orderId)).rejects.toThrow(/預覽版本/);
    }
    get.mockResolvedValueOnce({ ...wrapper({ buffer: 'YWJj', secret: 'hidden' }), headers: { 'x-receipt-preview': '1' } });
    const receipt = await posApi.getReceipt(orderId);
    expect(get).toHaveBeenCalledTimes(5);
    expect(get).toHaveBeenLastCalledWith('/pos/receipt/' + orderId, {
      headers: { 'x-receipt-preview': '1' }, timeout: 10_000,
    });
    expect(receipt.data).toEqual({ success: true, data: { buffer: 'YWJj' } });
  });
});
