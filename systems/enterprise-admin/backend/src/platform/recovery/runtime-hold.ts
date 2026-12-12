import { randomUUID } from 'node:crypto';
import type { Prisma } from '@prisma/client';
import type { RequestHandler } from 'express';
import { AppError } from '../../lib/errors';
import type { RequestScope } from '../access/request-context';
import { describeCheckoutFailure } from '../commands/command-error.generated';

type RecoveryDatabase = Pick<Prisma.TransactionClient, '$queryRaw'>;
type RecoveryConfiguration = Partial<Record<'PHARMACY_RECOVERY_GENERATION' | 'PHARMACY_RECOVERY_READ_GRANTS', string>>;
type HeldKind = 'POS_CHECKOUT' | 'SALE_REFUND';
type HeldGrant = Readonly<RequestScope & {kinds: readonly HeldKind[]}>;
export type RecoveryRuntime = Readonly<{mode:'ACTIVE'} | {
  mode:'RECOVERY_HOLD'; generation:string; grants: readonly HeldGrant[]; grantsExpireAt: number;
}>;

export const activeRecoveryRuntime: RecoveryRuntime = Object.freeze({mode:'ACTIVE'});
const markerPrefix = 'pharmacy-recovery-hold';
const digest = /^[0-9a-f]{64}$/;
const commandId = /^[a-f0-9]{8}-[a-f0-9]{4}-[1-8][a-f0-9]{3}-[89ab][a-f0-9]{3}-[a-f0-9]{12}$/;
const validDigest = (raw: unknown): raw is string => typeof raw === 'string' && raw.length === 64 && digest.test(raw);
const validId = (raw: unknown): raw is string => typeof raw === 'string' && raw.length === 36 && commandId.test(raw);
const denyConfiguration = (): never => { throw new Error('RECOVERY_RUNTIME_CONFIGURATION_INVALID'); };
const generationMarker = (generation: string) => `${markerPrefix}:v1:${generation}`;
const holdError = () => new AppError(503, '已暫停交易，請以同一原案查核，不要重送。', 'RECOVERY_HOLD');

async function readMarker(db: RecoveryDatabase): Promise<string | null> {
  const [row] = await db.$queryRaw<{marker: string | null}[]>`
    SELECT pg_catalog.shobj_description(d.oid, 'pg_database') AS marker
    FROM pg_catalog.pg_database d WHERE d.datname=pg_catalog.current_database()`;
  if (!row || (row.marker !== null && typeof row.marker !== 'string')) throw new Error('RECOVERY_DATABASE_STATE_UNAVAILABLE');
  return row.marker;
}

async function hasRestrictedReadRole(db: RecoveryDatabase): Promise<boolean> {
  const [row] = await db.$queryRaw<{restricted: boolean}[]>`
    SELECT NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb OR r.rolreplication)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_auth_members WHERE member=r.oid)
      AND NOT EXISTS (SELECT FROM pg_catalog.pg_database WHERE datname=pg_catalog.current_database() AND datdba=r.oid)
      AND pg_catalog.current_setting('transaction_read_only') = 'on'
      AND pg_catalog.has_table_privilege('public.checkout_commands', 'SELECT')
      AND NOT pg_catalog.has_database_privilege(pg_catalog.current_database(), 'CREATE,TEMP')
      AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_namespace n WHERE n.nspname <> 'information_schema' AND pg_catalog.left(n.nspname, 3) <> 'pg_'
          AND (n.nspowner=r.oid OR pg_catalog.has_schema_privilege(n.oid, 'CREATE'))
      )
      AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_class c JOIN pg_catalog.pg_namespace n ON n.oid=c.relnamespace
        WHERE n.nspname <> 'information_schema' AND pg_catalog.left(n.nspname, 3) <> 'pg_' AND (
          c.relowner=r.oid OR
          CASE WHEN c.relkind='S' THEN pg_catalog.has_sequence_privilege(c.oid, 'USAGE,UPDATE')
               WHEN c.relkind IN ('r','p','v','m','f') THEN
                 pg_catalog.has_table_privilege(c.oid, 'INSERT,UPDATE,DELETE,TRUNCATE,TRIGGER')
                 OR pg_catalog.has_any_column_privilege(c.oid, 'INSERT,UPDATE')
               ELSE false END
        )
      )
      AND NOT EXISTS (
        SELECT FROM pg_catalog.pg_proc p JOIN pg_catalog.pg_namespace n ON n.oid=p.pronamespace
        WHERE n.nspname <> 'information_schema' AND pg_catalog.left(n.nspname, 3) <> 'pg_'
          AND p.prosecdef AND pg_catalog.has_function_privilege(p.oid, 'EXECUTE')
      ) AS restricted
    FROM pg_catalog.pg_roles r WHERE r.rolname=current_user`;
  return row?.restricted === true;
}

function parseGrants(raw: string | undefined, generation: string, now: number) {
  if (raw === undefined) return {grants: Object.freeze([]) as readonly HeldGrant[], grantsExpireAt: 0};
  if (!raw.length || raw.length > 32768) return denyConfiguration();
  let parsed: unknown;
  try { parsed = JSON.parse(raw); } catch { return denyConfiguration(); }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return denyConfiguration();
  const obj = parsed as Record<string, unknown>;
  if (Object.keys(obj).length !== 3 || obj.generation !== generation ||
      typeof obj.expiresAt !== 'string' || !Array.isArray(obj.grants) || obj.grants.length > 64) return denyConfiguration();
  const grantsExpireAt = Date.parse(obj.expiresAt);
  if (!Number.isFinite(grantsExpireAt) || new Date(grantsExpireAt).toISOString() !== obj.expiresAt ||
      grantsExpireAt <= now || grantsExpireAt - now > 15 * 60_000) return denyConfiguration();
  const seen = new Set<string>();
  const grants = obj.grants.map((value): HeldGrant => {
    if (!value || typeof value !== 'object' || Array.isArray(value) || Object.keys(value).length !== 4 ||
        !validId(value.tenantId) || !validId(value.storeId) || !validId(value.actorId) ||
        !Array.isArray(value.kinds) || !value.kinds.length || value.kinds.length > 2 ||
        !value.kinds.every((kind: unknown) => kind === 'POS_CHECKOUT' || kind === 'SALE_REFUND') ||
        new Set(value.kinds).size !== value.kinds.length) return denyConfiguration();
    const key=JSON.stringify([value.tenantId,value.storeId,value.actorId]);
    if (seen.has(key)) return denyConfiguration();
    seen.add(key);
    return Object.freeze({tenantId:value.tenantId, storeId:value.storeId, actorId:value.actorId, kinds:Object.freeze([...value.kinds])});
  });
  return {grants: Object.freeze(grants), grantsExpireAt};
}

// Boot admission only. An owner-stamped marker is not proof old processes are
// stopped or a live transition is atomic. This function cannot set or clear it.
export async function prepareRecoveryRuntime(
  db: RecoveryDatabase, raw: RecoveryConfiguration = process.env, now = Date.now(),
): Promise<RecoveryRuntime> {
  const marker = await readMarker(db);
  const generation = raw.PHARMACY_RECOVERY_GENERATION;
  const externalGrants = raw.PHARMACY_RECOVERY_READ_GRANTS;
  if (generation === undefined && externalGrants === undefined && !marker?.startsWith(markerPrefix)) return activeRecoveryRuntime;
  if (!validDigest(generation) || marker !== generationMarker(generation)) return denyConfiguration();
  const grants = parseGrants(externalGrants, generation, now);
  if (!await hasRestrictedReadRole(db)) throw new Error('RECOVERY_RUNTIME_READ_ROLE_REQUIRED');
  return Object.freeze({mode:'RECOVERY_HOLD', generation, ...grants});
}

export function assertRecoveryWritesAllowed(runtime: RecoveryRuntime): void {
  if (runtime.mode !== 'ACTIVE') throw holdError();
}

// A transaction's late marker check, not a fence against administrative change
// between the check and commit. External cutover still has to drain writers.
export async function assertDatabaseWriteOpen(db: RecoveryDatabase): Promise<void> {
  try {
    if (!(await readMarker(db))?.startsWith(markerPrefix)) return;
  } catch { /* Unknown database state never permits a writer. */ }
  throw holdError();
}

export function requireHeldReceiptScope(
  runtime: RecoveryRuntime, scope: RequestScope, kind: HeldKind, now = Date.now(),
): void {
  if (runtime.mode === 'ACTIVE') return;
  if (!Number.isFinite(now) || now >= runtime.grantsExpireAt ||
      !runtime.grants.some(g => g.tenantId===scope.tenantId && g.storeId===scope.storeId &&
        g.actorId===scope.actorId && g.kinds.includes(kind))) {
    throw new AppError(403, '未授權查閱此復原原案。', 'RECOVERY_READ_DENIED');
  }
}

const receiptPath = /^\/api\/v1\/admin\/pos\/(?:package-checkouts|reserved-checkouts|refund-commands)\/([a-f0-9-]{36})$/;

// Mount before body parsers and dispatchable routes. Existing V2 route auth,
// membership and permissions still run; endpoint handlers apply the extra
// externally granted scope via requireHeldReceiptScope AFTER authentication.
export function recoveryHttpBoundary(runtime: RecoveryRuntime): RequestHandler {
  return (req, res, next) => {
    res.locals.recoveryRuntime = runtime;
    if (runtime.mode === 'ACTIVE') return next();
    const url = req.originalUrl;
    res.set('Cache-Control', 'no-store');
    if (req.method === 'GET' && url === '/health') return next();
    const match = req.method === 'GET' ? receiptPath.exec(url) : null;
    if (match?.[0] === url && validId(match[1])) return next();
    res.status(503);
    if (url === '/ready') return res.json({status:'not_ready',code:'RECOVERY_HOLD'});
    return res.json({success:false,error:{
      code:'RECOVERY_HOLD', message:holdError().message,
      command:describeCheckoutFailure(503, randomUUID()),
    }});
  };
}
