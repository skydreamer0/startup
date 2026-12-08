import { parseExactDecimal } from '../../../packages/contracts/src/common/exact-decimal';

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
