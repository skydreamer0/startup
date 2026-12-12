import { Prisma } from '@prisma/client';
import { AppError } from './errors';

// Only translate the database's own, definite rejection. Preserve connection
// loss, unknown outcomes, other check violations and the command retry policy.
export function rethrowStockPostingError(error: unknown): never {
  if (error instanceof Prisma.PrismaClientKnownRequestError && error.code === 'P2004') {
    const detail = error.meta?.database_error;
    if (typeof detail === 'string' && (detail === 'stock_posting_ineligible' ||
        /^PostgresError \{ code: "23514", message: "stock_posting_ineligible", severity: "ERROR",/.test(detail))) {
      throw new AppError(409, '批次、庫位或保留狀態已變更，請重新確認');
    }
  }
  throw error;
}
