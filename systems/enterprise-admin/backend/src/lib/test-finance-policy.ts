export const POLICY_VERSION = 'TEST_ONLY_V1';
export const CURRENCY = 'TWD';
export const allocationPolicy = { version: POLICY_VERSION, method: 'LARGEST_REMAINDER', precision: 4, tieBreak: 'INPUT_ORDER' } as const;

export function testFinanceEnabled() {
  return process.env.NODE_ENV === 'test' && process.env.PHARMACY_FINANCE_PROFILE === POLICY_VERSION;
}
