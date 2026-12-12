import { stockLedgerParams } from './stock-ledger-replay.generated';
import { replayProduct } from './ledger-replay';
import { Router } from 'express';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import * as schemas from './operations.schema';
import { getStockCommand, stockResponse } from './operations.recovery';
import { createPurchaseLine, approveReceipt, postDelivery, postPhysicalReturn, releaseReturn, disposePhysicalReturn } from './operations.service';
import { inventoryOverview, overviewQuery } from './operations.overview';
import { stockWorkspace } from './operations.workspace';

const router = Router();
router.get('/overview', requirePermission('read:products'), validate({query:overviewQuery}), async(req,res)=>{
  res.set('Cache-Control', 'private, no-store').json({success:true,data:await inventoryOverview(overviewQuery.parse(req.query))});
});
router.get('/ledger-replay/:productId', requirePermission('read:products'), validate({ params: stockLedgerParams }), async (req, res) => {
  res.set('Cache-Control', 'private, no-store').json({ success: true, data: await replayProduct(req.params.productId as string) });
});
router.get('/workspace', requirePermission('read:products'), validate({ query: schemas.workspaceFilter }), async (req, res) => {
  const data = await stockWorkspace(schemas.workspaceFilter.parse(req.query), req.user!.permissions);
  res.set('Cache-Control', 'private, no-store').json({ success: true, data });
});
router.post('/purchase-lines', requirePermission('create:products'), validate({ body: schemas.purchaseLine }), async (req, res) => {
  res.set('Cache-Control', 'private, no-store').json(stockResponse('purchase-lines', req.body, await createPurchaseLine(req.body)));
});
router.post('/receipt-approvals', requirePermission('update:products'), validate({ body: schemas.receiptApproval }), (req, res, next) => req.body.released > 0 ? requirePermission('release:product_batches')(req, res, next) : next(), async (req, res) => {
  res.set('Cache-Control', 'private, no-store').json(stockResponse('receipt-approvals', req.body, await approveReceipt(req.body)));
});
router.post('/deliveries', requirePermission('create:products'), validate({ body: schemas.delivery }), async (req, res) => {
  res.set('Cache-Control', 'private, no-store').json(stockResponse('deliveries', req.body, await postDelivery(req.body)));
});
router.post('/returns', requirePermission('read:orders'), requirePermission('create:products'), validate({ body: schemas.physicalReturn }), async (req, res) => {
  res.set('Cache-Control', 'private, no-store').json(stockResponse('returns', req.body, await postPhysicalReturn(req.body)));
});
router.post('/return-releases', requirePermission('update:products'), requirePermission('release:product_batches'), validate({ body: schemas.returnRelease }), async (req, res) => {
  res.set('Cache-Control', 'private, no-store').json(stockResponse('return-releases', req.body, await releaseReturn(req.body)));
});
router.post('/return-dispositions', requirePermission('read:orders'), requirePermission('update:products'), validate({ body: schemas.returnDisposal }), async (req, res) => {
  res.set('Cache-Control', 'private, no-store').json(stockResponse('return-dispositions', req.body, await disposePhysicalReturn(req.body)));
});
router.get('/commands/:commandId', requirePermission('read:products'),
  validate({ params: schemas.stockCommandParams, query: schemas.stockCommandQuery }), async (req, res) => {
    const { commandId } = schemas.stockCommandParams.parse(req.params);
    const { action } = schemas.stockCommandQuery.parse(req.query);
    res.set('Cache-Control', 'private, no-store').json(await getStockCommand(commandId, action));
  });
export default router;
