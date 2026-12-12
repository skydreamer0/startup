import { Router } from 'express';
import { noRegisterQuery } from '../../kernel/v1/register.generated';
import { validate } from '../../middleware/validate.middleware';
import { DashboardController } from './dashboard.controller';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';

const router = Router();

router.use(authMiddleware);

router.get('/kpis', requirePermission('read:dashboard'), validate({ query: noRegisterQuery }), DashboardController.getKPIs);

export default router;
