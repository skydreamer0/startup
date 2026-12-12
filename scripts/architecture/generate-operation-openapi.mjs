// Run after generate-command-contract.mjs. Only backend's locked zod and tsx
// are used. Generation cannot update the reviewed compatibility fingerprints.
import assert from 'node:assert/strict';
import { readFile, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';

const mode = process.argv[2];
assert.ok(['--check', '--write'].includes(mode));
const root = new URL('../../systems/enterprise-admin/', import.meta.url);
const require = createRequire(new URL('backend/package.json', root));
require('tsx/cjs');
const { z } = require('zod');
const load = name => require(fileURLToPath(new URL('backend/src/' + name + '.generated.ts', root)));
const orders = load('modules/orders/order-contract');
const general = load('modules/orders/general-order');
const stock = load('modules/inventory/operations.contract');
const overview = load('modules/inventory/inventory-overview');
const ledger = load('modules/inventory/stock-ledger-replay');
const checkout = load('modules/pos/checkout-command');
const refund = load('application/refund/refund.schema');
const command = JSON.parse(await readFile(new URL('packages/contracts/src/v2/command.openapi.json', root), 'utf8'));

function schema(type, io = 'input') {
  const { $schema, ...wire } = z.toJSONSchema(type, { io });
  return wire;
}
const content = schema => ({ 'application/json': { schema } });
const failure = schema(stock.stockFailure);
failure.properties.error.properties.command = { $ref: '#/components/schemas/CommandErrorV2' };
const paths = {};
const admin = '/api/v1/admin';
const ops = '/inventory/operations/';
function add(path, operationId, description, result, { body, params, query, required = [], code = 200, readOnly = false, method = body ? 'post' : 'get' } = {}) {
  const parameters = [];
  for (const [location, obj] of [['path', params], ['query', query]]) {
    if (obj) for (const [name, type] of Object.entries(obj.shape)) {
      const must = location === 'path' || required.includes(name);
      parameters.push({ name, in: location, required: must, schema: schema(type) });
    }
  }
  const operation = {
    operationId, description, security: [{ bearerAuth: [] }],
    ...(parameters.length ? { parameters } : {}),
    ...(body ? { requestBody: { required: true, content: content(schema(body)) } } : {}),
    responses: {
      [code]: { description: 'Server DTO as consumed by the versioned reader.', content: content(result) },
      default: { description: readOnly ? 'Read failed. Do not substitute an empty list or zero.'
        : 'Preserve the intent on unknown, conflict or transport failure. Legacy responses may omit command metadata.',
        content: content({ $ref: '#/components/schemas/Failure' }) },
    },
  };
  const key = admin + path;
  assert(!paths[key]?.[method], 'duplicate operation ' + key);
  (paths[key] ??= {})[method] = operation;
}

add(ops + 'overview', 'readInventoryOverviewV2',
  'One read:products store snapshot. Unknown and repeated filters are rejected. Page starts at 1 (maximum 1000000), limit defaults to 25 (maximum 100). '
  + 'Near expiry sorts by next expiry nulls last, then name and ID. Otherwise name then ID. Summary is over search matches before risk paging. '
  + 'observedAt is the UTC query reference, not a future stock promise. A null quantity is unknown.',
  schema(overview.inventoryOverviewResponse, 'output'), { query: overview.overviewQuery, readOnly: true });
add(ops + 'ledger-replay/{productId}', 'readStockLedgerV2',
  'One scoped product, all physical deltas by location, lot (nulls last), then disposition. Signed integer strings. '
  + 'Not a reservation replay or repair. Results compare values in one statement, not a persisted watermark.',
  schema(ledger.stockLedgerResponse, 'output'), { params: ledger.stockLedgerParams, readOnly: true });
const names = {
  'purchase-lines': 'createPurchaseLine', 'receipt-approvals': 'approveReceipt', deliveries: 'postDelivery',
  returns: 'receivePhysicalReturn', 'return-releases': 'releaseReturn', 'return-dispositions': 'disposeReturn',
};
assert.deepEqual(Object.keys(names), [...stock.stockActions]);
for (const action of stock.stockActions) {
  add(ops + action, names[action] + 'V2',
    'Original action, actor, scope and command ID. Retry only the same intent. Permissions, policy, source revision, '
    + 'package conversion, disposition and quantity conservation remain server decisions.',
    schema(stock.stockResponses[action], 'output'), { body: stock.stockRequests[action] });
}
add(ops + 'commands/{commandId}', 'readStockCommandV2',
  'Exactly one action. Original actor and store, current read and action permissions. Match the command, action, version and payload hash. '
  + 'UNKNOWN is not proof of rollback. This read never posts stock.',
  schema(stock.stockCommandResponse, 'output'),
  { params: stock.stockCommandParams, query: stock.stockCommandQuery, required: ['action'] });

add('/orders', 'listOrdersV1',
  'All visible general and POS orders filtered by customer or status. Newest first by createdAt then ID. Legacy unpaged response.',
  schema(orders.orderListResponse, 'output'), { query: orders.orderFilter, readOnly: true });
add('/orders', 'createPendingOrderV1',
  'Original general order, debits on creation. No automatic retry or POS receipt. Check the original order on loss of response.',
  schema(orders.orderCreatedResponse, 'output'), { body: orders.createOrderBody, code: 201 });
add('/orders/{id}', 'readOrderV1',
  'Single order including the associated batch lot references, with only name and phone for the order contact.',
  schema(orders.orderDetailResponse, 'output'), { params: orders.orderParams, readOnly: true });
add('/orders/{id}/status', 'setOrderStatusV1',
  'Unpaid general order status only. Neither a sale, a payment, a refund nor an inventory reversal.',
  schema(orders.orderStatusResponse, 'output'), { params: orders.orderParams, body: orders.updateOrderBody, method: 'patch' });
add('/pos/orders/today', 'readTodayOrdersV1',
  'Today in Taipei, optionally scoped to shift. Latest 200 by createdAt then ID descending. No patient profile or inventory cost.',
  schema(orders.posTodayResponse, 'output'), { query: orders.todayOrdersQuery, readOnly: true });
add('/pos/orders/{orderId}', 'readPosOrderV1',
  'One order across business days. Match the requested order before opening the local refund flow.',
  schema(orders.posOrderResponse, 'output'), { params: orders.posOrderParams, readOnly: true });

// The UUID readers normalize case. Describe what the consumer accepts (input),
// not the transformed JavaScript values. These are local registrations only.
add('/pos/refund-original', 'readRefundOriginalV2',
  'Exact POS order number. No fuzzy customer search or payment provider action.',
  schema(refund.refundOriginalResponse), { query: refund.refundOriginalQuery, required: ['orderNumber'] });
add('/pos/orders/{orderId}/refund-options', 'readRefundOptionsV2',
  'Single original order, remaining lines and payment balances at the returned revision.',
  schema(refund.refundOptionsResponse), { params: refund.refundOptionsParams });
add('/pos/refund-commands', 'registerRefundV2',
  'Register against the original order, policy and revision. Does not receive inventory or initiate an external payment.',
  schema(refund.refundCommandResponse), { body: refund.refundBody, code: 201 });
add('/pos/refund-commands/{commandId}', 'readRefundCommandV2',
  'Original command ID with current refund authority. Preserve pending intent on UNKNOWN.',
  schema(refund.refundCommandResponse), { params: refund.refundCommandParams });
add('/pos/orders/{orderId}/refund', 'registerLegacyRefundV1',
  'Legacy whole order status change. Minimal consumer projection of the returned order, not a v2 refund event.',
  schema(checkout.refundOrderResponse), { params: checkout.refundOrderSchema.params, body: checkout.refundOrderSchema.body });

add('/orders/v2/commands', 'postGeneralOrderV2',
  'Create one unpaid general order using the active actor and store. Requires read:orders and create:orders. '
  + 'Exact unit prices are checked after product locks. Revision zero denotes creation. Replay only the identical command. '
  + 'The receipt contains no contact details, delivery address, inventory cost or payment.',
  schema(general.generalOrderPosted, 'output'), { body: general.generalOrderCommand, code: 201 });
add('/orders/v2/commands/{commandId}', 'readGeneralOrderV2',
  'Same actor, store and grants. Read the immutable creation receipt even after later status changes. '
  + 'UNKNOWN must never trigger a fallback to the unkeyed POST. No writes or payment actions.',
  schema(general.generalOrderRead, 'output'), { params: general.generalOrderParams, readOnly: true });

const document = {
  openapi: '3.1.0', info: { title: 'Inventory activity, order and refund contracts', version: '2.0.0' },
  components: { securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer', bearerFormat: 'JWT' } },
    schemas: { CommandErrorV2: command.components.schemas.CommandErrorV2, Failure: failure } },
  paths,
};
const file = new URL('packages/contracts/src/v2/operations.openapi.json', root);
const expected = JSON.stringify(document, null, 2) + '\n';
if (mode === '--write') await writeFile(file, expected);
else assert.equal(await readFile(file, 'utf8'), expected, 'Stale inventory, order or refund OpenAPI');
