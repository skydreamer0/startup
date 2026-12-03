import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';

const router = Router();
router.use(authMiddleware);
router.get('/stock-locations', async (_req, res) => {
  const scope = requireRequestScope();
  const data = await withScopedTransaction(scope, tx => tx.stockLocation.findMany({
    where: { tenantId: scope.tenantId, storeId: scope.storeId, archivedAt: null },
    select: { id: true, code: true, name: true }, orderBy: [{ code: 'asc' }, { id: 'asc' }],
  }));
  res.json({ success: true, data });
});
export default router;
