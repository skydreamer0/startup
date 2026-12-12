import { rankingQuery, reportQuery, reportTrendQuery } from '../../kernel/v1/register.generated';
import { validate } from '../../middleware/validate.middleware';
import { requirePermission } from '../../middleware/rbac.middleware';
import { postedMarginResponse } from './posted-margin.generated';
import { confirmPostedMarginAccess, postedMarginQuery, readPostedMargin } from './posted-margin.service';
import { Router } from 'express';
import { AppError } from '../../lib/errors';
import { postedPageWorkbook, postedPageMime } from './posted-margin-workbook';
import { ReportsController } from './reports.controller';
import { routePolicy } from '../../lib/admin-route-policy';

const router = Router();

router.use(...routePolicy({ permission: 'read:reports', plan: 'starter' }));

// Separate wire contract from v1's explicitly labelled current-price estimates.
router.get('/posted-margin', requirePermission('read:products'), requirePermission('read:shifts'),
  validate({ query: postedMarginQuery }), async (req, res) => {
    res.set('Cache-Control', 'private, no-store').vary('Accept');
    const workbook = req.get('Accept') === postedPageMime;
    const expected = req.get('X-Posted-Page');
    if (workbook ? !expected || !/^[0-9a-f]{64}$/.test(expected) : expected !== undefined) {
        throw new AppError(400, '請從已核對的報表頁面匯出');
    }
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
    if (!workbook) {
        res.json(result.data);
        return;
    }
    if (expected !== data.pageFingerprint || data.items.length === 0) {
        throw new AppError(409, '報表已變動或本頁沒有商品，請重新核對', 'POSTED_PAGE_CHANGED');
    }
    const bytes = await postedPageWorkbook(data).catch(async error => {
        await confirmPostedMarginAccess();
        throw error;
    });
    await confirmPostedMarginAccess();
    res.set('Content-Type', postedPageMime)
        .set('Content-Disposition', `attachment; filename="posted-margin-${data.period}-${data.sort}-p${data.page}.xlsx"`)
        .set('X-Posted-Page', data.pageFingerprint)
        .send(bytes);
});

// Margin Endpoints
router.get('/margin', validate({ query: reportQuery }), ReportsController.getMarginAnalysis);
router.get('/margin/trend', validate({ query: reportTrendQuery }), ReportsController.getMarginTrend);

// Cash Flow Endpoints
router.get('/cashflow', validate({ query: reportQuery }), ReportsController.getCashFlowStatement);
router.get('/cashflow/trend', validate({ query: reportTrendQuery }), ReportsController.getCashFlowTrend);

// Sales Ranking Endpoints
router.get('/sales-ranking', validate({ query: rankingQuery }), ReportsController.getSalesRanking);

export default router;
