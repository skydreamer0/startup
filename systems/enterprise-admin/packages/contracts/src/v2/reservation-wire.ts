// Shared by Admin and POS before the read schemas project display fields.
// A transport error, a future version or a second result cannot authorize a
// pickup or resolve the original command. Policy and availability have their
// own schema versions, separate from the version of the HTTP envelope.
const object = (value: unknown): value is Record<string, unknown> =>
  !!value && typeof value === 'object' && !Array.isArray(value);
const fields = new Set(['success', 'data', 'error', 'version', 'resultVersion', 'schemaVersion']);

export function supportedTransport(row: Record<string, unknown>, resultVersion = 1) {
  return row.payloadVersion === undefined && (row.version === undefined || row.version === 1)
    && (row.schemaVersion === undefined || row.schemaVersion === 1)
    && (row.resultVersion === undefined || row.resultVersion === resultVersion);
}

export function coherentEnvelope(row: Record<string, unknown>) {
  return row.success === true && row.error == null && supportedTransport(row)
    && Object.keys(row).every(key => fields.has(key));
}

export function coherentRecord(row: Record<string, unknown>) {
  return row.error == null && (row.success === undefined || row.success === true) && supportedTransport(row);
}

export function reservationSelection(raw: unknown) {
  if (!object(raw)) throw new Error('無法核對保留明細');
  const check = (value: unknown) => {
    if (object(value) && (!coherentRecord(value) || value.data !== undefined || value.result !== undefined
        || value.status !== undefined)) throw new Error('無法核對保留明細');
  };
  for (const value of [raw, raw.filter, raw.scope, raw.policy, raw.line]) check(value);
  if (Array.isArray(raw.items)) raw.items.forEach(check);
  if (Array.isArray(raw.history)) raw.history.forEach(check);
  return raw;
}
