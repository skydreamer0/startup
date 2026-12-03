-- The local compose database owns this dedicated login. Production provisions its own login.
\getenv runtime_password PHARMACY_RUNTIME_PASSWORD
SELECT format('CREATE ROLE %I LOGIN PASSWORD %L', :'runtime_role', :'runtime_password')
WHERE NOT EXISTS (SELECT FROM pg_roles WHERE rolname=:'runtime_role') \gexec
