import { Router } from 'express';
import { checkoutErrorContract } from '../../middleware/checkout-error.middleware';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { posRateLimit } from '../../middleware/rate-limit.middleware';
import { validate } from '../../middleware/validate.middleware';
import { requireRequestScope } from '../../platform/access/request-context';
import { type RecoveryRuntime } from '../../platform/recovery/runtime-hold';
import {
  readMatchingRefund, readRefundCommand, readRefundOptions, readRefundOriginal,
  refundBody, refundCommandParams, refundOptionsParams, refundOriginalQuery,
} from './refund.schema.generated';
import { postRefund, refundOptions, refundResult, findRefundOriginal } from './refund.service';

const router = Router();
const access = [checkoutErrorContract, posRateLimit, authMiddleware, requirePermission('manage:pos'), requirePermission('register:refund')];

router.get('/refund-original', ...access, validate({ query: refundOriginalQuery }), async (req, res) => {
  res.set('Cache-Control', 'no-store');
  const { orderNumber } = refundOriginalQuery.parse(req.query);
  const original = await findRefundOriginal(requireRequestScope(), orderNumber);
  // Prisma Decimal and Date become strings at the existing JSON boundary.
  const data: unknown = JSON.parse(JSON.stringify(original));
  res.json(readRefundOriginal({ success: true, data }, orderNumber));
});
router.get('/orders/:orderId/refund-options', ...access, validate({ params: refundOptionsParams }), async (req, res) => {
  const { orderId } = refundOptionsParams.parse(req.params);
  const data = await refundOptions(requireRequestScope(), orderId);
  res.set('Cache-Control', 'no-store').json(readRefundOptions({ success: true, data }, orderId));
});
router.post('/refund-commands', ...access, validate({ body: refundBody }), async (req, res) => {
  const data = await postRefund(requireRequestScope(), req.body);
  const receipt = readMatchingRefund({ success: true, data }, req.body, req.body.orderId);
  if (receipt.status !== 'SUCCEEDED') throw new Error('Unconfirmed refund');
  res.status(201).json({ success: true, data: receipt });
});
router.get('/refund-commands/:commandId', ...access, validate({ params: refundCommandParams }), async (req, res) => {
  const scope = requireRequestScope();
  const recovery: RecoveryRuntime | undefined = res.locals?.recoveryRuntime;
  const { commandId } = refundCommandParams.parse(req.params);
  const data = await refundResult(scope, commandId, recovery);
  res.set('Cache-Control', 'no-store').json(readRefundCommand({ success: true, data }, commandId));
});
export default router;
