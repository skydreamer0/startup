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
  // Insert metadata only. Never require it on a historical command lookup.
  packageProofVersion?: number;
}

// Both the legacy tenant-extended client and the scoped base transaction
// implement these three operations. Neither port can open a second transaction.
interface CommandStore {
  checkoutCommand: {
    createMany(args: { data: Identity; skipDuplicates: boolean }): PromiseLike<{ count: number }>;
    findFirst(args: { where: Prisma.CheckoutCommandWhereInput }): PromiseLike<{
      payloadHash: string; result: Prisma.JsonValue; status: string; resultVersion: number | null; orderId: string | null;
    } | null>;
    updateMany(args: { where: Prisma.CheckoutCommandWhereInput; data: Prisma.CheckoutCommandUncheckedUpdateManyInput }): PromiseLike<{ count: number }>;
  };
}

// The unique-key INSERT serializes competing owners before any business effect.
export async function claimAndPost(
  tx: CommandStore,
  identity: Identity,
  post: () => Promise<{ result: Prisma.InputJsonObject; orderId?: string }>,
  assertReceiptAccess?: () => Promise<void>,
  checkResult?: (result: unknown, orderId: string | null) => void | Promise<void>,
  checkConflict?: () => Promise<void>,
  requireNew = false,
) {
  const { tenantId, kind, commandId, payloadHash } = identity;
  // v1 was keyed by tenant and never recorded an actor. Its store was
  // backfilled to the primary store. v2/v3 additionally bind actor and revision.
  const key = { tenantId, kind, commandId, storeId: identity.storeId ?? tenantId,
    actorId: identity.actorId ?? null, payloadVersion: identity.payloadVersion ?? null,
    expectedRevision: identity.expectedRevision ?? null };
  const claim = await tx.checkoutCommand.createMany({ data: identity, skipDuplicates: true });
  // An INSERT can wait behind another transaction. Check the current
  // business role after that wait, before reading the saved result or posting.
  // On denial a new pending claim rolls back with this same transaction.
  await assertReceiptAccess?.();
  if (!claim.count) {
    if (requireNew) throw new AppError(409, '請查核原始交易', 'COMMAND_PAYLOAD_CONFLICT');
    const row = await tx.checkoutCommand.findFirst({ where: key });
    if (!row || row.payloadHash !== payloadHash) {
      // A domain can withhold a conflict verdict if its immutable facts
      // prove that a partial restore damaged this exact original command.
      await checkConflict?.();
      throw new AppError(409, 'Command ID belongs to another intent', 'COMMAND_PAYLOAD_CONFLICT');
    }
    if (row.status !== 'SUCCEEDED' || !row.result || row.resultVersion !== (identity.resultVersion ?? null)) {
      throw new AppError(503, 'Query the original command', 'COMMAND_UNKNOWN');
    }
    await checkResult?.(row.result, row.orderId);
    return row.result;
  }

  const { result, orderId } = await post();
  await checkResult?.(result, orderId ?? null);
  const completed = await tx.checkoutCommand.updateMany({
    where: { ...key, payloadHash, resultVersion: identity.resultVersion ?? null, status: 'PENDING' }, data: { status: 'SUCCEEDED', orderId, result, completedAt: new Date() },
  });
  if (completed.count !== 1) throw new AppError(500, 'Command completion failed');
  return result;
}
