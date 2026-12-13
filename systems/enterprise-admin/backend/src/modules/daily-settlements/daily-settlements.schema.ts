import {
  calculateSettlementBody, createSettlementBody, noRegisterQuery, settlementQuery,
} from '../../kernel/v1/register.generated';

export const createDailySettlementSchema = { body: createSettlementBody, query: noRegisterQuery };
export const calculateSettlementSchema = { body: calculateSettlementBody, query: noRegisterQuery };
export const getDailySettlementsSchema = { query: settlementQuery };
