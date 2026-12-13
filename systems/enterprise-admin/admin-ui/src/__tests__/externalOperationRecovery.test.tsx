import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import type { ReactNode } from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import AccountingSyncPage from '../pages/AccountingSyncPage';
import MarketingPage from '../pages/Marketing/MarketingPage';
import { CatalogTestSession } from './helpers/CatalogTestSession';

// Real v1 readers and generated clients. No provider, token or external traffic.
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ default: http }));
const rights = ['read:accounting', 'manage:accounting', 'manage:marketing'];
const button = (name: string) => screen.getByRole('button', { name });
const now = '2026-01-01T00:00:00.000Z';
const sent = { id: 'b1', tenantId: 'store', createdBy: 'synthetic-reader', title: 'First', content: 'Test draft',
    targetSegment: 'all', sentAt: now, createdAt: now, sentCount: 500, status: 'sent' };
const synced = { id: 'sync1', entityId: 'original', entityType: 'order', externalId: 'MOCK-90c89d8f-8118-4ca8-8bcc-b84ba45241c2',
    syncedAt: now, createdAt: now, status: 'synced', provider: 'mock', errorMessage: null };
const reply = (data: unknown, status = 200) => ({ status, data: { success: true, data } });
const list = (data: unknown[], limit: number) => ({ page: 1, limit, total: data.length, data });
let client: QueryClient;
let deniedPath: string;
let provider: { name: string; configured: boolean } | null;
let simulationHeaders: Record<string, string>;
let ledger: ReturnType<typeof reply>;
let history: ReturnType<typeof reply>;

function view(component: ReactNode, permissions = rights) {
    return <QueryClientProvider client={client}>
        <CatalogTestSession permissions={permissions}>{component}</CatalogTestSession>
    </QueryClientProvider>;
}
function input(label: string, value: string) {
    fireEvent.change(screen.getByLabelText(label), { target: { value } });
}
beforeEach(() => {
    vi.resetAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    deniedPath = '';
    provider = { name: 'mock', configured: true };
    simulationHeaders = { 'x-pharmacy-simulation': '1' };
    ledger = reply(list([synced], 50));
    history = reply(list([], 20));
    http.get.mockImplementation(async (path: string) => {
        if (path === deniedPath) throw { response: { status: 403 } };
        if (path === '/tenants/me/plan') return reply({ plan: 'pro', features: [] });
        if (path === '/accounting/provider') {
            if (!provider) throw { response: { status: 503, data: { error: { code: 'INTEGRATION_NOT_CONFIGURED' } } } };
            return { ...reply(provider), headers: simulationHeaders };
        }
        if (path === '/accounting/sync/status') return ledger;
        if (path === '/line/broadcasts') return history;
        throw new Error(`Unexpected test read: ${path}`);
    });
});
afterEach(() => { cleanup(); client.clear(); vi.restoreAllMocks(); });

describe('accounting sync permissions and reconciliation', () => {
    it('does not send or read without read access, and gives a read-only user no submit form', async () => {
        const ui = render(view(<AccountingSyncPage />, ['manage:accounting']));
        expect(screen.getByText(/請確認讀取權限/)).toBeVisible();
        expect(http.get).not.toHaveBeenCalled();
        ui.rerender(view(<AccountingSyncPage />, ['read:accounting']));
        await screen.findByText(synced.externalId);
        expect(screen.queryByLabelText('訂單 ID')).not.toBeInTheDocument();
        expect(http.post).not.toHaveBeenCalled();
    });

    it.each(['/accounting/provider', '/accounting/sync/status'])('clears both provider and logs after a denied %s refresh', async path => {
        render(view(<AccountingSyncPage />));
        await screen.findByText(synced.externalId);
        input('訂單 ID', 'unsent-edit');
        deniedPath = path;
        await act(async () => { await client.invalidateQueries({ queryKey: ['accounting'] }); });
        await screen.findByText(/拋轉存取被拒絕/);
        expect(screen.queryByText('mock')).not.toBeInTheDocument();
        expect(screen.queryByText(synced.externalId)).not.toBeInTheDocument();
        expect(screen.queryByDisplayValue('unsent-edit')).not.toBeInTheDocument();
        expect(screen.queryByText(/目前沒有拋轉紀錄/)).not.toBeInTheDocument();
        deniedPath = '';
        ledger = reply(list([], 50));
        fireEvent.click(button('重新查詢提供者與紀錄'));
        await screen.findByText(/目前沒有拋轉紀錄/);
        expect(screen.getByLabelText('訂單 ID')).toHaveValue('');
        expect(http.post).not.toHaveBeenCalled();
    });

    it.each([
        reply(list([], 50), 204), reply({ ...list([], 50), page: 2 }),
        reply(list([{ ...synced, syncedAt: null }], 50)), reply(list([{ ...synced, externalId: null }], 50)),
    ])('never reports an invalid list as empty (%#)', async response => {
        ledger = response;
        render(view(<AccountingSyncPage />));
        await screen.findByText(/無法核對提供者和拋轉紀錄/);
        expect(screen.queryByText(/目前沒有拋轉紀錄/)).not.toBeInTheDocument();
        input('訂單 ID', 'not-sent');
        expect(button('執行本機模擬')).toBeDisabled();
        fireEvent.submit(button('執行本機模擬').closest('form')!);
        expect(http.post).not.toHaveBeenCalled();
    });

    it.each(['quickbooks', 'xero', 'mock', 'missing'])('allows only historical reads with %s disabled settings', async name => {
        provider = name === 'missing' ? null : { name, configured: false };
        ledger = reply(list([{ ...synced, provider: 'xero', externalId: 'legacy-xero' }], 50));
        render(view(<AccountingSyncPage />));
        await screen.findByText('legacy-xero');
        expect(screen.getByText(/外部結果待核對/)).toBeVisible();
        if (name === 'missing') expect(screen.getByText(/無法確認提供者設定/)).toBeVisible();
        expect(screen.getByLabelText('訂單 ID')).toBeDisabled();
        expect(button('執行本機模擬')).toBeDisabled();
        fireEvent.submit(button('執行本機模擬').closest('form')!);
        expect(http.post).not.toHaveBeenCalled();
    });

    it.each(['absent', '2', '1, 1', '1 '])('keeps a legacy mock response read-only when negotiation is %s', async version => {
        simulationHeaders = version === 'absent' ? {} : { 'x-pharmacy-simulation': version };
        render(view(<AccountingSyncPage />));
        await screen.findByText(synced.externalId);
        expect(screen.getByText(/尚未確認服務支援本機模擬/)).toBeVisible();
        expect(screen.getByText('僅供查閱')).toBeVisible();
        expect(screen.getByLabelText('訂單 ID')).toBeDisabled();
        const submit = button('執行本機模擬');
        expect(submit).toBeDisabled();
        fireEvent.submit(submit.closest('form')!);
        expect(http.post).not.toHaveBeenCalled();
    });

    it.each([404, 405])('preserves the source after a new read but old writer (%i), with no downgrade', async status => {
        http.post.mockRejectedValueOnce({ response: { status, data: { error: { code: 'NOT_FOUND' } } } });
        render(view(<AccountingSyncPage />));
        await screen.findByText(synced.externalId);
        input('訂單 ID', 'original');
        const form = button('執行本機模擬').closest('form')!;
        fireEvent.submit(form);
        await screen.findByText(/找不到本機模擬服務或原訂單/);
        expect(screen.getByLabelText('訂單 ID')).toHaveValue('original');
        expect(button('執行本機模擬')).toBeDisabled();
        fireEvent.submit(form);
        simulationHeaders = {};
        fireEvent.click(button('重新查詢提供者與紀錄'));
        await waitFor(() => expect(http.get.mock.calls.filter(([path]) => path === '/accounting/provider')).toHaveLength(2));
        await waitFor(() => expect(screen.queryByText(/找不到本機模擬服務或原訂單/)).not.toBeInTheDocument());
        await screen.findByText(synced.externalId);
        expect(button('執行本機模擬')).toBeDisabled();
        expect(screen.getByLabelText('訂單 ID')).toHaveValue('original');
        simulationHeaders = { 'x-pharmacy-simulation': '1' };
        fireEvent.click(button('重新查詢提供者與紀錄'));
        await waitFor(() => expect(button('執行本機模擬')).toBeEnabled());
        expect(screen.getByLabelText('訂單 ID')).toHaveValue('original');
        expect(http.post.mock.calls).toEqual([['/accounting/simulations',
            { entityType: 'order', entityId: 'original' }, { _retry: true, timeout: 15000 }]]);
    });

    it('never acknowledges an unknown operation through a stale simulation capability', async () => {
        http.post.mockRejectedValueOnce(new Error('unconfirmed'));
        render(view(<AccountingSyncPage />));
        await screen.findByText(synced.externalId);
        input('訂單 ID', 'original');
        fireEvent.click(button('執行本機模擬'));
        await screen.findByText(/本機模擬結果未確認/);
        simulationHeaders = {};
        fireEvent.click(button('重新讀取拋轉紀錄清單'));
        await screen.findByText(/尚未確認服務支援本機模擬/);
        expect(button('已核對帳務，清除原單另選訂單')).toBeDisabled();
        expect(screen.getByLabelText('訂單 ID')).toHaveValue('original');
        expect(button('執行本機模擬')).toBeDisabled();
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('retains a historical mock identifier as unverified, without claiming a real export', async () => {
        ledger = reply(list([{ ...synced, externalId: 'legacy-mock-id' }], 50));
        render(view(<AccountingSyncPage />));
        await screen.findByText('legacy-mock-id');
        expect(screen.getByText(/僅本機模擬，舊回條待核對/)).toBeVisible();
        expect(http.post).not.toHaveBeenCalled();
    });

    it('does not reuse cached mock permission after the provider is unavailable', async () => {
        render(view(<AccountingSyncPage />));
        await screen.findByText(synced.externalId);
        input('訂單 ID', 'original');
        expect(button('執行本機模擬')).toBeEnabled();
        provider = null;
        await act(async () => { await client.invalidateQueries({ queryKey: ['accounting', 'provider'] }); });
        await screen.findByText(/無法確認提供者設定/);
        expect(screen.getByText(synced.externalId)).toBeVisible();
        expect(screen.getByText(/僅本機模擬，未送往外部/)).toBeVisible();
        expect(button('執行本機模擬')).toBeDisabled();
        fireEvent.submit(button('執行本機模擬').closest('form')!);
        expect(http.post).not.toHaveBeenCalled();
    });

    it.each(['unknown', 'foreign', 'bad-mock'])('keeps the order after %s even with a previous log', async result => {
        if (result === 'unknown') {
            http.post.mockRejectedValueOnce({ response: { status: 503, data: { error: { code: 'ACCOUNTING_OUTCOME_UNKNOWN' } } } });
        } else {
            const log = { ...synced, provider: result === 'foreign' ? 'xero' : 'mock', externalId: 'not-a-mock-receipt' };
            http.post.mockResolvedValueOnce(reply({ log, alreadySynced: true }));
        }
        render(view(<AccountingSyncPage />));
        await screen.findByText(synced.externalId);
        input('訂單 ID', 'original');
        fireEvent.click(button('執行本機模擬'));
        await screen.findByText(/本機模擬結果未確認/);
        expect(screen.getByLabelText('訂單 ID')).toHaveValue('original');
        expect(button('執行本機模擬')).toBeDisabled();
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('blocks a lost sync through a failed reread and a current list until the operator confirms', async () => {
        let reject!: (err: Error) => void;
        http.post.mockReturnValueOnce(new Promise((_done, fail) => { reject = fail; }));
        render(view(<AccountingSyncPage />));
        await screen.findByText(synced.externalId);
        input('訂單 ID', 'other');
        const form = button('執行本機模擬').closest('form')!;
        fireEvent.submit(form);
        fireEvent.submit(form);
        expect(screen.getByLabelText('訂單 ID')).toBeDisabled();
        await act(async () => reject(new Error('lost')));
        await screen.findByText(/未取得可確認的本機模擬回條/);
        fireEvent.submit(form);
        expect(button('執行本機模擬')).toBeDisabled();
        expect(http.post).toHaveBeenCalledWith('/accounting/simulations',
            { entityType: 'order', entityId: 'other' }, { _retry: true, timeout: 15000 });
        const acknowledge = () => button('已核對帳務，清除原單另選訂單');
        ledger = reply(list([], 50), 202);
        fireEvent.click(button('重新讀取拋轉紀錄清單'));
        await screen.findByText(/重新讀取失敗/);
        expect(acknowledge()).toBeDisabled();
        ledger = reply(list([{ ...synced, entityId: 'other' }], 50));
        fireEvent.click(button('重新讀取拋轉紀錄清單'));
        await waitFor(() => expect(acknowledge()).toBeEnabled());
        expect(screen.getByText('本次訂單')).toBeVisible();
        expect(button('執行本機模擬')).toBeDisabled();
        fireEvent.click(acknowledge());
        expect(screen.getByLabelText('訂單 ID')).toHaveValue('');
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it.each([true, false])('confirms local simulations for the original order (previous=%s)', async alreadySynced => {
        http.post.mockResolvedValueOnce(reply({ log: synced, alreadySynced }));
        render(view(<AccountingSyncPage />));
        await screen.findByText(synced.externalId);
        input('訂單 ID', 'original');
        fireEvent.click(button('執行本機模擬'));
        await screen.findByText(alreadySynced ? /已有本機模擬紀錄/ : /已建立本機模擬紀錄/);
        expect(screen.getByLabelText('訂單 ID')).toHaveValue('');
        expect(http.post).toHaveBeenCalledTimes(1);
    });
});

describe('LINE acceptance is not a delivery guarantee', () => {
    async function compose() {
        render(view(<MarketingPage />));
        await screen.findByText('尚無推播紀錄');
        input('標題', sent.title);
        input('訊息內容', sent.content);
        fireEvent.click(button('送出推播'));
    }

    it.each([
        { status: 'failed', sentCount: 0, sentAt: null },
        { status: 'failed', sentCount: 1, sentAt: null },
        { status: 'partial', sentCount: 1 },
        { status: 'partial', sentCount: 500 },
        { status: 'sent', sentCount: 0 },
        { status: 'sent', sentAt: null },
        { status: 'sent', createdBy: 'other' },
    ])('freezes the original text and forbids whole-audience replay for %j', async patch => {
        http.post.mockResolvedValueOnce(reply({ ...sent, ...patch }, 201));
        await compose();
        await screen.findByText(/推播結果未確認/);
        expect(screen.getByLabelText('標題')).toHaveValue(sent.title);
        expect(screen.getByLabelText('訊息內容')).toHaveValue(sent.content);
        expect(screen.getByLabelText('目標客群')).toBeDisabled();
        expect(button('送出推播')).toBeDisabled();
        fireEvent.submit(button('送出推播').closest('form')!);
        expect(http.post).toHaveBeenCalledTimes(1);
        expect(http.post).toHaveBeenCalledWith('/line/broadcast', {
            title: sent.title, segment: 'all', content: sent.content,
        }, { _retry: true, timeout: 15000 });
    });

    it('keeps a lost draft until explicit verification and marks old failed + positive rows', async () => {
        http.post.mockRejectedValueOnce(new Error('lost'));
        await compose();
        await screen.findByText(/推播結果未確認/);
        const acknowledge = () => button('已核對推播，清除原稿另建新訊息');
        expect(acknowledge()).toBeDisabled();
        history = reply(list([{ ...sent, sentCount: 1, status: 'failed', sentAt: null }], 20));
        fireEvent.click(button('重新讀取推播歷史清單'));
        await screen.findByText('FAILED');
        expect(screen.getByText(/狀態與確認紀錄不一致。部分已確認（1 則）/)).toBeVisible();
        expect(button('送出推播')).toBeDisabled();
        expect(acknowledge()).toBeEnabled();
        fireEvent.click(acknowledge());
        expect(screen.getByLabelText('標題')).toHaveValue('');
        expect(screen.getByLabelText('訊息內容')).toHaveValue('');
        expect(http.post).toHaveBeenCalledTimes(1);
        deniedPath = '/line/broadcasts';
        await act(async () => { await client.invalidateQueries({ queryKey: ['line'] }); });
        await screen.findByText(/推播存取被拒絕/);
        expect(screen.queryByText(sent.content)).not.toBeInTheDocument();
        expect(screen.queryByLabelText('標題')).not.toBeInTheDocument();
    });

    it('clears only a matching fully accepted batch', async () => {
        http.post.mockResolvedValueOnce(reply(sent, 201));
        await compose();
        await screen.findByText(/LINE 已接受 500 則/);
        expect(screen.getByLabelText('標題')).toHaveValue('');
        expect(screen.getByLabelText('訊息內容')).toHaveValue('');
        expect(http.post).toHaveBeenCalledTimes(1);
    });
});
