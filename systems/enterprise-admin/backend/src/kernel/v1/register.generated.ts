// Generated from packages/contracts/src/v1/register.ts.
// Existing v1 admin routes, including the versioned store-day subresource.
// The generated backend copy is standalone. Keep Zod as its sole dependency.
import { z } from 'zod';

const text = z.string();
const id = text.min(1);
const pathId = id.refine(value => value !== '.' && value !== '..' && !/[/\\?#\s]/.test(value));
const count = z.int().nonnegative();
const instant = z.iso.datetime({ offset: true });
const month = text.regex(/^\d{4}-(?:0[1-9]|1[0-2])(?![\s\S])/);
const positiveInt = text.regex(/^[1-9]\d{0,9}(?![\s\S])/).refine(value => Number(value) <= 2_147_483_647);
const decimal12 = /^-?(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?(?![\s\S])/;
// Numeric inputs match the existing JSON API. Do not round a fifth decimal
// place or convert a signed refund-only settlement into a positive amount.
const amount = z.number().min(-99999999.9999).max(99999999.9999).refine(value => decimal12.test(String(value)));
const drawer = z.number().min(0).max(99999999.9999).refine(value => decimal12.test(String(value)));
const money = z.union([text.regex(decimal12), amount]);
const totalText = text.regex(/^-?(?:0|[1-9]\d*)(?:\.\d{1,4})?(?![\s\S])/);
const success = <T extends z.ZodType>(data: T) => z.object({ success: z.literal(true), data });

export const registerId = z.strictObject({ id: pathId });
export const noRegisterQuery = z.strictObject({});
export const noRegisterBody = z.strictObject({}).optional();

// V1 settlement dates are inclusive instants. A bare filter date retains
// the legacy UTC midnight interpretation. A v2 day is a Taipei calendar label.
const filterDate = z.union([z.iso.date(), instant]);
export function legacySettlementInstant(date: string) {
  return z.iso.date().parse(date) + 'T00:00:00.000Z';
}
export const settlementQuery = z.strictObject({
  shiftId: pathId.optional(), startDate: filterDate.optional(), endDate: filterDate.optional(),
}).refine(({ startDate, endDate }) => !startDate || !endDate || Date.parse(startDate) <= Date.parse(endDate));
export const calculateSettlementBody = z.strictObject({ shiftId: pathId });
export const createSettlementBody = z.strictObject({
  shiftId: pathId, date: z.iso.datetime(), totalOrders: count.max(2_147_483_647).default(0),
  totalSales: amount.default(0), cashAmount: amount.default(0), cardAmount: amount.default(0),
  linePayAmount: amount.default(0), otherAmount: amount.default(0), notes: text.optional(),
});
const settlement = z.object({
  id, shiftId: id, date: instant, totalOrders: count, totalSales: money, cashAmount: money,
  cardAmount: money, linePayAmount: money, otherAmount: money,
  confirmedAt: instant.nullable(), notes: text.nullable(),
});
const staff = z.object({ id, fullName: text });
const shiftStatus = z.enum(['OPEN', 'CLOSED']);
const shiftSummary = z.object({ id, status: shiftStatus, openedAt: instant, staff });
const settlementSummary = settlement.extend({ shift: shiftSummary.extend({ closedAt: instant.nullable() }) });
export const listSettlementsResult = success(z.array(settlementSummary));
export const calculationResult = success(z.object({
  shiftId: id, totalOrders: count, totalSales: z.number(), cashAmount: z.number(),
  cardAmount: z.number(), linePayAmount: z.number(), otherAmount: z.number(),
}));
export const createdSettlementResult = success(settlement.extend({ shift: shiftSummary }));
export const confirmedSettlementResult = success(settlement.extend({ confirmedAt: instant }));

export const shiftQuery = z.strictObject({ status: shiftStatus.optional() });
export const openShiftBody = z.strictObject({ staffId: z.uuid(), openingCash: drawer.optional(), notes: text.optional() });
export const closeShiftBody = z.strictObject({ closingCash: drawer, notes: text.optional() });
const shift = z.object({
  id, staffId: id, status: shiftStatus, openingCash: money, closingCash: money.nullable(),
  openedAt: instant, closedAt: instant.nullable(), notes: text.nullable(),
});
const staffed = shift.extend({ staff });
export const listShiftsResult = success(z.array(staffed.extend({
  _count: z.object({ orders: count, settlements: count }),
})));
export const shiftDetailResult = success(staffed.extend({
  orders: z.array(z.object({
    id, totalAmount: money, paymentMethod: text, status: id, createdAt: instant,
  })),
  settlements: z.array(settlement),
}));
export const settlementDetailResult = success(settlement.extend({ shift: staffed }));
export const openedShiftResult = success(staffed.extend({
  status: z.literal('OPEN'), closedAt: z.null(), closingCash: z.null(),
}));
export const closedShiftResult = success(shift.extend({
  status: z.literal('CLOSED'), closedAt: instant, closingCash: money,
}));
export const deletedShiftResult = success(z.null());
export const shiftReportResult = success(z.object({
  shiftId: id, staffName: text, openedAt: instant, closedAt: instant.nullable(), openingCash: z.number(),
  closingCash: z.number().nullable(), orderCount: count, refundCount: count, grossSales: z.number(),
  discountTotal: z.number(), refundTotal: z.number(), netTotal: z.number(),
  paymentBreakdown: z.record(id, z.number()), cashBalance: z.number(),
}));

const fingerprint = text.regex(/^[0-9a-f]{64}(?![\s\S])/);
export const storeDayParams = z.strictObject({ day: z.iso.date() });
export const storeDayQuery = z.strictObject({ page: text.regex(/^[1-9]\d{0,5}(?![\s\S])/).optional() });
export const storeDayCloseBody = z.strictObject({ fingerprint });
const dayEvent = z.object({
  kind: z.enum(['PAYMENT', 'REFUND', 'UNRECONCILED_ORDER']), id, orderId: id,
  orderNumber: text.nullable(), method: text.nullable(), amount: totalText.nullable(), occurredAt: instant,
}).refine(row => row.kind === 'UNRECONCILED_ORDER'
  ? row.method === null && row.amount === null : row.method !== null && row.amount !== null);
export const storeDayLedger = z.object({
  version: z.literal(2), date: z.iso.date(), storeId: id, paid: totalText, refunded: totalText,
  netCash: totalText.nullable(), unresolved: count, fingerprint,
  closedId: id.nullable(), closedAt: instant.nullable(), changedAfterClose: z.boolean(),
  total: count, page: z.int().positive(), pageSize: z.int().positive(), events: z.array(dayEvent),
}).refine(day =>
  (day.closedId === null) === (day.closedAt === null)
  && (!day.changedAfterClose || day.closedId !== null)
  && (day.unresolved === 0) === (day.netCash !== null)
  && day.unresolved <= day.total
  && day.events.length === Math.min(day.pageSize, Math.max(0, day.total - (day.page - 1) * day.pageSize))
  && day.events.filter(row => row.kind === 'UNRECONCILED_ORDER').length <= day.unresolved);
export const storeDayResult = success(storeDayLedger);
export const storeDayClosedResult = success(storeDayLedger.refine(day =>
  day.closedId !== null && day.unresolved === 0 && day.page === 1));
export const correctionBody = z.strictObject({
  id: z.uuid(), expectedRevision: count.max(Number.MAX_SAFE_INTEGER - 1),
  correctedCashNet: text.regex(decimal12), evidenceRef: text.trim().min(1).max(120),
  reason: text.trim().min(1).max(300), closeId: z.uuid(), fingerprint,
});
export type CorrectionBody = z.infer<typeof correctionBody>;
export const correctionHistoryResult = success(z.object({
  closeId: id, fingerprint, originalCashNet: totalText, amendedCashNet: totalText,
  entries: z.array(z.object({
    id, userId: id, oldValue: totalText, reason: text, createdAt: instant,
    version: z.object({ revision: z.int().positive(), cashNet: totalText, evidenceRef: id }),
  })),
}).refine(history =>
  history.entries.every((entry, index, rows) => entry.version.revision === index + 1
    && entry.oldValue === (index ? rows[index - 1].version.cashNet : history.originalCashNet))
  && history.amendedCashNet === (history.entries[history.entries.length - 1]?.version.cashNet ?? history.originalCashNet)));
export const correctionResult = success(z.object({ id: z.uuid(), revision: z.int().positive() }));

const expenseType = text.refine(value => value.trim().length > 0);
export const expenseQuery = z.strictObject({
  period: month.optional(), type: expenseType.optional(), page: positiveInt.optional(), limit: positiveInt.optional(),
}).refine(({ page, limit }) => (Number(page ?? 1) - 1) * Number(limit ?? 50) <= 2_147_483_647);
export const expenseBody = z.strictObject({ type: expenseType, amount, description: text.optional(), period: month });
export const expenseUpdateBody = expenseBody.partial().refine(body => Object.values(body).some(value => value !== undefined));
const expense = z.object({
  id, type: expenseType, amount: money, description: text.nullable(), period: month, createdAt: instant,
});
export const expenseListResult = success(z.object({
  total: count, page: z.int().positive(), limit: z.int().positive(), data: z.array(expense),
}));
export const expenseResult = success(expense);
export const deletedExpenseResult = success(z.object({ message: z.literal('Expense deleted successfully') }));

const interaction = z.object({
  id, type: text, content: text.nullable(), interactedAt: instant, customer: z.object({ name: text.nullable() }),
});
export const dashboardResult = success(z.object({
  customers: z.object({ total: count, newThisMonth: count }),
  revenue: z.object({ totalLifetime: z.number() }),
  inventory: z.object({
    totalProducts: count, lowStockCount: count,
    lowStockItems: z.array(z.object({ name: text, sku: text, stockQuantity: z.int(), safetyStock: z.int() })).max(5),
  }),
  suppliers: z.object({ avgDeliveryReliability: z.number().nullable(), avgDefectRate: z.number().nullable() }),
  interactionsReadable: z.boolean(), recentInteractions: z.array(interaction).max(5),
}).refine(data => data.interactionsReadable || data.recentInteractions.length === 0));

// These historical v1 analytics are estimates. A successful parse is not
// evidence of posted cost, a cash reconciliation, or a replacement ledger.
export const reportQuery = z.strictObject({ period: month });
export const reportTrendQuery = z.strictObject({ to: month });
export const rankingQuery = z.strictObject({
  period: month, sort: z.enum(['revenue', 'quantity']).optional(), limit: positiveInt.optional(),
});
const marginProduct = z.object({
  id, sku: text, name: text, revenue: z.number(), cogs: z.number(), qty: z.int(),
  margin: z.number(), marginPct: z.number(), contributionPct: z.number(),
});
export const marginResult = success(z.object({
  period: month, products: z.array(marginProduct),
  summary: z.object({ totalRevenue: z.number(), totalCogs: z.number(), totalMargin: z.number(), totalMarginPct: z.number() }),
}));
export const marginTrendResult = success(z.array(z.object({
  period: month, revenue: z.number(), margin: z.number(), marginPct: z.number(),
})).min(1).max(6));
const cashFlow = z.object({
  period: month, beginningCash: z.number(), operatingInflows: z.number(), operatingOutflows: z.number(),
  investingOutflows: z.number(), netCashFlow: z.number(), endingCash: z.number(),
});
export const cashFlowResult = success(cashFlow.extend({
  financingCashFlow: z.number(),
  expensesBreakdown: z.array(z.object({ type: text, amount: z.number(), description: text.nullable().optional() })),
}));
export const cashFlowTrendResult = success(z.array(cashFlow).min(1).max(6));
export const rankingResult = success(z.object({
  period: month,
  topProducts: z.array(z.object({
    id, sku: text, name: text, categoryName: text, revenue: z.number(), quantity: z.int(), margin: z.number(), marginPct: z.number(),
  })),
  categories: z.array(z.object({ category: text, revenue: z.number(), quantity: z.int() })),
}));

interface HttpResult { status: number; data: unknown }
export function expectRegister(condition: unknown): asserts condition {
  if (!condition) throw new Error('未取得與本次作業相符的回應，請先重新查詢核對。');
}
function checkVersion(raw: unknown, version: 1 | 2) {
  if (raw === null || typeof raw !== 'object' || Array.isArray(raw)) return;
  for (const field of ['version', 'schemaVersion', 'payloadVersion', 'resultVersion']) {
    if (Object.prototype.hasOwnProperty.call(raw, field)) expectRegister(Reflect.get(raw, field) === version);
  }
}

// V1 did not require a version tag. An explicit mismatched tag, a 202, or a
// receipt for another command is not confirmation, including after a timeout.
export function readRegister<S extends z.ZodType>(
  schema: S, response: HttpResult, code = 200, version: 1 | 2 = 1,
): z.output<S> {
  if (response.status === 401 || response.status === 403) throw { status: response.status };
  expectRegister(response.status === code);
  const raw = response.data;
  expectRegister(!raw || typeof raw !== 'object' || Reflect.get(raw, 'error') == null);
  checkVersion(raw, version);
  if (raw !== null && typeof raw === 'object') {
    const data: unknown = Reflect.get(raw, 'data');
    if (Array.isArray(data)) data.forEach(row => checkVersion(row, version));
    else checkVersion(data, version);
  }
  const result = schema.safeParse(raw);
  expectRegister(result.success);
  return result.data;
}

// Prisma Decimal and Date have JSON encodings different from their in-process
// types. Project their wire representation before sending to Express.
export function projectRegister<S extends z.ZodType>(schema: S, data: unknown): z.output<S> {
  const raw: unknown = JSON.parse(JSON.stringify({ success: true, data }));
  const parsed = schema.safeParse(raw);
  if (!parsed.success) throw new Error('Invalid register result');
  return parsed.data;
}

export function readOpenedShift(response: HttpResult, body: z.output<typeof openShiftBody>) {
  const result = readRegister(openedShiftResult, response, 201);
  expectRegister(result.data.staffId === body.staffId && result.data.staff.id === body.staffId
    && Number(result.data.openingCash) === (body.openingCash ?? 0)
    && result.data.notes === (body.notes ?? null));
  return result;
}
export function readClosedShift(response: HttpResult, shiftId: string, body: z.output<typeof closeShiftBody>) {
  const result = readRegister(closedShiftResult, response);
  expectRegister(result.data.id === shiftId && Number(result.data.closingCash) === body.closingCash
    && (body.notes === undefined || result.data.notes === body.notes));
  return result;
}
export function readShiftReport(response: HttpResult, shiftId: string) {
  const result = readRegister(shiftReportResult, response);
  expectRegister(result.data.shiftId === shiftId);
  return result;
}

export const registerOperations = [
  {
    method: 'get', path: '/shifts', operationId: 'listShiftsV1', query: shiftQuery, result: listShiftsResult,
    description: 'Read shifts, optionally filtered by status, with staff names and counts.',
  },
  {
    method: 'get', path: '/shifts/{id}', operationId: 'readShiftV1', params: registerId, result: shiftDetailResult,
    description: 'Read a shift with recent order summaries and settlements.',
  },
  {
    method: 'post', path: '/shifts', operationId: 'openShiftV1', body: openShiftBody, result: openedShiftResult, code: 201,
    description: 'Open a drawer for the selected staff member under the existing store policy.',
  },
  {
    method: 'patch', path: '/shifts/{id}/close', operationId: 'closeShiftV1', params: registerId,
    body: closeShiftBody, result: closedShiftResult, description: 'Record the counted cash once for an open drawer.',
  },
  {
    method: 'delete', path: '/shifts/{id}', operationId: 'deleteShiftV1', params: registerId, result: deletedShiftResult,
    description: 'Remove an eligible empty legacy shift subject to store policy.',
  },
  {
    method: 'get', path: '/shifts/{id}/report', operationId: 'readShiftReportV1', params: registerId,
    result: shiftReportResult, description: 'Report gross tender, actual payouts and net balance for the specified shift.',
  },
  {
    method: 'get', path: '/daily-settlements', operationId: 'listSettlementsV1',
    query: settlementQuery, result: listSettlementsResult,
    description: 'Read legacy settlements with inclusive instant filters. Bare dates mean midnight UTC.',
  },
  {
    method: 'get', path: '/daily-settlements/{id}', operationId: 'readSettlementV1',
    params: registerId, result: settlementDetailResult, description: 'Read a legacy settlement and its shift.',
  },
  {
    method: 'post', path: '/daily-settlements/calculate', operationId: 'calculateSettlementV1',
    body: calculateSettlementBody, result: calculationResult, description: 'Calculate signed tender totals without writing.',
  },
  {
    method: 'post', path: '/daily-settlements', operationId: 'createSettlementV1', code: 201,
    body: createSettlementBody, result: createdSettlementResult, description: 'Record a legacy shift settlement at a UTC instant.',
  },
  {
    method: 'post', path: '/daily-settlements/{id}/confirm', operationId: 'confirmSettlementV1',
    params: registerId, result: confirmedSettlementResult, description: 'Confirm an eligible legacy settlement once.',
  },
  {
    method: 'get', path: '/daily-settlements/v2/store-days/{day}', operationId: 'readStoreDayV2',
    params: storeDayParams, query: storeDayQuery, result: storeDayResult,
    description: 'Read one page of payments, refunds and unresolved orders for a Taipei business date.',
  },
  {
    method: 'post', path: '/daily-settlements/v2/store-days/{day}/close', operationId: 'closeStoreDayV2',
    params: storeDayParams, body: storeDayCloseBody, result: storeDayClosedResult,
    description: 'Close a verified store day against its exact snapshot fingerprint.',
  },
  {
    method: 'get', path: '/daily-settlements/v2/store-days/{day}/corrections', operationId: 'readCloseCorrectionsV2',
    params: storeDayParams, result: correctionHistoryResult, description: 'Read the ordered cash count corrections for a close.',
  },
  {
    method: 'post', path: '/daily-settlements/v2/store-days/{day}/corrections', operationId: 'appendCloseCorrectionV2',
    params: storeDayParams, body: correctionBody, result: correctionResult,
    description: 'Append an approved cash correction using the same command ID and revision for a retry.',
  },
  {
    method: 'get', path: '/expenses', operationId: 'listExpensesV1', query: expenseQuery, result: expenseListResult,
    description: 'Read expenses by reporting month and type, with one-based pagination.',
  },
  {
    method: 'post', path: '/expenses', operationId: 'createExpenseV1', code: 201,
    body: expenseBody, result: expenseResult, description: 'Record an expense with up to four decimal places.',
  },
  {
    method: 'put', path: '/expenses/{id}', operationId: 'updateExpenseV1', params: registerId,
    body: expenseUpdateBody, result: expenseResult, description: 'Update the supplied expense fields.',
  },
  {
    method: 'delete', path: '/expenses/{id}', operationId: 'deleteExpenseV1',
    params: registerId, result: deletedExpenseResult, description: 'Delete the specified expense.',
  },
  {
    method: 'get', path: '/dashboard/kpis', operationId: 'readDashboardKpisV1', result: dashboardResult,
    description: 'Read dashboard totals. Recent customer interactions require read:crm.',
  },
  {
    method: 'get', path: '/reports/margin', operationId: 'readMarginEstimateV1',
    query: reportQuery, required: ['period'], result: marginResult, description: 'Read the legacy product margin estimate for a Taipei month.',
  },
  {
    method: 'get', path: '/reports/margin/trend', operationId: 'readMarginTrendV1',
    query: reportTrendQuery, required: ['to'], result: marginTrendResult, description: 'Read the estimated trend through the chosen month.',
  },
  {
    method: 'get', path: '/reports/cashflow', operationId: 'readCashFlowV1',
    query: reportQuery, required: ['period'], result: cashFlowResult, description: 'Read the existing monthly cash flow estimate.',
  },
  {
    method: 'get', path: '/reports/cashflow/trend', operationId: 'readCashFlowTrendV1',
    query: reportTrendQuery, required: ['to'], result: cashFlowTrendResult, description: 'Read the cash flow trend through the chosen month.',
  },
  {
    method: 'get', path: '/reports/sales-ranking', operationId: 'readSalesRankingV1',
    query: rankingQuery, required: ['period'], result: rankingResult, description: 'Rank products by revenue or quantity in a reporting month.',
  },
] as const;
