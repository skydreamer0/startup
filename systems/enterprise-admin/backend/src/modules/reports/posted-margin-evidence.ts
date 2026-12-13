import type { Prisma } from '@prisma/client';
import { matchesPostedAmounts } from '../../kernel/money/posted-sale';
import { AppError } from '../../lib/errors';
import type { RequestScope } from '../../platform/access/request-context';
import { packageProof } from '../../platform/commands/package-proof';
import { matchesPostedPackages } from '../catalog/public';

function unconfirmed(): never {
  throw new AppError(503, '無法核對原交易的逐行金額或包裝證據，請核對原單', 'POSTED_MARGIN_UNCONFIRMED');
}

// Only examine orders that supply financial facts to this report. The SQL
// already preserves unknown legacy amounts, missing lines and tender gaps.
// Work in batches in the SAME repeatable-read snapshot. No customer, payment
// account, raw receipt, current sale price or current cost is needed.
export async function verifyMarginSources(tx: Prisma.TransactionClient, scope: RequestScope, ids: string[]) {
  const { tenantId, storeId } = scope;
  for (let start = 0; start < ids.length; start += 128) {
    const batch = ids.slice(start, start + 128);
    const orders = await tx.order.findMany({
      where: { tenantId, storeId, id: { in: batch } },
      select: {
        id: true, totalAmount: true, discountAmount: true,
        items: { where: { tenantId, storeId }, select: {
          id: true, productId: true, quantity: true, unitPrice: true, finalUnitPrice: true,
          discountRate: true, discountRateExact: true, netAmount: true,
          packageRevisionId: true, packageCount: true, unitsPerPackage: true, stockUnitAtSale: true,
        } },
        payments: { where: { tenantId, storeId }, select: { amount: true } },
        // The pre-marker schema has no packageProofVersion. The generated
        // client of a migrated checkout includes it. Never load raw receipts.
        checkoutCommands: { where: { tenantId, storeId, kind: 'POS_CHECKOUT', payloadVersion: 2 },
          omit: { result: true, payloadHash: true } },
      },
    });
    if (orders.length !== batch.length) unconfirmed();
    const commandIds = orders.flatMap(order => order.checkoutCommands.map(row => row.commandId));
    const records = await tx.auditLog.findMany({
      where: { tenantId, storeId, action: 'POS_PACKAGE_POST', resourceType: 'Order',
        OR: [{ resourceId: { in: batch } }, { commandId: { in: commandIds } }] },
      select: { resourceId: true, userId: true, commandId: true, newValue: true },
    });
    const byOrder = new Map<string, typeof records[number]>();
    for (const record of records) {
      if (!record.commandId || !batch.includes(record.resourceId) || byOrder.has(record.resourceId)) unconfirmed();
      byOrder.set(record.resourceId, record);
    }
    for (const order of orders) {
      if (!matchesPostedAmounts(order) || order.checkoutCommands.length > 1) unconfirmed();
      const [command] = order.checkoutCommands;
      const record = byOrder.get(order.id);
      const packed = order.items.some(line => line.packageRevisionId !== null);
      if (!command) {
        if (packed || record) unconfirmed();
        continue;
      }
      if (!packed || command.status !== 'SUCCEEDED' || !command.actorId
        || command.resultVersion !== 1 || command.expectedRevision !== 0) unconfirmed();
      const version = 'packageProofVersion' in command ? command.packageProofVersion : null;
      if (version !== null && version !== 1) unconfirmed();
      if (!record) {
        if (version === 1) unconfirmed();
        continue;
      }
      if (record.userId !== command.actorId || record.commandId !== command.commandId
          || record.newValue !== packageProof(order.items, { tenantId, storeId, actorId: command.actorId },
            command.commandId, order.id)) unconfirmed();
    }
    const lines = orders.flatMap(order => order.items);
    if (!await matchesPostedPackages(tx, tenantId, lines, commandIds.length > 0)) unconfirmed();
  }
}
