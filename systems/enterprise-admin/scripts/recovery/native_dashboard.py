"""Narrow, read-only projection for the native RC.2 dashboard. No write or release API."""
import datetime as dt
import math
import re

TTL = 30
FIELDS = ('unconfirmedOrder', 'paymentWithoutOrder', 'paymentUnknown', 'refundUnknown',
          'stockHeld', 'printUnknown', 'messageUnknown', 'jobsPending', 'supervisorQueue')
AXES = ('health', 'terminals', 'versions', 'ledger', 'resources', 'candidate', 'backup', 'diagnostics')
DENY = dict(operationAllowed=False, maintenanceAllowed=False, releaseAllowed=False, policyApplied=False)
D08_KEYS = {'schema', 'asOf', 'scope', 'state', 'lastRestorableAt', 'rpoSeconds', 'rtoSeconds',
            'retentionDays', 'independentDomain', 'checks', 'reasons', 'operationAllowed'}
D08_CONDITIONS = ('WAL_GAP', 'WAL_CORRUPT', 'IMAGE_GAP', 'RECON_MISMATCH', 'KEY_UNAVAILABLE',
                  'KEY_INVALID', 'REPO_UNAVAILABLE', 'RETENTION_GAP', 'CAPACITY_LIMIT',
                  'DESTINATION_ABSENT', 'CHECKPOINT_INVALID', 'SOURCE_UNAVAILABLE', 'NOT_INDEPENDENT',
                  'OPERATIONAL_NOT_RUN', 'REVIEW_PENDING', 'OBSERVATION_MISSING')
D08_CHECKS = ('wal', 'images', 'ledger', 'encryption')


def utc(value):
    """No locale inference, local timestamps, unbounded strings, bool-as-number or invalid dates."""
    if type(value) is not str or not re.fullmatch(
            r'\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}(?:\.\d{1,6})?(?:Z|\+00:00)', value, re.ASCII):
        return None
    try:
        # Python 3.9 accepts exactly 3 or 6 digits; normalize RFC3339 fractions before parsing.
        value = re.sub(r'\.([0-9]{1,6})', lambda m: '.' + m[1].ljust(6, '0'), value)
        return dt.datetime.fromisoformat(value.replace('Z', '+00:00')).timestamp()
    except (ValueError, OverflowError):
        return None


def stamp(seconds):
    return dt.datetime.fromtimestamp(seconds, dt.timezone.utc).isoformat(
        timespec='milliseconds').replace('+00:00', 'Z')


def _obj(value):
    return value if type(value) is dict else {}


def _uint(value):
    return type(value) is int and 0 <= value <= 2**53 - 1


def _seconds(value):
    return type(value) in (float, int) and 0 < value < 253402300799 and math.isfinite(value)


def _recent(t, now):
    return _seconds(now) and t is not None and 0 <= now - t < TTL


def _version(value):
    if type(value) is str and re.fullmatch(r'[0-9]{1,3}(?:\.[0-9]{1,3}){1,2}', value):
        return value
    return None


def d08_status(receipt, now):
    """Interpret only the frozen D08 v1 contract; never copy data or grant maintenance authority."""
    r = _obj(receipt)
    result = dict(scope='unknown', state='unknown', reason='D08_UNKNOWN',
                  conditions=[], asOf=None, lastRestorableAt=None, rpoSeconds=None, rtoSeconds=None,
                  retentionDays=None, independentDomain=None, operationAllowed=False)
    if (set(r) != D08_KEYS or r.get('schema') != 'pharmacy.d08.status.v1'
            or r.get('scope') not in ('synthetic', 'operational')
            or r.get('state') not in ('verified', 'blocked', 'unknown')
            or r.get('operationAllowed') is not False):
        return result
    result['scope'] = r['scope']
    if any(type(v) is not str or not v.endswith('Z')
           for v in (r['asOf'], r['lastRestorableAt']) if v is not None):
        return result
    at = utc(r['asOf'])
    if not _recent(at, now):
        result['reason'] = 'D08_STALE' if at is not None and _seconds(now) and at <= now else 'D08_UNKNOWN'
        return result
    checks, reasons = _obj(r['checks']), r['reasons']
    metrics = ('rpoSeconds', 'rtoSeconds', 'retentionDays')
    if (set(checks) != set(D08_CHECKS) or not all(v in ('pass', 'fail', 'unknown') for v in checks.values())
            or type(reasons) is not list or not all(type(v) is str and v in D08_CONDITIONS for v in reasons)
            or len(reasons) != len(set(reasons))
            or any(r[k] is not None and not _uint(r[k]) for k in metrics)
            or (r['independentDomain'] is not None and type(r['independentDomain']) is not bool)):
        return result
    point = utc(r['lastRestorableAt'])
    if r['lastRestorableAt'] is not None and not (point is not None and 0 < point <= at):
        return result
    result['conditions'] = [code for code in D08_CONDITIONS if code in reasons]
    result.update(asOf=stamp(at), independentDomain=r['independentDomain'], **{k: r[k] for k in metrics})
    if r['state'] == 'blocked' or reasons or 'fail' in checks.values() or r['independentDomain'] is False:
        return dict(result, state='blocked', reason='D08_BLOCKED')
    if (r['state'] != 'verified' or any(v != 'pass' for v in checks.values())
            or point is None or any(r[k] is None for k in metrics) or r['independentDomain'] is None):
        return result
    # Disallow optimistic declared ages, future points and endpoints inferred from separate snapshots.
    # Retain the original V2 critical threshold at 300 seconds, pending a signed operating policy.
    if (r['independentDomain'] is not True or r['rpoSeconds'] >= 300 or now - point >= 300
            or abs(at - point - r['rpoSeconds']) >= 1 or r['rtoSeconds'] > 3600 or r['retentionDays'] < 30):
        return dict(result, state='blocked', reason='D08_TARGET')
    if r['scope'] == 'synthetic':
        return dict(result, state='blocked', reason='D08_SYNTHETIC')
    return dict(result, state='verified', reason=None, lastRestorableAt=stamp(point))


def decode_d08(payload, now):
    """Deserialize only a bounded, unique-key standalone C record. Never seek files or URLs."""
    import json

    def unique(pairs):
        record = {}
        for key, value in pairs:
            if key in record:
                raise ValueError('duplicate key')
            record[key] = value
        return record

    try:
        if type(payload) in (str, bytes) and len(payload) <= 4096:
            return d08_status(json.loads(payload, object_pairs_hook=unique), now)
    except (ValueError, RecursionError, OverflowError, TypeError):
        pass
    return d08_status(None, now)


def _capacity(value):
    if type(value) is str and re.fullmatch(r'0|[1-9][0-9]{0,15}', value):
        value = int(value)
    return value if _uint(value) else None


def evaluate(snapshot, now, d08=None):
    """Project the previous V2 eight axes; a displayed snapshot is never a write permit."""
    raw = _obj(snapshot)
    reasons = []

    def flag(code):
        if code not in reasons:
            reasons.append(code)

    at, end = utc(raw.get('observedAt')), utc(raw.get('validUntil'))
    generation = raw.get('generation')
    valid = (raw.get('schema') == 'pharmacy.host.snapshot/v2'
             and raw.get('mode') in ('SYNTHETIC', 'LOCAL_TRIAL')
             and raw.get('releaseAllowed') is False and raw.get('maintenanceAllowed', False) is False
             and raw.get('operationAllowed', False) is False and raw.get('policyApplied', False) is False
             and type(raw.get('source')) is str and re.fullmatch('[0-9a-f]{40}', raw['source'])
             and all(type(raw.get(k)) is str and 0 < len(raw[k]) <= 128 for k in
                     ('revision', 'generation', 'writerEpoch', 'scopeRef', 'installRef'))
             and _seconds(now) and at is not None and end is not None and at < end <= at + TTL)

    def current(m, key):
        m = _obj(m)
        obs, exp = utc(m.get('observedAt')), utc(m.get('validUntil'))
        return bool(valid and at <= now < end and _recent(obs, now) and exp is not None and now < exp <= obs + TTL
                    and m.get('sourceId') == key and m.get('generation') == generation
                    and m.get('freshness') == 'fresh' and m.get('confidence') in ('verified', 'degraded'))

    if not valid or now < at:
        flag('INVALID_SNAPSHOT')
    elif now >= end:
        flag('SNAPSHOT_EXPIRED')
    elif not current(raw.get('report'), 'REPORT'):
        flag('INVALID_SNAPSHOT')
    fresh = not reasons
    s = raw if fresh else {}

    def item(key, source):
        value = _obj(s.get(key))
        return value if current(value.get('meta'), source) else {}

    service = item('service', 'LOCAL')
    held = service.get('hold') is True or service.get('state') == 'RECOVERY_HOLD'
    if held:
        flag('RECOVERY_HOLD')
    ready = (service.get('state') == 'READY' and service.get('hold') is False
             and service['meta']['confidence'] == 'verified'
             and all(service.get(k) == 'PASS' for k in ('kit', 'bind', 'pgIdentity', 'role', 'ready')))
    if not ready:
        flag('LOCAL_UNCONFIRMED')
    health = ('READY' if ready else 'HELD' if held else 'STALE' if 'SNAPSHOT_EXPIRED' in reasons
              else 'OFFLINE' if _obj(_obj(s.get('service')).get('meta')).get('freshness') == 'disconnected'
              else 'STOPPED' if service.get('state') == 'STOPPED'
              else 'READY_ONLY' if service.get('state') == 'READY' else 'UNKNOWN')
    lan = item('lan', 'ENTRY')
    cert, until, port = utc(lan.get('certificateUntil')), utc(lan.get('until')), lan.get('port')
    if cert is not None and cert <= now:
        flag('CERT_EXPIRED')
    active = (not held and lan.get('state') == 'LAN_ON' and lan['meta']['confidence'] == 'verified'
              and _uint(port) and 1024 <= port <= 65535 and cert is not None
              and until is not None and now < until <= cert)
    if not active:
        flag('ENTRY_UNCONFIRMED')
    elif until - now <= 900:
        flag('ENTRY_DUE')
    if cert is not None and 0 < cert - now <= 14 * 86400:
        flag('CERT_DUE')

    terminals = s.get('terminals')
    terminals = terminals if type(terminals) is list else []
    known_ids = [x.get('id') for x in terminals if type(x) is dict]
    if len(known_ids) != len(terminals) or any(x not in ('A', 'B', 'C') for x in known_ids):
        flag('INVALID_TERMINAL')
    connected = []
    reconciled = []
    for key in 'ABC':
        reports = [x for x in terminals if _obj(x).get('id') == key]
        t = reports[0] if len(reports) == 1 else {}
        if len(reports) > 1:
            flag('DUPLICATE_REPORT')
        elif not reports or t.get('state') == 'MISSING':
            flag('MISSING_TERMINAL')
        local = key == 'A'
        route = (t.get('mode') == 'LOCAL' if local else
                 active and (t.get('mode'), t.get('dns')) in (('DNS', 'PASS'), ('IP', 'NA'))
                 and t.get('portCheck') == 'PASS' and t.get('tls') == 'PASS')
        ok = (ready and route and current(t.get('meta'), 'TILL_' + key) and t.get('state') == 'REPORTED'
              and _recent(utc(t.get('lastHeartbeat')), now) and t.get('login') == 'PASS')
        connected.append(ok)
        reconciled.append(ok and t.get('reconciliation') == 'PASS'
                          and t['meta']['confidence'] == 'verified')
    if not all(connected):
        flag('TERMINAL_UNCONFIRMED')
    if not all(reconciled):
        flag('RECONCILE_TILL')
    ledger = item('ledger', 'LEDGER')
    counts = {k: ledger[k] if _uint(ledger.get(k)) else None for k in FIELDS}
    for key, code in zip(FIELDS, ('ORIGINAL_UNCONFIRMED', 'PAYMENT_WITHOUT_ORDER', 'FUNDS_UNCONFIRMED',
                                 'FUNDS_UNCONFIRMED', 'STOCK_HELD', 'OUTCOME_UNKNOWN', 'OUTCOME_UNKNOWN',
                                 'OUTCOME_UNKNOWN', 'SUPERVISOR_REVIEW')):
        if counts[key]:
            flag(code)
    complete = (all(reconciled) and len(terminals) == 3 and ledger.get('allWritersCovered') is True
                and ledger['meta']['confidence'] == 'verified' and all(n == 0 for n in counts.values()))
    if not complete:
        flag('LEDGER_INCOMPLETE')
        counts = {k: n or None for k, n in counts.items()}  # don't imply a system-wide zero

    runtime, candidate = item('runtime', 'RUNTIME'), item('candidate', 'PACKAGE')
    node, postgres = _version(runtime.get('node')), _version(runtime.get('postgres'))
    if not node or not postgres or runtime['meta']['confidence'] != 'verified':
        flag('RUNTIME_UNKNOWN')
    if ('RUNTIME_UNKNOWN' in reasons or candidate.get('protocol') != 'PASS' or candidate.get('seal') != 'PASS'
            or candidate['meta']['confidence'] != 'verified' or candidate.get('node') != node
            or candidate.get('postgres') != postgres):
        flag('VERSION_REVIEW')
    resource = item('resource', 'RESOURCE')
    total, free, data = [_capacity(resource.get(k)) for k in ('backupTotalBytes', 'backupFreeBytes', 'dataFreeBytes')]
    if total is None or total == 0 or free is None or free > total or data is None:
        flag('RESOURCE_UNKNOWN')
        if total is None or not total or (free is not None and free > total):
            free = None
    if free == 0:
        flag('BACKUP_SPACE')
    if data == 0:
        flag('DATA_FULL')
    protect = item('protection', 'BACKUP') if not held else {}
    backup_source = None
    if protect.get('integrity') == 'BACKUP_WRONG_INSTALL':
        flag('BACKUP_WRONG_INSTALL')
        other_source = protect.get('backupSource')
        if (s.get('mode') == 'LOCAL_TRIAL' and type(other_source) is str
                and re.fullmatch('[0-9a-f]{10}', other_source) and other_source != s['source'][:10]):
            backup_source = other_source
    last, read = utc(protect.get('lastSuccessAt')), utc(protect.get('readbackAt'))
    point = utc(protect.get('readbackPoint'))
    if protect.get('integrity') != 'TREE_VERIFIED' or last is None or not 0 < last <= now:
        flag('BACKUP_UNVERIFIED')
        last = None
    if (last is None or protect.get('isolatedRead') != 'PASS' or read is None or point is None
            or not last <= point <= read <= now):
        flag('READBACK_UNVERIFIED')
        read = None
    # Preserve hazard codes from the prior synthetic V2 fixture, not its stale "verified" claims.
    if s.get('mode') == 'SYNTHETIC':
        prior = _obj(_obj(protect.get('d08')).get('data')).get('reasonCodes')
        for code in prior if type(prior) is list else []:
            if code in ('WAL_GAP', 'IMAGE_GAP', 'CAPACITY_LIMIT', 'STALE_CRITICAL'):
                flag(code)
    evidence = d08 if protect else None
    d = (decode_d08(evidence, now) if type(evidence) in (bytes, str) else d08_status(evidence, now))
    if d['state'] == 'verified' or (s.get('mode') == 'LOCAL_TRIAL' and d['scope'] == 'operational'):
        # v1 has no authenticated install/epoch or independent writer proof. A local file cannot
        # establish production coverage (including when every supplied flag looks good).
        d = d08_status(None, now)
        flag('SCOPE_MISMATCH')
    if d['asOf'] is not None:
        # Do not reset the receipt clock when opening the sheet. The earliest deadline wins.
        end = min(end, utc(d['asOf']) + TTL)
    elif d['scope'] == 'synthetic':
        d['scope'] = 'unknown'
    # A private synthetic status can only supply warnings. Never carry claimed positive metrics.
    d.update(lastRestorableAt=None, rpoSeconds=None, rtoSeconds=None, retentionDays=None,
             independentDomain=False if d['independentDomain'] is False else None)
    for code in d['conditions']:
        flag(code)
    if d['reason']:
        flag(d['reason'])
    flag('NO_JOINT_EVIDENCE')
    flag('WRITE_FREEZE_UNPROVEN')
    if 'PAYMENT_WITHOUT_ORDER' in reasons:
        reasons.remove('PAYMENT_WITHOUT_ORDER')
        reasons.insert(0, 'PAYMENT_WITHOUT_ORDER')
    # Only fixed categories, validated numbers, booleans, source SHAs and UTC timestamps leave this module.
    return dict(schema='pharmacy.host.summary/v2', mode=s.get('mode', 'UNKNOWN'),
                source=s.get('source', '')[:10], observedAt=stamp(at) if fresh else None,
                validUntil=stamp(end) if fresh else None, axes=list(AXES), health=health,
                localReady=ready, entryActive=active, entryOff=lan.get('state') == 'LAN_OFF',
                entryUntil=stamp(until) if active else None,
                connected=connected, reconciled=reconciled, ledgerComplete=complete, counts=counts,
                node=node, postgres=postgres, dataFreeBytes=data, backupFreeBytes=free,
                backupSource=backup_source, lastBackup=stamp(last) if last else None,
                lastReadback=stamp(read) if read else None,
                d08=d, reasons=reasons, **DENY)

# This adapter deliberately does NOT read PII, query PostgreSQL as owner, interpret raw
# backups as a recovery point, or consume files chosen by the operator as attestations.

def _identity(st):
    # Include generation even on an equal-byte atomic replacement.
    return (st.st_dev, st.st_ino, st.st_ctime_ns, st.st_mtime_ns, st.st_size)


def _read_d08(state):
    """Only the fixed, private C receipt. No path argument from the GUI, no creation or fallback."""
    import os
    import stat

    def private(st, is_dir=False):
        kind = stat.S_ISDIR(st.st_mode) if is_dir else stat.S_ISREG(st.st_mode) and st.st_nlink == 1
        return kind and st.st_uid == os.getuid() and not st.st_mode & 0o077

    folder = state / 'evidence'
    name = 'd08-v1.json'
    flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    try:
        parent = os.open(folder, flags | os.O_DIRECTORY)
        try:
            directory = os.fstat(parent)
            if not private(directory, is_dir=True):
                return None
            info = os.stat(name, dir_fd=parent, follow_symlinks=False)
            if not private(info) or not 0 < info.st_size <= 4096:
                return None
            fd = os.open(name, flags, dir_fd=parent)
            try:
                if _identity(os.fstat(fd)) != _identity(info):
                    return None
                data = os.read(fd, 4097)
                if (len(data) != info.st_size or _identity(os.fstat(fd)) != _identity(info)
                        or _identity(os.stat(name, dir_fd=parent, follow_symlinks=False)) != _identity(info)
                        or _identity(folder.lstat()) != _identity(directory)):
                    return None
                return data.decode('utf-8')
            finally:
                os.close(fd)
        finally:
            os.close(parent)
    except (OSError, UnicodeError):
        return None

# No enrollment for this trial. A future reviewed kit may pin (scope, Ed25519 SPKI hex)
# pairs in its sealed release. Never accept trust material from a receipt, CLI or state.
_D08_PINS = ()
_D08_VERIFY = """
const crypto = require('node:crypto');
const [key, payload, sig] = JSON.parse(require('node:fs').readFileSync(0, 'utf8'));
const publicKey = crypto.createPublicKey({key:Buffer.from(key,'hex'),type:'spki',format:'der'});
if (publicKey.asymmetricKeyType === 'ed25519' &&
    crypto.verify(null, Buffer.from(payload, 'ascii'), publicKey, Buffer.from(sig, 'hex'))) {
    process.stdout.write('MATCH');
}
"""


def _attested_d08(raw, host, witness, intent, owners, pg, report, clock, run):
    """Authenticate a bounded diagnostic observation, not a recovery point or an operating grant.

    The issuer binds the existing host witness plus start intent, postmaster and control
    file identities. These are runtime incarnations, not proof of a ledger cutoff or of
    all terminals having stopped. No query, new command, sign operation or trust file.
    """
    import hashlib
    import json
    import subprocess

    def canonical(value):
        return json.dumps(value, sort_keys=True, ensure_ascii=True, separators=(',', ':'), allow_nan=False)

    def unique(pairs):
        obj = dict(pairs)
        if len(obj) != len(pairs):
            raise ValueError('duplicate key')
        return obj

    def hex_value(value, size):
        return type(value) is str and re.fullmatch('[a-f0-9]{%d}' % size, value) and int(value, 16) != 0

    try:
        if type(raw) is not str or not 0 < len(raw.encode('utf-8')) <= 4096:
            return None
        item = json.loads(raw, object_pairs_hook=unique)
        if type(item) is not dict:
            return None
        # Existing unsigned records remain subject to all warnings-only v1 checks.
        if item.get('schema') == 'pharmacy.d08.status.v1':
            return raw
        if (set(item) != {'schema', 'provider', 'binding', 'checkpoint', 'status', 'signature'}
                or item['schema'] != 'pharmacy.d08.attested.v1' or item['provider'] != 'pgBackRest/2.60.1'
                or not hex_value(item['checkpoint'], 64) or not hex_value(item['signature'], 128)
                or pg != '15.20' or report.get('service') != 'READY'
                or report.get('recovery') == 'CLEANUP_UNCONFIRMED' or intent.get('enabled') is not True
                or len(owners) != 2 or not all(owners)):
            return None
        record = item['status']
        # LOCAL_TRIAL never consumes operational receipts, not even a correctly signed one.
        if (type(record) is not dict or record.get('scope') != 'synthetic'
                or d08_status(record, clock())['asOf'] is None):
            return None
        ids = [witness[k] for k in ('install', 'system', 'source', 'manifest')] + [intent['intent']]
        if (not all(type(x) is str and x for x in ids)
                or not re.fullmatch('[1-9][0-9]{0,19}', ids[1])
                or not hex_value(ids[2], 40) or not hex_value(ids[3], 64)
                or item['binding'] != hashlib.sha256(canonical(ids + list(owners)).encode('ascii')).hexdigest()):
            return None
        signature = item.pop('signature')
        message = canonical(item)
        for scope, key in _D08_PINS:
            if scope != record['scope'] or not hex_value(key, 88) or not key.startswith('302a300506032b6570032100'):
                continue
            if run([host.node, '-e', _D08_VERIFY], host.env, timeout=2,
                   input=canonical([key, message, signature])) == 'MATCH':
                return record if _recent(utc(record['asOf']), clock()) else None
    except (OSError, ValueError, KeyError, TypeError, RecursionError, OverflowError, subprocess.SubprocessError):
        pass
    return None


def collect(host, check_directory, read_state, run, clock):
    import fcntl
    import os
    import stat
    import subprocess

    def unavailable(code):
        result = evaluate({}, clock())
        if code == 'RECOVERY_HOLD':
            result['health'] = 'HELD'
        result['reasons'].insert(0, code)
        return result

    def resource(path):
        try:
            check_directory(path)
            v = os.statvfs(path)
            return v.f_blocks * v.f_frsize, v.f_bavail * v.f_frsize
        except (ValueError, OSError):
            return None, None

    def generation():
        # Private status only; never read a PID or issue a process-control or LAN command.
        fields = []
        ctrl = host.sock / 'host.sock'
        for p in (host.state, host.meta, host.state / 'desired.json', host.state / 'recovery.json',
                  host.dat / 'postmaster.pid', ctrl):
            try:
                st = p.lstat()
            except FileNotFoundError:
                fields.append(None)
                continue
            if p == ctrl:
                check_directory(host.sock)
                if (not stat.S_ISSOCK(st.st_mode) or st.st_uid != os.getuid()
                        or st.st_nlink != 1 or st.st_mode & 0o077):
                    raise ValueError('UNSAFE_CONTROL')
            elif stat.S_ISLNK(st.st_mode):
                raise ValueError('UNSAFE_FILE')
            fields.append(_identity(st))
        return fields

    def read():
        check_directory(host.state)
        if os.path.lexists(host.state / 'RECOVERY-HOLD'):
            return unavailable('RECOVERY_HOLD')
        witness = host.checked()
        path = host.state / 'operator.lock'
        # Never create a lock, credential, marker, scratch file, backup or install on observation.
        if not os.path.lexists(path):
            return unavailable('OBSERVATION_MISSING')
        fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        with os.fdopen(fd, 'rb') as lock:
            f = os.fstat(lock.fileno())
            if (not stat.S_ISREG(f.st_mode) or f.st_uid != os.getuid()
                    or f.st_nlink != 1 or f.st_mode & 0o077):
                return unavailable('INVALID_SNAPSHOT')
            fcntl.flock(lock, fcntl.LOCK_SH | fcntl.LOCK_NB)
            m = host.checked()
            if m != witness:
                return unavailable('INSTALL_IDENTITY')
            start = clock()
            before = generation()
            intent = read_state(host.state / 'desired.json')
            if type(intent) is not dict or type(intent.get('enabled')) is not bool:
                return unavailable('INVALID_SNAPSHOT')
            report = host.health_report(m)  # verifies current kit, backup tree and owned supervisor
            if report.get('status') != 'HEALTH_REPORT' or report.get('source') != host.source:
                return unavailable('INSTALL_IDENTITY')
            node = run([host.node, '--version'], host.env, timeout=5).removeprefix('v')
            pg = run([host.pg / 'postgres', '--version'], host.env, timeout=5).split()[-1]
            total, free = resource(host.state / 'backups')
            _, data = resource(host.dat)
            if os.path.lexists(host.state / 'RECOVERY-HOLD'):
                return unavailable('RECOVERY_HOLD')
            receipt = _read_d08(host.state)
            evidence = _attested_d08(receipt, host, m, intent, before[-2:], pg, report, clock, run)
            if isinstance(evidence, dict) and _read_d08(host.state) != receipt:
                return unavailable('OBSERVATION_CHANGED')
            if (not os.path.samestat(path.lstat(), f) or host.checked() != m
                    or read_state(host.state / 'desired.json') != intent or generation() != before):
                return unavailable('OBSERVATION_CHANGED')
            if os.path.lexists(host.state / 'RECOVERY-HOLD'):
                return unavailable('RECOVERY_HOLD')

        observed, expires = stamp(start), stamp(start + TTL)
        def meta(key, confidence='verified'):
            return dict(sourceId=key, generation='single-read', observedAt=observed,
                        validUntil=expires, freshness='fresh', confidence=confidence)
        actual = report.get('service')
        state = actual if actual in ('READY', 'STOPPED', 'OFFLINE_UNCONFIRMED') else 'UNKNOWN'
        # A leftover control socket without a reply is not evidence that the service stopped.
        if report.get('recovery') == 'CLEANUP_UNCONFIRMED' or (state == 'STOPPED' and before[-1] is not None):
            state = 'OFFLINE_UNCONFIRMED'
        service = dict(meta=meta('LOCAL', 'degraded'), state=state, hold=False, kit='PASS',
                       ready='PASS' if state == 'READY' else 'UNKNOWN')
        if state == 'OFFLINE_UNCONFIRMED':
            service['meta'].update(freshness='disconnected', confidence='unknown')
        created = report.get('backupAt')
        backup = dict(meta=meta('BACKUP', 'degraded'), integrity=report.get('backup'),
                      backupSource=report.get('backupSource'),
                      lastSuccessAt=stamp(created) if _uint(created) and 0 < created <= start else None)
        # No identity values leave this adapter. These aliases are local to this single observation;
        # they cannot join other snapshots. An old READY has no separate role/PG/bind proof.
        # lan-status may close an expired entry. Never issue it, even as a fallback.
        snapshot = dict(schema='pharmacy.host.snapshot/v2', mode='LOCAL_TRIAL', releaseAllowed=False,
                        source=host.source, revision='single-read', generation='single-read',
                        writerEpoch='unproven', installRef='local', scopeRef='trial',
                        observedAt=observed, validUntil=expires, report=meta('REPORT', 'degraded'),
                        service=service, runtime=dict(meta=meta('RUNTIME'), node=node, postgres=pg),
                        protection=backup, resource=dict(meta=meta('RESOURCE'), dataFreeBytes=data,
                        backupTotalBytes=total, backupFreeBytes=free))
        return evaluate(snapshot, clock(), evidence)

    try:
        return read()
    except BlockingIOError:
        return unavailable('OPERATOR_BUSY')
    except (OSError, ValueError, IndexError, KeyError, TypeError, AttributeError,
            RecursionError, OverflowError, subprocess.SubprocessError) as exc:
        code = str(exc) if isinstance(exc, ValueError) else ''
        return unavailable(code if code in ('RECOVERY_HOLD', 'INSTALL_IDENTITY', 'INSTALL_INCOMPLETE_OR_UNKNOWN',
                                             'KIT_MISMATCH', 'RUNTIME_VERSION', 'UNTRUSTED_RELEASE')
                           else 'OBSERVATION_MISSING')
