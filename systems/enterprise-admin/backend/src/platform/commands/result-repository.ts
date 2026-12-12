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

// Both the legacy tenant-extended client and the scoped base transaction
// implement these three operations. Neither port can open a second transaction.
interface CommandStore {
  checkoutCommand: {
    createMany(args: { data: Identity; skipDuplicates: boolean }): PromiseLike<{ count: number }>;
    findFirst(args: { where: Prisma.CheckoutCommandWhereInput }): PromiseLike<{
      payloadHash: string; result: Prisma.JsonValue; status: string; resultVersion: number | null;
    } | null>;
    updateMany(args: { where: Prisma.CheckoutCommandWhereInput; data: Prisma.CheckoutCommandUncheckedUpdateManyInput }): PromiseLike<{ count: number }>;
  };
}

// The unique-key INSERT serializes competing owners before any business effect.
export async function claimAndPost(
  tx: CommandStore,
  identity: Identity,
  post: () => Promise<{ result: Prisma.InputJsonObject; orderId?: string }>,
  requireNew = false,
) {
  const { tenantId, kind, commandId, payloadHash } = identity;
  const key = { tenantId, kind, commandId };
  const claim = await tx.checkoutCommand.createMany({ data: identity, skipDuplicates: true });
  if (!claim.count) {
    if (requireNew) throw new AppError(409, '請查核原始交易', 'COMMAND_PAYLOAD_CONFLICT');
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
