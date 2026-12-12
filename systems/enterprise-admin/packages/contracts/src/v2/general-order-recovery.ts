import { z } from 'zod';
import { generalOrderParams, generalOrderScope, sameOrderScope } from './general-order';

const digest = z.string().regex(/^[0-9a-f]{64}(?![\s\S])/);
export const orderPointer = z.strictObject({
    version: z.literal(2), scope: generalOrderScope,
    commandId: generalOrderParams.shape.commandId,
    payloadHash: digest, receiptHash: digest,
    replayStarted: z.literal(true).optional(),
});
export type OrderPointer = z.infer<typeof orderPointer>;

export function samePointer(a: OrderPointer, b: OrderPointer) {
    return a.commandId === b.commandId && a.payloadHash === b.payloadHash && a.receiptHash === b.receiptHash
        && sameOrderScope(a.scope, b.scope);
}
