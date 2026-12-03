import { existsSync } from 'node:fs';
import { execFileSync, spawn, type ChildProcess } from 'node:child_process';
import { createRequire } from 'node:module';
import { once } from 'node:events';
import { randomBytes, randomUUID } from 'node:crypto';
import { cp, mkdtemp, writeFile } from 'node:fs/promises';
import { createServer } from 'node:net';
import { tmpdir } from 'node:os';
import { isAbsolute, resolve, join } from 'node:path';
import { createRecoveryDatabase, seedRecoveryFixture, syntheticDatabaseUrl, recoverySnapshot, seedRecoveryScopePeers } from '../../../backend/src/__tests__/helpers/checkout-http-fixture';

async function freePort() {
  const server = createServer();
  server.listen(0, '127.0.0.1'); await once(server, 'listening');
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('No loopback port');
  const port = address.port;
  await new Promise<void>((done, reject) => server.close((error) => error ? reject(error) : done()));
  return port;
}

export async function checkoutHttpHarness(scenario: string, output: (name: string) => string, usePrevious = true) {
  const source = process.env.POS_HTTP_RECOVERY_DATABASE_URL;
  if (!source) throw new Error('Set POS_HTTP_RECOVERY_DATABASE_URL to an isolated checkout_http_recovery_* loopback database');
  syntheticDatabaseUrl(source);
  const backend = resolve('../backend');
  const pos = resolve('.');
  // Optional upgrade mode. The first API and SPA come from an explicitly
  // pinned, clean local checkout; the restarted pair uses this candidate.
  const previousRoot = usePrevious ? process.env.POS_HTTP_RECOVERY_PREVIOUS_ROOT : undefined;
  const previousSha = usePrevious ? process.env.POS_HTTP_RECOVERY_PREVIOUS_SHA : undefined;
  let oldBackend = backend, oldPos = pos;
  if (previousRoot || previousSha) {
    if (!previousRoot || !isAbsolute(previousRoot) || !previousSha || !/^[a-f0-9]{40}$/.test(previousSha))
      throw new Error('Specify both an absolute old source root and its full SHA');
    const git = (...args: string[]) => execFileSync('git', ['-C', previousRoot, ...args], { encoding: 'utf8' }).trim();
    if (git('rev-parse', '--show-toplevel') !== previousRoot || git('rev-parse', 'HEAD') !== previousSha || git('status', '--porcelain', '--untracked-files=normal'))
      throw new Error('Old checkout must be clean and match the requested SHA');
    oldBackend = join(previousRoot, 'systems/enterprise-admin/backend');
    oldPos = join(previousRoot, 'systems/enterprise-admin/pos-ui');
  }
  const cwd = await mkdtemp(join(tmpdir(), 'checkout-http-recovery-'));
  const databaseName = `checkout_http_recovery_${scenario}_${randomUUID().replaceAll('-', '')}`;
  const databaseUrl = await createRecoveryDatabase(source, databaseName);
  const apiPort = await freePort(); const uiPort = await freePort();
  const apiOrigin = `http://127.0.0.1:${apiPort}`;
  const uiOrigin = `http://127.0.0.1:${uiPort}`;
  // Allowlist only. Empty cwd prevents dotenv from loading the checkout's .env.
  const env = { PATH: process.env.PATH, NODE_ENV: 'test', DATABASE_URL: databaseUrl,
    JWT_ACCESS_SECRET: randomBytes(32).toString('hex'), JWT_REFRESH_SECRET: randomBytes(32).toString('hex'),
    JWT_ACCESS_EXPIRES_IN: '1h', PORT: String(apiPort), CORS_ORIGIN: uiOrigin };
  const events: object[] = [];
  const children: ChildProcess[] = [];
  const logs: Record<string, string> = {};

  async function command(label: string, args: string[]) {
    const child = spawn(process.execPath, args, { cwd, env, stdio: ['ignore', 'pipe', 'pipe'] });
    logs[label] = '';
    child.stdout!.on('data', (data) => { logs[label] += data.toString(); });
    child.stderr!.on('data', (data) => { logs[label] += data.toString(); });
    const [code] = await once(child, 'exit');
    if (code !== 0) throw new Error(`${label} failed (${code}): ${logs[label]}`);
  }

  async function start(label: string, args: string[], origin: string, marker: string, childEnv: NodeJS.ProcessEnv = env) {
    const child = spawn(process.execPath, args, { cwd, env: childEnv, stdio: ['ignore', 'pipe', 'pipe'] });
    children.push(child); logs[label] = '';
    events.push({ event: 'spawn', label, pid: child.pid, executable: process.execPath, args, cwd,
      NODE_ENV: childEnv.NODE_ENV, database: { host: '127.0.0.1', name: databaseName, user: 'test', port: Number(new URL(databaseUrl).port) },
      origin, jwtSecrets: 'ephemeral, same across API restart; values omitted', at: new Date().toISOString() });
    child.stdout!.on('data', (data) => { logs[label] += data.toString(); });
    child.stderr!.on('data', (data) => { logs[label] += data.toString(); });
    child.on('error', (error) => { logs[label] += error.message; });
    const deadline = Date.now() + 30_000;
    while (Date.now() < deadline) {
      if (child.exitCode !== null || child.signalCode !== null) throw new Error(`${label} exited: ${logs[label]}`);
      if (logs[label].includes(marker)) {
        try { if ((await fetch(origin + (label.startsWith('api') ? '/health' : '/'))).ok) {
          events.push({ event: 'ready', label, pid: child.pid, at: new Date().toISOString() }); return child;
        } } catch { /* bounded readiness polling, never a crash synchronization point */ }
      }
      await new Promise((done) => setTimeout(done, 50));
    }
    throw new Error(`${label} did not become ready: ${logs[label]}`);
  }

  async function stop(child: ChildProcess, signal: NodeJS.Signals) {
    if (child.exitCode !== null || child.signalCode !== null) return;
    const exited = once(child, 'exit');
    if (!child.kill(signal)) throw new Error(`Could not signal owned PID ${child.pid}`);
    const [code, actualSignal] = await exited;
    events.push({ event: 'exit', pid: child.pid, requestedSignal: signal, code, signal: actualSignal, at: new Date().toISOString() });
  }

  async function close() {
    for (const child of [...children].reverse()) await stop(child, 'SIGTERM');
    await writeFile(output('owned-processes.json'), JSON.stringify(events, null, 2));
    for (const [label, log] of Object.entries(logs)) await writeFile(output(`${label}.txt`), log);
  }

  try {
    const migrate = async (subject: string, label: string) => {
      const schemaDir = join(cwd, label);
      await cp(join(subject, 'prisma'), schemaDir, { recursive: true });
      await command(label, [join(subject, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy', '--schema', join(schemaDir, 'schema.prisma')]);
    };
    await migrate(oldBackend, 'migrations');
    const sourceClient = createRequire(join(oldBackend, 'package.json'))('@prisma/client').PrismaClient;
    const fixture = await seedRecoveryFixture(databaseUrl, scenario, sourceClient);
    const migratedLegacyStore = !!previousRoot && !existsSync(join(oldBackend, 'prisma/migrations/20261203012000_scoped_access'));
    const legacySplit = migratedLegacyStore && scenario === 'retry';
    if (legacySplit) {
      const db = new sourceClient({ datasources: { db: { url: databaseUrl } } });
      try { await db.product.update({where:{id:fixture.productId},data:{retailPrice:30}}); }
      finally { await db.$disconnect(); }
    }
    const peers = previousRoot && scenario === 'query' ? await seedRecoveryScopePeers(databaseUrl, fixture, sourceClient) : [];
    let api = await start('api-first', [join(oldBackend, 'dist/server.js')], apiOrigin, `Server running on port ${apiPort}`);
    const startPos = (subject: string, label: string) => start(label, [join(subject, 'node_modules/vite/bin/vite.js'), '--config', join(subject, 'e2e/http-recovery.vite.config.mts'), '--host', '127.0.0.1', '--port', String(uiPort), '--strictPort'], uiOrigin, uiOrigin,
      { ...env, POS_HTTP_RECOVERY_API_ORIGIN: apiOrigin });
    const ui = await startPos(oldPos, 'pos');
    return {
      fixture, peers, apiOrigin, uiOrigin, databaseName,
      snapshot: () => recoverySnapshot(databaseUrl, fixture, sourceClient),
      migratedLegacyStore, legacySplit,
      restartApi: async () => {
        const oldPid = api.pid;
        if (api.exitCode !== null || api.signalCode !== null) throw new Error('API exited before the controlled restart');
        await stop(api, 'SIGKILL');
        if (api.signalCode !== 'SIGKILL') throw new Error('Owned API process was not killed with SIGKILL');
        // Require a real unavailable interval before starting a new HTTP process.
        let unavailable = false;
        try { await fetch(apiOrigin + '/health'); } catch { unavailable = true; }
        if (!unavailable) throw new Error('API still reachable after owned process termination');
        events.push({ event: 'api-unavailable', pid: oldPid, at: new Date().toISOString() });
        if (previousRoot) {
          await stop(ui, 'SIGTERM');
          await migrate(backend, 'upgrade-migrations');
        }
        api = await start('api-restarted', [join(backend, 'dist/server.js')], apiOrigin, `Server running on port ${apiPort}`,
          legacySplit ? {...env, PHARMACY_FINANCE_PROFILE:'TEST_ONLY_V1'} : env);
        if (previousRoot) {
          await startPos(pos, 'pos-upgraded');
          events.push({ event: 'upgrade', previousSha, at: new Date().toISOString() });
        }
        if (api.pid === oldPid) throw new Error('HTTP API PID did not change');
      },
      close,
    };
  } catch (error) {
    await close();
    throw error;
  }
}
