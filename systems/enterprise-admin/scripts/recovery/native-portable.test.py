"""Isolated format and admission tests. For the real PG and UI gates see NATIVE-HOST.md."""
import argparse,importlib.util,json,os,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
sys.dont_write_bytecode=True
import native_seal as seal
spec=importlib.util.spec_from_file_location('native_host',Path(__file__).with_name('native-host.py'))
host=importlib.util.module_from_spec(spec);spec.loader.exec_module(host)
class PortableTests(unittest.TestCase):
    def test_renewal_requires_owner_confirmation_and_current_grant(self):
        with tempfile.TemporaryDirectory() as d:
            h=object.__new__(host.Host);h.state=Path(d).resolve()
            h.meta=h.state/'host.json';h.meta.touch(mode=0o600)
            h.a=argparse.Namespace(confirm=None,lan_revision='original',lan_until='2070-01-01T02:00:00Z')
            calls=[];h.checked=lambda:{'install':'synthetic'}
            h.call=lambda m,cmd:calls.append((m,cmd)) or {'status':'LAN_ON'}
            with self.assertRaisesRegex(ValueError,'CONFIRM_PRIVATE_LAN'):h.process('lan-renew')
            self.assertEqual(calls,[])
            h.a.confirm='RENEW_PRIVATE_TEST_LAN'
            self.assertEqual(h.process('lan-renew'),{'status':'LAN_ON'})
            self.assertEqual(calls,[({'install':'synthetic'},{'cmd':'lan-renew','profile':{'revision':'original','until':h.a.lan_until}})])
            h.checked=lambda:host.require(False,'INSTALL_IDENTITY')
            for action in ('check-install','lan-status','lan-renew'):
                with self.assertRaisesRegex(ValueError,'INSTALL_IDENTITY'):h.process(action)
            self.assertEqual(len(calls),1)
    def test_settlement_requires_online_owned_host_and_complete_counts(self):
        with tempfile.TemporaryDirectory() as d:
            h=object.__new__(host.Host);h.state=Path(d).resolve()
            h.meta=h.state/'host.json';h.meta.touch(mode=0o600)
            (h.state/'operator.lock').touch(mode=0o600)
            m={'runtime':'test-runtime','owner':'must-not-be-passed'}
            h.checked=lambda:m
            h.sock=h.state/'socket';h.sock.mkdir(0o700)
            h.pg=h.state/'bin';h.env={}
            calls=[]
            h.verify=lambda:calls.append('verify')
            h.pgowned=lambda x:calls.append('identity')
            h.service_status=lambda x:{'status':'STOPPED'}
            with patch.object(host,'run') as run:
                with self.assertRaisesRegex(ValueError,'CHECK_REQUIRES_READY'):h.process('settlement-check')
                self.assertEqual(calls,['verify'])
                run.assert_not_called()
                h.service_status=lambda x:{'status':'READY'}
                counts={'pending':0,'openShifts':1,'paymentWithoutOrder':1,'ledgerMismatch':0}
                run.return_value=json.dumps(counts)
                self.assertEqual(h.process('settlement-check'),{'status':'SETTLEMENT_SNAPSHOT','counts':counts})
                self.assertEqual(calls,['verify','verify','identity'])
                (argv,env),opts=run.call_args
                self.assertEqual(argv[argv.index('-h')+1],h.sock)
                self.assertEqual(argv[argv.index('-U')+1],'pharmacy_runtime')
                self.assertEqual(env['PGPASSWORD'],m['runtime'])
                self.assertNotIn(m['runtime'],argv)
                self.assertIn('default_transaction_read_only=on',env['PGOPTIONS'])
                self.assertIn('statement_timeout=3000',env['PGOPTIONS'])
                self.assertIn('lock_timeout=500',env['PGOPTIONS'])
                self.assertLessEqual(opts['timeout'],10)
                self.assertIn('REPEATABLE READ READ ONLY',opts['input'])
                self.assertIn('public.pharmacy_active_scope',opts['input'])
                self.assertNotIn(m['runtime'],opts['input'])
                self.assertNotIn(m['owner'],str(run.call_args))
                for invalid in (None,{},counts|{'private':'x'},counts|{'pending':-1},counts|{'pending':1.0},counts|{'openShifts':False},counts|{'pending':2**53}):
                    run.return_value=json.dumps(invalid)
                    with self.assertRaisesRegex(ValueError,'CHECK_UNAVAILABLE'):h.process('settlement-check')
                run.return_value='{"pending":1,'+json.dumps(counts)[1:]
                with self.assertRaisesRegex(ValueError,'CHECK_UNAVAILABLE'):h.process('settlement-check')
                run.return_value=json.dumps(counts)
                statuses=iter(['READY','DEGRADED'])
                h.service_status=lambda x:{'status':next(statuses)}
                with self.assertRaisesRegex(ValueError,'CHECK_REQUIRES_READY'):h.process('settlement-check')
                h.service_status=lambda x:{'status':'READY'}
                run.side_effect=host.sp.TimeoutExpired('psql',8)
                with self.assertRaisesRegex(ValueError,'CHECK_UNAVAILABLE'):h.process('settlement-check')
                run.reset_mock()
                h.pgowned=lambda x:host.require(False,'PG_IDENTITY')
                with self.assertRaisesRegex(ValueError,'PG_IDENTITY'):h.process('settlement-check')
                run.assert_not_called()
                h.checked=lambda:host.require(False,'RECOVERY_HOLD')
                with self.assertRaisesRegex(ValueError,'RECOVERY_HOLD'):h.process('settlement-check')
                run.assert_not_called()
    def test_settlement_does_not_create_or_follow_a_lock_or_join_replaced_generation(self):
        with tempfile.TemporaryDirectory() as d:
            h=object.__new__(host.Host);h.state=Path(d).resolve()
            h.meta=h.state/'host.json';h.meta.touch(mode=0o600)
            h.sock=h.state/'socket';h.sock.mkdir(0o700)
            h.checked=lambda:{'version':1}
            lock=h.state/'operator.lock'
            def denied():
                with self.assertRaisesRegex(ValueError,'CHECK_UNAVAILABLE'):h.process('settlement-check')
            def forbidden(_):self.fail('an invalid lock cannot reach the query')
            h.settlement_check=forbidden
            denied();self.assertFalse(lock.exists())
            lock.symlink_to(h.meta);denied();lock.unlink()
            lock.touch(mode=0o600)
            with lock.open('rb') as occupied:
                host.fcntl.flock(occupied, host.fcntl.LOCK_EX|host.fcntl.LOCK_NB)
                denied()
            host.atomic(h.state/'recovery.json',{'status':'CLEANUP_UNCONFIRMED'})
            denied();(h.state/'recovery.json').unlink()
            def replace(_):
                host.atomic(lock,{})
                return {'status':'SETTLEMENT_SNAPSHOT'}
            h.settlement_check=replace
            denied()
            def change(_):
                host.atomic(h.state/'desired.json',{'enabled':False})
                return {'status':'SETTLEMENT_SNAPSHOT'}
            h.settlement_check=change
            denied()
    def cold_fixture(self,root):
        h=object.__new__(host.Host);h.state=root;h.source='synthetic-sha';h.offline=lambda:None
        for name in ['backups','maintenance','postgres','originals','postgres/pg_notify']:
            (root/name).mkdir(mode=0o700)
        (root/'postgres/PG_VERSION').write_text('15')
        (root/'postgres/PG_VERSION').chmod(0o600)
        m={'install':'synthetic','system':'test-cluster','control':'12'*32}
        b=h.backup(m)
        return h,m,root/'backups'/b['id']
    def test_health_reports_do_not_restore_or_publish_credentials(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d).resolve()
            h,m,b=self.cold_fixture(root)
            h.verify=lambda:None
            h.service_status=lambda m:{'status':'DEGRADED','install':'private','origin':'private'}
            before={p.relative_to(root) for p in root.rglob('*')}
            r=h.health_report(m)
            self.assertEqual(r,dict(status='HEALTH_REPORT',source=h.source,backup='TREE_VERIFIED',
                                    service='DEGRADED',backupAt=host.load(b/'receipt.json')['seal']['createdAt']))
            self.assertEqual(before,{p.relative_to(root) for p in root.rglob('*')})
            self.assertEqual(h.health_report(m|{'control':'00'*32})['backup'],'BACKUP_HMAC')
            self.assertEqual(h.health_report(m|{'install':'other'})['backup'],'BACKUP_WRONG_INSTALL')
            (b/'postgres/pg_notify').rmdir()
            self.assertEqual(h.health_report(m)['backup'],'BACKUP_CHANGED')
            self.assertFalse(list((root/'maintenance').iterdir()))
            (root/'last-backup.json').write_text('invalid')
            self.assertEqual(h.health_report(m)['backup'],'VERIFY_FAILED')
            (root/'last-backup.json').unlink()
            self.assertEqual(h.health_report(m)['backup'],'NONE')
    def test_health_never_reports_ready_under_quarantine(self):
        with tempfile.TemporaryDirectory() as d:
            root=Path(d).resolve()
            h,m,b=self.cold_fixture(root)
            h.verify=lambda:None
            h.call=lambda *_:{'status':'READY','origin':'private'}
            host.atomic(root/'desired.json',{'enabled':True})
            host.atomic(root/'recovery.json',{'status':'CLEANUP_UNCONFIRMED'})
            r=h.health_report(m)
            self.assertEqual(r['service'],'OFFLINE_UNCONFIRMED')
            self.assertEqual(r['recovery'],'CLEANUP_UNCONFIRMED')
            self.assertNotIn('origin',r)
    def test_v2_restore_checks_empty_directories_and_file_permissions(self):
        for change,code in [('empty','BACKUP_CHANGED'),('unsafe','UNSAFE_BACKUP_ENTRY'),('owner','BACKUP_CHANGED')]:
            with self.subTest(change=change),tempfile.TemporaryDirectory() as d:
                h,m,b=self.cold_fixture(Path(d).resolve())
                self.assertEqual(host.load(b/'receipt.json')['seal']['format'],'native-cold/v2')
                if change=='empty':(b/'postgres/pg_notify').rmdir()
                else:(b/'postgres/PG_VERSION').chmod(0o644 if change=='unsafe' else 0o400)
                with self.assertRaisesRegex(ValueError,code):h.restore(m)
                self.assertFalse(list((h.state/'maintenance').iterdir()))
    def test_v2_restore_verifies_after_copy_and_keeps_failed_result_held(self):
        with tempfile.TemporaryDirectory() as d:
            h,m,b=self.cold_fixture(Path(d).resolve())
            self.assertEqual(h.restore(m)['status'],'VERIFIED_COPY_HELD')
            copy=host.shutil.copytree
            def changed(src,dest,*args,**kw):
                result=copy(src,dest,*args,**kw)
                if src==b/'postgres':(dest/'pg_notify').rmdir()
                return result
            with patch.object(host.shutil,'copytree',side_effect=changed),self.assertRaisesRegex(ValueError,'RESTORE_CHANGED'):
                h.restore(m)
            self.assertTrue(all((p/'RECOVERY-HOLD').is_file() for p in (h.state/'maintenance').iterdir()))
    def test_old_hash_only_receipt_reports_legacy_held_copy(self):
        import hmac
        with tempfile.TemporaryDirectory() as d:
            h,m,b=self.cold_fixture(Path(d).resolve())
            receipt=host.load(b/'receipt.json');seal=receipt['seal']
            del seal['format']
            seal['files']={key:entry[2] for key,entry in seal.pop('tree').items() if entry[0]=='file'}
            blob=json.dumps(seal,sort_keys=True,separators=(',',':')).encode()
            host.atomic(b/'receipt.json',{'seal':seal,'hmac':hmac.digest(bytes.fromhex(m['control']),blob,'sha256').hex()})
            self.assertEqual(h.restore(m)['status'],'LEGACY_HASH_COPY_HELD')
    def test_interrupted_first_install_preserves_state_and_refuses_control(self):
        with tempfile.TemporaryDirectory() as d:
            h=object.__new__(host.Host);h.state=Path(d).resolve()
            h.meta=h.state/'host.json';h.verify=lambda:None
            partial=h.state/'postgres';partial.mkdir();evidence=partial/'PG_VERSION';evidence.write_text('15')
            before={p.relative_to(h.state) for p in h.state.rglob('*')}
            for command in ('init','status','check-install','lan-status','stop','backup','rollback-source'):
                with self.assertRaisesRegex(ValueError,'INSTALL_INCOMPLETE_OR_UNKNOWN'):h.process(command)
            self.assertEqual(before,{p.relative_to(h.state) for p in h.state.rglob('*')})
            self.assertEqual(evidence.read_text(),'15')
    def test_identity_covers_content_execbit_extras_and_symlink(self):
        with tempfile.TemporaryDirectory() as d,patch.object(seal,'ROOTS',('a',)):
            p=Path(d).resolve();a=p/'a';a.mkdir();f=a/'bin';f.write_text('one');f.chmod(0o600)
            link=a/'current';link.symlink_to('bin')
            original=seal.digest(p)[0];f.write_text('two');self.assertNotEqual(original,seal.digest(p)[0]);f.write_text('one')
            f.chmod(0o700);self.assertNotEqual(original,seal.digest(p)[0]);f.chmod(0o600)
            (a/'extra').write_text('');self.assertNotEqual(original,seal.digest(p)[0]);(a/'extra').unlink()
            link.unlink();link.symlink_to('../outside');(p/'outside').write_text('');self.assertRaises(ValueError,seal.digest,p)
    def test_only_empty_owned_prisma_cache_directories_ignored(self):
        with tempfile.TemporaryDirectory() as d,patch.object(seal,'ROOTS',(seal.E+'backend/node_modules',)):
            p=Path(d).resolve();t=p/seal.ROOTS[0];t.mkdir(parents=True);before=seal.digest(p)
            j=t/'.cache/jiti';j.mkdir(parents=True);self.assertEqual(before,seal.digest(p))
            (j/'anything').write_text('reject');self.assertRaises(ValueError,seal.digest,p)
    def test_unpinned_legacy_refused(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d);(p/'native-kit.json').write_text('{}');self.assertRaises(ValueError,seal.verify,p,{'format':'native-pharmacy/v1','sourceSha':'0'*40})
    def test_bootstrap_cleanup_only_when_confirmed(self):
        for absent in (True,False):
            with self.subTest(absent=absent), tempfile.TemporaryDirectory() as d:
                p=Path(d).resolve();h=object.__new__(host.Host);h.state=p;h.env={};h.a=argparse.Namespace(confirm='PERSONAL_LOGIN_CHANGE');h.offline=lambda:None;h.login_path=lambda m:p/'owned.plist';h.check_login=lambda m:p/'owned.plist';h.login_absent=lambda m:absent
                (p/'maintenance').mkdir();(p/'maintenance/login-agent.plist').write_bytes(b'synthetic');h.launchplan=lambda m: None
                with patch.object(host,'run',side_effect=host.sp.CalledProcessError(5,'synthetic')):
                    with self.assertRaisesRegex(ValueError,'LOGIN_BOOTSTRAP_FAILED'):h.login({'install':'synthetic'},True)
                self.assertEqual((p/'owned.plist').exists(),not absent)
                self.assertEqual((p/'login.json').exists(),not absent)
    def test_user_confirmed_disable_recovers_only_witnessed_absent_registration(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d).resolve();h=object.__new__(host.Host);h.state=p;h.env={};h.a=argparse.Namespace(confirm='PERSONAL_LOGIN_CHANGE')
            h.offline=lambda:None;h.login_path=lambda m:p/'owned.plist'
            path=p/'owned.plist';path.write_bytes(b'synthetic');path.chmod(0o600);m={'install':'synthetic'}
            host.atomic(p/'login.json',{'digest':host.sha(path),'install':'synthetic','phase':'pending'})
            h.login_absent=lambda m:False;h.login_loaded_from=lambda m,path:False
            with patch.object(host,'run',side_effect=AssertionError('must never bootout a foreign job')):
                with self.assertRaisesRegex(ValueError,'LOGIN_OWNERSHIP_UNKNOWN'):h.login(m,False)
                self.assertTrue(path.exists());self.assertTrue((p/'login.json').exists())
                h.login_absent=lambda m:True;path.write_bytes(b'changed')
                with self.assertRaisesRegex(ValueError,'LOGIN_PLAN_CHANGED'):h.login(m,False)
                self.assertTrue(path.exists());path.write_bytes(b'synthetic')
                self.assertEqual(h.login(m,False)['status'],'LOGIN_DISABLED')
                self.assertFalse(path.exists());self.assertFalse((p/'login.json').exists())
    def test_owner_killed_during_guard_owned_pg_start_cannot_release_a_late_pg(self):
        import threading,socket,fcntl
        with tempfile.TemporaryDirectory() as d:
            p=Path(d).resolve();h=object.__new__(host.Host);h.state=p;h.sock=p
            host.atomic(p/'desired.json',{'enabled':True,'intent':'fixture-owner','remaining':1})
            lock=(p/'supervisor.lock').open('a');fcntl.flock(lock,fcntl.LOCK_EX)
            parent,child=socket.socketpair();alive,writer=os.pipe()
            args=','.join(map(str,(lock.fileno(),child.detach(),alive)))
            began=threading.Event();finish=threading.Event();trace=[];results=[]
            def held_start(_):
                began.set()
                if not finish.wait(4):raise RuntimeError('fixture failed')
                trace.append('pg-start-complete')
            h.pgstart=held_start;h.pgstop=lambda _:trace.append('owned-pg-stop')
            with patch.dict(os.environ,{'PH_GUARD_FDS':args}):
                g=threading.Thread(target=lambda:results.append(h.guard({})));g.start()
                try:
                    self.assertTrue(began.wait(4));parent.close();os.close(writer)
                    self.assertEqual(trace,[]);finish.set();g.join(6)
                    self.assertEqual(results,[{'status':'OWNED_STOPPED'}]);self.assertEqual(trace,['pg-start-complete','owned-pg-stop'])
                finally:
                    finish.set();g.join(2);os.close(alive);lock.close()
    def test_unknown_old_generation_blocks_offline_maintenance(self):
        with tempfile.TemporaryDirectory() as d:
            h=object.__new__(host.Host);h.state=Path(d).resolve()
            host.atomic(h.state/'recovery.json',{'status':'CLEANUP_UNCONFIRMED','intent':'old-grant'})
            host.atomic(h.state/'desired.json',{'enabled':False})
            with self.assertRaisesRegex(ValueError,'CLEANUP_UNCONFIRMED'):h.offline()
            h.call=lambda *_:self.fail('must not consult incumbent before persistent fence')
            with self.assertRaisesRegex(ValueError,'CLEANUP_UNCONFIRMED'):h.start({})
            for old in ['STOPPED','READY']:
                self.assertEqual(h.add_diagnostic({'status':old,'origin':'http://127.0.0.1'}),{'status':'OFFLINE_UNCONFIRMED','recovery':'CLEANUP_UNCONFIRMED'})
    def start_fixture(self,state,registered,ready_after):
        h=object.__new__(host.Host);h.state=state;h.env={}
        events=[];clock=[0];m={'install':'fixture'}
        if registered:host.atomic(state/'login.json',{'phase':'registered'})
        h.verify=lambda:events.append('verified');h.socketdir=lambda:None
        h.check_login=lambda _:events.append('owned-login')
        h.spawn_service=lambda:events.append('local-spawn')
        endpoint={'status':'READY','origin':'http://127.0.0.1:19771'}
        h.call=lambda *_:endpoint if 'kickstart' in events and ready_after is not None and clock[0]>=ready_after else None
        def launch(args,*_):
            self.assertEqual(args[1:],['kickstart','gui/'+str(os.getuid())+'/local.pharmacy.trial.fixture'])
            events.append('kickstart')
        def sleep(seconds):clock[0]+=seconds
        return h,m,events,clock,launch,sleep,endpoint
    def test_registered_start_waits_for_owned_service_beyond_old_window(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d).resolve()
            h,m,events,clock,launch,sleep,endpoint=self.start_fixture(p,True,16)
            with patch.object(host,'run',side_effect=launch),patch.object(host.time,'monotonic',side_effect=lambda:clock[0]),patch.object(host.time,'sleep',side_effect=sleep):
                self.assertEqual(h.start(m),endpoint)
            self.assertGreaterEqual(clock[0],16)
            self.assertEqual(events,['verified','owned-login','kickstart'])
            self.assertEqual(host.load(p/'desired.json')['remaining'],1)
    def test_unready_registered_start_still_expires_and_clears_intent(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d).resolve()
            h,m,events,clock,launch,sleep,_=self.start_fixture(p,True,None)
            with patch.object(host,'run',side_effect=launch),patch.object(host.time,'monotonic',side_effect=lambda:clock[0]),patch.object(host.time,'sleep',side_effect=sleep):
                with self.assertRaisesRegex(ValueError,'START_UNCONFIRMED'):h.start(m)
            self.assertGreaterEqual(clock[0],16)
            self.assertLessEqual(clock[0],60.01)
            self.assertEqual(events,['verified','owned-login','kickstart'])
            self.assertEqual(host.load(p/'desired.json'),{'enabled':False})
    def test_unregistered_start_keeps_its_existing_confirmation_limit(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d).resolve()
            h,m,events,clock,_,sleep,_=self.start_fixture(p,False,None)
            with patch.object(host,'run',side_effect=AssertionError('must not kickstart without registration')),patch.object(host.time,'monotonic',side_effect=lambda:clock[0]),patch.object(host.time,'sleep',side_effect=sleep):
                with self.assertRaisesRegex(ValueError,'START_UNCONFIRMED'):h.start(m)
            self.assertAlmostEqual(clock[0],12)
            self.assertEqual(events,['verified','local-spawn'])
            self.assertEqual(host.load(p/'desired.json'),{'enabled':False})
    def test_unverified_registration_never_kickstarts_or_leaves_an_intent(self):
        with tempfile.TemporaryDirectory() as d:
            p=Path(d).resolve()
            h,m,events,clock,_,sleep,_=self.start_fixture(p,True,None)
            host.atomic(p/'login.json',{'phase':'pending'})
            with patch.object(host,'run',side_effect=AssertionError('must not kickstart a pending login marker')),patch.object(host.time,'monotonic',side_effect=lambda:clock[0]),patch.object(host.time,'sleep',side_effect=sleep):
                with self.assertRaisesRegex(ValueError,'LOGIN_STATE_UNKNOWN'):h.start(m)
            self.assertEqual(events,['verified','owned-login'])
            self.assertEqual(host.load(p/'desired.json'),{'enabled':False})
if __name__=='__main__':unittest.main()
