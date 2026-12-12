// Compare the published baseline to each current v1 operation. A route can add
// optional properties or operations without weakening the established contract.
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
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

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  const baseline = JSON.parse(readFileSync(new URL('../../systems/enterprise-admin/infrastructure/api/checkout-read-compatibility-baseline.json', import.meta.url), 'utf8'));
  assert.deepEqual(Object.keys(baseline.contracts).sort(), [...contracts].sort());
  for (const name of contracts) {
    const file = 'systems/enterprise-admin/packages/contracts/src/' + name + '.openapi.json';
    const previous = baseline.contracts[name];
    const current = JSON.parse(readFileSync(file, 'utf8'));
    compatible(previous.paths, current.paths, ['paths']);
    compatible(previous.components, current.components, ['components']);
  }
  // Preserve the #250 baseline. Later operations have separate, reviewed
  // snapshots outside the generators' output directory.
  for (const name of ['stock-workspace', 'package-checkout']) {
    const snapshot = new URL('../../systems/enterprise-admin/infrastructure/api/' + name + '-compatibility-baseline.json', import.meta.url);
    const previous = JSON.parse(readFileSync(snapshot, 'utf8'));
    const current = JSON.parse(readFileSync('systems/enterprise-admin/packages/contracts/src/v2/' + name + '.openapi.json', 'utf8'));
    compatible(previous.paths, current.paths, [name, 'paths']);
    compatible(previous.components, current.components, [name, 'components']);
  }
  console.log('Published checkout, reconciliation, stock workspace and package checkout contract compatibility passed.');
}
