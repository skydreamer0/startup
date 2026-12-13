import { Prisma } from '@prisma/client';
import { describe, expect, it } from 'vitest';
import { AppError } from '../lib/errors';
import { rethrowReservationPostingError, rethrowStockPostingError } from '../lib/stock-posting-error';

const diagnostic = 'PostgresError { code: "23514", message: "stock_posting_ineligible", severity: "ERROR", detail: None, column: None, hint: None }';
const connector = 'Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError('
  + diagnostic + '), transient: false })';
const unknown = (message: string) => new Prisma.PrismaClientUnknownRequestError(message, { clientVersion: '6.19.3' });
const known = (code: string, detail: string) => new Prisma.PrismaClientKnownRequestError('synthetic', {
  code, clientVersion: '6.19.3', meta: { database_error: detail },
});
const captured = (error: unknown) => {
  try { rethrowStockPostingError(error); } catch (result) { return result; }
};

const reserved = (error: unknown) => {
  try { rethrowReservationPostingError(error); } catch (result) { return result; }
};

describe('stock entry and reservation write errors', () => {
  it.each([
    known('P2004', 'stock_posting_ineligible'), known('P2004', diagnostic),
    unknown('Invalid stockEntry.createMany invocation\n' + connector),
  ])('specializes only confirmed rejections for reservations, including a translated sale entry', error => {
    const general = captured(error);
    expect(general).toMatchObject({ statusCode: 409, errorCode: 'CONFLICT' });
    for (const rejected of [reserved(error), reserved(general)]) {
      expect(rejected).toBeInstanceOf(AppError);
      expect(rejected).toMatchObject({ statusCode: 409, errorCode: 'RESERVATION_INELIGIBLE' });
    }
    expect(captured(general)).toBe(general);
    expect(general).toMatchObject({ statusCode: 409, errorCode: 'CONFLICT' });
  });
  it('never specializes generic 409s or incomplete database diagnostics', () => {
    const other = new AppError(409, '批次、庫位或保留狀態已變更，請重新確認');
    expect(reserved(other)).toBe(other);
    for (const error of [known('P2004', diagnostic + ' unexpected'), unknown('prefix' + connector),
      new Prisma.PrismaClientUnknownRequestError(connector, { clientVersion: 'other' })]) {
      const general = captured(error);
      expect(general).toMatchObject({ statusCode: 409, errorCode: 'CONFLICT' });
      expect(reserved(error)).toMatchObject({ statusCode: 409, errorCode: 'CONFLICT' });
      expect(reserved(general)).toBe(general);
    }
  });
  it.each([diagnostic, 'stock_posting_ineligible'])('reports a definite guard violation as a conflict', detail => {
    const result = captured(known('P2004', detail));
    expect(result).toBeInstanceOf(AppError);
    expect(result).toMatchObject({ statusCode: 409, errorCode: 'CONFLICT' });
  });
  it('maps a confirmed non-transient createMany trigger rejection to 409', () => {
    const result = captured(unknown('Invalid stockEntry.createMany invocation\n' + connector));
    expect(result).toBeInstanceOf(AppError);
    expect(result).toMatchObject({ statusCode: 409, errorCode: 'CONFLICT' });
  });
  it.each([
    new Error(connector), unknown(connector + '\nconnection closed'),
    unknown(connector.replace('transient: false', 'transient: true')),
    unknown(connector.replace('23514', '40001')), unknown(connector.replace('23514', '40P01')),
    unknown(connector.replace('stock_posting_ineligible', 'unrelated_check')),
    known('P2004', 'balance below committed reservations'), known('P2004', diagnostic.replace('23514', '40P01')),
    known('P2034', diagnostic), known('P2010', diagnostic), new Error('stock_posting_ineligible'),
    new Prisma.PrismaClientUnknownRequestError(diagnostic, { clientVersion: '6.19.3' }),
    new Error('connection lost'),
  ])('preserves unrelated errors and unknown outcomes', error => {
    expect(captured(error)).toBe(error);
    expect(reserved(error)).toBe(error);
  });
});
