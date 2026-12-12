import { CheckoutResultConflict } from '../../../packages/contracts/src/v1/checkout-result';
import type { AxiosResponse } from 'axios';
import type { ApiSuccess, CheckoutCommandResult } from '@pharmasaas/types';
import { coherentEnvelope, coherentRecord, reservationSelection } from '../../../packages/contracts/src/v2/reservation-wire';
import { readReservationPage, reservationDetail } from '../../../packages/contracts/src/v2/reservations';
import { reservedCommand, reservedReceipt } from '../../../packages/contracts/src/v2/reserved-checkout';

function object(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

// Transport status and wire version must agree before the selection, intent
// and original step can be matched to the current cashier by the caller.
function verified<T>(response: AxiosResponse<unknown>, status: 200 | 201, read: (data: unknown) => T) {
  const wire = response.data;
  if (response.status !== status || !object(wire) || wire.success !== true || !object(wire.data)) {
    throw new Error('無法核對保留交易回覆，請先查回原單');
  }
  if (!coherentEnvelope(wire) || !coherentRecord(wire.data)) {
    throw new CheckoutResultConflict('Inconsistent delivery response');
  }
  const data: ApiSuccess<T> = { success: true, data: read(wire.data) };
  return { ...response, data };
}

export const pickupReplies = {
  page: (response: AxiosResponse<unknown>, after?: string) =>
    verified<unknown>(response, 200, raw => readReservationPage(reservationSelection(raw), { state: 'open', after })),
  detail: (response: AxiosResponse<unknown>) => verified<unknown>(response, 200, raw => reservationDetail.parse(reservationSelection(raw))),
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
