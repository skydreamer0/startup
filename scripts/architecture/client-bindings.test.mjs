import test from 'node:test';
import assert from 'node:assert/strict';
import { inspect, checkUsage } from './client-bindings.mjs';

const files = {
  'main.tsx': "import './page'; void import('./lazy');",
  'page.ts': `
    import { readOrders as list, sendSale, dormant, type Shape, stale } from './api/contract-client.generated';
    export type Input = typeof dormant;
    const hint = 'dormant()';
    // dormant();
    list();
    export const writers = { pay: sendSale };
    export function shadow(stale: () => void) { stale(); }
  `,
  'lazy.tsx': `
    import { lookup } from './api/contract-client.generated';
    export function Lookup() { return <div>{lookup()}</div>; }
  `,
  'unused.ts': `
    import { unused } from './api/contract-client.generated';
    unused();
  `,
};

test('distinguishes a bound call, function dispatch, an unlinked module and text or shadowed imports', () => {
  assert.deepEqual(inspect(files), {
    readOrders: ['call:page.ts'], sendSale:['reference:page.ts'],
    lookup: ['call:lazy.tsx'], unused: ['unlinked:call:unused.ts'],
  });
});

test('losing the only SPA reference or enabling a retired writer needs explicit review', () => {
  const expected = { ui: { deprecated: 'old writer' } };
  const baseline = { reader: ['call:page.ts'], deprecated: [] };
  checkUsage({ui:baseline},expected);
  for (const change of [{reader:[]},{reader:['unlinked:call:page.ts']},{deprecated:['call:page.ts']}]) {
    assert.throws(()=>checkUsage({ui:{...baseline,...change}},expected),/changed SPA usage/);
  }
});

test('a broken component is never counted as a connected reader', () => {
  assert.throws(()=>inspect({'main.tsx':'export const row = <><tr></tr>;'}),/Cannot parse SPA source/);
});

test('generated clients require explicit named imports for traceability', () => {
  assert.throws(()=>inspect({'main.tsx':"import * as client from './api/contract-client.generated'; client.act();"}),
    /named client import/);
});
