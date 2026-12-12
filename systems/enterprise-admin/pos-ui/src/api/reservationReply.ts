import { CheckoutResultConflict } from '../../../packages/contracts/src/v1/checkout-result';
import type { AxiosResponse } from 'axios';
import type { ApiSuccess, CheckoutCommandResult } from '@pharmasaas/types';
import { readReservationPage, reservationDetail } from '../../../packages/contracts/src/v2/reservations';
import { reservedCommand, reservedReceipt } from '../../../packages/contracts/src/v2/reserved-checkout';

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

const envelope = new Set(['success', 'data', 'error', 'version', 'resultVersion', 'schemaVersion']);
function compatible(row: Record<string, unknown>) {
  return row.error == null && (row.success === undefined || row.success === true) && row.payloadVersion === undefined
    && ['version', 'resultVersion', 'schemaVersion'].every(key => row[key] === undefined || row[key] === 1);
}

// Selection schemas project display fields. Check declared reader metadata
// before projection so a rejected page or row cannot become a pickup quote.
function selection(raw: unknown) {
  if (!object(raw)) throw new Error('無法核對保留明細');
  const values = [raw, raw.filter, raw.scope, raw.policy, raw.line,
    ...(Array.isArray(raw.items) ? raw.items : []), ...(Array.isArray(raw.history) ? raw.history : [])];
  if (values.some(value => object(value) && (!compatible(value) || value.data !== undefined
      || value.result !== undefined || value.status !== undefined))) throw new Error('無法核對保留明細');
  return raw;
}

// Transport status and wire version must agree before the selection, intent
// and original step can be matched to the current cashier by the caller.
function verified<T>(response: AxiosResponse<unknown>, status: 200 | 201, read: (data: unknown) => T) {
  const wire = response.data;
  if (response.status !== status || !object(wire) || wire.success !== true || !object(wire.data)) {
    throw new Error('無法核對保留交易回覆，請先查回原單');
  }
  if (!compatible(wire) || !compatible(wire.data) || Object.keys(wire).some(key => !envelope.has(key))) {
    throw new CheckoutResultConflict('Inconsistent delivery response');
  }
  const data: ApiSuccess<T> = { success: true, data: read(wire.data) };
  return { ...response, data };
}

export const pickupReplies = {
  page: (response: AxiosResponse<unknown>, after?: string) =>
    verified<unknown>(response, 200, raw => readReservationPage(selection(raw), { state: 'open', after })),
  detail: (response: AxiosResponse<unknown>) => verified<unknown>(response, 200, raw => reservationDetail.parse(selection(raw))),
  sale: (response: AxiosResponse<unknown>) => verified<unknown>(response, 201, raw => {
    const result = reservedReceipt.safeParse(raw);
    if (!result.success) throw new CheckoutResultConflict('Inconsistent delivery receipt');
    return result.data;
  }),
  command: (response: AxiosResponse<unknown>) =>
    verified<CheckoutCommandResult>(response, 200, raw => {
      const result = reservedCommand.safeParse(raw);
      if (result.success) return result.data;
      if (object(raw) && (raw.status === 'SUCCEEDED' || 'result' in raw || 'payloadHash' in raw)) {
        throw new CheckoutResultConflict('Inconsistent delivery command');
      }
      throw new Error('無法確認交付狀態，請使用原命令查回');
    }),
};
