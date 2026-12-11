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
