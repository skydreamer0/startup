// Generated from packages/contracts/src/common/command-metadata.ts.
// Exact UTC milliseconds as emitted by Date.toJSON(), never local clock time.
export function parseUtcInstant(raw: unknown): string {
  if (typeof raw !== 'string' || !/^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}\.\d{3}Z$/.test(raw)) {
    throw new Error('Invalid UTC instant');
  }
  const date = new Date(raw);
  if (!Number.isFinite(date.getTime()) || date.toISOString() !== raw) throw new Error('Invalid UTC instant');
  return raw;
}

export function parseBusinessDate(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length !== 10) throw new Error('Invalid business date');
  parseUtcInstant(raw + 'T00:00:00.000Z');
  return raw;
}

export function parseRevision(raw: unknown): number {
  if (typeof raw !== 'number' || !Number.isSafeInteger(raw) || raw < 0) throw new Error('Invalid revision');
  return raw;
}

export function parseCommandId(raw: unknown): string {
  if (typeof raw !== 'string' || raw.length !== 36
      || !/^[0-9a-f]{8}-[0-9a-f]{4}-[1-8][0-9a-f]{3}-[89ab][0-9a-f]{3}-[0-9a-f]{12}$/.test(raw)) {
    throw new Error('Invalid canonical command ID');
  }
  return raw;
}
