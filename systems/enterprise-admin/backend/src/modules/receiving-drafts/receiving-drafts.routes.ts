import { Router } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { ReceivingDraftService } from './receiving-drafts.service';
import { readReceivingOriginal } from './receiving-draft-original.service';
import { AppError } from '../../lib/errors';
import {uploadReceivingOriginal,listReceivingOriginals} from './original-upload.service';
import { requireRequestScope } from '../../platform/access/request-context';
import receiptOcrRoutes from './receipt-ocr.routes';
const router = Router();
router.use(authMiddleware);
router.use(requirePermission('read:products'));
function id(raw: unknown) {
  const value = z.uuid().safeParse(raw);
  if (!value.success) throw new AppError(400, 'Invalid draft identifier');
  return value.data;
}
function page(raw: unknown) {
  if (raw === undefined) return 1;
  if (typeof raw !== 'string' || !/^[1-9]\d*$/.test(raw) || Number(raw) > 1000000) throw new AppError(400, 'Invalid page');
  return Number(raw);
}
router.get('/', async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, data: await ReceivingDraftService.list(req.user!.userId, page(req.query.page)) }); }
  catch (error) { next(error); }
});
router.get('/:id', async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, data: await ReceivingDraftService.get(id(req.params.id), req.user!.userId) }); }
  catch (error) { next(error); }
});
router.get('/:id/history', async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, data: await ReceivingDraftService.history(id(req.params.id), req.user!.userId, page(req.query.page)) }); }
  catch (error) { next(error); }
});
router.get('/:id/history/:revision', async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, data: await ReceivingDraftService.version(id(req.params.id), req.user!.userId, page(req.params.revision)) }); }
  catch (error) { next(error); }
});
router.get('/:id/history/:revision/originals', requirePermission('read:receipt_originals'), async (req,res,next)=>{
  res.set('Cache-Control','no-store');
  try {res.json({success:true,data:await listReceivingOriginals(id(req.params.id),page(req.params.revision))});} catch(e){next(e);}
});
router.put('/:id/history/:revision/originals/:assetId', requirePermission('upload:receipt_originals'), async (req,res,next)=>{
  res.set('Cache-Control','no-store');
  try {
    const assetId=z.uuidv4().safeParse(req.params.assetId);
    if(!assetId.success||assetId.data!==assetId.data.toLowerCase()) throw new AppError(400,'Invalid original identifier');
    const data=await uploadReceivingOriginal(req,{draftId:id(req.params.id),revision:page(req.params.revision),assetId:assetId.data});
    res.json({success:true,data});
  } catch(e){next(e);}
});
router.get('/:id/history/:revision/originals/:assetId', requirePermission('read:receipt_originals'), async (req, res, next) => {
  res.set('Cache-Control', 'no-store');
  try {
    const bytes = await readReceivingOriginal(id(req.params.id), page(req.params.revision), id(req.params.assetId));
    res.set('Content-Disposition', 'attachment; filename="receipt-original.bin"')
      .set('X-Content-Type-Options', 'nosniff').type('application/octet-stream').send(bytes);
  } catch (error) { next(error); }
});
router.use('/:id/history/:revision/originals/:assetId/ocr', receiptOcrRoutes);
router.put('/:id', requirePermission('create:products'), async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, data: await ReceivingDraftService.save(id(req.params.id), req.user!.userId, req.body) }); }
  catch (error) { next(error); }
});
export default router;
