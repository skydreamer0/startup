import { z } from 'zod';

// Only trusted, statically linked readers. No paths, callbacks or commands from settings.
// Integer contract generations use [minimum, first unsupported) for both core and peers.
type Range = readonly [number, number];
export type Manifest = {
  id: string;
  version: number;
  coreApiRange: Range;
  dependencies: readonly { id: string; versions: Range }[];
  capabilities: readonly ['read:products'];
  slot: 'inventory.workbench';
  route: `/${string}`;
  configVersion: number;
  configSchema: z.ZodType;
  subscriptions: readonly [];
  migrations: readonly [];
  disable: 'stop-new-reads';
};

const installation = z.strictObject({
  storeId: z.string().min(1),
  enabled: z.boolean(),
  configVersion: z.number().int().positive(),
  config: z.unknown(),
});

const CORE_API_VERSION = 1;
const matches = (version: number, [min, max]: Range) =>
  [version, min, max].every(n => Number.isSafeInteger(n) && n > 0) && min <= version && version < max;

export type ModuleState = {
  installed: boolean;
  configured: boolean;
  enabled: boolean;
  authorized: boolean;
  compatible: boolean;
  health: 'unavailable' | 'disabled' | 'invalid' | 'ready';
  config?: unknown;
};

// Probe one installation, including its dependency graph. A failing module must
// not block startup, alter other modules, or expose partial settings to a caller.
export function resolveModule(
  id: string,
  registry: ReadonlyMap<string, Manifest>,
  settings: Pick<ReadonlyMap<string, unknown>, 'get'>,
  actor: { storeId: string; permissions: readonly string[] },
): ModuleState {
  const visiting = new Set<string>();
  const checked = new Map<string, ModuleState>();
  function inspect(key: string): ModuleState {
    const cached = checked.get(key);
    if (cached) return cached;
    const manifest = registry.get(key);
    const state: ModuleState = {
      installed: !!manifest, configured: false, enabled: false,
      authorized: false, compatible: false, health: 'unavailable',
    };
    if (!manifest || manifest.id !== key || visiting.has(key)) return state;
    visiting.add(key);
    try {
      state.authorized = manifest.capabilities.length > 0 &&
        manifest.capabilities.every(capability => actor.permissions.includes(capability));
      const raw = settings.get(key);
      if (raw === undefined) return state;
      state.health = 'invalid';
      const parsed = installation.safeParse(raw);
      if (!parsed.success) return state;
      const current = parsed.data;
      if (current.storeId !== actor.storeId) {
        state.health = 'unavailable';
        return state;
      }
      state.enabled = current.enabled;
      const config = manifest.configSchema.safeParse(current.config);
      state.configured = config.success;
      state.compatible = Number.isSafeInteger(manifest.version) && manifest.version > 0 &&
        matches(CORE_API_VERSION, manifest.coreApiRange) && current.configVersion === manifest.configVersion &&
        manifest.dependencies.every(dep => {
          const peer = registry.get(dep.id);
          return peer && matches(peer.version, dep.versions) && inspect(dep.id).health === 'ready';
        });
      if (!config.success || !state.compatible) return state;
      if (!state.enabled || !state.authorized) {
        state.health = 'disabled';
        return state;
      }
      state.health = 'ready';
      state.config = config.data;
      return state;
    } catch {
      state.health = 'invalid';
      return state;
    } finally {
      visiting.delete(key);
      checked.set(key, state);
    }
  }
  return inspect(id);
}
