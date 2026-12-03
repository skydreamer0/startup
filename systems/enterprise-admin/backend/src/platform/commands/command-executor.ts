import { Prisma } from '@prisma/client';
import { setTimeout as delay } from 'node:timers/promises';

// attempt must acquire a fresh transaction; a rejected attempt must finish rollback.
export async function runCommandTransaction<T>(
  attempt: () => Promise<T>,
  isConfirmedAbort: (error: unknown) => boolean,
): Promise<T> {
  for (let number = 1; ; number++) {
    try {
      return await attempt();
    } catch (error) {
      if (number >= 3 || !isConfirmedAbort(error)) throw error;
      await delay(10 * number);
    }
  }
}

export function isConfirmedTransactionAbort(error: unknown): boolean {
  if (error instanceof Prisma.PrismaClientUnknownRequestError && error.clientVersion === '6.19.3') {
    // This engine version does not map ORM PostgreSQL deadlocks to P2034.
    // Accept only its complete server diagnostic with SQLSTATE 40P01, never
    // a free-text "deadlock" mention or a generic unknown request failure.
    return /(?:^|\n)ConnectorError\(ConnectorError \{ user_facing_error: None, kind: QueryError\(PostgresError \{ code: "40P01", message: "(?:[^"\\]|\\.)*", severity: "ERROR", detail: [^\n]*, column: [^\n]*, hint: [^\n]* \}\), transient: false \}\)$/.test(error.message);
  }
  if (!(error instanceof Prisma.PrismaClientKnownRequestError)) return false;
  // Prisma's write-conflict/deadlock error, or PostgreSQL SQLSTATE from raw SQL.
  // Connection loss, timeouts and generic transaction errors have unknown outcomes.
  return error.code === 'P2034' || (error.code === 'P2010'
    && (error.meta?.code === '40001' || error.meta?.code === '40P01'));
}

