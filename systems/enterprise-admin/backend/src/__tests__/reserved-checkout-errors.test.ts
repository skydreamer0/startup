import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import type { Response } from 'express';
import { describe, expect, it, vi } from 'vitest';
import { checkoutErrorContract } from '../middleware/checkout-error.middleware';
import { parseCommandErrorV2 } from '../platform/commands/command-error.generated';

const document = (name: string) => JSON.parse(readFileSync(resolve(__dirname,
  '../../../packages/contracts/src/v2/' + name + '.openapi.json'), 'utf8'));

describe('reserved POS command failures', () => {
  it('uses the existing command component for the two POS operations only', () => {
    const spec = document('reservations');
    const described: string[] = [], ordinary: string[] = [];
    for (const path of Object.keys(spec.paths)) {
      for (const operation of Object.keys(spec.paths[path])) {
        const op = spec.paths[path][operation];
        const failure = op.responses.default.content['application/json'].schema;
        if (path.startsWith('/api/v1/admin/pos/')) {
          expect(failure.allOf[0]).toEqual({ $ref: '#/components/schemas/Failure' });
          expect(failure.allOf[1].properties.error.properties.command.$ref)
            .toBe('./command.openapi.json#/components/schemas/CommandErrorV2');
          described.push(op.operationId);
        } else {
          expect(failure).toEqual({ $ref: '#/components/schemas/Failure' });
          ordinary.push(op.operationId);
        }
      }
    }
    expect(described.sort()).toEqual(['postReservedSaleV3', 'recoverReservedSaleV3']);
    expect(ordinary).toHaveLength(5);
    expect(document('command').components.schemas.CommandErrorV2.oneOf.length).toBeGreaterThan(0);
  });
  it.each([[400, 'VALIDATION'], [401, 'DENIED'], [403, 'DENIED'], [409, 'CONFLICT'], [503, 'UNKNOWN']] as const)(
    'keeps the domain error and attaches the outcome for HTTP %i', (statusCode, expected) => {
      const send = vi.fn(), next = vi.fn(), set = vi.fn().mockReturnThis();
      const response = { statusCode, json: send, set } as unknown as Response;
      checkoutErrorContract({} as Parameters<typeof checkoutErrorContract>[0], response, next);
      response.json({ success: false, error: { code: 'SYNTHETIC', message: 'fixture' } });
      expect(next).toHaveBeenCalledOnce();
      expect(set).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
      expect(send).toHaveBeenCalledOnce();
      const envelope = send.mock.calls[0][0];
      expect(envelope).toMatchObject({ success: false, error: { code: 'SYNTHETIC', message: 'fixture' } });
      expect(parseCommandErrorV2(envelope.error.command).code).toBe(expected);
    });
});
