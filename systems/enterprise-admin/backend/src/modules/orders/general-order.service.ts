import { AppError } from '../../lib/errors';
import { requireRequestScope } from '../../platform/access/request-context';
import { executeScopedCommand, readScopedCommand } from '../../platform/commands/unit-of-work';
import { confirmGeneralOrder, recordGeneralOrder } from './general-order-proof';
import { postPendingOrder } from './order.service';
import {
    generalOrderCommand, generalOrderParams, generalOrderReceipt, generalOrderRead,
    generalOrderPosted, generalOrderKind, quotedOrderTotal, sameOrderScope,
} from './general-order.generated';

const capability = ['read:orders', 'create:orders'] as const;

function orderLink(result: unknown) {
    const receipt = generalOrderReceipt.safeParse(result);
    if (!receipt.success) throw new AppError(503, '原單回條未能核對', 'COMMAND_UNKNOWN');
    return receipt.data.id;
}

export async function postGeneralOrder(input: unknown) {
    const command = generalOrderCommand.parse(input);
    const scope = requireRequestScope();
    if (!sameOrderScope(command.scope, scope)) throw new AppError(403, '登入範圍已改變，請保留原命令');
    const { payload, commandId, payloadVersion, expectedRevision } = command;
    const posted = await executeScopedCommand({
        scope, kind: generalOrderKind, commandId, payloadVersion, expectedRevision,
        resultVersion: 2, capability, payload, orderLink, assertCommandResult: confirmGeneralOrder(commandId, payload),
    }, async (tx, beforeCommit, payloadHash) => {
        const { order, debits, checkWindow } = await postPendingOrder(tx, { command });
        beforeCommit(checkWindow);
        const result = generalOrderReceipt.parse({
            id: order.id, status: order.status, paymentStatus: order.paymentStatus,
            totalAmount: order.totalAmount.toString(), lineCount: order.items.length,
        });
        if (result.totalAmount !== quotedOrderTotal(payload)) {
            throw new AppError(409, '請再次核對商品與金額', 'ORDER_PRICE_CHANGED');
        }
        await recordGeneralOrder(tx, scope, commandId, order, debits, payloadHash);
        return result;
    });
    return generalOrderPosted.parse({ success: true, data: { ...posted, scope, payloadVersion, expectedRevision } });
}

export async function readGeneralOrder(params: unknown) {
    const { commandId } = generalOrderParams.parse(params);
    const scope = requireRequestScope();
    // A different actor, store, unsupported version or unmatched order link
    // never implies that the operator can create a replacement command.
    const saved = await readScopedCommand(scope, generalOrderKind, commandId, capability,
        undefined, { expectedRevision: 0, orderLink }, confirmGeneralOrder(commandId));
    return generalOrderRead.parse({ success: true, data: {
        ...saved, payloadVersion: 2, resultVersion: 2, expectedRevision: 0, scope,
    } });
}
