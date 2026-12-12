import type { NextFunction, Request, Response } from 'express';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { ReceiptService } from './receipt.service';
import { PosController } from './pos.controller';

const generate = vi.hoisted(() => vi.fn(async () => 'YWJj'));
vi.mock('./receipt.service', () => ({ ReceiptService: { generateBuffer: generate } }));

async function fetchPreview(version?: string) {
  const get = vi.fn((key: string) => key === 'x-receipt-preview' ? version : undefined);
  const setHeader = vi.fn(), vary = vi.fn(), json = vi.fn(), next = vi.fn();
  await PosController.getReceipt(
    { get, params: { orderId: 'o' } } as unknown as Request,
    { json, vary, setHeader } as unknown as Response,
    next as NextFunction,
  );
  expect(setHeader).toHaveBeenCalledWith('Cache-Control', 'private, no-store');
  expect(vary).toHaveBeenCalledWith('x-receipt-preview');
  return { setHeader, json, next };
}

describe('receipt preview negotiation', () => {
  afterEach(() => { vi.clearAllMocks(); });

  it.each([undefined, '2', '1, 1', '0'])('withholds device bytes from an incompatible POS (%s)', async version => {
    const response = await fetchPreview(version);
    expect(ReceiptService.generateBuffer).not.toHaveBeenCalled();
    expect(response.json).not.toHaveBeenCalled();
    expect(response.next).toHaveBeenCalledWith(expect.objectContaining({
      statusCode: 409, errorCode: 'RECEIPT_PREVIEW_REQUIRED',
    }));
  });

  it('keeps the existing envelope and echoes the compatible preview version', async () => {
    const response = await fetchPreview('1');
    expect(generate).toHaveBeenCalledOnce();
    expect(generate).toHaveBeenCalledWith('o');
    expect(response.next).not.toHaveBeenCalled();
    expect(response.setHeader).toHaveBeenCalledWith('x-receipt-preview', '1');
    expect(response.setHeader).toHaveBeenCalledWith('Access-Control-Expose-Headers', 'x-receipt-preview');
    expect(response.json).toHaveBeenCalledWith({ success: true, data: { buffer: 'YWJj' } });
  });
});
