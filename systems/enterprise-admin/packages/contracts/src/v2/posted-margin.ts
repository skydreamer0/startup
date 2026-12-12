import { z } from 'zod';

// Source amounts can exceed JavaScript safe integer/decimal precision. Never
// coerce an amount on the wire or substitute zero for an unproven observation.
const amount = z.string().max(64).regex(/^-?(?:0|[1-9]\d*)(?:\.\d{0,3}[1-9])?$/).refine(value => value !== '-0');
const count = z.int().nonnegative();
const metrics = z.object({
  sales: amount.nullable(), refunded: amount.nullable(), revenue: amount.nullable(),
  saleCost: amount.nullable(), returnCost: amount.nullable(), cogs: amount.nullable(), margin: amount.nullable(),
  openingCapital: amount.nullable(), capital: amount.nullable(), turnover: amount.nullable(), inactiveCapital: amount.nullable(),
});
export const postedSort = z.enum(['margin', 'revenue', 'quantity', 'capital', 'inactive']);
export const postedMarginResponse = z.object({
  success: z.literal(true),
  data: z.object({
    basis: z.literal('POSTED_V1'), period: z.string().regex(/^\d{4}-(0[1-9]|1[0-2])$/),
    sort: postedSort, observedAt: z.iso.datetime(), complete: z.boolean(),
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
  }),
});
export type PostedSort = z.infer<typeof postedSort>;
export type PostedReport = z.infer<typeof postedMarginResponse>['data'];
