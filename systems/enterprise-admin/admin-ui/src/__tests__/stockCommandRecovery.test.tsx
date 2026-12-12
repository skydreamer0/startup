import '@testing-library/jest-dom/vitest';
import { webcrypto } from 'node:crypto';
import { stockPayloadHash } from '../api/stockOperations';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import StockOperationsPage from '../pages/Receiving/StockOperationsPage';
import {
  finishPost, freezePost, readPendingPost, readStockReceipt, recordPostFailure,
} from '../../../packages/contracts/src/v2/browser-command';

const { post, lookup } = vi.hoisted(() => ({ post: vi.fn(), lookup: vi.fn() }));
const productId = crypto.randomUUID(), locationId = crypto.randomUUID();
const lineId = crypto.randomUUID(), packageId = crypto.randomUUID();
const originalBatchId = crypto.randomUUID(), allocationId = crypto.randomUUID();
let beyondBalanceWindow = false;
let emptyLocations = false;
const fullPolicy = { canInspectRelease: true, canReceive: true, canApprove: true, canRelease: true, canSeeCost: true, canSeeOrders: true };
let policy = { ...fullPolicy };
const scope = { tenantId: 'tenant', storeId: 'tenant', actorId: 'actor' };
const key = JSON.stringify(['store-stock-command', scope.tenantId, scope.storeId, scope.actorId]);
vi.mock('../hooks/authContext', () => ({ useAuth: () => ({ user: { id: scope.actorId }, hasPermission: () => false }) }));
vi.mock('../api/inventory', () => ({ inventoryApi: {
  getProducts: async () => ({ data: [{ id: productId, name: '測試商品', sku: 'TEST' }], total: 1, limit: 1 }),
} }));
vi.mock('../api/client', () => ({ default: {
  post,
  get: async (path: string, config: unknown) => path.includes('/operations/commands/') ? lookup(path, config) : path.endsWith('/packages')
    ? { status: 200, data: { success: true, data: {
      product: { id: productId, name: '測試商品', sku: 'TEST', stockUnitLabel: '件', stockQuantity: 0, safetyStock: 0, retailPrice: '8' },
      packages: [{ id: 'box', revision: 1, revisions: [{
        id: packageId, packageId: 'box', tenantId: scope.tenantId, actorId: scope.actorId,
        label: '盒', contents: '3 件', revision: 1, unitsPerPackage: 3, source: '合成標籤', reason: '已核對',
        validFrom: '2026-01-01T00:00:00.000Z', validUntil: null, createdAt: '2026-01-01T00:00:00.000Z',
        retiredAt: null, retiredById: null, retirementReason: null, identifierCount: 1,
        identifiers: [{ namespace: 'MANUFACTURER', value: 'SYN-BOX' }],
      }] }],
    } } }
    : ({ status: 200, data: { success: true, data: {
    scope, locations: emptyLocations ? [] : [{ id: locationId, name: '庫位 A' }], purchaseLines: [{ id: lineId, productId, stockLocationId: locationId, orderedQuantity: 12, deliveredQuantity: 0, revision: 1 }], approvals: [],
    allocations: beyondBalanceWindow ? [{ id: allocationId, orderId: crypto.randomUUID(), productId,
      batchId: originalBatchId, batchNumber: '原售批號不在前 200 筆', quantity: 2, returnedQuantity: 0 }] : [],
    returns: [], balances: [], costLayers: [], movements: [],
    policy,
  } } }),
} }));

function rejection(status: number, code: string) {
  return { response: { status, data: { success: false, error: { code, message: '測試原因' } } } };
}
async function mountProduct() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const view = render(<QueryClientProvider client={client}><StockOperationsPage /></QueryClientProvider>);
  await screen.findByText('TEST · 測試商品');
  fireEvent.change(screen.getByLabelText('商品'), { target: { value: productId } });
  await screen.findByLabelText('作業');
  return () => { view.unmount(); client.clear(); };
}
beforeEach(() => { post.mockReset(); lookup.mockReset(); sessionStorage.clear(); beyondBalanceWindow = false; emptyLocations = false; policy = { ...fullPolicy }; });
afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

it('edits after a confirmed domain rollback and retries with a fresh command', async () => {
  const old = freezePost(key, ['return-releases'], 'return-releases', { returnId: crypto.randomUUID(), quantity: 2, reason: '已核對' });
  post.mockRejectedValueOnce(rejection(409, 'CONFLICT'));
  await mountProduct();
  fireEvent.click(screen.getByRole('button', { name: '重送原命令' }));
  await screen.findByText(/作業已拒絕/);
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(screen.getByLabelText('作業')).toBeEnabled();

  fireEvent.change(screen.getByLabelText('庫位'), { target: { value: locationId } });
  fireEvent.change(screen.getByLabelText('訂購數量'), { target: { value: '10' } });
  post.mockImplementationOnce(async (_path, body) => ({
    status: 200, data: { success: true, data: { id: crypto.randomUUID(), revision: 1, commandId: body.commandId } },
  }));
  fireEvent.click(screen.getByRole('button', { name: '建立訂購行' }));
  await screen.findByText(/建立訂購行完成/);
  expect(post.mock.calls[1][1].commandId).not.toEqual(old.body.commandId);
  expect(sessionStorage.getItem(key)).toBeNull();
});

it('keeps a lost response across remount and replay denial, then freezes a known identity conflict', async () => {
  const unmount = await mountProduct();
  fireEvent.change(screen.getByLabelText('庫位'), { target: { value: locationId } });
  fireEvent.change(screen.getByLabelText('訂購數量'), { target: { value: '10' } });
  post.mockRejectedValueOnce(new Error('connection closed'));
  fireEvent.click(screen.getByRole('button', { name: '建立訂購行' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '重送原命令' })).toBeEnabled());
  const first = post.mock.calls[0], raw = sessionStorage.getItem(key);
  expect(raw).not.toBeNull();
  unmount();

  const close = await mountProduct();
  let denyReplay!: (error: unknown) => void;
  post.mockImplementationOnce(() => new Promise((_, reject) => { denyReplay = reject; }));
  fireEvent.click(screen.getByRole('button', { name: '重送原命令' }));
  expect(screen.getByRole('button', { name: '重送原命令' })).toBeDisabled();
  expect(screen.getByRole('alert')).toHaveTextContent('DENIED');
  expect(screen.queryByRole('status', { name: '庫存命令結果' })).not.toBeInTheDocument();
  await act(async () => denyReplay(rejection(403, 'FORBIDDEN')));
  await waitFor(() => {
    expect(screen.getByRole('status', { name: '庫存命令結果' })).toHaveTextContent(/DENIED.*權限/);
    expect(screen.getByRole('status', { name: '庫存命令結果' })).not.toHaveTextContent('測試原因');
    expect(screen.getByRole('button', { name: '重送原命令' })).toBeEnabled();
  });
  expect(post.mock.calls[1]).toEqual(first);
  expect(sessionStorage.getItem(key)).toBe(raw);
  post.mockRejectedValueOnce(rejection(409, 'COMMAND_PAYLOAD_CONFLICT'));
  fireEvent.click(screen.getByRole('button', { name: '重送原命令' }));
  await waitFor(() => expect(screen.getByRole('status', { name: '庫存命令結果' })).toHaveTextContent('CONFLICT'));
  close();
  await mountProduct();
  expect(screen.getByRole('button', { name: '重送原命令' })).toBeDisabled();
  expect(screen.getByText(/CONFLICT/)).toBeVisible();
});

it('checks action-specific linkage and accepts a completely rejected delivery with no movement', () => {
  const commandId = crypto.randomUUID(), approvalId = crypto.randomUUID(), id = crypto.randomUUID();
  const data = { commandId, approvalId, id, purchaseLineId: crypto.randomUUID(), revision: 2, movementId: null };
  const receipt = { success: true, data };
  expect(readStockReceipt('deliveries', { commandId, approvalId }, receipt)).toBe(id);
  expect(() => readStockReceipt('deliveries', { commandId, approvalId: crypto.randomUUID() }, receipt)).toThrow();
  expect(() => readStockReceipt('deliveries', { commandId: crypto.randomUUID(), approvalId }, receipt)).toThrow();
  expect(() => readStockReceipt('purchase-lines', { commandId }, receipt)).toThrow();
  expect(() => readStockReceipt('returns', { commandId }, { success: true, data: { commandId, id } })).toThrow();
});

it('recovers both old and new committed disposition receipts by the validated movement id', () => {
  const commandId=crypto.randomUUID(), returnId=crypto.randomUUID(), movementId=crypto.randomUUID();
  const body={commandId,returnId,quantity:1,outcome:'SCRAPPED',evidenceRef:'D-2'};
  const data={...body,movementId,supplierId:null,remaining:0};
  for(const receipt of [data,{...data,id:movementId}]){
    expect(readStockReceipt('return-dispositions',body,{success:true,data:receipt})).toBe(movementId);
  }
  for(const receipt of [{...data,id:returnId},{...data,returnId:commandId},{...data,evidenceRef:'other'}]){
    expect(()=>readStockReceipt('return-dispositions',body,{success:true,data:receipt})).toThrow();
  }
});

it('keeps unrecognized 409s and late receipts for a different stored body, clears a confirmed refund rejection', () => {
  const path = '/pos/refund-commands', sent = freezePost(key, [path], path, { amount: '20' });
  expect(recordPostFailure(key, sent, false, rejection(409, 'UNRECOGNIZED'))).toContain('UNKNOWN');
  expect(recordPostFailure(key, sent, false, { response: { status: 403, data: {} } })).toContain('UNKNOWN');
  const changed = { ...sent, body: { ...sent.body, amount: '30' } };
  sessionStorage.setItem(key, JSON.stringify(changed));
  expect(() => finishPost(key, sent)).toThrow();
  expect(readPendingPost(key, [path])).toEqual(changed);
  expect(recordPostFailure(key, changed, true, rejection(409, 'REFUND_ALLOCATION_MISMATCH'))).toContain('已拒絕');
  expect(readPendingPost(key, [path])).toBeNull();
});

it('releases a rolled-back refund when no unique open shift exists, including a replay', () => {
  const path = '/pos/refund-commands';
  for (const replay of [false, true]) {
    const sent = freezePost(key, [path], path, { amount: '20' });
    expect(recordPostFailure(key, sent, replay, rejection(409, 'REFUND_SHIFT_REQUIRED'))).toContain('已拒絕');
    expect(readPendingPost(key, [path])).toBeNull();
  }
});

it('keeps a rejected package draft editable; an ambiguous second POST keeps the corrected command locked', async () => {
  await mountProduct();
  fireEvent.change(screen.getByLabelText('作業'), { target: { value: 'receipt-approvals' } });
  const change = (label: string, value: string) => fireEvent.change(screen.getByLabelText(label), { target: { value } });
  change('訂購行', lineId);
  change('來源單號與版本', 'SYN-1');
  change('批號', 'SYN-BATCH');
  change('有效期限', '2030-01-31');
  change('本次實收單位成本', '5');
  change('本次到貨', '6');
  change('合格放行', '6');
  fireEvent.click(screen.getByLabelText('按已核對包裝收貨'));
  await screen.findByRole('option', { name: /盒 · 第 1 版/ });
  change('包裝版本', packageId);
  change('實到包數', '3');
  post.mockRejectedValueOnce(rejection(409, 'RECEIPT_PACKAGE_MISMATCH'));
  fireEvent.click(screen.getByRole('button', { name: '核准到貨分配' }));
  await screen.findByText(/作業已拒絕/);
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(screen.getByLabelText('實到包數')).toBeEnabled();
  expect(screen.getByLabelText('實到包數')).toHaveValue(3);
  expect(screen.getByLabelText('批號')).toHaveValue('SYN-BATCH');
  change('實到包數', '2');
  post.mockRejectedValueOnce(rejection(500, 'INTERNAL_SERVER_ERROR'));
  await waitFor(() => expect(screen.getByRole('button', { name: '核准到貨分配' })).toBeEnabled());
  fireEvent.click(screen.getByRole('button', { name: '核准到貨分配' }));
  await screen.findByRole('button', { name: '重送原命令' });
  expect(screen.getByLabelText('作業')).toBeDisabled();
  expect(screen.getByLabelText('實到包數')).toBeDisabled();
  expect(screen.getByLabelText('實到包數')).not.toBeVisible();
  expect(screen.queryByRole('button', { name: '核准到貨分配' })).not.toBeInTheDocument();
  const corrected = JSON.parse(sessionStorage.getItem(key)!);
  expect(corrected.body).toMatchObject({ packageCount: 2, packageRevisionId: packageId });
  expect(post.mock.calls[0][1].commandId).not.toBe(corrected.body.commandId);
  expect(post).toHaveBeenCalledTimes(2);
});


it('allows identifying an original allocation batch absent from the visible balance window', async () => {
  beyondBalanceWindow = true;
  await mountProduct();
  fireEvent.change(screen.getByLabelText('作業'), { target: { value: 'returns' } });
  const observed = screen.getByLabelText('實際辨識批號');
  expect(screen.getByRole('option', { name: '原售批號不在前 200 筆' })).toHaveValue(originalBatchId);
  fireEvent.change(screen.getByLabelText('原銷售出庫'), { target: { value: allocationId } });
  fireEvent.change(observed, { target: { value: originalBatchId } });
  expect(observed).toHaveValue(originalBatchId);
  fireEvent.change(screen.getByLabelText('庫位'), { target: { value: locationId } });
  fireEvent.change(screen.getByLabelText('處理數量'), { target: { value: '1' } });
  fireEvent.change(screen.getByLabelText('退回原因'), { target: { value: '實物查到原批號' } });
  post.mockImplementationOnce(async (_path, body) => ({
    status: 200, data: { success: true, data: { id: crypto.randomUUID(), movementId: crypto.randomUUID(), commandId: body.commandId } },
  }));
  fireEvent.click(screen.getByRole('button', { name: '實物退回隔離' }));
  await screen.findByText(/實物退回隔離完成/);
  expect(post.mock.calls[0][1]).toMatchObject({ allocationId, observedBatchId: originalBatchId });
});


it('retains a submitted physical return if its form unmounts before the successful receipt', async () => {
  beyondBalanceWindow = true;
  await mountProduct();
  fireEvent.change(screen.getByLabelText('作業'), { target: { value: 'returns' } });
  for (const [label, value] of [
    ['原銷售出庫', allocationId], ['實際辨識批號', originalBatchId], ['庫位', locationId],
    ['處理數量', '1'], ['退回原因', '合成實物退回'],
  ]) fireEvent.change(screen.getByLabelText(label), { target: { value } });

  let resolveFirst!: (receipt: unknown) => void;
  post.mockImplementationOnce(() => new Promise((resolve) => { resolveFirst = resolve; }));
  fireEvent.click(screen.getByRole('button', { name: '實物退回隔離' }));
  await waitFor(() => expect(post).toHaveBeenCalledTimes(1));
  const sent = post.mock.calls[0];
  const frozen = sessionStorage.getItem(key);
  expect(frozen).not.toBeNull();

  fireEvent.change(screen.getByLabelText('商品'), { target: { value: '' } });
  expect(screen.queryByLabelText('作業')).not.toBeInTheDocument();
  const receipt = { status: 200, data: { success: true, data: {
    id: crypto.randomUUID(), movementId: crypto.randomUUID(), commandId: sent[1].commandId,
  } } };
  await act(async () => resolveFirst(receipt));
  expect(sessionStorage.getItem(key)).toBe(frozen);
  expect(post).toHaveBeenCalledTimes(1);

  fireEvent.change(screen.getByLabelText('商品'), { target: { value: productId } });
  const retry = await screen.findByRole('button', { name: '重送原命令' });
  expect(screen.getByLabelText('作業')).toBeDisabled();
  expect(screen.queryByRole('button', { name: '實物退回隔離' })).not.toBeInTheDocument();
  expect(post).toHaveBeenCalledTimes(1);
  post.mockResolvedValueOnce(receipt);
  fireEvent.click(retry);
  await screen.findByText('實物退回隔離完成，來源紀錄 ' + receipt.data.data.id);
  expect(post.mock.calls).toEqual([sent, sent]);
  expect(sessionStorage.getItem(key)).toBeNull();
});

it('explains missing store provisioning without allowing a purchase to be frozen or posted', async () => {
  emptyLocations = true;
  await mountProduct();
  expect(screen.getByText(/本店尚無可用庫位/)).toBeVisible();
  const button = screen.getByRole('button', { name: '建立訂購行' });
  expect(button).toBeDisabled();
  fireEvent.submit(button.closest('form')!);
  expect(post).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBeNull();
});

it('uses the workspace rights for new commands and prevents a positive release without release authority', async () => {
  policy.canReceive = false;
  policy.canRelease = false;
  await mountProduct();
  expect(screen.getByRole('button', { name: '建立訂購行' })).toBeDisabled();
  fireEvent.change(screen.getByLabelText('作業'), { target: { value: 'receipt-approvals' } });
  expect(screen.getByRole('button', { name: '核准到貨分配' })).toBeEnabled();
  expect(screen.getByLabelText('合格放行')).toHaveValue(0);
  expect(screen.getByLabelText('合格放行')).toHaveAttribute('readonly');
  fireEvent.change(screen.getByLabelText('作業'), { target: { value: 'deliveries' } });
  expect(screen.getByRole('button', { name: '收貨過帳' })).toBeDisabled();
});

it('preserves an unknown command without retrying it after the workspace revokes the required capability', async () => {
  policy.canSeeOrders = false;
  freezePost(key, ['returns'], 'returns', { allocationId, quantity: 1 });
  const original = sessionStorage.getItem(key);
  await mountProduct();
  expect(screen.getByText(/原命令仍保留/)).toBeVisible();
  const retry = screen.getByRole('button', { name: '重送原命令' });
  expect(retry).toBeDisabled();
  fireEvent.submit(retry.closest('form')!);
  expect(post).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBe(original);
});

it('keeps an old-server 404 and resolves the original delivery by an explicit matching GET, never an implicit submit', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const approvalId = crypto.randomUUID(), id = crypto.randomUUID();
  const frozen = freezePost(key, ['deliveries'], 'deliveries', { approvalId });
  const bytes = sessionStorage.getItem(key), commandId = frozen.body.commandId;
  const hash = await stockPayloadHash(scope, frozen);
  lookup.mockRejectedValueOnce(rejection(404, 'NOT_FOUND'));
  const close = await mountProduct();
  const read = () => screen.getByRole('button', { name: '查回原命令' });
  fireEvent.submit(read().closest('form')!);
  expect(lookup).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
  fireEvent.click(read());
  await waitFor(() => expect(screen.getByRole('status', { name: '庫存命令結果' })).toHaveTextContent('UNKNOWN'));
  expect(sessionStorage.getItem(key)).toBe(bytes);
  close();
  await mountProduct();
  let finish!: (receipt: unknown) => void;
  lookup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  fireEvent.click(read());
  expect(read()).toBeDisabled();
  expect(screen.getByRole('button', { name: '重送原命令' })).toBeDisabled();
  fireEvent.click(read());
  expect(lookup).toHaveBeenCalledTimes(2);
  expect(lookup.mock.calls[1]).toEqual(['/inventory/operations/commands/' + commandId, { params: { action: 'deliveries' }, timeout: 15000 }]);
  await act(async () => finish({ status: 200, data: { success: true, data: {
    commandId, status: 'SUCCEEDED', payloadHash: hash, expectedRevision: 0, payloadVersion: 2, resultVersion: 2, action: 'deliveries',
    result: { approvalId, id, movementId: null, purchaseLineId: lineId, revision: 2 },
  } } }));
  await screen.findByText('收貨過帳完成，來源紀錄 ' + id);
  expect(sessionStorage.getItem(key)).toBeNull();
  expect(post).not.toHaveBeenCalled();
});

it.each([202, 204])('retains the same intent after HTTP %i on lookup and explicit same-key replay', async status => {
  vi.stubGlobal('crypto', webcrypto);
  const approvalId = crypto.randomUUID();
  const saved = freezePost(key, ['deliveries'], 'deliveries', { approvalId });
  const bytes = sessionStorage.getItem(key);
  const commandId = saved.body.commandId, payloadHash = await stockPayloadHash(scope, saved);
  const result = { id: crypto.randomUUID(), approvalId, purchaseLineId: lineId, movementId: null, revision: 2 };
  lookup.mockResolvedValueOnce({ status, data: { success: true, data: {
    commandId, payloadHash, status: 'SUCCEEDED', expectedRevision: 0, payloadVersion: 2, resultVersion: 2,
    action: 'deliveries', result,
  } } });
  const close = await mountProduct();
  fireEvent.click(screen.getByRole('button', { name: '查回原命令' }));
  await waitFor(() => expect(screen.getByRole('status', { name: '庫存命令結果' })).toHaveTextContent('UNKNOWN'));
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBe(bytes);
  post.mockResolvedValueOnce({ status, data: { success: true, data: { ...result, commandId } } });
  fireEvent.click(screen.getByRole('button', { name: '重送原命令' }));
  await waitFor(() => expect(screen.getByRole('button', { name: '重送原命令' })).toBeEnabled());
  expect(screen.getByRole('status', { name: '庫存命令結果' })).toHaveTextContent('UNKNOWN');
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/inventory/operations/deliveries', saved.body, { timeout: 15000, _retry: true });
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(sessionStorage.getItem(key)).toBe(bytes);
  close();
});

it('keeps the exact pending intent after a late matching lookup from a replaced form', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const frozen = freezePost(key, ['purchase-lines'], 'purchase-lines', { productId, stockLocationId: locationId, orderedQuantity: 3 });
  const bytes = sessionStorage.getItem(key);
  const commandId = frozen.body.commandId, payloadHash = await stockPayloadHash(scope, frozen);
  let finish!: (receipt: unknown) => void;
  lookup.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await mountProduct();
  fireEvent.click(screen.getByRole('button', { name: '查回原命令' }));
  fireEvent.change(screen.getByLabelText('商品'), { target: { value: '' } });
  await act(async () => finish({ status: 200, data: { success: true, data: {
    commandId, payloadHash, status: 'SUCCEEDED', expectedRevision: 0, payloadVersion: 2, resultVersion: 2,
    action: 'purchase-lines', result: { id: lineId, revision: 1 },
  } } }));
  expect(sessionStorage.getItem(key)).toBe(bytes);
  expect(screen.queryByRole('status', { name: '庫存命令結果' })).not.toBeInTheDocument();
  expect(post).not.toHaveBeenCalled();
});

it('freezes lookup mismatches across remount, and does not send incompatible stored fields', async () => {
  vi.stubGlobal('crypto', webcrypto);
  const approvalId = crypto.randomUUID();
  const saved = freezePost(key, ['deliveries'], 'deliveries', { approvalId });
  lookup.mockResolvedValueOnce({ status: 200, data: { success: true, data: {
    commandId: saved.body.commandId, status: 'SUCCEEDED', payloadHash: '1'.repeat(64), expectedRevision: 0,
    payloadVersion: 2, resultVersion: 2, action: 'deliveries',
    result: { approvalId, id: crypto.randomUUID(), movementId: null, purchaseLineId: lineId, revision: 2 },
  } } });
  const close = await mountProduct();
  fireEvent.click(screen.getByRole('button', { name: '查回原命令' }));
  await waitFor(() => expect(screen.getByRole('status', { name: '庫存命令結果' })).toHaveTextContent('CONFLICT'));
  close();
  const remount = await mountProduct();
  for (const name of ['查回原命令', '重送原命令']) expect(screen.getByRole('button', { name })).toBeDisabled();
  remount();
  const incompatible = JSON.stringify({ ...saved, body: { ...saved.body, schemaVersion: 3 } });
  sessionStorage.setItem(key, incompatible);
  await mountProduct();
  expect(screen.getByText(/欄位版本無法核對/)).toBeVisible();
  for (const name of ['查回原命令', '重送原命令']) expect(screen.getByRole('button', { name })).toBeDisabled();
  expect(lookup).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
  expect(sessionStorage.getItem(key)).toBe(incompatible);
});
