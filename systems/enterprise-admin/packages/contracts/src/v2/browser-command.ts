// A saved command belongs to its original browser scope and keeps its exact POST
// body until a matching receipt or a definitive rejection is observed.
import { z } from 'zod';
import { consistentCommandFailure } from './command-failure';

const envelope = z.object({
  path: z.string(),
  body: z.object({ commandId: z.uuid() }).catchall(z.unknown()),
  conflict: z.literal(true).optional(),
});
export type PendingPost = z.infer<typeof envelope>;

export function readPendingPost(key: string, paths: readonly string[]): PendingPost | null {
  const raw = sessionStorage.getItem(key);
  if (raw === null) return null;
  const parsed = envelope.parse(JSON.parse(raw));
  if (!paths.includes(parsed.path)) throw new Error('已保存的命令版本不相容');
  return parsed;
}

export function freezePost(
  key: string,
  paths: readonly string[],
  path: string,
  fields: Record<string, unknown>,
): PendingPost {
  if (!paths.includes(path) || readPendingPost(key, paths)) throw new Error('請先核對已保存的命令');
  const saved = envelope.parse({ path, body: { ...fields, commandId: crypto.randomUUID() } });
  sessionStorage.setItem(key, JSON.stringify(saved));
  return saved;
}

function updateSavedPost(key: string, expected: PendingPost, markConflict = false): boolean {
  try {
    const current = readPendingPost(key, [expected.path]);
    if (!current || current.conflict || JSON.stringify(current) !== JSON.stringify(envelope.parse(expected))) return false;
    if (markConflict) sessionStorage.setItem(key, JSON.stringify({ ...current, conflict: true }));
    else sessionStorage.removeItem(key);
    return true;
  } catch {
    // Storage may have become unreadable or unavailable while the request was in flight.
    return false;
  }
}

const changedIntent = '已保存的命令無法核對，請保留本分頁。';
export function finishPost(key: string, expected: PendingPost) {
  if (!updateSavedPost(key, expected)) throw new Error(changedIntent);
}

const failure = z.object({ response: z.object({
  status: z.number(),
  data: z.object({ success: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) }),
}) });
const refundRejections = new Set([
  'STALE_REVISION', 'REFUND_AMOUNT_EXCEEDED', 'REFUND_QUANTITY_EXCEEDED', 'REFUND_ALLOCATION_MISMATCH',
  'REFUND_SOURCE_MISMATCH', 'REFUND_INELIGIBLE', 'REFUND_POLICY_UNAVAILABLE', 'REFUND_SHIFT_REQUIRED',
  'REFUND_SOURCE_UNSUPPORTED', 'REFUND_DATE_INVALID', 'PARTIAL_REFUND_DISABLED', 'DAY_ALREADY_CLOSED',
]);

export function recordPostFailure(key: string, sent: PendingPost, replay: boolean, error: unknown): string {
  const parsed = failure.safeParse(error);
  if (!parsed.success || !consistentCommandFailure(parsed.data.response.status,
      (error as { response: { data: unknown } }).response.data)) {
    return '結果未知（UNKNOWN），請保留原命令並重送核對。';
  }
  const { status, data: { error: { code, message } } } = parsed.data.response;

  if (status === 409 && code === 'COMMAND_PAYLOAD_CONFLICT') {
    if (!updateSavedPost(key, sent, true)) return changedIntent;
    return '命令衝突（CONFLICT），請保留原命令供核對。';
  }
  if ((status === 401 && ['UNAUTHORIZED', 'TOKEN_INVALID'].includes(code)) ||
      (status === 403 && ['FORBIDDEN', 'RETURN_RELEASE_POLICY_REQUIRED', 'FINANCE_PROFILE_DISABLED'].includes(code))) {
    // Access is checked before replay. A new denial cannot settle a previous lost response.
    if (!replay && !updateSavedPost(key, sent)) return changedIntent;
    return '權限或政策拒絕（DENIED）。' + message;
  }
  // These domain rejections occur inside the transaction after the idempotency claim.
  // A replay of an already committed command would have returned its saved receipt first.
  const receiptPackageRejection = ['receipt-approvals', 'deliveries'].includes(sent.path)
    && ['RECEIPT_PACKAGE_UNKNOWN', 'RECEIPT_PACKAGE_MISMATCH', 'PACKAGE_REVISION_UNAVAILABLE'].includes(code);
  const rolledBack = sent.path === '/pos/refund-commands'
    ? (status === 409 && refundRejections.has(code)) || (status === 403 && code === 'REFUND_WINDOW_EXPIRED')
    : status === 409 && (code === 'CONFLICT' || receiptPackageRejection);
  const invalidFirstSend = !replay && (
    (status === 400 && ['BAD_REQUEST', 'VALIDATION_FAILED'].includes(code)) ||
    (status === 404 && code === 'NOT_FOUND') ||
    (status === 422 && code === 'VALIDATION_FAILED')
  );
  if (rolledBack || invalidFirstSend) {
    if (!updateSavedPost(key, sent)) return changedIntent;
    return '作業已拒絕，可核對資料後重新送出。' + message;
  }
  return '結果未知（UNKNOWN），請保留原命令並重送核對。';
}

const stockReceipt = z.strictObject({ id: z.uuid(), commandId: z.uuid() });
const revision = z.int().positive();
const receipts = {
  'purchase-lines': stockReceipt.extend({ revision }),
  'receipt-approvals': stockReceipt.extend({ purchaseLineId: z.uuid(), lineRevision: revision }),
  deliveries: stockReceipt.extend({ purchaseLineId: z.uuid(), approvalId: z.uuid(), movementId: z.uuid().nullable(), revision }),
  returns: stockReceipt.extend({ movementId: z.uuid() }),
  'return-dispositions':stockReceipt.extend({id:z.uuid().optional(),returnId:z.uuid(),movementId:z.uuid(),quantity:z.int().positive(),outcome:z.enum(['TO_SUPPLIER','SCRAPPED','OTHER_REMOVAL']),supplierId:z.uuid().nullable(),evidenceRef:z.string().min(1),remaining:z.int().nonnegative()})
    .refine(data=>data.id===undefined||data.id===data.movementId,'處置收據與流水識別碼不符')
    // A previous candidate recorded only the immutable movementId. Recover it without re-posting.
    .transform(data=>({...data,id:data.movementId})),
  'return-releases': stockReceipt.extend({ returnId: z.uuid(), movementId: z.uuid() }),
};

export function readStockReceipt(action: keyof typeof receipts, body: Record<string, unknown>, response: unknown) {
  const { data } = z.object({ success: z.literal(true), data: receipts[action] }).parse(response);
  if (data.commandId !== body.commandId ||
      ('lineRevision' in data && (data.purchaseLineId !== body.purchaseLineId || data.lineRevision !== body.lineRevision)) ||
      ('approvalId' in data && data.approvalId !== body.approvalId) ||
      ('returnId' in data && data.returnId !== body.returnId) ||
      ('outcome' in data && (data.outcome!==body.outcome||data.quantity!==body.quantity||data.evidenceRef!==body.evidenceRef||data.supplierId!==(body.supplierId??null)))) {
    throw new Error('收據與原命令不符');
  }
  return data.id;
}
