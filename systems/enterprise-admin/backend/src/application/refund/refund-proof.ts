import { isDeepStrictEqual } from 'node:util';
import { AppError } from '../../lib/errors';
import type { CommandResultAssertion, CommandScope, CommandTransaction } from '../../platform/commands/unit-of-work';
import { refundHistory, refundKind, refundSource } from './refund-history';
import { refundReceipt } from './refund.schema.generated';

function unknown(): never {
  throw new AppError(503, '退款原單與退款紀錄尚未核對，請保留原命令', 'COMMAND_UNKNOWN');
}

// Check original facts on the same transaction as claim or lookup. Recovery
// mode uses only SELECTs and never requires today's policy to match the sale.
export const assertRefundResult: CommandResultAssertion = async (tx, scope, result, orderId, origin) => {
  const receipt = refundReceipt.safeParse(result);
  if (!receipt.success || !origin || orderId !== null) return unknown();
  const order = await refundSource(tx, scope, receipt.data.orderId);
  if (!order) return unknown();
  const history = await refundHistory(tx, scope, order);
  const source = history?.commands.find(row => row.commandId === origin.commandId);
  if (!source || source.actorId !== scope.actorId || source.expectedRevision !== origin.expectedRevision
      || source.payloadHash !== origin.payloadHash || !isDeepStrictEqual(source.result, result)) return unknown();
};

// A corrupted hash on the original command must not cause a definite 409.
// Distinct actors retain the ordinary conflict response, without a lookup of
// another operator's receipt or an opportunity to learn its state.
export function checkRefundConflict(commandId: string) {
  return async (tx: CommandTransaction, scope: CommandScope) => {
    const row = await tx.checkoutCommand.findFirst({
      where: { ...scope, kind: refundKind, commandId },
      select: { orderId: true, payloadHash: true, expectedRevision: true, result: true },
    });
    if (row) await assertRefundResult(tx, scope, row.result, row.orderId,
      { commandId, expectedRevision: row.expectedRevision, payloadHash: row.payloadHash });
  };
}
