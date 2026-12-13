import type { Request } from 'express';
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
    const period: unknown = req.query.period;
    if (period !== undefined && typeof period !== 'string') {
        throw new AppError(400, 'Request validation failed', 'VALIDATION_FAILED');
    }
    const month = period === undefined ? taipeiBusinessDay().date.slice(0, 7)
        : period.length <= 10 ? period.slice(0, 7)
        : taipeiBusinessDay(new Date(period)).date.slice(0, 7);
    const { instants } = taipeiReportPeriod(month);
    return { startDate: instants.gte, endDate: instants.lt };
}
