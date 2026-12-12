// Generated from packages/contracts/src/v1/receiving.ts.
import { z } from 'zod';
import { emptyQuery, readCatalog } from './catalog.generated';

const literal = z.string().max(256);
const fields = z.object({
  productId: z.union([z.uuid(), z.literal('')]), baseUnit: literal,
  batchNumber: literal, expiryDate: literal, quantity: literal, note: z.string().max(1000),
  orderedQuantity: literal.optional(), quarantineQuantity: literal.optional(), rejectedQuantity: literal.optional(),
  packageDescription: literal.optional(), unitCost: literal.optional(), sourceReference: literal.optional(),
}).strict();
export const receivingPayloadSchema = z.object({
  title: z.string().trim().min(1).max(120),
  lines: z.array(z.object({ id: z.uuid(), fields, reviewed: z.boolean() }).strict()).max(100),
}).strict().superRefine((payload, ctx) => {
  const ids = new Set<string>();
  for (const [index, line] of payload.lines.entries()) {
    if (ids.has(line.id.toLowerCase())) ctx.addIssue({ code: 'custom', path: ['lines', index, 'id'], message: 'Duplicate line' });
    ids.add(line.id.toLowerCase());
    if (!line.reviewed) continue;
    const f = line.fields;
    for (const field of ['orderedQuantity', 'quarantineQuantity', 'rejectedQuantity', 'unitCost'] as const) {
      const value = f[field];
      if (value && value.match(/^\d+(?:\.\d+)?$/)?.[0] !== value) {
        ctx.addIssue({ code: 'custom', path: ['lines', index, 'fields', field], message: 'Invalid decimal text' });
      }
    }
    const date = /^(\d{4})-(\d{2})-(\d{2})$/.exec(f.expiryDate);
    const year = Number(date?.[1]), month = Number(date?.[2]), day = Number(date?.[3]);
    const leap = year % 4 === 0 && (year % 100 !== 0 || year % 400 === 0);
    const days = [31, leap ? 29 : 28, 31, 30, 31, 30, 31, 31, 30, 31, 30, 31][month - 1];
    if (!f.productId || !f.baseUnit.trim() || !f.batchNumber.trim()
      || !date || date[0] !== f.expiryDate || year < 1 || !days || day < 1 || day > days
      || f.quantity.match(/^\d+(?:\.\d+)?$/)?.[0] !== f.quantity || !/[1-9]/.test(f.quantity)) {
      ctx.addIssue({ code: 'custom', path: ['lines', index, 'reviewed'], message: 'Incomplete data cannot be marked checked' });
    }
  }
});
export const saveReceivingDraftSchema = z.object({
  expectedRevision: z.number().int().min(0).max(2147483646), payload: receivingPayloadSchema,
}).strict();
export type ReceivingPayload = z.infer<typeof receivingPayloadSchema>;
export { emptyQuery };
export const maxOriginalBytes = 8 * 1024 * 1024;
const key = z.string().min(1);
const pageText = z.string().regex(/^[1-9]\d{0,6}(?![\s\S])/).refine(value => Number(value) <= 1_000_000);
const revisionText = z.string().regex(/^[1-9]\d{0,9}(?![\s\S])/).refine(value => Number(value) <= 2_147_483_647);
const revision = z.int().positive().max(2_147_483_647);
const timestamp = z.iso.datetime({ offset: true });
export const draftPage = z.strictObject({ page: pageText.optional() });
// Legacy selectors are accepted only on the list. Always take the scope from the current request.
export const draftListQuery = draftPage.extend({ ownerId: z.string().optional(), tenantId: z.string().optional() });
export const draftParams = z.strictObject({ id: z.uuid() });
export const versionParams = draftParams.extend({ revision: revisionText });
export const assetParams = versionParams.extend({ assetId: z.uuid() });
export const uploadParams = versionParams.extend({ assetId: z.uuidv4().refine(id => id === id.toLowerCase()) });
const size = z.int().positive().max(maxOriginalBytes);
const sha = z.string().length(64).regex(/^[a-f0-9]+$/);
export const originalRequestHeaders = z.object({
  'x-original-sha256': sha,
  'content-length': z.string().regex(/^[1-9]\d{0,8}(?![\s\S])/).refine(n => size.safeParse(Number(n)).success),
});
const success = <T extends z.ZodType>(data: T) => z.object({ success: z.literal(true), data });
const scope = { tenantId: key, ownerId: key };
const summary = z.object({ id: z.uuid(), title: z.string().min(1).max(120), revision, updatedAt: timestamp });
const draft = z.object({ ...scope, id: z.uuid(), revision, updatedAt: timestamp, payload: receivingPayloadSchema });
const version = z.object({ revision, createdAt: timestamp });
const original = z.object({ id: z.uuid(), byteLength: size, mediaType: z.enum(['image/png', 'image/jpeg']), readyAt: timestamp });
const uploaded = z.object({ id: z.uuidv4(), byteLength: size, mediaType: z.literal('image/png'), sha256: sha, state: z.literal('READY') });
const unique = <T extends { id: string }>(rows: T[]) => new Set(rows.map(row => row.id.toLowerCase())).size === rows.length;
export const receivingReplies = {
  list: success(z.object({
    ...scope, data: z.array(summary).max(50).refine(unique), limit: z.literal(50),
    page: z.int().positive().max(1_000_000), total: z.int().nonnegative(),
  }).refine(row => row.data.length === Math.min(row.limit, Math.max(0, row.total - (row.page - 1) * row.limit)))),
  draft: success(draft),
  history: success(z.array(version).max(50).refine(rows =>
    rows.every((row, i) => i === 0 || rows[i - 1].revision > row.revision))),
  originals: success(z.array(original).max(100).refine(unique)),
  uploaded: success(uploaded),
};
export type OriginalSummary = z.output<typeof original>;
export type SavedDraft = z.output<typeof draft>;
export type DraftList = z.output<typeof receivingReplies.list>['data'];

export function readDraftPage(raw: unknown, page: number) {
  const value = readCatalog(receivingReplies.list, raw).data;
  if (page !== value.page) throw new Error('收貨草稿頁次與查詢不符');
  return value;
}
export function readDraft(raw: unknown, id: string, expectedRevision?: number) {
  const value = readCatalog(receivingReplies.draft, raw).data;
  if (id !== value.id || (expectedRevision !== undefined && value.revision !== expectedRevision)) {
    throw new Error('收貨草稿或版本不符');
  }
  return value;
}
// A caller reopening a draft from an earlier server may have lost cost access.
export function visibleDraft(draft: SavedDraft, canReadCost = false): SavedDraft {
  if (canReadCost) return draft;
  const lines = draft.payload.lines.map(line => {
    const fields = { ...line.fields };
    delete fields.unitCost;
    return { ...line, fields };
  });
  return { ...draft, payload: { ...draft.payload, lines } };
}
export function readSavedDraft(raw: unknown, id: string, body: z.output<typeof saveReceivingDraftSchema>) {
  const row = readDraft(raw, id, body.expectedRevision + 1);
  // The schema orders fields independently of JSONB key ordering. Preserve line order, literal quantities and review flags.
  if (JSON.stringify(row.payload) !== JSON.stringify(receivingPayloadSchema.parse(body.payload))) {
    throw new Error('未能確認草稿內容，請先查回');
  }
  return row;
}
export function readUploadedOriginal(raw: unknown, id: string, sha256: string, byteLength: number) {
  const row = readCatalog(receivingReplies.uploaded, raw).data;
  if (row.id !== id || row.sha256 !== sha256 || row.byteLength !== byteLength) {
    throw new Error('無法確認原圖，請先核對已保存附件');
  }
  return row;
}

const root = '/receiving-drafts';
const detail = root + '/{id}';
const history = detail + '/history';
const snapshot = history + '/{revision}';
const originals = snapshot + '/originals';
const attachment = originals + '/{assetId}';
const noQuery = { query: emptyQuery };
export const receivingOperations = [
  { method: 'get', path: root, operationId: 'listReceivingDraftsV1', query: draftListQuery, result: receivingReplies.list,
    description: 'List the current owner’s drafts. Legacy tenant and owner filters cannot override request scope.' },
  { method: 'get', path: detail, operationId: 'readReceivingDraftV1', ...noQuery, params: draftParams, result: receivingReplies.draft,
    description: 'Read one owned draft. A review flag does not authorize stock posting.' },
  { method: 'put', path: detail, operationId: 'saveReceivingDraftV1', ...noQuery, params: draftParams,
    body: saveReceivingDraftSchema, result: receivingReplies.draft,
    description: 'Compare expectedRevision and save only a draft. Check the server revision after any lost reply.' },
  { method: 'get', path: history, operationId: 'listReceivingVersionsV1', query: draftPage, params: draftParams,
    result: receivingReplies.history, description: 'List immutable revisions for the same draft and actor, newest first.' },
  { method: 'get', path: snapshot, operationId: 'readReceivingVersionV1', ...noQuery, params: versionParams,
    result: receivingReplies.draft, description: 'Read a specific revision without modifying the current draft.' },
  { method: 'get', path: originals, operationId: 'listReceivingOriginalsV1', ...noQuery, params: versionParams,
    result: receivingReplies.originals, description: 'List up to 100 ready attachments. Never expose a storage path.' },
  { method: 'get', path: attachment, operationId: 'readReceivingOriginalV1', ...noQuery, params: assetParams,
    media: 'application/octet-stream', description: 'Download one authorized, verified attachment. Do not inline the bytes.' },
  { method: 'put', path: attachment, operationId: 'uploadReceivingOriginalV1', ...noQuery, params: uploadParams,
    binary: { media: ['image/png'], maxBytes: maxOriginalBytes }, headers: originalRequestHeaders, result: receivingReplies.uploaded,
    description: 'Bind original PNG bytes to this revision and exact hash. This neither runs OCR nor posts inventory.' },
] as const;
