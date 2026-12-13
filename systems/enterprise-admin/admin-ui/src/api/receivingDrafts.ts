import { addLine, createDraft, reviewLine, type ReceiptDraft } from '../domain/receiptDraft';
import { readCatalog } from '../../../packages/contracts/src/v1/catalog';
import {
  assetParams, draftPage, draftParams, maxOriginalBytes, originalRequestHeaders, readDraft, readDraftPage,
  readSavedDraft, readUploadedOriginal, visibleDraft, receivingReplies, saveReceivingDraftSchema, uploadParams, versionParams,
  type DraftList, type OriginalSummary, type ReceivingPayload, type SavedDraft,
} from '../../../packages/contracts/src/v1/receiving';
import {
  listReceivingDraftsV1, listReceivingOriginalsV1, listReceivingVersionsV1, readReceivingDraftV1,
  readReceivingOriginalV1, readReceivingVersionV1, saveReceivingDraftV1, uploadReceivingOriginalV1,
} from './contract-client.generated';

export const isDraftId = (id: string | undefined): id is string => draftParams.safeParse({ id }).success;
export type SavedDraftPayload = ReceivingPayload;
export type SavedReceivingDraft = SavedDraft;
export type ReceivingDraftSummary = DraftList['data'][number];
export type ReceivingDraftList = DraftList;

function confirmed(response: { status: number; data: unknown }) {
  if (response.status !== 200) throw new Error('尚未收到收貨資料的確認回應');
  return response.data;
}
export const receivingDraftsApi = {
  async list(page: number, signal: AbortSignal): Promise<ReceivingDraftList> {
    draftPage.parse({ page: String(page) });
    return readDraftPage(confirmed(await listReceivingDraftsV1({ params: { page }, signal })), page);
  },
  async get(id: string, signal: AbortSignal, canReadCost = false): Promise<SavedReceivingDraft> {
    return visibleDraft(readDraft(confirmed(await readReceivingDraftV1(draftParams.parse({ id }), { signal })), id), canReadCost);
  },
  async history(id: string, page: number, signal: AbortSignal) {
    draftPage.parse({ page: String(page) });
    const response = await listReceivingVersionsV1(draftParams.parse({ id }), { params: { page }, signal });
    return readCatalog(receivingReplies.history, confirmed(response)).data;
  },
  async version(id: string, revision: number, signal: AbortSignal, canReadCost = false): Promise<SavedReceivingDraft> {
    const params = versionParams.parse({ id, revision: String(revision) });
    return visibleDraft(readDraft(confirmed(await readReceivingVersionV1(params, { signal })), id, revision), canReadCost);
  },
  async save(id: string, expectedRevision: number, payload: SavedDraftPayload): Promise<SavedReceivingDraft> {
    const body = saveReceivingDraftSchema.parse({ expectedRevision, payload });
    const response = await saveReceivingDraftV1(draftParams.parse({ id }), body, { _retry: true, timeout: 20000 });
    return readSavedDraft(confirmed(response), id, body);
  },
};

export const receivingOriginalsApi = {
  async list(id: string, revision: number, signal: AbortSignal): Promise<OriginalSummary[]> {
    const params = versionParams.parse({ id, revision: String(revision) });
    return readCatalog(receivingReplies.originals, confirmed(await listReceivingOriginalsV1(params, { signal }))).data;
  },
  async upload(id: string, revision: number, assetId: string, file: File, sha: string, signal: AbortSignal) {
    const params = uploadParams.parse({ id, revision: String(revision), assetId });
    // The browser sets Content-Length from the original bytes. Never re-encode or attach a user-supplied path.
    originalRequestHeaders.parse({ 'x-original-sha256': sha, 'content-length': String(file.size) });
    const response = await uploadReceivingOriginalV1(params, file, {
      headers: { 'Content-Type': 'image/png', 'X-Original-SHA256': sha }, signal, _retry: true, timeout: 30000,
    });
    return readUploadedOriginal(confirmed(response), assetId, sha, file.size);
  },
  async download(id: string, revision: number, row: OriginalSummary, signal: AbortSignal) {
    const params = assetParams.parse({ id, revision: String(revision), assetId: row.id });
    const bytes = confirmed(await readReceivingOriginalV1(params, { responseType: 'blob', signal }));
    if (!(bytes instanceof Blob) || bytes.size !== row.byteLength || bytes.size < 1 || bytes.size > maxOriginalBytes
        || bytes.type.split(';')[0].toLowerCase() !== 'application/octet-stream') {
      throw new Error('查回的原圖格式或長度不符');
    }
    return bytes;
  },
};

export function draftPayload(title: string, draft: ReceiptDraft): SavedDraftPayload {
  return { title: title.trim(), lines: draft.lines.map(line => ({ id: line.id, fields: { ...line.fields }, reviewed: !!line.review })) };
}
/** Rebuild only through existing reducers; server revision remains a separate CAS token. */
export function restoreDraft(saved: SavedReceivingDraft): ReceiptDraft {
  let draft = createDraft(saved.id);
  for (const line of saved.payload.lines) {
    draft = addLine(draft, draft.revision, line.id, line.fields);
    if (line.reviewed) draft = reviewLine(draft, draft.revision, line.id, saved.ownerId);
  }
  return draft;
}

/** JSONB and object insertion order must not turn identical saved data into a conflict. */
export function payloadKey(payload: SavedDraftPayload): string {
  return JSON.stringify(payload, ['title', 'lines', 'id', 'fields', 'reviewed', 'productId',
    'baseUnit', 'batchNumber', 'expiryDate', 'quantity', 'note', 'orderedQuantity',
    'quarantineQuantity', 'rejectedQuantity', 'packageDescription', 'unitCost', 'sourceReference']);
}
