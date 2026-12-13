import { noQuery, validate } from '../../middleware/validate.middleware';
import { Router } from 'express';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import {
  identityWire, policyChangedResponse, policyChangeV1, policyHistoryResponse, stockLocationsResponse,
} from '../../kernel/v1/identity.generated';

import { changePolicy, history } from '../store-policy/public';
const router = Router();
router.use(authMiddleware);
router.get('/operating-policy', validate({ query: noQuery }), async (_req, res) => {
  const data = await history(requireRequestScope());
  res.set('Cache-Control', 'no-store').json(identityWire(policyHistoryResponse, data));
});
router.post('/operating-policy', validate({ body: policyChangeV1 }), async (req, res) => {
  // The policy repository still owns office, revision and replay decisions.
  const data = await changePolicy(requireRequestScope(), req.body);
  res.set('Cache-Control', 'no-store').json(identityWire(policyChangedResponse, data));
});
router.get('/stock-locations', validate({ query: noQuery }), async (_req, res) => {
  const scope = requireRequestScope();
  const data = await withScopedTransaction(scope, tx => tx.stockLocation.findMany({
    where: { tenantId: scope.tenantId, storeId: scope.storeId, archivedAt: null },
    select: { id: true, code: true, name: true }, orderBy: [{ code: 'asc' }, { id: 'asc' }],
  }));
  res.set('Cache-Control', 'private, no-store').json(identityWire(stockLocationsResponse, data));
});
export default router;
