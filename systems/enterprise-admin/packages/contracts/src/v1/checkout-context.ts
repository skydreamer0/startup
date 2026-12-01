/** v1 recovery storage uses opaque, case-sensitive tenant/operator IDs.
 * Preserve the exact legacy key. Never make a key by coercing a missing ID or
 * allowing a delimiter to change which tenant and operator it names.
 * This decoder does not grant authority: the API authenticates the caller.
 */
export function checkoutScopeKeyV1(raw: unknown): string {
  if (typeof raw !== 'object' || raw === null || Array.isArray(raw)) throw new Error('Invalid checkout context');
  const { tenantId, userId } = raw as Record<string, unknown>;
  function isComponent(value: unknown): value is string {
    return typeof value === 'string' && value.length > 0 && value.trim() === value &&
      !value.includes(':') && !Array.from(value).some(c => c.charCodeAt(0) < 32 || c.charCodeAt(0) === 127);
  }
  if (!isComponent(tenantId) || !isComponent(userId)) throw new Error('Invalid checkout context');
  return tenantId + ':' + userId;
}
