import api from './client';
import { postedMarginResponse, type PostedSort } from '../../../packages/contracts/src/v2/posted-margin';
export type { PostedSort } from '../../../packages/contracts/src/v2/posted-margin';

export async function getPostedMargin(params: { period: string; sort: PostedSort; page: number; limit: number }, signal: AbortSignal) {
  const response = await api.get<unknown>('/reports/posted-margin', { params, signal });
  const parsed = postedMarginResponse.safeParse(response.data);
  if (!parsed.success) throw new Error('已過帳毛利回應不完整');
  const { data } = parsed.data;
  if (data.period !== params.period || data.sort !== params.sort || data.page !== params.page || data.limit !== params.limit ||
      data.items.length !== Math.min(params.limit, Math.max(0, data.total - (params.page - 1) * params.limit)) ||
      new Set(data.items.map(item => item.id)).size !== data.items.length) {
    throw new Error('已過帳毛利查詢範圍不符');
  }
  return data;
}
