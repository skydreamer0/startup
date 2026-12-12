import {
    analyticsKpiResult, analyticsPeriod, analyticsTrendResult, bonusGateResult, bonusQuery, crmMetricsResult,
    expectCustomer, forecastQuery, heatmapResult, readCustomerWire, reorderForecastResult, trendQuery,
} from '../../../packages/contracts/src/v1/customer';
import {
    readAnalyticsKpisV1, readAnalyticsTrendsV1, readBonusGateV1, readCrmMetricsV1, readReorderForecastV1, readSalesHeatmapV1, readDashboardKpisV1,
} from './contract-client.generated';
import { dashboardResult, readRegister } from '../../../packages/contracts/src/v1/register';
type DashboardKPIs = ReturnType<typeof dashboardResult.parse>['data'];
import type {
    CrmMetrics,
    KpiSnapshot as AnalyticsKPIs,
    KpiTrendPoint as AnalyticsTrend,
    BonusGateResult as BonusGateStatus,
    HeatmapCell,
    ReorderForecastItem,
} from '@pharmasaas/types';

export type {
    DashboardKPIs,
    CrmMetrics,
    AnalyticsKPIs,
    AnalyticsTrend,
    BonusGateStatus,
    HeatmapCell,
    ReorderForecastItem,
};

export const dashboardApi = {
    getKPIs: async (canReadCrm = false): Promise<DashboardKPIs> => {
        const response = await readDashboardKpisV1();
        const raw = response.data;
        if (raw && typeof raw === 'object' && 'data' in raw && raw.data && typeof raw.data === 'object'
            && !Array.isArray(raw.data) && !('interactionsReadable' in raw.data)
            && [raw, raw.data].every(row => !['version','schemaVersion','resultVersion','payloadVersion'].some(key => key in row))) {
            // Older responses do not establish access to interactions. Keep only the aggregate cards.
            response.data = { ...raw, data: { ...raw.data, interactionsReadable: false, recentInteractions: [] } };
        }
        const data = readRegister(dashboardResult, response).data;
        if (!canReadCrm) return { ...data, interactionsReadable: false, recentInteractions: [] };
        return data;
    },
    getCrmMetrics: async (): Promise<CrmMetrics> => {
        return readCustomerWire(crmMetricsResult, await readCrmMetricsV1()).data;
    },
    getAnalyticsKpis: async (period?: string): Promise<AnalyticsKPIs> => {
        const params = analyticsPeriod.parse({ period });
        const row = readCustomerWire(analyticsKpiResult, await readAnalyticsKpisV1({ params })).data;
        if (period?.length === 7) {
            // V1 publishes an inclusive last millisecond. A UTC month or a
            // partial period can share the same midpoint as a Taipei month.
            const first = new Date(period + '-01T00:00:00Z');
            const next = new Date(first);
            next.setUTCMonth(first.getUTCMonth() + 1);
            const taipeiOffset = 8 * 60 * 60 * 1000;
            expectCustomer(Date.parse(row.periodStart) === first.getTime() - taipeiOffset
                && Date.parse(row.periodEnd) === next.getTime() - taipeiOffset - 1);
        }
        return row;
    },
    getAnalyticsTrends: async (to?: string): Promise<AnalyticsTrend[]> => {
        const params = trendQuery.parse({ to });
        const rows = readCustomerWire(analyticsTrendResult, await readAnalyticsTrendsV1({ params })).data;
        expectCustomer(!to || rows[rows.length - 1].period === to);
        return rows;
    },
    getBonusGate: async (period?: string): Promise<BonusGateStatus> => {
        const params = bonusQuery.parse({ period });
        const row = readCustomerWire(bonusGateResult, await readBonusGateV1({ params })).data;
        expectCustomer(!period || row.period === period);
        return row;
    },
    getHeatmap: async (period?: string): Promise<HeatmapCell[]> => {
        const params = analyticsPeriod.parse({ period });
        return readCustomerWire(heatmapResult, await readSalesHeatmapV1({ params })).data;
    },
    getReorderForecast: async (limit = 8): Promise<ReorderForecastItem[]> => {
        const params = forecastQuery.parse({ limit: String(limit) });
        const rows = readCustomerWire(reorderForecastResult, await readReorderForecastV1({ params })).data;
        expectCustomer(rows.length <= limit);
        return rows;
    },
};
