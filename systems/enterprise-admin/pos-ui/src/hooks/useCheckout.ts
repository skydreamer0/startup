import { useEffect, useRef, useState } from 'react';
import { posApi, type CheckoutResult } from '../api/pos';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore, type PendingCheckout } from '../store/checkoutRecoveryStore';
import type { PosToastMessage } from '../components/PosToast';
import type { CheckoutPayload, PaymentEntry } from '@pharmasaas/types';
import { buildCheckoutPayload } from '../services/checkoutIntent';
import { classifyCheckoutFailure, parseCommandErrorV2 } from '../../../packages/contracts/src/v2/command-error';
import { checkoutResponseDataV1, parseCheckoutReceiptV1 } from '../../../packages/contracts/src/v1/checkout-result';
import { checkoutScopeKeyV1 } from '../../../packages/contracts/src/v1/checkout-context';
import { checkoutPayloadHash } from '../services/checkoutPayloadHash';

const CONFLICT_RECOVERY_MESSAGE = '此意圖曾發生衝突。請保留紀錄，由管理員核對原訂單，不能自動確認或建立新意圖';

type CheckoutFailureResponse = {
  status?: number;
  config?: { method?: string; url?: string };
  data?: { success?: boolean; error?: { code?: string; message?: string; command?: unknown } };
};

function rejectedCheckoutMessage(payload: CheckoutPayload, response?: CheckoutFailureResponse) {
  const failure = response?.data?.error;
  if (response?.data?.success !== false || !failure) return;
  try {
    const command = parseCommandErrorV2(failure.command);
    if (command.outcomeStatus !== 'REJECTED') return;
    if (response.status === 422 && command.code === 'VALIDATION' && (payload.payments?.length ?? 0) > 1
        && failure.code === 'REFUND_SPLIT_TENDER_UNSUPPORTED') {
      return '拆單付款遭拒，購物車已保留。請選擇單一付款方式重新結帳。';
    }
    if (response.status === 422 && command.code === 'VALIDATION' && failure.code === 'INVALID_EXACT_AMOUNT'
        && response.config?.method === 'post'
        && response.config.url === (payload.payloadVersion === 2 ? '/pos/package-checkouts' : '/pos/checkout')) {
      return '金額或折扣無法精確入帳，購物車已保留。請調整折扣或付款金額後再送出。';
    }
    if (response.status === 409 && command.code === 'CONFLICT' &&
        ['SHIFT_CROSSED_MIDNIGHT','SHIFT_NOT_OPEN','DAY_ALREADY_CLOSED'].includes(failure.code??'')) {
      return '本班或營業日不能過帳，購物車已保留。請核對本人收銀班別後再送出。';
    }
    if (payload.payloadVersion === 2 && response.status === 409 && command.code === 'CONFLICT'
        && (failure.code === 'PACKAGE_REVISION_UNAVAILABLE' || failure.code === 'PACKAGE_QUANTITY_MISMATCH')) {
      return '包裝版本或換算已不適用，購物車已保留。請移除原包裝後重新選取。';
    }
  } catch {
    // An incomplete error envelope cannot release a frozen command.
  }
}

interface UseCheckoutOptions {
  shiftId: string | undefined;
  onSuccess: (scope: string) => void;
  showToast: (msg: PosToastMessage) => void;
}

export function useCheckout({ shiftId, onSuccess, showToast }: UseCheckoutOptions) {
  const [checkoutResult, setCheckoutResult] = useState<CheckoutResult | null>(null);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [contextReady, setContextReady] = useState(false);
  const [checkoutScope, setCheckoutScope] = useState<string | null>(null);
  const pending = useCheckoutRecoveryStore((state) => checkoutScope && state.scope === checkoutScope ? state.pending : null);
  const mounted = useRef(false);
  const busy = useRef(false);
  const submittedDraft = useRef<{ commandId: string; revision: number } | null>(null);

  useEffect(() => {
    let active = true;
    mounted.current = true;
    posApi.getCheckoutContext().then(({ data }) => {
      if (!active) return;
      const scope = checkoutScopeKeyV1(checkoutResponseDataV1(data));
      useCartStore.getState().bindCheckoutScope(scope);
      const restored = useCheckoutRecoveryStore.getState().hydrate(scope);
      if (restored) {
        // Recovery has no customer profile. Restore only its existing business
        // fields and the frozen customer identifier, under a fresh boundary.
        const revision = useCartStore.getState().draftRevision + 1;
        const { items, paymentMethod, orderDiscountAmount, orderDiscountNote, currentSalesStaffId } = restored.draft;
        useCartStore.setState({ items, paymentMethod, orderDiscountAmount, orderDiscountNote, currentSalesStaffId,
          customerId: restored.payload.customerId ?? null, selectedCustomer: null, draftRevision: revision });
        submittedDraft.current = { commandId: restored.payload.commandId, revision };
      }
      setCheckoutScope(scope);
      setContextReady(true);
    }).catch(() => {
      if (active) setRecoveryError('無法確認結帳身分或讀取意圖紀錄，請重新登入後查回原意圖');
    });
    return () => { active = false; mounted.current = false; };
  }, []);

  function confirmed(intent: PendingCheckout, scope: string | null, result: CheckoutResult) {
    const recovery = useCheckoutRecoveryStore.getState();
    if (!mounted.current || !scope || recovery.scope !== scope || recovery.pending?.status === 'conflict' || recovery.pending?.payload.commandId !== intent.payload.commandId) return;
    // Clear only this confirmed intent, preserving any later cart that bypassed
    // the normal frozen-cart UI while the request was in flight.
    const cart = useCartStore.getState();
    const sameDraft = submittedDraft.current?.commandId === intent.payload.commandId
      && submittedDraft.current.revision === cart.draftRevision
      && cart.customerId === (intent.payload.customerId ?? null)
      && JSON.stringify(cart.items) === JSON.stringify(intent.draft.items)
      && cart.orderDiscountAmount === intent.draft.orderDiscountAmount
      && cart.orderDiscountNote === intent.draft.orderDiscountNote
      && cart.paymentMethod === intent.draft.paymentMethod
      && cart.currentSalesStaffId === intent.draft.currentSalesStaffId;
    if (!recovery.confirm(intent.payload.commandId)) return;
    if (sameDraft) useCartStore.getState().clearCart();
    setCheckoutResult(result);
    setRecoveryError(null);
    onSuccess(scope);
    showToast({ type: 'success', message: '結帳完成' });
  }

  async function recover(intent: PendingCheckout, mode: 'submit' | 'retry' | 'query') {
    const scope = checkoutScope;
    const ownsIntent = () => {
      const current = useCheckoutRecoveryStore.getState();
      return mounted.current && !!scope && current.scope === scope && current.pending?.payload.commandId === intent.payload.commandId;
    };
    if (!ownsIntent()) return;
    try {
      if (mode === 'query') {
        const response = await (intent.payload.payloadVersion === 2
          ? posApi.getPackageCheckoutCommand(intent.payload.commandId) : posApi.getCheckoutCommand(intent.payload.commandId));
        const command = checkoutResponseDataV1(response.data);
        if (!ownsIntent()) return;
        if (useCheckoutRecoveryStore.getState().pending?.status === 'conflict') {
          setRecoveryError(CONFLICT_RECOVERY_MESSAGE);
        } else if (typeof command.commandId !== 'string' || command.commandId.toLowerCase() !== intent.payload.commandId.toLowerCase()) {
          useCheckoutRecoveryStore.getState().mark('conflict');
          setRecoveryError('查回的交易編號與原意圖不同，請保留紀錄並聯絡管理員');
        } else if (command.status === 'SUCCEEDED') {
          const hash = await checkoutPayloadHash(intent.payload);
          if (!ownsIntent() || useCheckoutRecoveryStore.getState().pending?.status === 'conflict') return;
          if (command.payloadHash === hash) confirmed(intent, scope, parseCheckoutReceiptV1(command.result));
          else {
            useCheckoutRecoveryStore.getState().mark('conflict');
            setRecoveryError('查回結果與保留意圖不同，請保留紀錄並聯絡管理員');
          }
        }
        else if (command.status === 'UNKNOWN') useCheckoutRecoveryStore.getState().mark('unknown');
        else {
          useCheckoutRecoveryStore.getState().mark('conflict');
          setRecoveryError('無法辨識交易回應版本，請保留原意圖，勿重新結帳');
        }
      } else {
        const { data } = await posApi.checkout(intent.payload);
        confirmed(intent, scope, parseCheckoutReceiptV1(checkoutResponseDataV1(data)));
      }
    } catch (err: unknown) {
      if (!ownsIntent()) return;
      const response = (err as { response?: CheckoutFailureResponse } | null)?.response;
      const rejected = mode === 'submit' && useCheckoutRecoveryStore.getState().pending?.status === 'pending'
        ? rejectedCheckoutMessage(intent.payload, response) : undefined;
      if (rejected) {
        // This rejection aborts the new command transaction without committing any sale effects.
        // An earlier request with an unknown outcome still needs its original recovery path.
        try {
          if (!useCheckoutRecoveryStore.getState().confirm(intent.payload.commandId)) return;
        } catch {
          setRecoveryError('伺服器已拒絕結帳，但分頁意圖尚未清除，請保留紀錄並重新查回。');
          return;
        }
        submittedDraft.current = null;
        setRecoveryError(null);
        showToast({ type: 'error', message: rejected });
        return;
      }
      useCheckoutRecoveryStore.getState().mark(classifyCheckoutFailure(response?.status) === 'CONFLICT' ? 'conflict' : 'unknown');
      setRecoveryError(useCheckoutRecoveryStore.getState().pending?.status === 'conflict'
        ? CONFLICT_RECOVERY_MESSAGE
        : response?.data?.error?.message ?? '尚未確認結帳結果，請查詢或重送同一意圖');
    }
  }

  async function withCheckoutLock(scope: string, work: () => Promise<void>) {
    if (!navigator.locks?.request) {
      setRecoveryError('此瀏覽器無法安全協調多個收銀分頁，本次操作未執行。若有原意圖，請保留並核對，勿另開新單');
      return;
    }
    await navigator.locks.request(`pos-checkout-intent-v1:${scope}`, { ifAvailable: true }, async lock => {
      if (!lock) {
        if (mounted.current) setRecoveryError('另一個分頁正在處理結帳，請先在該分頁完成核對');
        return;
      }
      if (!mounted.current || useCheckoutRecoveryStore.getState().scope !== scope) return;
      try { useCheckoutRecoveryStore.getState().assertSharedIntent(); }
      catch {
        setRecoveryError('另一個分頁的結帳紀錄已變更，或無法讀取紀錄；本次操作未執行。請保留紀錄並重新載入，核對原意圖，勿另開新單');
        return;
      }
      await work();
    });
  }

  async function handleCheckout(splitPayments?: PaymentEntry[]) {
    if (busy.current || !contextReady) return;
    busy.current = true;
    setCheckoutLoading(true);
    try {
      if (!checkoutScope) return;
      await withCheckoutLock(checkoutScope, async () => {
        const recovery = useCheckoutRecoveryStore.getState();
        if (recovery.scope !== checkoutScope || recovery.pending?.status === 'conflict') return;
        const mode = recovery.pending ? 'retry' : 'submit';
        let intent = recovery.pending;
        if (!intent) {
          const cart = useCartStore.getState();
          if (!shiftId || !cart.items.length) {
            showToast({ type: 'error', message: '請確認開啟班別及購物車商品' });
            return;
          }
          intent = recovery.prepare({ commandId: crypto.randomUUID(), ...buildCheckoutPayload({
            items: cart.items, paymentMethod: cart.paymentMethod, splitPayments,
            orderDiscountAmount: cart.orderDiscountAmount, orderDiscountNote: cart.orderDiscountNote,
            customerId: cart.customerId ?? undefined, shiftId, salesStaffId: cart.currentSalesStaffId,
          }) }, {
            items: cart.items, paymentMethod: cart.paymentMethod,
            orderDiscountAmount: cart.orderDiscountAmount, orderDiscountNote: cart.orderDiscountNote,
            currentSalesStaffId: cart.currentSalesStaffId,
          });
          submittedDraft.current = { commandId: intent.payload.commandId, revision: cart.draftRevision };
        }
        await recover(intent, mode);
      });
    } catch {
      setRecoveryError('本次操作未完成。請保留購物車與原意圖，核對交易結果後再繼續，勿另開新單');
    } finally {
      busy.current = false;
      setCheckoutLoading(false);
    }
  }

  async function queryCheckout() {
    const intent = useCheckoutRecoveryStore.getState().pending;
    if (busy.current || !contextReady || !intent) return;
    busy.current = true;
    setCheckoutLoading(true);
    try {
      if (checkoutScope) await withCheckoutLock(checkoutScope, () => recover(intent, 'query'));
    } catch {
      if (mounted.current) setRecoveryError('無法核對分頁結帳狀態，請保留原意圖並重新載入');
    } finally { busy.current = false; setCheckoutLoading(false); }
  }

  return { checkoutResult, setCheckoutResult, checkoutLoading, handleCheckout, queryCheckout, pending, recoveryError, contextReady, checkoutScope };
}
