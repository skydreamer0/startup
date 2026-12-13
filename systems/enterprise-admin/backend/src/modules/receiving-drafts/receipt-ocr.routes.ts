import { Router } from 'express';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import { requireRequestScope } from '../../platform/access/request-context';
import { cancelOcr, readOcrProposal, readOcrStatus, scheduleOcr } from '../../platform/jobs/ocr-jobs';
import {
  ocrOriginalParams, ocrJobParams, ocrEmptyQuery, ocrScheduleBody, ocrStatusResponse,
  ocrJobResponse, ocrCancelResponse, ocrProposalResponse,
} from '../../platform/jobs/receipt-ocr.generated';

const router = Router({ mergeParams: true });
router.use((_req, res, next) => { res.set('Cache-Control', 'private, no-store'); next(); });
router.use(requirePermission('read:receipt_originals'));

function original(p: { id: string; revision: string; assetId: string }) {
  return { draftId: p.id.toLowerCase(), revision: Number(p.revision), assetId: p.assetId.toLowerCase() };
}

router.get('/', validate({ params: ocrOriginalParams, query: ocrEmptyQuery }), async (req, res) => {
  const key = original(ocrOriginalParams.parse(req.params));
  const data = await readOcrStatus(requireRequestScope(), key);
  res.json(ocrStatusResponse.parse({ success: true, data }));
});
router.post('/', validate({ params: ocrOriginalParams, query: ocrEmptyQuery, body: ocrScheduleBody }), async (req, res) => {
  const key = original(ocrOriginalParams.parse(req.params));
  const { sha256, predecessor } = ocrScheduleBody.parse(req.body);
  const data = await scheduleOcr(requireRequestScope(), { ...key, sha256 }, predecessor);
  res.json(ocrJobResponse.parse({ success: true, data }));
});
router.delete('/:jobId', validate({ params: ocrJobParams, query: ocrEmptyQuery }), async (req, res) => {
  const p = ocrJobParams.parse(req.params);
  const data = await cancelOcr(requireRequestScope(), original(p), p.jobId.toLowerCase());
  res.json(ocrCancelResponse.parse({ success: true, data }));
});
router.get('/:jobId/proposal', validate({ params: ocrJobParams, query: ocrEmptyQuery }), async (req, res) => {
  const p = ocrJobParams.parse(req.params);
  const data = await readOcrProposal(requireRequestScope(), original(p), p.jobId.toLowerCase());
  res.json(ocrProposalResponse.parse({ success: true, data }));
});
export default router;
