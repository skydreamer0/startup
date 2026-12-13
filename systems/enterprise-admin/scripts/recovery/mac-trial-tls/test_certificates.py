import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest
from unittest.mock import patch

import certificates as cert


@unittest.skipUnless(sys.platform == "darwin", "uses the Apple TLS trust evaluator")
class LocalTrialCertificateTest(unittest.TestCase):
    def test_diagnose_chain_key_modes_and_renewal_warning(self):
        self.addCleanup(os.umask, os.umask(0o077))
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp).resolve() / "tls"
            name = "sample-pharmacy.local"
            cert.manage("issue", state, name)
            self.assertIn("私鑰已核對", cert.manage("status", state, name))
            current = cert.current_dir(state)
            chain, key = current / "host-chain.pem", current / "host-key.pem"
            original = chain.read_bytes()
            chain.write_bytes((current / "host.pem").read_bytes())
            for action in ("status", "host"):
                with self.assertRaisesRegex(ValueError, "憑證鏈不完整"):
                    cert.manage(action, state, name)
            chain.write_bytes(original)
            key.chmod(0o640)
            with self.assertRaisesRegex(ValueError, "權限"):
                cert.manage("status", state, name)
            key.chmod(0o600)
            real_ssl = cert.ssl
            def nearly_expired(*args, **kwargs):
                if "-checkend" in args:
                    raise subprocess.CalledProcessError(1, "checkend")
                return real_ssl(*args, **kwargs)
            with patch.object(cert, "ssl", nearly_expired):
                self.assertIn("14 天", cert.manage("status", state, name))
            key.write_bytes(cert.private_key())
            with self.assertRaisesRegex(ValueError, "不配對"):
                cert.manage("host", state, name)
            self.assertEqual(current, cert.current_dir(state))
            cert.manage("issue", state, name)
            self.assertNotEqual(current, cert.current_dir(state))

    def test_renewal_retains_root_and_old_leaf_and_refuses_changed_identity(self):
        mask = os.umask(0o077)
        self.addCleanup(os.umask, mask)
        with tempfile.TemporaryDirectory() as tmp:
            state = Path(tmp).resolve() / "tls"
            name = "sample-pharmacy.local"
            cert.manage("issue", state, name)
            old = cert.current_dir(state)
            root = state / "authority/public/Pharmacy-Trial-Root.cer"
            exported = root.read_bytes()
            cert.manage("issue", state, name)
            current = cert.current_dir(state)
            self.assertNotEqual(old, current)
            self.assertNotEqual((old / "host-key.pem").read_bytes(), (current / "host-key.pem").read_bytes())
            self.assertEqual(exported, root.read_bytes())
            self.assertEqual(list(root.parent.iterdir()), [root])
            for path in state.rglob("*"):
                self.assertEqual(path.stat().st_mode & 0o077, 0)
            with self.assertRaises(ValueError):
                cert.manage("issue", state, "changed.local")
            with self.assertRaises(subprocess.CalledProcessError):
                cert.run(("/usr/bin/security", "verify-cert", "-L", "-N", "-p", "ssl", "-n", "wrong.local",
                          "-c", current / "host.pem", "-c", state / "authority/signer/issuer.pem",
                          "-r", state / "authority/signer/root.pem"))
            self.assertEqual(cert.current_dir(state), current)
            root.write_bytes(exported + b"unplanned")
            with self.assertRaises(ValueError):
                cert.manage("public", state, name)


if __name__ == "__main__":
    unittest.main()
