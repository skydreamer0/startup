import {
    appendCloseCorrectionV2, calculateSettlementV1, closeStoreDayV2, confirmSettlementV1, createSettlementV1,
    listSettlementsV1, readCloseCorrectionsV2, readSettlementV1, readStoreDayV2,
} from './contract-client.generated';
import {
    calculateSettlementBody, calculationResult, confirmedSettlementResult, correctionBody, correctionHistoryResult,
    correctionResult, createdSettlementResult, createSettlementBody, expectRegister, listSettlementsResult,
    readRegister, registerId, settlementDetailResult, settlementQuery, storeDayCloseBody, storeDayClosedResult,
    storeDayParams, storeDayQuery, storeDayResult, type CorrectionBody,
} from '../../../packages/contracts/src/v1/register';

const once = { timeout: 15000, _retry: true };
const dayParams = (day: string) => storeDayParams.parse({ day });

export const settlementsApi = {
    getAll: async (filters: { shiftId?: string; startDate?: string; endDate?: string } = {}, signal?: AbortSignal) => {
        const params = settlementQuery.parse(filters);
        const result = readRegister(listSettlementsResult, await listSettlementsV1({ params, signal }));
        expectRegister(result.data.every(row =>
            row.shiftId === row.shift.id && (!params.shiftId || row.shiftId === params.shiftId)
            && (!params.startDate || Date.parse(row.date) >= Date.parse(params.startDate))
            && (!params.endDate || Date.parse(row.date) <= Date.parse(params.endDate))));
        return result;
    },
    getById: async (id: string) => {
        const result = readRegister(settlementDetailResult, await readSettlementV1(registerId.parse({ id })));
        const row = result.data;
        expectRegister(row.id === id && row.shiftId === row.shift.id && row.shift.staffId === row.shift.staff.id);
        return result;
    },
    calculate: async (shiftId: string) => {
        const body = calculateSettlementBody.parse({ shiftId });
        const result = readRegister(calculationResult, await calculateSettlementV1(body));
        expectRegister(result.data.shiftId === shiftId);
        return result;
    },
    create: async (payload: ReturnType<typeof createSettlementBody.parse>) => {
        const body = createSettlementBody.parse(payload);
        const result = readRegister(createdSettlementResult, await createSettlementV1(body, once), 201);
        const row = result.data;
        expectRegister(row.shiftId === body.shiftId && row.shift.id === body.shiftId && row.confirmedAt === null
            && Date.parse(row.date) === Date.parse(body.date) && row.totalOrders === body.totalOrders
            && row.notes === (body.notes ?? null)
            && (['totalSales', 'cashAmount', 'cardAmount', 'linePayAmount', 'otherAmount'] as const)
                .every(key => Number(row[key]) === body[key]));
        return result;
    },
    confirm: async (id: string) => {
        const response = await confirmSettlementV1(registerId.parse({ id }), undefined, once);
        const result = readRegister(confirmedSettlementResult, response);
        expectRegister(result.data.id === id);
        return result;
    },
};

export const storeDayApi = {
    read: async (date: string, page: number, signal?: AbortSignal) => {
        storeDayQuery.parse({ page: String(page) });
        const response = await readStoreDayV2(dayParams(date), { signal, params: { page } });
        if (response.status === 401 || response.status === 403) throw { status: response.status };
        try {
            const { data } = readRegister(storeDayResult, response, 200, 2);
            expectRegister(data.date === date && data.page === page);
            return data;
        } catch {
            throw new Error('日結回應與查詢不符');
        }
    },
    close: async (date: string, storeId: string, fingerprint: string) => {
        const body = storeDayCloseBody.parse({ fingerprint });
        const response = await closeStoreDayV2(dayParams(date), body, once);
        const { data } = readRegister(storeDayClosedResult, response, 200, 2);
        expectRegister(data.date === date && data.storeId === storeId && data.fingerprint === fingerprint);
        return data;
    },
    history: async (date: string, closeId: string, fingerprint: string, signal?: AbortSignal) => {
        const response = await readCloseCorrectionsV2(dayParams(date), { signal });
        const { data } = readRegister(correctionHistoryResult, response, 200, 2);
        expectRegister(data.closeId === closeId && data.fingerprint === fingerprint);
        return data;
    },
    append: async (date: string, input: CorrectionBody) => {
        const body = correctionBody.parse(input);
        const response = await appendCloseCorrectionV2(dayParams(date), body, once);
        const { data } = readRegister(correctionResult, response, 200, 2);
        expectRegister(data.id === body.id && data.revision === body.expectedRevision + 1);
        return data;
    },
};
