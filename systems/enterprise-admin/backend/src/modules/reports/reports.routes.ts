import { validate } from '../../middleware/validate.middleware';
import { postedMarginQuery, readPostedMargin } from './posted-margin.service';
import { Router } from 'express';
import { ReportsController } from './reports.controller';
import { routePolicy } from '../../lib/admin-route-policy';

const router = Router();

router.use(...routePolicy({ permission: 'read:reports', plan: 'starter' }));

// Separate wire contract from v1's explicitly labelled current-price estimates.
router.get('/posted-margin', validate({ query: postedMarginQuery }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store');
    res.json({ success: true, data: await readPostedMargin(postedMarginQuery.parse(req.query)) });
});

// Margin Endpoints
router.get('/margin', ReportsController.getMarginAnalysis);
router.get('/margin/trend', ReportsController.getMarginTrend);

// Cash Flow Endpoints
router.get('/cashflow', ReportsController.getCashFlowStatement);
router.get('/cashflow/trend', ReportsController.getCashFlowTrend);

// Sales Ranking Endpoints
router.get('/sales-ranking', ReportsController.getSalesRanking);

export default router;
