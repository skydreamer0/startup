import { fileDenied, releaseFile, type FileRule } from '../../platform/access/file-release';
import { Router, type Request, type Response } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import { ReceivingDraftService } from './receiving-drafts.service';
import { readReceivingOriginal } from './receiving-draft-original.service';
import { AppError } from '../../lib/errors';
import receiptOcrRoutes from './receipt-ocr.routes';
import { uploadReceivingOriginal, listReceivingOriginals } from './original-upload.service';
import { requireRequestScope } from '../../platform/access/request-context';
import { catalogRights } from '../../kernel/v1/catalog.generated';
import {
  assetParams, draftListQuery, draftPage, draftParams, emptyQuery, readDraft, readDraftPage, readSavedDraft,
  receivingReplies, saveReceivingDraftSchema, uploadParams, versionParams, visibleDraft, type SavedDraft,
} from '../../kernel/v1/receiving.generated';

const router = Router();
router.use(authMiddleware);
router.use((_req, res, next) => { res.set('Cache-Control', 'no-store'); next(); });

const originalFile: FileRule = {
  target: 'receipt-original.bin', required: ['read:products', 'read:receipt_originals'], fields: () => ['original'],
};
router.get('/:id/history/:revision/originals/:assetId',
  requirePermission('read:products', fileDenied(originalFile.target)),
  requirePermission('read:receipt_originals', fileDenied(originalFile.target)),
  validate({ params: assetParams, query: emptyQuery }), async (req, res, next) => {
    try {
      const { id, revision, assetId } = assetParams.parse(req.params);
      const bytes = await releaseFile(originalFile, () => readReceivingOriginal(id, Number(revision), assetId));
      res.set('Content-Disposition', 'attachment; filename="receipt-original.bin"')
        .set('X-Content-Type-Options', 'nosniff').type('application/octet-stream').send(bytes);
    } catch (error) { next(error); }
  });

router.use(requirePermission('read:products'));

function wire(data: unknown) {
  return { success: true, data: JSON.parse(JSON.stringify(data)) };
}

function owned<T extends { tenantId: string; ownerId: string }>(value: T): T {
  const scope = requireRequestScope();
  if (scope.tenantId !== value.tenantId || scope.actorId !== value.ownerId || scope.tenantId !== scope.storeId) {
    throw new AppError(404, 'Draft not found');
  }
  return value;
}

function sendDraft(req: Request, res: Response, row: SavedDraft) {
  const data = visibleDraft(owned(row), catalogRights(req.user!.permissions).cost);
  res.json({ success: true, data });
}

router.get('/', validate({ query: draftListQuery }), async (req, res, next) => {
  try {
    const page = Number(req.query.page ?? 1);
    const result = await ReceivingDraftService.list(req.user!.userId, page);
    res.json({ success: true, data: owned(readDraftPage(wire(result), page)) });
  } catch (error) { next(error); }
});
router.use('/:id/history/:revision/originals/:assetId/ocr', receiptOcrRoutes);

router.get('/:id', validate({ params: draftParams, query: emptyQuery }), async (req, res, next) => {
  try {
    const { id } = draftParams.parse(req.params);
    const result = await ReceivingDraftService.get(id, req.user!.userId);
    sendDraft(req, res, readDraft(wire(result), id));
  } catch (error) { next(error); }
});
router.get('/:id/history', validate({ params: draftParams, query: draftPage }), async (req, res, next) => {
  try {
    const { id } = draftParams.parse(req.params);
    const result = await ReceivingDraftService.history(id, req.user!.userId, Number(req.query.page ?? 1));
    res.json(receivingReplies.history.parse(wire(result)));
  } catch (error) { next(error); }
});
router.get('/:id/history/:revision', validate({ params: versionParams, query: emptyQuery }), async (req, res, next) => {
  try {
    const { id, revision } = versionParams.parse(req.params);
    const result = await ReceivingDraftService.version(id, req.user!.userId, Number(revision));
    sendDraft(req, res, readDraft(wire(result), id, Number(revision)));
  } catch (error) { next(error); }
});
router.get('/:id/history/:revision/originals', requirePermission('read:receipt_originals'),
  validate({ params: versionParams, query: emptyQuery }), async (req, res, next) => {
    try {
      const { id, revision } = versionParams.parse(req.params);
      const rows = await listReceivingOriginals(id, Number(revision));
      res.json(receivingReplies.originals.parse(wire(rows)));
    } catch (error) { next(error); }
  });
router.put('/:id/history/:revision/originals/:assetId', requirePermission('upload:receipt_originals'),
  validate({ params: uploadParams, query: emptyQuery }), async (req, res, next) => {
    try {
      const { id, revision, assetId } = uploadParams.parse(req.params);
      const data = await uploadReceivingOriginal(req, { draftId: id, revision: Number(revision), assetId });
      res.json(receivingReplies.uploaded.parse(wire(data)));
    } catch (error) { next(error); }
  });
router.put('/:id', requirePermission('create:products'),
  validate({ params: draftParams, query: emptyQuery, body: saveReceivingDraftSchema }), async (req, res, next) => {
    try {
      const { id } = draftParams.parse(req.params);
      const result = await ReceivingDraftService.save(id, req.user!.userId, req.body);
      sendDraft(req, res, readSavedDraft(wire(result), id, req.body));
    } catch (error) { next(error); }
  });
export default router;
