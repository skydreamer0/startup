import { useCallback, useEffect, useRef, useState } from 'react';
import { isAxiosError } from 'axios';
import { checkoutIntents, type CheckoutIntent, type IntentKey } from '../api/checkoutIntents';
import { posApi, type CheckoutPayload } from '../api/pos';
import { useCartStore } from '../store/cartStore';
import { storageKey, useCheckoutRecoveryStore, type PendingCheckout, type CartIntent } from '../store/checkoutRecoveryStore';
import type { PosToastMessage } from '../components/PosToast';
import type { PaymentEntry, PaymentMethod } from '@pharmasaas/types';
import { buildCheckoutPayload, buildReservedIntent } from '../services/checkoutIntent';
import { reservedCommand } from '../../../packages/contracts/src/v2/reserved-checkout';
import { parseReservedReceipt, type PickupQuote, type PosReceipt } from '../services/reservedCheckout';
import { consistentCommandFailure } from '../../../packages/contracts/src/v2/command-failure';
import { classifyCheckoutFailure, parseCommandErrorV2 } from '../../../packages/contracts/src/v2/command-error';
import { posCommandFailure } from '../../../packages/contracts/src/v2/pos-command-error';
import { CheckoutResultConflict, checkoutResponseDataV1, parseCheckoutReceiptV1, verifyCheckoutLines } from '../../../packages/contracts/src/v1/checkout-result';
import { checkoutScopeKeyV1 } from '../../../packages/contracts/src/v1/checkout-context';
import { checkoutDisplayAmount } from '../lib/checkoutDisplayAmount';
import { checkoutPayloadHash } from '../services/checkoutPayloadHash';

const CONFLICT_RECOVERY_MESSAGE = '此意圖曾發生衝突。請保留紀錄，由管理員核對原訂單，不能自動確認或建立新意圖';

type CheckoutFailureResponse = {
  status?: number;
  config?: { method?: string; url?: string; data?: unknown };
  data?: { success?: boolean; error?: { code?: string; message?: string; command?: unknown } };
};

const ACCESS_DENIED_MESSAGE = '操作權限不足。請核對登入身分與本人班別，保留原意圖並請主管核對付款，勿再次收款。';

const OTHER_TAB_MESSAGE = '另一個分頁正在處理結帳，請先在該分頁完成核對';
const clearOtherTabMessage = (current: string | null) => current === OTHER_TAB_MESSAGE ? null : current;

function checkoutAccessDenied(error: unknown) {
  const response = (error as { response?: CheckoutFailureResponse } | null)?.response;
  return response?.status === 403 && response.data?.success === false && response.data.error?.code === 'FORBIDDEN';
}

function rejectedCheckoutMessage(payload: PendingCheckout['payload'], response: CheckoutFailureResponse | undefined, error: unknown) {
  const failure = response?.data?.error;
  if (response?.data?.success !== false || !failure) return;
  try {
    const command = parseCommandErrorV2(failure.command);
    if (command.outcomeStatus !== 'REJECTED') return;
    if (payload.payloadVersion === 3) {
      // A rejection has no command ID in its body. Require both the error
      // and response to identify the exact initial delivery before release.
      const wire = JSON.stringify(payload);
      const matches = (request: CheckoutFailureResponse['config']) =>
        request?.method === 'post' && request.url === '/pos/reserved-checkouts' && request.data === wire;
      if (!isAxiosError(error) || !matches(error.config) || !matches(response.config)
          || response.status !== 409 || command.code !== 'CONFLICT'
          || !consistentCommandFailure(response.status, response.data)) return;
      if (failure.code === 'RESERVED_SALE_PRICE_CHANGED') return '未收款。商品價格已變更，請重新選取保留並核對金額。';
      if (['SHIFT_CROSSED_MIDNIGHT', 'SHIFT_NOT_OPEN', 'DAY_ALREADY_CLOSED'].includes(failure.code ?? ''))
        return '未收款。請重新整理，核對本人班別與營業日。';
      if (['RESERVATION_CONFLICT', 'RESERVATION_WRITER_NOT_ACTIVE', 'RESERVATION_INELIGIBLE',
        'RESERVATION_BALANCE_MISSING', 'RESERVATION_BALANCE_CHANGED', 'RESERVED_SALE_POLICY_REQUIRED'].includes(failure.code ?? ''))
        return '未收款。請重新查詢保留狀態、批次與庫位，核對後再操作。';
      return;
    }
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
  const [checkoutResult, showReceipt] = useState<PosReceipt | null>(null);
  const [checkoutLoading, setCheckoutLoading] = useState(false);
  const [recoveryError, setRecoveryError] = useState<string | null>(null);
  const [contextReady, setContextReady] = useState(false);
  const [checkoutScope, setCheckoutScope] = useState<string | null>(null);
  const pending = useCheckoutRecoveryStore((state) => checkoutScope && state.scope === checkoutScope ? state.pending : null);
  const [durable, setDurable] = useState(false);
  const [canReview, setCanReview] = useState(false);
  const [serverRows, setServerRows] = useState<CheckoutIntent[]>([]);
  const [reviewedId, setReviewedId] = useState<string | null>(null);
  const receiptKey = useRef<CheckoutIntent | null>(null);
  const draftWatermark = useRef('');
  const authenticated = useRef<string | null>(null);
  const storageBlocked = useRef(false);
  const distinctChoice = useRef<{key:IntentKey;watermark:string;originalId:string;revision:number} | null>(null);
  const mounted = useRef(false);
  const busy = useRef(false);
  const session = useRef<string | null>(null);
  const sessionValid = useRef(false);
  const submittedDraft = useRef<{ commandId: string; revision: number } | null>(null);

  useEffect(() => {
    let active = true;
    mounted.current = true;
    let boundKey: string | null = null;
    function invalidate(event: StorageEvent) {
      if (event.key && event.key !== 'pos_accessToken' && event.key !== boundKey) return;
      active = false;
      sessionValid.current = false;
      setContextReady(false);
      setCheckoutScope(null);
      authenticated.current = null;
      receiptKey.current = null;
      setServerRows([]);
      setCanReview(false);
      setDurable(false);
      showReceipt(null);
      setRecoveryError('其他分頁已變更登入或交易，請重新整理並查回原意圖。');
    }
    window.addEventListener('storage', invalidate);
    try { session.current = localStorage.getItem('pos_accessToken'); } catch { session.current = null; }
    posApi.getCheckoutContext().then(({ data }) => {
      if (!active) return;
      const context = checkoutResponseDataV1(data);
      const scope = checkoutScopeKeyV1(context);
      if (context.checkoutRecoveryVersion !== undefined && context.checkoutRecoveryVersion !== 2) throw new Error('不支援的交易版本');
      // A changed identity invalidates every pending asynchronous response.
      try {
        if (localStorage.getItem('pos_accessToken') !== session.current) return;
      } catch { storageBlocked.current = true; }
      boundKey = storageKey(scope);
      authenticated.current = scope;
      if (context.checkoutRecoveryVersion === 2) {
        if (typeof context.checkoutDraftWatermark !== 'string' || !context.checkoutDraftWatermark) throw new Error('無法確認草稿邊界');
        draftWatermark.current = context.checkoutDraftWatermark;
      }
      setDurable(context.checkoutRecoveryVersion === 2);
      setCanReview(context.checkoutRecoveryVersion === 2 && context.canReconcileCheckout === true);
      setCheckoutScope(scope);
      useCartStore.getState().bindCheckoutScope(scope);
      let restored: PendingCheckout | null;
      try { restored = useCheckoutRecoveryStore.getState().hydrate(scope); }
      catch (error) {
        storageBlocked.current = true;
        throw error;
      }
      if (restored && !restored.reserved) {
        // Recovery has no customer profile. Restore only its existing business
        // fields and the frozen customer identifier, under a fresh boundary.
        const revision = useCartStore.getState().draftRevision + 1;
        const { items, paymentMethod, orderDiscountAmount, orderDiscountNote, currentSalesStaffId } = restored.draft;
        useCartStore.setState({ items, paymentMethod, orderDiscountAmount, orderDiscountNote, currentSalesStaffId,
          customerId: restored.payload.customerId ?? null, selectedCustomer: null, draftRevision: revision });
        submittedDraft.current = { commandId: restored.payload.commandId, revision };
      }
      sessionValid.current = true;
      setContextReady(true);
    }).catch(() => {
      if (active) setRecoveryError('無法確認結帳身分或讀取意圖紀錄，請重新登入後查回原意圖');
    });
    return () => {
      active = false; mounted.current = false; sessionValid.current = false;
      window.removeEventListener('storage', invalidate);
    };
  }, []);

  function confirmed(intent: PendingCheckout, scope: string | null, result: PosReceipt, verifiedKey?: CheckoutIntent) {
    const recovery = useCheckoutRecoveryStore.getState();
    const reconciled = verifiedKey?.status === 'RECONCILED' && verifiedKey.decision === 'ORIGINAL_VERIFIED';
    if (!mounted.current || !sessionValid.current || !scope || recovery.scope !== scope || (recovery.pending?.status === 'conflict' && !reconciled) || recovery.pending?.payload.commandId !== intent.payload.commandId) return;
    if (!('reservationId' in intent.payload)) verifyCheckoutLines(result, intent.payload);
    // Clear only this confirmed intent, preserving any later cart that bypassed
    // the normal frozen-cart UI while the request was in flight.
    const cart = useCartStore.getState();
    const sameDraft = submittedDraft.current?.commandId === intent.payload.commandId
      && submittedDraft.current.revision === cart.draftRevision
      && cart.customerId === (intent.payload.customerId ?? null);
    const sameCart = sameDraft && !intent.reserved
      && JSON.stringify(cart.items) === JSON.stringify(intent.draft.items)
      && cart.orderDiscountAmount === intent.draft.orderDiscountAmount
      && cart.orderDiscountNote === intent.draft.orderDiscountNote
      && cart.paymentMethod === intent.draft.paymentMethod
      && cart.currentSalesStaffId === intent.draft.currentSalesStaffId;
    let released: boolean;
    try { released = recovery.confirm(intent.payload.commandId, reconciled); }
    catch (error) {
      if (!verifiedKey) throw error;
      // The server owns this receipt. The frozen cart remains blocked until local storage recovers.
      receiptKey.current = verifiedKey;
      showReceipt(result);
      setRecoveryError('原單已成交。分頁無法清除保留紀錄，請恢復瀏覽器儲存後查回。');
      onSuccess(scope);
      return;
    }
    if (!released) {
      setRecoveryError('原交易紀錄已變更，請保留紀錄並重新查回。');
      return;
    }
    if (sameCart) useCartStore.getState().clearCart();
    if (sameDraft && intent.reserved && !cart.items.length) useCartStore.getState().setCustomer(null);
    receiptKey.current = verifiedKey ?? null;
    showReceipt(result);
    setRecoveryError(null);
    onSuccess(scope);
    showToast({ type: 'success', message: '結帳完成' });
  }

  function activeScope(scope: string | null) {
    return !!scope && mounted.current && authenticated.current === scope && (useCheckoutRecoveryStore.getState().scope === scope || storageBlocked.current);
  }

  async function refreshRows(scope: string, showOriginal = false) {
    const rows = await checkoutIntents.list();
    if (!activeScope(scope)) return;
    setServerRows(rows);
    if (showOriginal && !useCheckoutRecoveryStore.getState().pending && !receiptKey.current && !busy.current && !useCartStore.getState().items.length) {
      const original = rows.find(row => row.status === 'SUCCEEDED' && !row.submittedCommandId);
      if (original) {
        const result = parseCheckoutReceiptV1(original.result, original.payloadVersion);
        receiptKey.current = original;
        showReceipt(result);
        onSuccess(scope);
      }
    }
  }

  async function viewOriginal(row: CheckoutIntent, selectedId = row.commandId) {
    if (!activeScope(checkoutScope) || !checkoutScope || busy.current) return;
    const original = row.submittedCommandId && row.needsIdentification
      ? await checkoutIntents.identify(row.submittedCommandId,selectedId)
      : await checkoutIntents.get(row.commandId);
    if (!activeScope(checkoutScope) || original.commandId !== selectedId || original.payloadHash !== row.payloadHash) return;
    if (original.status === 'SUCCEEDED' || (original.status === 'RECONCILED' && original.decision === 'ORIGINAL_VERIFIED')) {
      const result = parseCheckoutReceiptV1(original.result, original.payloadVersion);
      receiptKey.current = original;
      showReceipt(result);
      onSuccess(checkoutScope);
    } else await refreshRows(checkoutScope);
  }

  async function closeReceipt() {
    const key = receiptKey.current;
    if (key) {
      try {
        const response = await checkoutIntents.ack(key);
        const watermark = checkoutResponseDataV1(response.data).checkoutDraftWatermark;
        if (watermark && !useCartStore.getState().items.length && !useCartStore.getState().heldCarts.length) draftWatermark.current = watermark;
        if (!activeScope(checkoutScope) || receiptKey.current !== key) return;
        setServerRows(rows => rows.filter(row => row.commandId !== key.commandId));
      } catch (error) {
        if ((error as {response?:{status:number}})?.response?.status === 409 && activeScope(checkoutScope)) {
          receiptKey.current = null;
          showReceipt(null);
          setRecoveryError('原交易狀態已變更，請核對主管對帳紀錄。');
          if (checkoutScope) await refreshRows(checkoutScope).catch(() => {});
          return;
        }
        if (activeScope(checkoutScope)) showToast({type:'error', message:'原單已成交，簽收尚未送達。請恢復連線後再按下一筆交易。'});
        return;
      }
    }
    receiptKey.current = null;
    showReceipt(null);
  }

  async function lookupDurable(intent: CartIntent, key: IntentKey, isCurrent: () => boolean) {
    let row: CheckoutIntent;
    const conflicted = useCheckoutRecoveryStore.getState().pending?.status === 'conflict';
    try {
      row = await checkoutIntents.get(key.commandId);
    } catch (error) {
      if ((error as {response?:{status:number}})?.response?.status !== 404 || !isCurrent()) throw error;
      // Import an older tab's frozen command without posting a sale.
      row = await checkoutIntents.review({...key,payload:intent.payload,observedTotal:intent.observedTotal}, conflicted ? 'CONFLICT' : 'UNKNOWN');
    }
    if (!isCurrent()) return;
    if (row.commandId !== key.commandId) {
      if (row.submittedCommandId !== key.commandId || row.payloadHash !== key.payloadHash || row.shiftId !== key.shiftId ||
          row.payloadVersion !== key.payloadVersion) throw new Error('查回交易編號不符');
      const recovery = useCheckoutRecoveryStore.getState();
      if (intent.matchingCommandId !== row.commandId) recovery.rememberMatch(key.commandId,row.commandId);
      if (row.needsIdentification === false) {
        const original = recovery.bindOriginal(key.commandId,row.commandId);
        if (submittedDraft.current?.commandId === key.commandId) submittedDraft.current = {...submittedDraft.current,commandId:row.commandId};
        await lookupDurable(original,row,() => activeScope(checkoutScope) && useCheckoutRecoveryStore.getState().pending?.payload.commandId === row.commandId);
        return;
      }
      if (row.needsIdentification !== true) throw new Error('查回交易身分不明');
      setServerRows(rows => [row,...rows.filter(item => item.submittedCommandId !== key.commandId)]);
      setRecoveryError('已查回本購物車相符的交易，請確認顧客及原意圖。');
      return;
    }
    const matches = row.shiftId === key.shiftId && row.payloadVersion === key.payloadVersion && row.payloadHash === key.payloadHash;
    if ((conflicted || !matches) && row.status !== 'CONFLICT' && row.status !== 'RECONCILED') {
      row = await checkoutIntents.review({...key,payload:intent.payload,observedTotal:intent.observedTotal}, 'CONFLICT');
    }
    if (!isCurrent() || row.commandId !== key.commandId) return;
    const verified = matches && row.payloadHash === key.payloadHash && row.shiftId === key.shiftId && row.payloadVersion === key.payloadVersion;
    if (verified && (row.status === 'SUCCEEDED' || (row.status === 'RECONCILED' && row.decision === 'ORIGINAL_VERIFIED'))) {
      confirmed(intent, checkoutScope, parseCheckoutReceiptV1(row.result, row.payloadVersion), row);
      return;
    }
    if (verified && !conflicted && row.status === 'RECONCILED' && row.decision === 'POST_REJECTED') {
      if (useCheckoutRecoveryStore.getState().confirm(key.commandId, true)) {
        setRecoveryError(null);
        submittedDraft.current = null;
        showToast({type:'error', message:'伺服器已拒絕過帳，購物車已保留。請核對班別、庫存及付款後再結帳。'});
      }
      return;
    }
    if (!['PREPARED','UNKNOWN','CONFLICT','RECONCILED'].includes(row.status)) throw new Error('伺服器尚未保留此對帳紀錄');
    const conflict = conflicted || !matches || row.status === 'CONFLICT';
    useCheckoutRecoveryStore.getState().mark(conflict ? 'conflict' : 'unknown');
    setServerRows(rows => [row,...rows.filter(item => item.commandId !== row.commandId)]);
    setReviewedId(key.commandId);
    setRecoveryError(row.status === 'RECONCILED' ? '主管已完成對帳，可結束此筆交易。' : '伺服器已保留原意圖，請由主管核對付款。此筆交易不能再次扣款。');
  }

  async function durableCheckout(intent: CartIntent, submit: boolean, isCurrent: () => boolean) {
    const key: IntentKey = {commandId:intent.payload.commandId, shiftId:intent.payload.shiftId,
      payloadVersion:intent.payload.payloadVersion ?? 1, payloadHash:await checkoutPayloadHash(intent.payload)};
    if (!isCurrent()) return;
    if (submit) {
      if (!intent.draftWatermark) throw new Error('無法確認草稿起點');
      const row = await checkoutIntents.reserve({...key,payload:intent.payload,draftWatermark:intent.draftWatermark,
        observedTotal:intent.observedTotal,distinctFrom:intent.distinctFrom});
      if (!isCurrent()) return;
      if (row.commandId !== key.commandId) {
        if (row.needsIdentification !== true || row.submittedCommandId !== key.commandId || row.canSubmit !== false || row.payloadHash !== key.payloadHash || row.shiftId !== key.shiftId || row.payloadVersion !== key.payloadVersion) {
          throw new Error('交易身分不一致');
        }
        // Equal contents do not establish identity. Keep both IDs for a cashier decision.
        useCheckoutRecoveryStore.getState().rememberMatch(key.commandId, row.commandId);
        setServerRows(rows => [row,...rows.filter(item => item.commandId !== row.commandId)]);
        setRecoveryError('另一筆交易的購物內容相同。請核對顧客及原意圖編號，再選擇如何繼續。');
        return;
      }
      if (row.canSubmit === true && row.status === 'PREPARED' && row.commandId === key.commandId &&
          row.payloadHash === key.payloadHash && row.shiftId === key.shiftId && row.payloadVersion === key.payloadVersion) {
        useCheckoutRecoveryStore.getState().assertSharedIntent();
        if (typeof row.reservationToken !== 'string' || !/^[a-f0-9]{64}$/.test(row.reservationToken)) throw new Error('無法確認付款送出權限');
        await posApi.checkout(intent.payload, row.reservationToken);
        // The authoritative receipt and its hash come from the same command read as refresh recovery.
      }
    }
    await lookupDurable(intent, key, isCurrent);
  }

  async function recover(intent: PendingCheckout, mode: 'submit' | 'retry' | 'query') {
    if (intent.reserved && mode === 'retry') return;
    const scope = checkoutScope;
    const ownsIntent = () => {
      const current = useCheckoutRecoveryStore.getState();
      return mounted.current && sessionValid.current && !!scope && current.scope === scope
        && current.pending?.payload === intent.payload && (!intent.reserved || pickupSessionCurrent());
    };
    function verifyReceipt(raw: unknown) {
      if (!intent.reserved) return confirmed(intent, scope, parseCheckoutReceiptV1(raw, intent.payload.payloadVersion));
      if (!ownsIntent()) return;
      let result: PosReceipt;
      try { result = parseReservedReceipt(raw, intent); }
      catch {
        useCheckoutRecoveryStore.getState().mark('conflict');
        setRecoveryError('交付回執與原意圖不符。請保留紀錄，請管理員核對訂單、付款及出庫。');
        return;
      }
      confirmed(intent, scope, result);
    }
    if (!ownsIntent()) return;
    try {
      if (durable && !intent.reserved) {
        await durableCheckout(intent, mode === 'submit', ownsIntent);
        return;
      }
      if (mode === 'query') {
        const response = await (intent.reserved ? posApi.getReservedCheckoutCommand(intent.payload.commandId)
          : intent.payload.payloadVersion === 2
          ? posApi.getPackageCheckoutCommand(intent.payload.commandId) : posApi.getCheckoutCommand(intent.payload.commandId));
        if (intent.reserved && response.status !== 200) throw Error('Unexpected lookup status');
        const command = checkoutResponseDataV1(response.data, intent.payload.payloadVersion);
        if (!ownsIntent()) return;
        if (useCheckoutRecoveryStore.getState().pending?.status === 'conflict') {
          setRecoveryError(CONFLICT_RECOVERY_MESSAGE);
        } else if (typeof command.commandId !== 'string' || (intent.reserved
          ? command.commandId !== intent.payload.commandId
          : command.commandId.toLowerCase() !== intent.payload.commandId.toLowerCase())) {
          useCheckoutRecoveryStore.getState().mark('conflict');
          setRecoveryError('查回的交易編號與原意圖不同，請保留紀錄並聯絡管理員');
        } else if (command.status === 'SUCCEEDED') {
          const hash = await checkoutPayloadHash(intent.payload);
          if (!ownsIntent() || useCheckoutRecoveryStore.getState().pending?.status === 'conflict') return;
          if (command.payloadHash === hash && (!intent.reserved || reservedCommand.safeParse(command).success)) verifyReceipt(command.result);
          else {
            useCheckoutRecoveryStore.getState().mark('conflict');
            setRecoveryError('查回結果與保留意圖不同，請保留紀錄並聯絡管理員');
          }
        }
        else if (command.status === 'UNKNOWN') {
          useCheckoutRecoveryStore.getState().mark('unknown');
          if (intent.reserved) setRecoveryError('尚未查到交付結果。請保留原意圖，勿再次收款。');
        }
        else {
          useCheckoutRecoveryStore.getState().mark('conflict');
          setRecoveryError('無法辨識交易回應版本，請保留原意圖，勿重新結帳');
        }
      } else if (intent.reserved) {
        const response = await posApi.checkoutReserved(intent.payload);
        if (response.status !== 201) throw Error('Unexpected checkout status');
        verifyReceipt(checkoutResponseDataV1(response.data));
      } else {
        const { data } = await posApi.checkout(intent.payload);
        if (ownsIntent()) verifyReceipt(checkoutResponseDataV1(data, intent.payload.payloadVersion));
      }
    } catch (err: unknown) {
      if (!ownsIntent()) return;
      const response = 'reservationId' in intent.payload
        ? (err as { response?: CheckoutFailureResponse } | null)?.response
        : posCommandFailure(err, {
          path: intent.payload.payloadVersion === 2 ? '/pos/package-checkouts' : '/pos/checkout', body: intent.payload,
        });
      const rejected = (!durable || intent.reserved) && mode === 'submit' && useCheckoutRecoveryStore.getState().pending?.status === 'pending'
        ? rejectedCheckoutMessage(intent.payload, response, err) : undefined;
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
      if (durable && !intent.reserved) {
        useCheckoutRecoveryStore.getState().mark(err instanceof CheckoutResultConflict || response?.data?.error?.code === 'COMMAND_PAYLOAD_CONFLICT' ? 'conflict' : 'unknown');
        setRecoveryError(checkoutAccessDenied(err) ? ACCESS_DENIED_MESSAGE
          : '尚未取得原單。請恢復連線後查詢；此筆交易將保留供主管對帳。');
        if (mode === 'submit' && ownsIntent()) {
          try { await durableCheckout(intent, false, ownsIntent); }
          catch (lookupError) {
            // A forbidden lookup tells us nothing about whether the original payment posted.
            if (ownsIntent() && checkoutAccessDenied(lookupError)) setRecoveryError(ACCESS_DENIED_MESSAGE);
          }
        }
        return;
      }
      useCheckoutRecoveryStore.getState().mark(err instanceof CheckoutResultConflict || classifyCheckoutFailure(response?.status) === 'CONFLICT' ? 'conflict' : 'unknown');
      setRecoveryError(useCheckoutRecoveryStore.getState().pending?.status === 'conflict'
        ? CONFLICT_RECOVERY_MESSAGE
        : intent.reserved ? '尚未確認保留交付。請由原收銀員查回原訂單，勿再次收款。'
        : response?.data?.error?.message ?? '尚未確認結帳結果，請查詢或重送同一意圖');
    }
  }

  const pickupSessionCurrent = useCallback(() => {
    try {
      return sessionValid.current && !!session.current && localStorage.getItem('pos_accessToken') === session.current;
    } catch { return false; }
  }, []);

  async function withCheckoutLock(scope: string, work: () => Promise<void>) {
    if (!navigator.locks?.request) {
      setRecoveryError('此瀏覽器無法安全協調多個收銀分頁，本次操作未執行。若有原意圖，請保留並核對，勿另開新單');
      return;
    }
    await navigator.locks.request(`pos-checkout-intent-v1:${scope}`, { ifAvailable: true }, async lock => {
      if (!lock) {
        if (mounted.current) setRecoveryError(OTHER_TAB_MESSAGE);
        return;
      }
      if (!mounted.current || !sessionValid.current || useCheckoutRecoveryStore.getState().scope !== scope) return;
      try { useCheckoutRecoveryStore.getState().assertSharedIntent(); }
      catch {
        const fresh = !useCheckoutRecoveryStore.getState().pending;
        setRecoveryError((fresh ? '無法保存結帳意圖，尚未送出。' : '') +
          '另一個分頁的結帳紀錄已變更，或無法讀取紀錄。請保留紀錄並重新載入，核對原意圖，勿另開新單');
        return;
      }
      setRecoveryError(clearOtherTabMessage);
      await work();
    });
  }

  async function handleReservedCheckout(quote: PickupQuote, method: PaymentMethod) {
    if (busy.current || !contextReady || !checkoutScope || !shiftId || !pickupSessionCurrent()) return false;
    const recovery = useCheckoutRecoveryStore.getState();
    const cart = useCartStore.getState();
    const actor = checkoutScope.split(':')[1];
    if (recovery.scope !== checkoutScope || recovery.pending || cart.draftScope !== checkoutScope
        || cart.items.length || cart.orderDiscountAmount || cart.orderDiscountNote
        || (cart.currentSalesStaffId && cart.currentSalesStaffId !== actor)
        || cart.customerId !== quote.line.customerId || cart.selectedCustomer?.id !== quote.line.customerId
        || cart.selectedCustomer.phone === 'WALK_IN') return false;
    busy.current = true;
    setCheckoutLoading(true);
    try {
      let submitted = false;
      await withCheckoutLock(checkoutScope, async () => {
        if (!pickupSessionCurrent() || useCartStore.getState() !== cart || useCheckoutRecoveryStore.getState().pending) return;
        const intent = recovery.prepareReserved(buildReservedIntent(quote, checkoutScope, shiftId, method));
        submittedDraft.current = { commandId: intent.payload.commandId, revision: cart.draftRevision };
        submitted = true;
        await recover(intent, 'submit');
      });
      return submitted;
    } catch {
      return false;
    } finally {
      busy.current = false;
      setCheckoutLoading(false);
    }
  }

  async function handleCheckout(splitPayments?: PaymentEntry[]) {
    if (busy.current || !contextReady) return;
    busy.current = true;
    setCheckoutLoading(true);
    try {
      if (!checkoutScope) return;
      await withCheckoutLock(checkoutScope, async () => {
        const recovery = useCheckoutRecoveryStore.getState();
        if (recovery.scope !== checkoutScope || recovery.pending?.reserved || recovery.pending?.status === 'conflict') return;
        const mode = recovery.pending ? 'retry' : 'submit';
        let intent = recovery.pending;
        if (!intent) {
          const cart = useCartStore.getState();
          if (!shiftId || !cart.items.length) {
            showToast({ type: 'error', message: '請確認開啟班別及購物車商品' });
            return;
          }
          const payload: CheckoutPayload = { commandId:crypto.randomUUID(), ...buildCheckoutPayload({
            items: cart.items, paymentMethod: cart.paymentMethod, splitPayments,
            orderDiscountAmount: cart.orderDiscountAmount, orderDiscountNote: cart.orderDiscountNote,
            customerId: cart.customerId ?? undefined, shiftId, salesStaffId: cart.currentSalesStaffId,
          }) };
          const choice = distinctChoice.current;
          const distinct = durable && choice && choice.revision === cart.draftRevision && choice.key.payloadHash === await checkoutPayloadHash(payload) ? choice : null;
          if (!activeScope(checkoutScope) || !sessionValid.current || useCartStore.getState() !== cart
              || localStorage.getItem('pos_accessToken') !== session.current) return;
          if (distinct) payload.commandId = distinct.key.commandId;
          const metadata = durable ? {draftWatermark:distinct?.watermark ?? draftWatermark.current,
            observedTotal:checkoutDisplayAmount(cart.total()), distinctFrom:distinct?.originalId} : undefined;
          intent = recovery.prepare(payload, {
            items: cart.items, paymentMethod: cart.paymentMethod,
            orderDiscountAmount: cart.orderDiscountAmount, orderDiscountNote: cart.orderDiscountNote,
            currentSalesStaffId: cart.currentSalesStaffId,
          }, metadata);
          distinctChoice.current = null;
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

  async function chooseMatch(sameSale: boolean, selectedId?:string) {
    if (!checkoutScope || pending?.reserved || !pending?.matchingCommandId || busy.current) return;
    const {commandId} = pending.payload, primaryId = pending.matchingCommandId, originalId = selectedId ?? primaryId;
    busy.current = true;
    setCheckoutLoading(true);
    try {
      await withCheckoutLock(checkoutScope, async () => {
        const recovery = useCheckoutRecoveryStore.getState();
        if (recovery.pending?.reserved || recovery.pending?.matchingCommandId !== primaryId || recovery.pending.payload.commandId !== commandId) return;
        if (!sameSale) {
          const key = {commandId,shiftId:pending.payload.shiftId,payloadVersion:pending.payload.payloadVersion ?? 1,
            payloadHash:await checkoutPayloadHash(pending.payload)};
          if (!activeScope(checkoutScope) || !recovery.confirm(commandId)) return;
          distinctChoice.current = {key,watermark:pending.draftWatermark ?? draftWatermark.current, originalId, revision:useCartStore.getState().draftRevision};
          submittedDraft.current = null;
          setRecoveryError(null);
          showToast({type:'info',message:'已保留本位顧客的購物車。請重新確認本次獨立付款。'});
          return;
        }
        const selected = await checkoutIntents.identify(commandId, originalId);
        if (selected.commandId !== originalId || selected.submittedCommandId !== commandId || selected.needsIdentification === true || !activeScope(checkoutScope)) return;
        if (primaryId !== originalId) recovery.rememberMatch(commandId,originalId);
        const original = recovery.bindOriginal(commandId, originalId);
        if (submittedDraft.current?.commandId === commandId) submittedDraft.current = {...submittedDraft.current, commandId:originalId};
        await recover(original,'query');
      });
    } catch { setRecoveryError('無法核對這筆交易，請保留購物車並重新查詢。'); }
    finally { busy.current = false; setCheckoutLoading(false); }
  }

  async function leaveForReview() {
    if (!checkoutScope || !pending || pending.reserved || reviewedId !== pending.payload.commandId || busy.current) return;
    await withCheckoutLock(checkoutScope, async () => {
      if (!useCheckoutRecoveryStore.getState().confirm(pending.payload.commandId, true)) return;
      const cart = useCartStore.getState();
      if (submittedDraft.current?.revision === cart.draftRevision) cart.clearCart();
      submittedDraft.current = null;
      setReviewedId(null);
      setRecoveryError(null);
    }).catch(() => setRecoveryError('分頁紀錄未能清除，請重新載入後再查詢原單。'));
  }

  const synchronize = useRef<() => void>(() => {});
  const syncGeneration = useRef(0);
  useEffect(() => {
    if (recoveryError !== OTHER_TAB_MESSAGE) return;
    return useCartStore.subscribe((cart, previous) => {
      if (cart.draftRevision === previous.draftRevision) return;
      // A new draft must not inherit the blocked attempt or its late list error.
      syncGeneration.current++;
      setRecoveryError(clearOtherTabMessage);
    });
  }, [recoveryError]);

  synchronize.current = () => {
    if (!durable || !checkoutScope) return;
    const generation = ++syncGeneration.current;
    const snapshot = useCheckoutRecoveryStore.getState();
    const listCanReport = !snapshot.pending && !receiptKey.current;
    if (snapshot.pending) void queryCheckout();
    void refreshRows(checkoutScope, true).catch(() => {
      // The command lookup owns its message. Compare snapshots because a complete
      // sale and acknowledgment can leave no pending command at either end.
      if (!listCanReport || receiptKey.current || generation !== syncGeneration.current
          || snapshot !== useCheckoutRecoveryStore.getState() || !activeScope(checkoutScope)) return;
      // A foreground refusal can precede creation of any pending command.
      setRecoveryError(current => current ?? '暫時無法查回伺服器交易，請恢復連線後重新整理。');
    });
  };
  useEffect(() => {
    if (!durable || (!contextReady && !storageBlocked.current)) return;
    const sync = () => synchronize.current();
    sync();
    window.addEventListener('online', sync);
    return () => window.removeEventListener('online', sync);
  }, [durable, contextReady, checkoutScope]);

  // A competing terminal may still be posting after the first lookup.
  // Read only its existing command and stop polling after the initial recovery window.
  useEffect(() => {
    if (!durable || !pending || pending.reserved || pending.status === 'conflict') return;
    const timers = [1500, 5000, 15000].map(delay => window.setTimeout(() => synchronize.current(), delay));
    return () => timers.forEach(timer => window.clearTimeout(timer));
  }, [durable, pending?.payload.commandId, pending?.status]);

  return { showOtherTabWarning: recoveryError === OTHER_TAB_MESSAGE,
    checkoutResult, closeReceipt, viewOriginal, chooseMatch, durable, canReview, serverRows,
    refreshServerRows: () => checkoutScope ? refreshRows(checkoutScope,true) : Promise.resolve(),
    leaveForReview: pending && !pending.reserved && reviewedId === pending.payload.commandId ? leaveForReview : undefined, checkoutLoading, handleCheckout, handleReservedCheckout, pickupSessionCurrent, queryCheckout, pending, recoveryError, contextReady, checkoutScope };
}
