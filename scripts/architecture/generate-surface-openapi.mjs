// OpenAPI for the existing administrative and point-of-sale HTTP operations.
// No service is started. Only isolated, generated schema modules may be loaded.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const root = new URL('../../systems/enterprise-admin/', import.meta.url);
const require = createRequire(new URL('backend/package.json', root));
require('tsx/cjs');
const { z } = require('zod');
const groups = ["catalog","customer","identity","register","till","receiving","probes"];
const mode = process.argv[2];
assert.ok(['--check', '--write'].includes(mode) && process.argv.length === 3);
// Append adapters after the reviewed v1 declarations. The first operation
// using a wire schema owns its component name, including existing sync replies.
const additions = new Set(['simulateAccountingV1']);
const operations = groups.flatMap(group => {
  const file = new URL('backend/src/kernel/v1/' + group + '.generated.ts', root);
  const rows = require(fileURLToPath(file))[group + 'Operations'];
  assert.ok(Array.isArray(rows) && rows.length, 'Missing contract for ' + group);
  return rows.map(row => ({ ...row, group }));
}).sort((a, b) => Number(additions.has(a.operationId)) - Number(additions.has(b.operationId))
  || (a.path === b.path ? a.method.localeCompare(b.method, 'en') : (a.path < b.path ? -1 : 1)));

const paths = {};
const ids = new Set();
const byWire = new Map();
const content = (schema, media = 'application/json') => ({ [media]: { schema } });
const schemas = {
  Failure: { type: 'object', required: ['success', 'error'], properties: {
    success: { const: false },
    error: { type: 'object', required: ['code', 'message'], properties: {
      code: { type: 'string' }, message: { type: 'string' },
    } },
  } },
};
const fail = { description: 'Request rejected or outcome unconfirmed. Do not infer an empty result, zero cost or permission to send another write.',
  content: content({ $ref: '#/components/schemas/Failure' }) };
function wire(type) {
  const { $schema, ...schema } = z.toJSONSchema(type, { io: 'input', cycles: 'throw' });
  assert(!schema.$defs, 'Document-local references are required');
  return schema;
}
function component(id, type) {
  const schema = wire(type);
  const key = JSON.stringify(schema);
  if (!byWire.has(key)) {
    assert(!(id in schemas), 'Duplicate component ' + id);
    schemas[id] = schema;
    byWire.set(key, id);
  }
  return { $ref: '#/components/schemas/' + byWire.get(key) };
}
function params(at, obj, required) {
  if (!obj) return [];
  assert(obj.shape, 'Expected named ' + at + ' parameters');
  if (at === 'query') for (const key of required) assert(Object.hasOwn(obj.shape, key), 'Unbound query parameter ' + key);
  return Object.entries(obj.shape).map(([name, type]) => ({
    in: at, name, required: at === 'path' || required.includes(name) || !type.safeParse(undefined).success,
    schema: wire(type),
  }));
}
function input(row) {
  if (row.body) return { required: !row.body.safeParse(undefined).success,
    content: content(component(row.operationId + 'Body', row.body)) };
  if (row.upload) {
    const { field, maxBytes, token } = row.upload;
    assert(field && Number.isInteger(maxBytes) && maxBytes > 0);
    return { required: true, content: content({ type: 'object',
      required: [field, ...(token ? [token] : [])], properties: {
        [field]: { type: 'string', format: 'binary', 'x-max-bytes': maxBytes },
        ...(token ? { [token]: { type: 'string', minLength: 1 } } : {}),
      } }, 'multipart/form-data') };
  }
  if (row.binary) {
    assert(row.binary.media.length && row.binary.maxBytes > 0);
    return { required: true, content: Object.fromEntries(row.binary.media.map(media =>
      [media, { schema: { type: 'string', format: 'binary', 'x-max-bytes': row.binary.maxBytes } }])) };
  }
}
for (const row of operations) {
  const { operationId, method, description, result, media, code = 200, rejection, group } = row;
  const path = (group === 'probes' ? '' : '/api/v1/admin') + row.path;
  assert(/^[A-Za-z][A-Za-z\d]+$/.test(operationId) && !ids.has(operationId), 'Duplicate or invalid operation ' + operationId);
  ids.add(operationId);
  assert.equal([result, media, rejection].filter(Boolean).length, 1, 'One response contract per operation ' + path);
  assert([row.upload, row.binary, row.body].filter(Boolean).length < 2, 'Ambiguous request ' + path);
  assert(description?.trim() && row.path.startsWith('/') && !paths[path]?.[method], 'Invalid registration ' + method + ' ' + path);
  assert(['get', 'post', 'put', 'patch', 'delete'].includes(method));
  const parameters = [...params('path', row.params, []), ...params('query', row.query, row.required ?? []),
    ...params('header', row.headers, [])];
  assert.deepEqual([...path.matchAll(/\{(\w+)\}/g)].map(m => m[1]).sort(),
    parameters.filter(p => p.in === 'path').map(p => p.name).sort(), path);
  const requestBody = input(row);
  const payload = media ? Object.fromEntries([media].flat().map(type =>
    [type, { schema: { type: 'string', format: 'binary' } }])) :
    result ? content(component(operationId + 'Reply', result)) : null;
  const security = row.path === '/line/webhook' ? [{ lineSignature: [] }] : row.public ? [] : [{ bearerAuth: [] }];
  const responses = rejection ? { [rejection]: fail, default: fail }
    : { [code]: { description: 'Existing wire representation.', content: payload }, default: fail };
  if (row.projection) {
    assert(row.media && group === 'catalog' && method === 'get');
    responses[code].headers = { 'x-pharmacy-projection': {
      required: true, description: 'Scoped export format. Do not save an unmarked legacy file.',
      schema: { type: 'string', const: row.projection },
    } };
  }
  if (row.responseHeaders) {
    assert(!rejection && !row.projection, 'Conflicting response headers');
    responses[code].headers = Object.fromEntries(
      params('header', row.responseHeaders, []).map(({ name, required, schema }) => [name, { required, schema }])
    );
  }
  for (const status of row.errorStatuses ?? []) {
    assert(Number.isInteger(status) && status >= 400 && status < 600 && !responses[status], 'Invalid failure status');
    responses[status] = fail;
  }
  if (row.notReady) responses[503] = { description: 'Service unavailable.', content: content(component('NotReady', row.notReady)) };
  (paths[path] ??= {})[method] = { operationId, description, security, tags: [group],
    ...(parameters.length ? { parameters } : {}), ...(requestBody ? { requestBody } : {}), responses };
}
const document = {
  openapi: '3.1.0', info: { title: 'Pharmacy administrative and POS operations', version: '1.0.0' },
  components: {
    securitySchemes: {
      bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' },
      lineSignature: { type: 'apiKey', in: 'header', name: 'X-Line-Signature' },
    }, schemas,
  }, paths,
};
const url = new URL('packages/contracts/src/v1/admin.openapi.json', root);
const rendered = JSON.stringify(document, null, 2) + '\n';
if (mode === '--write') await writeFile(url, rendered);
else assert((await readFile(url, 'utf8')) === rendered, 'Refresh the v1 HTTP operation document');
console.log('Checked ' + ids.size + ' operations from ' + groups.join(', '));
