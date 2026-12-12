import { readStockWorkspace, type WorkspaceFilter } from '../../../packages/contracts/src/v2/stock-workspace';
import { confirmedRead } from './confirmed';
import { getStockWorkspaceV2 } from './contract-client.generated';

export async function loadStockWorkspace(filter: WorkspaceFilter, actorId: string, signal: AbortSignal, tenantId?: string) {
  const result = confirmedRead(await getStockWorkspaceV2({ signal, params: filter, timeout: 15000 }), 2);
  return readStockWorkspace(result.data, actorId, filter, tenantId);
}
