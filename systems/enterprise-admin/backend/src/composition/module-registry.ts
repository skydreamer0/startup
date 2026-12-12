import { expiryAssistantResponse } from '../platform/extensions/near-expiry-assistant.generated';
import type { Manifest } from '../platform/extensions/manifest';
import { inventoryReaderRoutes } from './inventory-readers';

const expiry = {
  id: 'near-expiry-assistant', version: 1, coreApiRange: [1, 2],
  dependencies: [], capabilities: ['read:products'],
  route: '/near-expiry-assistant', slot: 'inventory.workbench',
  configVersion: 1, configSchema: expiryAssistantResponse.shape.data.shape.config.unwrap(),
  subscriptions: [], migrations: [], disable: 'stop-new-reads',
} as const satisfies Manifest;

export default inventoryReaderRoutes([
  [expiry, () => process.env.PHARMACY_EXPIRY_ASSISTANT],
]);
