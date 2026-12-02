type Disposition = 'RELEASED' | 'QUARANTINE' | 'BLOCKED';

export interface LotLocation {
  readonly tenantId: string;
  readonly storeId: string;
  readonly locationId: string;
  readonly productId: string;
  readonly lotId: string;
}

export interface ReceiptSource {
  readonly deliveryId: string;
  readonly lineId: string;
  readonly approvedRevisionId: string;
  readonly lineRevisionId: string;
  readonly costLayerId: string;
}

export interface ReceiptSplit {
  readonly delivered: number;
  readonly acceptedReleased: number;
  readonly acceptedQuarantined: number;
  readonly awaitingInspection: number;
  readonly rejected: number;
}

function checkQuantity(quantity: number) {
  if (!Number.isSafeInteger(quantity) || quantity < 0 || quantity > 2_147_483_647) {
    throw new RangeError('Expected a nonnegative stock-unit quantity in the current integer range');
  }
}

/** Preview for a single delivery line in the current integer stock unit.
 * The posting transaction will need to resolve identity, approval and source cost. */
export function previewReceipt(location: LotLocation, source: ReceiptSource, split: ReceiptSplit) {
  for (const id of [location.tenantId, location.storeId, location.locationId, location.productId,
    location.lotId, source.deliveryId, source.lineId, source.approvedRevisionId, source.lineRevisionId, source.costLayerId]) {
    if (!id.trim()) throw new Error('Missing receipt identity');
  }
  if (source.lineRevisionId !== source.approvedRevisionId) throw new Error('Stale receipt approval');
  for (const quantity of [split.delivered, split.acceptedReleased, split.acceptedQuarantined, split.awaitingInspection, split.rejected]) checkQuantity(quantity);
  if (split.delivered === 0 || split.delivered !== split.acceptedReleased + split.acceptedQuarantined + split.awaitingInspection + split.rejected) {
    throw new RangeError('Delivery must reconcile to accepted, awaiting inspection and rejected quantities');
  }

  const portions = [
    { acceptance: 'ACCEPTED', disposition: 'RELEASED', quantity: split.acceptedReleased },
    { acceptance: 'ACCEPTED', disposition: 'QUARANTINE', quantity: split.acceptedQuarantined },
    { acceptance: 'AWAITING_INSPECTION', disposition: 'QUARANTINE', quantity: split.awaitingInspection },
  ] as const;
  const entries = portions.filter(portion => portion.quantity > 0)
    .map(portion => ({ ...location, ...source, ...portion }));
  return { entries, rejected: split.rejected };
}

/** Query for one resolved lot/location/disposition balance. A whole-lot hold
 * overrides disposition. Reservations are already included in physical units. */
export function availableStockUnits(balance: {
  readonly physical: number;
  readonly reserved: number;
  readonly disposition: Disposition;
  readonly lotStatus: Disposition;
  readonly expiryDate: Date;
}, expiryCutoff: Date) {
  checkQuantity(balance.physical);
  checkQuantity(balance.reserved);
  if (balance.reserved > balance.physical) throw new RangeError('Reservation exceeds physical balance');
  return balance.disposition === 'RELEASED' && balance.lotStatus === 'RELEASED'
    && balance.expiryDate >= expiryCutoff ? balance.physical - balance.reserved : 0;
}
