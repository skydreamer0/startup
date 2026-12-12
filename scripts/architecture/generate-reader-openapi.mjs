// Generate only the installed, compiled reader modules. Run from a repository
// root. The shared emitter also works against an individual feature checkout.
// No database import, HTTP connection, live settings or executable plugin.
import assert from 'node:assert/strict';
import { existsSync, readFileSync, writeFileSync } from 'node:fs';
import { createRequire } from 'node:module';
import { resolve } from 'node:path';

const mode = process.argv[2] ?? '--check';
assert(['--write', '--check'].includes(mode));
const system = resolve('systems/enterprise-admin');
const contracts = resolve(system, 'packages/contracts/src/v2');
const backend = resolve(system, 'backend');
const require = createRequire(resolve(backend, 'package.json'));
require('tsx/cjs');
const { z } = require('zod');
const route = '/api/v1/admin';
const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
const json = schema => ({ 'application/json': { schema } });
const schema = (type, io = 'output') => {
  const { $schema, ...data } = z.toJSONSchema(type, { io, cycles: 'throw' });
  return data;
};
const failure = {
  description: 'No usable result. Refresh the original resource before any further action.',
  content: json({ type: 'object', required: ['success', 'error'], properties: {
    success: { const: false }, error: { type: 'object', properties: { code: { type: 'string' }, message: { type: 'string' } } },
  } }),
};

function publish(name, copy, define) {
  const source = resolve(contracts, name + '.ts');
  const target = resolve(contracts, name + '.openapi.json');
  const mirror = resolve(backend, 'src', copy + '.generated.ts');
  if (!existsSync(source)) {
    assert(!existsSync(target) && !existsSync(mirror), 'Orphaned contract ' + name);
    return;
  }
  const dto = require(mirror);
  const paths = {};
  function add(path, method, operationId, description, reply, options = {}) {
    const parameters = [];
    for (const [location, group] of [['path', options.params], ['query', options.query]]) {
      if (!group) continue;
      for (const [field, type] of Object.entries(group.shape)) {
        parameters.push({ name: field, in: location, required: location === 'path'
          || (options.required ?? []).includes(field), schema: schema(type, 'input') });
      }
    }
    const content = json(schema(reply));
    const headers = {};
    if (options.workbook) {
      parameters.push({ name: 'X-Posted-Page', in: 'header', required: false,
        description: 'Required only for the exact spreadsheet media type. Reuse the displayed page fingerprint.',
        schema: { type: 'string', pattern: '^[0-9a-f]{64}$' } });
      content[mime] = { schema: { type: 'string', format: 'binary' } };
      headers['X-Posted-Page'] = { description: 'Exact fingerprint echoed for workbook responses.',
        schema: { type: 'string', pattern: '^[0-9a-f]{64}$' } };
    }
    const item = paths[route + path] ??= {};
    assert(!item[method]);
    item[method] = { operationId, description, security: [{ bearerAuth: [] }],
      ...(parameters.length ? { parameters } : {}),
      ...(options.body ? { requestBody: { required: true, content: json(schema(options.body, 'input')) } } : {}),
      responses: { 200: { description: 'Validated result for the current store.', content,
        ...(Object.keys(headers).length ? { headers } : {}) }, default: failure },
    };
  }
  define(dto, add);
  const raw = JSON.stringify({
    openapi: '3.1.0', info: { title: 'Pharmacy / ' + name, version: '1.0.0' }, paths,
    components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } } },
  }, null, 2) + '\n';
  if (mode === '--write') writeFileSync(target, raw);
  else assert(readFileSync(target, 'utf8') === raw, 'Refresh ' + name + ' contract');
  console.log(name, Object.values(paths).reduce((n, row) => n + Object.keys(row).length, 0));
}

publish('near-expiry-assistant', 'platform/extensions/near-expiry-assistant', (dto, add) => {
  add('/extensions/near-expiry-assistant', 'get', 'readExpiryAssistantV1',
    'Compiled inventory workbench descriptor. Requires read:products. Null config disables the reader. No command.',
    dto.expiryAssistantResponse);
});
publish('replenishment-preview', 'platform/extensions/replenishment-preview', (dto, add) => {
  add('/extensions/replenishment-preview', 'get', 'readReplenishmentPreviewV1',
    'Compiled preview descriptor. Requires read:products. No targets, supplier orders or inventory changes.',
    dto.replenishmentPreviewResponse);
});
publish('posted-margin', 'modules/reports/posted-margin', (dto, add) => {
  add('/reports/posted-margin', 'get', 'readPostedMarginV1',
    'Taipei month. Requires starter, read:reports, read:products and read:shifts. Unknown costs remain null. '
    + 'Use JSON for the original page. Excel requires the exact spreadsheet Accept value and X-Posted-Page. '
    + 'A changed or empty page is not exported. Page 1..1000000, limit 1..100. Reject repeated or extra query keys.',
    dto.postedMarginResponse, { query: dto.postedMarginQuery, required: ['period'], workbook: true });
});
publish('receipt-ocr', 'platform/jobs/receipt-ocr', (dto, add) => {
  const origin = '/receiving-drafts/{id}/history/{revision}/originals/{assetId}/ocr';
  const read = 'Requires read:products and read:receipt_originals plus ownership of this draft version. ';
  add(origin, 'get', 'readReceiptOcrStatusV1', read + 'Only the latest local job. Reading never schedules recognition.',
    dto.ocrStatusResponse, { params: dto.ocrOriginalParams });
  add(origin, 'post', 'scheduleReceiptOcrV1', read + 'Exact original SHA-256 and explicit predecessor. '
    + 'Recover a lost response by reading current status. No automatic redrive, approval or posting.',
    dto.ocrJobResponse, { params: dto.ocrOriginalParams, body: dto.ocrScheduleBody });
  add(origin + '/{jobId}', 'delete', 'cancelReceiptOcrV1', read + 'Cancels only the named job. CANCELLING is not terminal.',
    dto.ocrCancelResponse, { params: dto.ocrJobParams });
  add(origin + '/{jobId}/proposal', 'get', 'readReceiptOcrProposalV1', read + 'Inspect a completed proposal. '
    + 'Match the original binding before displaying. At most 120 observations and 256 KiB. Manual review is mandatory.',
    dto.ocrProposalResponse, { params: dto.ocrJobParams });
});
