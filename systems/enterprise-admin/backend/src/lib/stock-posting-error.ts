import { Prisma } from '@prisma/client';
import { AppError } from './errors';

// Prisma 6.19.3's PostgreSQL connector wraps a trigger error from
// createMany without a P-code. Only the complete terminal diagnostic
// proves a non-transient rejection. Do not infer it from a message fragment.
const rejection = 'PostgresError { code: "23514", message: "stock_posting_ineligible", severity: "ERROR", detail: None, column: None, hint: None }';
const connectorRejection = 'Error occurred during query execution:\nConnectorError(ConnectorError { user_facing_error: None, kind: QueryError('
  + rejection + '), transient: false })';

// Only translate the database's own, definite rejection. Preserve connection
// loss, unknown outcomes, other check violations and the command retry policy.
export function rethrowStockPostingError(error: unknown): never {
  if (error instanceof Prisma.PrismaClientUnknownRequestError
      && error.message.endsWith(connectorRejection)) {
    throw new AppError(409, '批次、庫位或保留狀態已變更，請重新確認');
  }
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2004') {
    const detail = error.meta?.database_error;
    if (typeof detail === 'string' && (detail === 'stock_posting_ineligible' ||
        /^PostgresError \{ code: "23514", message: "stock_posting_ineligible", severity: "ERROR",/.test(detail))) {
      throw new AppError(409, '批次、庫位或保留狀態已變更，請重新確認');
    }
  }
  throw error;
}
