import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import type { ReactNode } from 'react';
import { MemoryRouter } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import BatchListPage from '../pages/Inventory/BatchListPage';
import ProductListPage from '../pages/Inventory/ProductListPage';
import SupplierListPage from '../pages/Inventory/SupplierListPage';
import { CatalogTestSession } from './helpers/CatalogTestSession';

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), put: vi.fn() }));
vi.mock('../api/client', () => ({ default: http }));

const product = { id: 'product-1', sku: 'ONE', name: 'Test item', stockQuantity: 0, safetyStock: 1,
    costPrice: '10.0001', retailPrice: '11.0001' };
const supplier = { id: 'supplier-1', name: 'Test supplier', email: 'test@example.invalid' };
const reply = (data: unknown, status = 200) => ({ status, data: { success: true, data } });
const permissions = ['read:products', 'create:products', 'read:suppliers', 'create:suppliers'];
const button = (name: string) => screen.getByRole('button', { name });
const acknowledge = () => button('已核對清單，解除新增限制');
function write(input: HTMLElement, value: string) {
    fireEvent.change(input, { target: { value } });
}
function money(label: string, value: string) {
    const input = screen.getByLabelText(label);
    write(input, '10.00001');
    expect(input).toBeInvalid();
    write(input, '100000000');
    expect(input).toBeInvalid();
    write(input, value);
    expect(input).toBeValid();
}
function supplierDraft(name: string) {
    fireEvent.click(button('Add Supplier'));
    const input = screen.getByRole('heading', { name: 'Add Supplier' }).parentElement!.querySelector<HTMLInputElement>('input[required]')!;
    write(input, name);
    return input;
}
let client: QueryClient;
function page(contents: ReactNode, rights = permissions) {
    return <MemoryRouter><QueryClientProvider client={client}>
        <CatalogTestSession permissions={rights}>{contents}</CatalogTestSession>
    </QueryClientProvider></MemoryRouter>;
}
beforeEach(() => {
    vi.resetAllMocks();
    vi.spyOn(window, 'alert').mockImplementation(() => {});
    client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    http.get.mockImplementation(async (path: string) => {
        if (path === '/inventory/products') return reply({ total: 1, page: 1, limit: 50, data: [product] });
        if (path === '/inventory/suppliers') return reply([supplier]);
        if (path === '/product-batches') return reply([]);
        if (path === '/tenants/me/plan') return reply({ plan: 'free', features: [] });
        throw new Error(`Unexpected test read: ${path}`);
    });
});
afterEach(() => { cleanup(); client.clear(); vi.restoreAllMocks(); });

describe('manual reconciliation after an unconfirmed catalogue edit', () => {
    const release = () => button('已核對清單，解除編輯限制');
    const supplierEditor = ['read:suppliers', 'update:suppliers'];

    it('keeps the product locked after an accepted PUT until an update-only reader checks fresh data', async () => {
        http.put.mockResolvedValueOnce(reply({ ...product, name: 'Pending' }, 202));
        render(page(<ProductListPage />, ['read:products', 'update:products']));
        fireEvent.click(await screen.findByRole('button', { name: '商品操作 Test item' }));
        fireEvent.click(button('編輯'));
        const input = screen.getByLabelText('Name');
        write(input, '    ');
        fireEvent.submit(input.closest('form')!);
        expect(http.put).not.toHaveBeenCalled();
        write(input, 'Pending');
        fireEvent.click(button('Save Changes'));
        await screen.findByText(/結果尚未確認，請勿直接重送/);
        expect(input).toBeDisabled();
        expect(input).toHaveValue('Pending');
        fireEvent.submit(input.closest('form')!);
        fireEvent.click(button('Cancel'));
        expect(button('編輯')).toBeDisabled();
        expect(release()).toBeDisabled();
        http.get.mockRejectedValueOnce({ response: { status: 503 } });
        fireEvent.click(button('重新讀取商品清單'));
        await screen.findByText(/重新讀取失敗/);
        expect(release()).toBeDisabled();
        http.get.mockResolvedValueOnce(reply({ total: 1, page: 1, limit: 50, data: [{ ...product, name: 'Verified' }] }));
        await waitFor(() => expect(button('重新讀取商品清單')).toBeEnabled());
        fireEvent.click(button('重新讀取商品清單'));
        await waitFor(() => expect(release()).toBeEnabled());
        expect(screen.getByText('Verified')).toBeVisible();
        expect(button('編輯')).toBeDisabled();
        fireEvent.click(release());
        fireEvent.click(button('編輯'));
        expect(screen.getByLabelText('Name')).toHaveValue('Verified');
        expect(http.put).toHaveBeenCalledWith('/inventory/products/product-1', expect.objectContaining({
            name: 'Pending', costPrice: 10.0001, retailPrice: 11.0001,
        }), { _retry: true, timeout: 15000 });
        expect(http.put).toHaveBeenCalledTimes(1);
        expect(http.post).not.toHaveBeenCalled();
    });

    it('distinguishes a rejected supplier edit from a lost reply and requires review even after read access returns', async () => {
        http.put.mockRejectedValueOnce({ response: { status: 409, data: { error: { message: 'Existing record' } } } });
        http.put.mockRejectedValueOnce(new Error('lost reply'));
        render(page(<SupplierListPage />, supplierEditor));
        fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
        const input = screen.getByDisplayValue(supplier.name);
        write(input, 'Existing');
        fireEvent.click(button('Save Changes'));
        await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Existing record'));
        expect(button('Save Changes')).toBeEnabled();
        write(input, 'Unconfirmed change');
        fireEvent.click(button('Save Changes'));
        await screen.findByText(/結果尚未確認，請勿直接重送/);
        expect(button('Save Changes')).toBeDisabled();
        fireEvent.submit(input.closest('form')!);
        fireEvent.click(button('Cancel'));
        expect(button('Edit')).toBeDisabled();
        http.get.mockRejectedValueOnce({ response: { status: 403 } });
        fireEvent.click(button('重新讀取供應商清單'));
        await screen.findByText(/存取被拒絕/);
        expect(screen.queryByText(supplier.name)).not.toBeInTheDocument();
        expect(release()).toBeDisabled();
        fireEvent.click(button('重試供應商清單'));
        await screen.findByText(supplier.name);
        expect(button('Edit')).toBeDisabled();
        expect(release()).toBeDisabled();
        fireEvent.click(button('重新讀取供應商清單'));
        await waitFor(() => expect(release()).toBeEnabled());
        fireEvent.click(release());
        expect(button('Edit')).toBeEnabled();
        expect(button('Add Supplier')).toBeDisabled();
        expect(http.put).toHaveBeenCalledTimes(2);
        expect(http.post).not.toHaveBeenCalled();
    });

    it('isolates a late supplier PUT from the next editor and retains review on the original scope', async () => {
        const invalidate = vi.spyOn(client, 'invalidateQueries');
        let resolve!: (response: unknown) => void;
        http.put.mockReturnValueOnce(new Promise(done => { resolve = done; }));
        const view = render(page(<SupplierListPage />, supplierEditor));
        fireEvent.click(await screen.findByRole('button', { name: 'Edit' }));
        write(screen.getByDisplayValue(supplier.name), 'Earlier change');
        fireEvent.click(button('Save Changes'));
        expect(button('Cancel')).toBeDisabled();
        view.rerender(page(<SupplierListPage />, [...supplierEditor, 'create:suppliers']));
        await screen.findByText(supplier.name);
        const current = supplierDraft('Current draft');
        await act(async () => resolve(reply({ ...supplier, ...http.put.mock.calls[0][1] })));
        expect(invalidate).not.toHaveBeenCalled();
        expect(window.alert).not.toHaveBeenCalled();
        expect(current).toHaveValue('Current draft');
        expect(button('Create Supplier')).toBeEnabled();
        view.rerender(page(<SupplierListPage />, supplierEditor));
        expect(button('Edit')).toBeDisabled();
        expect(release()).toBeDisabled();
        expect(screen.queryByDisplayValue('Earlier change')).not.toBeInTheDocument();
        expect(http.put).toHaveBeenCalledTimes(1);
        expect(http.post).not.toHaveBeenCalled();
    });
});

describe('manual reconciliation after an unkeyed creation', () => {
    it('accepts four-place prices, then requires a current 200 list and a separate acknowledgement after a 202', async () => {
        http.post.mockResolvedValueOnce(reply({ id: 'unconfirmed' }, 202));
        render(page(<ProductListPage />));
        await screen.findByText(product.name);
        fireEvent.click(button('新增商品'));
        write(screen.getByLabelText('SKU'), 'SECOND');
        write(screen.getByLabelText('Name'), 'Test draft');
        money('Cost Price', '10.0001');
        money('Retail Price', '11.0001');
        fireEvent.click(button('Create Product'));
        await screen.findByText(/結果尚未確認，請勿直接重送/);
        expect(http.post).toHaveBeenCalledWith('/inventory/products', expect.objectContaining({
            sku: 'SECOND', costPrice: 10.0001, retailPrice: 11.0001,
        }), { _retry: true, timeout: 15000 });
        expect(button('Create Product')).toBeDisabled();
        expect(screen.getByLabelText('SKU')).toBeDisabled();
        fireEvent.submit(button('Create Product').closest('form')!);
        fireEvent.click(button('Cancel'));
        expect(button('新增商品')).toBeDisabled();
        expect(acknowledge()).toBeDisabled();

        http.get.mockResolvedValueOnce(reply({ total: 0, page: 1, limit: 50, data: [] }, 204));
        fireEvent.click(button('重新讀取商品清單'));
        await screen.findByText(/重新讀取失敗/);
        expect(acknowledge()).toBeDisabled();
        fireEvent.click(button('重新讀取商品清單'));
        await waitFor(() => expect(acknowledge()).toBeEnabled());
        expect(button('新增商品')).toBeDisabled();
        fireEvent.click(button('低庫存'));
        expect(acknowledge()).toBeDisabled();
        expect(button('重新讀取商品清單')).toBeDisabled();
        fireEvent.click(button('全部商品'));
        await waitFor(() => expect(button('重新讀取商品清單')).toBeEnabled());
        expect(acknowledge()).toBeDisabled();
        fireEvent.click(button('重新讀取商品清單'));
        await waitFor(() => expect(acknowledge()).toBeEnabled());
        fireEvent.click(acknowledge());
        fireEvent.click(button('新增商品'));
        expect(screen.getByLabelText('SKU')).toHaveValue('');
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('keeps batch intake frozen across escape and blocks filtered-list confirmation', async () => {
        http.post.mockRejectedValueOnce({ response: { status: 500 } });
        render(page(<BatchListPage />));
        fireEvent.click(button('到期／30天內需處理'));
        fireEvent.click(button('+ 登記批次進貨'));
        await screen.findByRole('option', { name: 'ONE - Test item' });
        write(screen.getByLabelText('商品'), product.id);
        write(screen.getByLabelText('批號'), 'LOT-1');
        write(screen.getByLabelText('到期日'), '2099-01-01');
        write(screen.getByLabelText('數量'), '4');
        write(screen.getByLabelText('進貨成本'), '0');
        expect(screen.getByLabelText('進貨成本')).toBeInvalid();
        money('進貨成本', '10.0001');
        fireEvent.click(button('登記進貨'));
        await screen.findByText(/結果尚未確認，請勿直接重送/);
        expect(button('登記進貨')).toBeDisabled();
        expect(screen.getByLabelText('批號')).toHaveValue('LOT-1');
        expect(http.post).toHaveBeenCalledWith('/product-batches', expect.objectContaining({
            costPrice: 10.0001, batchNumber: 'LOT-1', status: 'QUARANTINE',
        }), { _retry: true, timeout: 15000 });
        fireEvent.submit(button('登記進貨').closest('form')!);
        fireEvent(screen.getByRole('dialog'), new Event('cancel', { cancelable: true }));
        expect(button('+ 登記批次進貨')).toBeDisabled();
        expect(button('重新讀取批次清單')).toBeDisabled();
        fireEvent.click(button('全部'));
        await waitFor(() => expect(button('重新讀取批次清單')).toBeEnabled());
        expect(acknowledge()).toBeDisabled();
        fireEvent.click(button('重新讀取批次清單'));
        await waitFor(() => expect(acknowledge()).toBeEnabled());
        expect(button('+ 登記批次進貨')).toBeDisabled();
        fireEvent.click(acknowledge());
        fireEvent.click(button('+ 登記批次進貨'));
        expect(screen.getByLabelText('批號')).toHaveValue('');
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('blocks a lost supplier write through a cancelled reread, read denial and a remount', async () => {
        const storage = vi.spyOn(Storage.prototype, 'setItem');
        http.post.mockRejectedValueOnce(new Error('lost response'));
        const view = render(page(<SupplierListPage />));
        await screen.findByText(supplier.name);
        supplierDraft('Example unconfirmed vendor');
        fireEvent.click(button('Create Supplier'));
        await screen.findByText(/結果尚未確認，請勿直接重送/);
        expect(button('Create Supplier')).toBeDisabled();
        fireEvent.click(button('Cancel'));
        expect(button('Add Supplier')).toBeDisabled();

        let resolve!: (value: unknown) => void;
        http.get.mockReturnValueOnce(new Promise(done => { resolve = done; }));
        fireEvent.click(button('重新讀取供應商清單'));
        expect(acknowledge()).toBeDisabled();
        await act(async () => {
            await client.cancelQueries({ queryKey: ['inventory', 'suppliers'] });
            resolve(reply([{ id: 'late', name: 'Late result' }]));
        });
        await waitFor(() => expect(button('重新讀取供應商清單')).toBeEnabled());
        expect(acknowledge()).toBeDisabled();
        expect(screen.queryByText('Late result')).not.toBeInTheDocument();

        http.get.mockRejectedValueOnce({ response: { status: 403 } });
        fireEvent.click(button('重新讀取供應商清單'));
        await screen.findByText(/存取被拒絕/);
        expect(screen.queryByText(supplier.name)).not.toBeInTheDocument();
        expect(acknowledge()).toBeDisabled();
        view.rerender(page(null));
        view.rerender(page(<SupplierListPage />));
        await screen.findByText(supplier.name);
        expect(button('Add Supplier')).toBeDisabled();
        expect(acknowledge()).toBeDisabled();
        fireEvent.click(button('重新讀取供應商清單'));
        await waitFor(() => expect(acknowledge()).toBeEnabled());
        fireEvent.click(acknowledge());
        expect(button('Add Supplier')).toBeEnabled();
        expect(http.post).toHaveBeenCalledTimes(1);
        expect(JSON.stringify(storage.mock.calls)).not.toContain('Example unconfirmed vendor');
    });

    it('separates local validation and explicit rejection from an ambiguous request timeout', async () => {
        http.post.mockRejectedValueOnce({ response: { status: 409, data: { error: { message: 'Existing record' } } } });
        http.post.mockRejectedValueOnce({ response: { status: 408 } });
        render(page(<SupplierListPage />));
        await screen.findByText(supplier.name);
        const input = supplierDraft('   ');
        fireEvent.click(button('Create Supplier'));
        expect(http.post).not.toHaveBeenCalled();
        expect(button('Create Supplier')).toBeEnabled();
        write(input, 'First vendor');
        fireEvent.click(button('Create Supplier'));
        await waitFor(() => expect(window.alert).toHaveBeenCalledWith('Existing record'));
        expect(button('Create Supplier')).toBeEnabled();
        write(input, 'Second vendor');
        fireEvent.click(button('Create Supplier'));
        await screen.findByText(/結果尚未確認，請勿直接重送/);
        expect(button('Create Supplier')).toBeDisabled();
        expect(http.post).toHaveBeenCalledTimes(2);
    });

    it.each(['confirmed', 'lost'])('isolates a delayed %s POST from the next reader and blocks the original scope', async outcome => {
        const invalidate = vi.spyOn(client, 'invalidateQueries');
        let resolve!: (value: unknown) => void;
        let reject!: (reason: Error) => void;
        http.post.mockReturnValueOnce(new Promise((done, fail) => { resolve = done; reject = fail; }));
        const view = render(page(<SupplierListPage />));
        await screen.findByText(supplier.name);
        const input = supplierDraft('Previous draft');
        fireEvent.click(button('Create Supplier'));
        expect(button('Cancel')).toBeDisabled();
        fireEvent.click(input.closest('.modal-overlay')!);
        expect(input).toBeInTheDocument();
        fireEvent.submit(input.closest('form')!);
        view.rerender(page(null));
        view.rerender(page(<SupplierListPage />));
        expect(button('Add Supplier')).toBeDisabled();
        expect(screen.queryByDisplayValue('Previous draft')).not.toBeInTheDocument();
        view.rerender(page(<SupplierListPage />, ['read:suppliers']));
        expect(button('Add Supplier')).toBeDisabled();
        expect(screen.queryByText(/正在送出供應商/)).not.toBeInTheDocument();
        view.rerender(page(<SupplierListPage />, ['read:suppliers', 'create:suppliers']));
        await screen.findByText(supplier.name);
        const current = supplierDraft('Current draft');
        await act(async () => {
            if (outcome === 'lost') reject(new Error('late outcome'));
            else resolve(reply({ id: 'previous', name: 'Previous draft', email: '', phone: null,
                address: null, contactName: null, deliveryReliability: null, defectRate: null }, 201));
        });
        expect(invalidate).not.toHaveBeenCalled();
        expect(window.alert).not.toHaveBeenCalled();
        expect(current).toHaveValue('Current draft');
        expect(button('Create Supplier')).toBeEnabled();
        view.rerender(page(<SupplierListPage />));
        expect(button('Add Supplier')).toBeDisabled();
        expect(acknowledge()).toBeDisabled();
        expect(http.post).toHaveBeenCalledTimes(1);
    });
});
