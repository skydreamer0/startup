import { Router } from 'express';
import { AccountingController } from './accounting.controller';
import { noCustomerQuery, noSyncPayload, simulationRequest, syncExpenseParams, syncOrderParams, syncQuery } from '../../kernel/v1/customer.generated';
import { routePolicy } from '../../lib/admin-route-policy';

const router = Router();

router.use(...routePolicy({ plan: 'pro' }));

// Inspect the currently configured provider (used by the UI to render
// a "not configured" prompt or the provider name badge).
router.get('/provider', ...routePolicy({
    auth: false, permission: 'read:accounting', validation: { query: noCustomerQuery },
}), AccountingController.getProviderInfo);

// List sync history.
router.get('/sync/status', ...routePolicy({
    auth: false, permission: 'read:accounting', validation: { query: syncQuery },
}), AccountingController.getSyncStatus);

// Old servers accepted extra headers, query and body on /sync. A distinct
// path prevents an older writer from executing a local-only UI request.
router.post(
    '/simulations',
    ...routePolicy({
        auth: false, permission: 'manage:accounting',
        validation: { query: noCustomerQuery, body: simulationRequest },
    }),
    AccountingController.simulate,
);

// Existing consumers retain the same URL and response projection.
router.post(
    '/sync/orders/:orderId',
    ...routePolicy({
        auth: false, permission: 'manage:accounting',
        validation: { query: noCustomerQuery, params: syncOrderParams, body: noSyncPayload },
    }),
    AccountingController.syncOrder,
);
router.post(
    '/sync/expenses/:expenseId',
    ...routePolicy({
        auth: false, permission: 'manage:accounting',
        validation: { query: noCustomerQuery, params: syncExpenseParams, body: noSyncPayload },
    }),
    AccountingController.syncExpense,
);

export default router;
