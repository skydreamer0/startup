import { ocrReview, type OcrReview } from './receipt-ocr.generated';
import type { Binding } from './ocr-jobs';

export type Review = OcrReview;

// Only this shape can be published. The signed-in reader must still validate
// the same binding against the exact original and perform the existing review.
export function readReview(raw: unknown, binding: Binding): Review {
  const parsed = ocrReview.safeParse(raw);
  if (parsed.success) {
    const b = parsed.data.binding;
    if (b.draftId===binding.draftId && b.assetId===binding.assetId && b.revision===binding.revision &&
        b.sha256===binding.sha256 && Buffer.byteLength(JSON.stringify(parsed.data))<=256*1024) return parsed.data;
  }
  throw new Error('Invalid OCR proposal or mismatched source');
}
