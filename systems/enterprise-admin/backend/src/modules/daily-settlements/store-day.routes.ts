import { Router } from 'express';
import { z } from 'zod';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import {closeCorrections,correction} from './close-corrections';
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
router.get('/:day/corrections',requirePermission('read:shifts'),validate({params}),async(req,res)=>{
 res.set('Cache-Control','no-store').json({success:true,data:await closeCorrections(String(req.params.day))});
});
router.post('/:day/corrections',requirePermission('manage:shifts'),validate({params,body:correction}),async(req,res)=>{
 res.json({success:true,data:await closeCorrections(String(req.params.day),req.body)});
});
export default router;
