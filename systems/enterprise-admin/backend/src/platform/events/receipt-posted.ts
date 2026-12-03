import type { Prisma } from '@prisma/client';
import type { RequestScope } from '../access/request-context';

// Event type is receipt.posted.v1; the immutable delivery ID is both the
// aggregate ID and the event ID. There are no ordered revisions to skip.
export async function appendReceiptPosted(tx: Prisma.TransactionClient, scope: RequestScope, deliveryId: string, commandId: string) {
  // No conflict suppression: a duplicate new event must abort its business UoW.
  await tx.$executeRaw`INSERT INTO receipt_posted_events(event_id,tenant_id,store_id,command_id)
    VALUES (${deliveryId},${scope.tenantId},${scope.storeId},${commandId})`;
}
