#!/usr/bin/env python3
"""Exercise the POSIX installer without root, a system manager, or a network.

The fixture copies the script and substitutes its fixed system paths and search
path. No test-mode environment variables are accepted by the shipped installer.
"""

import json
import os
from pathlib import Path
import pty
import select
import shlex
import shutil
import stat
import subprocess
import sys
import tempfile
import termios
import unittest

SOURCES = Path(__file__).resolve().parent
STUB = r'''
import json, os, signal, stat, sys
from pathlib import Path
root = Path(__file__).absolute().parent.parent
op = Path(sys.argv[0]).name
args = sys.argv[1:]
db = root / 'mock.json'
d = json.loads(db.read_text())
link = 'pi-hydra.service'
sock = 'pi-hydra-env.socket'
units = root / 'systemd'
home = root / 'var' / 'pi-hydra-link'
work = root / 'var' / 'pi-hydra'
bin = root / 'usr/local/lib/pi-hydra'

def save(event):
    d['events'].append(event)
    db.write_text(json.dumps(d))

def entry(kind, name, info):
    if kind == 'group' and not info.get('no_group'):
        return f'{name}:x:{info["gid"]}:'
    if kind == 'passwd' and 'uid' in info:
        return f'{name}:x:{info["uid"]}:{info["gid"]}:{info["comment"]}:{info["home"]}:{info["shell"]}'
    if kind == 'shadow' and 'uid' in info:
        return f'{name}:!:0:0:99999:7:::'

if op == 'uname':
    print('Linux' if args[0] == '-s' else d['arch'])
elif op == 'id':
    if args[0] == '-u':
        print(d['accounts']['pi-hydra-link']['uid'] if Path.cwd() == home else os.geteuid())
    else:
        print(d['accounts'][args[1]]['gid'])
elif op == 'getent':
    files = args[:2] == ['-s', 'files']
    if files:
        args = args[2:]
    kind = args[0]
    accounts = d['accounts']
    if not files:
        accounts = accounts | d.get('nss', {})
    rows = [entry(kind, name, i) for name, i in accounts.items()]
    rows = [r for r in rows if r]
    if len(args) > 1:
        rows = [r for r in rows if args[1] in (r.split(':')[0], r.split(':')[2])]
        if not rows:
            sys.exit(2)
    for row in rows:
        print(row)
elif op == 'groupadd':
    name = args[-1]
    assert name not in d['accounts']
    d['accounts'][name] = {'gid': 6100 + len(d['accounts'])}
    save('groupadd ' + name)
elif op == 'useradd':
    assert not any(arg.startswith("CREATE_MAIL_SPOOL=") for arg in sys.argv), "Debian 13 rejects this login.defs key"
    name = args[-1]
    if d.get('fail_useradd') == name:
        del d['fail_useradd']
        save('failed useradd ' + name)
        sys.exit(1)
    i = d['accounts'][name]
    assert 'uid' not in i
    i.update(uid=i['gid'] + 100, home=args[args.index('--home-dir') + 1],
             comment=args[args.index('--comment') + 1], shell=args[args.index('--shell') + 1])
    save('useradd ' + name)
elif op == 'install':
    # Model ownership via stat; filesystem permission modes and all renames are real.
    if '-o' in args:
        args = args[:args.index('-o')] + args[args.index('-g') + 2:]
    if '--preserve-context' in args:
        args.remove('--preserve-context') # Fixture host need not run SELinux.
        source, target = map(lambda value: Path(value).resolve(), args[-2:])
        if str(source) in d.get('labels', {}):
            d['labels'][str(target)] = d['labels'][str(source)]
            save('copy label ' + target.name)
    os.execv('/usr/bin/install', ['install', *args])
elif op == 'stat':
    assert args[0] == '-c'
    file = Path(args[-1]).absolute()
    try:
        s = file.lstat()
    except FileNotFoundError:
        sys.exit(1)
    u = os.geteuid()
    g = os.getegid()
    for directory, name in [(home, 'pi-hydra-link'), (work, 'pi-hydra')]:
        if file == directory or directory in file.parents:
            u = d['accounts'][name]['uid']
            g = d['accounts'][name]['gid']
    for i in d['accounts'].values():
        if 'uid' in i and str(file) == i['home']:
            u = i['uid']
            g = i['gid']
    if str(file) in d.get('foreign_paths', []):
        u = os.geteuid() + 1
    if args[1] == '%C':
        label = d.get('labels', {}).get(str(file.resolve()), d.get('site_labels', {}).get(file.name, 'lib_t'))
        print(f'system_u:object_r:{label}:s0')
        sys.exit(0)
    values = {'%u': str(u), '%g': str(g), '%a': format(stat.S_IMODE(s.st_mode), 'o'),
              '%h': str(s.st_nlink), '%s': str(s.st_size)}
    print(' '.join(values[x] for x in args[1].split()))
elif op == 'chcon':
    assert args[:4] == ['-h', '-t', 'bin_t', '--'] and len(args) == 5
    file = Path(args[4])
    assert file.is_file() and not file.is_symlink() and file == file.resolve()
    assert file.parent.parent in (bin.resolve(), root / 'var/usrlocal/lib/pi-hydra')
    assert file.parent.name.startswith('release.') and file.name in ('pi-roam-hydra', 'run-env')
    if d.get('deny_label') == file.name:
        save('label denied ' + file.name)
        sys.exit(1)
    d.setdefault('labels', {})[str(file)] = 'bin_t'
    save('label ' + file.name)
elif op == 'od':
    if args[-1] == '/dev/urandom':
        os.execv('/usr/bin/od', ['od', *args])
    # Architecture check is real shell/awk; mock just the header so the
    # fake binaries can be executable version-reporting scripts on either CPU.
    m = d.get('elf_override', 62 if d['arch'] == 'x86_64' else 183)
    print(f'127 69 76 70 2 1 1 0 0 0 0 0 0 0 0 0 2 0 {m} 0')
elif op == 'systemd-analyze':
    assert args == ['unit-paths']
    print(units)
    print(root / 'vendor')
elif op == 'busctl':
    assert args[:3] == ['--system', 'get-property', 'org.freedesktop.systemd1']
    assert args[-2:] == ['org.freedesktop.systemd1.Unit', 'Conditions']
    unit = {'pi_2dhydra_2eservice': link, 'pi_2dhydra_2denv_2esocket': sock}[args[3].rsplit('/', 1)[1]]
    if not d.get('missing_loaded_gate') and 'ConditionPathExists=!/etc/systemd/system/.pi-hydra-rebind-closed' in (units / unit).read_text():
        print(f'a(sbbsi) 1 "ConditionPathExists" false true "{units / ".pi-hydra-rebind-closed"}" 0')
    else:
        print('a(sbbsi) 0')
elif op == 'systemctl':
    cmd, *rest = args
    if cmd == 'show':
        if '--property=Version' in rest:
            print(d['systemd'])
        elif rest[:2] == ['--property=LoadState', '--value']:
            print('loaded' if (units / rest[-1]).exists() else 'not-found')
        elif '--property=ActiveState' in rest:
            unit = rest[-1]
            print('active' if unit in d['active'] else 'inactive')
            if not (units / unit).exists():
                sys.exit(1)
        else:
            unit = rest[-1]
            frag = units / unit
            if frag.exists():
                print(f'LoadState=loaded\nFragmentPath={frag.resolve()}')
            else:
                print('LoadState=not-found\nFragmentPath=')
                sys.exit(1)
    elif cmd == 'start':
        unit = rest[-1]
        assert (units / unit).exists()
        if (units / '.pi-hydra-rebind-closed').is_file() and 'ConditionPathExists=!/etc/systemd/system/.pi-hydra-rebind-closed' in (units / unit).read_text():
            save('gated start ' + unit)
            sys.exit(0)
        if d.get('kill_start') == unit:
            del d['kill_start']
            save('interrupted start ' + unit)
            os.kill(os.getppid(), signal.SIGKILL)
            sys.exit(1)
        if d.get('fail_start') == unit:
            del d['fail_start']
            save('failed start ' + unit)
            sys.exit(1)
        if unit not in d['active']:
            d['active'].append(unit)
        if unit == link and not (home / 'key').exists():
            (home / 'key').write_bytes(b'k' * 32)
            (home / 'key').chmod(0o600)
        if unit == link and d['ack'] and (home / 'invite').exists():
            (home / 'invite').unlink()
        save('start ' + unit)
    elif cmd == 'stop':
        for unit in rest:
            assert unit in (link, sock)
            if unit in d['active']:
                d['active'].remove(unit)
            if unit == sock and d.pop('accept_while_stopping', False):
                d['jobs'] = True
            save('stop ' + unit)
    elif cmd == 'daemon-reload':
        if d.pop('kill_reload', False):
            save('interrupted reload')
            os.kill(os.getppid(), signal.SIGKILL)
            sys.exit(1)
        save(cmd)
    elif cmd == 'list-units':
        assert rest[-1] == 'pi-hydra-env@*.service'
        if d['channels']:
            print('pi-hydra-env@one.service loaded active running')
    elif cmd == 'list-jobs':
        assert rest == ['--no-legend', '--no-pager']
        if d.get('jobs'):
            print('18 pi-hydra-env@one.service start waiting')
    else:
        raise AssertionError(args)
else:
    raise AssertionError(op)
'''


class Installer(unittest.TestCase):
    def setUp(self):
        self.tmp = tempfile.TemporaryDirectory(prefix=".hydra-install-test-", dir=SOURCES)
        self.addCleanup(self.tmp.cleanup)
        self.root = Path(self.tmp.name)
        self.commands = self.root / "commands"
        self.bundle = self.root / "bundle"
        self.bin = self.root / "usr/local/lib/pi-hydra"
        self.home = self.root / "var/pi-hydra-link"
        self.work = self.root / "var/pi-hydra"
        self.units = self.root / "systemd"
        for d in (self.commands, self.bundle, self.bin.parent, self.home.parent,
                  self.units, self.root / "run/systemd/system", self.root / "vendor"):
            d.mkdir(parents=True, mode=0o700)
        self.db = self.root / "mock.json"
        self.db.write_text(json.dumps(dict(systemd="252", arch="x86_64", accounts={},
                                          events=[], active=[], ack=True, channels=False)))
        stub = self.commands / "stub"
        stub.write_text(f"#!{sys.executable}\n" + STUB)
        stub.chmod(0o700)
        for c in "uname id getent groupadd useradd install stat chcon od systemd-analyze systemctl busctl".split():
            (self.commands / c).symlink_to(stub.name)
        self.command("sleep", "exit 0")
        self.command("runuser", f'''
[ "$1 $2 $3" = "-u pi-hydra-link --" ] || exit 2
case "$*" in *{'a'*64}*|*{'b'*32}*|*{'d'*64}*|*{'e'*64}*) echo 'private pairing field in argv' >&2; exit 2;; esac
shift 3
exec "$@"
''')
        script = (SOURCES / "install.sh").read_text()
        for before, after in {
            "PATH=/usr/sbin:/usr/bin:/sbin:/bin": f"PATH={shlex.quote(str(self.commands))}:/usr/bin:/bin",
            "root_uid=0": f"root_uid={os.geteuid()}",
            "bindir=/usr/local/lib": f"bindir={shlex.quote(str(self.bin.parent))}",
            "mutable_local=/var/usrlocal": f"mutable_local={shlex.quote(str(self.root / 'var/usrlocal'))}",
            "unitdir=/etc/systemd/system": f"unitdir={shlex.quote(str(self.units))}",
            "vardir=/var/lib": f"vardir={shlex.quote(str(self.home.parent))}",
            "rundir=/run": f"rundir={shlex.quote(str(self.root / 'run'))}",
            "selinux_enforce=/sys/fs/selinux/enforce": f"selinux_enforce={shlex.quote(str(self.root / 'selinux-enforce'))}",
        }.items():
            self.assertEqual(script.count(before), 1)
            script = script.replace(before, after)
        # Interrupt between the link-owned and root-owned parent renames.
        rename_parent = 'write_metadata .parent "$pairing"'
        self.assertEqual(script.count(rename_parent), 1)
        kill_flag = shlex.quote(str(self.root / "kill-route-rename"))
        script = script.replace(rename_parent, f'if [ -e {kill_flag} ]; then rm -- {kill_flag}; kill -KILL $$; fi\n        ' + rename_parent)
        # Interrupt after both labels are durable but before stopping the old process.
        label_before_stop = 'label_entrypoints "$new" "$labels" || fail "$label_error"\nbl='
        self.assertEqual(script.count(label_before_stop), 1)
        kill_flag = shlex.quote(str(self.root / "kill-labelled-activation"))
        script = script.replace(label_before_stop, label_before_stop.replace(
            '\nbl=', f'\nif [ -e {kill_flag} ]; then rm -- {kill_flag}; kill -KILL $$; fi\nbl='))
        # Interrupt the durable receipt rename before syncing its parent.
        metadata_move = 'mv -fT -- "$mt" "$bin/$1" && sync "$bin"'
        self.assertEqual(script.count(metadata_move), 1)
        prepare_kill = shlex.quote(str(self.root / "kill-before-prepare-sync"))
        commit_kill = shlex.quote(str(self.root / "kill-before-account-sync"))
        hook = (
            'mv -fT -- "$mt" "$bin/$1" && { case "$1:$2" in '
            f'.managed:hydra-install-v3-prepared*) if [ -e {prepare_kill} ]; then rm -- {prepare_kill}; kill -KILL $$; fi;; '
            f'.managed:hydra-install-v3-applied*) if [ -e {commit_kill} ]; then rm -- {commit_kill}; kill -KILL $$; fi;; '
            'esac; sync "$bin"; }'
        )
        script = script.replace(metadata_move, hook)
        commit_account = '    write_metadata .managed "hydra-install-v3-applied'
        self.assertEqual(script.count(commit_account), 1)
        kill_flag = shlex.quote(str(self.root / "kill-before-account-commit"))
        script = script.replace(commit_account, f'    if [ -e {kill_flag} ]; then rm -- {kill_flag}; kill -KILL $$; fi\n' + commit_account)
        (self.bundle / "install.sh").write_text(script)
        for f in ("run-env", "pi-hydra.service", "pi-hydra-env.socket", "pi-hydra-env@.service"):
            shutil.copyfile(SOURCES / f, self.bundle / f)
        self.fake_binary("pi-roam-hydra", "0.1.0")
        self.fake_binary("pi-env", "1.12.0")

    def command(self, name, body):
        f = self.commands / name
        f.write_text(f"#!/bin/sh\n{body}\n")
        f.chmod(0o700)

    def fake_binary(self, name, version):
        f = self.bundle / name
        f.write_text(f"#!/bin/sh\n[ \"$*\" = --version ] || exit 1\necho '{name} {version}'\n")
        f.chmod(0o755)

    def config(self, **kw):
        d = self.state()
        d.update(kw)
        self.db.write_text(json.dumps(d))

    def state(self):
        return json.loads(self.db.read_text())

    def run_installer(self, *args, route="public", token="d" * 64, code=0, peer="a" * 64, slot="b" * 32):
        record = f"{peer} {route} {slot} {token}\n" if not args or args[0] == "--user" else ""
        p = subprocess.run(["/bin/sh", "install.sh", *args], input=record, cwd=self.bundle,
                           text=True, capture_output=True, timeout=90)
        for field in (peer, slot, token):
            if len(field) >= 32:
                self.assertNotIn(field, p.stdout + p.stderr)
        self.assertEqual(p.returncode, code, p.stdout + p.stderr)
        return p.stdout + p.stderr

    def no_mutation(self):
        self.assertFalse(self.bin.exists())
        self.assertFalse(self.home.exists())
        self.assertFalse(self.work.exists())
        self.assertEqual(self.state()["events"], [])

    def assert_deployment(self, release):
        self.assertEqual(os.readlink(self.bin / "current"), release)
        for unit in ("pi-hydra.service", "pi-hydra-env.socket", "pi-hydra-env@.service"):
            fragment = self.units / unit
            if self.bin == self.bin.resolve():
                self.assertEqual(fragment.resolve(), (self.bin / release / unit).resolve())
            else:
                self.assertFalse(fragment.is_symlink())
                self.assertEqual(stat.S_IMODE(fragment.stat().st_mode), 0o644)
                self.assertEqual(fragment.read_bytes(), (self.bin / release / unit).read_bytes())
        self.assertEqual(os.readlink(self.units / "multi-user.target.wants/pi-hydra.service"),
                         str(self.units / "pi-hydra.service"))
        self.assertEqual(os.readlink(self.units / "sockets.target.wants/pi-hydra-env.socket"),
                         str(self.units / "pi-hydra-env.socket"))
        self.assertCountEqual(self.state()["active"], ["pi-hydra.service", "pi-hydra-env.socket"])
        self.assertFalse((self.bin / ".transaction").exists())
        self.assertFalse((self.bin / ".label-restart").exists())

    def test_preflight_invalid_route_and_compatibility(self):
        for route in ("https://with@host", "https://relay.example/path", "https://relay.example/",
                      "https://relay.example:0", "https://relay.example:65536", "https://relay.example?x=1",
                      "https://relay.example#x", "https://rélay.example", "https://relay..example",
                      "https://-relay.example", "https://111.999.2.1", "https://relay.example:",
                      "http://relay.example:443", "http://127.0.0.1", "http://127.0.0.1:99/",
                      "auto+", "auto,https://user@host", "public,", "auto,http://relay", "auto,https://a,https://b",
                      "AUTO", "x auto", "192.0.2.256:42860", "192:0.2.10:42860"):
            with self.subTest(route=route):
                self.assertIn("Invalid", self.run_installer(route=route, code=1))
        self.assertIn("Invalid pairing", self.run_installer(token="not-a-ticket", code=1))
        self.config(systemd="249.1 (fixture)")
        self.assertIn("250", self.run_installer(code=1))
        self.config(systemd="252", elf_override=183)
        self.assertIn("architecture", self.run_installer(code=1))
        self.config(elf_override=62)
        self.fake_binary("pi-env", "0.0.0")
        self.assertIn("pi-env 1.12.0", self.run_installer(code=1))
        self.no_mutation()

    def test_terminal_prompt_does_not_echo_pairing_record(self):
        master, slave = pty.openpty()
        self.addCleanup(os.close, master)
        self.addCleanup(os.close, slave)
        initial = termios.tcgetattr(slave)
        self.assertTrue(initial[3] & termios.ECHO)
        record = f"{'a'*64} invalid-route {'b'*32} {'d'*64}\n".encode()
        with subprocess.Popen(["/bin/sh", "install.sh"], stdin=slave, cwd=self.bundle,
                              stdout=subprocess.PIPE, stderr=subprocess.PIPE) as process:
            try:
                self.assertTrue(select.select([process.stderr], [], [], 20)[0], "No pairing prompt")
                self.assertEqual(process.stderr.readline(), b"Enter pairing record:\n")
                self.assertFalse(termios.tcgetattr(slave)[3] & termios.ECHO)
                os.write(master, record)
                stdout, stderr = process.communicate(timeout=20)
                self.assertEqual(process.returncode, 1, stderr)
                self.assertIn(b"Invalid Hydra route", stderr)
                self.assertNotIn(record.strip(), stdout + stderr)
                self.assertFalse(select.select([master], [], [], 0)[0], "Unexpected terminal echo")
                self.assertEqual(termios.tcgetattr(slave), initial)
            finally:
                if process.poll() is None:
                    process.kill()
        self.no_mutation()

    def test_reserved_group_legacy_and_conflicting_unit_refused(self):
        self.config(accounts={"pi-hydra-link": {"gid": 6111}})
        self.assertIn("Reserved Hydra account", self.run_installer(code=1))
        self.config(accounts={})
        self.bin.mkdir()
        legacy = self.bin / "pi-env"
        legacy.write_text("unmanaged")
        self.assertIn("legacy", self.run_installer(code=1))
        self.assertEqual(legacy.read_text(), "unmanaged")
        legacy.unlink()
        self.bin.rmdir()
        (self.root / "vendor/pi-hydra-env@.service").write_text("unmanaged")
        self.assertIn("Conflicting Hydra unit", self.run_installer(code=1))
        self.no_mutation()

    def test_arm64_retry_keeps_identity_and_does_not_restart(self):
        self.config(arch="aarch64")
        route = "auto+https://relay.example:443,https://client.example"
        self.run_installer(route=route)
        release = os.readlink(self.bin / "current")
        self.assert_deployment(release)
        events = self.state()["events"]
        self.assertEqual({"pi-hydra-link", "pi-hydra"}, self.state()["accounts"].keys())
        self.assertNotEqual(self.state()["accounts"]["pi-hydra-link"]["uid"], self.state()["accounts"]["pi-hydra"]["uid"])
        self.assertEqual((self.home / "parent").read_text(), f"{'a'*64} {route} {'b'*32}\n")
        self.assertEqual(stat.S_IMODE((self.home / "parent").stat().st_mode), 0o600)
        self.assertEqual(stat.S_IMODE(self.home.stat().st_mode), 0o700)
        self.assertIn("already used", self.run_installer(route=route))
        self.assertFalse((self.home / "invite").exists())
        self.assertEqual(events, self.state()["events"])
        # A fresh invitation after revocation must not trust the previous receipt.
        self.config(ack=False)
        self.assertIn("not confirmed", self.run_installer(route=route, token="e" * 64, code=1))
        self.assertEqual((self.home / "invite").read_text(), "e" * 64)
        self.config(ack=True)
        self.run_installer(route=route, token="e" * 64)
        self.assertFalse((self.home / "invite").exists())
        self.assertIn("fresh invitation", self.run_installer(route="auto", token="e"*64, code=1))
        self.assertEqual((self.home / "key").read_bytes(), b"k" * 32)

    def existing_account(self):
        # Spaces and systemd specifiers in passwd must not be copied into a unit.
        external = self.root / "remote work %x"
        external.mkdir()
        (external / "keep").write_bytes(b"not managed by Hydra\n")
        return external, {"work-user": {"uid": 7010, "gid": 7020, "home": str(external),
                                        "comment": "Existing user", "shell": "/bin/bash", "no_group": True},
                          "work-group": {"gid": 7020}}

    def assert_custom_deployment(self, release):
        self.assert_deployment(release)
        self.assertFalse(self.work.exists())
        unit = (self.units / "pi-hydra-env@.service").read_text().splitlines()
        self.assertIn("User=work-user", unit)
        self.assertIn("Group=7020", unit)
        self.assertIn("WorkingDirectory=~", unit)
        self.assertIn("ExecStart=/usr/local/lib/pi-hydra/current/run-env 7010 7020", unit)
        self.assertIn("UMask=0077", unit)
        self.assertIn("NoNewPrivileges=yes", unit)
        self.assertIn("CapabilityBoundingSet=", unit)
        self.assertIn("StandardInput=socket", unit)
        self.assertFalse(any(line.startswith(("Environment=HOME=", "Environment=SHELL=")) for line in unit))
        self.assertEqual((self.units / "pi-hydra.service").read_bytes(), (SOURCES / "pi-hydra.service").read_bytes())
        self.assertEqual((self.units / "pi-hydra-env.socket").read_bytes(), (SOURCES / "pi-hydra-env.socket").read_bytes())

    def immutable_local(self):
        alias = self.bin.parent.parent
        self.bin.parent.rmdir()
        alias.rmdir()
        target = self.root / "var/usrlocal"
        (target / "lib").mkdir(parents=True, mode=0o755)
        alias.symlink_to("../var/usrlocal")
        return alias, target

    def test_immutable_install_upgrade_rollback_and_uninstall(self):
        alias, target = self.immutable_local()
        external, accounts = self.existing_account()
        self.config(accounts=accounts)
        self.run_installer("--user", "work-user")
        first = os.readlink(self.bin / "current")
        self.assert_custom_deployment(first)
        self.assertEqual(self.bin.resolve(), target / "lib/pi-hydra")
        # The unit definitions must still be readable when /var has not mounted.
        hidden = target.with_name("unmounted")
        target.rename(hidden)
        try:
            self.assertFalse(self.bin.exists())
            self.assertIn("RequiresMountsFor=/var ", (self.units / "pi-hydra.service").read_text())
            self.assertIn("RequiresMountsFor=/var ", (self.units / "pi-hydra-env@.service").read_text())
            self.assertTrue((self.units / "sockets.target.wants/pi-hydra-env.socket").is_file())
            self.assertTrue((self.units / "multi-user.target.wants/pi-hydra.service").is_file())
        finally:
            hidden.rename(target)
        self.assertEqual(os.readlink(alias), "../var/usrlocal")
        # A manager can report FragmentPath under the resolved tree. Also exercise the absolute link spelling.
        alias.unlink()
        alias.symlink_to(target)
        self.fake_binary("pi-roam-hydra", "0.1.1")
        env_unit = self.bundle / "pi-hydra-env@.service"
        fresh = "# fixture upgrade"
        env_unit.write_text(env_unit.read_text() + fresh + "\n")
        self.config(fail_start="pi-hydra.service")
        failure = self.run_installer("upgrade", code=1)
        self.assertNotIn("recovery incomplete", failure, failure)
        self.assert_custom_deployment(first)
        self.assertNotIn(fresh, (self.units / env_unit.name).read_text())
        self.run_installer("upgrade")
        self.assert_custom_deployment(os.readlink(self.bin / "current"))
        self.assertIn(fresh, (self.units / env_unit.name).read_text())
        self.run_installer("rollback")
        self.assert_custom_deployment(first)
        self.assertNotIn(fresh, (self.units / env_unit.name).read_text())
        self.run_installer("uninstall")
        self.assertFalse((self.bin / "current").exists())
        self.assertEqual((self.home / "key").read_bytes(), b"k" * 32)
        self.assertEqual((external / "keep").read_bytes(), b"not managed by Hydra\n")

    def test_selinux_labels_entrypoints_and_repairs_same_bundle(self):
        self.immutable_local()
        (self.root / "selinux-enforce").write_text("1\n")
        self.run_installer()
        first = os.readlink(self.bin / "current")
        files = [str((self.bin / first / name).resolve()) for name in ("pi-roam-hydra", "run-env")]
        state = self.state()
        self.assertEqual(state["labels"], dict.fromkeys(files, "bin_t"))
        for name in ("pi-roam-hydra", "run-env"):
            self.assertLess(state["events"].index("label " + name), state["events"].index("start pi-hydra.service"))
        identity = (self.home / "key").read_bytes()
        # A system-wide relabel has restored the stock library context.
        self.config(labels={}, events=[])
        self.run_installer("upgrade")
        self.assert_deployment(first)
        self.assertEqual(self.state()["labels"], dict.fromkeys(files, "bin_t"))
        self.assertEqual(self.state()["events"].count("stop pi-hydra.service"), 1)
        self.assertEqual((self.home / "key").read_bytes(), identity)
        self.config(events=[])
        self.run_installer("upgrade")
        self.assertEqual(self.state()["events"], [])

    def test_selinux_interrupted_repair_restarts_the_same_release(self):
        (self.root / "selinux-enforce").write_text("1\n")
        self.run_installer()
        first = os.readlink(self.bin / "current")
        self.config(labels={}, events=[])
        (self.root / "kill-labelled-activation").touch()
        self.run_installer("upgrade", code=-9)
        self.assertFalse((self.bin / ".transaction").exists())
        self.assertTrue((self.bin / ".label-restart").is_file())
        self.assertEqual(self.state()["events"], ["label pi-roam-hydra", "label run-env"])
        self.run_installer("upgrade")
        self.assert_deployment(first)
        self.assertEqual(self.state()["events"].count("stop pi-hydra.service"), 1)
        self.assertEqual(self.state()["events"].count("start pi-hydra.service"), 1)

    def test_selinux_failed_same_release_repair_allows_uninstall(self):
        (self.root / "selinux-enforce").write_text("1\n")
        self.run_installer()
        identity = (self.home / "key").read_bytes()
        self.config(labels={}, events=[], deny_label="run-env")
        self.assertIn("SELinux executable labels", self.run_installer("upgrade", code=1))
        self.assertEqual(self.state()["events"], ["label pi-roam-hydra", "label denied run-env"])
        self.assertCountEqual(self.state()["active"], ["pi-hydra.service", "pi-hydra-env.socket"])
        self.assertFalse((self.bin / ".transaction").exists())
        self.assertTrue((self.bin / ".label-restart").is_file())
        self.run_installer("uninstall")
        self.assertFalse((self.bin / ".label-restart").exists())
        self.assertEqual((self.home / "key").read_bytes(), identity)

    def test_selinux_label_failure_leaves_previous_release_running(self):
        (self.root / "selinux-enforce").write_text("1\n")
        self.config(site_labels={"run-env": "site_hydra_exec_t"})
        self.run_installer()
        first = os.readlink(self.bin / "current")
        self.assertNotIn("label run-env", self.state()["events"])
        self.fake_binary("pi-roam-hydra", "0.1.1")
        self.config(deny_label="pi-roam-hydra", events=[])
        self.assertIn("SELinux executable labels", self.run_installer("upgrade", code=1))
        self.assert_deployment(first)
        self.assertEqual(self.state()["events"], ["label denied pi-roam-hydra"])
        # Older retained releases without the label still work on rollback.
        self.config(deny_label=None)
        self.run_installer("upgrade")
        first_exe = str((self.bin / first / "pi-roam-hydra").resolve())
        labels = self.state()["labels"]
        del labels[first_exe]
        self.config(labels=labels, events=[])
        self.run_installer("rollback")
        self.assert_deployment(first)
        self.assertEqual(self.state()["labels"][first_exe], "bin_t")
        self.assertNotIn("label run-env", self.state()["events"])
        # The failure path also prepares the previous release before starting it.
        labels = self.state()["labels"]
        del labels[first_exe]
        self.config(labels=labels, events=[], fail_start="pi-hydra.service")
        failure = self.run_installer("upgrade", code=1)
        self.assertNotIn("recovery incomplete", failure)
        self.assert_deployment(first)
        self.assertEqual(self.state()["labels"][first_exe], "bin_t")

    def test_immutable_path_refuses_other_redirects_or_unsafe_owners_and_modes(self):
        alias, target = self.immutable_local()
        self.config(foreign_paths=[str(alias)])
        self.assertIn("Unsafe or missing system directory", self.run_installer(code=1))
        self.no_mutation()
        self.config(foreign_paths=[])
        target.chmod(0o777)
        self.assertIn("Unsafe or missing system directory", self.run_installer(code=1))
        self.no_mutation()
        target.chmod(0o755)
        alias.unlink()
        indirect = target.with_name("indirect")
        indirect.symlink_to(target)
        alias.symlink_to("../var/indirect")
        self.assertEqual(alias.resolve(), target)
        self.assertIn("Unsafe or missing system directory", self.run_installer(code=1))
        self.no_mutation()
        alias.unlink()
        # readlink through command substitution without a sentinel would lose the newline.
        target.with_name("usrlocal\n").symlink_to(target)
        alias.symlink_to("../var/usrlocal\n")
        self.assertEqual(alias.resolve(), target)
        self.assertIn("Unsafe or missing system directory", self.run_installer(code=1))
        self.no_mutation()
        alias.unlink()
        alias.symlink_to(target)
        library = target / "lib"
        library.rmdir()
        library.symlink_to(self.root / "vendor")
        self.assertIn("Unsafe or missing system directory", self.run_installer(code=1))
        self.no_mutation()

    def test_existing_account_rerun_upgrade_rollback_and_uninstall(self):
        external, accounts = self.existing_account()
        before = (external.stat(), (external / "keep").stat())
        self.config(accounts=accounts)
        self.run_installer("--user", "work-user")
        old = os.readlink(self.bin / "current")
        self.assert_custom_deployment(old)
        binding = self.bin / ".run-account"
        self.assertEqual(binding.read_text(), f"work-user 7010 7020 work-group\n{external}\n")
        self.assertEqual(stat.S_IMODE(binding.stat().st_mode), 0o600)
        events = self.state()["events"]
        self.assertIn("already used", self.run_installer("--user", "work-user"))
        self.assertIn("already used", self.run_installer())
        self.assertIn("different execution account", self.run_installer("--user", "other", code=1))
        self.assertEqual(self.state()["events"], events)

        self.fake_binary("pi-roam-hydra", "0.2.0")
        self.config(fail_start="pi-hydra.service")
        self.assertIn("restoring", self.run_installer("upgrade", code=1))
        self.assert_custom_deployment(old)
        self.config(kill_start="pi-hydra.service")
        self.run_installer("upgrade", code=-9)
        self.assertIn("recovering", self.run_installer("upgrade"))
        new = os.readlink(self.bin / "current")
        self.assertNotEqual(new, old)
        self.assert_custom_deployment(new)
        self.assertEqual(os.readlink(self.bin / "previous"), old)
        self.run_installer("rollback")
        self.assert_custom_deployment(old)
        self.assertEqual(os.readlink(self.bin / "previous"), new)
        self.run_installer("uninstall")
        self.assertFalse(list(self.bin.glob("release.*")))
        self.assertFalse(list(self.units.rglob("pi-hydra*")))
        self.assertTrue(binding.is_file())
        self.assertIn("different execution account", self.run_installer("--user", "other", code=1))
        self.run_installer()
        self.assert_custom_deployment(os.readlink(self.bin / "current"))
        installed = self.state()["accounts"]
        self.assertEqual(installed, accounts | {"pi-hydra-link": installed["pi-hydra-link"]})
        self.assertEqual(["keep"], [p.name for p in external.iterdir()])
        self.assertEqual((external / "keep").read_bytes(), b"not managed by Hydra\n")
        for prior, path in zip(before, (external, external / "keep")):
            current = path.stat()
            self.assertEqual((prior.st_ino, prior.st_mtime_ns, prior.st_ctime_ns, prior.st_mode),
                             (current.st_ino, current.st_mtime_ns, current.st_ctime_ns, current.st_mode))

    def install_rebind_fixture(self, old_installer_units=False):
        first_home, accounts = self.existing_account()
        target_home = self.root / "agent home %h"
        target_home.mkdir()
        (target_home / "keep").write_bytes(b"not managed by Hydra either\n")
        self.config(accounts=accounts | {
            "agent": {"uid": 7030, "gid": 7040, "home": str(target_home),
                      "comment": "Agent", "shell": "/bin/bash", "no_group": True},
            "agent-group": {"gid": 7040},
        })
        if old_installer_units:
            for name in ("pi-hydra.service", "pi-hydra-env.socket"):
                path = self.bundle / name
                path.write_text(path.read_text().replace("ConditionPathExists=!/etc/systemd/system/.pi-hydra-rebind-closed\n", ""))
            wrapper = self.bundle / "run-env"
            wrapper.write_text(wrapper.read_text().replace("[ ! -e /etc/systemd/system/.pi-hydra-rebind-closed ] || exit 1\n", ""))
        self.run_installer("--user", "work-user")
        return first_home, target_home

    def assert_rebound(self, target_home):
        current = os.readlink(self.bin / "current")
        self.assert_deployment(current)
        self.assertEqual((self.bin / ".managed").read_text(), "hydra-install-v3\n")
        self.assertEqual((self.bin / ".run-account").read_text(), f"agent 7030 7040 agent-group\n{target_home}\n")
        self.assertFalse((self.units / ".pi-hydra-rebind-closed").exists())
        unit = (self.units / "pi-hydra-env@.service").read_text().splitlines()
        for field in ("User=agent", "Group=7040", "WorkingDirectory=~", "NoNewPrivileges=yes",
                      "CapabilityBoundingSet=", "ExecStart=/usr/local/lib/pi-hydra/current/run-env 7030 7040"):
            self.assertIn(field, unit)
        self.assertFalse(any(line.startswith(("Environment=HOME=", "Environment=SHELL=")) for line in unit))
        self.assertNotIn(str(target_home), "\n".join(unit))
        self.assertEqual((self.home / "key").read_bytes(), b"k" * 32)
        self.assertFalse((self.home / "invite").exists())
        return current

    def test_rebind_preserves_pairing_homes_and_binary_rollback(self):
        self.immutable_local()
        (self.root / "selinux-enforce").write_text("1\n")
        first_home, target_home = self.install_rebind_fixture(old_installer_units=True)
        self.assertIn("Upgrade Hydra", self.run_installer("rebind", "--user", "agent", code=1))
        for name in ("pi-hydra.service", "pi-hydra-env.socket", "run-env"):
            shutil.copyfile(SOURCES / name, self.bundle / name)
        self.fake_binary("pi-roam-hydra", "0.1.1")
        self.run_installer("upgrade")
        old, oldprev = [os.readlink(self.bin / key) for key in ("current", "previous")]
        tracked = (self.home / "key", self.home / "parent", self.bin / ".submitted", first_home / "keep", target_home / "keep")
        before = [(p.stat().st_ino, p.read_bytes()) for p in tracked]
        self.assertIn("pairing and both homes were retained", self.run_installer("rebind", "--user", "agent"))
        new = self.assert_rebound(target_home)
        self.assertNotIn(new, (old, oldprev))
        self.assertEqual(before, [(p.stat().st_ino, p.read_bytes()) for p in tracked])
        self.assertEqual(sorted(p.name for p in target_home.iterdir()), ["keep"])
        previous = os.readlink(self.bin / "previous")
        for release in (new, previous):
            for name in ("pi-roam-hydra", "run-env"):
                self.assertEqual(self.state()["labels"][str((self.bin / release / name).resolve())], "bin_t")
            for name in ("pi-hydra.service", "pi-hydra-env.socket"):
                self.assertIn("ConditionPathExists=!/etc/systemd/system/.pi-hydra-rebind-closed", (self.bin / release / name).read_text())
        self.assertIn("0.1.1", subprocess.check_output([self.bin / new / "pi-roam-hydra", "--version"], text=True))
        self.run_installer("rollback")
        self.assertEqual(self.assert_rebound(target_home), previous)
        self.assertIn("0.1.0", subprocess.check_output([self.bin / previous / "pi-roam-hydra", "--version"], text=True))
        self.config(events=[])
        self.assertIn("already uses that execution account", self.run_installer("rebind", "--user", "agent"))
        self.assertEqual(self.state()["events"], [])

    def test_rebind_refuses_nonlocal_reserved_busy_and_queued_work(self):
        self.install_rebind_fixture()
        release = os.readlink(self.bin / "current")
        self.config(events=[])
        self.assertIn("unique and local", self.run_installer("rebind", "--user", "missing", code=1))
        self.assertIn("Hydra service accounts", self.run_installer("rebind", "--user", "pi-hydra-link", code=1))
        for state in ({"channels": True, "jobs": False}, {"channels": False, "jobs": True}):
            self.config(**state)
            self.assertIn("Close active Hydra sessions", self.run_installer("rebind", "--user", "agent", code=1))
        self.assertEqual(self.state()["events"], [])
        self.assert_custom_deployment(release)
        retained = sorted(x.name for x in self.bin.iterdir())
        self.config(channels=False, jobs=False, accept_while_stopping=True)
        self.assertIn("Close active Hydra sessions", self.run_installer("rebind", "--user", "agent", code=1))
        self.assertEqual(sorted(x.name for x in self.bin.iterdir()), retained)
        self.assertEqual((self.bin / ".managed").read_text(), "hydra-install-v2\n")
        self.assertFalse((self.units / ".pi-hydra-rebind-closed").exists())
        self.assert_custom_deployment(release)
        self.assertTrue(self.state()["jobs"])

    def test_rebind_recovery_before_commit_restores_old_binding(self):
        self.install_rebind_fixture()
        old = os.readlink(self.bin / "current")
        before = (self.bin / ".run-account").read_bytes()
        (self.root / "kill-before-account-commit").touch()
        self.run_installer("rebind", "--user", "agent", code=-9)
        self.assertEqual((self.bin / ".managed").read_text().splitlines()[0], "hydra-install-v3-prepared")
        self.assertNotEqual(before, (self.bin / ".run-account").read_bytes())
        self.assertEqual(self.state()["active"], [])
        self.assertTrue((self.units / "multi-user.target.wants/pi-hydra.service").is_symlink())
        self.assertTrue((self.units / "sockets.target.wants/pi-hydra-env.socket").is_symlink())
        self.assertTrue((self.units / ".pi-hydra-rebind-closed").is_file())
        for unit in ("pi-hydra.service", "pi-hydra-env.socket"):
            subprocess.run([self.commands / "systemctl", "start", unit], check=True)
            self.assertIn("gated start " + unit, self.state()["events"])
        self.assertEqual(self.state()["active"], [])
        self.assertIn("Interrupted account migration", self.run_installer("rollback", code=1))
        self.config(kill_reload=True)
        self.assertIn("migration journal was kept", self.run_installer("rebind", "--user", "agent", code=1))
        self.assertTrue((self.units / ".pi-hydra-rebind-closed").exists())
        self.config(events=[])
        self.assertIn("Restored the old binding", self.run_installer("rebind", "--user", "agent", code=1))
        self.assertLess(self.state()["events"].index("daemon-reload"), self.state()["events"].index("start pi-hydra-env.socket"))
        self.assert_custom_deployment(old)
        self.assertEqual(before, (self.bin / ".run-account").read_bytes())
        self.assertEqual((self.bin / ".managed").read_text(), "hydra-install-v2\n")
        self.assertEqual((self.home / "key").read_bytes(), b"k" * 32)

    def test_rebind_recovery_after_commit_keeps_new_binding_and_work(self):
        _, target_home = self.install_rebind_fixture()
        self.config(fail_start="pi-hydra.service")
        self.assertIn("new binding is committed", self.run_installer("rebind", "--user", "agent", code=1))
        self.assertEqual((self.bin / ".managed").read_text().splitlines()[0], "hydra-install-v3-applied")
        self.assertEqual(self.state()["active"], ["pi-hydra-env.socket"])
        self.config(events=[], channels=True)
        self.run_installer("rebind", "--user", "agent")
        self.assert_rebound(target_home)
        self.assertTrue(self.state()["channels"])
        self.assertFalse(any(e.startswith("stop ") for e in self.state()["events"]))

    def test_rebind_recovers_commit_rename_without_opening_mixed_units(self):
        self.immutable_local()
        _, target_home = self.install_rebind_fixture()
        old = os.readlink(self.bin / "current")
        (self.root / "kill-before-account-sync").touch()
        self.run_installer("rebind", "--user", "agent", code=-9)
        self.assertEqual((self.bin / ".managed").read_text().splitlines()[0], "hydra-install-v3-applied")
        self.assertTrue((self.units / ".pi-hydra-rebind-closed").exists())
        fragment = self.units / "pi-hydra-env@.service"
        new_unit = fragment.read_bytes()
        fragment.write_bytes((self.bin / old / fragment.name).read_bytes())
        self.assertIn("committed", self.run_installer("rebind", "--user", "agent", code=1))
        self.assertTrue((self.units / ".pi-hydra-rebind-closed").exists())
        self.assertEqual(self.state()["active"], [])
        fragment.write_bytes(new_unit)
        # The inactive units may be collected after commitment. Recovery
        # should use the verified installed fragments and reload them.
        self.config(missing_loaded_gate=True)
        self.run_installer("rebind", "--user", "agent")
        self.assert_rebound(target_home)

    def test_rebind_recovers_interrupted_epoch_without_staging(self):
        self.install_rebind_fixture()
        original = sorted(p.name for p in self.bin.iterdir())
        old = os.readlink(self.bin / "current")
        (self.root / "kill-before-prepare-sync").touch()
        self.run_installer("rebind", "--user", "agent", code=-9)
        self.assertEqual((self.bin / ".managed").read_text().splitlines()[0], "hydra-install-v3-prepared")
        self.assertEqual(sorted(p.name for p in self.bin.iterdir()), original)
        self.assertFalse((self.units / ".pi-hydra-rebind-closed").exists())
        self.assertIn("Restored the old binding", self.run_installer("rebind", "--user", "agent", code=1))
        self.assertEqual((self.bin / ".managed").read_text(), "hydra-install-v2\n")
        self.assert_custom_deployment(old)

    def test_rebind_refuses_global_condition_override_without_mutating(self):
        self.install_rebind_fixture()
        before = (self.bin / ".managed").read_bytes()
        self.config(events=[])
        dropins = self.root / "vendor" / "socket.d"
        dropins.mkdir()
        (dropins / "20-local.conf").write_text("[Unit]\nConditionPathExists=\n")
        self.assertIn("can override", self.run_installer("rebind", "--user", "agent", code=1))
        (dropins / "20-local.conf").unlink()
        self.config(missing_loaded_gate=True)
        self.assertIn("do not have the account migration gate", self.run_installer("rebind", "--user", "agent", code=1))
        self.assertEqual((self.bin / ".managed").read_bytes(), before)
        self.assertEqual(self.state()["events"], [])

    def test_custom_preflight_refuses_invalid_or_ambiguous_account(self):
        for name in ("", "-o", "a b", "a%b", "a\nUser=root", "User", "a" * 33):
            with self.subTest(name=name):
                self.assertIn("Invalid execution account name", self.run_installer("--user", name, code=1))
        for name in ("root", "pi-hydra-link", "pi-hydra"):
            with self.subTest(name=name):
                self.run_installer("--user", name, code=1)
        self.assertIn("unique, local", self.run_installer("--user", "missing", code=1))
        external, accounts = self.existing_account()
        user = accounts["work-user"]
        group = accounts["work-group"]
        alias = external.with_name("alias")
        alias.symlink_to(external, target_is_directory=True)
        variants = [
            {"work-user": user | {"uid": 0}},
            {"work-user": user | {"gid": 0}, "work-group": {"gid": 0}},
            {"same-uid": user},
            {"same-gid": group},
            {"work-user": user | {"home": str(alias)}},
            {"work-user": user | {"home": str(external / "missing")}},
        ]
        for invalid in variants:
            with self.subTest(invalid=invalid):
                self.config(accounts=accounts | invalid)
                self.assertIn("unique, local", self.run_installer("--user", "work-user", code=1))
        self.config(accounts={}, nss=accounts)
        self.assertIn("unique, local", self.run_installer("--user", "work-user", code=1))
        self.config(accounts=accounts, nss={"work-user": user | {"uid": 8010}})
        self.assertIn("unique, local", self.run_installer("--user", "work-user", code=1))
        self.no_mutation()

    def test_custom_binding_change_or_loss_is_refused_before_maintenance(self):
        _, accounts = self.existing_account()
        self.config(accounts=accounts)
        self.run_installer("--user", "work-user")
        release = os.readlink(self.bin / "current")
        events = self.state()["events"]
        actual = self.state()["accounts"]
        for changed in ({"work-user": accounts["work-user"] | {"uid": 8010}},
                        {"work-user": accounts["work-user"] | {"gid": 8020}, "work-group": {"gid": 8020}}):
            with self.subTest(changed=changed):
                self.config(accounts=actual | changed)
                self.assertIn("changed", self.run_installer("upgrade", code=1))
        self.config(accounts=actual)
        binding = self.bin / ".run-account"
        original = binding.read_bytes()
        binding.unlink()
        self.assertIn("Missing or invalid execution account record", self.run_installer("uninstall", code=1))
        binding.write_bytes(original)
        binding.chmod(0o600)
        self.assert_custom_deployment(release)
        self.assertEqual(self.state()["events"], events)

    def test_legacy_managed_bundle_can_upgrade_and_roll_back_but_not_adopt(self):
        service = self.bundle / "pi-hydra-env@.service"
        template = service.read_text()
        service.write_text(template.replace("# Hydra execution account v1\n", ""))
        _, accounts = self.existing_account()
        self.config(accounts=accounts)
        self.assertIn("matching newer Hydra archive", self.run_installer("--user", "work-user", code=1))
        self.no_mutation()
        self.run_installer()
        old = os.readlink(self.bin / "current")
        self.assertFalse((self.bin / ".run-account").exists())
        self.assertEqual((self.bin / ".managed").read_text(), "hydra-install-v1\n")
        self.assertTrue(self.work.is_dir())
        unit = (self.units / service.name).read_text()
        for line in ("User=pi-hydra", "Group=pi-hydra", "WorkingDirectory=/var/lib/pi-hydra",
                     "Environment=HOME=/var/lib/pi-hydra", "Environment=SHELL=/bin/sh"):
            self.assertIn(line, unit.splitlines())
        self.assertIn("Omit --user", self.run_installer("--user", "work-user", code=1))
        service.write_text(template)
        self.run_installer("upgrade")
        self.run_installer("rollback")
        self.assert_deployment(old)
        self.assertEqual((self.units / service.name).read_text(), unit)

    def test_run_env_requires_nonzero_and_bound_ids_before_exec(self):
        wrapper = self.bundle / "run-env"
        pi_env = self.bundle / "pi-env"
        pi_env.write_text("#!/bin/sh\ntest \"$*\" = 'serve --token 0123456789abcdef0123456789abcdef'\n")
        token = "0123456789abcdef0123456789abcdef\n"
        args = (str(os.geteuid()), str(os.getegid()))
        for ids, code in (((), 0), (args, 0), (("0", args[1]), 1), ((args[0], "-1"), 1), ((args[0],), 1)):
            with self.subTest(ids=ids):
                result = subprocess.run(["/bin/sh", wrapper, *ids], input=token, text=True, capture_output=True)
                self.assertEqual(result.returncode, code, result.stderr)
                self.assertEqual(result.stdout, "")
        original = wrapper.read_text()
        gate = self.units / ".pi-hydra-rebind-closed"
        gate.touch()
        wrapper.write_text(original.replace("/etc/systemd/system/.pi-hydra-rebind-closed", shlex.quote(str(gate))))
        result = subprocess.run(["/bin/sh", wrapper, *args], input=token, text=True, capture_output=True)
        self.assertEqual(result.returncode, 1, result.stderr)
        wrapper.write_text(original.replace("$(PATH=/usr/bin:/bin id -u)", "0"))
        result = subprocess.run(["/bin/sh", wrapper], input=token, text=True, capture_output=True)
        self.assertEqual(result.returncode, 1, result.stderr)

    def test_change_route_for_same_parent_and_slot(self):
        old = "public,https://bad.example"
        new = "auto,https://good.example"
        self.config(ack=False)
        self.assertIn("not confirmed", self.run_installer(route=old, code=1))
        original = (self.home / "parent").read_bytes()
        inode = (self.home / "key").stat().st_ino
        for other in (dict(peer="c"*64), dict(slot="c"*32)):
            self.assertIn("Already configured", self.run_installer(route=new, token="e"*64, code=1, **other))
        receipt = self.bin / ".submitted"
        old_receipt = receipt.read_bytes()
        pending = self.home / "invite"
        backup = self.home / ".install-route-invite"

        def original_state(expected_invite, expected_receipt=old_receipt):
            for path in (self.home / "parent", self.bin / ".parent"):
                self.assertEqual(path.read_bytes(), original)
            self.assertEqual(receipt.read_bytes(), expected_receipt)
            if expected_invite is None:
                self.assertFalse(pending.exists())
            else:
                self.assertEqual(pending.read_bytes(), expected_invite)
            self.assertFalse(backup.exists())
            self.assertEqual((self.home / "key").stat().st_ino, inode)

        self.config(fail_start="pi-hydra.service")
        self.assertIn("restoring", self.run_installer(route=new, token="e"*64, code=1))
        original_state(b"d" * 64)
        # Recover an interrupted route change after it wrote both parent files and the new ticket.
        self.config(kill_start="pi-hydra.service")
        self.run_installer(route=new, token="e"*64, code=-9)
        self.assertEqual(pending.read_bytes(), b"e" * 64)
        self.assertIn("recovering", self.run_installer("upgrade"))
        original_state(b"d" * 64)
        # Recover a mismatch between the two parent files without overwriting an older pending offer.
        (self.root / "kill-route-rename").touch()
        self.run_installer(route=new, token="e"*64, code=-9)
        self.assertNotEqual((self.home / "parent").read_bytes(), (self.bin / ".parent").read_bytes())
        self.assertIn("recovering", self.run_installer("upgrade"))
        original_state(b"d" * 64)
        # A legacy receipt carries no ticket digest, and an absent old offer must be restored as absent.
        self.config(ack=True)
        self.run_installer(route=old)
        receipt.write_bytes(b"yes\n")
        self.config(fail_start="pi-hydra.service")
        self.assertIn("restoring", self.run_installer(route=new, token="e"*64, code=1))
        original_state(None, b"yes\n")
        self.run_installer(route=new, token="e"*64)
        for path in (self.home / "parent", self.bin / ".parent"):
            self.assertEqual(path.read_bytes(), original.replace(old.encode(), new.encode()))
        self.assertEqual((self.home / "key").stat().st_ino, inode)
        self.assertFalse(backup.exists())
        self.assertIn("already used", self.run_installer(route=new, token="e"*64))

    def test_fresh_group_partial_failure_and_invitation_retry(self):
        self.config(fail_useradd="pi-hydra-link", ack=False)
        route = "192.0.2.10:42860"
        self.run_installer(route=route, code=1)
        self.assertFalse(self.home.exists())
        self.assertEqual(list(self.state()["accounts"]), ["pi-hydra-link"])
        self.assertIn("not confirmed", self.run_installer(route=route, code=1))
        self.assertEqual((self.home / "invite").read_text(), "d" * 64)
        self.config(ack=True)
        key = self.home / "key"
        before = key.stat().st_ino
        self.run_installer(route=route, token="e" * 64)
        self.assertEqual(key.stat().st_ino, before)
        self.assertFalse((self.home / "invite").exists())
        self.assertEqual(self.state()["events"].count("groupadd pi-hydra-link"), 1)

    def test_upgrade_refuses_downgrade_and_preserves_explicit_rollback(self):
        self.fake_binary("pi-roam-hydra", "1.9.9")
        self.run_installer()
        former = os.readlink(self.bin / "current")
        self.fake_binary("pi-roam-hydra", "1.10.0")
        self.run_installer("upgrade")
        newer = os.readlink(self.bin / "current")
        self.assertNotEqual(former, newer)
        self.assert_deployment(newer)
        self.assertEqual(os.readlink(self.bin / "previous"), former)

        before = self.state()["events"]
        self.fake_binary("pi-roam-hydra", "1.9.9")
        self.assertIn("older than the installed release", self.run_installer("upgrade", code=1))
        self.assert_deployment(newer)
        self.assertEqual(os.readlink(self.bin / "previous"), former)
        self.assertEqual(sorted(x.name for x in self.bin.glob("release.*")), sorted([former, newer]))
        for malformed in ("1.10", "1.010.0", "1.10.0-rc.1"):
            self.fake_binary("pi-roam-hydra", malformed)
            self.assertIn("Cannot determine the bundled", self.run_installer("upgrade", code=1))
        self.assertEqual(self.state()["events"], before)

        self.run_installer("rollback")
        self.assert_deployment(former)
        self.assertEqual(os.readlink(self.bin / "previous"), newer)

    def test_activation_failure_and_interrupted_upgrade(self):
        self.run_installer(route="auto")
        old = os.readlink(self.bin / "current")
        self.fake_binary("pi-roam-hydra", "0.2.0")
        self.config(fail_start="pi-hydra.service")
        self.assertIn("restoring the previous deployment", self.run_installer("upgrade", code=1))
        self.assert_deployment(old)
        self.config(kill_start="pi-hydra.service")
        self.run_installer("upgrade", code=-9)
        self.assertTrue((self.bin / ".transaction").exists())
        self.assertNotEqual(os.readlink(self.bin / "current"), old)
        self.assertIn("recovering interrupted", self.run_installer("upgrade"))
        newer = os.readlink(self.bin / "current")
        self.assertNotEqual(newer, old)
        self.assertEqual(os.readlink(self.bin / "previous"), old)
        self.assert_deployment(newer)
        self.run_installer("rollback")
        self.assert_deployment(old)
        self.assertEqual(os.readlink(self.bin / "previous"), newer)

    def test_uninstall_drains_and_preserves_identity_and_remote_work(self):
        self.run_installer(route="https://relay.example")
        (self.work / "file").write_text("work")
        identity = (self.home / "key").stat().st_ino
        self.config(channels=True)
        old = os.readlink(self.bin / "current")
        self.assertIn("kept terminals", self.run_installer("uninstall", code=1))
        self.assert_deployment(old)
        self.config(channels=False)
        self.run_installer("uninstall")
        self.assertFalse(list(self.bin.glob("release.*")))
        self.assertFalse((self.bin / "current").is_symlink())
        self.assertFalse(list(self.units.rglob("pi-hydra*")))
        self.assertEqual(self.state()["active"], [])
        self.assertEqual((self.home / "key").stat().st_ino, identity)
        self.assertEqual((self.work / "file").read_text(), "work")
        self.run_installer("uninstall")
        self.run_installer(route="https://relay.example")
        self.assertEqual((self.home / "key").stat().st_ino, identity)

    def test_does_not_follow_links_or_regenerate_confirmed_identity(self):
        self.run_installer()
        events = self.state()["events"]
        (self.home / "key").unlink()
        self.assertIn("identity state is inconsistent", self.run_installer(code=1))
        outside = self.root / "outside"
        outside.write_text("not a Hydra state file")
        (self.home / "key").symlink_to(outside)
        self.assertIn("identity state is inconsistent", self.run_installer(code=1))
        self.assertEqual(outside.read_text(), "not a Hydra state file")
        self.assertEqual(self.state()["events"], events)


if __name__ == "__main__":
    if os.geteuid() == 0:
        sys.exit("Run the installer fixtures as an unprivileged user.")
    unittest.main()
