import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { advanceAuthGeneration } from '../../api/authSession';
import ReservationPage from './ReservationPage';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../api/client', () => ({ default: { get, post } }));
const actorId = crypto.randomUUID(), tenantId = crypto.randomUUID(), storeId = crypto.randomUUID();
const permissions = new Set<string>();
vi.mock('../../hooks/authContext', () => ({ useAuth: () => ({
    user: { id: actorId }, loading: false, hasPermission: (key: string) => permissions.has(key),
}) }));
const scope = { tenantId, storeId, actorId };
const row = { unitPrice: '10.0000', stockEligible: true, name: '受控顧客預訂', sku: 'TEST-11', reservationId: crypto.randomUUID(), customerId: crypto.randomUUID(),
    stockLocationId: crypto.randomUUID(), batchId: crypto.randomUUID(), productId: crypto.randomUUID(), locationCode: 'A3',
    batchNumber: 'SYNTHETIC', batchExpiryDate: '2099-01-01T00:00:00.000Z', stockUnitLabel: '顆',
    quantity: 7, remaining: 3, delivered: 4, due: false, revision: 102, expiresAt: '2098-04-01T00:00:00.000Z' };
const ok = (data: unknown) => ({ status: 200, data: { success: true, data } });
const queue = { scope, availabilityVersion: 2, observedAt: '2097-10-01T00:00:00.000Z',
    filter: { productId: null, state: 'open', after: null }, items: [{ ...row, remaining: 3, delivered: 4 }], policy: { canCreate: true, canUpdate: true, canFulfill: false }, after: null };
const renderPage = () => render(<QueryClientProvider client={new QueryClient()}><ReservationPage /></QueryClientProvider>);
beforeEach(() => {
    vi.resetAllMocks();
    sessionStorage.clear();
    permissions.clear();
    for (const grant of ['read:orders', 'read:products', 'create:orders', 'update:orders']) permissions.add(grant);
});
afterEach(() => { cleanup(); sessionStorage.clear(); });

it('requires both local reads and keeps CRM separate from order creation', async () => {
    permissions.delete('read:products');
    const view = renderPage();
    expect(screen.getByRole('alert')).toHaveTextContent('需要查閱');
    expect(get).not.toHaveBeenCalled();
    view.unmount();
    permissions.add('read:products');
    get.mockResolvedValueOnce(ok(queue));
    renderPage();
    expect(await screen.findByText(row.name)).toBeVisible();
    expect(screen.queryByRole('button', { name: '新增保留' })).not.toBeInTheDocument();
    expect(get).toHaveBeenCalledTimes(1);
});
it('cancels the previous generation, ignores late success and hides a scope change even for the same actor', async () => {
    let release: (result: unknown) => void = () => {};
    get.mockReturnValueOnce(new Promise(resolve => { release = resolve; }))
        .mockResolvedValueOnce(ok({ ...queue, items: [] }))
        .mockResolvedValueOnce(ok({ ...queue, scope: { ...scope, storeId: crypto.randomUUID() } }));
    renderPage();
    await waitFor(() => expect(get).toHaveBeenCalledTimes(1));
    const first = get.mock.calls[0][1].signal;
    act(() => { advanceAuthGeneration(); });
    expect(await screen.findByText(/本頁沒有符合/)).toBeVisible();
    expect(first.aborted).toBe(true);
    await act(async () => { release(ok(queue)); });
    expect(screen.queryByText(row.name)).not.toBeInTheDocument();
    fireEvent.click(screen.getByRole('button', { name: '重新整理' }));
    expect(await screen.findByRole('alert')).toHaveTextContent('已隱藏資料');
    expect(screen.queryByText(row.name)).not.toBeInTheDocument();
});
it('fails closed on an invalid local envelope or storage identity handover', async () => {
    permissions.add('read:crm');
    sessionStorage.setItem('admin.reservation.v2:' + [tenantId, storeId, actorId].join(':'), '{}');
    get.mockResolvedValueOnce(ok(queue));
    renderPage();
    expect(await screen.findByText(row.name)).toBeVisible();
    expect(screen.getByRole('button', { name: '新增保留' })).toBeDisabled();
    act(() => { window.dispatchEvent(new StorageEvent('storage', { key: 'accessToken', storageArea: localStorage })); });
    expect(screen.getByRole('alert')).toHaveTextContent('已隱藏資料');
    expect(screen.queryByText(row.name)).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
});
it('finds ACK in a newer history page before offering any older order for signature', async () => {
    const orderId = crypto.randomUUID();
    const history = Array.from({ length: 102 }, (_, index) => {
        const revision = 102 - index;
        const action = revision === 102 ? 'ACK' : revision === 2 ? 'FULFILL' : revision === 1 ? 'RESERVE' : 'RENEW';
        return { ...scope, reservationId: row.reservationId, revision, action, occurredAt: '2097-10-01T00:00:00.000Z',
            expiresAt: new Date(Date.parse(row.expiresAt) - Math.max(0, 101 - Math.max(2, revision)) * 60000).toISOString(),
            delivered: revision === 1 ? 0 : 4, remaining: revision === 1 ? 7 : 3, units: revision === 1 ? 7 : revision === 2 ? 4 : 0,
            orderId: action === 'ACK' || action === 'FULFILL' ? orderId : null };
    });
    const line = { ...scope, ...row, id: row.reservationId, disposition: 'RELEASED' };
    get.mockResolvedValueOnce(ok({ ...queue, items: [] })).mockResolvedValueOnce(ok({ ...queue, filter: { ...queue.filter, state: 'all' }, items: [row] }))
        .mockResolvedValueOnce(ok({ line, history: history.slice(0, 100), hasEarlier: true, beforeRevision: 3 }))
        .mockResolvedValueOnce(ok({ line, history: history.slice(100), hasEarlier: false, beforeRevision: null }));
    renderPage();
    await screen.findByText(/本頁沒有符合/);
    fireEvent.change(screen.getByLabelText('顯示範圍'), { target: { value: 'all' } });
    fireEvent.click(await screen.findByRole('button', { name: /明細/ }));
    fireEvent.click(await screen.findByRole('button', { name: '載入較早紀錄' }));
    expect(await screen.findByText('已收訖')).toBeVisible();
    expect(get.mock.calls[3][1].params.beforeRevision).toBe(3);
    expect(screen.queryByRole('button', { name: /辦理收訖/ })).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
});

it('shows the original hold for audit and release after archival but removes the renewal action', async () => {
    const held = { ...row, remaining: 7, delivered: 0, revision: 1, stockEligible: false };
    const history = [{ ...scope, ...held, action: 'RESERVE', units: 7, occurredAt: queue.observedAt, orderId: null }];
    get.mockResolvedValueOnce(ok({ ...queue, items: [held] })).mockResolvedValueOnce(ok({
        line: { ...scope, ...held, id: held.reservationId, disposition: 'RELEASED' }, history, hasEarlier: false, beforeRevision: null,
    }));
    renderPage();
    expect(await screen.findByText(/暫停交付/)).toBeVisible();
    fireEvent.click(screen.getByRole('button', { name: /明細/ }));
    expect(await screen.findByRole('option', { name: '釋放數量' })).toBeInTheDocument();
    expect(screen.getByRole('option', { name: '取消餘量' })).toBeInTheDocument();
    expect(screen.queryByRole('option', { name: '延長期限' })).not.toBeInTheDocument();
    expect(post).not.toHaveBeenCalled();
});

const held = { ...row, remaining: 7, delivered: 0, revision: 1 };
const detail = {
    line: { ...scope, ...held, id: held.reservationId, disposition: 'RELEASED' },
    history: [{ ...scope, ...held, action: 'RESERVE', units: 7, occurredAt: queue.observedAt, orderId: null }],
    hasEarlier: false, beforeRevision: null,
};
const balance = { balanceId: crypto.randomUUID(), batchId: row.batchId, stockLocationId: row.stockLocationId,
    stored: '7', rebuilt: '7', difference: '0', trailMatches: true };
const other = { ...balance, balanceId: crypto.randomUUID(), stockLocationId: crypto.randomUUID() };
const replay = { productId: row.productId, matches: true, rows: [balance] };
const positive = '各筆保留量與操作軌跡相符。';
const replayRegion = () => within(screen.getByRole('region', { name: '商品保留量核對' }));
async function openReplay() {
    get.mockResolvedValueOnce(ok({ ...queue, items: [held] })).mockResolvedValueOnce(ok(detail));
    renderPage();
    fireEvent.click(await screen.findByRole('button', { name: /明細/ }));
    const button = await screen.findByRole('button', { name: '核對保留量' });
    expect(get).toHaveBeenCalledTimes(2);
    return button;
}

it('checks all balances on demand with read-only permissions, exact large sums and no private or internal fields', async () => {
    permissions.delete('update:orders');
    permissions.delete('create:orders');
    const button = await openReplay();
    expect(button).toHaveAccessibleDescription(/本店同商品所有批次與庫位/);
    const extra = { ...other, stored: '9007199254740993', rebuilt: '9007199254740993', customerId: 'PRIVATE-CUSTOMER' };
    get.mockResolvedValueOnce(ok({ ...replay, rows: [balance, extra], operator: 'PRIVATE-OPERATOR' }));
    fireEvent.click(button);
    expect(await replayRegion().findByText(positive)).toBeVisible();
    expect(replayRegion().getAllByText('9007199254741000 顆')).toHaveLength(2);
    expect(replayRegion().getByText('0 顆')).toBeVisible();
    expect(get.mock.calls[2][0]).toBe('/inventory/operations/reservation-replay/' + row.productId);
    expect(get.mock.calls[2][1].params ?? {}).toEqual({});
    expect(get.mock.calls[2][1]).toMatchObject({ _retry: true, timeout: 15000 });
    expect(get.mock.calls[2][1].signal.aborted).toBe(false);
    for (const value of ['PRIVATE-', row.productId, balance.balanceId, other.stockLocationId, row.customerId])
        expect(screen.getByRole('region', { name: '商品保留量核對' })).not.toHaveTextContent(value);
    expect(get).toHaveBeenCalledTimes(3);
    expect(post).not.toHaveBeenCalled();
});

it('shows opposing differences and broken trails even when store totals agree', async () => {
    const button = await openReplay();
    get.mockResolvedValueOnce(ok({ ...replay, matches: false, rows: [
        { ...balance, stored: '9', difference: '2' },
        { ...other, stored: '3', rebuilt: '5', difference: '-2' },
        { ...other, balanceId: crypto.randomUUID(), batchId: crypto.randomUUID(), stored: '4', rebuilt: '4', trailMatches: false },
    ] }));
    fireEvent.click(button);
    expect(await replayRegion().findByRole('alert')).toHaveTextContent('3 筆需要人工核對');
    expect(replayRegion().getAllByText('16 顆')).toHaveLength(2);
    expect(replayRegion().getByText('第 1 筆 · 本批次 · 本庫位')).toBeVisible();
    expect(replayRegion().getByText('第 2 筆 · 本批次 · 其他庫位')).toBeVisible();
    expect(replayRegion().getAllByText('保留量有差異')).toHaveLength(2);
    expect(replayRegion().getByText('-2 顆')).toBeVisible();
    expect(replayRegion().getByText('操作軌跡不符')).toBeVisible();
    expect(screen.queryByText(positive)).toBeNull();
    expect(post).not.toHaveBeenCalled();
});

it.each([
    ['空資料', ok({ ...replay, rows: [] }), '沒有可核對的保留紀錄'],
    ['明細已過期', ok({ ...replay, rows: [{ ...balance, stored: '6', rebuilt: '6' }] }), '重算數量少於'],
    ['未知庫位', ok({ ...replay, rows: [balance, { ...other, stockLocationId: null }] }), '需要人工核對'],
    ['負數', ok({ ...replay, rows: [balance, { ...other, stored: '-1', rebuilt: '-1' }] }), '需要人工核對'],
    ['商品錯置', ok({ ...replay, productId: crypto.randomUUID() }), '無法核對保留量'],
    ['庫位錯置', ok({ ...replay, rows: [other] }), '無法核對保留量'],
    ['重複餘額', ok({ ...replay, rows: [balance, balance] }), '無法核對保留量'],
    ['未識別餘額', ok({ ...replay, rows: [{ ...balance, balanceId: ' ' }] }), '無法核對保留量'],
    ['僅軌跡異常', ok({ ...replay, matches: false, rows: [{ ...balance, trailMatches: false }] }), '需要人工核對'],
    ['總結矛盾', ok({ ...replay, rows: [{ ...balance, trailMatches: false }] }), '無法核對保留量'],
    ['差額矛盾', ok({ ...replay, rows: [{ ...balance, stored: '8' }] }), '無法核對保留量'],
    ['內層否認成功', ok({ ...replay, success: false }), '無法核對保留量'],
    ['核對另附結果', ok({ ...replay, result: { matches: false } }), '無法核對保留量'],
    ['列內錯誤', ok({ ...replay, rows: [{ ...balance, error: { code: 'STALE' } }] }), '無法核對保留量'],
    ['列內失敗', ok({ ...replay, rows: [{ ...balance, success: false }] }), '無法核對保留量'],
    ['列內錯誤範圍版本', ok({ ...replay, rows: [{ ...balance, scope: { ...scope, version: 3 } }] }), '無法核對保留量'],
    ['錯誤結果版本', ok({ ...replay, resultVersion: 2 }), '無法核對保留量'],
    ['錯誤列版本', ok({ ...replay, rows: [{ ...balance, schemaVersion: 2 }] }), '無法核對保留量'],
    ['錯誤外層版本', { status: 200, data: { success: true, version: 2, data: replay } }, '無法核對保留量'],
    ['非完成回覆', { ...ok(replay), status: 202 }, '無法核對保留量'],
] as const)('does not confirm an unverified result (%s)', async (_, response, message) => {
    const button = await openReplay();
    get.mockResolvedValueOnce(response);
    fireEvent.click(button);
    expect(await replayRegion().findByRole('alert')).toHaveTextContent(message);
    expect(screen.queryByText(positive)).toBeNull();
    expect(post).not.toHaveBeenCalled();
});

it('drops the previous reading during a manual retry, a failed read and editing confirmation', async () => {
    const button = await openReplay();
    get.mockResolvedValueOnce(ok(replay)).mockRejectedValueOnce(new Error('offline')).mockResolvedValueOnce(ok(replay));
    fireEvent.click(button);
    expect(await screen.findByText(positive)).toBeVisible();
    fireEvent.click(button);
    expect(screen.queryByText(positive)).toBeNull();
    expect(await replayRegion().findByRole('alert')).toHaveTextContent('無法核對保留量');
    fireEvent.click(button);
    expect(await screen.findByText(positive)).toBeVisible();
    fireEvent.change(screen.getByLabelText('管理未交數量'), { target: { value: 'CANCEL' } });
    fireEvent.click(screen.getByRole('button', { name: '核對取消餘量' }));
    fireEvent.click(screen.getByRole('button', { name: '返回修改' }));
    expect(screen.queryByText(positive)).toBeNull();
    expect(screen.getByRole('button', { name: '核對保留量' })).toBeEnabled();
    expect(get).toHaveBeenCalledTimes(5);
    expect(post).not.toHaveBeenCalled();
});

it('keeps keyboard focus, deduplicates an in-flight read and clears a hidden page without refetching', async () => {
    const button = await openReplay();
    let finish: (result: unknown) => void = () => {};
    get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(ok(replay));
    button.focus();
    fireEvent.click(button);
    fireEvent.click(button);
    expect(button).toHaveAttribute('aria-disabled', 'true');
    expect(button).toHaveFocus();
    expect(replayRegion().getByRole('status')).toHaveTextContent('正在核對保留量');
    expect(get).toHaveBeenCalledTimes(3);
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(get.mock.calls[2][1].signal.aborted).toBe(true);
    expect(replayRegion().getByRole('status')).toHaveTextContent('已失效');
    await act(async () => { finish(ok(replay)); });
    expect(screen.queryByText(positive)).toBeNull();
    expect(get).toHaveBeenCalledTimes(3);
    fireEvent.click(button);
    expect(await screen.findByText(positive)).toBeVisible();
    act(() => { window.dispatchEvent(new Event('pagehide')); });
    expect(screen.queryByText(positive)).toBeNull();
    expect(get).toHaveBeenCalledTimes(4);
    expect(post).not.toHaveBeenCalled();
});

it('aborts on close and does not revive an old result on reopening the same reservation', async () => {
    const button = await openReplay();
    let finish: (result: unknown) => void = () => {};
    get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(ok(detail));
    fireEvent.click(button);
    fireEvent.click(screen.getByRole('button', { name: '關閉' }));
    expect(get.mock.calls[2][1].signal.aborted).toBe(true);
    fireEvent.click(screen.getByRole('button', { name: /明細/ }));
    expect(await screen.findByRole('button', { name: '核對保留量' })).toBeEnabled();
    await act(async () => { finish(ok(replay)); });
    expect(get.mock.calls.filter(([url]) => url.includes('reservation-replay'))).toHaveLength(1);
    expect(screen.queryByText(positive)).toBeNull();
    expect(post).not.toHaveBeenCalled();
});

it('cancels a late replay for the same actor after a session change', async () => {
    const button = await openReplay();
    let finish: (result: unknown) => void = () => {};
    get.mockReturnValueOnce(new Promise(resolve => { finish = resolve; })).mockResolvedValueOnce(ok({ ...queue, items: [] }));
    fireEvent.click(button);
    act(() => { advanceAuthGeneration(); });
    expect(await screen.findByText(/本頁沒有符合/)).toBeVisible();
    expect(get.mock.calls[2][1].signal.aborted).toBe(true);
    await act(async () => { finish(ok(replay)); });
    expect(screen.queryByText(positive)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();
});

it.each(['401', '403', 'scope', 'row'] as const)('hides the entire reader after a replay denial or scope change (%s)', async kind => {
    const button = await openReplay();
    get.mockResolvedValueOnce(ok(replay));
    fireEvent.click(button);
    expect(await screen.findByText(positive)).toBeVisible();
    if (kind === 'scope') get.mockResolvedValueOnce(ok({ ...replay, scope: { ...scope, storeId: crypto.randomUUID() } }));
    else if (kind === 'row') get.mockResolvedValueOnce(ok({ ...replay, rows: [{ ...balance, tenantId: crypto.randomUUID() }] }));
    else get.mockRejectedValueOnce({ isAxiosError: true, response: { status: Number(kind) } });
    fireEvent.click(button);
    expect(await screen.findByRole('alert')).toHaveTextContent('已隱藏資料');
    expect(screen.queryByText(positive)).toBeNull();
    expect(screen.queryByText(row.name)).toBeNull();
    expect(screen.queryByRole('dialog')).toBeNull();
    expect(post).not.toHaveBeenCalled();
});
