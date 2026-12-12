import { randomUUID } from 'node:crypto';
import express from 'express';
import request from 'supertest';
import { describe, expect, it, vi } from 'vitest';
import {
  activeRecoveryRuntime, assertDatabaseWriteOpen, assertRecoveryWritesAllowed, prepareRecoveryRuntime,
  recoveryHttpBoundary, requireHeldReceiptScope,
} from '../runtime-hold';

const generation = 'a'.repeat(64);
const marker = `pharmacy-recovery-hold:v1:${generation}`;
const now = Date.parse('2026-12-03T16:30:00.000Z');
const scope = {tenantId:randomUUID(), storeId:randomUUID(), actorId:randomUUID()};
const fullConfig = {
  PHARMACY_RECOVERY_GENERATION:generation,
  PHARMACY_RECOVERY_READ_GRANTS:JSON.stringify({
    generation, expiresAt:new Date(now+600_000).toISOString(), grants:[{...scope,kinds:['POS_CHECKOUT']}],
  }),
};
function db(stamp: string | null, restricted = true) {
  return {$queryRaw:vi.fn().mockResolvedValueOnce([{marker:stamp}]).mockResolvedValueOnce([{restricted}])};
}

describe('runtime recovery intake', () => {
  it.each([null,'Previously installed application database'])('preserves ordinary unconfigured startup with comment %s', async (stamp) => {
    const client=db(stamp);
    await expect(prepareRecoveryRuntime(client, {})).resolves.toBe(activeRecoveryRuntime);
    expect(client.$queryRaw).toHaveBeenCalledTimes(1);
    expect(() => assertRecoveryWritesAllowed(activeRecoveryRuntime)).not.toThrow();
  });

  it.each([
    [marker, {}], [null, {PHARMACY_RECOVERY_READ_GRANTS:'[]'}], [null, {PHARMACY_RECOVERY_GENERATION:generation}],
    [marker,{PHARMACY_RECOVERY_GENERATION:''}], [marker,{PHARMACY_RECOVERY_GENERATION:'b'.repeat(64)}],
    [`pharmacy-recovery-hold:v0:${generation}`, {PHARMACY_RECOVERY_GENERATION:generation}],
    [marker,{...fullConfig,PHARMACY_RECOVERY_READ_GRANTS:'[]'}],
  ] as const)('denies marked, partial, or incompatible bootstrap %s', async (stamp, config) => {
    await expect(prepareRecoveryRuntime(db(stamp), config, now)).rejects.toThrow('RECOVERY_RUNTIME_CONFIGURATION_INVALID');
  });

  it('requires a true restricted database role; unavailable probes do not fall back to ACTIVE', async () => {
    await expect(prepareRecoveryRuntime(db(marker,false), fullConfig, now)).rejects.toThrow('RECOVERY_RUNTIME_READ_ROLE_REQUIRED');
    await expect(prepareRecoveryRuntime({$queryRaw:vi.fn().mockRejectedValue(new Error('offline'))},{})).rejects.toThrow('offline');
  });

  it('allocates no read authority when the separate grants are absent', async () => {
    const runtime=await prepareRecoveryRuntime(db(marker),{PHARMACY_RECOVERY_GENERATION:generation});
    expect(runtime.mode).toBe('RECOVERY_HOLD');
    expect(() => assertRecoveryWritesAllowed(runtime)).toThrow();
    expect(() => requireHeldReceiptScope(runtime,scope,'POS_CHECKOUT',now)).toThrow();
  });

  it('holds a bounded immutable external scope and does not authorize cross-actor/store/tenant, other kinds or expired grants', async () => {
    const runtime=await prepareRecoveryRuntime(db(marker),fullConfig,now);
    expect(Object.isFrozen(runtime)).toBe(true);
    if (runtime.mode !== 'RECOVERY_HOLD') throw new Error('Expected hold');
    expect(Object.isFrozen(runtime.grants[0].kinds)).toBe(true);
    expect(() => requireHeldReceiptScope(runtime,scope,'POS_CHECKOUT',now)).not.toThrow();
    expect(() => requireHeldReceiptScope(runtime,scope,'SALE_REFUND',now)).toThrow();
    for(const dimension of ['tenantId','storeId','actorId'] as const) {
      expect(() => requireHeldReceiptScope(runtime,{...scope,[dimension]:randomUUID()},'POS_CHECKOUT',now)).toThrow();
    }
    expect(() => requireHeldReceiptScope(runtime,scope,'POS_CHECKOUT',now+600_000)).toThrow();
    expect(() => requireHeldReceiptScope(runtime,scope,'POS_CHECKOUT',Number.NaN)).toThrow();
    await expect(prepareRecoveryRuntime(db(marker),fullConfig,now-400_000)).rejects.toThrow();
    await expect(prepareRecoveryRuntime(db(marker),fullConfig,now+600_000)).rejects.toThrow();
  });

  it('re-checks a database marker on late work entry without granting fallback', async () => {
    await expect(assertDatabaseWriteOpen(db(null))).resolves.toBeUndefined();
    await expect(assertDatabaseWriteOpen(db(marker))).rejects.toMatchObject({statusCode:503,errorCode:'RECOVERY_HOLD'});
    await expect(assertDatabaseWriteOpen({$queryRaw:vi.fn().mockRejectedValue(new Error('offline'))}))
      .rejects.toMatchObject({statusCode:503,errorCode:'RECOVERY_HOLD'});
  });
});

describe('HTTP hold boundary', () => {
  it('keeps liveness, refuses write readiness, and only passes canonical V2 routes to their own auth', async () => {
    const app=express(), downstream=vi.fn();
    const runtime=await prepareRecoveryRuntime(db(marker),fullConfig,now);
    app.use(recoveryHttpBoundary(runtime));
    app.get('/health', (_req,res) => { res.json({status:'ok'}); });
    app.use((_req,res) => { downstream(res.locals.recoveryRuntime);res.status(401).json({error:'existing auth'}); });
    const id=randomUUID(), checkout=`/api/v1/admin/pos/package-checkouts/${id}`, refund=`/api/v1/admin/pos/refund-commands/${id}`;
    const client=request(app);
    await client.get('/health').expect(200);
    await client.get('/ready').expect(503,{status:'not_ready',code:'RECOVERY_HOLD'});
    for(const url of [checkout,refund,checkout.replace('package-', 'reserved-')]) await client.get(url).expect(401).expect('Cache-Control','no-store');
    for(const url of [checkout+'/',checkout+'?other=1',checkout.toUpperCase(), '/api/v1/admin/pos/checkout-commands/'+id,
      '/api/v1/admin/auth/me','/api/v1/admin/pos/receipt/'+id,'/api/v1/admin/pos/orders/today']) await client.get(url).expect(503);
    await client.head(checkout).expect(503);
    const blocked=await client.post('/api/v1/admin/pos/checkout').type('json').send('{malformed').expect(503);
    expect(blocked.body.error.command).toMatchObject({code:'UNKNOWN',outcomeStatus:'UNKNOWN',retryability:'QUERY_SAME_COMMAND'});
    expect(downstream).toHaveBeenCalledTimes(3);
    expect(downstream).toHaveBeenCalledWith(runtime);
  });
});
