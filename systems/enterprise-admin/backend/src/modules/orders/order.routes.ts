import { catalogFiles } from '../../platform/access/catalog-files';
import { fileDenied } from '../../platform/access/file-release';
import { csvDateRange } from '../../kernel/v1/catalog.generated';
import { Router } from 'express';
import { generalOrderCommand, generalOrderParams } from './general-order.generated';
import { OrderController } from './order.controller';
import { CsvController } from '../inventory/csv.controller';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';

import { validate } from '../../middleware/validate.middleware';
import { orderFilter, createOrderBody, orderParams, updateOrderBody } from './order-contract.generated';

const router = Router();

router.use(authMiddleware);
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });

router.post('/v2/commands', requirePermission('read:orders'), requirePermission('create:orders'),
    validate({ body: generalOrderCommand }), OrderController.createCommand);
router.get('/v2/commands/:commandId', requirePermission('read:orders'), requirePermission('create:orders'),
    validate({ params: generalOrderParams }), OrderController.readCommand);
router.post('/', requirePermission('create:orders'), validate({ body: createOrderBody }), OrderController.create);
router.get('/', requirePermission('read:orders'), validate({ query: orderFilter }), OrderController.list);
router.get('/:id', requirePermission('read:orders'), validate({ params: orderParams }), OrderController.getById);
router.patch('/:id/status', requirePermission('update:orders'), validate({ params: orderParams, body: updateOrderBody }), OrderController.updateStatus);

// CSV Export
router.get('/export/csv', requirePermission('read:orders', fileDenied(catalogFiles.ordersCsv.target)), validate({ query: csvDateRange }), CsvController.exportOrders);

export default router;
