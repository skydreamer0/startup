#!/usr/bin/env python3
"""Run one named AR-00 HTTP fixture over an archived product and a fresh PG cluster."""
import argparse
import hashlib
import json
import os
from pathlib import Path
import re
import secrets
import shutil
import socket
import subprocess
import tempfile

BASELINE = '671fedf7f2b2f39ecaf4f63210f439861b6bf8ff'
BACKEND = Path('systems/enterprise-admin/backend')
if not __debug__:
    raise SystemExit('Ownership checks require normal Python mode')

parser = argparse.ArgumentParser(description=__doc__)
parser.add_argument('--pg-bin', required=True, type=Path)
parser.add_argument('--prepared-backend', required=True, type=Path)
parser.add_argument('--output', required=True, type=Path)
parser.add_argument('--suite', required=True)
args = parser.parse_args()
here = Path(__file__).resolve().parent
repo = Path(subprocess.check_output(['git', '-C', str(here), 'rev-parse', '--show-toplevel'], text=True).strip())
assert re.fullmatch(r'[a-z][a-z0-9-]*\.integration\.test\.ts', args.suite)
suite = here / args.suite
assert suite.is_file() and not suite.is_symlink()
pg = args.pg_bin.resolve()
assert all((pg / exe).is_file() for exe in ('postgres', 'psql', 'pg_ctl', 'initdb'))
prepared = args.prepared_backend.resolve()
output = args.output.resolve()
output.mkdir(parents=True, exist_ok=False)
nonce = secrets.token_hex(16)
database = 'ar00_' + nonce
owned = Path(tempfile.mkdtemp(prefix='owned-', dir=output))
marker = owned / 'owner'
marker.write_text(nonce)
data = owned / 'pgdata'
environment = {'PATH': os.environ['PATH'], 'HOME': str(owned), 'LANG': 'C', 'LC_ALL': 'C'}
backend = owned / BACKEND

def save(name, value):
    (output / name).write_text(json.dumps(value, indent=2) + '\n')

def run(argv, *, cwd=None, env=None, log=None):
    result = subprocess.run(list(map(str, argv)), cwd=cwd or owned, env=env or environment,
                            stdout=subprocess.PIPE, stderr=subprocess.STDOUT, text=True, timeout=240)
    if log:
        (output / log).write_text(result.stdout)
    if result.returncode:
        raise RuntimeError(f'{Path(argv[0]).name} exited {result.returncode}; see {log or "process output"}')
    return result.stdout.strip()

def digest(file):
    return hashlib.sha256(file.read_bytes()).hexdigest()

with socket.socket() as reserve:
    reserve.bind(('127.0.0.1', 0))
    port = reserve.getsockname()[1]

def sql(statement, target='postgres'):
    return run([pg / 'psql', '-XAt', '-h', '127.0.0.1', '-p', port, '-U', 'test',
                '-v', 'ON_ERROR_STOP=1', '-d', target, '-c', statement])

started = created = False
system = None
cleanup = {}
try:
    archive = owned / 'baseline.tar'
    run(['git', '-C', repo, 'archive', '--format=tar', '-o', archive, BASELINE, BACKEND])
    run(['tar', '-xf', archive, '-C', owned])
    assert not (backend / '.env').exists()
    assert digest(backend / 'package-lock.json') == digest(prepared / 'package-lock.json')
    modules = prepared / 'node_modules'
    assert digest(backend / 'prisma/schema.prisma') == digest(prepared / 'prisma/schema.prisma')
    formatted = owned / 'baseline-formatted.prisma'
    shutil.copyfile(backend / 'prisma/schema.prisma', formatted)
    run(['node', modules / 'prisma/build/index.js', 'format', '--schema', formatted], log='schema-format.log')
    assert digest(formatted) == digest(modules / '.prisma/client/schema.prisma')
    (backend / 'node_modules').symlink_to(modules, target_is_directory=True)
    target = backend / 'src/__tests__' / suite.name
    assert not target.exists()
    shutil.copyfile(suite, target)
    assert digest(suite) == digest(target)
    save('subject.json', {'baseline': BASELINE, 'backendTree': run(['git', '-C', repo, 'rev-parse', BASELINE + ':' + str(BACKEND)]),
        'suite': suite.name, 'suiteSha256': digest(suite), 'runnerSha256': digest(Path(__file__)),
        'packageLockSha256': digest(backend / 'package-lock.json'), 'prismaSchemaSha256': digest(backend / 'prisma/schema.prisma'),
        'postgres': run([pg / 'postgres', '--version']), 'node': run(['node', '--version'])})

    run([pg / 'initdb', '-D', data, '-U', 'test', '-A', 'trust', '--no-locale', '--encoding=UTF8'], log='initdb.log')
    run([pg / 'pg_ctl', '-D', data, '-l', output / 'postgres.log', '-o',
         f"-h 127.0.0.1 -p {port} -k ''", '-w', 'start'], log='pg-start.log')
    started = True
    assert sql('SHOW data_directory') == str(data)
    assert sql('SHOW listen_addresses') == '127.0.0.1'
    system = sql('SELECT system_identifier FROM pg_control_system()')
    assert sql(f"SELECT count(*) FROM pg_database WHERE datname='{database}'") == '0'
    sql(f'CREATE DATABASE "{database}"')
    created = True
    assert sql("SELECT count(*) FROM pg_tables WHERE schemaname='public'", database) == '0'
    save('ownership.json', {'database': database, 'port': port, 'systemIdentifier': system,
         'dataDirectory': str(data), 'baseline': BASELINE, 'initialPublicTables': 0})
    url = f'postgresql://test@127.0.0.1:{port}/{database}'
    testenv = {**environment, 'NODE_ENV': 'test', 'DATABASE_URL': url, 'AR00_OWNED_DATABASE_URL': url,
               'AR00_EVIDENCE_DIR': str(output), 'AR00_BASELINE_HEAD': BASELINE,
               'JWT_ACCESS_SECRET': secrets.token_hex(32), 'JWT_REFRESH_SECRET': secrets.token_hex(32),
               'LINE_CHANNEL_SECRET': secrets.token_hex(32)}
    run(['node', 'node_modules/prisma/build/index.js', 'migrate', 'deploy'], cwd=backend, env=testenv, log='migrations.log')
    run(['node', 'node_modules/vitest/vitest.mjs', 'run', str(target.relative_to(backend)), '--maxWorkers=1',
         '--no-cache', '--configLoader=runner', '--reporter=default', '--reporter=json',
         '--outputFile=' + str(output / 'vitest.json')], cwd=backend, env=testenv, log='suite.log')
    result = json.loads((output / 'vitest.json').read_text())
    assert result['success'] and result['numTotalTests'] > 0
    assert result['numTotalTests'] == result['numPassedTests']
    save('result.json', {'status': 'PASS', 'cases': [test['fullName'] for suite in result['testResults']
        for test in suite['assertionResults']], 'suiteSha256': digest(suite), 'baseline': BASELINE})
finally:
    assert marker.read_text() == nonce
    if started:
        assert sql('SHOW data_directory') == str(data)
        if system is not None:
            assert sql('SELECT system_identifier FROM pg_control_system()') == system
        if created:
            sql(f'DROP DATABASE "{database}" WITH (FORCE)')
            cleanup['ownedDatabaseAbsent'] = sql(f"SELECT count(*) FROM pg_database WHERE datname='{database}'") == '0'
            assert cleanup['ownedDatabaseAbsent']
        run([pg / 'pg_ctl', '-D', data, '-m', 'fast', '-w', 'stop'], log='pg-stop.log')
        cleanup['postgresStopped'] = not (data / 'postmaster.pid').exists()
        assert cleanup['postgresStopped']
    shutil.rmtree(owned)
    cleanup['ownedDirectoryAbsent'] = not owned.exists()
    save('cleanup.json', cleanup)
print('PASS:', suite.name, '—', output)
