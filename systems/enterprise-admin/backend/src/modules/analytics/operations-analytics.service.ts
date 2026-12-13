import { v1BonusEstimate } from '../../kernel/v1/customer.generated';
import { prisma } from '../../lib/prisma';
import { requireTenantId } from '../../lib/tenant.context';
import { taipeiReportPeriod } from '../../lib/taipei-period';
import { taipeiBusinessDay } from '../../lib/business-day';
import type {
    KpiSnapshot,
    KpiTrendPoint,
    HeatmapCell,
    BonusGateResult,
} from './analytics.types';

/**
 * Operations-domain analytics: KPIs (gross-margin / CAC / AOV / CCC / LTV),
 * KPI trends, sales heatmap and the bonus-gate status.
 *
 * Extracted from `analytics.service.ts` as part of C-04. The heatmap preserves
 * FIX-01/02 (Taiwan-time bucketing and explicit grid initialization).
 */
export class OperationsAnalyticsService {
    // ─── KPI primitive calculators ───────────────────────────

    /**
     * Calculates the Gross Margin Percentage combined for all completed orders in the given period.
     * Formula: (Revenue - COGS) / Revenue * 100
     */
    static async getGrossMarginPct(startDate: Date, endDate: Date): Promise<number> {
        const tenantId = requireTenantId();
        const orderItems = await prisma.orderItem.findMany({
            where: {
                tenantId,
                product: { tenantId },
                order: {
                    tenantId,
                    status: 'completed',
                    createdAt: { gte: startDate, lt: endDate }
                }
            },
            select: { quantity: true, unitPrice: true, product: { select: { costPrice: true } } }
        });

        if (orderItems.length === 0) return 0;

        let totalRevenue = 0;
        let totalCogs = 0;

        for (const item of orderItems) {
            totalRevenue += item.quantity * Number(item.unitPrice);
            totalCogs += item.quantity * Number(item.product.costPrice);
        }

        if (totalRevenue === 0) return 0;
        return Number((((totalRevenue - totalCogs) / totalRevenue) * 100).toFixed(2));
    }

    /**
     * Calculates Number of New Customers acquired within the period.
     */
    static async getNewCustomersCount(startDate: Date, endDate: Date): Promise<number> {
        return prisma.customer.count({
            where: { tenantId: requireTenantId(), createdAt: { gte: startDate, lt: endDate } }
        });
    }

    /**
     * Calculates Customer Acquisition Cost (CAC) for the period.
     * Formula: Total Marketing Expenses / New Customers Acquired
     */
    static async getCacTwd(startDate: Date, endDate: Date): Promise<number> {
        const periodStr = taipeiBusinessDay(startDate).date.slice(0, 7);

        const marketingExpense = await prisma.expense.aggregate({
            _sum: { amount: true },
            where: {
                tenantId: requireTenantId(),
                type: 'MARKETING',
                period: periodStr
            }
        });

        const totalMarketingSpend = Number(marketingExpense._sum.amount ?? 0);
        if (totalMarketingSpend === 0) return 0;

        const newCustomers = await this.getNewCustomersCount(startDate, endDate);
        if (newCustomers === 0) return totalMarketingSpend; // Technically undefined without customers, return total spend as cost

        return Number((totalMarketingSpend / newCustomers).toFixed(2));
    }

    /**
     * Calculates Average Order Value (AOV).
     * Formula: Total Revenue / Total Number of Orders
     */
    static async getAovTwd(startDate: Date, endDate: Date): Promise<number> {
        const result = await prisma.order.aggregate({
            _sum: { totalAmount: true },
            _count: { id: true },
            where: {
                tenantId: requireTenantId(),
                status: 'completed',
                createdAt: { gte: startDate, lt: endDate }
            }
        });

        const totalRevenue = Number(result._sum.totalAmount ?? 0);
        const totalOrders = result._count.id || 0;

        if (totalOrders === 0) return 0;
        return Number((totalRevenue / totalOrders).toFixed(2));
    }

    /**
     * Quick calculation for Cash Conversion Cycle (CCC).
     * Simplified Formula: DIO + DSO - DPO.
     * For SaaS MVP, we use simplified proxies based on stock and orders.
     */
    static async getCccDays(_startDate: Date, _endDate: Date): Promise<number> {
        // In a real-world scenario, this calculation requires tracking accounts receivable and payable balances.
        // As a proxy for the startup template, we'll return a calculated baseline (e.g., 20 days) modified by stock-out velocity.
        // This will be expanded in Phase 6. For now, returning a static 22 days which is close to the template.
        return 22;
    }

    /**
     * Unified wrapper to fetch all current KPIs
     */
    static async getKpiSnapshot(periodStart: Date, periodEnd: Date): Promise<KpiSnapshot> {
        requireTenantId();
        const [gross_margin_pct, cac_twd, aov_twd, ccc_days] = await Promise.all([
            this.getGrossMarginPct(periodStart, periodEnd),
            this.getCacTwd(periodStart, periodEnd),
            this.getAovTwd(periodStart, periodEnd),
            this.getCccDays(periodStart, periodEnd),
        ]);

        // Mock LTV based on AOV * arbitrary retention
        const ltv_twd = aov_twd * 3.5 * (gross_margin_pct / 100);

        // Bonus logic from doc #11
        const bonus_gate_pass = v1BonusEstimate(gross_margin_pct, ccc_days).gatePass;

        return {
            gross_margin_pct,
            cac_twd,
            aov_twd,
            ccc_days,
            ltv_twd: Number(ltv_twd.toFixed(2)),
            bonus_gate_pass,
            periodStart: periodStart.toISOString(),
            // Keep the inclusive v1 timestamp on the wire. Database predicates are half-open.
            periodEnd: new Date(periodEnd.getTime() - 1).toISOString()
        };
    }

    /**
     * Get KPI trend data over a 6-month rolling window ending at the given period.
     * Returns an array of monthly snapshots suitable for trend charting.
     */
    static async getKpiTrend(endPeriodStr: string): Promise<KpiTrendPoint[]> {
        if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(endPeriodStr)) throw new Error('Invalid end period');
        const { calendar } = taipeiReportPeriod(endPeriodStr);
        const periods: { label: string; start: Date; end: Date }[] = [];
        for (let i = 5; i >= 0; i--) {
            const d = new Date(calendar.gte);
            d.setUTCMonth(d.getUTCMonth() - i);
            const label = d.toISOString().slice(0, 7);
            const { instants } = taipeiReportPeriod(label);
            periods.push({ label, start: instants.gte, end: instants.lt });
        }

        const results = await Promise.all(
            periods.map(async (p) => {
                const snapshot = await this.getKpiSnapshot(p.start, p.end);
                return {
                    period: p.label,
                    gross_margin_pct: snapshot.gross_margin_pct,
                    cac_twd: snapshot.cac_twd,
                    aov_twd: snapshot.aov_twd,
                    ccc_days: snapshot.ccc_days,
                    ltv_twd: snapshot.ltv_twd,
                    bonus_gate_pass: snapshot.bonus_gate_pass
                };
            })
        );

        return results;
    }

    /**
     * Generates a 7×24 grid of order counts and revenue
     * grouped by weekday (0=Sun..6=Sat) and hour (0..23).
     *
     * FIX-01/02: timestamps are shifted +8h to bucket by Taiwan local time;
     * the grid is pre-initialized to 168 cells so empty hours still return
     * `{ orderCount: 0, revenue: 0 }`.
     */
    static async getSalesHeatmap(startDate: Date, endDate: Date): Promise<HeatmapCell[]> {
        requireTenantId();
        const orders = await prisma.order.findMany({
            where: {
                tenantId: requireTenantId(),
                status: 'completed',
                createdAt: { gte: startDate, lt: endDate },
            },
            select: {
                createdAt: true,
                totalAmount: true,
            },
        });

        // Initialize 7×24 grid
        const grid = new Map<string, HeatmapCell>();
        for (let d = 0; d < 7; d++) {
            for (let h = 0; h < 24; h++) {
                grid.set(`${d}-${h}`, { weekday: d, hour: h, orderCount: 0, revenue: 0 });
            }
        }

        for (const order of orders) {
            const taiwanTime = new Date(new Date(order.createdAt).getTime() + 8 * 60 * 60 * 1000);
            const weekday = taiwanTime.getUTCDay();    // 0=Sun
            const hour = taiwanTime.getUTCHours();
            const key = `${weekday}-${hour}`;
            const cell = grid.get(key)!;
            cell.orderCount++;
            cell.revenue += Number(order.totalAmount);
        }

        // Round revenues and return as flat array
        const result = Array.from(grid.values());
        for (const cell of result) {
            cell.revenue = Number(cell.revenue.toFixed(2));
        }

        return result;
    }

    /**
     * Checks whether the current month meets the bonus gate-pass criteria:
     * - Gross Margin ≥ 30%
     * - CCC ≤ 30 days
     * Also estimates the bonus pool based on net profit margin.
     */
    static async getBonusGateStatus(periodStr?: string): Promise<BonusGateResult> {
        requireTenantId();
        const period = periodStr || taipeiBusinessDay().date.slice(0, 7);
        const { instants: { gte: periodStart, lt: periodEnd } } = taipeiReportPeriod(period);
        const kpis = await this.getKpiSnapshot(periodStart, periodEnd);

        // Compute total revenue for bonus pool estimation
        const revenueAgg = await prisma.order.aggregate({
            _sum: { totalAmount: true },
            where: {
                tenantId: requireTenantId(),
                status: 'completed',
                createdAt: { gte: periodStart, lt: periodEnd },
            },
        });
        const totalRevenue = Number(revenueAgg._sum.totalAmount ?? 0);

        const { grossMarginPass, cccPass, gatePass } = v1BonusEstimate(kpis.gross_margin_pct, kpis.ccc_days);

        // Estimated bonus pool: 5% of gross profit (if gate passes)
        const grossProfit = totalRevenue * (kpis.gross_margin_pct / 100);
        const estimatedBonusPool = gatePass ? Number((grossProfit * 0.05).toFixed(0)) : 0;

        return {
            period,
            grossMarginPct: kpis.gross_margin_pct,
            grossMarginPass,
            cccDays: kpis.ccc_days,
            cccPass,
            gatePass,
            estimatedBonusPool,
            totalRevenue: Number(totalRevenue.toFixed(2)),
        };
    }
}
