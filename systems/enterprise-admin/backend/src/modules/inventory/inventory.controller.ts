import { Request, Response, NextFunction } from 'express';
import { catalogPage, catalogProjection, productQuery } from '../../kernel/v1/catalog.generated';
import { catalogWire } from '../../platform/access/catalog-wire';
import { InventoryService } from './inventory.service';

export class InventoryController {
    // --- Suppliers ---
    static async getSuppliers(req: Request, res: Response, next: NextFunction) {
        try {
            const row = await InventoryService.getSuppliers();
            const data = catalogProjection(req.user?.permissions).vendor.array().parse(catalogWire(row));
            res.set('Cache-Control', 'private, no-store').status(200).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    static async getSupplierById(req: Request, res: Response, next: NextFunction) {
        try {
            const row = await InventoryService.getSupplierById(req.params.id as string);
            const data = catalogProjection(req.user?.permissions).vendor.parse(catalogWire(row));
            res.set('Cache-Control', 'private, no-store').status(200).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    static async createSupplier(req: Request, res: Response, next: NextFunction) {
        try {
            const row = await InventoryService.createSupplier(req.body);
            const data = catalogProjection(req.user?.permissions).vendor.parse(catalogWire(row));
            res.set('Cache-Control', 'private, no-store').status(201).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    static async updateSupplier(req: Request, res: Response, next: NextFunction) {
        try {
            const row = await InventoryService.updateSupplier(req.params.id as string, req.body);
            const data = catalogProjection(req.user?.permissions).vendor.parse(catalogWire(row));
            res.set('Cache-Control', 'private, no-store').status(200).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    // --- Products ---
    static async getProducts(req: Request, res: Response, next: NextFunction) {
        try {
            const queryParams = productQuery.parse(req.validatedQuery);
            const observedAt = new Date().toISOString();
            const row = await InventoryService.getProducts(queryParams);
            const items = catalogProjection(req.user?.permissions).item.array().parse(catalogWire(row.data));
            const data = catalogPage.parse({ ...row, data: items, observedAt, filter: {
                search: queryParams.search?.trim() || null, lowStock: queryParams.lowStock === 'true',
            } });
            res.set('Cache-Control', 'private, no-store').status(200).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    static async getProductById(req: Request, res: Response, next: NextFunction) {
        try {
            const row = await InventoryService.getProductById(req.params.id as string);
            const data = catalogProjection(req.user?.permissions).item.parse(catalogWire(row));
            res.set('Cache-Control', 'private, no-store').status(200).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    static async createProduct(req: Request, res: Response, next: NextFunction) {
        try {
            const row = await InventoryService.createProduct(req.body);
            const data = catalogProjection(req.user?.permissions).item.parse(catalogWire(row));
            res.set('Cache-Control', 'private, no-store').status(201).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }

    static async updateProduct(req: Request, res: Response, next: NextFunction) {
        try {
            const row = await InventoryService.updateProduct(req.params.id as string, req.body);
            const data = catalogProjection(req.user?.permissions).item.parse(catalogWire(row));
            res.set('Cache-Control', 'private, no-store').status(200).json({ success: true, data });
        } catch (err) {
            next(err);
        }
    }
}
