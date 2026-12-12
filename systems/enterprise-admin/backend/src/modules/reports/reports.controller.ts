import { Request, Response, NextFunction } from 'express';
import { MarginService } from './margin.service';
import { CashFlowService } from './cashflow.service';
import { SalesRankingService } from './sales-ranking.service';
import {
    projectRegister, reportQuery, reportTrendQuery, rankingQuery, marginResult, marginTrendResult,
    cashFlowResult, cashFlowTrendResult, rankingResult,
} from '../../kernel/v1/register.generated';

export class ReportsController {
    static async getMarginAnalysis(req: Request, res: Response, next: NextFunction) {
        try {
            const { period } = reportQuery.parse(req.query);
            const result = await MarginService.getMarginByProduct(period);
            res.json(projectRegister(marginResult, result));
        } catch (error) { next(error); }
    }

    static async getMarginTrend(req: Request, res: Response, next: NextFunction) {
        try {
            const { to } = reportTrendQuery.parse(req.query);
            const result = await MarginService.getMarginTrend(to);
            res.json(projectRegister(marginTrendResult, result));
        } catch (error) { next(error); }
    }

    static async getCashFlowStatement(req: Request, res: Response, next: NextFunction) {
        try {
            const { period } = reportQuery.parse(req.query);
            const result = await CashFlowService.getCashFlowStatement(period);
            res.json(projectRegister(cashFlowResult, result));
        } catch (error) { next(error); }
    }

    static async getCashFlowTrend(req: Request, res: Response, next: NextFunction) {
        try {
            const { to } = reportTrendQuery.parse(req.query);
            const result = await CashFlowService.getCashFlowTrend(to);
            res.json(projectRegister(cashFlowTrendResult, result));
        } catch (error) { next(error); }
    }

    static async getSalesRanking(req: Request, res: Response, next: NextFunction) {
        try {
            const { period, sort = 'revenue', limit = '10' } = rankingQuery.parse(req.query);
            const topProducts = await SalesRankingService.getTopProducts(period, Number(limit), sort);
            const categories = await SalesRankingService.getCategoryBreakdown(period);
            res.json(projectRegister(rankingResult, { period, topProducts, categories }));
        } catch (error) { next(error); }
    }
}
