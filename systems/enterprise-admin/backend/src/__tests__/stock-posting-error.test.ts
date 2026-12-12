import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { AppError } from '../lib/errors';
import { rethrowStockPostingError } from '../lib/stock-posting-error';

const diagnostic = 'PostgresError { code: "23514", message: "stock_posting_ineligible", severity: "ERROR", detail: None, column: None, hint: None }';
const known = (code: string, detail: string) => new Prisma.PrismaClientKnownRequestError('synthetic', {
  code, clientVersion: '6.19.3', meta: { database_error: detail },
});
const captured = (error: unknown) => {
  try { rethrowStockPostingError(error); } catch (result) { return result; }
};

describe('stock entry and reservation write errors', () => {
  it.each([diagnostic, 'stock_posting_ineligible'])('reports a definite guard violation as a conflict', detail => {
    const result = captured(known('P2004', detail));
    expect(result).toBeInstanceOf(AppError);
    expect(result).toMatchObject({ statusCode: 409, errorCode: 'CONFLICT' });
  });
  it.each([
    known('P2004', 'balance below committed reservations'), known('P2004', diagnostic.replace('23514', '40P01')),
    known('P2034', diagnostic), known('P2010', diagnostic), new Error('stock_posting_ineligible'),
    new Prisma.PrismaClientUnknownRequestError(diagnostic, { clientVersion: '6.19.3' }),
    new Error('connection lost'),
  ])('preserves unrelated errors and unknown outcomes', error => {
    expect(captured(error)).toBe(error);
  });
});
