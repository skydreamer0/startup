import { catalogFiles } from '../../platform/access/catalog-files';
import { releaseFile } from '../../platform/access/file-release';
import { exportProjection, exportProjectionHeader } from '../../kernel/v1/catalog.generated';
import { csvDateRange, csvImportResponse, emptyQuery } from '../../kernel/v1/catalog.generated';
import { AppError } from '../../lib/errors';
import { Request, Response, NextFunction } from 'express';
import { CsvService } from './csv.service';
import { importProductMetadata } from './import-product-metadata';
import { requireTenantId } from '../../lib/tenant.context';

export class CsvController {
  static async exportProducts(req: Request, res: Response, next: NextFunction) {
    try {
      if (!emptyQuery.safeParse(req.query).success) throw new AppError(400, 'Invalid export request');
      const csv = await releaseFile(catalogFiles.productsCsv, grants => CsvService.exportProducts(grants));
      const filename = `products-${new Date().toISOString().slice(0, 10)}.csv`;
      res.setHeader(exportProjectionHeader, exportProjection('products', 'csv'));
      res.setHeader('Access-Control-Expose-Headers', exportProjectionHeader);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send('﻿' + csv); // BOM for Excel UTF-8
    } catch (err) {
      next(err);
    }
  }

  static async importProducts(req: Request, res: Response, next: NextFunction) {
    try {
      if (!req.file) {
        return res.status(400).json({
          success: false,
          error: { code: 'NO_FILE', message: '請上傳 CSV 檔案' },
        });
      }
      const csvContent = req.file.buffer.toString('utf-8').replace(/^\uFEFF/, '');
      const { valid, errors } = await CsvService.parseProductImportCsv(csvContent);

      if (errors.length > 0) {
        return res.status(422).json({
          success: false,
          error: { code: 'CSV_VALIDATION_ERROR', message: errors.join('; ') },
        });
      }

      requireTenantId();
      let created = 0;
      let skipped = 0;

      for (const row of valid) {
        const result = await importProductMetadata(row, 'skip');
        if (result === 'created') created++;
        else skipped++;
      }

      return res.set('Cache-Control', 'private, no-store').json(csvImportResponse.parse({ success: true, data: { created, skipped, errors: [], warnings: ['CSV 僅匯入商品資料，不匯入庫存數量；新商品從零庫存開始，請另行登記批次進貨。'] } }));
    } catch (err) {
      next(err);
    }
  }

  static async exportOrders(req: Request, res: Response, next: NextFunction) {
    try {
      const range = csvDateRange.safeParse(req.query);
      if (!range.success) throw new AppError(400, 'Invalid export date range');
      const { start, end } = range.data;
      const startDate = start ? new Date(start) : undefined;
      const endDate = end ? new Date(end) : undefined;
      const csv = await releaseFile(catalogFiles.ordersCsv, grants => CsvService.exportOrders(startDate, endDate, grants));
      const filename = `orders-${new Date().toISOString().slice(0, 10)}.csv`;
      res.setHeader(exportProjectionHeader, exportProjection('orders', 'csv'));
      res.setHeader('Access-Control-Expose-Headers', exportProjectionHeader);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send('﻿' + csv);
    } catch (err) {
      next(err);
    }
  }

  static async exportCustomers(req: Request, res: Response, next: NextFunction) {
    try {
      if (!emptyQuery.safeParse(req.query).success) throw new AppError(400, 'Invalid export request');
      const csv = await releaseFile(catalogFiles.customersCsv, () => CsvService.exportCustomers());
      const filename = `customers-${new Date().toISOString().slice(0, 10)}.csv`;
      res.setHeader(exportProjectionHeader, exportProjection('customers', 'csv'));
      res.setHeader('Access-Control-Expose-Headers', exportProjectionHeader);
      res.setHeader('Cache-Control', 'private, no-store');
      res.setHeader('Content-Type', 'text/csv; charset=utf-8');
      res.setHeader('Content-Disposition', `attachment; filename="${filename}"`);
      res.send('﻿' + csv);
    } catch (err) {
      next(err);
    }
  }
}
