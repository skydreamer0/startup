import { catalogFiles } from '../../platform/access/catalog-files';
import { releaseFile } from '../../platform/access/file-release';
import { exportProjection, exportProjectionHeader, type ExportSubject, importedResponse, previewResponse } from '../../kernel/v1/catalog.generated';
import { Request, Response, NextFunction } from 'express';
import { ExcelService } from './excel.service';
import { AppError } from '../../lib/errors';

const XLSX_MIME = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

function sendBuffer(res: Response, buffer: Buffer, subject: ExportSubject) {
    const filename = subject + '-' + todayStamp() + '.xlsx';
    res.setHeader(exportProjectionHeader, exportProjection(subject, 'xlsx'));
    res.setHeader('Access-Control-Expose-Headers', exportProjectionHeader);
    res.setHeader('Cache-Control', 'private, no-store');
    res.setHeader('Content-Type', XLSX_MIME);
    res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
    res.setHeader('Content-Length', String(buffer.length));
    res.end(buffer);
}

function todayStamp(): string {
    return new Date().toISOString().slice(0, 10);
}

export class ExcelController {
    static async exportProducts(_req: Request, res: Response, next: NextFunction) {
        try {
            const buf = await releaseFile(catalogFiles.productsXlsx, grants => ExcelService.exportProducts(grants));
            sendBuffer(res, buf, 'products');
        } catch (err) {
            next(err);
        }
    }

    static async exportCustomers(_req: Request, res: Response, next: NextFunction) {
        try {
            const buf = await releaseFile(catalogFiles.customersXlsx, () => ExcelService.exportCustomers());
            sendBuffer(res, buf, 'customers');
        } catch (err) {
            next(err);
        }
    }

    static async exportOrders(req: Request, res: Response, next: NextFunction) {
        try {
            const { from, to } = req.validatedQuery as { from?: string; to?: string };
            const buf = await releaseFile(catalogFiles.ordersXlsx, grants => ExcelService.exportOrders(from, to, grants));
            sendBuffer(res, buf, 'orders');
        } catch (err) {
            next(err);
        }
    }

    static async exportInventory(_req: Request, res: Response, next: NextFunction) {
        try {
            const buf = await releaseFile(catalogFiles.inventoryXlsx, grants => ExcelService.exportInventory(grants));
            sendBuffer(res, buf, 'inventory');
        } catch (err) {
            next(err);
        }
    }

    static async previewImportProducts(req: Request, res: Response, next: NextFunction) {
        try {
            if (!req.file) {
                throw new AppError(400, 'No file uploaded (expected field "file")');
            }
            const summary = await ExcelService.previewImport(req.file.buffer);
            res.set('Cache-Control', 'private, no-store').json(previewResponse.parse({ success: true, data: summary }));
        } catch (err) {
            next(err);
        }
    }

    static async confirmImportProducts(req: Request, res: Response, next: NextFunction) {
        try {
            if (!req.file) {
                throw new AppError(400, 'No file uploaded (expected field "file")');
            }
            const previewToken = typeof req.body?.previewToken === 'string' ? req.body.previewToken : '';
            const summary = await ExcelService.importProducts(req.file.buffer, previewToken);
            res.set('Cache-Control', 'private, no-store').json(importedResponse.parse({ success: true, data: summary }));
        } catch (err) {
            next(err);
        }
    }
}
