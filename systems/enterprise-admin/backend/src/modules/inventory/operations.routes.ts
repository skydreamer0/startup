import { Router } from 'express';
import { validate } from '../../middleware/validate.middleware';
import * as schemas from './operations.schema';
import { createPurchaseLine, approveReceipt, postDelivery, postPhysicalReturn, releaseReturn } from './operations.service';
import { stockWorkspace } from './operations.workspace';

const router = Router();
router.get('/workspace', validate({ query: schemas.workspaceFilter }), async (req, res) => {
  const data = await stockWorkspace(schemas.workspaceFilter.parse(req.query));
  res.json({ success: true, data });
});
router.post('/purchase-lines', validate({ body: schemas.purchaseLine }), async (req, res) => {
  res.json({ success: true, data: await createPurchaseLine(req.body) });
});
router.post('/receipt-approvals', validate({ body: schemas.receiptApproval }), async (req, res) => {
  res.json({ success: true, data: await approveReceipt(req.body) });
});
router.post('/deliveries', validate({ body: schemas.delivery }), async (req, res) => {
  res.json({ success: true, data: await postDelivery(req.body) });
});
router.post('/returns', validate({ body: schemas.physicalReturn }), async (req, res) => {
  res.json({ success: true, data: await postPhysicalReturn(req.body) });
});
router.post('/return-releases', validate({ body: schemas.returnRelease }), async (req, res) => {
  res.json({ success: true, data: await releaseReturn(req.body) });
});
export default router;
