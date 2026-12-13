"""Receipt verification only. All keys are one-shot in-memory test keys; none are enrolled."""
import hashlib
import json
import shutil
import subprocess
import unittest
from types import SimpleNamespace
from unittest.mock import patch

import native_dashboard as view

NODE = shutil.which('node')
NOW = 1797148800.25
META = dict(source='a'*40, manifest='b'*64, install='abcb2bb0-4e38-44ce-a880-ffa1e76f64fe',
            system='7642928712300001111')
INTENT = dict(enabled=True, intent='864c6a1a-f5fe-4e3a-91f3-f670c11a1225')
OWNER = [(16777220, 10, 12345, 67890, 5), (16777220, 20, 12346, 67891, 0)]
REPORT = dict(service='READY')
HOST = SimpleNamespace(node=NODE, env={'PATH': '/usr/bin:/bin'})
# Test fixture only. No files, shell, socket, database, operator keys or external service.
TEST_SIG = """
const c = require('node:crypto'), {privateKey, publicKey} = c.generateKeyPairSync('ed25519');
const message = require('node:fs').readFileSync(0);
const sig = c.sign(null, message, privateKey).toString('hex');
console.log(JSON.stringify([publicKey.export({type:'spki',format:'der'}).toString('hex'),sig]));
"""


def canonical(obj):
    return json.dumps(obj, sort_keys=True, separators=(',', ':'), allow_nan=False).encode('ascii')


def run(args, env, **kw):
    return subprocess.run(args, env=env, text=True, check=True, capture_output=True, **kw).stdout.strip()


def signed(scope='synthetic', meta=META, owner=OWNER, **changes):
    status = dict(schema='pharmacy.d08.status.v1', scope=scope, asOf=view.stamp(NOW),
                  state='blocked', checks=dict(wal='fail', ledger='unknown', encryption='pass', images='pass'),
                  reasons=['WAL_GAP'], lastRestorableAt=None, rpoSeconds=None, rtoSeconds=None,
                  retentionDays=None, independentDomain=False, operationAllowed=False)
    witness = [meta['install'], meta['system'], meta['source'], meta['manifest'], INTENT['intent'], *owner]
    packet = dict(schema='pharmacy.d08.attested.v1', provider='pgBackRest/2.60.1',
                  binding=hashlib.sha256(canonical(witness)).hexdigest(),
                  checkpoint=hashlib.sha256(b'synthetic-archive').hexdigest(), status=status)
    packet.update(changes)
    key, signature = json.loads(subprocess.check_output([NODE, '-e', TEST_SIG],
                               input=canonical(packet), env=HOST.env))
    return dict(packet, signature=signature), ((scope, key),)


class D08(unittest.TestCase):
    @classmethod
    def setUpClass(cls):
        if not NODE:
            raise RuntimeError('Node required, not a skip')
        cls.packet, cls.pins = signed()

    def read(self, item=None, *, pins=None, at=NOW, witness=META, intent=INTENT, owner=OWNER,
             pg='15.20', report=REPORT, runner=run, raw=None):
        raw = raw if raw is not None else canonical(self.packet if item is None else item).decode()
        with patch.object(view, '_D08_PINS', self.pins if pins is None else pins):
            return view._attested_d08(raw, HOST, witness, intent, owner, pg, report, lambda: at, runner)

    def test_valid_ephemeral_signature_only_delivers_hazards(self):
        self.assertEqual(self.read(), self.packet['status'])
        self.assertEqual(view.d08_status(self.read(), NOW)['state'], 'blocked')

    def test_no_enrollment_and_no_payload_key(self):
        self.assertEqual(view._D08_PINS, ())
        self.assertIsNone(self.read(pins=()))
        self.assertIsNone(self.read(dict(self.packet, publicKey=self.pins[0][1])))

    def test_wrong_independent_key_and_scope(self):
        _, other = signed()
        self.assertIsNone(self.read(pins=other))
        self.assertIsNone(self.read(pins=(('operational', self.pins[0][1]),)))

    def test_tampered_signature_and_status(self):
        for field, value in [('signature', 'f'*128), ('signature', '1'), ('checkpoint','c'*64),
                             ('status', dict(self.packet['status'], reasons=['IMAGE_GAP']))]:
            self.assertIsNone(self.read(dict(self.packet, **{field:value})))

    def test_install_db_and_kit_bindings(self):
        for k, v in [('install', '7acb2bb0-4e38-44ce-a880-ffa1e76f64fe'),
                     ('system','7642928712300001112'), ('manifest','f'*64), ('source','c'*40)]:
            self.assertIsNone(self.read(witness=dict(META, **{k:v})))

    def test_wrong_start_and_restarted_owners(self):
        self.assertIsNone(self.read(intent=dict(INTENT, intent='5e0eaaee-e466-451b-bf10-e6da522ea873')))
        self.assertIsNone(self.read(intent=dict(INTENT, enabled=False)))
        for i in [0, 1]:
            for value in [None, (16777220, 55, 13247, 67991, 0)]:
                changed = OWNER.copy()
                changed[i] = value
                self.assertIsNone(self.read(owner=changed))

    def test_age_never_refreshed_by_opening(self):
        self.assertIsNone(self.read(at=NOW-.001))
        self.assertEqual(self.read(at=NOW+29.999), self.packet['status'])
        self.assertIsNone(self.read(at=NOW+30))

    def test_offline_and_hold_are_not_serving(self):
        for mode in ['OFFLINE_UNCONFIRMED','STOPPED','DEGRADED','UNKNOWN','HELD']:
            self.assertIsNone(self.read(report=dict(service=mode)))
        self.assertIsNone(self.read(report=dict(REPORT, recovery='CLEANUP_UNCONFIRMED')))

    def test_wrong_provider_version_and_unbound_receipt(self):
        self.assertIsNone(self.read(pg='15.19'))
        for fields in [dict(provider='pgBackRest/2.60.0'),dict(checkpoint=''),dict(binding='x')]:
            packet, keys = signed(**fields)
            self.assertIsNone(self.read(packet,pins=keys))

    def test_even_signed_contract_cannot_grant_authority(self):
        for update in [dict(operationAllowed=True),dict(checks={}),dict(asOf='bad'),dict(retentionDays=True)]:
            item,pins = signed(status=dict(self.packet['status'],**update))
            self.assertIsNone(self.read(item,pins=pins))

    def test_ambiguous_and_unavailable_are_never_positive(self):
        raw=canonical(self.packet).decode()
        for bad in ('{"schema":"pharmacy.d08.attested.v1",'+raw[1:], raw+' '*4097, raw[:-1]):
            self.assertIsNone(self.read(raw=bad))
        def down(*a, **kw):
            raise subprocess.TimeoutExpired('node', 2)
        self.assertIsNone(self.read(runner=down))

    def test_operational_evidence_never_joins_trial(self):
        item,pins = signed('operational')
        self.assertIsNone(self.read(item,pins=pins))

    def test_legacy_unsigned_warning_is_not_upgraded(self):
        legacy=canonical(self.packet['status']).decode()
        self.assertEqual(self.read(raw=legacy,pins=()),legacy)

    def test_collector_signed_warning_real_status_socket_and_hold(self):
        # Reuse the original isolated native adapter fixture. The socket, signature check and
        # disk reader are real. The postmaster marker is a fixture, not a PostgreSQL claim.
        import importlib.util
        import socket
        import threading
        from pathlib import Path

        spec = importlib.util.spec_from_file_location('adapter_fixtures',
                                                      Path(__file__).with_name('native-dashboard.test.py'))
        mod = importlib.util.module_from_spec(spec)
        spec.loader.exec_module(mod)
        fixture = mod.LocalAdapter()
        self.addCleanup(fixture.doCleanups)
        fixture.setUp()
        h, native = fixture.h, mod.native
        h.node = Path(NODE)
        meta = dict(native.load(h.meta), node=NODE, install=META['install'], system=META['system'])
        native.atomic(h.meta, meta)
        native.atomic(h.state/'desired.json', INTENT)
        pid = h.dat/'postmaster.pid'
        pid.touch(mode=0o600)
        path = h.sock/'host.sock'
        def reads(args, env, **kw):
            if args[0] == h.pg/'postgres' and args[1:] == ['--version']:
                return 'postgres (PostgreSQL) 15.20'
            return run(args, env, **kw)
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as server:
            server.bind(str(path))
            path.chmod(0o600)
            server.settimeout(4)
            server.listen(1)
            seen = []
            def answer():
                with server.accept()[0] as c:
                    seen.append(json.loads(c.recv(1024))[1])
                    c.sendall(canonical(dict(install=META['install'],status='READY')) + b'\n')
            owner = [view._identity(f.lstat()) for f in (pid, path)]
            packet, keys = signed(meta=meta, owner=owner)
            fixture.evidence(packet)
            before = fixture.tree()
            worker = threading.Thread(target=answer, daemon=True)
            worker.start()
            with patch.object(view, '_D08_PINS', keys):
                result = view.collect(h, native.private_dir, native.load, reads, lambda:NOW)
                worker.join(timeout=5)
                self.assertEqual(seen, ['status'])
                self.assertEqual(before, fixture.tree())
                self.assertEqual(result['health'], 'READY_ONLY')
                self.assertIn('WAL_GAP', result['reasons'])
                self.assertFalse(any(result[k] for k in view.DENY))
                for key in (META['install'], META['system'], INTENT['intent'], keys[0][1], packet['signature']):
                    self.assertNotIn(key, json.dumps(result))
                (h.state/'RECOVERY-HOLD').touch(mode=0o600)
                held = view.collect(h, native.private_dir, native.load, reads, lambda:NOW)
                self.assertEqual(held['health'], 'HELD')
                self.assertNotIn('WAL_GAP', held['reasons'])
                self.assertFalse(any(held[k] for k in view.DENY))


if __name__ == '__main__':
    unittest.main()
