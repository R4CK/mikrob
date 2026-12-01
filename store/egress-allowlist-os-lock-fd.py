#!/usr/bin/env python3
"""Fd-based, symlink-safe lock/unlock primitive for egress-allowlist-os-lock.sh (card 4d923262).

MikroB Fix-Direction item 1 (verdict 40646), following CYBERSEC NO-GO 40641/40648 (F-1) and
CYBERED NO-GO 40644 (B-1): the bash script's first version tested `[ -e ]`/`[ -d ]` and then
called chown/chmod/chattr on the PATH again -- both chown(2) and chmod(2) follow symlinks, so an
agent that swaps the target for a symlink before Peti's `sudo ... apply` (or `rollback`) ends up
with chown/chmod run against whatever the link points to. In rollback that is `chown neon:neon`
on the link's target, i.e. an ownership grant on an arbitrary root-owned file -- a measured
privilege-escalation primitive (cybersec2 comment 40641 F-1, CYBERED comment 40644 B-1(b)).

This script closes that class structurally: it opens the target ONCE with O_NOFOLLOW (the kernel
refuses outright, ELOOP, if the path is a symlink at open time), fstat()s the resulting FILE
DESCRIPTOR to confirm it is a regular file or directory as expected, and performs every later
mutation (fchown, fchmod, the FS_IOC_*FLAGS ioctl for the immutable bit) through that SAME fd --
never by re-opening or re-resolving the path. A rename-and-replace race after this process has
already opened the fd cannot redirect fchown/fchmod/the ioctl: they operate on the inode the fd
refers to, by definition, regardless of what the path now names.

Usage (never run directly by an agent -- see egress-allowlist-os-lock.sh, which is the only
caller and which itself refuses to run without root unless --dry-run):

    egress-allowlist-os-lock-fd.py lock   <file|dir> <path> <uid> <gid> <mode-octal>
    egress-allowlist-os-lock-fd.py unlock <file|dir> <path> <uid> <gid> <mode-octal>
    egress-allowlist-os-lock-fd.py status <file|dir> <path>

`lock` clears any existing immutable bit first (best effort), sets owner/mode, then sets the
immutable bit. `unlock` clears the immutable bit first, then sets owner/mode. Both are
idempotent: if the target already has the exact owner/mode/immutable state the action asks for,
nothing is changed and "OK noop" is printed (QA FAIL 40643 / CYBERSEC NO-GO 40648 D3: a second
`lock` on an already-immutable inode must not die on fchown with EPERM, which is what the first
version's plain `chown` did under `set -e`).

The FS_IOC_GETFLAGS/FS_IOC_SETFLAGS ioctl numbers and FS_IMMUTABLE_FL below are stable, long-
standing Linux kernel ABI constants (defined in <linux/fs.h> since the early 2.x kernel series;
the same values e2fsprogs' own chattr(1) uses) -- not guessed. The actual root-only syscalls
(fchown to uid 0, the immutable-flag ioctl) could not be exercised live by the author: no agent
in this fleet has sudo, by design (see the card). What WAS exercised live, without root: the
symlink-refusal path (O_NOFOLLOW raising ELOOP), the type-mismatch refusal, and fchmod/fchown on
a self-owned file to a mode/gid the test's own uid is allowed to set.
"""
import fcntl
import os
import stat
import struct
import sys

FS_IOC_GETFLAGS = 0x80086601
FS_IOC_SETFLAGS = 0x40086602
FS_IMMUTABLE_FL = 0x00000010


def die(msg):
    print(f"FAIL {msg}", file=sys.stderr)
    sys.exit(1)


def open_no_follow(path, is_dir):
    flags = os.O_RDONLY | os.O_NOFOLLOW
    if is_dir:
        flags |= os.O_DIRECTORY
    try:
        fd = os.open(path, flags)
    except OSError as e:
        die(f"open {path}: {e}")
    st = os.fstat(fd)
    if is_dir and not stat.S_ISDIR(st.st_mode):
        os.close(fd)
        die(f"{path}: not a directory")
    if not is_dir and not stat.S_ISREG(st.st_mode):
        os.close(fd)
        die(f"{path}: not a regular file")
    # Round 3, B-4 (CYBERED NO-GO 40728, non-blocking but cheap on the fd we already hold): a
    # target with more than one hard link is shared with a path this script never validated --
    # mutating it through this fd would also mutate whatever that other link names. O_NOFOLLOW
    # only refuses a symlink at the FINAL path component; it says nothing about link count.
    if not is_dir and st.st_nlink != 1:
        os.close(fd)
        die(f"{path}: has {st.st_nlink} hard links, refusing (expected exactly 1)")
    return fd, st


def get_immutable(fd):
    buf = fcntl.ioctl(fd, FS_IOC_GETFLAGS, struct.pack("l", 0))
    return bool(struct.unpack("l", buf)[0] & FS_IMMUTABLE_FL)


def set_immutable(fd, value):
    buf = fcntl.ioctl(fd, FS_IOC_GETFLAGS, struct.pack("l", 0))
    flags = struct.unpack("l", buf)[0]
    flags = (flags | FS_IMMUTABLE_FL) if value else (flags & ~FS_IMMUTABLE_FL)
    fcntl.ioctl(fd, FS_IOC_SETFLAGS, struct.pack("l", flags))


def do_status(kind, path):
    fd, st = open_no_follow(path, kind == "dir")
    try:
        immutable = get_immutable(fd)
    finally:
        os.close(fd)
    print(f"OK uid={st.st_uid} gid={st.st_gid} mode={oct(stat.S_IMODE(st.st_mode))} immutable={immutable}")


def _check_preconditions(action, path, fd, st, uid, gid, mode, expected_uid):
    """Returns True when `path` is already in the desired no-op state (nothing to mutate), False
    when it needs mutating and has passed the owner precondition below. Calls die() (never
    returns) when the owner precondition fails. Shared by do_lock_or_unlock (which then mutates)
    and do_check (F-R3-3: a read-only preflight pass over EVERY target before any of them is
    mutated, so a planted hard link or unexpected owner on a LATER target in the list is caught
    before an EARLIER target has already been locked/unlocked -- see egress-allowlist-os-lock.sh's
    preflight() for why a mid-run abort left the store half-applied)."""
    already_immutable = get_immutable(fd)
    already_right_owner = st.st_uid == uid and st.st_gid == gid
    already_right_mode = stat.S_IMODE(st.st_mode) == mode
    target_immutable = action == "lock"
    if already_immutable == target_immutable and already_right_owner and already_right_mode:
        return True
    # Round 3, B-4 (CYBERED NO-GO 40728): the caller states who OUGHT to own this target
    # before the mutation (the agent uid before `lock`, uid 0 -- already-locked -- before
    # `unlock`). Checked on the OPENED descriptor's own fstat, so this is still the one
    # atomic open+fstat this helper already performs, not a second path-based check. A
    # target that is neither the expected pre-state NOR the already-matching no-op case
    # above is unexpected drift (a foreign uid, a half-applied prior run under a different
    # owner) and must not be silently mutated into the requested state.
    if st.st_uid != expected_uid:
        die(f"{path}: owned by uid {st.st_uid}, expected {expected_uid} before {action} -- refusing to mutate an unexpected owner")
    return False


def do_check(action, kind, path, uid, gid, mode, expected_uid):
    """F-R3-3 (cybersec2 GO 40765): read-only precondition check -- open_no_follow already
    refuses a symlink or a file with more than one hard link; this adds the SAME owner/no-op
    check do_lock_or_unlock would make, without mutating anything. Exits non-zero (via die) on
    the first target that would be refused, exactly as the real mutation would."""
    fd, st = open_no_follow(path, kind == "dir")
    try:
        if _check_preconditions(action, path, fd, st, uid, gid, mode, expected_uid):
            print(f"OK noop {path}")
        else:
            print(f"OK check {path}")
    finally:
        os.close(fd)


def do_lock_or_unlock(action, kind, path, uid, gid, mode, expected_uid):
    fd, st = open_no_follow(path, kind == "dir")
    try:
        if _check_preconditions(action, path, fd, st, uid, gid, mode, expected_uid):
            print(f"OK noop {path}")
            return
        already_immutable = get_immutable(fd)
        target_immutable = action == "lock"
        try:
            if already_immutable:
                set_immutable(fd, False)  # metadata of an immutable inode cannot change, root included
            os.fchown(fd, uid, gid)
            os.fchmod(fd, mode)
            if target_immutable:
                set_immutable(fd, True)
        except PermissionError as e:
            die(f"{path}: {e} -- this script must run as root (see egress-allowlist-os-lock.sh)")
        print(f"OK {action}ed {path}")
    finally:
        os.close(fd)


def main(argv):
    if len(argv) < 2:
        die("usage: lock|unlock <file|dir> <path> <uid> <gid> <mode-octal> <expected-current-uid> | "
            "check <lock|unlock> <file|dir> <path> <uid> <gid> <mode-octal> <expected-current-uid> | "
            "status <file|dir> <path>")
    action = argv[1]

    # F-R3-3 (cybersec2 GO 40765): `check` previews a lock/unlock call without mutating anything,
    # so egress-allowlist-os-lock.sh's preflight() can run it over EVERY target before any real
    # lock/unlock touches the first one. Own arg shape (the previewed action comes right after
    # "check", everything else lines up with lock/unlock's own shape) -- the lock/unlock shape
    # below is UNCHANGED so no existing caller needs updating.
    if action == "check":
        if len(argv) != 9:
            die("usage: check <lock|unlock> <file|dir> <path> <uid> <gid> <mode-octal> <expected-current-uid>")
        preview_action, kind, path, uid_s, gid_s, mode_s, expected_uid_s = argv[2], argv[3], argv[4], argv[5], argv[6], argv[7], argv[8]
        if preview_action not in ("lock", "unlock"):
            die("check's own action argument must be 'lock' or 'unlock'")
        if kind not in ("file", "dir"):
            die("kind must be 'file' or 'dir'")
        try:
            uid, gid, mode, expected_uid = int(uid_s), int(gid_s), int(mode_s, 8), int(expected_uid_s)
        except ValueError:
            die("uid/gid/expected-current-uid must be decimal, mode must be octal")
        do_check(preview_action, kind, path, uid, gid, mode, expected_uid)
        return

    if len(argv) < 3:
        die("usage: lock|unlock|status <file|dir> <path> [<uid> <gid> <mode-octal> <expected-current-uid>]")
    kind = argv[2]
    if kind not in ("file", "dir"):
        die("kind must be 'file' or 'dir'")
    if action == "status":
        if len(argv) != 4:
            die("usage: status <file|dir> <path>")
        do_status(kind, argv[3])
        return
    if action not in ("lock", "unlock"):
        die("action must be 'lock', 'unlock', 'check' or 'status'")
    if len(argv) != 8:
        die("usage: lock|unlock <file|dir> <path> <uid> <gid> <mode-octal> <expected-current-uid>")
    path, uid_s, gid_s, mode_s, expected_uid_s = argv[3], argv[4], argv[5], argv[6], argv[7]
    try:
        uid, gid, mode, expected_uid = int(uid_s), int(gid_s), int(mode_s, 8), int(expected_uid_s)
    except ValueError:
        die("uid/gid/expected-current-uid must be decimal, mode must be octal")
    do_lock_or_unlock(action, kind, path, uid, gid, mode, expected_uid)


if __name__ == "__main__":
    main(sys.argv)
