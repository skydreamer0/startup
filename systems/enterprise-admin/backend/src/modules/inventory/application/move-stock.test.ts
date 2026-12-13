import { randomUUID } from 'node:crypto';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { tenantContext } from '../../../lib/tenant.context';
import { moveStock, readStockMove } from './move-stock';

const dependencies = vi.hoisted(() => ({ run: vi.fn(), grants: vi.fn(), bins: vi.fn() }));
vi.mock('../../../platform/access/scoped-db', () => ({ withScopedTransaction: dependencies.run }));
vi.mock('../../../platform/access/capabilities', () => ({ requireCapability: dependencies.grants }));
vi.mock('../../../lib/eligible-stock', () => ({ activeLocationIds: dependencies.bins }));

const context = { tenantId: randomUUID(), storeId: randomUUID(), actorId: randomUUID(), plan: 'pro' };
const move = { commandId: randomUUID(), productId: randomUUID(), batchId: randomUUID(),
  fromLocationId: randomUUID(), toLocationId: randomUUID(), quantity: 3, reason: '藥櫃內移位' };
const submit = (changes: object = {}) => tenantContext.run(context, () => moveStock({ ...move, ...changes }));
const lookup = () => tenantContext.run(context, () => readStockMove(move.commandId));

type Row = Record<string, unknown>;
// Only an in-memory command-boundary check. Concurrency, transaction rollback,
// role and valuation assertions belong to the separate native PostgreSQL tests.
function fixture() {
  let command: Row | null = null;
  const movements: Row[] = [], entries: Row[] = [];
  const bins = new Map<string, { id: string; quantity: number; reserved: number }>([[move.fromLocationId, { id: 'source', quantity: 5, reserved: 2 }]]);
  const matches = (where: { AND: { OR: Row[] }[] }) => movements.filter(row =>
    where.AND.every(group => group.OR.some(option => Object.entries(option).every(([key, value]) => row[key] === value))));
  const tx = {
    $queryRaw: vi.fn(async (template: TemplateStringsArray) => {
      const sql = template.join('?');
      if (sql.includes('set_config')) return [];
      if (sql.includes('FROM products')) return [{ id: move.productId }];
      if (sql.includes('FOR SHARE')) return [{ quantity: 5, expiryDate: new Date('2030-02-01T16:00:00.000Z') }];
      throw new Error('unexpected query');
    }),
    checkoutCommand: {
      createMany: async ({ data }: { data: Row }) => {
        if (command) return { count: 0 };
        command = { ...data, status: 'PENDING', orderId: null };
        return { count: 1 };
      },
      findFirst: async () => command,
      updateMany: async ({ data }: { data: Row }) => {
        command = { ...command, ...data, orderId: data.orderId ?? null };
        return { count: 1 };
      },
    },
    inventoryTransaction: {
      findFirst: async ({ where }: { where: Parameters<typeof matches>[0] }) => matches(where)[0] ?? null,
      findMany: async ({ where }: { where: Parameters<typeof matches>[0] }) => matches(where),
      create: async ({ data }: { data: Row }) => {
        movements.push({ ...data, reversalOf: null, writerGeneration: 2, costPriceAtReceipt: null });
      },
    },
    stockEntry: {
      createMany: async ({ data }: { data: Row[] }) => { entries.push(...data); },
      findMany: async () => entries,
    },
    stockBalance: {
      aggregate: async () => ({ _sum: { quantity: [...bins.values()].reduce((n, b) => n + b.quantity, 0) } }),
      findFirst: async ({ where }: { where: { stockLocationId: string } }) => bins.get(where.stockLocationId) ?? null,
      create: async ({ data }: { data: { stockLocationId: string; quantity: number; reserved: number } }) => {
        bins.set(data.stockLocationId, { id: 'destination', quantity: data.quantity, reserved: data.reserved });
      },
      updateMany: async ({ where, data }: { where: { stockLocationId: string }; data: { quantity: number } }) => {
        bins.get(where.stockLocationId)!.quantity = data.quantity;
        return { count: 1 };
      },
    },
  };
  dependencies.run.mockImplementation((_scope: unknown, work: (scope: unknown) => unknown) => work(tx));
  dependencies.bins.mockResolvedValue(new Set([move.fromLocationId, move.toLocationId]));
  const locked = () => tx.$queryRaw.mock.calls.some(([sql]) => sql.join('?').includes('FROM products'));
  return { locked, get command() { return command; }, forget: () => { command = null; }, movements, entries, bins };
}

describe('same-store move command', () => {
  beforeEach(() => {
    vi.resetAllMocks();
    vi.useFakeTimers({ toFake: ['Date'] });
    vi.setSystemTime(new Date('2030-02-01T15:59:59.500Z'));
  });
  afterEach(() => { vi.useRealTimers(); });

  it.each([{ quantity: 0 }, { quantity: -1 }, { quantity: 1.5 }, { quantity: 2_147_483_648 },
    { reason: ' ' }, { disposition: 'RELEASED' }, { storeId: context.storeId }, { toLocationId: move.fromLocationId },
    { fromLocationId: null }, { commandId: 'x' }])('rejects incomplete or ambiguous requests before posting', async change => {
    await expect(submit(change)).rejects.toMatchObject({ statusCode: 400 });
    expect(dependencies.run).not.toHaveBeenCalled();
  });

  it('moves only unreserved stock and returns the same result after later activity', async () => {
    const f = fixture();
    const { productId, batchId, fromLocationId, toLocationId, quantity, commandId } = move;
    const posted = await submit();
    expect(posted).toEqual({ commandId, status: 'SUCCEEDED', resultVersion: 2, result: {
      movementId: f.movements[0].id, productId, batchId, fromLocationId, toLocationId, quantity,
    } });
    expect(f.bins.get(fromLocationId)).toMatchObject({ quantity: 2, reserved: 2 });
    expect(f.bins.get(toLocationId)).toMatchObject({ quantity: 3, reserved: 0 });
    expect(f.entries.map(e => e.delta)).toEqual([-3, 3]);
    expect(f.movements[0]).toMatchObject({ type: 'LOCATION_TRANSFER', sourceRevision: f.command?.payloadHash,
      sourceType: 'STOCK_MOVE', stockLocationId: fromLocationId, referenceId: toLocationId });
    expect(new Set(dependencies.grants.mock.calls.map(args => args[2]))).toEqual(new Set(['read:products','update:products']));
    f.bins.clear();
    vi.advanceTimersByTime(1200);
    await expect(lookup()).resolves.toEqual(posted);
    await expect(submit({ reason: '  ' + move.reason + ' ' })).resolves.toEqual(posted);
    await expect(submit({ quantity: 1 })).rejects.toMatchObject({ statusCode: 409 });
    expect(f.movements).toHaveLength(1);
  });

  it('leaves occupied stock in the source bin', async () => {
    const f = fixture();
    await expect(submit({ quantity: 4 })).rejects.toMatchObject({ statusCode: 409 });
    expect(f.movements).toHaveLength(0);
    expect(f.bins.size).toBe(1);
  });

  it('rejects archived bins before debiting either side', async () => {
    const f = fixture();
    dependencies.bins.mockResolvedValueOnce(new Set([move.fromLocationId]));
    await expect(submit()).rejects.toMatchObject({ statusCode: 404 });
    expect(f.entries).toHaveLength(0);
  });

  it('rechecks access after the product lock before listing active bins', async () => {
    const f = fixture();
    dependencies.grants.mockImplementation(async () => {
      if (f.locked()) throw Object.assign(new Error('store access denied'), { statusCode: 403 });
    });
    await expect(submit()).rejects.toMatchObject({ statusCode: 403 });
    expect(dependencies.bins).not.toHaveBeenCalled();
    expect(f.movements).toHaveLength(0);
  });

  it('rechecks the Taipei date after the final permission wait', async () => {
    const f = fixture();
    dependencies.grants.mockImplementation(async () => {
      if (f.command?.status === 'SUCCEEDED') vi.advanceTimersByTime(1200);
    });
    await expect(submit()).rejects.toMatchObject({ statusCode: 409 });
  });

  it.each(['leg','duplicate','lot','cost','reason','hash','order','actor','receipt','orphan','source-only','extra-move','wrong-key'])(
    'refuses to replay damaged posting evidence (%s)', async damage => {
      const f = fixture();
      await submit();
      if (damage === 'leg') f.entries.pop();
      if (damage === 'duplicate') f.entries.push(f.entries[0]);
      if (damage === 'lot') f.entries[0].batchId = randomUUID();
      if (damage === 'cost') f.movements[0].costPriceAtReceipt = 10;
      if (damage === 'reason') f.movements[0].reason = f.movements[0].notes = 'different';
      if (damage === 'hash') f.command!.payloadHash = '0'.repeat(64);
      if (damage === 'order') f.command!.orderId = randomUUID();
      if (damage === 'actor') f.movements[0].actorId = randomUUID();
      if (damage === 'receipt') (f.command!.result as Row).quantity = 1;
      if (damage === 'orphan') f.forget();
      if (damage === 'wrong-key') f.movements[0].commandId = randomUUID();
      if (damage === 'extra-move') f.movements.push({ ...f.movements[0], id: randomUUID(), commandId: null });
      if (damage === 'source-only') { f.movements[0].commandId = null; f.forget(); }
      await expect(lookup()).resolves.toEqual({ commandId: move.commandId, status: 'UNKNOWN' });
      await expect(submit()).rejects.toMatchObject({ statusCode: 503, errorCode: 'COMMAND_UNKNOWN' });
      expect(f.movements).toHaveLength(damage === 'extra-move' ? 2 : 1);
    });
});
