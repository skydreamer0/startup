import { isAxiosError } from 'axios';
import api from './client';

export const operations = '/inventory/operations/';
export const reservationsPath = operations + 'reservations';
export type Scope = { tenantId: string; storeId: string; actorId: string };
export type State = 'open' | 'due' | 'all';
export type Filter = { state: State; productId?: string; after?: string };
export type Product = { productId: string; name: string; sku: string; unit: string };
export type Customer = { id: string; label: string };
export type Lot = { id: string; batchId: string; batchNumber: string; stockLocationId: string; locationCode: string; expiry: string; available: number };
export const actions = {
    RESERVE: '建立保留', RENEW: '延長期限', RELEASE: '釋放數量', CANCEL: '取消餘量', EXPIRE: '逾期釋放', ACK: '確認收訖',
};
export type Action = keyof typeof actions;

export class AccessChanged extends Error {}
export function denied(error: unknown) {
    return error instanceof AccessChanged || (isAxiosError(error) && [401, 403].includes(error.response?.status ?? 0));
}

// Never cache a CRM record, recipient, movement, price, reason or operator profile
// from the wider endpoints. Only the fields needed by this task leave the adapter.
export function ensure(ok: unknown): asserts ok {
    if (!ok) throw new Error('預訂資料不完整，請重新核對。');
}
export function object(value: unknown) {
    ensure(value !== null && typeof value === 'object' && !Array.isArray(value));
    return value as Record<string, unknown>;
}
export function payload(value: unknown) {
    const response = object(value);
    ensure(response.success === true);
    return object(response.data);
}
function text(value: unknown) {
    ensure(typeof value === 'string' && value.trim());
    return value;
}
export function uuid(value: unknown) {
    ensure(typeof value === 'string' && /^[\da-f]{8}-(?:[\da-f]{4}-){3}[\da-f]{12}$/.test(value));
    return value;
}
export function amount(value: unknown, min = 0) {
    ensure(typeof value === 'number' && Number.isInteger(value) && value >= min && value <= 2147483647);
    return value;
}
export function instant(value: unknown) {
    ensure(typeof value === 'string' && /^\d{4}-\d\d-\d\dT\d\d:\d\d:\d\d\.\d{3}Z$/.test(value)
        && Number.isFinite(Date.parse(value)) && new Date(value).toISOString() === value);
    return value;
}
function rows(value: unknown, max: number) {
    ensure(Array.isArray(value) && value.length <= max);
    return value.map(object);
}
function bool(value: unknown) {
    ensure(typeof value === 'boolean');
    return value;
}
export function scopeId(scope: Scope) {
    return [uuid(scope.tenantId), uuid(scope.storeId), uuid(scope.actorId)].join(':');
}
function checkScope(row: Record<string, unknown>, scope: Scope, actor = false) {
    if (row.tenantId !== scope.tenantId || row.storeId !== scope.storeId || (actor && row.actorId !== scope.actorId))
        throw new AccessChanged();
}
function product(row: Record<string, unknown>): Product {
    return { productId: uuid(row.productId), sku: text(row.sku), name: text(row.name),
        unit: row.stockUnitLabel === null ? '單位未確認' : text(row.stockUnitLabel) };
}
function readLine(row: Record<string, unknown>) {
    const remaining = amount(row.remaining), delivered = amount(row.delivered), quantity = amount(row.quantity, 1);
    ensure(remaining + delivered <= quantity && (remaining > 0 || !row.due));
    return { ...product(row), reservationId: uuid(row.reservationId), customerId: uuid(row.customerId),
        batchId: uuid(row.batchId), batchNumber: text(row.batchNumber), batchExpiry: batchDay(row.batchExpiryDate),
        stockLocationId: uuid(row.stockLocationId), locationCode: text(row.locationCode),
        quantity, delivered, remaining, revision: amount(row.revision, 1), expiresAt: instant(row.expiresAt), due: bool(row.due) };
}
export type Line = ReturnType<typeof readLine>;
async function get(path: string, params: Record<string, unknown>, signal: AbortSignal) {
    const response = await api.get<unknown>(path, { params, signal, timeout: 15000 });
    return payload(response.data);
}
export async function readQueue(actorId: string, filter: Filter, signal: AbortSignal) {
    const data = await get(reservationsPath, filter, signal);
    const current = object(data.scope), policy = object(data.policy);
    if (current.actorId !== actorId) throw new AccessChanged();
    const scope = { tenantId: uuid(current.tenantId), storeId: uuid(current.storeId), actorId: uuid(actorId) };
    const items = rows(data.items, 25).map(readLine);
    const after = data.after === null ? null : uuid(data.after);
    ensure(!after || (items.length === 25 && after === items[24].reservationId));
    items.forEach((line, i) => {
        ensure(line.reservationId > (items[i - 1]?.reservationId ?? filter.after ?? ''));
        ensure(!filter.productId || line.productId === filter.productId);
        ensure(filter.state === 'all' || (line.remaining > 0 && (filter.state !== 'due' || line.due)));
    });
    return { scope, after, items, canCreate: bool(policy.canCreate), canUpdate: bool(policy.canUpdate) };
}
export type Queue = Awaited<ReturnType<typeof readQueue>>;

export type Revision = {
    action: Action | 'FULFILL'; revision: number; units: number; remaining: number;
    delivered: number; occurredAt: string; expiresAt: string; orderId: string | null;
};
export async function readHistory(scope: Scope, line: Line, beforeRevision: number | undefined, signal: AbortSignal) {
    const data = await get(reservationsPath + '/' + line.reservationId, { beforeRevision }, signal);
    const header = object(data.line);
    checkScope(header, scope);
    ensure(header.id === line.reservationId && header.productId === line.productId && header.customerId === line.customerId
        && header.quantity === line.quantity && header.stockLocationId === line.stockLocationId
        && header.disposition === 'RELEASED' && header.batchId === line.batchId);
    const events = rows(data.history, 100).map((row, index): Revision => {
        checkScope(row, scope);
        const action = text(row.action) as Revision['action'];
        const orderId = row.orderId === null ? null : uuid(row.orderId);
        const revision = amount(row.revision, 1), units = amount(row.units);
        const remaining = amount(row.remaining), delivered = amount(row.delivered);
        ensure(row.reservationId === line.reservationId && revision === (beforeRevision ?? line.revision + 1) - index - 1);
        ensure(action === 'FULFILL' || Object.keys(actions).includes(action));
        ensure((action === 'ACK' || action === 'FULFILL') === !!orderId && (action === 'ACK' || action === 'RENEW') === (units === 0));
        ensure((action === 'RESERVE') === (revision === 1) && remaining + delivered <= line.quantity && units <= line.quantity);
        return { action, revision, units, remaining, delivered, orderId, occurredAt: instant(row.occurredAt), expiresAt: instant(row.expiresAt) };
    });
    const first = events[0], last = events[events.length - 1];
    ensure(first && (beforeRevision || (first.remaining === line.remaining && first.delivered === line.delivered && first.expiresAt === line.expiresAt)));
    ensure(data.hasEarlier === (last.revision > 1) && data.beforeRevision === (data.hasEarlier ? last.revision : null));
    return { events, before: data.hasEarlier ? last.revision : undefined };
}

// Search and page within the original endpoints. A masked label never identifies
// the selected person on its own. Only the user-selected row supplies the UUID.
async function choices(path: string, scope: Scope, page: number, signal: AbortSignal, search?: string) {
    const data = await get(path, { page, limit: 20, search }, signal);
    const total = amount(data.total);
    const items = rows(data.data, 20);
    ensure(data.page === page && data.limit === 20 && items.length === Math.min(20, Math.max(0, total - (page - 1) * 20)));
    ensure(new Set(items.map(item => uuid(item.id))).size === items.length);
    if (items.some(item => item.tenantId !== scope.tenantId)) throw new AccessChanged();
    return { items, more: page * 20 < total };
}
export async function readProducts(scope: Scope, page: number, search: string, signal: AbortSignal) {
    const { items, more } = await choices('/inventory/products', scope, page, signal, search);
    return { more, items: items.map(row => product({ ...row, productId: row.id })) };
}
export async function readCustomers(scope: Scope, page: number, signal: AbortSignal) {
    const { items, more } = await choices('/crm/customers', scope, page, signal);
    return { more, items: items.filter(row => row.phone !== 'WALK_IN').map((row): Customer => {
        const name = typeof row.name === 'string' ? Array.from(row.name.trim())[0] : null;
        const phone = typeof row.phone === 'string' ? row.phone.replace(/\D/g, '') : '';
        const id = uuid(row.id);
        return { id, label: [name ? name + '○' : '姓名未登錄', phone.length > 4 ? '電話末四碼 ' + phone.slice(-4) : '', '編號 …' + id.slice(-8)].filter(Boolean).join(' · ') };
    }) };
}

export const taipeiMinute = (ms: number) => new Date(ms + 8 * 3600000).toISOString().slice(0, 16);
// A lot expiring at 16:00 UTC belongs to the next Taipei calendar day.
const batchDay = (value: unknown) => taipeiMinute(Date.parse(instant(value))).slice(0, 10);

export function deadline(local: string, previous?: string) {
    if (!/^\d{4}-\d\d-\d\dT\d\d:\d\d$/.test(local)) return;
    const ms = Date.parse(local + ':00+08:00');
    if (Number.isFinite(ms) && taipeiMinute(ms) === local && ms > Date.now() && (!previous || ms > Date.parse(previous)))
        return new Date(ms).toISOString();
}
export async function readLots(scope: Scope, productId: string, signal: AbortSignal) {
    const data = await get(operations + 'workspace', { productId }, signal);
    checkScope(object(data.scope), scope, true);
    const locations = new Map<string, string>();
    ensure(Array.isArray(data.locations));
    for (const raw of data.locations) {
        const row = object(raw);
        const id = uuid(row.id);
        ensure(!locations.has(id));
        locations.set(id, text(row.code));
    }
    const balances = rows(data.balances, 200);
    const items: Lot[] = [];
    const seen = new Set<string>();
    const today = taipeiMinute(Date.now()).slice(0, 10);
    for (const row of balances) {
        checkScope(row, scope);
        ensure(row.productId === productId);
        if (row.lotStatus !== 'RELEASED' || row.disposition !== 'RELEASED' || !row.stockLocationId || !row.batchId) continue;
        const locationCode = locations.get(uuid(row.stockLocationId));
        const expiry = batchDay(row.expiryDate);
        const available = amount(row.quantity) - amount(row.reserved);
        const key = uuid(row.batchId) + ':' + row.stockLocationId;
        ensure(available >= 0 && !seen.has(key));
        seen.add(key);
        if (available && locationCode && expiry > today) items.push({ id: uuid(row.id), batchId: uuid(row.batchId),
            batchNumber: text(row.batchNumber), stockLocationId: uuid(row.stockLocationId), locationCode, expiry, available });
    }
    ensure(new Set(items.map(item => item.id)).size === items.length);
    return { items, limited: balances.length === 200 };
}
