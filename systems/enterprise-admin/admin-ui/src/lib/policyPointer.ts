import { z } from 'zod';
import { policyChangeV1, type PolicyHistory } from '../../../packages/contracts/src/v1/identity';

export type PolicyChange = z.output<typeof policyChangeV1>;
const pendingRecord = z.strictObject({
    version: z.literal(1), id: z.uuid(), kind: z.enum(['PROPOSE', 'ACTIVATE', 'REVOKE']),
    revision: z.int().nonnegative().max(2_147_483_646),
    fingerprint: z.string().regex(/^[a-f0-9]{64}$/), acknowledged: z.boolean(),
});
export type PolicyPointer = z.output<typeof pendingRecord>;
export type PolicyCheck = 'matched' | 'superseded' | 'absent' | 'inconsistent';

// The current admin session serves the actor's one primary store. Each tab
// stores only the command reference, precondition and fingerprint. A reload
// never restores free text or grants permission to send another command.
const key = (actor: string) => 'store-policy-command/v1/' + encodeURIComponent(actor);
export function readPolicyPointer(actor: string): PolicyPointer | null {
    const value = sessionStorage.getItem(key(actor));
    if (value === null) return null;
    return pendingRecord.parse(JSON.parse(value));
}

export function replacePolicyPointer(actor: string, previous: PolicyPointer | null, next: PolicyPointer | null) {
    if (JSON.stringify(readPolicyPointer(actor)) !== JSON.stringify(previous)) throw new Error('操作識別碼已變更');
    if (next) sessionStorage.setItem(key(actor), JSON.stringify(pendingRecord.parse(next)));
    else sessionStorage.removeItem(key(actor));
    if (JSON.stringify(readPolicyPointer(actor)) !== JSON.stringify(next)) throw new Error('無法保留操作識別碼');
}

export async function policyPointer(actor: string, data: PolicyHistory, input: PolicyChange): Promise<PolicyPointer> {
    const body = policyChangeV1.parse(input);
    const revision = body.expectedRevision;
    const previous = data.events[data.events.length - revision];
    if (revision && previous?.revision !== revision) throw new Error('原始版次不明');
    // The strict shared schema constructs a stable property order, including
    // stored JSONB rules. Bind the prior event, not whatever is active now.
    const bytes = new TextEncoder().encode(JSON.stringify([1, actor, previous?.tenant_id ?? null,
        previous?.store_id ?? null, previous?.id ?? null, body]));
    const digest = new Uint8Array(await crypto.subtle.digest('SHA-256', bytes));
    const fingerprint = Array.from(digest, value => value.toString(16).padStart(2, '0')).join('');
    return { version: 1, id: body.id, kind: body.kind, revision, fingerprint, acknowledged: false };
}

export async function checkPolicyPointer(actor: string, data: PolicyHistory, pointer: PolicyPointer): Promise<PolicyCheck> {
    const event = data.events.find(row => row.id === pointer.id);
    if (!event) {
        if (pointer.acknowledged || data.events.length < pointer.revision) return 'inconsistent';
        // This append-only stream has occupied the only revision at which this
        // absent ID could have been accepted. Do not replay it on a newer base.
        return data.events.length > pointer.revision ? 'superseded' : 'absent';
    }
    if (event.actor_id !== actor || event.revision !== pointer.revision + 1 || event.kind !== pointer.kind) {
        return 'inconsistent';
    }
    const fields = { id: event.id, expectedRevision: event.revision - 1, reason: event.reason };
    const recorded = await policyPointer(actor, data, event.kind === 'PROPOSE'
        ? { ...fields, kind: event.kind, rules: event.rules }
        : { ...fields, kind: event.kind, proposalId: event.proposal_id });
    return recorded.fingerprint === pointer.fingerprint ? 'matched' : 'inconsistent';
}
