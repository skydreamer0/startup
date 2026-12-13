import ExcelJS from 'exceljs';
import type { Prisma } from '@prisma/client';
import { AppError } from '../../lib/errors';
import type { readPostedMargin } from './posted-margin.service';

export const postedPageMime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';
type Report = Awaited<ReturnType<typeof readPostedMargin>>;
type Cell = string | null;
const ordering = {
  margin: '毛利', revenue: '銷售淨額', quantity: '售出數量', capital: '庫存占用資金', inactive: '整月未售資金',
};
const measures = [
  ['sales', '折後收入'], ['refunded', '退款'], ['revenue', '銷售淨額'], ['saleCost', '出庫成本'],
  ['returnCost', '實物退回沖銷'], ['cogs', '銷貨淨成本'], ['margin', '毛利試算'],
  ['openingCapital', '期初資金'], ['capital', '庫存占用資金'], ['turnover', '月周轉（次）'], ['inactiveCapital', '整月未售資金'],
] as const;
const closeStatus: Record<string, string> = { MATCHED: '相符', CHANGED: '關帳後有差異', UNCLOSED: '尚未關帳' };

function value(raw: Prisma.JsonValue | undefined): Cell {
  if (raw === null || typeof raw === 'string') return raw;
  throw new AppError(500, '報表欄位無法核對');
}

function count(raw: Prisma.JsonValue | undefined): string {
  if (typeof raw === 'number' && Number.isSafeInteger(raw) && raw >= 0) return String(raw);
  throw new AppError(500, '報表筆數無法核對');
}

// Store every displayed value as a literal Excel string. In particular, names
// and SKUs must never become formulas, links, dates or scientific notation.
// A missing amount remains an empty cell. Never stringify a raw DB record.
function add(sheet: ExcelJS.Worksheet, cells: Cell[]) {
  for (const text of cells) {
    if (text !== null && (text.length > 32767 || Array.from(text).some(char => {
      const code = char.charCodeAt(0);
      return (code < 32 && ![9, 10, 13].includes(code)) || code === 65534 || code === 65535;
    }))) throw new AppError(422, '欄位無法完整寫入試算表，請核對原資料');
  }
  const row = sheet.addRow(cells);
  row.eachCell(cell => {
    cell.numFmt = '@';
    cell.alignment = { vertical: 'middle', wrapText: true };
  });
  if (row.number === 1) {
    row.font = { bold: true, color: { argb: 'FFFFFFFF' } };
    row.fill = { type: 'pattern', pattern: 'solid', fgColor: { argb: 'FF334155' } };
    row.height = 28;
  }
}

export async function postedPageWorkbook(report: Report) {
  const book = new ExcelJS.Workbook();
  function tab(name: string, widths: number[], header: string[]) {
    const sheet = book.addWorksheet(name, { views: [{ state: 'frozen', ySplit: 1 }] });
    sheet.columns = widths.map(width => ({ width }));
    add(sheet, header);
    return sheet;
  }

  const { summary, period, store, days, page, total, limit, items, complete } = report;
  const start = (page - 1) * limit;
  const all = tab('全店摘要', [26, 54, 56], ['核對項目', '數值或範圍', '說明']);
  add(all, ['門店', store.name, store.code]);
  add(all, ['台北營業月', period, 'Asia/Taipei']);
  const observed = new Intl.DateTimeFormat('zh-TW', {
    timeZone: 'Asia/Taipei', dateStyle: 'medium', timeStyle: 'medium',
  }).format(report.observedAt);
  add(all, ['重新核對時間（台北）', observed, report.observedAt.toISOString()]);
  add(all, ['資料來源', report.basis, '原單、收付款、日結與已留證的出庫成本，金額單位為元']);
  add(all, ['排序', ordering[report.sort] + '由高至低', '同值按 SKU、商品識別碼，缺值排最後']);
  add(all, ['商品明細範圍', `第 ${page} 頁，共 ${Math.ceil(total / limit)} 頁`,
    `每頁 ${limit} 項，只含第 ${start + 1} 至 ${start + items.length} 項，共 ${total} 項`]);
  add(all, ['全店合計範圍', '含其他分頁', '逐日與摘要涵蓋全店，請勿將各頁摘要重複加總']);
  add(all, ['欄位格式', '原值以文字保存', '空白為待核對、未結月或不適用，明確的零另記為 0']);
  add(all, ['原單與收付款', summary.reconciled ? '相符' : '待核對', '收款與退款只加總本機已知分錄。實際退現與外部清算請另行核對。']);
  for (const [key, title] of measures) {
    const note = (key === 'turnover' || key === 'inactiveCapital') && !complete ? '未結月'
      : key === 'turnover' && summary.turnover === null ? '缺成本或平均資金不為正'
      : summary[key] === null ? '待核對' : '';
    add(all, [title, value(summary[key]), note]);
  }
  for (const [key, title] of [
    ['paid', '收款'], ['paidBack', '本機登記退款'], ['netCash', '現金淨額'], ['unresolvedOrders', '收付款待核對（筆）'],
    ['pendingUnpaidOrders', '已出庫待收款（筆）'], ['missingProducts', '缺少成本或金額（項）'],
    ['stockMismatches', '庫存差異（項）'], ['matchedDays', '日結相符（天）'],
    ['changedDays', '關帳後有差異（天）'], ['unclosedDays', '有交易且未關帳（天）'],
  ]) {
    const amount = key === 'paid' || key === 'paidBack' || key === 'netCash';
    add(all, [title, amount ? value(summary[key]) : count(summary[key]), summary[key] === null ? '待核對' : '']);
  }

  add(all, ['整月未售判斷', '售出量只計可連回商品的明細', '當月有舊單缺少商品明細時，售出量為零仍不足以判定整月未售']);

  const daily = tab('全店日結', [20, 22, 22, 22, 22, 22],
    ['台北營業日', '收款', '本機登記退款', '現金淨額', '收付款待核對（筆）', '日結狀態']);
  for (const day of days) {
    add(daily, [value(day.businessDate), value(day.paid), value(day.paidBack), value(day.netCash),
      count(day.unresolvedOrders), value(closeStatus[String(day.closeStatus)])]);
  }
  const detail = tab('本頁商品', [12, 25, 36, 16, ...measures.map(() => 21), 16, 20],
    ['序號', 'SKU', '商品', '售出量', ...measures.map(([, title]) => title), '毛利率（%）', '庫存核對']);
  items.forEach((item, index) => {
    add(detail, [String(start + index + 1), value(item.sku), value(item.name), value(item.quantity),
      ...measures.map(([key]) => value(item[key])), value(item.marginPct),
      item.stockMismatch ? '庫存不符' : item.capital === null ? '資金待核對' : '有資金紀錄']);
  });
  return Buffer.from(await book.xlsx.writeBuffer());
}
