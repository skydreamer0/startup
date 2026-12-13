import '@testing-library/jest-dom/vitest';
import { QueryClient, QueryClientProvider } from '@tanstack/react-query';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { readStockWorkspace } from '../../../packages/contracts/src/v2/stock-workspace';
import { stockWorkspace as legacyReader } from '../../../packages/contracts/test/fixtures/stock-workspace-535e64b';
import { freezePost } from '../../../packages/contracts/src/v2/browser-command';
import { loadStockWorkspace } from '../api/stockWorkspace';
import StockOperationsPage from '../pages/Receiving/StockOperationsPage';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
const productId = crypto.randomUUID(), other = crypto.randomUUID(), orderId = crypto.randomUUID();
const scope = { tenantId: 'tenant', storeId: 'tenant', actorId: 'actor' };
const policy = { canInspectRelease: false, canReceive: true, canApprove: true, canRelease: true,
  canDisposeReturn: false, canSeeCost: true, canSeeOrders: true };
const line = { id: 'line', productId, stockLocationId: 'bin', orderedQuantity: 8, deliveredQuantity: 2, revision: 2 };
const sourceRevision = 'rd1:' + crypto.randomUUID() + ':' + crypto.randomUUID() + ':1';
const approval = { id: 'approval', batchNumber: 'LOT', delivered: 2, purchaseLineId: line.id, unitCost: '10.0000', posted: true, sourceRevision };
const balance = { id: 'b', productId, ...scope, stockLocationId: 'bin', batchId: 'lot', batchNumber: 'LOT',
  disposition: 'QUARANTINE', lotStatus: 'RELEASED', quantity: 2, reserved: 0, expiryDate: '2098-12-31T16:00:00.000Z' };
const older = { scope, policy, locations: [{ id: 'bin', code: 'A7', name: '測試' }],
  purchaseLines: [line], approvals: [approval], deliveries: [{ id: 'd', approvalId: 'approval', purchaseLineId: 'line', movementId: 'm' }],
  balances: [balance], allocations: [], returns: [], costLayers: [], movements: [] };
const current = { ...older, schemaVersion: 2, observedAt: '2026-12-31T16:00:00.000Z', filter: { productId, orderId: null },
  hasMore: { purchaseLines: false, returns: false, costLayers: false, movements: false, allocations: false, balances: false },
  balances: [{ ...balance, expiryDay: '2099-01-01' }] };
const parse = (data: object) => readStockWorkspace({ success: true, data }, scope.actorId, { productId });
const reply = (data: object) => ({ status: 200, data: { success: true, data } });
let actorId = scope.actorId;
vi.mock('../hooks/authContext', () => ({ useAuth: () => ({ user: { id: actorId }, hasPermission: (right: string) => right === 'read:products' }) }));
vi.mock('../api/client', () => ({ default: { get, post } }));
vi.mock('../api/inventory', () => ({ inventoryApi: { getProducts: async () => ({
  data: [{ id: productId, name: '商品', sku: 'P1' }, { id: other, name: '另一品項', sku: 'P2' }], total: 2, limit: 10,
}) } }));
async function open() {
  const client = new QueryClient({ defaultOptions: { queries: { retry: false } } });
  const ui = () => <QueryClientProvider client={client}><StockOperationsPage /></QueryClientProvider>;
  const view = render(ui());
  await screen.findByText('P1 · 商品');
  fireEvent.change(screen.getByLabelText('商品'), { target: { value: productId } });
  return () => view.rerender(ui());
}
beforeEach(() => { get.mockReset(); post.mockReset(); sessionStorage.clear(); actorId = scope.actorId; });
afterEach(cleanup);

it('reads current responses with the exact mainline reader and legacy responses with the new adapter', () => {
  expect(legacyReader.parse(current)).toEqual(legacyReader.parse(older));
  for (const data of [older, current]) {
    expect(parse(data).approvals[0]).toMatchObject({ sourceRevision, posted: true });
    expect(parse(data).balances[0]).toMatchObject({ lotStatus: 'RELEASED', expiryDate: balance.expiryDate });
  }
  expect(parse(older).observedAt).toBeUndefined();
  expect(parse(older).hasMore).toBeUndefined();
  const old = parse({ ...older, approvals: [{ ...approval, approvedBy: 'other', token: 'private' }],
    balances: [{ ...balance, patient: 'private' }] });
  expect(old.approvals[0].sourceRevision).toBeUndefined();
  expect(JSON.stringify(old)).not.toContain('private');
  expect(parse({ ...older, approvals: [{ ...approval, sourceRevision: 'manual free text' }] }).approvals[0].sourceRevision).toBeUndefined();
});
it('rejects mismatched requests, draft owner, receipt scopes, malformed versions and unsuccessful envelopes', () => {
  for (const patch of [{ schemaVersion: undefined }, { schemaVersion: 3 }, { schemaVersion: '2' }, { observedAt: undefined },
    { filter: { productId: other, orderId: null } }, { filter: { productId, orderId } },
    { scope: { ...scope, actorId: 'other' } }, { scope: { ...scope, storeId: 'other' } }])
    expect(() => parse({ ...current, ...patch })).toThrow();
  expect(() => parse({ ...older, balances: [{ ...balance, productId: other }] })).toThrow();
  expect(() => parse({ ...older, balances: [{ ...balance, storeId: 'other' }] })).toThrow();
  for (const data of [current, older]) {
    expect(() => readStockWorkspace({ success: false, data }, actorId, { productId })).toThrow();
    expect(() => readStockWorkspace({ success: true, data }, actorId, { productId }, 'other')).toThrow();
    expect(() => readStockWorkspace({ success: true, data }, actorId, { productId: other })).toThrow();
  }
});
it('binds both workspace generations to the same read and rejects mixed wire markers', async () => {
  const filter = { productId }, signal = new AbortController().signal;
  const load = () => loadStockWorkspace(filter, actorId, signal, scope.tenantId);
  for (const data of [current, older]) {
    get.mockResolvedValueOnce(reply(data));
    await expect(load()).resolves.toEqual(parse(data));
    expect(get).toHaveBeenLastCalledWith('/inventory/operations/workspace', { signal, params: filter, timeout: 15000 });
    const body = reply(data).data;
    for (const mixed of [{ ...body, version: 99 }, { ...body, payloadVersion: '2' }, { ...body, error: { code: 'NOT_FOUND' } },
      { ...body, data: { ...data, resultVersion: 99 } }]) {
      get.mockResolvedValueOnce({ status: 200, data: mixed });
      await expect(load()).rejects.toThrow();
    }
  }
  expect(post).not.toHaveBeenCalled();
});

it.each([202, 204])('suppresses an apparently valid workspace on HTTP %i and retains the frozen command', async status => {
  const key = JSON.stringify(['store-stock-command', scope.tenantId, scope.storeId, scope.actorId]);
  freezePost(key, ['deliveries'], 'deliveries', { approvalId: crypto.randomUUID() });
  const initial = sessionStorage.getItem(key);
  get.mockResolvedValueOnce({ ...reply(current), status });
  await open();
  expect(await screen.findByRole('alert')).toHaveTextContent('待確認命令仍保留');
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  expect(screen.queryByLabelText('作業')).not.toBeInTheDocument();
  expect(sessionStorage.getItem(key)).toBe(initial);
  expect(post).not.toHaveBeenCalled();
});

it('compares the selected product by GET, retaining precision on old and v2 ledger responses', async () => {
  const data = { productId, matches: false, rows: [{
    stockLocationId: 'bin', batchId: 'lot', disposition: 'QUARANTINE',
    stored: '9007199254740992', rebuilt: '9007199254740993', difference: '-1',
  }] };
  const next = { ...data, schemaVersion: 2, rows: [{ ...data.rows[0], rebuilt: '9007199254740994', difference: '-2' }] };
  get.mockResolvedValueOnce(reply(current)).mockResolvedValueOnce(reply(data)).mockResolvedValueOnce(reply(next));
  await open();
  const compare = await screen.findByRole('button', { name: '比對此商品流水' });
  expect(get).toHaveBeenCalledTimes(1);
  for (const [index, observation] of [data, next].entries()) {
    fireEvent.click(compare);
    expect(await screen.findByText(observation.rows[0].rebuilt)).toBeVisible();
    expect(screen.getByText('帳存與流水重建數量有差異。')).toBeVisible();
    expect(screen.queryByText('各筆帳存與流水重建數量相符。')).not.toBeInTheDocument();
    expect(screen.getByText(observation.rows[0].stored)).toBeVisible();
    expect(screen.getByText(observation.rows[0].difference)).toBeVisible();
    expect(get).toHaveBeenCalledTimes(index + 2);
    expect(get).toHaveBeenLastCalledWith('/inventory/operations/ledger-replay/' + productId, {
      signal: expect.any(AbortSignal),
    });
  }
  expect(post).not.toHaveBeenCalled();
});

it.each(['202', '204', 'version', 'resultVersion', 'error'])('discards a previously matched ledger on %s', async fault => {
  const data = { productId, schemaVersion: 2, matches: true, rows: [{
    stockLocationId: 'bin', batchId: 'lot', disposition: 'QUARANTINE', stored: '2', rebuilt: '2', difference: '0',
  }] };
  const body = reply(data).data;
  const status = fault === '202' || fault === '204' ? Number(fault) : 200;
  const invalid = fault === 'version' ? { ...body, version: 99 }
    : fault === 'resultVersion' ? { ...body, data: { ...data, resultVersion: 99 } }
    : fault === 'error' ? { ...body, error: { code: 'NOT_FOUND' } } : body;
  get.mockResolvedValueOnce(reply(current)).mockResolvedValueOnce(reply(data)).mockResolvedValueOnce({ status, data: invalid });
  await open();
  const compare = await screen.findByRole('button', { name: '比對此商品流水' });
  fireEvent.click(compare);
  await screen.findByText('各筆帳存與流水重建數量相符。');
  fireEvent.click(compare);
  expect(await screen.findByText('讀取流水比對失敗，請重新查詢。')).toBeVisible();
  expect(screen.queryByText('各筆帳存與流水重建數量相符。')).not.toBeInTheDocument();
  expect(screen.queryByText(/尚無此商品的流水/)).not.toBeInTheDocument();
  expect(get).toHaveBeenCalledTimes(3);
  expect(post).not.toHaveBeenCalled();
});

it('shows the older-server caveat without synthesizing a watermark or a Taipei calendar day', async () => {
  get.mockResolvedValueOnce(reply({ ...older, balances: [{ ...balance, expiryDay: '2098-12-31' }] }));
  await open();
  expect(await screen.findByText(/舊版未提供/)).toBeVisible();
  expect(screen.getByRole('table')).toHaveTextContent('效期未確認');
  expect(screen.getByRole('table')).toHaveTextContent('A7 · 測試');
});
it('preserves the frozen command when an unsupported version arrives, and refresh only reads', async () => {
  const key = JSON.stringify(['store-stock-command', scope.tenantId, scope.storeId, scope.actorId]);
  freezePost(key, ['deliveries'], 'deliveries', { approvalId: crypto.randomUUID() });
  const initial = sessionStorage.getItem(key);
  get.mockResolvedValueOnce(reply({ ...current, schemaVersion: 3 })).mockResolvedValueOnce(reply(current));
  await open();
  expect(await screen.findByRole('alert')).toHaveTextContent('待確認命令仍保留');
  expect(screen.queryByLabelText('作業')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('重新查詢'));
  expect(await screen.findByRole('button', { name: '重送原命令' })).toBeEnabled();
  expect(sessionStorage.getItem(key)).toEqual(initial);
  expect(post).not.toHaveBeenCalled();
});
it('hides denied and cross-tenant refetches and removes expired permission data', async () => {
  const newScope = { actorId, storeId: 'sibling', tenantId: 'sibling' };
  get.mockResolvedValueOnce(reply(current)).mockResolvedValueOnce(reply({
    ...current, scope: newScope, balances: [{ ...current.balances[0], ...newScope }],
  })).mockRejectedValueOnce({ response: { status: 403 } }).mockResolvedValueOnce(reply({
    ...current, policy: { ...policy, canSeeCost: false, canSeeOrders: false, canApprove: false, canReceive: false },
    approvals: [{ ...approval, unitCost: null }],
  }));
  await open();
  expect(await screen.findByRole('table')).toHaveTextContent('2099-01-01');
  expect(screen.getByRole('status', { name: '本次庫存查詢' })).toHaveTextContent('2027/01/01');
  fireEvent.click(screen.getByText('更新庫存資料'));
  expect(await screen.findByRole('alert')).toHaveTextContent('無法核對');
  expect(screen.queryByRole('table')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('重新查詢'));
  expect(await screen.findByText(/讀取遭拒/)).toBeVisible();
  expect(screen.queryByLabelText('作業')).not.toBeInTheDocument();
  fireEvent.click(screen.getByText('重新查詢'));
  expect(await screen.findByRole('table')).toBeVisible();
  expect(screen.queryByText('各次收貨成本')).not.toBeInTheDocument();
  expect(screen.getByText('查詢出庫明細')).toBeDisabled();
  expect(post).not.toHaveBeenCalled();
});
it('ignores late product and identity responses without publishing the prior selection', async () => {
  let first!: (payload: unknown) => void, second!: (payload: unknown) => void;
  get.mockImplementationOnce(() => new Promise(resolve => { first = resolve; }))
    .mockImplementationOnce(() => new Promise(resolve => { second = resolve; }));
  const renderAgain = await open();
  fireEvent.change(screen.getByLabelText('商品'), { target: { value: other } });
  await act(async () => first(reply(current)));
  expect(get.mock.calls[0][1].signal.aborted).toBe(true);
  expect(screen.queryByLabelText('作業')).not.toBeInTheDocument();
  actorId = 'other-actor';
  renderAgain();
  await act(async () => second(reply({ ...current, filter: { productId: other, orderId: null },
    purchaseLines: [], deliveries: [], approvals: [], balances: [] })));
  expect(get.mock.calls[1][1].signal.aborted).toBe(true);
  expect(screen.getByLabelText('商品')).toHaveValue('');
  expect(screen.queryByLabelText('作業')).not.toBeInTheDocument();
});
it('cross-checks leap midnight, keeps unknown days unknown and strips untrusted legacy day extensions', () => {
  const expiryDate = '2028-02-29T16:00:00.000Z';
  const midnight = { ...balance, expiryDate, expiryDay: '2028-03-01' };
  const read = (lot: object) => parse({ ...current, balances: [lot] }).balances[0];
  expect(read(midnight)).toMatchObject({ expiryDate, expiryDay: '2028-03-01' });
  expect(read({ ...balance, expiryDate: '2028-02-29T15:59:59.999Z', expiryDay: '2028-02-29' })).toMatchObject({ expiryDay: '2028-02-29' });
  for (const expiryDay of ['2028-02-29', '2028-03-02', null]) {
    expect(() => read({ ...midnight, expiryDay })).toThrow();
    const result = parse({ ...older, balances: [{ ...midnight, expiryDay }] }).balances[0];
    expect(result.expiryDate).toBe(expiryDate);
    expect(result).not.toHaveProperty('expiryDay');
  }
  expect(read({ ...balance, batchId: null, batchNumber: null, lotStatus: null, expiryDate: null, expiryDay: null }))
    .toMatchObject({ expiryDate: null, expiryDay: null });
});
