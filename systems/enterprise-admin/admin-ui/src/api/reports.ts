import {
    readCashFlowTrendV1, readCashFlowV1, readMarginEstimateV1, readMarginTrendV1, readSalesRankingV1,
} from './contract-client.generated';
import type { CashFlowStatement, MarginAnalysis, SalesRankingProduct } from '@pharmasaas/types';
import {
    cashFlowResult, cashFlowTrendResult, expectRegister, marginResult, marginTrendResult, rankingQuery,
    rankingResult, readRegister, reportQuery, reportTrendQuery,
} from '../../../packages/contracts/src/v1/register';

export type { CashFlowStatement, MarginAnalysis, SalesRankingProduct };

function checkedTrend<T extends { period: string }>(rows: T[], to: string) {
    const month = (period: string) => Number(period.slice(0, 4)) * 12 + Number(period.slice(5));
    const end = month(to);
    expectRegister(rows.every((row, i) => month(row.period) === end - rows.length + 1 + i));
    return rows;
}

export const reportsApi = {
    getMarginAnalysis: async (period: string, signal?: AbortSignal): Promise<MarginAnalysis> => {
        const params = reportQuery.parse({ period });
        const { data } = readRegister(marginResult, await readMarginEstimateV1({ params, signal }));
        expectRegister(data.period === period);
        return data;
    },
    getMarginTrend: async (to: string, signal?: AbortSignal) => {
        const params = reportTrendQuery.parse({ to });
        const response = await readMarginTrendV1({ params, signal });
        return checkedTrend(readRegister(marginTrendResult, response).data, to);
    },
    getCashFlowStatement: async (period: string, signal?: AbortSignal): Promise<CashFlowStatement> => {
        const params = reportQuery.parse({ period });
        const response = await readCashFlowV1({ params, signal });
        const { data } = readRegister(cashFlowResult, response);
        expectRegister(data.period === period);
        return { ...data, expensesBreakdown: data.expensesBreakdown.map(expense =>
            ({ ...expense, description: expense.description ?? undefined })) };
    },
    getCashFlowTrend: async (to: string, signal?: AbortSignal) => {
        const params = reportTrendQuery.parse({ to });
        const response = await readCashFlowTrendV1({ params, signal });
        return checkedTrend(readRegister(cashFlowTrendResult, response).data, to);
    },
    getSalesRanking: async (period: string, sort: 'revenue' | 'quantity' = 'revenue', limit = 10, signal?: AbortSignal) => {
        const params = rankingQuery.parse({ period, sort, limit: String(limit) });
        const response = await readSalesRankingV1({ params, signal });
        const { data } = readRegister(rankingResult, response);
        expectRegister(data.period === period && data.topProducts.length <= limit
            && data.topProducts.every((row, index, products) => !index || row[sort] <= products[index - 1][sort]));
        return data;
    },
};
