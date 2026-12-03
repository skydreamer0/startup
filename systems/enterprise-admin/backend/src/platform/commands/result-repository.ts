import { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';

interface Identity {
  tenantId: string;
  kind: string;
  commandId: string;
  payloadHash: string;
  storeId?: string;
  actorId?: string;
  payloadVersion?: number;
  resultVersion?: number;
  expectedRevision?: number;
}

// The unique-key INSERT serializes competing owners before any business effect.
export async function claimAndPost(
  tx: Pick<Prisma.TransactionClient, 'checkoutCommand'>,
  identity: Identity,
  post: () => Promise<{ result: Prisma.InputJsonObject; orderId?: string }>,
) {
  const { tenantId, kind, commandId, payloadHash } = identity;
  const key = { tenantId, kind, commandId };
  const claim = await tx.checkoutCommand.createMany({ data: identity, skipDuplicates: true });
  if (!claim.count) {
    const row = await tx.checkoutCommand.findFirst({ where: { ...key, storeId: identity.storeId, actorId: identity.actorId } });
    if (!row || row.payloadHash !== payloadHash) throw new AppError(409, 'Command ID belongs to another intent', 'COMMAND_PAYLOAD_CONFLICT');
    if (row.status !== 'SUCCEEDED' || !row.result || row.resultVersion !== (identity.resultVersion ?? null)) {
      throw new AppError(503, 'Query the original command', 'COMMAND_UNKNOWN');
    }
    return row.result;
  }

  const { result, orderId } = await post();
  const completed = await tx.checkoutCommand.updateMany({
    where: { ...key, status: 'PENDING' }, data: { status: 'SUCCEEDED', orderId, result, completedAt: new Date() },
  });
  if (completed.count !== 1) throw new AppError(500, 'Command completion failed');
  return result;
}
