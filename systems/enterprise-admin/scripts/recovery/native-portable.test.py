"""Isolated format and admission tests. For the real PG and UI gates see NATIVE-HOST.md."""
import argparse,importlib.util,json,os,sys,tempfile,unittest
from pathlib import Path
from unittest.mock import patch
sys.dont_write_bytecode=True
import native_seal as seal
spec=importlib.util.spec_from_file_location('native_host',Path(__file__).with_name('native-host.py'))
host=importlib.util.module_from_spec(spec);spec.loader.exec_module(host)
class PortableTests(unittest.TestCase):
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
if __name__=='__main__':unittest.main()
