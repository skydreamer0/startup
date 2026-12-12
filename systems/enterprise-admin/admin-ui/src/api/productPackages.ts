import type { ProductPackageHistory, PackageRevisionInput } from '@pharmasaas/types';
import {
  packageParams, packageProductParams, packageRetireSchema, packageRevisionBody, packageRevisionSchema,
  readPackageHistory, readSavedPackage, readTill, tillResponses,
} from '../../../packages/contracts/src/v1/till';
import {
  createProductPackageV1, listProductPackagesV1, retireProductPackageV1, reviseProductPackageV1,
} from './contract-client.generated';

export const productPackagesApi = {
  async list(productId: string, signal: AbortSignal): Promise<ProductPackageHistory> {
    const response = await listProductPackagesV1(packageProductParams.parse({ productId }), { signal });
    if (response.status !== 200) throw new Error('包裝資料格式不完整');
    return readPackageHistory(response.data, productId);
  },
  async create(productId: string, data: PackageRevisionInput) {
    const body = packageRevisionBody.parse(data);
    const response = await createProductPackageV1(packageProductParams.parse({ productId }), body, { _retry: true });
    if (response.status !== 201) throw new Error('請從包裝歷程確認寫入結果');
    return readSavedPackage(response.data, body);
  },
  async revise(productId: string, packageId: string, expectedRevision: number, data: PackageRevisionInput, expectedRetired = false) {
    const body = packageRevisionSchema.body.parse({ expectedRevision, expectedRetired, data });
    const response = await reviseProductPackageV1(packageParams.parse({ productId, packageId }), body, { _retry: true });
    if (response.status !== 201) throw new Error('請從包裝歷程確認寫入結果');
    return readSavedPackage(response.data, body.data, { packageId, expectedRevision });
  },
  async retire(productId: string, packageId: string, expectedRevision: number, reason: string) {
    const body = packageRetireSchema.body.parse({ expectedRevision, reason });
    const response = await retireProductPackageV1(packageParams.parse({ productId, packageId }), body, { _retry: true });
    const result = readTill(tillResponses.retired, response).data;
    if (result.packageId !== packageId || result.revision !== expectedRevision) throw new Error('請從包裝歷程確認停用結果');
    return result;
  },
};
