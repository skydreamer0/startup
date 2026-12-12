import { z } from 'zod';
import { replayProduct, replayReservations } from './ledger-replay';
import { Router } from 'express';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import * as schemas from './operations.schema';
import { createPurchaseLine, approveReceipt, postDelivery, postPhysicalReturn, releaseReturn, disposePhysicalReturn } from './operations.service';
import { inventoryOverview, overviewQuery } from './operations.overview';
import { stockWorkspace } from './operations.workspace';
import { AppError } from '../../lib/errors';
import { reservationEmptyQuery, reservationReplayParams, reservationCommand, reservationCommandParams, reservationCommandQuery, reservationFilter, reservationHistory,
  reservationParams, currentReservationPage, reservationDetail, reservationPosted, reservationRecovered, reservationReplay } from './reservations.schema';
import { applyReservation, getReservation, getReservationCommand } from './reservations.service';
import { listReservations } from './reservations.query';

function projected(schema: z.ZodType, data: unknown) {
  // Dates and command-result JSON must have exactly the browser's wire shape.
  const result = schema.safeParse(JSON.parse(JSON.stringify(data)));
  if (!result.success) throw new AppError(500, '保留結果無法核對，請查回原命令。', 'RESERVATION_RESULT_UNKNOWN');
  return { success: true, data: result.data };
}

const router = Router();
router.get('/reservation-commands/:commandId', requirePermission('read:products'), requirePermission('read:orders'),
  validate({ params: reservationCommandParams, query: reservationCommandQuery }), async (req, res) => {
    const { commandId } = reservationCommandParams.parse(req.params);
    const { action } = reservationCommandQuery.parse(req.query);
    res.set('Cache-Control', 'private, no-store').json(projected(reservationRecovered, await getReservationCommand(commandId, action)));
  });
router.get('/reservations', requirePermission('read:products'), requirePermission('read:orders'),
  validate({ query: reservationFilter }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store').json(projected(currentReservationPage, await listReservations(reservationFilter.parse(req.query), req.user!.permissions)));
  });
router.post('/reservations', requirePermission('read:products'), requirePermission('read:orders'),
  validate({ body: reservationCommand, query: reservationEmptyQuery }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store').json(projected(reservationPosted, await applyReservation(req.body)));
  });
router.get('/reservations/:reservationId', requirePermission('read:products'), requirePermission('read:orders'),
  validate({ params: reservationParams, query: reservationHistory }), async (req, res) => {
    const { reservationId } = reservationParams.parse(req.params);
    const { beforeRevision } = reservationHistory.parse(req.query);
    res.set('Cache-Control', 'private, no-store').json(projected(reservationDetail, await getReservation(reservationId, beforeRevision)));
  });
router.get('/overview', requirePermission('read:products'), validate({query:overviewQuery}), async(req,res)=>{
  res.json({success:true,data:await inventoryOverview(overviewQuery.parse(req.query))});
});
router.get('/reservation-replay/:productId', requirePermission('read:products'),
  validate({ params: reservationReplayParams, query: reservationEmptyQuery }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store').json(projected(reservationReplay, await replayReservations(String(req.params.productId).toLowerCase())));
  });
router.get('/ledger-replay/:productId', requirePermission('read:products'), validate({ params: z.object({ productId: z.uuid() }) }), async (req, res) => {
  res.json({ success: true, data: await replayProduct(req.params.productId as string) });
});
router.get('/workspace', requirePermission('read:products'), validate({ query: schemas.workspaceFilter }), async (req, res) => {
  const data = await stockWorkspace(schemas.workspaceFilter.parse(req.query), req.user!.permissions);
  res.json({ success: true, data });
});
router.post('/purchase-lines', requirePermission('create:products'), validate({ body: schemas.purchaseLine }), async (req, res) => {
  res.json({ success: true, data: await createPurchaseLine(req.body) });
});
router.post('/receipt-approvals', requirePermission('update:products'), validate({ body: schemas.receiptApproval }), (req, res, next) => req.body.released > 0 ? requirePermission('release:product_batches')(req, res, next) : next(), async (req, res) => {
  res.json({ success: true, data: await approveReceipt(req.body) });
});
router.post('/deliveries', requirePermission('create:products'), validate({ body: schemas.delivery }), async (req, res) => {
  res.json({ success: true, data: await postDelivery(req.body) });
});
router.post('/returns', requirePermission('read:orders'), requirePermission('create:products'), validate({ body: schemas.physicalReturn }), async (req, res) => {
  res.json({ success: true, data: await postPhysicalReturn(req.body) });
});
router.post('/return-releases', requirePermission('update:products'), requirePermission('release:product_batches'), validate({ body: schemas.returnRelease }), async (req, res) => {
  res.json({ success: true, data: await releaseReturn(req.body) });
});
router.post('/return-dispositions',requirePermission('read:orders'),requirePermission('update:products'),validate({body:schemas.returnDisposal}),async(req,res)=>{
 res.json({success:true,data:await disposePhysicalReturn(req.body)});
});
export default router;
