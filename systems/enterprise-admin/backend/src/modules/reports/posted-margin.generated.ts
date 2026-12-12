// Generated from packages/contracts/src/v2/posted-margin.ts.
import { z } from 'zod';
import { addExactDecimals } from '../../kernel/common/exact-decimal.generated';

// Source amounts can exceed JavaScript safe integer/decimal precision. Never
// coerce an amount on the wire or substitute zero for an unproven observation.
const amount = z.string().max(64).regex(/^-?(?:0|[1-9]\d*)(?:\.\d{0,3}[1-9])?$/).refine(value => value !== '-0');
const count = z.int().nonnegative();
// POSTED_V1 is the only discriminator this report has ever emitted. The
// directory name does not define wire versions. Reject mixed markers before
// unrelated fields are projected away, including those on individual rows.
const absent = z.never().optional();
const unversioned = { version: absent, schemaVersion: absent, resultVersion: absent, payloadVersion: absent };
const metrics = z.object({
  ...unversioned,
  sales: amount.nullable(), refunded: amount.nullable(), revenue: amount.nullable(),
  saleCost: amount.nullable(), returnCost: amount.nullable(), cogs: amount.nullable(), margin: amount.nullable(),
  openingCapital: amount.nullable(), capital: amount.nullable(), turnover: amount.nullable(), inactiveCapital: amount.nullable(),
});
export const postedSort = z.enum(['margin', 'revenue', 'quantity', 'capital', 'inactive']);
const positive = (maximum: number, fallback: number) => z.string().regex(/^[1-9]\d{0,6}(?![\s\S])/)
  .transform(Number).pipe(z.int().max(maximum)).optional().transform(value => value ?? fallback);

export const postedMarginQuery = z.strictObject({
  period: z.string().regex(/^[1-9]\d{3}-(0[1-9]|1[0-2])(?![\s\S])/),
  page: positive(1_000_000, 1), limit: positive(100, 25),
  sort: postedSort.default('margin'),
});
export const postedMarginResponse = z.object({
  ...unversioned, success: z.literal(true), error: absent,
  data: z.object({
    ...unversioned, error: absent,
    basis: z.literal('POSTED_V1'), period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    sort: postedSort, observedAt: z.iso.datetime(), complete: z.boolean(),
    store: z.object({ ...unversioned, code: z.string().min(1), name: z.string().min(1) }),
    pageFingerprint: z.string().regex(/^[0-9a-f]{64}$/),
    days: z.array(z.object({
      ...unversioned,
      businessDate: z.iso.date(), paid: amount, paidBack: amount, netCash: amount.nullable(),
      unresolvedOrders: count, closeStatus: z.enum(['MATCHED', 'CHANGED', 'UNCLOSED']),
    })).max(31),
    page: count.min(1), limit: count.min(1).max(100), total: count,
    summary: metrics.extend({
      paid: amount, paidBack: amount, netCash: amount.nullable(), missingProducts: count, stockMismatches: count,
      unresolvedOrders: count, pendingUnpaidOrders: count,
      matchedDays: count, changedDays: count, unclosedDays: count, reconciled: z.boolean(),
    }),
    items: z.array(metrics.extend({
      id: z.string().min(1), sku: z.string(), name: z.string(), quantity: z.string().max(64).regex(/^(0|[1-9]\d*)$/).nullable(),
      marginPct: amount.nullable(), stockMismatch: z.boolean(),
    })),
  }).refine(({ days, period, summary }) => {
    if (days.some((day, index) => !day.businessDate.startsWith(period + '-') ||
      (index > 0 && day.businessDate <= days[index - 1].businessDate) ||
      (day.unresolvedOrders > 0) !== (day.netCash === null))) return false;
    try {
      const netCash = days.some(day => day.netCash === null) ? null
        : days.reduce((sum, day) => addExactDecimals(sum, day.netCash!), '0');
      return days.filter(day => day.closeStatus === 'MATCHED').length === summary.matchedDays &&
        days.filter(day => day.closeStatus === 'CHANGED').length === summary.changedDays &&
        days.filter(day => day.closeStatus === 'UNCLOSED').length === summary.unclosedDays &&
        days.reduce((sum, day) => sum + day.unresolvedOrders, 0) === summary.unresolvedOrders &&
        days.reduce((sum, day) => addExactDecimals(sum, day.paid), '0') === summary.paid &&
        days.reduce((sum, day) => addExactDecimals(sum, day.paidBack), '0') === summary.paidBack &&
        netCash === summary.netCash;
    } catch { return false; }
  }, 'Daily ledger and month do not agree'),
});
export type PostedSort = z.infer<typeof postedSort>;
export type PostedReport = z.infer<typeof postedMarginResponse>['data'];
