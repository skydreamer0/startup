import { taipeiBusinessDay } from '../../lib/business-day';

/** Stored business_date is a calendar label. Only unlabelled legacy sales use
 * the Taipei midnight instant. Endpoints share the same half-open ranges. */
export function taipeiReportPeriod(period: string) {
    if (!/^\d{4}-(0[1-9]|1[0-2])$/.test(period)) throw new Error('Invalid period');
    const first = new Date(`${period}-01T00:00:00.000Z`);
    const next = new Date(first);
    next.setUTCMonth(next.getUTCMonth() + 1);
    const calendar = { gte: first, lt: next };
    const instants = { gte: taipeiBusinessDay(first).start, lt: taipeiBusinessDay(next).start };
    const salePeriod = { OR: [{ businessDate: calendar }, { businessDate: null, createdAt: instants }] };
    return { calendar, instants, salePeriod };
}
