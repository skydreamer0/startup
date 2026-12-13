import { reservationCommand, reservationPosted, reservationReceipt, reservationRecovered } from '../../../packages/contracts/src/v2/reservations';
import { classifyCheckoutFailure, parseCommandErrorV2 } from '../../../packages/contracts/src/v2/command-error';
import { isAxiosError } from 'axios';
import { finishPost, readPendingPost, type PendingPost } from '../../../packages/contracts/src/v2/browser-command';
import api from './client';
import {
    amount, denied, ensure, instant, object, operations, payload, reservationsPath, scopeId, supportedTransport, uuid,
    type Action, type Line, type Lot, type Scope,
} from './reservations';

export type Draft =
    | { action: 'RESERVE'; customerId: string; productId: string; lot: Lot; quantity: number; expiresAt: string }
    | { action: 'RENEW'; line: Line; expiresAt: string }
    | { action: 'RELEASE'; line: Line; quantity: number }
    | { action: 'CANCEL' | 'EXPIRE'; line: Line }
    | { action: 'ACK'; line: Line; orderId: string };
const reason: Record<Action, string> = {
    RESERVE: '顧客預訂取貨', RENEW: '顧客確認延後取貨', RELEASE: '顧客調整預訂數量',
    CANCEL: '顧客取消未交部分', EXPIRE: '保留期限已過', ACK: '已人工確認當次交付收訖',
};
type Receipt = ReturnType<typeof reservationReceipt.parse>;
type Saved = PendingPost & { body: { owner: string; digest: string; receipt: Receipt } };
export type Result = { kind: 'done'; receipt: Receipt } | { kind: 'rejected'; message: string }
    | { kind: 'denied' | 'unknown' | 'conflict' | 'storage' };
const key = (scope: Scope) => 'admin.reservation.v2:' + scopeId(scope);

function receipt(value: unknown): Receipt {
    return reservationReceipt.parse(value);
}

// The server hashes sorted identity + schema-normalized JSON. This flat payload
// only contains integer quantities, lowercase UUIDs, instants and fixed reasons.
function canonical(value: unknown): string {
    if (value === null || typeof value !== 'object') return JSON.stringify(value);
    const row = object(value);
    return '{' + Object.keys(row).sort().map(k => JSON.stringify(k) + ':' + canonical(row[k])).join(',') + '}';
}
export async function reservationHash(scope: Scope, commandId: string, body: Record<string, unknown>) {
    const { tenantId, storeId, actorId } = scope;
    const identity = { tenantId, storeId, actorId, kind: 'STOCK_RESERVATION', commandId,
        expectedRevision: body.expectedRevision ?? 0, payloadVersion: 2, resultVersion: 2, payload: body };
    const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical(identity)));
    return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}

export function command(draft: Draft) {
    const action = draft.action, base = { action, reason: reason[action] };
    if (draft.action === 'RESERVE') {
        const reservationId = crypto.randomUUID(), quantity = amount(draft.quantity, 1), expiresAt = instant(draft.expiresAt);
        ensure(quantity <= draft.lot.available);
        return {
            body: { ...base, reservationId, quantity, expiresAt, customerId: uuid(draft.customerId),
                productId: uuid(draft.productId), batchId: uuid(draft.lot.batchId), stockLocationId: uuid(draft.lot.stockLocationId) },
            expected: receipt({ action, reservationId, revision: 1, units: quantity, remaining: quantity, delivered: 0, expiresAt, orderId: null }),
        };
    }
    const { reservationId, remaining, delivered, revision, due } = draft.line;
    ensure(action === 'ACK' || (remaining > 0 && due === (action === 'EXPIRE')));
    ensure(action !== 'RENEW' || draft.line.stockEligible === true);
    const units = draft.action === 'RELEASE' ? amount(draft.quantity, 1) : action === 'CANCEL' || action === 'EXPIRE' ? remaining : 0;
    const orderId = draft.action === 'ACK' ? uuid(draft.orderId) : null;
    const expiresAt = draft.action === 'RENEW' ? instant(draft.expiresAt) : draft.line.expiresAt;
    ensure(units <= remaining && (action !== 'RENEW' || expiresAt > draft.line.expiresAt));
    return {
        body: { ...base, reservationId, expectedRevision: revision,
            ...(orderId && { orderId }), ...(action === 'RELEASE' && { quantity: units }), ...(action === 'RENEW' && { expiresAt }) },
        expected: receipt({ action, reservationId, revision: revision + 1, remaining: remaining - units, delivered, units, orderId, expiresAt }),
    };
}

// One pending command per actor/store/tab. Keep only the receipt expectations
// and hash. No customer, reason or complete POST is persisted or replayed.
export function readIntent(scope: Scope) {
    try {
        const saved = readPendingPost(key(scope), [reservationsPath]);
        if (!saved) return null;
        const { body } = saved;
        ensure(body.owner === scopeId(scope) && typeof body.digest === 'string' && /^[0-9a-f]{64}$/.test(body.digest));
        uuid(body.commandId);
        receipt(body.receipt);
        ensure(Object.keys(body).length === 4 && Object.keys(object(body.receipt)).length === 8);
        return saved as Saved;
    } catch {
        return 'invalid' as const;
    }
}
function freeze(scope: Scope, saved: Saved) {
    ensure(readIntent(scope) === null);
    sessionStorage.setItem(key(scope), JSON.stringify(saved));
    ensure(canonical(readIntent(scope)) === canonical(saved));
}
function conflict(scope: Scope, saved: Saved): Result {
    if (canonical(readIntent(scope)) === canonical(saved))
        sessionStorage.setItem(key(scope), JSON.stringify({ ...saved, conflict: true }));
    return { kind: 'conflict' };
}
// Check the original wire fields before Zod projects the public receipt.
// Extra failure, identity or command fields cannot settle a pending intent.
function unambiguous(value: Record<string, unknown>, allowed: string[], resultVersion = 2) {
    const keys = new Set([...allowed, 'version', 'schemaVersion', 'resultVersion']);
    return supportedTransport(value, resultVersion) && Object.keys(value).every(name => keys.has(name));
}
// Modern validation errors expose only code and path. A legacy Zod issue
// may also include primitive diagnostics. Never treat an arbitrary array
// or a nested success/result as evidence that no command was committed.
const issueFields = new Set(['path', 'code', 'message', 'expected', 'origin', 'format', 'pattern',
    'minimum', 'maximum', 'inclusive', 'exact', 'keys', 'values']);
function validationIssues(value: unknown) {
    return Array.isArray(value) && value.length > 0 && value.length <= 256 && value.every(entry => {
        if (!entry || typeof entry !== 'object' || Array.isArray(entry)) return false;
        const row = entry as Record<string, unknown>;
        if (!Object.keys(row).every(key => issueFields.has(key)) || !Array.isArray(row.path) || row.path.length > 32
            || !row.path.every(key => typeof key === 'number' ? Number.isSafeInteger(key) && key >= 0
                : typeof key === 'string' && /^(?:[a-zA-Z][a-zA-Z0-9_]{0,63}|\?)(?![\s\S])/.test(key))) return false;
        return Object.entries(row).every(([key, field]) => {
            if (key === 'path') return true;
            if (key === 'code') return typeof field === 'string' && /^[a-z_]{1,64}(?![\s\S])/.test(field);
            if (key === 'minimum' || key === 'maximum') return typeof field === 'number' && Number.isFinite(field);
            if (key === 'inclusive' || key === 'exact') return typeof field === 'boolean';
            if (key === 'keys' || key === 'values') return Array.isArray(field) && field.length <= 256
                && field.every(item => typeof item === 'string' || typeof item === 'number' || typeof item === 'boolean');
            return typeof field === 'string';
        });
    });
}
function readReply(reply: { status: number; data: unknown }) {
    const data = payload(reply);
    ensure(unambiguous(object(reply.data), ['success', 'data'], 1));
    return data;
}
function settle(scope: Scope, saved: Saved, value: unknown): Result {
    const result = receipt(value);
    if (canonical(result) !== canonical(saved.body.receipt)) return conflict(scope, saved);
    finishPost(key(scope), saved);
    return { kind: 'done', receipt: result };
}
const rollbacks: Record<string, string> = {
    RESERVATION_CONFLICT: '版本、期限或數量已變更。請重新整理，再核對明細。',
    RESERVATION_INELIGIBLE: '批次或庫位已失效，請重查庫存。',
    RESERVATION_BALANCE_MISSING: '指定庫位沒有已放行的批次餘額。',
    RESERVATION_WRITER_NOT_ACTIVE: '本店尚未啟用保留過帳。',
    STOCK_PROJECTION_MISMATCH: '批次與庫位實物量不符，請先核對庫存。',
    RESERVATION_BALANCE_CHANGED: '庫位餘額已改變，請重查庫存。',
    INSUFFICIENT_UNRESERVED_STOCK: '可保留數量不足，請重查庫存。',
};

export async function submitReservation(scope: Scope, draft: Draft, signal: AbortSignal, active: () => boolean): Promise<Result> {
    let saved: Saved, request, wire: string;
    try {
        const commandId = crypto.randomUUID(), { body, expected } = command(draft);
        request = reservationCommand.parse({ commandId, ...body });
        wire = JSON.stringify(request);
        const { commandId: id, ...normalized } = request;
        const digest = await reservationHash(scope, id, normalized);
        if (signal.aborted || !active()) return { kind: 'denied' };
        saved = { path: reservationsPath, body: { commandId, owner: scopeId(scope), digest, receipt: expected } };
        freeze(scope, saved);
    } catch {
        return { kind: 'storage' };
    }
    try {
        // Never let the shared 401 refresh interceptor issue another POST.
        const config = { signal, timeout: 15000, _retry: true };
        const response = await api.post<unknown>(reservationsPath, request, config);
        if (signal.aborted || !active()) return { kind: 'denied' };
        const data = readReply(response);
        if (!unambiguous(data, ['commandId', ...Object.keys(saved.body.receipt)])) return { kind: 'unknown' };
        if (data.commandId !== saved.body.commandId) return conflict(scope, saved);
        return settle(scope, saved, reservationPosted.parse(data));
    } catch (error) {
        if (signal.aborted || !active()) return { kind: 'denied' };
        try {
            const response = isAxiosError(error) ? error.response : undefined;
            const code = response?.data?.success === false ? response.data.error?.code : undefined;
            if (response && typeof code === 'string') {
                // A 409/403 mixed with success, data or result is ambiguous. Do
                // not discard the only local reference to the original command.
                const uncertain: Result = { kind: denied(error) ? 'denied' : 'unknown' };
                // The rejection has no command ID of its own. Both Axios
                // configurations must identify this exact POST before it
                // may release or change the original pending intent.
                const matches = (config: typeof response.config | undefined) =>
                    config?.method === 'post' && config.url === reservationsPath && config.data === wire;
                if (!isAxiosError(error) || !matches(error.config) || !matches(response.config)) return uncertain;
                const failure = response.data.error;
                if (!unambiguous(response.data, ['success', 'error'], 1)
                    || !unambiguous(failure, ['code', 'message', 'details', 'command'], 1)
                    || (failure.message !== undefined && typeof failure.message !== 'string')
                    || (failure.details !== undefined && (code !== 'VALIDATION_FAILED'
                        || response.status !== 400 || !validationIssues(failure.details)))) return uncertain;
                const metadata = failure.command;
                if (metadata !== undefined) {
                    try {
                        const detail = parseCommandErrorV2(metadata);
                        if (detail.outcomeStatus !== 'REJECTED' || detail.code !== classifyCheckoutFailure(response.status)) {
                            return uncertain;
                        }
                    } catch { return uncertain; }
                }
            }
            if (response?.status === 409 && code === 'COMMAND_PAYLOAD_CONFLICT') return conflict(scope, saved);
            if (typeof code === 'string') {
                const message = response?.status === 409 && Object.keys(rollbacks).includes(code) ? rollbacks[code]
                    : response?.status === 404 && code === 'RESERVATION_NOT_FOUND' ? '此保留或顧客已無法使用。'
                    : response?.status === 400 && ['VALIDATION_FAILED', 'BAD_REQUEST'].includes(code) ? '送出欄位不符，請重新核對。' : null;
                if (message) {
                    finishPost(key(scope), saved);
                    return { kind: 'rejected', message };
                }
                // Only an explicit initial denial can settle this send. A denied
                // GET below must never remove an earlier ambiguous command.
                if (response?.status === 403 && code === 'FORBIDDEN') finishPost(key(scope), saved);
            }
        } catch { return { kind: 'storage' }; }
        return { kind: denied(error) ? 'denied' : 'unknown' };
    }
}

export async function recoverReservation(scope: Scope, saved: Saved, signal: AbortSignal, active: () => boolean): Promise<Result> {
    if (saved.conflict) return { kind: 'conflict' };
    if (signal.aborted || !active()) return { kind: 'denied' };
    try {
        ensure(canonical(readIntent(scope)) === canonical(saved));
        const { commandId, receipt, digest } = saved.body;
        const config = { params: { action: receipt.action }, signal, timeout: 15000, _retry: true };
        const response = await api.get<unknown>(operations + 'reservation-commands/' + commandId, config);
        if (signal.aborted || !active()) return { kind: 'denied' };
        const data = readReply(response);
        if (data.status !== 'SUCCEEDED') return { kind: 'unknown' };
        if (data.commandId !== commandId || data.resultVersion !== 2 || data.payloadHash !== digest) return conflict(scope, saved);
        if (!unambiguous(data, ['commandId', 'status', 'payloadHash', 'result'])
            || !unambiguous(object(data.result), Object.keys(receipt))) return { kind: 'unknown' };
        const original = reservationRecovered.parse(data);
        return original.status === 'SUCCEEDED' ? settle(scope, saved, original.result) : { kind: 'unknown' };
    } catch (error) {
        return { kind: denied(error) ? 'denied' : 'unknown' };
    }
}
