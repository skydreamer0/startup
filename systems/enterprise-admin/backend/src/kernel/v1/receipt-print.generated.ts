// Generated from packages/contracts/src/v1/receipt-print.ts.
const ESC = '\x1B';
const GS = '\x1D';

export const receiptControlsV1 = {
  INIT: `${ESC}@`,
  CENTER: `${ESC}a\x01`,
  LEFT: `${ESC}a\x00`,
  BOLD_ON: `${ESC}E\x01`,
  BOLD_OFF: `${ESC}E\x00`,
  DOUBLE_SIZE: `${ESC}!\x30`,
  NORMAL_SIZE: `${ESC}!\x00`,
  CUT: `${GS}V\x42\x00`,
  FEED: '\n',
} as const;

export const receiptByteLimit = 1_048_576;

export type ReceiptDisplayV1 = {
  orderNumber: string;
  totalAmount: string | number;
  payments?: readonly { method: string; amount: string | number }[];
};

function unverified(): never {
  throw new Error('收據與原單無法核對，請查原單');
}

function moneyUnits(value: string | number) {
  const text = String(value);
  if (!/^(?:0|[1-9]\d{0,7})(?:\.\d{1,4})?(?![\s\S])/.test(text)) return unverified();
  const [whole, fraction = ''] = text.split('.');
  return BigInt(whole + fraction.padEnd(4, '0'));
}

// A fixed ESC/POS layout with UTF-8 text, used only for the existing POS
// receipt route. Keep the byte-level controls outside of all label fields.
// No raw commands are passed to the browser rendering surface.
export function receiptPreviewV1(raw: string, expected?: ReceiptDisplayV1) {
  const c = receiptControlsV1;
  const rows = raw.split('\n');
  if (rows.shift() !== c.INIT || rows.shift() !== c.CENTER + c.DOUBLE_SIZE + c.BOLD_ON
      || rows.pop() !== c.CUT || rows.pop() !== '' || rows.pop() !== '' || rows.pop() !== '' || rows.pop() !== ''
      || rows.pop() !== '感謝您的光臨！' || rows.pop() !== c.CENTER) return unverified();
  const header = rows.indexOf(c.NORMAL_SIZE + c.BOLD_OFF);
  if (header < 1 || rows[header + 1] !== '' || rows[header + 2] !== '' || rows[header + 3] !== c.LEFT) return unverified();
  rows.splice(header, 4);
  const order = rows[header];
  const total = rows.findIndex(line => line.startsWith(c.BOLD_ON + '合計') && line.endsWith(c.BOLD_OFF));
  if (!order?.startsWith('訂單：') || !rows[header + 1]?.startsWith('時間：') || total <= header + 1) return unverified();
  rows[total] = rows[total].slice(c.BOLD_ON.length, -c.BOLD_OFF.length);
  const value = /^合計 +(\d+(?:\.\d+)?) 元$/.exec(rows[total])?.[1];
  if (!value || rows.some(line => /[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/u.test(line))) return unverified();
  if (expected && (order !== '訂單：' + expected.orderNumber || moneyUnits(value) !== moneyUnits(expected.totalAmount))) return unverified();

  // Check original tenders as a multiset. Database order is not significant.
  if (expected?.payments?.length) {
    if (rows[total + 1] !== '原單付款明細') return unverified();
    const tenders: string[] = [];
    let sum = 0n;
    let i = total + 2;
    for (; i < rows.length && !rows[i].startsWith('原付款合計'); i++) {
      const match = /^(CASH|CARD|LINE_PAY|TRANSFER|OTHER) +(\d+(?:\.\d+)?)$/.exec(rows[i]);
      if (!match) return unverified();
      const amount = moneyUnits(match[2]);
      sum += amount;
      tenders.push(match[1] + '/' + amount);
    }
    const printed = /^原付款合計 +(\d+(?:\.\d+)?)$/.exec(rows[i] ?? '')?.[1];
    const original = expected.payments.map(p => p.method + '/' + moneyUnits(p.amount)).sort();
    tenders.sort();
    if (!printed || moneyUnits(printed) !== sum || tenders.length !== original.length
        || tenders.some((p, j) => p !== original[j])) return unverified();
  }
  rows.push('感謝您的光臨！');
  return rows.join('\n');
}
