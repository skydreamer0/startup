import { randomUUID } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { afterAll } from 'vitest';
import { PrismaClient } from '@prisma/client';

/** Immutable posting-history tests own a new database. Its generated name
 * never comes from the caller and becomes eligible for drop only after CREATE. */
export async function ownPostingDatabase(seed = false) {
  const initial = process.env.DATABASE_URL!;
  const url = new URL(initial);
  const sequenceParent = 'postgresql://test@127.0.0.1:55436/checkout_order_sequence_ci';
  const ownedParent = (initial === sequenceParent && [process.env.ORDER_SEQUENCE_DATABASE_URL, process.env.CHECKOUT_RETRY_DATABASE_URL].includes(sequenceParent))
    || (url.pathname === '/test_db' && url.username === 'test')
    || (url.pathname === '/wave2_stock_test' && url.username === 'stock_test');
  if (process.env.NODE_ENV !== 'test' || url.protocol !== 'postgresql:' || url.search || !ownedParent || !['127.0.0.1', 'localhost'].includes(url.hostname)) {
    throw new Error('Posting suites require a local synthetic PostgreSQL service');
  }
  const owner = new PrismaClient({ datasourceUrl: initial });
  const name = 'posting_' + randomUUID().replaceAll('-', '');
  await owner.$executeRawUnsafe('CREATE DATABASE "' + name + '"');
  url.pathname = '/' + name;
  process.env.DATABASE_URL = url.toString();
  const clean = async () => {
    process.env.DATABASE_URL = initial;
    try { await owner.$executeRawUnsafe('DROP DATABASE "' + name + '" WITH (FORCE)'); }
    finally { await owner.$disconnect(); }
  };
  try {
    execFileSync(process.execPath, ['node_modules/prisma/build/index.js', 'migrate', 'deploy'], { env: process.env, stdio: 'pipe' });
    if (seed) execFileSync(process.execPath, ['--import', 'tsx', 'prisma/seed.ts'], { env: process.env, stdio: 'pipe' });
  } catch (err) { await clean(); throw err; }
  afterAll(clean);
}
