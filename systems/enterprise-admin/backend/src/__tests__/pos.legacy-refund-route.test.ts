import { once } from 'node:events';
import type { Server } from 'node:http';
import express from 'express';
import { afterAll, beforeAll, beforeEach, expect, it, vi } from 'vitest';

const fixture = vi.hoisted(() => ({
  refund: vi.fn(),
  orderId: 'aaaaaaaa-bbbb-4ccc-8ddd-eeeeeeeeeeee',
}));

vi.mock('../lib/prisma', async () => {
  const { mockAccessDatabase } = await import('./helpers/mock-access-db');
  return {
    basePrisma: mockAccessDatabase([
      { id: 'synthetic-cashier', tenantId: 'synthetic-tenant', grants: ['manage:pos'] },
    ]),
    prisma: {},
  };
});
vi.mock('../lib/jwt', () => ({ verifyAccessToken: vi.fn(), signAccessToken: vi.fn() }));
vi.mock('../modules/pos/checkout.service', () => ({ CheckoutService: { refundOrder: fixture.refund } }));

import { AppError } from '../lib/errors';
import { verifyAccessToken } from '../lib/jwt';
import { tenantContext } from '../lib/tenant.context';
import { errorMiddleware } from '../middleware/error.middleware';
import posRoutes from '../modules/pos/pos.routes';

// #320: real POS router, validator and controller; no payment provider or database connection.
let listener: Server;
let origin: string;
beforeAll(async () => {
  const app = express();
  app.use(express.json());
  app.use((_req, _res, next) => tenantContext.run({ tenantId: 'synthetic-tenant', plan: 'free' }, next));
  app.use('/pos', posRoutes);
  app.use(errorMiddleware);
  listener = app.listen(0, '127.0.0.1');
  await once(listener, 'listening');
  const addr = listener.address();
  if (!addr || typeof addr === 'string') throw Error('Expected an owned loopback port');
  origin = 'http://127.0.0.1:' + addr.port;
});
afterAll(async () => {
  if (!listener?.listening) return;
  await new Promise<void>((resolve, reject) => {
    listener.close(err => err ? reject(err) : resolve());
    listener.closeAllConnections();
  });
});
beforeEach(() => {
  vi.resetAllMocks();
  vi.mocked(verifyAccessToken).mockReturnValue({
    userId: 'synthetic-cashier', email: 'synthetic@example.test', permissions: ['manage:pos'],
  });
  fixture.refund.mockImplementation(async (id: string) => {
    // Match the existing case-sensitive textual order ID lookup.
    if (id !== fixture.orderId) throw new AppError(404, 'Order not found');
    return { id, status: 'refunded', shippingAddress: 'synthetic address' };
  });
});

function refund(id: string, body: unknown = { reason: '  synthetic note  ' }, authenticate = true) {
  return fetch(origin + '/pos/orders/' + id + '/refund', {
    method: 'POST',
    headers: { 'Content-Type': 'application/json', ...(authenticate ? { Authorization: 'Bearer synthetic' } : {}) },
    body: JSON.stringify(body),
    signal: AbortSignal.timeout(3000),
  });
}

it.each(['lowercase', 'uppercase'] as const)('uses the contract order ID for %s legacy refund registration', async casing => {
  const id = casing === 'uppercase' ? fixture.orderId.toUpperCase() : fixture.orderId;
  const response = await refund(id);
  expect(response.status).toBe(200);
  expect(fixture.refund).toHaveBeenCalledTimes(1);
  expect(fixture.refund).toHaveBeenCalledWith(fixture.orderId, 'synthetic note');
  expect(await response.json()).toEqual({
    success: true, data: { id: fixture.orderId, status: 'refunded', shippingAddress: null },
  });
});

it('rejects a malformed UUID before calling the refund service', async () => {
  const response = await refund('synthetic-invalid-id');
  expect(response.status).toBe(400);
  expect(fixture.refund).not.toHaveBeenCalled();
});

it('keeps the reason-only request and the existing authentication requirement', async () => {
  expect((await refund(fixture.orderId, { amount: 1 })).status).toBe(400);
  expect((await refund(fixture.orderId, {}, false)).status).toBe(401);
  expect(fixture.refund).not.toHaveBeenCalled();
});

it('preserves rejection by the existing versioned refund guard', async () => {
  fixture.refund.mockRejectedValue(new AppError(409, 'Use the versioned refund flow', 'VERSIONED_REFUND_REQUIRED'));
  const response = await refund(fixture.orderId.toUpperCase(), {});
  expect(response.status).toBe(409);
  expect(fixture.refund).toHaveBeenCalledExactlyOnceWith(fixture.orderId, undefined);
  expect((await response.json()).error.code).toBe('VERSIONED_REFUND_REQUIRED');
});
