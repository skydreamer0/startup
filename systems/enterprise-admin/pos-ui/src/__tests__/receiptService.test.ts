import { webcrypto } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { receiptControlsV1 as c } from '../../../packages/contracts/src/v1/receipt-print';
import { getPrinterStatus, pairedUsbReceipt, prepareReceipt, printReceipt } from '../services/receiptService';

const order = {
  id: 'original', orderNumber: 'POS-1', totalAmount: '10.0000',
  payments: [{ method: 'CARD' as const, amount: '6' }, { method: 'CASH' as const, amount: '4' }],
};
const sample = [
  c.INIT, c.CENTER + c.DOUBLE_SIZE + c.BOLD_ON, '合成藥局', c.NORMAL_SIZE + c.BOLD_OFF,
  c.FEED, c.LEFT, '訂單：POS-1', '時間：2026/02/01', '----', '中文 <strong>標示</strong>',
  '  × 1  @10  10', '----', '小計   10', c.BOLD_ON + '合計  10 元' + c.BOLD_OFF,
  '原單付款明細', 'CASH   4', 'CARD 6', '原付款合計   10', '----',
  c.CENTER, '感謝您的光臨！', c.FEED.repeat(3), c.CUT,
].join(c.FEED);
const encode = (raw: string) => Buffer.from(raw, 'utf8').toString('base64');
const fixture = () => prepareReceipt(encode(sample), order);
const port = () => ({
  open: vi.fn(async () => {}),
  claimInterface: vi.fn(async (_index: number) => {}),
  transferOut: vi.fn(async (_endpoint: number, bytes: Uint8Array) => ({ status: 'ok', bytesWritten: bytes.length })),
  close: vi.fn(async () => {}),
});
function binding(acceptedSha256: string) {
  return { acceptedSha256, orderId: order.id, interfaceNumber: 2, endpoint: 3 };
}
function dialog() {
  const page = document.implementation.createHTMLDocument();
  const print = vi.fn();
  const close = vi.fn();
  const open = vi.spyOn(window, 'open').mockReturnValue({ document: page, print, close } as unknown as Window);
  return { open, page, print, close };
}
describe('receipt preview and controlled transports', () => {
  beforeEach(() => { vi.stubGlobal('crypto', webcrypto); });
  afterEach(() => {
    Reflect.deleteProperty(navigator, 'usb');
    vi.unstubAllGlobals();
    vi.restoreAllMocks();
  });

  it('opens neither a browser dialog nor a drawer on preview, even with another USB device present', async () => {
    const getDevices = vi.fn();
    const requestDevice = vi.fn();
    Object.defineProperty(navigator, 'usb', { configurable: true, value: { getDevices, requestDevice } });
    const d = dialog();
    const doc = await fixture();
    await expect(getPrinterStatus()).resolves.toBe('fallback');
    expect(getDevices).not.toHaveBeenCalled();
    expect(requestDevice).not.toHaveBeenCalled();
    expect(d.open).not.toHaveBeenCalled();
    expect(doc.text).toContain('合成藥局');
    expect(doc.text).not.toContain(c.INIT);
    expect(doc.sha256).toMatch(/^[a-f0-9]{64}$/);
    expect(Object.isFrozen(doc)).toBe(true);
  });

  it('uses the preview text as text in the manual browser dialog and does not claim physical success', async () => {
    const d = dialog();
    const doc = await fixture();
    await expect(printReceipt(doc)).resolves.toBe('DIALOG_OPENED');
    expect(d.page.body.textContent).toBe(doc.text);
    expect(d.page.querySelector('strong')).toBeNull();
    expect(d.print).toHaveBeenCalledOnce();
    expect(d.close).toHaveBeenCalledOnce();
    await expect(printReceipt(doc)).rejects.toThrow();
    expect(d.open).toHaveBeenCalledOnce();
  });

  it('allows another manual dialog only if no print has started', async () => {
    const d = dialog();
    d.open.mockReturnValueOnce(null);
    const doc = await fixture();
    await expect(printReceipt(doc)).rejects.toThrow();
    d.print.mockImplementationOnce(() => { throw new Error('unknown'); });
    await expect(printReceipt(doc)).resolves.toBe('UNKNOWN');
    await expect(printReceipt(doc)).rejects.toThrow();
    expect(d.print).toHaveBeenCalledOnce();
  });

  it('requires the original order, matching hash and the exact immutable preview', async () => {
    const doc = await fixture();
    const dev = port();
    const target = pairedUsbReceipt(binding(doc.sha256), dev);
    await expect(getPrinterStatus(target)).resolves.toBe('usb');
    await expect(printReceipt(doc, { ...target, acceptedSha256: '0'.repeat(64) })).rejects.toThrow();
    await expect(printReceipt(doc, { ...target, orderId: 'other' })).rejects.toThrow();
    await expect(printReceipt({ ...doc, text: 'changed' }, target)).rejects.toThrow();
    expect(dev.open).not.toHaveBeenCalled();
    await expect(printReceipt(doc, target)).resolves.toBe('ACCEPTED_UNVERIFIED');
    expect(dev.claimInterface).toHaveBeenCalledWith(2);
    expect(dev.transferOut).toHaveBeenCalledTimes(1);
    expect(dev.transferOut.mock.calls[0][0]).toBe(3);
    expect(Buffer.from(dev.transferOut.mock.calls[0][1]).toString('utf8')).toBe(sample);
    expect(dev.close).toHaveBeenCalledOnce();
  });

  it.each(['lost', 'short', 'disconnect'])('does not fall back, retry or hide a %s WebUSB result', async failure => {
    const d = dialog();
    const dev = port();
    const doc = await fixture();
    const target = pairedUsbReceipt(binding(doc.sha256), dev);
    if (failure === 'lost') dev.transferOut.mockRejectedValueOnce(new Error('lost'));
    if (failure === 'short') dev.transferOut.mockResolvedValueOnce({ status: 'ok', bytesWritten: 2 });
    if (failure === 'disconnect') dev.close.mockRejectedValueOnce(new Error('lost'));
    await expect(printReceipt(doc, target)).resolves.toBe('UNKNOWN');
    await expect(printReceipt(doc, target)).rejects.toThrow();
    expect(dev.transferOut).toHaveBeenCalledOnce();
    expect(d.open).not.toHaveBeenCalled();
  });

  it.each([
    sample.replace('POS-1', 'POS-2'),
    sample.replace('10 元', '11 元'),
    sample.replace('CARD 6', 'CARD 5'),
    sample.replace('CARD 6', 'CASH 6'),
    sample.replace('原付款合計   10', '原付款合計   9'),
    sample.replace('原付款合計   10', '原付款合計   10\nCARD 90\n原付款合計   100'),
    sample.replace('原付款合計   10', '原付款合計   10\n付款減原單，待核對   1'),
    sample.replace('原付款合計   10', '原付款合計   10\n其他內容'),
    sample.replace('小計   10', '原單付款明細\n小計   10'),
    sample.replace('合成', c.CUT),
    sample.slice(0, -1),
    'receipt text',
  ])('rejects contradictory or unversioned text before any printer action, case %#', async raw => {
    const d = dialog();
    await expect(prepareReceipt(encode(raw), order)).rejects.toThrow();
    expect(d.open).not.toHaveBeenCalled();
  });
});
