import type { PackageCandidate, PackageIdentifier } from '@pharmasaas/types';
import {
  packageLookupSchema, packageResolveSchema, readResolvedPackage, readTill, tillResponses,
} from '../../../packages/contracts/src/v1/till';
import { lookupPosPackagesV1, resolvePosPackageV1 } from './contract-client.generated';

export const productPackagesApi = {
  async lookup(identifier: PackageIdentifier, signal: AbortSignal): Promise<PackageCandidate[]> {
    const params = packageLookupSchema.query.parse(identifier);
    const response = await lookupPosPackagesV1({ params, signal });
    return readTill(tillResponses.candidates, response).data;
  },
  async resolve(identifier: PackageIdentifier, selected: PackageCandidate, signal: AbortSignal): Promise<PackageCandidate> {
    const body = packageResolveSchema.body.parse({ identifier, packageId: selected.packageId, revision: selected.revision });
    const response = await resolvePosPackageV1(body, { signal });
    if (response.status !== 200) throw new Error('無法確認包裝對照');
    return readResolvedPackage(response.data, selected);
  },
};
