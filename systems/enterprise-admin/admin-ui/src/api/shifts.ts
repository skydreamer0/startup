import {
    closeShiftV1, deleteShiftV1, listShiftsV1, openShiftV1, readShiftV1,
} from './contract-client.generated';
import {
    closeShiftBody, deletedShiftResult, expectRegister, listShiftsResult, openShiftBody, readClosedShift,
    readOpenedShift, readRegister, registerId, shiftDetailResult, shiftQuery,
} from '../../../packages/contracts/src/v1/register';

export type Shift = ReturnType<typeof listShiftsResult.parse>['data'][number];

// No automatic replay of legacy writes after refresh. A lost response needs
// a fresh read of the original employee or shift.
const once = { timeout: 15000, _retry: true };

export const shiftsApi = {
    getAll: async (filters: { status?: string } = {}, signal?: AbortSignal) => {
        const params = shiftQuery.parse(filters);
        const result = readRegister(listShiftsResult, await listShiftsV1({ params, signal }));
        expectRegister(result.data.every(row => row.staffId === row.staff.id && (!params.status || row.status === params.status)));
        return result;
    },

    getById: async (id: string) => {
        const result = readRegister(shiftDetailResult, await readShiftV1(registerId.parse({ id })));
        const row = result.data;
        expectRegister(row.id === id && row.staffId === row.staff.id && row.settlements.every(item => item.shiftId === id));
        return result;
    },

    create: async (payload: { staffId: string; openingCash?: number; notes?: string }) => {
        const body = openShiftBody.parse(payload);
        return readOpenedShift(await openShiftV1(body, once), body);
    },

    close: async (id: string, payload: { closingCash: number; notes?: string }) => {
        const body = closeShiftBody.parse(payload);
        return readClosedShift(await closeShiftV1(registerId.parse({ id }), body, once), id, body);
    },

    delete: async (id: string) => readRegister(deletedShiftResult, await deleteShiftV1(registerId.parse({ id }), once)),
};
