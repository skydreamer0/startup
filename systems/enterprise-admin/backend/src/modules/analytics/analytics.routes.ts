import { Router } from 'express';
import { AnalyticsController } from './analytics.controller';
import { authMiddleware } from '../../middleware/auth.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { requirePlan } from '../../middleware/plan.middleware';
import { validate } from '../../middleware/validate.middleware';
import { analyticsPeriod, bonusQuery, forecastQuery, noCustomerQuery, trendQuery } from '../../kernel/v1/customer.generated';
import { analyticsRateLimit } from '../../middleware/rate-limit.middleware';

const router = Router();

router.use(analyticsRateLimit);

// Protect all analytics routes with authentication and the specific read permission
router.use(authMiddleware);
router.use(requirePermission('read:analytics'));

// Basic KPI dashboard — starter plan
router.get('/kpis', requirePlan('starter'), validate({ query: analyticsPeriod }), AnalyticsController.getKpis);
router.get('/trends', requirePlan('starter'), validate({ query: trendQuery }), AnalyticsController.getTrends);

// CRM Analytics — pro plan
router.get('/rfm', requirePlan('pro'), validate({ query: noCustomerQuery }), AnalyticsController.getRfm);
router.get('/churn-risk', requirePlan('pro'), validate({ query: noCustomerQuery }), AnalyticsController.getChurnRisk);

// Product & Supplier Analytics — pro plan
router.get('/product-abc', requirePlan('pro'), validate({ query: analyticsPeriod }), AnalyticsController.getProductAbc);
router.get('/supplier-ranking', requirePlan('pro'), validate({ query: analyticsPeriod }), AnalyticsController.getSupplierRanking);
router.get('/reorder-forecast', requirePlan('pro'), validate({ query: forecastQuery }), AnalyticsController.getReorderForecast);

// Operational Metrics — pro plan
router.get('/heatmap', requirePlan('pro'), validate({ query: analyticsPeriod }), AnalyticsController.getHeatmap);
router.get('/bonus-gate', requirePlan('pro'), validate({ query: bonusQuery }), AnalyticsController.getBonusGate);

export default router;
