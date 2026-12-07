import { Router } from 'express';
import { z } from 'zod';
import { checkoutErrorContract } from '../../middleware/checkout-error.middleware';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { posRateLimit } from '../../middleware/rate-limit.middleware';
import { validate } from '../../middleware/validate.middleware';
import { requireRequestScope } from '../../platform/access/request-context';
import { type RecoveryRuntime } from '../../platform/recovery/runtime-hold';
import { commandId, refundBody, refundCommandResponse, refundOptionsResponse, saleId } from './refund.schema.generated';
import { postRefund, refundOptions, refundResult, findRefundOriginal } from './refund.service';

const router = Router();
const access = [checkoutErrorContract, posRateLimit, authMiddleware, requirePermission('manage:pos'), requirePermission('register:refund')];

const exactNumber = z.strictObject({orderNumber:z.string().regex(/^POS-[0-9]{8}-[0-9]{5}$/)});
router.get('/refund-original', ...access, validate({query:exactNumber}), async(req,res)=>{
  res.set('Cache-Control','no-store');
  const {orderNumber}=exactNumber.parse(req.query);
  const data=await findRefundOriginal(requireRequestScope(),orderNumber);
  res.json({success:true,data});
});
router.get('/orders/:orderId/refund-options', ...access, validate({ params: z.object({ orderId: saleId }) }), async (req, res) => {
  const data = await refundOptions(requireRequestScope(), saleId.parse(req.params.orderId));
  res.set('Cache-Control', 'no-store').json(refundOptionsResponse.parse({ success: true, data }));
});
router.post('/refund-commands', ...access, validate({ body: refundBody }), async (req, res) => {
  const data = await postRefund(requireRequestScope(), req.body);
  res.status(201).json(refundCommandResponse.parse({ success: true, data }));
});
router.get('/refund-commands/:commandId', ...access, validate({ params: z.object({ commandId }) }), async (req, res) => {
  const scope = requireRequestScope();
  const recovery: RecoveryRuntime | undefined = res.locals?.recoveryRuntime;
  const data = await refundResult(scope, commandId.parse(req.params.commandId), recovery);
  res.set('Cache-Control', 'no-store').json(refundCommandResponse.parse({ success: true, data }));
});
export default router;
