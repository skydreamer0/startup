import importlib.util
from pathlib import Path
import unittest
from unittest.mock import Mock, patch

spec = importlib.util.spec_from_file_location('launcher', Path(__file__).with_name('trial-launcher.py'))
launcher = importlib.util.module_from_spec(spec)
spec.loader.exec_module(launcher)

class ImmediateThread:
    def __init__(self, target, daemon): self.target = target
    def start(self): self.target()

class LifecycleTest(unittest.TestCase):
    def setUp(self):
        self.ui = launcher.Launcher.__new__(launcher.Launcher)
        self.ui.buttons = [Mock()]
        self.ui.status = Mock()
        self.ui.window = Mock()
        self.ui.window.after.side_effect = lambda delay, fn: fn()

    def test_setup_password_only_on_stdin_and_output_suppressed(self):
        payload = b'{"password":"synthetic-password"}'
        with patch.object(launcher.threading, 'Thread', ImmediateThread), patch.object(launcher.subprocess, 'run') as run:
            run.return_value.returncode = 0
            run.return_value.stdout = payload
            self.ui.run('first-store', '/private/keys.json', '/private/docker.sock', payload)
        args, kwargs = run.call_args
        self.assertNotIn('synthetic-password', str(args))
        self.assertEqual(kwargs['input'], payload)
        self.assertEqual(kwargs['stdout'], launcher.subprocess.PIPE)
        self.assertNotIn('synthetic-password', str(self.ui.status.set.call_args_list))
        self.assertFalse(self.ui.busy)

    def test_failure_does_not_display_subprocess_output(self):
        with patch.object(launcher.threading, 'Thread', ImmediateThread), patch.object(launcher.subprocess, 'run') as run:
            run.return_value.returncode = 1
            run.return_value.stderr = b'synthetic-secret'
            self.ui.run('resume', '/private/keys.json', '/private/docker.sock', None)
        self.assertEqual(run.call_args.args[0][-3:], ['resume', '/private/keys.json', '/private/docker.sock'])
        self.assertNotIn('synthetic-secret', str(self.ui.status.set.call_args_list))
        self.assertFalse(self.ui.busy)

if __name__ == '__main__': unittest.main()
