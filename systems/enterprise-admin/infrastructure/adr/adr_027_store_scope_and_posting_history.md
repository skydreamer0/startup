# ADR-027 — Store scope and posting history

## Decision

The tenant owns the catalog. Every migrated tenant has a primary store with the same ID. Stock locations and terminals belong to a store. Composite keys tie a posting to its tenant, store and original source. A location or cost absent from historical evidence stays unknown.

The HTTP entry resolves the actor and store from authenticated membership. The transaction applies that scope to PostgreSQL and checks current grants subject to the permissions in the token. Application logins have limited grants and row policies. Migration and provisioning use a separate login. An existing caller that extends Prisma keeps the transaction and its connection through every write.

V1 command identities, hashes and saved JSON receipts remain recoverable. An observed stock balance becomes an opening entry. Receipt histories continue to select actual receipt movements. Immutable entries, cost layers and refunds retain their original source. Migration preflight reports conflicting row identities before backfill.

## Verification and rollout

The migration fixtures cover isolated copies with valid and ambiguous histories. The store scope runner exercises two tenants, two stores, live membership revocation, package revision validity after a lock wait, and restricted operations on legacy batches. Cutover requires matching physical projections and quiescent legacy writers. D01–D09 remain subject to approval. [Roadmap #37](https://github.com/skydreamer0/startup/issues/37)
