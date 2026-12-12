import { readReservationPage, reservationDetail, reservationReplay } from '../../../packages/contracts/src/v2/reservations';
import { isAxiosError } from 'axios';
import {
    listReservationsV2, readReservationV2, compareReservationsV2,
    listCustomersV1, listProductsV1, getStockWorkspaceV2,
} from './contract-client.generated';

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
// A v2 receipt inside the v1 envelope keeps its own resultVersion.
export function supportedTransport(value: Record<string, unknown>, resultVersion = 1) {
    return value.payloadVersion === undefined
        && (value.version === undefined || value.version === 1)
        && (value.schemaVersion === undefined || value.schemaVersion === 1)
        && (value.resultVersion === undefined || value.resultVersion === resultVersion);
}
export function payload(reply: { status: number; data: unknown }) {
    ensure(reply.status === 200);
    const response = object(reply.data);
    ensure(response.success === true && response.error == null && supportedTransport(response));
    const data = object(response.data);
    ensure(data.error == null && data.payloadVersion === undefined && (data.success === undefined || data.success === true));
    return data;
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
        quantity, delivered, remaining, revision: amount(row.revision, 1), expiresAt: instant(row.expiresAt), due: bool(row.due),
        stockEligible: row.stockEligible === undefined ? null : bool(row.stockEligible) };
}
export type Line = ReturnType<typeof readLine>;
type Reader = typeof listReservationsV2;
async function get(reader: Reader, params: Record<string, unknown>, signal: AbortSignal) {
    const response = await reader({ params, signal, timeout: 15000 });
    return payload(response);
}
export async function readQueue(actorId: string, filter: Filter, signal: AbortSignal) {
    const data = readReservationPage(await get(listReservationsV2, filter, signal), filter);
    const { scope, policy, after } = data;
    if (scope.actorId !== actorId) throw new AccessChanged();
    // This page needs neither the retail price nor the POS permission hint.
    return { scope, after, items: data.items.map(readLine), observedAt: data.observedAt,
        canCreate: policy.canCreate, canUpdate: policy.canUpdate };
}
export type Queue = Awaited<ReturnType<typeof readQueue>>;

async function fetchReservationReplay(productId: string, signal: AbortSignal) {
    // The operator requested a single read. Keep a denial visible even if a
    // refresh token is still present, and leave a new read to the operator.
    const config = { signal, timeout: 15000, _retry: true };
    const response = await compareReservationsV2({ productId }, config);
    return payload(response);
}

// The authenticated endpoint covers this product across the store. A balance
// may include other reservations. Never compare a store total to one customer.
export async function readReservationReplay(scope: Scope, line: Line, signal: AbortSignal) {
    scopeId(scope);
    const productId = uuid(line.productId);
    const raw = await fetchReservationReplay(productId, signal);
    // Current responses do not echo scope. Reject a contradictory explicit
    // identity before the shared contract strips optional transport metadata.
    function checkIdentity(value: Record<string, unknown>) {
        ensure(supportedTransport(value) && value.error == null
            && (value.success === undefined || value.success === true)
            && value.result === undefined && value.data === undefined);
        if (value.scope !== undefined) {
            const identity = object(value.scope);
            checkScope(identity, scope, true);
            ensure(supportedTransport(identity) && identity.error == null
                && (identity.success === undefined || identity.success === true));
        }
        if ((value.tenantId !== undefined && value.tenantId !== scope.tenantId)
            || (value.storeId !== undefined && value.storeId !== scope.storeId)
            || (value.actorId !== undefined && value.actorId !== scope.actorId)) throw new AccessChanged();
        ensure(value.productId === undefined || value.productId === productId);
    }
    checkIdentity(raw);
    const data = reservationReplay.parse(raw);
    ensure(data.productId === productId);
    if (Array.isArray(raw.rows)) raw.rows.forEach(value => checkIdentity(object(value)));
    if (!data.rows.length) return { kind: 'empty' } as const;

    let stored = 0n, rebuilt = 0n, located = 0n, found = false;
    const issues = data.rows.flatMap((row, index) => {
        ensure(row.balanceId === row.balanceId.trim());
        const batch = row.batchId === line.batchId;
        const location = row.stockLocationId === line.stockLocationId;
        const held = BigInt(row.stored), replayed = BigInt(row.rebuilt);
        stored += held;
        rebuilt += replayed;
        if (batch && location) {
            found = true;
            located += replayed;
        }
        const unidentified = !row.batchId || !row.stockLocationId;
        const negative = held < 0n || replayed < 0n;
        if (row.difference === '0' && row.trailMatches && !unidentified && !negative) return [];
        return [{
            number: index + 1, stored: row.stored, rebuilt: row.rebuilt, difference: row.difference,
            trailMatches: row.trailMatches, negative,
            batch: !row.batchId ? '批次未明' : batch ? '本批次' : '其他批次',
            location: !row.stockLocationId ? '庫位未明' : location ? '本庫位' : '其他庫位',
        }];
    });
    // The selected balance must still exist even on a closed reservation.
    // A lower reconstructed amount cannot confirm the displayed revision.
    ensure(found);
    const outdated = located < BigInt(line.remaining);
    return {
        kind: 'observed' as const, count: data.rows.length, issues, outdated,
        matches: data.matches && !issues.length && !outdated,
        stored: String(stored), rebuilt: String(rebuilt), difference: String(stored - rebuilt),
    };
}
export type ReservationReplayResult = Awaited<ReturnType<typeof readReservationReplay>>;

export type Revision = {
    action: Action | 'FULFILL'; revision: number; units: number; remaining: number;
    delivered: number; occurredAt: string; expiresAt: string; orderId: string | null;
};
export async function readHistory(scope: Scope, line: Line, beforeRevision: number | undefined, signal: AbortSignal) {
    const raw = await get(options => readReservationV2({ reservationId: line.reservationId }, options), { beforeRevision }, signal);
    ensure(supportedTransport(raw));
    const data = reservationDetail.parse(raw);
    const header = data.line;
    checkScope(header, scope);
    ensure(header.id === line.reservationId && header.productId === line.productId && header.customerId === line.customerId
        && header.quantity === line.quantity && header.stockLocationId === line.stockLocationId && header.batchId === line.batchId);
    const events: Revision[] = data.history.map(({ action, revision, units, remaining, delivered, orderId, occurredAt, expiresAt }) =>
        ({ action, revision, units, remaining, delivered, orderId, occurredAt, expiresAt }));
    const first = events[0];
    ensure(first && first.revision === (beforeRevision ?? line.revision + 1) - 1);
    ensure(beforeRevision || (first.remaining === line.remaining && first.delivered === line.delivered && first.expiresAt === line.expiresAt));
    return { events, before: data.beforeRevision ?? undefined };
}

// Search and page within the original endpoints. A masked label never identifies
// the selected person on its own. Only the user-selected row supplies the UUID.
async function choices(reader: Reader, scope: Scope, page: number, signal: AbortSignal, search?: string) {
    const data = await get(reader, { page, limit: 20, search }, signal);
    const total = amount(data.total);
    const items = rows(data.data, 20);
    ensure(data.page === page && data.limit === 20 && items.length === Math.min(20, Math.max(0, total - (page - 1) * 20)));
    ensure(new Set(items.map(item => uuid(item.id))).size === items.length);
    if (items.some(item => item.tenantId !== scope.tenantId)) throw new AccessChanged();
    return { items, more: page * 20 < total };
}
export async function readProducts(scope: Scope, page: number, search: string, signal: AbortSignal) {
    const { items, more } = await choices(listProductsV1, scope, page, signal, search);
    return { more, items: items.map(row => product({ ...row, productId: row.id })) };
}
export async function readCustomers(scope: Scope, page: number, signal: AbortSignal) {
    const { items, more } = await choices(listCustomersV1, scope, page, signal);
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
    const data = await get(getStockWorkspaceV2, { productId }, signal);
    checkScope(object(data.scope), scope, true);
    const current = data.schemaVersion === 2;
    // v1 has no clock or cursor hint. Never reinterpret an unknown or
    // partially upgraded workspace response as the old representation.
    ensure(current || (data.schemaVersion === undefined && data.filter === undefined
        && data.observedAt === undefined && data.hasMore === undefined));
    if (current) {
        const requested = object(data.filter);
        ensure(requested.productId === productId && requested.orderId === null);
    }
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
    const observed = current ? Date.parse(instant(data.observedAt)) : 0;
    const today = taipeiMinute(Math.max(Date.now(), observed)).slice(0, 10);
    const limited = current ? bool(object(data.hasMore).balances) : balances.length === 200;
    ensure(!limited || balances.length === 200);
    for (const row of balances) {
        checkScope(row, scope);
        ensure(row.productId === productId);
        if (row.lotStatus !== 'RELEASED' || row.disposition !== 'RELEASED' || !row.stockLocationId || !row.batchId) continue;
        const locationCode = locations.get(uuid(row.stockLocationId));
        const expiry = batchDay(row.expiryDate);
        ensure(!current || row.expiryDay === expiry);
        const available = amount(row.quantity) - amount(row.reserved);
        const key = uuid(row.batchId) + ':' + row.stockLocationId;
        ensure(available >= 0 && !seen.has(key));
        seen.add(key);
        if (available && locationCode && expiry > today) items.push({ id: uuid(row.id), batchId: uuid(row.batchId),
            batchNumber: text(row.batchNumber), stockLocationId: uuid(row.stockLocationId), locationCode, expiry, available });
    }
    ensure(new Set(items.map(item => item.id)).size === items.length);
    return { items, limited };
}
