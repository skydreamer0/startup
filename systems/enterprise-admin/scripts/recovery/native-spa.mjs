import { readFile } from 'node:fs/promises';
import { join } from 'node:path';

const LABEL_HELPER_ORIGIN = 'http://127.0.0.1:8765';
const CSP_HEADER = 'Content-Security-Policy';
const staticOptions = { index: false, dotfiles: 'deny', redirect: false };

// The Admin SPA keeps the document policy after client-side navigation.
// Explicit document routes allow the existing helper; unknown routes and assets keep the baseline.
const adminDocumentRoutes = [
    '/', '/index.html', '/login', '/dashboard', '/users', '/store-policy', '/roles', '/audit-logs',
    '/crm', '/crm/analytics', '/crm/:id', '/inventory', '/inventory/reconciliation',
    '/inventory/operations', '/inventory/operations/receiving/:draftId/:lineId/:revision',
    '/receiving', '/inventory/analytics', '/suppliers', '/inventory/batches', '/orders', '/shifts',
    '/marketing/line', '/reports/margin', '/reports/cashflow', '/reports/sales-ranking',
    '/integrations/accounting',
];

function documentPolicy(adminDocument = false) {
    const connection = adminDocument ? ' ' + LABEL_HELPER_ORIGIN : '';
    return "default-src 'self'; script-src 'self' 'wasm-unsafe-eval'; connect-src 'self'" + connection +
        "; style-src 'self' 'unsafe-inline'; font-src 'self' data:; img-src 'self' data: blob:; " +
        "worker-src 'self' blob:; media-src 'self' blob:; frame-src 'self' blob:; " +
        "object-src 'none'; base-uri 'none'; frame-ancestors 'none'";
}

export async function installNativeSpa(web, express, root) {
    const adminDir = join(root, 'admin-ui', 'dist');
    const posDir = join(root, 'pos-ui', 'dist');
    const index = async dir => (await readFile(join(dir, 'index.html'), 'utf8'))
        .replace(/<link\b[^>]*\bhref="https:\/\/fonts\.(?:googleapis|gstatic)\.com[^"]*"[^>]*>/g, '');
    const [adminHtml, posHtml] = await Promise.all([index(adminDir), index(posDir)]);
    const baseline = documentPolicy();
    const adminPolicy = documentPolicy(true);

    web.use((req, res, next) => {
        res.set(CSP_HEADER, baseline);
        if (req.method !== 'GET' && req.method !== 'HEAD') return res.status(404).end();
        next();
    });

    const pos = express.Router();
    const sendPos = (_req, res) => res.type('html').send(posHtml);
    pos.get(['/', '/index.html'], sendPos);
    pos.use(express.static(posDir, staticOptions));
    pos.get(/.*/, sendPos);
    web.use('/pos', pos);

    web.get(adminDocumentRoutes, (_req, res) => res.set(CSP_HEADER, adminPolicy).type('html').send(adminHtml));
    web.use(express.static(adminDir, staticOptions));
    web.get(/^(?!\/api(?:\/|$)).*/i, (_req, res) => res.type('html').send(adminHtml));
}
