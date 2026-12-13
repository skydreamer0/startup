// Compare the published baseline to each current v1 operation. A route can add
// optional properties or operations without weakening the established contract.
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { existsSync, readFileSync } from 'node:fs';
import { pathToFileURL } from 'node:url';

const contracts = ['v1/checkout-context', 'v1/checkout-command', 'v1/stock-reconciliation', 'v2/command'];
const annotations = new Set(['description', 'summary', 'title', 'examples', 'example', '$comment']);

export function compatible(previous, current, path = []) {
  const location = path.join('/');
  if (!previous || typeof previous !== 'object') {
    assert.deepEqual(current, previous, location);
    return;
  }
  if (Array.isArray(previous)) {
    // Request parameter order has no wire meaning; compare by location and name.
    if (path.at(-1) === 'parameters') {
      assert.ok(Array.isArray(current), location);
      for (const param of previous) {
        const peer = current.find(row => row.name === param.name && row.in === param.in);
        compatible(param, peer, [...path, param.name]);
      }
      for (const param of current) {
        if (!previous.some(row => row.name === param.name && row.in === param.in)) assert.ok(!param.required, location);
      }
      return;
    }
    if (['required', 'enum'].includes(path.at(-1))) {
      assert.deepEqual([...current].sort(), [...previous].sort(), location);
      return;
    }
    assert.ok(Array.isArray(current) && current.length === previous.length, location);
    previous.forEach((value, index) => compatible(value, current[index], [...path, String(index)]));
    return;
  }
  assert.ok(current && typeof current === 'object' && !Array.isArray(current), location);
  for (const [key, value] of Object.entries(previous)) {
    if (!annotations.has(key)) compatible(value, current[key], [...path, key]);
  }
  for (const key of Object.keys(current)) {
    if (Object.hasOwn(previous, key) || annotations.has(key)) continue;
    // New properties may be optional. A newly required property, restriction,
    // or authorization requirement is a breaking change for a legacy peer.
    const container = path.at(-1);
    assert.ok(['paths', 'properties', 'schemas', 'responses'].includes(container)
      || (path.at(-2) === 'paths' && ['get', 'post', 'put', 'patch', 'delete'].includes(key)),
    'Unreviewed contract change: ' + location + '/' + key);
  }
}

// The two published POSTs now reject ambiguous routing instructions and
// quantities that cannot be persisted in PostgreSQL. Keep the original
// documents as evidence. Describe only those request changes, and check
// the rest (especially lookup and replay responses) against the old floor.
const checkoutPaths = {
  'v1/checkout-command': '/api/v1/admin/pos/checkout',
  'package-checkout': '/api/v1/admin/pos/package-checkouts',
};
export function checkCheckout(name, previous, current) {
  assert(Object.hasOwn(checkoutPaths, name));
  const route = checkoutPaths[name];
  const paths = structuredClone(previous.paths);
  const request = p => p[route].post.requestBody.content['application/json'].schema;
  const body = request(paths).properties;
  const line = body.cartItems.items.properties;
  const tender = body.payments.items.properties;
  assert.deepEqual(line.quantity, { type: 'integer', minimum: 1, maximum: Number.MAX_SAFE_INTEGER });
  line.quantity.maximum = 2_147_483_647;
  for (const properties of [body, line, tender]) {
    const packagedLine = name === 'package-checkout' && properties === line;
    for (const field of ['reservationId', 'expectedRevision', 'expectedAmount', 'packageId',
      'storeId', 'actorId', 'tenantId', 'packageRevisionId', 'packageCount']) {
      const allowed = packagedLine && ['packageRevisionId', 'packageCount'].includes(field);
      assert.equal(Object.hasOwn(properties, field), allowed, 'Unexpected original field ' + field);
      if (!allowed) properties[field] = { not: {} };
    }
  }
  compatible(paths, current.paths, [name, 'paths']);
  // Generic compatibility permits optional additions. These blocks must
  // remain unsatisfiable even if a future generator changes "not" semantics.
  assert.deepEqual(request(current.paths), request(paths), 'Unexpected checkout request delta: ' + name);
  compatible(previous.components, current.components, [name, 'components']);
}

// For newly described operations retain compact per-method pins outside
// generation. Any edit to an existing operation needs an intentional review.
// This includes documentation changes and compatible additions to that row.
export function compareOperations(frozen, document, expectedCount = 20) {
  const digest = value => createHash('sha256').update(JSON.stringify(value)).digest('hex');
  assert.equal(frozen.format, 'operations/1');
  assert.equal(document.openapi, '3.1.0');
  assert.equal(digest(document.components), frozen.components, 'Changed operation components');
  assert.equal(Object.keys(frozen.operations).length, expectedCount, 'Incomplete operation baseline');
  for (const [key, expected] of Object.entries(frozen.operations)) {
    const [method, path] = key.split(' ');
    const op = document.paths[path]?.[method.toLowerCase()];
    assert(op, 'Missing ' + key);
    assert.equal(digest(op), expected, 'Changed ' + key);
  }
}

// These sources live on the five feature branches. A partial checkout need
// not install them. Any installed source must retain its published operations.
// The integrated acceptance command additionally requires all five sources.
export const features = {
  'near-expiry-assistant': 1, 'posted-margin': 1, 'receipt-ocr': 4,
  'replenishment-preview': 1, reservations: 7,
};
export function compareFeatures(frozen, complete = false, root = 'systems/enterprise-admin/packages/contracts/src/v2/') {
  assert.deepEqual(Object.keys(frozen).sort(), Object.keys(features).sort(), 'Incomplete feature baselines');
  let checked = 0;
  for (const [name, count] of Object.entries(features)) {
    const source = root + name + '.ts';
    const path = root + name + '.openapi.json';
    if (!complete && !existsSync(source) && !existsSync(path)) continue;
    assert(existsSync(source) && existsSync(path), 'Missing feature contract ' + name);
    compareOperations(frozen[name], JSON.parse(readFileSync(path, 'utf8')), count);
    checked += count;
  }
  return checked;
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const baseline = JSON.parse(readFileSync(new URL('../../systems/enterprise-admin/infrastructure/api/checkout-read-compatibility-baseline.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(baseline.contracts).sort(), [...contracts].sort());
  for (const name of contracts) {
    const file = 'systems/enterprise-admin/packages/contracts/src/' + name + '.openapi.json';
    const previous = baseline.contracts[name];
    const current = JSON.parse(readFileSync(file, 'utf8'));
    if (name === 'v1/checkout-command') {
      checkCheckout(name, previous, current);
      continue;
    }
    compatible(previous.paths, current.paths, ['paths']);
    compatible(previous.components, current.components, ['components']);
  }
  // Preserve the #250 baseline. Later operations have separate, reviewed
  // snapshots outside the generators' output directory.
  for (const name of ['stock-workspace', 'package-checkout']) {
    const snapshot = new URL('../../systems/enterprise-admin/infrastructure/api/' + name + '-compatibility-baseline.json', import.meta.url);
    const previous = JSON.parse(readFileSync(snapshot, 'utf8'));
    const current = JSON.parse(readFileSync('systems/enterprise-admin/packages/contracts/src/v2/' + name + '.openapi.json', 'utf8'));
    if (name === 'package-checkout') {
      checkCheckout(name, previous, current);
      continue;
    }
    compatible(previous.paths, current.paths, [name, 'paths']);
    compatible(previous.components, current.components, [name, 'components']);
  }
  const frozen = new URL('../../systems/enterprise-admin/infrastructure/api/operations-compatibility.json', import.meta.url);
  compareOperations(JSON.parse(readFileSync(frozen, 'utf8')),
    JSON.parse(readFileSync('systems/enterprise-admin/packages/contracts/src/v2/operations.openapi.json', 'utf8')));
  const general = new URL('../../systems/enterprise-admin/infrastructure/api/general-order-compatibility.json', import.meta.url);
  compareOperations(JSON.parse(readFileSync(general, 'utf8')),
    JSON.parse(readFileSync('systems/enterprise-admin/packages/contracts/src/v2/operations.openapi.json', 'utf8')), 2);
  const routes = new URL('../../systems/enterprise-admin/infrastructure/api/admin-compatibility.json', import.meta.url);
  compareOperations(JSON.parse(readFileSync(routes, 'utf8')),
    JSON.parse(readFileSync('systems/enterprise-admin/packages/contracts/src/v1/admin.openapi.json', 'utf8')), 122);
  const featurePin = new URL('../../systems/enterprise-admin/infrastructure/api/feature-compatibility.json', import.meta.url);
  console.log('Checked feature operations', compareFeatures(JSON.parse(readFileSync(featurePin, 'utf8')),
    process.argv.includes('--all-features')));
  console.log('Administrative, checkout support, receiving and probe fingerprints passed.');
  console.log('Checkout POST guards (intent and int32), published recovery, reconciliation and stock workspace checks passed.');
  console.log('Inventory, order and refund operation fingerprints passed.');
}
