import { prisma } from '../../lib/prisma';
import { requireTenantId } from '../../lib/tenant.context';
import { Prisma } from '@prisma/client';
import { addMonths, format, isValid, parseISO } from 'date-fns';
import { taipeiBusinessDay } from '../../lib/business-day';
import { AppError } from '../../lib/errors';

export class CashFlowService {
    /**
     * Compute cash flow metrics for a given period (YYYY-MM)
     */
    static async getCashFlowStatement(periodStr: string) {
        const tenantId = requireTenantId();
        const date = parseISO(`${periodStr}-01`);
        if (!isValid(date)) throw new Error('Invalid period');

        const first = new Date(`${periodStr}-01T00:00:00.000Z`);
        const next = new Date(`${format(addMonths(date, 1), 'yyyy-MM')}-01T00:00:00.000Z`);
        const calendar = { gte: first, lt: next };
        const instants = { gte: taipeiBusinessDay(first).start, lt: taipeiBusinessDay(next).start };
        const salePeriod = { OR: [{ businessDate: calendar }, { businessDate: null, createdAt: instants }] };

        // One snapshot: do not observe a new payout without its corresponding sale/status.
        const [legacyRefund, revenue, refunds, expenses, inventoryIns] = await prisma.$transaction([
            prisma.order.findFirst({ where: { tenantId, status: 'refunded', ...salePeriod }, select: { id: true } }),
            prisma.order.aggregate({ where: { tenantId, status: 'completed', ...salePeriod }, _sum: { totalAmount: true } }),
            prisma.refundFact.aggregate({ where: { tenantId, businessDate: calendar }, _sum: { amount: true } }),
            prisma.expense.findMany({ where: { tenantId, period: periodStr } }),
            prisma.inventoryTransaction.findMany({
                where: { tenantId, type: 'IN', product: { tenantId }, createdAt: instants },
                include: { product: { select: { costPrice: true } } }
            }),
        ], { isolationLevel: 'RepeatableRead' });
        if (legacyRefund) throw new AppError(409, '舊單缺少退款事實，請核對後再查詢', 'UNRECONCILED_LEGACY_REFUND');

        // The original all-tender revenue estimate is not physical cash collected.
        // Payouts are operating outflows on the posted refund day, even if the
        // original order was sold in a different month or paid by card.
        const operatingInflows = Number(revenue._sum.totalAmount ?? 0);
        const refundPayouts = new Prisma.Decimal(refunds._sum.amount ?? 0);
        const operatingOutflows = expenses.reduce((sum, e) => sum.plus(e.amount), refundPayouts).toNumber();
        const expensesBreakdown = expenses.map((e) => ({
            type: e.type,
            amount: Number(e.amount),
            description: e.description
        }));

        // 3. Investing Outflows (Inventory Purchasing Proxy)
        const investingOutflows = inventoryIns.reduce((sum, tx) => sum + (tx.quantity * Number(tx.product.costPrice)), 0);

        // 4. Net Cash Flow
        const netCashFlow = new Prisma.Decimal(operatingInflows).minus(operatingOutflows).minus(investingOutflows).toNumber();

        // For this SaaS MVP, we mock the Beginning Cash based on a static assumption ($300,000 as per template #13)
        // In a real system, this would be rolled forward iteratively or synced with a bank feed.
        const beginningCash = 300000;
        const endingCash = beginningCash + netCashFlow;

        return {
            period: periodStr,
            beginningCash,
            operatingInflows,
            operatingOutflows,
            investingOutflows,
            financingCashFlow: 0, // Placeholder
            netCashFlow,
            endingCash,
            expensesBreakdown
        };
    }

    /**
     * Get Cash Flow Trend over a 6-month window
     */
    static async getCashFlowTrend(endPeriodStr: string) {
        const endDateObj = parseISO(`${endPeriodStr}-01`);
        if (!isValid(endDateObj)) throw new Error('Invalid end period');

        const periods = [];
        for (let i = 5; i >= 0; i--) {
            const d = new Date(endDateObj.getFullYear(), endDateObj.getMonth() - i, 1);
            periods.push(format(d, 'yyyy-MM'));
        }

        const results = await Promise.all(
            periods.map(period => this.getCashFlowStatement(period))
        );

        // Adjust beginning/ending cash to be sequential for the trend view
        let rollingCash = 300000;

        return results.map((res) => {
            const net = res.netCashFlow;
            const begin = rollingCash;
            rollingCash += net;

            return {
                period: res.period,
                operatingInflows: res.operatingInflows,
                operatingOutflows: res.operatingOutflows,
                investingOutflows: res.investingOutflows,
                netCashFlow: net,
                beginningCash: begin,
                endingCash: rollingCash
            };
        });
    }
}
