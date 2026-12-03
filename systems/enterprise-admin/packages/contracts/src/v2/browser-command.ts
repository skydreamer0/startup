// A submitted intent survives a refresh of this tab. Keep its exact body on
// transport failure, unreadable storage, unknown conflicts, or malformed receipts.
import { z } from 'zod';
const envelope = z.object({
  path: z.string(),
  body: z.object({ commandId: z.uuid() }).catchall(z.unknown()),
});
export type PendingPost = z.infer<typeof envelope>;
export function readPendingPost(key: string, paths: readonly string[]): PendingPost | null {
  const raw = sessionStorage.getItem(key);
  if (raw === null) return null;
  const parsed = envelope.parse(JSON.parse(raw));
  if (!paths.includes(parsed.path)) throw new Error('已保存的命令版本不相容');
  return parsed;
}
export function freezePost(
  key: string,
  paths: readonly string[],
  path: string,
  fields: Record<string, unknown>,
) {
  if (!paths.includes(path) || readPendingPost(key, paths)) throw new Error('請先核對已保存的命令');
  const saved = { path, body: { ...fields, commandId: crypto.randomUUID() } };
  sessionStorage.setItem(key, JSON.stringify(saved));
  return saved;
}
export function finishPost(key: string, expected: PendingPost) {
  const raw = sessionStorage.getItem(key);
  if (raw === JSON.stringify(expected)) sessionStorage.removeItem(key);
  else if (raw !== null) {
    const entry = envelope.parse(JSON.parse(raw));
    if (entry.body.commandId === expected.body.commandId && entry.path === expected.path)
      sessionStorage.removeItem(key);
  }
}
