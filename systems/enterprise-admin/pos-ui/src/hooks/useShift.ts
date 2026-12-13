import { useEffect, useRef, useState } from 'react';
import { posApi, ActiveShift } from '../api/pos';
import { PosToastMessage } from '../components/PosToast';

function getCurrentUserId(): string | null {
  try {
    const token = localStorage.getItem('pos_accessToken');
    if (!token) return null;
    const payload = JSON.parse(atob(token.split('.')[1]));
    return payload.userId ?? null;
  } catch {
    return null;
  }
}

export function useShift(
  showToast: (msg: PosToastMessage) => void,
  setSalesStaff: (id: string | null) => void,
) {
  const [activeShift, setActiveShift] = useState<ActiveShift | null>(null);
  const [openingCash, setOpeningCash] = useState(0);
  const [shiftOpening, setShiftOpening] = useState(false);
  const [showCloseShift, setShowCloseShift] = useState(false);
  const [closingCash, setClosingCash] = useState(0);
  const [shiftClosing, setShiftClosing] = useState(false);

  const [shiftLookup, setShiftLookup] = useState<'loading' | 'ready' | 'failed'>('loading');
  const lookupSequence = useRef(0);
  const reading = useRef(false);
  const opening = useRef(false);

  async function readActiveShift() {
    if (reading.current || opening.current || activeShift) return;
    const sequence = ++lookupSequence.current;
    reading.current = true;
    setShiftLookup('loading');
    try {
      const session = localStorage.getItem('pos_accessToken');
      const response = await posApi.getActiveShift();
      if (sequence !== lookupSequence.current) return;
      const shift = response.data.data;
      if (session !== localStorage.getItem('pos_accessToken') ||
          (shift !== null && (shift?.status !== 'OPEN' || !shift.staff?.id))) {
        throw new Error('Unconfirmed active shift');
      }
      setActiveShift(shift);
      if (shift) setSalesStaff(shift.staff.id);
      setShiftLookup('ready');
    } catch {
      if (sequence === lookupSequence.current) setShiftLookup('failed');
    } finally {
      if (sequence === lookupSequence.current) reading.current = false;
    }
  }

  useEffect(() => {
    void readActiveShift();
    return () => {
      lookupSequence.current++;
      reading.current = false;
    };
    // Initial read runs once per mounted session. A failed read needs an explicit retry.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, []);

  async function handleOpenShift() {
    if (shiftLookup !== 'ready' || activeShift || opening.current || reading.current) return;
    const userId = getCurrentUserId();
    if (!userId) {
      showToast({ type: 'error', message: '找不到登入人員，請重新登入後再開班' });
      return;
    }

    opening.current = true;
    setShiftOpening(true);
    const sequence = lookupSequence.current;
    try {
      const session = localStorage.getItem('pos_accessToken');
      const response = await posApi.openShift(userId, openingCash);
      if (sequence !== lookupSequence.current) return;
      if (session !== localStorage.getItem('pos_accessToken')) throw new Error('Session changed');
      const shift = response.data.data;
      setActiveShift(shift);
      setSalesStaff(shift.staff.id);
      showToast({ type: 'success', message: '班別已開啟' });
    } catch (err: unknown) {
      if (sequence !== lookupSequence.current) return;
      const response = (err as { response?: { status?: number; data?: { error?: { message?: string } } } })?.response;
      const rejected = response?.status !== undefined && response.status >= 400 && response.status < 500;
      if (!rejected) setShiftLookup('failed');
      showToast({ type: 'error', message: rejected
        ? response?.data?.error?.message ?? '開班遭拒，請核對人員、權限及金額'
        : '開班結果尚未確認，請先重新查回目前班別' });
    } finally {
      opening.current = false;
      if (sequence === lookupSequence.current) setShiftOpening(false);
    }
  }

  async function handleCloseShift() {
    if (!activeShift) return;
    setShiftClosing(true);
    try {
      await posApi.closeShift(activeShift.id, closingCash);
      setActiveShift(null);
      setShowCloseShift(false);
      showToast({ type: 'success', message: '班別已關閉' });
    } catch (err: unknown) {
      const msg = (err as { response?: { data?: { error?: { message?: string } } } }).response?.data?.error?.message;
      showToast({ type: 'error', message: msg ?? '交班結果尚未確認，請先在班別管理核對原班別' });
    } finally {
      setShiftClosing(false);
    }
  }

  return {
    shiftLookup,
    readActiveShift,
    activeShift,
    setActiveShift,
    openingCash,
    setOpeningCash,
    shiftOpening,
    showCloseShift,
    setShowCloseShift,
    closingCash,
    setClosingCash,
    shiftClosing,
    handleOpenShift,
    handleCloseShift,
  };
}
