import { classifyCheckoutFailure, parseCommandErrorV2 } from './command-error';

function record(value: unknown): value is Record<string, unknown> {
  return value !== null && typeof value === 'object' && !Array.isArray(value);
}

// Project just the compatibility fields needed by the original state machines.
// A status can keep a command frozen, but only an internally consistent error
// from this operation may qualify for a known first-send rejection.
export function posCommandFailure(error: unknown, post?: { path: string; body: unknown }) {
  const response = record(error) && error.response;
  if (!record(response)) return;
  const { status, data, config } = response;
  if (typeof status !== 'number' || !Number.isInteger(status) || status < 400 || status > 599) return;
  const uncertain = { status, config: undefined, data: undefined };
  if (!record(data) || data.success !== false || !record(data.error) || typeof data.error.code !== 'string') return uncertain;
  if (post?.path === '/pos/refund-commands' && typeof data.error.message !== 'string') return uncertain;
  if (post && config !== undefined && (!record(config) || config.method !== 'post' || config.url !== post.path
      || (config.data !== undefined && config.data !== JSON.stringify(post.body)))) return uncertain;
  try {
    const command = data.error.command === undefined ? undefined : parseCommandErrorV2(data.error.command);
    if (command && command.code !== classifyCheckoutFailure(status)) return uncertain;
    return {
      status,
      config: post && config !== undefined ? { method: 'post', url: post.path } : undefined,
      data: { success: false as const, error: {
        code: data.error.code, command,
        // The shared refund state machine expects a message field. Never pass
        // the server's free text through to a cashier.
        message: post?.path === '/pos/refund-commands' ? '' : undefined,
      } },
    };
  } catch {
    return uncertain;
  }
}
