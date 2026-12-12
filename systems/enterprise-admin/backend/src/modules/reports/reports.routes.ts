import { rankingQuery, reportQuery, reportTrendQuery } from '../../kernel/v1/register.generated';
import { validate } from '../../middleware/validate.middleware';
import { Router } from 'express';
import { ReportsController } from './reports.controller';
import { routePolicy } from '../../lib/admin-route-policy';

const router = Router();

router.use(...routePolicy({ permission: 'read:reports', plan: 'starter' }));

// Margin Endpoints
router.get('/margin', validate({ query: reportQuery }), ReportsController.getMarginAnalysis);
router.get('/margin/trend', validate({ query: reportTrendQuery }), ReportsController.getMarginTrend);

// Cash Flow Endpoints
router.get('/cashflow', validate({ query: reportQuery }), ReportsController.getCashFlowStatement);
router.get('/cashflow/trend', validate({ query: reportTrendQuery }), ReportsController.getCashFlowTrend);

// Sales Ranking Endpoints
router.get('/sales-ranking', validate({ query: rankingQuery }), ReportsController.getSalesRanking);

export default router;
