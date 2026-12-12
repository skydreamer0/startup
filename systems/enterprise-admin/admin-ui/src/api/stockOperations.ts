import {
  readPendingPost, readStockReceipt, recordPostFailure, type PendingPost,
} from '../../../packages/contracts/src/v2/browser-command';
import { classifyCheckoutFailure, parseCommandErrorV2 } from '../../../packages/contracts/src/v2/command-error';
import {
  stockActions, stockCommandQuery, stockCommandResponse, stockFailure, stockKinds, stockRequests, stockResponses,
} from '../../../packages/contracts/src/v2/stock-operations';
import type { StockWorkspace } from '../../../packages/contracts/src/v2/stock-workspace';
import { confirmed } from './confirmed';
import { createPurchaseLineV2, approveReceiptV2, postDeliveryV2, receivePhysicalReturnV2,
  releaseReturnV2, disposeReturnV2, readStockCommandV2 } from './contract-client.generated';

const writers = {
  'purchase-lines': createPurchaseLineV2, 'receipt-approvals': approveReceiptV2,
  deliveries: postDeliveryV2, returns: receivePhysicalReturnV2,
  'return-releases': releaseReturnV2, 'return-dispositions': disposeReturnV2,
} as const;
const unknown = '結果未知（UNKNOWN），請保留原命令並先查回。';
const denied = '權限或政策拒絕（DENIED），原命令仍保留。';
type Scope = StockWorkspace['scope'];
type Read = { status: 'SUCCEEDED'; id: string } | { status: 'UNKNOWN' | 'CONFLICT' | 'DENIED' };

// The shared legacy reader ignores extra envelope fields. A future local
// command format must not be interpreted as an old, replayable v1 intent.
export function readStockPost(key: string): PendingPost | null {
  const row = readPendingPost(key, stockActions);
  if (!row) return null;
  const raw = sessionStorage.getItem(key);
  if (!raw || Object.keys(JSON.parse(raw)).some(field => !['path', 'body', 'conflict'].includes(field))) {
    throw new Error('命令版本不相容');
  }
  return row;
}

function original(saved: PendingPost) {
  if (saved.conflict) throw new Error('已標記命令衝突');
  const action = stockCommandQuery.shape.action.parse(saved.path);
  const body = stockRequests[action].parse(saved.body);
  return { action, body };
}

export function canReadStockPost(saved: PendingPost): boolean {
  try { original(saved); return true; } catch { return false; }
}

export async function sendStockPost(saved: PendingPost) {
  const { action, body } = original(saved);
  // Token refresh must not submit a second POST. Validation uses the same
  // normalization as the server, while a replay transmits the frozen body.
  const config = { timeout: 15000, _retry: true };
  const response = confirmed(await writers[action](saved.body, config));
  return readStockReceipt(action, body, stockResponses[action].parse(response.data));
}

// The six bodies are flat, strict JSON. Sort both levels with the same UTF-16
// key order as unit-of-work.ts. Do not reformat the submitted unit-cost string.
function sorted(row: Record<string, unknown>) {
  return Object.fromEntries(Object.keys(row).sort().map(key => [key, row[key]]));
}
export async function stockPayloadHash(scope: Scope, saved: PendingPost) {
  const { action, body } = original(saved);
  const { commandId, ...payload } = body;
  const { tenantId, storeId, actorId } = scope;
  const canonical = JSON.stringify(sorted({
    tenantId, storeId, actorId, commandId, kind: stockKinds[action], payloadVersion: 2, resultVersion: 2,
    expectedRevision: 'lineRevision' in body ? body.lineRevision : 0, payload: sorted(payload),
  }));
  const digest = await crypto.subtle.digest('SHA-256', new TextEncoder().encode(canonical));
  return Array.from(new Uint8Array(digest), x => x.toString(16).padStart(2, '0')).join('');
}

function failure(error: unknown) {
  const response = (error as { response?: { status?: number; data?: unknown } } | null)?.response;
  if (!response || typeof response.status !== 'number') return;
  const { status } = response;
  const parsed = stockFailure.safeParse(response.data);
  if (!parsed.success) return;
  const { command, code } = parsed.data.error;
  // Pre-upgrade responses had no command object. A present but inconsistent
  // object may not be downcast to a legacy rejection.
  if (command !== undefined) {
    try {
      if (parseCommandErrorV2(command).code !== classifyCheckoutFailure(status)) return;
    } catch { return; }
  }
  return { status, code };
}

export async function lookupStockPost(scope: Scope, saved: PendingPost): Promise<Read> {
  try {
    const { action, body } = original(saved);
    const response = confirmed(await readStockCommandV2({ commandId: body.commandId }, { params: { action }, timeout: 15000 }));
    const { data } = stockCommandResponse.parse(response.data);
    if (data.action !== action || data.commandId !== body.commandId) return { status: 'CONFLICT' };
    if (data.status !== 'SUCCEEDED') return { status: 'UNKNOWN' };
    const { result } = data;
    if (data.payloadHash !== await stockPayloadHash(scope, saved) ||
        data.expectedRevision !== ('lineRevision' in body ? body.lineRevision : 0) ||
        ('lineRevision' in result && (!('purchaseLineId' in body) || result.purchaseLineId !== body.purchaseLineId)) ||
        ('approvalId' in result && (!('approvalId' in body) || result.approvalId !== body.approvalId)) ||
        ('returnId' in result && (!('returnId' in body) || result.returnId !== body.returnId)) ||
        ('outcome' in result && (!('outcome' in body) || result.outcome !== body.outcome || result.quantity !== body.quantity))) {
      return { status: 'CONFLICT' };
    }
    return { status: 'SUCCEEDED', id: result.id };
  } catch (error) {
    const status = failure(error)?.status;
    return { status: status === 401 || status === 403 ? 'DENIED' : 'UNKNOWN' };
  }
}

export function keepStockPost(key: string, saved: PendingPost, status: 'CONFLICT' | 'DENIED' | 'UNKNOWN') {
  if (status === 'DENIED') return denied;
  if (status === 'UNKNOWN') return unknown;
  // A mismatched read must not unlock a replay. Never overwrite an intent that
  // changed while the response or the Web Crypto digest was pending.
  const current = readStockPost(key);
  if (!current || JSON.stringify(current) !== JSON.stringify(saved)) return unknown;
  sessionStorage.setItem(key, JSON.stringify({ ...current, conflict: true }));
  return '命令衝突（CONFLICT），請保留原命令供核對。';
}

const receiptReasons: Record<string, string> = {
  RECEIPT_PACKAGE_UNKNOWN: '請核對收貨包裝版本及包數。',
  RECEIPT_PACKAGE_MISMATCH: '請核對包數換算及到貨基本單位數。',
  PACKAGE_REVISION_UNAVAILABLE: '包裝版本已失效或與商品不符。',
  RECEIPT_SOURCE_SCOPE_UNKNOWN: '原生草稿不屬於目前門店，請回原門店核對。',
};

export function stockPostFailure(key: string, saved: PendingPost, replay: boolean, error: unknown) {
  try {
    if (JSON.stringify(readStockPost(key)) !== JSON.stringify(saved)) return unknown;
  } catch { return unknown; }
  const rejected = failure(error);
  if (!rejected || rejected.status === 404) return unknown;
  const { status, code } = rejected;
  const receipt = saved.path === 'receipt-approvals' || saved.path === 'deliveries';
  const reason = status === 409 && receipt && Object.prototype.hasOwnProperty.call(receiptReasons, code)
    ? receiptReasons[code] : undefined;
  // Keep the existing rollback/denial matrix. The additional source-scope
  // rejection comes from checkReceiptSource inside the original transaction.
  const legacyCode = reason && code === 'RECEIPT_SOURCE_SCOPE_UNKNOWN' ? 'CONFLICT' : code;
  const message = reason ?? (status === 401 || status === 403
    ? '請重新核對目前身分與門店權限。' : '請重新查詢並核對庫存資料。');
  const result = recordPostFailure(key, saved, replay, {
    response: { status, data: { success: false, error: { code: legacyCode, message } } },
  });
  return result.includes('UNKNOWN') ? unknown : result;
}
