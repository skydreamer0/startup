import assert from 'node:assert/strict';
import test from 'node:test';
import { compatible } from './check-v1-compatibility.mjs';

const legacy = { type: 'object', required: ['amount'], properties: { amount: { type: 'string' } } };
test('allows optional extensions and descriptions', () => {
  compatible(legacy, { ...legacy, description: 'Updated prose', properties: { ...legacy.properties, extra: { type: 'number' } } });
});
test('rejects renamed, retyped, required or newly restricted wire fields', () => {
  for (const value of [
    { ...legacy, properties: {} },
    { ...legacy, properties: { amount: { type: 'number' } } },
    { ...legacy, properties: { amount: { type: 'string', maxLength: 5 } } },
    { ...legacy, required: ['amount', 'extra'] },
  ]) assert.throws(() => compatible(legacy, value));
});
