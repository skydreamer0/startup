import '@testing-library/jest-dom/vitest';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { Link, MemoryRouter, Route, Routes } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AuthContext, type AuthContextType } from '../../hooks/authContext';
import { advanceAuthGeneration } from '../../api/authSession';
import CustomerDetailPage from './CustomerDetailPage';

const http = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../../api/client', () => ({ default: http }));
const when = '2026-12-01T01:02:03.000Z';
const body = { type: 'STORE_VISIT', content: 'Synthetic draft' };
const note = { ...body, id: 'note', customerId: 'A', tenantId: 'tenant', interactedAt: when, createdAt: when };
const detail = (id: string, interactions: (typeof note)[] = []) => ({
    id, tenantId: 'tenant', name: 'Synthetic ' + id, phone: null, lineUid: null, gender: null,
    birthday: null, totalSpent: 0, purchaseCount: 0, lastInteractionDate: interactions.length ? when : null,
    lastPurchaseDate: null, createdAt: when, updatedAt: when, tags: [], interactions,
});
const ok = (data: unknown, status = 200) => ({ status, data: { success: true, data } });
let client: QueryClient;
function view(actor = 'editor', permissions = ['read:crm', 'manage:crm']) {
    const auth: AuthContextType = {
        user: { id: actor, email: 'synthetic@example.invalid', fullName: 'Synthetic reader', roles: [], permissions },
        loading: false, login: vi.fn(), logout: vi.fn(), demoLogin: vi.fn(),
        hasPermission: name => permissions.includes(name),
    };
    return <AuthContext.Provider value={auth}><QueryClientProvider client={client}>
        <MemoryRouter initialEntries={['/crm/A']}>
            <Link to="/crm/B">Next customer</Link>
            <Routes><Route path="/crm/:id" element={<CustomerDetailPage />} /></Routes>
        </MemoryRouter>
    </QueryClientProvider></AuthContext.Provider>;
}
const input = () => screen.getByRole('textbox', { name: '互動內容' });
const submit = () => screen.getByRole('button', { name: 'Log Note' });
const retry = () => screen.getByRole('button', { name: '重新查詢' });
async function send() {
    const content = await screen.findByRole('textbox', { name: '互動內容' });
    fireEvent.change(content, { target: { value: body.content } });
    fireEvent.click(submit());
    expect(http.post.mock.calls).toEqual([['/crm/customers/A/interactions', body, { _retry: true, timeout: 15000 }]]);
}
function pendingWrite() {
    let resolve!: (value: unknown) => void;
    http.post.mockReturnValueOnce(new Promise(done => { resolve = done; }));
    return (row: unknown) => resolve(ok(row, 201));
}
beforeEach(() => {
    vi.resetAllMocks();
    client = new QueryClient({ defaultOptions: { queries: { retry: false, gcTime: 0 } } });
    http.get.mockImplementation(async (url: string) => {
        if (url === '/crm/customers/A') return ok(detail('A'));
        if (url === '/crm/customers/B') return ok(detail('B'));
        throw new Error('Unexpected path');
    });
});
afterEach(() => { cleanup(); client.clear(); });

describe('customer interaction receipt and manual review', () => {
    it('freezes the submitted draft through a confirmed 201 and refreshes exactly once', async () => {
        const finish = pendingWrite();
        render(view());
        await send();
        expect(input()).toBeDisabled();
        expect(screen.getByRole('combobox', { name: '互動類型' })).toBeDisabled();
        fireEvent.submit(input().closest('form')!);
        expect(http.post).toHaveBeenCalledTimes(1);
        http.get.mockResolvedValueOnce(ok(detail('A', [note])));
        await act(async () => { finish(note); });
        expect(await screen.findByText(note.content)).toBeVisible();
        expect(input()).toHaveValue('');
        expect(submit()).toBeDisabled();
        expect(http.get).toHaveBeenCalledTimes(2);
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('never displays a different tenant after a confirmed write and does not recreate a cleared draft', async () => {
        const finish = pendingWrite();
        render(view());
        await send();
        http.get.mockResolvedValueOnce(ok({ ...detail('A'), tenantId: 'other', name: 'Wrong scope' }));
        await act(async () => { finish(note); });
        expect(await screen.findByRole('alert')).toHaveTextContent('無法確認顧客明細');
        expect(screen.queryByText('Wrong scope')).not.toBeInTheDocument();
        fireEvent.click(retry());
        expect(await screen.findByRole('textbox', { name: '互動內容' })).toHaveValue('');
        expect(screen.queryByText(/已查回互動紀錄/)).not.toBeInTheDocument();
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it('keeps a lost receipt frozen after a matching history read until the operator explicitly reconciles', async () => {
        http.post.mockRejectedValueOnce(new Error('Lost reply'));
        render(view());
        await send();
        expect(await screen.findByRole('alert')).toHaveTextContent('無法確認寫入結果');
        expect(input()).toHaveValue(body.content);
        expect(input()).toBeDisabled();
        expect(submit()).toBeDisabled();
        expect(http.get).toHaveBeenCalledTimes(1);
        fireEvent.submit(input().closest('form')!);
        http.get.mockResolvedValueOnce(ok(detail('A', [note])));
        fireEvent.click(retry());
        const clear = await screen.findByRole('button', { name: /已核對，清除本次草稿/ });
        expect(screen.getByText(note.content)).toBeVisible();
        expect(input()).toBeDisabled();
        fireEvent.submit(input().closest('form')!);
        expect(http.post).toHaveBeenCalledTimes(1);
        fireEvent.click(clear);
        expect(input()).toHaveValue('');
        expect(input()).toBeEnabled();
        expect(submit()).toBeDisabled();
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it.each(['status', 'tenant', 'customer', 'content'])('does not treat a mismatched %s as confirmation', async issue => {
        const response = { ...note, ...(issue === 'tenant' && { tenantId: 'other' }),
            ...(issue === 'customer' && { customerId: 'B' }), ...(issue === 'content' && { content: 'different' }) };
        http.post.mockResolvedValueOnce(ok(response, issue === 'status' ? 202 : 201));
        render(view());
        await send();
        expect(await screen.findByRole('alert')).toHaveTextContent('無法確認寫入結果');
        expect(input()).toHaveValue(body.content);
        expect(submit()).toBeDisabled();
        expect(http.get).toHaveBeenCalledTimes(1);
    });

    it('requires a same-tenant read after a denial and failed retries before the original may be edited', async () => {
        http.post.mockRejectedValueOnce(new Error('Unknown'));
        render(view());
        await send();
        await screen.findByRole('alert');
        http.get.mockRejectedValueOnce({ response: { status: 403 } });
        fireEvent.click(retry());
        await screen.findByText(/無法確認顧客明細/);
        expect(screen.queryByText('Synthetic A')).not.toBeInTheDocument();
        expect(screen.queryByDisplayValue(body.content)).not.toBeInTheDocument();
        http.get.mockRejectedValueOnce(new Error('Offline'));
        fireEvent.click(retry());
        await waitFor(() => expect(http.get).toHaveBeenCalledTimes(3));
        await waitFor(() => expect(retry()).toBeEnabled());
        expect(screen.queryByText('Synthetic A')).not.toBeInTheDocument();
        http.get.mockResolvedValueOnce(ok({ ...detail('A'), tenantId: 'other', name: 'Wrong scope' }));
        fireEvent.click(retry());
        await waitFor(() => expect(http.get).toHaveBeenCalledTimes(4));
        await waitFor(() => expect(retry()).toBeEnabled());
        expect(screen.queryByText('Wrong scope')).not.toBeInTheDocument();
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        fireEvent.click(retry());
        const resume = await screen.findByRole('button', { name: /已確認未登記，返回編輯/ });
        expect(input()).toHaveValue(body.content);
        expect(submit()).toBeDisabled();
        fireEvent.click(resume);
        expect(input()).toHaveValue(body.content);
        expect(submit()).toBeEnabled();
        expect(http.post).toHaveBeenCalledTimes(1);
    });

    it.each(['actor', 'generation', 'customer', 'grant'])('drops old form state and late replies on change of %s', async change => {
        const finish = pendingWrite();
        const page = render(view());
        await send();
        if (change === 'customer') fireEvent.click(screen.getByRole('link', { name: 'Next customer' }));
        else if (change === 'generation') act(() => { advanceAuthGeneration(); });
        else page.rerender(change === 'grant' ? view('editor', ['read:crm']) : view('next'));
        await waitFor(() => expect(http.get).toHaveBeenCalledTimes(2));
        await screen.findByText(change === 'customer' ? 'Synthetic B' : 'Synthetic A');
        expect(screen.queryByDisplayValue(body.content)).not.toBeInTheDocument();
        if (change === 'grant') expect(screen.queryByText('Log New Interaction')).not.toBeInTheDocument();
        else fireEvent.change(input(), { target: { value: 'Current draft' } });
        await act(async () => { finish(note); });
        expect(http.get).toHaveBeenCalledTimes(2);
        expect(screen.queryByRole('alert')).not.toBeInTheDocument();
        if (change !== 'grant') expect(input()).toHaveValue('Current draft');
        page.rerender(view('editor', []));
        expect(screen.getByRole('alert')).toHaveTextContent('無法讀取顧客資料');
        expect(screen.queryByRole('textbox')).not.toBeInTheDocument();
        expect(http.get).toHaveBeenCalledTimes(2);
    });
});
