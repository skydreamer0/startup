import { createHash, randomUUID, webcrypto } from 'node:crypto';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { freezePost, readPendingPost, type PendingPost } from '../../../packages/contracts/src/v2/browser-command';
import { describeCheckoutFailure } from '../../../packages/contracts/src/v2/command-error';
import { stockActions, type StockAction } from '../../../packages/contracts/src/v2/stock-operations';
import { canReadStockPost, keepStockPost, lookupStockPost, readStockPost, sendStockPost, stockPayloadHash, stockPostFailure } from '../api/stockOperations';

const { get, post } = vi.hoisted(() => ({ get: vi.fn(), post: vi.fn() }));
vi.mock('../api/client', () => ({ default: { get, post } }));
const scope = { tenantId: 'tenant', storeId: 'store', actorId: 'actor' };
const key = 'synthetic-test', commandId = randomUUID(), purchaseLineId = randomUUID();
const approvalId = randomUUID(), movementId = randomUUID(), returnId = randomUUID(), id = randomUUID();
const stockLocationId = randomUUID(), supplierId = randomUUID();
const approved = {
  batchNumber: '合成-復核', delivered: 3, expiryDate: '2099-01-01T00:00:00.000Z', lineRevision: 7,
  packageCount: 1, packageRevisionId: randomUUID(), pending: 0, purchaseLineId, quarantined: 1, rejected: 0,
  released: 2, sourceRevision: 'rd1:' + randomUUID() + ':' + randomUUID() + ':2', unitCost: '1.0100',
};
const disposition = { returnId, quantity: 1, outcome: 'TO_SUPPLIER', supplierId, evidenceRef: 'private-reference' };
const fixtures: Record<StockAction, [object, object]> = {
  'purchase-lines': [{ productId: randomUUID(), stockLocationId, orderedQuantity: 5 }, { id, revision: 1 }],
  'receipt-approvals': [approved, { id, purchaseLineId, lineRevision: 7 }],
  deliveries: [{ approvalId }, { id, approvalId, purchaseLineId, movementId: null, revision: 8 }],
  returns: [{ allocationId: randomUUID(), stockLocationId, observedBatchId: null, quantity: 1, reason: 'private' }, { id, movementId }],
  'return-releases': [{ returnId, quantity: 1, reason: 'private' }, { id, movementId, returnId }],
  'return-dispositions': [{ ...disposition, reason: 'private' }, { ...disposition, movementId, remaining: 1 }],
};
function saved(path: StockAction): PendingPost {
  return { path, body: { commandId, ...fixtures[path][0] } };
}
const reply = (data: object) => ({ status: 200, data: { success: true, data } });
const rejected = (status: number, code: string, command: unknown = describeCheckoutFailure(status, 'qa')) => ({
  response: { status, data: { success: false, error: { code, message: 'private', command } } },
});
function result(action: StockAction) {
  return action === 'return-dispositions'
    ? { id: movementId, returnId, quantity: 1, outcome: 'TO_SUPPLIER', movementId, remaining: 1 } : fixtures[action][1];
}
async function read(action: StockAction) {
  return { action, commandId, payloadHash: await stockPayloadHash(scope, saved(action)), payloadVersion: 2, resultVersion: 2,
    status: 'SUCCEEDED', expectedRevision: action === 'receipt-approvals' ? 7 : 0, result: result(action) };
}

beforeEach(() => {
  vi.stubGlobal('crypto', webcrypto);
  get.mockReset();
  post.mockReset();
  sessionStorage.clear();
});
afterEach(() => { vi.unstubAllGlobals(); });

it('binds the v2 digest to scope, action, line revision and server-normalized flat fields without changing the original POST', async () => {
  const body = { ...approved, commandId: commandId.toUpperCase(), purchaseLineId: purchaseLineId.toUpperCase(), batchNumber: ' 合成-復核  ' };
  const original = { path: 'receipt-approvals', body }, frozen = JSON.stringify(original);
  // Deliberately sorted literal, independent of the application sorting helper.
  const canonical = JSON.stringify({
    actorId: 'actor', commandId, expectedRevision: 7, kind: 'RECEIPT_APPROVAL', payload: approved,
    payloadVersion: 2, resultVersion: 2, storeId: 'store', tenantId: 'tenant',
  });
  const expected = createHash('sha256').update(canonical).digest('hex');
  expect(await stockPayloadHash(scope, original)).toBe(expected);
  expect(JSON.stringify(original)).toBe(frozen);
  for (const key of ['actorId', 'storeId', 'tenantId'])
    expect(await stockPayloadHash({ ...scope, [key]: 'other' }, original)).not.toBe(expected);
  for (const change of [{ unitCost: '1.01' }, { lineRevision: 8 }, { commandId: randomUUID() }, { sourceRevision: 'new' }])
    expect(await stockPayloadHash(scope, { ...original, body: { ...body, ...change } })).not.toBe(expected);
});

it.each(stockActions)('sends the exact frozen %s body only on explicit POST and accepts a restricted GET receipt', async action => {
  const original = saved(action), expectedId = action === 'return-dispositions' ? movementId : id;
  get.mockResolvedValueOnce(reply(await read(action)));
  expect(await lookupStockPost(scope, original)).toEqual({ status: 'SUCCEEDED', id: expectedId });
  expect(get).toHaveBeenCalledWith('/inventory/operations/commands/' + commandId, { timeout: 15000, params: { action } });
  expect(post).not.toHaveBeenCalled();
  post.mockResolvedValueOnce(reply({ commandId, ...fixtures[action][1] }));
  expect(await sendStockPost(original)).toBe(expectedId);
  expect(post).toHaveBeenCalledWith('/inventory/operations/' + action, original.body, { timeout: 15000, _retry: true });
  expect(post).toHaveBeenCalledTimes(1);
});

it.each([202, 204])('never confirms a matching receipt on HTTP %i, even with the exact digest', async status => {
  const original = saved('deliveries'), before = JSON.stringify(original);
  get.mockResolvedValueOnce({ ...reply(await read('deliveries')), status });
  expect(await lookupStockPost(scope, original)).toEqual({ status: 'UNKNOWN' });
  expect(get).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
  post.mockResolvedValueOnce({ ...reply({ commandId, ...fixtures.deliveries[1] }), status });
  await expect(sendStockPost(original)).rejects.toThrow();
  expect(post).toHaveBeenCalledTimes(1);
  expect(post).toHaveBeenCalledWith('/inventory/operations/deliveries', original.body, { timeout: 15000, _retry: true });
  expect(get).toHaveBeenCalledTimes(1);
  expect(JSON.stringify(original)).toBe(before);
});

it('rejects mixed versions and contradictory success without retrying or accepting the receipt', async () => {
  const original = saved('deliveries');
  const queried = reply(await read('deliveries')).data;
  const posted = reply({ commandId, ...fixtures.deliveries[1] }).data;
  for (const patch of [{ version: 99 }, { error: { code: 'NOT_FOUND' } }]) {
    get.mockResolvedValueOnce({ status: 200, data: { ...queried, ...patch } });
    expect(await lookupStockPost(scope, original)).toEqual({ status: 'UNKNOWN' });
    post.mockResolvedValueOnce({ status: 200, data: { ...posted, ...patch } });
    await expect(sendStockPost(original)).rejects.toThrow();
  }
  expect(get).toHaveBeenCalledTimes(2);
  expect(post).toHaveBeenCalledTimes(2);
});

it('rejects unsupported, conflicting or malformed frozen intents before either HTTP method', async () => {
  const original = saved('deliveries');
  for (const invalid of [{ ...original, path: 'arbitrary' }, { ...original, conflict: true as const },
    { ...original, body: { ...original.body, actorId: id } }, { ...original, body: { commandId } }]) {
    expect(canReadStockPost(invalid)).toBe(false);
    expect(await lookupStockPost(scope, invalid)).toEqual({ status: 'UNKNOWN' });
    await expect(sendStockPost(invalid)).rejects.toThrow();
  }
  expect(get).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});
it('never falls back to POST for an old route, malformed receipt, denied read, failed digest or conflicting identifiers', async () => {
  const original = saved('deliveries'), data = await read('deliveries');
  for (const patch of [{ status: 'PENDING' }, { payloadVersion: 3 }, { resultVersion: 1 }, { result: { ...data.result, unitCost: '1' } },
    { result: { ...data.result, movementId: 'invalid' } }, { expectedRevision: 2 }, { result: fixtures.returns[1] }]) {
    get.mockResolvedValueOnce(reply({ ...data, ...patch }));
    expect(await lookupStockPost(scope, original)).toEqual({ status: 'UNKNOWN' });
  }
  for (const patch of [{ commandId: randomUUID() }, { payloadHash: '0'.repeat(64) }, { result: { ...data.result, approvalId: randomUUID() } }]) {
    get.mockResolvedValueOnce(reply({ ...data, ...patch }));
    expect(await lookupStockPost(scope, original)).toEqual({ status: 'CONFLICT' });
  }
  get.mockResolvedValueOnce(reply(data));
  expect(await lookupStockPost({ ...scope, actorId: 'other' }, original)).toEqual({ status: 'CONFLICT' });
  get.mockRejectedValueOnce(rejected(403, 'FORBIDDEN')).mockRejectedValueOnce(rejected(404, 'NOT_FOUND'));
  expect(await lookupStockPost(scope, original)).toEqual({ status: 'DENIED' });
  expect(await lookupStockPost(scope, original)).toEqual({ status: 'UNKNOWN' });
  vi.stubGlobal('crypto', {});
  get.mockResolvedValueOnce(reply(data));
  expect(await lookupStockPost(scope, original)).toEqual({ status: 'UNKNOWN' });
  expect(post).not.toHaveBeenCalled();
});
it('requires the projected receipt to identify the approved line or original return even with a matching digest', async () => {
  for (const action of ['receipt-approvals', 'return-releases', 'return-dispositions'] as const) {
    const correct = await read(action);
    const patch = action === 'receipt-approvals' ? { purchaseLineId: id } : { returnId: id };
    get.mockResolvedValueOnce(reply({ ...correct, result: { ...correct.result, ...patch } }));
    expect(await lookupStockPost(scope, saved(action))).toEqual({ status: 'CONFLICT' });
  }
  const data = await read('return-dispositions');
  for (const patch of [{ quantity: 2 }, { outcome: 'SCRAPPED' }]) {
    get.mockResolvedValueOnce(reply({ ...data, result: { ...data.result, ...patch } }));
    expect(await lookupStockPost(scope, saved('return-dispositions'))).toEqual({ status: 'CONFLICT' });
  }
});
it('uses reviewed rejection codes, never raw text, and retains a lost response after a denied replay or malformed v2 error', () => {
  const intent = freezePost(key, stockActions, 'deliveries', { approvalId });
  const raw = sessionStorage.getItem(key);
  for (const error of [rejected(404, 'NOT_FOUND'), rejected(409, 'UNKNOWN'), rejected(409, 'CONFLICT', {}),
    rejected(403, 'FORBIDDEN', describeCheckoutFailure(400, 'mismatch')), rejected(400, 'VALIDATION_FAILED', null)]) {
    expect(stockPostFailure(key, intent, false, error)).toContain('UNKNOWN');
    expect(sessionStorage.getItem(key)).toBe(raw);
  }
  expect(stockPostFailure(key, intent, true, rejected(403, 'FORBIDDEN'))).toContain('DENIED');
  expect(sessionStorage.getItem(key)).toBe(raw);
  const message = stockPostFailure(key, intent, true, rejected(409, 'RECEIPT_SOURCE_SCOPE_UNKNOWN'));
  expect(message).toContain('原門店');
  expect(message).not.toContain('private');
  expect(sessionStorage.getItem(key)).toBeNull();
});
it('never marks a different pending intent and preserves an exact conflict through reload', () => {
  const intent = freezePost(key, stockActions, 'deliveries', { approvalId });
  expect(keepStockPost(key, saved('deliveries'), 'CONFLICT')).toContain('UNKNOWN');
  expect(readPendingPost(key, stockActions)).toEqual(intent);
  expect(keepStockPost(key, intent, 'CONFLICT')).toContain('CONFLICT');
  expect(readPendingPost(key, stockActions)).toEqual({ ...intent, conflict: true });
});

it('never reinterprets a future local envelope as a legacy intent', () => {
  const original = JSON.stringify({ ...saved('deliveries'), version: 3 });
  sessionStorage.setItem(key, original);
  expect(() => readStockPost(key)).toThrow('命令版本不相容');
  expect(sessionStorage.getItem(key)).toBe(original);
});
it.each([false, true])('keeps a saved intent if error projection would drop another version or data, replay=%s', replay => {
  const intent = freezePost(key, stockActions, 'deliveries', { approvalId });
  const before = sessionStorage.getItem(key);
  const status = replay ? 409 : 400;
  const error = { code: replay ? 'RECEIPT_PACKAGE_MISMATCH' : 'VALIDATION_FAILED', message: 'fixture' };
  for (const fields of [
    { error, schemaVersion: 99 }, { error, data: {} }, { error: { ...error, payloadVersion: 2 } },
    { error: { ...error, data: {} } },
    { error: { ...error, command: { ...describeCheckoutFailure(status, 'test'), version: 99 } } },
  ]) {
    const rejected = { response: { status, data: { success: false, ...fields } } };
    expect(stockPostFailure(key, intent, replay, rejected)).toContain('UNKNOWN');
    expect(sessionStorage.getItem(key)).toBe(before);
  }
});
