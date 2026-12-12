import { Request, Response, NextFunction } from 'express';
import { startOfMonth, endOfMonth, parseISO, isValid } from 'date-fns';
import {
    analyticsContact, analyticsKpiResult, analyticsTrendResult, bonusGateResult, churnRiskResult, heatmapResult,
    productAbcResult, projectCustomerWire, reorderForecastResult, rfmResult, supplierRankingResult,
} from '../../kernel/v1/customer.generated';
import { CrmAnalyticsService } from './crm-analytics.service';
import { ProductAnalyticsService } from './product-analytics.service';
import { OperationsAnalyticsService } from './operations-analytics.service';
import { parsePeriodFromRequest } from './analytics.shared';

/**
 * Analytics HTTP entry point.
 *
 * Per C-04 the service layer is split into three sub-services
 * (CRM / Product / Operations). The controller stays as the single
 * entry point so route paths and response shapes remain stable for
 * the admin-ui consumer.
 */
export class AnalyticsController {
    // ─── Operations: KPIs ────────────────────────────────────

    static async getKpis(req: Request, res: Response, next: NextFunction) {
        try {
            const period = req.query.period as string;

            let startDate: Date;
            let endDate: Date;

            if (period && isValid(parseISO(period))) {
                const date = parseISO(period);
                startDate = startOfMonth(date);
                endDate = endOfMonth(date);
            } else {
                // Default to current month
                const now = new Date();
                startDate = startOfMonth(now);
                endDate = endOfMonth(now);
            }

            const kpis = await OperationsAnalyticsService.getKpiSnapshot(startDate, endDate);

            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(analyticsKpiResult, kpis));
        } catch (err) { next(err); }
    }

    static async getTrends(req: Request, res: Response, next: NextFunction) {
        try {
            const to = req.query.to as string;
            const period = to || `${new Date().getFullYear()}-${String(new Date().getMonth() + 1).padStart(2, '0')}`;

            const trends = await OperationsAnalyticsService.getKpiTrend(period);

            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(analyticsTrendResult, trends));
        } catch (err) { next(err); }
    }

    // ─── CRM: RFM Segmentation ──────────────────────────────

    static async getRfm(req: Request, res: Response, next: NextFunction) {
        try {
            const contacts = req.user?.permissions.includes('read:crm') === true;
            const { summary, customers } = await CrmAnalyticsService.getRfmSegmentation(contacts);
            const data = { summary, customers: customers.map(row => analyticsContact(row, contacts)) };
            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(rfmResult, data));
        } catch (err) { next(err); }
    }

    // ─── CRM: Churn Risk ────────────────────────────────────

    static async getChurnRisk(req: Request, res: Response, next: NextFunction) {
        try {
            const contacts = req.user?.permissions.includes('read:crm') === true;
            const result = await CrmAnalyticsService.getChurnRisk(contacts);
            const data = result.map(row => analyticsContact(row, contacts));
            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(churnRiskResult, data));
        } catch (err) { next(err); }
    }

    // ─── Product: ABC Analysis ──────────────────────────────

    static async getProductAbc(req: Request, res: Response, next: NextFunction) {
        try {
            const { startDate, endDate } = parsePeriodFromRequest(req);
            const result = await ProductAnalyticsService.getProductAbcAnalysis(startDate, endDate);

            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(productAbcResult, result));
        } catch (err) { next(err); }
    }

    // ─── Product: Supplier Ranking ──────────────────────────

    static async getSupplierRanking(req: Request, res: Response, next: NextFunction) {
        try {
            const { startDate, endDate } = parsePeriodFromRequest(req);
            const result = await ProductAnalyticsService.getSupplierRanking(startDate, endDate);

            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(supplierRankingResult, result));
        } catch (err) { next(err); }
    }

    // ─── Operations: Sales Heatmap ──────────────────────────

    static async getReorderForecast(req: Request, res: Response, next: NextFunction) {
        try {
            const rawLimit = Number(req.query.limit);
            const limit = Number.isFinite(rawLimit) && rawLimit > 0 ? rawLimit : undefined;
            const result = await ProductAnalyticsService.getReorderForecast(limit);

            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(reorderForecastResult, result));
        } catch (err) { next(err); }
    }
    static async getHeatmap(req: Request, res: Response, next: NextFunction) {
        try {
            const { startDate, endDate } = parsePeriodFromRequest(req);
            const result = await OperationsAnalyticsService.getSalesHeatmap(startDate, endDate);

            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(heatmapResult, result));
        } catch (err) { next(err); }
    }

    // ─── Operations: Bonus Gate Status ──────────────────────

    static async getBonusGate(req: Request, res: Response, next: NextFunction) {
        try {
            const period = req.query.period as string | undefined;
            const result = await OperationsAnalyticsService.getBonusGateStatus(period);

            res.set('Cache-Control', 'private, no-store').json(projectCustomerWire(bonusGateResult, result));
        } catch (err) { next(err); }
    }
}
