// Inputs are the original v2 hold and v3 checkout commands. Only the queue
// observation has a new availabilityVersion. Business comparisons remain runtime checks.
import { z } from 'zod';
import * as stock from '../src/modules/inventory/reservations.schema';
import { reservedCheckoutSchema, reservedReceipt, reservedCommand } from '../src/modules/pos/reserved-checkout.generated';

const schema = (value: z.ZodType, io: 'input' | 'output' = 'input') => {
  const { $schema, ...result } = z.toJSONSchema(value, { io });
  return result;
};
const body = (value: unknown) => ({ 'application/json': { schema: value } });
const parameter = (name: string, type: z.ZodType, required = false) =>
  ({ name, in: 'query', required, schema: schema(type) });
const path = (name: string) => ({ name, in: 'path', required: true, schema: schema(z.uuid()) });

const failure = { $ref: '#/components/schemas/Failure' };
// Only these POS endpoints install checkoutErrorContract. Keep the legacy
// envelope readable and describe command metadata when the server supplies it.
const checkoutFailure = { allOf: [
  failure,
  { type: 'object', properties: { error: { type: 'object', properties: {
    command: { $ref: './command.openapi.json#/components/schemas/CommandErrorV2' },
  } } } },
] };

function operation(operationId: string, description: string, data: z.ZodType,
  parameters: object[] = [], input?: z.ZodType, code = 200, errorSchema: object = failure) {
  return {
    operationId, description, security: [{ bearerAuth: [] }],
    ...(parameters.length ? { parameters } : {}),
    ...(input ? { requestBody: { required: true, content: body(schema(input)) } } : {}),
    responses: {
      [code]: { description: 'Validated response for this request.', content: body(schema(z.object({ success: z.literal(true), data }), 'output')) },
      default: { description: 'No successful receipt. On an uncertain outcome retain the same command and query before retry.',
        content: body(errorSchema) },
    },
  };
}

const ops = '/api/v1/admin/inventory/operations/';
const sales = '/api/v1/admin/pos/reserved-checkouts';
const lookup = stock.reservationFilter.shape;
export const reservationDocument = {
  openapi: '3.1.0', info: { title: 'Stock reservation, original receipt lookup and scoped POS delivery', version: '2.0.0' },
  paths: {
    [ops + 'reservations']: {
      get: operation('listReservationsV2',
        'One store, read:orders and read:products. Ascending reservation ID, 25 rows. The after cursor is exclusive. '
        + 'Open includes overdue occupancy. The UTC observedAt and filter identify this page. An eligible line is only a hint for this hold, never available-to-promise.',
        stock.currentReservationPage, [parameter('state', lookup.state), parameter('productId', lookup.productId), parameter('after', lookup.after)]),
      post: operation('postReservationV2',
        'Single original command. Creation requires create:orders. Renewal, release, cancellation, expiry and acknowledgement require update:orders.',
        stock.reservationPosted, [], stock.reservationCommand),
    },
    [ops + 'reservations/{reservationId}']: {
      get: operation('readReservationV2', 'One reservation. Descending revision, at most 100 events, exclusive beforeRevision. No operator notes.',
        stock.reservationDetail, [path('reservationId'), parameter('beforeRevision', stock.reservationHistory.shape.beforeRevision)]),
    },
    [ops + 'reservation-commands/{commandId}']: {
      get: operation('recoverReservationV2', 'Same operator, store and action. UNKNOWN is not evidence of rollback.',
        stock.reservationRecovered, [path('commandId'), parameter('action', stock.reservationCommandQuery.shape.action, true)]),
    },
    [ops + 'reservation-replay/{productId}']: {
      get: operation('compareReservationsV2', 'One product in the current store, sorted by balance ID. Exact signed strings. No writes.',
        stock.reservationReplay, [path('productId')]),
    },
    [sales]: {
      post: operation('postReservedSaleV3', 'Mandatory version 3. One hold, line, payment and original shift, no discount. Returns the committed order and delivery.',
        reservedReceipt, [], reservedCheckoutSchema.body, 201, checkoutFailure),
    },
    [sales + '/{commandId}']: {
      get: operation('recoverReservedSaleV3', 'Only the operator and store of the version 3 command. Match the payload hash and original reservation before accepting.',
        reservedCommand, [path('commandId')], undefined, 200, checkoutFailure),
    },
  },
  components: {
    securitySchemes: { bearerAuth: { type: 'http', scheme: 'bearer' } },
    schemas: { Failure: schema(z.object({ success: z.literal(false), error: z.object({ code: z.string(), message: z.string() }) })) },
  },
};
