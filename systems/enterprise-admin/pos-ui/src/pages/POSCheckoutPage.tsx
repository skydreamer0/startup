import brandMarkLight from '../assets/brand/flow-capsule-v1/mark-light.svg?no-inline';
import { useCallback, useEffect, useRef, useState } from 'react';
import { useQuery, useQueryClient } from '@tanstack/react-query';
import { isAxiosError } from 'axios';
import { isImeKey } from '../lib/ime';
import { posApi, PosStaff, PosOrderSummary } from '../api/pos';
import { useCartStore } from '../store/cartStore';
import { useCheckoutRecoveryStore } from '../store/checkoutRecoveryStore';
import CheckoutIdentityBoundary from '../components/CheckoutIdentityBoundary';
import CategoryNav from '../components/CategoryNav';
import ManualScanDialog from '../components/ManualScanDialog';
import ImageScanDialog from '../components/ImageScanDialog';
import PackageLookupDialog from '../components/PackageLookupDialog';
import ProductGrid from '../components/ProductGrid';
import CartPanel from '../components/CartPanel';
import StaffSwitchModal from '../components/StaffSwitchModal';
import PaymentModal from '../components/PaymentModal';
import ReservedPickupDialog from '../components/ReservedPickupDialog';
import { ownsShift } from '../services/reservedCheckout';
import SplitPaymentModal from '../components/SplitPaymentModal';
import type { PaymentEntry, ScanResultV1 } from '@pharmasaas/types';
import ReceiptModal from '../components/ReceiptModal';
import PosToast, { PosToastMessage } from '../components/PosToast';
import AdminPinModal from '../components/AdminPinModal';
import HoldOrderBar, { holdCurrentDraft } from '../components/HoldOrderBar';
import OrderLookupModal from '../components/OrderLookupModal';
import { forgetInactiveOrderLists } from '../components/refundDisplay';
import RefundModal from '../components/RefundModal';
import ShiftReportModal from '../components/ShiftReportModal';
import { prepareReceipt } from '../services/receiptService';
import OfflineStatus from '../components/OfflineStatus';
import LegacyCheckoutNotice from '../components/LegacyCheckoutNotice';
import PrinterStatus from '../components/PrinterStatus';
import { useShift } from '../hooks/useShift';
import { useCheckout } from '../hooks/useCheckout';
import { useBarcodeScanner, type BarcodeCandidateSelection, type BarcodeLookupStatus } from '../hooks/useBarcodeScanner';
import { BarcodeCandidates } from '../components/BarcodeCandidates';
import { BarcodeLookupFeedback } from '../components/BarcodeLookupFeedback';
import { useCustomerDisplay, openCustomerDisplay } from '../hooks/useCustomerDisplay';
import ShiftOpenScreen from './ShiftOpenScreen';
import CloseShiftDialog from '../components/CloseShiftDialog';
import CheckoutCases from '../components/CheckoutCases';
import CheckoutRecovery from '../components/CheckoutRecovery';
import CustomerLookupPanel from '../components/CustomerLookupPanel';
import RecommendationChips from '../components/RecommendationChips';
import { useRecommendationStock } from '../hooks/useRecommendationStock';
import ReorderForecastBadge from '../components/ReorderForecastBadge';
import {
  buildCheckoutIntent,
  checkoutNeedsManagerApproval,
  MANAGER_APPROVAL_REASON,
  resolveCheckoutAuthorization,
  type CheckoutAction,
} from '../services/checkoutIntent';

// A permission denial replaces the last successful snapshot. A later offline
// refetch can then retain only that denial until we get a new authorized reply.
async function readAdvisory<T>(request: Promise<T>): Promise<T | null> {
  try {
    return await request;
  } catch (error) {
    const status = (error as { response?: { status?: number } } | null)?.response?.status;
    if (status === 401 || status === 403) return null;
    throw error;
  }
}

export default function POSCheckoutPage() {
  return <CheckoutIdentityBoundary><CheckoutWorkspace /></CheckoutIdentityBoundary>;
}

function CheckoutWorkspace() {
  const [selectedCategory, setSelectedCategory] = useState<string | null>(null);
  const [searchQuery, setSearchQuery] = useState('');
  const [barcodeCandidates, setBarcodeCandidates] = useState<BarcodeCandidateSelection | null>(null);
  const [barcodeLookupStatus, setBarcodeLookupStatus] = useState<BarcodeLookupStatus>(null);
  const [showManualScan, setShowManualScan] = useState(false);
  const [showImageScan, setShowImageScan] = useState(false);
  const [cameraScope, setCameraScope] = useState<string | null>(null);
  const cameraScanButton = useRef<HTMLButtonElement>(null);
  const cameraRecoveryScope = useCheckoutRecoveryStore(state => state.scope);
  const [packageLookup, setPackageLookup] = useState<{ scan?: ScanResultV1; returnFocus?: HTMLElement | null } | null>(null);
  const manualScanButton = useRef<HTMLButtonElement>(null);
  const imageScanButton = useRef<HTMLButtonElement>(null);
  const [showStaffModal, setShowStaffModal] = useState(false);
  const [showPaymentModal, setShowPaymentModal] = useState(false);
  const [showHeldOrders, setShowHeldOrders] = useState(false);
  const [showPickup, setShowPickup] = useState(false);
  const pickupButton = useRef<HTMLButtonElement>(null);
  const [showSplitModal, setShowSplitModal] = useState(false);
  const [showOrderLookup, setShowOrderLookup] = useState(false);
  const [showShiftReport, setShowShiftReport] = useState(false);
  const orderLookupButton = useRef<HTMLButtonElement>(null);
  const [refundTarget, setRefundTarget] = useState<{ order: PosOrderSummary; scope: string; recoveryIntentSnapshot?: string } | null>(null);
  const [refundLoading, setRefundLoading] = useState(false);
  const [toast, setToast] = useState<PosToastMessage | null>(null);
  const [adminPinPending, setAdminPinPending] = useState<null | { action: 'checkout' | 'split'; splitPayments?: PaymentEntry[] }>(null);
  const [managerPin, setManagerPin] = useState<string | null>(null);

  const queryClient = useQueryClient();
  const {
    items, heldCarts,
    orderDiscountAmount, orderDiscountNote,
    addItem,
    setSalesStaff,
    currentSalesStaffId, selectedCustomer, setCustomer, draftScope, draftRevision,
  } = useCartStore();
  const searchRef = useRef<HTMLInputElement>(null);
  const openShiftPanel = useRef<HTMLFieldSetElement>(null);
  const receiptReturnFocus = () => searchRef.current ?? openShiftPanel.current?.querySelector<HTMLInputElement>('input:not(:disabled)') ?? null;

  const showToast = useCallback((nextToast: PosToastMessage) => {
    setToast(nextToast);
  }, []);

  const shift = useShift(showToast, setSalesStaff);
  const hasHighDiscount = checkoutNeedsManagerApproval(items, orderDiscountAmount);

  const { checkoutResult, closeReceipt, viewOriginal, chooseMatch, durable, canReview, serverRows, refreshServerRows, leaveForReview, checkoutLoading, handleCheckout, handleReservedCheckout, pickupSessionCurrent, queryCheckout, pending, recoveryError, showOtherTabWarning, contextReady, checkoutScope } = useCheckout({
    shiftId: shift.activeShift?.id,
    onSuccess: (scope) => {
      setShowPaymentModal(false); setShowSplitModal(false); setShowPickup(false);
      refreshInventory(scope);
    },
    showToast,
  });

  useEffect(() => {
    if (pending) { setShowPaymentModal(false); setShowSplitModal(false); }
  }, [pending]);

  // A changed authentication/checkout scope cannot retain camera evidence or live tracks.
  const cameraBoundary = checkoutScope && cameraRecoveryScope === checkoutScope && draftScope === checkoutScope
    ? JSON.stringify([checkoutScope, draftRevision, currentSalesStaffId, shift.activeShift?.id]) : null;
  const showCameraScan = cameraScope !== null && cameraScope === cameraBoundary && contextReady && !pending;
  const heldReady = !!shift.activeShift && contextReady && !pending && heldCarts.length > 0;
  useEffect(() => { if (!heldReady) setShowHeldOrders(false); }, [heldReady]);
  const pickupReady = !!selectedCustomer && selectedCustomer.phone !== 'WALK_IN'
    && !!shift.activeShift && !!checkoutScope && !!cameraBoundary
    && !items.length && !orderDiscountAmount && !orderDiscountNote && contextReady && !pending
    && (!currentSalesStaffId || currentSalesStaffId === shift.activeShift.staff.id)
    && ownsShift(shift.activeShift, checkoutScope, shift.activeShift.id);
  useEffect(() => { if (!pickupReady) setShowPickup(false); }, [pickupReady]);
  useEffect(() => {
    if (!contextReady || pending || cameraScope !== cameraBoundary) setCameraScope(null);
  }, [cameraScope, cameraBoundary, contextReady, pending]);

  useEffect(() => {
    // Observe every transition, including an ABA change batched into one render.
    const recovery = useCheckoutRecoveryStore.subscribe((next, previous) => {
      if (next.scope !== previous.scope || next.pending !== previous.pending) setCameraScope(null);
      if (next.scope !== previous.scope || next.pending !== previous.pending) {
        setShowPickup(false);
        setShowHeldOrders(false);
      }
      if (next.scope !== previous.scope) { setRefundTarget(null); setShowOrderLookup(false); }
    });
    const cart = useCartStore.subscribe((next, previous) => {
      if (next !== previous) setShowPickup(false);
      if (next.draftScope !== previous.draftScope || next.draftRevision !== previous.draftRevision
        || next.currentSalesStaffId !== previous.currentSalesStaffId) setCameraScope(null);
    });
    return () => { recovery(); cart(); };
  }, []);

  useCustomerDisplay();

  const staff = useQuery({
    queryKey: ['pos-staff', checkoutScope], enabled: !!checkoutScope, retry: false, gcTime: 0,
    queryFn: async ({ signal }) => (await posApi.getStaff(signal)).data.data,
  });
  const staffList: PosStaff[] = staff.isSuccess && checkoutScope ? staff.data : [];
  const currentStaff = staffList.find((staff) => staff.id === currentSalesStaffId);
  // A salesperson chosen with F6 is not necessarily the shift owner. A failed
  // refresh must not substitute the owner's name while retaining a different ID.
  const shiftStaff = shift.activeShift?.staff;
  const delegated = !!currentSalesStaffId && currentSalesStaffId !== shiftStaff?.id;
  const staffUnconfirmed = delegated && (!currentStaff?.fullName.trim() || staff.fetchStatus !== 'idle');
  const currentStaffName = staffUnconfirmed ? '銷售人員待確認'
    : currentStaff?.fullName ?? shiftStaff?.fullName ?? '未指定人員';
  const staffWarning = !staffUnconfirmed ? undefined : staff.isFetching
    ? '正在核對銷售人員，請稍候。'
    : '無法確認銷售人員。請取消付款，重新查詢人員或按 F6 重選。';

  function canStartPayment() {
    if (useCartStore.getState().currentSalesStaffId !== currentSalesStaffId) return false;
    if (!delegated) return true;
    // React Query can change before the payment/PIN dialog renders the new state.
    const live = queryClient.getQueryState<PosStaff[]>(['pos-staff', checkoutScope]);
    return !staffUnconfirmed && live?.status === 'success' && live.fetchStatus === 'idle'
      && live.data === staff.data;
  }

  useEffect(() => {
    if (!toast) return;
    const timeout = window.setTimeout(() => setToast(null), 4000);
    return () => window.clearTimeout(timeout);
  }, [toast]);

  const { data: products = [], isLoading: loadingProducts, isError: productsError, isFetching: fetchingProducts } = useQuery({
    queryKey: ['pos-products', checkoutScope, searchQuery, selectedCategory],
    queryFn: () =>
      posApi.getProducts(searchQuery || undefined, selectedCategory ?? undefined)
        .then((r) => r.data.data),
    staleTime: 30_000,
    enabled: !!checkoutScope,
  });

  const { data: categories = [], isLoading: loadingCategories, isSuccess: categoriesLoaded, isError: categoriesError, isRefetchError: categoriesRefetchError, error: categoriesFailure, isFetching: fetchingCategories, refetch: refetchCategories } = useQuery({
    queryKey: ['pos-categories', checkoutScope],
    queryFn: () => posApi.getCategories().then((r) => r.data.data),
    staleTime: 60_000,
    enabled: !!checkoutScope,
  });

  const { data: suggestions, isError: recommendationsError, isFetching: fetchingRecommendations } = useQuery({
    queryKey: ['pos-recommendations', checkoutScope, selectedCustomer?.id],
    queryFn: () => readAdvisory(selectedCustomer
      ? posApi.getRecommendations(selectedCustomer.id).then((r) => r.data.data)
      : posApi.getHotRecommendations().then((r) => r.data.data)),
    staleTime: 60_000,
    gcTime: 0,
    enabled: !!checkoutScope,
  });

  const { data: forecast, isError: forecastError, isFetching: fetchingForecast } = useQuery({
    queryKey: ['pos-reorder-forecast', checkoutScope],
    queryFn: () => readAdvisory(posApi.getReorderForecast(8).then((r) => r.data.data).catch(error => {
      // A plan without forecasts must forget the old rows but can keep selling.
      // Other denials still replace stale advice and show the access warning.
      if (isAxiosError(error) && error.response?.status === 403
          && error.response.data?.error?.code === 'PLAN_UPGRADE_REQUIRED') return [];
      throw error;
    })),
    staleTime: 60_000,
    gcTime: 0,
    retry: false,
    enabled: !!checkoutScope,
  });
  const advisoryDenied = suggestions === null || forecast === null;
  const recommendations = suggestions ?? [];
  const reorderForecast = forecast ?? [];

  function refreshInventory(scope: string, refetchType: 'active' | 'none' = 'active') {
    // The authenticated tenant/cashier scope covers every search/category variant.
    // Refetch failures stay in query state; they cannot undo a confirmed payment.
    for (const key of ['pos-products', 'pos-recommendations', 'pos-reorder-forecast', 'pos-today-orders']) {
      void queryClient.invalidateQueries({ queryKey: [key, scope], refetchType });
    }
  }

  const cartDialogOpen = showHeldOrders || showStaffModal || showPaymentModal || showPickup
    || showSplitModal || showOrderLookup || showShiftReport || !!checkoutResult
    || !!shift.showCloseShift || !!adminPinPending || !!refundTarget || showManualScan || showImageScan || showCameraScan || !!packageLookup;
  const scannerBlocked = !contextReady || !!pending || !shift.activeShift || cartDialogOpen;
  const recommendationStock = useRecommendationStock(checkoutScope, shift.activeShift?.id, scannerBlocked, showToast);
  const handleScannerSearchInput = useBarcodeScanner(products, searchRef, setSearchQuery, addItem, showToast, setBarcodeCandidates, {
    blocked: scannerBlocked,
    onStatus: setBarcodeLookupStatus,
  });

  function handleAddRecommendation(productId: string) {
    const recommendation = recommendations.find((item) => item.productId === productId);
    if (recommendation) void recommendationStock.add(recommendation);
  }

  function requirePin(action: CheckoutAction, splitPayments?: PaymentEntry[]) {
    if (!canStartPayment()) return;
    const cart = useCartStore.getState();
    const authorization = resolveCheckoutAuthorization({
      action,
      managerPin,
      intent: buildCheckoutIntent({
        items: cart.items,
        paymentMethod: cart.paymentMethod,
        splitPayments,
        orderDiscountAmount: cart.orderDiscountAmount,
        orderDiscountNote: cart.orderDiscountNote,
        customerId: cart.customerId ?? undefined,
        shiftId: shift.activeShift?.id,
        salesStaffId: cart.currentSalesStaffId,
      }),
    });

    if (authorization.status === 'approved') {
      handleCheckout(authorization.splitPayments);
      return;
    }

    setAdminPinPending({ action: authorization.action, splitPayments: authorization.splitPayments });
  }

  function onPinConfirmed(pin: string) {
    setAdminPinPending(null);
    if (!canStartPayment()) return;
    setManagerPin(pin);
    if (adminPinPending?.action === 'split') handleCheckout(adminPinPending.splitPayments);
    else handleCheckout();
  }

  async function handleRefundConfirm(orderId: string, reason: string) {
    const scope = checkoutScope;
    if (!scope) return;
    setRefundLoading(true);
    try {
      forgetInactiveOrderLists(queryClient, scope);
      await posApi.refundOrder(orderId, reason);
      const sameScope = useCheckoutRecoveryStore.getState().scope === scope;
      // A late refund must not fetch the previous tenant using a new login.
      refreshInventory(scope, sameScope ? 'active' : 'none');
      if (!sameScope) return;
      setRefundTarget(null);
      setShowOrderLookup(false);
      showToast({ type: 'success', message: '退款已登記，庫存不變' });
    } catch (err: unknown) {
      if (useCheckoutRecoveryStore.getState().scope !== scope) return;
      const code = (err as { response?: { data?: { error?: { code?: unknown } } } } | null)?.response?.data?.error?.code;
      // v1 has no idempotency key. Require a fresh read before allowing a new attempt.
      setRefundTarget(null);
      setShowOrderLookup(false);
      showToast({ type: 'error', message: code === 'VERSIONED_REFUND_REQUIRED'
        ? '此單需使用逐筆退款登記，請重新查詢原單。'
        : '未能核對退款結果，請先重查原單，勿重複登記。' });
    } finally {
      setRefundLoading(false);
    }
  }

  const handleKeydown = useCallback((event: KeyboardEvent) => {
    if (isImeKey(event)) return;
    // The report owns the keyboard even if a refresh removes the focused print control.
    if (showShiftReport && shift.activeShift) {
      if (event.key === 'Escape' && !event.defaultPrevented) setShowShiftReport(false);
      if (/^F[2-8]$/.test(event.key) || event.key === 'Enter' || event.key === ' ') event.preventDefault();
      return;
    }
    if (checkoutResult) {
      // Even a key targeted at the window must not operate the background POS.
      if (/^F[2-8]$/.test(event.key) || ((event.key === 'Enter' || event.key === ' ')
        && !(event.target instanceof HTMLElement && event.target.closest('[data-pos-modal="receipt"] button')))) event.preventDefault();
      return;
    }
    if (showPickup || showHeldOrders) {
      if (/^F[2-8]$/.test(event.key) || event.key === 'Enter') event.preventDefault();
      return;
    }
    if (pending || showOrderLookup || refundTarget || showManualScan || showImageScan || showCameraScan || packageLookup) return;
    if (event.defaultPrevented) return;
    // Backstop modal ownership even if a removed control/backdrop lost focus.
    if ((showPaymentModal || showSplitModal || adminPinPending) && event.key !== 'Escape') {
      const nativeModalControl = event.target instanceof HTMLElement
        && event.target.closest('[role="dialog"]')
        && event.target.closest('input, textarea, select, button, a[href], [contenteditable="true"], [role="button"], [role="link"]')
        && !event.target.closest('[inert], [aria-hidden="true"]');
      // Return without cancelling native Enter activation inside the active modal.
      if (/^F[2-8]$/.test(event.key) || (event.key === 'Enter' && !nativeModalControl)) event.preventDefault();
      return;
    }
    // Escape closes an open overlay even when its search/input owns text keys.
    if (event.key === 'Escape') {
      if (adminPinPending || checkoutLoading) return;
      setShowStaffModal(false);
      setShowPaymentModal(false);
      setShowSplitModal(false);
      setShowOrderLookup(false);
      return;
    }
    // Native controls own Enter/Space (including candidate selection and cancel).
    // Do not turn their keyboard activation into a page-level checkout shortcut.
    if (event.target instanceof HTMLElement) {
      if (event.target.isContentEditable || event.target.closest('input, textarea, [contenteditable="true"]')) return;
      const activationKey = event.key === 'Enter' || event.key === ' ';
      if (activationKey && event.target.closest('select, button, a[href], [role="button"], [role="link"]')) return;
    }

    switch (event.key) {
      case 'F2':
        event.preventDefault();
        searchRef.current?.focus();
        break;
      case 'F3':
        event.preventDefault();
        document.getElementById('order-discount')?.focus();
        break;
      case 'F4':
        event.preventDefault();
        if (!scannerBlocked && !event.repeat) holdCurrentDraft(showToast);
        break;
      case 'F5':
        event.preventDefault();
        showToast({ type: 'warning', message: '請使用清空購物車按鈕確認清空' });
        break;
      case 'F6':
        event.preventDefault();
        setShowStaffModal(true);
        break;
      case 'F7':
        event.preventDefault();
        setShowOrderLookup(true);
        break;
      case 'F8':
        event.preventDefault();
        if (shift.activeShift) setShowShiftReport(true);
        break;
      case 'Enter':
        event.preventDefault();
        if (!showStaffModal && !showPaymentModal && !showSplitModal && !checkoutResult && useCartStore.getState().items.length > 0) {
          setShowPaymentModal(true);
        }
        break;
    }
  }, [showHeldOrders, scannerBlocked, showShiftReport, showPaymentModal, showPickup, showStaffModal, showSplitModal, showToast, checkoutResult, shift.activeShift, pending, adminPinPending, checkoutLoading, showOrderLookup, refundTarget, showManualScan, showImageScan, showCameraScan, packageLookup]);

  useEffect(() => {
    window.addEventListener('keydown', handleKeydown);
    return () => window.removeEventListener('keydown', handleKeydown);
  }, [handleKeydown]);

  async function handlePrint() {
    if (!checkoutResult || checkoutResult.reservation) return;
    const response = await posApi.getReceipt(checkoutResult.id);
    return prepareReceipt(response.data.data.buffer, checkoutResult);
  }

  const recoveryNotice = (
    <CheckoutRecovery pending={pending} error={recoveryError} loading={checkoutLoading}
      onQuery={queryCheckout} onRetry={durable || pending?.reserved ? undefined : () => handleCheckout()} onLeave={leaveForReview} chooseMatch={chooseMatch}
      matches={serverRows?.find(row => row.submittedCommandId === pending?.payload.commandId)?.possibleOriginals} />
  );
  // Keep a single live notice inside the active dialog, not behind its inert backdrop.
  const paymentNotice = shift.activeShift && !pending && showOtherTabWarning && (showPaymentModal || showSplitModal)
    ? recoveryNotice : null;
  const recoveryPanel = <>
    {durable && <CheckoutCases key={checkoutScope} rows={serverRows} canReview={canReview} refresh={refreshServerRows} viewOriginal={viewOriginal} />}
    {!paymentNotice && recoveryNotice}
  </>;

  if (!shift.activeShift) return (
    <>
      {recoveryPanel}
      {checkoutResult && <ReceiptModal key={checkoutResult.id} order={checkoutResult} returnFocus={receiptReturnFocus} onPrint={handlePrint} onClose={closeReceipt} />}
      <fieldset ref={openShiftPanel} disabled={!!pending || !contextReady} style={{ border: 0, padding: 0, margin: 0 }}>
    <ShiftOpenScreen
      lookup={shift.shiftLookup}
      onRetry={shift.readActiveShift}
      openingCash={shift.openingCash}
      onOpeningCashChange={shift.setOpeningCash}
      onOpenShift={shift.handleOpenShift}
      shiftOpening={shift.shiftOpening}
      toast={toast}
      onDismissToast={() => setToast(null)}
    />
      </fieldset>
    </>
  );

  return (
    <div className="pos-shell">
      <PosToast toast={toast} onDismiss={() => setToast(null)} />
      {recoveryPanel}
      <fieldset disabled={!!pending || !contextReady} style={{ border: 0, padding: 0, margin: 0, display: 'contents' }}>
      <div className="pos-topbar-container">
      <div className="pos-topbar" role="region" aria-label="收銀工具列" aria-describedby="pos-topbar-scroll-hint" tabIndex={0}>
        <div className="pos-brand">
          <img className="pos-brand-mark" src={brandMarkLight} alt="" width={32} height={32} />
          <div>
            <div className="pos-brand-title">PharmaSaaS POS</div>
            <div className="pos-brand-subtitle">健康生活藥局</div>
          </div>
        </div>
        <div className="pos-shift-pill">
          <span className="pos-shift-dot" />
          <span>班別進行中</span>
        </div>
        <div className="pos-search-spacer" />
        <input
          ref={searchRef}
          data-testid="product-search-input"
          value={searchQuery}
          onChange={(event) => {
            handleScannerSearchInput(event.nativeEvent);
            setSearchQuery(event.target.value);
          }}
          placeholder="🔍 搜尋商品名稱或 SKU... (F2)"
          className="pos-search-input"
        />
        <button ref={manualScanButton} type="button" aria-haspopup="dialog" className="pos-topbar-action pos-topbar-action--manual-scan" disabled={scannerBlocked && !showManualScan} onClick={event => { event.currentTarget.focus(); setShowManualScan(true); }}>手動貼碼</button>
        <button ref={imageScanButton} type="button" className="pos-topbar-action" disabled={scannerBlocked && !showImageScan} onClick={event => { event.currentTarget.focus(); setShowImageScan(true); }}>圖片掃碼</button>
        <button ref={cameraScanButton} type="button" className="pos-topbar-action" disabled={scannerBlocked && !showCameraScan} onClick={event => { event.currentTarget.focus(); setCameraScope(cameraBoundary); }}>相機掃碼</button>
        <button type="button" className="pos-topbar-action" disabled={scannerBlocked} onClick={event => { event.currentTarget.focus(); setPackageLookup({ returnFocus: event.currentTarget }); }}>包裝查找</button>
        <CustomerLookupPanel
          selectedCustomer={selectedCustomer}
          onSelect={setCustomer}
          onClear={() => setCustomer(null)}
          onFeedback={showToast}
        />
        {pickupReady && <button type="button" ref={pickupButton} aria-haspopup="dialog"
          disabled={scannerBlocked && !showPickup} className="pos-topbar-action pickup-entry"
          onClick={event => { event.currentTarget.focus(); setToast(null); setShowPickup(true); }}>保留交付</button>}
        <HoldOrderBar expanded={showHeldOrders && heldReady} setExpanded={setShowHeldOrders} onFeedback={showToast} />
        <OfflineStatus />
        <ReorderForecastBadge forecasts={reorderForecast} />
        <PrinterStatus />
        <button ref={orderLookupButton} type="button" onClick={event => { event.currentTarget.focus(); setShowOrderLookup(true); }} title="訂單查詢 (F7)" className="pos-topbar-action">
          📋 訂單 (F7)
        </button>
        <button type="button" onClick={() => setShowShiftReport(true)} title="班報表 (F8)" className="pos-topbar-action">
          📊 報表 (F8)
        </button>
        <button type="button" onClick={openCustomerDisplay} title="開啟顧客顯示器" className="pos-topbar-action">
          🖥 顧客
        </button>
        <button type="button" onClick={() => setShowStaffModal(true)} className="pos-topbar-action pos-topbar-action--wide">
          👤 {currentStaffName}
        </button>
        <button type="button" onClick={() => shift.setShowCloseShift(true)} className="pos-topbar-action pos-topbar-action--danger">
          交班
        </button>
      </div>
      <p id="pos-topbar-scroll-hint" className="pos-topbar-scroll-hint">↔ 左右滑動工具列；Tab 切換，聚焦後用方向鍵捲動。</p>
      </div>

      <LegacyCheckoutNotice />
      <div className="pos-body">
        <div className="pos-product-area">
          {(staff.isError || (staffUnconfirmed && !staff.isFetching)) && (
            <div role="alert" className="pos-category-status">
              {staff.isError ? '無法確認銷售人員名單，請先重新查詢。' : '找不到原選的銷售人員，請重新查詢或按 F6 重選。'}
              <button type="button" disabled={staff.isFetching} onClick={() => void staff.refetch()}>重新查詢人員</button>
            </div>
          )}
          {(productsError || recommendationsError || forecastError || advisoryDenied) && (
            <div role="alert" style={{ padding: 12, color: 'var(--danger)' }}>
              {advisoryDenied && <span>商品或庫存資料更新失敗。部分推薦或補貨資料無權查看，已隱藏。</span>}
              {(productsError || recommendationsError || forecastError) && (
                <span>商品或庫存資料更新失敗，顯示資訊可能已過期。請重新整理後確認。</span>
              )}
              <button type="button" onClick={() => checkoutScope && refreshInventory(checkoutScope)}>
                重新整理庫存
              </button>
            </div>
          )}
          {(fetchingProducts || fetchingRecommendations || fetchingForecast) && (
            <div role="status" style={{ padding: 12, color: 'var(--text-muted)' }}>商品與庫存更新中...</div>
          )}
          <CategoryNav categories={categories} selectedId={selectedCategory} onSelect={setSelectedCategory} />
          {loadingCategories && <div role="status" className="pos-category-status">分類載入中...</div>}
          {categoriesError && (
            <div role="alert" className="pos-category-status">
              {isAxiosError(categoriesFailure) && categoriesFailure.response?.status === 403
                ? '沒有讀取商品分類的權限，請聯絡管理員確認 POS 權限。'
                : '分類載入失敗。仍可使用全部商品與搜尋。'}
              {categoriesRefetchError && '分類資訊可能已過期。'}
              <button type="button" className="pos-category-btn" disabled={fetchingCategories} onClick={() => void refetchCategories()}>
                重新載入分類
              </button>
            </div>
          )}
          {categoriesLoaded && categories.length === 0 && (
            <div role="status" className="pos-category-status">尚無商品分類，可使用全部商品與搜尋。</div>
          )}
          <BarcodeLookupFeedback status={barcodeLookupStatus} />
          <BarcodeCandidates selection={barcodeCandidates} />
          <ProductGrid products={products} loading={loadingProducts} />
        </div>
        <div className="pos-cart">
          <div className="pos-recommendation-strip">
            <RecommendationChips recommendations={recommendations} onAdd={handleAddRecommendation} checking={recommendationStock.checking} />
            {recommendationStock.checking && <div className="recommendation-stock-check">
              <span role="status">正在核對推薦商品可出庫量…</span>
              <button type="button" onClick={recommendationStock.cancel}>取消核對</button>
            </div>}
          </div>
          <CartPanel
            currentStaffName={currentStaffName}
            onCheckout={() => setShowPaymentModal(true)}
            onSplitCheckout={() => setShowSplitModal(true)}
            onSwitchStaff={() => setShowStaffModal(true)}
            onFeedback={showToast}
          />
        </div>
      </div>

      <div className="pos-statusbar">
        <span>F2: 搜尋</span><span>F3: 折扣</span><span>F4: 掛單</span><span>F5: 清空確認</span><span>F6: 切換人員</span><span>F7: 訂單查詢</span><span>F8: 班報表</span><span>Enter: 結帳</span>
      </div>
      </fieldset>

      {showManualScan && <ManualScanDialog onClose={() => setShowManualScan(false)} onLookup={scan => { setShowManualScan(false); setPackageLookup({ scan, returnFocus: manualScanButton.current }); }} />}
      {showImageScan && <ImageScanDialog onClose={() => setShowImageScan(false)} onLookup={scan => { setShowImageScan(false); setPackageLookup({ scan, returnFocus: imageScanButton.current }); }} />}
      {showCameraScan && <ImageScanDialog source="camera" onClose={() => setCameraScope(null)} onLookup={scan => { setCameraScope(null); setPackageLookup({ scan, returnFocus: cameraScanButton.current }); }} />}
      {packageLookup && <PackageLookupDialog scan={packageLookup.scan} returnFocus={packageLookup.returnFocus} onClose={() => setPackageLookup(null)} />}
      {showStaffModal && (
        <StaffSwitchModal
          staffList={staffList}
          currentStaffId={currentSalesStaffId}
          onSelect={(id) => { setSalesStaff(id); setShowStaffModal(false); }}
          onClose={() => setShowStaffModal(false)}
        />
      )}
      {showPickup && pickupReady && selectedCustomer && checkoutScope && <ReservedPickupDialog
        scope={checkoutScope} customer={selectedCustomer} shift={shift.activeShift}
        sessionCurrent={pickupSessionCurrent} submit={handleReservedCheckout}
        returnFocus={pickupButton.current} onClose={() => setShowPickup(false)} />}
      {showPaymentModal && (
        <PaymentModal
          suspended={!!adminPinPending}
          onConfirm={() => requirePin('checkout')}
          onClose={() => setShowPaymentModal(false)}
          loading={checkoutLoading}
          salesStaffName={currentStaffName}
          staffWarning={staffWarning}
          checkoutNotice={paymentNotice}
          hasHighDiscount={hasHighDiscount}
          pinAuthorized={!!managerPin}
        />
      )}
      {showSplitModal && (
        <SplitPaymentModal
          suspended={!!adminPinPending}
          onConfirm={(payments) => requirePin('split', payments)}
          onClose={() => setShowSplitModal(false)}
          loading={checkoutLoading}
          salesStaffName={currentStaffName}
          staffWarning={staffWarning}
          checkoutNotice={paymentNotice}
        />
      )}
      {checkoutResult && (
        <ReceiptModal
          key={checkoutResult.id}
          returnFocus={receiptReturnFocus}
          order={checkoutResult}
          onPrint={handlePrint}
          onClose={closeReceipt}
        />
      )}
      {shift.showCloseShift && (
        <CloseShiftDialog
          closingCash={shift.closingCash}
          onClosingCashChange={shift.setClosingCash}
          onConfirm={shift.handleCloseShift}
          onCancel={() => shift.setShowCloseShift(false)}
          loading={shift.shiftClosing}
        />
      )}
      {adminPinPending && (
        <AdminPinModal
          reason={MANAGER_APPROVAL_REASON}
          onConfirm={onPinConfirmed}
          onClose={() => setAdminPinPending(null)}
        />
      )}
      {showOrderLookup && checkoutScope && (
        <OrderLookupModal
          returnFocus={orderLookupButton.current}
          checkoutScope={checkoutScope}
          shiftId={shift.activeShift?.id}
          onRefund={(order, recoveryIntentSnapshot) => {
            setRefundTarget({ order, scope: checkoutScope, recoveryIntentSnapshot });
            setShowOrderLookup(false);
          }}
          onClose={() => setShowOrderLookup(false)}
        />
      )}
      {refundTarget && refundTarget.scope === checkoutScope && refundTarget.scope === cameraRecoveryScope && (
        <RefundModal
          key={JSON.stringify([refundTarget.scope, refundTarget.order.id])}
          scope={checkoutScope}
          returnFocus={orderLookupButton.current}
          order={refundTarget.order}
          recoveryIntentSnapshot={refundTarget.recoveryIntentSnapshot}
          onConfirm={handleRefundConfirm}
          onClose={() => setRefundTarget(null)}
          loading={refundLoading}
        />
      )}
      {showShiftReport && shift.activeShift && (
        <ShiftReportModal
          shiftId={shift.activeShift.id}
          onClose={() => setShowShiftReport(false)}
        />
      )}
    </div>
  );
}
