"""Exercise the real blue/green cutover with a stub HAProxy socket."""

import os
from pathlib import Path
import subprocess
import tempfile
import unittest


SCRIPT = Path(__file__).resolve().parents[2] / "deploy/bluegreen/bg-deploy.sh"
DEFS, MARKER, BODY = SCRIPT.read_text(encoding='utf-8').partition('\nactive=$(cat ')
if not MARKER:
    raise RuntimeError("blue/green dispatch marker not found")


class SignalTests(unittest.TestCase):
    def handover(self, mode='', fail_activation=False):
        steps = BODY[BODY.index('# 2 旧实例让出领导权'):BODY.index('# 4 切流量')]
        script = DEFS + r'''
old=green new=blue
mkdir -p data/run
touch data/run/bg-active-green
date() { echo 2026-12-20T12:00:00; }
docker() {
  echo "docker $*" >> calls
  case "$1" in
    inspect)
      case "$4" in
        vm2api-green) printf '%064d:\n' 1 ;;
        vm2api-blue) printf '%064d:%s\n' 2 "$MODE" ;;
        *) return 1 ;;
      esac ;;
    restart) [[ -f data/run/bg-active-green && ! -e data/run/bg-active-blue ]] || exit 8 ;;
  esac
}
abort() { exit 7; }
dc() { :; }
wait_log() { [[ $1 == vm2api-green || $FAIL == no ]]; }
hap_set() { :; }
hap_save() { :; }
''' + steps + '\nfinish green blue\n'
        with tempfile.TemporaryDirectory() as root:
            result = subprocess.run(
                ['bash', '-s'], input=script, cwd=root, capture_output=True,
                text=True, encoding='utf-8', timeout=15, env={
                    'PATH': os.environ['PATH'], 'BG_PROJECT_DIR': '.', 'BG_STATE_DIR': '.',
                    'MODE': mode, 'FAIL': 'yes' if fail_activation else 'no',
                },
            )
            calls = (Path(root) / 'calls').read_text().splitlines()
            markers = [p.name for p in (Path(root) / 'data/run').glob('bg-active-*')]
            return result, calls, markers

    def test_control_signals_preserve_restart_policy(self):
        for mode in ('', 'private'):
            with self.subTest(mode=mode):
                result, calls, markers = self.handover(mode)
                self.assertEqual(result.returncode, 0, result.stderr)
                self.assertEqual(markers, ['bg-active-blue'])
                self.assertFalse(any(c.startswith('docker kill') for c in calls))
                self.assertEqual([c for c in calls if c.startswith('docker exec')], [
                    f'docker exec {cid:064d} /bin/sh -c kill "-$1" 1 sh {sig}'
                    for cid, sig in [(1, '0'), (2, '0'), (1, 'USR1'), (2, 'USR2'), (2, 'HUP')]])

    def test_shared_pid_namespace_aborts_before_handover(self):
        for mode in ('host', 'container:other'):
            result, calls, markers = self.handover(mode)
            self.assertEqual(result.returncode, 7, result.stderr)
            self.assertEqual([c for c in calls if c.startswith('docker exec')],
                             [f'docker exec {1:064d} /bin/sh -c kill "-$1" 1 sh 0'])
            self.assertEqual(markers, ['bg-active-green'])

    def test_failed_activation_restores_old_leader_marker(self):
        result, calls, markers = self.handover(fail_activation=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        self.assertEqual(markers, ['bg-active-green'])
        self.assertEqual(calls[-1], 'docker restart -t 100 vm2api-green')


class CutoverTests(unittest.TestCase):
    def cutover(self, reject):
        with tempfile.TemporaryDirectory() as root:
            state = Path(root)
            (state / "active").write_text("green\n")
            (state / "container").write_text("vm2api-green\n")
            script = DEFS + r'''
socat() {
  local cmd
  read -r cmd
  echo "$cmd" >> calls
  if [[ $cmd == "set server app/$REJECT state "* ]]; then
    printf 'No such server.\n\n'
  else
    printf '\n'
  fi
}
sleep() { :; }
docker() { echo "docker $*" >> calls; }
cutover green blue
'''
            result = subprocess.run(
                ["bash", "-s"], input=script, cwd=root, capture_output=True,
                text=True, timeout=10, env={
                    "PATH": os.environ["PATH"], "BG_PROJECT_DIR": ".",
                    "BG_STATE_DIR": ".", "BG_HAPROXY_STATE": "saved", "REJECT": reject,
                },
            )
            return (result, (state / "calls").read_text(),
                    (state / "active").read_text().strip(),
                    (state / "container").read_text().strip())

    def test_rejected_command_preserves_old_instance(self):
        for color in ("blue", "green"):
            with self.subTest(color=color):
                result, calls, active, container = self.cutover(color)
                self.assertEqual(result.returncode, 3, result.stderr)
                self.assertIn("No such server", result.stderr)
                self.assertEqual(calls.count(f"set server app/{color} "), 5)
                self.assertNotIn("docker ", calls)
                self.assertEqual((active, container), ("green", "vm2api-green"))

    def test_empty_reply_allows_cutover(self):
        result, calls, active, container = self.cutover("none")
        self.assertEqual(result.returncode, 0, result.stderr)
        self.assertIn("docker kill --signal=TERM vm2api-green", calls)
        self.assertEqual((active, container), ("blue", "vm2api-blue"))
