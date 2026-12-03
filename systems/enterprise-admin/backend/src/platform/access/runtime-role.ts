import type { Prisma } from '@prisma/client';

export async function assertRuntimeRole(db: Pick<Prisma.TransactionClient, '$queryRaw'>): Promise<void> {
  const [row] = await db.$queryRaw<{ restricted: boolean }[]>`
    SELECT NOT (r.rolsuper OR r.rolbypassrls OR r.rolcreaterole OR r.rolcreatedb)
      AND NOT EXISTS (SELECT FROM pg_auth_members WHERE member=r.oid)
      AND NOT EXISTS (SELECT FROM pg_database WHERE datname=current_database() AND datdba=r.oid)
      AND NOT EXISTS (SELECT FROM pg_class WHERE relnamespace=current_schema()::regnamespace AND relowner=r.oid)
      AND NOT has_schema_privilege(current_schema(), 'CREATE')
      AND NOT has_table_privilege('refund_facts', 'UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege('audit_logs', 'UPDATE,DELETE,TRUNCATE')
      AND NOT has_table_privilege('_prisma_migrations', 'INSERT,UPDATE,DELETE,TRUNCATE')
      AS restricted FROM pg_roles r WHERE rolname=current_user`;
  if (!row?.restricted) throw new Error('RUNTIME_DATABASE_ROLE_REQUIRED');
}
