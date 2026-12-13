import { noRegisterBody, noRegisterQuery, registerId } from '../../kernel/v1/register.generated';
import { Router } from 'express';
import { ShiftController } from './shifts.controller';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { validate } from '../../middleware/validate.middleware';
import { createShiftSchema, closeShiftSchema, getShiftsSchema } from './shifts.schema';

const router = Router();

router.use(authMiddleware);

router.get('/', requirePermission('read:shifts'), validate(getShiftsSchema), ShiftController.getAll);
router.get('/:id', requirePermission('read:shifts'), validate({ params: registerId, query: noRegisterQuery }), ShiftController.getById);
router.post('/', requirePermission('manage:shifts'), validate(createShiftSchema), ShiftController.create);
router.patch('/:id/close', requirePermission('manage:shifts'), validate(closeShiftSchema), ShiftController.close);
router.delete('/:id', requirePermission('manage:shifts'), validate({ params: registerId, query: noRegisterQuery, body: noRegisterBody }), ShiftController.delete);
router.get('/:id/report', requirePermission('read:shifts'), validate({ params: registerId, query: noRegisterQuery }), ShiftController.getReport);

export default router;
