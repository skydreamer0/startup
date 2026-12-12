import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import ShiftListPage from '../pages/Shifts/ShiftListPage';
import { CatalogTestSession } from './helpers/CatalogTestSession';

// Exercise the original v1 forms and real adapters. The separate v2 close
// panel has its own recovery tests and does not participate in these calls.
const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), patch: vi.fn() }));
vi.mock('../api/client', () => ({ default: http }));
vi.mock('../pages/Shifts/StoreDayPanel', () => ({ default: () => null }));
const shift = {
    id: 'shift-1', staffId: '00000000-0000-4000-8000-000000000001', openedAt: '2028-02-29T00:10:00.000Z',
    openingCash: '2.0001', status: 'OPEN', closedAt: null, closingCash: null, notes: null,
    staff: { id: '00000000-0000-4000-8000-000000000001', fullName: 'Synthetic operator' },
    _count: { orders: 1, settlements: 1 },
};
const calculation = {
    shiftId: shift.id, totalOrders: 1, totalSales: 52.0001, cashAmount: 52.0001,
    cardAmount: 0, linePayAmount: 0, otherAmount: 0,
};
const settlement = { ...calculation, id: 'day-1', date: '2028-02-29T00:00:00.000Z', confirmedAt: null, notes: null, shift };
const reply = (data: unknown, status = 200) => ({ status, data: { success: true, data } });
const button = (name: string) => screen.getByRole('button', { name });
const once = { _retry: true, timeout: 15000 };
let client: QueryClient;
function mount(permissions = ['read:shifts', 'manage:shifts']) {
    return render(<QueryClientProvider client={client}>
        <CatalogTestSession permissions={permissions}><ShiftListPage /></CatalogTestSession>
    </QueryClientProvider>);
}
async function openSettlements() {
    mount();
    await screen.findByRole('button', { name: '交班' });
    fireEvent.click(button('日結報表'));
    await screen.findByRole('button', { name: '確認' });
}
function openTrial() {
    fireEvent.click(button('試算日結'));
    fireEvent.change(screen.getByLabelText('選擇班別 ID'), { target: { value: shift.id } });
    fireEvent.click(button('試算'));
}
beforeEach(() => {
    vi.resetAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    http.get.mockImplementation(async (path: string) => {
        if (path === '/shifts') return reply([shift]);
        if (path === '/daily-settlements') return reply([settlement]);
        throw new Error(`Unexpected test read: ${path}`);
    });
});
afterEach(() => { cleanup(); client.clear(); vi.restoreAllMocks(); });

describe('legacy shift & settlement forms', () => {
    it('invalidates the same shift’s old totals before a new request, on refusal and after closing', async () => {
        let reject!: (reason: Error) => void;
        let resolve!: (value: unknown) => void;
        http.post.mockResolvedValueOnce(reply(calculation))
            .mockReturnValueOnce(new Promise((_done, fail) => { reject = fail; }))
            .mockReturnValueOnce(new Promise(done => { resolve = done; }));
        await openSettlements();
        openTrial();
        await screen.findByText(/"totalSales": 52\.0001/);
        fireEvent.click(button('試算'));
        expect(screen.queryByText(/"totalSales": 52\.0001/)).not.toBeInTheDocument();
        await act(async () => reject(new Error('lost')));
        await screen.findByText(/請重新試算/);
        expect(screen.queryByText('試算結果')).not.toBeInTheDocument();
        fireEvent.click(button('試算'));
        fireEvent.click(button('關閉'));
        fireEvent.click(button('試算日結'));
        fireEvent.change(screen.getByLabelText('選擇班別 ID'), { target: { value: shift.id } });
        await act(async () => resolve(reply(calculation)));
        expect(screen.queryByText('試算結果')).not.toBeInTheDocument();
        expect(http.post).toHaveBeenCalledTimes(3);
        expect(http.post).toHaveBeenCalledWith('/daily-settlements/calculate', { shiftId: shift.id });
    });

    it('requires an unfiltered shift read and a separate acknowledgement after a lost open', async () => {
        http.post.mockRejectedValueOnce(new Error('lost'));
        mount();
        await screen.findByRole('button', { name: '交班' });
        fireEvent.click(button('+ 開班'));
        fireEvent.change(screen.getByLabelText('員工 ID'), { target: { value: shift.staffId } });
        fireEvent.click(button('確認開班'));
        await screen.findByText(/結果尚未確認/);
        expect(button('確認開班')).toBeDisabled();
        fireEvent.submit(button('確認開班').closest('form')!);
        fireEvent.click(button('取消'));
        expect(button('+ 開班')).toBeDisabled();
        expect(button('交班')).toBeDisabled();
        fireEvent.change(screen.getByRole('combobox'), { target: { value: 'OPEN' } });
        expect(button('重新讀取班別清單')).toBeDisabled();
        fireEvent.change(screen.getByRole('combobox'), { target: { value: '' } });
        await waitFor(() => expect(button('重新讀取班別清單')).toBeEnabled());
        expect(button('已核對班別，解除操作限制')).toBeDisabled();
        fireEvent.click(button('重新讀取班別清單'));
        await waitFor(() => expect(button('已核對班別，解除操作限制')).toBeEnabled());
        fireEvent.click(button('已核對班別，解除操作限制'));
        expect(button('+ 開班')).toBeEnabled();
        expect(http.post).toHaveBeenCalledTimes(1);
        expect(http.post).toHaveBeenCalledWith('/shifts', expect.objectContaining({ staffId: shift.staffId }), once);
    });

    it('locks a close through a lost receipt and removes the original drawer on denied recapture', async () => {
        let resolve!: (value: unknown) => void;
        http.patch.mockReturnValueOnce(new Promise(done => { resolve = done; }));
        mount();
        fireEvent.click(await screen.findByRole('button', { name: '交班' }));
        fireEvent.change(screen.getByLabelText('收班金額'), { target: { value: '8.0001' } });
        const form = button('確認交班').closest('form')!;
        fireEvent.submit(form);
        fireEvent.submit(form);
        fireEvent.click(form.closest('.modal-overlay')!);
        expect(button('取消')).toBeDisabled();
        await act(async () => resolve(reply({}, 204)));
        await screen.findByText(/結果尚未確認/);
        expect(button('確認交班')).toBeDisabled();
        http.get.mockRejectedValueOnce({ response: { status: 403 } });
        await act(async () => { await client.invalidateQueries({ queryKey: ['shifts'] }); });
        await screen.findByRole('button', { name: '重新查詢班別' });
        expect(screen.queryByText(/Synthetic operator/)).not.toBeInTheDocument();
        expect(screen.queryByLabelText('收班金額')).not.toBeInTheDocument();
        expect(button('重新讀取班別清單')).toBeDisabled();
        expect(http.patch).toHaveBeenCalledTimes(1);
        expect(http.patch).toHaveBeenCalledWith('/shifts/shift-1/close', expect.objectContaining({ closingCash: 8.0001 }), once);
    });

    it('holds legacy settlement creation on a non-confirming POST, retaining the original UTC date', async () => {
        http.post.mockResolvedValueOnce(reply(settlement, 202));
        await openSettlements();
        fireEvent.click(button('+ 建立日結'));
        const form = button('建立日結').closest('form')!;
        fireEvent.change(screen.getByLabelText('班別'), { target: { value: shift.id } });
        fireEvent.change(form.querySelector('input[type=date]')!, { target: { value: '2028-02-29' } });
        for (const field of form.querySelectorAll('input[type=number]')) fireEvent.change(field, { target: { value: '0' } });
        fireEvent.click(button('建立日結'));
        await screen.findByText(/結果尚未確認/);
        expect(button('建立日結')).toBeDisabled();
        fireEvent.click(button('取消'));
        expect(button('+ 建立日結')).toBeDisabled();
        expect(button('確認')).toBeDisabled();
        expect(http.post).toHaveBeenCalledWith('/daily-settlements', expect.objectContaining({
            shiftId: shift.id, date: '2028-02-29T00:00:00.000Z',
        }), once);
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('does not blindly repeat a confirmation or trust a mismatched record', async () => {
        vi.spyOn(window, 'confirm').mockReturnValue(true);
        http.post.mockResolvedValueOnce(reply({ ...settlement, id: 'other', confirmedAt: '2028-02-29T03:00:00.000Z' }));
        await openSettlements();
        fireEvent.click(button('確認'));
        await screen.findByText(/舊日結登錄或確認結果未確認/);
        expect(button('確認')).toBeDisabled();
        fireEvent.click(button('重新讀取舊日結清單'));
        await waitFor(() => expect(button('已核對舊日結，解除操作限制')).toBeEnabled());
        expect(button('確認')).toBeDisabled();
        fireEvent.click(button('已核對舊日結，解除操作限制'));
        expect(button('確認')).toBeEnabled();
        expect(http.post).toHaveBeenCalledWith('/daily-settlements/day-1/confirm', undefined, once);
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('keeps legacy settlement writes, calculation and drawer actions unavailable to a reader', async () => {
        mount(['read:shifts']);
        expect(await screen.findByRole('button', { name: '交班' })).toBeDisabled();
        expect(button('+ 開班')).toBeDisabled();
        fireEvent.click(button('日結報表'));
        expect(await screen.findByRole('button', { name: '確認' })).toBeDisabled();
        expect(button('+ 建立日結')).toBeDisabled();
        expect(button('試算日結')).toBeDisabled();
        expect(http.post).not.toHaveBeenCalled();
        expect(http.patch).not.toHaveBeenCalled();
    });
});
