import { createHash, randomUUID } from 'node:crypto';
import { beforeEach, expect, it, vi } from 'vitest';
import { AppError } from '../lib/errors';
import {
  executeScopedCommand, readScopedCommand, scopedCommandIdentity, type CommandResultAssertion,
} from '../platform/commands/unit-of-work';

const db = vi.hoisted(() => ({ transaction: vi.fn(), capability: vi.fn() }));
vi.mock('../platform/access/scoped-db', () => ({ withScopedTransaction: db.transaction }));
vi.mock('../platform/access/capabilities', () => ({ requireCapability: db.capability }));

// Keep claimAndPost and the actual transaction retry classifier. Only the
// local persistence methods and grant lookups are replaced.
const checkoutCommand = { createMany: vi.fn(), updateMany: vi.fn(), findFirst: vi.fn() };
const tx = { checkoutCommand };
const scope = { tenantId: 'tenant', storeId: 'store', actorId: 'author' };
const kind = 'RECEIPT_DELIVERY', commandId = randomUUID(), capability = 'create:products', approvalId = randomUUID();
const payload = { approvalId };
const identity = { scope, commandId, kind, expectedRevision: 0, payloadVersion: 2, resultVersion: 2, payload } as const;
const original = { id: randomUUID(), approvalId, movementId: null, revision: 3, purchaseLineId: randomUUID() };
const saved = { ...scopedCommandIdentity(identity), status: 'SUCCEEDED', result: original, orderId: null };
const unknown = new AppError(503, 'original receipt only', 'COMMAND_UNKNOWN');
const calls: string[] = [];
const access = vi.fn();
const origin = { commandId, payloadHash: saved.payloadHash, expectedRevision: 0 };
const assertResult = vi.fn<CommandResultAssertion>();
const options = { ...identity, capability, assertReceiptAccess: access, assertCommandResult: assertResult };
const post = vi.fn();
const lookup = () => readScopedCommand(scope, kind, commandId, capability, access, undefined, assertResult);

beforeEach(() => {
  vi.resetAllMocks();
  calls.length = 0;
  db.transaction.mockImplementation(async (_scope, run) => run(tx));
  db.capability.mockImplementation(async () => { calls.push('grant'); });
  access.mockImplementation(async () => { calls.push('office'); });
  assertResult.mockImplementation(async () => { calls.push('fact'); });
  checkoutCommand.createMany.mockResolvedValue({ count: 0 });
  checkoutCommand.findFirst.mockResolvedValue(saved);
  checkoutCommand.updateMany.mockResolvedValue({ count: 1 });
});

it('does not put a callback, link or grant in the v2 canonical payload', () => {
  const bytes = JSON.stringify({ actorId: scope.actorId, commandId, expectedRevision: 0, kind, payload,
    payloadVersion: 2, resultVersion: 2, storeId: scope.storeId, tenantId: scope.tenantId });
  expect(scopedCommandIdentity(options).payloadHash).toBe(createHash('sha256').update(bytes).digest('hex'));
});

it('checks the posted result in the same transaction, then current grants, domain and beforeCommit', async () => {
  checkoutCommand.createMany.mockResolvedValueOnce({ count: 1 });
  const out = await executeScopedCommand({ ...options, orderLink: () => original.id }, async (inner, beforeCommit, payloadHash) => {
    expect(inner).toBe(tx);
    expect(payloadHash).toBe(origin.payloadHash);
    calls.push('posting');
    beforeCommit(() => { calls.push('beforeCommit'); });
    return original;
  });
  expect(calls).toEqual(['grant', 'grant', 'office', 'posting', 'fact', 'grant', 'office', 'beforeCommit']);
  expect(assertResult).toHaveBeenCalledWith(tx, scope, original, original.id, origin);
  expect(out.result).toBe(original);
  expect(checkoutCommand.updateMany).toHaveBeenCalledTimes(1);
  expect(db.transaction).toHaveBeenCalledTimes(1);
});

it('validates the saved result once on replay without reposting, reserializing or enabling a second key', async () => {
  const replay = await executeScopedCommand(options, post);
  expect(replay.result).toBe(original);
  expect(calls).toEqual(['grant', 'grant', 'office', 'fact', 'grant', 'office']);
  expect(assertResult).toHaveBeenCalledWith(tx, scope, original, null, origin);
  expect(assertResult).toHaveBeenCalledTimes(1);
  expect(post).not.toHaveBeenCalled();
  expect(checkoutCommand.updateMany).not.toHaveBeenCalled();
});

it('binds reads to the digest on this exact command row', async () => {
  const changed = { ...origin, payloadHash: '9'.repeat(64) };
  checkoutCommand.findFirst.mockResolvedValueOnce({ ...saved, ...changed });
  await lookup();
  expect(assertResult).toHaveBeenCalledWith(tx, scope, original, null, changed);
  expect(post).not.toHaveBeenCalled();
});

it('preserves a conflicting payload and the synchronous order link check ahead of the facts', async () => {
  await expect(executeScopedCommand({ ...options, payload: { approvalId: randomUUID() } }, post))
    .rejects.toMatchObject({ statusCode: 409, errorCode: 'COMMAND_PAYLOAD_CONFLICT' });
  await expect(executeScopedCommand({ ...options, orderLink: () => original.id }, post)).rejects.toMatchObject({ errorCode: 'COMMAND_UNKNOWN' });
  await expect(readScopedCommand(scope, kind, commandId, capability, access,
    { expectedRevision: 0, orderLink: () => original.id }, assertResult)).resolves.toEqual({ commandId, status: 'UNKNOWN' });
  await expect(readScopedCommand(scope, kind, commandId, capability, access,
    { expectedRevision: 0, orderLink: () => { throw unknown; } }, assertResult)).rejects.toBe(unknown);
  expect(assertResult).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});

it('does not retry or reach beforeCommit when an in-transaction assertion fails', async () => {
  const before = vi.fn();
  checkoutCommand.createMany.mockResolvedValueOnce({ count: 1 });
  assertResult.mockRejectedValue(unknown);
  await expect(executeScopedCommand(options, async (_tx, beforeCommit) => {
    beforeCommit(before);
    return original;
  })).rejects.toBe(unknown);
  expect(before).not.toHaveBeenCalled();
  expect(db.transaction).toHaveBeenCalledTimes(1);
  await expect(executeScopedCommand(options, post)).rejects.toBe(unknown);
  expect(post).not.toHaveBeenCalled();
  expect(db.transaction).toHaveBeenCalledTimes(2);
});

it('only maps domain UNKNOWN into a non-disclosing read result, never a denial or technical failure', async () => {
  assertResult.mockRejectedValueOnce(unknown);
  await expect(lookup()).resolves.toEqual({ commandId, status: 'UNKNOWN' });
  expect(calls).toEqual(['grant', 'office', 'grant', 'office']);
  for (const error of [new AppError(403, 'denied'), new AppError(503, 'other'), new Error('storage unavailable')]) {
    assertResult.mockRejectedValueOnce(error);
    await expect(lookup()).rejects.toBe(error);
  }
  expect(checkoutCommand.createMany).not.toHaveBeenCalled();
  expect(checkoutCommand.updateMany).not.toHaveBeenCalled();
});

it.each(['GET', 'replay'])('refuses a grant revoked during fact verification on %s', async mode => {
  assertResult.mockImplementationOnce(async () => {
    db.capability.mockRejectedValueOnce(new AppError(403, 'revoked'));
  });
  await expect(mode === 'GET' ? lookup() : executeScopedCommand(options, post)).rejects.toMatchObject({ statusCode: 403 });
  expect(post).not.toHaveBeenCalled();
});

it('retains the original JSON and the existing call signature when no result check is supplied', async () => {
  const result = await readScopedCommand(scope, kind, commandId, capability);
  expect(result.status).toBe('SUCCEEDED');
  if (result.status === 'SUCCEEDED') expect(result.result).toBe(original);
  const replay = await executeScopedCommand({ ...identity, capability }, post);
  expect(replay.result).toBe(original);
  expect(assertResult).not.toHaveBeenCalled();
  expect(post).not.toHaveBeenCalled();
});
