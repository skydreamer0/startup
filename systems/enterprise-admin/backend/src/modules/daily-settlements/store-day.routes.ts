import { Router } from 'express';
import { z } from 'zod';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import { readStoreDay, closeStoreDay } from './store-day-ledger';

const router = Router();
const params = z.object({ day: z.iso.date() });

router.get(
  '/:day',
  requirePermission('read:shifts'),
  validate({
    params,
    query: z.strictObject({
      page: z
        .string()
        .regex(/^[1-9]\d{0,5}$/)
        .optional(),
    }),
  }),
  async (req, res, next) => {
    try {
      res.json({
        success: true,
        data: await readStoreDay(String(req.params.day), Number(req.query.page ?? 1)),
      });
    } catch (error) {
      next(error);
    }
  },
);
router.post(
  '/:day/close',
  requirePermission('manage:shifts'),
  validate({
    params,
    body: z.strictObject({
      fingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    }),
  }),
  async (req, res, next) => {
    try {
      res.json({ success: true, data: await closeStoreDay(String(req.params.day), req.body.fingerprint) });
    } catch (error) {
      next(error);
    }
  },
);
export default router;
