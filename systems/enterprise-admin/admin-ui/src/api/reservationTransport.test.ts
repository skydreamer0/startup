import { webcrypto } from 'node:crypto';
import axios, { AxiosError, type InternalAxiosRequestConfig } from 'axios';
import { expect, it, vi } from 'vitest';
import api from './client';
import { readIntent, recoverReservation, submitReservation } from './reservationIntent';
import { denied, readReservationReplay, type Line } from './reservations';

const id = (n: number) => '00000000-0000-4000-8000-' + String(n).padStart(12, '0');
const scope = { tenantId: id(1), storeId: id(2), actorId: id(3) };
const line: Line = {
    reservationId: id(4), customerId: id(5), batchId: id(6), stockLocationId: id(7), productId: id(8),
    quantity: 7, remaining: 3, delivered: 4, revision: 3, expiresAt: '2098-06-25T08:25:00.000Z', due: false,
    batchNumber: 'A-1', batchExpiry: '2099-01-01', locationCode: 'B', stockEligible: true,
    sku: 'TEST', name: 'Sample', unit: '顆',
};

it.each(['exact', 'wrong key', 'wrong path', 'same key changed body', 'wrong method', 'wrong error config'])(
    'settles an initial reservation rejection only for its own Axios request (%s)', async kind => {
        const previous = api.defaults.adapter;
        const signal = new AbortController().signal;
        const draft = { action: 'RENEW', line, expiresAt: '2098-06-26T08:25:00.000Z' } as const;
        const seen: string[] = [];
        const sent: { wire: unknown; pending: ReturnType<typeof readIntent> }[] = [];
        try {
            vi.stubGlobal('crypto', webcrypto);
            api.defaults.adapter = (config: InternalAxiosRequestConfig) => {
                seen.push(config.method + ' ' + config.url);
                sent.push({ wire: config.data, pending: readIntent(scope) });
                const body = JSON.parse(config.data);
                // A mismatch on either copy of the configuration prevents settlement.
                const reply = kind === 'exact' ? config : { ...config };
                if (kind === 'wrong key') reply.data = JSON.stringify({ ...body, commandId: id(19) });
                if (kind === 'wrong path') reply.url = '/inventory/operations/returns';
                if (kind === 'same key changed body') reply.data = JSON.stringify({ ...body, expectedRevision: line.revision - 1 });
                if (kind === 'wrong method') reply.method = 'get';
                const source = kind === 'wrong error config' ? { ...config, data: '{}' } : config;
                throw new AxiosError('synthetic stock rejection', 'ERR_BAD_REQUEST', source, {}, {
                    status: 409, statusText: 'Conflict', headers: {}, config: reply,
                    data: { success: false, error: { code: 'RESERVATION_INELIGIBLE', message: '批次或庫位已失效，請重新確認' } },
                });
            };
            const result = await submitReservation(scope, draft, signal, () => true);
            expect(seen).toEqual(['post /inventory/operations/reservations']);
            const { wire, pending } = sent[0];
            if (typeof wire !== 'string' || !pending || pending === 'invalid') throw new Error('missing wire or pending intent');
            expect(JSON.parse(wire)).toMatchObject({ action: 'RENEW', commandId: pending.body.commandId,
                reservationId: line.reservationId, expectedRevision: line.revision, expiresAt: draft.expiresAt });
            if (kind === 'exact') {
                expect(result).toEqual({ kind: 'rejected', message: '批次或庫位已失效，請重查庫存。' });
                expect(readIntent(scope)).toBeNull();
                return;
            }
            expect(result.kind).toBe('unknown');
            expect(readIntent(scope)).toEqual(pending);
            expect((await submitReservation(scope, draft, signal, () => true)).kind).toBe('storage');
            expect(readIntent(scope)).toEqual(pending);
            expect(seen).toEqual(['post /inventory/operations/reservations']);
        } finally {
            api.defaults.adapter = previous;
            vi.unstubAllGlobals();
            sessionStorage.clear();
        }
    });

it('uses the real Admin interceptors once per manual operation even with a refresh token', async () => {
    const previous = api.defaults.adapter, refresh = axios.defaults.adapter;
    const seen: string[] = [];
    const signal = new AbortController().signal;
    const unauthorized = (config: InternalAxiosRequestConfig) => {
        seen.push(config.method + ' ' + config.url);
        throw new AxiosError('synthetic denial', 'ERR_BAD_REQUEST', config, {}, {
            status: 401, statusText: 'Unauthorized', headers: {}, config, data: { success: false, error: { code: 'UNAUTHORIZED' } },
        });
    };
    try {
        vi.stubGlobal('crypto', webcrypto);
        localStorage.setItem('accessToken', 'synthetic-old');
        localStorage.setItem('refreshToken', 'synthetic-unused');
        axios.defaults.adapter = unauthorized;
        api.defaults.adapter = unauthorized;
        const attempted = await submitReservation(scope, { action: 'ACK', line, orderId: id(9) }, signal, () => true);
        expect(attempted.kind).toBe('denied');
        const pending = readIntent(scope);
        if (!pending || pending === 'invalid') throw new Error('expected pending command');
        expect((await recoverReservation(scope, pending, signal, () => true)).kind).toBe('denied');
        expect(await readReservationReplay(scope, line, signal).then(() => false, denied)).toBe(true);
        expect(seen).toEqual([
            'post /inventory/operations/reservations',
            'get /inventory/operations/reservation-commands/' + pending.body.commandId,
            'get /inventory/operations/reservation-replay/' + line.productId,
        ]);
        expect(readIntent(scope)).toEqual(pending);
        expect(localStorage.getItem('accessToken')).toBe('synthetic-old');
    } finally {
        api.defaults.adapter = previous;
        axios.defaults.adapter = refresh;
        vi.unstubAllGlobals();
        localStorage.clear();
        sessionStorage.clear();
    }
});
