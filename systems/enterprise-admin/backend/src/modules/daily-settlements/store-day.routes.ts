import { Router } from 'express';
import {
  correctionHistoryResult, correctionResult, noRegisterQuery, projectRegister, storeDayClosedResult,
  storeDayCloseBody, storeDayParams as params, storeDayQuery, storeDayResult,
} from '../../kernel/v1/register.generated';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import { closeCorrections, correction } from './close-corrections';
import { readStoreDay, closeStoreDay } from './store-day-ledger';

const router = Router();

router.get(
  '/:day',
  requirePermission('read:shifts'),
  validate({ params, query: storeDayQuery }),
  async (req, res, next) => {
    try {
      const data = await readStoreDay(String(req.params.day), Number(req.query.page ?? 1));
      res.set('Cache-Control', 'no-store').json(projectRegister(storeDayResult, data));
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/:day/close',
  requirePermission('manage:shifts'),
  validate({ params, query: noRegisterQuery, body: storeDayCloseBody }),
  async (req, res, next) => {
    try {
      const data = await closeStoreDay(String(req.params.day), req.body.fingerprint);
      res.json(projectRegister(storeDayClosedResult, data));
    } catch (error) {
      next(error);
    }
  },
);
router.get(
  '/:day/corrections',
  requirePermission('read:shifts'),
  validate({ params, query: noRegisterQuery }),
  async (req, res) => {
    const data = await closeCorrections(String(req.params.day));
    res.set('Cache-Control', 'no-store').json(projectRegister(correctionHistoryResult, data));
  },
);
router.post(
  '/:day/corrections',
  requirePermission('manage:shifts'),
  validate({ params, query: noRegisterQuery, body: correction }),
  async (req, res) => {
    const data = await closeCorrections(String(req.params.day), req.body);
    res.json(projectRegister(correctionResult, data));
  },
);
export default router;
