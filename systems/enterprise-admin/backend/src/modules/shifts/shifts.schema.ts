import {
  closeShiftBody, noRegisterQuery, openShiftBody, registerId, shiftQuery,
} from '../../kernel/v1/register.generated';

export const createShiftSchema = { body: openShiftBody, query: noRegisterQuery };
export const closeShiftSchema = { params: registerId, body: closeShiftBody, query: noRegisterQuery };
export const getShiftsSchema = { query: shiftQuery };
