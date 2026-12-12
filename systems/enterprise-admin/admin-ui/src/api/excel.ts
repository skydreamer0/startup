import { exportProjection, exportProjectionHeader, type ExportSubject, importedResponse, previewResponse, readCatalog, xlsxDateRange } from '../../../packages/contracts/src/v1/catalog';
import {
    exportProductsWorkbookV1, exportCustomersWorkbookV1, exportOrdersWorkbookV1,
    exportInventoryWorkbookV1, previewProductImportV1, confirmProductImportV1,
} from './contract-client.generated';
import { confirmed } from './confirmed';
import { saveBlob } from './requestLifecycle';

const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

async function workbook(response: Promise<{ status: number; data: unknown; headers?: unknown }>, name: ExportSubject) {
    const { data, headers } = confirmed(await response);
    if (!headers || typeof headers !== 'object' || Reflect.get(headers, exportProjectionHeader) !== exportProjection(name, 'xlsx')) {
        throw new Error('無法核對匯出檔的欄位權限版本，請改用支援此格式的系統');
    }
    if (!(data instanceof Blob) || data.size < 1 || data.type.split(';')[0].toLowerCase() !== mime) {
        throw new Error('回應並非可下載的 Excel 工作簿，請重新查詢');
    }
    saveBlob(data, name + '-' + new Date().toISOString().slice(0, 10) + '.xlsx');
}

export const excelApi = {
    exportProducts: () => workbook(exportProductsWorkbookV1({ responseType: 'blob' }), 'products'),
    exportCustomers: () => workbook(exportCustomersWorkbookV1({ responseType: 'blob' }), 'customers'),
    exportOrders: (from?: string, to?: string) => {
        const params = xlsxDateRange.parse({ from, to });
        return workbook(exportOrdersWorkbookV1({ responseType: 'blob', params }), 'orders');
    },
    exportInventory: () => workbook(exportInventoryWorkbookV1({ responseType: 'blob' }), 'inventory'),

    previewImportProducts: async (file: File): Promise<ImportPreview> => {
        const fd = new FormData();
        fd.append('file', file);
        const res = confirmed(await previewProductImportV1(fd, {
            headers: { 'Content-Type': 'multipart/form-data' }, _retry: true,
        }));
        return readCatalog(previewResponse, res.data).data;
    },

    confirmImportProducts: async (file: File, previewToken: string): Promise<ImportSummary> => {
        const fd = new FormData();
        fd.append('file', file);
        fd.append('previewToken', previewToken);
        const res = confirmed(await confirmProductImportV1(fd, {
            headers: { 'Content-Type': 'multipart/form-data' }, _retry: true,
        }));
        return readCatalog(importedResponse, res.data).data;
    },
};

export interface ImportError {
    row: number;
    message: string;
}

export interface ImportSummary {
    created: number;
    updated: number;
    errors: ImportError[];
    warnings: string[];
}

export interface ImportPreview extends ImportSummary {
    previewToken: string;
    fileHash: string;
    normalizedRevision: string;
    expiresAt: number;
}
