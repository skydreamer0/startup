import { catalogFiles } from '../../platform/access/catalog-files';
import { fileDenied } from '../../platform/access/file-release';
import operations from './operations.routes';
import { z } from 'zod';
import { pageParameter, differenceParameter } from './stock-reconciliation.generated';
import { StockReconciliationController } from './stock-reconciliation.controller';
import { Router } from 'express';
import multer from 'multer';
import { InventoryController } from './inventory.controller';
import { CsvController } from './csv.controller';
import { ProductPackagesController } from './product-packages.controller';
import { packageProductParams, packageRevisionBody, packageRevisionSchema, packageRetireSchema } from './product-packages.schema';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import {
    createSupplierSchema,
    updateSupplierSchema,
    createProductSchema,
    updateProductSchema, productQuery, catalogParams, emptyQuery,
} from './inventory.schema';

const upload = multer({
    storage: multer.memoryStorage(),
    limits: { fileSize: 5 * 1024 * 1024 }, // 5MB
});

const router = Router();

// Protect all inventory routes
router.use(authMiddleware);
router.use('/operations', operations);

// --- Suppliers ---
router.get('/suppliers', requirePermission('read:suppliers'), validate({ query: emptyQuery }), InventoryController.getSuppliers);
router.get('/suppliers/:id', requirePermission('read:suppliers'), validate({ params: catalogParams, query: emptyQuery }), InventoryController.getSupplierById);
router.post('/suppliers', requirePermission('create:suppliers'), validate({ body: createSupplierSchema }), InventoryController.createSupplier);
router.put('/suppliers/:id', requirePermission('update:suppliers'), validate({ params: catalogParams, body: updateSupplierSchema }), InventoryController.updateSupplier);

// Read-only physical reconciliation uses the existing product/batch read permission.
router.get('/stock-reconciliation', requirePermission('read:products'),
    validate({ query: z.strictObject({ page: pageParameter, differenceOnly: differenceParameter }) }),
    StockReconciliationController.list);

// --- Products ---
router.get('/products/:productId/packages', requirePermission('read:products'), validate({ params: packageProductParams, query: emptyQuery }), ProductPackagesController.list);
router.post('/products/:productId/packages', requirePermission('update:products'), validate({ params: packageProductParams, query: emptyQuery, body: packageRevisionBody }), ProductPackagesController.create);
router.post('/products/:productId/packages/:packageId/revisions', requirePermission('update:products'), validate({ ...packageRevisionSchema, query: emptyQuery }), ProductPackagesController.revise);
router.post('/products/:productId/packages/:packageId/retire', requirePermission('update:products'), validate({ ...packageRetireSchema, query: emptyQuery }), ProductPackagesController.retire);
router.get('/products', requirePermission('read:products'), validate({ query: productQuery }), InventoryController.getProducts);
router.get('/products/:id', requirePermission('read:products'), validate({ params: catalogParams, query: emptyQuery }), InventoryController.getProductById);
router.post('/products', requirePermission('create:products'), validate({ body: createProductSchema.shape.body }), InventoryController.createProduct);
router.put('/products/:id', requirePermission('update:products'), validate({ params: catalogParams, body: updateProductSchema.shape.body }), InventoryController.updateProduct);

// CSV Export/Import
router.get('/products/export/csv', requirePermission('read:products', fileDenied(catalogFiles.productsCsv.target)), validate({ query: emptyQuery }), CsvController.exportProducts);
router.post('/products/import/csv', requirePermission('create:products'), validate({ query: emptyQuery }), upload.single('file'), CsvController.importProducts);

export default router;
