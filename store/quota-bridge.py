#!/usr/bin/env python3
"""
quota-bridge.py -- degraded-mode Telegram responder for when MikroB (the Claude
session) is quota-blocked and cannot answer.

WHY: MikroB runs ON Claude. When the 5h usage limit is hit, MikroB's session is
stuck on the limit modal and cannot respond on Telegram -- the channel goes deaf
until reset. This bridge is an INDEPENDENT process (systemd user service) that,
ONLY during such an outage, answers Peti with the local Ornith-9B model + a
memory-RAG context, then hands the channel back the moment MikroB recovers.

DESIGN (matches the telegram plugin's own single-consumer protocol):
- Telegram allows exactly ONE getUpdates consumer per bot token; ownership is the
  `bot.pid` lock file. The plugin kills the previous holder on startup. So:
    * Normal:   plugin's `bun server.ts` holds bot.pid, bridge is DORMANT (never
                touches Telegram) -> zero conflict with MikroB.
    * Outage:   bridge SIGTERMs the stuck holder, writes its own pid, takes over
                getUpdates, answers with the local model.
    * Recovery: quota-resume restarts MikroB's session; its fresh server.ts kills
                the bridge's poller (bot.pid protocol) and reclaims the channel.
      The bridge also self-relinquishes as soon as it sees MikroB healthy again.

OUTAGE SIGNAL: the mikrob-channels tmux pane showing the usage-limit banner
(same regex as src/model-fallback.ts), confirmed only once N consecutive down
readings span at least a minimum real-time gap (ENTRY-SIDE HYSTERESIS, card
f490ae53 -- mirrors SWITCHBACK-HYSTERESIS-V1's recovery-side rule; see
quota_switchback.confirm_outage) to avoid transient false positives, including
a restart-timing edge where two polls land a fraction of a second apart.
Weekly-limit-stop is NOT an outage (MikroB is
alive then) and is deliberately ignored here.

No secrets are hardcoded: the bot token is read from the telegram channel .env,
the dashboard token from store/.dashboard-token, both at call time.
"""
import datetime, importlib.util, json, os, re, subprocess, sys, time, urllib.request, urllib.parse, urllib.error, signal
try:
    from zoneinfo import ZoneInfo
except ImportError:  # pragma: no cover -- stdlib on every supported runtime (3.9+)
    ZoneInfo = None

HOME = os.path.expanduser("~")
MARVEEN = "/home/neon/marveen"
STORE = f"{MARVEEN}/store"

# SWITCHBACK-HYSTERESIS-V1 (card 7f112c2f): the "N consecutive OK probes >= gap seconds apart"
# switch-back confirmation rule, shared with src/gemini-fallback.ts's confirmSwitchback (grep
# SWITCHBACK-HYSTERESIS-V1 to see both sides). Loaded via importlib, not a plain `import`, because
# the module filename has a hyphen (quota-switchback.py, matching this file's own naming
# convention, not a valid Python identifier). Resolved from THIS file's own directory, not the
# hardcoded STORE constant above -- STORE is intentionally the live install path for every other
# runtime file this script touches (token, countdown, outage marker), but that would make this
# one sibling-module load fail whenever quota-bridge.py itself is loaded from elsewhere (a gate
# worktree, the selftest) -- the two happen to be the same path in production, since this script
# only ever actually RUNS from the live install.
_qsb_spec = importlib.util.spec_from_file_location(
    "quota_switchback", os.path.join(os.path.dirname(os.path.abspath(__file__)), "quota-switchback.py"))
quota_switchback = importlib.util.module_from_spec(_qsb_spec)
_qsb_spec.loader.exec_module(quota_switchback)
def _telegram_state_dir():
    """The telegram channel state dir. On the fleet the channels session runs with
    CLAUDE_CONFIG_DIR isolated, so the real dir is under the marveen checkout, not
    under ~/.claude -- honour TELEGRAM_STATE_DIR first, then the first existing
    candidate, and fall back to the legacy ~/.claude path (2026-09-18: the legacy
    path did not exist and the service crash-looped 72 times on FileNotFoundError).

    TELEGRAM_STATE_DIR is trusted ONLY if it resolves under the marveen checkout
    (card 01dea2f0, Cybersec: this dir also gates access.json, the pairing
    allowlist -- whoever sets the service env could otherwise redirect that read
    to an attacker-controlled directory). Outside the checkout, the env value is
    ignored and the normal candidate search runs instead.

    Card e3d14be9 (Cybersec F1 LOW on 01dea2f0, komment TOCTOU): the check above
    validated realpath(env) but returned the raw env value -- a symlink inside the
    checkout that passed validation here could be re-pointed outside it before the
    caller later opens access.json through this same path, since every read follows
    the symlink at open time, not at this validation time. Returning the already-
    resolved path closes that window: whatever this function hands back has no
    symlink component left to flip underneath the caller."""
    env = os.environ.get("TELEGRAM_STATE_DIR")
    if env:
        resolved = os.path.realpath(env)
        marveen_real = os.path.realpath(MARVEEN)
        if resolved == marveen_real or resolved.startswith(marveen_real + os.sep):
            return resolved
    for cand in (f"{MARVEEN}/.claude/channels/telegram", f"{HOME}/.claude/channels/telegram"):
        if os.path.isfile(f"{cand}/.env"):
            return cand
    return f"{HOME}/.claude/channels/telegram"


TG_DIR = _telegram_state_dir()
TG_ENV = f"{TG_DIR}/.env"
ACCESS_JSON = f"{TG_DIR}/access.json"
BOT_PID_FILE = f"{TG_DIR}/bot.pid"
STATE_FILE = f"{STORE}/quota-bridge-state.json"
LOCAL_LLM = f"{STORE}/local-llm.sh"
# Card 612058c2: while MikroB is frozen on the session quota, nothing else alive drives the
# cf757409 Gemini-fallback pipeline (it is only ever invoked from MikroB's own heartbeat/scheduled-
# task prompts). SESSION_OUTAGE_FILE tells gemini-fallback-runner.ts's readClaudeExhausted() that a
# SESSION-level outage (not just the weekly newDevStop/hard-stop threshold) is active, and
# H1 (Cybersec NO-GO @f859c361b): GHOST_RUNNER_STOP_FILE asks gemini-ghost-runner.sh's own loop to
# exit after its CURRENT tick instead of SIGTERM-ing the whole process group outright (see
# request_ghost_stop/wait_for_ghost_exit below).
GHOST_RUNNER_STOP_FILE = f"{STORE}/gemini-ghost-runner.stop"

# GHOST_RUNNER_SCRIPT is the background driver started for the outage's duration -- see both
# functions' own comments below.
SESSION_OUTAGE_FILE = f"{STORE}/mikrob-session-outage.json"
GHOST_RUNNER_SCRIPT = f"{STORE}/gemini-ghost-runner.sh"
# Single local model (Peti 2026-07-19: one LLM only, coding-focused). Also used by
# Ghost for degraded comms. Read from the shared config so a model swap is one place.
def _read_model():
    """The active model, or None. NO literal fallback -- see local-llm.sh read_model().

    This is a reporting path, so unlike the two shell entry points it must not abort; but it must
    not INVENT a name either. Reporting a model the fleet is not running is worse than reporting
    that none is configured, because the number then looks attributed when it is not."""
    try:
        with open(f"{STORE}/local-llm-model") as f:
            return f.read().strip() or None
    except OSError:
        return None
QUALITY_MODEL = _read_model() or "<none configured>"
DASH = "http://localhost:3420"
DASH_TOKEN_FILE = f"{STORE}/.dashboard-token"
MIKROB_PANE = "mikrob-channels"
PETI_CHAT_ID = "7929620734"
HEARTBEAT_FILE = f"{STORE}/mikrob-alive.heartbeat"
HEARTBEAT_STALE_SEC = 720   # 12 min: MikroB runs scheduled tasks every few min; a
                            # frozen (quota-stuck) session stops touching this file.

# Canonical phrase source, shared with src/model-fallback.ts and 5 other scripts (card 115c21e7).
def _load_limit_pattern():
    with open(f"{STORE}/session-limit-pattern.json") as f:
        return "|".join(json.load(f)["fragments"])
LIMIT_RE = re.compile(f"({_load_limit_pattern()})", re.I)

POLL_HEALTHY_SEC = 45      # how often to check MikroB health when things are fine
GETUPDATES_TIMEOUT = 25    # long-poll seconds during outage
# Outage-declaration confirm-over-N-probes config (ENTRY-SIDE HYSTERESIS, card f490ae53) lives in
# switchback-hysteresis.json (confirmProbesIn/minGapSecIn), loaded once in main() -- see
# quota_switchback.load_outage_confirm_config().
# F1b (Cybersec NO-GO 33392/33574): a trailing down-run older than this cannot confirm an outage
# on its own -- a small multiple of POLL_HEALTHY_SEC, generous enough that normal polling never
# ages a genuinely-sustained outage out, but short enough that a probe_log surviving a process
# restart does not combine an hours-old down reading with one fresh one.
OUTAGE_PROBE_MAX_AGE_SEC = POLL_HEALTHY_SEC * 10

# --- Recovery-probe suppression while a reset deadline is known (card cd7376ed) ---------------
#
# WHAT PETI SAW: during one quota outage the Ghost handover message and the "MikroB is back"
# message alternated every few minutes. That is not two bugs, it is one loop. The recovery test is
# `banner AND heartbeat-stale`; the heartbeat counts as fresh for 12 minutes (HEARTBEAT_STALE_SEC),
# so a single scheduled task touching the file makes mikrob_down() briefly false. The loop then
# announces recovery, resets notified_outage, immediately re-detects the outage, and announces the
# handover again. Every flap costs Peti two messages, and no useful information is in either one.
#
# WHAT THIS CHANGES: when the deadline is already KNOWN (quota-check.sh writes it), there is nothing
# to learn from probing before it. So during an outage the recovery probe is skipped until we are
# within RECOVERY_PROBE_WINDOW_SEC of the deadline. The Ghost keeps answering messages the whole
# time -- only the probe, and therefore only the flapping, is suppressed.
#
# THE FAIL-SAFE DIRECTION IS "PROBE", and every uncertain case resolves that way: no countdown file,
# unreadable JSON, no deadline field, a deadline already past, or one implausibly far out all fall
# back to probing every pass, which is exactly today's behaviour. The failure this must never
# produce is a Ghost that stays latched after MikroB is back -- a few redundant probes cost nothing,
# a stuck Ghost costs the real orchestrator. That is why the sanity cap below is an upper bound on
# TRUST, not on probing.
RECOVERY_PROBE_WINDOW_SEC = 180     # start probing 3 minutes before the known deadline
# A quota window is 5h05m, so a deadline more than 6h out is not a deadline we wrote for this
# outage -- it is stale or corrupt state, and trusting it would suppress probing for hours.
COUNTDOWN_MAX_TRUSTED_SEC = 6 * 3600
COUNTDOWN_FILE = f"{STORE}/quota-reset-countdown.json"

# --- Banner-derived deadline for a WEEKLY limit (card 7c2f9564) ------------------------------
#
# ROOT CAUSE: quota-check.sh writes COUNTDOWN_FILE as a scheduled task running INSIDE
# mikrob-channels -- the very session a weekly limit freezes -- so for a weekly stop that file
# never gets written at all, and the "no file -> probe every pass" branch below used to be the
# only option, which is the flapping Peti reported (Ghost handover / "MikroB is back" alternating
# every few minutes). This process can always read the live banner itself (mikrob_banner_present
# already captures the pane), so when the file is absent it tries that first instead of probing
# blind on every pass.
#
# Real captured forms (MikroB's cross-session message, grepped straight from Claude Code
# transcripts, not a paraphrase -- the separator is U+00B7, a middle dot, not a hyphen):
#   "You've hit your weekly limit · resets Oct 29, 3pm (Europe/Budapest)"   -- date, no year
#   "You've hit your weekly limit · resets 3pm (Europe/Budapest)"           -- no date (today)
#   "You've hit your session limit · resets 12am (UTC)"                      -- tz can be UTC
#   "You've hit your session limit · resets 10pm (Europe/Budapest)"
#   "You've reached your weekly limit for Opus."                   -- model-scoped, no reset clause
#   "You've hit your monthly spend limit · raise it at https://..."         -- no reset clause
#
# Re-probing EVERY 2-3 hours while the weekly deadline is known but still far off (Peti's own
# suggestion) keeps a stale/wrong banner read from latching the Ghost silent for days -- the fail-
# safe direction is still "probe", this just bounds how often.
WEEKLY_PROBE_INTERVAL_SEC = 3 * 3600          # re-probe at least this often even when far off
WEEKLY_DEADLINE_MAX_TRUSTED_SEC = 9 * 24 * 3600   # a weekly reset is at most ~7 days out
_MONTH_ABBR = {m.lower(): i for i, m in enumerate(
    ["Jan", "Feb", "Mar", "Apr", "May", "Jun", "Jul", "Aug", "Sep", "Oct", "Nov", "Dec"], start=1)}
# Deliberately does NOT match the no-reset-clause forms ("reached your weekly limit for Opus.",
# "hit your monthly spend limit · raise it at ...") -- neither contains a "resets ..." clause
# at all, so they fall through to None below, same as truly unparseable text.
_BANNER_RESET_RE = re.compile(
    r"resets\s+(?:([A-Za-z]{3,9})\s+(\d{1,2}),?\s*)?"
    r"(\d{1,2})(?::(\d{2}))?\s*([ap]m)\s*\(\s*([^)]+?)\s*\)",
    re.I)


def parse_banner_reset_epoch(text, now=None):
    """Parse a live 'resets ...' clause out of captured pane text into an epoch, or None.

    None covers BOTH fail-safe cases on purpose, and callers must treat them identically: a banner
    with no reset clause at all (a known limit with nothing to wait for) and text this parser
    cannot make sense of. Either way there is nothing trustworthy to suppress a probe with.
    """
    now = time.time() if now is None else now
    if not text:
        return None
    m = _BANNER_RESET_RE.search(text)
    if not m:
        return None
    mon_s, day_s, hour_s, min_s, ampm, tz_name = m.groups()
    month = _MONTH_ABBR.get((mon_s or "").lower())
    if mon_s and month is None:
        return None   # unrecognised month spelling -> unparseable, not a silent wrong guess
    if ZoneInfo is None:
        return None
    try:
        tz_name = tz_name.strip()
        tz = ZoneInfo("UTC") if tz_name.upper() == "UTC" else ZoneInfo(tz_name)
    except Exception:
        return None
    hour = int(hour_s) % 12
    if ampm.lower() == "pm":
        hour += 12
    minute = int(min_s) if min_s else 0
    try:
        now_dt = datetime.datetime.fromtimestamp(now, tz)
        if month is not None:
            candidate = datetime.datetime(now_dt.year, month, int(day_s), hour, minute, tzinfo=tz)
            # No year in the banner -- roll into next year if that date has clearly already
            # passed (more than a day back), i.e. the Dec -> Jan rollover.
            if candidate < now_dt - datetime.timedelta(days=1):
                candidate = candidate.replace(year=candidate.year + 1)
        else:
            # Do NOT roll a just-passed no-date time to "tomorrow": the sole caller
            # (recovery_probe_due) treats the result as a one-shot deadline, and rolling forward
            # turns "the deadline just passed" into "~24h away", silencing the probe exactly when
            # it matters most (Cybersec MEDIUM-1, card 7c2f9564, gate comment 37865).
            candidate = now_dt.replace(hour=hour, minute=minute, second=0, microsecond=0)
    except (ValueError, OverflowError):
        return None   # e.g. Feb 30 -- malformed, not ours to guess at
    return candidate.timestamp()


def recovery_probe_due(now=None, state=None, pane_text=None):
    """True when the recovery probe should run this pass. Fail-safe: True on any doubt.

    MUST NOT RAISE. This runs inside outage_loop's only exit path: an exception here does not
    degrade to "probe anyway", it kills the loop that is currently holding Peti's Telegram channel,
    and the Ghost dies mid-outage with the getUpdates slot claimed. The broad except is deliberate
    for that reason -- the file is written by another process and read while a quota outage is
    already in progress, which is the worst moment to discover an unhandled shape.

    `state` (outage_loop's own persisted dict) and `pane_text` are optional purely so the selftest
    can drive the banner-fallback branch without a live tmux pane; outage_loop always passes its
    real state, and omits pane_text so this reads the live pane itself.
    """
    now = time.time() if now is None else now
    try:
        try:
            with open(COUNTDOWN_FILE) as f:
                deadline = json.load(f).get("deadline")
        except (OSError, ValueError):
            # No countdown file -- try the live banner before falling back to "probe every pass".
            text = pane_text if pane_text is not None else _capture_mikrob_pane()
            banner_deadline = parse_banner_reset_epoch(text, now=now)
            if banner_deadline is None:
                return True               # no reset clause, or unparseable -> today's behaviour
            remaining = banner_deadline - now
            if remaining <= RECOVERY_PROBE_WINDOW_SEC:
                return True               # deadline reached, passed, or within the window
            if remaining > WEEKLY_DEADLINE_MAX_TRUSTED_SEC:
                return True               # implausible -> do not trust it into silence
            if state is None:
                return True               # nothing to throttle with -> fail-safe: probe
            last = state.get("banner_probe_at")
            if isinstance(last, (int, float)) and now - last < WEEKLY_PROBE_INTERVAL_SEC:
                return False              # probed recently enough -> stay quiet, no flapping
            state["banner_probe_at"] = now
            return True
        # bool is a subclass of int and would sail through the isinstance check below; it is
        # nonsense as a deadline, and rejecting it here keeps the arithmetic honest rather than
        # letting True quietly mean "epoch 1".
        if isinstance(deadline, bool) or not isinstance(deadline, (int, float)):
            return True                  # no usable deadline -> today's behaviour
        remaining = deadline - now
        if remaining <= RECOVERY_PROBE_WINDOW_SEC:
            return True                  # deadline reached, passed, or within the window
        if remaining > COUNTDOWN_MAX_TRUSTED_SEC:
            return True                  # implausible -> do not trust it into silence
        return False
    except Exception as exc:             # noqa: BLE001 -- see the docstring; probing is the safe side
        log(f"recovery_probe_due failed ({type(exc).__name__}: {exc}) -> probing")
        return True


def log(msg):
    sys.stderr.write(f"[quota-bridge {time.strftime('%H:%M:%S')}] {msg}\n"); sys.stderr.flush()


def read_token():
    with open(TG_ENV) as f:
        for line in f:
            if line.startswith("TELEGRAM_BOT_TOKEN="):
                return line.split("=", 1)[1].strip()
    raise RuntimeError("TELEGRAM_BOT_TOKEN not found in telegram .env")


def read_dash_token():
    try:
        with open(DASH_TOKEN_FILE) as f:
            return f.read().strip()
    except OSError:
        return None


def allowed_chats():
    ids = {PETI_CHAT_ID}
    try:
        with open(ACCESS_JSON) as f:
            a = json.load(f)
        ids.update(str(x) for x in a.get("allowFrom", []))
    except OSError:
        pass
    return ids


def load_state():
    try:
        with open(STATE_FILE) as f:
            return json.load(f)
    except (OSError, ValueError):
        return {"phase": "healthy", "offset": 0, "outage_probe_log": [], "notified_outage": False}


def save_state(s):
    tmp = STATE_FILE + ".tmp"
    with open(tmp, "w") as f:
        json.dump(s, f)
    os.replace(tmp, STATE_FILE)


def tg_api(token, method, params=None, timeout=35):
    url = f"https://api.telegram.org/bot{token}/{method}"
    data = urllib.parse.urlencode(params or {}).encode()
    req = urllib.request.Request(url, data=data)
    try:
        with urllib.request.urlopen(req, timeout=timeout) as r:
            return json.load(r)
    except urllib.error.HTTPError as e:
        try:
            return json.load(e)
        except Exception:
            return {"ok": False, "error_code": e.code, "description": str(e)}
    except Exception as e:
        return {"ok": False, "description": str(e)}


def send(token, chat_id, text):
    # Telegram hard cap 4096; keep margin
    for i in range(0, len(text), 3900):
        tg_api(token, "sendMessage", {"chat_id": chat_id, "text": text[i:i+3900]})


def _capture_mikrob_pane():
    """Raw text of the mikrob-channels tmux pane, or "" if it cannot be read."""
    try:
        return subprocess.run(
            ["tmux", "capture-pane", "-t", MIKROB_PANE, "-p", "-S", "-40"],
            capture_output=True, text=True, timeout=10).stdout
    except Exception:
        return ""


def mikrob_banner_present():
    """True if the mikrob-channels pane currently shows a usage-limit banner."""
    return bool(LIMIT_RE.search(_capture_mikrob_pane()))


def mikrob_heartbeat_stale():
    """True if MikroB has not touched its heartbeat recently (genuinely frozen)."""
    try:
        age = time.time() - os.path.getmtime(HEARTBEAT_FILE)
    except OSError:
        return True   # no heartbeat file yet -> treat as unknown/stale
    return age > HEARTBEAT_STALE_SEC


def mikrob_down():
    """MikroB is DOWN only if it shows the limit banner AND its heartbeat is stale.
    Requiring BOTH avoids the stale-modal trap: a stuck-but-old modal while MikroB
    is actually alive keeps a FRESH heartbeat, so the bridge stays dormant."""
    return mikrob_banner_present() and mikrob_heartbeat_stale()


def kill_pid_holder():
    """SIGTERM whoever currently holds the getUpdates slot (plugin's bun poller)."""
    try:
        with open(BOT_PID_FILE) as f:
            pid = int(f.read().strip())
        if pid > 1 and pid != os.getpid():
            os.kill(pid, signal.SIGTERM)
            log(f"SIGTERM sent to stale getUpdates holder pid={pid}")
            time.sleep(2)
    except (OSError, ValueError):
        pass
    try:
        with open(BOT_PID_FILE, "w") as f:
            f.write(str(os.getpid()))
    except OSError:
        pass


# ENTRY-SIDE HYSTERESIS (card f490ae53): SWITCHBACK-HYSTERESIS-V1's mirror for the outage
# DECLARATION itself, not just the recovery switchback. Split into two small, directly-testable
# functions (no infinite loop, no network) so the 2026-11-18 flap (quota-bridge.log 21:52:31 kill
# -> 21:52:35 recover, repeated many times that day and on 2026-11-14) can be replayed as a
# regression test without driving main()'s real loop.
def record_outage_probe(state, down, now=None):
    """Record one outage-probe reading into state['outage_probe_log'], reusing
    quota_switchback.record_probe's same trim/shape as the recovery probe log (ok=True means
    healthy here, i.e. ok = not down). Mutates and returns `state` for chaining."""
    now = time.time() if now is None else now
    state["outage_probe_log"] = quota_switchback.record_probe(
        state.get("outage_probe_log", []), ok=not down, ts=now)
    return state


def should_declare_outage(state, confirm_probes, min_gap_sec, max_age_sec=None, now=None):
    """True only once `confirm_probes` consecutive down readings in state['outage_probe_log']
    span >= min_gap_sec (quota_switchback.confirm_outage). A single healthy reading anywhere in
    the trailing window resets this to False, so a brief flap -- regardless of how many polls
    happen to straddle it -- never confirms. F1b (Cybersec NO-GO 33392/33574): `max_age_sec`
    drops entries older than that from the trailing run before counting, so a probe_log
    persisted across a process restart cannot combine an hours-old down reading with a single
    fresh one to confirm an outage that is no longer current."""
    return quota_switchback.confirm_outage(
        state.get("outage_probe_log", []), confirm_probes, min_gap_sec,
        max_age_sec=max_age_sec, now=now)


def rag_context(query, limit=5):
    """Pull relevant memories from the dashboard (stays up during a Claude outage)."""
    tok = read_dash_token()
    if not tok:
        return ""

    def fetch(qstr):
        url = f"{DASH}/api/memories?agent=mikrob"
        if qstr:
            url += "&q=" + urllib.parse.quote(qstr)
        req = urllib.request.Request(url, headers={"Authorization": f"Bearer {tok}"})
        try:
            with urllib.request.urlopen(req, timeout=10) as r:
                data = json.load(r)
        except Exception:
            return []
        return data if isinstance(data, list) else data.get("memories", data.get("data", []))

    # keyword search on cleaned tokens; fall back to recent memories if nothing matches
    words = [w for w in re.findall(r"\w+", query.lower()) if len(w) > 3]
    mems = fetch(" ".join(words[:12])) if words else []
    if not mems:
        mems = fetch("")
    lines = []
    for m in mems[:limit]:
        c = (m.get("content") or "").strip().replace("\n", " ")
        if c:
            lines.append(f"- {c[:300]}")
    return "\n".join(lines)


def strip_thinking(text):
    text = re.sub(r"<think>.*?</think>", "", text, flags=re.S | re.I)
    # Ornith often emits reasoning with only a CLOSING </think> (no opening tag);
    # keep everything after the last </think>.
    low = text.lower()
    if "</think>" in low:
        text = text[low.rfind("</think>") + len("</think>"):]
    # Or a "Thinking Process:" block then the answer; keep the tail.
    if "Thinking Process:" in text:
        parts = re.split(r"\n\s*\n", text.split("Thinking Process:", 1)[1])
        text = parts[-1] if len(parts) > 1 else text.replace("Thinking Process:", "")
    return text.strip()


def _run_model(system, user, timeout=180):
    out = subprocess.run(
        [LOCAL_LLM, "--model", QUALITY_MODEL, "--system", system, user],
        capture_output=True, text=True, timeout=timeout)
    return strip_thinking(out.stdout.strip())


def ask_local(query):
    """Two-pass so a code-tuned model still gives good Hungarian: (1) answer in
    ENGLISH (the model is strongest there), (2) self-translate EN->HU (a small
    model TRANSLATES far better than it free-generates Hungarian -- validated
    2026-07-19). One model, no separate translator LLM needed."""
    ctx = rag_context(query)
    system_en = (
        "You are MikroB Ghost, the local emergency backup of MikroB. The real MikroB "
        "(running on Claude) has hit its usage limit and cannot answer, so you -- a small "
        "local model -- are temporarily standing in. Answer concisely IN ENGLISH. Be honest "
        "that you are Ghost (the local backup) and cannot do real orchestration, coding, or "
        "gates; you can give status and basic answers, and note the real MikroB returns "
        "after the quota reset and will re-check everything. Do NOT invent facts. Answer "
        "directly, no reasoning steps.\n\n"
        f"Relevant memory context (may be Hungarian):\n{ctx or '(none retrieved)'}"
    )
    try:
        en = _run_model(system_en, query)
        if not en:
            return "Ghost mód: üres választ kaptam a lokális modelltől. A valódi MikroB a kvóta-reset után visszatér."
        hu = _run_model(
            "You are a professional English-to-Hungarian translator. Output ONLY the "
            "Hungarian translation with correct grammar and full accents, nothing else.",
            en, timeout=120)
        return hu or en   # fall back to the English answer if translation failed
    except Exception as e:
        log(f"local model error: {e}")
        return "Ghost mód: a lokális modell épp nem elérhető. A valódi MikroB a kvóta-reset után visszatér."


def mark_session_outage():
    """Card 612058c2: tells gemini-fallback-runner.ts's readClaudeExhausted() that a SESSION-level
    (not just weekly) outage is active. Best-effort -- a write failure must never break Ghost's own
    Telegram loop, which is the thing this bridge exists for.

    H2 (WhiteHat2 NO-GO, delta-gate @c5e5ec28): outage_loop()'s own `finally` clause is the ONLY
    thing that ever clears this marker -- a SIGKILL/OOM/host-restart mid-outage leaves `active:
    true` on disk forever, with nothing left alive to clear it, and a Restart=always unit comes
    back healthy while gemini-fallback-runner.ts still reads "outage" and never returns to Claude.
    Fix: every call refreshes a `heartbeat` (preserving the ORIGINAL `since` once set), and the
    reader (readSessionOutageActive) now rejects a heartbeat older than its staleness window --
    the same fail-safe-toward-Claude direction as a missing file. Called once at outage_loop()
    entry AND once per loop iteration (see outage_loop below) so the heartbeat tracks liveness at
    roughly the long-poll cadence, not just outage start."""
    now = time.time()
    since = now
    try:
        with open(SESSION_OUTAGE_FILE) as f:
            existing = json.load(f)
        if isinstance(existing, dict) and isinstance(existing.get("since"), (int, float)):
            since = existing["since"]
    except (OSError, ValueError, json.JSONDecodeError, TypeError):
        pass
    tmp = SESSION_OUTAGE_FILE + ".tmp"
    try:
        with open(tmp, "w") as f:
            json.dump({"active": True, "since": since, "heartbeat": now}, f)
        os.replace(tmp, SESSION_OUTAGE_FILE)
    except OSError as e:
        log(f"could not write session-outage marker: {e}")


def clear_session_outage():
    try:
        os.remove(SESSION_OUTAGE_FILE)
    except OSError:
        pass


def start_ghost_runner():
    """Card 612058c2: starts store/gemini-ghost-runner.sh, which drives the EXISTING cf757409
    Gemini-fallback pipeline (route decision -> card ordering -> local-LLM draft -> Gemini
    first-pass review) on a timer for as long as it lives -- nothing else does this while MikroB
    itself is frozen (see that script's own header). Best-effort: a failure to start it must never
    break Ghost's own Telegram-serving loop, same posture as every other function here.

    M1 (WhiteHat2 NO-GO, delta-gate @c5e5ec28): start_new_session=True puts the runner in its OWN
    process group, so stop_ghost_runner() below can signal the whole tree it spawned (the bash
    script's own `node dist/gemini-orchestrator-draft*.js` children), not just the bash PID
    itself."""
    try:
        return subprocess.Popen([GHOST_RUNNER_SCRIPT], cwd=MARVEEN,
                                 stdout=subprocess.DEVNULL, stderr=subprocess.DEVNULL,
                                 start_new_session=True)
    except OSError as e:
        log(f"could not start gemini-ghost-runner: {e}")
        return None


# F-RH-V3 (RedHat NO-GO/GO @c5e5ec28, comment 19880): Python's DEFAULT disposition for SIGTERM
# terminates the process immediately without ever unwinding a `try/finally` -- unlike an
# in-process exception, an external `kill -TERM` (what `systemctl stop`/`restart` sends by
# default) means outage_loop()'s finally clause NEVER RUNS, so stop_ghost_runner()/
# clear_session_outage() are skipped entirely on that path. The 15-minute heartbeat staleness
# check (gemini-fallback-runner.ts's readSessionOutageActive, H2) is the fail-safe BACKSTOP for
# this, but a real handler means the runner and the marker are cleaned up within the signal's own
# grace period, not after up to 15 minutes of staying on the wrong route. Tracks the live Popen
# handle in a module-level var (set at outage_loop() entry, cleared in its finally) so the
# handler -- which fires asynchronously, with no access to outage_loop()'s own locals -- can still
# reach it.
_active_ghost_runner = None


def _handle_sigterm(signum, frame):  # noqa: ARG001 -- signal handler signature is fixed
    log("SIGTERM received -> cleaning up (stop ghost runner, clear outage marker) before exit")
    try:
        stop_ghost_runner(_active_ghost_runner)
    except Exception as e:  # noqa: BLE001 -- must still clear the marker even if this throws
        log(f"SIGTERM cleanup: stop_ghost_runner failed: {e}")
    clear_session_outage()
    sys.exit(0)


def stop_ghost_runner(proc):
    """M1 (WhiteHat2 NO-GO, delta-gate @c5e5ec28): terminate()/kill() on the Popen handle only ever
    reach the bash PID itself -- a SIGTERM to just that PID lets bash exit while its CURRENT child
    step (the tick's running `node dist/gemini-orchestrator-draft*.js`) keeps running orphaned,
    still making real Gemini calls after Claude has already come back and Ghost has relinquished
    the channel. Signaling the whole process GROUP (negative pid) reaches every descendant the
    runner spawned, not just its own top-level process."""
    if proc is None:
        return
    try:
        pgid = os.getpgid(proc.pid)
    except (OSError, ProcessLookupError):
        return
    try:
        os.killpg(pgid, signal.SIGTERM)
        proc.wait(timeout=10)
    except subprocess.TimeoutExpired:
        try:
            os.killpg(pgid, signal.SIGKILL)
        except OSError:
            pass
    except OSError:
        pass


def request_ghost_stop():
    """H1 (Cybersec NO-GO @f859c361b): ask gemini-ghost-runner.sh's own `while true` loop to exit
    after its CURRENT tick, instead of SIGTERM-ing the whole process group outright. The loop
    (gemini-ghost-runner.sh) only checks this file BETWEEN ticks, so any tick already in flight --
    including an in-flight local-llm.sh draft holding /tmp/local-llm-gpu.lock -- always finishes
    first, which is the original point of the superseded GPU-lock wait this replaces. Best-effort,
    same posture as every other function here."""
    tmp = GHOST_RUNNER_STOP_FILE + ".tmp"
    try:
        with open(tmp, "w") as f:
            f.write("stop")
        os.replace(tmp, GHOST_RUNNER_STOP_FILE)
    except OSError as e:
        log(f"could not write ghost-runner stop file: {e}")


def wait_for_ghost_exit(proc, max_wait_sec=600, poll_sec=2, sleep_fn=time.sleep, now_fn=time.time):
    """H1: poll the Popen handle ITSELF (not the GPU lock -- clearing the lock only proves the
    draft step finished, not that the loop noticed the stop file and returned) for up to
    max_wait_sec. True once the process has actually exited; a None proc (start_ghost_runner
    failed) counts as already gone. `sleep_fn`/`now_fn` are injection points for the selftest's
    fake clock."""
    if proc is None:
        return True
    deadline = now_fn() + max_wait_sec
    while proc.poll() is None and now_fn() < deadline:
        sleep_fn(poll_sec)
    return proc.poll() is not None


def outage_loop(token, state):
    """Own getUpdates and answer with the local model until MikroB recovers."""
    global _active_ghost_runner
    chats = allowed_chats()
    mark_session_outage()
    ghost_runner = start_ghost_runner()
    _active_ghost_runner = ghost_runner
    confirm_probes, min_gap_sec = quota_switchback.load_hysteresis_config()
    try:
        if not state.get("notified_outage"):
            send(token, PETI_CHAT_ID,
                 "👻 MikroB Ghost jelentkezik. A valódi MikroB elérte a Claude kvótát és nem "
                 "tud válaszolni, ezért ÁTÁLLTAM vészmódba: egy lokális modell (Qwen2.5-Coder-7B) "
                 "válaszol korlátozottan, a memóriád releváns kontextusával. A valódi MikroB a "
                 "kvóta-reset után automatikusan visszaveszi a vonalat, és MINDENT ellenőriz, "
                 "amit Ghost módban csináltam.")
            state["notified_outage"] = True
            save_state(state)
        probe_suppressed = False
        while True:
            # recovery check: MikroB alive again (banner gone or heartbeat fresh) -> hand back.
            # Skipped entirely while a known reset deadline is still far off (card cd7376ed): the
            # probe can only flap there, and each flap sends Peti a handover and a recovery
            # message. Message serving below is untouched -- the Ghost stays fully useful, it just
            # stops announcing.
            #
            # SWITCHBACK-HYSTERESIS-V1 (card 7f112c2f): a single clear probe used to switch back
            # INSTANTLY -- that is exactly the 23:15:41 OUTAGE -> 23:15:53 recovered 12s flap in
            # quota-bridge.log 2026-11-11. Every probe (clear or not) is now recorded, and recovery
            # only fires once quota_switchback.confirm_switchback() agrees: `confirm_probes`
            # consecutive clear probes, the oldest and newest of that run at least `min_gap_sec`
            # apart. src/gemini-fallback.ts's confirmSwitchback applies the identical rule from the
            # same store/switchback-hysteresis.json for its own Claude<->Gemini switch-back.
            probe_due = recovery_probe_due(state=state)
            save_state(state)   # persists banner_probe_at when the banner fallback just set it
            if not probe_due:
                if not probe_suppressed:
                    log("known reset deadline still far off -> suppressing recovery probe (no flapping)")
                    probe_suppressed = True
            else:
                probe_ok = not mikrob_down()
                state["probe_log"] = quota_switchback.record_probe(
                    state.get("probe_log", []), ok=probe_ok, ts=time.time())
                save_state(state)
                if probe_ok and quota_switchback.confirm_switchback(
                        state["probe_log"], confirm_probes, min_gap_sec):
                    log("MikroB recovered (confirmed by hysteresis) -> relinquishing channel")
                    send(token, PETI_CHAT_ID,
                         "✅ A valódi MikroB visszatért (kvóta feloldva), MikroB Ghost visszavonul. "
                         "Most átnézem, amit Ghost módban megoldottunk, és a normál gate-eken átvezetem.")
                    state["phase"] = "healthy"; state["banner_streak"] = 0
                    state["notified_outage"] = False; state["probe_log"] = []
                    state["outage_probe_log"] = []
                    save_state(state)
                    return
            # Y1 (RedHat GO, card 612058c2 Teendo @6b9f61eb, comment 19993): refresh the heartbeat
            # ONCE PER LOOP ITERATION, unconditionally, BEFORE the getUpdates call -- not only on
            # the success branch below. The old placement (after the message-processing block) was
            # skipped by the `continue` on the error/409 branch, so a getUpdates outage (15+ minutes
            # of 409s/timeouts) let the heartbeat go stale while Ghost was still actively looping,
            # which can hand the channel back to Claude mid-outage once the staleness window lapses.
            mark_session_outage()
            res = tg_api(token, "getUpdates",
                         {"offset": state["offset"], "timeout": GETUPDATES_TIMEOUT,
                          "allowed_updates": json.dumps(["message"])},
                         timeout=GETUPDATES_TIMEOUT + 10)
            if not res.get("ok"):
                if res.get("error_code") == 409:
                    log("409 conflict -> re-claiming getUpdates slot"); kill_pid_holder(); time.sleep(2)
                else:
                    time.sleep(3)
                continue
            for upd in res.get("result", []):
                state["offset"] = upd["update_id"] + 1
                msg = upd.get("message") or {}
                chat_id = str((msg.get("chat") or {}).get("id", ""))
                text = msg.get("text") or msg.get("caption") or ""
                if chat_id in chats and text.strip():
                    log(f"answering degraded msg from {chat_id}: {text[:60]!r}")
                    ans = ask_local(text)
                    send(token, chat_id, f"👻 MikroB Ghost (lokális Qwen2.5-Coder-7B):\n{ans}")
            save_state(state)
    finally:
        # Card 612058c2 acceptance: "kilépéskor a runner leáll" -- runs on the recovery return path
        # AND on any unexpected exception, so the runner never outlives Ghost's own outage handling.
        #
        # H1 (Cybersec NO-GO @f859c361b): the superseded version SIGTERMed the whole process group
        # immediately on switch-back, which could kill an in-flight local-llm.sh draft the ghost
        # runner's own tick started (holds /tmp/local-llm-gpu.lock for the call's duration) -- or,
        # in the "wait up to 10 min for the GPU lock, then leave it running" fallback that used to
        # live here, left the runner's `while true` loop alive UNMANAGED forever once the wait
        # timed out: it never consults the outage marker or its own parent, so nothing could ever
        # stop it again, and each later outage started a second one, accumulating real Gemini
        # calls indefinitely. Fix: ask the runner to stop its own loop (stop-file, honoured only
        # BETWEEN ticks in gemini-ghost-runner.sh) so any tick already in flight -- including that
        # same in-flight draft -- finishes normally, then wait for the PROCESS ITSELF to exit, not
        # for the GPU lock to clear (clearing the lock only proves the draft step finished, not
        # that the loop noticed the stop file and returned). If it has not exited on its own within
        # max_wait_sec, fall back to the hard process-group kill below -- so nothing is EVER left
        # running unmanaged, unlike the superseded path.
        # A `return` inside `finally` would swallow any exception that triggered it -- use a flag
        # instead so an exception propagates normally when the wait succeeds.
        request_ghost_stop()
        if not wait_for_ghost_exit(ghost_runner, max_wait_sec=600):
            log("ghost runner did not exit within 10 min of the stop request -> force-killing its process group")
            stop_ghost_runner(ghost_runner)
        clear_session_outage()
        _active_ghost_runner = None


def main():
    # F-RH-V3: registered here, not at module import, so merely importing this module (the
    # selftest, or any future reuse) never silently installs a process-wide signal handler --
    # only actually running it as the service does.
    signal.signal(signal.SIGTERM, _handle_sigterm)
    force = "--force-outage" in sys.argv
    test = "--test" in sys.argv
    token = read_token()

    if test:
        q = "Mi a helyzet a projekttel? Mikor jossz vissza?"
        print("RAG context:\n", rag_context(q), "\n---\nLocal answer:\n", ask_local(q))
        return

    state = load_state()
    log(f"quota-bridge started (phase={state['phase']})")
    # H2 (WhiteHat2 NO-GO, delta-gate @c5e5ec28): a leftover session-outage marker from a
    # SIGKILL/OOM/host-restart that never reached outage_loop()'s `finally` clause must not survive
    # a fresh start where we are NOT re-entering outage phase. readSessionOutageActive()'s own
    # staleness check is the primary defense (bounded blast radius even if this is skipped), but
    # clearing proactively here means a restart right after a crash does not even need to wait out
    # the staleness window.
    if state.get("phase") != "outage":
        clear_session_outage()
    # CYBERSEC NO-GO (regression on 8b74003492f3c503c284958e2db3dc800546b734): a load-time prune
    # of outage_probe_log used to live here, on the theory that it was harmless defense-in-depth
    # since confirm_outage() already applies the identical two-sided age bound per call. It is
    # NOT harmless: prune_stale_outage_probes() filtered the WHOLE log by age, including healthy
    # (ok=True) entries that serve as breaks in confirm_outage's backward walk. After a
    # backward clock step + restart, a healthy reading recorded (by the old, correct clock) AFTER
    # an old down reading can look future-dated relative to the new, stepped-back "now" and get
    # deleted outright -- permanently, since the pruned state is what gets saved. That erases the
    # recovery boundary confirm_outage relies on to stop its backward scan, letting it reach PAST
    # it into an even older down reading that happens to still look fresh enough, and merge it
    # with one new probe into a false outage confirmation. confirm_outage()'s own per-call filter
    # already closes the plain restart leg (an old down + one fresh down, no healthy reading in
    # between) without this; removing it here removes the only path that could delete the
    # recovery boundary itself. See quota-bridge.selftest.py's "load-time prune removed" block.
    # ENTRY-SIDE HYSTERESIS config (card f490ae53): same confirm-over-N-probes-spanning-a-minimum-
    # gap shape as the recovery side's load_hysteresis_config, loaded once per process start (the
    # file is re-read on every restart, so an ops tuning edit takes effect without a code change).
    confirm_probes_in, min_gap_sec_in = quota_switchback.load_outage_confirm_config()
    while True:
        if force:
            log("OUTAGE confirmed -> taking over channel")
            state["phase"] = "outage"; save_state(state)
            kill_pid_holder()
            outage_loop(token, state)   # returns when recovered
            return
        down = mikrob_down()
        record_outage_probe(state, down)
        save_state(state)
        if should_declare_outage(state, confirm_probes_in, min_gap_sec_in,
                                  max_age_sec=OUTAGE_PROBE_MAX_AGE_SEC, now=time.time()):
            if state["phase"] != "outage":
                log("OUTAGE confirmed -> taking over channel")
                state["phase"] = "outage"; save_state(state)
                kill_pid_holder()
            outage_loop(token, state)   # returns when recovered
        else:
            # Card b5a02eb5 (audit 9bdef0ee #1): a persisted phase=="outage" surviving a clean
            # restart with no currently-confirmed outage never reaches outage_loop()'s own
            # recovery branch (the only place that used to clear it), so the stale label and the
            # missing recovery notice would otherwise persist forever. Run the same transition
            # here -- but ONLY when THIS pass's own probe is healthy: a down reading that simply
            # has not yet accumulated enough confirmations (e.g. a restart mid-genuine-outage,
            # before should_declare_outage() re-confirms it) must not be mistaken for "recovered".
            if state.get("phase") == "outage" and not down:
                log("stale outage phase with no confirmed outage -> recovering")
                send(token, PETI_CHAT_ID,
                     "✅ A valódi MikroB visszatért (kvóta feloldva), MikroB Ghost visszavonul. "
                     "Most átnézem, amit Ghost módban megoldottunk, és a normál gate-eken átvezetem.")
                state["phase"] = "healthy"; state["banner_streak"] = 0
                state["notified_outage"] = False; state["probe_log"] = []
                state["outage_probe_log"] = []
                save_state(state)
            time.sleep(POLL_HEALTHY_SEC)


if __name__ == "__main__":
    main()
