import { z } from 'zod';
import {
  prepareIntentSchema, reportIntentSchema, identifyIntentSchema, ackIntentSchema, resolveIntentSchema,
} from '../src/modules/pos/checkout-intent.schema';
import { checkoutCommandQuerySchema } from '../src/modules/pos/pos.schema';

const input = (schema: z.ZodType) => z.toJSONSchema(schema, { io: 'input' });
const ref = (name: string) => ({ $ref: '#/components/schemas/' + name });
const wire = (schema: unknown) => ({ 'application/json': { schema } });
const text = { type: 'string', minLength: 1 };
const digest = { type: 'string', pattern: '^[0-9a-f]{64}$' };
const id = input(checkoutCommandQuerySchema.params.shape.commandId);
const command = { name: 'commandId', in: 'path', required: true, schema: id };
const list = { type: 'array', items: ref('Intent') };
const ack = { type: 'object', required: ['commandId', 'checkoutDraftWatermark'], properties: {
  commandId: id, checkoutDraftWatermark: text,
} };

function operation(operationId: string, description: string, keyed: boolean, response: object, request?: z.ZodType) {
  const schema = request && input(request);
  // Pin both request variants to the *same* v1/v2 schemas used by checkout-openapi,
  // including package count, dependent fields and revision. V3 is never a cashier intent.
  if (schema?.properties?.payload) {
    schema.properties.payload = { oneOf: [ref('CashierPayload'), ref('PackagePayload')] };
  }
  return {
    operationId, description, security: [{ posBearer: [] }],
    ...(keyed ? { parameters: [command] } : {}),
    ...(schema ? { requestBody: { required: true, content: wire(schema) } } : {}),
    responses: {
      200: { description: 'Scoped original intent evidence or acknowledgement; never an instruction to retry a sale.',
        content: wire({ type: 'object', required: ['success','data'], properties: { success: { const: true }, data: response } }) },
      default: { description: 'Unavailable, invalid, conflicting or inaccessible intent; do not assume a sale or rejection.',
        content: wire({ type: 'object', required: ['success','error'], properties: {
          success: { const: false }, error: { type: 'object', required: ['code','message'], properties: { code: text, message: text } },
        } }) },
    },
  };
}

export function intentDocument(cashier: object, pack: object) {
  return {
    openapi: '3.1.0',
    info: { title: 'Cashier intent recovery', version: '2.0.0',
      description: 'Available only when recovery version 2 is advertised. Requires manage:pos and current scope. Not a stock hold. Private, no-store.' },
    paths: {
      '/api/v1/admin/pos/checkout-intents': {
        get: operation('listCheckoutIntentsV2', 'List the current cashier’s outstanding cases.', false, list),
        post: operation('reserveCheckoutIntentV2', 'Reserve the cashier command. Only canSubmit=true grants a single-use X-Checkout-Reservation for its v1/v2 POST. Never send this header on stock delivery.', false, ref('Intent'), prepareIntentSchema.body),
      },
      '/api/v1/admin/pos/checkout-intents/{commandId}': {
        get: operation('readCheckoutIntentV2', 'Read the original cashier intent without posting.', true, ref('Intent')),
      },
      '/api/v1/admin/pos/checkout-intents/{commandId}/identify': {
        post: operation('identifyCheckoutIntentV2', 'Link a candidate to a verified original for this cashier.', true, ref('Intent'), identifyIntentSchema.body),
      },
      '/api/v1/admin/pos/checkout-intents/{commandId}/review': {
        post: operation('reportCheckoutIntentV2', 'Record conflicting or unknown evidence, not a sale.', true, ref('Intent'), reportIntentSchema.body),
      },
      '/api/v1/admin/pos/checkout-intents/{commandId}/ack': {
        post: operation('acknowledgeCheckoutIntentV2', 'Acknowledge only a confirmed matching receipt.', true, ack, ackIntentSchema.body),
      },
      '/api/v1/admin/pos/checkout-reviews': {
        get: operation('listCheckoutReviewsV2', 'List cases for an authorized reviewer of this store.', false, list),
      },
      '/api/v1/admin/pos/checkout-reviews/{commandId}/resolve': {
        post: operation('resolveCheckoutReviewV2', 'Record a named decision after checking live reviewer rights and original evidence.', true, ref('Intent'), resolveIntentSchema.body),
      },
    },
    components: {
      securitySchemes: { posBearer: { type: 'http', scheme: 'bearer' } },
      schemas: {
        CashierPayload: cashier, PackagePayload: pack,
        Intent: { type: 'object', required: ['commandId','shiftId','actorId','payloadHash','payloadVersion','status','createdAt'],
          properties: {
            commandId: id, shiftId: id, actorId: text, payloadHash: digest, payloadVersion: { enum: [1,2] },
            status: { enum: ['PREPARED','SUCCEEDED','UNKNOWN','CONFLICT','RECONCILED'] },
            createdAt: { type: 'string', format: 'date-time' },
            decision: { enum: ['NO_PAYMENT','ORIGINAL_VERIFIED','PAYMENT_VERIFIED','POST_REJECTED'] },
            submittedCommandId: id, needsIdentification: { type: 'boolean' }, reportedPayloadHash: digest,
            possibleOriginals: { type: 'array', items: { type: 'object', required: ['commandId','createdAt','status'],
              properties: { commandId: id, createdAt: text, status: text, orderNumber: text } } },
            summary: { type: ['object','null'] }, originalOrder: { type: ['object','null'] },
            result: { $ref: '../v1/checkout-command.openapi.json#/components/schemas/CheckoutReceiptV1' },
            canSubmit: { type: 'boolean' }, reservationToken: { ...digest, readOnly: true },
          },
        },
      },
    },
  };
}
