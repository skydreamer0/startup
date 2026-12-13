import type { ScanResultV1 } from '@pharmasaas/types';
import { captureKeyboardScan } from './scanInput';
import { isImeKey } from '../lib/ime';

// Keep the existing decoder: gaps > 300ms reset the buffer; Enter emits
// trimmed codes with at least three characters. Sequence events only describe
// input ownership so consumers can defer effects while input is unfinished.

export const BARCODE_KEY_GAP_MS = 300;
export const BARCODE_MIN_CODE_LENGTH = 3;

let buffer = '';
let lastKeyTime = 0;

type BarcodeCallback = (code: string) => void;
const subscribers = new Map<BarcodeCallback, boolean>();
const scanResultSubscribers = new Set<(result: ScanResultV1) => void>();

export interface BarcodeSequenceEvent {
  kind: 'started' | 'completed' | 'cancelled';
  id: number;
  target: EventTarget | null;
}
const sequenceSubscribers = new Set<(event: BarcodeSequenceEvent) => void>();
let nextSequenceId = 0;
let sequence: { id: number; target: EventTarget | null; key: string } | null = null;
let sequenceTimer: ReturnType<typeof setTimeout> | undefined;

function endSequence(kind: 'completed' | 'cancelled') {
  clearTimeout(sequenceTimer);
  sequenceTimer = undefined;
  const ended = sequence;
  sequence = null;
  if (ended) sequenceSubscribers.forEach((cb) => cb({ kind, id: ended.id, target: ended.target }));
}

function expireSequence() {
  const remaining = BARCODE_KEY_GAP_MS + 1 - (Date.now() - lastKeyTime);
  if (remaining > 0) sequenceTimer = setTimeout(expireSequence, remaining);
  else endSequence('cancelled');
}

export function getBarcodeInputSequence(event: Event): number | null {
  if (!(event instanceof InputEvent) || !sequence || event.target !== sequence.target
    || event.inputType !== 'insertText' || event.isComposing || event.data !== sequence.key) return null;
  return sequence.id;
}

export function onBarcodeSequence(cb: (event: BarcodeSequenceEvent) => void): () => void {
  sequenceSubscribers.add(cb);
  return () => sequenceSubscribers.delete(cb);
}

function handleKeydown(e: KeyboardEvent) {
  // Native control activation belongs to that control, never the scanner.
  // In particular Space must not start a sequence and remove a choice before click.
  const target = e.target;
  if (e.defaultPrevented || isImeKey(e) || (target instanceof Element && target.closest(
    'button, [role="button"], a[href], [role="link"], select, textarea, [contenteditable]:not([contenteditable="false"])',
  ))) {
    endSequence('cancelled');
    buffer = '';
    return;
  }
  const now = Date.now();
  if (now - lastKeyTime > BARCODE_KEY_GAP_MS) {
    endSequence('cancelled');
    buffer = '';
  }
  lastKeyTime = now;

  if (e.key === 'Enter') {
    const literal = buffer;
    const code = buffer.trim();
    buffer = '';
    // Mark a completed scan as consumed before page-wide Enter shortcuts run.
    if (code.length >= BARCODE_MIN_CODE_LENGTH) e.preventDefault();
    endSequence(code.length >= BARCODE_MIN_CODE_LENGTH ? 'completed' : 'cancelled');
    if (code.length >= BARCODE_MIN_CODE_LENGTH) {
      // Isolate observers without logging raw scan data or callback error details.
      subscribers.forEach((original, cb) => {
        try { cb(original ? literal : code); }
        catch { console.error('barcodeService: legacy subscriber failed'); }
      });
      // Opt-in evidence stream; never connected to the legacy cart hook.
      scanResultSubscribers.forEach((cb) => {
        try { cb(captureKeyboardScan(literal)); }
        catch { console.error('barcodeService: evidence subscriber failed'); }
      });
    }
    return;
  }

  if (e.key.length === 1) {
    if (sequence && sequence.target !== e.target) endSequence('cancelled');
    if (!buffer) {
      const started = { id: ++nextSequenceId, target: e.target, key: e.key };
      sequence = started;
      sequenceSubscribers.forEach((cb) => cb({ kind: 'started', id: started.id, target: started.target }));
    } else if (sequence) sequence.key = e.key;
    buffer += e.key;
    if (sequence) {
      clearTimeout(sequenceTimer);
      sequenceTimer = setTimeout(expireSequence, BARCODE_KEY_GAP_MS + 1);
    }
  } else if (e.key === 'Backspace' || e.key === 'Delete') {
    endSequence('cancelled');
  }
}

// An explicit workspace/modal boundary cancels unfinished input only.
// Keep listener subscriptions and the Enter/300ms/min3 decoding gate unchanged.
export function cancelBarcodeInput() {
  buffer = '';
  lastKeyTime = 0;
  endSequence('cancelled');
}

export function startBarcodeListener() {
  document.addEventListener('keydown', handleKeydown);
}

export function stopBarcodeListener() {
  document.removeEventListener('keydown', handleKeydown);
  endSequence('cancelled');
}

// Existing observers keep trimmed codes. The POS dispatcher also needs
// original whitespace to distinguish an exact printed label from damaged input.
export function onBarcode(cb: BarcodeCallback, options?: { original: boolean }): () => void {
  subscribers.set(cb, options?.original === true);
  return () => subscribers.delete(cb);
}

/** Opt-in capture evidence using the unchanged Enter/300ms/min3 gate.
 * Manual text is returned by captureManualScan and never emitted here.
 */
export function onScanResult(cb: (result: ScanResultV1) => void): () => void {
  scanResultSubscribers.add(cb);
  return () => scanResultSubscribers.delete(cb);
}
