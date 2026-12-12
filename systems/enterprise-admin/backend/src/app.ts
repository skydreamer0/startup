import express from 'express';
import cors from 'cors';
import helmet from 'helmet';
import { env } from './config/env';
import { healthResult, readyResult, unavailable } from './kernel/v1/probes.generated';
import { checkReadiness } from './lib/readiness';
import { activeRecoveryRuntime, recoveryHttpBoundary, type RecoveryRuntime } from './platform/recovery/runtime-hold';
import { checkoutErrorContract } from './middleware/checkout-error.middleware';
import { errorMiddleware } from './middleware/error.middleware';

// Route imports
import extensionRoutes from './composition/module-registry';
import organizationRoutes from './modules/organization/organization.routes';
import authRoutes from './modules/auth/auth.routes';
import usersRoutes from './modules/users/users.routes';
import rolesRoutes from './modules/roles/roles.routes';
import auditLogsRoutes from './modules/audit-logs/audit-logs.routes';
import crmRoutes from './modules/crm/crm.routes';
import inventoryRoutes from './modules/inventory/inventory.routes';
import dashboardRoutes from './modules/dashboard/dashboard.routes';
import orderRoutes from './modules/orders/order.routes';
import analyticsRoutes from './modules/analytics/analytics.routes';
import expensesRoutes from './modules/expenses/expenses.routes';
import reportsRoutes from './modules/reports/reports.routes';
import shiftsRoutes from './modules/shifts/shifts.routes';
import receivingDraftRoutes from './modules/receiving-drafts/receiving-drafts.routes';
import productBatchesRoutes from './modules/product-batches/product-batches.routes';
import dailySettlementsRoutes from './modules/daily-settlements/daily-settlements.routes';
import refundRoutes from './application/refund/refund.routes';
import posRoutes from './modules/pos/pos.routes';
import tenantsRoutes from './modules/tenants/tenants.routes';
import excelRoutes from './modules/excel/excel.routes';
import accountingRoutes from './modules/accounting/accounting.routes';
import lineRoutes from './modules/line/line.routes';
import { setTenantContext } from './middleware/tenant.middleware';
import { defaultRateLimit } from './middleware/rate-limit.middleware';

import { receiptOriginalUploadPath, validateReceiptOriginalHeaders } from './modules/receiving-drafts/public';

export function createApp(recovery: RecoveryRuntime = activeRecoveryRuntime): express.Express {
    const app = express();

    // ─── Security & Parsing ──────────────────────────────────
    app.use(helmet());
    app.use(cors({ origin: env.CORS_ORIGIN, credentials: true }));
    app.use(recoveryHttpBoundary(recovery));
    // Additive command outcomes must also cover errors before the router
    // (body parsing, scope and live permission checks).
    app.post([
        'purchase-lines', 'receipt-approvals', 'deliveries', 'returns', 'return-releases', 'return-dispositions',
    ].map(action => '/api/v1/admin/inventory/operations/' + action), checkoutErrorContract);
    app.get('/api/v1/admin/inventory/operations/commands/:commandId', checkoutErrorContract);
    app.post('/api/v1/admin/orders/v2/commands', checkoutErrorContract);
    app.get('/api/v1/admin/orders/v2/commands/:commandId', checkoutErrorContract);
    app.post('/api/v1/admin/pos/orders/:orderId/refund', checkoutErrorContract);
    app.post('/api/v1/admin/pos/checkout', checkoutErrorContract);
    app.get('/api/v1/admin/pos/checkout-commands/:commandId', checkoutErrorContract);
    app.post('/api/v1/admin/pos/package-checkouts', checkoutErrorContract);
    app.get('/api/v1/admin/pos/package-checkouts/:commandId', checkoutErrorContract);
    app.post('/api/v1/admin/pos/reserved-checkouts', checkoutErrorContract);
    app.get('/api/v1/admin/pos/reserved-checkouts/:commandId', checkoutErrorContract);
    // Never let JSON/urlencoded parsers collect a binary upload before auth.
    app.put(receiptOriginalUploadPath, (req,res,next)=>{
        try {validateReceiptOriginalHeaders(req);next();} catch(e){res.set('Connection','close');next(e);}
    });
    app.use(express.json({ limit: '10mb' }));
    app.use(express.urlencoded({ extended: true }));

    // ─── Health Check ────────────────────────────────────────
    app.get('/health', (_req, res) => {
        res.set('Cache-Control', 'no-store').json(healthResult.parse({ status: 'ok', timestamp: new Date().toISOString() }));
    });

    app.get('/ready', async (_req, res) => {
        const result = await checkReadiness();
        const ready = result.status === 'ready';
        res.set('Cache-Control', 'no-store').status(ready ? 200 : 503).json((ready ? readyResult : unavailable).parse(result));
    });

    // ─── API Routes (Base: /api/v1/admin) ────────────────────
    const apiRouter = express.Router();

    // Establish tenant context for ALL API routes
    apiRouter.use(defaultRateLimit);
    apiRouter.use(setTenantContext);

    apiRouter.use('/extensions', extensionRoutes);
    apiRouter.use('/organization', organizationRoutes);
    apiRouter.use('/auth', authRoutes);
    apiRouter.use('/users', usersRoutes);
    apiRouter.use('/roles', rolesRoutes);
    apiRouter.use('/audit-logs', auditLogsRoutes);
    apiRouter.use('/crm', crmRoutes);
    apiRouter.use('/inventory', inventoryRoutes);
    apiRouter.use('/dashboard', dashboardRoutes);
    apiRouter.use('/orders', orderRoutes);
    apiRouter.use('/analytics', analyticsRoutes);
    apiRouter.use('/expenses', expensesRoutes);
    apiRouter.use('/reports', reportsRoutes);
    apiRouter.use('/shifts', shiftsRoutes);
    apiRouter.use('/product-batches', productBatchesRoutes);
    apiRouter.use('/receiving-drafts', receivingDraftRoutes);
    apiRouter.use('/daily-settlements', dailySettlementsRoutes);
    apiRouter.use('/pos', refundRoutes);
    apiRouter.use('/pos', posRoutes);
    apiRouter.use('/tenants', tenantsRoutes);
    apiRouter.use('/excel', excelRoutes);
    apiRouter.use('/accounting', accountingRoutes);
    apiRouter.use('/line', lineRoutes);

    app.use('/api/v1/admin', apiRouter);

    // ─── 404 Handler ─────────────────────────────────────────
    app.use((_req, res) => {
        res.status(404).json({
            success: false,
            error: { code: 'NOT_FOUND', message: 'Route not found' },
        });
    });

    // ─── Global Error Handler ────────────────────────────────
    app.use(errorMiddleware);
    return app;
}

export default createApp();
