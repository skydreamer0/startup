import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { command, readIntent, recoverReservation, reservationHash, submitReservation, type Draft } from './reservationIntent';
import { deadline, readCustomers, readHistory, readLots, readQueue, taipeiMinute, type Line } from './reservations';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('./client', () => ({ default: { get, post } }));
const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const scope = { tenantId: id(1), storeId: id(2), actorId: id(3) };
const productId = id(7), customerId = id(6), reservationId = id(5);
const expiresAt = '2098-06-25T08:25:00.000Z';
const lot = { id: id(12), batchId: id(8), batchNumber: 'A-1', stockLocationId: id(9), locationCode: 'B', available: 7, expiry: '2099-01-01' };
const create: Draft = { action: 'RESERVE', lot, productId, customerId, expiresAt, quantity: 7 };
const line: Line = { ...lot, productId, customerId, reservationId, expiresAt, sku: 'SKU', name: 'Sample', unit: '顆',
    batchExpiry: lot.expiry, quantity: 7, remaining: 3, delivered: 4, revision: 3, due: false, stockEligible: true };
const ack: Draft = { action: 'ACK', line, orderId: id(10) };
const signal = new AbortController().signal;
const current = () => true;
const ok = (data: unknown) => ({ status: 200, data: { success: true, data } });
const reject = (status: number, code: string) => ({ isAxiosError: true, response: { status, data: { success: false, error: { code } } } });
// Include both Axios config copies so the body and error-shape cases
// below exercise envelope validation after the request has been matched.
function rejectedPost(error: { isAxiosError: boolean; response: object }) {
    return async (url: string, body: unknown) => {
        const config = { method: 'post', url, data: JSON.stringify(body) };
        throw Object.assign(new Error('fixture rejection'), error, { config, response: { ...error.response, config } });
    };
}
const key = 'admin.reservation.v2:' + [scope.tenantId, scope.storeId, scope.actorId].join(':');

beforeEach(() => {
    vi.stubGlobal('crypto', webcrypto);
    vi.resetAllMocks();
    sessionStorage.clear();
});
afterEach(() => { vi.restoreAllMocks(); vi.unstubAllGlobals(); sessionStorage.clear(); });

it('matches independently sorted UTF-8 SHA-256 vectors for version 2 identity and payload', async () => {
    expect(await reservationHash(scope, id(4), { ...command(create).body, reservationId }))
        .toBe('6cf4c506ce7a449cf8382c8c90036db6d96a410e24e10cb3d1be68501e048047');
    expect(await reservationHash(scope, id(4), command(ack).body))
        .toBe('7b0142ff1e7339a08f078769f08b46b798c63a782d9015291c531180b59d0eb0');
});
it('represents Taipei wall time without relying on the browser timezone and rejects invalid or non-advancing deadlines', () => {
    expect(deadline('2098-06-25T16:25')).toBe(expiresAt);
    expect(taipeiMinute(Date.parse(expiresAt))).toBe('2098-06-25T16:25');
    for (const bad of ['', '2098-02-30T12:30', '2098-01-01', '2098-06-25T16:25', '2020-01-01T16:25']) expect(deadline(bad, expiresAt)).toBeUndefined();
});
it('freezes the expected effects, allowing ACK for a delivered order after expiry or closure', () => {
    expect(command({ action: 'RELEASE', line, quantity: 2 }).expected).toMatchObject({ units: 2, remaining: 1, delivered: 4 });
    expect(command({ action: 'CANCEL', line }).expected).toMatchObject({ revision: 4, units: 3, remaining: 0 });
    expect(command({ action: 'EXPIRE', line: { ...line, due: true } }).expected).toMatchObject({ units: 3, remaining: 0 });
    expect(command({ ...ack, line: { ...line, remaining: 0 } }).expected).toMatchObject({ orderId: id(10), units: 0, delivered: 4 });
    expect(() => command({ action: 'RENEW', line, expiresAt })).toThrow();
    expect(() => command({ action: 'EXPIRE', line })).toThrow();
    expect(() => command({ ...create, quantity: 8 })).toThrow();
    for (const quantity of [-1, 0, 0.1, 4]) expect(() => command({ action: 'RELEASE', line, quantity })).toThrow();
});
async function lost() {
    post.mockRejectedValueOnce(new Error('offline'));
    expect((await submitReservation(scope, ack, signal, current)).kind).toBe('unknown');
    const saved = readIntent(scope);
    if (!saved || saved === 'invalid') throw new Error('lost pending intent');
    return saved;
}
it.each(['version', 'schemaVersion', 'resultVersion'])('retains an unresolved ACK on unknown outer %s', async field => {
    post.mockImplementationOnce(async (_url, body) => ({
        status: 200, data: { success: true, [field]: 99, data: { ...command(ack).expected, commandId: body.commandId } },
    }));
    expect((await submitReservation(scope, ack, signal, current)).kind).toBe('unknown');
    const saved = readIntent(scope);
    if (!saved || saved === 'invalid') throw new Error('lost pending intent');
    const receipt = { commandId: saved.body.commandId, status: 'SUCCEEDED', resultVersion: 2,
        payloadHash: saved.body.digest, result: saved.body.receipt };
    get.mockResolvedValueOnce({ status: 200, data: { success: true, [field]: 99, data: receipt } })
        .mockResolvedValueOnce({ status: 200, data: { success: true, [field]: 1, data: receipt } });
    expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('unknown');
    expect(readIntent(scope)).toEqual(saved);
    expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('done');
    expect(readIntent(scope)).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
});
it('rejects a new transport version even when the legacy queue would otherwise be readable', async () => {
    const data = { scope, items: [], after: null, policy: { canCreate: true, canUpdate: true, canFulfill: false } };
    get.mockResolvedValueOnce({ status: 200, data: { success: true, schemaVersion: 99, data } }).mockResolvedValueOnce(ok(data));
    await expect(readQueue(scope.actorId, { state: 'open' }, signal)).rejects.toThrow();
    expect((await readQueue(scope.actorId, { state: 'open' }, signal)).items).toEqual([]);
});
it.each([
    { schemaVersion: 99, error: { code: 'RESERVATION_CONFLICT' } },
    { data: { status: 'SUCCEEDED' }, error: { code: 'RESERVATION_CONFLICT' } },
    { result: {}, error: { code: 'RESERVATION_CONFLICT' } },
    { error: { code: 'RESERVATION_CONFLICT', success: true } },
    { error: { code: 'RESERVATION_CONFLICT', result: {} } },
    { error: { code: 'RESERVATION_CONFLICT', data: { status: 'SUCCEEDED' } } },
    { error: { code: 'RESERVATION_CONFLICT', details: { status: 'SUCCEEDED' } } },
    { error: { code: 'COMMAND_PAYLOAD_CONFLICT', error: {} } },
    { error: { code: 'RESERVATION_CONFLICT', command: { code: 'UNKNOWN', requestId: 'abc', outcomeStatus: 'UNKNOWN', retryability: 'QUERY_SAME_COMMAND' } } },
    { error: { code: 'RESERVATION_CONFLICT', command: { code: 'CONFLICT' } } },
])('retains a command when rejection metadata cannot establish rollback', async data => {
    post.mockImplementationOnce(rejectedPost({ isAxiosError: true, response: { status: 409, data: { ...data, success: false } } }));
    expect((await submitReservation(scope, ack, signal, current)).kind).toBe('unknown');
    expect(readIntent(scope)).toMatchObject({ body: { receipt: command(ack).expected } });
});
it('hides a denied session without dropping a contradictory command', async () => {
    const denied = reject(403, 'FORBIDDEN');
    Object.assign(denied.response.data, { result: { status: 'SUCCEEDED' } });
    post.mockImplementationOnce(rejectedPost(denied));
    expect((await submitReservation(scope, ack, signal, current)).kind).toBe('denied');
    expect(readIntent(scope)).toMatchObject({ body: { receipt: command(ack).expected } });
});
it.each([
    { details: [] }, { details: [null] }, { details: [{}] },
    { details: [{ path: ['reason'], result: {}, status: 'SUCCEEDED' }] },
    { details: [{ path: ['reason'], code: 'invalid_type', success: true }] },
    { details: [{ path: ['reason'], schemaVersion: 2 }] },
    { details: [{ path: [{ result: {} }] }] },
    { details: [{ path: ['reason'], message: { result: {} } }] },
    { details: [{ path: ['reason'], values: [{ result: {} }] }] },
])('retains the reference on a 400 with inconsistent validation issues (%j)', async invalid => {
    const rejection = reject(400, 'VALIDATION_FAILED');
    Object.assign(rejection.response.data.error, invalid);
    post.mockImplementationOnce(rejectedPost(rejection));
    expect((await submitReservation(scope, ack, signal, current)).kind).toBe('unknown');
    expect(readIntent(scope)).toMatchObject({ body: { receipt: command(ack).expected } });
});
it.each([
    { path: ['reason'] }, { code: 'invalid_type', path: ['reason'] },
    { code: 'invalid_type', path: ['reason'], expected: 'string', message: 'Older issue' },
])('accepts a coherent validation rejection with issues and no success data (%j)', async detail => {
    const invalid = reject(400, 'VALIDATION_FAILED');
    Object.assign(invalid.response.data.error, { message: 'Request validation failed', details: [detail] });
    post.mockImplementationOnce(rejectedPost(invalid));
    expect((await submitReservation(scope, ack, signal, current)).kind).toBe('rejected');
    expect(readIntent(scope)).toBeNull();
});
it('persists before posting, skips auth POST replay and keeps a lost command bound to the original owner', async () => {
    const saved = await lost();
    expect(post.mock.calls[0][2]._retry).toBe(true);
    expect(readIntent({ ...scope, actorId: id(40) })).toBeNull();
    expect(readIntent({ ...scope, storeId: id(41) })).toBeNull();
    expect(sessionStorage.getItem(key)).not.toContain(customerId);
    expect((await submitReservation(scope, create, signal, current)).kind).toBe('storage');
    for (const error of [reject(403, 'FORBIDDEN'), reject(401, 'UNAUTHORIZED'), new Error('offline')]) {
        get.mockRejectedValueOnce(error);
        await recoverReservation(scope, saved, signal, current);
        expect(readIntent(scope)).toEqual(saved);
    }
    get.mockResolvedValueOnce(ok({ commandId: saved.body.commandId, status: 'UNKNOWN' }));
    expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('unknown');
    expect(readIntent(scope)).toEqual(saved);
    get.mockResolvedValueOnce(ok({ commandId: saved.body.commandId, status: 'SUCCEEDED', resultVersion: 2,
        payloadHash: saved.body.digest, result: saved.body.receipt }));
    expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('done');
    expect(readIntent(scope)).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
});
it.each(['digest', 'result', 'commandId', 'version'])('latches a mismatched %s and never clears it on a later lookup', async mismatch => {
    const saved = await lost();
    const good = { commandId: saved.body.commandId, status: 'SUCCEEDED', resultVersion: 2,
        payloadHash: saved.body.digest, result: saved.body.receipt };
    const changed = { digest: { payloadHash: 'a'.repeat(64) }, result: { result: { ...good.result, delivered: 3 } },
        commandId: { commandId: id(42) }, version: { resultVersion: 1 } }[mismatch];
    get.mockResolvedValueOnce(ok({ ...good, ...changed })).mockResolvedValueOnce(ok(good));
    expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('conflict');
    expect(readIntent(scope)).toEqual({ ...saved, conflict: true });
    expect((await recoverReservation(scope, { ...saved, conflict: true }, signal, current)).kind).toBe('conflict');
    expect(get).toHaveBeenCalledTimes(1);
});
it.each(['RESERVE', 'RENEW'] as const)('releases only a confirmed initial %s stock rejection', async action => {
    const draft: Draft = action === 'RESERVE' ? create : { action, line, expiresAt: '2098-06-26T08:25:00.000Z' };
    const failure = reject(409, 'RESERVATION_INELIGIBLE');
    Object.assign(failure.response.data.error, { message: '批次或庫位已失效，請重新確認' });
    post.mockImplementationOnce(rejectedPost(failure));
    expect(await submitReservation(scope, draft, signal, current)).toEqual({
        kind: 'rejected', message: '批次或庫位已失效，請重查庫存。',
    });
    expect(post).toHaveBeenCalledTimes(1);
    expect(post.mock.calls[0][1].action).toBe(action);
    expect(get).not.toHaveBeenCalled();
    expect(readIntent(scope)).toBeNull();
    expect(sessionStorage.getItem(key)).toBeNull();
});
it.each(['generic', 'unknown', 'contradictory', 'lost'])('retains a %s stock response and never treats GET as a new rejection', async kind => {
    const failure = kind === 'generic' ? reject(409, 'CONFLICT')
        : kind === 'unknown' ? reject(503, 'COMMAND_UNKNOWN') : reject(409, 'RESERVATION_INELIGIBLE');
    if (kind === 'contradictory') Object.assign(failure.response.data, { data: { status: 'SUCCEEDED' } });
    if (kind === 'lost') post.mockRejectedValueOnce(new Error('offline'));
    else post.mockImplementationOnce(rejectedPost(failure));
    expect((await submitReservation(scope, create, signal, current)).kind).toBe('unknown');
    const saved = readIntent(scope);
    if (!saved || saved === 'invalid') throw new Error('missing original command');
    const frozen = sessionStorage.getItem(key);
    expect(saved.body.commandId).toBe(post.mock.calls[0][1].commandId);
    get.mockRejectedValueOnce(reject(409, 'RESERVATION_INELIGIBLE'))
        .mockResolvedValueOnce(ok({ commandId: saved.body.commandId, status: 'UNKNOWN' }));
    for (let attempt = 0; attempt < 2; attempt++) {
        expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('unknown');
        expect(readIntent(scope)).toEqual(saved);
        expect(sessionStorage.getItem(key)).toBe(frozen);
    }
    expect((await submitReservation(scope, create, signal, current)).kind).toBe('storage');
    expect(get).toHaveBeenCalledTimes(2);
    expect(post).toHaveBeenCalledTimes(1);
    expect(sessionStorage.getItem(key)).toBe(frozen);
});
it.each([409, 403])('retains an unbound initial rejection even with a known code (%i)', async status => {
    post.mockRejectedValueOnce(reject(status, status === 403 ? 'FORBIDDEN' : 'RESERVATION_INELIGIBLE'));
    expect((await submitReservation(scope, create, signal, current)).kind).toBe(status === 403 ? 'denied' : 'unknown');
    expect(readIntent(scope)).toMatchObject({ body: { commandId: post.mock.calls[0][1].commandId } });
    expect((await submitReservation(scope, create, signal, current)).kind).toBe('storage');
    expect(post).toHaveBeenCalledTimes(1);
});
it('only clears a definitive initial rejection and freezes malformed or ambiguous responses', async () => {
    post.mockImplementationOnce(rejectedPost(reject(409, 'RESERVATION_CONFLICT'))).mockResolvedValueOnce(ok({}));
    expect((await submitReservation(scope, create, signal, current)).kind).toBe('rejected');
    expect(readIntent(scope)).toBeNull();
    expect((await submitReservation(scope, create, signal, current)).kind).toBe('conflict');
    expect(readIntent(scope)).toMatchObject({ conflict: true });
});
it('never posts on unavailable storage, invalid records, prior authentication or abort during digest', async () => {
    expect((await submitReservation(scope, create, signal, () => false)).kind).toBe('denied');
    const cancel = new AbortController();
    const request = submitReservation(scope, create, cancel.signal, current);
    cancel.abort();
    expect((await request).kind).toBe('denied');
    sessionStorage.setItem(key, '{}');
    expect((await submitReservation(scope, create, signal, current)).kind).toBe('storage');
    sessionStorage.clear();
    vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('disabled'); });
    expect((await submitReservation(scope, create, signal, current)).kind).toBe('storage');
    expect(post).not.toHaveBeenCalled();
});
it('does not clear a later intent or publish a post after the original identity changed', async () => {
    post.mockImplementationOnce(async () => { sessionStorage.setItem(key, 'unknown'); return ok(command(ack).expected); });
    await submitReservation(scope, ack, signal, current);
    expect(sessionStorage.getItem(key)).toBe('unknown');
    sessionStorage.clear();
    let active = true;
    post.mockImplementationOnce(async (path, body) => { active = false; return ok({ ...command(ack).expected, commandId: body.commandId }); });
    expect((await submitReservation(scope, ack, signal, () => active)).kind).toBe('denied');
    expect(readIntent(scope)).toMatchObject({ body: { receipt: command(ack).expected } });
});
it('projects only masked customers, excludes WALK_IN and rejects tenant drift', async () => {
    const person = { tenantId: scope.tenantId, id: customerId, name: '合成顧客', phone: '0000002387' };
    const page = { page: 1, total: 2, limit: 20, data: [person, { ...person, id: id(51), phone: 'WALK_IN' }] };
    get.mockResolvedValue(ok(page));
    const data = await readCustomers(scope, 1, signal);
    expect(data.items).toEqual([{ id: customerId, label: '合○ · 電話末四碼 2387 · 編號 …00000006' }]);
    await expect(readCustomers({ ...scope, tenantId: id(33) }, 1, signal)).rejects.toThrow();
});
it('only exposes located, active, future, released balances with unreserved units', async () => {
    const valid = { ...scope, productId, ...lot, expiryDate: '2099-01-01T00:00:00.000Z',
        quantity: 10, reserved: 3, lotStatus: 'RELEASED', disposition: 'RELEASED' };
    const data = { scope, locations: [{ id: lot.stockLocationId, code: 'B' }], balances: [valid,
        { ...valid, stockLocationId: null }, { ...valid, stockLocationId: id(30) }, { ...valid, disposition: 'QUARANTINE' },
        { ...valid, lotStatus: 'BLOCKED' }, { ...valid, batchId: id(31), expiryDate: '2020-01-01T00:00:00.000Z' },
        { ...valid, batchId: id(32), reserved: 10 }] };
    get.mockResolvedValue(ok(data));
    expect((await readLots(scope, productId, signal)).items).toEqual([lot]);
    await expect(readLots({ ...scope, actorId: id(54) }, productId, signal)).rejects.toThrow();
    get.mockResolvedValue(ok({ ...data, balances: [valid, valid] }));
    await expect(readLots(scope, productId, signal)).rejects.toThrow();
});
it('checks cursor progress and rejects stale details, mismatched scope and out-of-filter rows', async () => {
    const item = { ...line, stockEligible: undefined, unitPrice: '10.1000', batchExpiryDate: '2099-01-01T00:00:00.000Z', stockUnitLabel: '顆' };
    const items = Array.from({ length: 25 }, (_, index) => ({ ...item, reservationId: id(index + 1) }));
    get.mockResolvedValue(ok({ scope, policy: { canCreate: false, canUpdate: true, canFulfill: false }, after: id(25), items }));
    expect((await readQueue(scope.actorId, { state: 'open' }, signal)).items.length).toBe(25);
    await expect(readQueue(scope.actorId, { state: 'due' }, signal)).rejects.toThrow();
    await expect(readQueue(scope.actorId, { state: 'all', after: id(1) }, signal)).rejects.toThrow();
    await expect(readQueue(id(56), { state: 'open' }, signal)).rejects.toThrow();
    const event = { ...scope, ...line, revision: 1, occurredAt: expiresAt, action: 'RESERVE', units: 7, delivered: 0, remaining: 7, orderId: null };
    get.mockResolvedValue(ok({ line: { ...scope, ...line, id: reservationId, disposition: 'RELEASED' },
        history: [event], hasEarlier: false, beforeRevision: null }));
    await expect(readHistory(scope, line, undefined, signal)).rejects.toThrow();
    expect((await readHistory(scope, line, 2, signal)).events[0].action).toBe('RESERVE');
    for (const extra of [{ success: false }, { error: {} }, { schemaVersion: 9 }, { result: {} }]) {
        get.mockResolvedValueOnce(ok({ scope, policy: { canCreate: false, canUpdate: true, canFulfill: false },
            after: null, items: [{ ...item, ...extra }] }));
        await expect(readQueue(scope.actorId, { state: 'open' }, signal)).rejects.toThrow();
        get.mockResolvedValueOnce(ok({ line: { ...scope, ...line, id: reservationId, disposition: 'RELEASED' },
            history: [{ ...event, ...extra }], hasEarlier: false, beforeRevision: null }));
        await expect(readHistory(scope, line, 2, signal)).rejects.toThrow();
    }
});
it.each([
    ['2098-12-31T15:59:59.999Z', '2098-12-31', false],
    ['2098-12-31T16:00:00.000Z', '2099-01-01', true],
] as const)('uses the Taipei lot day in both candidate and queue at %s', async (expiryDate, day, eligible) => {
    vi.spyOn(Date, 'now').mockReturnValue(Date.parse('2098-12-31T10:00:00.000Z'));
    const balance = { ...scope, productId, ...lot, expiryDate, quantity: 10, reserved: 3,
        lotStatus: 'RELEASED', disposition: 'RELEASED' };
    get.mockResolvedValueOnce(ok({ scope, locations: [{ id: lot.stockLocationId, code: 'B' }], balances: [balance] }))
        .mockResolvedValueOnce(ok({ scope, after: null, policy: { canCreate: true, canUpdate: true, canFulfill: false },
            items: [{ ...line, stockEligible: undefined, unitPrice: '10.1000', due: true, batchExpiryDate: expiryDate, stockUnitLabel: '顆' }] }));
    expect((await readLots(scope, productId, signal)).items).toEqual(eligible ? [{ ...lot, expiry: day }] : []);
    const page = await readQueue(scope.actorId, { state: 'open' }, signal);
    expect(page.items[0].batchExpiry).toBe(day);
});

it('keeps legacy and ineligible lines for release, never creating a renewal or inferring availability', async () => {
    const filter = { state: 'open' as const };
    const policy = { canCreate: true, canUpdate: true, canFulfill: false };
    const candidate = { ...line, unitPrice: '1.2000', stockUnitLabel: '顆', batchExpiryDate: '2099-01-01T00:00:00.000Z' };
    const legacy = { scope, items: [{ ...candidate, stockEligible: undefined }], policy, after: null };
    const page = { ...legacy, availabilityVersion: 2, observedAt: '2097-12-31T12:00:00.000Z',
        filter: { state: 'open', productId: null, after: null }, items: [{ ...candidate, stockEligible: false }] };
    for (const data of [legacy, page]) {
        get.mockResolvedValueOnce(ok(data));
        const result = await readQueue(scope.actorId, filter, signal);
        const hold = result.items[0];
        expect(hold.stockEligible).toBe(data.items[0].stockEligible ?? null);
        expect(hold).not.toHaveProperty('unitPrice');
        expect(() => command({ action: 'RENEW', line: hold, expiresAt: '2098-07-01T00:00:00.000Z' })).toThrow();
        expect(command({ action: 'RELEASE', line: hold, quantity: 1 }).expected.remaining).toBe(2);
        expect(command({ action: 'CANCEL', line: hold }).expected.remaining).toBe(0);
    }
    get.mockResolvedValueOnce(ok({ ...page, items: [candidate] }));
    const eligible = await readQueue(scope.actorId, filter, signal);
    expect(command({ action: 'RENEW', line: eligible.items[0], expiresAt: '2098-07-01T00:00:00.000Z' }).expected.revision).toBe(4);
    for (const change of [{ schemaVersion: 3 }, { availabilityVersion: 3 }, { filter: { ...page.filter, productId } }, { filter: { ...page.filter, after: id(1) } },
        { items: [{ ...candidate, remaining: 4 }] }, { observedAt: expiresAt }]) {
        get.mockResolvedValueOnce(ok({ ...page, ...change }));
        await expect(readQueue(scope.actorId, filter, signal)).rejects.toThrow();
    }
});
it('never falls back from a mismatched workspace clock, Taipei expiry day, page or filter', async () => {
    const balance = { ...scope, productId, ...lot, expiryDate: '2098-12-31T16:00:00.000Z', expiryDay: lot.expiry,
        quantity: 10, reserved: 3, lotStatus: 'RELEASED', disposition: 'RELEASED' };
    const data = { scope, schemaVersion: 2, filter: { productId, orderId: null }, hasMore: { balances: false },
        observedAt: '2098-12-31T15:59:59.999Z', locations: [{ id: lot.stockLocationId, code: 'B' }], balances: [balance] };
    get.mockResolvedValueOnce(ok(data)).mockResolvedValueOnce(ok({ ...data, observedAt: balance.expiryDate }))
        .mockResolvedValueOnce(ok({ ...data, locations: [] }));
    expect(await readLots(scope, productId, signal)).toEqual({ items: [lot], limited: false });
    expect((await readLots(scope, productId, signal)).items).toEqual([]);
    expect((await readLots(scope, productId, signal)).items).toEqual([]);
    for (const patch of [{ schemaVersion: undefined }, { schemaVersion: 3 }, { filter: { productId: id(9), orderId: null } },
        { hasMore: { balances: true } }, { balances: [{ ...balance, expiryDay: '2098-12-31' }] }]) {
        get.mockResolvedValueOnce(ok({ ...data, ...patch }));
        await expect(readLots(scope, productId, signal)).rejects.toThrow();
    }
});

it.each(['status', 'error', 'payloadVersion', 'nested error'])(
    'requires a verified 200 and one unambiguous result on %s', async kind => {
        const rejectedReply = (data: object) => ({
            status: kind === 'status' ? 202 : 200,
            data: { success: true, ...(kind === 'error' && { error: { code: 'STALE' } }),
                ...(kind === 'payloadVersion' && { payloadVersion: 3 }),
                data: { ...data, ...(kind === 'nested error' && { error: { code: 'STALE' } }) } },
        });
        post.mockImplementationOnce(async (_url, body) =>
            rejectedReply({ ...command(ack).expected, commandId: body.commandId }));
        expect((await submitReservation(scope, ack, signal, current)).kind).toBe('unknown');
        const saved = readIntent(scope);
        if (!saved || saved === 'invalid') throw new Error('lost pending intent');
        const receipt = { commandId: saved.body.commandId, status: 'SUCCEEDED', resultVersion: 2,
            payloadHash: saved.body.digest, result: saved.body.receipt };
        get.mockResolvedValueOnce(rejectedReply(receipt)).mockResolvedValueOnce(ok(receipt));
        expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('unknown');
        expect(readIntent(scope)).toEqual(saved);
        expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('done');
        expect(readIntent(scope)).toBeNull();
        expect(post).toHaveBeenCalledTimes(1);
    });

it.each([
    ['success', false], ['error', { code: 'STALE' }], ['commandId', id(42)],
    ['payloadHash', 'a'.repeat(64)], ['tenantId', id(51)], ['status', 'UNKNOWN'], ['resultVersion', 3],
] as const)('retains an ACK if the original receipt embeds contradictory %s', async (field, value) => {
    const saved = await lost();
    const good = { commandId: saved.body.commandId, status: 'SUCCEEDED', resultVersion: 2,
        payloadHash: saved.body.digest, result: saved.body.receipt };
    get.mockResolvedValueOnce(ok({ ...good, result: { ...good.result, [field]: value } }))
        .mockResolvedValueOnce(ok({ ...good, success: false }))
        .mockResolvedValueOnce({ ...ok(good), data: { ...ok(good).data, commandId: id(43) } })
        .mockResolvedValueOnce(ok(good));
    for (let count = 0; count < 3; count++) {
        expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('unknown');
        expect(readIntent(scope)).toEqual(saved);
    }
    expect((await recoverReservation(scope, saved, signal, current)).kind).toBe('done');
    expect(readIntent(scope)).toBeNull();
    expect(post).toHaveBeenCalledTimes(1);
});
