import { Prisma } from '@prisma/client';
import { matchesPostedAmounts } from '../../kernel/money/posted-sale';
import { AppError } from '../../lib/errors';
import { requireRequestScope } from '../../platform/access/request-context';
import { withScopedTransaction } from '../../platform/access/scoped-db';
import { requireCapability } from '../../platform/access/capabilities';

import { receiptByteLimit, receiptControlsV1 as CMD, receiptPreviewV1 } from '../../kernel/v1/receipt-print.generated';

// Only the renderer contributes control bytes. Labels, including CJK names,
// are plain text even when they came from an old imported catalog.
function label(value: string) {
  return value.normalize('NFC').replace(/[\p{Cc}\p{Cf}\p{Zl}\p{Zp}]/gu, ' ').trim();
}

function labelLines(name: string) {
  const points = Array.from(label(name));
  const rows: string[] = [];
  for (let i = 0; i < points.length; i += 20) rows.push(points.slice(i, i + 20).join(''));
  return rows;
}

function leftRight(left: string, right: string, width = 42): string {
  const cells = (s: string) => Array.from(s).reduce((n, c) => n + (c.codePointAt(0)! > 255 ? 2 : 1), 0);
  const gap = Math.max(1, width - cells(left) - cells(right));
  return left + ' '.repeat(gap) + right;
}

function divider(char = '-', width = 42): string {
  return char.repeat(width);
}

export class ReceiptService {
  static async generateBuffer(orderId: string): Promise<string> {
    const scope = requireRequestScope();
    const { tenantId, storeId } = scope;
    const order = await withScopedTransaction(scope, async tx => {
      await requireCapability(tx, scope, 'manage:pos');
      const row = await tx.order.findFirst({
        where: { id: orderId, tenantId, storeId },
        select: {
          id: true, orderNumber: true, createdAt: true, paymentStatus: true, status: true,
          totalAmount: true, discountAmount: true, paymentMethod: true, financePolicyVersion: true,
          tenant: { select: { name: true } },
          salesStaff: { select: { tenantId: true, fullName: true } },
          items: {
            orderBy: { id: 'asc' },
            select: {
              tenantId: true, storeId: true, quantity: true, unitPrice: true,
              finalUnitPrice: true, discountRate: true, discountRateExact: true, netAmount: true,
              product: { select: { tenantId: true, name: true } },
            },
          },
          payments: {
            orderBy: { id: 'asc' },
            select: { tenantId: true, storeId: true, method: true, amount: true },
          },
        },
      });
      await requireCapability(tx, scope, 'manage:pos');
      return row;
    });
    const outside = (line: { tenantId: string; storeId: string }) => line.tenantId !== tenantId || line.storeId !== storeId;
    if (!order || order.items.some(line => outside(line) || line.product.tenantId !== tenantId)
        || order.payments.some(outside)) throw new AppError(404, 'Order not found');
    const methods = ['CASH', 'CARD', 'LINE_PAY', 'TRANSFER', 'OTHER'];
    if (!['completed', 'refunded'].includes(order.status)
        || !['paid', 'partially_refunded', 'refunded'].includes(order.paymentStatus)
        || !order.items.length || order.totalAmount.isNegative()
        || order.payments.some(p => !methods.includes(p.method) || p.amount.isNegative())) {
      throw new AppError(409, '請先核對原單與收款狀態');
    }
    const paid = order.payments.reduce((sum, p) => sum.plus(p.amount), new Prisma.Decimal(0));
    const paymentDifference = paid.minus(order.totalAmount);
    if (order.financePolicyVersion && !matchesPostedAmounts(order)) {
      throw new AppError(409, '請先核對原單淨額與逐筆付款');
    }
    const storeName = label(order.tenant.name) || '藥局';
    const lines: string[] = [];

    // Header
    lines.push(CMD.INIT);
    lines.push(CMD.CENTER + CMD.DOUBLE_SIZE + CMD.BOLD_ON);
    lines.push(...labelLines(storeName));
    lines.push(CMD.NORMAL_SIZE + CMD.BOLD_OFF);
    lines.push(CMD.FEED);

    const dateStr = new Date(order.createdAt).toLocaleString('zh-TW', {
      timeZone: 'Asia/Taipei',
      year: 'numeric', month: '2-digit', day: '2-digit',
      hour: '2-digit', minute: '2-digit',
    });

    lines.push(CMD.LEFT);
    lines.push(`訂單：${label(order.orderNumber ?? order.id.slice(0, 8))}`);
    lines.push(`時間：${label(dateStr)}`);
    if (order.salesStaff?.tenantId === tenantId) lines.push(`銷售人員：${label(order.salesStaff.fullName)}`);
    if (order.status === 'refunded' || order.paymentStatus !== 'paid') {
      // A legacy status alone is not evidence of a payment reversal. Even a
      // recorded local refund cannot confirm cash handover or provider settlement.
      if (order.status === 'refunded' && order.paymentStatus !== 'refunded') {
        lines.push('原單有退款標記，付款狀態待核對');
      } else {
        lines.push(order.paymentStatus === 'partially_refunded' ? '本機紀錄：原單已部分退款' : '本機紀錄：原單已退款');
      }
      lines.push('實際退現或外部退款狀態未確認');
      lines.push('以下為原交易金額，退款請查原單');
    }
    lines.push(divider());

    // Items
    let subtotal = new Prisma.Decimal(0);
    for (const item of order.items) {
      const rate = item.discountRateExact?.toFixed() ?? String(item.discountRate);
      const unitPrice = item.finalUnitPrice ?? item.unitPrice;
      const lineAmount = unitPrice.times(item.quantity);
      subtotal = subtotal.plus(lineAmount);
      lines.push(...labelLines(item.product.name));
      if (rate !== '0') lines.push(`  單品折讓 ${rate}%`);
      lines.push(leftRight(`  × ${item.quantity}  @${unitPrice.toFixed()}`, `${lineAmount.toFixed()}`));
    }

    lines.push(divider());

    lines.push(leftRight('小計', subtotal.toFixed()));

    const discountAmount = order.discountAmount;
    if (discountAmount.gt(0)) {
      lines.push(leftRight('折扣', `-${discountAmount.toFixed()}`));
    }

    // Older sales rounded stored units separately from their posted total.
    // Reconcile the printed parts to that total without repricing a past sale.
    const difference = order.totalAmount.minus(subtotal.minus(discountAmount));
    if (order.financePolicyVersion && !difference.isZero()) {
      throw new AppError(409, '原單品項、折讓或合計不符，請先核對');
    }
    if (!difference.isZero()) {
      lines.push(leftRight('原單金額差額', difference.gt(0) ? '+' + difference.toFixed() : difference.toFixed()));
    }

    lines.push(CMD.BOLD_ON + leftRight('合計', `${order.totalAmount.toFixed()} 元`) + CMD.BOLD_OFF);
    if (!order.payments.length) {
      // Preserve the historical header as a hint only. It does not prove a tender.
      lines.push('缺少原付款分錄，請人工核對');
      if (methods.includes(order.paymentMethod)) lines.push(leftRight('原單付款欄', order.paymentMethod));
    } else {
      lines.push('原單付款明細');
      for (const p of order.payments) lines.push(leftRight(p.method, p.amount.toFixed()));
      lines.push(leftRight('原付款合計', paid.toFixed()));
      if (!paymentDifference.isZero()) {
        lines.push(leftRight('付款減原單，待核對', paymentDifference.toFixed()));
      }
    }
    lines.push(divider());

    // Footer
    lines.push(CMD.CENTER);
    lines.push('感謝您的光臨！');
    lines.push(CMD.FEED + CMD.FEED + CMD.FEED);
    lines.push(CMD.CUT);

    const raw = lines.join(CMD.FEED);
    if (Buffer.byteLength(raw, 'utf8') > receiptByteLimit) throw new AppError(422, '收據超過可列印範圍');
    try {
      receiptPreviewV1(raw, {
        orderNumber: label(order.orderNumber ?? order.id.slice(0, 8)), totalAmount: order.totalAmount.toFixed(),
        paymentMethod: order.paymentMethod,
        payments: order.payments.map(p => ({ method: p.method, amount: p.amount.toFixed() })),
      });
    } catch { throw new AppError(409, '請先核對收據與原單'); }
    return Buffer.from(raw, 'utf8').toString('base64');
  }
}
