import { z } from 'zod';
import { AppError } from '../../../lib/errors';
import { InventoryPostingService } from '../../../lib/inventory-posting';
import { rethrowStockPostingError } from '../../../lib/stock-posting-error';
import { requireCapability } from '../../../platform/access/capabilities';
import { requireRequestScope } from '../../../platform/access/request-context';
import {
  executeScopedCommand, readScopedCommand, scopedCommandIdentity, type CommandResultAssertion,
} from '../../../platform/commands/unit-of-work';

// Internal command only. The stock workbench remains read-only. Never infer a
// lot or bin for historical stock, or use this operation to release a return.
const uuid = z.uuid().transform(value => value.toLowerCase());
const position = {
  productId: uuid, batchId: uuid, fromLocationId: uuid, toLocationId: uuid,
  quantity: z.int().positive().max(2_147_483_647),
};
const command = z.strictObject({ commandId: uuid, ...position, reason: z.string().trim().min(1).max(500) })
  .refine(row => row.fromLocationId !== row.toLocationId);
const receipt = z.strictObject({ movementId: uuid, ...position })
  .refine(row => row.fromLocationId !== row.toLocationId);
const required = ['read:products', 'update:products'] as const;
const version = { kind: 'STOCK_MOVE', expectedRevision: 0, payloadVersion: 2, resultVersion: 2 } as const;

function unknown(): never {
  throw new AppError(503, '移位紀錄不完整，請用原命令查核', 'COMMAND_UNKNOWN');
}

function movementFor(tenantId: string, storeId: string, commandId: string) {
  // Both identifiers belong to this command. A damaged row retaining only
  // one of them is still evidence of a prior movement in this store.
  return { tenantId, storeId, AND: [
    { OR: [{ sourceType: version.kind }, { type: 'LOCATION_TRANSFER' }] },
    { OR: [{ commandId }, { sourceId: commandId }] },
  ] };
}

// Reconstruct the submitted intention from immutable records. Subsequent sales,
// stock movements or reservations must never invalidate an earlier receipt.
const verifyMove: CommandResultAssertion = async (tx, scope, result, orderId, origin) => {
  const read = receipt.safeParse(result);
  if (!read.success || orderId !== null || !origin || origin.expectedRevision !== 0) return unknown();
  if (Object.entries(read.data).some(([key, value]) => (result as Record<string, unknown>)[key] !== value)) return unknown();
  const { movementId, ...posted } = read.data;
  const { productId, batchId, quantity, fromLocationId, toLocationId } = posted;
  const { commandId, payloadHash } = origin;
  const { tenantId, storeId, actorId } = scope;
  const movements = await tx.inventoryTransaction.findMany({
    where: movementFor(tenantId, storeId, commandId), take: 2,
  });
  const [m] = movements;
  if (movements.length !== 1 || m.id !== movementId || m.sourceType !== version.kind ||
      m.commandId !== commandId || m.sourceId !== commandId || m.actorId !== actorId ||
      m.sourceRevision !== payloadHash || m.stockLocationId !== fromLocationId || m.referenceId !== toLocationId ||
      m.type !== 'LOCATION_TRANSFER' || m.writerGeneration !== 2 || m.quantity !== quantity ||
      m.productId !== productId || m.batchId !== batchId || m.reversalOf !== null ||
      m.costPriceAtReceipt !== null || m.reason !== m.notes) return unknown();
  const request = command.safeParse({ ...posted, commandId, reason: m.reason });
  if (!request.success || request.data.reason !== m.reason) return unknown();
  const expected = scopedCommandIdentity({ ...version, scope, commandId, payload: { ...posted, reason: m.reason } });
  if (expected.payloadHash !== payloadHash) return unknown();
  const entries = await tx.stockEntry.findMany({ where: { tenantId, storeId, movementId }, take: 3 });
  if (entries.length !== 2 || !entries.every(e => e.productId === productId && e.batchId === batchId &&
      e.disposition === 'RELEASED') ||
      !entries.some(e => e.stockLocationId === fromLocationId && e.delta === -quantity) ||
      !entries.some(e => e.stockLocationId === toLocationId && e.delta === quantity)) return unknown();
};

export async function moveStock(input: unknown) {
  const parsed = command.safeParse(input);
  if (!parsed.success) throw new AppError(400, '請指定不同的庫位、批次、整數件數及移位原因');
  const scope = requireRequestScope();
  const { commandId, ...payload } = parsed.data;
  const { tenantId, storeId, actorId } = scope;
  const posted = await executeScopedCommand({
    ...version, commandId, payload, scope, capability: required, assertCommandResult: verifyMove,
    checkConflict: async tx => {
      // Do not present damage to the saved identity as an instruction to use a new key.
      const row = await tx.checkoutCommand.findFirst({ where: {
        tenantId, storeId, actorId, commandId, kind: version.kind,
      } });
      if (!row) return;
      if (row.status !== 'SUCCEEDED' || row.payloadVersion !== 2 || row.resultVersion !== 2) return unknown();
      await verifyMove(tx, scope, row.result, row.orderId, {
        commandId, payloadHash: row.payloadHash, expectedRevision: row.expectedRevision,
      });
    },
  }, async (tx, beforeCommit, hash) => {
    // An orphaned movement after restore is evidence of a prior posting.
    if (await tx.inventoryTransaction.findFirst({ where: movementFor(tenantId, storeId, commandId) })) return unknown();
    const afterLock = async () => {
      for (const permission of required) await requireCapability(tx, scope, permission);
    };
    const movementId = await InventoryPostingService.moveReleasedStock(tx, scope, parsed.data, hash, afterLock, beforeCommit);
    const { productId, batchId, fromLocationId, toLocationId, quantity } = payload;
    return { movementId, productId, batchId, fromLocationId, toLocationId, quantity };
  }).catch(rethrowStockPostingError);
  return { commandId, status: posted.status, resultVersion: posted.resultVersion, result: receipt.parse(posted.result) };
}

export async function readStockMove(key: string) {
  const id = uuid.safeParse(key);
  if (!id.success) throw new AppError(400, '移位命令編號無效');
  const saved = await readScopedCommand(requireRequestScope(), version.kind, id.data, required,
    undefined, undefined, verifyMove);
  if (saved.status === 'UNKNOWN') return saved;
  return { commandId: id.data, status: saved.status, resultVersion: saved.resultVersion, result: receipt.parse(saved.result) };
}
