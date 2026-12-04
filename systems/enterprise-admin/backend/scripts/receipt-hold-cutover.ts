import assert from 'node:assert/strict';
import { fork } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import type { PrismaClient } from '@prisma/client';
import type { RequestScope } from '../src/platform/access/request-context';
import { withScopedTransaction } from '../src/platform/access/scoped-db';
import { claimReceipt, indexReceipt, renewReceiptLease } from '../src/platform/jobs/receipt-index';

async function waitFor(check: () => Promise<boolean>, what: string) {
  const end = Date.now() + 4000;
  do { if (await check()) return; await delay(15); } while (Date.now() < end);
  throw Error('Did not observe '+what);
}
function worker(scope: RequestScope) {
  const proc = fork(require.resolve('../src/worker.ts'), [], {
    execArgv:['--import','tsx'], stdio:['ignore','ignore','ignore','ipc'],
    env:{...process.env, PHARMACY_WORKER_ACTOR:scope.actorId, PHARMACY_WORKER_STORE:scope.storeId, PHARMACY_WORKER_TENANT:scope.tenantId},
  });
  const timer = setTimeout(() => proc.kill('SIGKILL'), 10000); // a killed process FAILS the exit check
  return once(proc,'exit').finally(() => clearTimeout(timer));
}

// Called only after receipt-outbox-fixture verifies its private, freshly created DB and roles.
// This owner protocol is an isolated test contract, NOT a production hold command.
export async function verifyReceiptCutover(db:PrismaClient, scope:RequestScope, add:(label:string)=>Promise<{id:string}>) {
  const live = await add('hold-live');
  const claim = await claimReceipt(scope,120000);
  assert.ok(claim.status==='CLAIMED'); assert.equal(claim.lease.eventId,live.id);
  const poison = await add('hold-expired');
  for (let fence=1; fence<=5; fence++) {
    const task = await claimReceipt(scope, 4);
    assert.ok(task.status==='CLAIMED'); assert.equal(task.lease.eventId,poison.id); assert.equal(task.lease.fence,fence);
    await db.$queryRaw`SELECT 1 FROM pg_sleep(GREATEST(0.0,(SELECT EXTRACT(EPOCH FROM lease_until-clock_timestamp())::float8
      FROM receipt_posted_events WHERE event_id=${poison.id}))+0.005)`;
  }
  const next = await add('hold-ready');
  const snapshot = () => db.$queryRaw`SELECT e.event_id,e.state,e.fence,e.lease_owner,e.lease_until::text AS deadline,
      EXISTS(SELECT 1 FROM receipt_posted_index i WHERE i.event_id=e.event_id) AS projected
      FROM receipt_posted_events e WHERE e.tenant_id=${scope.tenantId} ORDER BY e.event_id`;
  const original = () => withScopedTransaction(scope, tx => tx.$queryRaw`
    SELECT c.command_id,c.payload_hash,c.result FROM checkout_commands c
    JOIN receipt_posted_events e ON c.command_id=e.command_id AND c.tenant_id=e.tenant_id
    WHERE e.event_id=${live.id}`);
  const receipts = await original();
  assert.ok(Array.isArray(receipts) && receipts.length===1 && receipts[0].result);

  // Keep a real runtime renewal inside its write transaction deterministically, via an isolated test trigger.
  await db.$executeRaw`CREATE FUNCTION qa_hold_pause_renew() RETURNS trigger LANGUAGE plpgsql AS $$
    BEGIN PERFORM pg_advisory_xact_lock_shared(19125,937); RETURN NEW; END $$`;
  await db.$executeRaw`CREATE TRIGGER qa_hold_pause BEFORE UPDATE ON receipt_posted_events
    FOR EACH ROW EXECUTE FUNCTION qa_hold_pause_renew()`;
  let active!: ReturnType<typeof renewReceiptLease>;
  try {
    await db.$transaction(async blocker => {
      await blocker.$queryRaw`SELECT 1 FROM pg_advisory_xact_lock(19125,937)`;
      active = renewReceiptLease(scope,claim.lease,120000); active.catch(()=>{}); // joined below
      await waitFor(async()=> (await db.$queryRaw<{waiting:boolean}[]>`SELECT EXISTS(
        SELECT 1 FROM pg_locks WHERE locktype='advisory' AND classid=19125 AND objid=937 AND NOT granted
      ) AS waiting`)[0].waiting,'in-flight renewal');
      await assert.rejects(db.$transaction(async owner=>{
        await owner.$executeRaw`LOCK TABLE public.receipt_posted_events IN ACCESS EXCLUSIVE MODE NOWAIT`;
        await owner.$executeRaw`COMMENT ON DATABASE ar13_test IS 'pharmacy-recovery-hold:v1:0000000000000000000000000000000000000000000000000000000000000000'`;
      }), (e:unknown)=> !!e && typeof e==='object' && 'meta' in e && (e.meta as {code?:string})?.code==='55P03');
    });
    assert.equal(await active,true);
  } finally {
    if(active) await active.catch(()=>{});
    await db.$executeRaw`DROP TRIGGER qa_hold_pause ON receipt_posted_events`;
    await db.$executeRaw`DROP FUNCTION qa_hold_pause_renew()`;
  }
  assert.equal((await db.$queryRaw<{marker:string|null}[]>`SELECT shobj_description(oid,'pg_database') AS marker
    FROM pg_database WHERE datname=current_database()`)[0].marker,null);
  console.log('PASS active receipt renewal prevents NOWAIT operator cutover (55P03); no marker created');

  const waitForWorkerLocks = (count: number) => waitFor(async () => (await db.$queryRaw<{n:number}[]>`
    SELECT COUNT(*)::int AS n FROM pg_locks l JOIN pg_stat_activity a ON a.pid=l.pid
    WHERE a.usename='ar13_runtime' AND l.relation='receipt_posted_events'::regclass
      AND NOT l.granted AND l.mode='AccessShareLock'`)[0].n===count,
    count+' distinct restricted sessions waiting at receipt-index barrier');
  const before = await snapshot();
  let gates!: Promise<PromiseSettledResult<unknown>[]>;
  let activeProcess!: ReturnType<typeof worker>;
  // The inverse interleaving: four participants started on the OLD DB state,
  // blocked at the shared lock, then see the NEW marker after the owner commits.
  await db.$transaction(async owner=>{
    await owner.$executeRaw`LOCK TABLE public.receipt_posted_events IN ACCESS EXCLUSIVE MODE NOWAIT`;
    activeProcess = worker(scope);
    gates = Promise.allSettled([claimReceipt(scope),renewReceiptLease(scope,claim.lease,120000),indexReceipt(scope,claim.lease)]);
    await waitForWorkerLocks(4);
    await owner.$executeRaw`COMMENT ON DATABASE ar13_test IS 'pharmacy-recovery-hold:v1:0000000000000000000000000000000000000000000000000000000000000000'`;
  },{timeout:7000});
  for(const result of await gates){
    assert.equal(result.status,'rejected');
    assert.equal(result.reason.statusCode,503); assert.equal(result.reason.errorCode,'RECOVERY_HOLD');
  }
  assert.deepEqual(await activeProcess,[1,null], 'live worker exits rather than backoff/retry in hold');
  assert.deepEqual(await worker(scope),[1,null], 'process started in marked DB refuses work before claim');
  assert.deepEqual(await snapshot(),before); assert.deepEqual(await original(),receipts);
  console.log('PASS coordinated cutover: active claim/DEAD, renewal, index and live process reject; cold start refuses; no queue/projection/receipt change');

  await db.$transaction(async owner=>{
    await owner.$executeRaw`LOCK TABLE public.receipt_posted_events IN ACCESS EXCLUSIVE MODE NOWAIT`;
    await owner.$executeRaw`COMMENT ON DATABASE ar13_test IS NULL`;
  });
  // Revoke only the permission while the runtime call already waits for the lock.
  // No hold marker is present and the membership remains active, so only the late
  // capability recheck can prevent this otherwise valid lease from indexing.
  const grant = await db.rolePermission.findFirstOrThrow({
    where:{roleId:'qa-live-role-'+scope.actorId,permission:{action:'read',resource:'reports'}},
    select:{roleId:true,permissionId:true},
  });
  let afterRevoke!: Promise<PromiseSettledResult<boolean>[]>;
  await db.$transaction(async owner=>{
    await owner.$executeRaw`LOCK TABLE public.receipt_posted_events IN ACCESS EXCLUSIVE MODE NOWAIT`;
    afterRevoke=Promise.allSettled([indexReceipt(scope,claim.lease)]);
    await waitForWorkerLocks(1);
    await owner.rolePermission.delete({where:{roleId_permissionId:grant}});
  },{timeout:7000});
  try {
    const [result]=await afterRevoke;
    assert.equal(result.status,'rejected','revoked read:reports must not permit indexing after waiting');
    assert.equal(result.reason.statusCode,403); assert.equal(result.reason.errorCode,'FORBIDDEN');
    assert.deepEqual(await snapshot(),before);
  } finally {
    await db.rolePermission.create({data:grant});
  }
  console.log('PASS active membership and open marker do not permit indexing after capability-only revocation while blocked');

  // A connection whose isolation is raised before scoped access could otherwise keep a stale
  // transaction snapshot across the cutover barrier. Start a new actual client under that default.
  await db.$executeRaw`ALTER ROLE ar13_runtime IN DATABASE ar13_test SET default_transaction_isolation TO 'repeatable read'`;
  try {
    assert.deepEqual(await worker(scope),[1,null],'worker refuses an unsupported transaction snapshot mode');
    assert.deepEqual(await snapshot(),before);
  } finally {
    await db.$executeRaw`ALTER ROLE ar13_runtime IN DATABASE ar13_test RESET default_transaction_isolation`;
  }
  console.log('PASS fresh client with repeatable-read default exits without mutating the queue');

  assert.equal(await indexReceipt(scope,claim.lease),true); assert.equal(await indexReceipt(scope,claim.lease),false);
  assert.equal((await claimReceipt(scope)).status,'DEAD');
  const ready=await claimReceipt(scope); assert.ok(ready.status==='CLAIMED'); assert.equal(ready.lease.eventId,next.id);
  assert.equal(await indexReceipt(scope,ready.lease),true); assert.equal(await indexReceipt(scope,ready.lease),false);
  assert.deepEqual(await db.$queryRaw`SELECT COUNT(*)::int AS n FROM receipt_posted_index
    WHERE event_id IN (${live.id},${next.id})`,[{n:2}]);
  assert.deepEqual(await db.$queryRaw`SELECT state,fence FROM receipt_posted_events WHERE event_id=${poison.id}`,
    [{state:'DEAD',fence:5}]);
  assert.deepEqual(await original(),receipts); assert.equal((await claimReceipt(scope)).status,'IDLE');
  console.log('PASS resume: exactly one index per healthy event; poisoned event DEAD at fence 5; original scoped receipt unchanged');
}
