import { Prisma } from '@prisma/client';
import { AppError } from './errors';

// Prisma 6.19.3's PostgreSQL connector wraps a trigger error from
// createMany without a P-code. Only the complete terminal diagnostic
// proves a non-transient rejection. Do not infer it from a message fragment.
const rejection = 'PostgresError { code: "23514", message: "stock_posting_ineligible", severity: "ERROR", detail: None, column: None, hint: None }';
const connectorRejection = 'Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError('
  + rejection + '), transient: false })';

// Keep the exact rejection local to this Error instance. Regular checkout,
// receipt, return and movement callers still see their original CONFLICT.
// The stock ledger may have already translated the database error before
// the caller knows this is a reserved sale. Never infer rollback from text.
const confirmed = new WeakSet<AppError>();

export function reservationIneligible() {
  return new AppError(409, '批次或庫位已失效，請重新確認', 'RESERVATION_INELIGIBLE');
}

function conflict(certain: boolean) {
  const failure = new AppError(409, '批次、庫位或保留狀態已變更，請重新確認');
  if (certain) confirmed.add(failure);
  return failure;
}

function stockFailure(error: unknown): unknown {
  if (error instanceof Prisma.PrismaClientUnknownRequestError
      && error.message.endsWith(connectorRejection)) {
    return conflict(error.clientVersion === '6.19.3'
      && (error.message === connectorRejection || error.message.endsWith('\n' + connectorRejection)));
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2004') {
    const detail = error.meta?.database_error;
    if (typeof detail === 'string' && (detail === 'stock_posting_ineligible' ||
        /^PostgresError \{ code: "23514", message: "stock_posting_ineligible", severity: "ERROR",/.test(detail))) {
      return conflict(detail === 'stock_posting_ineligible' || detail === rejection);
    }
  }
  return error;
}

export function rethrowStockPostingError(error: unknown): never {
  throw stockFailure(error);
}

export function rethrowReservationPostingError(error: unknown): never {
  const failure = stockFailure(error);
  if (failure instanceof AppError && confirmed.has(failure)) {
    throw reservationIneligible();
  }
  throw failure;
}
