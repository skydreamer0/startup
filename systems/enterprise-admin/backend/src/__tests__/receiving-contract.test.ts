import { randomUUID } from 'node:crypto';
import { describe, expect, it } from 'vitest';
import {
  draftListQuery, maxOriginalBytes, originalRequestHeaders, readDraft, readDraftPage, readSavedDraft,
  readUploadedOriginal, receivingPayloadSchema, receivingReplies, saveReceivingDraftSchema,
  uploadParams, versionParams, visibleDraft,
} from '../kernel/v1/receiving.generated';

const updatedAt = '2026-12-13T00:00:00.000Z';
const ids = { id: randomUUID(), tenantId: 'tenant', ownerId: 'user' };
const fields = { productId: randomUUID(), baseUnit: '盒', batchNumber: '00047', expiryDate: '2028-02-29',
  orderedQuantity: '10', quantity: '06', quarantineQuantity: '1', rejectedQuantity: '0',
  unitCost: '0.1000', note: '合成', sourceReference: '合成原圖' };
const line = { id: randomUUID(), fields, reviewed: false };
const payload = { title: '合成收貨', lines: [line] };
const submission = { expectedRevision: 1, payload };
const saved = { ...ids, payload, revision: 2, updatedAt };
const ok = (data: unknown) => ({ success: true, data });

describe('saved receiving draft and immutable source evidence', () => {
  it('can retain literal OCR candidates, but cannot treat them as completed, valid or posted automatically', () => {
    expect(receivingPayloadSchema.parse(payload)).toEqual(payload);
    const parse = (patch: object, reviewed: boolean) =>
      receivingPayloadSchema.safeParse({ ...payload, lines: [{ ...line, fields: { ...fields, ...patch }, reviewed }] });
    expect(parse({}, true).success).toBe(true);
    for (const patch of [{ quantity: '0.00' }, { quantity: '2\n' }, { unitCost: '未辨識' }, { orderedQuantity: '3e5' },
      { expiryDate: '2027-02-29' }, { expiryDate: '0000-01-01' }, { productId: '' }, { batchNumber: ' ' }]) {
      expect(parse(patch, false).success).toBe(true);
      expect(parse(patch, true).success).toBe(false);
    }
    for (const patch of [{ posted: true }, { approved: true }, { tenantId: 't' }, { orderId: 'auto' }]) {
      expect(saveReceivingDraftSchema.safeParse({ ...submission, ...patch }).success).toBe(false);
      expect(receivingPayloadSchema.safeParse({ ...payload, ...patch }).success).toBe(false);
    }
    expect(receivingPayloadSchema.safeParse({ ...payload, lines: [line, { ...line, id: line.id.toUpperCase() }] }).success).toBe(false);
  });
  it('checks exact literal draft content, revision, scope and the old reader cost ceiling independently', () => {
    const result = readSavedDraft(ok(saved), ids.id, submission);
    expect(result).toEqual(saved);
    expect(visibleDraft(result).payload.lines[0].fields).not.toHaveProperty('unitCost');
    expect(visibleDraft(result, true).payload.lines[0].fields.unitCost).toBe('0.1000');
    expect(() => readDraft(ok(saved), ids.id, 1)).toThrow();
    for (const change of [{ id: randomUUID() }, { revision: 1 }, { revision: 3 }, { schemaVersion: 2 },
      { payload: { ...payload, lines: [{ ...line, reviewed: true }] } },
      { payload: { ...payload, lines: [{ ...line, fields: { ...fields, quantity: '6' } }] } }]) {
      expect(() => readSavedDraft(ok({ ...saved, ...change }), ids.id, submission)).toThrow();
    }
    expect(() => readDraft({ ...ok(saved), tenantId: 'other' }, ids.id)).toThrow();
    const page = { tenantId: ids.tenantId, ownerId: ids.ownerId, limit: 50, page: 1, total: 1,
      data: [{ ...ids, title: payload.title, revision: 2, updatedAt }] };
    expect(readDraftPage(ok(page), 1).data).toHaveLength(1);
    expect(() => readDraftPage(ok(page), 2)).toThrow();
    expect(() => readDraftPage(ok({ ...page, total: 2 }), 1)).toThrow();
    expect(() => readDraftPage(ok({ ...page, total: 2, data: [...page.data, ...page.data] }), 1)).toThrow();
    expect(receivingReplies.history.safeParse(ok([{ revision: 1, createdAt: updatedAt },
      { revision: 2, createdAt: updatedAt }])).success).toBe(false);
    expect(draftListQuery.safeParse({ page: ['1','2'] }).success).toBe(false);
    expect(versionParams.safeParse({ id: ids.id, revision: '2147483648' }).success).toBe(false);
  });
  it('binds the uploaded PNG to its canonical id, exact size, type, digest and ready state', () => {
    const sha256 = 'a'.repeat(64), id = randomUUID(), byteLength = 44;
    const original = { id, sha256, byteLength, mediaType: 'image/png', state: 'READY' };
    expect(readUploadedOriginal(ok({ ...original, diskPath: 'private' }), id, sha256, byteLength)).toEqual(original);
    for (const patch of [{ id: randomUUID() }, { sha256: 'f'.repeat(64) }, { byteLength: 43 },
      { byteLength: 0 }, { mediaType: 'image/jpeg' }, { state: 'PENDING' }, { approved: true, version: 2 }]) {
      expect(() => readUploadedOriginal(ok({ ...original, ...patch }), id, sha256, byteLength)).toThrow();
    }
    const route = { id: ids.id, revision: '2', assetId: 'abcdef12-3456-4789-9123-456789abcdef' };
    expect(uploadParams.parse(route)).toEqual(route);
    expect(uploadParams.safeParse({ ...route, assetId: route.assetId.toUpperCase() }).success).toBe(false);
    const headers = { 'x-original-sha256': sha256, 'content-length': String(maxOriginalBytes) };
    expect(originalRequestHeaders.parse(headers)).toEqual(headers);
    for (const size of ['0','044','-1', '2.0', String(maxOriginalBytes + 1), ['1','2']]) {
      expect(originalRequestHeaders.safeParse({ ...headers, 'content-length': size }).success).toBe(false);
    }
  });
});
