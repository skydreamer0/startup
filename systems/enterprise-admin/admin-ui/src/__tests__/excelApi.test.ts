import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { excelApi } from '../api/excel';

const { get, post, saveBlob } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn(), saveBlob: vi.fn() }));
vi.mock('../api/requestLifecycle', () => ({ saveBlob }));
vi.mock('../api/client', () => ({ default: { get, post } }));

describe('excelApi exports', () => {
    beforeEach(() => {
        vi.resetAllMocks();
        vi.useFakeTimers();
        vi.setSystemTime(new Date('2026-06-03T10:00:00.000Z'));
    });
    afterEach(() => vi.useRealTimers());

    it('downloads exactly the requested workbook through each admin route', async () => {
        const data = new Blob(['synthetic'], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        for (const name of ['products','orders','customers','inventory']) {
            get.mockResolvedValueOnce({ status: 200, data, headers: { 'x-pharmacy-projection': 'v1.' + name + '.xlsx' } });
        }
        await excelApi.exportProducts();
        await excelApi.exportOrders('2026-06-01', '2026-06-03');
        await excelApi.exportCustomers();
        await excelApi.exportInventory();
        expect(get.mock.calls).toEqual([
            ['/excel/export/products', { responseType: 'blob' }],
            ['/excel/export/orders', { responseType: 'blob', params: { from: '2026-06-01', to: '2026-06-03' } }],
            ['/excel/export/customers', { responseType: 'blob' }],
            ['/excel/export/inventory', { responseType: 'blob' }],
        ]);
        expect(saveBlob.mock.calls).toEqual(['products','orders','customers','inventory']
            .map(name => [data, name + '-2026-06-03.xlsx']));
    });
    it('does not save an unmarked legacy response or a file from a different permission projection', async () => {
        const data = new Blob(['synthetic'], { type: 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet' });
        for (const value of [undefined, 'v1.products.xlsx', 'v1.orders.csv', 'v2.orders.xlsx']) {
            get.mockResolvedValueOnce({ status: 200, data, headers: { 'x-pharmacy-projection': value } });
            await expect(excelApi.exportOrders()).rejects.toThrow('欄位權限');
        }
        expect(saveBlob).not.toHaveBeenCalled();
    });
    it('does not save an error envelope, a partial file or a login page as a workbook', async () => {
        for (const status of [200, 206]) {
            get.mockResolvedValueOnce({ status, headers: { 'x-pharmacy-projection': 'v1.inventory.xlsx' }, data: new Blob(['{}'], { type: 'application/json' }) });
            await expect(excelApi.exportInventory()).rejects.toThrow();
        }
        get.mockResolvedValueOnce({ status: 200, headers: { 'x-pharmacy-projection': 'v1.customers.xlsx' }, data: new Blob(['signin'], { type: 'text/html' }) });
        await expect(excelApi.exportCustomers()).rejects.toThrow();
        expect(saveBlob).not.toHaveBeenCalled();
    });
    it('rejects invalid date ranges before a request and never refresh-replays a workbook confirmation', async () => {
        expect(() => excelApi.exportOrders('2025-02-29','2025-03-01')).toThrow();
        expect(() => excelApi.exportOrders('2026-05-02','2026-05-01')).toThrow();
        expect(get).not.toHaveBeenCalled();
        post.mockRejectedValueOnce(new Error('interrupted'));
        await expect(excelApi.confirmImportProducts(new File(['file'], 'test.xlsx'), 'preview')).rejects.toThrow();
        expect(post).toHaveBeenCalledExactlyOnceWith('/excel/import/products/confirm', expect.any(FormData),
            expect.objectContaining({ _retry: true }));
    });
});
