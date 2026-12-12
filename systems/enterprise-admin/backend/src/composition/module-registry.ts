import { Router } from 'express';
import { z } from 'zod';
import { routePolicy } from '../lib/admin-route-policy';
import { requireRequestScope } from '../platform/access/request-context';
import { resolveModule, type Manifest } from '../platform/extensions/manifest';

const expiry = {
  id: 'near-expiry-assistant', version: 1, coreApiRange: [1, 2],
  dependencies: [], capabilities: ['read:products'],
  route: '/near-expiry-assistant', slot: 'inventory.workbench',
  configVersion: 1, configSchema: z.strictObject({ previewLimit: z.number().int().min(1).max(25) }),
  subscriptions: [], migrations: [], disable: 'stop-new-reads',
} as const satisfies Manifest;

const registry = new Map<string, Manifest>([[expiry.id, expiry]]);
const router = Router();

// Installation is local to one store. Parse off the boot/checkout path. No file
// or module name is accepted from an HTTP client or from the deployment settings.
function localSettings() {
  const raw = process.env.PHARMACY_EXPIRY_ASSISTANT;
  if (raw === undefined) return undefined;
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

router.get(expiry.route, (_req, res, next) => {
  res.set('Cache-Control', 'private, no-store');
  next();
}, ...routePolicy({ permission: expiry.capabilities[0], validation: { query: z.strictObject({}) } }), (req, res) => {
  const { storeId } = requireRequestScope();
  const state = resolveModule(expiry.id, registry, new Map([[expiry.id, localSettings()]]),
    { storeId, permissions: req.user!.permissions });
  if (state.health === 'invalid') {
    res.status(503).json({ success: false, error: { code: 'MODULE_UNAVAILABLE', message: 'Module unavailable' } });
    return;
  }
  res.json({ success: true, data: {
    id: expiry.id, version: expiry.version, slot: expiry.slot, storeId,
    config: state.health === 'ready' ? state.config : null,
  } });
});

export default router;
