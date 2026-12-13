import '@testing-library/jest-dom/vitest';
import { cleanup, fireEvent, render, screen, waitFor, within } from '@testing-library/react';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { afterEach, expect, it, vi } from 'vitest';
import { CatalogTestSession } from './helpers/CatalogTestSession';
import ShiftListPage from '../pages/Shifts/ShiftListPage';

const { create } = vi.hoisted(() => ({ create: vi.fn() }));
vi.mock('../api/shifts', () => ({ shiftsApi: {
    getAll: async () => ({ data: [{ id:'synthetic-shift', staffId:'synthetic-staff',
        openedAt:'2024-02-29T08:00:00Z', openingCash:'0', status:'OPEN' }] }),
} }));
vi.mock('../api/batches', () => ({ settlementsApi: { getAll: async () => ({ data: [] }), create } }));
vi.mock('../pages/Shifts/StoreDayPanel', () => ({ default: () => null }));

afterEach(() => { cleanup(); vi.useRealTimers(); vi.clearAllMocks(); });

it('reads a new Taipei date each open and carries the chosen legacy date as UTC ISO', async () => {
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2024-02-29T15:59:59.999Z'));
    const client = new QueryClient();
    try {
        const view = render(<QueryClientProvider client={client}><CatalogTestSession permissions={['read:shifts', 'manage:shifts']}><ShiftListPage /></CatalogTestSession></QueryClientProvider>);
        await screen.findByRole('button', {name:'交班'});
        fireEvent.click(screen.getByRole('button', {name:'日結報表'}));
        const button = await screen.findByRole('button', {name:'+ 建立日結'});
        await waitFor(() => expect(button).toBeEnabled());
        const open = () => fireEvent.click(button);
        const modal = () => view.container.querySelector<HTMLElement>('.modal-content')!;
        const date = () => modal().querySelector<HTMLInputElement>('input[type=date]')!;
        open();
        expect(date()).toHaveValue('2024-02-29');
        fireEvent.click(within(modal()).getByRole('button', {name:'取消'}));
        vi.setSystemTime(new Date('2024-02-29T16:00:00Z'));
        open();
        expect(date()).toHaveValue('2024-03-01');
        fireEvent.change(date(), {target:{value:'2024-11-03'}});
        fireEvent.change(within(modal()).getByRole('combobox'), {target:{value:'synthetic-shift'}});
        for (const amount of within(modal()).getAllByRole('spinbutton')) {
            fireEvent.change(amount, {target:{value:'0'}});
        }
        fireEvent.click(modal().querySelector<HTMLButtonElement>('button[type=submit]')!);
        await waitFor(() => expect(create).toHaveBeenCalledOnce());
        expect(create).toHaveBeenCalledWith(expect.objectContaining({
            date: '2024-11-03T00:00:00.000Z', shiftId:'synthetic-shift',
        }));
    } finally {
        client.clear();
    }
});
