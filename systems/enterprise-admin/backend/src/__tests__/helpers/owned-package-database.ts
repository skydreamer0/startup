import assert from 'node:assert/strict';
import path from 'node:path';
import { execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { PrismaClient } from '@prisma/client';

// Call only after the SKU runner has verified its container, pristine parent,
// exact source and run receipt. Immutable sale and package history share FKs.
export async function ownPackageDatabase(parentUrl: string, backend: string, suite: 'package' | 'recovery' | 'stock' | 'provenance' = 'package') {
  assert.ok(['package', 'recovery', 'stock', 'provenance'].includes(suite));
  const skuParent = 'postgresql://test@127.0.0.1:55435/checkout_http_recovery_pos_lookup_ci';
  if (suite === 'provenance') {
    assert.equal(process.env.INVENTORY_PROVENANCE_DATABASE_URL, parentUrl);
    assert.equal(process.env.INVENTORY_PROVENANCE_ALLOW_SYNTHETIC, '1');
    if (parentUrl !== skuParent) {
      assert.match(parentUrl, /^postgresql:\/\/test@127\.0\.0\.1:\d+\/checkout_http_recovery_inventory_provenance_[a-z0-9_]+$/);
    }
  } else {
    assert.equal(parentUrl, skuParent);
  }
  assert.equal(process.env.DATABASE_URL, parentUrl);
  const parent = new PrismaClient({ datasourceUrl: parentUrl });
  const name = suite + '_' + randomUUID().replace(/-/g, '');
  const child = new URL(parentUrl);
  child.pathname = '/' + name;
  let created = false;

  async function cleanup() {
    try {
      if (created) {
        await parent.$executeRawUnsafe('DROP DATABASE "' + name + '" WITH (FORCE)');
        created = false;
        assert.deepEqual(await parent.$queryRaw`SELECT 1 FROM pg_database WHERE datname = ${name}`, []);
      }
    } finally {
      await parent.$disconnect();
    }
  }

  try {
    const createStart = performance.now();
    await parent.$executeRawUnsafe('CREATE DATABASE "' + name + '"');
    created = true;
    const migrateStart = performance.now();
    if (suite === 'provenance') console.info(`Provenance child-create: ${Math.round(migrateStart - createStart)} ms`);
    execFileSync(process.execPath, [path.join(backend, 'node_modules/prisma/build/index.js'), 'migrate', 'deploy'], {
      cwd: backend, env: { ...process.env, DATABASE_URL: child.href }, stdio: 'pipe',
      // Synchronous migration must return before the provenance setup hook expires.
      ...(suite === 'provenance' ? { timeout: 20000 } : {}),
    });
    if (suite === 'provenance') console.info(`Provenance child-migrate: ${Math.round(performance.now() - migrateStart)} ms`);
    return { name, url: child.href, cleanup };
  } catch (error) {
    await cleanup();
    throw error;
  }
}
