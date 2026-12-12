import api from './client';
import { postedMarginResponse, type PostedReport, type PostedSort } from '../../../packages/contracts/src/v2/posted-margin';
export type { PostedReport, PostedSort } from '../../../packages/contracts/src/v2/posted-margin';

export async function getPostedMargin(params: { period: string; sort: PostedSort; page: number; limit: number }, signal: AbortSignal) {
  const response = await api.get<unknown>('/reports/posted-margin', { params, signal });
  if (response.status === 401 || response.status === 403) throw { status: response.status };
  const parsed = postedMarginResponse.safeParse(response.data);
  if (response.status !== 200 || !parsed.success) throw new Error('已過帳毛利回應不完整');
  const { data } = parsed.data;
  if (data.period !== params.period || data.sort !== params.sort || data.page !== params.page || data.limit !== params.limit ||
      data.items.length !== Math.min(params.limit, Math.max(0, data.total - (params.page - 1) * params.limit)) ||
      new Set(data.items.map(item => item.id)).size !== data.items.length) {
    throw new Error('已過帳毛利查詢範圍不符');
  }
  return data;
}

const mime = 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet';

export async function getPostedPageWorkbook(report: PostedReport, signal: AbortSignal) {
  const { period, sort, page, limit, pageFingerprint } = report;
  const response = await api.get<Blob>('/reports/posted-margin', {
    params: { period, sort, page, limit }, signal, responseType: 'blob',
    headers: { Accept: mime, 'X-Posted-Page': pageFingerprint },
  });
  if (response.status === 401 || response.status === 403) throw { status: response.status };
  if (response.status !== 200 || response.headers['x-posted-page'] !== pageFingerprint ||
      !(response.data instanceof Blob) || response.data.type !== mime || !response.data.size) {
    throw new Error('無法核對活頁簿與目前頁面');
  }
  return response.data;
}
