import type { LotLocation } from './receipt-preview';

interface SaleAllocation {
  readonly tenantId: string;
  readonly storeId: string;
  readonly productId: string;
  readonly saleId: string;
  readonly allocationId: string;
  readonly lotId: string;
  readonly sold: number;
  readonly returned: number;
}

interface PhysicalReturn {
  readonly returnId: string;
  readonly tenantId: string;
  readonly storeId: string;
  readonly productId: string;
  readonly locationId: string;
  readonly observedLotId: string | null;
  readonly quantity: number;
}

function validQuantity(value: number) {
  return Number.isSafeInteger(value) && value >= 0 && value <= 2_147_483_647;
}

/** Receiving a physical item is independent of any cash refund. The caller
 * must reload the allocation and returned quantity under the transaction lock. */
export function previewPhysicalReturn(allocation: SaleAllocation, received: PhysicalReturn) {
  if (allocation.tenantId !== received.tenantId || allocation.storeId !== received.storeId
      || allocation.productId !== received.productId) throw new Error('Return scope mismatch');
  const { returnId, tenantId, storeId, productId, locationId, quantity } = received;
  for (const id of [returnId, tenantId, storeId, productId, locationId, allocation.saleId, allocation.allocationId, allocation.lotId]) {
    if (!id.trim()) throw new Error('Missing return identity');
  }
  if (!validQuantity(allocation.sold) || !validQuantity(allocation.returned) || !validQuantity(quantity)
      || quantity === 0 || quantity > allocation.sold - allocation.returned) throw new Error('Insufficient returnable quantity');
  if (received.observedLotId !== null && received.observedLotId !== allocation.lotId) throw new Error('Observed lot conflicts with allocation');
  return { returnId, tenantId, storeId, productId, locationId, lotId: received.observedLotId,
    saleId: allocation.saleId, allocationId: allocation.allocationId, quantity, disposition: 'QUARANTINE' as const };
}

type QuarantinedReturn = ReturnType<typeof previewPhysicalReturn>;

export interface ReturnInspection {
  readonly returnId: string;
  readonly inspectionId: string;
  readonly authorizedForRelease: boolean;
  readonly remainingQuarantined: number;
  readonly quantity: number;
}

/** Preview only. Inspection approval and remaining quarantine refer to this
 * physical return, not every quarantined unit of the lot in the bin. */
export function previewInspectedRelease(received: QuarantinedReturn, inspection: ReturnInspection,
  lot: LotLocation & { readonly status: 'RELEASED' | 'QUARANTINE' | 'BLOCKED'; readonly expiryDate: Date },
  expiryCutoff: Date) {
  if (!received.lotId || received.lotId !== lot.lotId || received.tenantId !== lot.tenantId
    || received.storeId !== lot.storeId || received.locationId !== lot.locationId || received.productId !== lot.productId) {
    throw new Error('Release requires the verified return lot and bin');
  }
  if (inspection.returnId !== received.returnId || !inspection.inspectionId.trim() || !inspection.authorizedForRelease
    || lot.status !== 'RELEASED' || !(lot.expiryDate >= expiryCutoff)) throw new Error('Return is ineligible for release');
  if (!validQuantity(inspection.remainingQuarantined) || inspection.remainingQuarantined > received.quantity
    || !validQuantity(inspection.quantity) || inspection.quantity === 0 || inspection.quantity > inspection.remainingQuarantined) {
    throw new Error('Insufficient inspected quarantine quantity');
  }
  const reference = { tenantId: lot.tenantId, storeId: lot.storeId, locationId: lot.locationId, productId: lot.productId,
    lotId: lot.lotId, returnId: received.returnId, inspectionId: inspection.inspectionId };
  return [
    { ...reference, disposition: 'QUARANTINE', delta: -inspection.quantity },
    { ...reference, disposition: 'RELEASED', delta: inspection.quantity },
  ] as const;
}
