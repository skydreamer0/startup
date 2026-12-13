import { z } from 'zod';

// Versioned client storage only. Never use this reference as an API request,
// a source of permission or evidence that a policy was activated.
export const pendingPolicyReferenceV1 = z.strictObject({
    version: z.literal(1), id: z.uuid(), kind: z.enum(['PROPOSE', 'ACTIVATE', 'REVOKE']),
    revision: z.int().nonnegative().max(2_147_483_646),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/), acknowledged: z.boolean(),
});
