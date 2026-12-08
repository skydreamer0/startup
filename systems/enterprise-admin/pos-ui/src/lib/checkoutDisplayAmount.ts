import { multiplyExactDecimals, parseExactDecimal } from '../../../packages/contracts/src/common/exact-decimal';

// Read-back values arrive as decimal strings. Never coerce them to a float.
// The draft cart still computes with numbers; restrict only its presentation to
// the existing decimal(12,4) storage scale without changing the checkout payload.
const preview = new Intl.NumberFormat('en-US', { useGrouping: false, maximumFractionDigits: 4 });
export function checkoutDisplayAmount(value: string | number): string {
  if (typeof value === 'number') return Number.isFinite(value) && value >= 0 ? preview.format(value) : '未知';
  if (typeof value !== 'string' || value.length > 64 || !/^\d+(?:\.\d+)?$/.test(value)) return '未知';
  const canonical = value.includes('.') ? value.replace(/0+$/, '').replace(/\.$/, '') : value;
  try { return parseExactDecimal(canonical); } catch { return '未知'; }
}

// Prisma returns decimals as strings; never round the persisted amount to a whole dollar.
export function receiptLineAmount(amount: number | string, quantity = 1) {
  const raw = String(amount);
  if (!/^\d+(?:\.\d+)?$/.test(raw) || raw.length > 64 || !Number.isSafeInteger(quantity) || quantity < 1) return '未知';
  const canonical = raw.includes('.') ? raw.replace(/0+$/, '').replace(/\.$/, '') : raw;
  try { return multiplyExactDecimals(canonical, String(quantity)); } catch { return '未知'; }
}
