import { receiptByteLimit, receiptPreviewV1 } from '../../../packages/contracts/src/v1/receipt-print';
import type { CheckoutResult } from '../api/pos';

export type ReceiptPreview = Readonly<{
  version: 1;
  orderId: string;
  sha256: string;
  text: string;
}>;
export type ReceiptOutcome = 'DIALOG_OPENED' | 'ACCEPTED_UNVERIFIED' | 'UNKNOWN';

// Only a host that has separately verified the device, operator and D07
// installation may supply this adapter. Never discover a target from the
// browser's list of unrelated USB devices or auto-open a cash drawer.
export interface ReceiptDevice {
  readonly kind: 'usb';
  readonly acceptedSha256: string;
  readonly orderId: string;
  transfer(bytes: Uint8Array): Promise<{ status: string; bytesWritten: number }>;
}

// The existing WebUSB path accepts an already bound interface. Selection,
// pairing and release of authority stay with the host, outside the sale.
// Never guess the interface, printer model or endpoint from discovery order.
export function pairedUsbReceipt(
  binding: Readonly<{ orderId: string; acceptedSha256: string; interfaceNumber: number; endpoint: number }>,
  port: {
    open(): Promise<void>;
    claimInterface(index: number): Promise<void>;
    transferOut(endpoint: number, bytes: Uint8Array): Promise<{ status: string; bytesWritten: number }>;
    close(): Promise<void>;
  },
): ReceiptDevice {
  const { orderId, acceptedSha256, interfaceNumber, endpoint } = binding;
  if (!orderId || !/^[a-f0-9]{64}(?![\s\S])/.test(acceptedSha256)
      || !Number.isInteger(interfaceNumber) || interfaceNumber < 0 || interfaceNumber > 255
      || !Number.isInteger(endpoint) || endpoint < 1 || endpoint > 15) throw new Error('請核對裝置配對');
  return {
    kind: 'usb', orderId, acceptedSha256,
    async transfer(bytes) {
      await port.open();
      try {
        await port.claimInterface(interfaceNumber);
        return await port.transferOut(endpoint, bytes);
      } finally {
        await port.close();
      }
    },
  };
}

const prepared = new WeakMap<ReceiptPreview, Uint8Array>();
const attempted = new WeakSet<ReceiptPreview>();

export async function prepareReceipt(base64: string,
  order: Pick<CheckoutResult, 'id' | 'orderNumber' | 'totalAmount' | 'payments'> & { paymentMethod?: string }): Promise<ReceiptPreview> {
  if (!order.id || !order.orderNumber || base64.length > 4 * Math.ceil(receiptByteLimit / 3)) {
    throw new Error('無法確認收據版本與原單');
  }
  const bytes = Uint8Array.from(atob(base64), ch => ch.charCodeAt(0));
  if (bytes.length > receiptByteLimit) throw new Error('收據超過可預覽範圍');
  const raw = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
  const text = receiptPreviewV1(raw, order);
  const digest = await crypto.subtle.digest('SHA-256', bytes);
  const sha256 = Array.from(new Uint8Array(digest), part => part.toString(16).padStart(2, '0')).join('');
  const doc = Object.freeze({ version: 1 as const, orderId: order.id, sha256, text });
  prepared.set(doc, bytes);
  return doc;
}

// An explicit second click opens the browser dialog. A closed dialog and a
// completed transfer both leave the physical outcome unverified. Never
// fall through to a second transport after an uncertain first attempt.
export async function printReceipt(doc: ReceiptPreview, device?: ReceiptDevice): Promise<ReceiptOutcome> {
  const bytes = prepared.get(doc);
  if (!bytes || attempted.has(doc)) throw new Error('請先核對原收據的列印結果');
  if (device) {
    if (device.kind !== 'usb' || device.acceptedSha256 !== doc.sha256 || device.orderId !== doc.orderId) {
      throw new Error('裝置確認與原單不符');
    }
    attempted.add(doc);
    try {
      const result = await device.transfer(bytes.slice());
      return result.status === 'ok' && result.bytesWritten === bytes.length ? 'ACCEPTED_UNVERIFIED' : 'UNKNOWN';
    } catch { return 'UNKNOWN'; }
  }

  const win = window.open('', '_blank', 'width=400,height=600');
  if (!win) throw new Error('請允許開啟列印視窗');
  try {
    const page = win.document;
    page.title = '原單收據';
    const pre = page.createElement('pre');
    pre.style.cssText = 'white-space:pre-wrap;overflow-wrap:anywhere;font:12px monospace';
    pre.textContent = doc.text;
    page.body.replaceChildren(pre);
    attempted.add(doc);
    try { win.print(); return 'DIALOG_OPENED'; }
    catch { return 'UNKNOWN'; }
  } finally {
    try { win.close(); } catch { /* Never repeat a print when closing a preview fails. */ }
  }
}

export type PrinterType = 'usb' | 'fallback' | 'unavailable';
export async function getPrinterStatus(device?: ReceiptDevice): Promise<PrinterType> {
  if (device?.kind === 'usb') return 'usb';
  return typeof window.open === 'function' ? 'fallback' : 'unavailable';
}
