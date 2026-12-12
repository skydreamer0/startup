import { catalogFiles } from '../../platform/access/catalog-files';
import { fileDenied } from '../../platform/access/file-release';
import { Router } from 'express';
import { CrmController } from './crm.controller';
import { CsvController } from '../inventory/csv.controller';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import { createCustomerSchema, updateCustomerSchema, createInteractionSchema } from './crm.schema';
import { customerPageQuery, customerParams, noCustomerQuery } from '../../kernel/v1/customer.generated';

const router = Router();

// Protect all CRM routes
router.use(authMiddleware);

// CRM Metrics
router.get('/metrics', requirePermission('read:crm'), validate({ query: noCustomerQuery }), CrmController.getMetrics);

// Customers
router.get('/customers', requirePermission('read:crm'), validate({ query: customerPageQuery }), CrmController.getCustomers);
router.post('/customers', requirePermission('manage:crm'), validate({ query: noCustomerQuery, body: createCustomerSchema }), CrmController.createCustomer);

router.get('/customers/:id', requirePermission('read:crm'), validate({ params: customerParams, query: noCustomerQuery }), CrmController.getCustomerById);
router.put('/customers/:id', requirePermission('manage:crm'), validate({ params: customerParams, query: noCustomerQuery, body: updateCustomerSchema }), CrmController.updateCustomer);

// Interactions
router.post(
    '/customers/:id/interactions',
    requirePermission('manage:crm'),
    validate({ params: customerParams, query: noCustomerQuery, body: createInteractionSchema }),
    CrmController.addInteraction
);

// CSV Export
router.get('/customers/export/csv', requirePermission('read:crm', fileDenied(catalogFiles.customersCsv.target)), validate({ query: noCustomerQuery }), CsvController.exportCustomers);

export default router;
