import hashlib
import importlib.util
import io
import json
import os
from pathlib import Path
import subprocess
import sys
import tarfile
from tempfile import TemporaryDirectory
import unittest
from unittest.mock import patch

path = Path(__file__).with_name("windows-wsl-trial.py")
spec = importlib.util.spec_from_file_location("windows_trial", path)
bridge = importlib.util.module_from_spec(spec)
spec.loader.exec_module(bridge)
PREFIX = "pharmacy-rc1-" + "a" * 40
WINDOWS_ARCHIVE = "C:\\RC releases\\本機試用\\" + PREFIX + "-v2.tar.gz"


def write_archive(target, entries):
    with tarfile.open(target, "w:gz") as archive:
        for name, kind, body in entries:
            member = tarfile.TarInfo(name)
            member.type = kind
            member.mode = 0o600
            if kind == tarfile.REGTYPE:
                member.size = len(body)
                archive.addfile(member, io.BytesIO(body))
            else:
                member.linkname = body
                archive.addfile(member)


class ArchiveTests(unittest.TestCase):
    def test_pins_copy_before_extracting_and_publishes_only_on_success(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary)
            path = root / "win source.tar.gz"
            write_archive(path, [(f"{PREFIX}/{bridge.RELEASE}", tarfile.REGTYPE, b"reviewed")])
            digest = hashlib.sha256(path.read_bytes()).hexdigest()
            with patch.object(bridge.subprocess, "check_output", return_value=os.fsencode(path) + b"\n") as wslpath:
                with self.assertRaisesRegex(bridge.Refused, "ARCHIVE_DIGEST"):
                    bridge.import_archive(WINDOWS_ARCHIVE, "f" * 64, root)
                self.assertFalse((root / "checkout").exists())
                bridge.import_archive(WINDOWS_ARCHIVE, digest, root)
                self.assertEqual(wslpath.call_args.args[0], ["/usr/bin/wslpath", "-a", "-u", WINDOWS_ARCHIVE])
                self.assertEqual((root / "checkout" / bridge.RELEASE).read_bytes(), b"reviewed")
                self.assertEqual((root / "checkout" / ".archive-sha256").read_text(), digest)
                self.assertEqual(sorted(x.name for x in root.iterdir()), ["checkout", path.name])

    def test_rejects_escape_links_devices_duplicates_and_wrong_root(self):
        controls = [
            [(f"{PREFIX}/../escape", tarfile.REGTYPE, b"unsafe")],
            [(f"/{PREFIX}/absolute", tarfile.REGTYPE, b"unsafe")],
            [(f"{PREFIX}/link", tarfile.SYMTYPE, "/etc")],
            [(f"{PREFIX}/link", tarfile.LNKTYPE, "/etc/passwd")],
            [(f"{PREFIX}/device", tarfile.CHRTYPE, "")],
            [(f"{PREFIX}/same", tarfile.REGTYPE, b"one"), (f"{PREFIX}/same", tarfile.REGTYPE, b"two")],
            [("other/payload", tarfile.REGTYPE, b"unsafe")],
        ]
        for entries in controls:
            with self.subTest(entries=entries), TemporaryDirectory() as temporary:
                root = Path(temporary)
                path = root / "archive.tar.gz"
                write_archive(path, entries)
                digest = hashlib.sha256(path.read_bytes()).hexdigest()
                with patch.object(bridge.subprocess, "check_output", return_value=os.fsencode(path)):
                    with self.assertRaisesRegex(bridge.Refused, "ARCHIVE_LAYOUT"):
                        bridge.import_archive(WINDOWS_ARCHIVE, digest, root)
                self.assertEqual(list(root.iterdir()), [path])

    def test_rejects_world_access_and_symlink_on_private_path(self):
        with TemporaryDirectory() as temporary:
            root = Path(temporary).resolve()
            unsafe = root / "unsafe"
            unsafe.mkdir(mode=0o755)
            with self.assertRaisesRegex(bridge.Refused, "PRIVATE_PATH"):
                bridge.private_directory(unsafe)
            safe = bridge.private_directory(root / "safe")
            alias = root / "alias"
            alias.symlink_to(safe)
            with self.assertRaisesRegex(bridge.Refused, "PRIVATE_PATH"):
                bridge.private_directory(alias)


class LifecycleTests(unittest.TestCase):
    def test_initial_install_then_resume_uses_same_release_keys_and_socket(self):
        with TemporaryDirectory() as temporary:
            home = Path(temporary).resolve()
            root = home / ".pharmacy-rc1"
            checkout = root / "checkout"
            key = root / "keys" / "keys.json"
            digest = "b" * 64

            def extract(_path, _digest, _root):
                release = checkout / bridge.RELEASE
                release.parent.mkdir(parents=True)
                release.touch()
                (checkout / ".archive-sha256").write_text(digest)

            def call(args, **kwargs):
                self.assertEqual(kwargs["stdout"], subprocess.DEVNULL)
                self.assertEqual(kwargs["stderr"], subprocess.DEVNULL)
                if args[2] == "init":
                    key.touch()
                if args[2] == "start":
                    key.with_suffix(".json.installation").touch()
                return subprocess.CompletedProcess(args, 0)

            env = {"HOME": str(home), "PATH": "/usr/bin"}
            socket = Path("/run/docker.sock")
            with (patch.object(bridge.Path, "home", return_value=home),
                  patch.object(bridge, "runtime", return_value=("/usr/bin/node", socket, env)),
                  patch.object(bridge, "import_archive", side_effect=extract) as imported,
                  patch.object(bridge, "page_hash", side_effect=lambda url: url),
                  patch.object(bridge, "open_setup") as setup,
                  patch.object(bridge.subprocess, "run", side_effect=call) as commands):
                request = {"action": "install", "archive": WINDOWS_ARCHIVE, "digest": digest}
                self.assertEqual(bridge.operate(request), ("/", "/pos/"))
                with self.assertRaisesRegex(bridge.Refused, "EXISTS"):
                    bridge.operate(request)
                self.assertEqual(bridge.operate({"action": "resume"}), ("/", "/pos/"))
                self.assertEqual(bridge.operate({"action": "setup"}), ("SETUP",))
                setup.assert_called_once_with(checkout, key, socket, env)
                imported.assert_called_once()
                invocations = [entry.args[0] for entry in commands.call_args_list]
                self.assertEqual([entry[2] for entry in invocations], ["init", "check", "start", "resume", "check"])
                self.assertTrue(all(entry[3] == str(key) for entry in invocations))
                self.assertTrue(all(entry[4] == str(socket) for entry in invocations[1:]))
                self.assertEqual(key.parent.stat().st_mode & 0o777, 0o700)

    def test_wslg_setup_targets_local_display_and_only_passes_paths(self):
        with TemporaryDirectory() as temporary:
            checkout = Path(temporary).resolve()
            app = checkout / bridge.RELEASE.with_name("trial-launcher.py")
            app.parent.mkdir(parents=True)
            app.touch()
            keys = checkout.parent / "private fixture" / "keys.json"
            socket = Path("/run/docker.sock")
            env = {"PATH": "/usr/bin", "HOME": str(checkout)}
            with (patch.object(bridge.Path, "is_socket", return_value=True),
                  patch.object(bridge.Path, "samefile", return_value=True),
                  patch.object(bridge.subprocess, "run", return_value=subprocess.CompletedProcess([], 0)) as launch):
                bridge.open_setup(checkout, keys, socket, env)
                args = launch.call_args.args[0]
                self.assertEqual(args[:3], ["/usr/bin/python3", "-I", "-c"])
                self.assertEqual(args[4:], [str(app), str(keys), str(socket)])
                self.assertEqual(launch.call_args.kwargs["env"], {**env, "DISPLAY": ":0"})
                self.assertEqual(launch.call_args.kwargs["stdin"], subprocess.DEVNULL)
            with (patch.object(bridge.Path, "is_socket", return_value=False),
                  patch.object(bridge.subprocess, "run") as launch):
                with self.assertRaisesRegex(bridge.Refused, "WSLG"):
                    bridge.open_setup(checkout, keys, socket, env)
                launch.assert_not_called()

    def test_stdin_rejects_unrecognized_fields_without_reflecting_data(self):
        for preamble in (b'', b'\xef\xbb\xbf'):
            with self.subTest(preamble=preamble):
                raw = preamble + json.dumps({"action": "resume", "password": "synthetic-marker"}).encode()
                result = subprocess.run([sys.executable, "-I", str(path)], input=raw, capture_output=True)
                self.assertEqual(result.returncode, 1)
                self.assertEqual(result.stdout, b"REFUSED REQUEST\n")
                self.assertEqual(result.stderr, b"")


if __name__ == "__main__":
    unittest.main()
