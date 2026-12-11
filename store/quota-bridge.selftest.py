#!/usr/bin/env python3
"""
quota-bridge.selftest.py -- does the recovery probe stay suppressed only when it is SAFE to?
(card cd7376ed)

WHAT PETI REPORTED: during a quota outage the Ghost handover message and the "MikroB is back"
message alternated every few minutes. One loop, not two bugs -- the recovery test is
`banner AND heartbeat-stale`, the heartbeat counts as fresh for 12 minutes, so one scheduled task
touching that file flips mikrob_down() to false, the loop announces recovery, resets the notified
flag, immediately re-detects the outage and announces the handover again. Two messages per flap,
no information in either.

THE ASYMMETRY THIS FILE DEFENDS, and the reason the cases are ordered the way they are:

  Suppressing the probe TOO LITTLE costs a message. That is the bug being fixed, and it is
  annoying rather than dangerous.

  Suppressing it TOO MUCH costs the real orchestrator: a Ghost latched on after MikroB is back
  holds the Telegram getUpdates slot, so Peti talks to a 7B model believing it is MikroB. Every
  case below where the answer is "probe" exists to make that outcome impossible on bad state --
  a missing file, unparseable JSON, a missing or non-numeric deadline, a deadline in the past, or
  one so far out it cannot belong to this outage.

So: exactly ONE input shape suppresses the probe (a numeric deadline, in the future, beyond the
window, within the trusted horizon). Everything else probes.
"""
import importlib.util
import json
import os
import signal
import sys
import tempfile
import time
from pathlib import Path

HERE = Path(__file__).resolve().parent
PASS = 0
FAIL = 0


def ok(name):
    global PASS
    PASS += 1
    print(f"  ok   {name}")


def bad(name, detail=""):
    global FAIL
    FAIL += 1
    print(f"  FAIL {name}\n     {detail}")


def load_module():
    spec = importlib.util.spec_from_file_location("quota_bridge", HERE / "quota-bridge.py")
    mod = importlib.util.module_from_spec(spec)
    spec.loader.exec_module(mod)
    return mod


def main() -> int:
    print("quota-bridge selftest")
    try:
        m = load_module()
    except Exception as exc:  # noqa: BLE001 -- the selftest must report, not crash
        print(f"  FAIL could not import quota-bridge.py: {type(exc).__name__}: {exc}")
        print("\nselftest: 0 passed, 1 failed")
        return 1

    NOW = 1_800_000_000.0
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        cd = td / "countdown.json"
        m.COUNTDOWN_FILE = str(cd)

        def write(obj):
            cd.write_text(json.dumps(obj), encoding="utf-8")

        # --- the one suppressing shape -------------------------------------------------------
        write({"deadline": NOW + 3600})          # an hour out: well past the window, well inside trust
        if m.recovery_probe_due(NOW) is False:
            ok("a known deadline an hour out SUPPRESSES the probe (this is the fix)")
        else:
            bad("a known deadline an hour out suppresses the probe", "still probing")

        # --- everything else must probe ------------------------------------------------------
        if cd.exists():
            cd.unlink()
        if m.recovery_probe_due(NOW) is True:
            ok("no countdown file -> probe (today's behaviour preserved)")
        else:
            bad("no countdown file -> probe")

        cd.write_text("{not json", encoding="utf-8")
        if m.recovery_probe_due(NOW) is True:
            ok("unparseable countdown -> probe, never silence")
        else:
            bad("unparseable countdown -> probe")

        write({"note": "no deadline key here"})
        if m.recovery_probe_due(NOW) is True:
            ok("countdown without a deadline field -> probe")
        else:
            bad("countdown without a deadline field -> probe")

        write({"deadline": "2026-09-10T12:00:00Z"})   # a string, not epoch
        if m.recovery_probe_due(NOW) is True:
            ok("a non-numeric deadline -> probe (no string/number comparison crash)")
        else:
            bad("a non-numeric deadline -> probe")

        write({"deadline": NOW - 60})
        if m.recovery_probe_due(NOW) is True:
            ok("a deadline already past -> probe (the reset may have happened)")
        else:
            bad("a deadline already past -> probe")

        # The boundary, stated as a value rather than left implicit: at exactly the window edge the
        # probe runs. Off-by-one here would silence the last 3 minutes, which is the one stretch
        # where recovery is most likely.
        write({"deadline": NOW + m.RECOVERY_PROBE_WINDOW_SEC})
        if m.recovery_probe_due(NOW) is True:
            ok("exactly at the probe window edge -> probe")
        else:
            bad("exactly at the probe window edge -> probe")

        write({"deadline": NOW + m.RECOVERY_PROBE_WINDOW_SEC + 1})
        if m.recovery_probe_due(NOW) is False:
            ok("one second beyond the window -> suppressed (the boundary is where it is claimed)")
        else:
            bad("one second beyond the window -> suppressed")

        # A quota window is 5h05m; anything past the trusted horizon is stale or corrupt state, and
        # trusting it would hold the Ghost latched for hours.
        write({"deadline": NOW + m.COUNTDOWN_MAX_TRUSTED_SEC + 1})
        if m.recovery_probe_due(NOW) is True:
            ok("an implausibly distant deadline -> probe, not hours of silence")
        else:
            bad("an implausibly distant deadline -> probe")

        # MUST NOT RAISE. This function runs inside outage_loop's only exit path, so an exception
        # does not degrade to "probe anyway" -- it kills the loop holding Peti's channel and leaves
        # the Ghost dead mid-outage with the getUpdates slot claimed. Shapes JSON permits but the
        # arithmetic does not: a list, an object, null.
        for shape in ([1, 2], {"x": 1}, None):
            write({"deadline": shape})
            try:
                got = m.recovery_probe_due(NOW)
            except Exception as exc:  # noqa: BLE001
                bad(f"a {type(shape).__name__} deadline must not raise", f"{type(exc).__name__}: {exc}")
                break
            if got is not True:
                bad(f"a {type(shape).__name__} deadline -> probe", f"got {got}")
                break
        else:
            ok("list / object / null deadlines probe instead of raising (the loop survives)")

        # THE CASE THAT REACHES THE OUTER except, and the reason it is not decoration. Every shape
        # above is caught by an inner guard, so none of them proves the broad handler does anything
        # -- mutation testing showed exactly that: replacing `except Exception` with a narrower one
        # left the suite green. A file whose JSON ROOT is not an object is different: json.load()
        # succeeds, and `.get("deadline")` then raises AttributeError before any guard sees it.
        # That is a real state (a truncated or half-written file), and it must probe, not kill the
        # loop.
        cd.write_text("[1, 2, 3]", encoding="utf-8")
        try:
            got = m.recovery_probe_due(NOW)
        except Exception as exc:  # noqa: BLE001
            bad("a non-object JSON root must not raise", f"{type(exc).__name__}: {exc}")
        else:
            if got is True:
                ok("a non-object JSON root probes instead of raising (reaches the outer handler)")
            else:
                bad("a non-object JSON root -> probe", f"got {got}")

        # NOT ASSERTED, deliberately: the `isinstance(deadline, bool)` rejection in the source has
        # no observable effect. `True - now` is a large negative remaining, which lands on the same
        # `probe` answer the rejection produces, so a test for it passes with or without the guard
        # (mutation-verified). The guard stays for honest arithmetic; this suite does not claim to
        # prove it, because a case that passes either way proves nothing.

        # --- card 7c2f9564: weekly-limit banner-derived deadline (no countdown file at all) -----
        #
        # ROOT CAUSE (Peti 12486, measured 2026-10-27 20:40): quota-check.sh writes the countdown
        # file as a SCHEDULED TASK running INSIDE mikrob-channels -- the very session a weekly
        # limit freezes -- so for a weekly stop it never gets the chance to write one. The "no file
        # -> probe every pass" branch above is exactly the flapping Peti saw. Fix: when the file is
        # absent, parse the deadline straight off the live banner text this process can always read
        # itself, instead of probing blind.
        #
        # Real captured forms (MikroB's cross-session message, grepped from Claude Code transcripts,
        # not a paraphrase -- separator is U+00B7, not a hyphen):
        if cd.exists():
            cd.unlink()

        import datetime
        from zoneinfo import ZoneInfo

        BP = ZoneInfo("Europe/Budapest")
        UTC = ZoneInfo("UTC")

        # Form: "resets <Mon D>, <time> (<tz>)" -- date with no year, same year as now.
        now_a = datetime.datetime(2026, 11, 11, 10, 0, 0, tzinfo=BP).timestamp()
        text_a = "You've hit your weekly limit · resets Nov 15, 3pm (Europe/Budapest)"
        expect_a = datetime.datetime(2026, 11, 15, 15, 0, 0, tzinfo=BP).timestamp()
        got_a = m.parse_banner_reset_epoch(text_a, now=now_a)
        if got_a == expect_a:
            ok("parse_banner_reset_epoch: 'Mon D, Npm (Zone)' form, no year")
        else:
            bad("parse_banner_reset_epoch: dated form", f"expected {expect_a}, got {got_a}")

        # Form: "resets <time> (<tz>)" -- no date at all (reset is later today).
        text_b = "You've hit your weekly limit · resets 3pm (Europe/Budapest)"
        expect_b = datetime.datetime(2026, 11, 11, 15, 0, 0, tzinfo=BP).timestamp()
        got_b = m.parse_banner_reset_epoch(text_b, now=now_a)
        if got_b == expect_b:
            ok("parse_banner_reset_epoch: no-date form resolves to later today")
        else:
            bad("parse_banner_reset_epoch: no-date form", f"expected {expect_b}, got {got_b}")

        # Same no-date form, but the stated time has ALREADY passed today -> stays today, in the
        # past (Cybersec MEDIUM-1, 7c2f9564: rolling a just-passed no-date time to "tomorrow" made
        # recovery_probe_due treat a deadline that just passed as ~24h away, silencing the probe
        # exactly when it matters most. This is the sole caller's only use of the no-date form, so
        # "stays in the past" (never rolls forward) is correct, not merely less wrong).
        text_b2 = "You've hit your weekly limit · resets 9am (Europe/Budapest)"
        expect_b2 = datetime.datetime(2026, 11, 11, 9, 0, 0, tzinfo=BP).timestamp()
        got_b2 = m.parse_banner_reset_epoch(text_b2, now=now_a)
        if got_b2 == expect_b2:
            ok("parse_banner_reset_epoch: no-date form already past today stays today (no rollover)")
        else:
            bad("parse_banner_reset_epoch: no-date already-past form", f"expected {expect_b2}, got {got_b2}")

        # Form: tz is UTC, not only a named zone -- and crosses the UTC/Budapest offset. Picked
        # still-ahead-in-UTC so this exercises tz handling only, independent of the no-date
        # past/future branch covered separately by text_b/text_b2 above.
        text_c = "You've hit your session limit · resets 11pm (UTC)"
        expect_c = datetime.datetime(2026, 11, 11, 23, 0, 0, tzinfo=UTC).timestamp()
        got_c = m.parse_banner_reset_epoch(text_c, now=now_a)
        if got_c == expect_c:
            ok("parse_banner_reset_epoch: 'resets 12am (UTC)' form, tz is UTC")
        else:
            bad("parse_banner_reset_epoch: UTC form", f"expected {expect_c}, got {got_c}")

        text_d = "You've hit your session limit · resets 10pm (Europe/Budapest)"
        expect_d = datetime.datetime(2026, 11, 11, 22, 0, 0, tzinfo=BP).timestamp()
        got_d = m.parse_banner_reset_epoch(text_d, now=now_a)
        if got_d == expect_d:
            ok("parse_banner_reset_epoch: 'resets 10pm (Zone)' form")
        else:
            bad("parse_banner_reset_epoch: 10pm form", f"expected {expect_d}, got {got_d}")

        # Year rollover: no year in the banner, and the stated month/day is already far behind
        # "now" this year -> must roll into next year (Dec -> Jan), not silently land 11 months ago.
        now_year = datetime.datetime(2026, 12, 28, 10, 0, 0, tzinfo=BP).timestamp()
        text_year = "You've hit your weekly limit · resets Jan 2, 3pm (Europe/Budapest)"
        expect_year = datetime.datetime(2027, 1, 2, 15, 0, 0, tzinfo=BP).timestamp()
        got_year = m.parse_banner_reset_epoch(text_year, now=now_year)
        if got_year == expect_year:
            ok("parse_banner_reset_epoch: Dec -> Jan year rollover (no year in banner)")
        else:
            bad("parse_banner_reset_epoch: year rollover", f"expected {expect_year}, got {got_year}")

        # Forms with NO reset clause at all -- a known limit with nothing to wait for. Must return
        # None (same fail-safe direction as "unparseable": every caller probes on None), and must
        # NOT be confused with a parseable-but-already-past deadline.
        text_e = "You've reached your weekly limit for Opus."
        if m.parse_banner_reset_epoch(text_e, now=now_a) is None:
            ok("parse_banner_reset_epoch: model-scoped limit (no reset clause) -> None")
        else:
            bad("parse_banner_reset_epoch: model-scoped limit should be None",
                m.parse_banner_reset_epoch(text_e, now=now_a))

        text_f = ("You've hit your monthly spend limit · raise it at "
                   "https://claude.ai/settings/usage?from=cc_cli_limit_message")
        if m.parse_banner_reset_epoch(text_f, now=now_a) is None:
            ok("parse_banner_reset_epoch: monthly spend limit (no reset clause) -> None")
        else:
            bad("parse_banner_reset_epoch: monthly spend limit should be None",
                m.parse_banner_reset_epoch(text_f, now=now_a))

        # Genuinely unparseable: a reset clause whose timezone is not a real zone.
        text_g = "resets 3pm (Mars/OlympusMons)"
        if m.parse_banner_reset_epoch(text_g, now=now_a) is None:
            ok("parse_banner_reset_epoch: unrecognised timezone -> None (fail-safe)")
        else:
            bad("parse_banner_reset_epoch: bad tz should be None",
                m.parse_banner_reset_epoch(text_g, now=now_a))

        # --- recovery_probe_due(): the no-file branch now falls back to the banner, with a
        # minimum-gap throttle (acceptance #2: >= 2h between probes while a weekly deadline is
        # known but far off; acceptance #3: unparseable/no-reset-clause still probes every pass).
        weekly_state = {}
        if m.recovery_probe_due(now_a, state=weekly_state, pane_text=text_a) is True:
            ok("recovery_probe_due: first call with a known far-off weekly deadline PROBES once")
        else:
            bad("recovery_probe_due: first weekly-deadline call should probe", weekly_state)

        soon_after = now_a + 60
        if m.recovery_probe_due(soon_after, state=weekly_state, pane_text=text_a) is False:
            ok("recovery_probe_due: a second call 60s later is SUPPRESSED (no flapping)")
        else:
            bad("recovery_probe_due: 60s-later call should be suppressed", weekly_state)

        gap = weekly_state.get("banner_probe_at")
        if m.WEEKLY_PROBE_INTERVAL_SEC >= 2 * 3600 and gap == now_a:
            ok("recovery_probe_due: the throttle interval is >= 2h (acceptance #2)")
        else:
            bad("recovery_probe_due: throttle interval/state", (m.WEEKLY_PROBE_INTERVAL_SEC, gap))

        far_later = now_a + m.WEEKLY_PROBE_INTERVAL_SEC + 1
        if m.recovery_probe_due(far_later, state=weekly_state, pane_text=text_a) is True:
            ok("recovery_probe_due: a call >= the throttle interval later PROBES again")
        else:
            bad("recovery_probe_due: call past the interval should probe", weekly_state)

        if m.recovery_probe_due(now_a, state={}, pane_text=text_e) is True:
            ok("recovery_probe_due: no reset clause in the banner -> probe (acceptance #3)")
        else:
            bad("recovery_probe_due: no reset clause should probe")

        if m.recovery_probe_due(now_a, state={}, pane_text=text_g) is True:
            ok("recovery_probe_due: unparseable banner tz -> probe (acceptance #3)")
        else:
            bad("recovery_probe_due: unparseable banner should probe")

        if m.recovery_probe_due(now_a, state=None, pane_text=text_a) is True:
            ok("recovery_probe_due: no state to throttle with -> fail-safe probe")
        else:
            bad("recovery_probe_due: missing state should fail-safe to probe")

        # The near-deadline edge still wins over the throttle: once within RECOVERY_PROBE_WINDOW_SEC
        # of the banner-derived deadline, probe every pass regardless of the last-probed timestamp.
        near_deadline_now = expect_a - m.RECOVERY_PROBE_WINDOW_SEC
        near_state = {"banner_probe_at": near_deadline_now}
        if m.recovery_probe_due(near_deadline_now, state=near_state, pane_text=text_a) is True:
            ok("recovery_probe_due: within the near-deadline window overrides the throttle")
        else:
            bad("recovery_probe_due: near-deadline window should override the throttle")

        # Cybersec MEDIUM-1 (7c2f9564, gate comment 37865): a no-date deadline that just passed
        # must probe immediately, not go quiet for up to WEEKLY_PROBE_INTERVAL_SEC right when the
        # reset is the thing we are waiting for. Regression spec from the gate verdict verbatim:
        # no-date banner, now = deadline + 60s, last banner_probe_at = now - 30s -> expect True.
        text_just_passed = "You've hit your weekly limit · resets 9am (Europe/Budapest)"
        deadline_just_passed = datetime.datetime(2026, 11, 11, 9, 0, 0, tzinfo=BP).timestamp()
        now_just_after = deadline_just_passed + 60
        recent_probe_state = {"banner_probe_at": now_just_after - 30}
        if m.recovery_probe_due(now_just_after, state=recent_probe_state,
                                 pane_text=text_just_passed) is True:
            ok("recovery_probe_due: a no-date deadline that JUST passed probes immediately, "
               "even with a recent banner_probe_at (Cybersec MEDIUM-1)")
        else:
            bad("recovery_probe_due: a just-passed no-date deadline must not be throttled",
                recent_probe_state)

        # Acceptance #4: "Now using usage credits" must never be read as a limit banner in the
        # first place -- LIMIT_RE requires the word "limit", which this phrase does not contain.
        if not m.LIMIT_RE.search("Now using usage credits"):
            ok("'Now using usage credits' is not matched by LIMIT_RE (no Ghost takeover, acc. #4)")
        else:
            bad("'Now using usage credits' must not match LIMIT_RE")

    # --- _telegram_state_dir: TELEGRAM_STATE_DIR is trusted only under the marveen checkout
    # (card 01dea2f0, Cybersec: this dir also gates access.json, the pairing allowlist) ------
    with tempfile.TemporaryDirectory() as fake_marveen_parent:
        fake_marveen = Path(fake_marveen_parent) / "marveen"
        fake_marveen.mkdir()
        old_marveen, old_env = m.MARVEEN, os.environ.get("TELEGRAM_STATE_DIR")
        m.MARVEEN = str(fake_marveen)
        try:
            inside = fake_marveen / "some" / "nested" / "dir"
            inside.mkdir(parents=True)
            os.environ["TELEGRAM_STATE_DIR"] = str(inside)
            if m._telegram_state_dir() == str(inside):
                ok("a real subdirectory of the marveen checkout is trusted as-is")
            else:
                bad("a subdirectory of marveen should be trusted", m._telegram_state_dir())

            os.environ["TELEGRAM_STATE_DIR"] = str(fake_marveen)
            if m._telegram_state_dir() == str(fake_marveen):
                ok("the marveen checkout root itself is trusted (exact-match edge)")
            else:
                bad("the marveen root itself should be trusted", m._telegram_state_dir())

            outside = Path(fake_marveen_parent) / "elsewhere"
            outside.mkdir()
            os.environ["TELEGRAM_STATE_DIR"] = str(outside)
            got = m._telegram_state_dir()
            if got != str(outside):
                ok("a directory outside the marveen checkout is ignored, not trusted")
            else:
                bad("a directory outside marveen must not be trusted", got)

            # THE PREFIX-STRING TRAP: "marveen-evil" starts with "marveen" as a bare string,
            # but is a SIBLING directory, not a subdirectory -- a naive .startswith(MARVEEN)
            # would wrongly trust it. This is why the check requires the os.sep boundary.
            sibling = Path(fake_marveen_parent) / (fake_marveen.name + "-evil")
            sibling.mkdir()
            os.environ["TELEGRAM_STATE_DIR"] = str(sibling)
            got = m._telegram_state_dir()
            if got != str(sibling):
                ok("a sibling dir sharing the checkout name as a string prefix is rejected")
            else:
                bad("a same-prefix sibling directory must not be trusted", got)

            # A symlink escaping the checkout must be caught by realpath, not the raw string.
            escape_target = Path(fake_marveen_parent) / "outside-target"
            escape_target.mkdir()
            escape_link = fake_marveen / "escape-link"
            escape_link.symlink_to(escape_target, target_is_directory=True)
            os.environ["TELEGRAM_STATE_DIR"] = str(escape_link)
            got = m._telegram_state_dir()
            if got != str(escape_link):
                ok("a symlink resolving outside the checkout is rejected, not trusted by its raw path")
            else:
                bad("a symlink escaping the checkout must not be trusted", got)

            # Card e3d14be9 (Cybersec F1 LOW, TOCTOU): an in-checkout symlink is accepted at
            # validation time (realpath resolves inside), then re-pointed outside BEFORE a later
            # consumer opens access.json through the returned path. If the function returned the
            # raw env string, that later open would follow the symlink's NEW target and leak an
            # attacker-controlled access.json -- measured by Cybersec directly (allowFrom flipped
            # to ['ATTACKER']). Pinning the invariant the fix establishes: the returned value has
            # already been resolved, so it carries no symlink component left to retarget.
            flip_target_inside = fake_marveen / "legit-target"
            flip_target_inside.mkdir()
            flip_link = fake_marveen / "flip-link"
            flip_link.symlink_to(flip_target_inside, target_is_directory=True)
            os.environ["TELEGRAM_STATE_DIR"] = str(flip_link)
            accepted = m._telegram_state_dir()
            if accepted == str(flip_target_inside):
                ok("an in-checkout symlink is accepted AND returned already-resolved (no symlink component)")
            else:
                bad("an in-checkout symlink must be accepted and returned resolved", accepted)
            # Re-point the SAME link outside the checkout, as if an attacker flipped it after
            # validation -- the value already returned above must not change retroactively (it is
            # a plain string, not re-read), and calling the function again must now correctly
            # reject it (the escape case above already proves the re-validation path).
            flip_link.unlink()
            flip_link.symlink_to(escape_target, target_is_directory=True)
            if accepted == str(flip_target_inside):
                ok("the already-returned resolved path is unaffected by retargeting the symlink afterwards")
            else:
                bad("a previously returned resolved path must stay stable", accepted)
        finally:
            m.MARVEEN = old_marveen
            if old_env is None:
                os.environ.pop("TELEGRAM_STATE_DIR", None)
            else:
                os.environ["TELEGRAM_STATE_DIR"] = old_env

    # --- card 612058c2: session-outage marker + Ghost runner start/stop -----------------------
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        marker = td / "mikrob-session-outage.json"
        old_marker = m.SESSION_OUTAGE_FILE
        m.SESSION_OUTAGE_FILE = str(marker)
        try:
            m.mark_session_outage()
            first_doc = json.loads(marker.read_text()) if marker.exists() else {}
            if marker.exists() and first_doc.get("active") is True:
                ok("mark_session_outage() writes an active:true marker")
            else:
                bad("mark_session_outage() should write active:true", marker.read_text() if marker.exists() else "<missing>")

            # H2 (WhiteHat2 NO-GO, delta-gate @c5e5ec28): a heartbeat field must be present and
            # fresh -- this is what readSessionOutageActive() now checks for staleness.
            if isinstance(first_doc.get("heartbeat"), (int, float)) and abs(first_doc["heartbeat"] - time.time()) < 5:
                ok("mark_session_outage() writes a fresh heartbeat field")
            else:
                bad("mark_session_outage() should write a fresh numeric heartbeat", repr(first_doc.get("heartbeat")))

            # H2: a REFRESH (second call) must advance heartbeat but preserve the ORIGINAL `since`
            # -- the acceptance criterion is "stays fresh while alive", not "restarts the clock".
            time.sleep(0.05)
            m.mark_session_outage()
            second_doc = json.loads(marker.read_text())
            if second_doc.get("since") == first_doc.get("since") and second_doc.get("heartbeat", 0) > first_doc.get("heartbeat", 0):
                ok("mark_session_outage() refresh advances heartbeat but preserves the original since")
            else:
                bad("mark_session_outage() refresh should preserve since and advance heartbeat",
                    f"first={first_doc}, second={second_doc}")

            m.clear_session_outage()
            if not marker.exists():
                ok("clear_session_outage() removes the marker")
            else:
                bad("clear_session_outage() should remove the marker")

            # Must not raise when the marker is already gone (recovery can race a manual cleanup).
            try:
                m.clear_session_outage()
                ok("clear_session_outage() is a no-op (not a crash) when already absent")
            except Exception as exc:  # noqa: BLE001
                bad("clear_session_outage() must not raise on a missing marker", f"{type(exc).__name__}: {exc}")

            # Write failures (e.g. an unwritable directory) must not raise either -- this runs
            # inside outage_loop, same fail-safe posture as recovery_probe_due above.
            m.SESSION_OUTAGE_FILE = str(td / "no" / "such" / "dir" / "marker.json")
            try:
                m.mark_session_outage()
                ok("mark_session_outage() does not raise when the path is unwritable")
            except Exception as exc:  # noqa: BLE001
                bad("mark_session_outage() must not raise on a write failure", f"{type(exc).__name__}: {exc}")
        finally:
            m.SESSION_OUTAGE_FILE = old_marker

        old_runner = m.GHOST_RUNNER_SCRIPT
        try:
            # A real, short-lived script: confirms start_ghost_runner() returns a live Popen handle
            # and stop_ghost_runner() actually terminates it rather than leaking the process.
            runner = td / "fake-runner.sh"
            runner.write_text("#!/bin/bash\ntrap 'exit 0' TERM\nwhile true; do sleep 0.05; done\n")
            runner.chmod(0o755)
            m.GHOST_RUNNER_SCRIPT = str(runner)
            proc = m.start_ghost_runner()
            if proc is not None and proc.poll() is None:
                ok("start_ghost_runner() returns a live process handle")
            else:
                bad("start_ghost_runner() should return a live process", repr(proc))
            if proc is not None:
                m.stop_ghost_runner(proc)
                try:
                    proc.wait(timeout=5)
                    if proc.poll() is not None:
                        ok("stop_ghost_runner() actually terminates the process (acceptance: exit stops the runner)")
                    else:
                        bad("stop_ghost_runner() should terminate the process")
                except Exception as exc:  # noqa: BLE001
                    bad("stop_ghost_runner() left the process unreaped", f"{type(exc).__name__}: {exc}")

            # A missing/non-executable script must not raise -- best-effort, Ghost's own Telegram
            # loop must survive it.
            m.GHOST_RUNNER_SCRIPT = str(td / "does-not-exist.sh")
            try:
                got = m.start_ghost_runner()
                if got is None:
                    ok("start_ghost_runner() fails soft (returns None) when the script is missing")
                else:
                    bad("start_ghost_runner() should return None on a missing script", repr(got))
            except Exception as exc:  # noqa: BLE001
                bad("start_ghost_runner() must not raise on a missing script", f"{type(exc).__name__}: {exc}")

            # stop_ghost_runner(None) -- the no-start-happened case -- must be a safe no-op.
            try:
                m.stop_ghost_runner(None)
                ok("stop_ghost_runner(None) is a safe no-op")
            except Exception as exc:  # noqa: BLE001
                bad("stop_ghost_runner(None) must not raise", f"{type(exc).__name__}: {exc}")

            # M1 (WhiteHat2 NO-GO, delta-gate @c5e5ec28): a fake runner that spawns a CHILD
            # process (mirrors the real script's `node dist/gemini-orchestrator-draft*.js` step,
            # still running when the runner itself is asked to stop) -- stop_ghost_runner() must
            # reach that orphaned child too, not just the runner's own top-level PID.
            orphan_marker = td / "orphan.pid"
            child_runner = td / "spawns-child.sh"
            child_runner.write_text(
                "#!/bin/bash\n"
                "sleep 60 &\n"
                f"echo $! > {orphan_marker}\n"
                "trap 'exit 0' TERM\n"
                "while true; do sleep 0.05; done\n"
            )
            child_runner.chmod(0o755)
            m.GHOST_RUNNER_SCRIPT = str(child_runner)
            proc = m.start_ghost_runner()
            child_pid = None
            if proc is not None:
                for _ in range(50):  # wait for the child to actually spawn and record its pid
                    if orphan_marker.exists() and orphan_marker.read_text().strip():
                        child_pid = int(orphan_marker.read_text().strip())
                        break
                    time.sleep(0.05)
            if child_pid is None:
                bad("M1 setup: the fake runner never recorded its spawned child's pid")
            else:
                m.stop_ghost_runner(proc)
                time.sleep(0.3)
                try:
                    os.kill(child_pid, 0)  # raises ProcessLookupError if the pid is gone
                    bad("stop_ghost_runner() left an orphaned child process running (M1)")
                except ProcessLookupError:
                    ok("stop_ghost_runner() also reaps a child the runner spawned (M1, process-group kill)")
        finally:
            m.GHOST_RUNNER_SCRIPT = old_runner

    # --- F-RH-V4 (RedHat NO-GO/GO @c5e5ec28): pin outage_loop()'s try/finally on BOTH exit paths -
    with tempfile.TemporaryDirectory() as td:
        td = Path(td)
        old = {
            "allowed_chats": m.allowed_chats, "mark_session_outage": m.mark_session_outage,
            "start_ghost_runner": m.start_ghost_runner, "stop_ghost_runner": m.stop_ghost_runner,
            "request_ghost_stop": m.request_ghost_stop, "wait_for_ghost_exit": m.wait_for_ghost_exit,
            "clear_session_outage": m.clear_session_outage, "send": m.send,
            "save_state": m.save_state, "recovery_probe_due": m.recovery_probe_due,
            "mikrob_down": m.mikrob_down,
        }
        calls = {"start": 0, "stop": 0, "clear": 0}
        m.allowed_chats = lambda: {"1"}
        m.mark_session_outage = lambda: None
        m.start_ghost_runner = lambda: (calls.__setitem__("start", calls["start"] + 1), "FAKE_PROC")[1]
        m.stop_ghost_runner = lambda proc: calls.__setitem__("stop", calls["stop"] + 1)
        # H1 (Cybersec NO-GO @f859c361b): the finally block now asks nicely first
        # (request_ghost_stop) and only calls stop_ghost_runner as a fallback once
        # wait_for_ghost_exit reports the process did NOT exit on its own -- forced False here so
        # this pin (which only cares that the cleanup pipeline ran exactly once per exit path)
        # keeps exercising the hard-kill call it already counted on. "FAKE_PROC" is a plain string,
        # not a real Popen, so wait_for_ghost_exit must never be left unmocked here (it would try
        # "FAKE_PROC".poll() and crash).
        m.request_ghost_stop = lambda: None
        m.wait_for_ghost_exit = lambda proc, max_wait_sec=600: False
        m.clear_session_outage = lambda: calls.__setitem__("clear", calls["clear"] + 1)
        m.send = lambda token, chat_id, text: None
        m.save_state = lambda s: None
        try:
            # Path A: the normal "MikroB recovered" return. SWITCHBACK-HYSTERESIS-V1 means a
            # single clear probe no longer returns on the first iteration by itself (that is the
            # whole point of card 7f112c2f, pinned elsewhere by the M2 wiring test above) -- here
            # confirm_switchback is force-mocked to True so THIS pin (the cleanup pipeline runs
            # exactly once on the return path) stays isolated from that hysteresis behaviour.
            old_confirm_a = m.quota_switchback.confirm_switchback
            m.quota_switchback.confirm_switchback = lambda *a, **kw: True
            m.recovery_probe_due = lambda now=None, **kw: True
            m.mikrob_down = lambda: False
            try:
                m.outage_loop("fake-token", {"offset": 0, "notified_outage": False})
            finally:
                m.quota_switchback.confirm_switchback = old_confirm_a
            if calls["start"] == 1 and calls["stop"] == 1 and calls["clear"] == 1:
                ok("outage_loop()'s return path calls start/stop/clear exactly once each (F-RH-V4)")
            else:
                bad("outage_loop()'s return path should call start/stop/clear exactly once each", calls)

            # Path B: an exception INSIDE the loop (recovery_probe_due raises) must still run the
            # finally -- this is the acceptance criterion ("kilepeskor a runner leall") on its
            # OTHER exit path, which nothing exercised before this case.
            calls["start"] = calls["stop"] = calls["clear"] = 0

            def _boom(now=None, **kw):
                raise RuntimeError("boom")

            m.recovery_probe_due = _boom
            m.mikrob_down = lambda: False
            raised = None
            try:
                m.outage_loop("fake-token", {"offset": 0, "notified_outage": False})
            except RuntimeError as exc:
                raised = exc
            if raised is not None and calls["start"] == 1 and calls["stop"] == 1 and calls["clear"] == 1:
                ok("outage_loop()'s exception path ALSO calls start/stop/clear via finally (F-RH-V4)")
            else:
                bad("outage_loop()'s exception path should still call start/stop/clear via finally",
                    f"raised={raised!r}, calls={calls}")
        finally:
            for name, fn in old.items():
                setattr(m, name, fn)

    # --- F1 (WhiteHat GO, card 612058c2 Teendo @6b9f61eb, comment 19967): outage_loop()'s
    # --- PER-ITERATION heartbeat refresh was never pinned -- every case above either stubbed
    # --- mark_session_outage() to a no-op (so removing the per-loop call left them all green) or
    # --- never drove a second iteration at all. Here mikrob_down() answers True once (still down,
    # --- falls through to the tg_api call and the per-iteration refresh) then False (recovered,
    # --- returns on the SECOND iteration) -- so a correct implementation calls
    # --- mark_session_outage() at least twice: once at entry, once in the loop body. -----------
    old2 = {
        "allowed_chats": m.allowed_chats, "mark_session_outage": m.mark_session_outage,
        "start_ghost_runner": m.start_ghost_runner, "stop_ghost_runner": m.stop_ghost_runner,
        "request_ghost_stop": m.request_ghost_stop, "wait_for_ghost_exit": m.wait_for_ghost_exit,
        "clear_session_outage": m.clear_session_outage, "send": m.send,
        "save_state": m.save_state, "recovery_probe_due": m.recovery_probe_due,
        "mikrob_down": m.mikrob_down, "tg_api": m.tg_api,
    }
    mark_calls = {"n": 0}
    down_calls = {"n": 0}
    m.allowed_chats = lambda: {"1"}
    m.mark_session_outage = lambda: mark_calls.__setitem__("n", mark_calls["n"] + 1)
    m.start_ghost_runner = lambda: "FAKE_PROC"
    m.stop_ghost_runner = lambda proc: None
    m.request_ghost_stop = lambda: None
    m.wait_for_ghost_exit = lambda proc, max_wait_sec=600: True
    m.clear_session_outage = lambda: None
    m.send = lambda token, chat_id, text: None
    m.save_state = lambda s: None
    m.recovery_probe_due = lambda now=None, **kw: True
    m.tg_api = lambda *a, **kw: {"ok": True, "result": []}

    def _mikrob_down_once_then_recovered():
        down_calls["n"] += 1
        return down_calls["n"] == 1

    m.mikrob_down = _mikrob_down_once_then_recovered
    # SWITCHBACK-HYSTERESIS-V1 means a single clear probe no longer confirms by itself (real
    # wall-clock probes recorded microseconds apart across fast loop iterations would NEVER
    # satisfy minGapSec, so the unmocked real function would spin forever here) -- this test is
    # about the per-iteration heartbeat refresh, not the hysteresis rule (pinned elsewhere), so
    # confirm_switchback is mocked back to the pre-hysteresis "latest probe decides" shape.
    old_confirm_f1 = m.quota_switchback.confirm_switchback
    m.quota_switchback.confirm_switchback = lambda probe_log, *a, **kw: bool(probe_log) and probe_log[-1]["ok"]
    try:
        m.outage_loop("fake-token", {"offset": 0, "notified_outage": False})
        if mark_calls["n"] >= 2:
            ok("outage_loop() refreshes the heartbeat at entry AND at least once per loop "
               "iteration (F1)")
        else:
            bad("outage_loop() should call mark_session_outage() at entry and per iteration",
                f"mark_session_outage called {mark_calls['n']} time(s)")
    finally:
        m.quota_switchback.confirm_switchback = old_confirm_f1
        for name, fn in old2.items():
            setattr(m, name, fn)

    # --- Y1 (RedHat GO, card 612058c2 Teendo @6b9f61eb, comment 19993): the F1 case above only
    # --- drives the SUCCESS branch of tg_api (always {"ok": True}), so it never catches a bug on
    # --- the error/409 branch -- the pre-fix code's heartbeat refresh sat AFTER the message loop,
    # --- past the error branch's `continue`, so a getUpdates failure skipped the refresh entirely.
    # --- Here tg_api always answers {"ok": False, "error_code": 409} and mikrob_down() answers True
    # --- once then False, so outage_loop() runs exactly one failing iteration before recovering --
    # --- a correct implementation still calls mark_session_outage() at least twice (entry + that
    # --- one failing iteration), a buggy one (refresh only after a successful getUpdates) only once.
    old3 = {
        "allowed_chats": m.allowed_chats, "mark_session_outage": m.mark_session_outage,
        "start_ghost_runner": m.start_ghost_runner, "stop_ghost_runner": m.stop_ghost_runner,
        "request_ghost_stop": m.request_ghost_stop, "wait_for_ghost_exit": m.wait_for_ghost_exit,
        "clear_session_outage": m.clear_session_outage, "send": m.send,
        "save_state": m.save_state, "recovery_probe_due": m.recovery_probe_due,
        "mikrob_down": m.mikrob_down, "tg_api": m.tg_api, "kill_pid_holder": m.kill_pid_holder,
        "time": m.time,
    }
    mark_calls3 = {"n": 0}
    down_calls3 = {"n": 0}
    m.allowed_chats = lambda: {"1"}
    m.mark_session_outage = lambda: mark_calls3.__setitem__("n", mark_calls3["n"] + 1)
    m.start_ghost_runner = lambda: "FAKE_PROC"
    m.stop_ghost_runner = lambda proc: None
    m.request_ghost_stop = lambda: None
    m.wait_for_ghost_exit = lambda proc, max_wait_sec=600: True
    m.clear_session_outage = lambda: None
    m.send = lambda token, chat_id, text: None
    m.save_state = lambda s: None
    m.recovery_probe_due = lambda now=None, **kw: True
    m.tg_api = lambda *a, **kw: {"ok": False, "error_code": 409}
    m.kill_pid_holder = lambda: None

    class _NoSleepTime:
        def __getattr__(self, name):
            return (lambda *a, **kw: None) if name == "sleep" else getattr(time, name)

    m.time = _NoSleepTime()

    def _mikrob_down_once_then_recovered3():
        down_calls3["n"] += 1
        return down_calls3["n"] == 1

    m.mikrob_down = _mikrob_down_once_then_recovered3
    # Same hysteresis-vs-isolated-pin reasoning as the F1 case above.
    old_confirm_y1 = m.quota_switchback.confirm_switchback
    m.quota_switchback.confirm_switchback = lambda probe_log, *a, **kw: bool(probe_log) and probe_log[-1]["ok"]
    try:
        m.outage_loop("fake-token", {"offset": 0, "notified_outage": False})
        if mark_calls3["n"] >= 2:
            ok("outage_loop() refreshes the heartbeat on the error/409 getUpdates branch too (Y1)")
        else:
            bad("outage_loop() should refresh the heartbeat even when getUpdates fails",
                f"mark_session_outage called {mark_calls3['n']} time(s)")
    finally:
        m.quota_switchback.confirm_switchback = old_confirm_y1
        for name, fn in old3.items():
            setattr(m, name, fn)

    # --- M2 (Cybersec NO-GO @f859c361b): confirm_switchback's WIRING inside outage_loop was
    # --- unpinned -- replacing the call with `True` passed 17/17 before, because nothing drove
    # --- outage_loop() through a real recovery check and watched what it did BEFORE returning.
    # --- Here mikrob_down() answers False (healthy) from the first iteration and
    # --- recovery_probe_due() answers True always; the default hysteresis config requires 2
    # --- confirmProbes, so correct wiring must NOT relinquish on the very first check -- it must
    # --- fall through to at least one tg_api call. A `True`-replaced wiring returns before ever
    # --- reaching tg_api, so tg_api never gets called 3 times and _StopTest is never raised.
    class _StopTest(Exception):
        pass

    old4 = {
        "allowed_chats": m.allowed_chats, "mark_session_outage": m.mark_session_outage,
        "start_ghost_runner": m.start_ghost_runner, "request_ghost_stop": m.request_ghost_stop,
        "wait_for_ghost_exit": m.wait_for_ghost_exit, "stop_ghost_runner": m.stop_ghost_runner,
        "clear_session_outage": m.clear_session_outage, "send": m.send,
        "save_state": m.save_state, "recovery_probe_due": m.recovery_probe_due,
        "mikrob_down": m.mikrob_down, "tg_api": m.tg_api,
    }
    tg_calls4 = {"n": 0}

    def _tg_api4(*a, **kw):
        tg_calls4["n"] += 1
        if tg_calls4["n"] >= 3:
            raise _StopTest()
        return {"ok": True, "result": []}

    m.allowed_chats = lambda: {"1"}
    m.mark_session_outage = lambda: None
    m.start_ghost_runner = lambda: "FAKE_PROC"
    m.request_ghost_stop = lambda: None
    m.wait_for_ghost_exit = lambda proc, max_wait_sec=600: True
    m.stop_ghost_runner = lambda proc: None
    m.clear_session_outage = lambda: None
    m.send = lambda token, chat_id, text: None
    m.save_state = lambda s: None
    m.recovery_probe_due = lambda now=None, **kw: True
    m.mikrob_down = lambda: False
    m.tg_api = _tg_api4
    try:
        try:
            m.outage_loop("fake-token", {"offset": 0, "notified_outage": False})
            bad("M2: outage_loop() should not relinquish after a single clear probe "
                "(confirm_switchback wiring unpinned)")
        except _StopTest:
            ok("M2: outage_loop() requires more than one clear probe before relinquishing "
               "(confirm_switchback wiring pinned)")
    finally:
        for name, fn in old4.items():
            setattr(m, name, fn)

    # --- H1 fix wiring (Cybersec NO-GO @f859c361b): outage_loop()'s finally must ask the runner
    # --- to stop (request_ghost_stop), then wait for it to actually exit (wait_for_ghost_exit) --
    # --- and only fall back to the hard kill (stop_ghost_runner) when the wait times out. Pin
    # --- both branches so "ignore the wait, always/never kill" mutants go red -- this is exactly
    # --- the wiring whose absence let the superseded "leave_running" path go unnoticed at 17/17.
    old5 = {
        "allowed_chats": m.allowed_chats, "mark_session_outage": m.mark_session_outage,
        "start_ghost_runner": m.start_ghost_runner, "request_ghost_stop": m.request_ghost_stop,
        "wait_for_ghost_exit": m.wait_for_ghost_exit, "stop_ghost_runner": m.stop_ghost_runner,
        "clear_session_outage": m.clear_session_outage, "send": m.send,
        "save_state": m.save_state, "recovery_probe_due": m.recovery_probe_due,
        "mikrob_down": m.mikrob_down,
    }
    calls5 = {"request": 0, "wait": 0, "kill": 0}
    old_confirm = m.quota_switchback.confirm_switchback
    m.allowed_chats = lambda: {"1"}
    m.mark_session_outage = lambda: None
    m.start_ghost_runner = lambda: "FAKE_PROC"
    m.clear_session_outage = lambda: None
    m.send = lambda token, chat_id, text: None
    m.save_state = lambda s: None
    m.recovery_probe_due = lambda now=None, **kw: True
    m.mikrob_down = lambda: False
    m.request_ghost_stop = lambda: calls5.__setitem__("request", calls5["request"] + 1)
    m.stop_ghost_runner = lambda proc: calls5.__setitem__("kill", calls5["kill"] + 1)
    m.quota_switchback.confirm_switchback = lambda *a, **kw: True  # force the return path
    try:
        # Case A: the runner exits on its own -> no hard kill needed.
        m.wait_for_ghost_exit = lambda proc, max_wait_sec=600: (
            calls5.__setitem__("wait", calls5["wait"] + 1), True)[1]
        m.outage_loop("fake-token", {"offset": 0, "notified_outage": False})
        if calls5["request"] == 1 and calls5["wait"] == 1 and calls5["kill"] == 0:
            ok("H1: runner exits on its own -> request_ghost_stop + wait, no hard kill (clean exit)")
        else:
            bad("H1: clean exit should call request_ghost_stop + wait_for_ghost_exit and skip the "
                "hard kill", calls5)

        # Case B: the runner does NOT exit within the wait -> must fall back to the hard kill, so
        # nothing is EVER left running unmanaged (the exact regression H1 reported).
        calls5["request"] = calls5["wait"] = calls5["kill"] = 0
        m.wait_for_ghost_exit = lambda proc, max_wait_sec=600: (
            calls5.__setitem__("wait", calls5["wait"] + 1), False)[1]
        m.outage_loop("fake-token", {"offset": 0, "notified_outage": False})
        if calls5["request"] == 1 and calls5["wait"] == 1 and calls5["kill"] == 1:
            ok("H1: runner still alive after the wait -> hard-killed as a fallback (never left "
               "running unmanaged)")
        else:
            bad("H1: a runner that never exits on its own must still be hard-killed", calls5)
    finally:
        m.quota_switchback.confirm_switchback = old_confirm
        for name, fn in old5.items():
            setattr(m, name, fn)

    # --- F1 (WhiteHat GO, comment 19967): main() must actually REGISTER the SIGTERM handler, not
    # --- just have a handler that behaves correctly if called directly (the F-RH-V3 cases below
    # --- test the handler's own body, not whether main() ever wires it up) -- and the startup
    # --- clear_session_outage() must run when NOT re-entering outage phase, but must NOT run when
    # --- phase is already "outage" (a live outage marker must survive a restart that re-enters the
    # --- SAME outage, per H2's own docstring). -------------------------------------------------
    old3 = {
        "read_token": m.read_token, "load_state": m.load_state, "kill_pid_holder": m.kill_pid_holder,
        "save_state": m.save_state, "outage_loop": m.outage_loop,
        "clear_session_outage": m.clear_session_outage,
    }
    orig_sigterm_handler = signal.getsignal(signal.SIGTERM)
    orig_argv = m.sys.argv
    clear_calls = {"n": 0}
    m.read_token = lambda: "fake-token"
    m.kill_pid_holder = lambda: None
    m.save_state = lambda s: None
    m.outage_loop = lambda token, state: None
    m.clear_session_outage = lambda: clear_calls.__setitem__("n", clear_calls["n"] + 1)
    m.sys.argv = ["quota-bridge.py", "--force-outage"]
    try:
        m.load_state = lambda: {"phase": "healthy", "offset": 0, "notified_outage": False}
        m.main()
        registered = signal.getsignal(signal.SIGTERM) is m._handle_sigterm
        if registered and clear_calls["n"] == 1:
            ok("main() registers _handle_sigterm for SIGTERM, and clears a stale marker on a "
               "non-outage startup (F1)")
        else:
            bad("main() should register SIGTERM and clear the marker when phase != outage",
                f"registered={registered}, clear_calls={clear_calls['n']}")

        clear_calls["n"] = 0
        m.load_state = lambda: {"phase": "outage", "offset": 0, "notified_outage": False}
        m.main()
        if clear_calls["n"] == 0:
            ok("main() does NOT clear the marker on startup when phase is already outage (F1)")
        else:
            bad("main() should not clear the marker when re-entering the same outage",
                f"clear_calls={clear_calls['n']}")
    finally:
        signal.signal(signal.SIGTERM, orig_sigterm_handler)
        m.sys.argv = orig_argv
        for name, fn in old3.items():
            setattr(m, name, fn)

    # --- F-RH-V3 (RedHat NO-GO/GO @c5e5ec28): the SIGTERM handler itself, directly -----------
    old_stop, old_clear, old_exit = m.stop_ghost_runner, m.clear_session_outage, m.sys.exit
    sigterm_calls = {"stop_arg": "unset", "clear": 0, "exit_code": None}
    m.stop_ghost_runner = lambda proc: sigterm_calls.__setitem__("stop_arg", proc)
    m.clear_session_outage = lambda: sigterm_calls.__setitem__("clear", sigterm_calls["clear"] + 1)

    class _FakeExit(BaseException):
        pass

    def _fake_exit(code=0):
        sigterm_calls["exit_code"] = code
        raise _FakeExit()

    m.sys.exit = _fake_exit
    m._active_ghost_runner = "SOME_PROC"
    try:
        try:
            m._handle_sigterm(signal.SIGTERM, None)
        except _FakeExit:
            pass
        if sigterm_calls["stop_arg"] == "SOME_PROC" and sigterm_calls["clear"] == 1 and sigterm_calls["exit_code"] == 0:
            ok("_handle_sigterm() stops the active runner, clears the marker, exits 0 (F-RH-V3)")
        else:
            bad("_handle_sigterm() should stop the active runner, clear the marker, exit 0", sigterm_calls)

        # A stop_ghost_runner that THROWS must not prevent clear_session_outage from still running
        # -- the marker is the more important half to clean up (H2's own staleness check is only a
        # backstop, this handler is the fast path).
        sigterm_calls["clear"] = 0
        sigterm_calls["exit_code"] = None

        def _stop_throws(proc):
            raise RuntimeError("stop failed")

        m.stop_ghost_runner = _stop_throws
        try:
            m._handle_sigterm(signal.SIGTERM, None)
        except _FakeExit:
            pass
        if sigterm_calls["clear"] == 1 and sigterm_calls["exit_code"] == 0:
            ok("_handle_sigterm() still clears the marker and exits even if stop_ghost_runner raises")
        else:
            bad("_handle_sigterm() should still clear the marker and exit if stop_ghost_runner raises", sigterm_calls)
    finally:
        m.stop_ghost_runner, m.clear_session_outage, m.sys.exit = old_stop, old_clear, old_exit
        m._active_ghost_runner = None

    # --- ENTRY-SIDE HYSTERESIS wiring (card f490ae53): record_outage_probe() + should_declare_
    # --- outage() are the two pure-ish helpers main()'s loop calls each tick; kill_pid_holder()
    # --- must be reachable ONLY when should_declare_outage() is True. Driven directly (no infinite
    # --- loop, no network) -- the pure confirm_outage() math itself is pinned in
    # --- quota-switchback.selftest.py; this pins that quota-bridge.py's OWN wiring calls it and
    # --- gates kill_pid_holder() on it, which is what the real flap (quota-bridge.log 21:52:31
    # --- kill -> 21:52:35 recover, repeated many times on 2026-11-18 and 2026-11-14) needs fixed.
    old_kill = m.kill_pid_holder
    kill_calls = {"n": 0}
    m.kill_pid_holder = lambda: kill_calls.__setitem__("n", kill_calls["n"] + 1)
    try:
        # Replay the exact flap shape: down, then up 4s later. should_declare_outage() must say
        # False, and -- the acceptance criterion requirement -- kill_pid_holder() (and therefore
        # the bot.pid overwrite inside it) must never be reached for this state.
        state = {"phase": "healthy", "outage_probe_log": []}
        m.record_outage_probe(state, down=True, now=3_000_000.0)
        m.record_outage_probe(state, down=False, now=3_000_000.0 + 4)
        declared = m.should_declare_outage(state, confirm_probes=2, min_gap_sec=45)
        if declared is False:
            ok("should_declare_outage() rejects the 4s flap (card f490ae53 replay)")
        else:
            bad("should_declare_outage() should reject the 4s flap", declared)
        if kill_calls["n"] == 0:
            ok("kill_pid_holder() is never called for a state the hysteresis rejects "
               "(no bot.pid overwrite on an aborted takeover)")
        else:
            bad("kill_pid_holder() must not be called when should_declare_outage() is False",
                kill_calls)

        # Positive control: a genuinely sustained outage (two down readings >=45s apart, nothing
        # healthy between them) must still confirm and reach kill_pid_holder() -- the fix must not
        # make a real outage unreachable.
        kill_calls["n"] = 0
        state2 = {"phase": "healthy", "outage_probe_log": []}
        m.record_outage_probe(state2, down=True, now=4_000_000.0)
        m.record_outage_probe(state2, down=True, now=4_000_000.0 + 46)
        declared2 = m.should_declare_outage(state2, confirm_probes=2, min_gap_sec=45)
        if declared2 is True:
            ok("should_declare_outage() confirms a sustained outage (>=45s, no healthy reading "
               "between) (positive control)")
        else:
            bad("should_declare_outage() should confirm a genuinely sustained outage", declared2)
        if declared2:
            m.kill_pid_holder()
        if kill_calls["n"] == 1:
            ok("kill_pid_holder() is reachable and called exactly once for a confirmed sustained "
               "outage (fix does not block a real takeover)")
        else:
            bad("kill_pid_holder() should be called once a sustained outage is confirmed",
                kill_calls)
    finally:
        m.kill_pid_holder = old_kill

    # --- B2 fix (Cybersec NO-GO F1 @c5e5ec28-era gate, Cybered NO-GO 33404, QA correction 33446):
    # --- outage_loop()'s recovery branch cleared probe_log/banner_streak/notified_outage but left
    # --- outage_probe_log (the entry-side run) untouched, so a trailing pre-recovery down-run
    # --- survived and let ONE fresh down reading after recovery re-confirm the outage immediately.
    # --- Drive outage_loop() through the real recovery branch and assert outage_probe_log is wiped,
    # --- then replay should_declare_outage() with a single post-recovery down reading.
    old6 = {
        "allowed_chats": m.allowed_chats, "mark_session_outage": m.mark_session_outage,
        "start_ghost_runner": m.start_ghost_runner, "request_ghost_stop": m.request_ghost_stop,
        "wait_for_ghost_exit": m.wait_for_ghost_exit, "stop_ghost_runner": m.stop_ghost_runner,
        "clear_session_outage": m.clear_session_outage, "send": m.send,
        "save_state": m.save_state, "recovery_probe_due": m.recovery_probe_due,
        "mikrob_down": m.mikrob_down,
    }
    old_confirm6 = m.quota_switchback.confirm_switchback
    m.allowed_chats = lambda: {"1"}
    m.mark_session_outage = lambda: None
    m.start_ghost_runner = lambda: "FAKE_PROC"
    m.request_ghost_stop = lambda: None
    m.wait_for_ghost_exit = lambda proc, max_wait_sec=600: True
    m.stop_ghost_runner = lambda proc: None
    m.clear_session_outage = lambda: None
    m.send = lambda token, chat_id, text: None
    m.save_state = lambda s: None
    m.recovery_probe_due = lambda now=None, **kw: True
    m.mikrob_down = lambda: False
    m.quota_switchback.confirm_switchback = lambda *a, **kw: True  # force the recovery branch
    try:
        # Pre-recovery state: a trailing down-run that already spans >= min_gap_sec, as if the
        # outage had almost (or just) been confirmed right before MikroB came back.
        state6 = {
            "offset": 0, "notified_outage": True,
            "outage_probe_log": [{"ok": False, "ts": 5_000_000.0},
                                  {"ok": False, "ts": 5_000_000.0 + 46}],
        }
        m.outage_loop("fake-token", state6)
        if state6.get("outage_probe_log") == []:
            ok("B2: outage_loop() recovery branch clears outage_probe_log (no stale pre-recovery "
               "down-run survives)")
        else:
            bad("B2: outage_loop() recovery branch must clear outage_probe_log",
                state6.get("outage_probe_log"))

        # The acceptance criterion itself: ONE fresh down reading right after this recovery must
        # NOT re-confirm the outage. Before the fix, the stale run above (already >= min_gap_sec)
        # made should_declare_outage() return True on this single reading. WhiteHat LOW 33574: the
        # original version of this assertion placed the fresh reading only 4s after the stale
        # tail (5_000_050 vs 5_000_046), so even WITHOUT the clear, the newest two entries' span
        # (4s) already fails min_gap_sec on its own -- the assertion passed either way, pinning
        # nothing. Placing it 600s later means an un-cleared log (newest two = stale tail + this
        # reading, span 600s >= 45) WOULD wrongly confirm, so clearing is what this now tests.
        m.record_outage_probe(state6, down=True, now=5_000_000.0 + 46 + 600)
        declared6 = m.should_declare_outage(state6, confirm_probes=2, min_gap_sec=45)
        if declared6 is False:
            ok("B2: a single down reading right after recovery does not re-confirm the outage "
               "(stale run was wiped, not just extended)")
        else:
            bad("B2: should_declare_outage() must reject a lone post-recovery down reading",
                declared6)
    finally:
        m.quota_switchback.confirm_switchback = old_confirm6
        for name, fn in old6.items():
            setattr(m, name, fn)

    # --- F1b wiring (Cybersec NO-GO 33392/33574): main() must actually PASS max_age_sec through
    # --- to should_declare_outage(), not just have a correct function sitting unused -- a mutant
    # --- that drops the kwarg at the call site would silently disable the fix in production while
    # --- every other test above (which drives the helpers directly) stays green.
    old7 = {
        "read_token": m.read_token, "load_state": m.load_state, "kill_pid_holder": m.kill_pid_holder,
        "save_state": m.save_state, "outage_loop": m.outage_loop,
        "clear_session_outage": m.clear_session_outage,
        "record_outage_probe": m.record_outage_probe, "mikrob_down": m.mikrob_down,
        "should_declare_outage": m.should_declare_outage,
    }
    orig_argv7 = m.sys.argv

    class _StopTest7(Exception):
        pass

    calls7 = {"max_age_sec": "UNSET (never called)"}
    m.read_token = lambda: "fake-token"
    m.load_state = lambda: {"phase": "healthy", "offset": 0, "notified_outage": False}
    m.kill_pid_holder = lambda: None
    m.save_state = lambda s: None
    m.clear_session_outage = lambda: None
    m.record_outage_probe = lambda state, down, now=None: state
    m.mikrob_down = lambda: True

    def _capture_should_declare(state, confirm_probes, min_gap_sec, max_age_sec=None, now=None):
        calls7["max_age_sec"] = max_age_sec
        raise _StopTest7()

    m.should_declare_outage = _capture_should_declare
    m.sys.argv = ["quota-bridge.py"]
    try:
        try:
            m.main()
            bad("F1b wiring: main() should have reached should_declare_outage() and stopped there",
                "main() returned normally instead")
        except _StopTest7:
            pass
        if calls7["max_age_sec"] == m.OUTAGE_PROBE_MAX_AGE_SEC and calls7["max_age_sec"] is not None:
            ok("F1b wiring: main() calls should_declare_outage() with max_age_sec="
               "OUTAGE_PROBE_MAX_AGE_SEC, not the default None")
        else:
            bad("F1b wiring: main() must pass max_age_sec=OUTAGE_PROBE_MAX_AGE_SEC to "
                "should_declare_outage()", calls7["max_age_sec"])
    finally:
        m.sys.argv = orig_argv7
        for name, fn in old7.items():
            setattr(m, name, fn)

    # --- B3 integration + restart leg + clock-step (Cybered NO-GO 33404/33576 items 3/4/5):
    # --- every test above drives record_outage_probe()/should_declare_outage()/outage_loop()
    # --- directly. Cybered measured that main() ITSELF was unpinned: deleting the
    # --- record_outage_probe() call, or replacing the should_declare_outage() call with a bare
    # --- True, left every selftest above green. This drives the REAL main(), with every side
    # --- effect (state/marker/bot.pid files, kill_pid_holder, outage_loop, mikrob_down, the clock)
    # --- stubbed but the actual loop body, record_outage_probe(), and should_declare_outage()
    # --- running unmodified -- adapted from Cybered's own replay harness
    # --- (agents/cybered/handoff-artifacts/f490ae53/harness_f490_r2.py, offered for reuse).
    old8 = {
        "STATE_FILE": m.STATE_FILE, "SESSION_OUTAGE_FILE": m.SESSION_OUTAGE_FILE,
        "BOT_PID_FILE": m.BOT_PID_FILE, "read_token": m.read_token, "log": m.log,
        "kill_pid_holder": m.kill_pid_holder, "outage_loop": m.outage_loop,
        "mikrob_down": m.mikrob_down, "time": m.time, "clear_session_outage": m.clear_session_outage,
        "send": m.send,
    }
    orig_argv8 = m.sys.argv

    class _StopB3(Exception):
        pass

    class _FakeClock:
        """Only time.sleep() advances the clock -- matching the REAL loop, where the only
        elapsed time between probes comes from main()'s own time.sleep(POLL_HEALTHY_SEC) on the
        not-yet-confirmed branch, or from the outage_loop() stub's own sleep while "in" an
        outage. `jump_after`/`jump_by` apply on the Nth sleep call, modelling an NTP step or a
        resume-from-suspend landing between two polls."""
        def __init__(self, t0, jump_after=None, jump_by=0, max_sleeps=10, on_max=None):
            self.t = t0
            self.sleeps = 0
            self._jump_after, self._jump_by = jump_after, jump_by
            self._max_sleeps, self._on_max = max_sleeps, on_max

        def time(self):
            return self.t

        def sleep(self, n):
            self.t += n
            self.sleeps += 1
            if self._jump_after is not None and self.sleeps == self._jump_after:
                self.t += self._jump_by
            if self.sleeps >= self._max_sleeps:
                self._on_max()

    def _run_real_main(state0, readings, t0=9_000_000.0, jump_after=None, jump_by=0,
                        max_sleeps=10, outage_secs=1):
        """readings: bools consumed one per mikrob_down() probe (True=down); exhausted ->
        further probes read healthy. Stops after max_sleeps time.sleep() calls via _StopB3,
        since main()'s `while True` never exits on its own -- a sleep happens once per loop
        iteration (either the not-yet-confirmed branch's real sleep, or the outage_loop() stub's
        own sleep standing in for the time an outage lasts). Returns dict(kills, outages,
        log_len, final_phase)."""
        with tempfile.TemporaryDirectory(prefix="qb490-b3.") as td2:
            state_path = os.path.join(td2, "state.json")
            with open(state_path, "w") as f:
                json.dump(state0, f)
            m.STATE_FILE = state_path
            m.SESSION_OUTAGE_FILE = os.path.join(td2, "outage.json")
            m.BOT_PID_FILE = os.path.join(td2, "bot.pid")
            m.read_token = lambda: "fake-token"
            m.log = lambda msg: None
            m.clear_session_outage = lambda: None
            rec = {"kills": 0, "outages": 0, "sends": 0}

            def _raise_stop():
                raise _StopB3()

            m.send = lambda token, chat_id, text: rec.__setitem__("sends", rec["sends"] + 1)

            clk = _FakeClock(t0, jump_after=jump_after, jump_by=jump_by,
                              max_sleeps=max_sleeps, on_max=_raise_stop)
            m.time = clk
            seq = list(readings)

            def _down():
                return seq.pop(0) if seq else False

            m.mikrob_down = _down
            m.kill_pid_holder = lambda: rec.__setitem__("kills", rec["kills"] + 1)

            def _outage_loop(token, state):
                rec["outages"] += 1
                state["phase"] = "healthy"; state["banner_streak"] = 0
                state["notified_outage"] = False; state["probe_log"] = []
                state["outage_probe_log"] = []
                m.save_state(state)
                clk.sleep(outage_secs)  # stands in for the time actually spent "in" the outage

            m.outage_loop = _outage_loop
            m.sys.argv = ["quota-bridge.py"]
            try:
                m.main()
            except _StopB3:
                pass
            final = {}
            try:
                with open(state_path) as f:
                    final = json.load(f)
            except OSError:
                pass
            rec["log_len"] = len(final.get("outage_probe_log", []))
            rec["final_phase"] = final.get("phase")
            return rec

    try:
        D, H = True, False

        # B (positive control): two down readings POLL_HEALTHY_SEC apart (the real cadence, read
        # from the actual switchback-hysteresis.json's minGapSecIn=45) -> exactly one takeover.
        r_b = _run_real_main({"phase": "healthy", "offset": 0, "notified_outage": False}, [D, D])
        if r_b["kills"] == 1 and r_b["outages"] == 1:
            ok("B3 positive control: real main(), two down readings POLL_HEALTHY_SEC apart -> "
               "1 takeover")
        else:
            bad("B3 positive control: real main() should take over exactly once on a genuine "
                "down pair spaced by the real poll interval", r_b)

        # A (negative control): a flap (down, healthy, down, healthy, ...) never takes over.
        r_a = _run_real_main({"phase": "healthy", "offset": 0, "notified_outage": False},
                              [D, H, D, H, D, H])
        if r_a["kills"] == 0 and r_a["outages"] == 0:
            ok("B3 negative control: real main(), a down/healthy flap never takes over")
        else:
            bad("B3 negative control: real main() must not take over on a flap", r_a)

        # D (restart leg, Cybered item 3): a persisted down reading 600s before process start,
        # plus ONE fresh down reading -> must NOT take over (the single-reading kill the card
        # exists to stop). This drives the REAL load_state()+main() startup path. max_sleeps=1
        # stops right after the first (and only) real decision this scenario needs.
        old_restart = {"phase": "healthy", "offset": 0, "notified_outage": False,
                       "outage_probe_log": [{"ok": False, "ts": 9_000_000.0 - 600}]}
        r_d = _run_real_main(old_restart, [D], max_sleeps=1)
        if r_d["kills"] == 0:
            ok("B3 restart leg: a persisted down reading 600s old + one fresh down does NOT "
               "take over (Cybered NO-GO item 3, see comment above)")
        else:
            bad("B3 restart leg: a stale persisted down reading must not combine with one "
                "fresh reading to take over", r_d)

        # D3: same with a 30-day-old persisted reading -- an even more extreme case of the same
        # bug, must also stay at kills=0.
        old_restart_30d = {"phase": "healthy", "offset": 0, "notified_outage": False,
                            "outage_probe_log": [{"ok": False, "ts": 9_000_000.0 - 30 * 86400}]}
        r_d3 = _run_real_main(old_restart_30d, [D], max_sleeps=1)
        if r_d3["kills"] == 0:
            ok("B3 restart leg: a persisted down reading 30 DAYS old + one fresh down does NOT "
               "take over")
        else:
            bad("B3 restart leg: a 30-day-old persisted reading must not take over with one "
                "fresh reading", r_d3)

        # D4 (Cybersec NO-GO regression on 8b74003492...734): a backward clock step before
        # restart can make a HEALTHY reading, recorded after an old down reading by the real
        # clock, look future-dated relative to the new "now". A load-time prune of the whole
        # log would delete that healthy reading outright (permanently, since the pruned state
        # is what gets saved), erasing the recovery boundary confirm_outage's backward walk
        # relies on -- letting it reach past the deleted boundary into the still-older down
        # reading and merge it with one new probe into a false confirmation. Without any
        # load-time prune, confirm_outage's own per-call filter also drops the healthy reading
        # (same age bound) but ONLY from the already-collected run, after the backward walk has
        # already stopped at it -- so the older down reading stays unreachable and this must
        # stay at kills=0. ts chosen so the old down reading (50s before restart) survives the
        # age bound (450s) while the healthy + newer down readings (10s/60s AFTER restart) look
        # future-dated at restart's "now" -- exactly a clock-step-back scenario.
        t0 = 9_000_000.0
        old_restart_merge = {
            "phase": "healthy", "offset": 0, "notified_outage": False,
            "outage_probe_log": [
                {"ok": False, "ts": t0 - 50},
                {"ok": True, "ts": t0 + 10},
                {"ok": False, "ts": t0 + 60},
            ],
        }
        r_d4 = _run_real_main(old_restart_merge, [D], t0=t0, max_sleeps=1)
        if r_d4["kills"] == 0:
            ok("B3 restart leg: a clock-step-back log with a healthy reading between two old "
               "down readings + one fresh down does NOT merge across the recovery boundary "
               "(Cybersec NO-GO regression on 8b74003492...734)")
        else:
            bad("B3 restart leg: a healthy reading must stay a recovery boundary even after a "
                "backward clock step -- it must never be deleted and let an old down reading "
                "merge with a fresh one", r_d4)

        # E/E2 (clock step, Cybered item 4): a +1h and a -1h wall-clock jump landing between the
        # two readings of an otherwise-genuine down pair must NOT confirm either way. This is the
        # SAFE side effect of the age bound: the jump makes the first reading look either too
        # stale (forward jump) or dated in the future (backward jump, rejected by the two-sided
        # check) relative to the second -- a real sustained outage just takes one more confirmed
        # pair AFTER the jump settles, which is a delay, not a false confirmation either way.
        r_e = _run_real_main({"phase": "healthy", "offset": 0, "notified_outage": False},
                              [D, D], jump_after=1, jump_by=3600, max_sleeps=2)
        if r_e["kills"] == 0:
            ok("B3 clock step +1h: a forward jump landing between two down readings does not "
               "let the now-apparently-ancient first reading confirm the second")
        else:
            bad("B3 clock step +1h: a forward jump must not produce a false confirmation", r_e)

        r_e2 = _run_real_main({"phase": "healthy", "offset": 0, "notified_outage": False},
                               [D, D], jump_after=1, jump_by=-3600, max_sleeps=2)
        if r_e2["kills"] == 0:
            ok("B3 clock step -1h (Cybered NO-GO item 4, see comment above): a backward clock step does not "
               "fool should_declare_outage() into confirming on a reading that LOOKS fresh "
               "only because the clock moved backward")
        else:
            bad("B3 clock step -1h: a backward jump must not let a stale-looking reading count "
                "as fresh", r_e2)

        # HONEST NOTE (QA2 33606): E/E2 above do NOT independently pin the two-sided direction of
        # confirm_outage's age bound -- with only two down readings and no healthy/stale-but-
        # surviving entry in play, a one-sided (too-old-only) check rejects the same way a
        # two-sided one does, so reverting confirm_outage's filter to one-sided does not turn
        # E/E2 red (verified: still kills=0 on both). The two-sided direction is pinned at the
        # pure-function level by quota-switchback.selftest.py's future-dated-entry case, not
        # here. D4 above pins a different thing: the load-time-prune regression, mutation-
        # verified by re-adding that call.

        # C1 (card b5a02eb5, audit 9bdef0ee #1): a persisted phase=="outage" surviving a clean
        # restart with no currently-confirmed outage (all fresh probes healthy) must self-correct
        # to "healthy" -- the bug this card exists to fix: should_declare_outage() is False, so
        # outage_loop()'s own recovery branch (the only place that used to clear the phase) never
        # runs, and the stale label used to persist forever with no recovery message.
        r_c1 = _run_real_main({"phase": "outage", "offset": 0, "notified_outage": True,
                                "outage_probe_log": []}, [H], max_sleeps=1)
        if r_c1["final_phase"] == "healthy" and r_c1["sends"] == 1 and r_c1["kills"] == 0:
            ok("C1: a stale outage phase with no confirmed outage self-corrects to healthy on "
               "restart, with exactly one recovery notice (card b5a02eb5)")
        else:
            bad("C1: a stale outage=phase + clean probes must recover to healthy with one "
                "recovery send and no takeover", r_c1)

        # C1 mutation check: a genuinely-confirmed outage (two down readings spaced by the real
        # poll interval) starting from phase=="outage" must NOT hit the recovery branch -- proves
        # the new code distinguishes "stale label, no outage" from "already in a real outage".
        r_c1b = _run_real_main({"phase": "outage", "offset": 0, "notified_outage": True,
                                 "outage_probe_log": []}, [D, D])
        if r_c1b["outages"] == 1 and r_c1b["sends"] == 0:
            ok("C1 control: phase==outage with a freshly-confirmed outage still enters "
               "outage_loop(), not the stale-recovery branch")
        else:
            bad("C1 control: a genuinely confirmed outage must not be mistaken for a stale "
                "label", r_c1b)

        # B3 wiring mutants, on the REAL main() this time (Cybered item 5): temporarily replace
        # should_declare_outage() with a bare True, and separately no-op record_outage_probe() --
        # both must turn the positive/negative controls above red, proving THIS harness (not just
        # the isolated-helper tests) actually exercises main()'s wiring.
        old_sdo = m.should_declare_outage
        m.should_declare_outage = lambda *a, **kw: True
        try:
            r_mut1 = _run_real_main({"phase": "healthy", "offset": 0, "notified_outage": False},
                                     [H], max_sleeps=1)
            if r_mut1["kills"] >= 1:
                ok("B3 mutation check: replacing should_declare_outage() with True turns the "
                   "negative control red (confirms this harness pins the real wiring)")
            else:
                bad("B3 mutation check: should_declare_outage()->True should make even a "
                    "healthy reading take over", r_mut1)
        finally:
            m.should_declare_outage = old_sdo

        old_rop = m.record_outage_probe
        m.record_outage_probe = lambda state, down, now=None: state
        try:
            r_mut2 = _run_real_main({"phase": "healthy", "offset": 0, "notified_outage": False},
                                     [D, D])
            if r_mut2["kills"] == 0:
                ok("B3 mutation check: no-opping record_outage_probe() turns the positive "
                   "control red (confirms this harness pins the real wiring)")
            else:
                bad("B3 mutation check: a no-op record_outage_probe() should prevent any "
                    "takeover (nothing is ever recorded to confirm)", r_mut2)
        finally:
            m.record_outage_probe = old_rop
    finally:
        m.sys.argv = orig_argv8
        for name, fn in old8.items():
            setattr(m, name, fn)

    print(f"\nselftest: {PASS} passed, {FAIL} failed")
    return 0 if FAIL == 0 else 1


if __name__ == "__main__":
    sys.exit(main())
