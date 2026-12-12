import express, { type ErrorRequestHandler, type NextFunction } from 'express';
import request from 'supertest';
import { beforeEach, describe, expect, it, vi } from 'vitest';

// Exercise the production router, validation, error middleware and projections.
// Authentication and persistence are collaborators here, covered separately by
// the native restricted-role tests.
const { allow, service } = vi.hoisted(() => ({
  allow: (_req: unknown, _res: unknown, next: NextFunction) => next(),
  service: { refundOptions: vi.fn(), postRefund: vi.fn(), refundResult: vi.fn(), findRefundOriginal: vi.fn() },
}));
vi.mock('../../../middleware/auth.middleware', () => ({ authMiddleware: allow }));
vi.mock('../../../middleware/rate-limit.middleware', () => ({ posRateLimit: allow }));
vi.mock('../../../middleware/rbac.middleware', () => ({ requirePermission: () => allow }));
vi.mock('../../../platform/access/request-context', () => ({ requireRequestScope: () => ({ storeId: 'synthetic' }) }));
vi.mock('../refund.service', () => service);
import router from '../refund.routes';

const app = express();
app.use(express.json());
app.use(router);
const failed: ErrorRequestHandler = (_error, _req, res, _next) => {
  res.status(500).json({ success: false, error: { code: 'UNAVAILABLE', message: 'Unknown outcome' } });
};
app.use(failed);
const orderId = 'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa';
const commandId = 'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb';
const productId = 'cccccccc-cccc-4ccc-8ccc-cccccccccccc';
const itemId = 'dddddddd-dddd-4ddd-8ddd-dddddddddddd';
const paymentId = 'eeeeeeee-eeee-4eee-8eee-eeeeeeeeeeee';
const orderNumber = 'POS-20260131-00001';
const original = { id: orderId, orderNumber, status: 'completed', financePolicyVersion: 'RC1:' + productId,
  totalAmount: '1.0001', discountAmount: '0', paymentMethod: 'CASH', createdAt: new Date('2026-01-31T10:00:00.000Z'),
  items: [{ id: itemId, productId, quantity: 1, unitPrice: '1.0001', finalUnitPrice: '1.0001',
    product: { id: productId, name: '合成品', sku: 'SYN' } }] };
const intent = { commandId, orderId, orderItemId: itemId, paymentId, policyVersion: original.financePolicyVersion,
  amount: '1.0001', quantity: '1', reason: '合成', expectedRevision: 0, payloadVersion: 2 };
const receipt = { commandId, status: 'SUCCEEDED', payloadHash: 'a'.repeat(64), resultVersion: 2, result: {
  orderId, orderItemId: itemId, paymentId, policyVersion: original.financePolicyVersion, refundId: productId,
  amount: '1.0001', quantity: '1', method: 'CASH', currency: 'TWD', remainingAmount: '0', revision: 1,
  occurredAt: '2026-01-31T16:00:00.000Z', businessDate: '2026-02-01',
} };
beforeEach(() => { vi.resetAllMocks(); });

describe('refund routes, synthetic services', () => {
  it('keeps only the requested original and removes private fields even from nested products', async () => {
    service.findRefundOriginal.mockResolvedValueOnce({ ...original, customer: 'private', items: [{
      ...original.items[0], product: { ...original.items[0].product, cost: 'private' }, storeId: 'private',
    }] });
    const result = await request(app).get('/refund-original').query({ orderNumber }).expect(200);
    expect(result.body).toEqual({ success: true, data: { ...original, createdAt: original.createdAt.toISOString() } });
    expect(result.headers['cache-control']).toContain('no-store');
    service.findRefundOriginal.mockResolvedValueOnce({ ...original, orderNumber: 'POS-20260131-00002' });
    await request(app).get('/refund-original').query({ orderNumber }).expect(500);
    await request(app).get('/refund-original').query({ orderNumber, anyStore: 'true' }).expect(400);
    expect(service.findRefundOriginal).toHaveBeenCalledTimes(2);
  });

  it('matches scoped options and strips policy internals', async () => {
    const data = { orderId, policyVersion: original.financePolicyVersion, remainingAmount: '1.0001',
      currency: 'TWD', revision: 0, lines: [{ orderItemId: itemId, productId, remainingQuantity: '1', remainingAmount: '1.0001' }],
      payments: [{ paymentId, method: 'CASH', remainingAmount: '1.0001' }] };
    service.refundOptions.mockResolvedValueOnce({ ...data, mode: 'private', rules: { refund: 'private' } });
    const result = await request(app).get('/orders/' + orderId.toUpperCase() + '/refund-options').expect(200);
    expect(result.body).toEqual({ success: true, data });
    service.refundOptions.mockResolvedValueOnce({ ...data, orderId: productId });
    await request(app).get('/orders/' + orderId + '/refund-options').expect(500);
  });

  it('keeps UNKNOWN distinct from a receipt and rejects another command instead of acknowledging it', async () => {
    const query = '/refund-commands/' + commandId;
    service.refundResult.mockResolvedValueOnce({ commandId, status: 'UNKNOWN', secret: 'private' });
    expect((await request(app).get(query).expect(200)).body).toEqual({ success: true, data: { commandId, status: 'UNKNOWN' } });
    service.refundResult.mockResolvedValueOnce({ ...receipt, result: { ...receipt.result, reason: 'private' } });
    expect((await request(app).get(query).expect(200)).body).toEqual({ success: true, data: receipt });
    service.refundResult.mockResolvedValueOnce({ ...receipt, commandId: paymentId });
    const mismatch = await request(app).get(query).expect(500);
    expect(mismatch.body.error.command).toMatchObject({ code: 'UNKNOWN', retryability: 'QUERY_SAME_COMMAND' });
    expect(service.postRefund).not.toHaveBeenCalled();
  });

  it('rejects malformed commands before posting and returns a scoped projected receipt', async () => {
    service.postRefund.mockResolvedValueOnce({ ...receipt, result: { ...receipt.result, reason: 'private' } });
    for (const bad of [{ amount: '1.00001' }, { payloadVersion: 3 }, { commandId: 'bad' }, { restock: true }]) {
      const invalid = await request(app).post('/refund-commands').send({ ...intent, ...bad }).expect(400);
      expect(invalid.body.error.command).toMatchObject({ code: 'VALIDATION', outcomeStatus: 'REJECTED' });
    }
    expect(service.postRefund).not.toHaveBeenCalled();
    expect((await request(app).post('/refund-commands').send(intent).expect(201)).body).toEqual({ success: true, data: receipt });
    expect(service.postRefund).toHaveBeenCalledTimes(1);
  });

  it('does not acknowledge an uncertain or contradictory POST result', async () => {
    for (const response of [
      { commandId, status: 'UNKNOWN' },
      { ...receipt, result: { ...receipt.result, amount: '1.0002' } },
    ]) {
      service.postRefund.mockResolvedValueOnce(response);
      const failure = await request(app).post('/refund-commands').send(intent).expect(500);
      expect(failure.body.error.command).toMatchObject({ code: 'UNKNOWN', retryability: 'QUERY_SAME_COMMAND' });
    }
    expect(service.postRefund).toHaveBeenCalledTimes(2);
  });
});
