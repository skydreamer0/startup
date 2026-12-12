import { replenishmentPreviewResponse } from '../platform/extensions/replenishment-preview.generated';
import { expiryAssistantResponse } from '../platform/extensions/near-expiry-assistant.generated';
import type { Manifest } from '../platform/extensions/manifest';
import { inventoryReaderRoutes } from './inventory-readers';

const workbench = {
  version: 1, coreApiRange: [1, 2], configVersion: 1,
  dependencies: [], capabilities: ['read:products'], slot: 'inventory.workbench',
  subscriptions: [], migrations: [], disable: 'stop-new-reads',
} as const;
const expiry = {
  ...workbench, id: 'near-expiry-assistant', route: '/near-expiry-assistant',
  configSchema: expiryAssistantResponse.shape.data.shape.config.unwrap(),
} as const satisfies Manifest;
const replenishment = {
  ...workbench, id: 'replenishment-preview', route: '/replenishment-preview',
  // No installed target, store threshold, conversion or purchasing policy.
  configSchema: replenishmentPreviewResponse.shape.data.shape.config.unwrap(),
} as const satisfies Manifest;

export default inventoryReaderRoutes([
  [expiry, () => process.env.PHARMACY_EXPIRY_ASSISTANT],
  [replenishment, () => process.env.PHARMACY_REPLENISHMENT_PREVIEW],
]);
