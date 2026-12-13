import { Request, Response, NextFunction } from 'express';
import { batchPage, catalogProjection } from '../../kernel/v1/catalog.generated';
import { catalogWire } from '../../platform/access/catalog-wire';
import { BatchAuditService } from './batch-audit.service';
import { ProductBatchService } from './product-batches.service';

export class ProductBatchController {
  static async getAll(req: Request, res: Response, next: NextFunction) {
    try {
      const query = req.validatedQuery as { productId?: string; expiringSoon: boolean };
      const rows = await ProductBatchService.getAll(query);
      const data = catalogProjection(req.user?.permissions).lot.array().parse(catalogWire(rows));
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  }

  static async getById(req: Request, res: Response, next: NextFunction) {
    try {
      const row = await ProductBatchService.getById(req.params.id as string);
      const data = catalogProjection(req.user?.permissions).lot.parse(catalogWire(row));
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  }

  static async create(req: Request, res: Response, next: NextFunction) {
    try {
      const row = await ProductBatchService.create(req.body, req.user);
      const data = catalogProjection(req.user?.permissions).lot.parse(catalogWire(row));
      res.status(201).json({ success: true, data });
    } catch (err) {
      next(err);
    }
  }

  static async update(req: Request, res: Response, next: NextFunction) {
    try {
      const row = await ProductBatchService.update(req.params.id as string, req.body);
      const data = catalogProjection(req.user?.permissions).lot.parse(catalogWire(row));
      res.json({ success: true, data });
    } catch (err) {
      next(err);
    }
  }

  static async changeStatus(req: Request, res: Response, next: NextFunction) {
    try {
      const row = await BatchAuditService.change(req.params.id as string, { ...req.body, operation: 'STATUS' }, req.user);
      const data = catalogProjection(req.user?.permissions).lot.parse(catalogWire(row));
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }

  static async correctExpiry(req: Request, res: Response, next: NextFunction) {
    try {
      const row = await BatchAuditService.change(req.params.id as string, { ...req.body, operation: 'EXPIRY' }, req.user);
      const data = catalogProjection(req.user?.permissions).lot.parse(catalogWire(row));
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }

  static async correctCost(req: Request, res: Response, next: NextFunction) {
    try {
      const row = await BatchAuditService.change(req.params.id as string, { ...req.body, operation: 'COST' }, req.user);
      const data = catalogProjection(req.user?.permissions).lot.parse(catalogWire(row));
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }

  static async history(req: Request, res: Response, next: NextFunction) {
    try {
      const page = await BatchAuditService.history(req.params.id as string, req.validatedQuery?.cursor as string | undefined);
      const items = catalogProjection(req.user?.permissions).audit.array().parse(catalogWire(page.items));
      const data = batchPage.parse({ items, nextCursor: page.nextCursor });
      res.json({ success: true, data });
    } catch (err) { next(err); }
  }

  static async delete(req: Request, res: Response, next: NextFunction) {
    try {
      await ProductBatchService.delete(req.params.id as string);
      res.json({ success: true, data: null });
    } catch (err) {
      next(err);
    }
  }
}
