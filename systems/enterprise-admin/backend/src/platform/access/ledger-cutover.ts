import type { Prisma } from '@prisma/client';

export async function markLedgerWriter(tx: Pick<Prisma.TransactionClient, '$queryRaw'>) {
  await tx.$queryRaw`SELECT set_config('pharmacy.ledger_writer','2',true)`;
}
