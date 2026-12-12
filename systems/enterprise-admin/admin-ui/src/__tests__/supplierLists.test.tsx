import { MemoryRouter } from 'react-router-dom';
import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { AxiosError, AxiosHeaders } from 'axios';
import type { ReactElement } from 'react';
import { afterEach, beforeEach, describe, expect, expectTypeOf, it, vi } from 'vitest';
import type { ApiFailure, ApiSuccess, Product, Supplier } from '@pharmasaas/types';
import { AuthContext, type AuthContextType } from '../hooks/authContext';
import { inventoryApi } from '../api/inventory';
import ProductListPage from '../pages/Inventory/ProductListPage';
import SupplierListPage from '../pages/Inventory/SupplierListPage';

const { httpGet, httpPost, httpPut } = vi.hoisted(() => ({
    httpGet: vi.fn<(path: string, options?: { signal?: AbortSignal }) => Promise<{ status: number; data: ApiSuccess<unknown> }>>(),
    httpPost: vi.fn<(path: string, payload: unknown, options?: { _retry: true; timeout: number }) => Promise<{ status: number; data: ApiSuccess<unknown> }>>(),
    httpPut: vi.fn<(path: string, payload: unknown, options?: { _retry: true; timeout: number }) => Promise<{ status: number; data: ApiSuccess<unknown> }>>(),
}));
vi.mock('../api/client', () => ({ default: { get: httpGet, post: httpPost, put: httpPut } }));

const supplier: Supplier = { id: 'synthetic-supplier', name: 'Synthetic Supplier', email: 'supplier@example.test' };
const supplierResponse: ApiSuccess<Supplier[]> = { success: true, data: [supplier] };
const suppliersRequest = vi.fn<() => Promise<{ status: number; data: ApiSuccess<Supplier[]> }>>();
const product: Product = {
    id: 'synthetic-product', sku: 'SYNTHETIC-1', name: 'Synthetic Product',
    costPrice: '10', retailPrice: '20', stockQuantity: 0, safetyStock: 1,
    supplierId: supplier.id, supplier,
    englishName: null, strength: null, dosageForm: null, genericName: null, nhiCode: null, licenseNumber: null,
};

const clients: QueryClient[] = [];
const cataloguePermissions = ['read:products', 'read:suppliers', 'update:products', 'create:products'];
function authenticated(permissions: string[]): AuthContextType {
    return {
        user: { id: 'synthetic-reader', email: 'reader@example.test', fullName: 'Reader', roles: [], permissions },
        loading: false, login: async () => {}, logout: () => {}, demoLogin: () => {},
        hasPermission: permission => permissions.includes(permission),
    };
}
function requestFailure(status: number) {
    return new AxiosError<ApiFailure>('Synthetic request failed', undefined, undefined, undefined, {
        status, statusText: 'Synthetic failure', headers: new AxiosHeaders(), config: { headers: new AxiosHeaders() },
        data: { success: false, error: { code: 'SYNTHETIC_FAILURE', message: 'Synthetic request failed' } },
    });
}
const failures = [403, 500, 'offline', 'request failure'] as const;
function failureFor(kind: typeof failures[number]) {
    if (kind === 'offline') return new AxiosError('Network Error', 'ERR_NETWORK');
    if (kind === 'request failure') return new Error('Synthetic request failed');
    return requestFailure(kind);
}
function failureText(kind: typeof failures[number]) {
    return typeof kind === 'number' ? String(kind) : 'Check your connection';
}
function setup(page: ReactElement, permissions = cataloguePermissions) {
    const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
    clients.push(client);
    render(<AuthContext.Provider value={authenticated(permissions)}><MemoryRouter><QueryClientProvider client={client}>{page}</QueryClientProvider></MemoryRouter></AuthContext.Provider>);
    return client;
}
beforeEach(() => {
    vi.resetAllMocks();
    suppliersRequest.mockResolvedValue({ status: 200, data: supplierResponse });
    httpGet.mockImplementation(async (path) => {
        if (path === '/inventory/suppliers') return suppliersRequest();
        if (path === '/inventory/products') return { status: 200, data: { success: true, data: { data: [product], total: 1, page: 1, limit: 50 } } };
        if (path === '/tenants/me/plan') return { status: 200, data: { success: true, data: { plan: 'free', features: [] } } };
        throw new Error(`Unexpected synthetic API request: ${path}`);
    });
});
afterEach(() => { cleanup(); vi.restoreAllMocks(); clients.splice(0).forEach((client) => client.clear()); });

describe('supplier write acknowledgements through the existing form', () => {
    const draft = {
        name: 'New Vendor', contactName: null, phone: null, address: null, email: '',
        deliveryReliability: null, defectRate: null,
    };
    async function addDraft() {
        const client = setup(<SupplierListPage />, ['read:suppliers', 'create:suppliers']);
        const invalidate = vi.spyOn(client, 'invalidateQueries');
        expect(await screen.findByRole('button', { name: 'Edit' })).toBeDisabled();
        fireEvent.click(screen.getByRole('button', { name: 'Add Supplier' }));
        const modal = screen.getByRole('heading', { name: 'Add Supplier' }).parentElement!;
        const name = modal.querySelector<HTMLInputElement>('input[required]')!;
        fireEvent.change(name, { target: { value: '  New Vendor  ' } });
        fireEvent.click(screen.getByRole('button', { name: 'Create Supplier' }));
        return { invalidate, name };
    }
    it('confirms a single exact 201 reply and refreshes the supplier list', async () => {
        let acknowledge!: (response: { status: number; data: ApiSuccess<unknown> }) => void;
        httpPost.mockReturnValueOnce(new Promise(resolve => { acknowledge = resolve; }));
        const { invalidate, name } = await addDraft();
        expect(screen.getByRole('button', { name: 'Saving...' })).toBeDisabled();
        fireEvent.submit(name.closest('form')!);
        expect(httpPost).toHaveBeenCalledTimes(1);
        expect(invalidate).not.toHaveBeenCalled();
        await act(async () => acknowledge({ status: 201, data: { success: true, data: { id: 'new', ...draft } } }));
        await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['inventory', 'suppliers'] }));
        expect(httpPost).toHaveBeenCalledWith('/inventory/suppliers', draft, { _retry: true, timeout: 15000 });
        expect(httpPost).toHaveBeenCalledTimes(1);
        expect(httpPut).not.toHaveBeenCalled();
        expect(screen.queryByRole('heading', { name: 'Add Supplier' })).not.toBeInTheDocument();
    });
    it.each([
        { status: 200, patch: {} }, { status: 202, patch: {} }, { status: 204, patch: {} },
        { status: 201, patch: { name: 'Unrelated response' } },
        { status: 201, patch: { deliveryReliability: 0 } },
        { status: 201, patch: { schemaVersion: 2 } },
    ])('leaves the draft unconfirmed for HTTP $status and response changes $patch', async ({ status, patch }) => {
        const notice = vi.spyOn(window, 'alert').mockImplementation(() => {});
        httpPost.mockResolvedValueOnce({ status, data: { success: true, data: { id: 'new', ...draft, ...patch } } });
        const { invalidate, name } = await addDraft();
        await waitFor(() => expect(notice).toHaveBeenCalledWith('無法確認儲存結果，請先重新查詢供應商，避免重複建立。'));
        expect(name).toHaveValue('  New Vendor  ');
        expect(screen.getByRole('heading', { name: 'Add Supplier' })).toBeVisible();
        expect(httpPost).toHaveBeenCalledTimes(1);
        expect(httpPut).not.toHaveBeenCalled();
        expect(invalidate).not.toHaveBeenCalled();
    });
});

describe('supplier list contract and consumers', () => {
    it('unwraps a real success envelope to Supplier[] at the client boundary', async () => {
        expectTypeOf<ReturnType<typeof inventoryApi.getSuppliers>>().toEqualTypeOf<Promise<Supplier[]>>();
        expect(await inventoryApi.getSuppliers()).toEqual([supplier]);
    });

    it.each([202, 204])('does not confirm an empty supplier list from HTTP %s', async status => {
        suppliersRequest.mockResolvedValueOnce({ status, data: { success: true, data: [] } });
        setup(<SupplierListPage />);
        expect(await screen.findByRole('alert')).toHaveTextContent('讀取失敗');
        expect(screen.queryByText('No suppliers found')).not.toBeInTheDocument();
        expect(httpPost).not.toHaveBeenCalled();
        expect(httpPut).not.toHaveBeenCalled();
    });

    it('returns a genuine successful empty supplier array', async () => {
        suppliersRequest.mockResolvedValueOnce({ status: 200, data: { success: true, data: [] } });
        expect(await inventoryApi.getSuppliers()).toEqual([]);
    });

    it.each(failures)('propagates the client %s failure rather than returning an empty array', async (kind) => {
        const error = failureFor(kind);
        suppliersRequest.mockRejectedValueOnce(error);
        await expect(inventoryApi.getSuppliers()).rejects.toBe(error);
    });

    it('shows the returned supplier in new and existing product options', async () => {
        setup(<ProductListPage />);
        await screen.findByText(product.name);
        fireEvent.click(screen.getByRole('button', { name: '新增商品' }));
        expect(await screen.findByRole('option', { name: supplier.name })).toHaveValue(supplier.id);
        fireEvent.click(screen.getByRole('button', { name: 'Cancel' }));
        if (screen.queryByRole('button', { name: /^商品操作 / })) {
            fireEvent.click(screen.getAllByRole('button', { name: /^商品操作 / })[0]);
            fireEvent.click(screen.getByRole('button', { name: '編輯' }));
        } else fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        expect(await screen.findByRole('option', { name: supplier.name })).toHaveValue(supplier.id);
        expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue(supplier.id);
    });

    it('creates a product once with the selected supplier after an HTTP 201 acknowledgement', async () => {
        const row = { ...product, id: 'new-product', sku: 'SYNTHETIC-NEW', name: 'New Draft Product', safetyStock: 10 };
        httpPost.mockResolvedValue({ status: 201, data: { success: true, data: row } });
        const client = setup(<ProductListPage />);
        const invalidate = vi.spyOn(client, 'invalidateQueries');
        await screen.findByText(product.name);
        fireEvent.click(screen.getByRole('button', { name: '新增商品' }));
        await screen.findByRole('option', { name: supplier.name });
        fireEvent.change(screen.getByLabelText('SKU'), { target: { value: row.sku } });
        fireEvent.change(screen.getByLabelText('Name'), { target: { value: row.name } });
        fireEvent.change(screen.getByLabelText('Cost Price'), { target: { value: '10' } });
        fireEvent.change(screen.getByLabelText('Retail Price'), { target: { value: '20' } });
        fireEvent.change(screen.getByRole('combobox', { name: 'Supplier' }), { target: { value: supplier.id } });
        fireEvent.click(screen.getByRole('button', { name: 'Create Product' }));
        await waitFor(() => expect(invalidate).toHaveBeenCalledWith({ queryKey: ['inventory', 'products'] }));
        expect(httpPost).toHaveBeenCalledTimes(1);
        expect(httpPost).toHaveBeenCalledWith('/inventory/products', expect.objectContaining({
            sku: row.sku, name: row.name, costPrice: 10, retailPrice: 20, safetyStock: 10, supplierId: supplier.id,
        }), { _retry: true, timeout: 15000 });
        expect(httpPost.mock.calls[0][1]).not.toHaveProperty('stockQuantity');
        expect(httpPut).not.toHaveBeenCalled();
        expect(screen.queryByRole('heading', { name: 'Add Product' })).not.toBeInTheDocument();
    });

    it.each([{ id: 'other' }, { costPrice: '10.0001' }, { name: 'Prior name' }, { payloadVersion: 2 }])(
        'keeps a product edit unconfirmed when the receipt changes %j', async patch => {
            const notice = vi.spyOn(window, 'alert').mockImplementation(() => {});
            httpPut.mockResolvedValueOnce({ status: 200, data: { success: true, data: { ...product, name: 'Draft Product', ...patch } } });
            const client = setup(<ProductListPage />);
            const invalidate = vi.spyOn(client, 'invalidateQueries');
            fireEvent.click(await screen.findByRole('button', { name: '商品操作 Synthetic Product' }));
            fireEvent.click(screen.getByRole('button', { name: '編輯' }));
            fireEvent.change(screen.getByLabelText('Name'), { target: { value: 'Draft Product' } });
            fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
            await waitFor(() => expect(notice).toHaveBeenCalledWith('商品變更結果未確認。請核對商品代碼及修改內容，勿重送。'));
            expect(screen.getByLabelText('Name')).toHaveValue('Draft Product');
            expect(screen.getByRole('button', { name: 'Save Changes' })).toBeDisabled();
            fireEvent.submit(screen.getByLabelText('Name').closest('form')!);
            expect(httpPut).toHaveBeenCalledTimes(1);
            expect(httpPost).not.toHaveBeenCalled();
            expect(invalidate).not.toHaveBeenCalled();
        },
    );

    it('shows the returned supplier in the supplier table', async () => {
        setup(<SupplierListPage />);
        expect(await screen.findByText(supplier.name)).toBeInTheDocument();
        expect(screen.queryByText('No suppliers found')).not.toBeInTheDocument();
    });

    it.each(failures)('keeps the original supplier visible and saved through %s and a non-submitting retry', async (kind) => {
        suppliersRequest.mockRejectedValueOnce(failureFor(kind));
        httpPut.mockResolvedValue({ status: 200, data: { success: true, data: { ...product, name: 'Draft Product' } } });
        setup(<ProductListPage />);
        await screen.findByText(product.name);
        if (screen.queryByRole('button', { name: /^商品操作 / })) {
            fireEvent.click(screen.getAllByRole('button', { name: /^商品操作 / })[0]);
            fireEvent.click(screen.getByRole('button', { name: '編輯' }));
        } else fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue(supplier.id);
        expect(await screen.findByRole('alert')).toHaveTextContent(failureText(kind));
        expect(screen.queryByText('No suppliers found')).not.toBeInTheDocument();
        fireEvent.change(screen.getByDisplayValue(product.name), { target: { value: 'Draft Product' } });
        const other: Supplier = { id: 'synthetic-other', name: 'Another Supplier' };
        suppliersRequest.mockResolvedValueOnce({ status: 200, data: { success: true, data: [other, supplier] } });
        fireEvent.click(screen.getByRole('button', { name: 'Retry suppliers' }));
        expect(httpPost).not.toHaveBeenCalled();
        expect(httpPut).not.toHaveBeenCalled();
        expect(await screen.findByRole('option', { name: supplier.name })).toHaveValue(supplier.id);
        expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue(supplier.id);
        expect(screen.getByDisplayValue('Draft Product')).toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        await waitFor(() => expect(httpPut).toHaveBeenCalledWith(`/inventory/products/${product.id}`,
            expect.objectContaining({ supplierId: supplier.id, name: 'Draft Product' }), { _retry: true, timeout: 15000 }));
        await waitFor(() => expect(screen.queryByRole('heading', { name: 'Edit Product' })).not.toBeInTheDocument());
        expect(httpPut).toHaveBeenCalledTimes(1);
    });

    it.each(failures)('shows the supplier %s error and recovers the table on retry', async (kind) => {
        suppliersRequest.mockRejectedValueOnce(failureFor(kind));
        setup(<SupplierListPage />);
        expect(await screen.findByRole('alert')).toHaveTextContent(kind === 403 ? '存取被拒絕' : '讀取失敗');
        expect(screen.queryByText('No suppliers found')).not.toBeInTheDocument();
        expect(screen.queryByText('0 active suppliers')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: '重試供應商清單' }));
        expect(await screen.findByText(supplier.name)).toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        expect(httpPost).not.toHaveBeenCalled();
        expect(httpPut).not.toHaveBeenCalled();
    });

    it.each(['products', 'suppliers'])('distinguishes %s loading from successful empty', async (page) => {
        let resolve!: (response: { status: number; data: ApiSuccess<Supplier[]> }) => void;
        suppliersRequest.mockReturnValueOnce(new Promise((res) => { resolve = res; }));
        setup(page === 'products' ? <ProductListPage /> : <SupplierListPage />);
        if (page === 'products') {
            await screen.findByText(product.name);
            fireEvent.click(screen.getByRole('button', { name: '新增商品' }));
        }
        expect(screen.getByText('Loading suppliers...', { selector: '[role="status"]' })).toBeInTheDocument();
        expect(screen.queryByText('No suppliers found')).not.toBeInTheDocument();
        if (page === 'products') expect(screen.getByRole('combobox', { name: 'Supplier' })).toBeDisabled();
        await act(async () => { resolve({ status: 200, data: { success: true, data: [] } }); });
        expect(await screen.findByText('No suppliers found')).toBeInTheDocument();
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        if (page === 'products') {
            expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue('');
            expect(screen.getByRole('combobox', { name: 'Supplier' })).toBeEnabled();
        }
    });

    it.each(failures)('keeps a valid new-product draft through %s and retry without choosing the first supplier', async (kind) => {
        suppliersRequest.mockRejectedValueOnce(failureFor(kind));
        httpPost.mockResolvedValue({ status: 201, data: { success: true, data: {
            ...product, id: 'new-product', name: 'New Draft Product', sku: 'SYNTHETIC-NEW',
            costPrice: '0', retailPrice: '0', safetyStock: 10, supplier: null, supplierId: null,
        } } });
        setup(<ProductListPage />);
        await screen.findByText(product.name);
        fireEvent.click(screen.getByRole('button', { name: '新增商品' }));
        const sku = screen.getByLabelText('SKU');
        const name = screen.getByLabelText('Name');
        fireEvent.change(sku, { target: { value: 'SYNTHETIC-NEW' } });
        fireEvent.change(name, { target: { value: 'New Draft Product' } });
        expect(await screen.findByRole('alert')).toHaveTextContent(failureText(kind));
        expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue('');
        expect(screen.queryByText('No suppliers found')).not.toBeInTheDocument();
        fireEvent.click(screen.getByRole('button', { name: 'Retry suppliers' }));
        expect(await screen.findByRole('option', { name: supplier.name })).toHaveValue(supplier.id);
        expect(httpPost).not.toHaveBeenCalled();
        expect(httpPut).not.toHaveBeenCalled();
        expect(screen.getByRole('heading', { name: 'Add Product' })).toBeInTheDocument();
        expect(sku).toHaveValue('SYNTHETIC-NEW');
        expect(name).toHaveValue('New Draft Product');
        expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue('');
    });

    it.each(failures)('saves the original supplierId while the supplier %s error remains', async (kind) => {
        suppliersRequest.mockRejectedValueOnce(failureFor(kind));
        httpPut.mockResolvedValue({ status: 200, data: { success: true, data: product } });
        setup(<ProductListPage />);
        await screen.findByText(product.name);
        if (screen.queryByRole('button', { name: /^商品操作 / })) {
            fireEvent.click(screen.getAllByRole('button', { name: /^商品操作 / })[0]);
            fireEvent.click(screen.getByRole('button', { name: '編輯' }));
        } else fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        await screen.findByRole('alert');
        expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue(supplier.id);
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        await waitFor(() => expect(httpPut).toHaveBeenCalledWith(`/inventory/products/${product.id}`,
            expect.objectContaining({ supplierId: supplier.id }), { _retry: true, timeout: 15000 }));
        await waitFor(() => expect(screen.queryByRole('heading', { name: 'Edit Product' })).not.toBeInTheDocument());
        expect(httpPut).toHaveBeenCalledTimes(1);
        expect(httpPost).not.toHaveBeenCalled();
    });

    it('keeps and saves the existing supplier when the successful list is empty', async () => {
        suppliersRequest.mockResolvedValueOnce({ status: 200, data: { success: true, data: [] } });
        httpPut.mockResolvedValue({ status: 200, data: { success: true, data: product } });
        setup(<ProductListPage />);
        await screen.findByText(product.name);
        if (screen.queryByRole('button', { name: /^商品操作 / })) {
            fireEvent.click(screen.getAllByRole('button', { name: /^商品操作 / })[0]);
            fireEvent.click(screen.getByRole('button', { name: '編輯' }));
        } else fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        await screen.findByText('No suppliers found');
        expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue(supplier.id);
        expect(screen.getByRole('option', { name: `${supplier.name} (current selection)` })).toHaveValue(supplier.id);
        fireEvent.click(screen.getByRole('button', { name: 'Save Changes' }));
        await waitFor(() => expect(httpPut).toHaveBeenCalledWith(`/inventory/products/${product.id}`,
            expect.objectContaining({ supplierId: supplier.id }), { _retry: true, timeout: 15000 }));
        await waitFor(() => expect(screen.queryByRole('heading', { name: 'Edit Product' })).not.toBeInTheDocument());
        expect(httpPut).toHaveBeenCalledTimes(1);
    });

    it('preserves the current selection and edited draft through a failed background refetch and retry', async () => {
        const other: Supplier = { id: 'synthetic-other', name: 'Another Supplier' };
        suppliersRequest.mockResolvedValueOnce({ status: 200, data: { success: true, data: [supplier, other] } });
        const client = setup(<ProductListPage />);
        await screen.findByText(product.name);
        if (screen.queryByRole('button', { name: /^商品操作 / })) {
            fireEvent.click(screen.getAllByRole('button', { name: /^商品操作 / })[0]);
            fireEvent.click(screen.getByRole('button', { name: '編輯' }));
        } else fireEvent.click(screen.getByRole('button', { name: 'Edit' }));
        await screen.findByRole('option', { name: other.name });
        fireEvent.change(screen.getByRole('combobox', { name: 'Supplier' }), { target: { value: other.id } });
        fireEvent.change(screen.getByDisplayValue(product.name), { target: { value: 'Changed Draft' } });
        suppliersRequest.mockRejectedValueOnce(requestFailure(500));
        await act(async () => { await client.invalidateQueries({ queryKey: ['inventory', 'suppliers'] }); });
        expect(await screen.findByRole('alert')).toHaveTextContent('500');
        expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue(other.id);
        expect(screen.getByDisplayValue('Changed Draft')).toBeInTheDocument();
        // Recovery no longer includes the chosen supplier: keep its ID, never silently replace it.
        fireEvent.click(screen.getByRole('button', { name: 'Retry suppliers' }));
        await waitFor(() => expect(screen.queryByRole('alert')).not.toBeInTheDocument());
        expect(screen.getByRole('combobox', { name: 'Supplier' })).toHaveValue(other.id);
        expect(screen.getByDisplayValue('Changed Draft')).toBeInTheDocument();
        expect(httpPost).not.toHaveBeenCalled();
        expect(httpPut).not.toHaveBeenCalled();
    });

    it.each(['products', 'suppliers'])('does not turn a failed %s refetch into successful-empty state', async (page) => {
        suppliersRequest.mockResolvedValueOnce({ status: 200, data: { success: true, data: [] } });
        const client = setup(page === 'products' ? <ProductListPage /> : <SupplierListPage />);
        if (page === 'products') {
            await screen.findByText(product.name);
            fireEvent.click(screen.getByRole('button', { name: '新增商品' }));
        }
        await screen.findByText('No suppliers found');
        suppliersRequest.mockRejectedValueOnce(requestFailure(500));
        await act(async () => { await client.invalidateQueries({ queryKey: ['inventory', 'suppliers'] }); });
        expect(await screen.findByRole('alert')).toHaveTextContent(page === 'products' ? '500' : '更新失敗');
        expect(screen.queryByText('No suppliers found')).not.toBeInTheDocument();
    });

    it('retains cached supplier rows with an explicit failed-refresh state', async () => {
        const client = setup(<SupplierListPage />);
        await screen.findByText(supplier.name);
        suppliersRequest.mockRejectedValueOnce(new AxiosError('Network Error', 'ERR_NETWORK'));
        await act(async () => { await client.invalidateQueries({ queryKey: ['inventory', 'suppliers'] }); });
        expect(await screen.findByRole('alert')).toHaveTextContent('更新失敗');
        expect(screen.getByText(supplier.name)).toBeInTheDocument();
        expect(screen.getByText('Last loaded: 1 suppliers')).toBeInTheDocument();
        expect(screen.queryByText('No suppliers found')).not.toBeInTheDocument();
    });
});

