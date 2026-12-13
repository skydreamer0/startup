import { Router, type Request, type RequestHandler } from 'express';
import { emptyQuery, staffLoginBody, receiptParams, categoryQuery, forecastQuery } from '../../kernel/v1/till.generated';
import { todayOrdersQuery, posOrderParams } from '../orders/public';
import { lookupReviewedPackage, resolveReviewedPackage, packageLookupSchema, packageResolveSchema } from '../inventory/public';
import { lookupProduct } from './product-lookup.controller';
import { productLookupSchema } from './product-lookup.schema';
import { PosController } from './pos.controller';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { requirePlan } from '../../middleware/plan.middleware';
import { validate } from '../../middleware/validate.middleware';
import { reservedCheckoutSchema, reservedLookupSchema, checkoutSchema, packageCheckoutSchema, checkoutCommandQuerySchema, createPosCustomerSchema, customerLookupSchema, customerRecommendationsSchema, posProductsSchema, refundOrderSchema } from './pos.schema';
import { posRateLimit } from '../../middleware/rate-limit.middleware';

import { prepareIntentSchema, reportIntentSchema, resolveIntentSchema, ackIntentSchema,
  reserveIntent, getIntent, listIntents, reportIntent, acknowledge, reconcile, identifyIntentSchema, identifyOriginal } from './checkout-intent.service';

const router = Router();

router.use((_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
});
router.use(posRateLimit);

// Public: employee barcode login — no token required for POS kiosk
router.post('/staff-login', validate({ body: staffLoginBody, query: emptyQuery }), PosController.staffLogin);

router.use(authMiddleware);
router.use(requirePermission('manage:pos'));

function response(run: (req: Request) => Promise<unknown>): RequestHandler {
  return async (req, res, next) => {
    try { res.json({ success: true, data: await run(req) }); }
    catch (error) { next(error); }
  };
}
function commandId(req: Request) {
  return String(req.params.commandId).toLowerCase();
}
router.post('/checkout-intents', validate(prepareIntentSchema), response(req => reserveIntent(req.body)));
router.get('/checkout-intents', response(() => listIntents(false)));
router.get('/checkout-intents/:commandId', validate(checkoutCommandQuerySchema), response(req => getIntent(commandId(req))));
router.post('/checkout-intents/:commandId/identify', validate({ ...checkoutCommandQuerySchema, ...identifyIntentSchema }),
  response(req => identifyOriginal(commandId(req), req.body.originalCommandId)));
router.post('/checkout-intents/:commandId/review', validate({ ...checkoutCommandQuerySchema, ...reportIntentSchema }),
  response(req => reportIntent({ ...req.body, commandId: commandId(req) }, req.body.reason)));
router.post('/checkout-intents/:commandId/ack', validate({ ...checkoutCommandQuerySchema, ...ackIntentSchema }),
  response(req => acknowledge(commandId(req), req.body.payloadHash)));
router.get('/checkout-reviews', response(() => listIntents(true)));
router.post('/checkout-reviews/:commandId/resolve', validate({ ...checkoutCommandQuerySchema, ...resolveIntentSchema }),
  response(req => reconcile(commandId(req), req.body)));

router.post('/checkout', validate(checkoutSchema), PosController.checkout);
router.post('/reserved-checkouts', validate(reservedCheckoutSchema), PosController.checkout);
router.get('/reserved-checkouts/:commandId', validate(reservedLookupSchema), PosController.getReservedCheckoutCommand);
router.post('/package-checkouts', validate(packageCheckoutSchema), PosController.checkout);
router.get('/package-checkouts/:commandId', validate(checkoutCommandQuerySchema), PosController.getPackageCheckoutCommand);
router.get('/checkout-commands/:commandId', validate(checkoutCommandQuerySchema), PosController.getCheckoutCommand);
router.get('/checkout-context', validate({ query: emptyQuery }), PosController.getCheckoutContext);
router.get('/categories', validate({ query: categoryQuery }), PosController.getCategories);
router.get('/products/lookup', validate(productLookupSchema), lookupProduct);
router.get('/packages/lookup', validate(packageLookupSchema), lookupReviewedPackage);
router.post('/packages/resolve', validate({ ...packageResolveSchema, query: emptyQuery }), resolveReviewedPackage);
router.get('/products', validate(posProductsSchema), PosController.getProducts);
router.get('/customer-lookup', validate(customerLookupSchema), PosController.lookupCustomer);
router.post('/customers', validate({ ...createPosCustomerSchema, query: emptyQuery }), PosController.createCustomer);
router.get('/reorder-forecast', requirePlan('pro'), validate({ query: forecastQuery }), PosController.getReorderForecast);
router.get('/recommendations', validate({ query: emptyQuery }), PosController.getHotRecommendations);
router.get('/recommendations/:customerId', validate({ ...customerRecommendationsSchema, query: emptyQuery }), PosController.getRecommendations);
router.get('/staff', validate({ query: emptyQuery }), PosController.getStaff);
router.get('/shift/active', validate({ query: emptyQuery }), PosController.getActiveShift);
router.get('/receipt/:orderId', validate({ query: emptyQuery, params: receiptParams }), PosController.getReceipt);
router.get('/orders/today', validate({ query: todayOrdersQuery }), PosController.getTodayOrders);
router.get('/orders/:orderId', validate({ params: posOrderParams }), PosController.getOrderById);
router.post('/orders/:orderId/refund', validate(refundOrderSchema), PosController.refundOrder);

export default router;
