import {
    generalOrderCommand, generalOrderIntent, generalOrderKind, generalOrderPosted, generalOrderRead,
    quotedOrderTotal, sameOrderScope, type GeneralOrderCommand, type GeneralOrderResult,
} from '../../../packages/contracts/src/v2/general-order';
import { parseCommandErrorV2 } from '../../../packages/contracts/src/v2/command-error';
import { consistentCommandFailure } from '../../../packages/contracts/src/v2/command-failure';
import { stockFailure } from '../../../packages/contracts/src/v2/stock-operations';
import { orderPointers, samePointer, type OrderPointer } from '../lib/orderPointers';
import { currentAuthGeneration } from './authSession';
import { confirmed, once } from './confirmed';
import { readGeneralOrderV2, postGeneralOrderV2 } from './contract-client.generated';

export class OrderNotice extends Error {
    constructor(message: string, readonly rejected = false) { super(message); }
}
function current(generation: number, signal?: AbortSignal) {
    if (signal?.aborted || generation !== currentAuthGeneration()) throw new OrderNotice('登入已變更。請以原帳號重新查回。');
}

// Match the existing server's canonical JSON (including item order). Never
// serialize a database row or a token. The digest belongs to this one intent.
function ordered(value: unknown): unknown {
    if (Array.isArray(value)) return value.map(ordered);
    if (value && typeof value === 'object') {
        return Object.fromEntries(Object.entries(value).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0)
            .map(([key, item]) => [key, ordered(item)]));
    }
    return value;
}
export async function generalOrderHash(input: GeneralOrderCommand) {
    const { scope, commandId, expectedRevision, payload, payloadVersion } = generalOrderCommand.parse(input);
    const wire = JSON.stringify(ordered({
        ...scope, commandId, kind: generalOrderKind, expectedRevision, payloadVersion, resultVersion: 2, payload,
    }));
    return hashText(wire);
}
async function hashText(wire: string) {
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(wire));
    return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}

async function readReceipt(actorId: string, commandId: string, signal?: AbortSignal) {
    const response = confirmed(await readGeneralOrderV2({ commandId }, {
        signal, timeout: 15000, headers: { 'Cache-Control': 'no-store' },
    }));
    const { data } = generalOrderRead.parse(response.data);
    if (data.scope.actorId !== actorId || data.commandId !== commandId) {
        throw new OrderNotice('回條與本次查詢不符。請核對原帳號及訂單。');
    }
    return data;
}
function receiptHash(hash: string, total: string, lines: number) {
    return hashText(JSON.stringify([hash, total, lines]));
}
async function sameReceipt(receipt: GeneralOrderResult, pending: OrderPointer) {
    return pending.receiptHash === await receiptHash(receipt.payloadHash, receipt.result.totalAmount, receipt.result.lineCount)
        && receipt.commandId === pending.commandId && receipt.payloadHash === pending.payloadHash
        && sameOrderScope(receipt.scope, pending.scope);
}

function definitive(error: unknown, retry: boolean, sent: GeneralOrderCommand) {
    if (retry) return false;
    const response = (error as { response?: { status?: number; data?: unknown;
        config?: { method?: string; url?: string; data?: unknown } } } | null)?.response;
    const origin = response?.config;
    if (origin !== undefined && (!origin || origin.method !== 'post' || origin.url !== '/orders/v2/commands'
        || (origin.data !== undefined && origin.data !== JSON.stringify(sent)))) return false;
    const parsed = stockFailure.safeParse(response?.data);
    if (!parsed.success || response?.status === undefined) return false;
    const { command, code } = parsed.data.error;
    try {
        const state = parseCommandErrorV2(command);
        if (!consistentCommandFailure(response.status, response.data)) return false;
        // A rejection of another attempt is never proof that an earlier one
        // failed. A conflicting command key requires operator reconciliation.
        switch (response.status) {
            case 400: return state.code === 'VALIDATION' && ['VALIDATION_FAILED', 'BAD_REQUEST'].includes(code);
            case 401: return state.code === 'DENIED' && ['UNAUTHORIZED', 'TOKEN_INVALID'].includes(code);
            case 403: return state.code === 'DENIED' && code === 'FORBIDDEN';
            case 409: return state.code === 'CONFLICT' && ['ORDER_PRICE_CHANGED', 'SALE_BATCH_EXPIRED'].includes(code);
            case 422: return state.code === 'VALIDATION' && ['VALIDATION_FAILED', 'ORDER_AMOUNT_UNREPRESENTABLE'].includes(code);
            default: return false;
        }
    } catch { return false; }
}

export async function recoverOrder(actorId: string, pointer: OrderPointer, signal?: AbortSignal) {
    const generation = currentAuthGeneration();
    current(generation, signal);
    if (pointer.scope.actorId !== actorId) throw new OrderNotice('請使用原建立帳號。');
    const receipt = await readReceipt(actorId, pointer.commandId, signal);
    current(generation, signal);
    if (!sameOrderScope(receipt.scope, pointer.scope)) throw new OrderNotice('原命令屬於另一個門店。');
    if (receipt.status === 'UNKNOWN') {
        const saved = await orderPointers.read(actorId);
        current(generation, signal);
        if (!saved || !samePointer(saved, pointer)) throw new OrderNotice('原命令已變更，請重新核對。');
        return null;
    }
    if (!await sameReceipt(receipt, pointer)) throw new OrderNotice('找到了不同內容的回條，請保留命令供主管核對。');
    current(generation, signal);
    await orderPointers.finish(pointer);
    return receipt;
}

export async function submitOrder(actorId: string, fields: unknown, previous?: OrderPointer,
    onClaiming?: (intent: OrderPointer) => void, signal?: AbortSignal) {
    const generation = currentAuthGeneration();
    current(generation, signal);
    const parsed = generalOrderIntent.safeParse(fields);
    if (!parsed.success) throw new OrderNotice('請重新核對商品、單價與整數數量。');
    const payload = parsed.data;
    let expected: string;
    try { expected = quotedOrderTotal(payload); }
    catch { throw new OrderNotice('目前顧客累計只能記錄整元。請核對原單金額及累計上限。'); }
    if (previous && previous.scope.actorId !== actorId) throw new OrderNotice('請使用原建立帳號。');
    const commandId = previous?.commandId ?? crypto.randomUUID();

    // Read before *every* send. An old API must not strip a command ID from a
    // downgraded POST. Explicit retries only, with the same original digest.
    const original = await readReceipt(actorId, commandId, signal);
    current(generation, signal);
    const command = generalOrderCommand.parse({
        scope: original.scope, payloadVersion: 2, expectedRevision: 0, commandId, payload,
    });
    const payloadHash = await generalOrderHash(command);
    const pointer: OrderPointer = {
        commandId, version: 2, scope: original.scope, payloadHash,
        receiptHash: await receiptHash(payloadHash, expected, payload.items.length),
    };
    current(generation, signal);
    if (previous) {
        const stored = await orderPointers.read(actorId);
        current(generation, signal);
        if (!stored || !samePointer(stored, previous) || !samePointer(previous, pointer)) {
            throw new OrderNotice('內容、價格、工作區或原命令已變更，未重送。請先查回。');
        }
        if (original.status === 'SUCCEEDED') {
            if (!await sameReceipt(original, previous)) throw new OrderNotice('原回條不符，請保留命令供核對。');
            current(generation, signal);
            await orderPointers.finish(previous);
            return original;
        }
        await orderPointers.retry(stored);
    } else {
        if (original.status !== 'UNKNOWN') throw new OrderNotice('命令已使用，未建立新單。');
        // Another tab can claim, finish and remove the pointer while this
        // request is in flight. Never reuse this editor as a fresh intent.
        onClaiming?.(pointer);
        await orderPointers.reserve(pointer);
    }
    current(generation, signal);
    let result: GeneralOrderResult;
    try {
        const response = confirmed(await postGeneralOrderV2(command, once), 201);
        result = generalOrderPosted.parse(response.data).data;
    } catch (error) {
        current(generation, signal);
        if (definitive(error, Boolean(previous), command) && !await orderPointers.rejectFirst(pointer)) {
            throw new OrderNotice('此單未受理。請核對權限、庫存和售價後再建立。', true);
        }
        throw new OrderNotice('建立結果未確認。請先查回原命令。');
    }
    current(generation, signal);
    if (!await sameReceipt(result, pointer) || result.result.totalAmount !== expected
        || result.result.lineCount !== payload.items.length) {
        throw new OrderNotice('回條與原命令不符，請保留原單並查回。');
    }
    current(generation, signal);
    await orderPointers.finish(pointer);
    return result;
}
