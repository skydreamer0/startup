// Generated from packages/contracts/src/v1/role-set.ts.
// Version the *observed* membership, independent of labels and display order.
// Hash the UTF-8 bytes in the runtime, using Node crypto or browser Web Crypto.
export const roleSetHeaders = {
    support: 'Role-Set-Versioning',
    version: 'sha256-v1',
    condition: 'If-Match',
    matched: 'Role-Set-Matched',
} as const;

export function roleSetInput(roleId: string, permissionIds: readonly string[]): string {
    return JSON.stringify([roleId, [...permissionIds].sort()]);
}

export const roleSetPattern = /^"sha256-[a-f0-9]{64}"$/;

export function isRoleSetTag(value: unknown): value is string {
    // Only one strong validator can describe the role the editor actually read.
    return typeof value === 'string' && roleSetPattern.test(value);
}

export function roleSetTag(hex: string): string {
    const tag = `"sha256-${hex}"`;
    if (!isRoleSetTag(tag)) throw new Error('Invalid role set digest');
    return tag;
}
