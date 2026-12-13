import {
  reserveCheckoutIntentV2, readCheckoutIntentV2, reportCheckoutIntentV2, identifyCheckoutIntentV2,
  listCheckoutIntentsV2, acknowledgeCheckoutIntentV2, listCheckoutReviewsV2, resolveCheckoutReviewV2,
} from './contract-client.generated';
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

function readIntent(value: unknown): CheckoutIntent {
  if (!value || typeof value !== 'object') throw new Error('原交易紀錄格式錯誤');
  const row = value as CheckoutIntent;
  if (typeof row.commandId !== 'string' || !row.commandId || typeof row.shiftId !== 'string' || !row.shiftId ||
      ![1, 2].includes(row.payloadVersion) || !/^[a-f0-9]{64}$/.test(row.payloadHash) ||
      !['PREPARED','UNKNOWN','CONFLICT','SUCCEEDED','RECONCILED'].includes(row.status)) throw new Error('原交易紀錄格式錯誤');
  return row;
}

function readJournal(value: unknown) {
  const envelope = value as ApiSuccess<CheckoutIntent>;
  const version = envelope?.data?.payloadVersion;
  if (version !== 1 && version !== 2) throw new Error('原交易版本不符');
  return readIntent(checkoutResponseDataV1(envelope, version));
}

function readList(value: unknown) {
  const envelope = value as ApiSuccess<CheckoutIntent[]>;
  if (envelope?.success !== true || !Array.isArray(envelope.data)) throw new Error('無法讀取待核對清單');
  return envelope.data.map(readIntent);
}

export const checkoutIntents = {
  reserve: async (key: IntentKey & {draftWatermark:string;payload:CheckoutPayload;observedTotal?:string;distinctFrom?:string}) =>
    readJournal((await reserveCheckoutIntentV2(key)).data),
  get: async (commandId: string) => readJournal((await readCheckoutIntentV2({ commandId })).data),
  review: async ({ commandId, ...key }: IntentKey & {payload?:CheckoutPayload;observedTotal?:string}, reason: 'UNKNOWN' | 'CONFLICT') =>
    readJournal((await reportCheckoutIntentV2({ commandId }, { ...key, reason })).data),
  identify: async (candidateId:string, originalCommandId:string) =>
    readJournal((await identifyCheckoutIntentV2({ commandId: candidateId }, { originalCommandId })).data),
  list: async () => readList((await listCheckoutIntentsV2()).data),
  ack: async (key: IntentKey) => {
    const response = await acknowledgeCheckoutIntentV2({ commandId: key.commandId }, { payloadHash: key.payloadHash });
    const envelope = response.data as ApiSuccess<{commandId:string;checkoutDraftWatermark?:string}>;
    const data = checkoutResponseDataV1(envelope);
    if (data.commandId !== key.commandId ||
        (data.checkoutDraftWatermark !== undefined && typeof data.checkoutDraftWatermark !== 'string')) {
      throw new Error('原交易簽收回覆不符');
    }
    return { ...response, data: envelope };
  },
  listReviews: async () => readList((await listCheckoutReviewsV2()).data),
  resolve: async (commandId: string, decision: ReviewDecision, note: string) =>
    readJournal((await resolveCheckoutReviewV2({ commandId }, { decision, note })).data),
};
