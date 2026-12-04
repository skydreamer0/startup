// Run exact Compose owner commands (with a private Unix socket and local SQL paths)
// against an owned synthetic cluster. Reads Compose YAML; doesn't use Docker.
import assert from 'node:assert/strict';
import { execFileSync, spawnSync } from 'node:child_process';
import { randomBytes } from 'node:crypto';
import { existsSync, mkdtempSync, readdirSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { isAbsolute, join } from 'node:path';
import { fileURLToPath } from 'node:url';

const [bin, sourceSha] = process.argv.slice(2);
if (!isAbsolute(bin ?? '') || !/^[a-f0-9]{40}$/.test(sourceSha ?? '') || process.argv.length !== 4 ||
    process.getuid?.() === 0) throw new Error('Expected absolute PostgreSQL bin and fixed source SHA; non-root only.');
const root = fileURLToPath(new URL('../../', import.meta.url)), backend=join(root,'backend');
const execOptions={cwd:backend,encoding:'utf8',timeout:45_000,maxBuffer:2*1024*1024};
const environment=Object.fromEntries(Object.entries(process.env).filter(([key])=>!key.startsWith('PG') &&
  !key.startsWith('PHARMACY_RECOVERY_') && key!=='DATABASE_URL' && key!=='PHARMACY_RUNTIME_PASSWORD'));
assert.equal(execFileSync('git',['rev-parse','HEAD'],execOptions).trim(),sourceSha);
execFileSync('git',['diff','--exit-code','HEAD','--',':(top)systems/enterprise-admin'],execOptions);
const composeFile=join(root,'docker-compose.yml');
const {services}=JSON.parse(execFileSync('ruby',['-ryaml','-rjson','-e',
  'puts JSON.generate(YAML.safe_load(File.read(ARGV.fetch(0))))',composeFile],execOptions));
const migrate = services.migrate.command;
const [client,...grantArgs] = services['runtime-grants'].command;
assert.equal(client,'psql');
assert.deepEqual(grantArgs.filter(arg=>arg.startsWith('/roles/')),['/roles/local-compose-login.sql','/roles/runtime-grants.sql']);
for (const service of [services.migrate,services['runtime-grants']]) {
  for (const key of ['PHARMACY_RECOVERY_GENERATION','PHARMACY_RECOVERY_READ_GRANTS']) {
    assert.equal(service.environment[key],null); // unset pass-through, not an implicit empty fallback
  }
}
assert.equal(services['runtime-grants'].depends_on.migrate.condition,'service_completed_successfully');
assert.equal(services.backend.depends_on['runtime-grants'].condition,'service_completed_successfully');
const dir=mkdtempSync(join(tmpdir(),'ar21-bootstrap-'));
const data=join(dir,'data'), owner='test_owner', ordinary='normal_bootstrap_fixture', marked='held_bootstrap_fixture';
const runtimeRole='pharmacy_runtime';
const serverCommand=(command,args)=>execFileSync(join(bin,command),args,{...execOptions,env:environment});
const psqlEnvironment=(db)=>({...environment,PGHOST:dir,PGPORT:'5432',PGUSER:owner,PGDATABASE:db,
  PHARMACY_RUNTIME_PASSWORD:randomBytes(18).toString('hex')});
const sql=(db,statement)=>execFileSync(join(bin,'psql'),['-qXAt','-v','ON_ERROR_STOP=1','-c',statement],{
  ...execOptions,env:psqlEnvironment(db),
}).trim();
const migrateDatabase=(db,extra={})=>spawnSync(migrate[0],migrate.slice(1),{...execOptions,env:{
  ...environment,DATABASE_URL:`postgresql://${owner}@localhost/${db}?host=${encodeURIComponent(dir)}`,...extra,
}});
const grantDatabase=(db,extra={})=>spawnSync(join(bin,client),grantArgs.map(arg=>
  arg.startsWith('/roles/')?join(backend,'prisma',arg):arg),{...execOptions,env:{...psqlEnvironment(db),...extra}});
const directGrant=(db)=>spawnSync(join(bin,client),['-qX','-v','ON_ERROR_STOP=1','-v',`runtime_role=${runtimeRole}`],{
  ...execOptions,env:psqlEnvironment(db),input:readFileSync(join(backend,'prisma','roles','runtime-grants.sql'),'utf8'),
});
function expectBlocked(result, status=3) {
  assert.equal(result.status,status,result.stderr);
  assert.match(result.stderr,/NORMAL_DATABASE_BOOTSTRAP_BLOCKED/);
}
function expectMigratorBlocked(result) {
  expectBlocked(result,1);
  assert.doesNotMatch(result.stdout,/Prisma schema loaded|Applying migration/);
}
let proof;
try {
  if (!/^\/[\w./-]+$/.test(dir) || dir.length>65) throw new Error('Use a short private TMPDIR.');
  serverCommand('initdb',['-D',data,'-U',owner,'--auth-local=trust','--auth-host=reject','--no-locale','-E','UTF8']);
  serverCommand('pg_ctl',['-D',data,'-w','-t','12','-l',join(dir,'pg.log'),'-o',`-h '' -k ${dir}`,'start']);
  for (const db of [ordinary,marked]) serverCommand('createdb',['-h',dir,'-U',owner,'-T','template0',db]);
  assert.equal(sql(ordinary,'SHOW listen_addresses'),'');
  sql(marked,`COMMENT ON DATABASE ${marked} IS 'pharmacy-recovery-hold:v0:malformed-marker-must-still-block'`);
  expectMigratorBlocked(migrateDatabase(marked));
  expectBlocked(grantDatabase(marked));
  const direct=directGrant(marked); // psql input errors with stdin are exit 3; the refusal precedes any write.
  assert.equal(direct.status,3,direct.stderr);
  assert.match(direct.stderr,/NORMAL_DATABASE_BOOTSTRAP_BLOCKED/);
  assert.equal(sql(marked,`SELECT to_regclass('public._prisma_migrations') IS NULL`),'t');
  assert.equal(sql(marked,`SELECT count(*) FROM pg_roles WHERE rolname='${runtimeRole}'`),'0');

  expectMigratorBlocked(migrateDatabase(ordinary,{PHARMACY_RECOVERY_GENERATION:''}));
  expectBlocked(grantDatabase(ordinary,{PHARMACY_RECOVERY_READ_GRANTS:''}));
  expectMigratorBlocked(migrateDatabase('absent_bootstrap_fixture')); // connection/DB state cannot be verified
  assert.equal(sql(ordinary,`SELECT to_regclass('public._prisma_migrations') IS NULL`),'t');
  assert.equal(sql(ordinary,`SELECT count(*) FROM pg_roles WHERE rolname='${runtimeRole}'`),'0');

  const migrated=migrateDatabase(ordinary);
  assert.equal(migrated.status,0,migrated.stderr);
  const expected=readdirSync(join(backend,'prisma','migrations'),{withFileTypes:true})
    .filter(entry=>entry.isDirectory()).length;
  assert.ok(expected>0);
  assert.equal(sql(ordinary,`SELECT count(*) FROM _prisma_migrations WHERE finished_at IS NOT NULL AND rolled_back_at IS NULL`),String(expected));
  const granted=grantDatabase(ordinary);
  assert.equal(granted.status,0,granted.stderr);
  assert.equal(sql(ordinary,`SELECT has_table_privilege('${runtimeRole}','public.checkout_commands','INSERT')`),'t');

  // The normal bootstrap must restore the exact scoped grants from #266,
  // not broad table writes. Check effective privileges (including inherited).
  const workerColumnWrites=(table,privilege)=>sql(ordinary,`SELECT COALESCE(string_agg(attname,',' ORDER BY attname),'')
    FROM pg_attribute WHERE attrelid='public.${table}'::regclass AND attnum>0 AND NOT attisdropped
    AND has_column_privilege('${runtimeRole}',attrelid,attnum,'${privilege}')`);
  const workerWrites=()=>['receipt_posted_events','receipt_posted_index'].map(table=>({
    insert:workerColumnWrites(table,'INSERT'), update:workerColumnWrites(table,'UPDATE'),
    broad:sql(ordinary,`SELECT has_table_privilege('${runtimeRole}','public.${table}','INSERT,UPDATE,DELETE,TRUNCATE')`),
  }));
  const normalWorkerWrites=[
    {insert:'command_id,event_id,store_id,tenant_id',update:'fence,lease_owner,lease_until,state',broad:'f'},
    {insert:'event_id,store_id,tenant_id',update:'',broad:'f'},
  ];
  assert.deepEqual(workerWrites(),normalWorkerWrites);
  // Deliberately remove grants in this isolated fixture so a direct rerun
  // during hold would have an observable effect even if the role already exists.
  sql(ordinary,`REVOKE UPDATE (lease_until) ON receipt_posted_events FROM ${runtimeRole};
    REVOKE INSERT (event_id) ON receipt_posted_index FROM ${runtimeRole}`);
  const reducedWorkerWrites=workerWrites();
  assert.notEqual(reducedWorkerWrites[0].update,normalWorkerWrites[0].update);
  assert.notEqual(reducedWorkerWrites[1].insert,normalWorkerWrites[1].insert);

  // Existing credentials/permissions also stay unchanged on a populated
  // newly isolated database marked by its owner before any restart attempt.
  const roleHash=()=>sql(ordinary,`SELECT md5(rolpassword) FROM pg_authid WHERE rolname='${runtimeRole}'`);
  const prior=roleHash();
  const permissionCount=sql(ordinary,'SELECT count(*) FROM permissions');
  sql(ordinary,`COMMENT ON DATABASE ${ordinary} IS 'pharmacy-recovery-hold:v1:${randomBytes(32).toString('hex')}'`);
  expectMigratorBlocked(migrateDatabase(ordinary));
  expectBlocked(grantDatabase(ordinary));
  expectBlocked(directGrant(ordinary));
  assert.deepEqual(workerWrites(),reducedWorkerWrites);
  assert.equal(roleHash(),prior);
  assert.equal(sql(ordinary,'SELECT count(*) FROM permissions'),permissionCount);
  assert.equal(sql(ordinary,'SELECT count(*) FROM _prisma_migrations'),String(expected));
  proof={status:'PASS',sourceSha, postgres:sql(ordinary,'SELECT version()'),actualComposeArgvReadFromYaml:true,
    normalMigrations:expected,normalRoleCanWrite:true,normalWorkerColumnGrantsExact:true,heldWorkerGrantsUnchanged:true,
    recoveryInputsFailClosed:true,malformedMarkerProtected:true,
    preflightUnavailableBlocked:true,directPsqlGrantBlocked:true,markedCredentialsAndTablesUnchanged:true,
    composeRuntimeStarted:false,atomicConcurrentMarkVerified:false};
} finally {
  if (existsSync(join(data,'postmaster.pid'))) serverCommand('pg_ctl',['-D',data,'-w','-t','12','-m','fast','stop']);
  rmSync(dir,{recursive:true,force:true});
}
console.log(JSON.stringify({...proof,isolatedClusterRemoved:true},null,2));
