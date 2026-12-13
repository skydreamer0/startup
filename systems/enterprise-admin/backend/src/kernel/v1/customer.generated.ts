// Generated from packages/contracts/src/v1/customer.ts.
import { z } from 'zod';

// V1 is selected by the route. Old servers omit version markers entirely.
// If supplied, a newer marker must fail before projection strips extra fields.
const marker = z.literal(1).optional();
const v1 = { version: marker, schemaVersion: marker, resultVersion: marker, payloadVersion: marker };
const id = z.string().min(1);
const label = z.string().refine(value => value.trim().length > 0);
const nullable = z.string().nullable();
const time = z.iso.datetime({ offset: true });
const count = z.int().nonnegative();
const number = z.number().finite();
const positive = z.string().regex(/^[1-9]\d{0,9}(?![\s\S])/).refine(n => Number(n) <= 2_147_483_647);
const paging = { page: positive.optional(), limit: positive.optional() };
const period = z.string().regex(/^\d{4}-(?:0[1-9]|1[0-2])(?![\s\S])/);
const iso = z.union([z.iso.date(), time]).refine(value => Number.isFinite(Date.parse(value)));
const pathId = id.refine(value => value.trim().length > 0 && !['.', '..'].includes(value) && !/[/\\?#]/.test(value));
export const noCustomerQuery = z.strictObject({});
export const customerParams = z.strictObject({ id: pathId });
export const customerPageQuery = z.strictObject({
  ...paging,
  // Original Admin filters send an empty string for “all”.
  type: z.enum(['new', 'repeat', '']).optional(),
  hasLine: z.enum(['true', 'false', '']).optional(),
}).refine(q => (Number(q.page ?? 1) - 1) * Number(q.limit ?? 20) <= 2_147_483_647);
export const createCustomerBody = z.strictObject({
  name: z.string().optional(), phone: z.string().optional(), lineUid: z.string().optional(),
  gender: z.string().optional(), birthday: z.union([iso, z.literal('')]).optional(),
});
export const updateCustomerBody = createCustomerBody.partial();
const interactionType = z.enum(['LINE_MESSAGE', 'STORE_VISIT', 'PHONE_CALL', 'SYSTEM_NOTICE']);
export const addInteractionBody = z.strictObject({ type: interactionType, content: z.string().optional() });
export const analyticsPeriod = z.strictObject({ period: z.union([period, iso]).optional() });
export const trendQuery = z.strictObject({ to: period.optional() });
export const bonusQuery = z.strictObject({ period: period.optional() });
export const forecastQuery = z.strictObject({ limit: positive.optional() });
const segment = z.enum(['all', 'vip', 'first_time', 'at_risk']);
export const broadcastBody = z.strictObject({ segment, title: label, content: label });
export const pushBody = z.strictObject({ text: label });
export const pushParams = z.strictObject({ customerId: pathId });
export const broadcastsQuery = z.strictObject(paging)
  .refine(q => (Number(q.page ?? 1) - 1) * Math.min(100, Number(q.limit ?? 20)) <= 2_147_483_647);
// Verify the original signed envelope before reducing provider-specific events.
// The current handler counts events and neither links a customer nor sends a reply.
export const lineWebhookBody = z.object({ ...v1, events: z.array(z.object({ type: label })) });
const accountingProvider = z.enum(['mock', 'quickbooks', 'xero']);
const entity = z.enum(['order', 'expense']);
const syncStatus = z.enum(['pending', 'synced', 'failed']);
export const syncQuery = z.strictObject({ ...paging, entityType: entity.optional(), status: syncStatus.optional() })
  .refine(q => (Number(q.page ?? 1) - 1) * Math.min(200, Number(q.limit ?? 50)) <= 2_147_483_647);
export const syncOrderParams = z.strictObject({ orderId: pathId });
export const syncExpenseParams = z.strictObject({ expenseId: pathId });
export const noSyncPayload = z.strictObject({}).optional();
export const simulationHandshake = { header: 'x-pharmacy-simulation', version: '1' } as const;
export const simulationRequest = z.strictObject({ entityType: entity, entityId: pathId });

function success<T extends z.ZodType>(data: T) {
  return z.object({ ...v1, success: z.literal(true), data });
}
function distinct(rows: { id: string }[]) {
  return new Set(rows.map(row => row.id)).size === rows.length;
}
function page<T extends z.ZodType>(item: T) {
  return z.object({
    ...v1, total: count, page: z.int().positive(), limit: z.int().positive(), data: z.array(item),
  }).refine(value => {
    const offset = (value.page - 1) * value.limit;
    return Number.isSafeInteger(offset)
      && value.data.length === Math.min(value.limit, Math.max(0, value.total - offset));
  });
}
function ordered<T>(rows: T[], score: (row: T) => number) {
  return rows.every((row, i) => !i || score(rows[i - 1]) >= score(row));
}
function oneTenant(rows: { tenantId: string }[]) {
  return rows.every(row => row.tenantId === rows[0].tenantId);
}
function countsMatch<T>(rows: T[], summary: Record<string, number | undefined>, key: (row: T) => string) {
  const counts = new Map<string, number>();
  for (const row of rows) counts.set(key(row), (counts.get(key(row)) ?? 0) + 1);
  return Object.entries(summary).every(([name, size]) => Object.prototype.hasOwnProperty.call(v1, name)
    || (counts.get(name) ?? 0) === size);
}

// Keep the contact fields used by CRM and the reservation selector. The separate
// provider delivery identifier lineUserId is never part of a CRM response.
const customer = z.object({
  ...v1, id, tenantId: id, name: nullable, phone: nullable, lineUid: nullable, gender: nullable,
  birthday: time.nullable(), totalSpent: z.int(), purchaseCount: count, lastInteractionDate: time.nullable(),
  lastPurchaseDate: time.nullable(), createdAt: time, updatedAt: time,
});
const interaction = z.object({
  ...v1, id, customerId: id, tenantId: id, type: interactionType, content: nullable, interactedAt: time, createdAt: time,
});
const tagLink = z.object({
  ...v1, customerId: id, tagId: id, tag: z.object({ ...v1, id, name: z.string(), color: nullable, tenantId: id, createdAt: time }),
});
// PostgreSQL's original descending ordering puts null interaction dates first.
// Old pages did not define the tie breaker, so accept either order on ties.
export const customerListResult = success(page(customer).refine(value => distinct(value.data) && oneTenant(value.data)
  && ordered(value.data, row => row.lastInteractionDate === null ? Infinity : Date.parse(row.lastInteractionDate))));
export const customerDetailResult = success(customer.extend({
  interactions: z.array(interaction), tags: z.array(tagLink),
}).refine(row => distinct(row.interactions) && new Set(row.tags.map(link => link.tagId)).size === row.tags.length
  && row.interactions.every(i => i.customerId === row.id && i.tenantId === row.tenantId)
  && ordered(row.interactions, i => Date.parse(i.interactedAt))
  && row.tags.every(link => link.customerId === row.id && link.tagId === link.tag.id && link.tag.tenantId === row.tenantId)));
export const customerWriteResult = success(customer);
export const interactionResult = success(interaction);
export const crmMetricsResult = success(z.object({
  ...v1, totalCustomers: count, repeatCustomers: count, repurchaseRate: number,
  averageLTV: number, totalRevenue: number, churnRate90d: number, atRiskCustomers: count,
}).refine(row => row.repeatCustomers <= row.totalCustomers && row.atRiskCustomers <= row.totalCustomers));

const kpi = {
  gross_margin_pct: number, cac_twd: number, aov_twd: number, ccc_days: number,
  ltv_twd: number, bonus_gate_pass: z.boolean(),
};
// The v1 estimate uses fixed demo thresholds. This validates the published
// flag against its inputs, never authorizes or posts a bonus.
export function v1BonusEstimate(grossMarginPct: number, cccDays: number) {
  const grossMarginPass = grossMarginPct >= 30;
  const cccPass = cccDays <= 30;
  return { grossMarginPass, cccPass, gatePass: grossMarginPass && cccPass };
}
const validKpi = (row: { gross_margin_pct: number; ccc_days: number; bonus_gate_pass: boolean }) =>
  row.bonus_gate_pass === v1BonusEstimate(row.gross_margin_pct, row.ccc_days).gatePass;
export const analyticsKpiResult = success(z.object({ ...v1, ...kpi, periodStart: time, periodEnd: time })
  .refine(validKpi).refine(row => Date.parse(row.periodStart) < Date.parse(row.periodEnd)));
const monthNumber = (value: string) => Number(value.slice(0, 4)) * 12 + Number(value.slice(5));
export const analyticsTrendResult = success(z.array(z.object({ ...v1, ...kpi, period }).refine(validKpi)).length(6)
  .refine(rows => rows.every((row, i) => !i || monthNumber(row.period) === monthNumber(rows[i - 1].period) + 1)));
const contact = { ...v1, id, name: nullable, phone: nullable };
export const rfmResult = success(z.object({
  ...v1,
  summary: z.object({ ...v1, vip: count, loyal: count, new: count, dormant: count, at_risk: count }),
  customers: z.array(z.object({
    ...contact, segment: z.enum(['vip', 'loyal', 'new', 'dormant', 'at_risk']),
    recencyDays: z.int(), frequency: count, monetary: number, lastPurchaseDate: time.nullable(),
  })),
}).refine(value => distinct(value.customers) && countsMatch(value.customers, value.summary, row => row.segment)));
const risk = { high: 3, medium: 2, low: 1 };
export const churnRiskResult = success(z.array(z.object({
  ...contact, avgIntervalDays: count, daysSinceLastPurchase: z.int(), riskLevel: z.enum(['high', 'medium', 'low']),
  estimatedChurnDate: z.iso.date().nullable(), purchaseCount: count,
})).refine(rows => distinct(rows) && ordered(rows, row => risk[row.riskLevel])));
export const productAbcResult = success(z.object({
  ...v1, summary: z.object({ ...v1, star: count, cash_cow: count, hidden_gem: count, underperformer: count }),
  medianRevenue: number, medianMargin: number,
  products: z.array(z.object({
    ...v1, id, name: z.string(), sku: z.string(), categoryName: nullable, supplierName: nullable,
    totalRevenue: number, totalQuantity: z.int(), marginPct: number,
    quadrant: z.enum(['star', 'cash_cow', 'hidden_gem', 'underperformer']),
  })),
}).refine(value => distinct(value.products) && ordered(value.products, row => row.totalRevenue)
  && countsMatch(value.products, value.summary, row => row.quadrant)));
export const supplierRankingResult = success(z.array(z.object({
  ...v1, id, name: z.string(), totalRevenue: number, revenueShare: number, avgMarginPct: number,
  deliveryReliability: number.nullable(), defectRate: number.nullable(), compositeScore: number, productCount: count,
})).refine(rows => distinct(rows) && ordered(rows, row => row.compositeScore)));
export const reorderForecastResult = success(z.array(z.object({
  ...v1, productId: id, name: z.string(), sku: z.string(), stockQuantity: z.int(), safetyStock: z.int(),
  dailySalesVelocity: number, estimatedDaysUntilStockout: number.nullable(), urgency: z.enum(['THIS_WEEK', 'SOON', 'OK']),
})).max(100).refine(rows => new Set(rows.map(row => row.productId)).size === rows.length
  && ordered(rows, row => ({ THIS_WEEK: 3, SOON: 2, OK: 1 })[row.urgency])));
export const heatmapResult = success(z.array(z.object({
  ...v1, weekday: z.int().min(0).max(6), hour: z.int().min(0).max(23), orderCount: count, revenue: number,
})).length(168).refine(rows => rows.every((row, index) => row.weekday * 24 + row.hour === index)));
export const bonusGateResult = success(z.object({
  ...v1, period, grossMarginPct: number, grossMarginPass: z.boolean(), cccDays: number, cccPass: z.boolean(),
  gatePass: z.boolean(), estimatedBonusPool: number, totalRevenue: number,
}).refine(row => {
  const estimate = v1BonusEstimate(row.grossMarginPct, row.cccDays);
  return row.grossMarginPass === estimate.grossMarginPass && row.cccPass === estimate.cccPass
    && row.gatePass === estimate.gatePass && (row.gatePass || row.estimatedBonusPool === 0);
}));

const broadcast = z.object({
  ...v1, id, tenantId: id, title: z.string(), content: z.string(), targetSegment: segment,
  sentCount: count, status: z.enum(['pending', 'sent', 'partial', 'failed']),
  sentAt: time.nullable(), createdAt: time, createdBy: id,
});
// Lists may contain a pending row. A synchronous send cannot be confirmed
// with a pending response or a receipt for another segment.
export const broadcastResult = success(broadcast.refine(row => row.status !== 'pending'));
export const broadcastsResult = success(page(broadcast).refine(row => row.limit <= 100
  && distinct(row.data) && oneTenant(row.data) && ordered(row.data, b => Date.parse(b.createdAt))));
export const pushResult = success(z.object({ ...v1, customerId: id, sent: z.literal(true) }));
export const webhookResult = success(z.object({ ...v1, processed: count }));
// The existing external adapters have no active installation in this
// candidate. Never show a connected provider based on a configuration flag.
export const providerResult = success(z.object({ ...v1, name: accountingProvider, configured: z.boolean() })
  .refine(value => value.name === 'mock' || !value.configured));
const log = z.object({
  ...v1, id, provider: accountingProvider, entityType: entity, entityId: id, externalId: id.nullable(),
  status: syncStatus, errorMessage: nullable, syncedAt: time.nullable(), createdAt: time,
}).refine(row => row.status === 'synced'
  ? row.syncedAt !== null && row.externalId !== null && row.errorMessage === null
  : row.syncedAt === null && row.externalId === null);
export const syncStatusResult = success(page(log).refine(row => row.limit <= 200
  && distinct(row.data) && ordered(row.data, entry => Date.parse(entry.createdAt))));
// Permit genuine legacy records in the history reader above. This candidate
// may acknowledge only a local simulation from the explicit mock adapter.
export const simulationId = /^MOCK-[0-9a-f]{8}-[0-9a-f]{4}-4[0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}(?![\s\S])/;
export const syncResult = success(z.object({ ...v1, log, alreadySynced: z.boolean() })
  .refine(({ log: entry }) => entry.status === 'synced' && entry.provider === 'mock'
    && entry.externalId !== null && simulationId.test(entry.externalId)));

export type Customer = z.infer<typeof customer> & { interactions?: z.infer<typeof interaction>[] };
export type Interaction = z.infer<typeof interaction>;
export type CustomerListResponse = z.infer<typeof customerListResult>['data'];
export type BroadcastsPage = z.infer<typeof broadcastsResult>['data'];
export type MessageBroadcast = z.infer<typeof broadcast>;
export type LineSegment = z.infer<typeof segment>;
export type AccountingProviderInfo = z.infer<typeof providerResult>['data'];
export type AccountingSyncLog = z.infer<typeof log>;
export type AccountingSyncStatus = z.infer<typeof syncStatusResult>['data'];
export type AccountingSyncResult = z.infer<typeof syncResult>['data'];

// Both consumers and controllers use the full envelope. Reject an unknown
// status, subject or original request instead of silently treating it as empty.
export function expectCustomer(ok: unknown): asserts ok {
  if (!ok) throw new Error('資料無法核對。若已送出，請先核對原始紀錄，勿直接重送。');
}
type HttpResult = { status: number; data: unknown };
function parseEnvelope<T extends z.ZodType>(schema: T, raw: unknown): z.output<T> {
  expectCustomer(raw && typeof raw === 'object' && !Array.isArray(raw)
    && !Object.prototype.hasOwnProperty.call(raw, 'error'));
  const result = schema.safeParse(raw);
  expectCustomer(result.success);
  return result.data;
}
export function readCustomerWire<T extends z.ZodType>(schema: T, response: HttpResult, status = 200): z.output<T> {
  expectCustomer(response.status === status);
  return parseEnvelope(schema, response.data);
}
export function projectCustomerWire<T extends z.ZodType>(schema: T, data: unknown): z.output<T> {
  const wire: unknown = JSON.parse(JSON.stringify({ success: true, data }));
  return parseEnvelope(schema, wire);
}
// Use the same projection on the current API and before caching an older
// response in Admin. The analysis permission alone does not release contacts.
export function analyticsContact<T extends { name: string | null; phone: string | null }>(row: T, canReadCrm: boolean) {
  return canReadCrm ? row : { ...row, name: null, phone: null };
}
export function readCustomers(response: HttpResult, query: z.output<typeof customerPageQuery>) {
  const result = readCustomerWire(customerListResult, response).data;
  expectCustomer(result.page === Number(query.page ?? 1) && result.limit === Number(query.limit ?? 20));
  expectCustomer(result.data.every(row =>
    (query.type !== 'new' || row.purchaseCount === 1) && (query.type !== 'repeat' || row.purchaseCount > 1)
    && (query.hasLine !== 'true' || row.lineUid !== null) && (query.hasLine !== 'false' || row.lineUid === null)));
  return result;
}
// Provider exception text is internal. Mask old responses too, including a
// failure recorded before this projection was introduced.
export function publicSyncLog(row: AccountingSyncLog): AccountingSyncLog {
  return { ...row, errorMessage: row.errorMessage === null ? null : '同步失敗，請核對會計服務狀態。' };
}
export function readSyncStatus(response: HttpResult, query: z.output<typeof syncQuery>) {
  const result = readCustomerWire(syncStatusResult, response).data;
  expectCustomer(result.page === Number(query.page ?? 1) && result.limit === Math.min(Number(query.limit ?? 50), 200));
  expectCustomer(result.data.every(row => (!query.entityType || row.entityType === query.entityType)
    && (!query.status || row.status === query.status)));
  return { ...result, data: result.data.map(publicSyncLog) };
}
export function readSynced(response: HttpResult, entityType: 'order' | 'expense', entityId: string) {
  const result = readCustomerWire(syncResult, response).data;
  expectCustomer(result.log.entityType === entityType && result.log.entityId === entityId);
  return result;
}

const noQuery = { query: noCustomerQuery };
export const customerOperations = [
  { method: 'get', path: '/crm/metrics', operationId: 'readCrmMetricsV1', ...noQuery, result: crmMetricsResult,
    description: 'Read retention metrics for the active CRM tenant.' },
  { method: 'get', path: '/crm/customers', operationId: 'listCustomersV1', query: customerPageQuery, result: customerListResult,
    description: 'Read CRM customers by last interaction and ID. Empty type and hasLine filters mean all.' },
  { method: 'get', path: '/crm/customers/{id}', operationId: 'readCustomerV1', params: customerParams,
    ...noQuery, result: customerDetailResult, description: 'Read a CRM customer with scoped interactions and tags.' },
  { method: 'post', path: '/crm/customers', operationId: 'createCustomerV1', ...noQuery,
    body: createCustomerBody, result: customerWriteResult, code: 201, description: 'Create a customer. Verify before repeating an uncertain write.' },
  { method: 'put', path: '/crm/customers/{id}', operationId: 'updateCustomerV1', params: customerParams,
    ...noQuery, body: updateCustomerBody, result: customerWriteResult, description: 'Update only the supplied CRM profile fields.' },
  { method: 'post', path: '/crm/customers/{id}/interactions', operationId: 'addCustomerInteractionV1', params: customerParams,
    ...noQuery, body: addInteractionBody, result: interactionResult, code: 201, description: 'Record one interaction on the selected customer.' },
  { method: 'get', path: '/analytics/kpis', operationId: 'readAnalyticsKpisV1', query: analyticsPeriod,
    result: analyticsKpiResult, description: 'Read monthly estimates in Asia/Taipei. Estimates may use current product cost and are not the posted margin or a payroll approval.' },
  { method: 'get', path: '/analytics/trends', operationId: 'readAnalyticsTrendsV1', query: trendQuery,
    result: analyticsTrendResult, description: 'Read six consecutive estimate months ending at to, using the same Asia/Taipei calendar as the KPI estimate.' },
  { method: 'get', path: '/analytics/rfm', operationId: 'readAnalyticsRfmV1', ...noQuery, result: rfmResult,
    description: 'Read RFM segments. Customer name and phone are null without read:crm.' },
  { method: 'get', path: '/analytics/churn-risk', operationId: 'readChurnRiskV1', ...noQuery, result: churnRiskResult,
    description: 'Read repeat customer risk by risk tier and ID. Customer name and phone are null without read:crm.' },
  { method: 'get', path: '/analytics/product-abc', operationId: 'readProductAbcV1', query: analyticsPeriod, result: productAbcResult,
    description: 'Read estimated ABC rows with read:analytics, read:reports and read:products. Cost is an estimate, not the historical posting.' },
  { method: 'get', path: '/analytics/supplier-ranking', operationId: 'readSupplierRankingV1', query: analyticsPeriod,
    result: supplierRankingResult, description: 'Read suppliers by composite score for this cohort with read:analytics, read:reports and read:suppliers.' },
  { method: 'get', path: '/analytics/reorder-forecast', operationId: 'readReorderForecastV1', query: forecastQuery,
    result: reorderForecastResult, description: 'Read up to 100 proposed reorder rows with read:analytics and read:products. This read never orders stock.' },
  { method: 'get', path: '/analytics/heatmap', operationId: 'readSalesHeatmapV1', query: analyticsPeriod,
    result: heatmapResult, description: 'Read all 168 weekday and hour cells in order.' },
  { method: 'get', path: '/analytics/bonus-gate', operationId: 'readBonusGateV1', query: bonusQuery,
    result: bonusGateResult, description: 'Read a monthly bonus estimate. The legacy thresholds are for display only and cannot approve payment.' },
  { method: 'post', path: '/line/webhook', operationId: 'receiveLineWebhookV1', public: true, ...noQuery, body: lineWebhookBody,
    result: webhookResult, description: 'Default workspace only. Requires the existing X-Line-Signature before processing events.' },
  { method: 'post', path: '/line/broadcast', operationId: 'createLineBroadcastV1', ...noQuery, body: broadcastBody,
    result: broadcastResult, code: 201, description: 'Record a segment broadcast. A partial or unknown outcome can include delivered messages. Review the original before any further action.' },
  { method: 'post', path: '/line/push/{customerId}', operationId: 'pushLineMessageV1', params: pushParams, ...noQuery,
    body: pushBody, result: pushResult, description: 'Request one message for a linked customer. An interrupted request has an unknown outcome. Never replay automatically.' },
  { method: 'get', path: '/line/broadcasts', operationId: 'listLineBroadcastsV1', query: broadcastsQuery,
    result: broadcastsResult, description: 'Read broadcasts in reverse creation order.' },
  { method: 'get', path: '/accounting/provider', operationId: 'readAccountingProviderV1', ...noQuery, result: providerResult,
    responseHeaders: z.object({ [simulationHandshake.header]: z.literal(simulationHandshake.version).optional() }),
    description: 'Read the provider and availability. Only an explicitly configured local mock may simulate a sync in this release.' },
  { method: 'post', path: '/accounting/simulations', operationId: 'simulateAccountingV1', ...noQuery,
    body: simulationRequest, result: syncResult,
    description: 'Simulate a local accounting operation only after provider negotiation. Never fall back to a legacy sync URL. No external posting.' },
  { method: 'get', path: '/accounting/sync/status', operationId: 'readAccountingSyncStatusV1', query: syncQuery,
    result: syncStatusResult, description: 'Read scoped history without provider diagnostics. Historical rows are distinct from fresh mock acknowledgements.' },
  { method: 'post', path: '/accounting/sync/orders/{orderId}', operationId: 'syncAccountingOrderV1',
    params: syncOrderParams, ...noQuery, body: noSyncPayload, result: syncResult, description: 'Simulate a local order sync or return its previous verified mock receipt. A mock ID does not prove an external posting.' },
  { method: 'post', path: '/accounting/sync/expenses/{expenseId}', operationId: 'syncAccountingExpenseV1',
    params: syncExpenseParams, ...noQuery, body: noSyncPayload, result: syncResult, description: 'Simulate a local expense sync or return its previous verified mock receipt. A mock ID does not prove an external posting.' },
] as const;
