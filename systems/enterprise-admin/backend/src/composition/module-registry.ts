import { Router } from 'express';
import { z } from 'zod';
import { routePolicy } from '../lib/admin-route-policy';
import { requireRequestScope } from '../platform/access/request-context';
import { resolveModule, type Manifest } from '../platform/extensions/manifest';

const workbench = {
  version: 1, coreApiRange: [1, 2], configVersion: 1,
  dependencies: [], capabilities: ['read:products'], slot: 'inventory.workbench',
  subscriptions: [], migrations: [], disable: 'stop-new-reads',
} as const;
const expiry = {
  ...workbench, id: 'near-expiry-assistant', route: '/near-expiry-assistant',
  configSchema: z.strictObject({ previewLimit: z.number().int().min(1).max(25) }),
} as const satisfies Manifest;
const replenishment = {
  ...workbench, id: 'replenishment-preview', route: '/replenishment-preview',
  // No installed target, store threshold, conversion or purchasing policy.
  configSchema: z.strictObject({}),
} as const satisfies Manifest;

const registry = new Map<string, Manifest>([[expiry.id, expiry], [replenishment.id, replenishment]]);
const router = Router();

// Installation is local to one store. Parse off the boot/checkout path. No file
// or module name is accepted from an HTTP client or from the deployment settings.
function localSettings(raw: string | undefined) {
  if (raw === undefined) return undefined;
  try { return JSON.parse(raw) as unknown; } catch { return null; }
}

function mountReader(manifest: Manifest, setting: () => string | undefined) {
  router.get(manifest.route, (_req, res, next) => {
    res.set('Cache-Control', 'private, no-store');
    next();
  }, ...routePolicy({ permission: manifest.capabilities[0], validation: { query: z.strictObject({}) } }), (req, res) => {
    const { storeId } = requireRequestScope();
    const state = resolveModule(manifest.id, registry, new Map([[manifest.id, localSettings(setting())]]),
      { storeId, permissions: req.user!.permissions });
    if (state.health === 'invalid') {
      res.status(503).json({ success: false, error: { code: 'MODULE_UNAVAILABLE', message: 'Module unavailable' } });
      return;
    }
    res.json({ success: true, data: {
      id: manifest.id, version: manifest.version, slot: manifest.slot, storeId,
      config: state.health === 'ready' ? state.config : null,
    } });
  });
}

mountReader(expiry, () => process.env.PHARMACY_EXPIRY_ASSISTANT);
mountReader(replenishment, () => process.env.PHARMACY_REPLENISHMENT_PREVIEW);

export default router;
