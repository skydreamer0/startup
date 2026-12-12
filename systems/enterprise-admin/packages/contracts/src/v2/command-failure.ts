import { classifyCheckoutFailure, parseCommandErrorV2 } from './command-error';

const record = (value: unknown): value is Record<string, unknown> =>
  value !== null && typeof value === 'object' && !Array.isArray(value);

// Never strip a future version, a success payload beside an error, or
// contradictory command metadata before deciding whether to erase an intent.
// Stale servers may omit the entire command object on a known legacy rejection.
export function consistentCommandFailure(status: number, data: unknown) {
  if (!Number.isInteger(status) || status < 400 || status > 599 || !record(data)
      || data.success !== false || Object.keys(data).some(k => !['success', 'error'].includes(k))
      || !record(data.error)) return false;
  const { code, message, command, details } = data.error;
  if (typeof code !== 'string' || !code || (message !== undefined && typeof message !== 'string')
      || Object.keys(data.error).some(k => !['code', 'message', 'command', 'details'].includes(k))) return false;
  // Only the bounded, value-free issue format emitted by validate.middleware
  // is compatible with a validation rejection. Never echo issue contents.
  if ('details' in data.error && (status !== 400 || code !== 'VALIDATION_FAILED'
      || !Array.isArray(details) || !details.length || details.length > 256
      || !details.every(entry => record(entry) && Object.keys(entry).length === 2
        && typeof entry.code === 'string' && /^[a-z_]{1,64}(?![\s\S])/.test(entry.code)
        && Array.isArray(entry.path) && entry.path.length <= 32 && entry.path.every(part =>
          typeof part === 'number' ? Number.isSafeInteger(part) && part >= 0
            : typeof part === 'string' && /^(?:[a-zA-Z][a-zA-Z0-9_]{0,63}|\?)(?![\s\S])/.test(part))))) return false;
  if (command === undefined) return true;
  try { return parseCommandErrorV2(command).code === classifyCheckoutFailure(status); }
  catch { return false; }
}
