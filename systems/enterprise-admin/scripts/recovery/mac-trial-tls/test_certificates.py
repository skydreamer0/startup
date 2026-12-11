import os
from pathlib import Path
import subprocess
import sys
import tempfile
import unittest

import certificates as cert


@unittest.skipUnless(sys.platform == "darwin", "uses the Apple TLS trust evaluator")
class LocalTrialCertificateTest(unittest.TestCase):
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
