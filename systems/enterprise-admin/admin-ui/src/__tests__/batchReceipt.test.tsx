import '@testing-library/jest-dom/vitest';
import { onlineManager, QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Product } from '@pharmasaas/types';
import BatchListPage from '../pages/Inventory/BatchListPage';
import { AuthProvider } from '../hooks/useAuth';
import type { User } from '../hooks/authContext';

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ default: http }));
const product: Product = { id: 'synthetic-product', sku: 'SYNTHETIC', name: 'Synthetic receipt product', stockQuantity: 0, safetyStock: 1, costPrice: '20', retailPrice: '30' };
const profile: User = { id: 'synthetic-actor', email: 'receipt@synthetic.test', fullName: 'Synthetic actor', roles: [], permissions: ['read:products', 'create:products', 'release:product_batches'] };
const receiptReaderProfile = () => ({ status: 200, data: { success: true, data: { ...profile,
    status: 'active', createdAt: '2026-01-01T00:00:00.000Z', lastLoginAt: null } } });
const clients: QueryClient[] = [];
function setup() {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.push(client);
    render(<AuthProvider><QueryClientProvider client={client}><BatchListPage /></QueryClientProvider></AuthProvider>);
    return client;
}
async function openReceipt() {
    const open = await screen.findByRole('button', { name: '+ 登記批次進貨' });
    await waitFor(() => expect(open).toBeEnabled());
    fireEvent.click(open);
    await screen.findByRole('option', { name: 'SYNTHETIC - Synthetic receipt product' });
    fireEvent.change(screen.getByLabelText('商品'), { target: { value: product.id } });
    fireEvent.change(screen.getByLabelText('批號'), { target: { value: 'SYNTHETIC-LOT' } });
    fireEvent.change(screen.getByLabelText('到期日'), { target: { value: '2099-01-01' } });
    fireEvent.change(screen.getByLabelText('數量'), { target: { value: '4' } });
    fireEvent.change(screen.getByLabelText('進貨成本'), { target: { value: '20' } });
}
const receivedLot = (status: string) => ({ status: 201, data: { success: true, data: {
    id: 'synthetic-batch', tenantId: 'tenant', storeId: 'tenant', productId: product.id, batchNumber: 'SYNTHETIC-LOT',
    quantity: 4, status, expiryDate: '2099-01-01T00:00:00.000Z', costPrice: '20', receivedAt: '2026-01-01T00:00:00.000Z',
} } });
function selectRelease() { fireEvent.change(screen.getByLabelText('驗收狀態'), { target: { value: 'RELEASED' } }); }
function fillReason(value = '  Label and invoice inspected  ') { fireEvent.change(screen.getByLabelText('初次放行原因（必填）'), { target: { value } }); }
beforeEach(() => {
    vi.resetAllMocks();
    localStorage.setItem('accessToken', 'synthetic-token');
    profile.permissions = ['read:products', 'create:products', 'release:product_batches'];
    http.get.mockImplementation(async (path: string) => {
        if (path === '/auth/me') return receiptReaderProfile();
        if (path === '/inventory/products') return { status: 200, data: { success: true, data: { total: 1, page: 1, limit: 50, data: [product] } } };
        if (path === '/product-batches') return { status: 200, data: { success: true, data: [] } };
        throw new Error(`Unexpected synthetic request: ${path}`);
    });
    http.post.mockImplementation(async (_path, body) => receivedLot(body.status));
});
afterEach(() => { cleanup(); clients.splice(0).forEach(client => client.clear()); onlineManager.setOnline(true); localStorage.clear(); sessionStorage.clear(); });

describe('initial receipt release through real auth and API clients', () => {
    it.each([{ version: 9 }, { quantity: 3 }, { productId: 'other' }, { costPrice: '19.99' }])('keeps the receipt draft on an unrelated result %j', async patch => {
        const receipt = receivedLot('QUARANTINE');
        http.post.mockResolvedValueOnce({ ...receipt, data: { ...receipt.data, data: { ...receipt.data.data, ...patch } } });
        setup();
        await openReceipt();
        fireEvent.click(screen.getByRole('button', { name: '登記進貨' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('請勿直接重送');
        expect(screen.getByRole('dialog')).toBeVisible();
        expect(http.post).toHaveBeenCalledTimes(1);
    });
    it.each([200, 202, 204])('does not infer a successful new receipt from HTTP %s', async status => {
        http.post.mockResolvedValueOnce({ ...receivedLot('QUARANTINE'), status });
        const client = setup();
        const invalidate = vi.spyOn(client, 'invalidateQueries');
        await openReceipt();
        fireEvent.click(screen.getByRole('button', { name: '登記進貨' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('請勿直接重送');
        expect(screen.getByRole('dialog')).toBeVisible();
        expect(screen.getByLabelText('批號')).toHaveValue('SYNTHETIC-LOT');
        expect(http.post).toHaveBeenCalledTimes(1);
        expect(invalidate).not.toHaveBeenCalled();
    });
    it('requires a release reason and posts the trimmed reason with the existing receipt contract', async () => {
        const client = setup();
        const invalidate = vi.spyOn(client, 'invalidateQueries');
        await openReceipt(); selectRelease();
        expect(screen.getByLabelText('初次放行原因（必填）')).toBeRequired();
        expect(screen.getByRole('button', { name: '登記進貨' })).toBeDisabled();
        fillReason(); fireEvent.click(screen.getByRole('button', { name: '登記進貨' }));
        await waitFor(() => expect(http.post).toHaveBeenCalledWith('/product-batches', {
            productId: product.id, batchNumber: 'SYNTHETIC-LOT', expiryDate: '2099-01-01T00:00:00.000Z', quantity: 4, costPrice: 20,
            status: 'RELEASED', reason: 'Label and invoice inspected',
        }, { _retry: true, timeout: 15000 }));
        await waitFor(() => expect(screen.queryByLabelText('初次放行原因（必填）')).not.toBeInTheDocument());
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['batches'] });
        expect(invalidate).toHaveBeenCalledWith({ queryKey: ['inventory', 'products'] });
    });
    it('keeps ordinary receipt available but disables release without its independent permission', async () => {
        profile.permissions = ['read:products', 'create:products']; setup(); await openReceipt();
        expect(screen.getByLabelText('驗收狀態')).toHaveValue('QUARANTINE');
        expect(screen.getByRole('option', { name: '已驗收可售' })).toBeDisabled();
        expect(screen.getByText(/缺少初次放行權限/)).toBeVisible();
        expect(screen.queryByLabelText('初次放行原因（必填）')).not.toBeInTheDocument();
        selectRelease();
        fireEvent.submit(screen.getByRole('button', { name: '登記進貨' }).closest('form')!);
        expect(http.post).not.toHaveBeenCalled();
        fireEvent.change(screen.getByLabelText('驗收狀態'), { target: { value: 'QUARANTINE' } });
        fireEvent.click(screen.getByRole('button', { name: '登記進貨' }));
        await waitFor(() => expect(http.post).toHaveBeenCalledWith('/product-batches', {
            productId: product.id, batchNumber: 'SYNTHETIC-LOT', expiryDate: '2099-01-01T00:00:00.000Z', quantity: 4, costPrice: 20, status: 'QUARANTINE',
        }, { _retry: true, timeout: 15000 }));
    });
    it('does not open receipt for a reader even when that reader has release permission', async () => {
        profile.permissions = ['read:products', 'release:product_batches']; setup();
        await waitFor(() => expect(http.get).toHaveBeenCalledWith('/auth/me', expect.objectContaining({ signal: expect.any(AbortSignal) })));
        expect(await screen.findByRole('button', { name: '+ 登記批次進貨' })).toBeDisabled();
        expect(screen.getByText(/缺少登記進貨權限/)).toBeVisible();
        fireEvent.click(screen.getByRole('button', { name: '+ 登記批次進貨' }));
        expect(screen.queryByLabelText('商品')).not.toBeInTheDocument();
        expect(http.post).not.toHaveBeenCalled();
    });
    it('rejects blank or overlong release reasons even if the form is submitted directly', async () => {
        setup(); await openReceipt(); selectRelease();
        const reason = screen.getByLabelText('初次放行原因（必填）');
        expect(reason).toHaveAttribute('maxLength', '1000');
        for (const value of ['', ' \t\n ', 'x'.repeat(1001)]) {
            fillReason(value);
            expect(screen.getByRole('button', { name: '登記進貨' })).toBeDisabled();
            fireEvent.submit(reason.closest('form')!);
            expect(http.post).not.toHaveBeenCalled();
        }
        fillReason('x'.repeat(1000));
        expect(screen.getByRole('button', { name: '登記進貨' })).toBeEnabled();
    });
    it('shows a server permission denial inline, preserves the draft and does not report receipt success', async () => {
        http.post.mockRejectedValueOnce({ response: { status: 403 } });
        const client = setup(); const invalidate = vi.spyOn(client, 'invalidateQueries');
        await openReceipt(); selectRelease(); fillReason();
        fireEvent.click(screen.getByRole('button', { name: '登記進貨' }));
        expect(await screen.findByRole('alert')).toHaveTextContent('權限不足');
        expect(screen.getByLabelText('初次放行原因（必填）')).toHaveValue('  Label and invoice inspected  ');
        expect(screen.getByLabelText('批號')).toHaveValue('SYNTHETIC-LOT');
        expect(screen.getByLabelText('驗收狀態')).toHaveValue('RELEASED');
        expect(screen.getByRole('button', { name: '登記進貨' })).toBeEnabled();
        expect(invalidate).not.toHaveBeenCalled();
    });
    it('sends only one request for immediate repeated submits and blocks edits, cancel and reopening while pending', async () => {
        let resolve!: (value: unknown) => void;
        http.post.mockImplementationOnce(() => new Promise(r => { resolve = r; }));
        setup(); await openReceipt(); selectRelease(); fillReason();
        const reason = screen.getByLabelText('初次放行原因（必填）');
        const form = reason.closest('form')!;
        act(() => { fireEvent.submit(form); fireEvent.submit(form); });
        expect(http.post).toHaveBeenCalledTimes(1);
        expect(reason).toBeDisabled();
        expect(screen.getByRole('button', { name: '登記中...' })).toBeDisabled();
        expect(screen.getByRole('button', { name: '+ 登記批次進貨' })).toBeDisabled();
        expect(screen.getByRole('button', { name: '取消' })).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: '取消' }));
        fireEvent.click(form.closest('.modal-overlay')!);
        fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
        expect(reason).toBeInTheDocument();
        fireEvent.submit(form);
        expect(http.post).toHaveBeenCalledTimes(1);
        await act(async () => resolve(receivedLot('RELEASED')));
        expect(screen.queryByLabelText('初次放行原因（必填）')).not.toBeInTheDocument();
    });
    it.each([
        [409, { response: { status: 409, data: { error: { message: 'Synthetic duplicate lot' } } } }, 'Synthetic duplicate lot'],
        [500, { response: { status: 500, data: { error: { message: 'Synthetic receipt failure' } } } }, 'Synthetic receipt failure'],
        ['network', new Error('Synthetic network failure'), '未能確認收貨成功'],
    ])('preserves failed receipt reason for %s without retrying or refreshing stock', async (_kind, failure, message) => {
        http.post.mockRejectedValueOnce(failure);
        const client = setup(); const invalidate = vi.spyOn(client, 'invalidateQueries');
        await openReceipt(); selectRelease(); fillReason();
        fireEvent.click(screen.getByRole('button', { name: '登記進貨' }));
        expect(await screen.findByRole('alert')).toHaveTextContent(message);
        expect(screen.getByLabelText('初次放行原因（必填）')).toHaveValue('  Label and invoice inspected  ');
        expect(screen.getByLabelText('數量')).toHaveValue(4);
        expect(http.post).toHaveBeenCalledTimes(1); expect(invalidate).not.toHaveBeenCalled();
        expect(screen.getByRole('button', { name: '取消' })).toBeEnabled();
    });
    it.each(['cancel', 'backdrop'])('clears a cancelled release draft using %s and sends nothing', async method => {
        setup(); await openReceipt(); selectRelease(); fillReason();
        if (method === 'cancel') fireEvent.click(screen.getByRole('button', { name: '取消' }));
        else fireEvent.click(screen.getByLabelText('初次放行原因（必填）').closest('.modal-overlay')!);
        expect(http.post).not.toHaveBeenCalled();
        await openReceipt();
        expect(screen.getByLabelText('驗收狀態')).toHaveValue('QUARANTINE'); selectRelease();
        expect(screen.getByLabelText('初次放行原因（必填）')).toHaveValue('');
        expect(screen.getByRole('button', { name: '登記進貨' })).toBeDisabled();
    });
    it.each(['QUARANTINE', 'BLOCKED'])('omits a previous release reason when receipt is submitted as %s', async status => {
        setup(); await openReceipt(); selectRelease(); fillReason();
        fireEvent.change(screen.getByLabelText('驗收狀態'), { target: { value: status } });
        expect(screen.queryByLabelText('初次放行原因（必填）')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '登記進貨' }));
        await waitFor(() => expect(http.post).toHaveBeenCalledWith('/product-batches', {
            productId: product.id, batchNumber: 'SYNTHETIC-LOT', expiryDate: '2099-01-01T00:00:00.000Z', quantity: 4, costPrice: 20, status,
        }, { _retry: true, timeout: 15000 }));
    });
    it('names the modal, focuses its title and returns focus to the entry on cancel', async () => {
        setup(); await openReceipt();
        const dialog = screen.getByRole('dialog', { name: '登記批次進貨' });
        expect(dialog).toHaveAttribute('aria-modal', 'true');
        expect(screen.getByRole('heading', { name: '登記批次進貨' })).toHaveFocus();
        fireEvent(dialog, new Event('cancel', { cancelable: true }));
        expect(screen.queryByRole('dialog')).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: '+ 登記批次進貨' })).toHaveFocus();
        expect(http.post).not.toHaveBeenCalled();
    });
    it('focuses submission errors and keeps field helper and validation associations', async () => {
        http.post.mockRejectedValueOnce(new Error('Synthetic lost response'));
        setup(); await openReceipt(); selectRelease(); fillReason();
        expect(screen.getByLabelText('到期日')).toHaveAttribute('aria-describedby', 'receipt-expiry-help');
        expect(screen.getByLabelText('初次放行原因（必填）')).toHaveAttribute('aria-invalid', 'false');
        fireEvent.click(screen.getByRole('button', { name: '登記進貨' }));
        const error = await screen.findByRole('alert');
        expect(error).toHaveFocus();
        expect(error).toHaveTextContent('請勿直接重送');
        expect(screen.getByLabelText('批號')).toHaveValue('SYNTHETIC-LOT');
        expect(http.post).toHaveBeenCalledTimes(1);
    });
    it('retries product reads without submitting or clearing the receipt draft', async () => {
        const client = setup(); await openReceipt(); selectRelease(); fillReason();
        const original = http.get.getMockImplementation()!;
        http.get.mockImplementation((path: string) => path === '/inventory/products' ? Promise.reject({ response: { status: 403 } }) : original(path));
        await act(async () => { await client.invalidateQueries({ queryKey: ['inventory', 'products', 'batches'] }); });
        expect(await screen.findByRole('alert')).toHaveTextContent('權限不足');
        expect(screen.getByRole('button', { name: '登記進貨' })).toBeDisabled();
        expect(screen.getByLabelText('商品')).toHaveValue('');
        expect(screen.queryByText('SYNTHETIC - Synthetic receipt product')).not.toBeInTheDocument();
        http.get.mockImplementation((path: string) => path === '/inventory/products' ? Promise.reject({ response: { status: 503 } }) : original(path));
        fireEvent.click(screen.getByRole('button', { name: '重新載入商品' }));
        await waitFor(() => expect(http.get.mock.calls.filter(([url]) => url === '/inventory/products')).toHaveLength(3));
        await waitFor(() => expect(client.isFetching()).toBe(0));
        await waitFor(() => expect(screen.getByRole('button', { name: '重新載入商品' })).toBeEnabled());
        expect(screen.getByRole('alert')).toHaveTextContent('權限不足');
        expect(screen.getByLabelText('商品')).toHaveValue('');
        expect(screen.queryByText('SYNTHETIC - Synthetic receipt product')).not.toBeInTheDocument();
        fireEvent.submit(screen.getByRole('button', { name: '登記進貨' }).closest('form')!);
        http.get.mockImplementation(original);
        fireEvent.click(screen.getByRole('button', { name: '重新載入商品' }));
        await waitFor(() => expect(screen.getByRole('button', { name: '登記進貨' })).toBeEnabled());
        expect(screen.getByLabelText('商品')).toHaveValue(product.id);
        expect(screen.getByLabelText('批號')).toHaveValue('SYNTHETIC-LOT');
        expect(screen.getByLabelText('初次放行原因（必填）')).toHaveValue('  Label and invoice inspected  ');
        expect(http.post).not.toHaveBeenCalled();
    });
    it('does not carry a removed product into a different choice after access is restored', async () => {
        const client = setup(); await openReceipt();
        http.get.mockRejectedValueOnce({ response: { status: 403 } });
        await act(async () => { await client.invalidateQueries({ queryKey: ['inventory', 'products', 'batches'] }); });
        expect(await screen.findByRole('alert')).toHaveTextContent('權限不足');
        http.get.mockResolvedValueOnce({ status: 200, data: { success: true, data: {
            total: 1, page: 1, limit: 50, data: [{ ...product, id: 'different', sku: 'NEW', name: 'New product' }],
        } } });
        fireEvent.click(screen.getByRole('button', { name: '重新載入商品' }));
        await screen.findByRole('option', { name: 'NEW - New product' });
        expect(screen.getByLabelText('商品')).toHaveValue('');
        expect(screen.getByLabelText('批號')).toHaveValue('SYNTHETIC-LOT');
        expect(screen.getByRole('button', { name: '登記進貨' })).toBeDisabled();
        expect(screen.getByRole('alert')).toHaveTextContent('原選擇不在目前商品清單');
        fireEvent.submit(screen.getByRole('button', { name: '登記進貨' }).closest('form')!);
        expect(http.post).not.toHaveBeenCalled();
    });
    it('does not claim an empty batch list or zero matches when the first or filtered read is paused', async () => {
        onlineManager.setOnline(false);
        setup();
        await screen.findByRole('heading', { name: '批次清單' });
        expect(screen.queryByText('目前沒有批號資料。')).not.toBeInTheDocument();
        expect(screen.queryByText(/筆（本次載入）/)).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('批次查詢已暫停');
        fireEvent.click(screen.getByRole('button', { name: '到期／30天內需處理' }));
        expect(screen.queryByText(/目前沒有到期/)).not.toBeInTheDocument();
        expect(screen.getByRole('alert')).toHaveTextContent('批次查詢已暫停');
        expect(http.get.mock.calls.map(([path]) => path)).toEqual(['/auth/me']);
        act(() => onlineManager.setOnline(true));
        expect(await screen.findByText(/目前沒有到期/)).toBeVisible();
        expect(screen.getByText('0 筆（本次載入）')).toBeVisible();
        expect(http.get.mock.calls.filter(([path]) => path === '/product-batches')).toHaveLength(1);
        expect(http.post).not.toHaveBeenCalled();
    });
    it('withholds stale quantities and row actions during a paused batch refresh', async () => {
        const original = http.get.getMockImplementation()!;
        http.get.mockImplementation((path: string) => path === '/product-batches'
            ? { status: 200, data: { success: true, data: [receivedLot('QUARANTINE').data.data] } } : original(path));
        const client = setup(); await screen.findByText('SYNTHETIC-LOT');
        await act(async () => {
            onlineManager.setOnline(false);
            await client.invalidateQueries({ queryKey: ['batches'] });
        });
        expect(await screen.findByRole('alert')).toHaveTextContent('批次查詢已暫停');
        expect(screen.queryByText('SYNTHETIC-LOT')).not.toBeInTheDocument();
        expect(screen.queryByRole('button', { name: '更正／歷史' })).not.toBeInTheDocument();
        expect(screen.queryByText(/筆（本次載入）/)).not.toBeInTheDocument();
        http.get.mockImplementation(original);
        act(() => onlineManager.setOnline(true));
        expect(await screen.findByText('目前沒有批號資料。')).toBeVisible();
        expect(http.post).not.toHaveBeenCalled();
    });
    it.each([
        { name: 'product choices', queryKey: ['inventory', 'products', 'batches'], path: '/inventory/products' },
        { name: 'batches', queryKey: ['batches'], path: '/product-batches' },
    ])('keeps an unsent draft through paused $name and waits for a fresh read without posting', async ({ queryKey, path }) => {
        const client = setup(); await openReceipt(); selectRelease(); fillReason();
        const submit = screen.getByRole('button', { name: '登記進貨' });
        expect(submit).toBeEnabled();
        const original = http.get.getMockImplementation()!;
        let resolve!: () => void;
        http.get.mockImplementation((url: string) => url === path
            ? new Promise(done => { resolve = () => done(original(url)); }) : original(url));
        await act(async () => {
            onlineManager.setOnline(false);
            await client.invalidateQueries({ queryKey });
        });
        await waitFor(() => expect(submit).toBeDisabled());
        expect(screen.getByRole('dialog')).toHaveTextContent('收貨資料查詢已暫停');
        expect(screen.getByText('查詢暫停，連線恢復前無法登記。')).toBeVisible();
        expect(screen.queryByText(/目前沒有可收貨商品|原選擇不在/)).not.toBeInTheDocument();
        expect(screen.getByRole('button', { name: '取消' })).toBeEnabled();
        if (path === '/inventory/products') {
            expect(screen.getByLabelText('商品')).toBeDisabled();
            expect(screen.queryByText('SYNTHETIC - Synthetic receipt product')).not.toBeInTheDocument();
        }
        fireEvent.submit(submit.closest('form')!);
        act(() => onlineManager.setOnline(true));
        await waitFor(() => expect(resolve).toBeDefined());
        expect(submit).toBeDisabled();
        fireEvent.submit(submit.closest('form')!);
        await act(async () => resolve());
        await waitFor(() => expect(submit).toBeEnabled());
        expect(screen.getByLabelText('商品')).toHaveValue(product.id);
        expect(screen.getByLabelText('批號')).toHaveValue('SYNTHETIC-LOT');
        expect(screen.getByLabelText('初次放行原因（必填）')).toHaveValue('  Label and invoice inspected  ');
        expect(http.post).not.toHaveBeenCalled();
    });
    it('requires another explicit review if the list pauses after checking an uncertain receipt', async () => {
        const client = setup(); await openReceipt();
        http.post.mockRejectedValueOnce(new Error('Receipt response lost'));
        fireEvent.click(screen.getByRole('button', { name: '登記進貨' }));
        await screen.findByText(/結果尚未確認，請勿直接重送/);
        fireEvent.click(screen.getByRole('button', { name: '取消' }));
        const reread = screen.getByRole('button', { name: '重新讀取批次清單' });
        const acknowledge = screen.getByRole('button', { name: '已核對清單，解除新增限制' });
        fireEvent.click(reread);
        await waitFor(() => expect(acknowledge).toBeEnabled());
        await act(async () => {
            onlineManager.setOnline(false);
            await client.invalidateQueries({ queryKey: ['batches'] });
        });
        await waitFor(() => expect(acknowledge).toBeDisabled());
        expect(reread).toBeDisabled();
        act(() => onlineManager.setOnline(true));
        await waitFor(() => expect(reread).toBeEnabled());
        expect(acknowledge).toBeDisabled();
        expect(screen.getByRole('button', { name: '+ 登記批次進貨' })).toBeDisabled();
        expect(http.post).toHaveBeenCalledTimes(1);
    });
    it('keeps the draft blocked when the batch refresh fails, then retries only the read', async () => {
        const client = setup(); await openReceipt();
        const original = http.get.getMockImplementation()!;
        http.get.mockImplementation((path: string) => path === '/product-batches' ? Promise.reject(new Error('Connection lost')) : original(path));
        await act(async () => { await client.invalidateQueries({ queryKey: ['batches'] }); });
        const submit = screen.getByRole('button', { name: '登記進貨' });
        await waitFor(() => expect(submit).toBeDisabled());
        fireEvent.submit(submit.closest('form')!);
        http.get.mockImplementation(original);
        fireEvent.click(screen.getByRole('button', { name: '重新核對批次' }));
        await waitFor(() => expect(submit).toBeEnabled());
        expect(screen.getByRole('heading', { name: '登記批次進貨' })).toHaveFocus();
        expect(screen.getByLabelText('批號')).toHaveValue('SYNTHETIC-LOT');
        expect(http.post).not.toHaveBeenCalled();
    });
    it('distinguishes expired batch results after a failed refresh and recovers through an explicit read', async () => {
        const original = http.get.getMockImplementation()!;
        http.get.mockImplementation(async (path: string) => path === '/product-batches' ? { status: 200, data: { success: true, data: [{ ...receivedLot('QUARANTINE').data.data, id: 'old-lot', batchNumber: 'OLD-RESULT', quantity: 2 }] } } : original(path));
        const client = setup(); await screen.findByText('OLD-RESULT');
        http.get.mockImplementation((path: string) => path === '/product-batches' ? Promise.reject(new Error('Synthetic refetch failure')) : original(path));
        await act(async () => { await client.invalidateQueries({ queryKey: ['batches'] }); });
        expect(await screen.findByRole('alert')).toHaveTextContent('先前結果已過期');
        expect(screen.queryByText('OLD-RESULT')).not.toBeInTheDocument();
        expect(screen.queryByText('目前沒有批號資料。')).not.toBeInTheDocument();
        http.get.mockImplementation(original);
        fireEvent.click(screen.getByRole('button', { name: '重新載入批次' }));
        expect(await screen.findByText('目前沒有批號資料。')).toBeVisible();
        expect(http.post).not.toHaveBeenCalled();
    });
    it('honors the existing wildcard permission without inferring authority from role names', async () => {
        profile.permissions = ['*']; setup(); await openReceipt();
        expect(screen.getByRole('option', { name: '已驗收可售' })).toBeEnabled();
        selectRelease(); fillReason(); expect(screen.getByRole('button', { name: '登記進貨' })).toBeEnabled();
    });
    it('disables receipt until the actual profile load resolves', async () => {
        let resolve!: (value: unknown) => void;
        const original = http.get.getMockImplementation()!;
        http.get.mockImplementation((path: string) => path === '/auth/me' ? new Promise(r => { resolve = r; }) : original(path));
        setup();
        expect(screen.getByRole('status')).toHaveTextContent('確認登入中');
        expect(screen.queryByRole('button', { name: '+ 登記批次進貨' })).not.toBeInTheDocument();
        expect(screen.queryByLabelText('商品')).not.toBeInTheDocument();
        expect(http.get.mock.calls.map(([path]) => path)).toEqual(['/auth/me']);
        expect(http.post).not.toHaveBeenCalled();
        await act(async () => resolve(receiptReaderProfile()));
        expect(await screen.findByRole('button', { name: '+ 登記批次進貨' })).toBeEnabled();
        expect(http.post).not.toHaveBeenCalled();
    });
});
