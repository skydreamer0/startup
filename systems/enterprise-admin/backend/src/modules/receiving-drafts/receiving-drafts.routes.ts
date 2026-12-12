import { Router } from 'express';
import { z } from 'zod';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { ReceivingDraftService } from './receiving-drafts.service';
import { readReceivingOriginal } from './receiving-draft-original.service';
import { AppError } from '../../lib/errors';
import {uploadReceivingOriginal,listReceivingOriginals} from './original-upload.service';
import { requireRequestScope } from '../../platform/access/request-context';
import { cancelOcr, readOcrProposal, readOcrStatus, scheduleOcr } from '../../platform/jobs/ocr-jobs';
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
const ocrPath = '/:id/history/:revision/originals/:assetId/ocr';
const originalKey = (p: {id:unknown;revision:unknown;assetId:unknown}) => ({
  draftId:id(p.id).toLowerCase(),revision:page(p.revision),assetId:id(p.assetId).toLowerCase(),
});
router.use(ocrPath, (_req,res,next) => { res.set('Cache-Control','no-store'); next(); }, requirePermission('read:receipt_originals'));
router.get(ocrPath, async (req,res,next) => {
  try { res.json({success:true,data:await readOcrStatus(requireRequestScope(),originalKey(req.params))}); }
  catch (error) { next(error); }
});
router.post(ocrPath, async (req,res,next) => {
  try {
    const input = z.strictObject({sha256:z.string().length(64).regex(/^[0-9a-f]+$/),predecessor:z.uuidv4().nullable()}).safeParse(req.body);
    if (!input.success) throw new AppError(400,'Expected original digest and prior OCR job');
    const job = await scheduleOcr(requireRequestScope(),{...originalKey(req.params),sha256:input.data.sha256},input.data.predecessor);
    res.json({success:true,data:job});
  } catch (error) { next(error); }
});
router.delete(`${ocrPath}/:jobId`, async (req,res,next) => {
  try { res.json({success:true,data:await cancelOcr(requireRequestScope(),originalKey(req.params),id(req.params.jobId))}); }
  catch (error) { next(error); }
});
router.get(`${ocrPath}/:jobId/proposal`, async (req,res,next) => {
  try { res.json({success:true,data:await readOcrProposal(requireRequestScope(),originalKey(req.params),id(req.params.jobId))}); }
  catch (error) { next(error); }
});
router.put('/:id', requirePermission('create:products'), async (req, res, next) => {
  try { res.set('Cache-Control', 'no-store').json({ success: true, data: await ReceivingDraftService.save(id(req.params.id), req.user!.userId, req.body) }); }
  catch (error) { next(error); }
});
export default router;
