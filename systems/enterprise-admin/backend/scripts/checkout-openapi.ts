// Run from backend/ after installing the backend lockfile.
import assert from 'node:assert/strict';
import { readFileSync, writeFileSync } from 'node:fs';
import path from 'node:path';
import { z } from 'zod';
import { intentDocument } from './checkout-intent-openapi';
import { reservationDocument } from './reservations-openapi';
import { checkoutSchema, checkoutCommandQuerySchema, packageCheckoutSchema } from '../src/modules/pos/pos.schema';

const file = path.resolve(__dirname, '../../packages/contracts/src/v1/checkout-command.openapi.json');
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const string = { type: 'string', minLength: 1 };
const amount = { anyOf: [{ type: 'number', minimum: 0 }, { type: 'string', pattern: '^(?:0|[1-9][0-9]*)(?:\\.[0-9]+)?(?![\\s\\S])' }] };
const object = (properties: Record<string, unknown>) => ({ type: 'object', required: Object.keys(properties), properties });
const wire = (schema: unknown) => ({ 'application/json': { schema } });
const success = (data: unknown) => object({ success: { const: true }, data });
const input = z.toJSONSchema(checkoutSchema.body, { io: 'input' });
const id = z.toJSONSchema(checkoutCommandQuerySchema.params.shape.commandId, { io: 'input' });
const errors = { default: { description: 'Legacy error code and message with additive command outcome metadata.', content: wire(object({
  success: { const: false }, error: { ...object({ code: string, message: string }), properties: { code: string, message: string,
    command: { $ref: '../v2/command.openapi.json#/components/schemas/CommandErrorV2' } } },
})) } };
const receipt = object({ id: string, orderNumber: string, paymentMethod: string, totalAmount: amount, items: { type: 'array', minItems: 1,
  items: object({ productId: string, quantity: { type: 'integer', minimum: 1 }, unitPrice: amount, finalUnitPrice: amount }) } });
const command = { oneOf: [object({ commandId: id, status: { const: 'UNKNOWN' } }),
  object({ commandId: id, status: { const: 'SUCCEEDED' }, payloadHash: { type: 'string', pattern: '^[0-9a-f]{64}$' }, result: ref('CheckoutReceiptV1') })] };
const security = [{ posBearer: [] }];
const document = {
  openapi: '3.1.0', info: { title: 'POS checkout and recovery', version: '1.0.0' },
  paths: {
    '/api/v1/admin/pos/checkout': { post: { operationId: 'postCheckoutV1', security, requestBody: { required: true, content: wire(input) },
      responses: { '201': { description: 'Original committed receipt', content: wire(success(ref('CheckoutReceiptV1'))) }, ...errors } } },
    '/api/v1/admin/pos/checkout-commands/{commandId}': { get: { operationId: 'getCheckoutCommandV1', security,
      parameters: [{ name: 'commandId', in: 'path', required: true, schema: id }],
      responses: { '200': { description: 'Stored command result or unknown outcome', content: wire(success(command)) }, ...errors } } },
  },
  components: { securitySchemes: { posBearer: { type: 'http', scheme: 'bearer' } }, schemas: { CheckoutReceiptV1: receipt } },
};
const packageInput = z.toJSONSchema(packageCheckoutSchema.body, {io: 'input'});
const lines = packageInput.properties!.cartItems;
Object.assign(lines, {contains: {required: ['packageRevisionId','packageCount']}});
Object.assign(lines.items, {dependentRequired: {packageRevisionId:['packageCount'], packageCount:['packageRevisionId']}});
const packageDocument = {
  openapi: document.openapi, info: {title:'POS reviewed package checkout and recovery',version:'2.0.0'},
  components: document.components,
  paths: {
    '/api/v1/admin/pos/package-checkouts': {post: {...document.paths['/api/v1/admin/pos/checkout'].post,
      operationId:'postPackageCheckoutV2',requestBody:{required:true,content:wire(packageInput)}}},
    '/api/v1/admin/pos/package-checkouts/{commandId}': {get:{...document.paths['/api/v1/admin/pos/checkout-commands/{commandId}'].get,
      operationId:'getPackageCheckoutV2'}},
  },
};
for (const [target, spec] of [[file,document],[path.resolve(path.dirname(file),'../v2/package-checkout.openapi.json'),packageDocument],
  [path.resolve(path.dirname(file), '../v2/reservations.openapi.json'), reservationDocument],
  [path.resolve(path.dirname(file), '../v2/checkout-intents.openapi.json'), intentDocument(input, packageInput)]] as const) {
  const expected = JSON.stringify(spec, null, 2) + '\n';
  if (process.argv[2] === '--write') writeFileSync(target, expected);
  else {
    assert.equal(process.argv[2], '--check');
    assert.equal(readFileSync(target, 'utf8'), expected, 'Stale checkout OpenAPI document');
  }
}
