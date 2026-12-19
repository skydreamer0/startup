"""Independent synthetic inputs, no host install, database, credentials, GUI or network needed."""
import copy
import fcntl
import hashlib
import importlib.util
import json
import os
import socket
import re
import sys
import subprocess
import tempfile
import threading
import unittest
from pathlib import Path

sys.dont_write_bytecode = True
import native_dashboard as view

here = Path(__file__).resolve().parent
spec = importlib.util.spec_from_file_location('native_host', here / 'native-host.py')
native = importlib.util.module_from_spec(spec)
spec.loader.exec_module(native)
source = here.parents[1] / 'infrastructure/verification/native-host/host-v2-cases.json'
prior = json.loads(source.read_text(encoding='utf-8'))
NOW = view.utc(prior['base']['observedAt'])


def fixture(name='ok'):
    def merge(base, changes):
        for k, v in changes.items():
            if isinstance(base, list):
                k = int(k)
            if isinstance(v, dict):
                merge(base[k], v)
            elif v == '$delete':
                del base[k]
            else:
                base[k] = copy.deepcopy(v)
    s = copy.deepcopy(prior['base'])
    merge(s, prior['cases'][name]['changes'])
    return s


def receipt():
    # Fixed v1 contract at a synthetic clock. "operational" is an isolated negative-control input.
    return dict(schema='pharmacy.d08.status.v1', scope='operational', state='verified',
                asOf=view.stamp(NOW), lastRestorableAt=view.stamp(NOW - 120), rpoSeconds=120,
                rtoSeconds=3600, retentionDays=30, independentDomain=True, operationAllowed=False,
                checks=dict(wal='pass', images='pass', ledger='pass', encryption='pass'), reasons=[])


class Projection(unittest.TestCase):
    def assert_denied(self, value):
        for key in ('maintenanceAllowed', 'operationAllowed', 'policyApplied', 'releaseAllowed'):
            self.assertIs(value[key], False)
        self.assertIn('WRITE_FREEZE_UNPROVEN', value['reasons'])
        self.assertEqual(tuple(value['axes']), view.AXES)

    def test_prior_cases(self):
        self.assertEqual(len(prior['cases']), 19)
        for name, case in prior['cases'].items():
            with self.subTest(name=name):
                value = view.evaluate(fixture(name), NOW)
                self.assert_denied(value)
                for key, expected in case['assert'].items():
                    if key == 'reasons':
                        # The old synthetic observation-missing condition is now D08_UNKNOWN;
                        # preserve every prior hazard while allowing stronger fail-closed gates.
                        actual = set(value[key])
                        if 'D08_UNKNOWN' in actual:
                            actual.add('OBSERVATION_MISSING')
                        self.assertTrue(set(expected) <= actual, set(expected) - actual)
                    else:
                        self.assertEqual(expected, value[key], key)

    def test_paid_unmatched_outranks_empty_supervisor_queue(self):
        v = view.evaluate(fixture('orders'), NOW)
        self.assertEqual(v['reasons'][0], 'PAYMENT_WITHOUT_ORDER')
        self.assertEqual(v['counts']['paymentWithoutOrder'], 1)
        self.assertIsNone(v['counts']['supervisorQueue'])
        self.assertFalse(v['ledgerComplete'])

    def test_late_missing_duplicate_and_cross_generation(self):
        for offset in [-1, 30, 31, 999]:
            v = view.evaluate(fixture(), NOW + offset)
            self.assert_denied(v)
            self.assertFalse(v['localReady'] or any(v['connected']) or v['ledgerComplete'])
            self.assertTrue(all(n is None for n in v['counts'].values()))
        for section in ('service', 'runtime', 'protection', 'candidate', 'ledger', 'lan'):
            s = fixture()
            s[section]['meta']['generation'] = 'other'
            reason = dict(ledger='LEDGER_INCOMPLETE', runtime='RUNTIME_UNKNOWN', candidate='VERSION_REVIEW',
                          lan='ENTRY_UNCONFIRMED', service='LOCAL_UNCONFIRMED', protection='BACKUP_UNVERIFIED')
            self.assertIn(reason[section], view.evaluate(s, NOW)['reasons'])
        s = fixture()
        s['terminals'].append(copy.deepcopy(s['terminals'][1]))
        self.assertIn('DUPLICATE_REPORT', view.evaluate(s, NOW)['reasons'])
        self.assertFalse(view.evaluate(s, NOW)['ledgerComplete'])
        s = fixture()
        s['terminals'][0]['lastHeartbeat'] = view.stamp(NOW - 30)
        self.assertFalse(view.evaluate(s, NOW)['connected'][0])

    def test_invalid_input_never_becomes_zero_or_safe(self):
        for v in [None, True, '0', 3.1, -1, [], {}, 2**80]:
            s = fixture()
            s['ledger']['paymentWithoutOrder'] = v
            obj = view.evaluate(s, NOW)
            self.assertFalse(obj['ledgerComplete'])
            self.assertIsNone(obj['counts']['paymentWithoutOrder'])
            self.assert_denied(obj)
        for raw in [None, [], True, {}, dict(status='READY'), dict(schema='pharmacy.host.snapshot/v3')]:
            v = view.evaluate(raw, NOW)
            self.assert_denied(v)
            self.assertFalse(v['localReady'])
        for key in view.DENY:
            s = fixture()
            s[key] = True
            self.assertIn('INVALID_SNAPSHOT', view.evaluate(s, NOW)['reasons'])

    def test_no_free_input_in_summary(self):
        s = fixture()
        marker = 'private-example.test'
        for key in ('runtime', 'service', 'ledger', 'protection', 'candidate', 'resource'):
            s[key].update(name=marker, address=marker, orderId=marker, notes=marker, secret=marker)
        s['runtime']['node'] = marker
        s['installRef'] = s['scopeRef'] = marker
        d = dict(receipt(), state='blocked', reasons=[marker, 'IMAGE_GAP'])
        value = view.evaluate(s, NOW, d)
        self.assertEqual(value['d08']['state'], 'unknown')
        self.assertIn('IMAGE_GAP', view.evaluate(s, NOW, dict(d, reasons=['IMAGE_GAP']))['reasons'])
        self.assertNotIn(marker, json.dumps(value))
        self.assertNotIn('installRef', json.dumps(value))

    def test_readback_and_version_are_separate(self):
        s = fixture()
        s['protection']['isolatedRead'] = 'UNKNOWN'
        v = view.evaluate(s, NOW)
        self.assertIsNotNone(v['lastBackup'])
        self.assertIsNone(v['lastReadback'])
        self.assertIn('READBACK_UNVERIFIED', v['reasons'])
        s['candidate']['postgres'] = '18.7'
        self.assertIn('VERSION_REVIEW', view.evaluate(s, NOW)['reasons'])
        s['protection']['integrity'] = 'LEGACY_FILES_ONLY'
        self.assertIsNone(view.evaluate(s, NOW)['lastBackup'])

    def test_wrong_backup_never_supplies_a_recovery_point_or_free_text(self):
        s = fixture()
        s['mode'] = 'LOCAL_TRIAL'
        s['protection'].update(integrity='BACKUP_WRONG_INSTALL', backupSource='1234567890')
        v = view.evaluate(s, NOW)
        self.assertEqual(v['backupSource'], '1234567890')
        self.assertIn('BACKUP_WRONG_INSTALL', v['reasons'])
        self.assertIn('BACKUP_UNVERIFIED', v['reasons'])
        self.assertIsNone(v['lastBackup'])
        self.assertIsNone(v['lastReadback'])
        self.assert_denied(v)
        for value in ['private/path', '1234567890\n', 'a'*40, s['source'][:10], [], None]:
            s['protection']['backupSource'] = value
            self.assertIsNone(view.evaluate(s, NOW).get('backupSource'))
        s['protection']['backupSource'] = '1234567890'
        for field in ['generation', 'freshness']:
            stale = copy.deepcopy(s)
            stale['protection']['meta'][field] = 'stale'
            self.assertIsNone(view.evaluate(stale, NOW).get('backupSource'))
        s['protection']['integrity'] = 'BACKUP_HMAC'
        self.assertIsNone(view.evaluate(s, NOW).get('backupSource'))


class Contract(unittest.TestCase):
    def test_d08_scope_and_cutoffs(self):
        r = receipt()
        self.assertEqual(view.d08_status(r, NOW)['state'], 'verified')
        self.assertEqual(view.d08_status(r, NOW + 29.999)['state'], 'verified')
        self.assertEqual(view.d08_status(r, NOW + 30)['reason'], 'D08_STALE')
        self.assertNotEqual(view.d08_status(r, NOW - 0.1)['state'], 'verified')
        v = view.d08_status(dict(r, scope='synthetic'), NOW)
        self.assertEqual(v['state'], 'blocked')
        self.assertEqual(v['scope'], 'synthetic')
        self.assertIsNone(v['lastRestorableAt'])
        self.assertEqual(view.d08_status(dict(r, rpoSeconds=299,
                         lastRestorableAt=view.stamp(NOW - 299)), NOW)['state'], 'verified')
        for lag in (300, 301):
            v = view.d08_status(dict(r, rpoSeconds=lag, lastRestorableAt=view.stamp(NOW - lag)), NOW)
            self.assertEqual(v['reason'], 'D08_TARGET')
        self.assertIn('SCOPE_MISMATCH', view.evaluate(fixture(), NOW, r)['reasons'])
        self.assertIsNone(view.evaluate(fixture(), NOW, r)['d08']['lastRestorableAt'])

    def test_utc_fraction_widths(self):
        for width in range(1, 7):
            text = '2026-12-13T05:00:00.' + '0' * width + 'Z'
            self.assertEqual(view.utc(text), NOW)
            self.assertEqual(view.d08_status(dict(receipt(), asOf=text), NOW)['state'], 'verified')

    def test_d08_wire_boundaries(self):
        good = receipt()
        for key in ('asOf', 'lastRestorableAt'):
            x = dict(good)
            x[key] = x[key].replace('Z', '+00:00')
            self.assertEqual(view.d08_status(x, NOW)['state'], 'unknown')
        data = json.dumps(good)
        self.assertEqual(view.decode_d08(data.encode(), NOW)['state'], 'verified')
        for raw in ['{"operationAllowed":true,'+data[1:], b'\xff', ' '*4097+data,
                    '{"scope":"operational"}', 'x', None, json.dumps(dict(good, reasons=['WAL_GAP']*2))]:
            self.assertEqual(view.decode_d08(raw, NOW)['state'], 'unknown')

    def test_d08_contradictions_and_types(self):
        r = receipt()
        for key in r:
            x = r.copy()
            del x[key]
            self.assertNotEqual(view.d08_status(x, NOW)['state'], 'verified')
        for values in [dict(extra=True), dict(schema='future'), dict(scope='unknown'),
                       dict(rpoSeconds=True), dict(rpoSeconds=299), dict(rtoSeconds=3601),
                       dict(retentionDays=29), dict(independentDomain=1), dict(independentDomain=False),
                       dict(reasons=['WAL_GAP']), dict(reasons=['arbitrary-secret']),
                       dict(operationAllowed=0), dict(operationAllowed=True),
                       dict(lastRestorableAt=view.stamp(NOW+1)), dict(lastRestorableAt=None),
                       dict(lastRestorableAt='not-a-date'), dict(asOf='2026-12-13T05:00:00'),
                       dict(asOf='2026-12-13T06:00:00+01:00'), dict(rtoSeconds=None),
                       dict(checks=None), dict(checks=dict(r['checks'], extra='pass'))]:
            value = view.d08_status(dict(r, **values), NOW)
            self.assertNotEqual(value['state'], 'verified', values)
            self.assertIsNone(value['lastRestorableAt'])
            self.assertIs(value['operationAllowed'], False)
        for key in r['checks']:
            for state in ('unknown', 'fail', True, None):
                x = dict(r, checks=dict(r['checks'], **{key:state}))
                self.assertNotEqual(view.d08_status(x, NOW)['state'], 'verified')


class LocalAdapter(unittest.TestCase):
    def setUp(self):
        temp = tempfile.TemporaryDirectory()
        self.addCleanup(temp.cleanup)
        base = Path(temp.name).resolve()
        h = self.h = object.__new__(native.Host)
        h.kit = base / 'kit'
        h.state = base / 'state'
        h.dat = h.state / 'postgres'
        h.sock = base / 'control'
        for p in [h.kit, h.state, h.dat, h.state / 'backups', h.sock]:
            p.mkdir(mode=0o700)
        h.man, h.meta = h.kit / 'native-kit.json', h.state / 'host.json'
        h.man.write_bytes(b'{}')
        h.source = 'a'*40
        h.env = {}
        h.pg, h.node = h.kit / 'pg', h.kit / 'node'
        state = dict(version=1, source=h.source, manifest=native.sha(h.man), state=str(h.state),
                     kit=str(h.kit), node=str(h.node), pg=str(h.pg), install='isolated-sample',
                     control='ab'*32, system='synthetic-cluster', port=14112)
        native.atomic(h.meta, state)
        native.atomic(h.state / 'desired.json', {'enabled': False})
        self.lock = h.state / 'operator.lock'
        self.lock.touch(mode=0o600)
        # Only versions and kit executable checks are substituted; below we exercise the real
        # file witness, service socket, cold verification and shared lock against temporary data.
        h.verify = lambda: None

    def read(self):
        h = self.h
        def run(args, env, timeout):
            self.assertEqual(args[1:], ['--version'])
            self.assertEqual(timeout, 5)
            return 'v22.23.4' if args[0] == h.node else 'postgres (PostgreSQL) 15.20'
        return view.collect(h, native.private_dir, native.load, run, lambda: NOW)

    def tree(self):
        p = self.h.state
        return {str(f.relative_to(p)): (f.stat().st_mtime_ns, hashlib.sha256(f.read_bytes()).hexdigest()
                if f.is_file() else None) for f in p.rglob('*')}

    def test_real_identity_capacity_and_absent_lock_no_creation(self):
        before = self.tree()
        v = self.read()
        self.assertEqual(v['health'], 'STOPPED')
        self.assertEqual(v['node'], '22.23.4')
        self.assertEqual(v['postgres'], '15.20')
        self.assertIsInstance(v['dataFreeBytes'], int)
        self.assertIsInstance(v['backupFreeBytes'], int)
        self.assertIsNone(v['lastBackup'])
        self.assertEqual(self.tree(), before)
        self.lock.unlink()
        before = self.tree()
        v = self.h.process('dashboard')
        self.assertIn('OBSERVATION_MISSING', v['reasons'])
        self.assertEqual(self.tree(), before)
        self.assertFalse(self.lock.exists())

    def test_synthetic_supervisor_boundary_only_status(self):
        seen = []
        def call(m, command):
            seen.append(command)
            return {'status': 'READY', 'origin': 'http://private.test',
                    'install': m['install'], 'control': m['control']}
        self.h.call = call
        result = self.read()
        self.assertEqual(seen, ['status'])
        self.assertEqual(result['health'], 'READY_ONLY')
        self.assertFalse(result['localReady'] or result['ledgerComplete'] or result['entryActive'])
        for m in ('private.test', 'isolated-sample', 'ab'*32, str(self.h.state)):
            self.assertNotIn(m, json.dumps(result))

    def test_actual_cli_on_uninitialized_synthetic_lock(self):
        h = self.h
        h.node.touch()
        h.pg.mkdir()
        h.man.write_text(json.dumps(dict(sourceSha=h.source, format='native-pharmacy/v2')))
        native.atomic(h.meta, dict(native.load(h.meta), manifest=native.sha(h.man)))
        self.lock.unlink()
        before = self.tree()
        cmd = [sys.executable, '-B', here / 'native-host.py', 'dashboard', '--kit', h.kit,
               '--state', h.state, '--node', h.node, '--pg-bin', h.pg]
        check = subprocess.run(cmd, timeout=6, capture_output=True, check=True, text=True)
        self.assertEqual(check.stderr, '')
        self.assertIn('OBSERVATION_MISSING', json.loads(check.stdout)['reasons'])
        self.assertNotIn(str(h.state), check.stdout)
        self.assertEqual(self.tree(), before)

    def test_real_control_socket_receives_only_status(self):
        h = self.h
        path = h.sock / 'host.sock'
        seen = []
        try:
            server = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
        except PermissionError:
            self.skipTest('AF_UNIX denied by environment; native IPC NOT_RUN')
        with server:
            server.bind(str(path))
            path.chmod(0o600)
            server.listen(1)
            server.settimeout(3)
            def answer():
                with server.accept()[0] as c:
                    seen.append(json.loads(c.recv(1024))[1])
                    c.sendall(b'{"install":"isolated-sample","status":"READY","origin":"private.test"}\n')
            worker = threading.Thread(target=answer, daemon=True)
            worker.start()
            value = self.read()
            worker.join(timeout=4)
        self.assertEqual(seen, ['status'])
        self.assertEqual(value['health'], 'READY_ONLY')
        self.assertFalse(value['localReady'] or any(value['connected']))
        for marker in ('isolated-sample', 'private.test', 'ab'*32, str(h.state)):
            self.assertNotIn(marker, json.dumps(value))

    def test_real_cold_backup_then_tamper(self):
        h = self.h
        for name in ['originals', 'maintenance']:
            (h.state / name).mkdir(mode=0o700)
        native.atomic(h.state / 'originals' / 'sample', {'synthetic': True})
        # Synthetic-only setup, separate from every call to the read-only endpoint.
        h.backup(h.checked())
        before = self.tree()
        real = native.time.time()
        v = view.collect(h, native.private_dir, native.load,
                         lambda *a, **kw:'15.20', lambda:real)
        self.assertIsNotNone(v['lastBackup'])
        self.assertIsNone(v['lastReadback'])
        self.assertEqual(before, self.tree())
        copyfile = next((h.state / 'backups').glob('*/originals/sample'))
        copyfile.write_bytes(b'{}')
        v = view.collect(h, native.private_dir, native.load, lambda *a, **kw:'15.20', lambda:real)
        self.assertIn('BACKUP_UNVERIFIED', v['reasons'])
        self.assertIsNone(v['lastBackup'])

    def make_backup_on_other_version(self, source):
        h = self.h
        current = h.checked()
        try:
            h.source = source
            native.atomic(h.meta, dict(current, source=source))
            return h.backup(h.checked())
        finally:
            h.source = current['source']
            native.atomic(h.meta, current)

    def test_rollback_identifies_only_a_signed_same_install_backup_and_never_selects_it(self):
        h = self.h
        for name in ['originals', 'maintenance']:
            (h.state / name).mkdir(mode=0o700)
        m = h.checked()
        h.backup(m)  # Older matching backup must not be selected as a fallback.
        other = self.make_backup_on_other_version('b'*40)
        before = self.tree()
        report = h.health_report(m)
        self.assertEqual(report['backup'], 'BACKUP_WRONG_INSTALL')
        self.assertEqual(report.get('backupSource'), 'b'*10)
        self.assertNotIn('backupAt', report)
        v = self.read()
        self.assertEqual(v.get('backupSource'), 'b'*10)
        self.assertIn('BACKUP_WRONG_INSTALL', v['reasons'])
        self.assertIsNone(v['lastBackup'])
        self.assertIsNone(v['lastReadback'])
        for marker in [m['install'], m['system'], m['control'], other['id'], 'b'*40]:
            self.assertNotIn(marker, json.dumps(v))
        with self.assertRaisesRegex(ValueError, '^BACKUP_WRONG_INSTALL$'):
            h.restore(m)
        for field in ['install', 'system', 'control']:
            changed = h.health_report(dict(m, **{field:'12'*32}))
            self.assertNotIn('backupSource', changed)
        self.assertEqual(self.tree(), before)
        h.backup(m)
        self.assertEqual(h.health_report(m)['backup'], 'TREE_VERIFIED')
        self.assertNotIn('BACKUP_WRONG_INSTALL', self.read()['reasons'])
        self.assertIsNone(self.read().get('backupSource'))

    def test_malformed_or_ambiguous_version_is_not_displayed(self):
        h = self.h
        (h.state / 'originals').mkdir(mode=0o700)
        m = h.checked()
        for source in ['private/path', 'a'*10+'f'*30, 'b'*40+'\n', 'b'*10, '0'*40, None]:
            self.make_backup_on_other_version(source)
            report = h.health_report(m)
            self.assertEqual(report['backup'], 'BACKUP_WRONG_INSTALL')
            self.assertNotIn('backupSource', report)

    def test_refuse_busy_link_hold_and_wrong_kit(self):
        with self.lock.open('rb') as locked:
            fcntl.flock(locked, fcntl.LOCK_EX | fcntl.LOCK_NB)
            self.assertIn('OPERATOR_BUSY', self.read()['reasons'])
        self.lock.unlink()
        self.lock.symlink_to(self.h.meta)
        self.assertIn('OBSERVATION_MISSING', self.read()['reasons'])
        self.lock.unlink()
        self.lock.touch(mode=0o600)
        hold = self.h.state / 'RECOVERY-HOLD'
        hold.touch()
        self.assertEqual(self.read()['health'], 'HELD')
        hold.unlink()
        self.h.man.write_bytes(b'{"different":true}')
        self.assertIn('INSTALL_IDENTITY', self.read()['reasons'])



    def evidence(self, item):
        path = self.h.state / 'evidence' / 'd08-v1.json'
        path.parent.mkdir(mode=0o700, exist_ok=True)
        native.atomic(path, item)
        return path

    def test_d08_private_bridge_updates_only_hazards_and_age(self):
        p = self.evidence(dict(receipt(), scope='synthetic', state='blocked',
                          asOf=view.stamp(NOW - 29), lastRestorableAt=None, rpoSeconds=None,
                          rtoSeconds=None, retentionDays=None, independentDomain=False,
                          reasons=['WAL_GAP', 'NOT_INDEPENDENT']))
        before = self.tree()
        v = self.read()
        self.assertEqual(v['d08']['state'], 'blocked')
        self.assertEqual(v['d08']['asOf'], view.stamp(NOW-29))
        self.assertEqual(v['validUntil'], view.stamp(NOW+1))
        self.assertIn('WAL_GAP', v['reasons'])
        self.assertIn('NOT_INDEPENDENT', v['reasons'])
        self.assertIsNone(v['d08']['lastRestorableAt'])
        self.assertEqual(before, self.tree())
        for offset in (1, -30):
            native.atomic(p, dict(receipt(), scope='synthetic', state='blocked',
                          asOf=view.stamp(NOW+offset), reasons=['WAL_GAP']))
            v = self.read()
            self.assertNotIn('WAL_GAP', v['reasons'])
            self.assertEqual(v['d08']['state'], 'unknown')
            self.assertIn('D08_STALE' if offset == -30 else 'D08_UNKNOWN', v['reasons'])

    def test_distinct_positive_proof_not_asserted_by_file(self):
        # The v1 status contains no attested installation, writer epoch, escrow or domain ID.
        self.evidence(receipt())
        v = self.read()
        self.assertIn('SCOPE_MISMATCH', v['reasons'])
        self.assertIsNone(v['d08']['independentDomain'])
        for item in (dict(receipt(), scope='synthetic'),
                     dict(receipt(), scope='synthetic', reasons=['WAL_GAP'], state='blocked')):
            self.evidence(item)
            v = self.read()
            self.assertNotEqual(v['d08']['state'], 'verified')
            for key in ('lastRestorableAt','rpoSeconds','rtoSeconds','retentionDays','independentDomain'):
                self.assertIsNone(v['d08'][key], key)
            for key in view.DENY:
                self.assertIs(v[key], False)
            self.assertIsNone(v['lastReadback'])

    def test_d08_bridge_rejects_wrong_origin_and_non_private_input(self):
        record = dict(receipt(), scope='synthetic', state='blocked', reasons=['WAL_GAP'])
        path = self.evidence(record)
        self.assertIn('WAL_GAP', self.read()['reasons'])
        orig = path.parent.parent / 'alias'
        path.rename(orig)
        def rejected():
            v = self.read()
            self.assertEqual(v['d08']['state'], 'unknown')
            self.assertNotIn('WAL_GAP', v['reasons'])
            self.assertFalse(v['maintenanceAllowed'])
        path.symlink_to(orig)
        rejected()
        path.unlink()
        os.link(orig, path)
        rejected()
        path.unlink()
        os.mkfifo(path, mode=0o600)
        rejected()
        path.unlink()
        orig.rename(path)
        path.chmod(0o644)
        rejected()
        path.chmod(0o600)
        path.parent.chmod(0o755)
        rejected()
        path.parent.chmod(0o700)
        data = json.dumps(record).encode()
        for invalid in (b' ' * 4097 + data, b'{"scope":"operational",' + data[1:],
                        data.decode().encode('utf-16'), b'\xff', b'{}'):
            path.write_bytes(invalid)
            rejected()
        path.write_bytes(data)
        other = path.parent.parent / 'elsewhere'
        path.parent.rename(other)
        path.parent.symlink_to(other, target_is_directory=True)
        rejected()

    def test_no_stop_or_stale_success_from_unknown_or_changing_process(self):
        d = self.h.state / 'desired.json'
        native.atomic(d, {'enabled':0})
        self.assertNotEqual(self.read()['health'], 'STOPPED')
        native.atomic(d, {'enabled':False})
        ctrl = self.h.sock / 'host.sock'
        ctrl.symlink_to(self.h.sock / 'not-present')
        self.assertNotEqual(self.read()['health'], 'STOPPED')
        ctrl.unlink()
        actual = self.h.health_report
        def replaced(m):
            report = actual(m)
            native.atomic(d, {'enabled':False})  # same values, different observed generation
            return report
        self.h.health_report = replaced
        v = self.read()
        self.assertIn('OBSERVATION_CHANGED', v['reasons'])
        self.assertFalse(v['localReady'])

    def test_hold_supersedes_evidence_and_backup_readback(self):
        s = fixture('hold')
        v = view.evaluate(s, NOW, receipt())
        self.assertIsNone(v['lastReadback'])
        self.assertIsNone(v['lastBackup'])
        self.assertEqual(v['health'], 'HELD')
        self.evidence(dict(receipt(), scope='synthetic', reasons=['WAL_GAP']))
        hold = self.h.state / 'RECOVERY-HOLD'
        hold.symlink_to(self.h.state / 'absent')
        v = self.read()
        self.assertEqual(v['health'], 'HELD')
        self.assertNotIn('WAL_GAP', v['reasons'])
        self.assertTrue(hold.is_symlink())
        hold.unlink()
        original = self.h.health_report
        def changed(m):
            r = original(m)
            hold.touch(mode=0o600)
            return r
        self.h.health_report = changed
        v = self.read()
        self.assertEqual(v['health'], 'HELD')
        self.assertIsNone(v['d08']['asOf'])
        self.assertFalse(v['releaseAllowed'])

    def test_process_runs_sealed_synthetic_kit_and_denies_tamper(self):
        # Exercise Host.__init__, Host.process('dashboard'), verify(), health_report(),
        # and version subprocesses in an isolated kit. Tools are version-only stand-ins.
        h = self.h
        for name in native.native_seal.ROOTS:
            p = h.kit / name
            if p.suffix in ('.json', '.yaml'):
                p.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
                p.write_bytes(b'{}')
            else:
                p.mkdir(parents=True, mode=0o700, exist_ok=True)
        rec = h.kit / 'systems/enterprise-admin/scripts/recovery'
        for name in ('native-host.py', 'native_seal.py', 'native_dashboard.py'):
            (rec/name).write_bytes((here/name).read_bytes())
        node = h.kit / 'native-tools/node/bin/node'
        pg = h.kit / 'native-tools/postgres/bin'
        for path, line in ((node,'v22.23.4'), (pg/'postgres','postgres (PostgreSQL) 15.20')):
            path.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
            path.write_text('#!/bin/sh\n[ "$#" = 1 ] && [ "$1" = "--version" ] || exit 12\n'
                            + "echo '" + line + "'\n", encoding='utf-8')
            path.chmod(0o700)
        tree = native.native_seal.digest(h.kit)[0]
        native.atomic(h.man, dict(sourceSha=h.source, format='native-pharmacy/v2', portableTree=tree,
                                  entryHashes={str((rec/'native-host.py').relative_to(h.kit)):
                                               native.sha(rec/'native-host.py')}))
        native.atomic(h.meta, dict(native.load(h.meta), manifest=native.sha(h.man),
                                   pg=str(pg), node=str(node)))
        cmd = [sys.executable, '-B', rec/'native-host.py', 'dashboard', '--kit', h.kit,
               '--state', h.state, '--node', node, '--pg-bin', pg]
        def invoke():
            before = self.tree()
            out = subprocess.run(cmd, timeout=8, capture_output=True, check=True, text=True)
            self.assertEqual(out.stderr, '')
            self.assertNotIn(str(h.state), out.stdout)
            self.assertNotIn('ab'*32, out.stdout)
            self.assertNotIn('isolated-sample', out.stdout)
            self.assertEqual(before, self.tree())
            data = json.loads(out.stdout)
            for key in view.DENY:
                self.assertIs(data[key], False)
            return data
        observed = view.stamp(native.time.time())
        self.evidence(dict(receipt(), asOf=observed, scope='synthetic', state='blocked',
                           lastRestorableAt=None, independentDomain=False, rpoSeconds=None,
                           rtoSeconds=None, retentionDays=None, reasons=['IMAGE_GAP']))
        v = invoke()
        self.assertEqual(v['health'], 'STOPPED')
        self.assertEqual((v['node'], v['postgres']), ('22.23.4','15.20'))
        self.assertIn('IMAGE_GAP', v['reasons'])
        self.assertEqual(v['d08']['asOf'], observed)
        native.atomic(h.state/'desired.json', {'enabled':True})
        self.assertEqual(invoke()['health'], 'OFFLINE')
        native.atomic(h.state/'desired.json', {'enabled':False})
        (h.state/'RECOVERY-HOLD').touch(mode=0o600)
        self.assertEqual(invoke()['health'], 'HELD')
        (h.state/'RECOVERY-HOLD').unlink()
        node.write_bytes(b'fixture changed\n')
        self.assertIn('UNTRUSTED_RELEASE', invoke()['reasons'])


    def test_d08_rotation_during_read_never_joins_two_sources(self):
        from unittest.mock import patch
        p = self.evidence(dict(receipt(), scope='synthetic', state='blocked', reasons=['WAL_GAP']))
        real_read = os.read
        seen = []
        def rotate(fd, n):
            b = real_read(fd, n)
            if os.path.samestat(os.fstat(fd), p.stat()):
                seen.append(True)
                native.atomic(p, dict(receipt(), scope='synthetic', state='blocked', reasons=['IMAGE_GAP']))
            return b
        with patch.object(os, 'read', side_effect=rotate):
            v = self.read()
        self.assertTrue(seen)
        self.assertNotIn('WAL_GAP', v['reasons'])
        self.assertNotIn('IMAGE_GAP', v['reasons'])
        self.assertEqual(v['d08']['state'], 'unknown')
        self.assertIn('IMAGE_GAP', self.read()['reasons'])

class AppKitSourceChecks(unittest.TestCase):
    """Source boundaries only. The Mac build, rendering, focus, IPC and export still need native QA."""
    def test_only_read_command_no_autorun_or_legacy_action(self):
        swift = (here / 'TrialLauncher.swift').read_text(encoding='utf-8')
        added = swift.split('private final class HostOverview:', 1)[1].split('final class NativeController:', 1)[0]
        self.assertEqual(re.findall(r'\.operation\("([^"]+)"', added), ['dashboard'])
        for forbidden in ['NSWorkspace', 'NSPasteboard', 'launchctl', 'data.write(to:', 'repeats:true']:
            self.assertNotIn(forbidden, added)
        self.assertIn('owner.window.beginSheet', added)
        self.assertIn('guard !busy && !pollInFlight && overview == nil', swift)
        self.assertIn('value.checked(at:Date())', added)
        self.assertIn('O_EXCL | O_NOFOLLOW', added)
        self.assertIn('mode_t(0o600)', added)
        self.assertIn('value.sections().map', added)


if __name__ == '__main__':
    unittest.main()
