#!/usr/bin/env python3
"""Mutation-checked selftest for egress-allowlist-os-lock-fd.py (card 4d923262, round 3).

CYBERED NO-GO 40728 B-3: the round-2 selftest (egress-allowlist-os-lock.selftest.sh) drove the
helper only through `status`, or through a single `lock`/`unlock` on a file that was never
actually immutable -- so the pre-clear-before-mutate step (QA FAIL 40643's own bug: chown/chmod
on an immutable inode is EPERM even for root) was never exercised with a target that is ACTUALLY
immutable at the moment of the call, and the symlink refusal was pinned for `status` only, not
for `lock`/`unlock` themselves.

Setting the real FS_IMMUTABLE_FL flag needs CAP_LINUX_IMMUTABLE (root) -- confirmed live in this
session (`chattr +i` as uid 1000: "Operation not permitted"), same disclosed limit as every other
root-only syscall in this card. This script therefore does what CYBERED's own B-1 probe did for
the reader race ("modelled kernel, real fds"): it monkeypatches get_immutable/set_immutable (the
two functions that talk to the kernel ioctl) with an in-process simulated flag store keyed by the
fd's real path (via /proc/self/fd/<n>, Linux-only, fine for this fleet), and os.fchown/os.fchmod
with recorders -- everything ELSE (open_no_follow's real O_NOFOLLOW, the real symlink refusal,
the real fstat-based idempotency/precondition logic in do_lock_or_unlock) runs UNCHANGED, on real
files, with real file descriptors. Only the two root-only primitives are simulated.

No subprocess: this calls do_lock_or_unlock directly so a SystemExit from die() is catchable and
inspectable, which `python3 lock.py ...; echo $?` from bash cannot distinguish from a crash.
"""
import contextlib
import importlib.util
import io
import os
import stat
import sys
import tempfile
import unittest

HERE = os.path.dirname(os.path.abspath(__file__))
spec = importlib.util.spec_from_file_location("lock_fd", os.path.join(HERE, "egress-allowlist-os-lock-fd.py"))
lock_fd = importlib.util.module_from_spec(spec)
spec.loader.exec_module(lock_fd)

MYUID = os.getuid()
MYGID = os.getgid()


def _path_of_fd(fd):
    return os.readlink(f"/proc/self/fd/{fd}")


class SimulatedKernel:
    """Patches get_immutable/set_immutable with an in-process flag store, and fchown/fchmod with
    recorders, for the duration of a `with` block. Raises PermissionError from the recorders
    exactly where the real kernel would (immutable inode -- metadata of an immutable inode cannot
    change, root included), so the pre-clear-first ordering in do_lock_or_unlock is genuinely
    exercised, not just read."""

    def __init__(self):
        self.immutable = {}
        self.chown_calls = []
        self.chmod_calls = []
        self._orig = {}

    def _get_immutable(self, fd):
        return self.immutable.get(_path_of_fd(fd), False)

    def _set_immutable(self, fd, value):
        self.immutable[_path_of_fd(fd)] = value

    def _fchown(self, fd, uid, gid):
        if self.immutable.get(_path_of_fd(fd), False):
            raise PermissionError(1, "Operation not permitted (simulated: immutable)")
        self.chown_calls.append((_path_of_fd(fd), uid, gid))

    def _fchmod(self, fd, mode):
        if self.immutable.get(_path_of_fd(fd), False):
            raise PermissionError(1, "Operation not permitted (simulated: immutable)")
        self.chmod_calls.append((_path_of_fd(fd), mode))

    def __enter__(self):
        self._orig = {
            "get_immutable": lock_fd.get_immutable,
            "set_immutable": lock_fd.set_immutable,
            "fchown": os.fchown,
            "fchmod": os.fchmod,
        }
        lock_fd.get_immutable = self._get_immutable
        lock_fd.set_immutable = self._set_immutable
        os.fchown = self._fchown
        os.fchmod = self._fchmod
        return self

    def __exit__(self, *exc):
        lock_fd.get_immutable = self._orig["get_immutable"]
        lock_fd.set_immutable = self._orig["set_immutable"]
        os.fchown = self._orig["fchown"]
        os.fchmod = self._orig["fchmod"]


def run(action, kind, path, uid, gid, mode, expected_uid):
    """Calls do_lock_or_unlock directly; returns (exit_code_or_None, stdout, stderr)."""
    out, err = io.StringIO(), io.StringIO()
    code = None
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            lock_fd.do_lock_or_unlock(action, kind, path, uid, gid, mode, expected_uid)
        except SystemExit as e:
            code = e.code
    return code, out.getvalue(), err.getvalue()


def run_check(preview_action, kind, path, uid, gid, mode, expected_uid):
    """Calls do_check directly; returns (exit_code_or_None, stdout, stderr). Never mutates."""
    out, err = io.StringIO(), io.StringIO()
    code = None
    with contextlib.redirect_stdout(out), contextlib.redirect_stderr(err):
        try:
            lock_fd.do_check(preview_action, kind, path, uid, gid, mode, expected_uid)
        except SystemExit as e:
            code = e.code
    return code, out.getvalue(), err.getvalue()


class PreClearOrdering(unittest.TestCase):
    """B-3: the second `lock` on an inode that is ALREADY immutable, with its mode DRIFTED away
    from the target (so the no-op shortcut does not fire), must clear-then-mutate-then-reset --
    not die on the first fchown with a simulated EPERM. This is QA FAIL 40643's exact bug,
    reproduced with the simulated kernel instead of a real one."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.f = os.path.join(self.tmp, "target.json")
        with open(self.f, "w") as fh:
            fh.write("{}")
        os.chmod(self.f, 0o664)

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp)

    def test_second_lock_on_drifted_immutable_inode_clears_first(self):
        with SimulatedKernel() as k:
            # First lock: not yet immutable, mode 0664 != target 0640 -- real mutation.
            code, out, err = run("lock", "file", self.f, MYUID, MYGID, 0o640, MYUID)
            self.assertIsNone(code, err)
            self.assertTrue(k.immutable[self.f])
            self.assertIn((self.f, MYUID, MYGID), k.chown_calls)
            # Simulate drift: something changed the mode WHILE the inode stayed immutable (the
            # exact QA FAIL 40643 precondition -- a second `lock` must still succeed).
            k.chown_calls.clear()
            k.chmod_calls.clear()
            os.chmod(self.f, 0o640)  # already matches target bits at the os level; drift the SIM state instead
            # Force a mismatch the no-op shortcut cannot swallow: flip the simulated immutable
            # flag off behind the helper's back is not representative, so instead drift GID via
            # a state the helper will see through fstat -- simplest: change mode on disk.
            os.chmod(self.f, 0o600)
            code, out, err = run("lock", "file", self.f, MYUID, MYGID, 0o640, MYUID)
            self.assertIsNone(code, f"second lock on a drifted, still-immutable inode must succeed: {err}")
            self.assertTrue(k.immutable[self.f], "immutable bit must be RESET after the mutation")
            self.assertIn((self.f, 0o640), k.chmod_calls, "the mode drift must actually be corrected")

    def test_without_the_pre_clear_step_the_same_sequence_dies(self):
        """Negative control, proving the simulated kernel's EPERM is load-bearing: calling
        fchmod directly on an inode the SimulatedKernel marks immutable, WITHOUT going through
        do_lock_or_unlock's clear-first logic, must raise -- otherwise this whole test class is
        vacuous (guards-that-pin-behaviour step 8: assert the mutant you're defending against
        would actually be caught)."""
        with SimulatedKernel() as k:
            fd = os.open(self.f, os.O_RDONLY)
            try:
                k.immutable[_path_of_fd(fd)] = True
                with self.assertRaises(PermissionError):
                    os.fchmod(fd, 0o600)
            finally:
                os.close(fd)


class SymlinkRefusalOnMutation(unittest.TestCase):
    """B-3: the round-2 selftest only drove `status` through a symlink. `lock` and `unlock`
    themselves must refuse exactly the same way -- open_no_follow is shared code, but a shared
    helper losing its O_NOFOLLOW call is exactly the kind of change this class exists to catch,
    and nothing pinned `lock`/`unlock` specifically before this round."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.target = os.path.join(self.tmp, "real.json")
        with open(self.target, "w") as fh:
            fh.write("{}")
        self.link = os.path.join(self.tmp, "link.json")
        os.symlink(self.target, self.link)
        self.realdir = os.path.join(self.tmp, "realdir")
        os.mkdir(self.realdir)
        self.linkdir = os.path.join(self.tmp, "linkdir")
        os.symlink(self.realdir, self.linkdir)

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp)

    def test_lock_refuses_a_symlinked_file_target(self):
        code, _, err = run("lock", "file", self.link, MYUID, MYGID, 0o640, MYUID)
        self.assertEqual(code, 1, err)

    def test_unlock_refuses_a_symlinked_file_target(self):
        code, _, err = run("unlock", "file", self.link, MYUID, MYGID, 0o664, MYUID)
        self.assertEqual(code, 1, err)

    def test_lock_refuses_a_symlinked_directory_target(self):
        code, _, err = run("lock", "dir", self.linkdir, MYUID, MYGID, 0o750, MYUID)
        self.assertEqual(code, 1, err)

    def test_unlock_refuses_a_symlinked_directory_target(self):
        code, _, err = run("unlock", "dir", self.linkdir, MYUID, MYGID, 0o700, MYUID)
        self.assertEqual(code, 1, err)


class OwnerPrecondition(unittest.TestCase):
    """B-4: lock/unlock refuse a target that is neither already in the target state (the no-op
    path) nor owned by the stated expected-current-uid -- a foreign owner (half-applied drift,
    or an inode that is not what the caller thinks it is) must not be silently forced."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.f = os.path.join(self.tmp, "target.json")
        with open(self.f, "w") as fh:
            fh.write("{}")
        os.chmod(self.f, 0o664)  # MYUID-owned, not the lock target (0640) -- forces past the no-op

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp)

    def test_lock_refuses_when_current_owner_is_not_the_stated_expected_uid(self):
        with SimulatedKernel():
            # File is owned by MYUID; caller (wrongly) states it expects uid 4242 beforehand.
            code, _, err = run("lock", "file", self.f, MYUID, MYGID, 0o640, 4242)
            self.assertEqual(code, 1, err)
            self.assertIn("expected 4242", err)

    def test_lock_proceeds_when_current_owner_matches_the_stated_expected_uid(self):
        with SimulatedKernel() as k:
            code, _, err = run("lock", "file", self.f, MYUID, MYGID, 0o640, MYUID)
            self.assertIsNone(code, err)
            self.assertIn((self.f, 0o640), k.chmod_calls)

    def test_hard_linked_target_is_refused_even_though_it_matches_the_expected_owner(self):
        link2 = os.path.join(self.tmp, "hardlink.json")
        os.link(self.f, link2)
        with SimulatedKernel():
            code, _, err = run("lock", "file", self.f, MYUID, MYGID, 0o640, MYUID)
            self.assertEqual(code, 1, err)
            self.assertIn("hard links", err)


class CheckPreflight(unittest.TestCase):
    """F-R3-3 (cybersec2 GO 40765, card c793fc28): do_check previews a lock/unlock call WITHOUT
    mutating -- egress-allowlist-os-lock.sh's preflight() runs it over every target before any
    real mutation, so a planted hard link or unexpected owner on target N is caught before
    target 1..N-1 have already been locked/unlocked and left the store half-applied. Every
    assertion here also proves no mutation happened (mtime/mode/content unchanged), since
    do_check sharing a bug with do_lock_or_unlock that still mutates would defeat the whole
    point of a read-only preflight."""

    def setUp(self):
        self.tmp = tempfile.mkdtemp()
        self.f = os.path.join(self.tmp, "target.json")
        with open(self.f, "w") as fh:
            fh.write("{}")
        os.chmod(self.f, 0o664)

    def tearDown(self):
        import shutil
        shutil.rmtree(self.tmp)

    def _unchanged(self):
        st = os.stat(self.f)
        self.assertEqual(stat.S_IMODE(st.st_mode), 0o664, "check must never mutate the target's mode")
        self.assertEqual(st.st_uid, MYUID, "check must never mutate the target's owner")

    def test_check_lock_on_a_mismatched_but_otherwise_normal_target_reports_ok_check_no_mutation(self):
        code, out, err = run_check("lock", "file", self.f, MYUID, MYGID, 0o640, MYUID)
        self.assertIsNone(code, err)
        self.assertIn("OK check", out)
        self._unchanged()

    def test_check_lock_on_an_already_correct_target_reports_ok_noop(self):
        # "Already correct" for lock means owner+mode+immutable ALL already match -- the real
        # immutable bit needs root to set, so this borrows PreClearOrdering's SimulatedKernel.
        os.chmod(self.f, 0o640)
        with SimulatedKernel() as k:
            k.immutable[self.f] = True
            code, out, err = run_check("lock", "file", self.f, MYUID, MYGID, 0o640, MYUID)
            self.assertIsNone(code, err)
            self.assertIn("OK noop", out)
            self.assertEqual(k.chown_calls, [], "a no-op check must never record a mutation call")
            self.assertEqual(k.chmod_calls, [], "a no-op check must never record a mutation call")
        self.assertEqual(stat.S_IMODE(os.stat(self.f).st_mode), 0o640, "check must never mutate the target")

    def test_check_refuses_a_symlinked_target(self):
        link = os.path.join(self.tmp, "link.json")
        os.symlink(self.f, link)
        code, _, err = run_check("lock", "file", link, MYUID, MYGID, 0o640, MYUID)
        self.assertEqual(code, 1, err)
        self._unchanged()

    def test_check_refuses_a_hard_linked_target(self):
        link2 = os.path.join(self.tmp, "hardlink.json")
        os.link(self.f, link2)
        code, _, err = run_check("lock", "file", self.f, MYUID, MYGID, 0o640, MYUID)
        self.assertEqual(code, 1, err)
        self.assertIn("hard links", err)
        self._unchanged()

    def test_check_refuses_an_unexpected_owner(self):
        code, _, err = run_check("lock", "file", self.f, MYUID, MYGID, 0o640, 4242)
        self.assertEqual(code, 1, err)
        self.assertIn("expected 4242", err)
        self._unchanged()

    def test_check_never_mutates_even_when_it_would_have_proceeded(self):
        """Direct proof do_check takes no mutating branch at all: fchown/fchmod/the immutable
        ioctl are monkeypatched to raise, and a check that would have been a real mutation under
        do_lock_or_unlock must still succeed cleanly."""
        orig = {"fchown": os.fchown, "fchmod": os.fchmod, "set_immutable": lock_fd.set_immutable}

        def _boom(*a, **kw):
            raise AssertionError("do_check must never call this")

        os.fchown = _boom
        os.fchmod = _boom
        lock_fd.set_immutable = _boom
        try:
            code, out, err = run_check("lock", "file", self.f, MYUID, MYGID, 0o640, MYUID)
        finally:
            os.fchown = orig["fchown"]
            os.fchmod = orig["fchmod"]
            lock_fd.set_immutable = orig["set_immutable"]
        self.assertIsNone(code, err)
        self.assertIn("OK check", out)


if __name__ == "__main__":
    # Card 4d923262 round-3 follow-up: plain unittest.main() prints a bare "OK"/"FAILED" summary,
    # which matches none of store-selftests-all-run.test.ts's OK_SHAPES -- the shape that style
    # recognizes (store/freellm-catalog-sync.selftest.sh) is the same "PASS=N FAIL=0" line, so
    # this follows it rather than inventing a new one.
    _runner = unittest.TextTestRunner(verbosity=2)
    _suite = unittest.defaultTestLoader.loadTestsFromModule(sys.modules[__name__])
    _result = _runner.run(_suite)
    _failed = len(_result.failures) + len(_result.errors)
    _passed = _result.testsRun - _failed
    print(f"PASS={_passed} FAIL={_failed}")
    sys.exit(0 if _failed == 0 else 1)
