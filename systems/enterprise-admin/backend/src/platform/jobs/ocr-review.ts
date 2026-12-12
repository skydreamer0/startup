import { z } from 'zod';
import type { Binding } from './ocr-jobs';

const fraction = z.number().min(0).max(1);
const observation = z.strictObject({
  literal: z.string().min(1).max(384).refine(text => [...text].every(c => c.charCodeAt(0) >= 32)),
  confidence: fraction,
  page: z.literal(1),
  bbox: z.strictObject({x:fraction,y:fraction,width:fraction.positive(),height:fraction.positive()})
    .refine(b => b.x+b.width<=1.000001 && b.y+b.height<=1.000001),
});
const observations = z.array(observation).max(120);
const review = z.strictObject({
  schema: z.literal('receipt-ocr-review/v1'),
  binding: z.strictObject({
    schema:z.literal('receipt-original-binding/v1'), draftId:z.uuid(), revision:z.int().min(1).max(1_000_000),
    assetId:z.uuidv4(), sha256:z.string().regex(/^[0-9a-f]{64}$/),
  }),
  engine: z.literal('apple-vision'), engineRevision:z.literal(3),
  reviewRequired: z.literal(true), coordinates:z.literal('oriented-top-left-normalized'),
  fields: z.strictObject({
    productCode:observations,productName:observations,lot:observations,expiry:observations,
    quantity:observations,unit:observations,
  }).refine(f => Object.values(f).reduce((n,list)=>n+list.length,0)<=120),
});
export type Review = z.infer<typeof review>;

// Only this shape can be published. The signed-in reader must still validate
// the same binding against the exact original and perform the existing review.
export function readReview(raw: unknown, binding: Binding): Review {
  const parsed = review.safeParse(raw);
  if (parsed.success) {
    const b = parsed.data.binding;
    if (b.draftId===binding.draftId && b.assetId===binding.assetId && b.revision===binding.revision &&
        b.sha256===binding.sha256 && Buffer.byteLength(JSON.stringify(parsed.data))<=256*1024) return parsed.data;
  }
  throw new Error('Invalid OCR proposal or mismatched source');
}
