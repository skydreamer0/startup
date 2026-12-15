export function durableCheckoutEnabled() {
  return process.env.PHARMACY_POS_DURABLE_RECOVERY === '1';
}
