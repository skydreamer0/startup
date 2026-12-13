import type { Request } from 'express';
import { analyticsPeriod } from '../../kernel/v1/customer.generated';
import { AppError } from '../../lib/errors';
import { taipeiBusinessDay } from '../../lib/business-day';
import { taipeiReportPeriod } from '../../lib/taipei-period';

export interface PeriodRange {
    startDate: Date;
    endDate: Date;
}

// V1 accepts a calendar month, date or timestamp. Interpret instants in the
// store zone. A calendar label already names the requested month. Validated
// by analyticsPeriod before dispatch. All database ranges exclude endDate.
export function parsePeriodFromRequest(req: Pick<Request, 'query'>): PeriodRange {
    // Reuse the route's strict calendar contract in this exported boundary too.
    const parsed = analyticsPeriod.safeParse(req.query);
    if (!parsed.success) {
        throw new AppError(400, 'Request validation failed', 'VALIDATION_FAILED');
    }
    const { period } = parsed.data;
    const month = period === undefined ? taipeiBusinessDay().date.slice(0, 7)
        : period.length <= 10 ? period.slice(0, 7)
        : taipeiBusinessDay(new Date(period)).date.slice(0, 7);
    const { instants } = taipeiReportPeriod(month);
    return { startDate: instants.gte, endDate: instants.lt };
}
