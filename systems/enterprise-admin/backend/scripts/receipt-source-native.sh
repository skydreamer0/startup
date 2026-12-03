#!/usr/bin/env bash
# Uses only a fresh cluster; no Docker, ambient DB or production credentials.
set -euo pipefail
cd -- "$(dirname "$0")/.."
: "${POSTGRES_BIN:?Set POSTGRES_BIN to the directory containing initdb and pg_ctl}"
umask 077
dir=$(mktemp -d /tmp/receipt-source-XXXXXXXX)
cleanup() {
  if [[ -f "$dir/data/postmaster.pid" ]]; then "$POSTGRES_BIN/pg_ctl" -D "$dir/data" -m fast -w stop || return 1; fi
  rm -r -- "$dir"
}
trap cleanup EXIT
pw=$(openssl rand -hex 24)
printf '%s\n' "$pw" >"$dir/pass"
"$POSTGRES_BIN/initdb" -D "$dir/data" -U synthetic --auth-local=trust --auth-host=scram-sha-256 --pwfile="$dir/pass" --no-locale -E UTF8 >"$dir/init.log"
port=$(node -e "const s=require('node:net').createServer();s.listen(0,'127.0.0.1',()=>{console.log(s.address().port);s.close()});")
"$POSTGRES_BIN/pg_ctl" -D "$dir/data" -l "$dir/pg.log" -o "-p $port -c listen_addresses=127.0.0.1 -c unix_socket_directories=''" -w start
export NODE_ENV=test RECEIPT_TEST_PGDATA="$dir/data" DATABASE_URL="postgresql://synthetic:$pw@127.0.0.1:$port/postgres"
export JWT_ACCESS_SECRET JWT_REFRESH_SECRET
JWT_ACCESS_SECRET=$(openssl rand -hex 32); JWT_REFRESH_SECRET=$(openssl rand -hex 36)
node_modules/.bin/prisma migrate deploy >"$dir/migrate.log"
# Restrict only the application; the owner seeds the synthetic ledger and reads
# back test outcomes. This role is created solely in this newly minted DB.
if [[ "${RECEIPT_TEST_ROLE:-runtime}" = runtime ]]; then
  rpw=$(openssl rand -hex 24)
  printf "CREATE ROLE receipt_runtime LOGIN NOSUPERUSER NOBYPASSRLS NOCREATEDB NOCREATEROLE PASSWORD '%s';" "$rpw" | node_modules/.bin/prisma db execute --schema prisma/schema.prisma --stdin >/dev/null
  node - <<'JS' | node_modules/.bin/prisma db execute --schema prisma/schema.prisma --stdin >/dev/null
const sql=require('node:fs').readFileSync('prisma/roles/runtime-grants.sql','utf8');
process.stdout.write(sql.split('\n').filter(l=>!l.startsWith('\\set ')).join('\n')
  .replaceAll(":'runtime_role'","'receipt_runtime'").replaceAll(':"runtime_role"','"receipt_runtime"'));
JS
  export RECEIPT_TEST_RUNTIME_URL="postgresql://receipt_runtime:$rpw@127.0.0.1:$port/postgres"
elif [[ "$RECEIPT_TEST_ROLE" != owner ]]; then
  echo 'Choose runtime or owner for the disposable fixture' >&2; exit 2
fi
node scripts/receipt-source-http.cjs
