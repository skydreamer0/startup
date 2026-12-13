import api from './client';
import type { ApiSuccess, CheckoutPayload } from '@pharmasaas/types';
import { checkoutResponseDataV1 } from '../../../packages/contracts/src/v1/checkout-result';

export type ReviewDecision = 'NO_PAYMENT' | 'PAYMENT_VERIFIED' | 'ORIGINAL_VERIFIED';

export interface IntentKey {
  commandId: string;
  shiftId: string;
  payloadHash: string;
  payloadVersion: number;
}

export interface CheckoutIntent extends IntentKey {
  status: 'PREPARED' | 'UNKNOWN' | 'CONFLICT' | 'SUCCEEDED' | 'RECONCILED';
  decision?: ReviewDecision | 'POST_REJECTED';
  actorId?: string;
  createdAt?: string;
  originalOrder?: {id:string; orderNumber:string; payments:{method:string; amount:string | number}[]};
  result?: unknown;
  canSubmit?: boolean;
  reservationToken?: string;
  submittedCommandId?: string;
  needsIdentification?: boolean;
  possibleOriginals?: {commandId:string;createdAt:string;status:string;orderNumber?:string}[];
  summary?: {paymentMethod:string; totalAmount:string|null; amountSource:string; lineCount:number; items:{productId:string;name:string;quantity:number}[]; payments:{method:string;amount:string}[]};

}

const path = (commandId: string) => '/pos/checkout-intents/' + encodeURIComponent(commandId);

function readIntent(value: unknown): CheckoutIntent {
  if (!value || typeof value !== 'object') throw new Error('原交易紀錄格式錯誤');
  const row = value as CheckoutIntent;
  if (typeof row.commandId !== 'string' || !row.commandId || typeof row.shiftId !== 'string' || !row.shiftId ||
      ![1, 2].includes(row.payloadVersion) || !/^[a-f0-9]{64}$/.test(row.payloadHash) ||
      !['PREPARED','UNKNOWN','CONFLICT','SUCCEEDED','RECONCILED'].includes(row.status)) throw new Error('原交易紀錄格式錯誤');
  return row;
}

function readJournal(envelope: ApiSuccess<CheckoutIntent>) {
  const version = envelope?.data?.payloadVersion;
  if (version !== 1 && version !== 2) throw new Error('原交易版本不符');
  return readIntent(checkoutResponseDataV1(envelope, version));
}

function readList(envelope: ApiSuccess<CheckoutIntent[]>) {
  if (envelope?.success !== true || !Array.isArray(envelope.data)) throw new Error('無法讀取待核對清單');
  return envelope.data.map(readIntent);
}

export const checkoutIntents = {
  reserve: async (key: IntentKey & {draftWatermark:string;payload:CheckoutPayload;observedTotal?:string;distinctFrom?:string}) => readJournal((await api.post<ApiSuccess<CheckoutIntent>>('/pos/checkout-intents', key)).data),
  get: async (commandId: string) => readJournal((await api.get<ApiSuccess<CheckoutIntent>>(path(commandId))).data),
  review: async ({ commandId, ...key }: IntentKey & {payload?:CheckoutPayload;observedTotal?:string}, reason: 'UNKNOWN' | 'CONFLICT') =>
    readJournal((await api.post<ApiSuccess<CheckoutIntent>>(path(commandId) + '/review', { ...key, reason })).data),
  identify: async (candidateId:string, originalCommandId:string) =>
    readJournal((await api.post<ApiSuccess<CheckoutIntent>>(path(candidateId) + '/identify', {originalCommandId})).data),
  list: async () => readList((await api.get<ApiSuccess<CheckoutIntent[]>>('/pos/checkout-intents')).data),
  ack: (key: IntentKey) => api.post<ApiSuccess<{commandId:string;checkoutDraftWatermark?:string}>>(path(key.commandId) + '/ack', {payloadHash:key.payloadHash}),
  listReviews: async () => readList((await api.get<ApiSuccess<CheckoutIntent[]>>('/pos/checkout-reviews')).data),
  resolve: async (commandId: string, decision: ReviewDecision, note: string) =>
    readJournal((await api.post<ApiSuccess<CheckoutIntent>>('/pos/checkout-reviews/' + encodeURIComponent(commandId) + '/resolve', { decision, note })).data),
};
