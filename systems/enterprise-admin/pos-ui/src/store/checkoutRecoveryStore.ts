import { create } from 'zustand';
import type { CheckoutPayload } from '@pharmasaas/types';
import { checkoutLines } from '../services/packageCheckout';
import type { CartItem } from './cartStore';

export interface CheckoutDraft {
  items: CartItem[];
  orderDiscountAmount: number;
  orderDiscountNote: string;
  paymentMethod: CheckoutPayload['paymentMethod'];
  currentSalesStaffId: string | null;
}

export interface PendingCheckout {
  payload: CheckoutPayload;
  draft: CheckoutDraft;
  matchingCommandId?: string;
  draftWatermark?: string;
  observedTotal?: string;
  distinctFrom?: string;
  status: 'pending' | 'unknown' | 'conflict';
}

function storageKey(scope: string) { return `pos-checkout-intent-v1:${scope}`; }

function safeDraft(draft: CheckoutDraft): CheckoutDraft {
  return {
    items: draft.items, orderDiscountAmount: draft.orderDiscountAmount,
    orderDiscountNote: draft.orderDiscountNote, paymentMethod: draft.paymentMethod,
    currentSalesStaffId: draft.currentSalesStaffId,
  };
}

// Business fields only. Never persist authentication, including a supplied PIN.
function safePayload(payload: CheckoutPayload): CheckoutPayload {
  return {
    commandId: payload.commandId,
    ...(payload.payloadVersion === 2 ? {payloadVersion: 2 as const} : {}),
    cartItems: payload.cartItems.map(({ productId, quantity, discountRate, packageRevisionId, packageCount }) => ({
      productId, quantity, discountRate,
      ...(payload.payloadVersion === 2 && packageRevisionId ? { packageRevisionId, packageCount } : {}),
    })),
    paymentMethod: payload.paymentMethod,
    payments: payload.payments?.map(({ method, amount }) => ({ method, amount })),
    orderDiscountAmount: payload.orderDiscountAmount,
    orderDiscountNote: payload.orderDiscountNote,
    customerId: payload.customerId,
    shiftId: payload.shiftId,
    salesStaffId: payload.salesStaffId,
  };
}

function readFrozenIntent(raw: unknown): PendingCheckout {
  const record = (v: unknown): v is Record<string, unknown> => !!v && typeof v === 'object' && !Array.isArray(v);
  const text = (v: unknown): v is string => typeof v === 'string' && !!v.trim();
  const money = (v: unknown): v is number => typeof v === 'number' && Number.isFinite(v) && v >= 0;
  const item = (v: unknown): v is Record<string, unknown> => record(v)
    && typeof v.quantity === 'number' && Number.isSafeInteger(v.quantity) && v.quantity > 0
    && (v.discountRate === undefined || (money(v.discountRate) && v.discountRate <= 100));
  const method = (v: unknown) => typeof v === 'string' && ['CASH', 'CARD', 'LINE_PAY', 'TRANSFER', 'OTHER'].includes(v);
  const version = (v: Record<string, unknown>, packaged = false) => ['version', 'schemaVersion', 'payloadVersion', 'resultVersion']
    .every(key => v[key] === undefined || v[key] === 1 || (packaged && key === 'payloadVersion' && v[key] === 2));
  const invalid = () => new Error('結帳意圖紀錄無法讀取，請保留紀錄並聯絡管理員');
  if (!record(raw) || !version(raw) || !record(raw.payload) || !record(raw.draft)
      || typeof raw.status !== 'string' || !['unknown', 'pending', 'conflict'].includes(raw.status)) throw invalid();
  const p = raw.payload;
  const d = raw.draft;
  const packaged = p.payloadVersion === 2;
  if (!version(p, packaged) || !text(p.commandId) || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/i.test(p.commandId) || !text(p.shiftId) || !method(p.paymentMethod)
      || !Array.isArray(p.cartItems) || !p.cartItems.length || !p.cartItems.every(v => item(v) && text(v.productId))
      || !money(p.orderDiscountAmount) || (p.orderDiscountNote !== undefined && typeof p.orderDiscountNote !== 'string')
      || [p.salesStaffId, p.customerId].some(v => v !== undefined && !text(v))
      || (p.payments !== undefined && (!Array.isArray(p.payments)
        || !p.payments.every(v => record(v) && method(v.method) && money(v.amount))))) throw invalid();
  if (!Array.isArray(d.items) || !d.items.length || !d.items.every(v => item(v) && money(v.discountRate)
      && record(v.product) && text(v.product.id) && text(v.product.name) && text(v.product.sku)
      && Number.isSafeInteger(v.product.stockQuantity) && (money(v.product.retailPrice)
        || (text(v.product.retailPrice) && /^\d+(?:\.\d+)?$/.test(v.product.retailPrice))))
      || !method(d.paymentMethod) || !money(d.orderDiscountAmount) || typeof d.orderDiscountNote !== 'string'
      || (d.currentSalesStaffId !== null && !text(d.currentSalesStaffId))) throw invalid();
  const positive = (n: unknown): n is number => typeof n === 'number' && Number.isSafeInteger(n) && n > 0;
  const hasSelection = d.items.some(v => v.packages !== undefined && (!Array.isArray(v.packages) || v.packages.length > 0));
  if (packaged !== hasSelection) throw invalid();
  for (const entry of d.items) {
    if (entry.packages === undefined) continue;
    const packages: unknown = entry.packages;
    if (!Array.isArray(packages) || !packages.every(pack => record(pack) && text(pack.revisionId)
        && text(pack.label) && positive(pack.revision) && positive(pack.unitsPerPackage) && positive(pack.count)
        && Number.isSafeInteger(pack.unitsPerPackage * pack.count))
        || new Set(packages.map(pack => pack.revisionId)).size !== packages.length) throw invalid();
  }
  if (packaged) {
    const expected = checkoutLines(d.items as CartItem[]);
    if (expected.length !== p.cartItems.length || expected.some((item,i) => {
      const actual = (p.cartItems as Record<string,unknown>[])[i];
      return actual.productId !== item.productId || actual.quantity !== item.quantity || actual.discountRate !== item.discountRate
        || actual.packageRevisionId !== item.packageRevisionId || actual.packageCount !== item.packageCount;
    })) throw invalid();
  } else if (p.cartItems.some(v => v.packageRevisionId !== undefined || v.packageCount !== undefined)) throw invalid();
  if (raw.matchingCommandId !== undefined && (typeof raw.matchingCommandId !== 'string' ||
      !/^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/i.test(raw.matchingCommandId))) throw invalid();
  return raw as unknown as PendingCheckout;
}

interface RecoveryState {
  scope: string | null;
  pending: PendingCheckout | null;
  hydrate: (scope: string) => PendingCheckout | null;
  assertSharedIntent: () => void;
  prepare: (payload: CheckoutPayload, draft: CheckoutDraft, metadata?: Pick<PendingCheckout,'draftWatermark'|'observedTotal'|'distinctFrom'>) => PendingCheckout;
  rememberMatch: (candidateId: string, originalId: string) => void;
  bindOriginal: (candidateId: string, originalId: string) => PendingCheckout;
  mark: (status: PendingCheckout['status']) => void;
  confirm: (commandId: string, serverReviewed?: boolean) => boolean;
}

export const useCheckoutRecoveryStore = create<RecoveryState>((set, get) => ({
  scope: null,
  pending: null,
  hydrate: (scope) => {
    // Clear in-memory state before reading a different authenticated identity.
    set({ scope: null, pending: null });
    const raw = localStorage.getItem(storageKey(scope));
    const saved = raw === null ? null : readFrozenIntent(JSON.parse(raw));
    const pending = saved ? { ...saved, status: saved.status === 'conflict' ? 'conflict' as const : 'unknown' as const } : null;
    set({ scope, pending });
    return pending;
  },
  assertSharedIntent: () => {
    const { scope, pending } = get();
    if (!scope) throw new Error('CHECKOUT_IDENTITY');
    const raw = localStorage.getItem(storageKey(scope));
    const saved = raw === null ? null : readFrozenIntent(JSON.parse(raw));
    // Run under the per-scope Web Lock: another tab's changed intent must
    // never be replaced, retried, marked, or cleared by this stale tab.
    if (!!saved !== !!pending || (saved && pending && (
      saved.matchingCommandId !== pending.matchingCommandId || JSON.stringify(saved.payload) !== JSON.stringify(pending.payload) ||
      JSON.stringify(saved.draft) !== JSON.stringify(pending.draft) ||
      (saved.status === 'conflict') !== (pending.status === 'conflict')
    ))) throw new Error('CHECKOUT_OTHER_TAB');
  },
  prepare: (payload, draft, metadata) => {
    const { scope, pending } = get();
    if (!scope) throw new Error('尚未確認結帳身分，請稍後再試');
    if (pending) return pending;
    if (localStorage.getItem(storageKey(scope)) !== null) throw new Error('CHECKOUT_OTHER_TAB');
    const intent: PendingCheckout = JSON.parse(JSON.stringify({ payload: safePayload(payload), draft: safeDraft(draft), ...metadata, status: 'pending' }));
    // A storage exception must occur before the caller can send any request.
    localStorage.setItem(storageKey(scope), JSON.stringify(intent));
    set({ pending: intent });
    return intent;
  },
  rememberMatch: (candidateId, originalId) => {
    const state = get();
    state.assertSharedIntent();
    if (!state.scope || state.pending?.payload.commandId !== candidateId) throw new Error('CHECKOUT_OTHER_TAB');
    const pending = readFrozenIntent({...state.pending, status:'unknown', matchingCommandId:originalId});
    localStorage.setItem(storageKey(state.scope), JSON.stringify(pending));
    set({pending});
  },
  bindOriginal: (candidateId, originalId) => {
    const state = get();
    state.assertSharedIntent();
    if (!state.scope || state.pending?.payload.commandId !== candidateId) throw new Error('CHECKOUT_OTHER_TAB');
    if (state.pending.matchingCommandId !== originalId) throw new Error('CHECKOUT_OTHER_TAB');
    const original = readFrozenIntent({...state.pending, matchingCommandId:undefined, status:'unknown', payload:{...state.pending.payload, commandId:originalId}});
    localStorage.setItem(storageKey(state.scope), JSON.stringify(original));
    set({ pending:original });
    return original;
  },
  mark: (status) => {
    const { scope, pending } = get();
    if (!scope || !pending) return;
    // A known payload conflict requires manual investigation. Transport failures
    // and later lookups cannot downgrade this evidence or re-enable submission.
    if (pending.status === 'conflict') return;
    try {
      const raw = localStorage.getItem(storageKey(scope));
      const saved = raw === null ? null : readFrozenIntent(JSON.parse(raw));
      if (!saved || saved.matchingCommandId !== pending.matchingCommandId || JSON.stringify(saved.payload) !== JSON.stringify(pending.payload) ||
          JSON.stringify(saved.draft) !== JSON.stringify(pending.draft)) return;
      if (saved.status === 'conflict') { set({ pending: { ...pending, status: 'conflict' } }); return; }
    } catch { return; }
    const next = { ...pending, status };
    set({ pending: next });
    // Even if this write fails, the pre-submit frozen intent remains recoverable.
    try { localStorage.setItem(storageKey(scope), JSON.stringify(next)); } catch { /* retain prior intent */ }
  },
  confirm: (commandId, serverReviewed = false) => {
    const { scope, pending } = get();
    if (!scope || pending?.payload.commandId !== commandId) return false;
    const raw = localStorage.getItem(storageKey(scope));
    const saved = raw === null ? null : readFrozenIntent(JSON.parse(raw));
    if (!saved || saved.matchingCommandId !== pending.matchingCommandId || JSON.stringify(saved.payload) !== JSON.stringify(pending.payload) ||
        JSON.stringify(saved.draft) !== JSON.stringify(pending.draft) || (saved.status === 'conflict' && !serverReviewed)) return false;
    localStorage.removeItem(storageKey(scope));
    set({ pending: null });
    return true;
  },
}));
