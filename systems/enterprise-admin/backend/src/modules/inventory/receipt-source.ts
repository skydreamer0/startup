import { Prisma } from '@prisma/client';
import { z } from 'zod';
import { taipeiBusinessDay } from '../../lib/business-day';
import { AppError } from '../../lib/errors';
import { receivingPayloadSchema } from '../receiving-drafts/receiving-drafts.schema';

// Compatibility: unprefixed supplier/manual labels are assertions by the approver,
// not verified external documents. rd1:<draft uuid>:<line uuid>:<positive revision>
// names an append-only native snapshot. Do not downcast a malformed reference.
type Approved = { sourceRevision: string; batchNumber: string; expiryDate: string | Date;
  delivered: number; quarantined: number; rejected: number; unitCost: string | Prisma.Decimal };
const mismatch = () => new AppError(409, '來源收貨行不存在、已變更、已過帳或與核准不符');
export async function checkReceiptSource(tx: Prisma.TransactionClient, scope: { tenantId: string; storeId: string },
  ownerId: string, productId: string, data: Approved) {
  if (!/^rd1:/i.test(data.sourceRevision)) return;
  const parts = data.sourceRevision.split(':');
  const [,draftId,lineId,version] = parts;
  if (parts.length !== 4 || parts[0] !== 'rd1' || !z.uuid().safeParse(draftId).success
      || !z.uuid().safeParse(lineId).success || data.sourceRevision !== data.sourceRevision.toLowerCase()
      || !/^[1-9][0-9]{0,9}$/.test(version) || Number(version) > 2147483647) {
    throw new AppError(400, '原生收貨來源必須指定草稿、原行及版次');
  }
  const {tenantId, storeId} = scope;
  // Same transaction as posting. Draft saves and concurrent posts serialize on
  // the original draft; approval identity comes from server scope, not the request body.
  const current = await tx.$queryRaw<{revision: number}[]>`
    SELECT revision FROM receiving_drafts WHERE id=${draftId}::uuid AND tenant_id=${tenantId}
      AND owner_id=${ownerId} FOR UPDATE`;
  if (current[0]?.revision !== Number(version)) throw mismatch();
  const revision = await tx.receivingDraftRevision.findFirst({where:{tenantId, ownerId, draftId, revision:Number(version)},select:{payload:true}});
  const parsed = receivingPayloadSchema.safeParse(revision?.payload);
  const line = parsed.success && parsed.data.lines.find(l => l.id.toLowerCase() === lineId);
  if (!line || !line.reviewed) throw mismatch();
  const f = line.fields;
  const product = await tx.product.findFirst({where:{id:productId, tenantId},select:{stockUnitLabel:true}});
  const equals = (a: string, b: string | number | Prisma.Decimal) => new Prisma.Decimal(a).eq(b);
  if (!product?.stockUnitLabel || f.baseUnit !== product.stockUnitLabel || f.productId.toLowerCase() !== productId
      || f.batchNumber.trim() !== data.batchNumber || f.expiryDate !== taipeiBusinessDay(new Date(data.expiryDate)).date
      || !equals(f.quantity, data.delivered) || (f.unitCost && !equals(f.unitCost, data.unitCost))
      || (f.quarantineQuantity && !equals(f.quarantineQuantity, data.quarantined))
      || (f.rejectedQuantity && !equals(f.rejectedQuantity, data.rejected))) throw mismatch();
  // A new command/order/version cannot post the same source line a second time.
  // UUID-only prefix, no user-controlled SQL wildcard.
  const prefix = `rd1:${draftId}:${lineId}:%`;
  const used = await tx.$queryRaw<{posted:boolean}[]>`SELECT EXISTS(
    SELECT 1 FROM receipt_deliveries d JOIN receipt_approvals a
      ON (d.approval_id,d.store_id,d.tenant_id)=(a.id,a.store_id,a.tenant_id)
    WHERE d.tenant_id=${tenantId} AND d.store_id=${storeId} AND a.approved_by=${ownerId}
      AND a.source_revision LIKE ${prefix}) AS posted`;
  if (used[0]?.posted) throw mismatch();
}
