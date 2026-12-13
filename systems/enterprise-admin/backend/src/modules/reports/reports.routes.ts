import { rankingQuery, reportQuery, reportTrendQuery } from '../../kernel/v1/register.generated';
import { fileDenied, releaseFile, type FileRule } from '../../platform/access/file-release';
import type { AccessDenied } from '../../lib/route-policy';
import { validate } from '../../middleware/validate.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { postedMarginResponse } from './posted-margin.generated';
import { confirmPostedMarginAccess, postedMarginQuery, readPostedMargin, readerGrants } from './posted-margin.service';
import { Router } from 'express';
import { AppError } from '../../lib/errors';
import { postedPageWorkbook, postedPageMime } from './posted-margin-workbook';
import { ReportsController } from './reports.controller';
import { routePolicy } from '../../lib/admin-route-policy';

const router = Router();

const marginWorkbook: FileRule = {
    target: 'posted-margin.xlsx', required: readerGrants, starter: true, fields: () => ['cost'],
};
const deniedWorkbook: AccessDenied = async req => {
    if (req.get('Accept') === postedPageMime) await fileDenied(marginWorkbook.target)();
};

// Separate wire contract from v1's explicitly labelled current-price estimates.
router.get('/posted-margin',
  ...routePolicy({ permission: 'read:reports', plan: 'starter', onDenied: deniedWorkbook }),
  requirePermission('read:products', deniedWorkbook), requirePermission('read:shifts', deniedWorkbook),
  validate({ query: postedMarginQuery }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store').vary('Accept');
    const workbook = req.get('Accept') === postedPageMime;
    const expected = req.get('X-Posted-Page');
    if (workbook ? !expected || !/^[0-9a-f]{64}$/.test(expected) : expected !== undefined) {
        throw new AppError(400, '請從已核對的報表頁面匯出');
    }
    const read = async () => {
        // A revocation during the snapshot takes precedence over an old page
        // fingerprint or an unconfirmed sale. Let the UI discard the previous page.
        const data = await readPostedMargin(postedMarginQuery.parse(req.query)).catch(async error => {
            await confirmPostedMarginAccess();
            throw error;
        });
        await confirmPostedMarginAccess();
        const result = postedMarginResponse.safeParse({
            success: true, data: { ...data, observedAt: data.observedAt.toISOString() },
        });
        if (!result.success) throw new AppError(503, '報表與過帳資料無法核對', 'POSTED_MARGIN_UNCONFIRMED');
        return { data, json: result.data };
    };
    if (!workbook) {
        res.json((await read()).json);
        return;
    }
    const { data, bytes } = await releaseFile(marginWorkbook, async () => {
        const { data } = await read();
        if (expected !== data.pageFingerprint || data.items.length === 0) {
            throw new AppError(409, '報表已變動或本頁沒有商品，請重新核對', 'POSTED_PAGE_CHANGED');
        }
        const bytes = await postedPageWorkbook(data).catch(async error => {
            await confirmPostedMarginAccess();
            throw error;
        });
        return { data, bytes };
    });
    res.set('Content-Type', postedPageMime)
        .set('Content-Disposition', `attachment; filename="posted-margin-${data.period}-${data.sort}-p${data.page}.xlsx"`)
        .set('X-Posted-Page', data.pageFingerprint)
        .send(bytes);
});

router.use(...routePolicy({ permission: 'read:reports', plan: 'starter' }));

// Margin Endpoints
router.get('/margin', validate({ query: reportQuery }), ReportsController.getMarginAnalysis);
router.get('/margin/trend', validate({ query: reportTrendQuery }), ReportsController.getMarginTrend);

// Cash Flow Endpoints
router.get('/cashflow', validate({ query: reportQuery }), ReportsController.getCashFlowStatement);
router.get('/cashflow/trend', validate({ query: reportTrendQuery }), ReportsController.getCashFlowTrend);

// Sales Ranking Endpoints
router.get('/sales-ranking', validate({ query: rankingQuery }), ReportsController.getSalesRanking);

export default router;
