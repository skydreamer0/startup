// Generated from packages/contracts/src/v2/receipt-ocr.ts.
import { z } from 'zod';

// Local work only. An OCR job can propose observations; its reply never
// contains an approval, a stock command or an instruction to print.
const digest = z.string().length(64).regex(/^[0-9a-f]+$/);
export const ocrOriginalParams = z.strictObject({
  id: z.uuid(), revision: z.string().regex(/^(?:[1-9][0-9]{0,5}|1000000)(?![\s\S])/), assetId: z.uuidv4(),
});
export const ocrJobParams = ocrOriginalParams.extend({ jobId: z.uuidv4() });
export const ocrEmptyQuery = z.strictObject({});
export const ocrScheduleBody = z.strictObject({ sha256: digest, predecessor: z.uuidv4().nullable() });

const job = z.strictObject({
  id: z.uuidv4(),
  state: z.enum(['READY', 'RUNNING', 'CANCELLING', 'CANCELLED', 'STALE', 'DEAD', 'DONE']),
  fence: z.int().min(0).max(3),
  lastError: z.enum(['TIMEOUT', 'SOURCE_UNAVAILABLE', 'ENGINE_FAILURE', 'LEASE_EXPIRED']).nullable(),
}).refine(row => {
  if (row.state === 'DONE') return row.fence > 0 && row.lastError === null;
  if (row.state === 'DEAD') return row.fence === 3 && row.lastError !== null;
  if (row.state === 'RUNNING' || row.state === 'CANCELLING') return row.fence > 0;
  return true;
});

const fraction = z.number().min(0).max(1);
const observation = z.strictObject({
  literal: z.string().min(1).max(384).refine(text => [...text].every(c => c.charCodeAt(0) >= 32)),
  confidence: fraction,
  page: z.literal(1),
  bbox: z.strictObject({x:fraction,y:fraction,width:fraction.positive(),height:fraction.positive()})
    .refine(b => b.x+b.width<=1.000001 && b.y+b.height<=1.000001),
});
const observations = z.array(observation).max(120);
export const ocrReview = z.strictObject({
  schema: z.literal('receipt-ocr-review/v1'),
  binding: z.strictObject({
    schema:z.literal('receipt-original-binding/v1'), draftId:z.uuid(), revision:z.int().min(1).max(1_000_000),
    assetId:z.uuidv4(), sha256:digest,
  }),
  engine: z.literal('apple-vision'), engineRevision:z.literal(3),
  reviewRequired: z.literal(true), coordinates:z.literal('oriented-top-left-normalized'),
  fields: z.strictObject({
    productCode:observations,productName:observations,lot:observations,expiry:observations,
    quantity:observations,unit:observations,
  }).refine(f => Object.values(f).reduce((n,list)=>n+list.length,0)<=120),
});

const success = <T extends z.ZodType>(data: T) => z.strictObject({ success: z.literal(true), data });
export const ocrStatusResponse = success(z.strictObject({ enabled: z.boolean(), job: job.nullable() }));
export const ocrJobResponse = success(job);
export const ocrCancelResponse = success(job.refine(row => row.state === 'CANCELLING' || row.state === 'CANCELLED'));
export const ocrProposalResponse = success(ocrReview);
export type OcrStatus = z.infer<typeof ocrStatusResponse>['data'];
export type OcrReview = z.infer<typeof ocrReview>;

export function readOcrReply<T extends z.ZodType>(schema: T, response: { status: number; data: unknown }): z.output<T> {
  if (response.status !== 200) throw new Error('Unconfirmed OCR response');
  return schema.parse(response.data);
}
