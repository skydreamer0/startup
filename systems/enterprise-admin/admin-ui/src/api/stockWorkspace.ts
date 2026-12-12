import { readStockWorkspace, type WorkspaceFilter } from '../../../packages/contracts/src/v2/stock-workspace';
import api from './client';

export async function loadStockWorkspace(filter: WorkspaceFilter, actorId: string, signal: AbortSignal, tenantId?: string) {
  const result = await api.get<unknown>('/inventory/operations/workspace', { signal, params: filter, timeout: 15000 });
  return readStockWorkspace(result.data, actorId, filter, tenantId);
}
