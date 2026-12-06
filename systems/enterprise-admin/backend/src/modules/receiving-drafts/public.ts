export { receivingPayloadSchema } from './receiving-drafts.schema';
// The HTTP composition root needs only this pre-body-parser request contract.
export { uploadPath as receiptOriginalUploadPath, originalHeaders as validateReceiptOriginalHeaders } from './original-upload-input';
