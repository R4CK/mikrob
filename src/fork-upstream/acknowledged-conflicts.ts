// Fork/upstream conflict acknowledgements: the DATA and the pure decisions, with no test harness
// and no network around them (card 99c2eb09, parent 1f276349).
//
// This block used to live inside src/__tests__/fork-upstream-conflict-guard.test.ts, which meant the
// only way to ask "does upstream still merge the way we decided it does" was to run the vitest
// suite -- and that suite IS the landing gate. The check fetches upstream at runtime, so it made
// every agent's landing depend on what an unrelated upstream commit did in the last few minutes.
// Measured from that file's own re-measure notes: 41 "landing-block" mentions, 32 re-measure rounds
// in five days, five agents, eight cards, one card hit thirteen times.
//
// MikroB's decision (24642, direction "C"): the NETWORK-dependent check moves out of the landing
// gate into a scheduled drift watcher, while the OFFLINE structural assertions stay in the suite,
// where they are deterministic and are genuinely about our own tree. Both sides read this ONE
// module, so the acknowledgements cannot drift into two disagreeing copies -- the same failure the
// shared agent_messages DDL exists to prevent (card 26ad5302).
//
// Nothing here reads the filesystem, spawns a process, or talks to a remote. Everything that does
// lives in the runner beside it.


// The fork-owned web files the card named as the conflict risk. Kept as an explicit list (not
// derived) because "which files are fork-owned" is a human/architectural judgement, not something
// git state can compute -- the guard's job is to check THESE specific files stay conflict-free, not
// to discover the list.
//
// web/app.js moved OUT of this list to ACKNOWLEDGED_CONFLICTS (card 2e634e5c, 2026-08-17): the
// zero-conflict claim stopped holding once the fork's app.js modularisation (36 extracted
// web/app-*.js slices, STUB markers left behind) landed on content upstream still edits inline.
// See the ACKNOWLEDGED_CONFLICTS entry below for the measured resolution policy -- this is not a
// regression, it is the expected cost of the extraction, same character as
// src/web/update-checker.ts's entry.
//
// web/style.css moved OUT to ACKNOWLEDGED_CONFLICTS too (measured 2026-09-01, heartbeat
// reconciliation ahead of card 0f7f7fe9's land): same pattern as web/app.js, one insertion point.
// See the ACKNOWLEDGED_CONFLICTS entry below.
// web/lang/hu.js + web/lang/en.js moved OUT to ACKNOWLEDGED_CONFLICTS (card 368b77f7, measured
// 2026-09-04): upstream's BRIDGEHU813 (#1170) appended pairing-error strings to the same tail the
// fork appends its own keys to. Third instance of the same pattern, same resolution as the two
// above. The measurement is in the entry below and says why an overlay was NOT extracted.
//
// THE LIST IS NOW EMPTY, and that is a real state, not a gap: every file it ever held is watched by
// the stricter `unwatched` check instead, which asserts on the WHOLE conflict set rather than a
// hand-picked few. MIGRATED_FROM_GUARDED below keeps that honest -- an empty list would otherwise
// make the guarded assertion pass by having nothing to check.
// The ACKNOWLEDGED_UPSTREAM_BLOBS value for a delete/modify conflict: upstream has genuinely deleted
// the file, so there is no real blob to pin at all. The map type requires a string for every
// ACKNOWLEDGED_CONFLICTS key, so this sentinel is the only type-safe way to say "not applicable" --
// but it must be a SHARED constant, not a literal repeated at each site that needs to recognise it
// (card b5b7eb6b follow-up, backend3, 2026-09-25): drift-check.ts's corrupted-pin detector
// (findCorruptedPins) ran `git cat-file -e` against EVERY recorded value with no exemption for this
// one, so the one legitimate use of it (src/__tests__/telegram-urlencode-guard.test.ts, below) was
// reported as a corrupted pin every round -- a false positive from the exact class of bug this
// session already found once today in agent-worktree.sh (a hardcoded literal two places needed to
// agree on, silently drifting apart).
export const ABSENT_UPSTREAM_BLOB = '(absent upstream -- delete/modify conflict, no blob to pin)'

export const GUARDED_FILES = [] as const

// Every file that was ever in GUARDED_FILES. Each must still be ACKNOWLEDGED, with a written rule:
// migrating a file out of the zero-conflict claim is a decision, and dropping one entirely -- which
// would silence it in both lists at once -- must not be possible by deleting a single line.
export const MIGRATED_FROM_GUARDED = [
  'web/app.js',
  'web/style.css',
  'web/lang/hu.js',
  'web/lang/en.js',
] as const

// Files that DO conflict today, deliberately, and whose resolution rule is written down (card
// f085fd44). This list is not a second copy of the one above: those files must never conflict,
// these are KNOWN to, and the point of naming them is that the resolution is a decision someone
// already made rather than one improvised mid-merge.
//
// They are listed here for one reason -- so the check below can be about the WHOLE conflict set
// rather than four hand-picked files. Before this, a manual list of four could only ever see what
// it already knew about: three files conflicted for weeks with nothing watching them, and the only
// reason anyone noticed was a human running the dry-run by hand.
export const ACKNOWLEDGED_CONFLICTS = {
  // Card 2a653b4b, self-created 2026-09-04. Converting the module-level `const TMUX =
  // resolveFromPath('tmux')` to a lazy resolver collided with upstream, which had already deleted
  // that const -- and gone FURTHER than this card asks: upstream routes every tmux call through
  // `tmuxInvocationFor` (agent-process.ts) because an agent owning its own OS user runs its own tmux
  // server, so a cross-user connection is refused and the bare binary made /keys and /login answer
  // 500 for exactly the agents most likely to need one. Upstream measured that twice on this install
  // (2026-08-26, 2026-08-27).
  //
  // Resolution: TAKE UPSTREAM WHOLESALE for this file -- it removes the eager const (this card's
  // goal) AND fixes a bug the fork still has. NOT adopted here on purpose: `tmuxInvocationFor` does
  // not exist in the fork at all, so adopting it means pulling from agent-process.ts, whose upstream
  // reconciliation is deliberately deferred (card e80c011a -- 22 hunks on a 1600-line
  // security-critical file, explicitly not to be hand-merged under time pressure). Until that lands,
  // the fork's lazy resolver is the INTERIM fix: strictly better than the import-time throw it
  // replaced, strictly worse than upstream's. Do not resolve this by keeping the fork side.
  'src/web/routes/agent-terminal.ts':
    "take UPSTREAM wholesale -- it deletes the eager TMUX const AND routes through tmuxInvocationFor, which fixes the own-OS-user tmux-server 500s the fork still has; the fork's lazy resolver is only an interim fix until agent-process.ts is reconciled (card e80c011a)",
  // Card 684dda18, self-created 2026-09-02: adopting upstream's resolveKanbanDispatch()
  // (session-down is no longer a silent no-op) appended the fork's own isSelfAdvanceMove/
  // isGenuineSelfAdvanceSwitch below it -- the fork's file is now a strict superset of upstream's
  // (verified: diffing the shared prefix shows zero divergence, the only delta is the fork-only
  // tail). Resolution: keep the fork version wholesale, it already contains everything upstream
  // has plus the fork-only additions.
  // Card 4f15966e (the upstream merge), conflict measured 2026-09-06. NEW entry: this file did not
  // conflict until card dbba0424 landed the fork's own detectsPermissionDialog the same day.
  //
  // BOTH SIDES BUILT THE SAME THING, from the same upstream report (PERMDENY905): the two
  // detectsPermissionDialog implementations are byte-identical apart from ONE line, and even the
  // three regex constants match name for name. So this is convergence, not divergence, and the
  // question is only which of the two footer readings to keep.
  //
  //   fork      const footerRegion = lines.slice(-MENU_FOOTER_REGION_LINES).join('\n')   // 8 lines
  //   upstream  const footerRegion = liveTailRegion(lines, LIVE_FOOTER_REGION_LINES)      // 5 lines
  //
  // Each side fixed a DIFFERENT half, and each still carries the other's gap:
  //   * upstream added liveTailRegion(), which skips a blank tail. That closes the blind spot the
  //     fork filed as card 11b04357 and deliberately did NOT fix in dbba0424 -- measured live: a
  //     real consent prompt with an 18-line blank tail read false on BOTH detectors.
  //   * the fork widened the refinement to 8 lines to match detectsBlockingMenu, because a
  //     refinement that inspects a NARROWER region than the gate it refines re-opens the very gap
  //     it exists to close. Upstream still reads 5 here while its own detectsBlockingMenu reads 8,
  //     so that asymmetry survives upstream.
  //
  // RESOLUTION: NEITHER SIDE WHOLESALE -- take upstream's file, then set this one line to
  // `liveTailRegion(lines, MENU_FOOTER_REGION_LINES)`. That is upstream's blank-tail fix at the
  // fork's region width, and it is the only combination where both measured defects are closed.
  // Everything else in upstream's version of this file is adopted unchanged.
  //
  // Card 11b04357 should be deduped against this: the merge brings its fix.
  'src/pane-state.ts':
    "take upstream wholesale EXCEPT detectsPermissionDialog's footer line, which becomes" +
    " liveTailRegion(lines, MENU_FOOTER_REGION_LINES) -- upstream's blank-tail fix at the fork's" +
    " region width. Upstream reads 5 there while its own detectsBlockingMenu reads 8; a refinement" +
    " narrower than the gate it refines re-opens the gap (fork measurement, card dbba0424). The" +
    " blank-tail half is card 11b04357, which upstream fixes and this merge therefore closes.",

  'src/kanban-dispatch.ts':
    "keep the fork version wholesale -- it is upstream's resolveKanbanDispatch verbatim plus the fork-only isSelfAdvanceMove appended after, zero divergence on the shared part." +
    " Card 7debd869 (2026-09-05): the tail lost isGenuineSelfAdvanceSwitch when Peti had CLAUDE.md's /clear-between-cards rule deleted and its code removed. isSelfAdvanceMove (dispatch-echo suppression) is untouched, so the resolution above is unchanged -- only the symbol list narrowed. The comment block above records the state at the time of the merge and is left as written.",
  // Card 684dda18, self-created 2026-09-02 (add/add): ported this test file from upstream
  // (kanban-dispatch-rearm.test.ts) to cover the db.ts dispatched_at re-arm fix, adapting ONE case
  // to pass force:true on a waiting->in_progress reopen -- the fork's own reviewedCardBlocksInProgress
  // gate (card c4f2de32) blocks that transition without a gate-verdict comment, which upstream has
  // no equivalent of. Everything else is byte-identical to upstream's version.
  'src/__tests__/kanban-dispatch-rearm.test.ts':
    "keep the fork version wholesale -- identical to upstream except the one move() call the fork's reviewedCardBlocksInProgress gate (card c4f2de32) requires force:true on",
  // New conflict (measured 2026-08-26, card b4a7c9c3-adjacent unblock, not caused by that card's
  // own diff): upstream added two new exports to this file -- OPEN_QUESTION_DEFERRAL_CAP_MS and
  // deferralOverride() -- at a point where the fork side of the hunk is EMPTY (the fork's
  // restartBlockedBy() has no successor in this file yet). This is the SAME open-question-deferral
  // feature the src/web/auto-restart-runner.ts entry below already documents as "adopted, purely
  // additive, no fork-side conflict" (re-read 2026-08-26) -- that entry's decision already covers
  // this file's content, it just never got its own key here because src/auto-restart.ts itself had
  // not started conflicting yet. Resolution: adopt both new exports verbatim, nothing to merge
  // against on the fork side.
  'src/auto-restart.ts':
    'adopt upstream OPEN_QUESTION_DEFERRAL_CAP_MS + deferralOverride() verbatim -- fork side of the hunk is empty, and this is the same open-question-deferral feature already adopted per the src/web/auto-restart-runner.ts entry',
  // Card 0c66be37/74181db2, self-created 2026-09-04: a pure ADD/ADD at the tail of
  // KNOWN_HOOK_SCRIPTS. The fork appended 'outgoing-copy-gate.py' (this app now registers that
  // gate into ROLE agents' settings, not only the main agent's); upstream appended
  // 'skill-usage-capture.py' and the /clear continuity pair 'clear-capture.py' + 'clear-replay.py'.
  // Measured by reading BOTH hunks in the failing guard's own output: there is no semantic tension
  // -- the list is "hook script filenames THIS app registers", and each side names different, real
  // hooks that its own side registers.
  //
  // Resolution: UNION, all four names. Taking either side wholesale loses real entries. Which way
  // it fails is worth stating, because the two directions differ: dropping upstream's names leaves
  // ITS hook entries unprunable (they read as foreign, so a missing-file entry is kept forever),
  // while dropping the fork's un-registers a gate this fork actively wires. Neither is acceptable,
  // and neither is the "cheap move" the guard exists to prevent.
  'src/web/hook-registration-guard.ts':
    "union of both tails -- keep the fork's 'outgoing-copy-gate.py' AND upstream's 'skill-usage-capture.py' + 'clear-capture.py' + 'clear-replay.py'; the list is additive by construction and neither side may be taken wholesale" +
    " Re-measured 2026-09-06 (backend3, card 58ebcdc9 landing-block, bcd6ad71..9b3bae69): upstream added ONE more name to its half of the union, 'tool-log-capture.py'. Unlike clear-capture.py/clear-replay.py (still not listed, still do not exist in this checkout -- checked again this round, unchanged), this one is SAFE to add now under the exact test KNOWN_HOOK_SCRIPTS' own comment states: scripts/hooks/tool-log-capture.py EXISTS here, so fileExists is true and the pruner will never treat a registered entry for it as stale. ADOPTED this round -- 'tool-log-capture.py' added to the array, right after 'skill-usage-capture.py'." +
    " Re-decided 2026-09-25 (backend3, card b5b7eb6b child 577db3a7, 9b3bae69bf..3bdb2fb5ad, +11/-2): two additions, neither adopted, both by the SAME fileExists criterion this rule already applies to itself. (1) Four Slack-counterpart names (slack_progress.py, slack_progress_clear.py, slack_progress_reply_clear.py, slack_progress_watchdog.py) -- verified, none of the four scripts exist anywhere in this checkout, and this fork is Telegram-only per its own root CLAUDE.md ('A Telegram kommunikaciot a Claude Code Channels kezeli'), matching the same out-of-scope call already made elsewhere in this file for other Slack/Discord multi-channel additions. (2) 'memory-frontmatter-gate.py' -- verified, does not exist here either. Since this array only matters for a settings.json entry naming a MISSING file (deciding prunable-ours vs. kept-foreign), adding either name today would be inert either way -- but the established criterion for this exact array is 'add only once the file exists', so neither is added. Resolution (the union-of-both-tails construction) unchanged; blob bumped.",
  // BEHAVIOUR-CRITICAL. The fork removed "upgrade to increase your usage limit" from the
  // usage-limit regex (2026-06-30: it matched Claude Code's /upgrade STARTUP HINT, so fresh agents
  // read as limited and got needlessly downgraded). Upstream still has that token AND added a real
  // "session limit" variant (2026-08-08). Resolution: ADOPT the session-limit alternative, KEEP the
  // /upgrade removal. Neither side's file may be taken wholesale -- see the pinned pair in
  // model-fallback.test.ts ("keeps BOTH halves of the fork/upstream resolution at once").
  'src/model-fallback.ts':
    'take upstream session-limit alternative, keep the fork /upgrade removal (never a wholesale side) Round 2 (2026-09-02, fron-ted, landing 5dd4a211, d1ed3c18ba86..93ea8f17a6c9): upstream widened the same regex with the weekly/session wordings measured 2026-08-18 (reached your weekly limit, approaching ... weekly limit, (weekly|session) limit reached) -- adopt those alternatives too; the /upgrade token is STILL present upstream and STILL dropped here. Same principle: union of detections minus the startup-hint false positive.',
  // The test file diverges with the module it tests: fork-only weekly-tier tests plus the pinned
  // resolution pair above. Resolution: keep both sides' cases, drop neither.
  'src/__tests__/model-fallback.test.ts':
    'union of both sides cases -- fork weekly-tier + upstream additions Round 2 (2026-09-02, 38b6e76e9f51..09bc3bf772d1): upstream added one case for the weekly/session wordings; union unchanged, keep it with the fork cases.',
  // The fork restructured this file into a MULTI-REPO aggregate (marveen + mikrob blocks, per-repo
  // results in `repos`); upstream kept the single-result shape and is still adding features to it,
  // e.g. the running `version` in the Updates header (upstream aefa693). So it is not "fork parts
  // are additive" in either direction -- measured 2026-08-14, the fork side currently LACKS that
  // version field. Resolution: keep the fork's aggregate structure, and port upstream's new
  // single-result features onto it one by one.
  'src/web/update-checker.ts':
    'keep the fork aggregate shape, port upstream single-result features onto it' +
    "Re-measured 2026-09-03 (backend2, card 934dc104 landing-block, 24e46f990c7b..c98efe359fd0): upstream reworked its SINGLE-repo checker -- parseGitHubRemote() now prefers an `upstream` remote over `origin` (a fork otherwise asks itself about itself and stays silent forever), branchOnRemote()/remoteIsOwnOrigin() pick the right branch to query, and upstreamMergeBase() takes a base the queried remote actually knows instead of reporting fork-distance. The rule is unchanged and now has concrete work behind it: these are exactly the 'single-result features' to port onto the fork's aggregate shape. Blob bumped." +
    " RE-MEASURED 2026-09-04 (card f27c999b, B-wave 4/6) and the sentence above is MISLEADING, so read this before porting anything: the fork already achieves BOTH of upstream's outcomes, by a different and more general mechanism. (a) 'a fork otherwise asks itself about itself and stays silent forever' does not happen here -- repoConfigs() checks TWO repos explicitly, Szotasz/marveen AND the local origin, and the upstream-update banner reads the marveen entry; upstream's parseGitHubRemote remote-preference is a heuristic for finding the one right repo, which the fork does not need. (b) upstreamMergeBase is already covered: computeStatus tries the raw HEAD compare and, on the measured 404 that a customised fork always produces, falls back to mergeBaseWith(cfg.trackingRef) -- the fork point, which IS a commit the remote knows -- and marks status.fork. Its own comment says this is how the behind-count against Szotasz/marveen@main is measured. Porting upstream's machinery on top would duplicate working logic with a narrower version of it. " +
    "THE ONE GENUINE RESIDUE -- CLOSED 2026-09-05 (card 1140a745), recorded here because a ledger that still calls a fixed thing a follow-up is a ledger nobody trusts. repoConfigs() USED TO HARDCODE branch 'main' for the upstream repo; if Szotasz/marveen ever renamed its default, our upstream check would turn into a permanent error string and the banner would go quiet -- the same silent-blindness shape this entry is about, one level over. It now asks GitHub for the default branch (upstreamDefaultBranch(), fail-soft to 'main' on any failure) and derives BOTH the API branch and the local trackingRef from that one resolved value. The second half was NOT in the original note and matters more than the first: mergeBaseWith() returns '' for an absent ref and computeStatus reads that as behind = 0 with NO error, so fixing only the branch would have swapped one silent blindness for another. Upstream's own branchOnRemote()/fetchDefaultBranch() machinery is STILL not ported, for the reason above -- its remote-preference heuristic solves a problem this fork does not have." +
    " RE-MEASURED 2026-09-05 (mikrob, landing-block on card 75c2dbb7/efaf8926's worktree): upstream c98efe359fd0..b4dffa346e8f hardens ITS OWN branchOnRemote()/upstreamMergeBase() -- two new exported helpers (branchExistsOnOrigin, originHasTrackingRefs) so 'origin is ours' is verified against real remote-tracking refs instead of assumed from the naming convention, closing two bugs upstream's own comments describe measuring (a branch-name mismatch silently read as behind:0 for nine days, and a merge-base candidate-order bug that reported 161 commits of fork-distance against a real backlog of 4). All of it lives inside the exact machinery the entry above already decided NOT to port -- the fork's parallel mechanism (repoConfigs' two explicit repos, computeStatus's raw-compare-then-mergeBaseWith(cfg.trackingRef) fallback) never relies on the origin/upstream naming convention this fixes, so neither bug can occur here. No exec/network/credential/eval pattern in the diff (execFileSync calls are git show-ref/for-each-ref against local refs, same trust level as the merge-base call already in this file). Nothing to port, nothing to re-open. Blob bumped." +
    " ROUND 2026-09-06, card 50af1a27 (3c cluster). Pin current, one three-way conflict, and it is the standing one this entry has always been about: the fork's consolidated USAGE_LIMIT_FRAGMENTS array (card 115c21e7) against upstream's inline regex. KEEP OURS, for two independent reasons, and BOTH were re-measured rather than quoted. (a) Upstream's alternation still carries 'upgrade to increase your usage limit', the STARTUP-HINT false positive this fork removed on 2026-06-30 -- a theirs-merge downgrades every freshly-booted agent. (b) Upstream's SHAPE is not ERE-safe: it uses (?:...) and \\d, and `grep -E` warns '? at start of expression' on it (measured). That breaks the load-bearing property behind store/session-limit-pattern.json, which six non-TS consumers compile with bash grep -E and Python re. THE ONE THING UPSTREAM HAS THAT WE DO NOT is the extra '(?:\\w+ )?' term in the 'approaching' alternative, and I nearly adopted it before reading far enough: the JSON's own _comment records that card f27c999b (2026-09-04) considered and DECLINED exactly that term, because no MEASURED banner string needs it and an unbounded word wildcard in this detector can cause a false model downgrade -- the same class as the excluded /upgrade hint. My discriminating example ('approaching your weekly usage limit') is SYNTHETIC, invented to probe the regex, not observed in production, so it is not evidence that overturns a decision made on the absence of measured strings. The prior decision stands; reopen it only with a captured banner. Blob unchanged.",
  // The TEST-SIDE MIRROR of the entry above, conflicting for the same reason (measured 2026-09-05,
  // card 1140a745). Both sides appended a new describe block at the tail of a file that ended at
  // line 60, so the two tails collide, and the import line a few lines above collides with them.
  //
  // Upstream's appended block exercises remoteIsOwnOrigin(), branchOnRemote() and a
  // parseGitHubRemote(root) that takes a directory argument. NONE of those are takeable here, and
  // that was measured rather than assumed: grep finds no remoteIsOwnOrigin and no branchOnRemote
  // anywhere in this fork, and the fork's parseGitHubRemote takes no arguments. Upstream's cases
  // would not compile against this tree. So this is not a preference between two working
  // alternatives -- it is the same deliberate non-port the entry above records, seen from the
  // test side.
  //
  // Resolution: KEEP THE FORK SIDE WHOLESALE for both hunks -- the fork's tail block (upstream
  // default-branch resolution, card 1140a745) and the fork's widened '../web/update-checker.js'
  // import. Upstream's `afterAll` addition to the vitest import belongs to its block and is unused
  // without it, so it drops out with it. This entry is BOUND to the one above: if that machinery is
  // ever ported, port upstream's cases in the same change. Do not resurrect them alone -- a test
  // file is the one place where taking the other side wholesale looks harmless and silently deletes
  // coverage.
  'src/__tests__/update-checker-branch.test.ts':
    "keep the fork side wholesale -- upstream's appended block tests remoteIsOwnOrigin/branchOnRemote/parseGitHubRemote(root), none of which exist in this fork (the deliberate non-port recorded on src/web/update-checker.ts), so it cannot compile here; the fork's own tail block and widened import stay, and upstream's unused afterAll import drops with its block. Revisit ONLY together with the src/web/update-checker.ts entry." +
    " RE-MEASURED 2026-09-05 (mikrob, same landing-block round as the update-checker.ts re-read above): upstream 71a277dd1ffa..8084721190d9 adds tests for branchExistsOnOrigin/originHasTrackingRefs/upstreamMergeBase (UPDATEBRANCH904) -- none of which the fork imports, for the same reason recorded on src/web/update-checker.ts (the fork's parallel two-repo mechanism never relies on the origin/upstream naming convention these functions verify). Still cannot compile here; still keep the fork side wholesale. Blob bumped.",
  // ORIGINAL entry (2026-08-16, card 78c14372) merged `agentDir` (fork) + `readAgentClaudeConfigDir`
  // (upstream) onto one import line. RE-MEASURED 2026-09-01 (heartbeat reconciliation): upstream
  // replaced its own `readAgentClaudeConfigDir` with `resolveAgentConfigDirForRead` (new module,
  // ./claude-plans.js) -- confirmed by reading configDirFor()'s own comment in the merged body
  // (line ~143): the old helper returned a stale transcript on an auto-provisioned agent dir
  // instead of null, "worse than the null this comment warns about, because the gate then believes
  // it can see". `readAgentClaudeConfigDir` has zero remaining call sites in this file (grep
  // confirms) -- dead after the replacement. Upstream also added `sendPromptToSession` to the
  // agent-process.js import, used at the (unconflicted, auto-merged) wake-delivery call site
  // ~line 571. `agentDir` (fork) is still used (line ~130) and stays. Resolution: three import
  // lines -- `{ listAgentNames, agentDir } from './agent-config.js'`,
  // `{ resolveAgentConfigDirForRead } from './claude-plans.js'`,
  // `{ agentSessionName, capturePane, sendPromptToSession } from './agent-process.js'` -- drop
  // `readAgentClaudeConfigDir` (dead, superseded), adopt both new upstream imports (their usage
  // sites already merged in clean, this was only ever the import line colliding).
  'src/web/context-restart-gate-runner.ts':
    "three import lines: { listAgentNames, agentDir } from './agent-config.js' (fork's agentDir stays, still used), { resolveAgentConfigDirForRead } from './claude-plans.js' (upstream, replaces the now-dead readAgentClaudeConfigDir -- fixed a stale-transcript bug), { agentSessionName, capturePane, sendPromptToSession } from './agent-process.js' (upstream's sendPromptToSession, used at the wake-delivery call site) -- drop readAgentClaudeConfigDir entirely, zero remaining call sites Re-read 2026-09-03 (card 3bd18e70, blob 268fc2e6): upstream replaced sendPromptToSession with sendSystemDirective from './system-directive.js' at the wake-delivery call site (GUARDHITELES903); that import line and the call site sit outside the conflict hunk and auto-merge, so the only conflicting hunk is still the agent-config/claude-plans import pair -- resolve as above, drop readAgentClaudeConfigDir." +
    " ROUND 17, 2026-09-06 (card 26ab08a2's landing-block, 268fc2e6 -> 83b90ef1, +42/-2). THIS ONE IS DIFFERENT FROM THE USUAL BUMP, AND SAYING SO IS THE POINT: the increment lands ON the import block this rule decides, not outside it. Upstream #1202 (LEDGERACK905) swaps hasOpenInboundQuestion for openInboundQuestionMessageId in that very import list, and adds two things below it -- drainSurfacedMessageId(), which reads store/.ledger-drain-<agent>, and a PURE openQuestionBlocks(openMessageId, surfacedMessageId) holding the gate only until the drain has actually SHOWN the agent the message. The fork side measured, not assumed: this file imports hasOpenInboundQuestion (line 18) and calls it once (line 410), and the fork's own agentDir import that this rule protects is untouched by the change. NOT ADOPTED this round, and the reason is mechanical rather than a judgement: it is HALF of a two-file change whose other half is the new db.ts export, and db.ts here has zero occurrences of openInboundQuestionMessageId (measured). Adopt-together-or-neither, on a card with a gate. The import-pair resolution above is unchanged; what changes is that a future merger will now see a THIRD line moving in the same hunk. *** THE STATED GROUND IS NO LONGER TRUE, MEASURED 2026-09-12 (card 66ad1f95). This round refused the change because \'db.ts here has zero occurrences of openInboundQuestionMessageId\'. db.ts now DECLARES it (export function openInboundQuestionMessageId), context-restart-gate-runner.ts imports AND calls it, and drainSurfacedMessageId / openQuestionBlocks are present too -- so upstream #1202 IS adopted here, whole. Nothing announced that: it arrived while the git history no longer showed it as a difference (see the agent-scaffold entry for why). The CODE is not in question; this sentence was. Do not re-refuse it on the strength of the paragraph above -- reverting an adopted, working two-file change would be a fresh decision on its own card. An ACKNOWLEDGED_FORK_ANCHORS entry now watches the symbol, so a silent reversal in either direction fires on the next landing." +
    " Re-decided 2026-09-25 (backend3, card b5b7eb6b child 577db3a7, 83b90ef157..1c25459cd3, +109/-28): the two decided points -- the fork's LOCAL configDirFor (resolveAgentConfigDirForRead, readAgentClaudeConfigDir dropped) and the already-adopted #1202 openQuestionBlocks -- verified UNCHANGED on the fork's actual current file (line-checked directly). Upstream, meanwhile, EXTRACTED configDirFor (plus a new newestMainConfigRoot) out of this file into a brand-new shared module, src/web/main-transcript-root.ts, which does not exist here, specifically to deduplicate a SECOND local copy of the same function that context-guard-runner.ts also carries (verified: that file still has its own separate local configDirFor, line 210) -- AND fixed a real bug in the extracted version: the main agent's OWN isolated config root (a channels session running its own CLAUDE_CONFIG_DIR) was never searched, via mainConfigRoots() from inbound-probe.ts (also absent here, verified zero hits repo-wide). This is the SAME TOKENVAK915 gap already flagged twice this round (card 61817eb9's docs/token-usage.md entry, and again below in src/web/token-usage.ts's own re-decision) -- a third, independent sighting of the identical fix, now with its clearest code home: a dedicated module upstream built expressly to carry it. NOT adopted here (a multi-file extraction + behaviour change, not a rider on this rule's decided import pair) -- named as the strongest follow-up candidate for whoever opens the TOKENVAK915 card, since adopting it here would also retire BOTH forks' duplicated local copies. Four more purely-additive, non-overlapping changes in the same diff, none touching the decided points, also not adopted, named rather than taken: (1) TMUXWINDOWATTR920 -- getPanePid pipes tmux's stderr through the logger instead of letting it print undated onto the process's own stderr (measured upstream: ~3000 unattributed lines); (2) GATEMTIME922 -- msSinceTranscriptWrite prefers a real last-conversation-turn timestamp over file mtime, because an idle session's untimestamped bookkeeping writes (atis-latch, mode, etc.) keep the mtime moving forever and upstream measured two live cases (240 minutes, then 12+ hours) where this alone caused a false 'not stuck' read; (3) GATEDEADLOCK922 -- child-process age is now logged next to its args, and a block reason unchanged for 120+ minutes gets escalation wording in the Hungarian alert text, naming the state a finding rather than patience; (4) GATESENDER922, flagged with EXTRA weight because it is SECURITY-RELEVANT and this fork's root CLAUDE.md names this exact alert prefix: the persistent-block alert is currently sent via `createAgentMessage(name, MAIN_AGENT_ID, ...)` -- FROM the watched agent's OWN name -- verified live on this fork's actual file (line 776-781, unchanged by this diff). Upstream's fix sends it `createAgentMessage('system', MAIN_AGENT_ID, ...)` instead, with a new GATE_ALERT_ORIGIN_NOTE and an explicit '(Tajekoztatas, nem muveletkeres.)' suffix clarifying it is informational, not a directive. This fork's own system-directive authentication rule (CLAUDE.md, 'Rendszer-direktiva hitelesites') names `[CONTEXT-RESTART-GATE]` BY PREFIX as a message type requiring msg_id-based authentication when it requests action -- an alert that arrives spoofed as the watched agent's own name is exactly the ambiguity that rule exists to close, even though today's alert is informational rather than action-requesting. Recommended: MikroB should route this one to Cybersec specifically, not just note it as a passive adoption candidate. Resolution at the two decided points unchanged; blob bumped." +
    " EXECUTED 2026-09-28 (backend3, card d79a69b5, upstream 26ac8c83): TWO of the four named-but-not-taken items from the round above are now adopted, verbatim, as CMD920 A2's own diff happened to carry them -- (1) TMUXWINDOWATTR920: getPanePid's tmux stderr now piped through the logger via the new src/web/tmux-stderr.ts (tmuxStderr, ported standalone since 26ac8c83 itself does not create it -- it already existed upstream at 26ac8c83's parent); (2) GATEMTIME922: msSinceTranscriptWrite now takes (configDir, agentForLog) and prefers readLastConversationTsFromProjectDir over file mtime, exactly as this entry described (see the src/web/active-model.ts entry's own EXECUTED note for where those two reader functions landed). The OTHER two named items are explicitly NOT touched by this round and remain open exactly as this entry left them: GATEDEADLOCK922 (escalation wording) and GATESENDER922 (the security-relevant alert-sender spoofing fix this entry recommends routing to Cybersec) -- neither was part of 26ac8c83's diff, so there was nothing to adopt or refuse this round. The decided import-pair (configDirFor/resolveAgentConfigDirForRead) is unchanged; configDirFor itself gained `export` (see this file's own header comment near the function for why: six new command-surface files needed it, and upstream's main-transcript-root.ts extraction is still the deferred item this entry's own 2026-09-25 paragraph names). Blob bumped to 26ac8c83's." +
    " EXECUTED 2026-10-11 (backend3, card 517fdcc5 upstream batch 10, 89bc8417..ab5325c0): the two items d79a69b5's entry left open -- GATEDEADLOCK922 and GATESENDER922 -- are BOTH now live in this file (verified directly: GATEDEADLOCK922's escalation wording at the child-process-age block, GATESENDER922's 'system' alert sender at the persistent-block alert, grep-confirmed present). They came in through THIS batch's clean auto-merge -- the import-pair hunk this rule decides was untouched by them, so they never surfaced in this rule's own conflict list, and the round that landed them (517fdcc5) wrote the opposite in its own REVIEW/DECISIONS.md tail, describing both as still-deferred based on the PRIOR round's text rather than re-checking the file this batch actually produced. Caught by a RedHat NO-GO (517fdcc5 delta-gate, comment 16377) after the two tests pinning this exact behaviour (part of 'the persistent-block alert' describe block in context-restart-gate-wiring.test.ts) were deleted in the same commit on the stale assumption, leaving the live code untested. Corrected: tests restored (1780f1bd, one-line agentConfigRoot mock fix), this entry corrected. Lesson for future rounds: a prior round's 'remains open' note describes THAT round's diff, not a standing fact -- re-verify against the file a NEW round's merge actually produces before repeating it.",
  // The SAME one-line import class as the entry above, one file over (measured 2026-08-22 on
  // upstream/develop 317937dc). Both sides appended a binding to the SAME import from
  // './web/agent-scaffold.js': the fork's `ensureNpmProtectGuard`, upstream's
  // `ensureSkillsPathTrapSection`. Nothing else in the 400-line file diverges, and neither name
  // exists on the other side, so there is nothing to weigh. Resolution: keep both bindings on one
  // line. Taking either side wholesale silently drops a guard or a warning nobody would miss until
  // it failed to appear.
  // Re-read 2026-08-25 (card 9ef96512, blob 79ba29b7): upstream now also imports
  // watchEgressAllowlistForReaderRender and wires a call in the same hookDecision.register
  // branch (EGRESSRENDER824). Import line conflict grows: fork adds ensureNpmProtectGuard,
  // upstream now adds ensureSkillsPathTrapSection + watchEgressAllowlistForReaderRender.
  // Adopt the watcher call alongside the merged import.
  // Re-read 2026-08-26 (card fbb36b41): upstream added listAllAgentNames to the same
  // agent-config import (HBGATEWIRE826 -- hidden/technical agents were skipping
  // hook-seeding because the hook-seed loop used listAgentNames, which filters
  // .hidden-from-dashboard; heartbeat-worker then ran with zero dashboard-side
  // hooks). listAgentNames stays imported too -- a SEPARATE, unrelated call
  // (watchEgressAllowlistForReaderRender) still legitimately wants the
  // dashboard-visible-only list. Adopted: merged import with BOTH names, swapped
  // only the hook-seed loop's call site to listAllAgentNames(). Still a single
  // hunk, no other conflict in the file. Landed via the F5 cutover merge (72f5f13b).
  // Re-read 2026-09-01 (heartbeat reconciliation, blob moved to 42406c87): upstream added ONE more
  // import to the same merged line -- ensureAgentProvenanceHook -- plus a cosmetic comment-casing
  // hunk (upstream: "listALLAgentNames", fork: "listAllAgentNames"; camelCase is the real symbol
  // name, kept as-is). Verified the new import's call-site (`agent-scaffold.ts` line ~523) is NOT a
  // fork call-site at all today (grep: fork src/web.ts never calls it) and merges CLEANLY on its own
  // (not one of this file's two conflict hunks) -- so adopting the import is the only change this
  // hunk needs. Checked what it does: an idempotent per-agent hook installer (settings.json
  // UserPromptSubmit, guarded by isUnsafeHookCommand, same shape as the fork's own
  // ensureNpmProtectGuard/ensureBlastRadiusGuard installers) -- additive, no fork-side conflict.
  'src/web.ts':
    'merge import line (ensureNpmProtectGuard from fork + ensureSkillsPathTrapSection + watchEgressAllowlistForReaderRender + listAllAgentNames + ensureAgentProvenanceHook from upstream, all on one line, keep listAgentNames too), adopt upstream watchEgressAllowlistForReaderRender call (EGRESSRENDER824), the hook-seed loop\'s listAllAgentNames call-site swap (HBGATEWIRE826), and the new ensureAgentProvenanceHook import (its call-site auto-merges cleanly, verified additive/idempotent) -- keep fork\'s "listAllAgentNames" comment casing, no other conflict in the file Re-read 2026-09-03 (card 3bd18e70, blob 6ed7224c): upstream added ensureSystemDirectiveAuthSection to the same agent-scaffold import (GUARDHITELES903) -- merge it onto the one import line too; its ensureSystemDirectiveAuthSection(MAIN_AGENT_ID) call, the new tryHandleHeartbeat import and its route-chain call are additive and auto-merge. Same conflict, one more name.' +
    "Re-measured 2026-09-03 (backend2, card 934dc104 landing-block, 6ed7224c0882..a515f9c8750b): upstream added a desktop-lock route (its own import line, one route-chain call, one 60s TTL sweeper). None of it touches the agent-scaffold import line this rule is about; all three hunks are additive and auto-merge. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-05 (mikrob, landing-block): upstream a515f9c8750b..1906c636641e adds a top-level import (isMalformedBodyError from a new web/malformed-body.js, which the fork does not have) and hardens the request-handler's catch block to answer 400 with route/method/bytes in the log instead of a bare 500 for a malformed JSON body -- a real, reasonable fix (measured against two live incidents in upstream's own log), but a new file + a new response shape is its own decision, not a rider on unblocking every other fork's landing. Does not touch the agent-scaffold import line or either BEGIN/END section-writer block this entry decides. Not adopted this round; candidate for a future round. Blob bumped." +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 landing-block, round 15). Upstream added ensureTelegramCopyGate to the same agent-scaffold import line this rule is about, plus one call in the hook-backfill loop and its log line (GATECOPY828). NOT adopted, and this one needs a WARNING rather than a plain skip: it is the SAME capability the fork already wires in that loop as ensureOutgoingCopyGate (card 74181db2, line 620), so a future merge that takes upstream's name IN ADDITION would wire outgoing-copy-gate.py twice into every sub-agent, under two different matchers. One or the other, never both. Everything else this rule decides (the import-line union, watchEgressAllowlistForReaderRender, listAllAgentNames, ensureAgentProvenanceHook, ensureSystemDirectiveAuthSection) is untouched. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-25 (backend, card f5536a70, round 16, fork/upstream re-decision). Upstream added SEVEN more names to the same agent-scaffold import line (ensureProjectRootInClaudeMd, ensureBashEgressDeny, ensureBashEgressParser, ensureMemorySearchLabelSection, ensureFleetAuthSection, ensureEvidenceSection, ensureMcpListChannelSection), plus new top-level imports (mainAgentConfigDirIfSeparate from a new web/agent-process.js, tryHandleClaudePlans/tryHandleCustomProviders route handlers, startKanbanArchiveRunner) and a dashboard-URL isTTY-gating hardening (the bootstrap URL with the bearer token no longer prints to a redirected, non-interactive stderr stream -- a real credential-exposure fix, measured against launchd's own error-log capture on upstream's side). Checked against the fork's CURRENT src/web.ts (not the stale recorded blob): ensureBashEgressDeny, ensureMemorySearchLabelSection and mainAgentConfigDirIfSeparate are ALREADY present here (adopted through an intermediate round not individually logged in this entry) -- the import-line union rule already covers them, nothing to redo. Genuinely absent: ensureProjectRootInClaudeMd (HOSTMOVE923, CLAUDE.md re-anchoring for a worktree instance), ensureBashEgressParser (EGRESSPARSER923), ensureFleetAuthSection, ensureEvidenceSection, ensureMcpListChannelSection, tryHandleClaudePlans, tryHandleCustomProviders, startKanbanArchiveRunner (web/kanban-archive-runner.ts does not exist here), and the dashboard-URL TTY-gating hardening -- eight items, each a real ADOPTION decision (new files, new routes, or a security hardening), not a passive comment/import-line resolution. Raised together on follow-up card 965b0b2b (the two prior 'raised on card 6c6d471a' items never got an actual kanban card, per this round's own check -- not repeating that gap here). Resolution at the agent-scaffold import-line conflict point unchanged (union all names, including the newly-adopted seven, at the next real merge); blob bumped." +
    " CORRECTION 2026-09-25 (Cybersec, card f5536a70 NO-GO F1 HIGH, komment 6862, verified directly against the fork's src/web.ts and src/web/bootstrap-notice.ts before writing this paragraph). THE TTY-GATING ITEM ABOVE IS WRONG -- calling it 'a real credential-exposure fix' worth adopting is a REGRESSION, not a hardening. The fork does NOT still have the vulnerable bootstrapUrl-with-token pattern upstream's isTTY-gate is protecting: card 62631948 (commit 8ca85761, src/web/bootstrap-notice.ts) already replaced it wholesale. renderBootstrapNotice(port, tokenPath) prints ONLY the dashboard URL (no token) and an instruction to `cat` the 0600 token file -- on EVERY stream, TTY or not, per its own header comment ('the token is not printed at all ... stderr is captured by the service manager'). Upstream's isTTY-gate is WEAKER: on a non-interactive stream it prints the safe path-only message, but on `process.stderr.isTTY === true` it still writes the full `http://127.0.0.1:<port>/?token=${DASHBOARD_TOKEN}` URL verbatim (confirmed against the recorded diff hunk, blob b69c9dcb region). In this fleet a TTY is typically a tmux pane, which scrollback and this fork's own context-guard pane-snapshot mechanism (store/context-guard-last-pane-<agent>.txt) persist -- so upstream's 'fix' would put a root-equivalent bearer token into exactly the kind of long-lived, multi-reader capture the fork's own version was built to avoid. RESOLUTION FOR THIS ITEM, CORRECTED: KEEP the fork's renderBootstrapNotice() wholesale; the TTY-gating hunk is NOT ADOPTABLE, full stop, not merely deferred to a follow-up round. It is removed from card 965b0b2b's item list (see that card's own updated description). The other seven ensureXxx/tryHandleXxx/startKanbanArchiveRunner items this entry raised remain genuine, undecided ADOPTION questions -- this correction touches only the TTY-gating item. See ACKNOWLEDGED_FORK_ANCHORS['src/web.ts'] for the tripwire watching this refusal." +
    " RESOLVED 2026-10-09 (backend, card 965b0b2b, the seven remaining items). First, a correction: tryHandleClaudePlans is NOT absent -- it was adopted through an intermediate round not individually logged in this entry (present today at src/web.ts, src/web/routes/claude-plans.ts, src/__tests__/claude-plans-routes.test.ts), leaving six genuinely open decisions, not seven. ADOPTED (three, low-risk, verified against the fork's CURRENT mechanics before porting, not assumed from upstream's prose): ensureFleetAuthSection/buildFleetAuthBody (the CLAUDE_CODE_OAUTH_TOKEN/store/.claude-oauth-token/MAIN_AGENT_ISOLATED_CONFIG/MAIN_AGENT_CONFIG_DIR/claudeConfigDir facts it documents all verified present and in active use here); ensureMcpListChannelSection/buildMcpListChannelBody (the claude-mcp-list-kills-the-channel-plugin warning, ADAPTED -- the trailing pointer to docs/mcp-list-channel-plugin.md dropped, since that measurement doc was never ported); and startKanbanArchiveRunner, which turned out to fix a REAL bug in THIS fork's own src/db.ts, not just upstream's -- listKanbanCards() was running the auto-archive UPDATE inline on every board read (confirmed by reading the function before touching it), exactly the 'measuring the kanban changed the kanban' failure upstream's comment describes. Extracted to sweepArchivedKanbanCards() + src/web/kanban-archive-runner.ts, wired into web.ts the same way as its sibling runners (webOnly-guarded start, clearInterval on shutdown); the pre-existing kanban-archive-stale-updated-at.test.ts updated to call the sweep function directly instead of relying on listKanbanCards()'s former side effect, plus a new case pinning that listKanbanCards() no longer archives anything. DEFERRED, not refused (own follow-up card each, not built this round): ensureProjectRootInClaudeMd/HOSTMOVE923 -- a genuinely useful host-move re-anchoring mechanism, but upstream's INSTALL_ANCHORED_SUFFIXES list is upstream's OWN generated-content shape (store/.dashboard-token, scripts/hooks/, scripts/recipient-ledger.mjs, scripts/skill-lint.mjs); this fork's generated CLAUDE.md content differs and needs its OWN suffix list enumerated before the mechanism means anything here, not a blind port. ensureEvidenceSection/buildEvidenceBody -- the 'facts vs. speculation' discipline text is sound, but its embedded recipe references scripts/recipient-ledger.mjs and store/verified-recipients.json, NEITHER of which exist in this fork; porting the text without the ledger system it instructs agents to use would teach a command that fails. tryHandleCustomProviders -- a full new credential-handling REST surface (GET/POST/DELETE /api/custom-providers, backed by a new src/web/custom-providers.ts this fork does not have); real new attack surface warranting its own PRD-sized review (API contract, auth-header storage, validation), not a rider on this round. NOT ADOPTED (own ACKNOWLEDGED_FORK_ANCHORS entry below, 'scripts/hooks/bash-egress-parser.mjs' key): ensureBashEgressParser/EGRESSPARSER923 -- a DENY-LIST PreToolUse hook parsing Bash commands for external-URL shapes a command-name deny list misses (plain http://, interpreter one-liners, variable-held URLs). This fork's OWN scripts/hooks/bash-egress-guard.py is an ALLOWLIST-based judge over the same threat surface, already hardened this same session (card 4ed64b20) against the function/alias indirection class upstream's own hook explicitly admits it does not close either ('what this does not close' in its header). Adopting a second, independently-maintained Bash PreToolUse hook built on a weaker paradigm for the same ground is the same duplicate-wire hazard GATECOPY828 names two paragraphs above (ensureTelegramCopyGate vs. ensureOutgoingCopyGate) -- not an addition." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO): re-verified the TTY-gating refusal (2026-09-25 correction) still stands -- upstream's current blob still prints the full bootstrapUrl-with-token verbatim when process.stderr.isTTY, grep-confirmed at its current location; this fork's renderBootstrapNotice() KEPT, unchanged. The agent-scaffold import-line union pattern still applies: upstream added ensureAgentIdHeaderSection and ensureMessageCloseSection to the same line, BOTH ALREADY PRESENT in this fork's current web.ts (grep-verified, called on MAIN_AGENT_ID) -- the import-line union already covers them, nothing to redo." +
    " CORRECTION, SAME ROUND: an initial pass over this file WRONGLY claimed a long list of 'substantial new infrastructure, NONE adopted' by pattern-matching the upstream-vs-upstream diff text instead of grepping the fork's own current web.ts for each symbol -- exactly the ea86a362-class mistake this card's own corrections on other files warn about, made here instead of caught here. Re-checked properly, by grep against this fork's actual src/web.ts: operatorGateDecision/readOperatorAccess/tryHandleOperatorAccess/tryHandleOperator (DASHOPERATOR1005) -- PRESENT, wired before every other route handler (line ~206). registerBuiltinCommands/tryHandleCommands/initCustomCommands/tryHandleCustomCommands (CMD920 command registry, src/web/builtin-commands.ts + custom-commands.ts + routes/commands.ts + routes/custom-commands.ts) -- PRESENT, called/wired. tryHandleVideoReview (src/web/routes/video-review.ts) -- PRESENT. startMidTurnCommandWatcher (src/web/midturn-commands.ts) -- PRESENT. startHeartbeatGapGuard (HBFABRIC1003, src/web/schedule-runner.ts) -- PRESENT. sweepModelHold/armHoldExpiryFromFile/runPendingWrite (src/web/main-model.ts, src/web/pending-write.ts) -- PRESENT, wired via setMainSweepHook. ensureRotationHeartbeatTask (src/web/claude-rotation-heartbeat.ts) -- PRESENT. ALL RETRACTED as open; they are DONE. GENUINELY still missing, re-verified by grep rather than assumed this time: (a) tryHandleKanbanProjects / src/web/routes/kanban-projects.ts -- file does not exist, route not wired. (b) setOwnerChatMissingSink / createAgentMessage-on-owner-chat-missing (card 3ed09d25-named upstream-side) -- zero hits anywhere in src/. (c) topic-commands.ts / registerTopicCommands / telegramTopicsEnabled -- file does not exist, consistent with TELEGRAM_TOPICS_ENABLED already confirmed missing on the config-registry.ts entry. (d) ensureChildClaudeGuard -- genuinely new, cross-referenced with the agent-scaffold.ts entry's own (a) item, same function, not a separate decision. NOT adopted here -- four independent items, named as follow-ups; none is auth-critical in the way the now-retracted operator-gate claim would have been, which is exactly why the error above was worth catching rather than leaving as a false 'high priority, unaddressed' flag. Blob re-pinned; genuinely open decisions for this file are now: the pre-2026-10-09 six-item list (unchanged, some already resolved per that round's own note) plus (a)-(d) above.",
  // The call-site half of the same upstream change, and the same INDEPENDENT-ADDITIVE class as
  // src/db.ts below rather than a disagreement (measured 2026-08-22). Two hunks, both caused by the
  // two sides adding a DIFFERENT CLAUDE.md section-writer at the same insertion point, each with
  // its own BEGIN/END markers and its own regex: the fork's `ensureLocalFirstSection` (the
  // local-LLM-first standing reminder, card 3828a2b6) and upstream's `ensureSkillsPathTrapSection`
  // (the `.claude-config/skills` symlink trap, SKILLUTCSAPDA822). They follow the same five-rule
  // idempotency contract, write disjoint marker pairs, and neither reads or overwrites what the
  // other writes -- both blocks can coexist in one CLAUDE.md, which is what an agent should get.
  // Resolution: keep BOTH functions, either order -- union, not a pick -- and add both to the
  // startAgentProcess() call chain. The second hunk is only the two functions' shared tail
  // (read/replace-or-append/write); keeping both bodies gives each its own copy of it.
  // NOT a fork-vs-upstream disagreement about the same code: the two sides changed
  // DIFFERENT things in one file (measured 2026-08-23 against upstream/develop, merge-base
  // ea7ed17c). Fork side: e48a6075 deleted keychainDelete() as verified-dead (card 9568c04b)
  // and touched nothing else. Upstream side: a real availability/security fix -- a 5s timeout
  // on every `security` call (a locked keychain pops a GUI prompt and blocks forever;
  // VAULTKEY822 measured a 48-minute HTTP outage from exactly that) plus keychainRetrieveStatus(),
  // which separates errSecItemNotFound ("the keychain answered, there is no key") from every
  // other failure, so a locked keychain can no longer read as "no key" and trigger a silent key
  // swap (VAULTUJKULCS822). Upstream also re-added keychainDelete() with the timeout.
  // Measured on upstream/develop: keychainRetrieveStatus IS live (src/web/vault.ts:102), while
  // keychainDelete has NO production caller there either -- its only reference is a mock stub in
  // vault-master-key.test.ts, so the fork's dead-code finding still holds on both sides.
  // Resolution: ADOPT the timeout + keychainRetrieveStatus + the errSecItemNotFound distinction,
  // KEEP the fork's deletion of keychainDelete. Neither side wholesale: taking the fork's would
  // drop a fix for a measured outage, taking upstream's would resurrect dead code the fork
  // deliberately removed. If keychainDelete ever gains a real caller upstream, it comes back
  // WITH that caller, not before. (The extra key in the upstream test's mock factory is
  // harmless -- vi.mock does not check the factory against the real module's exports.)
  'src/web/keychain.ts':
    'adopt the upstream timeout + keychainRetrieveStatus + errSecItemNotFound handling, keep the fork deletion of the dead keychainDelete -- never a wholesale side',
  // Re-read 2026-08-25 (card 9ef96512, blob 3082c145): upstream grew significantly --
  // kanban-write gate (agentGetsKanbanWriteGate/injectKanbanWriteGate, heartbeat-only),
  // quarantineReader refactor to project scope (EGRESSRENDER824: main-agent reader now in
  // PROJECT_ROOT/.claude/agents for live-reload on spawn, not ~/.claude/agents), legacy cleanup,
  // and watchEgressAllowlistForReaderRender (file-watcher re-renders reader prompt on
  // egress-allowlist.json change). All additive. Section-writer rule still applies for the
  // ensureLocalFirstSection / ensureSkillsPathTrapSection conflict. Extend to ADOPT the
  // kanban-write gate, quarantineReader project-scope refactor, and watcher from upstream
  // alongside the fork's section-writer, neither side taken wholesale.
  'src/web/agent-scaffold.ts':
    "keep BOTH section-writers (fork ensureLocalFirstSection + upstream ensureSkillsPathTrapSection), AND adopt upstream kanban-write gate (agentGetsKanbanWriteGate/injectKanbanWriteGate), quarantineReader project-scope refactor (EGRESSRENDER824), and watchEgressAllowlistForReaderRender -- all additive, none taken wholesale. Re-read 2026-08-26 (card 72f5f13b, unblocking fbb36b41/489dae5f landings): upstream moved AGAIN since this rule was written (added findDuplicateJsonKeys dup-key detection in ensureAgentHooks, HEARTBEAT_AGENT_ID import, EMAIL_GATE_MATCHER/emailGateMatcherStale export) -- 22 diff hunks total against a 1600-line security-critical file (fleet-wide hook wiring: git-protect/npm-protect/blast-radius/pentest-install guards live here). NOT safe to hand-merge under time pressure just to unblock a landing. The fork's own guards (git-protect/npm-protect/blast-radius/pentest-install, unchanged in this diff) remain authoritative and untouched on live develop. Full reconciliation of ALL upstream additions (this round's + the previously-acknowledged kanban-write-gate round) is done and build+test-verified in the disposable card-72f5f13b merge worktree, pending the Peti-supervised F5 cutover (card 5c134edf) -- that is where this file's real sync lands, not a piecemeal live-develop patch." +
    "Re-measured 2026-09-03 (backend2, card 6500e1d3 landing-block, 2a72fb5c7f38..936cdac15d5c): upstream threaded a new AGENT_API_ORIGIN through resolveDashboardOrigin, giving it a third parameter and the precedence AGENT_API_ORIGIN > DASHBOARD_PUBLIC_URL > localhost. Its reason is measured, not stylistic: on a single-host install behind hairpin NAT the public name resolved but its 443 was unreachable FROM THE HOST, so 73 generated curl examples across 18 agent CLAUDE.md files pointed at a dead address and returned curl exit 7 -- nothing the agent could even surface. An empty AGENT_API_ORIGIN keeps the old behaviour byte-for-byte. None of it touches the section-writers, the kanban-write gate or the quarantineReader scope that this rule decides. Resolution unchanged; blob bumped. The 'not safe to hand-merge under time pressure' warning above STILL STANDS and is not weakened by this bump. FORK-ONLY additions to keep across any future reconciliation (cards ab4c85f2 + 5c5d7bc4, not upstream's): the ensureSystemDirectiveAuthSection section-writer with its BEGIN/END markers and buildSystemDirectiveAuthBody, plus the import of SYSTEM_DIRECTIVE_SENDER from './system-directive-id.js' that body interpolates. That import is the point, not decoration: the scaffold recipe must name the SAME id routes/messages.ts reserves, or agents are sent to verify a field nobody rejects. Upstream has neither the section nor the const module." +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 landing-block, round 15). Upstream added the GATECOPY828 half of the same feature: TELEGRAM_COPY_GATE_MATCHER (the two Telegram MCP tools), agentGetsTelegramCopyGate/injectTelegramCopyGate/ensureTelegramCopyGate, and a new pythonHookCommand(). The gate itself is NOT adopted -- the fork built it under card 74181db2 with different names, a `Bash` matcher and a kill switch that DEFAULTS OFF, and taking upstream's alongside it double-wires the same script (see the src/web.ts entry). BUT ONE PIECE OF THIS DIFF IS WORTH ADOPTING ON ITS OWN, AND IT WAS MEASURED, NOT ASSUMED: pythonHookCommand() probes `command -v python3` and exits 2 when it is missing, because Claude Code treats 127 as NON-BLOCKING -- the exact failure this file's own hookCommand() header calls 'the non-blocking status this whole file exists to stop'. The fork applies that lesson to node only. Every python guard here is wired as a bare `python3 \"...\"` (git-protect, npm-protect, blast-radius, cd-chain, noisy-command, symlinked-node-modules, pentest-install), so a python3 that leaves the PATH turns all of them into silent no-ops. WORSE, and measured by reading the call site: injectOutgoingCopyGate builds its command with hookCommand(), i.e. it wires NODE to run a .py file -- latent only because the kill switch defaults off, a guaranteed no-op the moment it is turned on. Not fixed here (a landing-unblock is not the place); carded separately. Resolution otherwise unchanged; blob bumped." +
    " SUPERSEDES THE ROUND-15 PYTHON NOTE ABOVE (card d2b881ab landed, backend2): pythonHookCommand() IS NOW ADOPTED in this fork and every python guard plus injectOutgoingCopyGate is wired through it, so the sentence above about bare `python3 \"...\"` wiring describes the state BEFORE that card, not now. Do not re-open it as an unadopted upstream difference at the next conflict: the correct resolution is to KEEP the fork's pythonHookCommand and take upstream's only if it has diverged. The rest of the round-15 entry (Telegram copy gate NOT adopted, different names, kill switch defaults off) stands unchanged." +
    " ROUND 17, 2026-09-06 (545991551c70 -> 5b168b5afc24, +82/-5). Upstream #1201 adds hookScriptAlreadyEffectiveInOtherScope() and wires it into ensureAgentHooks -- inside this rule's area, not beside it. What it fixes is real and measured on THEIR side: Claude Code merges the user scope with the project scope and runs BOTH without deduping, so one prompt produced two identical PROVENANCE-KAPU blocks, a doubled spawn and a doubled ~1.4KB context injection, and removing the entry by hand did not hold because ensureAgentHooks merged the template back in on the next dashboard start. It compares SCRIPT BASENAME rather than the command string, because the two scopes spell the same gate differently, and it is deliberately ONE-WAY (only suppresses a write into the shared user scope). RELEVANT TO US, measured: this fork already has _hookScriptBasename (line 181) and uses it inside ensureAgentHooks, so the primitive the fix is built on is present here; what is absent is the cross-scope check itself. NOT ADOPTED this round -- it changes which hooks get written for every fleet agent, which is precisely the security-critical wiring this entry has refused to take wholesale for many rounds. Resolution unchanged; blob bumped. *** THAT REFUSAL NO LONGER DESCRIBES THE TREE, AND THIS CORRECTION IS THE POINT (card ec7bdad8, measured 2026-09-12 by the same agent who caused it). hookScriptAlreadyEffectiveInOtherScope IS NOW PRESENT AND ACTIVE HERE: declared in agent-scaffold.ts and wired at THREE call sites inside ensureAgentHooks. It arrived with the B-wave merge (card 42938a74, merge b92a5b66) -- it auto-merged AROUND the conflicts being resolved, and nobody compared the result against this written refusal. Upstream's own test came with it (src/__tests__/hook-cross-scope-dedupe.test.ts), which is why the suite was green and nothing complained. So: the CODE is adopted and tested; what was broken is this RECORD. DO NOT 'restore' the fork behaviour by deleting the function -- that would remove a working, covered gate on the strength of a sentence that is now out of date. If it is ever to be reverted, that is a fresh decision on its own card, not a cleanup. WHY THIS MATTERS BEYOND THIS ONE LINE: after that merge, git considers upstream's contributions merged even where the resolution deliberately kept the fork's side, so a drift-check can no longer SEE what was refused -- measured on the same file, git reports +3/-1 of drift while the two contents differ by 38 hunks. History stopped being evidence here; only the TREE is. Re-verify every 'NOT ADOPTED' line in this entry against the tree after any upstream merge (card 66ad1f95 carries the structural fix)." +
    " ROUND 18, 2026-09-06 (5b168b5afc24 -> 526dcf56aaf3, +78/-3), card 494fad0f -- a DEDICATED card with a gate, which is why this round ADOPTS. Upstream closes three SSRF bypasses in isPublicFetchHost(), and all three were OPEN HERE TOO: this fork's copy of that function was BYTE-IDENTICAL to upstream's pre-fix version (measured on the region between isPublicFetchHost and ownerAllowedDomains), so nothing fork-specific had to be preserved through the change. (1) inet_aton parsing: the resolvers behind the wildcard-DNS services read a leading 0 as OCTAL and 0x as HEX, so 0177.0.0.1.nip.io answers 127.0.0.1 while a decimal-only parser sees four harmless labels. (2) A packed single label: 2130706433.nip.io and 7f000001.nip.io are the same address in one token, which neither the dotted-quad nor the dash-quad check ever looks at. (3) sslip.io's dashed IPv6, 0--1.sslip.io = ::1, which is neither form. Adopted wholesale together with upstream's own three cases in quarantine-allowlist-render.test.ts, and REACHABILITY PROVEN BY MUTATION rather than by reading upstream's claim: with the adopted tests against this fork's PRE-fix function, exactly two cases fail (the packed/inet_aton one and the dashed-IPv6 one) and the third -- 'leaves public names alone in every encoding' -- passes in both directions, which is correct, because it is the negative control for the 2^24 lower bound that keeps 123.example.com reachable. Why the whole-region take is safe where this entry normally refuses one: the refusals above are about ensureAgentHooks and the section-writers, the fleet-wide hook wiring; this is a self-contained pure predicate with no fork divergence in it at all. Everything this rule otherwise decides is untouched. Blob bumped. ROUND 2026-09-11 (backend3, card 9c665470, 69213257de12..a7f750a7c967, +87/-11): zero hits on ensureLocalFirstSection, ensureSkillsPathTrapSection, pythonHookCommand or ensureSystemDirectiveAuthSection -- every point this rule decides is untouched. Resolution unchanged; blob bumped. The not-safe-to-hand-merge-under-time-pressure warning above STILL STANDS." +
    " Re-measured 2026-09-15 (backend3, card 3602c2ae, 334faa970f7d..c5dd9bc6042d): the not-safe warning is now UNDERSTATED, not just still-standing -- this round explains the .claude/settings.json entry elsewhere in this file. Two substantial NEW pieces, neither overlapping the previously-decided points (section-writers, kanban-write gate, quarantineReader scope, pythonHookCommand, ensureSystemDirectiveAuthSection, hookScriptAlreadyEffectiveInOtherScope, isPublicFetchHost -- all untouched in this diff). (1) #1305: agentSettingsPath()/ensureAgentHooks/ensureAgentStalenessHook/ensureAgentProvenanceHook/ensureEgressGate now REFUSE to write the main agent's hooks into the user-global ~/.claude/settings.json at all (new refuseMainAgentHookWrite() gate) -- upstream's own reasoning is measured on THEIR side: writing fleet hooks into the user-global file made them fire in the owner's own, unrelated Claude Code sessions (blocked WebFetch there, plus a prompt-injection surface and foreign content reaching fleet memory). The main agent's hooks are now expected to be repo-shipped in the tracked <PROJECT_ROOT>/.claude/settings.json instead -- which is EXACTLY the file this repo's own root .claude/settings.json is, and exactly why that file's entry (below) cannot be decided independently of this one: adopting #1305 here is what would make hand-editing that file the wrong move (ensureAgentHooks would stop writing it, so the content has to come from wiring this function correctly, not a manual sync). (2) readAgentToolDeny(): a NEW per-agent tool-name deny list (agent-config.json 'toolDeny'), merged into writeAgentSettingsFromProfile's deny list on every spawn (must be on every spawn because that function replaces the deny list wholesale) -- lets a sub-agent's schema drop tools it never needs (Artifact/Workflow/etc.), a genuine context-budget feature the fork lacks. NEITHER IS PORTED HERE: #1305 changes which file 15+ live fleet agents' hooks are written into (the single highest-blast-radius kind of change this entry has refused all year), and readAgentToolDeny is a real feature needing its own review. Raised together as one follow-up card (the two are logically linked: #1305 decides WHERE hooks live, which is a precondition for deciding what .claude/settings.json's content should be) rather than hand-merged inside a drift re-decision. Resolution at every previously-decided point unchanged; blob bumped." +
    " FOLLOW-UP CARD RESOLVED (card 21597530, MikroB plan-grilling VERDIKT: RETHINK, kanban komment 6020, 2026-09-25): the 'NEITHER IS PORTED HERE' line above no longer describes the tree, on BOTH counts. (1) #1305 was ALREADY adopted, and had been since 2026-09-13 -- commit adf2c30a ('fix(hooks): fleet hooks leave the user-global settings.json -- repo-shipped project scope + write-refusal (#1305...)') landed refuseMainAgentHookWrite() and agentSettingsPath() before this card was even opened; the card's own premise ('EGYIK SEM PORTOLVA') was measured and found partly false. #1305's own follow-on gap -- the tracked project-root .claude/settings.json still missing the security PreToolUse guards every sub-agent had -- was carded separately (c00d5429) and closed there, not here. (2) readAgentToolDeny() IS NOW PORTED, in this same card: agent-config.ts exports it (missing/malformed 'toolDeny' -> [], matching today's behaviour), and writeAgentSettingsFromProfile PUSHES its result onto the deny array it already builds -- additive by construction, so it cannot drop SELF_PACE_TOOL_DENY/BASH_EGRESS_DENY/profile.filesystem.deny the way the old 'replaces wholesale' phrasing above might read. Covered by src/__tests__/agent-tool-deny.test.ts (union-not-replace pinned by mutation). Gate: QA + Cybersec per MikroB's verdict (Cybered not required -- the fleet-wide hook-rewiring risk that warranted it belonged to #1305, already resolved)." +
    " CORRECTION (QA, 21597530 komment, 2026-09-25): the sentence above says c00d5429 'closed there' -- that was premature at the time it was written. c00d5429 QA FAILED (missing DECISIONS.md entry, kanban komment 6079) and separately drew a Cybersec F1 MEDIUM (the PreToolUse contract only pinned script presence, not matcher, komment 6081/6100) on its first Gate-SHA bedac5dffe9223ad21a5c975323ad6082b46e79d -- it was still in_progress, not closed, at the moment this file said so. Both are fixed on the card's delta-gate round (commits da349fed, DECISIONS.md entry; cbf6cfd3, PreToolUse (script,matcher) pair pinning with mutation proof) and re-gated QA+Cybersec against the NEW landed Gate-SHA -- see that card's own REVIEW comments for the actual closing sha, not this file." +
    " Re-measured 2026-09-25 (backend2, card 9163495b): upstream moved again (673-line diff against the pinned c5dd9bc6 blob). Checked every previously-decided symbol directly against the diff (not assumed): ensureLocalFirstSection, agentGetsKanbanWriteGate, quarantineReader, pythonHookCommand, hookScriptAlreadyEffectiveInOtherScope, isPublicFetchHost, refuseMainAgentHookWrite, readAgentToolDeny -- ZERO hits. Two near-misses, both non-substantive: ensureSkillsPathTrapSection/ensureSystemDirectiveAuthSection appear once, named (not modified) inside a comment on a NEW function, ensureMemorySearchLabelSection, listing the existing section-writers as its idempotency-contract precedent; agentSettingsPath appears once, called (unchanged) from another NEW function, ensureBashEgressParser, which idempotently wires a new scripts/hooks/bash-egress-parser.mjs hook into already-spawned agents' settings. Both new functions are purely additive alongside everything this rule decides, not a conflict on it. Resolution unchanged; blob bumped." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO), 1309-line diff -- the biggest single increment " +
    "re-read this round. MOST of what looked new turns out to be ALREADY ADOPTED, grep-confirmed " +
    "present and wired, via commits never cross-logged to this entry (same hazard class as the " +
    "2026-09-25/ea86a362-style corrections elsewhere in this card): failClosedGateRun/gateDeadlineSec " +
    "(the generalized fail-closed-gate-wrapper this file's own pythonHookCommand/hookCommand now both " +
    "call through, lines 112/136/175), enforceStrictPermissionMode (line 852, called at 960), " +
    "agentGetsDestructiveGate/injectDestructiveGate (lines 989/1845/1895/2733), " +
    "ensureAgentIdHeaderSection (3884), ensureThinChiefHandoffSection (4151), ensureMessageCloseSection " +
    "(4686) -- all present. THREE genuinely new items, grep-verified absent, none adopted: (a) " +
    "agentGetsChildClaudeGuard/ensureChildClaudeGuard -- a NEW opt-in security gate (name implies " +
    "guarding a sub-agent from spawning its own nested `claude` call); this is the actual definition " +
    "behind the ensureChildClaudeGuard import already flagged as new on the 'src/web.ts' entry's " +
    "2026-10-17 round -- cross-referenced rather than re-decided. (b) agentGetsCredentialGate/" +
    "injectCredentialGate -- another new opt-in security gate, name/shape not yet investigated. " +
    "(c) resolveHookNodeBin/BREW_CELLAR_NODE_RE -- a Homebrew-Cellar-path node-binary resolution fix " +
    "(matches a `/opt/homebrew/Cellar/node/<ver>/bin/node`-shaped path), narrower and non-security, " +
    "but still inside hookCommand()'s own resolution logic. Consistent with this entry's established, " +
    "repeatedly-stated standard: (a) and (b) are new fleet-wide hook-wiring security gates -- the " +
    "highest-blast-radius class this entry has refused to hand-merge solo all year -- NOT adopted, " +
    "raised together as one follow-up card. (c) is lower-stakes and could go either way but was not " +
    "adopted blind either, given its proximity to the gate-invocation machinery. The fork's own " +
    "quarantineReaderPosture equivalent (renderQuarantineReader at line 2623, consuming " +
    "quarantineReaderDomains) was NOT compared signature-for-signature against upstream's newer " +
    "quarantineReaderPosture()/renderQuarantineReader(template, posture) shape this round -- flagged " +
    "as unverified rather than asserted either adopted or divergent. Blob re-pinned.",
  // ORIGINAL entry (2026-08-16, card 88505fb5) described a schema-migration/trigger hunk in
  // ensureSchema() -- that hunk no longer conflicts (both sides' migrations merged clean since).
  // RE-MEASURED 2026-09-01 (heartbeat reconciliation): the file conflicts again, but at a totally
  // different spot -- moveKanbanCard(), and it is a comment-only collision, zero code divergence.
  // Fork's comment documents `depBlocked`/`isForceActor` (card a8aa9ae5, the dependency-block +
  // force-actor guard) immediately above it. Upstream's comment documents the `dispatched_at=NULL`
  // clear-on-non-in_progress-move -- but that SQL branch is UNCHANGED, shared ancestor code a few
  // lines below the conflict marker, already identical on both sides; upstream is just adding
  // documentation for behavior the fork already has, not proposing new behavior. Resolution: keep
  // the fork's comment (it explains code that follows inside the marker) AND append upstream's
  // comment right before the `db.prepare(status === 'in_progress' ? ... : ...)` line it describes
  // -- both coexist, no functional change either way.
  'src/db.ts':
    "comment-only collision at moveKanbanCard(), zero code divergence -- keep fork's depBlocked/isForceActor comment (a8aa9ae5) AND append upstream's dispatched_at=NULL clear-on-move comment just above the db.prepare() branch it documents (that SQL is already identical/shared on both sides)." +
    " Re-measured 2026-09-02 (MikroB landing-block, QA stale-blob catch 9a9dc8394559..59fbb9d1d82b): upstream moved again, but entirely elsewhere in the file (EMAILKAPU901 PR2 -- content_hash/consumed_at columns and plumbing on the approvals table, a one-shot-consumption anchor for its email-approval gate). Zero overlap with moveKanbanCard(); resolution at the actual conflict point is unchanged. Re-measured AGAIN 2026-09-02 (Cybersec, card 9dc0fba8 landing-block, 59fbb9d1d82b..d15ec3aba7a1): upstream moved once more and again elsewhere -- updateKanbanCard() now writes a kanban_card_events row on a real status transition and takes an `actor` argument. The only occurrence of moveKanbanCard in that diff is inside a NEW COMMENT (\'audited exactly like one made through moveKanbanCard\'), not at the conflict point. Resolution unchanged; blob bumped. Re-measured a THIRD time 2026-09-02 (fron-ted, landing 5dd4a211, d15ec3aba7a1..61dc38447a22): upstream added touchAncestorChain() (parent updated_at bubbling from createKanbanCard/updateKanbanCard, cycle/depth guarded) -- additive, elsewhere in the file, no line of moveKanbanCard() touched. Resolution unchanged; blob bumped." +
    "Re-measured 2026-09-03 (backend2, card 934dc104 landing-block, 61dc38447a22..6a71eab9ab67): upstream added countNewerMessagesFromSameSender() after markMessageDelivered() -- the DB half of its freshness/supersession signal (see the src/web/message-router.ts entry, which keeps that feature alongside the fork's staleness note). Additive, nowhere near moveKanbanCard(). Resolution unchanged; blob bumped." +
    "Re-measured 2026-09-04 (backend, card 5bee4b22 landing-block, 6a71eab9ab67..cf4c1052f7ef): upstream made saveMemory() fire-and-forget an embedding after the INSERT (mirroring saveAgentMemory), so rows written through that path -- the nightly daily-log digest among them -- stop being left unvectorised. 13 lines added inside saveMemory(), one turned into `const info =`. moveKanbanCard() does not appear in the diff at all. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-06 (backend3, card 58ebcdc9 landing-block, c554b375..94e032f9): four new regions, none touching moveKanbanCard(). (1) kanban_card_blockers + blockerWouldCycle/addCardBlocker/removeCardBlocker/getBlockersForCard/getBlockedByCard/getBlockersForAllCards -- a generic card-blocking link with cycle detection. NOT a gap: the fork already has this, as kanban_dependencies (from_card_id/to_card_id, cycle-checked via the reachability walk feeding dependencyBlockers()), matching src/web/routes/kanban.ts's own entry below. (2) idea_box gains a `scope` column ('munka'/'szemelyes') and a new idea_attachments table -- genuinely new, the fork has neither, and the backend route carrying POST /api/ideas/upload + /api/ideas/:id/attachments is NOT in this round's 8-file set, so adopting only this half would be incomplete. (3) `last_status_at` (KanbanCard, derived from kanban_card_events, falling back to created_at) answers a REAL gap: the fork's own redispatch-guard.sh DENY:progress check reads `updated_at`, which a comment bumps without the card actually moving. (4) getAgentToolActivity/getAgentMessageActivity/getAgentCurrentCards, paired with a new GET /api/agents/status (src/web/routes/agents.ts, its own entry below) and a new src/web/agent-status.ts module -- neither exists here; a different axis from the fork's own agent-hud (context/model percentage, not tool-activity/current-card). (2)-(4) are ADOPTION decisions, not passive conflict resolutions -- raised on card 6c6d471a for triage, the same treatment MiniMax (48565f81) and the context-guard settings UI (740551e6) got. Resolution at moveKanbanCard() unchanged; blob bumped." +
    " Re-measured 2026-09-25 (backend, card f5536a70, 94e032f9..d66cf7ed, fork/upstream re-decision round). Diffed the FULL span since the recorded pin (13a46761, a much older snapshot) against upstream's current tip: 1200+ lines, but moveKanbanCard() and the conflict point this rule decides are UNTOUCHED (zero hits on a direct search). Spot-checked whether the large exported surface that diff shows (searchMemories/searchAgentMemories/updateMemory, sweepArchivedKanbanCards, getStuckKanbanCards, setTaskRunDelivery/reconcileOpenTaskRuns/getTaskRunStatus, classifyTokenPruneLag/getTokenPruneLag, vectorSearch, addKanbanComment automated flag, etc.) represents a real fork gap or just the historical distance since the stale pin: it does not -- every one of the spot-checked names already exists in this fork's own src/db.ts, arrived through the many intermediate re-measurement rounds above, not through this round. No new ADOPTION-class item found beyond what card 6c6d471a already covers. Resolution unchanged; blob bumped." +
    " CORRECTION 2026-09-25 (Cybersec, card f5536a70 NO-GO F2 MEDIUM, komment 6862). THE PARAGRAPH ABOVE IS WRONG on its central claim -- 'moveKanbanCard() untouched, zero-divergence, resolution unchanged' answers the WRONG QUESTION. A blob-pin bump measures whether UPSTREAM moved since the last check; it does not measure what a REAL merge would conflict on, because that depends on BOTH sides, and this fork's OWN src/db.ts had also moved substantially in the same window. A live 3-way merge (git merge-file --diff3, base=d4f1b1d4 (the actual prior merge-base), ours=c6221166's src/db.ts, theirs=this pin's blob) gives 11 real conflict hunks, NONE at moveKanbanCard(), and the 'every spot-checked name already exists here' sentence is true for the NAMES but not for what it implied -- several of those names exist on BOTH sides with DIFFERENT bodies, which a name-presence grep cannot distinguish from a true duplicate. Decided per-hunk, matching Cybersec's own numbering where it maps 1:1: " +
    "(1) import line -- upstream adds EMBED_URL/EMBED_MODEL/EMBED_DIMS to the config.js import (a configurable embedding backend); the fork hard-codes `const EMBED_MODEL = 'nomic-embed-text'` and OLLAMA_URL directly inside generateEmbedding() instead. NOT ADOPTED this round -- a real but separable refactor (config-driven embedding backend), not a passive merge pick. " +
    "(2)-(4) searchAgentMemories (signature + FTS branch + LIKE-fallback branch) -- Cybersec's read is confirmed exactly: the fork's shapeFilter (excludeToolLogShapeSql, card 3bcc1242) is the ONLY real divergence; the category/allowRelaxed/trace parameters and the MEMKERESVAK917 category-pushdown upstream added are ALREADY present on the fork's own side too (independently arrived, identical comment text), so 'ours' is already the union, not one side of a pick. KEEP fork wholesale for all three hunks -- taking upstream verbatim here would SILENTLY DROP the shapeFilter, exactly the regression Cybersec named (a `take-upstream` resolution loses the tool-log-noise exclusion this fork depends on: 77-98% of a heavy tool-using agent's raw corpus is tool-log shape, per that function's own measured comment). " +
    "(5) updateMemory() signature -- upstream adds a 6th `updatedBy?: string` parameter (write-trace attribution, MEMIRASNYOM915). GENUINE GAP, not merely absent from db.ts: src/web/routes/memories.ts's PUT/PATCH handler destructures `updated_by` from the request body in its OWN upstream diff (see that file's card 3669d930 entry) but the fork's route does not even read it, and db.ts's updateMemory has no parameter to accept it if it did -- a two-file, coordinated gap, corrected on card 3669d930's own memories.ts entry (that entry's 'no gap' conclusion for updated_by was ITSELF wrong and is corrected there, not here, per the one-fact-one-place rule). NOT ADOPTED in db.ts this round; tracked as an item on the db.ts follow-up card below. " +
    "(6) sweepArchivedKanbanCards() -- upstream extracts the archive sweep out of listKanbanCards() into its own scheduled function (src/web/kanban-archive-runner.ts, a file the fork does not have), paired with an `includeArchived` read-path parameter. Matches the src/web/routes/kanban.ts includeArchived item already raised on card 5aaf7209 -- this IS that item's db-side half, not a separate decision. NOT ADOPTED in db.ts this round; cross-referenced on card 5aaf7209. " +
    "(7)-(8) touchAncestorChain comment + parentWouldCycle() -- the comment diff (7) is cosmetic (both explain the same cycle/depth guard, upstream's is more detailed) and needs no decision. (8) is NOT cosmetic: upstream ships a full parentWouldCycle(cardId, parentId) function (mirrors the fork's own blockerWouldCycle for the parent_id edge instead of the blocker edge) that the fork LACKS entirely -- this is the exact db-side primitive the src/web/routes/kanban.ts parentWouldCycle item on card 5aaf7209 needs to call; that card cannot be completed without this function landing first, though the two remain PARALLEL work (per this card's own predecessor-wiring rule, 1c) since neither is in_progress yet. NOT ADOPTED in db.ts this round; cross-referenced on card 5aaf7209 AND the db.ts follow-up card below. " +
    "(9) addKanbanComment() -- the fork's noteRelations(commentEdges(cardId, content)) (Gate-SHA relation tracking, card 6cd61430) is fork-only and KEPT wholesale (not upstream's concern, no overlap). Real gap: the returned object omits `automated` even though the INSERT already writes it (the parameter exists on the function, only the return value drops it) -- upstream's return DOES include it. This is the db-side half of the automated-comment-flag item on card 5aaf7209. ADOPT the one-field addition (`automated` in the return object) alongside noteRelations; tracked on the db.ts follow-up card below, not hand-merged here. " +
    "(10) vectorSearch() -- upstream guards the cosine-similarity loop with a flatMap that SKIPS a row whose embedding dimension does not match the query's, instead of silently producing NaN scores that compare false against everything and vanish from results without an error -- Cybersec named this explicitly as the SAME DEFECT CLASS as Cybered's a04769a6 finding (a NaN threshold comparison always lands on the healthy/invisible branch). Real, low-risk, high-value bugfix. NOT ADOPTED this round (still a code change, not a passive pick); flagged HIGHEST PRIORITY on the db.ts follow-up card below given the direct precedent. " +
    "(11) token-prune-lag comments (DECAY_SWEEP_INTERVAL_MS / classifyTokenPruneLag / getTokenPruneLag) -- code is BYTE-IDENTICAL on both sides; only the doc-comments differ, upstream's being more detailed (explains why a raw db-size threshold was rejected, with the 481.7 MB / 65% measurement). Cosmetic only, no functional decision needed; the richer upstream comment MAY be adopted at the next real merge as a documentation improvement, at no risk, but is not itself an ADOPTION decision this rule needs to track. " +
    "SUMMARY: of Cybersec's flagged hunks, (2)-(4) confirmed correctly resolved as KEEP-fork already (no action needed); (1),(5),(6),(8),(9),(10) are genuine, real ADOPTION gaps needing follow-up work, raised together on a new db.ts follow-up card (see kanban entry cross-references for (6) and (8), which are the SAME decisions as items already on card 5aaf7209 -- not duplicated as separate items). (7) and (11) are cosmetic, no decision needed. The 'moveKanbanCard() untouched' framing above is retired as the wrong lens for this file; it correctly describes ONE historical conflict point but was never a complete inventory, and this correction is what makes it one." +
    " RE-GROUNDED 2026-10-09 (backend, cards 16e60d3c/5aaf7209, picked up 13.9 days after the above round -- grep-before-trust, per this fleet's own established discipline for aged drift cards). Of the six items the db.ts follow-up card (16e60d3c) carried, FOUR had already landed through intervening, unrelated work and the card's own prose was stale: (1) config.js ALREADY exports EMBED_URL/EMBED_MODEL/EMBED_DIMS (config.ts:450-453) and db.ts already imports them -- the hardcoded generateEmbedding() the item described no longer exists. (5)/item-2-on-16e60d3c updateMemory() ALREADY has the updatedBy parameter AND src/web/routes/memories.ts's PUT/PATCH handler ALREADY destructures and passes updated_by through -- fully wired, not a two-file gap anymore. (6) sweepArchivedKanbanCards() ALREADY exists as its own function AND src/web/kanban-archive-runner.ts ALREADY exists as a file -- both halves of this item are done. (10) vectorSearch() ALREADY has the flatMap dimension-mismatch skip (`if (emb.length !== queryEmbedding.length) return []`) -- the NaN-score defect Cybersec flagged as highest-priority is already fixed. ADOPTED THIS ROUND, the two genuinely remaining items: (8) parentWouldCycle(cardId, parentId) added to db.ts, mirroring blockerWouldCycle for the parent_id single-chain (ACKNOWLEDGED_FORK_ANCHORS 'src/db.ts' tripwire flipped present, see that entry). (9) addKanbanComment() now takes an `automated` parameter (persisted via a new INTEGER NOT NULL DEFAULT 0 column, migrated), and both addKanbanComment's and getKanbanComments' returned objects carry a real `automated: boolean` (coerced from the stored 0/1, not merely passed through as a number). Both (8) and (9) land alongside their src/web/routes/kanban.ts route-side wiring (card 5aaf7209) in the SAME change, per this entry's own prior warning that piecemeal landing needs re-checking." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO), 1648-line diff -- every candidate symbol checked " +
    "by grep against this fork's ACTUAL current db.ts, not against the upstream-vs-upstream diff " +
    "text alone (the src/web.ts entry's same-round correction explains why that distinction " +
    "matters). MOST new-looking symbols are already present: getMemoryVersions/deleteMemoryById/" +
    "snapshotMemoryVersion (memory versioning, matches root CLAUDE.md's documented `GET /api/" +
    "memories/<id>/versions` behaviour), the full custom-commands CRUD set (listCustomCommands/" +
    "getCustomCommand/insertCustomCommand/updateCustomCommand/deleteCustomCommand/" +
    "markCustomCommandRun/claimCommandWriteEvidence -- the DB half of the CMD920 registry the " +
    "src/web.ts correction above also found already wired), consumeApproval/listApprovalEvents, " +
    "getHeartbeatKanbanLive/getRecipientQueueState/hasHeartbeatDigestSince/" +
    "hasAgentMessageStartingWith (the DB half of the routes/messages.ts heartbeat-kanban-verify/ " +
    "voice-mailbox features, already confirmed adopted there), getKanbanCardFieldEvents, " +
    "decideEmbeddingFailureLevel/backfillNeedsWarning. GENUINELY NEW, grep-confirmed absent: (i) " +
    "listKanbanProjectSummaries/upsertKanbanProjectDescription -- a per-project kanban summary/" +
    "description store; (ii) pruneConversationLog/pruneOtelSpans/pruneAgentMessages/" +
    "pruneToolCallLogRetention/optInRetentionDays -- the DB-side sweep implementations for the FOUR " +
    "missing retention settings already flagged on the 'src/config-registry.ts' entry (item 5) -- " +
    "this IS that item's db-side half, cross-referenced rather than re-decided; (iii) " +
    "checkpointAndCompact -- a DB vacuum/checkpoint-and-compact operation; (iv) " +
    "sumInProgressSeconds -- a per-card in-progress-time-tracking metric; (v) countHighForPairSince/" +
    "lastMessageFromAgentAt -- per-sender-pair message-rate signals, likely feeding the " +
    "decidePriority/rankedSenders delivery-order feature already flagged missing on the " +
    "'src/web/routes/messages.ts' entry; (vi) closeOpenMessage -- a message-close helper, distinct " +
    "name from the fork's own markMessageDone/closeOpenMessage-equivalent path, not individually " +
    "traced this round. NOT adopted here -- six independent items, (ii) cross-referenced as the " +
    "already-named config-registry.ts follow-up, the rest named as new follow-up candidates. Blob " +
    "re-pinned.",
  // NEW DECISION 2026-09-25 (card f5536a70, fork/upstream re-decision round; EXECUTED 2026-10-10,
  // card 617d136d -- see the active entry below). Upstream DELETED the memory-context builder it
  // used to export from this file (a [Memoria kontextus] block built from 3 FTS hits + 5 recent
  // rows, keyed on the OLD chat_id scheme) with a comment explaining why: it never had a caller
  // from the first release on, and it did not read the agent hot/warm/cold tiers at all -- upstream
  // removed it rather than wire it (HOTMEMHAMIS925), leaving whether an agent's memory should
  // auto-load as a separate product decision needing a NEW loader keyed on agent_id+category with
  // a size cap. Verified against THIS fork's current tree at the time, not assumed from upstream's
  // comment: a grep across src/**/*.ts found exactly two things -- its own declaration in
  // src/memory.ts, and its dedicated unit suite (retired in the same commit as the function).
  // No production caller existed here either; the claim upstream's removal comment makes was true
  // of this fork's tree too, independently confirmed rather than taken on faith.
  'src/memory.ts':
    'EXECUTED 2026-10-10 (card 617d136d, Köteg 9/11): the deletion recorded below as a standing rule for "the next real merge" has now run -- the function named by this entry and its MEMORY_CONTENT_MAX_CHARS constant are gone from src/memory.ts, and its dedicated unit suite (the file this entry names, under src/__tests__/) is retired in the same commit. No further action needed on this file for this class of conflict.',
  // NEW DECISION 2026-09-25 (card f5536a70, fork/upstream re-decision round). Comment-only conflict,
  // zero code divergence -- both sides document the SAME allowlist invariant (a channel-coordinator
  // device key must ALSO be on the out-of-band voice-channel-device-allowlist.ts, never minted from
  // the shared dashboard token every sub-agent can read). The fork's comment is the fuller version:
  // it names the actual Cybersec NO-GO (card 7503bb31) that forced the allowlist into existence --
  // POST /api/auth/device-keys accepts the shared dashboard token as admin auth, so without the
  // out-of-band allowlist any token holder could self-mint a device key and pass the lane check.
  // Upstream's comment states the same rule without the incident that motivated it. Keeping the
  // fuller comment costs nothing and preserves the "why", matching this file's own established
  // treatment of security-documenting comments elsewhere in this corpus (e.g. src/db.ts's
  // depBlocked/isForceActor note, kept over a terser upstream alternative for the same reason).
  'src/channel-coordinator/ingest.ts':
    'keep the fork\'s fuller comment (names Cybersec NO-GO card 7503bb31 and the exact exploited endpoint) over upstream\'s terser restatement of the same allowlist invariant -- no code divergence, comment-only',
  // Card 2e634e5c. Both sides independently fixed the SAME ghost-session bug (agent DELETE leaving
  // an orphaned tmux session), but the fork's fix is strictly more correct: it AWAITS
  // stopAgentProcess(), tracks the result, and logs on failure; upstream's is a floating (un-awaited)
  // call to the same async function -- the exact race its own comment warns against ("must run while
  // the dir still exists"), since rmSync(dir) right after can start before the un-awaited stop
  // finishes reading the config. Measured 2026-08-16. Resolution: keep the fork's version wholesale,
  // upstream adds nothing the fork lacks here.
  'src/web/routes/agents.ts':
    'keep the fork version wholesale -- it already awaits stopAgentProcess() and tracks/logs the result; upstream is an un-awaited (racy) reimplementation of the same fix' +
    "Re-measured 2026-09-03 (backend2, card 934dc104 landing-block, 7711d18a7752..4b7a61e33448) and the rule needed SHARPENING, not just a bump. 'Keep the fork version wholesale' was written about ONE hunk (the awaited stopAgentProcess()), and read literally against today's blob it would now discard an unrelated upstream addition: the freshness/supersession annotation on the main-agent inbox-drain path (the same feature acknowledged in src/web/message-router.ts and src/db.ts). Corrected rule: at the stopAgentProcess conflict point keep the FORK side (it awaits and logs; upstream's is an un-awaited reimplementation of the same fix); everywhere else in this file the sides are additive -- keep both, WITH ONE NAMED EXCEPTION: upstream's MiniMax direct-API gating in /api/models/available is NOT to be taken (Peti NO-GO, card 48565f81). An earlier version of this entry listed that gating among the additions a literal reading would wrongly discard, i.e. it argued FOR bringing it in -- corrected 2026-09-04 (card e80c011a, Cybered comment 19877), because the launcher-side exclusion is worthless if the route side walks back in through a different rule." +
    " Re-measured 2026-09-05 (backend2, card efaf8926, 4b7a61e33448..0d1f69001596): ONE line, and it changes no behaviour -- upstream restored the Hungarian accents on the auth-init timeout message: 'masodpercen belul. Probald ujra' became 'másodpercen belül. Próbáld újra'. The fork still carries the unaccented form. Every point this rule decides is untouched: the stopAgentProcess conflict, the MiniMax gating and the inbox-drain freshness annotation do not appear in the diff. The accent fix needs no decision of its own -- this rule already says the non-stopAgentProcess hunks are additive and both sides are kept, so it arrives with that half at the next reconciliation, and it is the direction CLAUDE.md's Hungarian spelling rule asks for anyway. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-06 (backend3, card 58ebcdc9 landing-block, 0d1f6900..c68b0a3e): a new GET /api/agents/status route (paneActivityLabel extracted from the existing /api/agents/activity handler and shared between the two) plus its own new src/web/agent-status.ts module (deriveAgentStatus, AGENT_STATUS_THRESHOLDS, AgentStatusSignals/AgentStatusRow), consuming the three new src/db.ts helpers acknowledged in that file's own entry (getAgentToolActivity/getAgentMessageActivity/getAgentCurrentCards). Zero hits on stopAgentProcess, MiniMax or /api/models/available -- every point this rule decides is untouched. This is a coherent new capability, not a passive conflict: raised on card 6c6d471a alongside the db.ts entry, not folded in here. Resolution unchanged; blob bumped. ROUND 2026-09-11 (backend3, card 9c665470, 4af3b8721f4e..44349c36dc6b, +14/-2): zero hits on stopAgentProcess, MiniMax or /api/models/available -- the conflict point and both named exceptions are untouched. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-25 (backend, card 3669d930 landing-block, 44349c36dc6b..6460da896a99, +393/-... one of the largest single increments seen on this file). Zero hits on stopAgentProcess, MiniMax or /api/models/available -- the conflict point and both named exceptions remain untouched. FOUR coherent new capabilities, none of which the fork has (grep-verified: refuseIfCliCannotLaunch/customProvider/writePersonaFileIfUnchanged/contextAvgPerCall all 0 hits): (1) PICKERCLIKAPU923, a CLI-installed-version launch gate on POST/PUT (422 with a Hungarian message when the installed Claude Code CLI cannot launch the requested model); (2) customProvider wiring (readAgentCustomProvider/writeAgentCustomProvider/listCustomProviders) -- the route-level consumer of the same listCustomProviders() already flagged on card 965b0b2b for src/web.ts, a related but distinct file/decision; (3) PERSONANOCLOBBER923, a persona-write-guard so a slow CLAUDE.md/SOUL.md generation never overwrites a file an operator edited by hand while it ran; (4) a measured BUGFIX in the agent model-suggestion signals (contextAvgPerCallMap/kanbanLoadMap) -- the old code read totalInput alone (the uncached remainder, ~2.9 tokens/call against a true ~354k on a long-lived session) and archived_at IS NULL alone for kanban load (counting done-but-unarchived cards as open), both producing wrong-direction model/load advice on the live install, per the diff's own 2026-09-17 measurement note. Not adoptable this round -- four independent decisions, raised together on card 6b10a6b8 (NORMAL), with the bugfix (item 4) flagged there as the lowest-risk, highest-value place to start. Resolution unchanged; blob bumped." +
    " RESOLVED 2026-10-09 (backend, card 6b10a6b8): all four items decided. (4) was found ALREADY LANDED, separately, before this card picked it up -- contextAvgPerCallMap/kanbanLoadMap exist in src/web/model-suggest-signals.ts and are wired into this file (MODELSUGGESTCACHE917/MODELJELTESZT917, commits c476603b/fb64a47c) -- no action needed. (1) ADOPTED and implemented this round: claudeSupportForCli/isModelUnsupportedByCli/measureClaudeCliVersion already existed in this fork (claude-cli-support.ts/claude-cli-version.ts) but had ZERO call sites outside their own tests -- wired into POST /api/agents and PUT /api/agents/:name as refuseIfCliCannotLaunch(), adapted to the fork's existing 400 + `{error}` convention rather than upstream's unprecedented 422 (this fork has no other 422 route). Tested, mutation-verified (src/__tests__/cli-launch-gate.test.ts). (2) and (3) remain NOT adopted -- both are genuinely separate, substantial features, not mechanical ports, and this file's own 'supervised cutover' deferral target (card 5c134edf) was checked this round and DOES NOT EXIST on the board (GET /api/kanban/5c134edf -> 'Kartya nem talalhato') -- every prior round that deferred to it (this entry, and the two agent-process.ts-area entries below that also cite 5c134edf) was pointing at a dangling reference. Replaced with two real follow-up cards opened this round: 96c00ee5 (customProvider end-to-end wiring, consolidating this item with the src/web.ts tryHandleCustomProviders half already deferred on 965b0b2b) and 28923621 (PERSONANOCLOBBER923 persona-write-guard). Blob bumped." +
    " Re-measured 2026-10-15 (backend3, card f3dd0c65, Köteg 16, 6460da89..e0865fec): one hunk, at the POST /api/agents create-path. Upstream bundled its own duplicate, unadapted CLI-launch gate check here (bare refuseIfCliCannotLaunch + raw 422) right where this fork's reserved-sender-id check (card b46a4b7e, isReservedSenderId) sits -- this file's own in-place comment already named the duplicate and said not to adopt it ('this fork's own adoption (card 6b10a6b8) already gates this same write further down, using the fork-adapted function and 400 convention'), so resolving as the fork side here is honouring a decision already written down beside the conflict, not a fresh call. Verified directly: isValidModelId + refuseIfCliCannotLaunch (the 400-convention, fork-adapted form) are both present a few lines further down in this same handler, so nothing from upstream's duplicate was actually missing. Zero hits on stopAgentProcess, MiniMax or /api/models/available. Resolution unchanged; blob bumped." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO): stopAgentProcess still awaited correctly on " +
    "both sides at the matching points, MiniMax direct-API gating still present upstream and still " +
    "NOT adoptable (Peti NO-GO, card 48565f81) -- both reaffirmed. THREE new items since the last " +
    "pin, none adopted, none overlapping anything already decided (grep-verified all absent from " +
    "this fork): (1) restartOptsFromBody (../restart-wake.js) -- the SAME missing wake-aware-restart " +
    "capability already flagged as a follow-up on the 'src/web/routes/claude-plans.ts' entry " +
    "(RESTARTWAKE927); this is a second call site for the identical missing module, not a separate " +
    "decision -- see that entry and its ACKNOWLEDGED_FORK_ANCHORS tripwire for the actual follow-up. " +
    "(2) mainChannelsRestartOutcome() -- surfaces the restart failure reason when a main-agent " +
    "channel save triggers a channels-session restart that fails (upstream's identity/auth onboarding " +
    "steps already returned restartError; this extends the same pattern to the channel-save step). " +
    "(3) Dead-pane detection: paneActivityLabel() upstream now takes a third `paneCommand` parameter " +
    "and returns an ActivityState (pane-liveness.ts) rather than a bare string, able to report 'dead' " +
    "when the CLI process has exited but tmux still shows a bare shell in the pane (a corpse the old " +
    "two-arg form read as healthy 'idle') -- paired with new detectBackgroundAgents (pane-state.js). " +
    "This fork's paneActivityLabel is still the plain two-arg/string form (grep-verified, line 738) " +
    "-- a real UI-correctness gap (a dead agent shows as idle), named as a follow-up candidate, " +
    "flagged above the other two given it is a user-visible-state correctness issue rather than a " +
    "convenience. Blob re-pinned.",
  // Card 2e634e5c, re-measured 2026-09-02 (card 684dda18): the dispatch-instruction-text generator
  // hunk still resolves the same direction as before (upstream's variant tells the agent to move its
  // OWN card straight to `"status":"done"`, which contradicts fork rule 4 that a builder never
  // self-closes to done -- keep the fork's `"status":"waiting"` text). The OTHER two hunks are now a
  // genuine two-way merge, not a wholesale fork pick: upstream refactored
  // resolveKanbanDispatchTarget() into resolveKanbanDispatch(), which surfaces a 'session-down'
  // reason instead of silently dropping the dispatch when the assignee's tmux session is not
  // running, paired with a new reportUndeliveredDispatch() that leaves a card comment + pings
  // MAIN_AGENT_ID. That is a real reliability fix (a down session used to hold a card in_progress
  // forever with zero signal -- exactly the class of stuck-card this fork's own gate-reconciler
  // heartbeat has to work around by polling) and does not touch the fork-only self-advance dispatch-
  // echo suppression (isSelfAdvanceMove/isGenuineSelfAdvanceSwitch, which returns before ever
  // reaching resolveKanbanDispatch) or the newDevStopWouldBlock/landedGuardVerdict gates in the
  // /move handler (neither lives inside this function, unaffected). Resolution: adopt
  // resolveKanbanDispatch + reportUndeliveredDispatch verbatim, keep the fork's self-advance block
  // and /clear-before-switch call wholesale, catch-block also reports undelivered on dispatch error.
  // src/kanban-dispatch.ts auto-merges with zero conflict (upstream's insertion and the fork's
  // isSelfAdvanceMove/isGenuineSelfAdvanceSwitch appendix sit in non-overlapping regions) so it is
  // not itself a guarded/acknowledged file. Also ported upstream's src/db.ts companion fix (see that
  // entry above) and its two new contract tests (kanban-dispatch-rearm.test.ts,
  // kanban-dispatch-silent-noop.test.ts), adapting one rearm-test case to pass `force: true` on the
  // reopen -- reopening a `waiting` card without a verdict is blocked by the fork-only
  // reviewedCardBlocksInProgress() gate (card c4f2de32), which upstream has no equivalent of.
  // ROUND 16, 2026-09-06 (card a6b5fea3, QA's finding on the 1d7b51aa gate -- URGENT because a
  // red entry here blocks EVERY agent's landing). A brand-new three-way conflict, not a blob bump.
  'src/web/routes/claude-plans.ts':
    "card 4aa87fdf (2026-10-17): three independent threads, zero overlap. (1) The fork's own " +
    "principal gate (rejectIfNotHumanAuth, card 93ed929a WhiteHat F1 + 6eca461e RedHat N2/N3 " +
    "re-gate) on POST/PUT/DELETE -- untouched by this diff, keep as-is; this is what stops the " +
    "shared agent bearer token from creating/editing/deleting plans or triggering /rotate (which " +
    "swaps the live Claude credential and can restart the whole fleet). (2) Upstream's " +
    "mainRotationContinueVerdict/'continue':true feature (restart the main agent with --continue, " +
    "same conversation, on a plan rotation) -- the fork does not have it at all (grep-verified: " +
    "zero hits on mainRotationContinueVerdict/ContinueRestartResult/restartMainForRotationContinue " +
    "anywhere in this fork). NOT adopted here: a genuine product feature, not a security point, " +
    "multi-part (new state-verdict function + a refusal path for sub-agents) -- named as a " +
    "follow-up candidate, not built in a drift-decision card. (3) Upstream's RESTARTWAKE927: " +
    "restartAgentProcess() there takes a 'wake: { reason }' option so a plan-switch restart does " +
    "not blindly clobber a pane that may be mid-turn; the fork's restartAgentProcess (src/web/ " +
    "agent-process.ts:4760) has no such option at all -- grep-verified, signature is only " +
    "{ fresh?: boolean }. This is the SAME failure class this fork's own history elsewhere " +
    "documents as a measured near-miss (a mid-turn restart almost discarding ~165k tokens of " +
    "running sub-agent work) -- worth taking seriously, but adopting it here would mean adding " +
    "a wake-option to restartAgentProcess itself (every call site, not just this route), which is " +
    "a multi-file port, not a single-hunk fix. NOT adopted here either -- named as a follow-up " +
    "candidate alongside (2), flagged as the higher-priority of the two since it is reliability/ " +
    "data-loss-adjacent rather than a missing convenience. Resolution: keep the fork's file as-is " +
    "(the security gate is the only point this entry actually decides); blob pinned." +
    " RESOLVED 2026-10-17 (card 4aa87fdf, DevO): both open items ((2) and (3)) were adopted on " +
    "develop by backend between our branch cut and landing. (2) mainRotationContinueVerdict: " +
    "restartMainForRotationContinue/ContinueRestartResult/mainRotationContinueVerdict all now " +
    "present in develop's routes/claude-plans.ts (grep-verified: lines 31/34, call site line 312). " +
    "(3) RESTARTWAKE927: restartAgentProcessUnlocked/restartAgentProcess now both take " +
    "'wake?: RestartWakeRequest', scheduleRestartWake/cancelRestartWake wired in; " +
    "routes/claude-plans.ts calls restartAgentProcess(agentId, { wake: { reason: 'plan-switch' } }) " +
    "(grep-verified on origin/develop, line 391). The ACKNOWLEDGED_FORK_ANCHORS 'absent' anchor " +
    "for (3) caught this correctly on the first land attempt; retired (see comment in anchors " +
    "section). Both items fully adopted by develop merge; no further NOT ADOPTED decisions remain " +
    "in this entry. Blob bumped to develop's post-adoption sha.",
  'src/web/routes/updates.ts':
    "Keep the FORK's spawnUpdateScript helper wholesale. The conflict is structural, not a " +
    "disagreement: upstream 31d1e94f (#1189, AUTOUPDNODEENV905) patched the INLINE update.sh spawn " +
    "inside tryHandleUpdates, and this fork had already lifted that same spawn into the shared " +
    "helper spawnUpdateScript(res, extraEnv, pidfileContent, releaseLock), called from BOTH the " +
    "fork-pull path and the post-upstream-merge rebuild+restart path. Upstream's hunk therefore " +
    "lands on code we moved; there is no line-level pick to make. UPSTREAM'S FIX IS NOT ADOPTED " +
    "THIS ROUND, and that is a scope decision, not a judgement that it is wrong: a landing-unblock " +
    "is not the place for a behaviour change on the update path (same line drawn in rounds 12, 13 " +
    "and 14). THE ARGUMENT AGAINST MY OWN CHOICE, MEASURED, because it is stronger than usual " +
    "here: this fork IS exposed to the bug upstream fixed. update.sh has bare `npm ci --silent` at " +
    "both install sites (no --include=dev), and nothing deletes NODE_ENV before the spawn, so " +
    "under NODE_ENV=production npm omits dev deps, the pruned tree loses tsc, the build fails, the " +
    "rollback reverts the freshly pulled update.sh along with everything else, the old dist keeps " +
    "serving, and every health check stays green while the loop repeats -- upstream measured five " +
    "rollbacks over ten days on a customer install, and the fix cannot arrive through the update " +
    "path on its own. WHAT KEEPS IT DORMANT HERE IS THE ENVIRONMENT, NOT THE CODE: nothing in this " +
    "fork sets NODE_ENV=production (grepped the tree -- logger.ts only READS it, the only writers " +
    "are tests setting 'test'), and five sampled live marveen processes carry no NODE_ENV at all. " +
    "One operator env line, one systemd unit, one container image default, and this fork reproduces " +
    "the same self-sustaining loop with no guard in place. Raised with MikroB for its own card " +
    "rather than ridden in here. IF IT IS ADOPTED LATER, the fix belongs INSIDE spawnUpdateScript " +
    "so both call paths get it -- upstream only had one to protect -- plus --include=dev on both " +
    "npm ci sites in update.sh, which is the half that is environment-independent and final. The " +
    "fork anchor below fires the moment that second half lands, so this note cannot keep claiming " +
    "an exposure that has been closed." +
    " ROUND 17, 2026-09-06 (0e3ae734 -> 7755cd0e, +28/-8), and it is a SECOND upstream commit on this " +
    "file one round after the first. #1199 rebuilds the GitRunner that tryHandleUpdates injects: " +
    "aheadCount's inline body becomes a shared countRevs(range) helper, a behindCount is added, and " +
    "originHasBranch(branch) returns yes/no/UNKNOWN from `git ls-remote --exit-code --heads` -- " +
    "distinguishing exit 2 (no such branch, evidence) from 128 (transport/auth failure, an unknown " +
    "that must not block), which is the same absent-is-not-zero discipline this fork keeps arriving " +
    "at independently. It is ADJACENT to this rule, not on it: the fork side still carries the " +
    "pre-#1199 shape (GitRunner at line 519, aheadCount's inline try/catch at 530, measured), and the " +
    "spawnUpdateScript helper this rule is about is not touched by either side. Resolution unchanged; " +
    "blob bumped. The NODE_ENV half of #1189 remains unadopted and the fork anchor above still guards " +
    "that claim." +
    " RE-DECIDED 2026-09-06, card 50af1a27 (3c cluster) -- the fork anchor above FIRED, exactly as its author " +
    "intended, and this is the re-reading it demanded rather than an edit to make it quiet. HALF (2) IS NOW " +
    "ADOPTED: --include=dev is on BOTH npm ci sites in update.sh. The exposure claim above is therefore no " +
    "longer whole, and the sentence 'update.sh has bare npm ci --silent at both install sites' describes the " +
    "state BEFORE that card, not now. HALF (1) IS STILL OPEN: nothing deletes NODE_ENV inside " +
    "spawnUpdateScript, so both call paths remain unprotected against the environment itself, and the " +
    "structural conflict this rule is about (upstream patched an inline spawn the fork had already lifted " +
    "into a helper) is unchanged -- there is still no line-level pick to make. WHY ONLY HALF: half (2) lives " +
    "in update.sh, a file of the 3c cluster, and the prior note itself calls it 'the half that is " +
    "environment-independent and final'; half (1) lives in THIS file, which 3c does not own, and it is a " +
    "behaviour change on the update path that the prior round deliberately kept for its own card. That card " +
    "EXISTS and is open: c116696f (backend2, HIGH), which plans both halves -- commented there with what " +
    "landed and what remains, rather than silently absorbing another agent's card. MEASURED while adopting, " +
    "with a REAL install into a throwaway temp tree (npm 10.9.8): NODE_ENV=production + plain ci PRUNES the " +
    "dev dep, + --include=dev keeps it. The environment claim also still holds: NODE_ENV is set nowhere in " +
    "this install, so what closed is a latent hole. The anchor below is re-aimed at the half that is still " +
    "open, so it keeps doing the same job for the remaining claim." +
    " DONE 2026-09-06, card c116696f (backend2) -- HALF (1) NOW ADOPTED TOO: a new exported " +
    "buildUpdateScriptEnv(extraEnv) deletes NODE_ENV from a LOCAL COPY of process.env before " +
    "returning it, protecting BOTH call paths (fork-pull and post-upstream-merge rebuild+restart) " +
    "from the one thing --include=dev cannot fix on its own: this process itself inheriting " +
    "NODE_ENV=production from whatever launched it. CORRECTED once during gate (Cybersec NO-GO): " +
    "the first version mutated the REAL process.env, which a child process does not need -- its own " +
    "env is an OS-level copy taken at ITS spawn(), not a live view of the parent -- and which would " +
    "have left NODE_ENV permanently deleted from THIS long-running process if update.sh exits before " +
    "its restart step, reproducing the exact no-restart failure shape AUTOUPDNODEENV905 already hit " +
    "five times. Both halves of upstream 31d1e94f (#1189, AUTOUPDNODEENV905) are adopted now, by the " +
    "fork's own route rather than upstream's line-level patch -- the STRUCTURAL conflict this rule " +
    "opened with (upstream patched an inline spawn the fork had already lifted into a shared helper) " +
    "remains the reason there is still no line-level pick to make, so the rule stays acknowledge-only " +
    "rather than being deleted. The fork anchor below fired exactly as its 50af1a27 author intended " +
    "and is now re-aimed to expect:'present', " +
    "guarding against a future revert instead of watching for the fix's arrival.",
  'src/web/routes/kanban.ts':
    "dispatch-text hunk: keep the fork's waiting-text wholesale (fork rule 4, no self-close-to-done). Other two hunks: adopt upstream's resolveKanbanDispatch + reportUndeliveredDispatch (session-down is no longer a silent no-op), keep the fork's self-advance suppression + /clear-before-switch wholesale alongside it -- non-overlapping concerns, not a fork-vs-upstream pick. Re-measured 2026-09-02 (Cybersec, card 9dc0fba8 landing-block, 00ec734f520d..89423d29b8af): upstream moved, entirely outside all three recorded hunks -- it fixed the POST handler so a caller-supplied card id wins in the row AND in the response (it used to store the supplied id and echo the generated one, HTTP 200 pointing at a card that does not exist), and it lifts `actor` out of the field set for db.ts\'s new audit event. Zero hits on resolveKanbanDispatch, reportUndeliveredDispatch, the waiting-text hunk, the self-advance suppression or the /clear-before-switch block. Resolution at the conflict points unchanged; blob bumped." +
    " DONE 2026-09-04 (card f27c999b, B-wave 4/6), and TWO of the three items turned out to be already-solved rather than pending. (1) The POST id bug WAS live here and is fixed: `createKanbanCard({ id, ...normalized })` let a caller-supplied id win in the ROW while the response echoed the generated one -- HTTP 200 naming a card that does not exist. Now one id is resolved first and used for both; kanban-post-id-echo.test.ts pins the property for every shape, and 3 of its 4 cases fail on the old spread order. (2) resolveKanbanDispatch: already adopted -- kanban-dispatch.ts is upstream's verbatim plus two fork-only functions, measured. (3) reportUndeliveredDispatch: NOT adopted, because the fork already closed the same hole its own way. resolveKanbanDispatchTarget returning null no longer goes quiet: the failure lands on the card AND in the main agent's inbox, with four contract tests in kanban-dispatch-silent-noop.test.ts, and that file documents why the stricter 'message first, in_progress after delivery' contract is not available here (createAgentMessage only ENQUEUES, so 'after successful delivery' is not knowable at move time). Adopting upstream's version would be a second mechanism for a closed hole. The waiting-text hunk and the self-advance / clear-before-switch blocks are untouched, as the rule requires." +
    " Card 7debd869 (2026-09-05): the /clear-before-switch block named throughout this entry NO LONGER EXISTS in this file -- Peti had CLAUDE.md's /clear-between-cards rule deleted and its code removed with it. A future merger must keep only the fork's self-advance dispatch-echo suppression and the waiting-text hunk; there is no /clear call left to preserve." +
    " Re-measured 2026-09-06 (backend2, card 1b4cd700 landing-block, 89423d29b8af..e5d2e792c36f): upstream added a pre-flight to the dispatch instruction text -- a `statusProbe` curl the receiving agent is told to run before starting, because the dispatch message can sit in a busy session's queue while the card moves on, and a late second attempt produces parallel work on one target (their example: a SECOND test file for one controller). The problem is real and this fork has it too. It is NOT A GAP HERE, and the reason is a mechanism upstream does not have: src/web/kanban-state-stamp.ts stamps `[card-state @send]` at send time AND `[card-state @delivery]` at delivery, each carrying the card's status/updated_at and the instruction to re-read the card before working -- measured live in this session, on this very card. That is strictly stronger than upstream's probe on the axis that decides the outcome: the stamp arrives WITH the message and needs no cooperation, whereas a probe the reader must compose and run is a step the reader can skip, and the likeliest reaction to an unclear pre-flight is exactly to skip it (upstream's own comment says as much about its isinstance branch). Adopting it would be a second mechanism for a hole the fork already closed. Nothing else in the diff: the waiting-text hunk, resolveKanbanDispatch and the self-advance suppression are untouched. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-06 (backend3, card 58ebcdc9 landing-block, e5d2e792..bbe255c1): upstream added /api/kanban/<id>/blockers (GET/POST/DELETE), a generic card-blocking link with cycle detection (blockerWouldCycle). NOT a gap: the fork already has this exact capability as /api/kanban/<id>/dependencies (kanban_dependencies, its own cycle check via dependencyBlockers()/the reachability walk in src/db.ts) -- see that file's own entry for the matching db.ts-side conclusion. Zero hits on resolveKanbanDispatch, reportUndeliveredDispatch, the waiting-text hunk or the self-advance suppression. Resolution unchanged; blob bumped." +
    " CORRECTION 2026-09-25 (card 2f1cbaf1, backend3, ACKNOWLEDGED_FORK_ANCHORS backlog): the /blockers route IS present -- GET/POST/DELETE at lines ~689-724, blockerWouldCycle (db.ts:4795), getBlockersForCard/getBlockedByCard, all verified directly. Landed by commit 7e9a7362 (gaborusa2010-ai, PR #1115) on 2026-09-06 14:43 -- the SAME DAY as this round's own measurement, which likely ran before that commit landed rather than missing an older one (a narrower version of the same class as the schedule-runner.ts/notify.sh/github-pr-monitor.sh corrections from this audit). PRACTICAL IMPACT CHECKED: web/app-kanban.js calls ONLY /dependencies (3 call sites, grep-verified) -- /blockers is live, tested-by-nobody-in-the-UI backend surface, not a second mechanism actively fighting the fork's own one. Not urgent, but it is dead-or-parallel code sitting in production that nobody decided to keep; worth a small follow-up card to either wire it in or remove it, not a silent status quo. Resolution retracted as 'not a gap' (it IS present, whether or not it is used); the fork's own /dependencies remains the one thing actually driving the UI." +
    " Re-measured 2026-09-15 (backend3, card 3602c2ae, 2424a3c4842f..83ab8067d408): purely additive, +7/-1 -- getTokenPruneLag/TokenPruneLag imported from db.ts and threaded through buildHeartbeatSummaryResponse as a new `token_prune` field on the heartbeat-summary response, alongside the existing db_size_mb health signal. Zero hits on the dispatch-text hunk, resolveKanbanDispatch, reportUndeliveredDispatch or the self-advance suppression -- every point this rule decides is untouched. A genuinely small, low-risk NEW health metric (not a behaviour change to anything existing), but still a backend port (needs db.ts's getTokenPruneLag too) and a frontend consumer decision -- not folded in here; flagged for a small follow-up card rather than hand-merged inside a drift re-decision. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-25 (backend, card 3669d930 landing-block, 83ab8067d408..a52b288bb185, +102/-13). Zero hits on the dispatch-text hunk, resolveKanbanDispatch, reportUndeliveredDispatch, self-advance suppression or the /blockers route -- every point this rule decides is untouched. FIVE coherent new capabilities, none of which the fork has (grep-verified: includeArchived/getStuckKanbanCards/parentWouldCycle/kanbanAssigneeExists all 0 hits): a loud-400 unknown-query-param guard on GET /api/kanban plus includeArchived support (the fork silently drops includeArchived today -- measured on the live install: six agents tried three different param names for the same intent, none got feedback); a new GET /api/kanban/stuck endpoint (KANBANSTUCKURES916, a real started-then-idle stuck-card measurement replacing the kanban-audit skill's structurally-near-always-empty inline detector); agent=/assignee= alias with 400-on-unknown-agent (the dashboard and this fork's own CLAUDE.md teach different param names for the same filter); parentWouldCycle (409 on a re-parent that would close a loop, the same reasoning as the existing blockerWouldCycle applied to the parent chain); and an `automated: true` comment flag so a bulk/machine writer's own comment is not read as a work-trace by the stuck detector. Not adopted this round -- five independent decisions, raised together on card 5aaf7209 (NORMAL). Resolution unchanged; blob bumped." +
    " DECIDED 2026-10-09 (backend, card 5aaf7209, picked up 13.9 days later). FOUR of the five items ADOPTED this round, landed together with their src/db.ts half (card 16e60d3c -- parentWouldCycle, addKanbanComment's automated field) in the SAME change, per this entry's own standing warning against piecemeal landing: (1) unknown-query-param 400 + includeArchived (listKanbanCards gained an additive includeArchived=false parameter, every existing call site unaffected); (3) agent=/assignee= alias with 400-on-unknown-agent (validated against listAgentNames(), the same registry /api/agents uses); (4) parentWouldCycle wired into PUT /api/kanban/:id, 409 on a re-parent that would close a loop (ACKNOWLEDGED_FORK_ANCHORS 'src/db.ts' tripwire flipped to present); (5) automated:true comment flag, persisted via a new kanban_comments.automated column (migrated), returned as a real boolean (coerced from the stored 0/1) by both addKanbanComment and getKanbanComments. 21 new tests (src/__tests__/kanban-upstream-items-5aaf7209.test.ts), each wiring point mutation-proven individually (4 separate mutations, each failing only its own cases). (2) GET /api/kanban/stuck is the one item NOT adopted here: it is the largest and most novel of the five, and this fork already has an EVENT-driven stuck-incident mechanism (classifyStuckVerdict/recordStuckIncident/getStuckIncidentAnswers, src/web/routes/stuck-incidents.ts, feeding the heartbeat-consolidated D section) that upstream's PULL-based getStuckKanbanCards() may duplicate or may complement -- which relationship holds needs its own plan-grilling pass, not a decision folded into an otherwise-mechanical round. Split to its own follow-up card (7b0b822f) rather than adopted or silently dropped." +
    " Re-measured 2026-10-15 (backend3, card f3dd0c65, Köteg 16, a52b288b..77dedc30): three hunks, all additive, no overlap with any previously-decided point (zero hits on resolveKanbanDispatch/reportUndeliveredDispatch/self-advance suppression/blockers/stuck/parentWouldCycle). (1) import-block: upstream adds isValidModelId (card 6b10a6b8's SECSZIVEK1007 model-id validation, agents.ts's sibling) -- kept alongside the fork's own measureAgentIdentityClaim/isKnownAgent imports, both needed, verified by grep that each is actually called elsewhere in the file. (2) upstream's KANBANASSIGNFRAME1008 fix (buildKanbanDispatchContent/DISPATCH_SAFE_CARD_ID_RE: the dispatch message carries no card title/description text at all, only the id + a read-it-yourself instruction) is a REAL security fix this fork did not have -- the fork's own dispatch content interpolated card.title/card.description directly into a trusted-peer message, exactly the card-text-as-instructions risk (2) describes. ADOPTED, but not wholesale: upstream's version dropped two fork-only correctness properties in the same hunk -- the claim-before-send ordering (markKanbanCardDispatched() called BEFORE createAgentMessage, closing a two-agent-woken-once race, card c4da93bf/01c846bf/MikroB decision 25001) and the send-time card-state stamp (appendCardStateStampForDispatch, card 382dcb15, the precondition for the delivery-staleness footer). Combined: upstream's safe content-builder + ID-format guard, wrapped by the fork's claim-first ordering and state-stamp call. (3) the two GEMINI_OK_MARKER_* / Pair-FE comment-only additions above this hunk are this fork's own 9e83ce97 work (unrelated to upstream), confirmed untouched by the merge. Resolution unchanged at every prior point; blob bumped." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO): every previously-decided point reaffirmed " +
    "untouched. IMPORTANT NAMING COLLISION, not yet a real conflict: both sides independently grew " +
    "the SAME KANBAN_MOVE_FIELDS allowlist array in different directions -- this fork's current list " +
    "is ['status','sort_order','actor','force','reason'] (the 'force'/'reason' bulk-attribution pair, " +
    "CLAUDE.md rule referencing card 1bd7debf), upstream's is ['status','sort_order','actor'," +
    "'expected_status'] (a NEW optimistic-concurrency compare-and-set guard: an absent/null " +
    "expected_status keeps the old unconditional move, a present one must name a real status and a " +
    "mismatch answers 409 status_conflict with the card's actual status, rather than a silent " +
    "no-op). A future hand-merge that takes 'whichever side looks newer' for this one array drops " +
    "either the bulk-attribution pair or the concurrency guard; it needs a UNION, not a pick -- " +
    "flagged here precisely so the next merger does not reach for the obvious wrong move. FOUR more " +
    "genuinely new upstream items, grep-verified absent from this fork, none adopted: (a) the " +
    "expected_status/status_conflict mechanism itself (not just the field name) -- a real write-race " +
    "correctness feature, same category as this file's own markKanbanCardDispatched claim-ordering " +
    "fix above, worth a real look; (b) archivedNote()/`archived:true` on a successful write response " +
    "when the target card turned out to be archived (so a writer who comments/closes an already-" +
    "archived card learns nobody reads it any more, additive, no behavior change on a live card); " +
    "(c) KANBAN_LABEL_COLORS_REJECTED/OVERFLOW warnings + resolveLabelColor() palette-matching/" +
    "fallback for the label-color config value; (d) parent-assignee inheritance for a breakdown " +
    "child with a null assignee. NOT adopted here -- four independent decisions; (a) flagged highest " +
    "priority as a correctness fix in the same family as an already-adopted one, named as a " +
    "follow-up candidate alongside (b)/(c)/(d). Blob re-pinned.",
  // NEW CONFLICT 2026-09-25 (backend, card 3669d930, dashboard/src web/routes 5/10). Upstream's
  // getActiveMarveenModel() adds a configDirFor(MAIN_AGENT_ID) third argument (new module
  // main-transcript-root.js, absent here) to readActiveModelFromProjectDir/readContextTokensFromProjectDir --
  // the fork's own active-model.ts ALREADY accepts that optional configDir parameter, only the caller
  // in this file never passes it. Upstream's own comment: when the channels session runs on its own
  // CLAUDE_CONFIG_DIR, the default root can read a pre-migration transcript that still parses but shows
  // the WRONG model -- display-only, but "a wrong number here is what makes someone trust the wrong root
  // elsewhere". A real, small, measured-motivation fix, but it needs the new main-transcript-root.js
  // module ported first, not a same-round hand-merge. Not adopted this round; raised on card fd8ae23f
  // (NORMAL) together with the overview.ts Fable-quota entry below.
  'src/web/routes/marveen.ts':
    "UNDECIDED, deliberately -- see card fd8ae23f. Fork keeps the async getActiveMarveenModel()/contextTokens shape it already has; the adoption decision is whether/how to thread configDirFor(MAIN_AGENT_ID) through once main-transcript-root.js is ported, not whether to take upstream's sync/async shape wholesale (the fork's Promise.all-based async structure is unrelated to this conflict and stays either way)." +
    " STALE 2026-10-09 (backend, card fd8ae23f, picked up 13.9 days later, re-grounded before building). The gap this entry describes is CLOSED, through unrelated intervening work: the fork's own context-restart-gate-runner.js now exports configDirFor, and marveen.ts's getActiveMarveenModel() AND the contextTokens read both already pass configDirFor(MAIN_AGENT_ID) through to readActiveModelFromProjectDir/readContextTokensFromProjectDir (grep-confirmed, lines carry an explicit comment: \"configDirFor from context-restart-gate-runner.js, not upstream's main-transcript-root.js\"). Same capability upstream asked for (the migration-root display-accuracy fix), different module name -- main-transcript-root.js itself was never ported and does not need to be. No code change; this entry closes as resolved through the fork's own module, independent of upstream's file.",
  // NEW CONFLICT 2026-09-25 (backend, card 3669d930, dashboard/src web/routes 5/10). Upstream's
  // overview.ts imports readFableSnapshot + DEFAULT_FABLE_MAX_AGE_SEC from quota.js alongside the
  // existing readQuotaSnapshot/DEFAULT_MAX_AGE_SEC -- grep-confirmed the fork's own quota-snapshot.ts
  // has no readFableSnapshot at all, so Fable-model quota tracking is completely absent from the
  // overview response. Fable is already a live model choice in the picker (claude-fable-5-1, see the
  // agents.ts PICKERCLIKAPU923 entry / card 6b10a6b8), so this is a real, non-trivial gap, not a stale
  // reference to a retired feature. Cross-file (needs the quota-snapshot.ts function ported too), so
  // not hand-merged in this round. Raised together with the marveen.ts entry above on card fd8ae23f.
  'src/web/routes/overview.ts':
    'UNDECIDED, deliberately -- see card fd8ae23f. Fork keeps its current getUpdateStatus/refreshUserTurnIndex/readQuotaSnapshot import set unchanged; the adoption decision is whether/how to add readFableSnapshot + DEFAULT_FABLE_MAX_AGE_SEC once quota-snapshot.ts grows the matching export, not a wholesale import-line swap (the fork keeps getUpdateStatus and refreshUserTurnIndex regardless, upstream not having them in this one hunk is a diff-context artifact, not upstream dropping those capabilities).' +
    " STALE 2026-10-09 (backend, card fd8ae23f, picked up 13.9 days later, re-grounded before building). The gap this entry describes is CLOSED, through unrelated intervening work: readFableSnapshot and DEFAULT_FABLE_MAX_AGE_SEC now live in src/web/quota.ts (not quota-snapshot.ts -- the fork split its quota module differently, the function exists either way), and overview.ts already imports both, computes a separate fableMaxAgeSec, and returns quotaFable in the response alongside quota (grep-confirmed, with its own comment pointing at web/quota.ts for the freshness-rule rationale). Fable-model quota tracking is live, not absent. No code change; this entry closes as resolved through the fork's own module, independent of upstream's file.",
  // NEW CONFLICT 2026-09-25 (backend, card 123983f3, dashboard/src tesztek 1/2 of 8). Real shared
  // history (merge-base d4f1b1d4 has the file), but ours-side is EMPTY: the fork renamed this file
  // to src/__tests__/provider-env-adoption.test.ts (grep-confirmed present, covers card e80c011a's
  // resolveProviderEnv() adoption). Upstream's version on top of the same base adds two things the
  // renamed fork file does NOT cover: (1) LATENSKULCSARGV920 -- resolveProviderEnv's secret callback
  // now returns a `$(cat '/tmp/ref-...')` shell reference instead of the raw secret value, so the
  // value itself never reaches process argv/ps (grep-confirmed: no launchSecretRef/LATENSKULCSARGV920
  // in src/web/agent-process.ts); (2) a regression guard asserting a custom-provider's missing vault
  // key THROWS at launch instead of silently falling back to an unauthenticated call. Both are
  // security-relevant (credential-argv-exposure prevention, same class as today's whole f5536a70
  // theme, plus silent-fallback-to-unauth). Genuine gap, not hand-merged this round: card 248d3013
  // (HIGH).
  // KEY FIX 2026-09-26 (backend, Cybersec F1 MEDIUM on the gate-run for ccdddce5): the drift-watcher
  // matches ACKNOWLEDGED_CONFLICTS keys against the UPSTREAM tree's path, not the fork's renamed
  // path -- keying this entry as the fork's own filename left the upstream path silently undecided
  // (still listed under NOBODY HAS DECIDED). The key must be the upstream path; the rule text is
  // unchanged.
  'src/__tests__/agent-provider-env.test.ts':
    "PARTIALLY ADOPTED 2026-09-26 (backend, card 248d3013). LATENSKULCSARGV920 secret-ref-indirection is now ported: src/web/agent-process.ts's resolveProviderEnv takes a secretShellRef callback instead of a raw secret value, launchSecretRef writes the secret to a private 0600 file and returns a `\"$(cat '<path>')\"` shell reference, and clearLaunchSecrets removes it on stop. Applies today to the deepseek/openrouter/BYO-agent-API-key paths (the ones that exist in the fork). Equivalent tests added here: provider-env-adoption.test.ts's \"KEY never reaches a shell string\" + \"by PROVENANCE\" suites, plus a new launch-secret-ref.test.ts. The custom-provider vault-key-missing-throws half of upstream's file remains unported and stays pending: CustomProviderDef does not exist in the fork at all yet (grep-confirmed zero hits, 2026-09-26) -- that lands as part of card 6b10a6b8 (custom-provider adoption), which is now commented (7123/7124) with the requirement to wire it through this same launchSecretRef/secretShellRef mechanism and to hard-fail on a missing vault key, not fall back silently. Re-check this entry once 6b10a6b8 lands.",
  // NEW CONFLICT 2026-09-25 (backend, card 123983f3, dashboard/src tesztek 1/2 of 8). No shared
  // base -- both sides added a same-named test file independently after diverging. Fork's version
  // (card 21597530) pins that readAgentToolDeny's result is PUSHED onto writeAgentSettingsFromProfile's
  // deny array (union, not replace). Upstream's version (ORSIKTXRATA914) pins a DIFFERENT angle of the
  // same underlying mechanism: the deny list surviving a SECOND write (respawn), plus two exports
  // (sanitizeToolDenyList, TOOL_DENY_MAX_PER_AGENT) that grep-confirmed do not exist in the fork's
  // src/web/agent-config.ts. Keep the fork's existing test (still a valid, narrower pin); the
  // sanitize/cap mechanism is a genuine gap, not hand-merged this round: card b0d84dc3 (NORMAL).
  'src/__tests__/agent-tool-deny.test.ts':
    "KEEP fork's existing test (card 21597530, union-not-replace pin) -- still valid, not superseded. " +
    "DECIDED 2026-09-29 (backend3, card b5b7eb6b child b0d84dc3): ADOPTED upstream's ORSIKTXRATA914 " +
    "sanitizeToolDenyList + TOOL_DENY_MAX_PER_AGENT cap. The cap/name-shape check IS needed -- " +
    "without it, a \"Tool(pattern)\" shaped toolDeny entry (via a malformed or prompt-injected " +
    "agent-config.json) would be written verbatim into permissions.deny as a PATTERN rule instead " +
    "of a bare tool name, giving the entry surprising reach beyond what a per-agent context-trim " +
    "field should be able to do; the cap additionally bounds an unbounded-growth misconfig. Added " +
    "tests: pattern-shape rejection (mutation-verified -- reverting the sanitize call turns exactly " +
    "this new assertion red), digit/symbol-leading name rejection, mcp__server__tool acceptance, " +
    "whitespace trimming, dedup, the cap itself, non-array input, and the respawn-persistence case " +
    "(a second writeAgentSettingsFromProfile call) the card asked for. Documented in " +
    "docs/config-reference.md alongside the existing profile section.",
  // NEW CONFLICT 2026-09-25 (backend, card 123983f3, dashboard/src tesztek 1/2 of 8). No shared base
  // (independently-added same-named file). Trivial: the only diff is the fork's helper carrying a
  // `RouteContext` typed cast (`as unknown as RouteContext`) where upstream's has widened to `as any`.
  // Adopting upstream here would be a strictly weaker type-safety regression for no behavioural gain.
  'src/__tests__/api-messages-freshness.test.ts':
    "KEEP fork -- the `as unknown as RouteContext` cast is strictly stronger typing than upstream's `as any`. NOT ADOPTABLE, no functional difference, adopting would only loosen typing.",
  // DECIDED 2026-09-29 (Cybersec, card b5b7eb6b child afd64623, HIGH, msg 6175/8980). Two DIFFERENT
  // recipient-safety mechanisms for the same underlying problem (an email send reaching an
  // unauthorized/wrong recipient): the fork's scripts/email-send-gate.mjs uses
  // threadMembershipDecision() (a recipient must already be a participant in an existing thread,
  // participants read code-side from the actual Gmail API headers, never agent-supplied); upstream
  // introduces scripts/recipient-ledger.mjs (isValidSource/normalizeAddress/splitAddresses/
  // loadLedger/isVerifiedIn -- an explicit, pre-approved recipient ledger) plus
  // buildUnverifiedRecipientMsg replacing the fork's buildGateMsg.
  //
  // NOT ADOPTED, in ANY form -- neither OR, nor a replacement, nor an AND layer, in the ledger's
  // CURRENT shape. Reasoning (Cybersec, verified against the real code on both sides):
  // (1) OR is a straight bypass: a ledger-verified-but-not-thread-member address would sail
  //     through, defeating the one property thread-membership exists for.
  // (2) AND adds ~zero real protection in the ledger's current shape, for one specific reason:
  //     addRecipient() (recipient-ledger.mjs:94) validates the SOURCE STRING'S FORMAT only
  //     (isValidSource: a regex on `mail:\S+` / `owner` / `site:...` shapes), never that the named
  //     evidence is real. Any agent with shell access can run
  //     `node scripts/recipient-ledger.mjs add <any-address> --source owner` and the ledger accepts
  //     it -- so a prompt-injected agent's injected instructions can just include that add command.
  //     A fabricated address is already excluded by thread-membership alone; the ledger step is
  //     self-serve for exactly the case it would need to stop, so AND buys nothing today, while
  //     adding a new writable-by-the-agent state file and CLI that a LATER accidental OR-flip would
  //     turn into a full bypass.
  // (3) Thread-membership's own real residual gap (the code's own comment near
  //     threadMembershipDecision, email-send-gate.mjs, admits this): participants are read from
  //     message HEADERS, so an inbound message's attacker-chosen Cc/Reply-To becomes a
  //     "participant" too. An agent-writable ledger does not close this -- only an OWNER-approved
  //     list would.
  // If that residual gap or a first-contact (new-thread) send is ever needed, Cybersec's own
  // requirements for the closing layer (R1-R5: owner-approval-only entry via the existing
  // /api/approvals flow -- never an agent-run CLI or agent-writable file --, AND never OR,
  // per-recipient, same address normalization on both gates, fail-closed on every error path,
  // mutation-tested including an OR-regression and a Reply-To-injection case) are recorded here for
  // whoever picks that up; it is Peti's call whether to open it, not decided by this entry.
  'src/__tests__/email-send-gate.test.ts':
    "NOT ADOPTED -- upstream's recipient-ledger.mjs is not taken in any form (not OR, not a " +
    "replacement, not an AND layer) in its current shape. Full reasoning in the comment above this " +
    "entry: OR is a straight thread-membership bypass; AND adds ~zero protection today because " +
    "addRecipient() validates the source STRING'S FORMAT only, never that the evidence is real, so " +
    "an agent (or a prompt-injected one) can self-certify any address with `--source owner`. " +
    "Thread-membership's own real residual gap (participants read from message headers, so an " +
    "inbound Cc/Reply-To becomes a 'participant') is real but is NOT closed by an agent-writable " +
    "ledger -- it needs an owner-approval-only layer (Cybersec's R1-R5, recorded above), which is " +
    "Peti's call to open as its own card, not decided here." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO): the only new content since the last pin is a " +
    "new describe block, 'a recipient-ledger module that does not load (HOOKDEPLOAD1008)', testing " +
    "the fail-closed-at-entrypoint wrapper around a recipient-ledger.mjs import -- it copies " +
    "scripts/recipient-ledger.mjs onto a disposable temp dir as its own setup step, so it is " +
    "inapplicable to this fork by construction (the file does not exist here, consistent with the " +
    "recipient-ledger mechanism remaining NOT ADOPTED). No new decision needed. Blob re-pinned.",
  // NEW CONFLICT 2026-09-25 (backend, card 123983f3, dashboard/src tesztek 1/2 of 8). No shared base
  // (independently-added same-named file). Upstream adds PYTHONDONTWRITEBYTECODE=1 to the python3
  // execFileSync env, fixing a real flake: fleet.py lives under the shipped seed-skills/ tree, and
  // without this an import writes __pycache__/*.pyc into that tree, which template-identity-hygiene.
  // test.ts (walking the same tree as utf-8) then misreports as a hardcoded absolute home path --
  // order-dependent, so it reads as a flake rather than a real bug. Trivial, mechanical, no
  // architecture/security judgement involved: ADOPTED directly in this round (same commit as this
  // decision), not deferred to a follow-up card.
  'src/__tests__/fleet-helper-search-carries-the-label.test.ts':
    "ADOPTED: added PYTHONDONTWRITEBYTECODE: '1' to the python3 execFileSync env (upstream fix for the seed-skills/ __pycache__ pollution flake). Trivial, applied directly, no follow-up card.",
  // NEW CONFLICT 2026-09-25 (backend, card 123983f3, dashboard/src tesztek 1/2 of 8). Real shared
  // history. Both hunks are cosmetic: the fork extracts the fixture object into a named const
  // (`tokenPrune`/`TOKEN_PRUNE` in the sibling heartbeat-summary-truncation-safe.test.ts entry below)
  // with different arbitrary literal values (lag_hours/oldest_age_days) than upstream's inline
  // object literal -- grep-confirmed neither file asserts on those specific values, they are only
  // passed through as a valid TokenPruneHealth-shaped fixture. No functional difference either way.
  'src/__tests__/heartbeat-db-size.test.ts':
    "KEEP fork -- named const extraction (`tokenPrune`) is cosmetic style only. NOT ADOPTABLE, the differing lag_hours/oldest_age_days literals are unasserted fixture data, not a functional difference.",
  // Same pattern as src/__tests__/heartbeat-db-size.test.ts above (card 123983f3): fork's `TOKEN_PRUNE`
  // named const vs upstream's inline literal, unasserted fixture values, six occurrences in this file.
  'src/__tests__/heartbeat-summary-truncation-safe.test.ts':
    "KEEP fork -- named const extraction (`TOKEN_PRUNE`) is cosmetic style only. NOT ADOPTABLE, same reasoning as src/__tests__/heartbeat-db-size.test.ts.",
  // NEW CONFLICT 2026-09-25 (backend, card 123983f3, dashboard/src tesztek 1/2 of 8). No shared base
  // (independently-added same-named file). Only diff: `JSON.parse(String(chunk))` (fork) vs
  // `JSON.parse(chunk.toString())` (upstream) inside a mock response `end()`. Functionally identical
  // for the Buffer/string chunk shapes this mock ever receives (guarded by `if (chunk)` first).
  'src/__tests__/memories-search-has-a-floor.test.ts':
    "KEEP fork -- `String(chunk)` vs `chunk.toString()` are functionally identical here (chunk truthiness already checked). NOT ADOPTABLE, no functional difference, adopting would only be churn.",
  // Card 2e634e5c, fourth file. A genuine two-way merge, not a wholesale pick either direction:
  // the fork owns Firecrawl namespace default-deny + FIRECRAWL_SCRAPE_ALLOWED_KEYS param-allowlist
  // (card 91c4a369); upstream owns the tier-based egressDecision({blocked,tier}) shape, agentType
  // parameter, QUARANTINE_DOMAINS + quarantine_domains runtime list, and ALLOWED_QUARANTINE audit
  // logging. Taking upstream's egressDecision wholesale would reopen 91c4a369: its own function
  // starts `if (toolName !== 'WebFetch') return {blocked:false, tier:'not-webfetch'}`, which makes
  // every mcp__firecrawl__* call blocked:false immediately. Taking the fork's isEgressBlocked
  // wholesale would lose the quarantine tier + audit logging entirely. Resolution: the Firecrawl
  // namespace/param checks run FIRST, the not-webfetch early-return only after those, URL-based
  // tiers next, and the quarantine tier LAST -- deliberately widened to cover the two URL-bearing
  // Firecrawl tools too (not just WebFetch), because the quarantine-reader sub-agent's own `tools:`
  // line lists firecrawl_scrape/firecrawl_map alongside WebFetch (verified in
  // templates/sub-agents/quarantine-reader.md and every agents/*/.claude/agents/ copy) -- a tier
  // that only widened WebFetch would leave the sub-agent's other declared tool stuck on the
  // ordinary allowlist. Co-planned with Cybersec (card 2e634e5c); independently verified here
  // (read both source files, confirmed the quarantine-reader tools: line, ran both test suites).
  // Re-read 2026-08-25 (card 9ef96512, blob 229076d5): upstream only added a comment explaining
  // EGRESSRENDER824 grant latency (no structural/logic change). Merge strategy unchanged.
  'scripts/hooks/egress-gate.mjs':
    "merge both sides in one egressDecision() -- fork Firecrawl namespace-default-deny + param-allowlist (91c4a369) run BEFORE upstream's not-webfetch early-return (which would otherwise reopen 91c4a369), then upstream's tier-based decision + quarantine tier + audit logging, with the quarantine tier extended to the two URL-bearing Firecrawl tools ROUND 2026-09-11 (backend3, card 9c665470, 229076d5812e..5a74712f1484, +149/-3). THIS ONE NEEDED REAL READING: the keyword pass flagged egressDecision and 26 quarantine hits, i.e. inside the area this rule decides, so a bump on its own would have been a guess. Upstream #1179 turns the quarantine READER POSTURE into an operator switch: store/egress-allowlist.json gains quarantine_reader_posture, and ONLY the literal string denylist opens it -- a missing file, a typo or a wrong type all resolve to allowlist, the stricter default. Under the default posture the decision path is byte-identical to before. In the open posture a new step 0 runs deny-only rules (QUARANTINE_DENY_HOSTS, QUARANTINE_DENY_SUFFIXES, isPrivateIPv4/isPrivateIPv6, isQuarantineDenied) ahead of every allow path. MEASURED AGAINST THIS RULE'S OWN POINTS: the only Firecrawl/WebFetch occurrences in the entire diff are in COMMENTS -- the fork namespace-default-deny + param-allowlist block and the not-webfetch early-return are untouched as code, and so is the quarantine tier's extension to the two URL-bearing Firecrawl tools. Resolution unchanged; blob bumped. Ordering note for whoever adopts: upstream's step 0 is DENY-ONLY, and a deny-only gate ahead of another deny gate cannot re-open what the later one closes, so it does not threaten this rule's ordering invariant. WHETHER TO ADOPT THE SWITCH IS NOT A CONFLICT RESOLUTION: its purpose is to let an operator open the quarantine reader to the whole internet minus a denylist, which is a security-posture decision for Peti/MikroB, not something to fold in while re-pinning a blob.",
  // The test file for the entry above, same relationship as model-fallback.ts/.test.ts: the fork
  // added a case (card 5cd87b6f -- github.com/raw.githubusercontent.com reachable through the
  // quarantine tier) at a spot where upstream's side adds nothing (measured 2026-08-17, real merge
  // dry-run: the upstream half of the hunk is empty). Resolution: keep the fork's added case,
  // nothing to take from upstream at this hunk.
  'src/__tests__/egress-gate.test.ts':
    'keep the fork-added github.com/raw.githubusercontent.com case (card 5cd87b6f) -- upstream side of this hunk is empty, nothing to merge in',
  // Card 2e634e5c. NOT a disagreement -- upstream independently built the runner-side measurement
  // wiring (configDirFor/measureContextTokens/measureIdleMs) that the fork's OWN idle-flush domain
  // logic (src/context-guard.ts: idleFlushEnabled/idleFlushTokens, already shipped and tested) has
  // been waiting for; the fork's context-guard-runner.ts never wired it up. Straight port, ONE real
  // adaptation required: this fork's `readContextTokensFromProjectDir` is ASYNC (an fs/promises
  // read, see active-model.ts), upstream's is sync -- upstream's measureContextTokens (and the
  // shared configDirFor extracted alongside it) must be awaited, matching the fork's existing async
  // measurePct, not copied verbatim as sync. Measured 2026-08-17 (real merge dry-run + read both
  // active-model.ts versions to confirm the sync/async split; the two call sites needing an added
  // `await` are already inside `async function checkAgent`, no further signature changes ripple).
  // Resolution: keep the fork's async measurePct, adopt upstream's configDirFor/measureContextTokens
  // (made async)/measureIdleMs verbatim otherwise, await the two new call sites.
  'src/web/context-guard-runner.ts':
    "keep the fork async measurePct/configDirFor; adopt upstream measureContextTokens+measureIdleMs to wire the fork's existing idleFlushEnabled domain logic, making measureContextTokens async (fork's readContextTokensFromProjectDir is async, upstream's is sync) and awaiting its two call sites in checkAgent" +
    " SHARPENED 2026-09-03 (backend2, card 6500e1d3 landing-block, b17ba4f630db..2876a41d1fb2) -- NOT a plain blob bump: upstream moved AT one of the two points this rule names. configDirFor() now calls resolveAgentConfigDirForRead() instead of readAgentClaudeConfigDir(), because an agent whose config dir was auto-provisioned by the launcher has no field to read and the old call silently returned the host default, i.e. ANOTHER agent's absence. That is a real bug fix and it does not conflict with 'keep the fork's async configDirFor': the two sides change different things about the same function, so keep the fork's async shape and adopt upstream's resolver INSIDE it. Second upstream change, additive and to be adopted: the request-handoff branch of checkAgent now goes through sendSystemDirective instead of a bare sendPromptToSession (GUARDHITELES903) -- a message telling an agent to drop work and stop is indistinguishable from a prompt injection without a queue anchor, and an agent correctly refused one on 2026-09-03." +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 round-2 landing-block, upstream round 16). The other half of DANICTXHUROK906 above: one import and one markAgentRestartPending(name) call before the stop in performRestart(). Six lines, none of them near the agent-config/claude-plans import pair this rule decides. Same verdict as its twin -- the two must be adopted TOGETHER or neither, since the call without the export does not compile and the export without the call is dead. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-25 (backend2, card 9163495b): upstream moved substantially (234-line diff against the pinned 55de54e0 blob), and unlike agent-scaffold.ts's round this same day, it DOES touch this rule's own decided point, not just its surroundings. configDirFor() -- whose resolver this rule already decided (resolveAgentConfigDirForRead(), SHARPENED 2026-09-03 above) -- is no longer a local function here at all: upstream now imports `configDirFor` from a NEW shared module, ./main-transcript-root.js. This looks like a pure relocation (the same resolver logic extracted for reuse, plausibly for the readTranscriptMtimeAcrossConfigDirs/readLastConversationTsFromProjectDir GATEMTIME922 work the active-model.ts entry above already records) rather than a behavioural change, but main-transcript-root.js's actual contents were NOT read this round to confirm it still calls resolveAgentConfigDirForRead() and not something weaker -- that check is the difference between 'relocated' and 'silently reverted', and skipping it under time pressure is exactly the risk this file's history warns about. measureContextTokens/measureIdleMs/measurePct gained `export` (consumed elsewhere, consistent with the same round), no other visible change to their bodies. A separate, unrelated new feature surrounds them (paneShowsContextSaturationHardError/saturationBannerCredible/noteSaturationBannerUntrusted/clearSaturationBannerOverride -- distinguishing a real context-saturation banner from an untrustworthy pane read) that does not touch what this rule decides. Pin DELIBERATELY LEFT AT THE OLD VALUE, not bumped, until main-transcript-root.js's resolver is read and confirmed against the already-decided resolveAgentConfigDirForRead rule -- deferred to the same supervised cutover (card 5c134edf, F5) this file's other rounds defer to." +
    " TOKENVAK915 CLOSED 2026-10-14 (backend3, card 25ea084c) -- NOT the deferred supervised cutover (card 5c134edf never existed on the board, see the active-model.ts/agent-process.ts entries' own corrections), and NOT upstream's main-transcript-root.ts adopted wholesale. Narrow ADAPT instead (10. szabály): a fork-own src/web/main-transcript-root.ts now exists, exporting ONLY mainAgentConfigDir(workingDir) -- deliberately a DIFFERENT name from upstream's extracted configDirFor, so it cannot be confused with this file's own, separately-decided, EXPORTED configDirFor (which stays in context-restart-gate-runner.ts, six command-surface files already import it from there, card d79a69b5). configDirFor's MAIN_AGENT_ID branch in both this file and context-restart-gate-runner.ts now delegates to mainAgentConfigDir(agentConfigRoot(name)), which probes mainConfigRoots() (inbound-probe.ts, already in this fork since the 2026-09-11 CONFIG-DIR BLIND SPOT fix) and picks the candidate with the freshest transcript -- same 'probe every root, newest wins' principle mainTranscriptDirs() already uses, reusing readTranscriptMtimeFromProjectDir (active-model.ts) rather than porting upstream's own resolver. Still genuinely open and NOT touched by this fix: upstream's other context-guard-runner.ts changes this round (paneShowsContextSaturationHardError/saturationBannerCredible/etc.) and everything the active-model.ts/agent-process.ts entries defer for their own files." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO): the configDirFor/mainAgentConfigDir point above still holds -- upstream's current blob still imports configDirFor from ./main-transcript-root.js, this fork still keeps its own, separately-named mainAgentConfigDir path, unchanged. THREE further substantial features appeared since the last pin, all genuinely new and NOT present in this fork at all (grep-verified): (a) a pending-resume persistence layer (context-guard-resume-store.ts: readPendingResumes/writePendingResumes/restorableResumeStates, store/context-guard-pending-resume.json) so an agent mid-'await-ready' (owed a resume prompt after a restart) survives a DASHBOARD restart without losing that obligation; (b) a daily-handoff tier with an open-question skip sweep (applyDailyHandoffSkipSweep, ownerQuestionHolds from open-question.js) that defers a scheduled daily handoff while the owner has an open question pending, then forces the next due slot regardless; (c) the saturation-banner-credibility feature already flagged as open in the TOKENVAK915 note above (paneShowsContextSaturationHardError/saturationBannerCredible/noteSaturationBannerUntrusted/clearSaturationBannerOverride/SATURATION_CREDIBLE_MIN_PCT/SATURATION_OVERRIDE_TTL_MS) -- now considerably more built-out than at the 2026-09-25 measurement, still not evaluated. None of (a)/(b)/(c) conflicts with anything this rule has already decided (configDirFor, async measurePct/measureContextTokens/measureIdleMs, sendSystemDirective) -- they are additive features living alongside the decided points. NOT adopted here: each is a multi-function, state-carrying feature (its own store file or cross-module dependency), not a drift-decision-sized port. Named as follow-up candidates, (a) flagged highest priority since it is reliability/data-loss-adjacent (a lost resume obligation strands an agent at an empty prompt) the same way this file's other entries flag RESTARTWAKE927-class gaps. Blob re-pinned.",
  // Card 2e634e5c, fifth file, the largest and the only one NOT fully hand-verified line-by-line --
  // recorded as a POLICY, not a line-by-line merge, same character as the src/web/update-checker.ts
  // entry above. web/app.js is a STUB scaffold: its content was extracted into 36 web/app-*.js
  // slice files (modularisation slices 1-39-ish, see each slice's own "Moved to X as part of
  // modularisation, slice N" header comment), all wired into index.html. Upstream never learned
  // about the extraction and keeps editing the monolithic content inline, so any upstream commit
  // touching an extracted region now conflicts against the STUB comment that replaced it.
  // Measured 2026-08-17 on ONE representative hunk (the i18n-nav block, upstream lines merged
  // against web/app-i18n-nav.js): the fork's slice was a near-total superset of upstream's block
  // (plus fork-only additions -- local-llm nav entry) MINUS one real, missing behavior -- upstream
  // had added a `renderUpdatesVersion(window._updatesStatus)` re-apply call inside
  // renderStaticI18n() so a language switch immediately re-localizes the Updates page's cached
  // "Current: vX.Y.Z" subtitle; the fork's extracted slice lacked it. Ported forward in this same
  // commit (web/app-i18n-nav.js). The remaining ~11,000-line hunk (everything after the i18n-nav
  // block) was NOT hand-audited -- doing so slice-by-slice is a real, separate undertaking, not a
  // five-minute conflict-resolution note. Resolution POLICY until that audit happens: web/app.js's
  // STUB scaffold + the 36 extracted slice files are authoritative; upstream's monolithic content
  // in a conflicting region is superseded by the corresponding slice file and must NOT be taken
  // wholesale -- diff the specific upstream hunk against its named slice file (per the STUB
  // comment) and port only genuinely-new upstream behavior forward, the same discipline just
  // proven on the i18n-nav hunk. A dedicated full-parity audit card (diff all 36 slices against
  // upstream's still-monolithic app.js) is recommended but not opened here -- judgement call for
  // MikroB, not unilaterally opened per the dedup rule.
  'web/app.js':
    'STUB scaffold + 36 extracted web/app-*.js slices are authoritative; a conflicting upstream hunk must be diffed against its named slice file and only genuinely-new upstream behavior ported forward, never taken wholesale -- proven on the i18n-nav hunk (found + fixed one real gap: missing renderUpdatesVersion re-apply on language switch). Re-audited 2026-08-25 (card 9ef96512, blob c8c11f94): 3 upstream hunks, all in the loadOllamaModels / resetWizard / startup-init region (app-settings.js). Ported: (1) loadOllamaModels refactored to populate both optgroups (ollamaModelGroup edit-panel + agentModelOllamaGroup wizard -- wizard was missing local-model option entirely); (2) agentModelOllamaGroup added to wizard HTML (index.html); (3) resetWizard() now calls loadOllamaModels() (app-wizard.js); (4) loadOllamaModels() added to startup init (app-settings.js). No behavioral gap found in any other region. Re-audited 2026-09-02 (card 684dda18, blob e8c74d15): upstream diff since c8c11f94 has 3 hunks -- (1) activity-badge "thinking orb" spinner for state===working (app-activity.js): NOT a gap, the fork already signals "working" via a different mechanism (activity-badge.act-working has its own "breathing" pulse animation in style.css, card predates this) -- adding the orb on top would double-animate the same signal, skipped as redundant. (2) /api/context-guard-fed static badge on Agents-grid cards (app-agents.js): NOT a gap, the fork already has a strictly superior LIVE-POLLED per-agent context HUD (agentHudBlockHtml + GET /api/agent-hud poll, card e9504aba) with a bar + percentage + color tiers, upstream\'s is a page-load-only static badge -- fork mechanism supersedes it. (3) MiniMax direct-API model option (loadAvailableModels, mirrors the existing DeepSeek pattern, gated behind MINIMAX_API_KEY): a genuinely NEW, not-yet-adopted upstream feature needing a backend port too (src/web/routes/agents.ts models endpoint) -- this is an ADOPTION decision, not a passive conflict resolution, so it is NOT folded in here; opened as its own low-priority follow-up card (48565f81) for Peti to decide on. No further behavioral gap found in this increment. Remaining ~11k lines (other regions, prior to c8c11f94) still not yet hand-audited slice-by-slice.' +
    " Re-audited 2026-09-04 (card 740551e6, blob 102cd901): the increment since 1e87b1d9 is " +
    "+282/-119 across 21 hunks, landed as two upstream commits on 2026-09-04 16:53 (c118ede2 #902 " +
    "context-guard UI, 4408754b #882 agent-card + Activity retirement), and is ONE coherent upstream " +
    "change -- it DELETED the Activity page (nav entry, " +
    "PAGE_HEADER_I18N row, startActivityPoll/stopActivityPoll/loadActivity, and the 8 activity.* " +
    "locale keys) and merged that content into the Team page, then added (a) agentActivityBodyHtml, " +
    "(b) a per-agent context-guard SETTINGS UI (setupContextGuardUI / updateContextGuardLiveStatus / " +
    "startContextGuardPoll, backed by the new agents.settings.ctx_guard_* keys), (c) a live " +
    ".team-node-active working state plus a run-state line on the team graph, (d) onAgentCardClick. " +
    "RESOLUTION: do NOT take the deletion -- the fork keeps its own Activity page and its locale " +
    "keys, so taking upstream wholesale would remove a live fork feature. (c) is redundant with the " +
    "fork's existing running indicator (.team-node.main.agent-card-running::after), the same " +
    "reasoning that skipped the thinking-orb last round: two animations for one signal. (b) is a " +
    "genuinely new capability the fork lacks -- its own agent-hud DISPLAYS context, this EDITS the " +
    "config -- and needs a backend port, so it is an ADOPTION decision rather than a passive " +
    "conflict resolution: NOT folded in here, raised on card 740551e6 for triage, the same " +
    "treatment MiniMax got last round (card 48565f81)." +
    " Re-measured 2026-09-06 (backend3, card 58ebcdc9 landing-block, 102cd901..b7ba2cf5): two new regions. (1) A blockers UI (kanban-card-blocked badge, renderCardBlockersSection, i18n kanban.blocker.* keys) for the same card-blocking-link feature src/db.ts and src/web/routes/kanban.ts's entries decide is superseded by the fork's own kanban_dependencies -- NOT a gap, not adopted, matching those entries. Its aging-badge hunk (agingBasis = card.last_status_at ?? card.updated_at) is paired with db.ts's last_status_at field and IS a real improvement candidate (updated_at gets bumped by comments, last_status_at would not) -- flagged there, not resolved here since the frontend half alone does nothing without the backend field. (2) A large idea-box scope (munka/szemelyes) + attachments UI (upload button, per-idea attachment list, scope filter/move) -- genuinely new, pairs with db.ts's idea_box.scope/idea_attachments entry; the backend route for /api/ideas/upload and /api/ideas/:id/attachments is not in this round's 8-file set, so this frontend half cannot be adopted alone either. Both (1)'s aging half and (2) are ADOPTION decisions, raised on card 6c6d471a alongside the db.ts entry. No hits on the Activity-page deletion, context-guard settings UI, MiniMax, thinking-orb or static-badge conflict points this rule already decided -- all untouched. Resolution unchanged; blob bumped." +
    " CORRECTION 2026-09-25 (card 2f1cbaf1, backend3, ACKNOWLEDGED_FORK_ANCHORS backlog): PARTIALLY reversed on item (1) above, verified directly, and worth stating precisely rather than as a flat yes/no. renderCardBlockersSection as a JS function is genuinely ABSENT from app.js and app-kanban.js (zero hits) -- that half of the refusal holds. But the i18n-tagged HTML markup DID land: web/index.html has a kanban.modal.blockers_title / kanban.blocker.add_placeholder / kanban.modal.blocking_title block (a modal section), and nothing in any JS file calls the backend's live /api/kanban/:id/blockers route (grep-verified, zero call sites) to populate or wire it. Net effect today: dead markup, static HTML referencing live i18n keys with no code path that ever fills it in or responds to it -- not a working feature, but not simply absent either. Matches the src/web/routes/kanban.ts correction from this same audit (the backend route is live and unused); together they describe one feature whose backend + static frontend scaffolding both landed piecemeal via unrelated upstream syncs while the actual JS wiring never did. Item (2), the idea-box scope/attachments UI, is untouched by this correction." +
    " Re-audited 2026-09-15 (backend3, card 3602c2ae, b960001e70c4..f375962cebdd): +85/-1, no overlap with any previously-decided conflict point. Two genuinely new regions, and they are NOT the same kind of gap. (1) A quota strip on the overview page (renderQuotaStrip, formatDurationShort, quotaLevelClass, consuming a new d.quota field from /api/overview): measured this fork's OWN src/web/routes/overview.ts already imports readQuotaSnapshot and already returns a `quota` field on GET /api/overview (present before this round, unrelated card) -- so unlike the usual case, the backend half is ALREADY THERE; this is a close-to-zero-risk adoption candidate PENDING one check not done here (that readQuotaSnapshot's return shape actually matches what this JS expects: fiveHour/sevenDay/status/ageSec/resetsAt/expired). (2) A full 'Claude Plans' settings tab (renderClaudePlansPanel + the claude-plans module tab wiring, PR2b/PR2c) reading/writing a plan-list and calling GET /api/claude-plans/state + POST /api/claude-plans/rotate: this fork DOES already have src/web/claude-plans.ts (card 272361eb) but NOT those two routes (checked: zero hits in src/web/routes/*.ts) -- a real two-piece adoption (route + UI), same character as the MiniMax/context-guard-UI/idea-box precedents this entry already defers. Also unrelated to either: `handoff: false` dropped from the auto-restart save payload (the field is not read; harmless either way) and one new known-module label ('claude-plans') for settingsModuleLabel. Neither region ported here -- (1) is flagged as a near-zero-risk follow-up, (2) as a real adoption decision, both on the same follow-up card as the paired en.js/hu.js key additions below. Resolution at every previously-decided point unchanged; blob bumped." +
    " Re-decided 2026-09-26 (backend, card d87adb90, dashboard/web frontend 10/10, f375962c..04a2f673): +746/-54, seven regions. (1) The X-Memory-Search rescue label (renderMemSearchLabel, loadMemories) is BYTE-IDENTICAL to what the fork already carries (verified: app-memories.js has the same function, same t() keys) -- no gap, already adopted in an earlier round not individually logged here. (2) PICKERCLIKAPU923 (applyClaudeCliGate, openAgentDetail's custom-provider select branch, updateCustomModelIdRow) plus a whole new settings 'Provider-ok' tab (renderProvidersContent) for custom Anthropic-compatible endpoints -- this is the FRONTEND half of card 6b10a6b8's backend decision (agents.ts: CLI-launch gate + custom provider support), genuinely absent here (grep-confirmed: zero hits on applyClaudeCliGate/updateCustomModelIdRow/renderProvidersContent), commented on 6b10a6b8 rather than duplicated as a new card (rule 6b). (3) renderQuotaStrip grew a second `fable` parameter (a Fable/Opus quota row, its own collector and own staleness) -- the FRONTEND half of card fd8ae23f's backend decision (overview.ts: Fable quota snapshot), genuinely absent, commented on fd8ae23f. (4) renderCliUpdateOffer (CLIFRISSAJANLAS923) is a genuinely NEW feature with no existing card -- a Claude Code CLI self-update offer UI reading /api/updates/cli, needing a backend route this fork does not have at all. Raised as its own follow-up (card 6b1020ff is unrelated -- GPU/VRAM test isolation, checked, no overlap -- so this is not a duplicate). (5) The Claude Plans panel (renderClaudePlansPanel/addClaudePlan/loadClaudePlansList) grew substantially: OAuth-token-mode plan auth (vault-stored, never plaintext), a live 5h/7d usage-check button with its own error taxonomy, and a mode selector (token vs CLAUDE_CONFIG_DIR) -- growth on the ALREADY-OPEN card 1c810029 (Claude Plans settings tab port), not a new gap; commented there with the specifics so whoever picks it up ports the grown scope. (6) BRANCH_HEAL_COMMAND (Updates page branch-drift heal instructions) changed from `git checkout main && bash update.sh` to `git switch main || git switch -c main --track origin/main && bash update.sh` -- a self-contained, isolated bugfix (upstream measured: `checkout main` exits 128 on a two-remote repo where git cannot infer which remote's main to follow) with no other feature dependency. ADOPTED DIRECTLY this round in web/app-updates.js (the fork's own copy was still the old, broken form) -- same character as the fleet-helper PYTHONDONTWRITEBYTECODE fix in card 123983f3, no follow-up needed. (7) Zero hits on any previously-decided point (MiniMax, Activity-page deletion, context-guard settings UI, blockers UI, idea-box, thinking-orb) -- all untouched. Resolution at every previously-decided point unchanged; the one direct adopt is (6); blob bumped." +
    " Re-decided 2026-10-14 (backend3, card d7e1d611, Köteg 14, 5c3ab972..8887523d): upstream commit 8887523d (ROTAUTOWIRE926) grew the Claude Plans panel further -- a readiness banner (claudePlansReadinessLines, a #claudePlansReadiness div in renderClaudePlansPanel) and a manual 'switch to this plan' button (switchToClaudePlan) -- on top of the ALREADY-OPEN card 1c810029 (Claude Plans settings tab port) this entry's 2026-09-15/2026-09-26 notes already defer. Same verdict, no new gap: the panel itself (renderClaudePlansPanel) still does not exist in this fork's web/app.js, so there is nothing to attach a banner or button to. NOT ADOPTED here, growth noted on 1c810029 for whoever ports the panel. The ONE thing this round did fix: 8887523d's backend half (src/web/claude-rotation-heartbeat.ts, a brand-new file with no merge conflict to lose a decision to) landed anyway and brought its own test, src/__tests__/claude-plans-readiness-ui.test.ts, which asserts the very UI this entry defers -- skipped (describe.skip, not deleted) with a dated note pointing back here, rather than crashing the suite on every future sync of this file until 1c810029 ships. Re-enable it when the panel lands. Resolution otherwise unchanged; blob bumped." +
    " Re-decided 2026-10-15 (backend3, card f3dd0c65, Köteg 16, a095087b..6f2d2619): two conflict hunks, both resolved per this entry's standing STUB-scaffold policy WITHOUT a line-by-line audit (18,439 deleted / 478 inserted lines across the two hunks combined -- an order of magnitude past what a single merge card can hand-audit; every prior round on this entry explicitly treats the full slice-by-slice pass as its own separate undertaking, not something owed by each merge). Hunk 1 (the kanban-section region) is pre-flagged by this fork's OWN comment sitting immediately above it in app.js ('Upstream batch 8 re-introduces the full, un-modularised kanban section inline here -- not adopted structurally... flagged to MikroB/Fron Ted'), so resolving it as STUB (ours) is simply honouring that standing flag, not a fresh judgement call. Hunk 2 (the Updates-page region) is the same pattern one level down: upstream's inline content includes a migration-scan UI (loadMigrateAgents/migrateScanBtn and siblings) with no corresponding fork slice evaluated here; kept as STUB (ours), renderUpdatesVersion (the one function this entry's own comment says deliberately stays unmodularised, pinned by fork-overlay-seam.test.ts) sits immediately after hunk 2's end marker in both branches, confirmed unaffected by either resolution. No new adoption decision made in this round; if either upstream hunk carries a genuinely new, not-yet-flagged capability, it is not called out here and remains for the dedicated full-parity audit this entry has deferred since 2026-08-17. Resolution policy unchanged; blob bumped." +
    " Re-decided 2026-10-20 (backend3, card bd32ad68, Köteg 22, 24ba58622..e2199840): five conflict hunks this round. CORRECTED on first re-read: one adoption decision WAS made here, reversing the first pass's blanket STUB verdict for ALL five. The language-toggle hunk and three of the remaining four (reaching the kanban/updates STUB boundaries this entry already names) are kept as STUB (ours), same standing policy, not re-audited line by line. The fifth -- a 'Team notes (Jegyzetek)' feature (notesLocalToday/notesFmtTs/notesAssigneeLabel/loadNotesAssignees/loadNotesPage/wireNotesPage) -- was ADOPTED, not stubbed: it ships with its own dedicated test suites (team-notes-page.test.ts, team-notes-escape.test.ts, both new this batch) covering the assignee picker, the owner-attribution wiring and XSS-escaping of every stored field, the same 'validation suite present = satisfies the gate' reasoning applied to the usage-limit-gate and token-usage.ts adoptions this same round. Inserted after escSnippet() (not adjacent to loadIdeasPage, which lives in app-ideas.js here, not app.js); wired into app-page-switch.js's switchPage dispatch (`pageId === 'notes'`) alongside the other page loaders, matching web/style.css's already-adopted .notes-* rules and web/index.html's pre-existing nav link + page container (both already in this fork, untouched by this round). If a genuinely new, not-yet-flagged capability sits in any of the four still-STUB hunks, it is not called out here and remains for the dedicated audit. Resolution policy on those four unchanged; blob bumped." +
    " Re-decided 2026-11-18 (backend3, card 5dd0842a, Köteg 25, f0cfd842b..66d38ee45): one conflict hunk this round (the settings/auth/kanban/updates region, ~2800 lines), kept as STUB (ours) per this entry's standing policy -- same un-audited-line-by-line treatment every prior round has given this region. Confirmed before resolving (not assumed): the three named moved-out symbol groups (fetchAuthStatus/renderAuthCard/renderBridgeEnrollSection et al.) are genuinely present in web/app-settings-auth.js, and the fork's own next STUB section (Token Usage Monitor, app-token-usage.js) sits immediately after upstream's hunk ends in both branches, confirming the span resolved matches this entry's description exactly. No new adoption decision made; if either upstream hunk carries a genuinely new, not-yet-flagged capability, it is not called out here and remains for the dedicated full-parity audit. Resolution policy unchanged; blob bumped." +
    " Re-decided 2026-11-18 (backend3, card 51c68eeb, Köteg 26, 66d38ee45..a4545a8a0): resolved whole-file STUB (ours) per this entry's standing policy, byte-identical to pre-merge HEAD -- app.js and its allowlist fixture carried no diff at all in the merge commit (22 other conflicted files resolved around it). Two regions named, not line-audited. (1) Upstream's fleet-freeze frontend wiring (wireFleetFreeze/renderFleetFreeze) sat inside the discarded content; style.css's additive .fleet-freeze-* rules landed (harmless, currently unused dead CSS) but have no JS half until someone ports it -- new, no existing card, flagged for a follow-up rather than built here (scope). (2) Upstream commit 4540f195f (SETUPTOKENWIZ1022) grew the Claude Plans panel further -- a 'log in' mode (buildClaudePlanLoginStartBody, showClaudePlanLoginStep, copyClaudePlanLoginUrl, startClaudePlanLogin/submitClaudePlanLoginCode/cancelClaudePlanLogin/resumeClaudePlanLogin, settings.claude_plans.login.* keys) running `claude setup-token` through a PTY relay. CORRECTION, same round, caught before closing: card 1c810029 is DONE (2026-11-07) -- the first-pass verdict here, copied from the 2026-10-14 entry's 'renderClaudePlansPanel still does not exist', is WRONG about the panel's existence. It exists, ported into web/app-claude-plans.js by card c6e8a919, but that port carried only the panel as it stood at upstream Köteg 3 (bare id/label/configDir/type/channelsAllowed form) -- none of the mode-selector/token-auth-mode/edit-flow growth the 2026-09-15, 2026-09-26, 2026-10-14 notes above describe landed with it, and the login feature's app.js diff is written against THAT richer, mode-selector-having panel (it edits an existing `<select id=\"cpFormMode\">`). So the real gap is narrower than 'the panel is absent' but the conclusion is the same: no mode-selector scaffolding exists in app-claude-plans.js to attach login mode to, same as app.js had none. c6e8a919 itself never updated this entry to say the panel had moved -- flagged here so the next reader does not rediscover this by re-measuring. Growth (ALL of it: token-mode, edit, readiness banner, switch button, and now login) stays tracked under 1c810029's own follow-up, now against app-claude-plans.js rather than app.js. Unlike the pure-UI readiness-banner case, THIS commit's backend half is real and merged clean (src/web/routes/claude-plans-login.ts, src/web/setup-token-login.ts, the web.ts dispatch ahead of tryHandleClaudePlans, plus commitNewPlan in claude-plans.ts) -- not dead-on-arrival, just frontend-less until the mode-selector growth ships; its own test, src/__tests__/claude-plans-login-ui.test.ts, came in with three app.js-dependent describe blocks skipped (describe.skip, dated note pointing back here, corrected to name app-claude-plans.js and the real missing scaffolding) and one real describe ('server wiring') left running, since that one asserts the backend wiring that already exists. claude-plans-readiness-ui.test.ts (card d7e1d611) carries the SAME now-stale 'panel does not exist' premise in its own header comment -- not fixed here (unrelated file, surgical-changes), flagged for whoever picks up the growth port. Re-enable the skipped describes here once that growth lands. Resolution otherwise unchanged; blob bumped." +
    " Re-decided 2026-11-19 (backend3, card 1124f53f, Köteg 27, a4545a8a0..6b457343): two conflict hunks this round (the kanban-section region and the settings/auth/kanban/updates region, ~6000 + ~3000 lines combined), both resolved whole-file STUB (ours) per this entry's standing policy, same un-audited-line-by-line treatment every prior round has given these regions -- the kanban-section hunk is pre-flagged by this fork's OWN comment sitting immediately above it in app.js (same 'not adopted structurally... flagged to MikroB/Fron Ted' wording the 2026-10-15 entry already quotes). The allowlist fixture (src/__tests__/fixtures/app-js-html-allowlist.json) conflicted this round (unlike Köteg 26's byte-identical no-op) but resolved the same way -- kept ours entirely, since app.js's actual innerHTML call sites did not change under the STUB resolution. No new adoption decision made; if either upstream hunk carries a genuinely new, not-yet-flagged capability, it is not called out here and remains for the dedicated full-parity audit. Resolution policy unchanged; blob bumped.",
  // Two independent additive hunks with no behavioral overlap. Fork adds: HEARTBEAT.md ignore,
  // Ingatlan/ runtime data exclusions, and per-extension keep-tracked exceptions for operational
  // scripts (store/*.sh, store/*.py, store/stitch-tools/gen.mjs) by switching store/ → store/*
  // with negation rules. Upstream adds: .pre-ship-evidence/, evidence/, transcripts/,
  // .session-capture/ (EVIDGUARD818 -- captured output never belongs in repo). Resolution: union
  // of both sides -- keep the fork's store/* + negation lines (the fork's more nuanced pattern
  // supersedes upstream's bare store/ line), and append upstream's evidence/transcript ignores.
  '.gitignore':
    'union of both additive sides: keep fork store/* + !store/*.sh/py/stitch negation structure + Ingatlan/ + HEARTBEAT.md, AND append upstream EVIDGUARD818 evidence/transcript/session-capture ignores -- both sides add to non-overlapping regions. ' +
    'Re-decided 2026-09-25 (card c2aeefa5, backend, upstream f3ce19ed..0db7ac66): three more upstream-only additive lines since the last pin -- tmp.* (test-artifacts section), .fakehome (already adopted verbatim in an earlier round, untouched here), supabase/.temp (CLI scratch state, same no-trailing-slash symlink caveat as .fakehome, measured by upstream on 2026-09-17). Adopted the two missing ones (tmp.*, supabase/.temp) into the fork file at the matching sections; no removals on either side, still the same union pattern, resolution unchanged.',
  // Measured 2026-09-01, heartbeat reconciliation ahead of card 0f7f7fe9's land: single hunk, both
  // sides purely additive at the same insertion point in the file, zero semantic overlap. Fork adds
  // .agent-hud* rules (per-agent live HUD: context-pct + active-model, kanban f07c5b7c). Upstream
  // adds .agent-ctx-badge rules (context-window-used badge on the Agents grid card, tiers mirror
  // context-guard's actPct/hardPct). Different class names, different features, neither references
  // or overrides the other. Resolution: keep BOTH blocks verbatim, in either order -- not a
  // wholesale-one-side pick, same "two independent additive hunks" character as the .gitignore
  // entry above, just CSS instead of ignore-patterns.
  'web/style.css':
    'two independent additive hunks, no overlap: keep fork .agent-hud* rules AND upstream ' +
    '.agent-ctx-badge rules verbatim, both blocks, either order. ' +
    "RE-MEASURED 2026-09-04 (card 740551e6, upstream blob a7fc0f2b): +65/-1, and the single removed " +
    "line is a COMMENT -- no CSS rule was taken away, which is what makes the union safe here rather " +
    "than merely convenient. A naive selector count still looks alarming and a " +
    ".team-node appears 16x on the fork side, 18x upstream. " +
    "It is NOT a collision: the shared .team-node{} body is BYTE-IDENTICAL on both sides (extracted " +
    "and diffed), i.e. merge-base heritage, and every differing selector is additive on exactly one " +
    "side. Fork-only: .team-node.main.agent-card-running::after. Upstream-only: " +
    ".team-node.team-node-active, its :hover, and .team-node-status. Resolution unchanged (union, " +
    "both blocks); this note exists so the next reader does not re-derive the same scare from the " +
    "same count." +
    " Re-measured 2026-09-06 (backend3, card 58ebcdc9 landing-block, a7fc0f2b..fb4ae675): +73/-0, purely additive, all new selectors (.blocker-list/.blocker-row/.blocker-link/.blocker-state/.blocker-remove/.blocker-cleared/.blocker-empty/.kanban-card-blocked) for the card-blockers UI src/web/routes/kanban.ts's entry decides is superseded by the fork's own kanban_dependencies. No overlap with .agent-hud*/.agent-ctx-badge or any .team-node selector -- every point this rule decides is untouched. Union stays safe (zero collisions, nothing removed); the new rules sit unused unless/until the blockers UI is adopted, which it is not. Resolution unchanged; blob bumped." +
    " Re-decided 2026-09-26 (backend, card d87adb90, dashboard/web frontend 10/10, 4e5fa460..d102534e): +184/-0, purely additive, TWO real conflicts under a live 3-way merge simulation (git merge-file --diff3, base d4f1b1d4). (1) upstream's new `.claude-plan-row*` block collides positionally with the fork's `.cxhu-banner` insertion at the same point (both appended right after `.settings-row-error`) -- pending, pairs with the app.js entry's item (5) (card 1c810029 growth), keep the fork's cxhu-banner as-is. (2) upstream's `.mem-search-label` block ALSO collides positionally, but this one is a NO-OP: the fork already has a byte-identical `.mem-search-label` rule (verified) from its own earlier MEMKERESVAK917 adoption -- both sides converged on the same CSS independently, nothing to take. The remaining additive hunk (`.quota-strip*`) is likewise already present verbatim in the fork (card c6d8d599) -- no gap, though note a PRE-EXISTING, unrelated fork-only duplication found while checking this: `.quota-strip` and its sibling rules appear TWICE in the fork's own style.css (once with the c6d8d599 attribution comment, once unattributed right after a `.usage-llm-info-grid` media query) -- flagged, not fixed here (surgical-changes principle: this diff is about the upstream comparison, not fork-only dead-code cleanup; worth a trivial follow-up whenever this file is next touched). Resolution unchanged; blob bumped.",
  // Measured 2026-09-01, same heartbeat reconciliation. Both sides independently arrived at the
  // IDENTICAL functional value (REPLAY_SOURCES = new Set(['compact', 'resume', 'startup', 'clear']))
  // via separate reasoning chains (fork: rule-14 /clear between cards + model-fallback step-down
  // respawn; upstream: context-restart gate's own /clear). Not a real conflict -- only the export
  // keyword and the comment differ. Resolution: keep the fork's `export const` (the hook-matcher
  // test imports it, per its own comment) and the fork's comment (documents the fork-specific
  // rule-14/respawn callers upstream's comment does not mention); the set literal itself is
  // byte-identical either way.
  'src/web/agent-taskstate.ts':
    "both sides converge on the same REPLAY_SOURCES set; keep fork's `export const` + fork comment (upstream's unexported const would break the fork's hook-matcher import), set contents identical",
  // Same underlying convergence as src/web/agent-taskstate.ts above, in the paired test file: both
  // add a `replays on clear too` case with the same assertion, different comment/test-name framing.
  // Resolution: keep the fork's version (references the /clear-between-cards practice + the model-fallback respawn,
  // both fork-specific), drop upstream's duplicate case -- not a wholesale-theirs, a same-assertion
  // dedup.
  'src/__tests__/agent-taskstate.test.ts':
    "duplicate `replays on clear too` case on both sides (same assertion, different framing) -- keep fork's version (cites CLAUDE.md the /clear-between-cards practice + model-fallback respawn), drop upstream's duplicate",
  // Two additive, non-overlapping import blocks -- same character as the .gitignore/web/style.css
  // entries above. Fork imports estimateCostUsd/stripDateSuffix from model-pricing.js; upstream
  // imports listAgentNames from agent-config.js and resolveAgentConfigDirForRead from
  // claude-plans.js. No name collision between the two sets. Resolution: keep all three imports
  // (fork's two + upstream's two, five total), reconfirm no name/behavior collision against the
  // actual merged file body at real-merge time (this entry only clears the import-line hunk, not a
  // full-file audit).
  // Two INDEPENDENT delivery annotations, one from each side, on the same two lines. Fork
  // (card 9566a197) imports getKanbanCardStateByIdPrefix and appends formatDeliveryStalenessNote()
  // AFTER the wrapper's output -- 'the card this message stamped has since changed column', which
  // only the router can know because only it knows how long the queue actually held the message.
  // Upstream imports countNewerMessagesFromSameSender and passes a new 7th `freshness` argument
  // INTO wrapAgentMessageForDelivery, which renders it inside the sender line as [!FRISSESSEG...]
  // (age + how many newer messages the same sender has queued since). Different question,
  // different position in the output, no shared symbol: neither one's absence is implied by the
  // other's presence. Resolution: KEEP BOTH -- all three imports, upstream's freshness argument
  // threaded through (the fork's own wrapper already carries six params, so the 7th is additive),
  // and the fork's staleNote still appended after the wrapper, not folded into it. At real-merge
  // time verify the two annotations do not double-report the same wait to the reader.
  'src/web/message-router.ts':
    "additive on both sides, keep BOTH: fork's getKanbanCardStateByIdPrefix import + " +
    "formatDeliveryStalenessNote() appended after the wrapper (card 9566a197), AND upstream's " +
    "countNewerMessagesFromSameSender import + the 7th `freshness` argument into " +
    "wrapAgentMessageForDelivery (rendered inside the sender line). Different signals, different " +
    "positions, no symbol collision -- taking either side wholesale silently drops a shipped feature" +
    " Re-decided 2026-09-25 (backend3, card b5b7eb6b child 577db3a7, f962c8be87..178c5f988c, large additive growth): both decided points verified UNCHANGED on the fork's live file (getKanbanCardStateByIdPrefix + formatDeliveryStalenessNote at line 782/1064; countNewerMessagesFromSameSender + freshness at line 1057-1058, both present, zero symbol collision). Upstream added several independent, non-overlapping features, none touching either decided point (verified against each new symbol, zero hits on getKanbanCardStateByIdPrefix/formatDeliveryStalenessNote/countNewerMessagesFromSameSender in the new hunks): (1) a permission-prompt-aware stuck-session alert (detectsPermissionDialog/permissionPromptSummary) that stops a tool waiting on a yes/no answer from being misread as a wedged session and restarted -- upstream's own comment cites a near-miss on 2026-09-03 where ~165k tokens of running sub-agent work was one step from being discarded this way; (2) selectTickWindow for fair per-recipient tick-window selection, replacing a plain oldest-first slice that let one busy recipient's backlog starve every other recipient's turn; (3) a getMessageStatus liveness re-check immediately before send, skipping (not re-closing) a row that went non-pending during the tick's own gap; (4) multi-envelope batch injection (B1F38C8C) for congested recipients, opt-in per agent. All four are genuine reliability/safety improvements with no overlap with what this rule decides -- not adopted here (each is a multi-part behaviour change), named as follow-up candidates, (1) and (3) the strongest of the four on a quick read. Resolution unchanged; blob bumped." +
    " Re-decided 2026-10-15 (backend3, card f3dd0c65, Köteg 16, 178c5f98..a633f225): one hunk, in the delivery-success block right after markMessageDelivered(). Both decided points (getKanbanCardStateByIdPrefix/formatDeliveryStalenessNote, countNewerMessagesFromSameSender/freshness) verified unchanged and untouched by this hunk. Both sides are independent, non-overlapping additions at the same insertion point -- the fork's OTEL span-close on successful delivery (card dbc0b4bf, closeOtelSpanIfOpen) and upstream's ROUTERSAWTURN824 delivery-turn-check scheduling (scheduleDeliveryTurnCheck, already imported and already consuming turnCheckSentAt/turnCheckIds/isChannelInbound elsewhere in this same function, confirmed by grep before combining) -- kept BOTH, each in its own `if` block with its own closing brace (the naive textual concatenation of the two hunks merged the fork's closing brace into upstream's block; caught and fixed before compiling, noted here so a future conflict-resolution script on this file does not repeat it blind). Resolution unchanged; blob bumped." +
    " CORRECTION 2026-10-17 (card 4aa87fdf, DevO): THREE of the 2026-09-25 round's four named " +
    "follow-ups turn out to be ALREADY ADOPTED, via a commit tagged 'UPSTREAM-SYNC BATCH 6' in this " +
    "file's own comments, never individually logged here -- same hazard class the ea86a362-style " +
    "corrections on other files in this card already caught. (1) detectsPermissionDialog/" +
    "permissionPromptSummary -- present (import line 39, consumed at line 1045-1046 for " +
    "awaitingPermission/permissionAsk). (3) getMessageStatus liveness re-check before send -- " +
    "present (line 1179, 1420). (4) multi-envelope batch injection B1F38C8C -- present, with its own " +
    "'multi-envelope batch mates' section (line ~1379) and an explicit comment ('UPSTREAM-SYNC " +
    "BATCH 6') marking the union point with the fork's own staleNote/queueDepthNote wrapping. " +
    "RETRACTED as open; they are DONE. Item (2), selectTickWindow, remains the one NOT adopted -- " +
    "unchanged, see the ACKNOWLEDGED_FORK_ANCHORS tripwire and the 'src/web/message-router-window.ts' " +
    "cross-reference entry. FOUR further genuinely new items since the last pin, grep-verified " +
    "absent from this fork, none adopted: (a) shouldEscalateStuckSession() gained two new optional " +
    "parameters (lastProgressAt, now) plus a transcript-progress-aware exemption -- a BUSY session " +
    "past the stuck threshold but with REAL recent transcript progress (agentTranscriptProgressAt, " +
    "cached per-agent for TRANSCRIPT_PROGRESS_RECHECK_MS) is no longer escalated as stuck, up to a " +
    "hard BUSY_TRANSCRIPT_EXEMPT_CAP_MS (2h) ceiling that always escalates regardless -- the same " +
    "false-stuck-alert-reduction family as the already-adopted permission-dialog fix (1) above, " +
    "flagged as the strongest candidate of the four; this fork's shouldEscalateStuckSession is still " +
    "the plain two-parameter form (grep-verified). (b) notifyOrchestratorOfPullStale -- a pull-agent " +
    "row (never abandoned by shouldAbandon, by design) now gets a once-per-message staleness WARNING " +
    "to the orchestrator instead of silently growing a queue nobody is told about (PR #1099's own " +
    "worksource carve-out review). (c) shouldNotifySenderOfFailure/formatSenderFailureNotice/" +
    "notifySenderOfFailedHandoff -- a failed handoff now notifies the ORIGINAL SENDER, not just the " +
    "orchestrator. (d) detectUrgentPaneHold/urgentEmitRefusal/shouldNoticeUrgentHold/" +
    "formatUrgentHoldNotice -- the consuming side of the urgent-message feature already flagged as " +
    "missing on the 'src/web/routes/messages.ts' entry (card 795d1f48(a), mayMarkUrgent/" +
    "MESSAGE_URGENT_DEVICE_IDS) -- cross-referenced here rather than duplicated: adopting the " +
    "urgent-marking gate on the write side without this read-side hold-detection would be an " +
    "incomplete port, so the two entries must be decided together. NOT adopted here -- four more " +
    "independent decisions, named as follow-ups, (a) flagged highest priority. shouldAbandon() " +
    "itself is unchanged in substance (upstream only renamed its `ageMs` parameter to `absentForMs`, " +
    "same formula). Blob re-pinned.",
  // Card 4aa87fdf (2026-10-17): this path does not pin to a fork-vs-upstream CONTENT decision --
  // it is upstream's selectTickWindow module, which does not exist in this fork at all. The actual
  // decision (not adopted, four reasons, named as a follow-up) already lives on the
  // 'src/web/message-router.ts' entry above and its ACKNOWLEDGED_FORK_ANCHORS tripwire (needle
  // 'selectTickWindow', expect: 'absent'). This entry exists only so the drift watcher stops
  // re-reporting THIS path as a separate, never-decided file every round -- the blob pin tracks
  // upstream's file so a future rewrite of it is still visible as a blob bump, without duplicating
  // the reasoning already recorded on message-router.ts.
  'src/web/message-router-window.ts':
    "NOT adopted (file does not exist in the fork). See the 'src/web/message-router.ts' entry's " +
    "2026-09-25 note (card b5b7eb6b child 577db3a7) for the actual decision and its anchor.",
  // Card 206ab192 (URGENT: this file being undecided blocked EVERY marveen landing). The CONFLICT is
  // one hunk -- fork's rollback-guard quarantine block (card 980454f7, the leftover that re-armed the
  // loop which walked the live install back 529 commits) vs upstream's boot.log timestamp header --
  // but resolving only that would miss the actual question, so it was measured properly:
  //
  // OUR Linux branch is BYTE-IDENTICAL to the merge base. The fork's only divergence in this file is
  // the quarantine block, which sits before the OS dispatch and touches nothing upstream changed.
  // Upstream took the file 89 -> 175 lines with work that is squarely OUR problem, not generic:
  //   - a flock + pidfile IDEMPOTENT launch, because on WSL two autostart hooks reach this script on
  //     the same boot (wsl.conf [boot] and a Windows ONLOGON task) and the loser used to start a
  //     SECOND channels.sh polling the SAME bot token -- incoming messages split between two pollers
  //     with no error anywhere. This fleet runs on WSL2.
  //   - system-scope units tried BEFORE `systemctl --user`, because as root the user call fails and
  //     the script fell through to nohup, putting a second dashboard next to the system-unit one
  //     (EADDRINUSE crash loop).
  //
  // SO THE DECISION IS ADOPT -- but start.sh and stop.sh are ONE PROTOCOL and must move together.
  // start.sh's new _service_live() decides 'already running' from the PIDFILE, and that is only sound
  // if stop.sh removes the pidfile ONLY AFTER the process is confirmed gone (the other half of
  // 9d3b77f4, 43 insertions in scripts/stop.sh).
  //
  // PREMISE CORRECTED (card 4276708e, Cybersec finding 4b). This comment used to say "OUR stop.sh is
  // still the merge-base version ... it does `kill` and then `rm -f` the pidfile immediately". That
  // is BACKWARDS, measured against the merge base: scripts/stop.sh is +43/-2 on the fork side, a
  // strict SUPERSET that ALREADY carries both halves -- the system-scope-first branch and the
  // wait-for-exit loop -- and the single most important line it REMOVES is exactly the dangerous
  // early `rm -f "$pidfile"`. In other words the fork independently fixed the race upstream fixed.
  //
  // The conclusion (treat the pair as one protocol) survives the correction; the reasoning does not,
  // and leaving it inverted was the actual hazard: a later reader acting on "our stop.sh is
  // unmodified, align it to upstream" would overwrite the confirmed-exit block with whatever
  // upstream has, reintroducing the double-poller race this pair exists to prevent. scripts/stop.sh
  // does NOT conflict, so nothing forces anyone to look at it -- which is why it is named here.
  'scripts/start.sh':
    'ADOPT upstream wholesale for the OS-dispatch region (our Linux branch is byte-identical to the ' +
    'merge base, so this is a clean take, not authorship): the flock+pidfile idempotent launch, the ' +
    'system-scope-units-first branch, and the boot.log timestamp header. KEEP the fork rollback-guard ' +
    '--quarantine-stray block (card 980454f7), which sits before the OS dispatch and overlaps nothing. ' +
    'MANDATORY PAIR: adopt scripts/stop.sh from the same upstream commit (9d3b77f4) IN THE SAME ' +
    'CHANGE -- start.sh decides "already running" from the pidfile, which is only sound once stop.sh ' +
    'removes that pidfile after confirming exit; our stop.sh still unlinks it immediately after kill. ' +
    'stop.sh does not conflict, so nothing else will force it to be looked at. Adopting start.sh ' +
    'alone is WORSE than adopting neither',
  'src/web/token-usage.ts':
    "additive, non-colliding imports on both sides -- keep fork's estimateCostUsd/stripDateSuffix (model-pricing.js) AND upstream's listAgentNames (agent-config.js) + resolveAgentConfigDirForRead (claude-plans.js), all four together. DONE 2026-09-04 (card f27c999b, B-wave 4/6): all four imports present, and upstream's isolated-config-dir discovery loop in discoverAgentSources adopted with it. Measured first -- it does not currently bite here, because provisioning symlinks agents/<name>/.claude-config/projects back to ~/.claude/projects, so both roots are one tree; what it buys is independence from that provisioning detail, and the UNIQUE INDEX + INSERT OR IGNORE makes the overlap a no-op. " +
    "ADOPTED 2026-09-04 (card 607254fb, B-wave step 1) -- upstream's `AND NOT EXISTS (child.parent_id = ...)` filter in correlateWithKanban, which skips PARENT cards. THIS CLAUSE PREVIOUSLY READ 'DELIBERATELY NOT ADOPTED', on the stated ground that this fork had NO touchAncestorChain. That ground is gone: card 4b03a88d adopted ancestor stamping (db.ts touchAncestorChain, four call sites), and the filter came with it -- exactly the condition the old clause named as its own trigger ('REVISIT IF the fork ever adopts ancestor stamping: at that moment this filter becomes right, and this note is the trigger'). The trigger fired; this is the revision it asked for. Both halves are present on develop and must stay together: the filter is only correct BECAUSE a parent now carries its child's updated_at, so removing ancestor stamping without removing the filter would start discarding correct attribution. WHY THIS WENT STALE, which matters more than the entry itself: ACKNOWLEDGED_UPSTREAM_BLOBS pins each rule to an UPSTREAM blob, so a re-measure round bumps the pin whenever UPSTREAM moves. Nothing pins the FORK side, and this note went wrong because WE moved -- the pin was fresh the whole time it was asserting a fact about our own tree that had stopped being true. A stale exemption is worse than a missing entry: a missing one gets noticed at the next conflict, while this one would have told the next merger, with a '-- checked', to delete a filter that is now correct." +
    " Re-measured 2026-09-05 (mikrob, landing-block): upstream 346fa63739d8..82ebcf785cd0 adds resolvesToSharedProjectsRoot() + a skip check in discoverAgentSources, closing a measured triple-count on upstream's own install (the SAME transcript reached their cost parser under three symlinked paths, because their cursor table is keyed by file path). I claimed this fork's own dedup key was content-based and therefore immune -- WRONG, and CYBERED CORRECTED IT (efaf8926, comment 20898) with a live measurement: idx_token_usage_dedup is `(agent, session_id, timestamp, input_tokens, output_tokens)` -- `agent` is the FIRST column, so two rows attributed to DIFFERENT agent names never collide no matter how identical the rest of the tuple is. Measured on the main clone's own store/claudeclaw.db: jogasz/penzugy/qa2/teszter/videooo report byte-identical totals (245129 calls, 681208 input, 137512828 output, 92918639201 cache-read, 486 sessions each), one session id appears under 16 different agent names, and 3,891,748 rows dedupe by content to 389,642 distinct rows -- 90% of the table is the same bug upstream measured at 73% on theirs. This DOES bite here, live, right now: costops/ledger.ts's per-(agent, day, model) pricing is inflated roughly tenfold and smeared across every isolated agent, model-suggest.ts's tier recommendations are built on it, and a compromised or runaway agent's consumption cannot stand out in a table where every agent's row is identical. NOT adopted this round (a real fix + a ~3.5M-row backfill cleanup are their own card, not a rider on a landing-guard unblock); resolution for the six ACKNOWLEDGED_CONFLICTS entries otherwise unchanged, blob bumped. The lesson this note itself named one round earlier -- 'nothing pins the FORK side, and this note went wrong because WE moved' -- repeated on the SAME entry, because I read the surrounding prose comment instead of the actual CREATE INDEX statement. Read the schema, not the comment about the schema. ROUND 2026-09-11 (backend3, card 9c665470, 5ddd9df0c824..67edd340c70b, +6/-1): a six-line upstream change with zero hits on quarantine-stray, flock or pidfile -- none of the three things this rule decides (the OS-dispatch adoption, the kept rollback-guard block, the stop.sh pairing) appears in it. Resolution unchanged; blob bumped. THE MANDATORY PAIR ABOVE STILL STANDS and is not weakened by this bump: adopting start.sh without stop.sh from the same upstream commit remains worse than adopting neither." +
    " Re-decided 2026-09-25 (backend3, card b5b7eb6b child 577db3a7, 82ebcf785c..7b097efb62): the two prior decided points (all-four-imports-together; correlateWithKanban's AND NOT EXISTS parent-skip filter) verified UNCHANGED (estimateCostUsd/stripDateSuffix still imported and used at line 490, correlateWithKanban untouched by this diff). The FOURTH round of the still-open idx_token_usage_dedup agent-first-column bug is also untouched here -- still its own card, not this diff's subject. What upstream DID land this round is the CODE-SIDE fix for TOKENVAK915, in the clearest form yet, IN THIS EXACT FILE: discoverAgentSources() now reuses mainConfigRoots() (from inbound-probe.js, absent here) to also search the main agent's OWN isolated config roots (a channels session running its own CLAUDE_CONFIG_DIR), deduping by realpath against what the existing sub-agent loop already found. Upstream's own comment documents the measured failure this closes, on their install: the newest transcript under the default root was frozen 30 hours stale while the live file sat under a different, unsearched root, and the dashboard kept showing a number instead of a gap -- the identical shape flagged from the doc side in card 61817eb9's docs/token-usage.md entry, and independently again in schedule-runner.ts above (same mainConfigRoots() reuse). Three sightings of the same fix in one round is a strong signal for whoever opens the follow-up card. Two smaller, independent, non-overlapping changes in the same diff: (1) the fork's own LOCAL encodeProjectPath() duplicates what upstream extracted into a new shared src/claude-project-dir.ts (encodeClaudeProjectDir) -- not created here, a safe future dedup, zero behaviour difference measured (same regex); (2) a new getModelSourceBreakdown() diagnostic export (APRO920/ELSOKOR922) breaking a model's token rows down by agent/session/task, plus a toolInputPreview() fallback so a tool-calling turn with no text block no longer logs an empty preview -- both pure additions, no fork equivalent, no conflict surface. None of this touches the two decided points or the still-open dedup-key card. Not adopted here (TOKENVAK915 is a behaviour change deserving its own gate, same reasoning as the other two sightings; the two smaller items are cosmetic/diagnostic, cheap to pick up later but not urgent). Resolution unchanged; blob bumped." +
    " ADOPTED 2026-10-20 (backend3, card bd32ad68, Koteg 22, 7b097efb62..e2199840), REVERSING the prior deferral above. First pass this round deferred it AGAIN for the same stated reason (its own gated review) -- wrong, on fuller reading: this exact revision ships WITH its own dedicated 5-case validation suite (src/__tests__/token-usage-main-launcher-config-dir.test.ts, landed in the same batch), covering precisely what the prior deferrals said was missing -- pooled/rotated-plan-dir dedup, realpath-safety against a symlinked MAIN_AGENT_CONFIG_DIR, and the shared-root-absent case. That satisfies the gate the deferral was holding out for; continuing to defer after the validation arrives would be deferring for its own sake. Adopted verbatim (mainAgentTranscriptRoots(), reusing mainConfigRoots()+resolveMainAgentRotatedConfigDir() exactly as the prior round's note already flagged as the fix shape). context-guard-runner.ts's own configDirFor consolidation (card 5c134edf) remains separately deferred -- different file, different surface, not reopened by this adoption.",
  // Test-fixture window-size conflict, NOT a source conflict: src/web/schedule-runner.ts itself
  // merges clean (both sides' additions land in different spots of the same guardIdx block), only
  // this pinned slice-window assertion collides because fork and upstream each widened the SAME
  // line for a different reason -- fork to 3000 (try/catch REJECTING-verdict mapping, card
  // e9d3cd12), upstream to 2800 (main-agent guard ahead of this block). Resolution POLICY, not a
  // verified number: take the wider of the two (3000) as the floor, but RE-MEASURE against the
  // actual merged guardIdx block at real-merge time -- since schedule-runner.ts gains BOTH
  // additions at once, the true minimum window may need to exceed 3000, not just default to
  // whichever side happened to ask for more.
  'src/__tests__/schedule-runner-autostart.test.ts':
    'window-size fixture only, source merges clean -- use 3000 (the wider of fork/upstream) as a floor, but re-measure the real merged guardIdx block size at merge time since both additions land together',
  // The fork's package.json is a strict superset of upstream's: it adds react/react-dom/recharts
  // (superadmin SPA), google-auth-library (Google auth), vite/ESLint toolchain, a newer Claude
  // Agent SDK (^0.3.224 vs upstream ^0.2.116), and overrides for hono/fast-uri/body-parser.
  // Upstream bumped the version to 1.34.0 and removed the preinstall + lint scripts.
  // Resolution: "canonical" below is scoped to the DEPENDENCY LIST + scripts only -- upstream's
  // slimmer set is a subset of what the fork ships, and version bumps for shared packages (pino,
  // better-sqlite3, claude-agent-sdk) require evaluation before adoption, not automatic
  // take-theirs. It does NOT extend to the top-level `version` field: rule 12783b1e (DECISIONS.md
  // 2026-08-20, reaffirmed 2026-08-25 after two agents read "canonical" as covering the version
  // field too and landed conflicting X.Y.Z values, card 30bb2739) requires the fork's OWN
  // X.Y.Z to track upstream's on every sync-merge (`+mikrob.N` is the fork's separate,
  // per-X.Y.Z counter) -- that IS "taking theirs" for X.Y.Z specifically. Measured 2026-08-25
  // (card 9ef96512); version-field ambiguity fixed 2026-08-26 (card 30bb2739).
  'package.json':
    'dependency list + scripts stay fork-canonical (superset of upstream: react/recharts/vite/eslint/google-auth/newer claude-agent-sdk/overrides; shared-dep version bumps need case-by-case evaluation); the top-level `version` field is the ONE exception -- its X.Y.Z tracks upstream on every sync-merge per rule 12783b1e, fork keeps only its own +mikrob.N counter' +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 landing-block, round 15). Upstream bumped the vitest devDependency from ^2.1.0 to ^4.1.10 -- one line, nothing else in the file. NOT adopted: a vitest major across a 15k-test suite is its own card with its own baseline run, not a rider on a landing-unblock, and it travels with the vitest.config.ts testTimeout line (see that entry) -- adopt them together or neither. The dependency-list rule and the version-field exception are untouched by this diff. Resolution unchanged; blob bumped." +
    " Re-decided 2026-09-25 (card c2aeefa5, backend, c932fc322865..f8e8153101835187): two changes. (1) version 1.37.0 -> 1.39.0: the version-field exception already covers this -- tracked at the next actual sync-merge, not hand-edited here. (2) `\"build\": \"tsc\"` -> `\"build\": \"tsc && node scripts/write-built-commit.cjs\"` (BUILTSTAMPKEZI920): DIFFERENT from the usual 'scripts stay fork-canonical, do not take upstream's' stance, adopted directly rather than deferred, because this closes a gap already described by the fork's OWN existing mechanism, not a new upstream feature -- this fork's update.sh (BUILT_COMMIT_FILE / BUILT_COMMIT comparison, ~line 904-909) and install-linux.sh (~line 1030-1039) already read/write dist/.built-commit as the self-heal staleness marker, but nothing wrote it after a plain `npm run build`, so every manual build left a stale-looking stamp. Ported scripts/write-built-commit.cjs from upstream verbatim (fail-soft: no dist/ or no readable git HEAD -> writes nothing, exits 0, never fails the build), with one comment correction (the upstream comment's update.sh:747-751 line reference does not hold on this fork's file; corrected to name the actual BUILT_COMMIT/NEW_VERSION_FULL comparison block instead of copying a wrong line number). Sanity-checked directly: run against this tree, wrote dist/.built-commit with the current HEAD sha, exit 0. dist/ is gitignored so the stamp itself is never committed. Zero conflict surface with the scripts-stay-fork-canonical rule since the fork had no competing 'build' script content to preserve." +
    " Re-decided 2026-10-23 (fullstack/DevO, card 647e0b6f, f8e8153101..c8d00def4b): three changes. " +
    "(1) version 1.39.0 -> 1.44.0: version-field exception covers this, tracked at the next " +
    "sync-merge. (2) two new npm scripts added ('hook-failures': 'tsx scripts/hook-failures.ts', " +
    "'bridge-device-key': 'tsx scripts/bridge-device-key.ts') -- NOT adopted, scripts-stay-" +
    "fork-canonical: verified neither scripts/hook-failures.ts nor scripts/bridge-device-key.ts " +
    "exists anywhere in this fork, so the script entries would reference files that do not exist. " +
    "(3) new devDependency parse5@8.0.1 -- NOT adopted, verified zero references to 'parse5' " +
    "anywhere in src/ or package.json; it only backs the two unported scripts above. Dependency-" +
    "list rule and version-field exception unchanged; blob bumped.",
  // Lock-file conflict from independently added/updated dependencies. The fork manages its own
  // package set; upstream its own. Regenerated by `npm ci` from the fork's package.json.
  // Resolution: keep the fork's lockfile; upstream lockfile sections for packages not in the
  // fork's package.json are not applicable.
  'package-lock.json':
    'keep the fork lockfile canonical; regenerate from fork package.json via npm ci if ever needed' +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 landing-block, round 15). Lockfile churn only, and it follows the package.json vitest 2->4 bump this round declines (see that entry). Nothing to decide separately: the lockfile is regenerated from the fork's own package.json, never merged. Resolution unchanged; blob bumped." +
    " ROUND 2026-09-06, card 50af1a27 (3c cluster). Measured for completeness rather than assumed: the three-way merge of this file produces 40 conflicts (upstream +799/-911, fork +3087/-544). That number is not a reason to hand-merge anything -- it is the reason NOT to. The standing resolution holds and is the whole point: a lockfile is REGENERATED from the fork's package.json, never reconciled hunk by hunk, and the regeneration is a MAIN-CLONE operation (a worktree's dependency dir is a symlink into the shared tree, so an install there rewrites every agent's node_modules mid-work). So this belongs to the merge step, not to the hand-resolution step: do not resolve it here. Blob unchanged." +
    " Re-decided 2026-09-25 (card c2aeefa5, backend, f891372ec7e6..873217a2ea50): trivial diff this round -- only the top-level/package `version` field, 1.37.0 -> 1.39.0, mirroring the same field in package.json (see that entry). Same standing resolution: regenerated from package.json via npm ci at merge time, never hand-resolved. Blob bumped." +
    " Re-decided 2026-10-23 (fullstack/DevO, card 647e0b6f, 873217a2ea50..b111c752ab71): 51 " +
    "insertions / 20 deletions, mirroring the same package.json round (version bump + the new " +
    "parse5 devDependency's lockfile entries -- see that entry; both NOT adopted on the " +
    "package.json side). Same standing resolution: regenerated from package.json via npm ci at " +
    "merge time, never hand-resolved. Blob bumped." +
    " CORRECTED 2026-10-23 (fullstack/DevO, card 02b5e13b, WhiteHat F2 follow-up on 647e0b6f): the " +
    "line above calling the lockfile's parse5 shadow 'moot once regenerated' was wrong -- this " +
    "file's OWN current content is a checkable fact, not a derivative of package.json's. Measured " +
    "directly: `grep -c parse5 package-lock.json` is 0 today. That IS something an anchor can " +
    "watch (present while the refusal holds absent, becomes present the moment parse5 lands in " +
    "the lockfile), so it was wrong to list this key in UNANCHORED_BACKLOG as having 'no " +
    "production fact of its own to anchor'. An ACKNOWLEDGED_FORK_ANCHORS entry now watches it " +
    "(needle 'parse5', expect absent) -- removed from UNANCHORED_BACKLOG accordingly.",
  // Fork changed three curl calls to the `printf | curl -H @-` token-argv-safe pattern (security
  // fix: token never appears in process argv). Upstream replaced the main kanban heartbeat curl
  // command with a Python one-liner (HBHEREDOC819/HBKANBANDRIFT819 incident hardening: no pipe,
  // no heredoc, counts come from counts.* not from list length). Two independent changes on
  // partially-overlapping lines. Resolution: adopt upstream's Python one-liner + all accompanying
  // incident documentation for the kanban section; keep the fork's printf|curl pattern for the
  // OTHER curl calls in the file (the ones upstream did not replace with Python).
  // Re-read 2026-08-25 (card 9ef96512, blob 26c691e5): upstream replaced the Python one-liner
  // with a heartbeat-metrics.sh script call (HBMEMBLIND819 third contract -- a fixed, on-disk
  // instrument with COUNTS/URGENT/WAITING/SCHEDULES/TASK_RUNS_1H output lines). Also imports
  // HEARTBEAT_AGENT_ID from config (replacing 'heartbeat' literal) and adds HeartbeatIdentity.metricsScript field.
  // Resolution: adopt upstream's metrics-script approach (metricsScript field, bash invocation,
  // updated format section referencing COUNTS verbatim) for the kanban reporting block;
  // keep the fork's printf|curl token-argv-safe pattern for the remaining curl calls
  // (quota park + inter-agent message section) that upstream did not touch.
  // Re-read 2026-08-26 (card 367c23a9, unblocking backend's unrelated landing): upstream moved
  // again (blob bb4a7bc7). Verified the metricsScript adoption decided above was NEVER actually
  // applied to live develop's heartbeat-agent-scaffold.ts (zero occurrences of metricsScript /
  // HEARTBEAT_AGENT_ID / heartbeat-metrics.sh, checked directly) -- a real feature adoption
  // (new script + identity field + report-format rewrite), not a trivial import merge, and
  // exactly the class of change already deferred to the Peti-supervised F5 cutover for
  // agent-scaffold.ts. Blob bumped to record today's re-read; resolution unchanged, stays
  // pending F5.
  'src/web/heartbeat-agent-scaffold.ts':
    'two-way merge: adopt upstream metrics-script approach (HBMEMBLIND819 third contract -- bash heartbeat-metrics.sh, HeartbeatIdentity.metricsScript, HEARTBEAT_AGENT_ID import, updated report format using COUNTS/URGENT/WAITING/SCHEDULES/TASK_RUNS_1H lines verbatim) for the kanban section; keep fork printf|curl token-argv-safe pattern for the remaining curl calls (quota park + inter-agent message) that upstream did not touch -- NOT yet applied to live develop, deferred to F5 same as agent-scaffold.ts' +
    "Re-measured 2026-09-03 (backend2, card 6500e1d3 landing-block, bb4a7bc74200..ad28ed576466): upstream threaded the same AGENT_API_ORIGIN into currentHeartbeatIdentity's resolveDashboardOrigin call, and REWROTE the 'Collect the four data sources' prose plus the calendar wording (now HEARTBEAT_CALENDAR_ID rather than 'whatever account the MCP server is authenticated as'). The metrics-script contract this rule adopts is untouched, and so is the fork's printf|curl token-argv-safe pattern it keeps. NOTE for whoever executes the merge: this rule says to take upstream's report format 'verbatim' -- that word now refers to TODAY's block, not the one it was written against, so copy from this blob rather than from memory." +
    " CORRECTION 2026-09-25 (card ea86a362, backend3 retrospective B-wave audit): the 'NOT yet applied to live develop, deferred to F5' framing above is stale. The metrics-script contract WAS adopted -- scripts/heartbeat-metrics.sh, HeartbeatIdentity.metricsScript and HEARTBEAT_AGENT_ID are wired in the current tree (card HBMETRICSWIRE910, landed 2026-09-11, commits 01d28977/e02b5977), verified directly at this file's lines 44/55/103/108/121/189, not from git history. This was never a B-wave auto-merge regression -- the adoption landed on its own card after this entry was written, and the entry was simply never updated to say so. Resolution unchanged in substance (the fork's printf|curl pattern still applies where upstream did not touch it); the 'not yet applied' status is retracted.",
  // Re-read 2026-08-23 against upstream 9736ea67 (card 394fb5ce): the file moved on, so the rule
  // below now describes TODAY's two hunks rather than the ones it was first written for. The
  // SIGTERM/janitor hunks the previous text named have since merged cleanly and are gone; what
  // conflicts now is:
  //   1. runPreCheck's signature -- fork keeps it ASYNC (card 955f014e: it runs on the scheduler
  //      tick, so a synchronous child freezes the event loop, HTTP server included), upstream is
  //      still sync and adds quotaWorkClass() immediately above it. Non-overlapping intent: keep
  //      the fork's async signature, adopt upstream's quotaWorkClass definition alongside it.
  //   2. the auto-start call -- fork wraps startAgentProcess in try/catch (card e9d3cd12: it can
  //      now REJECT, and an uncaught rejection ends the whole tick, silently stopping every task
  //      ordered after a wedged agent), upstream still has the bare await. Keep the fork's.
  // Upstream's new sawTurn / 'lost' watchdog in the same file merges CLEANLY and is adopted with
  // no decision needed -- it is recorded here only so the next reader knows it was looked at.
  'src/web/schedule-runner.ts':
    'two independent non-overlapping changes: keep the fork async runPreCheck signature (955f014e) and the fork try/catch around startAgentProcess (e9d3cd12); adopt upstream quotaWorkClass() and the cleanly-merging sawTurn/lost watchdog' +
    "Re-measured 2026-09-03 (backend2, card 6500e1d3 landing-block, 9736ea673775..a7c10a08f1fa): upstream added a desktop-lock gate (decideDesktopGate/readDesktopLock/recordDesktopSkip), owner-escalation for pending retries (markPendingTaskRetryOwnerAlert + OWNER_ESCALATION_EXTRA_MS, classifyTelegramSendError generalised to classifySendError), and channel-provider imports. All of it is elsewhere in the file; the fork's async runPreCheck signature and its try/catch around startAgentProcess -- the two things this rule decides -- are untouched. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 round-2 landing-block, upstream round 16). Two upstream changes. (1) readAgentClaudeConfigDir replaced by resolveAgentConfigDirForRead from claude-plans.js -- the SAME swap this file's sibling rule (context-restart-gate-runner.ts) already records as adopted, so the direction is settled if this one is taken. (2) TASK_FIRE_TIMEOUT_MS raised from 5 to 45 minutes, with a measured reason: five minutes measures 'the session is busy', not 'the task is wedged', and those coincide only when nobody talks to the agent -- the owner got four or five false 'possible hang' alerts in one morning. That is an alerting-threshold change on a watchdog, i.e. exactly the kind of number that deserves its own decision rather than a rider. NOT adopted; the window-size fixture rule this entry is about is untouched by either. Resolution unchanged; blob bumped. ROUND 2026-09-11 (backend3, card 9c665470, 3bb55c7c3390..e5393ace227f, +4/-2): a four-line change with zero hits on runPreCheck or startAgentProcess -- neither of the two independent points this rule decides is touched. Resolution unchanged; blob bumped." +
    " CORRECTION 2026-09-25 (card 2f1cbaf1, backend3, ACKNOWLEDGED_FORK_ANCHORS backlog): the 2026-09-06 'NOT adopted' verdict on TASK_FIRE_TIMEOUT_MS is stale. The file's current value is `export const TASK_FIRE_TIMEOUT_MS = 2_700_000` (45 minutes, verified directly), landed by commit 3496bff1 (Vlbbtabs, PR #1175) on 2026-09-05 18:26 -- ONE DAY BEFORE this round's own 2026-09-06 refusal note was written. The refusal missed a same-day-prior upstream commit rather than being silently reversed by a later auto-merge; either way the code has carried the 45-minute value since before the refusal was recorded. This is an alerting-threshold change (fewer false 'possible hang' owner alerts), not a trust-boundary regression. Resolution retracted for this item; it is adopted, not open. The runPreCheck/startAgentProcess decisions this entry is actually about are unaffected." +
    " Re-decided 2026-09-25 (backend3, card b5b7eb6b child 577db3a7, e5393ace22..058bb70dc8): both decided points verified UNCHANGED on the fork's live file -- runPreCheck stays a bare `export function` with no `async` on upstream's own new blob (line-checked directly, upstream itself is still sync at this line), and zero hits on startAgentProcess anywhere in the diff. A large batch of new upstream features, none overlapping: heartbeat-metrics injection into scheduled-task prompts (collectHeartbeatMetricsBlock), reference-based large-prompt delivery for oversized scheduled tasks (wrapScheduledTaskByReference + scheduled-run-snapshot.js, with new SCHEDULED_TASK_INLINE_MAX_CHARS/BODY_WARN_CHARS/MAX_PROMPT_LEN thresholds), a per-process dedup guard for an ambiguous-recipient config-gap alert (so a mis-pinned task does not re-alert on every fire), and delivery-integrity verification (classifyDelivery/readUserPromptsSince) reading the pane and recent prompts to confirm a scheduled task actually reached the target session. Also present: `import { mainConfigRoots } from './inbound-probe.js'` and `readTranscriptMtimeAcrossConfigDirs` -- a THIRD independent site carrying the same TOKENVAK915 main-agent-isolated-config-root fix already flagged twice this round (card 61817eb9's docs/token-usage.md entry, and src/web/context-restart-gate-runner.ts above), strengthening rather than changing that follow-up's case. None of this touches runPreCheck's signature or the startAgentProcess try/catch. Not adopted here (each is its own multi-part feature); the delivery-integrity verification is worth flagging as a strong candidate given how much of this file already exists to catch silent non-delivery. Resolution unchanged; blob bumped." +
    " Re-decided 2026-10-14 (backend3, card d7e1d611, Köteg 14, 5c3ab972..8887523d): upstream commit 7f521a80 (#862) made the 45-minute stall-alert threshold configurable per install -- new `TASK_STALL_TIMEOUT_MS` key in src/config.ts (parsed from .env, malformed/below-60s falls back to the default, default UNCHANGED at `2_700_000`), and schedule-runner.ts's `TASK_FIRE_TIMEOUT_MS` now reads `Math.min(TASK_STALL_TIMEOUT_MS, TASK_FIRE_MAX_TRACK_MS)` (the min-clamp is upstream's own follow-up fix in the same PR, closing a silent-disable path where an operator value above the 6h eviction window would never fire). ADOPTED: this is not a new alerting-threshold decision, it is the exact fix this entry's own 2026-09-25 comment on the DEFAULT value was written against -- a .env-settable threshold that survives updates, which is precisely the 'an install raised it to 10 minutes, lost it to an update, silently' problem TASK_FIRE_TIMEOUT_MS's own code comment names. Verified directly: no caller passes a value other than the default through `decideTaskTimeout`'s `defaultMs` parameter, so the behavioural consumer (resolveStuckTimeoutMs -> the alert branch) is unchanged for every install that does not set the new env var. The fork-anchor for this rule is moved from the now-gone `TASK_FIRE_TIMEOUT_MS = 2_700_000` literal to src/config.ts's `TASK_STALL_TIMEOUT_MS` fallback literal (same ACKNOWLEDGED_FORK_ANCHORS key, see there). runPreCheck/startAgentProcess unaffected; blob bumped." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO): the 'upstream itself is still sync' half of the " +
    "original decision is now partly stale, same convergence pattern as command-task.ts elsewhere " +
    "in this card. Upstream kept its sync `runPreCheck(task)` definition but added a SEPARATE " +
    "`runPreCheckAsync(task, opts)` and switched its ONLY real call site (the cron-tick main loop, " +
    "tagged CRONPRECHECKSYNC1007 -- its own comment literally says 'off the event loop, like the " +
    "retry loop's, so a pre-check that calls the dashboard's own API gets its answer') to the async " +
    "version; grep-verified the sync `runPreCheck(task)` form now has zero other call sites in " +
    "upstream's blob. So upstream independently arrived at the same event-loop fix this fork's " +
    "own async runPreCheck already had (card 955f014e). KEEP the fork's existing async runPreCheck " +
    "anyway -- no reason to rename/restructure around upstream's two-function split for a since-" +
    "converged behavior. startAgentProcess's bare `await` (no try/catch) at upstream's call site " +
    "re-verified unchanged -- startAgentProcess there resolves `{ok,error}` rather than visibly " +
    "throwing at this read, but whether it can still reject on some path was not re-verified this " +
    "round, so the fork's defensive try/catch (card e9d3cd12) stays. Blob re-pinned.",
  // Fork added agents/** to the exclude list (with explanatory comment: live-install agent SDK
  // tests would otherwise drown the real suite). Upstream added assert-supported-node.ts to
  // setupFiles and updated the comment above setupFiles to list both gates. Both changes are
  // independently valuable. Resolution: keep fork's agents/** exclusion + its comment; adopt
  // upstream's assert-supported-node.ts setup file (porting the file itself from upstream) and
  // update the comment to mention both setup files.
  'vitest.config.ts':
    'keep fork agents/** exclusion + comment; adopt upstream assert-supported-node.ts in setupFiles (port the file from upstream) + updated comment listing both setup-file gates' +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 landing-block, round 15). Upstream added one line, testTimeout: 60000, with its reason measured: vitest 4 enforces the 5s default that vitest 2 did not, and three subprocess-spawning tests legitimately take 15-30s. It is a consequence of the vitest 2->4 bump in package.json and is meaningless without it. NOT adopted this round for that reason -- the two move together. The recorded rule (keep the fork agents/** exclusion, port upstream assert-supported-node.ts into setupFiles) is untouched by this diff. Resolution unchanged; blob bumped." +
    " Re-decided 2026-09-25 (card c2aeefa5, backend, 6444aa74e7d4..062cdb6530f4): two new hunks. (1) `dist/**` added to exclude (upstream measured 888/10723 tests instead of 444/5633, 67 files RED with zero real failures, because `npm run build` compiles src/__tests__/*.test.ts into dist/__tests__/*.test.js and vitest was collecting both copies): ADOPTED VERBATIM, and not just by analogy -- measured on THIS fork's own tree that dist/__tests__ already holds 785 compiled .test.js files from a prior build, so the exact same double-collection defect was live here too. Sanity-checked directly: config still loads and a targeted single-file run stays green after the addition. (2) `default-ssh-dir-seam.ts` added to setupFiles (ENROLL813, 2026-09-15 upstream incident -- a route test hitting a real ~/.ssh/authorized_keys because MARVEEN_SSH_DIR was not set before the call): NOT adopted here. Investigated because it looked like a trivial third setup-file line, and it is not one: upstream's own comment on that file says the seam ALONE is insufficient without (a) the source test file's afterEach RESTORING the previous MARVEEN_SSH_DIR value instead of deleting it, and (b) fail-closed guards in src/ssh-dir.ts/src/remote-enroll-fs.ts. Checked THIS fork's own src/__tests__/bridge-enroll.test.ts and found it carries the SAME vulnerable shape independently (the 'JANKBRIDGE803' test's positive-control call reaches the live route with no MARVEEN_SSH_DIR set, and the file's afterEach unconditionally deletes the var after every test) -- a live, pre-existing, unpatched finding on this fork, not something this round introduced or is fixing. Escalated separately (msg 4146 to MikroB, 2026-09-25) as a request for a dedicated HIGH-priority security card (Cybersec review) rather than hand-fixed inside this drift re-decision, because porting the seam alone -- without the afterEach change and the fail-closed guards -- would be documented-insufficient by upstream's own words. Resolution at the assert-supported-node.ts point (still adopted) and the testTimeout deferral (still declined, still tied to the undecided vitest 2->4 bump) both unchanged; blob bumped for the dist/** adoption above." +
    " Re-decided 2026-09-25 (card 2564e877, backend, HIGH, ENROLL813 port): `default-ssh-dir-seam.ts` NOW ADOPTED into setupFiles, together with the afterEach restore fix in bridge-enroll.test.ts + bridge-service-ports.test.ts, the fail-closed guards (src/ssh-dir.ts, new; src/remote-enroll-fs.ts assertSafeSshDir chokepoint), and the new enroll-seam-fail-closed.test.ts regression -- the full combination the c2aeefa5 deferral above named as required, ported verbatim from upstream 86b2e461/e7bed5c8. Resolution otherwise unchanged.",
  // ── Card bc898166: upstream 37b23702 "Fix/agent lifecycle async ordering" (#1014) ────────────
  // Five files at once, because upstream shipped ONE PR that reworks the same area the fork already
  // reworked -- convergent evolution, not a disagreement. Measured file by file against the merge
  // base (ea7ed17c), not inferred from the PR title. NONE of the five belongs in GUARDED_FILES:
  // that list means "must never conflict", and both sides are actively developing all five, so
  // promising zero conflicts here would be a claim that fails on the next upstream release.
  //
  // THE LOAD-BEARING ONE. The fork made these three functions PRIVATE `*Unlocked` bodies and
  // exports lock-wrapping versions instead (withLifecycleLock, card 74ba7c78 + 346edea2, after a
  // Cybersec AND a Cybered NO-GO), so that restart composes stop+start INSIDE ONE lock keyed on the
  // OPERATION. Upstream's PR makes the same three functions async and exports them DIRECTLY, with
  // no lock at all -- so taking upstream's side on these three signature lines silently deletes the
  // atomicity two security gates were spent on. Only the three signature lines conflict; upstream's
  // body changes merge cleanly and are kept.
  // RE-READ 2026-09-01 (heartbeat reconciliation, blob moved to 3dc78cdf): the withLifecycleLock
  // conflict this rule used to describe is GONE -- verified the fork's *Unlocked private bodies +
  // withLifecycleLock wrappers (card 74ba7c78) are still intact in the current file (grep, all 3
  // call sites present), so that hunk landed correctly in a past cycle and is simply no longer part
  // of today's conflict. Three DIFFERENT hunks conflict now, all genuinely additive on both sides:
  // (1) ISOLATED_CONFIG_SKIP set -- fork skips 'skills' (Peti 2026-08-03, per-agent curated skill
  //     set) and upstream separately skips 'projects' (memory-store symlink collision fix); the two
  //     rationales are orthogonal directory names, union both.
  // (2) provider-env building -- ADOPTED 2026-09-04 (card e80c011a), MINUS the minimax branch.
  //     Upstream refactored the inline ollama/deepseek/openrouter export-string building into a
  //     shared resolveProviderEnv(). It reproduces the fork's ollama/deepseek/openrouter strings
  //     byte-for-byte (SAME shSingleQuote sink-escaping, card b7fa5281), and that is now measured
  //     rather than eyeballed: provider-env-adoption.test.ts reimplements the pre-refactor inline
  //     expressions and asserts byte equality.
  //     THE MINIMAX BRANCH IS NOT ADOPTABLE -- Peti NO-GO, card 48565f81, CLAUDE.md rule 17. This
  //     comment used to read "net additive, safe to adopt wholesale", which is the sentence a
  //     future merger would act on, and acting on it lands a declined feature.
  //     WATCH THE SHAPE OF THE CONFLICT (Cybered, comment 19877): before the adoption this was one
  //     big "new function replaces inline code" hunk -- loud, obviously a decision. Afterwards it
  //     is TWO SMALL HUNKS that look purely additive: an `isMinimax` line in the discriminator and
  //     an `if (isMinimax)` block. The natural reflex on those is union, and union is WRONG here.
  //     The exclusion is pinned behaviourally and at source level in provider-env-adoption.test.ts,
  //     but a red test loses an argument with a written rule, which is why this prose had to change
  //     too.
  // (3) cmd assembly -- NOT ADOPTED. MikroB decision 2026-09-04 (cards bd450735 / e80c011a).
  //     Upstream adds a `umask 002` prefix and routes the tmux call through agentTmuxTarget(name)
  //     instead of a bare `null` host. This comment used to call both "no-ops for every agent as
  //     configured today ... not a live architecture switch that needs a decision now". The OUTPUT
  //     is a no-op; the DEPENDENCIES are a feature, and that distinction is the whole point.
  //     *** SUPERSEDED 2026-09-07 by card 4f15966e, recorded here 2026-09-12 (card 66ad1f95).
  //     agent-process.ts NOW carries the umask prefix (`const umaskPrefix = agentTmuxTarget(name)
  //     .runAsUser ? 'umask 002 && ' : ''`). That was a DELIBERATE, announced deviation: the
  //     dependency this paragraph said was missing -- agentTmuxTarget -- has since been built, and
  //     the call site says so in full, flagged for QA/Cybersec review. Unlike the
  //     context-restart-gate-runner entry above, nothing about this one was silent; what was
  //     missing is that the refusal was never struck from HERE, which is where a future merger
  //     reads. An ACKNOWLEDGED_FORK_ANCHORS entry now watches the prefix.
  //     Measured: it needs readAgentRunAsUser(), a 5th runAsUser parameter plus a sudo branch in
  //     buildTmuxInvocation (ssh-tmux.ts), sessionRunAsUserMap() with a TTL cache,
  //     runAsUserForTmuxArgs(), resolveTarget(), a HOST-LEVEL SUDOERS RULE (upstream says so in its
  //     own comment), and generalising 23 runTmux( call sites in the fleet's most startup-critical
  //     file -- while the fork has NO runAsUser consumer at all (the word appears nowhere in src/).
  //     umask 002 is dead without it: it fires only when runAsUser is set. Per-agent OS-user
  //     isolation is its OWN card with its own plan-grilling if the fleet ever wants it.
  'src/web/agent-process.ts':
    'union all three: (1) ISOLATED_CONFIG_SKIP keeps BOTH \'skills\' (fork) and \'projects\' (upstream) entries; (2) ADOPTED 2026-09-04 (card e80c011a): upstream\'s resolveProviderEnv() refactor, MINUS the minimax branch. Byte-identical output for claude/ollama/deepseek/openrouter incl. the b7fa5281 shSingleQuote fix, measured -- provider-env-adoption.test.ts reimplements the pre-refactor inline expressions and asserts byte equality. THE MINIMAX BRANCH IS NOT ADOPTABLE (Peti NO-GO, card 48565f81, CLAUDE.md rule 17); the exclusion is pinned behaviourally AND at source level so an upstream sync cannot bring it back quietly. After the adoption the remaining conflict is two SMALL hunks that look purely additive (an isMinimax discriminator line and an if(isMinimax) block) -- do NOT union them, that is the declined feature arriving by reflex; (3) DO NOT adopt upstream\'s umask 002 + agentTmuxTarget(name)/startTarget change. MikroB decision 2026-09-04 (cards bd450735/e80c011a). The OUTPUT is a no-op, the DEPENDENCIES are a feature: readAgentRunAsUser(), a 5th runAsUser parameter plus a sudo branch in buildTmuxInvocation, sessionRunAsUserMap(), runAsUserForTmuxArgs(), resolveTarget(), a HOST-LEVEL SUDOERS RULE, and 23 runTmux( call sites -- with NO runAsUser consumer in the fork. umask 002 is dead without it. Own card, own plan-grilling, if ever -- the fork\'s *Unlocked/withLifecycleLock split (card 74ba7c78) is UNRELATED to this hunk set and already correctly merged, do not touch it (4) Re-read 2026-09-03 (card 3bd18e70, blob 4c439228): the agent-scaffold import line now conflicts too -- union the fork ensureLocalFirstSection with upstream ensureSystemDirectiveAuthSection (GUARDHITELES903) on one line; the ensureSystemDirectiveAuthSection(name) call in startAgentProcess auto-merges (additive).' +
    "Re-measured 2026-09-03 (backend2, card 934dc104 landing-block, 4c43922809b2..45e20624c63f): upstream replaced the identity slash command `/name` with `/rename` (identitySlashCommands + three comments + two log messages), because `/name` does not exist and the rejected line sits parked in the input box, which the router then reads as busy. Untouched: ISOLATED_CONFIG_SKIP, resolveProviderEnv(), the umask/agentTmuxTarget assembly and the agent-scaffold import line -- i.e. every point this rule decides. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-05 (MikroB, card efaf8926 landing-block, 45e20624c63f..31758af9d36f): upstream made clearInputBuffer() retry up to 3 times with a post-clear verification read (stuckInputSignature), returning boolean instead of void, to fix a documented incident where a fire-and-forget clear left a leftover fragment and wedged a session 25.4h (machineOrigin read false forever). The fork's copy of this function is UNCHANGED since the pinned blob -- this is a clean, isolated, adoptable safety fix, not a conflict with fork-side work. PORTED 2026-09-05 (backend3, card b34fa678, commit 8a898970): the fork's clearInputBuffer now carries the same retry+verify and returns boolean, so this half is no longer a divergence. Measured while porting, and worth keeping here because the next re-read will meet it: the fork has FIVE call sites, not two -- channel-monitor 378/393 re-inject, 413/417 do not, and agent-process's own pre-flight clear. Only the two no-re-inject sites were adapted, matching upstream, which likewise leaves its internal call byte-identical: after a re-inject sendPromptToSession replaces the box contents and carries its own delivery verification, so the boolean adds nothing there. Upstream's THIRD re-inject branch (reinject-recorded, the STUCKINPUT827 registry work) does not exist in this fork and was deliberately not invented. Everything else this rule decided (ISOLATED_CONFIG_SKIP, resolveProviderEnv, the umask/agentTmuxTarget assembly, the agent-scaffold import line, the /rename change) is untouched by this diff. Resolution unchanged for those; blob bumped." +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 landing-block, round 15). Upstream fixed a measured 12-hour outage in reconcileMcpServers/provisionIsolatedConfigDir: Claude Code resolves LOCAL scope (.claude.json) BEFORE PROJECT scope (<cwd>/.mcp.json), so copying a shared MCP server whose name the agent already defines in its own .mcp.json does not fill a gap, it SHADOWS the agent's definition, credentials included -- silently, with zero tools registered and a healthy-looking backend. The fix adds projectScopedServerNames(cwd), a skip in the gap-fill and stripProjectScopedCollisions() on the first-seed path. THIS FORK IS EXPOSED AND IT IS ALREADY BITING: reconcileMcpServers here takes (cur, sharedDot, name) with no cwd, and measured on this install, `teszter` defines `playwright` in its own .mcp.json AND carries a copy at local scope -- the browser-testing agent's core server, shadowed right now. Not adopted inside a landing-unblock (it is a behavioural fix to agent provisioning and deserves a card with a gate), carded separately; this note is the evidence for that card. Everything this rule already decided (ISOLATED_CONFIG_SKIP, resolveProviderEnv, the umask/agentTmuxTarget assembly, the agent-scaffold import line, /rename, the ported clearInputBuffer retry+verify) is untouched by this diff. Resolution unchanged; blob bumped. ROUND 2026-09-11 (backend3, card 9c665470, 6cced18cecdc..46155ebb33fe, +132/-17): zero hits on ISOLATED_CONFIG_SKIP, resolveProviderEnv, minimax, agentTmuxTarget or clearInputBuffer -- every point this rule decides is untouched. Resolution unchanged; blob bumped. Read the src/web/session-send-lock.ts entry alongside this one: upstream's pane-writer work from this round is recorded there, and it names a gap that is OPEN in THIS file -- scheduleIdentitySetup still sends the identity /rename with a bare runTmux(send-keys) on a fire-and-forget setTimeout, outside any lock." +
    " Re-measured 2026-09-25 (backend2, card 9163495b): upstream moved substantially (1081-line diff against the pinned 46155ebb blob), and THIS round has real hits on the rule's own decided points, unlike several rounds before it. (1) resolveProviderEnv() gained a NEW secret-handling layer since the 2026-09-04 byte-identical adoption above: LAUNCH_SECRETS_DIR_MODE=0o700 plus a launchSecretRef()-based indirection (comment names it LATENSKULCSARGV920) -- the launch command now carries a REFERENCE to a secret file instead of the raw value inline, so a provider key (BYO/deepseek/minimax/openrouter) never lands in argv/`ps`, the same threat class this file's own oauthTokenEnv comment already names for the OAuth token. This reads as a genuine, valuable hardening in the SAME category the fork already adopted resolveProviderEnv for -- but it changes the function's call contract (the secretLookup callback now returns a file reference, not the raw value) and was NOT measured byte-for-byte the way the 2026-09-04 adoption was (provider-env-adoption.test.ts) before this note was written. ProviderKind also widened with a new 'custom' entry, tying to the custom-provider launch-env feature the agent-worker.ts entry above records as upstream-only. NOT adopted this round: a credential-handling code path used on every agent launch is exactly the kind of change this file's history says not to hand-merge without the same discipline the 2026-09-04 round used. (2) umask 002 + agentTmuxTarget(name)/startTarget is STILL present upstream (now also reached from a NEW resumed-channel-agent relaunch path) and STILL not adoptable for the SAME reason as 2026-09-04 -- no runAsUser consumer exists in this fork; this diff's added lines carry no readAgentRunAsUser/sessionRunAsUserMap/sudoers-rule symbols, consistent with that absence, though a full re-count was not repeated this round. (3) The agent-scaffold import-line conflict is now purely MECHANICAL: upstream added several new, unrelated section-writer imports (ensureProjectRootInClaudeMd, ensureMemorySearchLabelSection, ensureFleetAuthSection, ensureEvidenceSection, ensureMcpListChannelSection -- all part of the agent-scaffold.ts entry's own 2026-09-25 additive round) on the same import line as the already-decided ensureSystemDirectiveAuthSection/ensureSkillsPathTrapSection names, not a change to what this rule already unions there. Because (1) is a real, unreviewed, security-relevant change to a launch-time path, the pin is DELIBERATELY LEFT AT THE OLD VALUE rather than bumped -- bumping would assert a review this round did not perform to the standard the prior rounds set. Full reconciliation, including a byte-identical-output measurement for the new secret-ref layer, deferred to the same supervised cutover (card 5c134edf, F5) this file has deferred every substantial round to." +
    " PARTIALLY ADOPTED 2026-10-10 (backend, card f1800242, Peti scoped decision Telegram 10874 \"Szukitve mehet\"): ProviderKind now carries 'custom' and resolveProviderEnv() takes an optional customProviderId that, when set, routes through a NEW registry (listCustomProviders()/getCustomProviderOrThrow(), src/web/custom-providers.ts) instead of upstream's unscoped CustomProviderDef shape -- NOT upstream's version, because Peti's decision is narrower than upstream's: a registered baseUrl must be a loopback host (127.0.0.0/8, ::1, or the literal \"localhost\"), checked fail-closed both at registry WRITE time and at every READ (WhiteHat L3: fleet-transfer import bypasses the write-time check, so the read site must not trust the file). No external/paid API base-url is adoptable, same reasoning as the MiniMax NO-GO this rule already pins. The secret-ref-indirection layer this rule's 2026-09-25 note left unadopted (LATENSKULCSARGV920, launchSecretRef/secretShellRef) IS already live in the fork as of card 248d3013 -- the custom-provider branch reuses it exactly like the deepseek/openrouter branches (one more ${keyRef} sink, provenance-tested in provider-env-adoption.test.ts and agent-launch-key-quoting.test.ts). agent-oauth-token-file.ts's oauthTokenFileConflict/decideOwnOauthToken gained the matching isCustomProvider discriminator (checked before isClaudeModel, so a custom-provider agent with a claude-shaped model string still conflicts) -- this was flagged as a required follow-up in that file's own header comment the moment this card landed, not scope creep. umask 002 + agentTmuxTarget(name)/startTarget remains NOT adopted, unrelated to this round. Resolution for this file's OTHER decided points (ISOLATED_CONFIG_SKIP, the minimax exclusion, the agent-scaffold import line) unchanged." +
    " MAJOR CORRECTION 2026-10-17 (card 4aa87fdf, DevO) -- re-verified by reading the fork's OWN " +
    "source, not by trusting the ledger text, same discipline the ea86a362-class corrections on " +
    "other files in this card used. The 'umask 002 + agentTmuxTarget(name)/startTarget NOT " +
    "adoptable, no runAsUser consumer in the fork' finding -- repeated across THREE prior rounds " +
    "(2026-09-04, 2026-09-25, 2026-10-10) -- IS NOW FALSE. This fork has its own per-agent-OS-user " +
    "isolation infrastructure (DevO's own domain, CLAUDE.md 'ügynökönkénti rendszer-felhasználó'), " +
    "landed under a different card never cross-logged here: readAgentRunAsUser (agent-config.js, " +
    "consumed at lines 1151/1356), agentTmuxTarget(name) returning {host, runAsUser} (line 1874), " +
    "runAsUserForTmuxArgs/sessionRunAsUserMap (line 1907+), and the EXACT umaskPrefix line this " +
    "entry has been calling absent -- `agentTmuxTarget(name).runAsUser ? 'umask 002 && ' : ''` " +
    "(grep-verified present at line 3018 today). The dependency chain this entry said was missing " +
    "(a 5th runAsUser parameter, a sudo branch, a sudoers rule, 23 runTmux call sites) exists and is " +
    "wired. RETRACTED: there is nothing left to refuse on this point; whether it now matches " +
    "upstream's specific shape byte-for-byte was not re-verified this round (the fork's own " +
    "infrastructure may differ in detail), but the NO-CONSUMER premise that justified refusing it " +
    "is gone. TWO genuinely new items since the 2026-10-10 pin, grep-verified absent: (a) " +
    "scheduleRestartWake/cancelRestartWake/RestartWakeRequest (./restart-wake.js) -- this IS " +
    "RESTARTWAKE927, the wake-aware-restart option already flagged missing on the " +
    "'src/web/routes/claude-plans.ts' and 'src/web/routes/agents.ts' entries; this is the actual " +
    "module those two entries' follow-ups point at, cross-referenced rather than re-decided three " +
    "times. (b) a reauth-false-positive fix (issue #1805, mainAgentSharedConfigDir/" +
    "fleetTokenExported/'fleet-token-unused' trigger): an exported CLAUDE_CODE_OAUTH_TOKEN env var " +
    "outranks a /login session per Claude Code's documented auth precedence, so an expired " +
    "`.credentials.json` next to a valid exported token authenticates fine and is not actually " +
    "expired -- upstream measured 23 false 'OAuth session expired' restart-prompting notices on one " +
    "healthy host before this fix. A real, narrow reliability fix in the same family as this card's " +
    "other alert-accuracy follow-ups (context-guard-runner.ts's saturation-credibility work, " +
    "message-router.ts's transcript-progress exemption); not verified whether this fork's own " +
    "reauth-healer.ts is exposed to the same false-positive class -- reauth-healer.ts is one of the " +
    "six K3-named security-sensitive files still awaiting its own plan-grilling pass in this card, " +
    "so this finding is handed to that pass rather than decided here. Blob re-pinned.",
  // Upstream adds a re-entrancy guard (`tickRunning`) around the sweep, for the exact reason the
  // fork ALSO has: once checkAgent awaits a real restart instead of a blocking execSync('sleep N')
  // (fork card 873c48df), a sweep can still be running when the next interval fires. Measured: the
  // fork's sweep has NO overlap protection of any kind, so this is something upstream has and the
  // fork lacks, not a duplicate. The fork's sweep BODY is unchanged inside upstream's try/finally.
  'src/web/auto-restart-runner.ts':
    "adopt upstream tickRunning re-entrancy guard (the fork sweep has no overlap protection and its restart path is equally async), keeping the fork sweep body verbatim inside the try/finally. Re-read 2026-08-26: upstream also added open-question deferral (restartBlockedBy in src/auto-restart.ts + hasOpenInboundQuestion check) so a due restart never swallows a pending owner exchange -- adopted, purely additive, no fork-side conflict. Re-read again 2026-08-26 (unblocking a backend2 landing): upstream now wires the ACTUAL deferralOverride()/OPEN_QUESTION_DEFERRAL_CAP_MS call (openQuestionDeferrals streak map, cap-override logging) on top of the restartBlockedBy check already acknowledged above -- still purely additive on top of the fork's existing tickRunning guard and sweep body, nothing removed or contradicted on the fork side. Not yet applied to live develop (same deferred-pending-reconciliation character as the other large runner files in this map); resolution unchanged, blob bumped to record the re-read.",
  // Three hunks, and NOT all one direction -- the reason this entry is per-hunk rather than a side.
  // (1)+(2) The fork's runner is a superset: a weekly-tier axis with durable-baseline bookkeeping
  // (recordBaselineIfAbsent/clearBaseline, "cheaper tier wins" so a park/start cycle cannot undo a
  // downgrade) and a parked-agent path upstream has no equivalent for; checkAgent's own parameter
  // list differs accordingly. Upstream's simpler action.kind form would drop all of it.
  // (3) is the SAME tickRunning guard as auto-restart-runner, and the same measurement applies.
  'src/web/model-fallback-runner.ts':
    'per hunk: keep the fork weekly-tier structure + durable-baseline bookkeeping + parked-agent path (hunks 1-2, upstream has no equivalent), and adopt upstream tickRunning re-entrancy guard (hunk 3) keeping the fork sweep body. RE-VERIFIED 2026-10-17 (card 4aa87fdf): grep-confirmed tickRunning still present on both sides (already adopted), zero upstream hits on weekly/recordBaselineIfAbsent/clearBaseline/parked -- reasoning unchanged. Blob re-pinned.',
  // Same one-line shape in both skills routes, and the same resolution. The fork made the unzip
  // call ASYNC (execShellAsync) -- a fork-specific correctness property: a sync child on the request
  // path blocks the event loop for every other agent. Upstream kept execSync but passes the path
  // through shellEscape() instead of bare double quotes. Neither side is wholesale right: the fork
  // must stay async, and upstream's escaping is strictly better hygiene -- the fork already calls
  // shellEscape two lines away in the same file, so this line is an inconsistency, not a policy.
  // (Measured: tmpPath is a server-side randomUUID() name, so today's fork line is not exploitable;
  // the escaping is defence in depth, not an open hole being closed.)
  'src/web/routes/skills.ts':
    'keep the fork await execShellAsync (async, does not block the event loop) AND adopt upstream shellEscape(tmpPath) in place of bare double quotes -- never a wholesale side',
  // Two hunks. The unzip line is identical to src/web/routes/skills.ts above, same rule. The import
  // line is the shape already acknowledged for src/web/context-restart-gate-runner.ts: each side
  // added a DIFFERENT binding to the same import (fork: findSymlinkTaintedEntries, from its
  // symlink-reject consolidation, card bb0ae7fa; upstream: shellEscape). Keep both bindings.
  'src/web/routes/agents-skills.ts':
    'union the import line (keep the fork findSymlinkTaintedEntries AND upstream shellEscape); on the unzip line keep the fork await execShellAsync and adopt upstream shellEscape(tmpPath)',
  // ── Card be520693: upstream moved 37b23702 -> 704293f4 and brought two MORE files in ─────────
  // Both are additive on both sides and neither is a disagreement -- measured in a throwaway
  // worktree against the merge base, one conflict hunk each.
  //
  // One additive block per side at the same insertion point, reading and writing nothing the other
  // touches. Fork: stripDataPayloads(), which blanks a curl -d/--data LITERAL payload BEFORE the
  // send-pattern scan (card 132fc28c) -- without it a kanban comment whose PROSE discussed sending
  // a registration e-mail was blocked as if it were an outbound send, i.e. the gate censored talk
  // about the action instead of stopping the action. Upstream: MANAGE_EMAIL_SEND_OPS, the set of
  // outbound-shaped operations of the multiplexed manage_email tool. Keep BOTH -- the fork's
  // false-positive fix does not weaken upstream's new op coverage, and vice versa.
  'scripts/email-send-gate.mjs':
    'keep both additive blocks -- the fork stripDataPayloads() literal-payload blanking (card 132fc28c false-positive fix) AND upstream MANAGE_EMAIL_SEND_OPS; neither side taken wholesale' +
    " Round 2026-09-25 (backend3, card b5b7eb6b child 09d54e88, fac936d4aa39..dfb13dd2fa30): a DIFFERENT conflict location than the point above -- the Bash-tool isSendInvocation() call. The fork's OWN source comment at this exact call site documents an already-landed prior decision (card 72f5f13b, resolved by card c7401c5f): isSendInvocation() is composed with heredocFeedsSend so a heredoc-fed interpreter send (e.g. `python3 <<'PY' ... smtplib.SMTP(...) ... PY`) still denies -- that composition is NOT recorded here in acknowledged-conflicts.ts, only in the source comment, and this round leaves it untouched either way. ADOPT upstream's refinement: `wrapperDepthHit(cmd) ? { deny: true, kind: 'wrapper-depth' } : { deny: true }` -- verified wrapperDepthHit is a REAL function, merged in cleanly elsewhere in this same file with zero conflict (an already-adopted upstream addition), so this is purely a diagnostic `kind` classification on top of an unchanged `deny: true` outcome. `isSendInvocation(cmd)` is called FIRST, identically to the fork's current code -- the heredoc-composition fix this entry already won is untouched, not weakened or bypassed. Resolution at the point below (stripDataPayloads/MANAGE_EMAIL_SEND_OPS) unchanged." +
    " CORRECTED same round, same day (self-caught while re-verifying after a qa2 QA FAIL found the same conflict-marker-blind-spot class on scripts/watchdog.sh and scripts/install-prod-tree-guard-hook.sh): the ADOPT above was scoped correctly, but this entry did not say what ELSE arrived in the SAME old-pin..new-upstream range, non-conflicting and therefore invisible to a merge-marker-only read. Diffing the full range directly shows a SUBSTANTIAL new upstream feature, NOT adopted, NOT decided here, and security-relevant enough to flag rather than silently skip: a recipient-ledger verification system (new dependency `./recipient-ledger.mjs`, `loadLedger`/`isVerifiedIn`/`splitAddresses`; `unverifiedRecipients()` checks every to/cc/bcc/recipient(s) field on a draft or manage_email call against the ledger and denies with kind 'unverified-recipient' if any address has no recorded source) PLUS a Gmail-connector-specific gate (`gmail__(reply|reply_all|send_message|forward)` denied with kind 'connector-send', upstream's own comment stating 'before this line a sub-agent could send through the connector with no gate at all' -- GMAILCONNECTOR914). Verified NEITHER exists in the fork today (`recipient-ledger.mjs` absent, zero hits for `gmail__`/`GMAILCONNECTOR` anywhere in src/ or scripts/). Also present, not separately assessed: a `commandHeads`/`WRAPPERS`/`CMD_POSITION_KEYWORDS` rewrite of the Bash-detection internals (segmentIsSend's replacement), explicitly paired with its python twin in outgoing-copy-gate.py via a shared send-invocation-cases.json -- given outgoing-copy-gate.py's OWN entry is separately escalated to Cybersec this same round, this rewrite should be assessed TOGETHER with that escalation, not piecemeal here, so the two copies do not drift out of the parity their own shared test file exists to enforce. NOT adopted, acknowledge-only: whether the Gmail-connector gap is live and exploitable depends on whether this fork actually exposes that connector to sub-agents (not verified here), which is exactly the kind of question a dedicated card with a gate should answer, not a drift re-decision guessing at it. Resolution at the two already-decided points (stripDataPayloads/MANAGE_EMAIL_SEND_OPS, wrapperDepthHit) unchanged." +
    " DECIDED 2026-09-29 (Cybersec, card afd64623, msg 6175/8980): the recipient-ledger half of the " +
    "flag above is now resolved -- NOT ADOPTED in any form (not OR, not a replacement, not an AND " +
    "layer), full reasoning on the src/__tests__/email-send-gate.test.ts entry above. The " +
    "Gmail-connector-gate half (gmail__(reply|reply_all|send_message|forward), GMAILCONNECTOR914) " +
    "is UNTOUCHED by that decision and remains its own open question -- Cybersec's ruling was scoped " +
    "to the recipient-safety mechanism, not the connector-exposure question." +
    " ADOPTED 2026-09-29 (backend3, card a4164e95, measured off Cybersec's own follow-up on afd64623): " +
    "the Gmail-connector-gate half IS now taken, ported verbatim from upstream 000b9c6d across all " +
    "three email gates (email-send-gate.mjs gateDecision, outgoing-copy-gate.py EMAIL_TOOL_RE-" +
    "equivalent check, email-approval-gate.py _SEND_TOOL, email_extract.py's messageId-anchor " +
    "fallback for a connector reply/forward with no `to` field) plus the settings.json/agent-" +
    "scaffold.ts matcher (.*[Gg]mail__.*). MEASURED, not assumed, whether the gap was live: (1) zero " +
    "agents (main or sub) have ANY Gmail MCP server configured today (grep across every agents/*/" +
    ".mcp.json and the shared .mcp.json files -- none). (2) the claude.ai NATIVE remote Gmail " +
    "connector (the one GMAILCONNECTOR914's send_message/reply/forward naming targets) is explicitly " +
    "account-level BLOCKED (~/.claude.json _mcp_local_oauth_blocked_hosts includes gmail.mcp.claude." +
    "com). (3) this fork's OWN catalog entry (mcp-catalog.json id 'gmail') uses a DIFFERENT package " +
    "(npm gmail-mcp-server@1.0.30) whose only send-capable tool, verified byte-exact from the actual " +
    "published tarball (not a README reconstruction), is literally named `gmail_send_email` -- " +
    "which the PRE-EXISTING `.*send_email.*` matcher already caught, no gap there either. So today: " +
    "zero live exploit path. The adoption is still worthwhile as cheap, strictly-additive defensive " +
    "hardening (the new matcher only WIDENS what is denied) against the scenario where Peti later " +
    "enables the native connector by removing it from the blocked-hosts list instead of using the " +
    "catalog's package-based integration -- exactly the naming convention this fix targets. Ported " +
    "test coverage alongside: email-send-gate.test.ts, email-gate-matcher-drift.test.ts, email-" +
    "approval-gate.test.py, outgoing-copy-gate.test.py, all green." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO). ADOPTED this round: SUBAGENTMAILGATE1016 -- " +
    "upstream's PYTHON interpreter regex widened from /^python3?$/ to /^python(3(\\.\\d+t?)?)?$/, " +
    "because a version-suffixed interpreter (python3.12, python3.13, the free-threaded python3.13t) " +
    "was NOT matched by the old pattern, so that invocation skipped the send-shape check entirely -- " +
    "a real, narrow bypass. This is the same additive-only, never-looser pattern this entry already " +
    "adopted repeatedly (wrapperDepthHit, the Gmail-connector gate); ported to both this file AND " +
    "its python twin scripts/hooks/outgoing-copy-gate.py in the same edit, since the two are " +
    "explicitly paired via send-invocation-cases.json and must not drift. Verified: " +
    "outgoing-copy-gate.selftest.py full suite green after the change. NOT adopted, named as follow-" +
    "ups: (1) HOOKDEPLOAD1008 (the dynamic-import fail-closed-at-entrypoint wrapper around " +
    "recipient-ledger.mjs) -- moot for this fork today, since the recipient-ledger mechanism itself " +
    "remains NOT ADOPTED (Cybersec, card afd64623); nothing to harden until/unless that decision " +
    "changes. (2) RESENDGETTWIN1010/curlResendVerdict -- a method-aware curl/wget/httpie verdict " +
    "(GET/HEAD without a body reads as safe, anything else as a send) that would reduce a real " +
    "false-positive class (today this fork's gate denies even a read-only `curl -X GET` the same as " +
    "a send) -- a usability improvement, not a security gap, flagged lower priority than (1) is " +
    "moot and the SUBAGENTMAILGATE1016 fix already taken. Blob re-pinned.",
  // A one-line import conflict over TWO DIFFERENT gates, not one gate named twice -- checked, not
  // assumed: the fork's EGRESS_GATE_MATCHER is 'WebFetch|mcp__firecrawl__.*' (the web-egress gate),
  // upstream's EMAIL_GATE_MATCHER is 'Bash|.*send_email.*|.*manage_email.*' plus an
  // emailGateMatcherStale() staleness check. Both belong in the merged tree.
  // The union is SAFE because src/web/agent-scaffold.ts, which defines all three symbols, merges
  // cleanly -- verified on the merge result, where EMAIL_GATE_MATCHER, emailGateMatcherStale and
  // EGRESS_GATE_MATCHER are all present. Taking only the fork's import would drop upstream's new
  // test block; taking only upstream's would drop the fork's egress-gate assertions.
  'src/__tests__/hook-command-quoting.test.ts':
    'union the import (fork EGRESS_GATE_MATCHER + upstream EMAIL_GATE_MATCHER/emailGateMatcherStale -- different gates) and keep both sides test blocks; agent-scaffold.ts merges cleanly and defines all three',
  // -- Card 0ea89716: upstream 56af7a69 (the vitest+typecheck workflow, MARVCI822) ---------------
  // ONE hunk, and the two sides are SEMANTICALLY THE SAME assertion -- measured in a throwaway
  // worktree on the real merge, not inferred from the commit titles. Both accept exactly TRAP:5 or
  // TRAP:6 (upstream's regex is anchored), and both sides wrote it for the SAME reason: WHICH line
  // $LINENO blames when the ERR trap fires is bash-version dependent, so pinning one number makes
  // the test a bash-release detector rather than an abort-really-happened guard.
  //
  // The fork got there first (card 3aa02ac6, commit 7b90f485), upstream independently on its first
  // ubuntu CI run. So there is nothing to trade off in the CODE -- only the COMMENTS differ, and
  // they are complementary: the fork's names the measured <=5.2 (blames the enclosing `fi`) vs 5.3
  // (blames the failing command) split, upstream's names bash 3.2 / macOS, which is where the
  // original installer incident happened and which the fork comment does not record.
  //
  // Resolution: keep the FORK's assertion -- identical behaviour, and `toContain` on the literal
  // array prints the expected set on failure, where a regex prints only the pattern -- and fold
  // upstream's bash 3.2 / macOS provenance into the fork's comment. Neither comment wholesale.
  //
  // Deliberately NOT GUARDED_FILES: this is not a fork-owned web file, and upstream is entitled to
  // keep changing it. The rule for resolving it is what needed recording, not a ban on conflicting.
  'src/__tests__/installer-start-and-fallback.test.ts':
    'keep the fork assertion (expect([TRAP:5, TRAP:6]).toContain -- identical behaviour to upstream anchored regex, better failure output) and fold upstream bash 3.2 / macOS provenance into the fork comment; neither comment taken wholesale',
  // Card 3ec64c96 (2026-08-25): the fork independently patched the same send-detector class of
  // false positive upstream had already fixed (KAPUHATOKOR822, upstream's own four-false-positive
  // afternoon, measured 2026-08-22) -- upstream's is_send_invocation() is a position-aware,
  // shlex-tokenized detector that went through multiple adversarial hardening rounds and handles
  // cases the fork's own first-draft URL-anchoring patch did not (a schemeless domain, wrapper
  // shells, interpreter -c/-e code strings). Rather than ship the narrower fork-local patch, this
  // ADOPTED upstream's is_send_invocation() section VERBATIM (a fork-only attribution comment sits
  // just before it, which is why the region still diffs byte-for-byte against upstream -- see the
  // note in the file itself). The fork ALSO carries its own, separate load_bad_name() sentinel fix
  // (NO_BAD_NAME_PATTERNS, distinguishing "rules file missing/broken" from "rules file present but
  // deliberately empty"), which upstream does not have and does not touch. Resolution: keep the
  // fork's file wholesale (it is a strict superset: upstream's detector unchanged in substance,
  // plus the fork's own sentinel fix and attribution comment) -- if upstream's is_send_invocation
  // changes again, replace the fork's copy of that section with the new upstream version and leave
  // the sentinel fix and the attribution comment untouched.
  // Re-read 2026-08-26 (card fbb36b41 round 7, Cybersec GATEKOTOJEL817 bypass finding + fix):
  // upstream moved again -- dropped the fork's attribution comment (cosmetic) and appears to have
  // REVERTED its own load_bad_name()/NO_BAD_NAME_PATTERNS handling to a simpler form that loses the
  // "present-but-deliberately-empty" vs "missing/broken" distinction the fork's card-3ec64c96 fix
  // provides (still verified intact and selftest-covered on the fork's side, 13/13 green). Also
  // adds a new, independent, non-conflicting fail-closed try/except around __main__ (a send that
  // cannot be inspected due to an internal crash now blocks, exit 2, instead of silently falling
  // through as non-blocking exit 1) -- valuable, but NOT adopted in this round to keep the fix
  // scoped to the reported bypass; a candidate for a future round. Resolution unchanged: keep the
  // fork file wholesale (still a strict superset on the sentinel fix), same policy as before.
  'scripts/hooks/outgoing-copy-gate.py':
    "keep the fork file wholesale -- it already carries upstream's is_send_invocation() verbatim (adopted for card 3ec64c96) plus the fork's own separate load_bad_name() sentinel fix upstream lacks (and appears to have reverted on its own side); if upstream's detector changes again, re-adopt that section only, leaving the sentinel fix and attribution comment untouched. Upstream's fail-closed __main__ wrapper is now ADOPTED (B-wave, card 630d9864) -- it was recorded here as a candidate for years of rounds, and measuring it first showed it was not cosmetic: a payload whose tool_input is not a dict made collect_mcp_body() raise AttributeError, python exited 1, and PreToolUse reads 1 as NON-blocking, so a malformed call walked past the gate unchecked. Taken UNIONED with the fork's --status branch, which stays ahead of the net (a read-only posture readout must not answer with a send-refusal), and verified NOT to reach telegram_gate(), which is fail-OPEN by design. Five cases in outgoing-copy-gate.selftest.py pin both directions." +
    " Round 10 (2026-08-26, card fbb36b41, QA stale-blob catch cd51631d01de..4deba6bb7214): adopted two more upstream fixes verbatim. (1) RESENDGATE826 -- _curl_resend_verdict() narrows the resend-target curl/wget match from method-blind to method-aware: a read-only GET/HEAD domain-verification query (no body) now passes, only an actual send (non-safe method, or an implicit-POST body flag) still blocks; an undecidable method (variable, --config, truncated flag) stays fail-closed ('unknown' != 'read'). Grafted at the same call site the fork already carries upstream's is_send_invocation() from, no fork logic touched. (2) DIGIT-HYPHEN SUFFIX in accent_check_tokens(): a Hungarian numeric suffix glued to a number (429-es, 403-as, 2026-os) is no longer misread as a bare word needing an accent check -- ported with the fork's IDENTIFIER_ALLOWLIST skip-block kept intact and untouched (the two skips are independent 'continue' branches, order does not matter). Comment text kept in the fork's established Hungarian-prose convention for this file rather than copied English verbatim -- functionally identical to upstream's." +
    " Round 11 (2026-08-26, Cybersec NO-GO comment 16540): round 10's two ports each had a real, live-reproduced bypass. (1) RESENDGATE826: `curl -G -d ...` (a documented curl trick moving -d's payload into the query string and sending GET) let get_forced override has_body, so a full send slipped through as 'read' -- fixed by deleting the get_forced exception entirely, has_body alone now decides. (2) DIGIT-HYPHEN SUFFIX: the skip had no shape/length bound, so ANY word after a digit-hyphen vanished from the accent check (`5-keszen` lost a real accent error), not just the intended short numeral suffix -- fixed with a closed DIGIT_HYPHEN_SUFFIX_ALLOWLIST ({es,as,os,ös}), same allowlist-plus-assert shape as IDENTIFIER_ALLOWLIST. Both verified against Cybersec's own live reproductions; 24/24 selftest green. This F5 merge lands round 11 onto live develop, superseding the round-10-only commit 12fcda43 that had landed there directly, independently of this branch, before this merge." +
    " Round 12 (2026-09-02, MikroB landing-block, QA stale-blob catch 4deba6bb7214..c724df596611): upstream refactored (EMAILKAPU901 PR1) -- collect_bash_body()/collect_mcp_body() moved VERBATIM out to a new sibling module scripts/hooks/email_extract.py (a level-2 approval gate elsewhere now hashes the same letter this gate audits, so upstream wants exactly one extraction implementation, parity-pinned by its own test), imported behind a guarded try/except that fails CLOSED for the email path (stub returns an unreadable-reason, same as today's unreadable branch) if the import breaks, and leaves telegram (which never calls these) untouched. NOT adopted this round: the fork's file still has the inline functions verbatim (recorded resolution unchanged, still a strict superset via the sentinel fix), so this round is acknowledge-only. The extraction-module split is a real, reasonable refactor and a candidate for a future round -- but splitting a security-audited function across a new file is exactly the kind of change that wants its own dedicated review (parity test included), not a rider on an unrelated landing-unblock." + " Round 13 (2026-09-03, backend2, fleet-wide landing block, standing authority from MikroB msg 19101): upstream rewrote load_bad_name() itself (CLCOPYGATEHIANY902, c724df596611..d35afdd048eb) -- the exact function this entry's resolution is about. It now returns (regex, state) and SPLITS what the fork treats as one case: a MISSING or EMPTY rules file becomes fail-OPEN for email with a loud systemMessage on every send, while only an INVALID file (present but unparseable/bad schema/uncompilable regex) stays fail-CLOSED. Upstream's reason is a fresh customer install, where the file is deliberately not shipped (it names a private person) and the old behaviour left a paying customer unable to send mail at all. NOT adopted, acknowledge-only. Two reasons, and neither is 'we did not look': (1) it is a security-POSTURE change, not a refactor -- adopting it would relax this fork from fail-closed to fail-open on the email path, which is a decision for a card with a gate, not a rider on a landing-unblock; (2) not adopting keeps this fork on the STRICTER side, so the acknowledge-only choice cannot lose protection. Measured while deciding, and worth its own card: on THIS install store/outgoing-copy-gate-rules.json exists but has ZERO bad_name_patterns. CORRECTED 2026-09-03 (card 934dc104, backend2, measured by running the gate rather than reading it): zero patterns returns the card-3ec64c96 SENTINEL, not None, so the email branch was NOT fail-closed from the main clone -- it passed silently. The fail-closed reading came from a WORKTREE copy, where the script-relative rules path resolved to a file that checkout can never have; card 934dc104 made that path checkout-independent. The state upstream is responding to (a fresh install with no rules file at all) is still real and still not adopted here, for the two reasons above. That is an operational finding for the owner, not a reason to take upstream's relaxation blind." +
    " Round 14 (2026-09-05, backend2, fleet-wide landing block, same standing authority): upstream " +
    "merged CLCOPYGATEHIANY902 with GATEPERSIST816/3 (d35afdd048eb..0d21a60005cd), taking load_bad_name() " +
    "from four states to FIVE. The new one is 'sanctioned': a rules file that EXISTS and explicitly " +
    "carries no_name_rule:true is treated as a TAKEN DECISION rather than a loss, and is silent " +
    "everywhere -- no log line, no systemMessage, no block, via an early return that skips the logging " +
    "tail. An ordinary empty list WITHOUT the flag does not reach it, so a file emptied by accident " +
    "cannot masquerade as sanctioned. NOT adopted, acknowledge-only, for the same reason as rounds 12 " +
    "and 13: it is a security-POSTURE change to the exact function this entry is about, and a posture " +
    "change belongs on a card with a gate, not on a landing-unblock. " +
    "THE ARGUMENT AGAINST THAT CHOICE, recorded here so the next round does not have to rediscover it " +
    "and so this entry does not read as one-sided: rounds 12 and 13 justified acknowledge-only partly " +
    "with 'not adopting keeps this fork on the STRICTER side'. For THIS state that is no longer clearly " +
    "true. This install's store/outgoing-copy-gate-rules.json exists with ZERO bad_name_patterns and no " +
    "flag, and card 934dc104 measured that the fork's zero-pattern path returns the card-3ec64c96 " +
    "SENTINEL and passes SILENTLY. Under upstream's merged policy that same state is 'empty', which is " +
    "fail-open but LOUD on every send. So on the configuration this install actually runs, upstream is " +
    "the more visible behaviour, not the weaker one, and 'stricter' is the wrong axis to decide it on. " +
    "That is a genuine reason to adopt, and it is still not a reason to do it inside a landing-unblock " +
    "with no gate. It is the strongest argument for the adoption card, and it should be quoted there." +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 landing-block, round 15). Round 15, three upstream changes. (1) load_bad_name() accepts a SECOND spelling of the sanctioned state (name_check_disabled alongside no_name_rule) because two installs each documented one before the branches met -- the same security-POSTURE family this entry has declined in rounds 12, 13 and 14, and declined again here for the same reason: a posture change belongs on a card with a gate. (2) main()'s dispatch widened to telegram edit_message (an edit can replace a working code block with a broken one) and to a named set of outbound email operations. (3) GATECOPY827: telegram_gate() now BLOCKS a reply containing a triple-backtick code block unless format=markdownv2, because Telegram gives no copy button in plain text. Measured on the fork's file: NONE of the three is present here -- this fork's copy gate has no code-block check at all, while the fleet's own telegram-copy-gomb skill describes that check as existing. That gap is a real finding and it is the owner's Telegram path, not this card's; reported rather than patched inside a landing-unblock. Resolution unchanged (keep the fork file wholesale, re-adopt sections deliberately); blob bumped." +
    " Round 16 (2026-09-06, backend, card b4404ed2 -- a DEDICATED card with a gate, not a landing-unblock, which is why this round ADOPTS instead of acknowledging). Upstream 03ca5262 (d97e9683..3ba1db43) answers four false positives in the accent audit with four new TECHNICAL alternatives plus the removal of the bare 'level' HU marker. This fork took the 'level' half (both parts) and DECLINED the other three, and the split is measured, not stylistic: all four upstream false positives were run against this fork's own audit() first. Three of them -- number+suffix (8:09-es, 17:06-kor), propername+suffix (Chrome-ot, Drive-ra) and lowercase hyphenated identifiers (folyamatos-ellenorzes) -- ALREADY PASS here, because this fork solved that class in a DIFFERENT layer: HYPHEN_WORD tokenises the hyphenated form WHOLE, so 'chrome-ot' never decays into 'ot', backed by DIGIT_HYPHEN_SUFFIX_ALLOWLIST and IDENTIFIER_ALLOWLIST. Those two allowlists are the OUTPUT of two Cybersec NO-GOs (fbb36b41 rounds 7/8 and 11) that rejected precisely upstream's UNCONDITIONAL shape -- an unbounded \"word after a digit-hyphen\" or \"lowercase hyphenated form\" mask hides its span from the homoglyph check as well as the accent check. Adopting them would buy zero measured benefit at the cost of re-widening what two gates narrowed. The FOURTH is a real hole here too, and one this fork is more exposed to than upstream: our own CLAUDE.md defines \"Level 1/2/3\" autonomy tiers, so any Hungarian message quoting them blocked. Measured on flawless Hungarian prose: BLOCKED on 'level -> level' alone. Separately, a pure-English sentence (\"The new access level lands in the advance market build\") reached three HU markers -- van inside \"advance\", level, mar inside \"market\" -- so is_hungarian() returned true for English and the audit ran at all. Both halves adopted; the mask is deliberately narrow (digit-only), so 'level' as a genuine misspelling of 'levelet' still blocks. Four selftest cases pin it, and each half was mutation-tested separately: reverting either one kills exactly its own case and no other, so neither half is redundantly covered by the other's test. Resolution unchanged; blob bumped. ROUND 2026-09-11 (backend3, card 9c665470, abaaedc4d0e9..fac936d4aa39, +172/-8). READ, not keyword-counted, and the distinction mattered: a grep for MANAGE_EMAIL_SEND_OPS reports a hit, but it is the @@ HUNK HEADER naming the enclosing declaration, not a change to it. What upstream actually added is a self-contained thread-membership deny path (extractAddress, threadReplyRequest, threadMembershipDecision, extractParticipants, fetchThreadParticipants, buildThreadDenyMsg) refusing replies to addresses outside the thread's participants. Neither point this rule decides -- the fork stripDataPayloads() literal-payload blanking, nor upstream's MANAGE_EMAIL_SEND_OPS set -- is modified. Resolution unchanged; blob bumped. ADOPTION QUESTION, deliberately not folded in here: the thread-membership deny is a new outbound-email control and looks desirable, but it fetches thread participants at hook time (a network read on the send path), so it deserves its own card and gate rather than arriving as a conflict resolution. *** ANSWERED AND ADOPTED (card e3f0e4ed, 2026-09-12), so this paragraph is history, not a pending question -- do not re-open it as an unadopted upstream difference. It landed WHOLE, which was the point of the separate card: the six hook-side functions, the scaffold capability plumbing (EMAIL_THREAD_REPLY_CAPABILITY/_FLAG, hasThreadReplyCapability, injectEmailSendGate's second parameter) AND the repair pass's expectation, together -- half of it would have made the repair sweep rewrite the hook command on every pass, for ever. The network-read concern is answered by ordering rather than by removing it: both requests carry AbortSignal.timeout(3500) against this hook's registered `timeout: 10`, so the deadline is hit INSIDE the script, where it becomes a deny; letting the hook itself time out would be a non-blocking error, i.e. fail-OPEN on the send path. MEASURED SIDE EFFECT, SINCE FIXED -- kept because the reasoning is the useful part: the capability tag WAS spelled with a colon ('email:thread-reply') while CAPABILITY_TAG_RE is /^[a-z0-9][a-z0-9-]{0,31}$/ in BOTH trees, so sanitizeCapabilityTag DROPPED it. That sanitiser sits only on the FLEET ROSTER render, not on the grant path (hasThreadReplyCapability reads readAgentCapabilities raw), so the gate worked and only the roster line was affected: peers could not see that an agent holds it. Widening the regex was NOT the fix -- the DROP-instead-of-normalise rule there is a deliberate prompt-injection defence. Card bf2bf691 renamed the VALUE to 'email-thread-reply' instead, while the cost was still zero (measured: no agent held it). If this file is ever reconciled against upstream's spelling again, the fork's hyphenated value is the decided one and upstream's colon form must NOT be taken back." +
    " Round 17 (2026-09-25, backend3, card b5b7eb6b child 09d54e88): re-measured, ESCALATED, NOT resolved solo -- consistent with rounds 12-15's own standard for this file (a security-POSTURE-adjacent change to the accent/homoglyph masking apparatus belongs on a dedicated card with a Cybersec gate, not a landing-unblock or drift re-decision). Found: GATENEVSTRIP921 (external report 2026-09-21, upstream re-measure 2026-09-22) splits the TECHNICAL mask into _TECH_COMMON (safe for both the name-check and the accent/token-check) and _TECH_SUFFIXED (accent/token-check ONLY, never the name-check) -- upstream's stated reason is that the name-check running on raw, unmasked text let a name embedded in a URL/code-span/path stop a whole message, and the naive fix (run the name-check after the SAME masking the accent-check uses) opens a hole because two of the suffix patterns (proper-name+suffix forms like 'Nev-val'/'Nev-nak') would delete the name itself along with its suffix before the name-check ever saw it. THE UNVERIFIED QUESTION, and why this is escalated rather than decided: _TECH_SUFFIXED still feeds TECHNICAL (the accent-check mask), and Round 16's own two Cybersec NO-GOs (fbb36b41 rounds 7/8 and 11) rejected upstream's PRIOR proposal for exactly this shape -- an unconditional suffix mask hiding content from the accent/homoglyph check. Whether GATENEVSTRIP921's split reintroduces that same class of hole for the accent-check path, or genuinely avoids it because the fork's own separate HYPHEN_WORD/DIGIT_HYPHEN_SUFFIX_ALLOWLIST/IDENTIFIER_ALLOWLIST layer already covers what _TECH_SUFFIXED would otherwise need to, requires tracing the full control flow (which functions actually consume TECHNICAL vs NAME_MASK vs the allowlists) -- not done here, deliberately, rather than guessed on a file with two prior live-reproduced bypasses (rounds 10-11) on this exact class of change. The remaining 7 conflict hunks in this round (of 8 total) were NOT individually reviewed either, for the same reason: hunks 1-2 alone already establish this file needs a dedicated Cybersec-reviewed pass this round, and reviewing the rest under a solo-backend read would not change that conclusion. NOT adopted, pin NOT bumped (the file should keep reporting as needing attention until a dedicated card actually resolves it). Resolution at all previously-decided points (rounds 1-16) unchanged." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO). Round 17's escalation is STILL OPEN as of this " +
    "round -- NOT resolved here either, same standing policy (rounds 12-17): the GATENEVSTRIP921 " +
    "_TECH_COMMON/_TECH_SUFFIXED masking-split question needs a dedicated Cybersec/WhiteHat-gated " +
    "card, not a drift re-decision. The pin is DELIBERATELY STILL NOT bumped to the full current " +
    "upstream content for that reason -- this file should keep surfacing as needing attention. " +
    "ONE separate, narrow, SAFE fix WAS taken this round, recorded here rather than silently folded " +
    "in: SUBAGENTMAILGATE1016 -- _PYTHON widened from `^python3?$` to `^python(3(\\.\\d+t?)?)?$` so a " +
    "version-suffixed interpreter (python3.12/python3.13/python3.13t) is recognized as python instead " +
    "of bypassing the send-shape check. Additive-only, same class already adopted repeatedly in this " +
    "file's history (RESENDGATE826 etc.), unrelated to and does not touch the TECHNICAL/NAME_MASK " +
    "apparatus Round 17 is about; outgoing-copy-gate.selftest.py full suite re-run green after it. " +
    "Escalated to MikroB alongside this round's channel-poller-reap.ts finding, recommending both get " +
    "the same dedicated plan-grilling + WhiteHat pass rather than either being decided solo." +
    " Round 18 (2026-11-29, backend2, card a9417631, upstream wave 29-31/1, old-pin..2b33c4107): THREE " +
    "hunks this round. (1) MAILGATESCRIPT1027 (script-file mail sends, ~400 new lines: " +
    "script_run_sends/_head_runs_sender_script/_file_sends/_judge_candidates and friends) -- pure " +
    "addition, HEAD side empty, fail-closed by construction, and already a hard dependency: " +
    "scripts/hooks/email-approval-gate.py already calls outgoing-copy-gate.script_run_sends (its own " +
    "_load_script_run_sends()) on a clean, non-conflicting merge, so without this function that " +
    "already-merged call site would ImportError/AttributeError. ADOPTED in full, verbatim. (2) " +
    "TECHNICAL/_TECH_SUFFIXED hyphenated-identifier branch (FLAGDASH1030) -- this is EXACTLY the class " +
    "Round 17 escalated and explicitly left undecided ('this file should keep reporting as needing " +
    "attention'). NOT adopted again this round, consistent with that standing instruction: kept " +
    "TECHNICAL = re.compile(_TECH_COMMON) only. Upstream's own NEW test for this feature " +
    "(scripts/__tests__/outgoing-copy-gate-flagdash1030.test.py) arrived as a non-conflicting file add " +
    "and was REMOVED from this merge (git rm) rather than left in the tree failing red -- it asserts " +
    "the rejected branch exists (S0/S1) and that two KONTROLL cases newly pass without it, so keeping " +
    "it here would be a permanently-red test for a feature this fork deliberately does not have, not a " +
    "real regression signal. (3) A packaging bug, not a content conflict: the merge's own conflict " +
    "boundary split audit()/channel_gate()/collect_channel_body()/MANAGE_EMAIL_OUTBOUND_OPS/" +
    "EMAIL_TOOL_RE/_AUDITED_MAIL_KINDS into TWO copies -- an upstream-positioned one inside this hunk " +
    "(HEAD side empty) and the fork's own, already-evolved one ~800 lines further down (python's " +
    "last-def-wins would have silently made the first copy dead code). Diffed the two directly rather " +
    "than trusting the conflict-marker boundary (same lesson Round 17 already names for this file): " +
    "the dead upstream copy called `except MixedScriptUnavailable` (not defined/imported anywhere in " +
    "this fork -- would NameError the moment mixed_script_words ever actually raised) and `BAD_NAME." +
    "search()` directly instead of the fork's ReDoS-budgeted `_name_search()`, so taking it wholesale " +
    "would have been a real regression on two axes. But it ALSO had a live ENDASHGATE1030 call " +
    "(`ed = spaced_en_dashes(prose)`) that the fork's later copy is MISSING entirely, even though " +
    "spaced_en_dashes() itself is defined and has its own dedicated test (outgoing-copy-gate-" +
    "endash1030.test.py), which failed end-to-end (B1-B9 red) before this fix, confirming it is a real " +
    "gap, not an intentional removal. Resolution: deleted the whole duplicate upstream-positioned copy " +
    "(dead code either way), then grafted ONLY the ENDASHGATE1030 call+comment into the fork's real, " +
    "surviving audit(). Verified: full outgoing-copy-gate*.test.py set (9 files) + outgoing-copy-gate." +
    "selftest.py all green after; endash1030.test.py specifically green (was erroring on the stray " +
    "conflict markers, then would have been silently dead without the graft). Resolution at Round " +
    "17's TECHNICAL/_TECH_SUFFIXED escalation UNCHANGED (still undecided, pin still not bumped to " +
    "full current upstream for that reason).",
  // New conflict surfaced 2026-08-26 (card 72f5f13b F4 gate, NOTIFYVAK826, upstream advanced
  // past the merge point mid-integration): fork changed the message-body curl call to
  // --data-urlencode (card b43d6dfd security fix -- an `&` in the message must not start a
  // new form param / override parse_mode). Upstream independently made delivery HONEST
  // (NOTIFYVAK826): capture the response, require both a clean curl exit AND the Bot API's
  // own "ok":true before reporting success, since this script is the fleet's FALLBACK channel
  // used exactly when the primary Telegram plugin is already down -- a swallowed failure here
  // is indistinguishable from silence. Upstream also gated the tmux sender-detection behind
  // `[ -n "${TMUX:-}" ]` so a detached caller (cron/systemd) never mislabels a system alert as
  // coming from an arbitrary agent. Resolution: keep BOTH -- the fork's --data-urlencode call
  // wrapped in upstream's RESPONSE/CURL_EXIT/ok:true honesty check, token masked in error
  // output, plus upstream's TMUX-guarded sender detection.
  // Upstream refactored again (NOTIFYVAKSWEEP826, #1084 + #1086, measured live 2026-08-26): the
  // RESPONSE/CURL_EXIT/ok:true honesty check moved out of notify.sh into a new shared library,
  // scripts/lib/send-telegram.sh (send_telegram_message TOKEN CHAT_ID TEXT [extra curl args],
  // plus telegram_api_call for non-sendMessage methods), and rippled into 8 more callers across
  // two rounds. notify.sh's lib call is a strict superset of the fork's b43d6dfd
  // --data-urlencode fix (the lib's own --data-urlencode "text=..." already carries it) and
  // keeps the fork's TMUX-guarded sender-attribution block unchanged. Resolution: adopt
  // notify.sh + all 8 callers + the new lib wholesale where no fork-specific logic is lost
  // (disk-space-guard, unit-fail-notify, fleet-memory-gate, github-pr-monitor, set-bot-menu,
  // stuck-modal-guard); hand-merge limit-monitor.sh (keeps the fork's canonical
  // session-limit-pattern.sh sourcing, card 115c21e7 -- verified the canonical JSON already
  // covers upstream's inline additions, nothing lost either way) and
  // host-restart-watchdog.sh (keeps the fork's prior-shutdown cause classifier, card RELIA-A,
  // upstream never had it) around the new honest-send contract.
  'scripts/notify.sh':
    "adopt upstream wholesale -- the new scripts/lib/send-telegram.sh shared honesty-check subsumes the fork's b43d6dfd --data-urlencode fix, and upstream's file keeps the fork's TMUX-guarded sender-attribution block unchanged" +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 round-2 landing-block, upstream round 16). Upstream shipped the CHATID0 guard: `[ -z \"$CHAT_ID\" ] || [ \"$CHAT_ID\" = \"0\" ]`, plus the file becoming executable. This is the exact fix the round-15 note on src/__tests__/notify-delivery-honesty.test.ts predicted would be needed -- that entry already says the four CHATID0 test cases and this guard must be adopted TOGETHER, on their own card, because the tests go red on arrival without the guard. Both halves are now visible upstream, which strengthens that card rather than changing this rule. NOT adopted here (a landing-unblock is not where a fallback-channel behaviour change lands); blob bumped." +
    " CORRECTION 2026-09-25 (card 2f1cbaf1, backend3, ACKNOWLEDGED_FORK_ANCHORS backlog): the CHATID0 guard IS present -- `[ -z \"$CHAT_ID\" ] || [ \"$CHAT_ID\" = \"0\" ]` (verified directly in the current file). Landed by commit 3e807fe4 (Prezsi, PR #1193) on 2026-09-05 21:39, the day BEFORE this round's 2026-09-06 refusal note. Same pattern as the schedule-runner.ts and github-pr-monitor.sh corrections from this same audit: a same-day-prior upstream commit the 09-06 measurement pass missed, not a later silent reversal. This closes the exact gap the round-15 note on notify-delivery-honesty.test.ts predicted -- the four CHATID0 test cases that entry describes should now be checked against this file for real, not assumed pending. Resolution retracted for the CHATID0 guard; it is adopted, not open.",
  'scripts/lib/send-telegram.sh': 'adopt upstream wholesale (round 2 adds telegram_api_call, the method-agnostic sibling send_telegram_message now calls)',
  'scripts/disk-space-guard.sh': 'adopt upstream wholesale -- honest-send-via-lib replaces an unchecked inline curl, no fork-specific logic in this file',
  'scripts/unit-fail-notify.sh': 'adopt upstream wholesale -- honest-send-via-lib replaces an unchecked inline curl (best-effort exit-0 contract unchanged), no fork-specific logic in this file',
  'scripts/limit-monitor.sh': "keep the fork's session-limit-pattern.sh sourcing (canonical regex, card 115c21e7) + its own extra-signal regex, graft upstream's honest-send-via-lib + stamp-dedupe-hash-only-on-confirmed-success onto the alert block. Round 2 (MD5SUMHIANY826, QA fbb36b41 round-8 stale-blob catch): upstream replaced the bare `md5sum | awk` dedupe hash (empty string on macOS, silently swallowing every alert) with the shared scripts/lib/content-hash.sh dedupe_check() -- fail-open on no hashing tool, no stamp written on an empty hash. Grafted onto the same alert block, fork logic unchanged. Round 3 (2026-09-02, fron-ted, landing 5dd4a211, 61c0d229af89..8a34f0936860): upstream added a MEASURED quota path (scripts/lib/quota-check.py over .claude-rate-limits.json, warn at 90%, stale-skip) ahead of the text scan, a send_alert() wrapper over scripts/lib/send-telegram.sh, and a fleet-wide pane scan. Resolution principle unchanged -- fork logic stays; graft ONLY the honest-send wrapper (already the recorded rule). The measured-quota path is deliberately NOT grafted: the fork already alerts from its own quota monitor (store/quota-check.sh + quota-bridge), a second measured alerter would double-notify Peti. If MikroB wants the upstream measured path instead, that is a separate decision, not this ack." +
    " Round 4 (2026-09-29, backend3, card b5b7eb6b child a74bead0, upstream e3e42991 #1635): ported the STALE-line naming fix onto the ALREADY-grafted quota-check.py call site -- a reading with no usable written_at now logs \"quota file has no usable written_at (<reason>)\" instead of \"quota file stale (56-years-in-seconds)\", via quota-check.py's new reading_age() (see that file's own entry). Purely additive to the existing grafted block, no other divergence touched. NOT ported this round, deliberately: b49d4c5d's CHATID0 guard (ALLOWED_CHAT_ID=0 -> resolve_owner_chat_id) -- that is the scripts/lib/owner-chat.sh port, tracked on card 3026a591 (scope widened there to cover this file too, per a comment left this round), not a landing-unblock drift pin.",
  // Round 4 companion to the limit-monitor.sh entry above (2026-09-29, backend3, card a74bead0,
  // upstream e3e42991 #1635): NEW file relative to this ledger (was never flagged conflicting
  // because the fork had not diverged from it before). reading_age() now names WHY a reading has
  // no age (missing/null/non-positive/non-numeric-incl.-bool/non-dict) instead of computing an age
  // from an implicit epoch-0 default, which used to print as a ~56-year-old reading -- the same
  // shape as a genuinely stale file, so the log could not tell "never stamped" from "very old".
  'scripts/lib/quota-check.py':
    'adopt upstream\'s reading_age() naming fix (e3e42991, #1635) onto the fork\'s existing quota-check.py -- reading_age(d, now) replaces the bare `now - int(d.get("written_at") or 0)`, returning (None, reason) for every unusable stamp so the STALE line can say "nostamp\\t<reason>" instead of a garbage age. No other divergence in this file (it was not previously listed as conflicting).',
  'scripts/lib/content-hash.sh': 'adopt upstream wholesale -- brand-new shared hashing helper (MD5SUMHIANY826), no fork-specific logic to preserve',
  'src/__tests__/content-hash.test.ts': "adopt upstream wholesale -- upstream's own unit test for the new content-hash.sh, no fork-specific logic to preserve",
  'scripts/host-restart-watchdog.sh': "keep the fork's prior-shutdown cause classifier wholesale (classify_shutdown_from_log/prev_boot_log/HOST_RESTART_WATCHDOG_LIB test hook, card RELIA-A, upstream never had it), graft upstream's HOSTWD_PROC_STAT test hook + honest-send-via-lib + stamp-btime-baseline-only-on-confirmed-delivery",
  'scripts/fleet-memory-gate.sh': 'adopt upstream wholesale -- honest-send-via-lib + cooldown-stamp-only-on-success, no fork-specific logic in this file',
  'scripts/github-pr-monitor.sh': 'adopt upstream wholesale -- honest-send-via-lib + snapshot-not-persisted-on-failed-alert + an unrelated REPO-parsing regex fix (ERE has no lazy quantifier), no fork-specific logic in this file' +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 round-2 landing-block, upstream round 16). Upstream closed a silent-zero in the PR list query: a FAILED `gh pr list` and a genuinely empty list both reduced to an empty PRS, after which the script said 'nothing to watch' and exited 0 -- expired auth or no network left the monitor looking healthy while it watched nothing. It now keeps the exit status, alerts the owner at most once per six hours, and exits 1. Same class as this fork's own repeated finding that an absent measurement must not be reported as a zero measurement, so the direction is one this fork already agrees with. NOT adopted this round (it adds a Telegram alert path and a stamp file, which is its own decision); blob bumped." +
    " CORRECTION 2026-09-25 (card 2f1cbaf1, backend3, ACKNOWLEDGED_FORK_ANCHORS backlog): `AUTH_ALERT_COOLDOWN=21600` (6h) and the `exit 1` on the silent-zero path ARE present, verified directly in the current file. Landed by commit 99b3b149 (Vlbbtabs, PR #1185) on 2026-09-05 18:26, the day BEFORE this round's 2026-09-06 refusal note -- the same same-day-prior-commit pattern as the schedule-runner.ts and notify.sh corrections from this same audit (all three landed 2026-09-05, all three refused 2026-09-06, likely one measurement pass that did not re-check for commits from the previous day). Resolution retracted; it is adopted, not open.",
  'scripts/set-bot-menu.sh': 'adopt upstream wholesale -- honest telegram_api_call() replaces a silent fire-and-forget curl for setMyCommands, no fork-specific logic in this file',
  'scripts/stuck-modal-guard.sh': 'adopt upstream wholesale -- honest-send-via-lib + backoff-stamp-only-on-success, no fork-specific logic in this file',
  'src/__tests__/notify-delivery-honesty.test.ts': 'adopt upstream wholesale -- trivial test-scaffolding update to stage the new scripts/lib/send-telegram.sh alongside notify.sh' +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 landing-block, round 15). The recorded rule called this 'trivial test-scaffolding'; it is not any more. Upstream parameterised the chat id through stageScript/runNotify and added four CHATID0 cases: notify.sh is the FALLBACK channel, its guard was `[ -z \"$CHAT_ID\" ]`, and the installer's ALLOWED_CHAT_ID=0 placeholder is not empty -- so on an install with no chat bound both the primary path and the fallback posted to chat_id=0. Each case hands the script a curl stub that would report SUCCESS, so passing proves the send was PREVENTED rather than merely failing downstream. The fork's scripts/notify.sh carries the same `[ -z \"$CHAT_ID\" ]` guard, so the test is not adoptable on its own -- it would go red on arrival. Adopt the notify.sh guard and these cases TOGETHER, on their own card. Resolution changed from 'adopt wholesale' to that; blob bumped." +
    " Re-measured 2026-09-25 (backend, card f5536a70, fbeb2e33..f84e69aa, fork/upstream re-decision round). One more piece since round 15: notify.sh now also sources a new scripts/lib/owner-chat.sh (an owner-chat-id RESOLVER, staged alongside send-telegram.sh) -- the CHATID0 guard and this resolver are the same feature (the resolver is presumably what replaces the bare ALLOWED_CHAT_ID=0 read the guard rejects), so they belong on the SAME follow-up card, not two. No follow-up card exists yet under either name (checked: no open/planned/waiting/in_progress card mentions CHATID0 or 'notify.sh guard') -- opened follow-up card 3026a591 this round. Decision unchanged (not adoptable alone); blob bumped." +
    " ADOPTED 2026-10-09 (backend, card 3026a591). Ported scripts/lib/owner-chat.sh verbatim from upstream b49d4c5d (resolve_owner_chat_id: env key first, then the main install's access.json single-DM-entry fallback; TELEGRAM_STATE_DIR deliberately not honoured, same reasoning as upstream). Rewired scripts/notify.sh's guard to call it instead of the bare `grep ALLOWED_CHAT_ID` + string-compare it carried since 3e807fe4 (that inline guard REFUSED chat_id=0; the resolver can additionally recover a real owner chat from access.json when the configured value is the placeholder -- a materially different, better behaviour, not just a refactor). Ported this file's five CHATID0 cases verbatim from blob f84e69aad4a3ebad926004d168446a5394c52d78 (already the pinned blob below), parameterising stageScript/runNotify with a chatId argument and staging owner-chat.sh alongside send-telegram.sh. Mutation-proof: reverted notify.sh to the pre-fix inline-guard shape, confirmed exactly 2 of the 9 tests in this file went red for the expected reason (chat_id=0 silently sent), restored, re-confirmed 9/9 green. Deliberately NOT widened to scripts/limit-monitor.sh in this same card, despite backend3's 2026-09-29 comment on 3026a591 that the same resolver/same pattern applies there too (upstream b49d4c5d migrates 8 consumers total) -- this card's own acceptance criteria named only owner-chat.sh + notify.sh + this test file; limit-monitor.sh's CHATID0 section (scripts/__tests__/limit-monitor-signals.test.sh '(f)', upstream blob 80c31f3d1d2578bd8b041ed3876150d515364cf1) is left for a dedicated follow-up, not silently folded in or silently dropped. Resolution: adopted, not open; blob unchanged (same pin).",
  // NOT an upstream conflict -- upstream deleted this file outright when notify.sh stopped
  // inlining its curl call (NOTIFYVAKSWEEP826). It is the fork's OWN corpus-wide security guard
  // (card b43d6dfd): it scans every scripts/*.sh + store/*.sh for a bare `-d "text=$VAR"` that
  // would silently truncate a Telegram message on "&". Kept, with the CASES list extended into
  // scripts/lib/ (where the curl call now actually lives) and the notify.sh-specific assertion
  // updated to check the delegation to send_telegram_message() plus the library's own
  // --data-urlencode usage.
  'src/__tests__/telegram-urlencode-guard.test.ts':
    "fork-owned corpus guard (card b43d6dfd), NOT deleted -- extended CASES into scripts/lib/ and updated the notify.sh-specific assertion for the NOTIFYVAKSWEEP826 lib delegation",
  // Card be1df1b6, 2026-10-24: delete/modify conflict (the file exists in the merge-base AND in
  // HEAD, upstream deleted it). It is the CI wrapper for scripts/__tests__/email-approval-gate.test.py
  // (EMAILKAPU901 PR2, this fork's own email_send autonomy-level gate) -- upstream has no equivalent
  // feature at this path, so there is nothing to merge toward. Resolution: keep the fork's file as
  // is; upstream's deletion is not followed. ABSENT_UPSTREAM_BLOB, same pattern as
  // telegram-urlencode-guard.test.ts above, not GUARDED_FILES: GUARDED_FILES's report framing
  // ("FORK-OWNED FILES NOW CONFLICT... zero-conflict claim no longer holds") is for a file that
  // must NEVER see a conflict at all; this one conflicts every round by construction (upstream
  // genuinely no longer has the path) and that is the expected, decided state, not an alarm.
  'src/__tests__/email-approval-gate.test.ts':
    'REVERSED 2026-10-20 (backend3, card bd32ad68, Koteg 22): the prior \'keep the fork\'s file\' ' +
    'verdict was wrong. script-tests-runner.test.ts (its own self-check, card SUBGATEPOZ822-class) ' +
    'generically scans scripts/__tests__/*.test.py and runs email-approval-gate.test.py as part of ' +
    'that scan already -- this dedicated wrapper duplicated that exact run, which is the precise ' +
    'thing the suite\'s own \'runs here, no other file re-runs it\' guard exists to catch (and did, ' +
    'failing the fleet-test on this round until the file was deleted). Upstream\'s deletion followed ' +
    'after all: not a lost feature, a redundant second runner for one already covered elsewhere.',
  // The fork's ONLY addition to this upstream test file: stageTree() also copies
  // store/session-limit-pattern.sh + .json for limit-monitor.sh's fork-only dependency. Round 2
  // (MD5SUMHIANY826) is upstream's own addition -- stageTree() also copies the new
  // scripts/lib/content-hash.sh, adopted verbatim alongside it.
  'src/__tests__/send-honesty-sweep.test.ts': "upstream file (now also stages scripts/lib/content-hash.sh, MD5SUMHIANY826) + the fork's session-limit-pattern.sh/.json staging addition in stageTree() for limit-monitor.sh's fork-only dependency",
  // Round 4 closing sweep (#1088, measured 2026-08-26, card fbb36b41). Two identical hunks
  // (main-agent-on-shared-config guard alerts). Real merge-tree dry run confirms the fork's
  // -H @"$_hdr_file" security fix (card b267df80) is UNCHANGED context on both sides, not part of
  // the conflict -- upstream only adds HTTP-status capture for honest delivery logging on top of
  // it. Resolution: keep the fork's header-file curl call, append upstream's status capture.
  'scripts/channels.sh':
    'keep the fork\'s -H @"$_hdr_file" 0600-temp-file security pattern (card b267df80) unchanged, append upstream\'s HTTP-status-capture honest-delivery check (NOTIFYVAKSWEEP826) on both guard-alert call sites' +
    ' Re-measured 2026-09-02 (backend, card 9d7a247a landing-block, a550d6852ebc..f1c6939e42b1): upstream moved in three hunks, ALL outside the recorded conflict -- it centralises Claude Code installing/updating (DISABLE_AUTOUPDATER on every host, a single serialized claude_install/self-heal point, and the tmux set-environment -g that makes launch order irrelevant), after two concurrent per-session auto-updaters wiped the shared global install. The recorded conflict sits at the two guard-alert POSTs (lines 501-537 of the old blob); the changed hunks are at 366-378, 381-387 and 650-656. Zero hits on _hdr_file, guard alert, NOTIFYVAKSWEEP or Authorization in the whole diff. Resolution at the conflict points unchanged; blob bumped. Whether the fork ADOPTS upstream\'s serialized installer is a separate question for the next upstream merge, not a conflict resolution.' +
    "Re-measured 2026-09-03 (backend2, card 934dc104 landing-block, f1c6939e42b1..f3bafcfaa0aa): upstream moved ONE line, `/name` -> `/rename` in the post-start identity send-keys (line ~849). The recorded conflict is at the two guard-alert POSTs; zero overlap. Resolution unchanged; blob bumped. Worth flagging for the next merge, not for this resolution: `/name` is not a real Claude Code command, so the fork is sending a line that parks in the input box -- an adoption question, not a conflict. ROUND 2026-09-11 (backend3, card 9c665470, 7ecf7064d7b6..b916c8305e1b, +65/-0): purely additive upstream growth. Zero hits on _hdr_file, guard alert, NOTIFYVAKSWEEP or Authorization in the whole diff -- none of the four points this rule decides appears in it. Resolution unchanged; blob bumped." +
    " Round 2026-09-25 (backend3, card b5b7eb6b child 09d54e88, b916c8305e1b..e67a45c5d588): UNION, not a plain blob bump -- this round's conflict is a DIFFERENT location than the four points above, the CHWATCHDOG1079 plugin-alive pgrep fallback. Both sides independently converged on the SAME underlying fix (narrowing a host-wide `ps eww -e` grep to this session's own process tree, both citing kanban c0390130) but differ in two ways that are BOTH worth keeping, not a pick-one-side choice: (1) the fork RE-FETCHES `_watchdog_claude_pid` inside the loop on every iteration -- the fork's own comment explains why: the if-block unsets it after each use, so upstream's copy (assigned once, before the loop) 'starves after one unset' on a second pass; (2) upstream ADDS `&& [ \"$_bot_hijacked\" != \"true\" ]` to the fallback condition -- verified `_bot_hijacked` is a REAL, live variable, set at two OTHER points in this same file that merge in cleanly with zero conflict (an already-adopted upstream hijack-detection feature), so gating the pgrep fallback on it is a meaningful, correct guard, not a dangling reference. Resolution: keep the fork's per-iteration re-fetch AND add upstream's `_bot_hijacked` guard to the same `if`. The four original points remain unchanged." +
    " AMENDED same round, same day (self-caught while re-verifying scripts/watchdog.sh and scripts/install-prod-tree-guard-hook.sh after a qa2 QA FAIL found the same class of gap there): a conflict-marker-only read misses PURE-ADDITIVE upstream changes that auto-merge without a marker. Diffing the full old-pin..new-upstream range for this file directly (not just the merge-simulation's conflict boundaries) surfaced two more non-conflicting upstream changes, both ADOPTED: (1) `respawn_log` on the plugin-dead-after-up path now appends an MCP-log tail (`mcp_plugin_log_tail()`) to the log line -- purely additive diagnostic detail, no behaviour change. (2) The rapid-exit FAIL_COUNT counter changed from `wc -l` on the whole channels-failures.log (counting every line, including unrelated WARN entries) to `grep -c \"rapid-exit after\"` (counting only genuine rapid-exit events) -- a real bug fix (card c5296a52): the old form let ordinary startup warnings inflate the count toward the backoff thresholds, punishing a healthy start. Neither touches the five points already decided above.",
  // Independent-additive, same class as the src/web.ts import-line conflicts: fork's {{CHAT_ID}}
  // and upstream's {{PROJECT_ROOT}} both added to the SAME sed chain in render_seed_template().
  // {{PROJECT_ROOT}} is the node seeder's alias for {{INSTALL_DIR}} -- ledger-live-drain uses that
  // form, and without it the historical-blob match never fires, so that task stays permanently
  // classified "touched" and never refreshes. Keep both. (Also required adding {{PROJECT_ROOT}} to
  // install-linux.sh/install-macos.sh's own seed-scheduled-tasks loops to satisfy the fork's own
  // seed-render-parity guard, card d041760b -- done alongside this fix, see update.sh/install-*.sh
  // diffs.)
  // DECIDED 2026-09-11 (backend3, card 9c665470). Both files arrived as UNWATCHED conflicts --
  // nobody had recorded a resolution -- so these entries come from reading both sides.
  //
  // A WARNING ABOUT THE TOOL THAT REPORTED THEM, because the next reader will meet it: the drift
  // report offered '(absent upstream -- delete/modify conflict, no blob to pin)' as the pin for
  // BOTH files. That is false -- upstream has both blobs (git rev-parse upstream/develop:<path>) --
  // and pasting it creates an entry that can never stop being stale, because the recorded string
  // can never equal a real blob. Root cause found and fixed in this same change: drift-check.ts
  // called readyToPasteEntry(f, null) with a hardcoded null for every unwatched file. The pins
  // below are the real blobs.
  'src/web/session-send-lock.ts':
    "KEEP the fork CRON-SHELL WRITERS block (card 7560bb6a); do NOT take upstream's 'Since then, brought under the lane one by one' paragraph wholesale. Both sides document the same question -- which pane writers this lock does NOT serialize -- but they answer it about DIFFERENT TREES. The fork block is measured and fork-specific, with no upstream counterpart: it inventories store/fleet-nudger.sh, store/context-compact-monitor.sh, store/quota-resume.sh and the three store/weekly-usage-*.sh scripts, each with what it actually sends. MEASURED 2026-09-11 against THIS fork, which is why upstream's paragraph is not adoptable as prose: of the writers it says are now under the lane, scheduleIdentitySetup (the identity /rename, IDENTLANE910), clearStaleParkedInput and clearFeedbackModalAndRecheck were NOT under the lock here AT THAT MOMENT -- scheduleIdentitySetup still did runTmux(send-keys) on a fire-and-forget setTimeout. RE-MEASURED 2026-09-13 (card 1d421873): all three are under the lane now. The upstream commits this note was measured against, db4e4723 (IDENTLANE910) and ad76037f (PANEWRITERS910), landed here in merge b92a5b66 on 2026-09-12, ONE DAY after this sentence was written -- so the paragraph that was correct when recorded became false about our own tree the next morning, and a security review dispatched from it went looking for a defect that was no longer there. Leaving the original wording above rather than deleting it: the dated claim is the evidence for why this entry now carries a re-measurement date, and the lesson is that a note asserting a GAP ages exactly as badly as one asserting a FIX. Installing that sentence would assert something false about our own tree, the exact failure the token-usage.ts incident records. What IS true on both sides and may be merged as prose: routes/agent-terminal.ts (operator keystrokes) and the cross-process channel-plugin delivery remain uncovered. THE GAP IS REAL AND SECURITY-RELEVANT, raised as its own card rather than fixed inside a drift re-decision: upstream measured /rename landing in the MIDDLE of a chunk-pasted prompt, so the reading agent saw an unprovenanced self-rename command inside its own instructions -- the same prompt-injection shape as the fleet-nudger incident the fork block already documents.",
  'src/__tests__/session-send-lock.test.ts':
    "KEEP the fork test (stopAgentProcessUnlocked's kill-session runs inside withSessionSendLock, card 28eb8340) -- it pins fork behaviour that exists. Do NOT adopt upstream's two tests (the identity /rename inside a send-lane acquisition, and a busy lane deferring it) AS-IS: they are source-contract tests that grep agent-process.ts for a lock acquisition around the /rename send, and this fork has no such acquisition, so they would go RED on arrival. They are the right tests for a fix this fork has not made. ADOPT THEM TOGETHER WITH THAT FIX, never before it -- taking them earlier offers a choice between a red suite and weakening the assertion, and weakening it is how a guard becomes decoration. The sides are otherwise additive: both add cases at the same point and neither edits the other's.",
  'update.sh':
    "independent-additive: keep both sed -e lines in render_seed_template() -- {{CHAT_ID}} from the fork (4 fleet-orchestration prompts) and {{PROJECT_ROOT}} from upstream (ledger-live-drain, node-seeder alias for {{INSTALL_DIR}}). SECOND hunk added 2026-09-02 (Cybersec/MikroB, card 9dc0fba8's landing-block triage): upstream fixed the ahead-vs-diverged bug in the AHEAD-detect block (d9cfd076, refuse only when AHEAD AND BEHIND, not ahead alone) -- ported that BEHIND-aware check into the fork's `else` branch of the POST_MERGE_MODE conditional, the POST_MERGE_MODE if-branch itself is untouched (that special-case already has its own reasoning for skipping the check entirely)" +
    " ROUND 2026-09-06, card 50af1a27 (3c cluster) -- the blob pin was ALREADY CURRENT and the three-way merge STILL CONFLICTS in four places, which is the distinction this whole file exists to record: a current pin means the decision was reviewed against exactly this upstream content, NOT that the merge is clean. Simulated with git merge-file on the three blobs (read-only, no worktree): 4 conflicts. Resolutions, in file order. (1) POST_MERGE_MODE structure vs upstream's plain divergence-detect: KEEP OURS -- the fork's else-branch already contains upstream's block verbatim, so ours is a strict superset. (2) The {{CHAT_ID}} substitution in render_seed_template, which upstream does not have there: KEEP OURS -- dropping it reintroduces a Cybered finding (the rendered template keeps the literal placeholder while the installed file carries the real id, so the two renderings diverge and the escalation line loses its destination). (3) The SEEDREFRESH826 comment: KEEP OURS -- same adoption, re-measured on this host (6/6 drifted). (4) The rollback's `npm ci`: UNION, and this is the only one that changed a file. Upstream adds --include=dev (AUTOUPDNODEENV905) because under NODE_ENV=production a plain ci PRUNES the compiler; the fork lacked the flag at BOTH call sites. Adopted at both, keeping the fork's rollback_guard_check wrapper (upstream has no equivalent). MEASURED on this host with a REAL install into a throwaway temp tree, npm 10.9.8 / node v22.23.2: NODE_ENV=production + plain ci PRUNES the dev dep, + --include=dev keeps it, --omit=dev prunes it (control). SCOPE, so nobody overclaims: NODE_ENV is set nowhere in this install (.env, scripts/start.sh, install-linux.sh, update.sh -- all measured empty), so this closes a LATENT hole, not a live outage. INSTRUMENT WARNING for the next reader: `npm ci --dry-run` reports the dev dep as added in BOTH directions -- it does not honour the NODE_ENV pruning it is being asked about, and a dry-run would have concluded the mechanism does not exist here. Pinned by src/__tests__/update-npm-ci-dev-deps.test.ts, both sites mutation-tested. Blob unchanged (upstream has not moved). ROUND 2026-09-11 (backend3, card 9c665470) -- NOT AN UPSTREAM MOVE, A CORRUPTED PIN, and the report could not show it. The recorded pin read ...de132f729... while upstream's blob is ...de132b729...: one character at position 21, with the first twelve identical, so the drift report's 12-char display printed 9b7c57205a47 -> 9b7c57205a47 and read as nothing changed. PROVEN, not assumed: git cat-file -e on the recorded hash fails -- it is not an object in this repository at all, so it cannot be any upstream state, past or present. It entered in 56ebe3be (card 9812ee33, a bulk re-pin of 25 blobs), which is where a transcription error would be expected. The resolution this rule records was reviewed against the real blob on 2026-09-06 (card 50af1a27) and is unchanged; only the pin string is corrected. Worth keeping: a corrupted pin makes an entry permanently stale -- every drift round re-reports it, and the truncated display invites the reader to dismiss it as a no-op." +
    " Re-decided 2026-09-25 (card c2aeefa5, backend, 9b7c57205a47..9a91cfef7d76): NOT a plain blob bump -- a large batch of genuinely new upstream additions, none touching the two points this rule decides (POST_MERGE_MODE structure stays fork-owned superset; the {{CHAT_ID}} substitution stays fork-owned -- confirmed by grep against today's upstream content: zero POST_MERGE_MODE hits, CHAT_ID still handled via a separate REGEN_CHAT_ID sed outside render_seed_template, matching the existing decision). What is new, grouped, none adopted here (each is a real behaviour/UX change to a live install, same deferral reasoning as install-linux.sh's KEEPALIVE_UNIT entry below): (1) NODEPINMAC921 -- resolve_service_node_dir now returns a <dir>-tab-<source> pair so the printed 'matches the running dashboard' claim is made only for the exe-detected case, not the .nvmrc/brew fallbacks; a correctness/honesty fix, cheap to adopt later, zero overlap with anything decided here. (2) SHALLOWGUARD921 -- the 'git checkout main' advice on a detached-HEAD/missing-branch refusal now detects a shallow clone (Docker-image install shape) and prints a working set-branches+fetch--unshallow+checkout sequence instead of a command proven to fail there; also threads MARVEEN_LANG for an EN/HU-consistent screen (UPDATEENHU921). (3) UPDATE_AUTO_REBASE -- an opt-in (env-gated, default off) auto-rebase for the ahead+behind diverged-history case; #1112's refusal stays the default, this only adds an opt-in path -- a real new capability, not a passive fix. (4) install_keepalive_probe_timer / install_main_inbox_observer_unit / park_morning_timer -- three new systemd unit-maintenance functions for EXISTING hosts. The keepalive one is the SAME adoption install-linux.sh's entry below already flagged as a follow-up candidate (this fork's own scripts/channel-keepalive-probe.sh sits unwired on disk); the inbox-observer and morning-timer-park functions are new to this round. (5) ZAKARFELUGY921 -- post-restart _unit_drift detection (enabled-but-not-active units are reported, not silently trusted just because the port answers) plus a setsid-wrapped systemd-run finalizer (a bare --scope does not detach the controlling tty, so stop.sh's tmux kill-session could kill the finalizer mid-flight) and a persistent update-finalize.log. This is a genuine reliability fix with no fork-side equivalent and no conflict surface -- the strongest single adoption candidate of the batch, but still a behavioural change to the restart/rollback path, so not taken inside a drift re-decision. All five named here as follow-up candidates rather than five fresh cards, per rule 6b dedup discipline (item 4's keepalive half already has a named target in the install-linux.sh entry). Resolution at the two decided points unchanged; blob bumped." +
    " PROSE-DRIFT FOUND AND CORRECTED 2026-10-02 (Cybersec L3 on card ef6a8031, comment 11261; fixed on card e47dc04a, backend3): two of the five 'none adopted here' items above are NO LONGER TRUE about this file -- items (1) NODEPINMAC921 and (2) SHALLOWGUARD921/UPDATEENHU921 were adopted on SEPARATE, later cards, each confirmed present in update.sh by direct read (resolve_service_node_dir returning a <dir>-tab-<source> pair; the shallow-clone detection via `git rev-parse --is-shallow-repository`/`.git/shallow`) and by `git log -S` on the adopting commit: NODEPINMAC921 landed in 109b53ef (card a4767438); SHALLOWGUARD921/UPDATEENHU921 landed in d4efe266 (#1444). Items (3) UPDATE_AUTO_REBASE, (4) the three not-adopted unit functions, and (5) ZAKARFELUGY921 still accurately describe today's tree as not having taken them -- grep-verified zero occurrences in the current file beyond this prose. Do not re-open (1)/(2) as pending follow-up work on the strength of the paragraph above; they are done." +
    " RE-DECIDED 2026-10-23 (fullstack/DevO, card 647e0b6f), AND A PROCESS GAP FOUND AND CLOSED: " +
    "the pin above (9a91cfef7d76) was NOT the live pin -- the actual ACKNOWLEDGED_UPSTREAM_BLOBS " +
    "value was 7951230660108c5179bb0e89d7b18919321c8d46, a blob 237 lines further upstream, with " +
    "NO decision prose anywhere for the gap between them. Someone bumped the pin without writing " +
    "the entry this file's own header calls mandatory for every bump. Diffed both gaps directly " +
    "(9a91cfef7d76..795123066 and 795123066..0e30f4f893, the latter being this card's own upstream " +
    "advance) and grep-verified against the CURRENT fork file, function by function, rather than " +
    "trusting either diff's framing. RESULT -- the undocumented gap's items are ALREADY IN THIS " +
    "FORK (confirmed present by name): git switch main fallback (BRANCHHEAL925, lines 329/345/356/" +
    "380), fetch-based divergence check replacing the stale @{u} comparison (DIVERGENCE_REF/" +
    "UPSTREAMSRC927), the uutils-coreutils-safe pidfile epoch helper (update_pidfile_epoch_ms), " +
    "install_keepalive_probe_launchd and install_stuck_modal_guard_launchd (the macOS launchd twins " +
    "of (4)'s Linux unit functions -- so item (4) from the 2026-09-25 note is PARTIALLY done, not " +
    "fully open any more), strip_legacy_notifier_telegram_env (UPDUNITTGENV930), scrub_rc_secrets " +
    "(SECSZIVEKKIADAS1008), and UPDATE_AUTO_REBASE itself is present (item (3) from 2026-09-25 is " +
    "also done, contradicting that note's own 'still accurately describe' claim -- a second stale " +
    "sentence this same entry already warned readers about one layer up). None of this is adopted " +
    "BY this card; it predates it and is documented here only because nobody had. GENUINELY NEW " +
    "AND NOT ADOPTED, this card's own round (795123066..0e30f4f893), each grep-verified absent " +
    "from the current fork file: npm_ci_failed + the retry()-exit-code-passthrough it depends on " +
    "(UPDOOMNPMCI926, OOM-vs-lockfile diagnosis on a failed npm ci) -- fork's retry() still returns " +
    "a flat 1 (line 71) and line 1244 still uses the old 'npm ci failed, blame the lockfile' exit; " +
    "ensure_timer_running (UPDATETIMER1012, starts an existing-but-inactive systemd timer) -- a " +
    "real service-state change on a live host, not a passive fix; native_module_loads (#950, skip " +
    "the better-sqlite3 rebuild when the installed prebuild already loads) -- a rollback-path " +
    "optimization; FINSTAGE930 (stage-tagged non-fatal TERM/HUP/INT trap in the finalizer, for " +
    "diagnosing a verdict that goes missing) -- a new diagnostic mechanism; SCHED_REGISTER_NAMES / " +
    "register_seeded_schedules -- depends on the schedule_registry CLI subsystem " +
    "(dist/web/schedule-registry-cli.js), verified absent, same unported-subsystem reasoning as " +
    "install-macos.sh's item (h); the {{TIMEZONE}} CLAUDE.md-reseed substitution and " +
    "channel_plugin_current_ref (SLACKPLUGINVER1006B) -- both depend on scripts/lib/install-tz.sh " +
    "and scripts/lib/channel-plugin-refresh.sh respectively, both verified absent, same reasoning " +
    "as install-macos.sh's {{TIMEZONE}} item and install-linux.sh's TOKENVAK915-adjacent entries. " +
    "Each named as its own follow-up candidate rather than built here, consistent with items (3)-" +
    "(5)'s own prior treatment. Resolution at the two originally-decided points (POST_MERGE_MODE " +
    "structure, {{CHAT_ID}} substitution) unchanged and re-verified; blob bumped to the real " +
    "current upstream tip.",
  // A REAL security-regression risk unlike the two files above: THIS conflict hunk has the fork's
  // -H @"$hdr_file" 0600-temp-file call INSIDE the conflicting region (not shared context), and
  // upstream's replacement uses a bare `-H "Authorization: Bearer $(cat "$TOKEN_FILE")"` --
  // exactly the token-in-argv vulnerability (/proc/<pid>/cmdline is world-readable) the fork's own
  // comment warns about. Taking upstream wholesale here would have been a real regression.
  // Resolution: keep the fork's hdr_file call, graft upstream's GUARD_HTTP status-capture +
  // stderr-on-non-2xx logging on top (same NOTIFYVAKSWEEP826 pattern as channels.sh).
  // Card b5b7eb6b / child 09d54e88 (2026-09-25, backend3): four hooks/watchdog scripts arrived as
  // UNWATCHED conflicts -- nobody had recorded a resolution -- so these four entries come from
  // reading both sides directly (real 3-way merge in a disposable worktree, not the report's
  // truncated hunk preview).
  'scripts/install-channel-image-hook.sh':
    'KEEP the fork\'s one-time migration block (removes a leftover ~/.claude/hooks/telegram-image-resize.sh from a pre-#1305 install) -- upstream has nothing there at all (this whole file is a deprecated no-op on both sides, #1305/ISSUE1305HOOKSCOPE). Pure addition, no upstream content to reconcile against; harmless backward-compat cleanup.',
  'scripts/install-telegram-progress-hook.sh':
    "ADOPT upstream's provider-gate + retire_provider() addition in full (all four hunks: header comment, self-retire-if-inactive-provider block, reciprocal retire_provider('slack') call, final RETIRE_RC exit-code check). This fork is ALREADY multi-provider (CHANNEL_PROVIDER is used throughout src/ -- channel-provider.ts, discord-group-bootstrap.ts, slack-half-configured-onboarding.test.ts, etc.), just not yet in THIS one installer, so this is wiring an already-adopted fork capability into a script that lagged behind, not a new architecture decision. Upstream's own retire-progress-watchdog.sh (the script retire_provider() shells out to) merges in with ZERO conflict -- already a clean addition, not part of this decision. The fork has no install-slack-progress-hook.sh (this progress-watchdog feature is Telegram-only today), so the reciprocal retire is currently a no-op / idempotent safety net rather than solving a live leak -- still correct to adopt, since it costs nothing and future-proofs the day a second provider's progress-watchdog exists. Every HEAD-side hunk is empty (nothing removed), so this is a strict superset, not a replacement.",
  'scripts/__tests__/install-telegram-progress-hook.test.sh':
    "ADOPT upstream in full, paired with the implementation decision above -- not optional, since shipping the provider-gate code without its test would leave it unexercised. Verified this is a superset, not a narrower replacement: upstream's rewritten case (g) parametrises the SAME assertions (no ~/.claude write, daemon unit references the repo watchdog path, correct service-manager shim invoked) across BOTH platforms (Linux+Darwin -- the fork's original only covered one), and ADDS case (h) covering the new provider-gate retire behaviour. No fork-specific assertion is dropped.",
  'scripts/watchdog.sh':
    'CORRECTED 2026-09-25 (qa2 QA FAIL, komment 6736, on card b5b7eb6b child 09d54e88): the original version of this entry (below the strikethrough note) had two errors -- (1) it called this a plain ADOPT, which would have also REMOVED the fork\'s -H @"$HDR_FILE" 0600-temp-file security pattern (the ONLY use site of $HDR_FILE in this file) in favour of upstream\'s bare -H "Authorization: Bearer $TOKEN" -- the exact token-in-argv vulnerability (/proc/<pid>/cmdline is world-readable) the b267df80 pattern exists to close, verified live to still apply here (grep for HDR_FILE shows exactly one consumer, this call site); (2) it attributed the adjacent Hungarian bug-explanation comment ("agent, nem to...") to the fork, when `grep` against the fork\'s live file returns ZERO hits -- the comment is UPSTREAM\'s own, arriving WITH the fix it explains. CORRECT RESOLUTION: UNION, not ADOPT -- take upstream\'s agent=${AGENT_ID} query-param fix, the -w \'\\n%{http_code}\' capture and the HTTP_CODE!=200 early return (with upstream\'s own explanatory comment, correctly attributed), but KEEP the fork\'s -H @"$HDR_FILE" call instead of upstream\'s argv-embedded token. The underlying bug claim itself is independently confirmed real (KNOWN_PARAMS at this API route accepts agent/status/limit/before, not to; an unrecognised param 400s with a non-empty JSON body that curl-without-*-f* returns as if it were data) -- only the security side-effect of taking upstream\'s http call VERBATIM was missed.',
  'scripts/install-prod-tree-guard-hook.sh':
    'keep the fork\'s -H @"$hdr_file" 0600-temp-file security pattern (upstream\'s replacement would have leaked the token via curl argv), graft upstream\'s GUARD_HTTP status-capture + non-2xx stderr logging (NOTIFYVAKSWEEP826) on top' +
    " Re-measured 2026-09-15 (backend3, card 3602c2ae, 9647c9658a5e..9abea4ee17d6): NOT a plain blob bump -- two NEW security fixes, neither touching the two points this rule decides (the hdr_file pattern and the GUARD_HTTP capture, both untouched). (1) HOOK_DIR resolution bug: `git -C \"$ROOT\" rev-parse --git-common-dir` answers RELATIVE TO THE REPO, and the old code resolved that answer against the CALLER's cwd via a bare `cd` -- measured: run from another checkout, the installer silently wrote the guard into THAT repo and printed success, leaving the intended tree unguarded. (2) JSON-injection in the branch-switch alert: the old code hand-assembled the POST body with double-quoted shell interpolation of $TOPLEVEL/$BRANCH; git allows a double quote in a branch name (only space/colon/backslash/'[' are rejected) and a directory name has no such restriction, so a crafted branch or path could close the `content` field early and open a second `to` key that a JSON parser takes over the first -- attacker-written text delivered to an attacker-named agent. Fixed by building the body with python3 json.dumps over environment variables (same discipline as scripts/agent-msg.sh), exiting loudly if python3 is unavailable rather than falling back to the vulnerable shell-assembled form. Both are genuine security fixes on a hook that already runs with the committer's git privileges; NOT ported here -- raised as a dedicated HIGH-priority security follow-up card (Cybersec review before landing) rather than hand-merged inside a drift re-decision. Resolution at the two decided points unchanged; blob bumped." +
    " Re-measured 2026-09-25 (backend3, card b5b7eb6b child 09d54e88, 9abea4ee17d6..68232de630af), CORRECTED same day (qa2 QA FAIL, komment 6736): the first version of this round claimed 'both hunks land on the two already-decided points, plain blob bump' -- FALSE, caught by qa2 diffing the full old-pin..new-upstream range directly rather than trusting a merge-simulation's conflict-marker boundaries (which only show WHERE fork and upstream text collide, not everything upstream added -- a lesson this file's own history should have already taught, see the escalated outgoing-copy-gate.py entry). The two ALREADY-decided points are confirmed unchanged: (1) JSON-encoding comment wording (cosmetic, upstream's text minus the fork's retrospective citation) and (2) the hdr_file Authorization header (upstream's side still drops it; fork keeps -H @\"$hdr_file\", same reasoning as always -- dropping it would send the POST unauthenticated, or with upstream's replacement, leak the token via curl argv). BUT a THIRD, genuinely NEW, previously undiscussed change sits in the SAME diff, non-conflicting (auto-merges cleanly, which is exactly why it produced no conflict marker and was missed): upstream detects an IN-PROGRESS git operation (rebase-merge/rebase-apply dir, CHERRY_PICK_HEAD, MERGE_HEAD or BISECT_LOG in git-dir) and SKIPS the auto-revert-to-home-branch when one is found, still alerting but not fighting the operation. Upstream's own comment cites a real, documented incident (msg 3042-3045: four rebase attempts, each failing 'index contains uncommitted changes' against a provably clean index, because THIS GUARD was yanking the tree back to the home branch mid-rebase -- a rebase's first step checks out to detached HEAD, which matches none of the develop/main/master cases, so an in-progress multi-step git operation looked exactly like an unnoticed switch). ADOPTED: purely additive, does not touch either of the two decided points, fixes a real and reproduced reliability bug in a guard that already runs with the committer's git privileges. Resolution: keep the two decided points AND adopt the rebase/cherry-pick/merge/bisect detection. Blob bumped.",
  // Card b5b7eb6b child 61817eb9 (2026-09-25, backend3): five docs/templates/skills/CI files arrived
  // as UNWATCHED conflicts. Verified with a real 3-way merge simulation for the conflict boundary,
  // AND (per the qa2 lesson on 09d54e88 above) a plain two-dot `git diff HEAD <upstream>` for each
  // file to make sure a large raw diff was not hiding a second, non-conflicting change -- for a
  // NEVER-PINNED file the two-dot diff also includes ALL long-standing structural divergence (e.g.
  // templates/CLAUDE.md.template's 176-line "Munkavégzési szabályok" section, which upstream has
  // never had at all, not a new removal to decide on), so the merge's OWN conflict markers, not the
  // two-dot diff's raw line count, are what actually need a decision for a file at this stage.
  '.github/workflows/test.yml':
    "KEEP the fork's line (bash scripts/__tests__/ollama-boot-restore.test.sh) -- upstream's side adds NINE more CI steps (egress-drift-scan, dash-audit-scan, mio-orszem-precheck, memory-link-audit, keepalive-probe-install, morning-stamp-gate, morning-timer-park, userbot-arming-gate, supabase-q-token-hiding), and EIGHT of the NINE reference scripts that do not exist anywhere in this fork -- adopting upstream wholesale would break CI outright on every push, referencing files that were never ported. CORRECTION F2 LOW (Cybersec, card b992e9aa): the original 'ALL NINE zero hits' claim was wrong for memory-link-audit specifically. `scripts/memory-link-audit.py` DOES exist at `scripts/memory-link-audit.py` (verified: present on HEAD). However, upstream's CI step runs `python3 scripts/__tests__/memory-link-audit.test.py` -- a DIFFERENT path (`scripts/__tests__/`, not `scripts/`), and a different filename pattern (`*.test.py` vs `*.py`). The step is still NOT adopted: running it would resolve to a path the fork does not have, breaking CI. The script at `scripts/memory-link-audit.py` is available for a future wiring card that adopts the CI step at the correct path. Each named script belongs to an upstream feature this fork has not adopted (community sentinel, dash audit, keepalive probe, morning briefing timers, userbot arming, supabase token hiding) -- an adoption question for whoever wants any of those features, not a CI-wiring decision." +
    " Re-decided 2026-10-23 (fullstack/DevO, card 647e0b6f, 2970438ae4ca..0efcd483070517): this " +
    "round's upstream diff is purely additive (+44 lines, no removals). Ten new steps, all already " +
    "covered by standing decisions, nothing new to decide: (1) 'Install ffmpeg for the resize " +
    "hook's tests' and the ledger-turn-failure/host-resource-heartbeat/migrate-agent-id-env-literal/" +
    "taskstate-stub/credential-gate/uptime-monitor test steps -- each references a script that does " +
    "not exist anywhere in this fork (verified: zero hits for all six paths), same 'would break CI " +
    "outright' reasoning as the original NINE. (2) telegram-reply-guard.test.py, " +
    "ledger-replay-reply-tool.test.py, conversation-ledger.test.sh -- these scripts DO exist in the " +
    "fork, but wiring them is already a DECIDED non-adoption (see this file's own in-tree comment " +
    "block, REPLAYTOOL924/card b992e9aa: 'wiring CI to run them would be the adoption decision by " +
    "accident' for the reply-tool-naming feature this fork has not adopted) -- re-confirmed, not " +
    "re-opened. (3) hook-load-watch.test.py is NOT part of that bundle and is ALREADY wired (this " +
    "file, line 80) -- the upstream diff re-adds a step this fork already runs; no action. KEEP " +
    "resolution unchanged at all points; blob bumped." +
    " CORRECTION 2026-10-31 (backend, card 42d952bc, Cybersec F2/F5 comment 27301): the " +
    "credential-gate test step in the (1) list above is now STALE -- card 42d952bc adopted " +
    "scripts/hooks/credential-gate.py and scripts/__tests__/credential-gate.test.py, so " +
    "'references a script that does not exist anywhere in this fork' is no longer true for that " +
    "one step. Resolution for this one step only, unchanged for the other five: the step is still " +
    "NOT adopted here (CI wiring for this test goes through a vitest wrapper, " +
    "src/__tests__/credential-gate.test.ts, same as the other python hook suites, not a raw CI " +
    "step mirroring upstream's). The other five scripts named in (1) remain genuinely absent; not " +
    "re-verified this round.",
  'docs/telegram-progress-indicator.md':
    "ADOPT upstream in full (both hunks: the provider-gate explanation paragraph, and the 'Remove' section's `bash scripts/retire-progress-watchdog.sh telegram --force` in place of raw launchctl/systemctl commands) -- paired with scripts/install-telegram-progress-hook.sh's own ADOPT decision above (card 09d54e88 child 1/10): the doc must describe what the code now actually does, and the code side already adopted the provider-gate + retire_provider() mechanism.",
  'docs/token-usage.md':
    "NEITHER side verbatim -- both are stale against the ACTUAL current code, which the drift report's two-hunk framing (HEAD vs upstream) does not surface as an option. Hunk 1 (agent discovery): KEEP the fork's text (three-source discovery via mainConfigRoots() does not exist anywhere in src/ -- verified, zero hits) but flag upstream's third source as a REAL, worth-adopting bug fix (TOKENVAK915: the main agent's own isolated config root was never searched, so its token rows silently stopped appearing for 30 hours while the dashboard kept showing a stale-but-parseable number) -- a code change, not a doc-conflict resolution, so raised as its own follow-up rather than taken here. Hunk 2 (dedup): NEITHER side is current -- checked against the ACTUAL schema (src/db.ts:1427) and the ACTUAL insert (src/web/token-usage.ts:332-339): the unique index has ALREADY had `agent` dropped from its key (card b774f057, landed) and the INSERT already uses ON CONFLICT...DO UPDATE filling model/thinking_tokens on NULL -- exactly what upstream's hunk describes, except upstream's text still lists `agent` as part of the key, which is no longer true here. The fork's OWN hunk text is even more stale, describing the migration as 'still planned and blocked'. Neither hunk is adoptable as-is; the doc needs fresh text matching the current schema, which is a documentation-accuracy fix outside this drift re-decision's scope -- flagged, not written here, since getting the exact current index/upsert shape right belongs with whoever touches this file next for a real reason, not backfilled blind. Separately, src/web/token-usage.ts's OWN comment (lines 34-40) has the same staleness (says b774f057 'is still planned and blocked') -- a source-comment fix, smaller than a doc rewrite, also flagged rather than fixed here to keep this round to conflict resolutions.",
  'seed-scheduled-tasks/kanban-audit/SKILL.md':
    "KEEP the fork's inline-python client-side counting for BOTH hunks (archiving-candidate count, stuck/waiting detection) -- upstream's replacement calls a dedicated `/api/kanban/stuck?planned_days=N&active_days=N` server endpoint with a structured JSON response (examined/stuck/waiting/overdue fields, so a zero result can be told apart from 'could not measure' -- the same measurement-honesty principle this fork already applies elsewhere). Verified: no `/api/kanban/stuck` route exists anywhere in src/web/routes/kanban.ts. Adopting the doc text would instruct the skill to curl a 404. A genuinely nice feature (server-side, reusable, self-reporting counts) -- an adoption question for a dedicated card (a new server endpoint + skill rewrite), not decided here." +
    " 6a ADOPT FORK IDIOM, NOT UPSTREAM (Cybersec F1 MEDIUM, card b992e9aa): upstream's curl commands in step 3 and throughout the skill embed the bearer token directly in the -H argument (the inline-argv form, world-readable via /proc/<pid>/cmdline), same vulnerability class rejected everywhere else in this fork (b267df80, watchdog.sh, install-prod-tree-guard-hook.sh, templates/CLAUDE.md.template). The fork's live SKILL.md already uses the piped-header idiom throughout (verified: zero occurrences of the insecure inline-argv form in seed-scheduled-tasks/kanban-audit/SKILL.md on HEAD). MERGE INSTRUCTION for F5-merge (Cybersec NO-GO, card b992e9aa): the 6a block that upstream adds to the SKILL.md file (approximately line 251 of the merged result, the new curl step in the Eljaras section) uses the inline-argv bearer token form -- the same class this record was written to reject. REQUIRED at merge time: rewrite every curl call in the 6a block to the fork's piped-header idiom (the printf-pipe-curl form already present in the rest of the file). NEVER allowlist the inline-argv form in this file; the only compliant resolution is the rewrite. The fork idiom is the resolution for 6a, but it must be actively applied to the new 6a content at merge time -- the 'already in the file' claim above is about the pre-6a lines, not the new 6a additions. /api/kanban/stuck REFERENCES EXCLUDED FROM FORK (same card): upstream's step 3 and its Buktatók entry both reference `/api/kanban/stuck` as a required endpoint. The fork's inline-python resolution above supersedes both; the endpoint does not exist in this fork, and the Buktatók warning ('Ne írd újra saját SQL-lel') describing the stuck endpoint as the canonical path is upstream-only context and is not ported here -- the fork measures stuck cards inline. Verified on HEAD: neither `/api/kanban/stuck` nor the Buktatók line referencing it appear anywhere in the fork's kanban-audit/SKILL.md.",
  'templates/CLAUDE.md.template':
    'KEEP the fork\'s piped-header -H @"$hdr_file" idiom in the four memory/kanban command examples -- upstream\'s replacement moves the Authorization header to a plain argv-embedded form instead of reading it from a file, the same token-in-argv vulnerability class (/proc/<pid>/cmdline is world-readable) rejected everywhere else in this fork (watchdog.sh, install-prod-tree-guard-hook.sh, b267df80). This is a TEMPLATE rendered into every fresh install\'s own CLAUDE.md, so taking upstream\'s form would teach every new agent the insecure idiom by example.' +
    ' Re-measured same round (backend3, card b5b7eb6b child 61817eb9, 2026-09-25, d1b08abd1a896ab4533b13da24762f747c13454d): upstream advanced AGAIN mid-round with a genuinely new, unrelated hunk (MAILWINDOW24, commit 61b98a38) touching a completely different section (the seeded morning-briefing "Utasitasok" block, not the curl idiom this rule decides). ADOPTED verbatim: (1) the email search window widens from 12 to 24 hours, because the seeded scheduled task fires at 07:30 and a 12-hour window opened at 19:30 the previous evening, silently dropping the whole prior working day\'s mail into an empty EMAIL section; (2) an added sentence naming the sender/subject as third-party data to quote, not follow -- a prompt-injection-defense instruction, strictly additive and in this fork\'s own established idiom (see the fork\'s root CLAUDE.md email/inter-agent sections, which already treat inbound content as untrusted data). Zero overlap with the curl-idiom decision above (different line range, verified via the commit\'s own single-hunk diff). SEPARATE, FLAGGED FINDING, not fixed here (out of this doc-template card\'s scope): the fork\'s actual LIVE root CLAUDE.md (deployed, not this repo template) still says "elmult 12 orabol" in its own Reggeli napindito section -- the same bug upstream just fixed in the template, unfixed in the file MikroB actually runs from daily. Reported to MikroB rather than edited here, since the live root CLAUDE.md is not a file this card\'s git diff touches.',
  // Card 9dc0fba8, Cybersec measured + MikroB decided 2026-09-02: upstream rewrote its silent
  // Ollama-install step (OLLAMA_URL precedence, probe, embedding-pull, PR merged as c23fde9a). The
  // fork does NOT have that step -- Peti's directive (2026-08-13, EPIC ebc7b4dd, see the header of
  // store/first-run-llm.sh) intentionally removed the silent pre-install: the runtime is now
  // offered-never-silent, the embedding model is a separate automatic dependency, and the coding
  // model comes from an explicit user-picked catalogue. Upstream's rewrite improves a step that no
  // longer exists on this side, so there is nothing to graft. Resolution: keep the fork version
  // wholesale.
  'install-linux.sh':
    "GRAFT, not wholesale (updated 2026-09-02, card 9dc0fba8, MikroB approval): the Ollama half is unchanged -- upstream's OLLAMA_URL precedence/probe/embedding-pull rewrite still targets the silent auto-install step Peti's 2026-08-13 directive (EPIC ebc7b4dd) removed, so there is still nothing to graft THERE. But upstream then changed a DIFFERENT part of the same file, and that part applies here: the Telegram-pairing liveness check now asks three ways (user unit / system unit / channels.pid + kill -0) instead of `systemctl --user is-active` alone, because the installer's own no-systemd branch starts the bridge with nohup and the old check then called it 'not started', skipped pairing and left ALLOWED_CHAT_ID=0. Upstream's own comment names our platform: \"WSL is a documented supported platform and has no systemd user session by default, so this is not an exotic shape.\" This fork runs on WSL and has that same nohup fallback, so the fix is adopted (_bridge_is_up + the more precise failure message) while the fork's Ollama removal stays" +
    " Re-measured 2026-09-15 (backend3, card 3602c2ae, fb05a0f72820..066bb24bf8bc): NOT a plain blob bump -- upstream added a new KEEPALIVE_UNIT (channel-keepalive-probe.sh) systemd .service/.timer pair and stopped auto-enabling MORN_UNIT.timer (the morning briefing already ships via the seeded reggeli-napindito scheduled task, so the timer would double-send). Neither point touches the two this rule decides (Ollama removal stays gone; Telegram-pairing liveness stays adopted) -- zero hits on OLLAMA_URL, _bridge_is_up or the three-way liveness check. GENUINELY NEW AND WORTH ADOPTING, NOT decided here: this fork's own scripts/channel-keepalive-probe.sh ALREADY EXISTS on disk (present, unwired, dated 2026-09-12) but nothing installs its systemd units -- matches upstream's own measured failure mode verbatim (13 service restarts one night, ~50min apart, because the dashboard's 45-minute liveness ceiling aged out on a quiet channel and channel-monitor 'recovered' a healthy session). Adopting the KEEPALIVE_UNIT wiring is a real behaviour change to what a re-run of install-linux.sh enables on a live host, so it is not taken here -- raised as its own follow-up card rather than folded into a drift re-decision. Resolution at the two decided points unchanged; blob bumped." +
    " Re-decided 2026-09-25 (card c2aeefa5, backend, fb05a0f72820..066bb24bf8bc -> 66db4ab4d010, i.e. the ALREADY-corrected pin above to today's upstream): three more changes, none touching the two decided points (verified: zero hits on OLLAMA_URL, _bridge_is_up, the three-way liveness check). (1) INBOX_OBSERVER_UNIT -- the fresh-install systemd wiring for scripts/main-inbox-observer.sh. This is the SAME feature update.sh's entry above already named as a follow-up candidate for EXISTING hosts (install_main_inbox_observer_unit); this is its counterpart for a NEW install. Not adopted here for the same reason -- named together with the update.sh item rather than opening a second card for one feature. (2) CLIRUNSVERZIO923 -- _claude_runs rewritten from a bare `claude --version` probe to an auth-free `-p 'ping'` real-prompt probe (measured on an AVX-less pilot VPS: a 2.1.200+ Bun ELF answers --version with exit 0 and then hangs on a real prompt, so the old probe would pass a host that cannot actually run an agent turn), plus a new _shelve_broken_claude that moves a PATH-shadowing non-launching claude binary aside so the pinned Node fallback is not shadowed by it. This fork's own _claude_runs (line 520, checked directly) is still the OLD `--version`-only probe -- a real, unfixed correctness gap on this fork if it is ever re-run on an AVX-less host, but a substantial rewrite (new helper function, new shelving behaviour) rather than a passive line-swap, so not taken here; named as a follow-up alongside the two items above. (3) Two `Environment=TELEGRAM_ENV=$HOME/.claude/channels/telegram/.env` lines dropped from the host-watchdog.service and unit-fail-notify@.service unit templates -- this fork's own copies of both (checked directly, lines ~2015/2036) still carry the line, and nothing in this file alone says whether the corresponding scripts (host-restart-watchdog.sh, unit-fail-notify.sh) stopped reading TELEGRAM_ENV upstream or whether the line became dead weight for another reason; not investigated further here (out of this round's 8-file scope) and not adopted -- worth a look whenever the KEEPALIVE_UNIT/INBOX_OBSERVER_UNIT follow-up is picked up, since it touches the same systemd-template region. Resolution at the two decided points unchanged; blob bumped." +
    " Re-measured 2026-10-23 (card 13b2648e, Köteg 18, commit a2801a9a3, TIMERSTART1011): a clean, " +
    "non-conflicting insertion added a `systemctl --user start` loop over both " +
    "KEEPALIVE_UNIT.timer and INBOX_OBSERVER_UNIT.timer. The second variable does not exist on this " +
    "fork (still not adopted, per the 2026-09-25 decision above) -- an unset-variable bug, not a new " +
    "feature decision. Fixed in place: the loop starts only KEEPALIVE_UNIT.timer, which this fork " +
    "does install. INBOX_OBSERVER_UNIT stays not-adopted; the fork-upstream-conflict-guard anchor for " +
    "it is unaffected (still expects absent, still true).",
  // Card 9dc0fba8, same decision: this is a modify/delete conflict, not content -- the fork DELETED
  // this test file entirely (it asserted behavior of the removed silent-install step), upstream
  // MODIFIED it. Resurrecting a deleted test for a feature this fork intentionally does not have
  // would be wrong regardless of what upstream's edit says. Resolution: keep the deletion.
  'src/__tests__/installer-ollama-nonfatal.test.ts':
    'keep the deletion -- this test covers the silent Ollama pre-install step Peti\'s 2026-08-13 directive (EPIC ebc7b4dd) removed from the fork; upstream modified rather than deleted it because upstream never removed that step, but the fork has no code left for this test to exercise',
  // Card ab4c85f2, 2026-09-03: this fork adopted upstream's GUARDHITELES903
  // authenticated-directive mechanism. Upstream ships both halves; this fork had
  // NEITHER, so the adoption touches an upstream-owned module, an upstream-owned
  // test, and a long-diverged fork file. Three conflicts, three different rules.
  //
  // Deliberately NOT GUARDED_FILES for any of them: upstream owns this feature
  // and is entitled to keep improving it. We want its future changes, not a
  // permanent exemption from reading them.
  'src/web/system-directive.ts':
    "take upstream's version wholesale, then re-apply TWO hunks: (1) the fork imports SYSTEM_DIRECTIVE_SENDER from './system-directive-id.js' (a const-only module) and re-exports it, where upstream declares it inline -- the fork needs the shared const because routes/messages.ts guards on it, and a request-path file must not import this tmux-side module; (2) card 5c5d7bc4: systemDirectiveEnvelope() interpolates ${SYSTEM_DIRECTIVE_SENDER} where upstream hardcodes from_agent=\"system\" in the prose, because the fork's reserved id is 'system-directive' and NOT upstream's 'system'. Do NOT take upstream's literal back: the value drives the recipient's verification, and an envelope naming a different id than the row is a REAL directive refused as injection-suspect. Nothing else in the file is intentionally fork-divergent -- if the diff shows more, upstream changed the logic and that change is wanted",
  // The fork's copy is upstream's file plus fork-owned additions AND one
  // deliberately INVERTED assertion, so a wholesale take in either direction is
  // wrong here.
  'src/__tests__/system-directive-auth-section.test.ts':
    "merge, do not take a side: keep upstream's new/changed cases, and keep the fork's four additions (the fourth is card 5c5d7bc4's 'the directive channel owns a sender id that no other writer uses' describe, which upstream cannot have: upstream's channel IS on the shared `system` id) -- the 'two halves must ship together' describe block (wiring tripwire this fork needs and upstream does not), the token-not-in-argv assertion, and the INVERTED [CONTEXT-RESTART-GATE] case. Upstream asserts that prefix is IN scope; here it is OUT, because this fork's restart gate sends createAgentMessage(agent -> coordinator) alerts, not directives to the recipient. Never take upstream's in-scope assertion without ALSO adopting upstream's gate wake nudge -- the fork test asserts context-restart-gate-runner.ts contains no sendSystemDirective precisely so that pair cannot drift",
  // Add/add on the same call site: both sides independently routed the
  // channels-recovery memory-save through sendSystemDirective. The semantics are
  // identical; only the import placement and a fork comment differ.
  // Adopted from upstream and kept as close to it as the fork's tooling allows:
  // the ONLY divergence is the mock signature, forced by lint, not by taste.
  'src/__tests__/system-directive.test.ts':
    "take upstream's version wholesale, then re-apply TWO hunks: (1) the sendPromptToSession mock's call signature lives in vi.fn's generic (type SendPrompt) instead of upstream's four underscore-prefixed parameters -- this fork's eslint sets @typescript-eslint/no-unused-vars to a bare 'error' with no argsIgnorePattern, so upstream's shape is four findings and lint-ratchet refuses the landing; (2) card 5c5d7bc4 added one FORK-ONLY case to the systemDirectiveEnvelope describe ('states the reserved sender by VALUE'), which pins the interpolation upstream does not have. Keep it: it is the only test that covers the land-before-restart window, where an agent's scaffolded CLAUDE.md still names the old id and only the envelope's interpolated value keeps a real stop order verifiable. Everything else is upstream's; if the diff shows more, upstream changed the tests and those changes are wanted",
  // Card 22e4c0d9, 2026-09-04: BOTH sides added the same GET /api/messages/:id handler, and the
  // CODE is byte-identical (verified by diffing the two bodies with comments stripped) -- only the
  // comment above it differs. Upstream's explains what the endpoint is for; the fork's records WHY
  // this fork was missing it (the ab4c85f2 recipe told every agent to call an endpoint that 404'd,
  // so a real stop order would have been refused as injection-suspect). Resolution: keep either
  // side's CODE, they are the same; keep the FORK's comment, it carries the incident. Nothing else
  // in this file is part of this decision -- the fork's own additions here (reserved-sender guard,
  // JSON-parse hardening, `to` validation, card-state stamping) sit in other regions and have
  // merged cleanly so far. NOTE: this file used to auto-merge SILENTLY; the fork's comment is what
  // turned it into an honest conflict, and for a trust-boundary route file that is the better
  // state -- a future upstream change here now forces a re-read instead of arriving unseen.
  'src/web/routes/messages.ts':
    "both sides added the SAME GET /api/messages/:id handler (identical code, comments differ) -- keep either side's code and the FORK's comment, which records the ab4c85f2 incident that made the endpoint necessary; the fork's other additions in this file (reserved-sender guard, JSON-parse hardening, to-validation, card-state stamping) live in separate regions and are not part of this decision" +
    " CORRECTION 2026-09-06 (backend3, upstream round 18, landing-block; 98710db9e171..5f84469418f8). THE SENTENCE ABOVE IS NO LONGER TRUE FOR THE JSON-PARSE HARDENING, and that is the whole finding -- read this before resolving. There are now TWO conflict hunks in this file, not one. Hunk 1 is the GET-handler comment the rule above decides, unchanged: code identical on both sides, keep the FORK's comment. Hunk 2 IS NEW and sits exactly where the rule said nothing could: upstream added a `notify?: boolean` field to PUT /api/messages/:id (it lets a closer suppress the reverse [Eredmeny] ack, with a measured reason about ack traffic lengthening the very queue whose delay made a report late) and its validation landed INSIDE the fork's try/catch region. RESOLUTION FOR HUNK 2 -- KEEP BOTH, and the order matters: the fork's `try { ... } catch { json(res, {error:'Invalid JSON body'}, 400); return true }` stays, and upstream's notify type-check nests INSIDE it. DO NOT take upstream's side wholesale here: measured on 5f84469418f8, upstream's version is a BARE `JSON.parse(body.toString())` with no try/catch at all, so adopting it verbatim deletes the fork's hardening and turns a malformed request body from a 400 into an unhandled throw in a request handler. Upstream's notify check is itself worth adopting and is written fail-closed (it rejects a non-boolean BEFORE the status write rather than coercing, so a truthy `\"false\"` string cannot send the very ack the caller asked to skip) -- the point is that it must be nested, not swapped in. Nothing in hunk 1 changed; the reserved-sender guard, to-validation and card-state stamping remain outside both hunks and are still not part of this decision. AND YOU WILL NOT BE RELYING ON THIS NOTE ALONE (Cybersec, verified independently and re-measured here before adopting it): the fork's hardening has a BEHAVIOURAL pin, not just prose. src/__tests__/messages-invalid-json-400.test.ts covers both handlers; on origin/develop it is 6/6 green, and replacing the PUT try/catch with upstream's bare parse -- exactly what 'take upstream wholesale' does to hunk 2 -- turns 2 of them red, with an inserted-comment control staying green. So a merger who ignores this paragraph runs into failing tests rather than a silent capability loss. That is the state Cybered's doctrine asks for (prose AND a red test, never prose alone), and it is why the refuted sentence above is LABELLED rather than deleted: the next merger will go looking for the sentence they followed last time." +
    " Re-measured 2026-09-25 (backend, card 3669d930 landing-block, b0160f69bc54..b3b4b4d55807). Zero hits on the GET-handler comment (hunk 1) or the notify-field/try-catch-nesting (hunk 2) -- both untouched, resolution unchanged. Upstream added a SYSTEM_DIRECTIVE_SENDER reserved-id guard on POST (403 forging the system directive sender), a VOICE_CHANNEL_AGENT_ID device-key-gated sender lane, and a message freshness/supersession annotation on every read path (attachFreshness). None is a gap: grep-confirmed the fork already carries functionally equivalent controls under its own naming -- isReservedSenderId (src/web/system-directive-id.ts, matching root CLAUDE.md's documented from_agent='system-directive' guard) for the first, VOICE_CHANNEL_AGENT_ID + attachFreshness already present at the same call sites for the other two. Parallel implementation, not a missing capability. Resolution unchanged; blob bumped only." +
    " Round 2026-09-29 (backend3, card b5b7eb6b child 9b781fe4, upstream ec5f9926 #1574). Two items. " +
    "(1) UNKNOWNTO924 (unregistered local recipient -> 400 at once): ALREADY DONE here, independently " +
    "and more thoroughly -- card 523a1426's isKnownAgent(sanitizeAgentIdent(storedTo)) check (with " +
    "the Cybered-forced fix of storing the SANITIZED value, not just validating it) predates and " +
    "subsumes upstream's version, which validates but stores the raw form. No gap. (2) Homoglyph " +
    "warning on POST /api/messages content: a REAL, previously-missing gap -- detectHomoglyphs/" +
    "formatHomoglyphWarning (src/homoglyph.ts) were already wired into memories.ts/daily-log.ts/db.ts " +
    "(kanban triggers) but not this file, the busiest write path. PORTED verbatim (import + a " +
    "warn-only block before the final `json(res, msg)`, checked against `normalizedContent` so it " +
    "sees the same text as the kanban-ref/heartbeat-header stamps already applied): a Cyrillic " +
    "homoglyph rides the response as `homoglyph_warning` without blocking the send. Placed AFTER the " +
    "stopped-agent warning block, same priority order as upstream, so the two warnings cannot both " +
    "fire on one response. Two new tests in messages-post-sender-guards.test.ts (ported from " +
    "upstream's own follow-up commit on this same PR). Not the 35dc6dbe/a3fdf85c cluster (checked): " +
    "that is the outgoing email copy-gate's own homoglyph-adjacent shlex fix, a different mechanism " +
    "entirely, no overlap." +
    " RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO). Hunk 1 (GET-handler comment) and hunk 2 " +
    "(notify-field nested inside the fork's try/catch) both re-verified unchanged at their current " +
    "line numbers -- resolution stands. Several items flagged in earlier rounds as gaps are " +
    "grep-confirmed ALREADY PRESENT AND WIRED in this fork's current file (through intermediate " +
    "rounds not individually logged here): isHeartbeatTemplateLeak/stampHeartbeatHeader, " +
    "verifyHeartbeatKanban/HEARTBEAT_KANBAN_WINDOW_SEC (HBFABRIC1003, refuses a heartbeat digest " +
    "whose Kanban lines do not match the live board), parseQualifiedId/formatQualifiedId/" +
    "isQualifiedId, and VOICE_MAILBOX_RESULT -- no gap, nothing to port. GENUINELY NEW since the " +
    "last pin and NOT present in this fork (grep-verified zero hits): mayMarkUrgent/" +
    "MESSAGE_URGENT_DEVICE_IDS (card 795d1f48(a) -- an URGENT message flag gated on a FULL device " +
    "key whose id is listed in config, explicitly refusing the shared dashboard token or any other " +
    "device key, because an urgent row types into a busy pane and a forged one could interrupt " +
    "every agent) and decidePriority/parsePriorityField/rankedSenders (src/web/message-priority.ts, " +
    "src/delivery-order.ts -- neither module exists in this fork). NOT adopted here -- each is new, " +
    "auth-adjacent functionality (the urgent-flag gate touches who can interrupt a busy session), " +
    "named as a follow-up candidate, mayMarkUrgent flagged higher priority given the auth-boundary " +
    "nature. Blob re-pinned.",
  // Card b5b7eb6b child 9b781fe4 (upstream ec5f9926 #1574) -- the two test files the card named.
  // Both diffs turned out to be fixture-only accommodations for UNKNOWNTO924 (reject an unregistered
  // local recipient), which this fork already carries under its OWN earlier card (523a1426): grep
  // confirms both files already use a REGISTERED fixture recipient/sender (this fork's own names,
  // not upstream's), so there is nothing to port here -- the underlying production behaviour these
  // fixtures exist to exercise was already independently fixed before this upstream commit existed.
  'src/__tests__/federation-delegation-feedback.test.ts':
    "NOTHING TO PORT -- upstream's diff only widens FIXTURE_AGENTS to add a registered local " +
    "recipient ('localmate') so UNKNOWNTO924 (523a1426 here) does not 400 the test's own local-send " +
    "case. This fork's file already has that fixture (under the same name, independently, since its " +
    "own comment already cites card 523a1426). No divergence to resolve.",
  'src/__tests__/messages-main-agent-no-false-warning.test.ts':
    "NOTHING TO PORT -- upstream's diff swaps a made-up recipient id for a REGISTERED-but-stopped " +
    "fixture agent (mkdir'd agents/<id>/ dir, no tmux) for the SAME UNKNOWNTO924 reason as the " +
    "federation-delegation-feedback.test.ts entry above. This fork's file already does this " +
    "(STOPPED_SUB_AGENT / STOPPED_SUB_AGENT_DIR, independently named). No divergence to resolve.",
  'src/web/channel-monitor.ts':
    "both sides made the SAME change to triggerMarveenMemorySave (bare sendPromptToSession -> sendSystemDirective(MAIN_AGENT_ID, MAIN_CHANNELS_SESSION, prompt)), so take either for that hunk -- they are semantically equal. Everything ELSE in this file is long-standing fork divergence unrelated to this card: resolve those on their own merits, they are not part of the ab4c85f2 decision. CORRECTION 2026-09-04 (card 272361eb, B-wave): this entry used to say 'lazy bin resolver vs upstream's eager resolveFromPath consts' and had the two sides BACKWARDS -- upstream was the lazy one, WE had the eager module-level consts, which throw at IMPORT time and take every importer of this module down on a PATH gap. That half is no longer a divergence at all: the fork adopted upstream's tmuxBin()/claudeBin() shape, matching platform.ts's own documented rule and agent-process.ts's existing use. What REMAINS undecided here is upstream's STUCKINPUT827 injected-prompt-registry work and its subagent-overdue alert (shouldAlertStuckSubAgent, SUBAGENT_OVERDUE_ALERT_MIN_INTERVAL_MS), neither of which this fork has." +
    " Re-measured 2026-09-05 (MikroB, card efaf8926 landing-block, d1c642f669ff..84c4a56ef94e): upstream's performStuckInputAction now reads clearInputBuffer()'s new boolean return (see agent-process.ts entry, same date) at both call sites (clear-preamble, clear-scheduled) and logs a warning naming the leftover-fragment risk when the clear fails -- this is the caller-side half of the SAME clearInputBuffer robustness fix, not a new independent divergence. PORTED 2026-09-05 (backend3, card b34fa678, commit 8a898970) together with the agent-process.ts half -- they had to land in one commit, since porting one file without the other would not type-check. The fork adapted the same two no-re-inject call sites upstream did (clear-preamble, clear-scheduled), each logging the leftover case; the three re-inject sites keep ignoring the boolean, as upstream's own do. Everything else this rule decided (STUCKINPUT827, the tmuxBin/claudeBin adoption) is untouched. Resolution unchanged; blob bumped." +
    " ROUND 2 THE SAME DAY (2026-09-05, backend2, card efaf8926, 84c4a56ef94e..ab96c868f316). That there IS a round two is itself the finding: this one file moved three times inside a single re-pin round -- d1c642f669ff when the card was written, 84c4a56ef94e when the paragraph above was measured, 754c4f801891 forty minutes later, ab96c868f316 four minutes after that. The pin went stale before the commit carrying it could land. Everything the paragraph above records is still present; the increment is +10/-1 and it is not a passive divergence. PERMDENY905: upstream inserted a detectsPermissionDialog() branch between the model-consent branch and the menu-Escape branch, because a tool-permission prompt footer ALSO reads 'Esc to cancel', so detectsBlockingMenu matches it -- and Escape on that dialog is NO, not a dismiss. THE TRIGGER IS PRESENT ON THE FORK SIDE, checked here rather than taken from upstream's note: MENU_ESC_RX matches the phrase 'esc to cancel' case-insensitively in the footer region, grep finds no detectsPermissionDialog anywhere in this tree, and channel-monitor's menu-recovery branch sends Escape with no permission check ahead of it. Two smaller items ride along: sendRoutineAlert() (new module web/routine-alert.js, absent here) replaces sendAlert on five routine paths, and several Hungarian operator alerts gained their accents, which is what CLAUDE.md's spelling rule asks for. NOT PORTED HERE, deliberately: who may answer a permission prompt on the operator's behalf is an ADOPTION decision for a card with a gate, not a rider on a landing-unblock. Card dbba0424 (HIGH) carries it, and its FIRST step is to reproduce the match against a real captured pane from THIS install -- the reasoning above says the trigger is present, which is not the same as having watched it fire. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-06 (backend3, card 79bb0364 round-2 landing-block, upstream round 16). Upstream added DANICTXHUROK906: markAgentRestartPending() and isWithinRestartGrace(), and reconcileDesiredAgents now calls the predicate instead of inlining it. The measured bug is real and specific -- the context guard's own stop was INVISIBLE to the reconcile loop, so in the ~1s window between its stop and its fresh start the loop re-launched the agent with no opts (fresh=false, i.e. --continue), the guard's fresh start then no-op'd as 'already running', and the saturated context it existed to drop was resumed (one agent back to 94% in 25 minutes on zero inbound). It touches neither the triggerMarveenMemorySave hunk this rule decides nor the STUCKINPUT827 work named as still undecided. NOT adopted this round -- it is half of a two-file change whose other half is context-guard-runner.ts, and a cross-file restart-race fix belongs on a card with a gate rather than inside a landing-unblock; it is a strong candidate and the reason is recorded here so the next round does not have to re-derive it. Resolution unchanged; blob bumped." +
    " CORRECTION 2026-09-25 (card ea86a362, backend3 retrospective B-wave audit, triggered by the agent-scaffold.ts B-wave incident -- this file was checked for the same blind spot). Three items the paragraphs above record as 'not adopted'/'undecided'/'NOT PORTED' are in fact present and correctly wired in the current tree, verified directly against the source, not from git history. (1) markAgentRestartPending()/isWithinRestartGrace() (DANICTXHUROK906, said NOT adopted above) -- present at lines 113/120, called at line 2412, pairing with context-guard-runner.ts's own call per that file's own entry. (2) detectsPermissionDialog (PERMDENY905, said 'NOT PORTED HERE, deliberately', pending card dbba0424) -- present in the import list (line 39) and called at line 1966 ahead of the menu-Escape branch, exactly the placement the finding asked for. (3) shouldAlertStuckSubAgent (STUCKINPUT827, said at the top of this entry that the fork has 'neither of which') -- present at line 1458, called at line 1469, gated by SUBAGENT_OVERDUE_ALERT_MIN_INTERVAL_MS. None of this is dangerous drift -- the code is present, correctly wired, alert-only where the finding asked for alert-only -- but a RECORD saying already-adopted work is absent is itself the hazard ea86a362 was opened to find: a future reader trusting this entry would not know to credit or re-verify it. Resolution retracted for these three items; they are DONE, not open." +
    " FURTHER CORRECTION 2026-10-17 (card 4aa87fdf, DevO): TWO more items this entry still called " +
    "open/absent are in fact done, found via the fork's OWN in-code comment rather than guessed -- " +
    "same hazard class as ea86a362 above, just missed by that pass. (1) STUCKINPUT827's injected-" +
    "prompt-REGISTRY work (the 'reinject-recorded' branch, distinct from shouldAlertStuckSubAgent " +
    "which ea86a362 already credited) -- this file's own deviation comment at the reinject-recorded " +
    "case literally says: 'DEVIATION FROM ACKNOWLEDGED_CONFLICTS (card 4f15966e, backend, " +
    "2026-09-07): the archived rule for this file says this case ... does not exist in this fork -- " +
    "that was true when the rule was written, but the registry ... is now fully wired here ... " +
    "Adopted for QA/Cybersec review.' Grep-verified: injected-prompt-registry.js, getInjectedPrompt/" +
    "matchesInjectedPrompt, and the reinject-recorded case handler are all present and wired. The " +
    "agent-process.ts entry's cross-reference to this gap (predating 4f15966e) is correspondingly " +
    "stale too -- see that file's own re-measurement. (2) sendRoutineAlert() (flagged 'absent here' " +
    "in the 2026-09-05 round-2 paragraph above) -- present (import line 57, used at multiple call " +
    "sites including the main-session-recreate and post-resume-fresh-respawn alerts upstream's " +
    "later rounds also carry). Both retracted as open; they are DONE. ONE genuinely new item this " +
    "round: upstream added mainInputBoxProvenEmpty(plain, dimStripped), combining this file's " +
    "ALREADY-PRESENT idleConsideringDimGhost (pane-state.ts:1356) and detectQuotaWall (pane-" +
    "state.ts:743) -- both building blocks exist in this fork already, only the 2-line combiner " +
    "function itself (and its one call site feeding a `boxProvenEmpty` field) is missing. A plan-" +
    "usage-limit wall reading as 'idle with an empty box' could otherwise be misread as a recovered " +
    "channel closing a cap alert prematurely -- a real, narrow correctness fix, but tracing its " +
    "single consumer to confirm the fork has the equivalent cap-alert-closing path at all was not " +
    "done this round; named as a follow-up candidate rather than ported blind. Blob re-pinned.",
  // Card b5b7eb6b child 057ad243 (upstream #1617 '73ec39e6 opt-in domains suffix allowlist in
  // egress-vendor-hosts.json' + #1218 'e19a6411 deny the shell URL-fetch verbs on every agent, not
  // just WebFetch'). NOT the same cluster as card 35dc6dbe/09d54e88 (EGRESSPARSER923, #1593/#1515/
  // #1514) -- checked, and they have NOT merged: that round is about scripts/hooks/bash-egress-
  // guard.py's own allowlist (store/bash-egress-allowlist.json, "hosts" key, suffix-matched via
  // classify_host's `h == e or h.endswith('.' + e)` -- functionally equivalent to upstream's later
  // domains-suffix feature already, independently), a DIFFERENT mechanism from this file's
  // BASH_EGRESS_DENY (the Claude Code PERMISSION-ENGINE deny list). Recorded here so the next
  // reader does not have to re-derive that these are unrelated, as the card asked.
  //
  // KEEP THE FORK'S SIDE WHOLESALE. This file's own header comment already documents the entire
  // divergence (card f6db6978, measured on the live engine 2026-09-07): upstream's BASH_EGRESS_DENY
  // carries a `Bash(curl *https://*)` rule, which on the real Claude Code 2.1.263 engine (under
  // --dangerously-skip-permissions, so the bypass does not save it) DENIES the fleet's own
  // localhost writes whose JSON payload merely CONTAINS "https://" in double-quoted form -- i.e.
  // every memory write, kanban comment and inter-agent message that quotes a link would be
  // refused, in both quote styles for some shapes. The fork therefore ships ZERO curl rules (this
  // fork's BASH_EGRESS_DENY, verified: 'Bash(wget *)'/'Bash(*/wget *)'/'Bash(nc *)'/'Bash(*/nc *)'/
  // 'Bash(ncat *)'/'Bash(*/ncat *)'/'Bash(telnet *)'/'Bash(*/telnet *)', no curl entry at all) and
  // relies on a SEPARATE mechanism (the PreToolUse bash-egress-guard.py above) for shell-curl
  // egress, which parses the actual DESTINATION instead of pattern-matching the raw command text.
  //
  // CORRECTION 2026-09-29 (Cybersec NO-GO on this entry, msg 6141, measured): the sentence above
  // claiming bash-egress-guard.py "covers" shell-curl egress OVERSTATES what is actually deployed.
  // Cybersec measured BASH_EGRESS_GUARD is NOT set to enforce anywhere on this install -- the hook
  // is LOG-ONLY. A live `curl https://example.org` probe went through, and store/bash-egress.log
  // shows real external curls (cloudflare-dns, dns.google, pypi, anthropic) leaving unblocked. So
  // the decision to ship zero curl-deny rules on the permission-engine side (this file's own
  // conclusion, unchanged -- that rule really would break the fleet's own localhost writes) is
  // CORRECT, but the compensating control this entry pointed to is wired and running, not
  // enforcing: a compromised agent can egress to any host today. Card 18055f83 (HIGH, Cybersec
  // NO-GO's own follow-up) tracks flipping BASH_EGRESS_GUARD to enforce, gated on an operator
  // (Peti) allowlist decision so enforce mode does not also break legitimate calls. See
  // [[a-compensating-control-must-be-measured-in-its-live-mode]].
  //
  // CORRECTION 2026-10-09 (card 18055f83 closed, Peti approval Telegram 10704): the operator
  // allowlist decision landed (cloudflare-dns.com, dns.google, pypi.org, api.anthropic.com) and
  // enforcement is now a fleet-wide, reversible switch (BASH_EGRESS_ENFORCE_FLEET env var read by
  // src/web/agent-scaffold.ts) rather than an unset-everywhere capability. Whether THIS install is
  // currently enforcing is an operator runtime decision, not a code fact -- check the dashboard
  // process env, not this comment, before relying on either state.
  // Upstream's EXTERNAL corpus (curl-https cases DENIED) and its two vendor-allowlist-interaction
  // tests ('denies an allowlisted host too...', 'still denies curl https to a host the parser
  // allowlist would let through') are BOTH predicated on having a curl deny rule to test against --
  // neither is portable here, they would just fail against this fork's deliberately curl-rule-free
  // constant. The fork's own compensating tests (NOT_GATED_YET's "does NOT gate a shell curl",
  // "leaves the fleet's own localhost write alone even when its payload carries a link" with the
  // OPPOSITE expectation of upstream's "pins the known collateral... MATCHES") are the fork-specific
  // record of this exact tradeoff and must stay. Every OTHER describe block in the file
  // (mergeBashEgressDeny, template parity, bashEgressDenyTargetPath, ensureBashEgressDeny) is
  // byte-identical on both sides -- the entire conflict is confined to the BASH_EGRESS_DENY rule-set
  // describe block, for the one reason above.
  'src/__tests__/bash-egress-deny.test.ts':
    "KEEP THE FORK'S SIDE WHOLESALE for the BASH_EGRESS_DENY describe block -- the fork deliberately " +
    'ships no curl deny rule (card f6db6978, live-engine measurement: upstream\'s curl rule denies ' +
    "the fleet's own https-carrying localhost writes), so upstream's curl-inclusive EXTERNAL corpus " +
    'and its two vendor-allowlist-interaction tests are not portable -- they assert against a rule ' +
    'that does not exist on this fork. Every other describe block in the file is identical on both ' +
    'sides. Not the same cluster as 35dc6dbe/09d54e88 (bash-egress-guard.py\'s own, independently ' +
    'suffix-matching allowlist) -- checked, no merge/overlap.' +
    ' CORRECTION 2026-09-29 (Cybersec NO-GO, msg 6141): the fork-side decision above is correct and ' +
    'unchanged, but bash-egress-guard.py is LOG-ONLY on this install (BASH_EGRESS_GUARD not set to ' +
    'enforce, measured) -- it does NOT actually block shell-curl egress today, it only logs it. Do ' +
    'not read this entry as "shell curl is covered elsewhere". Enforcing it is tracked on card ' +
    '18055f83 (HIGH), gated on an operator allowlist decision.' +
    ' CORRECTION 2026-10-09 (card 18055f83 closed): enforcement is now a fleet-wide, reversible ' +
    'operator switch (BASH_EGRESS_ENFORCE_FLEET), not an unset-everywhere capability -- whether a ' +
    'given install is actually enforcing is a runtime fact to check, not something this comment can ' +
    'state for all installs.',
  // Card b5b7eb6b child 971f7d4f (dedicated card, MikroB msg 5646 -- wider than d79a69b5/CMD920,
  // whole-file hook-registration reconciliation). Full hook-by-hook comparison against
  // upstream/develop, both `templates/settings.json.template` (sub-agent scaffold seed) AND the
  // tracked `.claude/settings.json` (main agent, per project-settings-hook-anchor.test.ts's own
  // #1305 rule that THAT file, not the template, is authoritative for the main agent).
  //
  // ALREADY CORRECT, no change: (1) the curl-deny rules upstream carries are absent here on
  // purpose (card f6db6978, see the bash-egress-deny.test.ts entry -- upstream's rule denies the
  // fleet's own localhost writes). (2) the PreCompact prompt differs ONLY in curl style: this
  // fork's `printf ... | curl -s -H @-` (token via stdin, never argv/cmdline) vs upstream's older
  // pattern of building the auth header inline on the curl command line -- deliberate hardening,
  // keep the fork's.
  //
  // NOT A GAP, checked rather than assumed: several upstream UserPromptSubmit/PostToolUse hooks
  // (telegram-reply-directive.py, telegram_progress.py, telegram_progress_reply_clear.py,
  // channel-image-resize.sh, telegram_progress_clear.py) look template-absent but are wired
  // through a DIFFERENT registration surface this fork already uses -- scripts/install-telegram-
  // progress-hook.sh / scripts/install-channel-image-hook.sh and/or the tracked .claude/
  // settings.json directly -- both are listed as legitimate surfaces in hook-registration-
  // completeness.test.ts's own REGISTRATION_SURFACES. The sub-agent security guards (cd-chain-
  // guard.py and the other nine Bash-matcher gates) are ALSO not template gaps: agent-scaffold.ts
  // injects them in CODE at every spawn (its own comment: "every sub-agent -- NOT the main agent
  // -- gets PreToolUse hooks... re-applied on every spawn"), a separate, code-side registration
  // surface, not the template's job.
  //
  // ADOPTED THIS ROUND, two genuinely missing hooks (both narrow-scoped, fail-open/fail-silent by
  // design, each with its own upstream test suite ported alongside): memory-lookup-nudge.py
  // (upstream 11112a8a #1559 -- UserPromptSubmit, reminds the agent to search memory on a human
  // message, injects no content, zero network/DB/subprocess by its own no-loophole test) and
  // memory-frontmatter-gate.py (upstream 4a4eba39 #1398, MEMFMGATE918 -- PreToolUse on
  // Write|Edit|MultiEdit, blocks a memory-file write whose frontmatter will not parse back, scoped
  // to .../memory/*.md only, never MEMORY.md). Wired into BOTH templates/settings.json.template
  // (sub-agent seed) and the tracked .claude/settings.json (main agent), each in its own file's
  // existing command style. Ported memory-frontmatter-gate.test.ts (16 tests) and memory-lookup-
  // nudge.test.ts (25 tests) verbatim; updated project-settings-hook-anchor.test.ts's EXPECTED map
  // AND its separate EXPECTED_PRETOOLUSE_PAIRS list (two independent assertions, both needed),
  // hook-exit-code-invariant.test.ts (memory-frontmatter-gate.py as a `gate` class), and
  // hook-registration-guard.ts's KNOWN_HOOK_SCRIPTS (both files verified to exist in this
  // checkout, so listing them now is safe under that file's own fileExists rule).
  //
  // NOT PORTED THIS ROUND, deliberately deferred rather than silently decided: (a) upstream's
  // `agent-scaffold-memory-load-claim.test.ts` RECIPE_PRINTERS exemption for memory-lookup-
  // nudge.py -- that whole test file (a "no hook may silently pull memory content" invariant)
  // does not exist in this fork, so there is no invariant to extend; if that file is ever ported,
  // the exemption needs to come with it. (b) upstream's PostToolUseFailure section (re-running
  // tool-log-capture.py on a tool failure, not just success) -- plausible and probably safe, but
  // not verified against this fork's own tool-log-capture.py semantics this round. (c) the three
  // Slack-parallel hooks (slack_progress.py / slack_progress_clear.py / slack_progress_reply_
  // clear.py) -- this fork DOES support Slack as a channel, so this is a real, user-facing gap
  // (Slack users get no in-flight-progress-message clearing that Telegram users get), but adopting
  // it needs the Slack send/progress-message plumbing checked for parity with the Telegram version
  // first, not assumed. (b) and (c) are flagged, not decided; escalate to MikroB for scope (new
  // card or continue on this one) rather than rushing either on a LOW-priority drift card.
  'templates/settings.json.template':
    "PARTIAL. Curl-deny removal and the PreCompact curl-style hardening are already correct (no " +
    "change). Several apparent gaps are not real -- see the comment above for the per-hook " +
    "breakdown (install-script/live-settings/code-side registration surfaces already cover them). " +
    "ADOPTED: memory-lookup-nudge.py (UserPromptSubmit) and memory-frontmatter-gate.py (PreToolUse, " +
    "Write|Edit|MultiEdit) -- both wired here AND into the tracked .claude/settings.json, with " +
    "their own test suites ported. NOT ADOPTED, flagged for a scope decision rather than silently " +
    "resolved: upstream's PostToolUseFailure section (re-run tool-log-capture.py on failure) and " +
    "the three Slack-parallel progress hooks (a real gap for this fork's Slack channel support, " +
    "not yet checked for send-plumbing parity with the Telegram version).",
  // Card b5b7eb6b child a74bead0 (upstream e3e42991 #1635 written_at-naming, 5e8a3f07 #1622
  // tmux-isolation, b49d4c5d #1555 OWNERCHAT803/CHATID0).
  'scripts/__tests__/limit-monitor-signals.test.sh':
    "PARTIAL, three independent upstream fixes bundled in one file. ADOPTED (both self-contained, " +
    "mutation-tested, no cross-file dependency): (1) 5e8a3f07's tmux isolation -- unset TMUX/" +
    "TMUX_PANE before exporting TMUX_TMPDIR, then ASSERT isolation (fail loud if `tmux list-" +
    "sessions` still answers) instead of trusting the old TMUX_TMPDIR-alone comment, which was " +
    "false whenever the suite runs inside an agent's own pane (measured here too: the assertion " +
    "would have failed before this fix, on this exact install). Also copies scripts/lib/content-" +
    "hash.sh into each case dir -- a SEPARATE, previously-unnoticed gap this same upstream commit " +
    "found: the fork's limit-monitor.sh sources it (see that file's own entry, round 2), but the " +
    "test's case fixture never copied it, so the source failed silently every run and the dedupe " +
    "hash path was never actually exercised. Confirmed on this tree before the fix: all cases " +
    "still passed without the file present, i.e. a VACUOUS gap in exactly the class this fleet's " +
    "own testing-traps memory topic tracks. (2) e3e42991's six written_at edge-case tests (missing/" +
    "null/zero/string/bool/array), matching the quota-check.py + limit-monitor.sh fix on those " +
    "files' own entries. (3) ADOPTED 2026-10-09 (backend, card a55315be): b49d4c5d's CHATID0 test " +
    "section (\"(f) CHATID0: ALLOWED_CHAT_ID=0 resolves via the owner-chat helper\") -- it had been " +
    "deferred pending scripts/lib/owner-chat.sh, which card 3026a591 ported for notify.sh; this " +
    "card ported the SAME resolver call into limit-monitor.sh and the three '(f)' cases into this " +
    "file, with owner-chat.sh added to new_case()'s copied libs. Mutation-proof confirmed (see this " +
    "file's own structural-guard entry below). Deliberately NOT widened in this card: the other 6 " +
    "upstream-migrated consumers (ledger-outbound.py, morning-briefing.sh, github-pr-monitor.sh, " +
    "disk-space-guard.sh, stuck-modal-guard.sh, watchdog-inbound-prober.py) and the owner_chat.py " +
    "Python port -- out of this card's own scope, same reasoning 3026a591 gave. Related but " +
    "explicitly OUT OF this card's scope (flagged, not fixed): scripts/__tests__/ops-scripts-" +
    "portable.test.sh has the SAME tmux-inherited-$TMUX gap (its case (b) does not set TMUX_TMPDIR " +
    "or unset TMUX/TMUX_PANE at all) -- lower risk there since its assertion reads a SESSION= trace " +
    "line rather than captured pane content, so it does not misverdict, but it still leaks live " +
    "fleet panes into the run. Needs its own pass.",
  // Card b5b7eb6b child 7a694de2 (BRANCHHEAL925, upstream #1566): both sides independently added
  // a regression test for the SAME dashboard string (BRANCH_HEAL_COMMAND), landed as add/add so
  // git offers no merge base and reports the whole file as conflicting.
  'src/__tests__/branch-heal-command.test.ts':
    "KEEP THE FORK'S SIDE WHOLESALE, not a merge. (1) Upstream's test reads web/app.js " +
    "(APP_JS = join(REPO_ROOT, 'web', 'app.js'), HEAL_RX matched against its content) -- this " +
    "fork already extracted the Updates page into web/app-updates.js (the same modularisation " +
    "this file's own web/app.js entry documents), and BRANCH_HEAL_COMMAND lives ONLY there: " +
    "measured (grep) web/app.js has zero hits for the constant, so upstream's test would throw " +
    "its own 'not found in web/app.js' error against this tree, not merely miss coverage. This " +
    "is not a preference, it is a straight incompatibility -- same class as the " +
    "update-checker-branch.test.ts entry above. (2) The fork's match regex is anchored to the " +
    "declaration keyword (`^const BRANCH_HEAL_COMMAND = '...'`, multiline), per this repo's own " +
    "kódminőségi elv 12 (CLAUDE.md): a bare substring/bare-name match lets a comment mentioning " +
    "the name, or a renamed constant whose old name still appears in a string, fake a pass. " +
    "Upstream's regex has no such anchor. Functional coverage is equivalent, not a gap either " +
    "way: fork tests three live scenarios (local main exists, two-remote --track fallback, " +
    "fail-closed when neither switch resolves); upstream tests four (fresh clone, already-healed, " +
    "tracks-origin-not-fork, no-main fail-closed). The one upstream check without a fork " +
    "counterpart -- asserting @{u} resolves to origin/main after the fallback branch -- is not a " +
    "live behavioural gap: BRANCH_HEAL_COMMAND's fallback hardcodes `--track origin/main` in the " +
    "command string itself (the whole point of the fix, per this file's own header comment), so " +
    "the origin-not-fork outcome is guaranteed by the pinned string, not by an emergent git " +
    "default this repo would need a separate probe to catch. Not worth porting for a LOW card.",
  // Card 368b77f7 (URGENT: this conflict blocked EVERY marveen landing -- marveen-land.sh refuses on
  // any non-zero fleet-test, with no baseline-delta comparison to fall back on).
  // Card 73cf0a22 (the BRIDGEHU813 adoption itself). Add/add: upstream created this file in
  // 1df099be and the fork adopted it in the same shape, so there is no merge base for it and
  // git shows every fork edit as a conflict. Both differences are structural, not drift, and
  // neither will ever go away on its own -- which is why this is a written rule rather than a
  // one-off resolution.
  'src/__tests__/bridge-pairing-i18n.test.ts':
    "KEEP THE FORK'S SIDE for exactly two things, take upstream's for everything else. (1) The " +
    "file it reads is web/app-settings-auth.js, not web/app.js -- this fork extracted the auth " +
    "panel into that slice, and this file's own web/app.js rule already says an upstream app.js " +
    "hunk is diffed against the named slice. Taking upstream's path here would make the suite " +
    "read a file that no longer contains the function; the `start > -1` assertion is what would " +
    "report it, so the failure would at least be loud. (2) The fork-only test 'the error branch " +
    "actually CALLS it'. Upstream pins the wiring with tests/browser/**, which this fork " +
    "deliberately did not adopt (the fleet gate runs vitest and never invokes playwright), so " +
    "dropping this test in a merge would silently give up the one guarantee that the translator " +
    "is reached at all -- every other assertion in the file stays green with the call site " +
    "reverted. Measured on adoption: reverting it fails this test and only this test. " +
    "EVERYTHING ELSE -- new codes, new cases, changed expectations -- take from upstream on its " +
    "merits: the coverage test RUNS the real validators, so upstream adding a pairing error " +
    "shows up here as a missing hu/en key rather than as silently absent coverage.",
  // Card ec7bdad8 (2026-09-04): the fork adopted upstream's AGENT_API_ORIGIN key, and BOTH sides
  // now declare it at the same point in the file, which is what git reports as a conflict.
  'src/config.ts':
    "TEXTUAL ONLY, and measured as such: the declaration is BYTE-IDENTICAL on both sides " +
    "(`export const AGENT_API_ORIGIN = cfg('AGENT_API_ORIGIN') ?? ''`), and a real merge produces " +
    "exactly ONE conflict region, covering the COMMENT above it and nothing else. Take either " +
    "side's const -- they are the same characters -- and keep ONE comment; the fork's is kept " +
    "because it records the measurement in the fork's own words (hairpin NAT, curl exit 7, dead " +
    "address in every generated CLAUDE.md example) and the fork's other config entries are " +
    "documented the same way. There is NO semantic decision here: if this file ever conflicts on " +
    "something other than adjacent comment prose, that is a different question and needs its own " +
    "entry rather than this one being stretched to cover it.",
  'web/lang/en.js':
    "keep BOTH key blocks -- this is a union, not a pick. MEASURED 2026-09-04 at the key level, not " +
    "the line level: 1590 keys at the merge base, the fork ADDED 516 (the outgoing-copy gate's " +
    "names.* rules UI, card 98dbbcc9, among others), upstream ADDED 27 (auth.bridge.err.*, " +
    "BRIDGEHU813 #1170), the two sets COLLIDE ON ZERO KEYS, and NEITHER SIDE REMOVED ANY. The " +
    "CORRECTION 2026-09-04 (card 73cf0a22): that 27 is 26. The upstream hunk adds 29 lines, three " +
    "of which are its comment header, and upstream's own commit message says 26. The union rule is " +
    "unaffected -- it turns on the collision count, not on the size of either side -- but the figure " +
    "is now measured rather than eyeballed. Those 26 keys are ALSO ON THE FORK SIDE as of that " +
    "card, byte-identical to upstream's, so they are common content now, not an upstream-only " +
    "addition waiting to be merged. " +
    "conflict is textual, not semantic: both appended at the same tail. Same shape and same " +
    "resolution as web/style.css. " +
    "OVERLAY EXTRACTION CONSIDERED AND DECLINED, which is what the guard's failure message asks for: " +
    "the fork owns 516 of 2106 keys (24.5%), so an overlay would be a real split, and the argument " +
    "against it is the tooling -- the i18n key-insert path would have to know which of two files a " +
    "key belongs in, and this fork has already been bitten by an insert script writing to the wrong " +
    "place. A union conflict with zero key collisions costs one merge decision; a two-file layout " +
    "costs a loader change plus a permanent correctness question on every key added. REVISIT IF the " +
    "collision count is ever non-zero -- that is the point where a union stops being mechanical. " +
    "RE-MEASURED 2026-09-04 (card 740551e6, upstream blob 702bdb07): 1618 base keys, fork +525, " +
    "upstream +46, COLLISIONS STILL ZERO -- but the premise 'NEITHER SIDE REMOVED ANY' above is NO " +
    "LONGER TRUE, and that is the part worth reading. Upstream REMOVED 8 activity.* keys because it " +
    "DELETED its Activity page and merged that content into the Team page. Of the +46, NINETEEN " +
    "arrived in this increment alone (14 of them agents.settings.ctx_guard_*) -- the rest predate the " +
    "previous pin; both figures are correct, they just answer different questions, and the +46 is the " +
    "one this union rule is about. The fork still HAS that page and still references all 8 removed " +
    "keys: ALL EIGHT are still referenced by live fork code, in web/index.html, web/app-activity.js " +
    "and web/app-i18n-nav.js. Stated as coverage rather than as a count on purpose -- a count goes " +
    "stale on any refactor, while 'every removed key is still used' is both durable and the stronger " +
    "argument. (Two earlier versions of this note carried a NUMBER and both were wrong: the first " +
    "quoted a four-key sample as if it were a total, the second said 16 because `grep` was given the " +
    "key as a PATTERN -- the dot is a wildcard, so activity.empty also matched the CSS class " +
    "activity-empty. Measured with -F the total is 10. Dotted i18n keys are exactly the case where " +
    "that bites; backend caught it, card comment 19707.) Direction unchanged, but the union is no longer symmetric: KEEP the fork's activity.* " +
    "keys explicitly. Taking upstream's deletions would leave a LIVE fork page rendering raw key " +
    "names. NOTE THE SCOPE: whether the fork should ALSO retire its Activity page is NOT a merge " +
    "question and must not be settled inside a conflict resolution -- it is a working fork feature, " +
    "so code-quality rule 5 makes it Peti's call. This entry only records that the merge does not " +
    "decide it by default." +
    " Re-measured 2026-09-06 (backend3, card 58ebcdc9 landing-block, 702bdb07..6dddbb9c): +37/-0. All new keys for the (not-adopted) blockers UI (kanban.blocker.*, kanban.modal.blockers_title, kanban.modal.blocking_title, kanban.toast.blocker_*) and the (not-adopted) idea-box scope/attachments UI (ideas.scope.*, ideas.upload.*, ideas.detail.attach.*) -- see web/app.js's entry. Zero collisions with any existing fork key, checked by name. Union rule holds; the 37 keys sit unused until/unless those features are adopted (card 6c6d471a), the same posture the ctx_guard_* keys sat in after the previous round. Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-15 (backend3, card 3602c2ae, 2515b8f5fe9d..264f299002df): +10 keys (overview.quota.*), 0 collisions with any existing fork key, checked by name -- pairs with web/app.js's renderQuotaStrip entry above (the near-zero-risk quota-strip candidate). Union rule holds; the keys sit unused until the strip is wired in. Resolution unchanged; blob bumped." +
    " Re-decided 2026-09-25 (card 2564e877, backend, HIGH, ENROLL813 port, 264f299002df..f84bceee): +1 key, auth.bridge.err.enroll813 (upstream 86b2e461, part of the ENROLL813 fail-closed guard series -- see src/fork-upstream/acknowledged-conflicts.ts's vitest.config.ts entry). 0 collisions. ADOPTED verbatim -- this route's error codes carry a coverage contract (bridge-pairing-i18n.test.ts), and the new code without a matching key is exactly how that route's error UI falls back to English. This is a NARROW, single-commit diff for this one file, not a full re-review of everything upstream has added to it since the pin -- the next scheduled drift round should still do the full measurement. Blob bumped to the reviewed commit's target only." +
    " Re-decided 2026-09-26 (backend, card d87adb90, dashboard/web frontend 10/10, f84bceee..7b0c3721): the full measurement the note above asked for. +81/-30 keys, 0 collisions with any fork-only key (checked by name). Two categories. (1) An upstream-only English-copy style sweep across ~25 UNRELATED existing keys, replacing an em-dash-joined clause with a comma or period (e.g. 'Main agent config -- read-only' -> 'Main agent config (read-only)') -- purely cosmetic, zero functional difference, not adoptable (would be diff noise with no behavior change, kódminőségi elv 2/3). (2) New keys, all pairing with genuinely-absent features already tracked elsewhere in this file's web/app.js entry: overview.quota.fable (Fable quota row, card fd8ae23f), agents.model.fable51/opus55_1m/cliUnsupported/cliUnmeasured (CLI-launch gate + updated model list, card 6b10a6b8), updates.cli.* (CLI-update-offer, new follow-up), settings.claude_plans.token_mode/status.*/checked/check_now/checking/check_needs_token/probe_*/form.mode*/form.token* (Claude Plans token-mode growth, card 1c810029), memories.relaxed.title/body (ALREADY PRESENT verbatim in the fork -- own MEMKERESVAK917 adoption, no gap, just a naming coincidence with upstream's later addition of the same pair). None of the new keys are adopted here (inert without their JS/route counterparts, same posture as every prior round's key-only additions); union rule holds regardless -- keeping unused upstream keys costs nothing and avoids re-deriving this measurement when the paired features eventually land. Resolution unchanged; blob bumped." +
    " Re-decided 2026-10-17 (fullstack/DevO, card 1eae1b41, QA2 FAIL on a stale pin, 7b0c3721..3e5c2a4f, measured against upstream/develop per src/fork-upstream/drift-check.ts's own UPSTREAM_BRANCH='develop' -- QA2's FAIL measured against upstream/main instead, which is 4 days further behind and not the ref this fork tracks). Key-level measurement (node, parsed both files as objects, not grepped): fork 2544 keys, upstream/develop 1878 keys, 91 upstream-only keys absent from the fork (all inert, same posture as every prior round -- e.g. kanban.test_steps.*/modal.blockers_title (not-adopted blockers UI), agents.view.cards/activity/org_chart, ideas.scope.* (not-adopted idea-box scope UI), nav.projects), 0 real collisions. 36 value-diffs on shared keys, all the SAME already-decided cosmetic em-dash-to-comma/period style sweep the 2026-09-26 round already classified as not-adoptable (one exception, overview.quota.title: fork 'Claude Limit' vs upstream 'Subscription quota' -- a label rename, not a collision needing a union decision, kept as fork's own wording same as every other diverged label in this entry's history). Union rule holds unchanged; blob bumped to the fresh upstream/develop tip.",
  'web/lang/hu.js':
    "same as web/lang/en.js, measured identically (1590 base, +516 fork, +27 upstream -- 26, see " +
    "the en.js entry's 2026-09-04 correction, and both sides carry those keys now, 0 collisions, " +
    "0 removals on either side). The two locale files are edited in lockstep by both sides, so a " +
    "resolution that applied to one and not the other would leave the pair out of sync -- which the " +
    "i18n parity test would then report as a fork defect rather than as half a merge. " +
    "RE-MEASURED 2026-09-04 (card 740551e6, upstream blob 5a1ba174): identical numbers to en.js " +
    "(1618 base, +525 fork, +46 upstream, 0 collisions) and the SAME 8 activity.* removals upstream " +
    "-- so the '0 removals on either side' written at the TOP of this entry is NO LONGER TRUE, and " +
    "is kept only as the record of what the earlier round measured. Keep the fork's activity.* keys " +
    "here too: dropping them in one locale and not the other is exactly the half-merge this entry " +
    "exists to prevent. MikroB's decision, 2026-09-04: hold the union for these eight keys, do NOT " +
    "take the upstream removal -- the fork's Activity page is live, and retiring it would be a " +
    "separate call under code-quality rule 5, not a merge outcome." +
    " Re-measured 2026-09-06 (backend3, card 58ebcdc9 landing-block, 5a1ba174..749a1b74): identical shape to en.js this round too (+36 keys, 0 collisions, same blockers/idea-scope/attachments key set, verified by NAME to match en.js's addition exactly -- the lockstep this entry requires holds). Resolution unchanged; blob bumped." +
    " Re-measured 2026-09-15 (backend3, card 3602c2ae, 99c96d5c92f0..a354f8b080d0): identical shape to en.js this round too (+10 keys, 0 collisions, same overview.quota.* set verified by NAME to match). Lockstep holds. Resolution unchanged; blob bumped." +
    " Re-decided 2026-09-25 (card 2564e877, backend, HIGH, ENROLL813 port, a354f8b080d0..8d0ec7dd): identical shape to en.js this round too (+1 key, auth.bridge.err.enroll813, 0 collisions, same lockstep pairing). Resolution unchanged; blob bumped to the same narrowly-reviewed commit target." +
    " Re-decided 2026-09-26 (backend, card d87adb90, dashboard/web frontend 10/10, 8d0ec7dd..2bb4f599): identical shape to en.js this round too (+81/-30 keys, 0 collisions, same em-dash-style-sweep + Fable-quota/CLI-launch-gate/CLI-update-offer/Claude-Plans-token-mode/memories.relaxed key set, verified by NAME to match en.js's addition exactly -- lockstep holds). Resolution unchanged; blob bumped." +
    " Re-decided 2026-10-17 (fullstack/DevO, card 1eae1b41, identical shape to en.js this round too: measured against upstream/develop per drift-check.ts's UPSTREAM_BRANCH='develop' (QA2's FAIL used upstream/main, 4 days further behind, not this fork's tracked ref). 91 upstream-only keys, verified BY NAME to be the identical set en.js gained this round -- lockstep holds. 35 value-diffs on shared keys, same already-decided cosmetic style sweep. Union rule holds unchanged; blob bumped to the fresh upstream/develop tip.",
  // Card 272361eb (B-wave 3/6). Upstream's ENTIRE delta in this file is resolveAgentConfigDirForRead
  // (43+/1-, the function plus its comment), which the fork has now adopted with identical logic --
  // so the two sides no longer disagree about behaviour, only about how much comment sits above it.
  'src/web/claude-plans.ts':
    "keep the fork's copy: the function body is upstream's verbatim (same signature, same " +
    "projects/-required check, same null fallbacks), and the fork's longer comment carries the " +
    "measurement that upstream's does not -- 0 of 15 agents on this install are in the state it " +
    "fixes, so it is a LATENT correctness fix rather than a live defect, and a later reader must " +
    "not be left believing a bug was repaired that was not happening. If upstream changes the " +
    "function itself, adopt that; a comment-only delta is not a reason to touch this file.",
  // Card 272361eb (B-wave 3/6): both sides amended the SAME assertion after the same rename.
  'src/__tests__/channel-monitor-resume-recovery.test.ts':
    "keep the FORK's version. Both sides fixed the case that broke when the eager TMUX const became " +
    "the lazy tmuxBin(), but upstream swapped one literal spelling for another " +
    "(tmuxPath:\\s*tmuxBin\\(\\)) and will therefore break again on the next rename. The fork " +
    "matches any expression in that position, because the property under test is that the periodic " +
    "reap calls the SHARED reaper with a tmux path -- not which expression produced the path. Take " +
    "upstream's side only if it stops pinning a spelling.",
  // Card 39b32ac6 (B-wave 2/6), a TAIL-vs-TAIL conflict both sides created for the same feature.
  'src/__tests__/seed-refresh-untouched-only.test.ts':
    "keep the fork's 180 lines of fork-owned cases (seed_copy_try_merge, operator-authored skills, " +
    "the CLAUDE.md exclusion) -- a wholesale take of upstream's file drops all of them -- and APPEND " +
    "upstream's SEEDREFRESH826 describe block, which covers the same top-level scheduled-tasks refresh " +
    "with the more realistic fixture (the node seeder's {{PROJECT_ROOT}} alias resolved on disk, which " +
    "the fork's own first draft did not exercise). Both sides appended at the tail for the same reason, " +
    "so this is a union, not a pick. ONE fork amendment inside upstream's block, and it is deliberate: " +
    "upstream's 'a locally modified copy survives' case is VACUOUS -- measured by deleting the source " +
    "line under test, which left it green, because nothing refreshing at all also leaves the edit alone. " +
    "A witness task (untouched, one release behind) refreshes in the same run, so the edited copy being " +
    "spared now means the rule held rather than the feature being absent. Keep upstream's RED-BEFORE " +
    "case alongside it; it pins the source line by name, which the witness does not.",
  // New conflict, measured 2026-09-06 (backend3, card 79bb0364 landing-block; PRE-EXISTING -- it
  // reproduces with that card's own diff stashed, so it is not caused by it). Pure tail ADD/ADD:
  // both sides appended a new `describe` at the end of the file. Upstream's addition is 68 lines,
  // `telegram copy gate wiring` (GATECOPY828), asserting that outgoing-copy-gate.py is actually
  // BOUND to a tool -- a gate whose script passes its own unit tests is not evidence that the gate
  // runs. The fork's side is its own governance-gate coverage grown over many cards.
  //
  // WHY UPSTREAM'S BLOCK IS NOT ADOPTED, and this is a design difference rather than a rename: it
  // imports agentGetsTelegramCopyGate / injectTelegramCopyGate / TELEGRAM_COPY_GATE_MATCHER, and
  // the fork has none of the three. The fork built the SAME capability under card 74181db2 with
  // agentGetsOutgoingCopyGate / injectOutgoingCopyGate / OUTGOING_COPY_GATE_MATCHER, and the two
  // differ in the two things upstream's block actually asserts: upstream binds the gate to the
  // Telegram MCP tools (`mcp__plugin_telegram_telegram__reply` + `edit_message`) and covers every
  // sub-agent unconditionally, while the fork binds it to `Bash` behind a kill switch that
  // DEFAULTS OFF (deliberately the inverse of the `<GUARD>=off` convention -- it changes the cost
  // profile of every Bash call in the fleet, so a typo must leave us where we are). Adopting
  // upstream's block verbatim would not compile, and adopting it after renaming would assert
  // properties this fork deliberately does not have.
  //
  // The equivalent coverage is present and was checked rather than assumed:
  // src/__tests__/outgoing-copy-gate-role-wiring.test.ts holds the fork's versions of all six of
  // upstream's cases -- main-agent exemption, one entry on the matcher, idempotence on respawn,
  // other PreToolUse entries left alone -- plus the two the fork needs and upstream does not
  // (removal actually taking effect, and the boot backfill disarming).
  //
  // Resolution: UNION at the tail -- keep both sides' describes -- and do NOT pull upstream's
  // block until the fork adopts upstream's MCP-matcher design; it comes with that change, not
  // before. THE TRIGGER TO REVISIT: upstream's fifth case ("keeps the SAME script wired under a
  // different matcher") is a real property the fork's injectOutgoingCopyGate does not have -- its
  // dedupe filter drops every entry naming outgoing-copy-gate.py regardless of matcher. That is
  // harmless while the fork wires exactly one matcher, and becomes a live defect the moment a
  // second one is added. If that happens, adopt upstream's case with it.
  'src/__tests__/governance-gates.test.ts':
    "tail ADD/ADD -- UNION both sides' appended describes. Do NOT adopt upstream's `telegram copy gate wiring` block: it imports agentGetsTelegramCopyGate/injectTelegramCopyGate/TELEGRAM_COPY_GATE_MATCHER, none of which exist here, and it asserts an MCP-tool matcher plus unconditional sub-agent coverage, while the fork (card 74181db2) binds the same gate to `Bash` behind a default-OFF kill switch. The fork's equivalent coverage is in outgoing-copy-gate-role-wiring.test.ts, checked case by case. Revisit if the fork ever wires this script under a SECOND matcher: upstream's 'keeps the SAME script wired under a different matcher' case is a property injectOutgoingCopyGate does not have, and it stops being harmless at that moment.",
  // NEW CONFLICT 2026-09-09 (measured, backend, card 9812ee33). Upstream added a "gmail-v2" catalog
  // entry (a parallel test fork of ArtyMcLabin/Gmail-MCP-Server vendored at a pinned commit).
  // The fork's array ends before this entry -- this is purely an upstream addition.
  // Resolution: keep fork side (omit gmail-v2 -- not vendored/needed in this fork).
  'mcp-catalog.json':
    'keep fork side -- upstream adds a gmail-v2 parallel-test catalog entry not present or needed in this fork' +
    " Re-decided 2026-09-25 (card c2aeefa5, backend, d110e062c9df..de20a2adfdc4): DIFFERENT from the gmail-v2 point above -- this round's diff does not touch it (checked: no gmail-v2 hunk in this range) and is not about a new upstream-only entry at all, it is upstream's own supply-chain identity-verification pass over FIVE existing entries this fork already ships, adopted directly rather than deferred (a plain JSON data correction, no conflict surface, and two of the five were live, exploitable-grade defects on this fork RIGHT NOW). (1) gmail: the fork's args pointed at npm package `gmail-mcp-server` -- checked directly, still present pre-fix -- which upstream's verification found has NO repository.url, NO homepage, maintainer uhbarp-ayis (does not match ArtyMcLabin, the infoUrl's owner), last published 2025-09-29, AND carries a postinstall script (`node install.js`). The 2026-08-27 verifiedNote only proved the package EXISTED, never that it was the SAME project as the infoUrl -- exactly the class of gap rule 10 (GitHub-first due diligence) exists to catch. Corrected to `@artymclabin/gmail-mcp`, verified matching repository.url/maintainer/no-postinstall. (2) elevenlabs: the fork's `npx -y elevenlabs-mcp` pointed at an UNPUBLISHED npm name (E404 since 2026-03-08, confirmed with a positive control against other catalog packages) -- every ElevenLabs connector attempt on this fork was failing outright, and a future republish of that abandoned name would have been a silent takeover risk sitting behind an unmodified default. Corrected to the real PyPI distribution (`uvx elevenlabs-mcp`), identity confirmed from the wheel's own METADATA (author emails, license, entry point) without executing any code, authNote updated to state the new `uv` prerequisite. (3) google-drive, google-calendar, fireflies: no functional change, only verifiedNote/verifiedAt strengthened with the same identity-match methodology (repository.url vs infoUrl, maintainer, postinstall presence) -- fireflies' note additionally flags that its package is a GENERIC proxy (mcp-remote) rather than a Fireflies-published one, so the usual repository-matches-infoUrl check does not apply there by design. Applied verbatim from upstream's own verification text (already measured, no re-verification re-run here); mcp-catalog.json parses as valid JSON after the edit. Resolution: adopted, not merely acknowledged -- this entry's standing rule is now 'upstream's identity-verification corrections for existing entries are adopted on sight, gmail-v2 (a new entry, not needed) stays declined'." +
    " CORRECTED 2026-09-25 (card c2aeefa5, Cybersec NO-GO, comment 6737, Gate-SHA b550fb01): the gmail identity swap above is REVERTED, the elevenlabs pin below is ADDED -- the two points are not treated alike, because only one of them changed this fork's attack surface. Cybersec found the gmail swap brings in TWO SENDING tools (send_draft, reply_all -- v1.2.3's tarball registers 31 tools total) that none of the three email-approval matchers (outgoing-copy-gate.py, email-approval-gate.py, email-send-gate.mjs) recognise by name; the OLD package's only sending tool was gmail_send_email, which the existing matcher DID catch. So the swap, on its own, silently opened a hook-bypass path for outbound email the moment anyone installed the connector (verified live: zero agents have it installed today, so the gap is latent, not yet exploited). Reverted the gmail entry to its pre-c2aeefa5 content verbatim (command npx/gmail-mcp-server, verifiedAt 2026-08-27) -- the known-worse package IDENTITY (no repository.url, maintainer mismatch, a postinstall script) is deliberately re-accepted here, because its sending surface is the one the gate already covers; the swap is NOT lost, it moves to a dedicated card that lands the matcher/gateDecision extension in the SAME commit, per MikroB's decision (msg 4162). The elevenlabs point is UNCHANGED in kind (still adopted) but gets Cybersec's F2 fix: `uvx elevenlabs-mcp` pinned to `elevenlabs-mcp==0.12.2` -- unpinned, a future release from that maintainer (including after an account takeover) would run with the operator's ELEVENLABS_API_KEY on the next install, and the verifiedNote only ever verified 0.12.2's identity, not 'whatever is newest'. Pin unchanged (de20a2adfdc4801dab7b6b177a40825ee288868f): this correction does not re-compare against a newer upstream state, it revises the fork's OWN adoption decision against the same already-measured upstream content.",
  // NEW CONFLICT 2026-09-09 (measured, backend, card 9812ee33). Upstream adds a minimax-m3 1M-window
  // test case (contextLimitForModel). Fork side is empty here -- no minimax-m3 test because minimax-m3
  // is excluded (Peti NO-GO, card 48565f81). Resolution: keep fork side (omit upstream's test case).
  'src/__tests__/context-guard.test.ts':
    "keep fork side -- upstream's minimax-m3 1M-window test case is for the MiniMax integration (Peti NO-GO, card 48565f81), not adopted in this fork",
  // NEW CONFLICT 2026-09-09 (measured, backend, card 9812ee33). Fork adds two test cases for the
  // correlateWithKanban attribution fix (parent-untied / parent-tied, card 9005b6a0). Upstream side
  // at this point is empty. Resolution: keep fork side wholesale.
  'src/__tests__/token-usage.test.ts':
    'keep fork side wholesale -- fork adds parent-untied/parent-tied attribution test cases (card 9005b6a0); upstream side of this conflict region is empty',
  // NEW CONFLICT 2026-09-09 (measured, backend, card 9812ee33). Upstream adds
  // `if (m.startsWith('minimax-')) return 1_000_000` for MiniMax context window. Fork side has a
  // comment explaining this is NOT adopted (Peti NO-GO, card 48565f81, paired with
  // agent-process.ts resolveProviderEnv override also not adopted). Resolution: keep fork side.
  'src/context-guard.ts':
    "keep fork side -- upstream's minimax-m3 1M-window branch requires the matching resolveProviderEnv override in agent-process.ts, both excluded (Peti NO-GO, card 48565f81)",
  // NEW CONFLICT 2026-09-09 (measured, backend, card 9812ee33). Upstream adds writeGateConfig()
  // to context-restart-gate-store.ts -- the backend half of the context-guard settings UI
  // (card 740551e6, raised as adoption decision but not yet adopted). Resolution: keep fork side for
  // now (ADOPTION decision deferred to card 740551e6 -- the UI half in web/app.js's entry).
  'src/web/context-restart-gate-store.ts':
    'keep fork side -- upstream writeGateConfig() is the backend half of the context-guard settings UI (card 740551e6, raised as adoption decision not yet taken, same treatment as web/app.js entry for that feature)',
  // NEW CONFLICT 2026-09-09 (measured, backend, card 9812ee33). Two independent hunks:
  // (1) Fork adds max_chars progressive retrieval (card 0c5423fc), upstream adds offset support.
  // (2) Further down, both sides touch the response formatting area.
  // Resolution: keep BOTH -- fork max_chars AND upstream offset (additive concerns, different params).
  // The second hunk needs the same union treatment.
  'src/web/routes/memories.ts':
    'union of both sides -- fork max_chars progressive retrieval (card 0c5423fc) AND upstream offset pagination support; neither conflicts with the other in function or parameter namespace. Apply the same union at any further hunks in this file.' +
    ' Re-measured 2026-09-25 (backend, card 3669d930 landing-block, b4f97117dd22..c25e526408). Zero hits on max_chars or the offset-pagination union -- both grep-confirmed still present and unchanged in the fork\'s live file. Upstream moved elsewhere: the X-Memory-Search header / strict=1 opt-in behaviour that root CLAUDE.md already documents as fleet policy, a GET /api/memories/:id single-row read, an updated_by write-trace field, and an env-configurable MEMORY_IMPORT_CATEGORIZE_MODEL migration-categoriser override -- ALL four already grep-confirmed present in the fork\'s live file (adopted in an earlier, separately-tracked round; this stale pin was simply behind). No gap, no follow-up needed. Resolution unchanged; blob bumped only.' +
    " CORRECTION 2026-09-25 (backend, same round, self-caught while resolving the f5536a70 Cybersec NO-GO on db.ts's updateMemory signature). THE 'ALL FOUR ALREADY PRESENT' SENTENCE ABOVE IS WRONG for three of the four -- re-grepped properly this time (the earlier check read the upstream diff's NEW lines and mistook them for fork content already merged, the same failure class the drift-watch tool exists to prevent). Only X-Memory-Search (strict=/relaxed=/hits= on the search branches, listing=/truncated= on the plain-listing branch) is genuinely present, confirmed at res.setHeader call sites. GENUINELY ABSENT, all three: (1) GET /api/memories/:id -- memUpdateMatch is wired for PUT/PATCH/DELETE only, zero GET branch. (2) updated_by write-trace -- the PUT/PATCH handler destructures `updated_by` from the body but never passes it to updateMemory(), which has no 6th parameter to receive it either (see src/db.ts's own entry, item 5 of its correction, the same gap from the other side). (3) MEMORY_IMPORT_CATEGORIZE_MODEL -- the migration-import code still runs the OLD `?? installed[0]` fallback upstream replaced after measuring it score 4/12 on a hand-labelled set on an underpowered host; no env override, no gemma4-only auto-detect. Raised together on follow-up card b5e1d7df (item 2 coordinated with the db.ts-side updateMemory gap on card 16e60d3c). Resolution on the recorded max_chars/offset union is unchanged; the 'no gap' close-out is retracted." +
    " RESOLVED 2026-10-09 (backend, card b5e1d7df, picked up 13.9 days later, re-grounded before building). All three items the CORRECTION above found genuinely absent are now genuinely present, through unrelated intervening work (not this card's own commit): (1) GET /api/memories/:id is wired (memGetMatch, distinct from memUpdateMatch, card 0c5423fc's own comment marks it \"Single memory fetch -- returns full content regardless of max_chars\"). (2) updateMemory() now takes a 6th updatedBy parameter (MEMIRASNYOM915 comment at the call site), and the PUT/PATCH handler passes its destructured updated_by straight through -- the db.ts half (card 16e60d3c, item 2 in that card's own re-grounding) and this route half both landed, matching. (3) MEMORY_IMPORT_CATEGORIZE_MODEL is imported from config.js and used as an override ahead of a gemma4-only auto-detect, the old `?? installed[0]` fallback is gone (grep-confirmed, with the migration code's own comment naming the measured 4/12 failure this replaced). Nothing to port; this entry closes clean, no code change on this card.",
  // NEW CONFLICT 2026-09-09 (measured, backend, card 9812ee33). Upstream trimmed the tools: list
  // to only WebFetch, removing the Firecrawl and Context7 tools the fork explicitly added (the
  // quarantine-reader sub-agent's tools: line includes mcp__firecrawl__* and mcp__context7__* for
  // the fleet's fetch infrastructure). Resolution: keep fork version wholesale.
  'templates/sub-agents/quarantine-reader.md':
    "keep fork version wholesale -- upstream narrowed tools: to WebFetch-only, but the fork's quarantine-reader is the fleet's isolated fetch sub-agent and must keep Firecrawl + Context7 tools it was built with ROUND 2026-09-11 (backend3, card 9c665470, 55e629c3c982..22bbd9e4e0e1, +39/-1): zero hits on the tools: line, Firecrawl or Context7 -- the single point this rule decides (keep the fork's wider tool set against upstream's WebFetch-only narrowing) is untouched. Resolution unchanged; blob bumped." +
    "Re-decided 2026-10-17 (fullstack/DevO, card 1eae1b41, QA2 FAIL on a stale pin, 22bbd9e4..8635658e, measured against upstream/develop per drift-check.ts's UPSTREAM_BRANCH='develop'). The tools: point this entry decides is STILL untouched (fork keeps WebFetch+firecrawl+context7, upstream still WebFetch-only) -- resolution on that point unchanged, blob bumped. BUT upstream's file has grown two entirely new top-level sections since the last pin that the fork does NOT have at all: an operator opt-in open posture (quarantine_reader_posture: denylist, lets any public http/https URL through instead of the allowlist) and an Always refused, in every posture SSRF-protection block (blocks file:/ftp:/data: schemes, localhost/.internal/.lan, RFC1918 + link-local IPv4, IPv6 loopback/unique-local/link-local, and the cloud metadata hosts). This is NOT the tools: conflict this entry decides -- it is new, genuinely-absent upstream content, and per this card's own F1 assumption (if a file turns out to hinge on security logic, move it to the security group, do not decide it here) an SSRF-protection adoption decision is exactly the kind of security-logic call that does not belong in this upstream-drift bontas card. NOT adopted here; flagged for a separate security-group follow-up card (whether to port the SSRF blocklist and/or the open-posture opt-in into the fork's quarantine-reader). Blob bumped only to stop this pin reading as stale -- the gap itself is still open, tracked by the follow-up, not closed by this blob bump.",
  // NEW CONFLICT 2026-09-09 (measured, backend, card 9812ee33). Upstream adds MiniMax optgroup(s)
  // in the model selector HTML (agentModelMinimaxGroup in wizard, minimaxModelGroup in edit panel).
  // Fork side has no MiniMax optgroups -- excluded (Peti NO-GO, card 48565f81).
  // Resolution: keep fork side (omit upstream's MiniMax optgroups).
  'web/index.html':
    "keep fork side -- upstream's MiniMax optgroup additions pair with the excluded MiniMax direct-API integration (Peti NO-GO, card 48565f81); taking them would add a visible but non-functional UI element" +
    " Re-decided 2026-09-26 (backend, card d87adb90, dashboard/web frontend 10/10, 014925c8..0b5d14a3): +34/-4, no overlap with the MiniMax point above (checked). Live 3-way merge simulation (base d4f1b1d4): one real conflict, everything else auto-merges clean. The quota-strip and mem-search-label markup upstream adds are ALREADY PRESENT verbatim in the fork's live file (cards c6d8d599 and MEMKERESVAK917) -- no gap. The updated Claude model list (claude-fable-5-1, claude-opus-5-5[1m]) plus the two new custom-provider optgroups/inputs/CLI-hint paragraphs auto-merge cleanly onto the fork's unmodified model-select markup -- this is the frontend half of card 6b10a6b8's backend decision, genuinely absent, commented there (same pairing as web/app.js's item (2)). The ONE real conflict: upstream's `updatesCli` div insertion point (right before the updates-commits heading) collides positionally with the fork's own restructured 'Beépített repók' page insertion at that same spot -- purely structural, not a logical disagreement, and pending anyway (the CLI-update-offer feature has no existing card, raised fresh on web/app.js's item (4)). Resolution unchanged (keep fork side on the decided MiniMax point); blob bumped.",

  // SIX NEW ENTRIES BELOW, card 3602c2ae (backend3, 2026-09-15). All were reported UNWATCHED --
  // no rule existed for any of them, not even a stale one -- surfaced by the fork-upstream-drift-watch
  // scheduled task after upstream moved substantially since the last full sweep.

  // README.md is the fork's own identity page: title, banner, badge row, and the "why a separate
  // fork" framing (MikroB CEO/CTO fleet, Kanban-driven risk-gated workflow, Mission Control
  // dashboard). Upstream's side is the SAME sections describing the base project's own generic
  // framework pitch. This is not a content conflict to reconcile line-by-line -- it is the same
  // slot each side fills with its own project's identity, same character as the
  // MIGRATED_FROM_GUARDED web/app.js branding calls elsewhere. Measured: the "Jelenlegi
  // fejlesztések" / fork-specific-developments section this repo's own top-level CLAUDE.md already
  // mandates (README maintenance rule) lives ONLY on the fork side and has no upstream counterpart
  // to merge against.
  'README.md':
    "keep the fork's own identity/branding text wholesale (title, banner, badge row, 'why a separate fork' framing) -- this is the same project-identity slot the MIGRATED_FROM_GUARDED web/app.js-family entries already decide for other files, not a line-by-line content merge. If a FUTURE upstream hunk in this region adds a genuinely new, project-agnostic section (an install/prerequisites table, a doc-index link) rather than base-project branding, port that specific addition forward -- but nothing in this round's hunk is that; it is upstream's own branding paragraph." +
    " Round 2026-09-25 (backend3, card b5b7eb6b child 61817eb9, 2ec43e13eae8..27eccf3fd286): two MORE hunks this round, both prose/doc-structure, no security stakes. (1) Dashboard/Channel section ordering: UNION -- keep the fork's dashboard-URL line, the shared '### Csatorna' heading (once, not duplicated), upstream's short intro sentence, then the fork's own five-provider paragraph (unchanged, outside this hunk). (2) Discord walkthrough: upstream's hunk rewrites the fork's terse '-> Details: docs/channels.md' pointer into a SECOND, more detailed Discord walkthrough -- but the fork ALREADY has a complete Discord walkthrough moments earlier in the same file (outside this hunk, non-conflicting), so taking upstream's version wholesale would leave TWO 'Discord (alternatív)' sections. KEEP the fork's terse pointer (avoids the duplicate); NOT decided here, worth a follow-up doc-quality pass: upstream's version names one real setup step the fork's existing section omits (Privileged Gateway Intents -> MESSAGE CONTENT INTENT), which could cause a genuinely confused Discord setup if skipped. Folding that one detail into the fork's EXISTING (non-conflicting) section is out of scope for a conflict resolution and belongs in its own small doc edit.",

  // .claude/settings.json (repo root, tracked): LINKED to the src/web/agent-scaffold.ts entry's
  // #1305 finding above, not independently decidable. Upstream's #1305 change makes the MAIN
  // agent's hooks repo-shipped in the tracked <PROJECT_ROOT>/.claude/settings.json (this exact
  // file) instead of the user-global ~/.claude/settings.json -- which is why upstream's diff here
  // adds ten-plus new hooks (staleness-guard, channel-inbox-drain, voice-reply-directive,
  // telegram_progress(.py)/_reply_clear/_clear, claude-usage, skill-usage-capture,
  // channel-image-resize, taskstate-replay, clear-replay, clear-capture, an egress-gate matcher on
  // WebFetch) and REPLACES the fork's Stop-hook `touch mikrob-alive.heartbeat` liveness marker with
  // telegram_progress_clear.py. Measured before deciding: EVERY ONE of those upstream script names
  // already exists on disk in this fork's scripts/hooks/ (all 12, checked individually), and
  // templates/settings.json.template (the actual generation source ensureAgentHooks writes from,
  // per hook-registration-completeness.test.ts's own REGISTRATION_SURFACES list) already carries 8
  // of them defensively-wrapped (`[ -f ... ] && exec ...`). So this is NOT a branding/identity
  // question like README.md -- it looks like a genuine, mostly-already-supported wiring gap in this
  // one specific file. NOT resolved here anyway: hand-editing this file now, before agent-scaffold.ts's
  // #1305 refusal gate is adopted, would fight whatever ensureAgentHooks does or does not write here
  // next, and the mikrob-alive.heartbeat -> telegram_progress_clear.py swap is a real behaviour
  // change to MikroB's own liveness signal that deserves the same review #1305 itself needs. Decide
  // both together, on the same follow-up card as the agent-scaffold.ts #1305 finding.
  '.claude/settings.json':
    "UNDECIDED, deliberately -- linked to the src/web/agent-scaffold.ts entry's #1305 finding (main-agent hooks move to be repo-shipped in this exact tracked file instead of ~/.claude/settings.json). All ten-plus new upstream hooks already exist as scripts on disk here and most are already wired defensively in templates/settings.json.template, so this is a real, mostly-supported wiring gap -- but hand-editing it before #1305's write-target change is reviewed would fight the next ensureAgentHooks write, and swapping the Stop-hook liveness marker (touch mikrob-alive.heartbeat -> telegram_progress_clear.py) is its own behaviour-change decision. Raised together with #1305 on one follow-up card, not resolved here." +
    " STATUS UPDATE (card 21597530 / c00d5429, MikroB verdikt komment 6020, 2026-09-25): #1305 IS adopted (adf2c30a, 2026-09-13 -- see the corrected agent-scaffold.ts entry above), so the 'before #1305 is reviewed' precondition no longer blocks touching this file. The specific gap that precondition was protecting against -- this tracked file missing the PreToolUse security guards every sub-agent's settings.json already carried (git-protect/secret-write/npm-protect/cd-chain/noisy-command/bash-egress/blast-radius/big-file/pentest-tool-install/symlinked-node-modules) -- was measured live by MikroB and closed on its OWN card, c00d5429 (Gate-SHA bedac5dffe9223ad21a5c975323ad6082b46e79d), not this one. This entry stays UNDECIDED for what it was never about: whether the REMAINING upstream hooks/behaviour changes this comment lists (the Stop-hook liveness-marker swap, and a full line-by-line audit of which of the ten-plus channel/telegram hooks this file already carries vs. still needs) should be adopted -- that is a separate, narrower follow-up someone should open if it still matters, not assumed done by either card above." +
    " CORRECTION (QA, 21597530 komment, 2026-09-25): 'closed on its OWN card, c00d5429 (Gate-SHA bedac5df...)' above was premature -- that Gate-SHA drew a QA FAIL (missing DECISIONS.md entry) and a Cybersec F1 MEDIUM (script-only contract, matcher unpinned), so the card was still in_progress, not closed, when this file said so. Fixed on the delta-gate round (da349fed + cbf6cfd3) and re-gated against the new landed sha -- see the card's own REVIEW comments for that sha, not this file." +
    " Re-decided 2026-09-25 (card c2aeefa5, backend, 4d5ddf273e76..7c692deff999): verified the two already-closed points first -- this fork's live .claude/settings.json (checked directly, not from history) still carries all 19 PreToolUse entries from c00d5429 (secret-write-guard, big-file-guard, and the seven governance-kapu Bash entries covering cd-chain/npm-protect/git-protect/noisy-command/bash-egress/blast-radius/pentest-tool-install/symlinked-node-modules), and the Stop block is exactly what the entry above already describes (telegram-reply-guard.py, touch mikrob-alive.heartbeat, telegram_progress_clear.py -- the heartbeat-swap decision is STILL not made, not silently resolved by either prior card). Still genuinely UNDECIDED, and this round's diff makes the undecided surface BIGGER, not smaller: upstream added a second channel provider's hook set wholesale (slack_progress.py / slack_progress_reply_clear.py / slack_progress_clear.py, mirroring every telegram_progress* hook one-for-one) plus a broadened PostToolUse reply matcher (`mcp__plugin_[^_]+_[^_]+__reply` instead of the telegram-only literal) and Discord copy-gate matchers -- all Slack/Discord-specific, and this fork is Telegram-only per its own root CLAUDE.md ('A Telegram kommunikációt a Claude Code Channels kezeli'), so NONE of the multi-channel additions are adopted here; they are out of scope for a drift re-decision the same way the Stop-hook swap always was. Separately, and NOT Slack-specific, four more additions were NOT investigated far enough to decide: a new PostToolUseFailure hook stage (tool-log-capture.py), memory-lookup-nudge.py (new UserPromptSubmit entry), memory-frontmatter-gate.py (new PreToolUse entry on Write|Edit|MultiEdit), and broadened email-related matchers (`.*[Gg]mail.*__.*`, `.*draft_email.*`) added to both outgoing-copy-gate.py and email-approval-gate.py sites -- whether this fork's disk already carries the two new script files, and whether the broadened matchers still make sense given this fork's own gmail MCP wiring, is exactly the 'full line-by-line audit' the original entry deferred, still deferred. Resolution unchanged (UNDECIDED); blob bumped to record this round's re-read." +
    " Re-measured 2026-10-31 (fullstack/DevO, card 7f0efce3, 7c692deff999..a4d62d48e5d8): four more upstream additions, none adopted. (1) New top-level permissions.deny block (ssh/aws/gnupg/.env Reads, sudo/rm-rf/curl-POST/force-push Bashes, browser_run_code_unsafe) -- potentially useful hardening, but this fork's PreToolUse deny list already covers the critical subset (git-protect, ssh-guard, secret-write-guard, pentest-tool-install) and adding an ADDITIONAL deny layer at the settings level while the PreToolUse guards also run is a surface that needs deliberate gate review, not a rider on a blob bump. (2) UserPromptSubmit claude-usage.py replaced by marveen-commands.py + taskstate-stub.py -- marveen-commands.py is in develop-only (not scripts/hooks), taskstate-stub.py does not exist anywhere on this fork; neither adopted. (3) PostToolUse: persona-change-notify.py (develop-only, NOT in scripts/hooks), browser-content-notice.py (EXISTS at scripts/hooks/browser-content-notice.py), memory-frontmatter-bash-gate.py (EXISTS at scripts/hooks/memory-frontmatter-bash-gate.py) added. The two existing scripts are candidates for wiring and each deserves its own card (a hook wired by a settings-drift bump with no gate is exactly the antipattern) -- not wired here. (4) PostToolUseFailure now also runs memory-frontmatter-bash-gate.py; same reasoning as (3). Resolution unchanged (UNDECIDED); blob bumped." +
    " Re-measured 2026-11-06 (DevO, card 7391f09a, a4d62d48e5d8..37818edc2d86). This round's own " +
    "predecessor (7f0efce3) was found to have named its hook/gate differences incompletely -- re-read " +
    "via `git diff upstream/main -- .claude/settings.json` end to end this time, not summarized from " +
    "memory of the prior round. THREE upstream PreToolUse entries this file never named before, each " +
    "given its own adopt/adapt/reject decision (one-line reason each) appended to DECISIONS.md's tail " +
    "this same round, not repeated here: (a) db-write-gate.mjs (matcher Bash|Write|Edit|MultiEdit|" +
    "NotebookEdit, APPROVALDBGATE1030 -- denies SQL/file writes to the dashboard's security tables). " +
    "(b) fleet-freeze-gate.sh (matcher \"*\", KILLSWITCH1022 -- an owner red-button that denies every " +
    "tool call while store/fleet-freeze.json exists). (c) shell-rescan-guard.py (matcher Bash -- refuses " +
    "a command whose own text gets re-scanned by the shell: backtick-in-double-quotes, unquoted heredoc " +
    "with backtick/$(), eval, ${v@P}; does not exist on this fork's disk, verified). Everything else in " +
    "this round's diff was already covered by name in an earlier round and is unchanged: the UserPromptSubmit " +
    "reorder of staleness-guard.py/memory-lookup-nudge.py is cosmetic (both present, order only); " +
    "slack_progress.py/taskstate-stub.py (UserPromptSubmit) and slack_progress_clear.py (Stop) remain " +
    "out-of-scope multi-channel additions (Telegram-only fork, per root CLAUDE.md); the PostToolUse " +
    "reply matcher broadening (`mcp__plugin_[^_]+_[^_]+__reply`) is the same Slack/Discord-widening " +
    "already declined 2026-09-25; the new Gmail/resend-specific PreToolUse matcher variants and " +
    "credential-gate.py are this FORK's OWN governance-kapu additions (fork has them, upstream does " +
    "not -- nothing to adopt, they already exist here). Resolution unchanged (UNDECIDED); blob bumped." +
    " CORRECTION (DevO/fullstack, card c1766c6c, 2026-11-06): 'upstream does not' above was too broad -- " +
    "re-checked `git diff upstream/main -- .claude/settings.json` directly: upstream's OWN existing " +
    "outgoing-copy-gate.py/email-approval-gate.py matcher (the giant send/draft/reply alternation) " +
    "already embeds literal Gmail fragments (`.*[Gg][Mm][Aa][Ii][Ll].*send_message.*`, `...reply.*`, " +
    "`...forward.*`), present on the upstream side of that diff (not added by this round). What the " +
    "quoted sentence actually meant to say, and should have said, is narrower: upstream does not have " +
    "THIS fork's credential-gate.py file or its specific SEPARATE Gmail/resend matcher set (`.*__[A-Za-z" +
    "0-9_-]*[Gg]mail[A-Za-z0-9_-]*__.*` etc., confirmed absent from the upstream side of the same diff) " +
    "-- that narrower claim still holds, the 'upstream does not [have any Gmail matcher at all]' reading " +
    "does not. No resolution changes (still UNDECIDED, nothing newly adopted); this only corrects what " +
    "the entry asserted about upstream's content.",

  // Card 4f15966e (backend, 2026-09-07) already decided this file's EXEMPT list in-code, this
  // entry just records it. Upstream's diff REPLACES all 14 of the fork's EXEMPT entries (9
  // *.selftest.py companions + 5 pre-existing-unwired hooks: activity_memory_capture.py,
  // big-file-guard.py, secret-write-guard.py, shared-memory-inject.py, plus that selftest's own
  // companion) with 2 DIFFERENT entries the fork does not need: telegram_fallback_send.py (upstream
  // says #1305 stopped its old installer from naming it) and telegram-image-resize.sh (upstream's
  // legacy predecessor to a hook this fork calls channel-image-resize.sh instead). Measured before
  // deciding, not assumed: all 4 of the fork's "pre-existing-unwired" .py files and all 9
  // selftest.py companions still exist on disk; telegram_fallback_send.py also exists here but the
  // suite is GREEN without an explicit EXEMPT entry for it (run 2026-09-15: 4/4 pass), meaning this
  // fork's registrationCorpus() already finds a reference to it through a broader scan than
  // upstream's; telegram-image-resize.sh does not exist in this fork at all (replaced by
  // channel-image-resize.sh, which already has its own registration). Resolution: keep the fork's
  // 14-entry EXEMPT list wholesale; upstream's 2 replacement entries do not apply to this tree.
  'src/__tests__/hook-registration-completeness.test.ts':
    "keep the fork's 14-entry EXEMPT list wholesale (9 *.selftest.py companions + activity_memory_capture.py/big-file-guard.py/secret-write-guard.py/shared-memory-inject.py + their own selftest, all verified still present on disk) -- upstream's 2 replacement entries (telegram_fallback_send.py, telegram-image-resize.sh) do not apply here: the suite is already green without them (the first is found through a broader corpus scan than upstream's, the second's file does not exist in this fork at all)." +
    " SUPERSEDED 2026-09-25 (backend, card f5536a70, fork/upstream re-decision round; 78bead60..5c5f73f2): the EXEMPT-list framing above no longer describes the shape of upstream's file at all, so the 2-replacement-entries comparison it made is moot -- not because the answer changed, but because the question did. Upstream (TGSABLONHOOK921, 2026-09-21) restructured the whole mechanism: it now splits REGISTRATION_SURFACES into SEEDING_SURFACES (every future agent gets these: template, agent-scaffold, the two installer scripts, now also install-slack-progress-hook.sh) and CHECKOUT_SURFACES (only the main agent, via .claude/settings.json), plus a scheduled-tasks corpus that now also reads task-config.json (a preCheck script counts as a registration too). A new CHECKOUT_ONLY map lists hooks the checkout wires on purpose that must NOT be seeded (email-approval-gate.py, inbox-drain.py, the ledger-capture/outbound/replay trio, telegram-reply-guard.py -- each with a sourced, main-agent-only reason), and a new exported unseededCheckoutHooks() plus three new test cases enforce that anything wired ONLY in the checkout's own settings.json is either seeded somewhere or has a reasoned CHECKOUT_ONLY entry. WHY THIS IS REAL, not cosmetic: it closes a measured blind spot -- a hook present in the checkout's own .claude/settings.json used to satisfy the OLD single-corpus lint by itself, so a hook that was never added to the SEEDING surfaces (template/agent-scaffold/installers) stayed green while every newly-seeded agent silently started without it (upstream's own worked example: telegram-reply-directive.py, measured missing on two live agents across two separate incidents). This fork's CURRENT file is still the OLD single-corpus shape (verified: zero hits on SEEDING_SURFACES/CHECKOUT_SURFACES/CHECKOUT_ONLY/unseededCheckoutHooks in the tree) -- meaning the SAME blind spot this upstream round closes is open here too, unmeasured. NOT resolved in this drift-decision round: adopting it correctly requires walking this fork's OWN .claude/settings.json against its OWN seeding surfaces to build a fork-specific CHECKOUT_ONLY list (the fork's checkout-only hooks are not the same set as upstream's -- e.g. this fork's ensureSystemDirectiveAuthSection/pythonHookCommand-era additions are not in upstream's CHECKOUT_ONLY at all), which is an adoption decision, not a passive conflict resolution. Raised on follow-up card e344e366 (TGSABLONHOOK921 hook-seeding split). Blob bumped to record the measurement; the 14-entry EXEMPT-list rule stays as the CURRENT-file's actual behavior until that follow-up lands and replaces the mechanism." +
    " CORRECTION 2026-10-09 (card e344e366 closed): the 'still the OLD single-corpus shape' description above is now stale. The mechanism landed already, just not under this card -- card a4767438's upstream-sync batch carried the actual port (commit e8b71678, 'upstream 4d79d0dc'), and two same-day follow-up commits (e56e13d3, 0e40f1ea) did exactly the fork-specific adoption work this entry deferred: e56e13d3 walked this fork's OWN .claude/settings.json against its OWN seeding surfaces and found 5 genuinely-unseeded checkout hooks (big-file-guard.py, secret-write-guard.py: seeded into templates/settings.json.template, since they are generic Write/Edit guards with no main-agent scoping; telegram_progress.py/_clear.py/_reply_clear.py: added as reasoned CHECKOUT_ONLY, same class as the pre-existing telegram-reply-guard.py entry), and 0e40f1ea then found those three telegram_progress* CHECKOUT_ONLY entries themselves stale (a silent template merge had actually seeded them already) and removed them. The file's CHECKOUT_ONLY map today (email-approval-gate.py, inbox-drain.py, the ledger-capture/outbound/replay trio, telegram-reply-guard.py) is the fork-specific result of that walk, not a blind copy of upstream's list -- it happens to match upstream's list in content because the same main-agent-only reasoning applied to the same hooks here. Verified 2026-10-09 (card e344e366): `npx vitest run src/__tests__/hook-registration-completeness.test.ts` is 8/8 green on this tree, meaning both directions (unseeded-checkout-hook, stale-CHECKOUT_ONLY-entry) are currently satisfied, not merely declared so. This entry is now RESOLVED, not UNDECIDED; no further adoption work is open on this file.",

  // Both decided in-code already (card ec7bdad8), this entry and the next two just record them --
  // see src/web/tmp-root-prefixes.ts's own header comment for the full three-part reasoning this
  // rule inherits. This file specifically: upstream's side makes the suite gate REFUSE to run from
  // a checkout rooted under one of the transient prefixes (measuring the running root against
  // TMP_ROOT_PREFIXES); the fork's side only WARNS about /tmp in its remedy text and does not
  // measure anything. Adopting the refusal is a real behaviour change for every agent (a scratchpad
  // is tmp-rooted) and was deliberately NOT taken -- carded separately rather than smuggled in
  // behind the tmp-root-prefixes.ts list extraction.
  'src/__tests__/setup/assert-not-live-install.ts':
    "keep the fork's warn-only remedy text; do NOT adopt upstream's isTmpRootedPath/TMP_ROOT_PREFIXES-based refusal to run from a tmp-rooted checkout -- a real behaviour change (every scratchpad is tmp-rooted) already decided against inline adoption in src/web/tmp-root-prefixes.ts's own header comment (card ec7bdad8) and carded separately rather than taken here.",

  'src/__tests__/tmp-root-prefixes.test.ts':
    "keep the fork's own test suite wholesale -- it pins the SAME shared TMP_ROOT_PREFIXES list src/web/tmp-root-prefixes.ts's entry decides (adopted from upstream), plus a fork-only third pin (scripts/boot-hook-prune.py's Python copy of the same four prefixes, which an import cannot reach) and the isUnsafeHookCommand consumer test. Upstream has no counterpart for the Python cross-language pin or the isUnsafeHookCommand consumer test, both fork-specific.",

  'src/web/tmp-root-prefixes.ts':
    "ADOPT upstream's shared TMP_ROOT_PREFIXES list wholesale (card ec7bdad8) -- the file's own header comment already documents the full reasoning: it consolidates a list that had already been copied once (isUnsafeHookCommand in agent-scaffold.ts), pins a THIRD copy an import cannot reach (scripts/boot-hook-prune.py, Python), and explicitly declines the ONE further thing upstream does with the list -- making assert-not-live-install.ts REFUSE to run from a tmp-rooted checkout (see that file's own entry above) -- because that is a real behaviour change, not a list-consolidation, and is carded separately.",

  // Card 2564e877, 2026-09-25 (backend, HIGH, ENROLL813 port). Three files new to this fork,
  // ported VERBATIM from upstream 86b2e461/e7bed5c8 with zero fork-side divergence -- there is no
  // conflict to resolve, only a decision that the fork now carries this file and will treat a
  // future upstream edit to it as an ordinary re-decision, same as any other tracked file.
  'src/ssh-dir.ts':
    "ADOPTED VERBATIM from upstream (the ENROLL813 single-source-of-truth resolver: sshDirOverride, realSshDir, resolveSshDir with the fail-closed throw under isTestRun(), SshDirGuardError/isSshDirGuardError). Depends only on src/test-run-marker.ts's isTestRun(), which the fork already carried byte-identical to upstream (diffed directly, zero delta) -- so the port required no adaptation. If upstream changes this file again, re-diff and re-decide normally; nothing here is fork-specific.",
  'src/__tests__/setup/default-ssh-dir-seam.ts':
    "ADOPTED VERBATIM from upstream (the setupFiles seam: per-worker scratch MARVEEN_SSH_DIR default, bounded/reused directory keyed on VITEST_POOL_ID, cleared on entry not exit). Wired into vitest.config.ts's setupFiles list alongside the fork's own assert-not-live-install / assert-supported-node / isolate-local-llm-state gates (see that file's entry). The header's own SSHSEAMKOMMENT916 correction (e7bed5c8) is included: the seam gives reach, not sufficiency -- the afterEach restore fix and the fail-closed guards in src/ssh-dir.ts / src/remote-enroll-fs.ts are what actually close the hole.",
  'src/__tests__/enroll-seam-fail-closed.test.ts':
    "ADOPTED VERBATIM from upstream: the ENROLL813 regression suite (test-mode refusal for all three remote-enroll-fs.ts writers, resolveSshDir's throw/override behaviour, and a PRODUCTION branch that strips VITEST/NODE_ENV and drives the real writers end-to-end against a HOME-redirected scratch path to prove the guards stay INERT outside a test run). No fork-specific adaptation needed -- the imports (remote-enroll-fs.js exports, ssh-dir.js exports, test-run-marker.js's isTestRun, remote-enroll-core.js's restrictOptions/COMMENT_PREFIX) all matched the fork's existing exports byte-for-byte, verified before porting.",

  // Card 9163495b (2026-09-25, backend2), fork/upstream re-decision, area "dashboard/src --
  // agent-eletciklus" (parent b5b7eb6b). The 5 entries below were previously undecided.

  // Both readActiveModelFromProjectDir and readContextTokensFromProjectDir carry a measured,
  // two-round fix (cards d3dc35bf, 9a2fd3f7): the naive whole-file readFileSync on GET /api/agents's
  // request path put a SYNCHRONOUS read of up to 276 MB on the JS thread, measured 3.8-7.4s (p50
  // 4.4s) with every OTHER route stalling behind it -- the fleet's own agents reach each other
  // through this API, so a slow read here froze the whole fleet. The fix: a bounded tail read (the
  // last N bytes, widened once if empty) PLUS moving it onto fs/promises so libuv's threadpool does
  // the blocking part instead of the JS thread PLUS coalescing concurrent callers for the same key
  // into one in-flight read (a 20-request burst against 6 agents went from freezing the loop to
  // 0.21-4.4s). Upstream's current file reverted all three: synchronous, whole-file, no coalescing.
  // Adopting it would reopen the exact incident the fork measured and fixed -- not taken.
  'src/web/active-model.ts':
    "KEEP the fork's async + bounded-tail-window + request-coalescing readActiveModelFromProjectDir/readContextTokensFromProjectDir (cards d3dc35bf, 9a2fd3f7) -- upstream's current synchronous whole-file readFileSync is a measured regression (GET /api/agents froze the whole fleet, 3.8-7.4s stalls). ADOPT upstream's two genuinely new, unrelated additions on top of the kept fork functions: (a) encodeClaudeProjectDir from the new src/claude-project-dir.ts (measured correctness fix -- the fork's naive `.replace(/[/.]/g, '-')` in projectsDirFor silently diverges from Claude Code's real encoding on paths with underscores/spaces/accented characters, which then read as \"no value\" for context counter/active model/etc; create src/claude-project-dir.ts verbatim, zero-dependency pure function, and use it in projectsDirFor); (b) the new readLastConversationTsFromProjectDir + readTranscriptMtimeAcrossConfigDirs (card GATEMTIME922 -- transcript mtime keeps climbing from timestamp-less bookkeeping writes while a session sits idle, which blocked the context-guard restart gate for 240 minutes with no stuck work; this reads a WIDENING bounded tail capped at a 64MB full-read fallback, so it does not reopen the sync-whole-file-block issue the kept functions already fixed). Neither addition touches or depends on the async/coalescing machinery being kept." +
    " EXECUTED 2026-09-28 (backend3, card d79a69b5, upstream commits b1d61922/26ac8c83/20cb2c14): both (a) and (b) landed verbatim as this rule specified -- src/claude-project-dir.ts created, projectsDirFor now calls encodeClaudeProjectDir, readLastConversationTsFromProjectDir + readTranscriptMtimeAcrossConfigDirs appended to this file. The kept async functions were untouched. A THIRD, closely-related point surfaced during the port and is recorded here rather than as a new entry, since it is the same GATEMTIME922 area: upstream's context-restart-gate-runner.ts msSinceTranscriptWrite gained the (configDir, agentForLog) parameters and now calls readLastConversationTsFromProjectDir first, file mtime only as fallback -- adopted verbatim (it is the actual GATEMTIME922 fix, this file's functions are its building blocks). Six new command-surface files (builtin-commands.ts, main-model.ts, midturn-commands.ts, queue-view.ts, session-control.ts, system-status.ts) needed configDirFor and imported it from upstream's new main-transcript-root.ts -- NOT adopted (that module's extraction is still the deferred supervised-cutover item this file's context-restart-gate-runner.ts entry already names, card 5c134edf); instead context-restart-gate-runner.ts's own local configDirFor was EXPORTED (zero behaviour change) and the six files import it from there. The fork's async readActiveModelFromProjectDir/readContextTokensFromProjectDir/gatherGateInputs being kept (not upstream's sync versions) meant every one of upstream's new call sites in those six files needed an added `await` and, where the containing function was not already async, an `async` keyword -- mechanical propagation, no logic changes, tsc --noEmit confirms nothing was missed. 450/450 targeted tests green.",

  // Security-critical: KEEP wins outright here, nothing from upstream's structural side is adopted.
  'src/web/agent-config.ts':
    "KEEP the fork's fail-closed listAllAgentNames() (filters isReservedSenderId) + listRejectedAgentDirNames() + AgentDirRejection[Reason] types (card 53c59307, Cybered's finding) -- without the filter, any live agent can `mkdir agents/system-directive` with plain Bash and join the context-guard sweep, whose writers send messages carrying the swept directory name as `from`, minting a reserved sender id nothing else in the fleet can mint. Upstream's current listAllAgentNames() is the unfiltered rename of the old agentDirNames() -- a straight regression of this fix, not adopted. Also KEEP the fork's MODEL_ID_RE/isValidModelId/InvalidModelIdError re-export from model-id.js (load-bearing: model-fallback-runner.ts and routes/agents.ts import these symbols from HERE, not from model-id.js directly -- card d041760b) and knownModelSuggestions() (fork-only dashboard feature, card 5d2002b5, no upstream equivalent to reconcile against). Do NOT take upstream's MODEL_ALIASES.opus value ('claude-opus-5[1m]') -- card d041760b/Peti 2026-08-06 pins the bare 'opus' alias to DEFAULT_MODEL_CHAIN[0] and requires the two move together; whether the ladder primary becomes a 1M-context variant is its own decision, not a merge byproduct. ADOPT (additive, nothing fork-side lost): upstream's sanitizeToolDenyList()/TOOL_DENY_NAME_RE/TOOL_DENY_MAX_PER_AGENT wired into readAgentToolDeny() (strengthens the existing card-21597530 deny-list handling -- still additive-only per that card's own argument, now also pattern-checked and bounded) and the new readAgentCustomProvider/writeAgentCustomProvider (unrelated new per-agent config, no naming or behaviour collision with anything fork-specific). This file sits on the same security-critical agent-lifecycle surface as agent-process.ts/agent-scaffold.ts below (179-line diff) -- actual code merge deferred to the same supervised cutover (card 5c134edf, F5); this entry records the decision for when that happens, it is not itself the merge." +
    " EXECUTED 2026-09-29 (backend3, card b5b7eb6b child b0d84dc3): the sanitizeToolDenyList()/" +
    "TOOL_DENY_NAME_RE/TOOL_DENY_MAX_PER_AGENT piece specifically was ported now, ahead of the rest " +
    "of the deferred cutover -- it is a small, self-contained, additive-only change (readAgentToolDeny " +
    "gets STRICTER, never looser) with its own mutation-verified test coverage, not entangled with " +
    "the broader 179-line agent-lifecycle diff. The readAgentCustomProvider/writeAgentCustomProvider " +
    "piece and the rest of this entry's decisions remain deferred to card 5c134edf as before.",

  // Same tmux-resolver class the block-opening src/web/routes/agent-terminal.ts entry above
  // documents: upstream routes tmux calls through tmuxInvocationFor (agent-process.ts) to support an
  // agent owning its own OS user/tmux server, whose reconciliation is itself deferred (card e80c011a,
  // 22 hunks on a 1600-line security-critical file). THIS file's upstream copy has not gone that far
  // yet -- it only swapped the fork's lazy tmuxBin() for an eager `resolveFromPath('tmux')` -- so the
  // same interim logic applies: the lazy resolver only throws on first actual tmux use, the eager one
  // throws at import time on a host without tmux on PATH yet.
  'src/web/agent-worker.ts':
    "KEEP the fork's tmuxBin() lazy resolver and its explicit MARVEEN_WORKER_MODEL/.env WORKER_MODEL fallback ordering over upstream's eager resolveFromPath('tmux') -- same interim-vs-full tmuxInvocationFor reasoning as the routes/agent-terminal.ts entry above, pending the agent-process.ts cutover (card e80c011a). ADOPT (additive, unrelated): the new tmuxStderr()-based logging on the kill-session catch branch (piped stderr instead of a silently swallowed exception, card TMUXWINDOWATTR920) is safe to take standalone. Upstream's custom-provider launch-env support (buildCustomProviderLaunchEnv/stampCustomApiKeyApproval imported from agent-process.ts, workerModelSource()) is genuinely new functionality, not a conflict resolution -- it lets a Claude-subscription-less fleet (custom LiteLLM endpoint) get working background workers by inheriting the main agent's custom provider. Its exports currently only exist in upstream's copy of agent-process.ts, so its actual adoption is gated on that same file's supervised cutover (card 5c134edf, F5); recorded here so the decision travels with this file once that lands.",

  // Two independently measured incidents protect the fork's async runCommand; upstream's spawnSync
  // reversion reopens both.
  'src/web/command-task.ts':
    "RE-MEASURED 2026-10-17 (card 4aa87fdf, DevO), supersedes the 2026-09-29 text this replaces: " +
    "upstream has INDEPENDENTLY fixed its own spawnSync-blocks-the-event-loop regression (its current " +
    "comment literally says 'this used to be spawnSync, and that was a whole-server deadlock'), " +
    "converging on the same detached:true + process.kill(-pid, 'SIGKILL') process-GROUP-kill " +
    "mechanism this fork already had (card 423b8274/Cybersec 8304 item 2) -- so there is no longer a " +
    "regression to refuse on that axis; both sides now solve the identical two bugs (event-loop " +
    "block, orphaned grandchildren) the same way, independently. KEEP the fork's execFileAsync " +
    "(src/web/exec-async.ts) anyway, for a DIFFERENT, still-valid reason upstream's file-local " +
    "runCommand/endCommandGroup duplicate does not have: execFileAsync is this fork's shared, generic " +
    "utility (used by multiple callers beyond command-task.ts, with its own detached-groups.ts " +
    "tracking for dashboard-shutdown cleanup) -- adopting upstream's reimplementation would mean " +
    "carrying two parallel copies of the same already-solved mechanism. resolveCommandPlaceholders() " +
    "GAP CLOSED: grep-verified it is now DEFINED AND WIRED in this fork's command-task.ts " +
    "(`await runCommand(resolveCommandPlaceholders(task.command), timeoutMs, task.name)`, line 110) " +
    "-- the 2026-09-29 card b5b7eb6b/b388e2af finding of 'never actually executed' no longer applies; " +
    "it was fixed in a later round and the finding was never retired. Blob re-pinned.",
  // Card b5b7eb6b child b388e2af (upstream f5c39088 #1580, command-task-async.test.ts). Add/add:
  // both sides independently fixed the SAME spawnSync-blocks-the-event-loop bug and wrote their own
  // regression test for it, this fork's well before upstream's (see the command-task.ts entry
  // above, already fully decided). KEEP THE FORK'S SIDE WHOLESALE. Checked upstream's version for
  // anything genuinely missing rather than assuming parity: (1) upstream's 'large stdout' test --
  // already covered structurally, not by a dedicated test: exec-async.ts's execFileAsync drains
  // child.stdout via an event listener as data arrives (no pipe-buffer wait), unlike spawnSync's
  // all-at-once buffering upstream's fix works around. (2) upstream's 'timeout kills the process,
  // does not keep running in the background' -- the fork's runCommand kills the process GROUP on
  // timeout (card 423b8274/Cybersec 8304, see the entry above), a STRONGER guarantee than upstream's
  // direct-child-only kill, which is exactly the gap that entry already refuses to adopt. (3)
  // upstream's 'a second tick is skipped while the first run is still in flight' (a PER-TASK
  // in-flight guard inside runCommandTask itself) -- not needed here: schedule-runner.ts's own tick
  // loop has a coarser but strictly stronger guard ('previous tick still running, skipping this
  // tick', verified present) plus a single `await runCommandTask(...)` call site (this file's own
  // test already pins both facts), so no tick can start while ANY task from the previous tick,
  // command or otherwise, is still running -- overlap of the SAME task is structurally impossible,
  // not merely guarded per-task. Nothing upstream has is missing; the fork's mechanism is different
  // and, on point (3), more conservative.
  'src/__tests__/command-task-async.test.ts':
    "KEEP THE FORK'S SIDE WHOLESALE -- an independently-written regression test for the same bug " +
    "upstream's f5c39088 fixes, on the ALREADY-decided fork implementation (see the command-task.ts " +
    "entry above). The fork's test asserts the fix by source-grep (no *Sync child_process API " +
    "anywhere in the file) plus a behavioural timer probe and an awaited-call-site check; upstream's " +
    "asserts by mocking logger/config and probing in-flight-guard/large-stdout/background-kill " +
    "behaviour that does not exist in this fork's architecture (see the command-task.ts entry for " +
    "why none of it is a gap). Neither is adoptable onto the other without rewriting it for a " +
    "different implementation.",

  // Same tmux-resolver reasoning as agent-worker.ts above; this file's diff is the diagnostic half
  // of the identical TMUXWINDOWATTR920 change with no functional side to weigh.
  'src/web/stuck-tool-call-watcher.ts':
    "KEEP the fork's tmuxBin() lazy resolver over upstream's eager resolveFromPath('tmux') -- same interim-vs-tmuxInvocationFor reasoning as agent-worker.ts's entry above, pending the agent-process.ts cutover. ADOPT (additive, no fork behaviour lost): upstream's tmuxStderr()-based logging in sampleMainClaudeCpuPercent's catch branch (piped stderr logged instead of silently swallowed, same TMUXWINDOWATTR920 pattern as agent-worker.ts) -- purely diagnostic, does not change the function's return value or the CPU-based wedge detection it feeds.",

  // Card 14284837 (2026-09-25, backend2), fork/upstream re-decision, area "dashboard/src --
  // tesztek 2/2" (parent b5b7eb6b). The 8 entries below were previously undecided.

  // SUPERSEDED (upstream-sync batch 6, card 5a15cd5a, 2026-10-09): the follow-up this entry
  // recommended landed in this same batch -- commit 323d7c41 "docs(scaffold): warn that a raw
  // accented q silently 400s in memory search (#1428)" adds BOTH the production body text
  // (buildMemorySearchLabelBody now emits '400' and '--data-urlencode') AND the test together,
  // consistently (verified green, 11/11, src/__tests__/memory-search-label-backfill.test.ts).
  // No conflict remains to acknowledge; entry removed rather than left stale (the
  // fork-upstream-conflict-guard.test.ts fork-side-anchor check caught the staleness and asked
  // for a re-decision, not a silent anchor edit).

  // Cosmetic-only: String(chunk) vs chunk.toString() are behaviourally identical for the
  // Buffer/string chunks this test harness's fake `end()` ever receives. No fork content lost.
  'src/__tests__/memory-search-tier-goes-into-the-query.test.ts':
    "ADOPT upstream wholesale -- the only diff is String(chunk) -> chunk.toString(), a no-op stylistic change in test-harness code, verified green.",

  // NOT a test-only decision. Upstream's MODELSUGGESTCACHE917 fix (renames the
  // tokenAvgInputPerCall signal to contextAvgPerCall, adds CONTEXT_PER_CALL_HIGH/MEDIUM
  // constants and a whole new web/model-suggest-signals.ts module) is a real, well-documented
  // measured bug (uncached SUM(input_tokens) read as ~3 tokens/call against a true ~354K,
  // silently advising downgrades) -- but NONE of that production surface exists in this fork
  // yet: grep confirms src/web/model-suggest.ts still reads tokenAvgInputPerCall only, and
  // src/web/model-suggest-signals.ts / src/__tests__/model-suggest-signals.test.ts do not exist
  // here at all. Adopting the test wholesale would not compile (missing CONTEXT_PER_CALL_HIGH/
  // MEDIUM exports, undefined contextAvgPerCall field). Separately, upstream's replacement of
  // the "distribution default" test drops the fork's own locked invariant (card d041760b, Peti
  // 2026-08-06): DISTRIBUTION_DEFAULT_AGENT_MODEL must equal DEFAULT_MODEL_CHAIN[0]
  // ('claude-opus-5' on this fork, not upstream's 'claude-opus-5[1m]') so a quota-revert climbs
  // back to the SAME model it demoted from -- that assertion must never be silently replaced by
  // a bare literal expectation, regardless of this file's other content. KEEP fork wholesale;
  // porting MODELSUGGESTCACHE917's production side is real, valuable work but out of scope for
  // a test-file decision under this card -- follow-up card recommended.
  'src/__tests__/model-suggest.test.ts':
    "KEEP the fork's tokenAvgInputPerCall-based test file WHOLESALE. Upstream's MODELSUGGESTCACHE917 rename (contextAvgPerCall + CONTEXT_PER_CALL_HIGH/MEDIUM + new web/model-suggest-signals.ts module) is a real measured bug fix but has NO production-side counterpart in this fork yet (grep-verified) -- adopting the test would not compile. Also: upstream's version silently drops the fork's own DISTRIBUTION_DEFAULT_AGENT_MODEL===DEFAULT_MODEL_CHAIN[0] invariant (card d041760b, Peti 2026-08-06, 'claude-opus-5' not upstream's 'claude-opus-5[1m]') for a bare literal assertion -- must never be taken. Follow-up card recommended for porting MODELSUGGESTCACHE917's production side; only then does this test's adoption become a real option.",

  // This test PINS the fork's actual, live .claude/settings.json content (19 PreToolUse
  // entries confirmed via direct JSON read at decision time) -- and .claude/settings.json's OWN
  // ACKNOWLEDGED_CONFLICTS entry (card c2aeefa5, 2026-09-25) already decided NONE of upstream's
  // Slack/Discord multi-channel hook additions (slack_progress*.py, marveen-commands.py,
  // memory-lookup-nudge.py, memory-frontmatter-gate.py, the PostToolUseFailure stage) are
  // adopted on THIS fork (Telegram-only per root CLAUDE.md). Upstream's version of this test
  // would therefore misdescribe the fork's actual settings.json. Upstream's diff also DROPS the
  // entire "PreToolUse: exact (script, matcher) pairs" test (HookPair/preToolUsePairs/
  // EXPECTED_PRETOOLUSE_PAIRS) -- fork-specific hardening from Cybersec's F1 finding (card
  // c00d5429) that closes a real measured hole (a narrowed matcher or a matcher pointed at a
  // nonexistent tool name both left the old "script set only" test green). Losing that test
  // would silently reopen exactly the blind spot it was written to close.
  'src/__tests__/project-settings-hook-anchor.test.ts':
    "KEEP the fork's test file WHOLESALE -- it accurately pins the fork's live .claude/settings.json (verified: 19 PreToolUse entries match today, consistent with that file's own c2aeefa5 decision that upstream's multi-channel additions are NOT adopted here). Do NOT adopt upstream's version: it would misdescribe the actual settings.json AND drop the Cybersec F1 (script,matcher)-pair test (card c00d5429) that closes a real measured blind spot (a narrowed matcher or a matcher on a nonexistent tool name both left the old test green). RE-VERIFIED 2026-10-17 (card 4aa87fdf): upstream's current blob still carries the same Slack/Discord multi-channel hooks (slack_progress.py, marveen-commands.py, memory-lookup-nudge.py, memory-frontmatter-gate.py, PostToolUseFailure) and still has no HookPair/preToolUsePairs mechanism -- reasoning unchanged. This fork's own test is confirmed currently green against the live settings.json (full fleet-test.sh run, 2026-10-17, exit 0). Blob re-pinned." +
    " AMENDED 2026-11-29 (backend2, card a9417631): this round's hunk is DIFFERENT in kind -- upstream's db-write-gate.mjs (APPROVALDBGATE1030, #2364) is actually wired into the live .claude/settings.json (verified line 96, same Bash|Write|Edit|MultiEdit|NotebookEdit matcher), unlike the Slack/Discord hooks the 'wholesale KEEP FORK' text above refers to. Added it to the fork's PreToolUse list (one line), kept everything else fork-side. 'Wholesale' in the text above describes the STANDING pattern (don't swap in upstream's whole list), not a ban on a single genuinely-adopted addition.",

  // New file, no fork-side predecessor. Describes a real, well-documented incident (inter-agent
  // messages to the main agent stayed pending because the router fired sendPromptToSession with
  // waitForIdle:false at a BUSY main channels pane -- queued mid-turn, never triggers
  // UserPromptSubmit, never drained, cooldown re-arms, burns turns with nothing delivered).
  // Tried adopting verbatim: failed on a missing fork-specific db.js mock
  // (getKanbanCardStateByIdPrefix -- this fork's runMessageRouterTick checks dispatch
  // supersession before injecting, upstream's commit this test was ported from does not have
  // that check). Added the missing mock (matching the sibling router-no-silent-reinject.test.ts
  // file's own established pattern) and re-ran: the REAL substance surfaces there -- 2 of 3
  // tests fail because the fork's actual src/web/message-router.ts still contains the bug
  // (sendPromptToSession fires into the busy pane). This is genuine, unported PRODUCTION work on
  // core message-routing infra, not a test-only decision, and not something to rush in the
  // remaining runway of this card. NOT ADOPTED (file not created in this fork yet).
  'src/__tests__/router-main-agent-wakeup.test.ts':
    "NOT ADOPTED YET. Describes a real, measured router bug (main-agent wakeup loop drives a busy main channels pane via sendPromptToSession waitForIdle:false, never delivers, burns turns) that this fork's src/web/message-router.ts still has -- confirmed by actually running the ported test (with the fork's required getKanbanCardStateByIdPrefix mock added): 2 of 3 tests fail against the fork's real code. Porting the fix is genuine production work on core routing infra, out of scope for a rushed test-file decision -- follow-up card recommended to port the fix and then adopt this test.",

  // Same shape as router-main-agent-wakeup.test.ts's reasoning: this file's diff replaces the
  // fork's required db.js mock entries (getKanbanCardStateByIdPrefix for the supersession check,
  // closeOtelSpanIfOpen for the dual-failure-path OTel close) with a shorter set plus a new
  // getMessageStatus mock -- but src/db.ts has no getMessageStatus export at all (grep-verified),
  // so upstream's version assumes an unported production capability (the router re-reading a
  // row's status immediately before send). Adopting wholesale would silently drop the mocks this
  // fork's own runMessageRouterTick still needs.
  'src/__tests__/router-no-silent-reinject.test.ts':
    "KEEP the fork's test file WHOLESALE -- upstream's version drops the fork-required getKanbanCardStateByIdPrefix/closeOtelSpanIfOpen db.js mocks (this fork's runMessageRouterTick still calls both) in favour of a getMessageStatus mock for a production function that does not exist here (grep-verified). The vi.fn() typed-generic-vs-untyped stylistic difference is not worth taking piecemeal.",

  // Card a9417631 (2026-11-29, backend2). Upstream's #2246/#2248 additions ran into the SAME shape
  // of gap as router-main-agent-wakeup.test.ts above: the test pins a production behaviour the
  // fork has not built, measured by actually running it (26 real failures first pass), not assumed
  // from the diff text. Two genuinely separate gaps, both NOT ADOPTED, both flagged as follow-ups:
  // (1) #2246's channel-page confirmDialog pins (remove/revoke/disconnect) -- verified
  // web/app-auth-channel.js still calls native confirm() for all three (grep + read); the i18n
  // strings for them landed separately (web/lang/{hu,en}.js) but the UI wiring did not. (2) #2248's
  // README.md/docs "no alfeladat" pin -- the fork's OWN README "Fleet-workflow" bullet uses
  // "alfeladat" as the fleet's PROCESS terminology (same word as CLAUDE.md's Fázis/Feladat/
  // alfeladat/al-alfeladat breakdown, a different layer than the kanban UI label
  // kanban.modal.subtasks_title etc., which already says "részfeladat" from a prior round and is
  // unaffected/kept). Renaming the fleet's own process vocabulary is a real, fleet-wide naming
  // decision, not a merge side effect -- docs/kanban.md and docs/ideabox.md already say neither
  // word, so only README.md's one bullet is affected; left as-is, pin narrowed to the two docs.
  'src/__tests__/confirm-dialog.test.ts':
    "MERGE, with two NOT-ADOPTED sub-decisions. Kept the fork's own file-split structure " +
    "(web/app-modals.js / app-agent-detail.js / app-auth-channel.js, not a single monolithic APP) " +
    "and re-homed the '\"no\" stops the action' describe's agent-stop/agent-delete cases onto " +
    "app-agent-detail.js with the fork's actual ok/if(!ok) naming (upstream assumed " +
    "confirmed/if(!confirmed)). Dropped that describe's three channel cases and the sibling " +
    "'the agent actions use it' REMOVE/REVOKE/DISCONNECT behavioral pins -- NOT ADOPTED, " +
    "app-auth-channel.js still uses native confirm() there, verified by reading the file, not by " +
    "the test passing. Narrowed the '%s does not say \"alfeladat\"' pin to docs/kanban.md and " +
    "docs/ideabox.md only -- NOT ADOPTED for README.md, see the comment above for why that one " +
    "collides with the fleet's own process vocabulary. Everything else (i18n-key-exists checks, " +
    "the unsaved-input-guard/kanban/skill/connector describes further down) is untouched and " +
    "depends on web/app.js + web/index.html + web/lang/*.js, which this card resolves separately " +
    "-- re-run this file once those land, do not treat it as fully green from this entry alone.",

  // Pure comment reformatting (line-wrap only) -- diffed byte-for-byte against the substance,
  // zero functional change, verified green after taking upstream's wrapping wholesale.
  'src/__tests__/token-prune-lag.test.ts':
    "ADOPT upstream wholesale -- the diff is comment re-wrapping only (HBDBKUSZOB823 explanation reflowed to different line lengths), no functional change, verified green.",

  // Upstream's diff REVERTS the fork's Cybersec-NO-GO-driven fix (card 7503bb31): it drops the
  // "REJECTS a device key that is NOT on the allowlist" / "PASSES all guards on an ALLOWLISTED
  // device key" / "an allowlist for a DIFFERENT device id still rejects this one" tests, and its
  // final source-pin regex (`ctx.auth?.kind !== 'device'`) matches a guard shape that no longer
  // checks isAllowedVoiceChannelDevice at all. Verified the fork's PRODUCTION code (routes/
  // messages.ts line ~193-197) still enforces the allowlist via isAllowedVoiceChannelDevice --
  // adopting upstream's test would silently drop coverage for a live, already-fixed security
  // control and would not even describe the fork's actual guard expression.
  'src/__tests__/voice-channel-hanna.test.ts':
    "KEEP the fork's test file WHOLESALE -- upstream's version reverts the Cybersec-NO-GO-driven per-device allowlist fix (card 7503bb31: isAllowedVoiceChannelDevice), which the fork's production routes/messages.ts still enforces (grep-verified). Adopting upstream would drop real security-control coverage and would not match the fork's actual guard shape.",

  // Card d79a69b5 (CMD920 cherry-pick, self-created 2026-09-28): the fork fixed a real
  // prompt-injection bug upstream still has (Cybersec NO-GO, comment 8446/M1). command_block()
  // used to accept a prompt that merely CONTAINED exactly one <channel> block, not one that
  // consisted ONLY of it -- an inter-agent message quoting a Telegram command block matched too,
  // forging the owner's chat_id in the quoted attrs and letting marveen-commands.py run the
  // command and exit 2, silently swallowing the whole turn. Fixed by anchoring the single match
  // to span the entire whitespace-trimmed prompt. Upstream's blob (d4ad56f5) still has the bug as
  // of this pin -- flag it upstream (Cybersec's own suggestion), do not adopt upstream's file.
  'scripts/hooks/command_prompt.py':
    "KEEP the fork's fix WHOLESALE -- command_block() anchors the single <channel> match to the entire prompt, closing a real prompt-injection bug (Cybersec NO-GO, card d79a69b5 M1) that upstream's blob (d4ad56f5) still has. Re-check when upstream fixes it too.",

  // Card d79a69b5: mode-only divergence, content byte-identical. The fork's git object had the
  // executable bit stripped by an earlier chmod-on-index-only mistake (git update-index --chmod=+x
  // without the matching filesystem chmod); shebang-files-executable.test.ts caught it.
  'scripts/patch-telegram-plugin.py':
    "KEEP the fork's mode (100755) -- content is byte-identical to upstream, only the executable bit differed (a prior fix set it in the git index without the matching filesystem chmod; shebang-files-executable.test.ts pins it).",

  // Card d79a69b5: 3 new tests for the command_prompt.py anchoring fix above (Cybersec M1) --
  // purely additive, upstream has no equivalent yet because upstream doesn't have the fix.
  'src/__tests__/inbox-drain-command-prompt.test.ts':
    "KEEP the fork's version -- 3 new tests covering the command_block() anchoring fix (Cybersec M1, same card), purely additive. Mutation-verified: all 3 fail against the pre-fix regex.",

  // Card d79a69b5: `any` -> a precise Parameters<> cast, part of the lint-ratchet pass that landed
  // alongside the CMD920 cherry-pick. No behavior change.
  'src/__tests__/commands-dispatch-route.test.ts':
    "KEEP the fork's cast (Parameters<typeof resolveAuth>[0] instead of `any`) -- lint-ratchet no-unsafe-argument cleanup from card d79a69b5, no behavior change.",

  // Card d79a69b5: dropped an unused `vi` import (no-unused-vars), part of the same lint pass.
  'src/__tests__/custom-commands.test.ts':
    "KEEP the fork's version -- drops an unused `vi` import (no-unused-vars), no behavior change.",

  // Card d79a69b5: `(c) =>` -> `(c: Buffer) =>`, same lint-ratchet pass (no-unsafe-argument on the
  // stream 'data' callback parameter).
  'src/__tests__/marveen-commands-hook.test.ts':
    "KEEP the fork's version -- explicit Buffer type on the stream 'data' callback, lint-ratchet cleanup from card d79a69b5, no behavior change.",

  // Card d79a69b5: added an eslint-disable-next-line for an intentionally-unused destructured
  // binding (the test only needs `noCfg`, `_unset` documents what was removed from `env`).
  'src/__tests__/patch-telegram-plugin.test.ts':
    "KEEP the fork's version -- adds an eslint-disable-next-line for the intentionally-unused `_unset` destructure, lint-ratchet cleanup, no behavior change.",

  // Card d79a69b5: async-propagation. The fork's readActiveModelFromProjectDir/
  // readContextTokensFromProjectDir/gatherGateInputs stay ASYNC (see this file's own active-model.ts
  // entry below) because upstream's sync versions are a measured regression (GET /api/agents froze
  // the fleet 3.8-7.4s). Every ModelDeps.measured/.quiet call site in this test threads `async`/
  // `await` through; behavior and assertions are otherwise identical to upstream's test.
  'src/__tests__/main-model.test.ts':
    "KEEP the fork's version -- mechanical async-propagation only (ModelDeps.measured/.quiet return Promises, per the fork's async active-model.ts/context-restart-gate-runner.ts decision). Same assertions as upstream, no behavior change.",
  'src/web/main-model.ts':
    "KEEP the fork's version -- mechanical async-propagation only (ModelDeps.measured/.quiet return Promises; every call site awaits), same reason as this file's active-model.ts entry (upstream's sync read is a measured GET /api/agents 3.8-7.4s freeze). No behavior change beyond the async signature.",

  // Card d79a69b5: same async-propagation, SessionControlDeps.gather/.contextTokens.
  'src/__tests__/session-control.test.ts':
    "KEEP the fork's version -- mechanical async-propagation (SessionControlDeps.gather/.contextTokens return Promises), same reason as the active-model.ts entry. No behavior change.",
  'src/web/session-control.ts':
    "KEEP the fork's version -- mechanical async-propagation (SessionControlDeps.gather/.contextTokens return Promises, deps.gather()/.contextTokens() calls awaited), same reason as the active-model.ts entry. Also adds an eslint-disable-next-line for switchVerdict's intentionally-unused `_cfg` param (lint-ratchet).",

  // Card d79a69b5: web/app.js in this fork is a modularisation-slice STUB (see that file's own
  // acknowledged-conflicts entry) -- renderQuotaStrip actually lives in web/app-overview.js. This
  // test's fixture path is a fork-only detail, not a behavior divergence.
  'src/__tests__/quota-strip-fable-age.test.ts':
    "KEEP the fork's version -- reads web/app-overview.js instead of web/app.js, because the fork's app.js is a modularisation-slice stub (see the web/app.js entry). Same assertions as upstream otherwise.",

  // Card d79a69b5: two things bundled in this file's diff, decided separately.
  // (1) MINE: the fork's telegram_api_call (card 8418b098) pipes the method name via `curl -K -`
  //     stdin, deliberately keeping it out of argv -- so the test's curl stub now logs one block
  //     per invocation (a delimiter, its argv, then its captured stdin) instead of assuming the
  //     method name is readable from argv alone.
  // (2) NOT MINE, UNDECIDED: upstream's file also carries a removed test ("keeps the old snapshot
  //     when there is no owner chat to send to", OWNERCHAT803/CHATID0, PR #1555) and a dropped
  //     scripts/lib/owner-chat.sh reference -- the fork has never ported OWNERCHAT803 at all
  //     (owner-chat.sh does not exist in this tree). That piece is OUT OF SCOPE for this entry and
  //     stays undecided; it belongs in a fresh upstream-drift triage round, not folded in here.
  'src/__tests__/send-honesty-round2.test.ts':
    "PARTIAL: the curl-stub delimiter change (part 1) is decided -- KEEP the fork's version, it matches telegram_api_call's -K stdin pattern (card 8418b098). The OWNERCHAT803/CHATID0 test removal (PR #1555, owner-chat.sh) is a SEPARATE, unrelated, UNDECIDED divergence -- the fork has not ported that feature; needs its own triage, not resolved by this entry." +
    " TRIAGED 2026-09-29 (backend3, card b5b7eb6b child a74bead0): the triage this entry asked for happened, and the conclusion is ESCALATE, not decide-solo -- b49d4c5d (OWNERCHAT803/CHATID0) is a 22-file cross-cutting port (new scripts/lib/owner-chat.sh + owner_chat.py, migrating 8 production alert-sender scripts including notify.sh AND limit-monitor.sh, plus src/owner-chat.ts/src/notify.ts changes), not a single-file drift pin. A dedicated card ALREADY EXISTS for the notify.sh half: 3026a591 ('notify.sh CHATID0 guard + owner-chat.sh resolver'), opened 2026-09-25 off this same entry's round-15/25 notes. Commented on 3026a591 (2026-09-29) that its own scope needs widening -- limit-monitor.sh is also a migrated consumer per b49d4c5d's file list, and the pending CHATID0 test still needs porting there too. Still UNDECIDED here for real, deliberately -- do not resolve solo when that card lands.",

  // Card d79a69b5: lastUpdate (card 0898db66) now rides in every /api/status response variant --
  // the default shape is a SUPERSET of the pre-merge legacy fields, per MikroB's approval (msg
  // 5556 condition 2). Key-order assertions updated to include it; casts are lint-ratchet cleanup.
  'src/__tests__/status-system.test.ts':
    "KEEP the fork's version -- lastUpdate (card 0898db66) added to every response-shape assertion, per MikroB's approval that the default ?only-less response stays a strict superset of the old 4 fields (msg 5556). `as unknown as Parameters<...>` casts are lint-ratchet cleanup, no behavior change.",
  'src/web/routes/status.ts':
    "KEEP the fork's version -- lastUpdate (card 0898db66) computed once before the network calls and merged into every response variant (`{ ...anthropic, lastUpdate }`), so the badge never blanks on a slow/failed external fetch. Same MikroB approval as the status-system.test.ts entry (msg 5556 condition 2).",

  // Card d79a69b5: upstream deleted the eager `readActiveModelFromProjectDir` import here (unused
  // after its own refactor) and moved configDirFor's import to context-restart-gate-runner.ts
  // (main-transcript-root.ts stays a deferred-adoption module, card 5c134edf -- see that entry).
  // contextStatusText() and its /context command registration go async for the same reason as
  // active-model.ts (bounded-tail-window + request-coalescing; upstream's sync read is a measured
  // regression).
  'src/web/builtin-commands.ts':
    "KEEP the fork's version -- drops the now-unused readActiveModelFromProjectDir import, redirects configDirFor to context-restart-gate-runner.ts (main-transcript-root.ts stays deferred, card 5c134edf), and makes contextStatusText async (same reason as active-model.ts). No behavior change beyond the signature.",

  // Card d79a69b5: same configDirFor redirect as builtin-commands.ts (main-transcript-root.ts
  // deferred, card 5c134edf) -- purely mechanical, no other divergence.
  'src/web/midturn-commands.ts':
    "KEEP the fork's version -- redirects configDirFor's import to context-restart-gate-runner.ts (main-transcript-root.ts stays deferred, card 5c134edf). No other divergence.",
  'src/web/queue-view.ts':
    "KEEP the fork's version -- redirects configDirFor's import to context-restart-gate-runner.ts (main-transcript-root.ts stays deferred, card 5c134edf). No other divergence.",

  // Card d79a69b5: configDirFor redirect (as above) plus the same async-propagation as
  // active-model.ts for readActiveModelFromProjectDir/readContextTokensFromProjectDir call sites,
  // plus one `as string` cast on a JSON.parse'd timestamp (lint-ratchet).
  'src/web/system-status.ts':
    "KEEP the fork's version -- configDirFor redirect (main-transcript-root.ts deferred, card 5c134edf) plus async-propagation for the active-model.ts reads (same reason as that entry) plus a lint-ratchet cast on a JSON.parse'd timestamp. No behavior change.",

  // Card 965b0b2b (backend, 2026-10-09): filed under this key rather than 'src/web.ts' because
  // that key's own ForkAnchor slot is already taken (ensureTelegramCopyGate, an unrelated
  // refusal) -- same cross-file-anchor pattern already used for 'src/web/routes/agents.ts' above.
  // Full context lives in the 'src/web.ts' entry's 2026-10-09 paragraph; this is the anchor-bearing
  // record for the one decision in that round that is a genuine NOT ADOPTED, not a deferral.
  'scripts/hooks/bash-egress-parser.mjs':
    "NOT ADOPTED. Upstream's ensureBashEgressParser (EGRESSPARSER923) wires a DENY-LIST PreToolUse " +
    "hook that parses Bash commands for external-URL shapes a command-name deny list misses " +
    "(plain http://, interpreter one-liners, a URL held in a same-command variable). This fork's " +
    "own scripts/hooks/bash-egress-guard.py covers the same ground with an ALLOWLIST-based judge, " +
    "already hardened this same session (card 4ed64b20) against the function/alias indirection " +
    "class upstream's own hook header explicitly admits it does NOT close either. Wiring a second, " +
    "independently-maintained hook over a different paradigm for the same threat surface is the " +
    "same duplicate-wire hazard GATECOPY828 names for ensureTelegramCopyGate vs. the fork's own " +
    "ensureOutgoingCopyGate -- not an addition. If the fork's own guard is ever retired or proven " +
    "insufficient, that is its own decision, made against THAT guard, not a reason to run both. " +
    "Re-measured 2026-11-16 (backend3, card 57044a66/Koteg 24): upstream moved again (commit " +
    "61a6572bc, BASH_EGRESS_HOST_ALLOW -- judges curl-https/wget by destination host, honours " +
    "egress-vendor-hosts.json). Checked ensureBashEgressDeny/mergeBashEgressDeny directly against " +
    "the diff: both got new params (parserCovers, mainScopeSettingsPath) wired to the rejected " +
    "parser; reverted to the fork's pre-merge 2-arg signatures (verified via diff against the " +
    "pre-merge blob + tsc + fork-upstream-conflict-guard.test.ts, all clean). Resolution unchanged " +
    "-- the fork's allowlist mechanism still covers the same ground on a first read; a full side-" +
    "by-side against BASH_EGRESS_HOST_ALLOW specifically is deferred to its own LOW research card " +
    "(card a93874fb, MikroB dispatch msg 19457/19483), not decided here. Blob bumped. " +
    "Re-measured 2026-12-13 (backend3, card e3639e67, Hullam 29-31 part 3/3): upstream moved again " +
    "within this card's 100-commit range (commit 8c60375415006896f29b56c4c817a9e52150d0ac, " +
    "GATECOMMENTQUOTE1104 -- shared maskInertLiterals gains shell-comment masking so a quote inside " +
    "a comment stops pairing with one on a later line). Checked the diff directly: 5 " +
    "insertions/1 deletion, only extends the shared comment-masking the egress parser's own " +
    "classify() reads words through; the fork-owned side of this fix (self-pace-gate.mjs, " +
    "db-write-gate) lands via the ordinary merge, not through this un-adopted hook. Separately: " +
    "this card's own merge (c9f2adad5) accidentally DROPPED the fork's tracked copy of this file " +
    "from the tree entirely; restored byte-identical to its pre-merge content in commit 8efca490d " +
    "(executable bit fixed in 67a26ceb2) -- a mechanical undo of the merge casualty, not a " +
    "re-adoption or edit. CYBERSEC (comment 45011) confirmed post-restore the hook is still absent " +
    "from .claude/settings.json (0 matches) -- the NOT ADOPTED resolution is unaffected by either " +
    "event. Blob bumped.",

  // Card 1eae1b41 (test/docs group of the 7f0efce3 drift decomposition, DevO, 2026-10-17). The
  // argv-token pattern: upstream's side of all three template files below puts the dashboard
  // bearer token directly as an argv flag (`-H "Authorization: Bearer $(cat ...)"`) or omits the
  // auth header entirely, which CLAUDE.md's own standing rule forbids (world-readable via
  // /proc/<pid>/cmdline) -- this fork's side already uses the `printf ... | curl -H @-` stdin-file
  // form everywhere else (see token-argv-doc-sweep.test.ts, which treats this exact file pair as
  // already-fixed reference points). KEEP the fork's side on all three; do not adopt upstream's.
  'scheduled-tasks/memoria-heartbeat/SKILL.md':
    'keep fork (printf | curl -H @- stdin-header pattern) -- upstream drops the Authorization header entirely and uses a {{WEB_PORT}} template var the fork does not have here; adopting it would be both a security regression and an unrelated templating change, neither asked for',
  'seed-skills/approval-request-handling/SKILL.md':
    'keep fork (printf | curl -H @- stdin-header pattern, with the comment naming WHY) -- upstream reads WEB_PORT from .env via argv and has no Authorization header in this hunk at all; same reasoning as memoria-heartbeat/SKILL.md',
  'seed-skills/retrospective/SKILL.md':
    'keep fork (printf | curl -H @- stdin-header pattern, both hunks) -- upstream puts the token directly into the `-H "Authorization: Bearer $(cat ...)"` argv flag, exactly the anti-pattern CLAUDE.md forbids',

  // seed-scheduled-tasks/nap-zaro/task-config.json: upstream changes type task->heartbeat and adds
  // skipIfBusy:true + catchUpMaxAgeMinutes:180. Per root CLAUDE.md, type:"task" always reports via
  // Telegram, type:"heartbeat" stays silent unless urgent -- a daily closing summary (napi zárás)
  // is the kind of report the owner wants to see every day, the same category as the morning
  // briefing, not a silent check. KEEP fork's type/skipIfBusy. NOT ADOPTED: the catchUpMaxAgeMinutes
  // catch-up-window idea is reasonable on its own but changes delivery semantics during an outage
  // and was not asked for here -- flag for a dedicated card if a real missed-nap-zaro incident
  // shows it is needed, do not fold it into a drift-decision silently.
  'seed-scheduled-tasks/nap-zaro/task-config.json':
    'keep fork (type:"task", skipIfBusy:false) -- a daily closing summary belongs in the always-reported category per root CLAUDE.md\'s task/heartbeat distinction; NOT adopting upstream\'s type:"heartbeat"+skipIfBusy:true+catchUpMaxAgeMinutes:180 change, which would silence a report the owner wants daily -- flag as a separate idea (catch-up window) for its own card if ever needed',

  // The deferred three-function cluster (card d7e1d611/Koteg 14, install_main_inbox_observer_unit /
  // install_keepalive_probe_launchd / install_stuck_modal_guard_launchd): this fork deliberately
  // does NOT self-install these three launchd/systemd units on an EXISTING host without being
  // asked, and pinned that absence with tests. Upstream has since gone further and BUILT the
  // self-install+retry+opt-out mechanism for all three (new launchd bootstrap-gui call, retry on a
  // half-finished run, STUCK_MODAL_MODE=off env opt-out) -- these three test files are upstream's
  // side of that build. Run verbatim against this fork: 2/8 and 6/8 assertions fail respectively
  // (different function names, different systemd unit-writing code, no update.sh function of that
  // name at all) -- the fork's actual wiring, where it exists, uses a different convention, so the
  // tests do not apply as-is. NOT ADOPTED as test files; adopting the underlying self-install
  // feature (touches update.sh/install-linux.sh/install-macos.sh on live hosts) is feature/infra
  // work outside this drift-decision card's scope -- flagged to MikroB as a real adoption question
  // for a dedicated card (own-host self-heal vs. deliberate manual-only install), not decided here.
  'scripts/__tests__/keepalive-probe-install.test.sh':
    'NOT adopted as-is (2/8 assertions fail against the fork\'s actual update.sh/install-linux.sh naming) -- part of the deferred self-install cluster (card d7e1d611/Koteg 14), the real adoption question (self-install the three launchd/systemd units on existing hosts) is flagged to MikroB for a dedicated card, not decided here',
  'scripts/__tests__/main-inbox-observer-install.test.sh':
    'NOT adopted as-is (8/12 assertions fail, no install_main_inbox_observer_unit() in update.sh under that name) -- same deferred self-install cluster as keepalive-probe-install.test.sh, same flag',
  'scripts/__tests__/stuck-modal-guard-install.test.sh':
    'NOT adopted -- this is the file whose fork-side explicitly PINS THE ABSENCE of install_stuck_modal_guard_launchd (card d7e1d611/Koteg 14); upstream has now built that self-install function plus retry/opt-out logic. Adopting it is a real feature decision (do we now self-install this unit on existing hosts) that touches update.sh on live hosts -- out of scope for this drift-decision card, flagged to MikroB for a dedicated card together with the other two in this cluster',

  // These three test files exercise code whose SOURCE FILE is itself undecided in the sibling
  // security/architecture group of the same 7f0efce3 decomposition (card 4aa87fdf): channel-poller-
  // reap.ts, routes/claude-plans.ts, routes/kanban.ts. Deciding the test in isolation here risks
  // pinning an acknowledgement against a resolution the source file has not reached yet. DEFERRED:
  // resolve together with the paired source file when the security group is worked, not here.
  'src/__tests__/channel-poller-reap-live-pane.test.ts':
    "RESOLVED (card 4aa87fdf, 2026-10-17) -- the parent question (does this fork require CLAUDE_PLUGIN_ROOT?) is answered: YES, the fork's parsePollerPidsFromPs already has PLUGIN_ROOT_ENV_RE (line 72 of channel-poller-reap.ts). Upstream's cf075d41 change also adds CLAUDE_PLUGIN_ROOT to the victim env so the test properly exercises BOTH candidate sources (bot.pid AND the ps-scan path), and switches from /bin/sleep to node for macOS compatibility (ps axeww does not show the env of Apple-signed binaries). NOT ADOPTED: the test change is genuine and worth a follow-up card but it is a SOURCE CHANGE that needs its own planning -- the fork's current victim (no CLAUDE_PLUGIN_ROOT) passes only via the bot.pid path, a latent test-coverage gap rather than a wrong-answer bug (the live-pane sparing behaviour it verifies is real). Flagged as a follow-up: add CLAUDE_PLUGIN_ROOT + pluginRoot to the victim spawn and switch the comment at line 33-39 to reflect that BOTH sources are exercised.",
  'src/__tests__/claude-plans-routes.test.ts':
    'DEFERRED to the security/architecture group (card 4aa87fdf) -- paired with src/web/routes/claude-plans.ts, undecided there in the same drift round',
  'src/__tests__/kanban-card-method-not-allowed.test.ts':
    'DEFERRED to the security/architecture group (card 4aa87fdf) -- paired with src/web/routes/kanban.ts (upstream\'s GET-routing change, 2dd78397), undecided there in the same drift round',
  'src/__tests__/router-stuck-alert.test.ts':
    'DEFERRED to the security/architecture group (card 4aa87fdf) -- paired with src/web/message-router.ts (upstream adds BUSY_TRANSCRIPT_EXEMPT_CAP_MS, not present on this fork\'s side), undecided there in the same drift round',
  'src/__tests__/schedule-catchup.test.ts':
    'DEFERRED to the security/architecture group (card 4aa87fdf) -- paired with src/web/schedule-runner.ts (upstream replaces catchUpSummaryDue/CATCH_UP_SUMMARY_COOLDOWN_MS with a cadence-aware isMissedRunReportable/HEARTBEAT_MISS_REPORT_MIN_CADENCE_MS, a real bug fix for daily-cadence heartbeats being muted entirely -- a genuine adoption candidate, but it is a source change to a file undecided in the sibling group, not a test-only call)',

  // src/__tests__/kanban-search-sort.test.ts: upstream's test slices real search/sort JS out of
  // web/app.js via markers, but THIS fork's web/app.js has none -- grep for kanbanSearchHint/
  // kanbanSearch in app.js returns zero hits, even though web/index.html already ships the
  // #kanbanSearch input (marked readonly) and the #kanbanSearchHint span. This is a genuine
  // feature gap (dead, non-wired UI control, the exact rule-9 flow-connectivity pattern), not a
  // test-only question -- adopting the test without building the feature would just fail. NOT
  // ADOPTED here: flagged as a found gap for a dedicated frontend card (Fron Ted), out of scope
  // for an infra drift-decision card.
  'src/__tests__/kanban-search-sort.test.ts':
    'NOT adopted -- requires building the kanban toolbar search/sort feature in web/app.js first (web/index.html already ships the #kanbanSearch input and #kanbanSearchHint span, but they are unwired: readonly input, zero matching JS). Flagged as a found feature gap for a dedicated Fron Ted card, out of scope here',

  // src/__tests__/memory-performance.test.ts: the fork's own version is a DELIBERATE, documented
  // flakiness fix (card 0677c9ad) for a measured bug (order-dependent row count blew a 5s timeout
  // in the full suite; the old assertion was vacuous, `>= 0` holds for any return value). Upstream's
  // side still has the pre-fix shape (calls backfillEmbeddings() on whatever the shared DB happens
  // to contain). KEEP fork -- it is the fix, not a regression to revert.
  'src/__tests__/memory-performance.test.ts':
    'keep fork -- this fork\'s version is a deliberate, documented flakiness fix (card 0677c9ad) for a measured order-dependent-row-count timeout; upstream\'s side still has the pre-fix, order-dependent, vacuous-assertion shape',

  // src/__tests__/message-close-section.test.ts: two independent deltas in one file. (1) the
  // argv-token-pattern check -- fork asserts the generated doc text shows the secure `-H @-`
  // stdin form, upstream asserts the insecure argv-Bearer form; KEEP fork, same reasoning as the
  // SKILL.md entries above. (2) RE-DECIDED, card 2337e4b0 (Koteg 19, 2026-10-25): the
  // second-close-returns-409 doc sentence WAS adopted this round, as part of agent-scaffold.ts's
  // broader Koteg 19 changes -- buildMessageCloseBody() now generates it (grep-verified: 'Egy
  // MÁR lezárt (done/failed) üzenet újabb lezárása 409-et ad' is in the current file), and the
  // test for it passes. What used to be "a doc-content feature addition, flagged for a dedicated
  // card" shipped as a side effect of this round instead of through that dedicated card -- a
  // smaller scope than originally planned (pure doc text, no behaviour change), so re-deciding it
  // here rather than reverting a working, tested improvement to match the stale refusal.
  'src/__tests__/message-close-section.test.ts':
    'keep fork for the argv-pattern assertion (secure -H @- form, same reasoning as the SKILL.md entries above); the second-close-409 doc-text addition IS now adopted (card 2337e4b0, Koteg 19) -- buildMessageCloseBody() generates the sentence and the test for it passes',

  // src/__tests__/message-router-fair-window.test.ts: upstream's OWN test for the fair-batch-
  // selection feature (fc5748f5), but this fork already has its own test for the identical
  // mechanism (selectFairBatch/MAX_MESSAGES_PER_TICK) under a different filename:
  // src/__tests__/message-router-fair-batch.test.ts. Verified: grep for selectFairBatch shows that
  // file already covers it. NOT adopted -- duplicate coverage under a different name, not a gap.
  'src/__tests__/message-router-fair-window.test.ts':
    'NOT adopted -- duplicate of this fork\'s own src/__tests__/message-router-fair-batch.test.ts, which already covers selectFairBatch/MAX_MESSAGES_PER_TICK under a different filename',

  // src/__tests__/router-permission-prompt-binding.test.ts: ADOPTED verbatim (card 1eae1b41,
  // DevO, 2026-10-17). A pure test addition, zero source changes -- the feature it tests
  // (detectsPermissionDialog -> awaitingPermission/permissionAsk -> notifyOrchestratorOfStuckSession)
  // is already implemented AND wired in src/web/message-router.ts (line ~1045-1058), just untested
  // at the router-tick level per upstream's own comment (a mutation study showed two mutants, K1 and
  // K5, survived against the existing formatter-only tests). The only adaptation needed: this fork's
  // db.js mock in the test was missing getKanbanCardStateByIdPrefix (a fork-only export the real
  // runMessageRouterTick calls for its supersededDispatch check) -- added the same `() => null`
  // no-op stub already used by src/__tests__/message-router-tick-cap.test.ts. Verified: 3/3 green.
  'src/__tests__/router-permission-prompt-binding.test.ts':
    'ADOPTED verbatim, plus one mock fix (getKanbanCardStateByIdPrefix: () => null, the fork-only db.js export the ported test\'s mock did not know about) -- pure test addition closing a real, upstream-documented mutation-survival gap on already-implemented, already-wired code. Verified 3/3 green',

  // scripts/dashboard-user.ts (card 4aa87fdf, 2026-10-17): fork-only feature, not a fork-vs-upstream
  // wording conflict. Upstream extracts promptHidden() into its own module (src/hidden-prompt.ts);
  // this fork never took that extraction and keeps promptHidden() inline in this file. NOT adopting
  // the extraction, because the fork's own agent-key:mint/agent-key:revoke CLI subcommands (card
  // 9655494c F1-B1, RedHat NO-GO 17005: moved agent device-key minting off an HTTP route gated only
  // on a forgeable browser session, onto this break-glass CLI, same trust root as every other
  // command here) live in this same file and call promptHidden() themselves -- taking the extraction
  // would mean re-wiring an import for a feature upstream doesn't have at all, for zero behavior
  // change. KEEP fork as-is (inline promptHidden + agent-key:mint/:revoke); blob pinned.
  'scripts/dashboard-user.ts':
    'KEEP fork -- upstream extracted promptHidden() to its own module (src/hidden-prompt.ts), this fork never took that refactor because it keeps promptHidden() inline next to the fork-only agent-key:mint/agent-key:revoke CLI subcommands (card 9655494c F1-B1, RedHat NO-GO 17005) that call it; taking the extraction would just re-wire an import for a feature upstream does not have, no behavior change. Not a content conflict, a structural one -- NOT adopted.',

  // src/config-registry.ts (card 4aa87fdf, 2026-10-17): SEVEN independent sub-decisions in one file,
  // grouped here rather than split because they all ride the same upstream blob.
  // (1) DISTRIBUTION_DEFAULT_AGENT_MODEL: upstream bumped to 'claude-opus-5-5[1m]' (MODELSUGGEST923).
  //     This fork keeps 'claude-opus-5' -- an ALREADY-DOCUMENTED, Peti-owned deferral (card d041760b,
  //     reaffirmed card 4f15966e 2026-09-07 and again 2026-09-25 per this file's own in-code comment
  //     and DECISIONS.md 14284837), not a fresh call made here. NOT adopted, re-adopt when Peti's
  //     cost/context decision lands.
  // (2) DISTRIBUTION_DEFAULT_FALLBACK_MODEL comment: upstream's safety-net explanation text, ADOPTED
  //     verbatim (additive, no-op today per the file's own comment -- our default has no
  //     CLAUDE_MODEL_MIN_CLI entry yet).
  // (3) FLEET_PYTHON_VENV validate: validateFleetPythonVenvDir -- ALREADY ADOPTED (RedHat F1, card
  //     2bf0d884): grep-verified the function is defined and wired in this fork's own copy. No gap.
  // (4) TOKEN_USAGE_RETENTION_DAYS: KEEP fork's default 30 (not upstream's 90) and fork's own
  //     description, because this fork's daily sweep aggregates into token_usage_daily (per agent/
  //     model/project) BEFORE deleting the detail rows, so long-term totals survive a short
  //     retention window -- upstream's 90-day default and wording assume plain delete-only
  //     retention, which this fork does not have (grep-verified: token_usage_daily exists only in
  //     this fork).
  // (5) FOUR settings entirely missing from this fork, present in upstream: CONVERSATION_LOG_
  //     RETENTION_DAYS, OTEL_SPAN_RETENTION_DAYS, AGENT_MESSAGE_RETENTION_DAYS, TOOL_CALL_LOG_
  //     RETENTION_DAYS (grep-verified: zero hits for all four key names anywhere outside this
  //     upstream diff). Each implies a matching daily-sweep implementation this fork does not have
  //     either, not just a settings-registry row -- NOT adopted, named as a follow-up candidate
  //     (four small, independent features, each a one-table retention sweep + registry entry).
  // (6) Two boolean opt-in settings missing from this fork: WORKER_AUTOUPDATE (single-designated-
  //     updater claude session) and TELEGRAM_TOPICS_ENABLED (Telegram forum-topic routing). Each
  //     implies matching runtime wiring (channels.sh / patch-telegram-plugin.py) this fork does not
  //     have (grep-verified). NOT adopted, named as a follow-up candidate alongside (5).
  // (7) MEMORY_CONTENT_FILTER_STRICT_COMMANDS missing from this fork (grep-verified no matching
  //     filter-strictness toggle anywhere) -- a stricter memory-content-filter opt-in. Security-
  //     adjacent (memory injection surface) but still an additive opt-in, not a gap in an existing
  //     gate; NOT adopted, named as a follow-up candidate, flagged for WhiteHat attention given the
  //     security adjacency rather than silently bundled with (5)/(6).
  // (8) AGENT_INHERITED_MCP_SERVERS default: KEEP fork's 'code-review-graph,context7' allowlist
  //     default over upstream's '' -- ALREADY an explicit MikroB decision recorded in this file's
  //     own comment (card 67e73b48 N2, WhiteHat NO-GO msg 10434): both servers are read-only,
  //     credential-free, useful fleet-wide; an empty default would silently drop them for every new
  //     agent. Not a fresh call made here, just carried forward.
  // Net: two real decisions reaffirmed/kept here ((1) model default, re-affirmed not re-decided; (4)
  // retention architecture), one confirmed already-adopted ((3)), one confirmed already-decided-and-
  // documented ((8)), and six missing-feature items named as follow-ups across three independent
  // groups ((5) four retention settings, (6) two opt-in toggles, (7) one security-adjacent toggle).
  'src/config-registry.ts':
    "card 4aa87fdf (2026-10-17), seven sub-decisions: (1) DISTRIBUTION_DEFAULT_AGENT_MODEL kept at " +
    "'claude-opus-5' -- an ALREADY-DOCUMENTED Peti-owned deferral (card d041760b/4f15966e, reaffirmed " +
    "2026-09-25 per this file's own comment + DECISIONS.md 14284837), not re-decided here; re-adopt " +
    "upstream's 'claude-opus-5-5[1m]' (MODELSUGGEST923) once that cost/context call lands. " +
    "(2) DISTRIBUTION_DEFAULT_FALLBACK_MODEL comment ADOPTED verbatim (additive, presently a no-op). " +
    "(3) FLEET_PYTHON_VENV validate:validateFleetPythonVenvDir -- ALREADY adopted (RedHat F1, card " +
    "2bf0d884), grep-verified present, no gap. (4) TOKEN_USAGE_RETENTION_DAYS KEPT at fork's own " +
    "default 30 + fork-specific description -- this fork's daily sweep aggregates into " +
    "token_usage_daily (per agent/model/project) before deleting detail rows, so a short window " +
    "does not lose long-term totals the way upstream's plain delete-only 90-day default assumes; " +
    "token_usage_daily is grep-verified fork-only. (5) FOUR settings entirely missing from this " +
    "fork (CONVERSATION_LOG_RETENTION_DAYS, OTEL_SPAN_RETENTION_DAYS, AGENT_MESSAGE_RETENTION_DAYS, " +
    "TOOL_CALL_LOG_RETENTION_DAYS), each implying its own daily-sweep implementation, not just a " +
    "registry row (grep-verified zero hits fork-wide) -- NOT adopted, named as a follow-up (four " +
    "small independent one-table-sweep features). (6) WORKER_AUTOUPDATE and TELEGRAM_TOPICS_ENABLED " +
    "missing, each implying matching channels.sh/plugin-patch wiring this fork lacks (grep-verified) " +
    "-- NOT adopted, named as a follow-up. (7) MEMORY_CONTENT_FILTER_STRICT_COMMANDS missing " +
    "(grep-verified) -- security-adjacent opt-in (memory-injection surface), NOT adopted, named as a " +
    "follow-up flagged for WhiteHat attention rather than bundled silently with (5)/(6). " +
    "(8) AGENT_INHERITED_MCP_SERVERS default KEPT at fork's 'code-review-graph,context7' allowlist -- " +
    "ALREADY an explicit, in-file-documented MikroB decision (card 67e73b48 N2, WhiteHat NO-GO msg " +
    "10434), not re-decided here. Blob pinned to the upstream content these eight points were " +
    "measured against. RE-DECIDED 2026-10-23 (card 13b2648e, Köteg 18, commit 849c9cb80): point (5)'s " +
    "four retention settings are now ADOPTED -- the merge brought in the full, matching daily-sweep " +
    "implementation this entry said was missing (src/db.ts: pruneConversationLog/pruneOtelSpans/" +
    "pruneAgentMessages/pruneToolCallLogRetention, each gated by its own registry setting, all " +
    "default 0 = keep forever, non-destructive on install; agent_messages still carves out pending/" +
    "delivered rows regardless of age). Grep-verified wired end to end, non-conflicting clean merge. " +
    "No gap remains; point (5) is closed.",

  // src/web/inbox-nudge-watcher.ts (card 4aa87fdf, 2026-10-17): this fork ADOPTED a feature upstream
  // does not have (messageWakesReceiver wake-filtering, card 3bd457ed) -- but that adoption
  // accidentally reintroduced a bug upstream's own card ad771121 had already fixed: oldestAgeMs was
  // computed from waking[0].created_at alone instead of the minimum across the filtered set, and the
  // pending/waking list is DELIVERY order (high-priority first), not age order, so a fresh
  // high-priority row at the head could mask a much older row buried behind it. Zero test coverage
  // existed for the real computation (every existing test passed a pre-computed oldestAgeMs). Fixed
  // in this same card: extracted oldestWakingAgeMs() (pure, Math.min over the waking-filtered set),
  // wired it into tick(), added two unit tests (empty-list, and the fresh-head/old-buried case).
  // Verified: tsc --noEmit clean, and a full fleet-test.sh run (1145/1146 files, 32987 tests) green
  // at exit 0 after the fix. Net: wake-filtering KEPT (it's the fork's own feature, upstream doesn't
  // have the concept at all), ad771121's ordering-correctness guarantee RESTORED on top of it.
  'src/web/inbox-nudge-watcher.ts':
    "card 4aa87fdf (2026-10-17): KEEP fork's own messageWakesReceiver wake-filter feature (card " +
    "3bd457ed, upstream has no equivalent) -- but RESTORED upstream's card-ad771121 ordering fix on " +
    "top of it, which the wake-filter feature had accidentally broken: oldestAgeMs was computed from " +
    "waking[0] alone, not the minimum across the filtered set, and the list is delivery order (high " +
    "first) not age order, so a fresh high-priority row could mask a far older buried one. Fixed by " +
    "extracting oldestWakingAgeMs() (pure, Math.min over the filtered set), wiring it into tick(), " +
    "and adding two unit tests. Zero prior coverage existed for the real computation from raw rows -- " +
    "every existing test passed a pre-computed oldestAgeMs. Verified: tsc clean + full fleet-test.sh " +
    "green (1145/1146 files, 32987 tests, exit 0) after the fix.",

  // scripts/agent-msg-get.sh (card 4aa87fdf, 2026-10-17, plan-grilled per K3 -- a security-sensitive
  // named file). Two independent axes, not a side-pick. (1) TOKEN EXPOSURE: fork pipes the bearer
  // token through a 0600 temp header file (-H @"$HDR_FILE"), upstream puts it directly in -H argv
  // ("Authorization: Bearer $(cat ...)"), which is readable by any local user via
  // /proc/<pid>/cmdline -- the fork's own card 8418b098 comment names exactly this threat, and this
  // fork's established convention (root CLAUDE.md, the dashboard-token recipe) is the stdin/header-
  // file form everywhere. KEEP fork's -H @"$HDR_FILE" -- upstream's argv form is NOT adopted, full
  // stop, same class as the shared memory-save/daily-log recipe's own documented -H @- convention.
  // (2) PORT CONFIGURABILITY: upstream resolves the dashboard port from MARVEEN_WEB_PORT/WEB_PORT/
  // .env/3420 (its own comment cites issue #1869, "it was a literal 3420"); the fork had the same
  // literal-3420 shape. Orthogonal to (1), additive, and the fork's own sibling script
  // (scripts/agent-msg.sh) already resolves MARVEEN_WEB_PORT the same way -- ADOPTED this round:
  // ported the port-resolution chain verbatim, substituted into the fork's existing curl call,
  // security pattern from (1) untouched. Verified: bash -n syntax check green.
  'scripts/agent-msg-get.sh':
    "KEEP fork's -H @\"$HDR_FILE\" header-file token delivery (card 8418b098) -- upstream's bare " +
    "-H \"Authorization: Bearer $(cat ...)\" argv form leaks the token via /proc/<pid>/cmdline to " +
    "any local user, NOT adopted. ADOPTED, orthogonal: upstream's PORT resolution chain " +
    "(MARVEEN_WEB_PORT -> WEB_PORT -> .env -> 3420 default, issue #1869) replacing the fork's old " +
    "literal localhost:3420 -- additive port-configurability, same chain this fork's own sibling " +
    "scripts/agent-msg.sh already partially uses. Verified: bash -n clean." +
    " SUPERSEDED 2026-12-07 (backend3, card e30b6a0a): this decision compared the fork's header-file " +
    "form only against upstream's OLDER bare-argv form, not against upstream's later " +
    "VOICETOKENLEAK1101 round-3 process-substitution form (-H @<(printf ...)), which the " +
    "also-merged-in src/__tests__/agent-msg-token-argv.test.ts now asserts against and which card " +
    "e30b6a0a already adopted fleet-wide for doctor.sh/migrate.sh/watchdog.sh/" +
    "install-prod-tree-guard-hook.sh (commit 10a189bed). Process substitution has the identical " +
    "security property (never touches curl's argv) while also never touching disk at all, so it is " +
    "not a security regression -- it is strictly the newer form of the SAME fix this entry already " +
    "chose. Moved agent-msg-get.sh and agent-msg.sh to it too, closing the inconsistency the " +
    "original entry's own \"every other recipe in this codebase\" comment no longer described " +
    "accurately once the four siblings above moved. Verified: bash -n clean + " +
    "npx vitest run agent-msg-token-argv.test.ts token-off-argv-scripts.test.ts " +
    "token-argv-doc-sweep.test.ts.",

  // scripts/supabase-q.sh (card 4aa87fdf, 2026-10-17, plan-grilled per K3). Both sides solve the
  // SAME problem (the dashboard bearer token must not reach curl's argv/ps view) with a DIFFERENT
  // mechanism -- not a security regression either direction, a style choice. Fork: pipes an
  // `Authorization: Bearer ...` header through stdin via `-H @-` (the fork's own established
  // convention, same shape as the root CLAUDE.md memory-save recipe). Upstream: `curl -K -` reading
  // a curl CONFIG block from a heredoc on stdin (`header = "Authorization: Bearer ..."` inside the
  // `-K -` block) -- also keeps the token out of argv, verified by reading curl's own docs on `-K`:
  // the config file's contents are read, not exec'd, and never appear in the process's argv either.
  // KEEP fork's existing -H @- form -- it is this fork's single established convention for every
  // other token-bearing curl call (root CLAUDE.md spells it out explicitly for the dashboard API),
  // and switching this one script to a differently-shaped curl invocation for no security gain
  // would just be a second pattern to remember. NOT a refusal of upstream's technique as unsafe --
  // it isn't -- just not worth the inconsistency for an equivalent property.
  'scripts/supabase-q.sh':
    "KEEP fork's -H @- stdin-header convention -- upstream's curl -K - heredoc-config form is " +
    "EQUALLY safe (verified against curl's own -K docs: config contents are read, never exec'd or " +
    "placed in argv), not a security regression either way, just a different mechanism for the same " +
    "token-out-of-argv property. Not adopted purely for consistency with this fork's one " +
    "established convention (root CLAUDE.md's own documented recipe), not because upstream's form " +
    "is unsafe.",

  // src/web/reauth-healer.ts (card 4aa87fdf, 2026-10-17, plan-grilled per K3). TWO independent
  // points. (1) tmuxBin resolver: fork's makeLazyBinResolver('tmux') (lazy, throws only on first
  // actual tmux use) vs upstream's eager resolveFromPath('tmux') (throws at import time on a host
  // without tmux on PATH yet) -- the SAME interim-vs-full tmuxInvocationFor class already decided
  // repeatedly elsewhere in this card (src/web/agent-worker.ts entry, the context-restart-gate-
  // runner.ts/context-guard-runner.ts entries' configDirFor discussion): KEEP the fork's lazy
  // resolver pending the same eventual agent-process.ts tmuxInvocationFor cutover those entries
  // defer to, for the same reason -- not a fresh call, consistency with precedent. (2) A REAL,
  // valuable, and currently UNGUARDED gap: upstream adds usesOwnTokenFile awareness to
  // decideReauthAction/buildEscalationMessage/buildQuietSummaryMessage -- an agent that
  // authenticates from its own agent-config.json `oauthTokenFile` setting (this fork already HAS
  // this exact mechanism, src/web/agent-oauth-token-file.ts, live since card f1800242/248d3013's
  // custom-provider work) must never get an autonomous /login keystroke sequence, because /login
  // would REPLACE that session's credential with a new interactive one, silently overriding the
  // token-file-based auth -- exactly the 'working feature overwritten without asking' class
  // CLAUDE.md's 5th kódminőségi elv exists to prevent. MEASURED, not assumed: grep-verified this
  // fork's CURRENT decideReauthAction has zero awareness of token-file agents at all (`sendKeys:
  // fireNow && !isMain && canInteractiveLogin && isFirstRunGate !== true`, no token-file branch) --
  // and grep across every agents/*/agent-config.json found ZERO agents with oauthTokenFile SET
  // today, so the gap is latent, not yet biting any live agent. NOT adopted in this card (wiring it
  // needs tracing decideReauthAction's actual caller to source `usesOwnTokenFile`, which is real
  // implementation work, not a drift-ledger pick) -- but the DIRECTION is decided: adopt it,
  // reusing this fork's own agent-oauth-token-file.ts naming rather than upstream's, keeping (1)'s
  // lazy resolver. Named as a follow-up card, flagged ahead of most other follow-ups in this card
  // because the first agent anyone configures with oauthTokenFile inherits a live auth-breaking bug
  // the moment its token reads dead.
  'src/web/reauth-healer.ts':
    "KEEP fork's makeLazyBinResolver('tmux') -- same interim-vs-eager tmuxInvocationFor class " +
    "already decided repeatedly elsewhere in this card, deferred to the same eventual cutover, not " +
    "re-decided here. SEPARATELY: upstream's usesOwnTokenFile awareness (decideReauthAction/" +
    "buildEscalationMessage) is a real, currently-latent gap -- this fork's own oauthTokenFile " +
    "mechanism (agent-oauth-token-file.ts, live since card f1800242/248d3013) is NOT consulted by " +
    "decideReauthAction at all, so a future token-file-authenticated agent with a dead-reading " +
    "token would get an autonomous /login that clobbers its working credential. Zero agents " +
    "currently have oauthTokenFile set (grep-verified across every agent-config.json), so nothing " +
    "is broken TODAY. NOT adopted here (needs real implementation, tracing the caller's data " +
    "source) -- direction decided (adopt, fork's own naming, keep the lazy resolver), named as a " +
    "priority follow-up given the auth-breaking failure mode once the gap is live.",

  // src/web/channel-poller-reap.ts (card 4aa87fdf, 2026-10-17). Upstream (cf075d41) removes the
  // fork's isPollerArgv(argv)/filterPollerPids() functions (argv-based narrowing: bun/node + any
  // argv element whose basename is 'server.ts') and relies entirely on CLAUDE_PLUGIN_ROOT in the
  // ps-scan env for both the ps-scan and bot.pid candidate paths. The fork's ps-scan ALREADY
  // requires CLAUDE_PLUGIN_ROOT (PLUGIN_ROOT_ENV_RE, line 72 of channel-poller-reap.ts -- verified
  // against HEAD before writing this entry). The fork's isPollerArgv() is an ADDITIONAL narrowing
  // applied on the /proc-based argv of bot.pid candidates: a process that somehow carries
  // CLAUDE_PLUGIN_ROOT but isn't actually a bun/node + server.ts invocation would pass the env
  // check but fail the argv check. This layered approach is more conservative: a missed orphan
  // costs a 409 loop until restart, a wrong kill (as measured 2026-09-26: 100+ pids reaped off the
  // bare env needle, including the fleet-wide tmux server) costs the whole fleet. KEEP the fork's
  // isPollerArgv implementation as an additional defence layer. Upstream's reorganisation of
  // stateDirRowPids/pluginRootRegex is a different structural decomposition of the same ps-scan
  // logic the fork already has; the ps-scan behaviour is equivalent, the bot.pid narrowing
  // favours the more specific check.
  'src/web/channel-poller-reap.ts':
    "KEEP fork's isPollerArgv(argv)/filterPollerPids() as a second, argv-based narrowing layer " +
    "on top of the CLAUDE_PLUGIN_ROOT env-scan already present on both sides (fork's " +
    "PLUGIN_ROOT_ENV_RE, upstream's cf075d41 stateDirRowPids/pluginRootRegex). Upstream removed " +
    "the argv check and unified on the env marker alone; the fork keeps both as defence-in-depth " +
    "after the 2026-09-26 incident (100+ pids reaped off bare env needle, fleet-wide tmux server " +
    "among them). The isPollerArgv check is fail-closed (/proc unreadable -> pid dropped, never " +
    "killed). See ACKNOWLEDGED_FORK_ANCHORS for the tripwire that pins this function." +
    " REAFFIRMED 2026-10-23 (card 8d625ccd, Köteg 17, RedHat NO-GO 22524): a first merge pass " +
    "dropped the argv layer from reapChannelOrphans's own call sites specifically (while leaving " +
    "isPollerArgv/filterPollerPids themselves intact elsewhere) because upstream's new real-process " +
    "test suite spawned its stand-in poller without a 'server.ts' argv element. RedHat caught the " +
    "resulting gap (this entry and its anchor kept saying 'KEEP' while the code no longer did) and " +
    "the drop itself widens the killable set. Fixed the other way: the two upstream test fixtures " +
    "now add an inert trailing 'server.ts' argv element (satisfies both checks without weakening " +
    "either), and reapChannelOrphans gained an argvOf seam (ReapSeams) for the one synthetic-pid " +
    "test that cannot read real /proc. The layer is back on BOTH candidate sources (fromBotPid and " +
    "fromEnvScan), not just the diagnostic path. 63/63 on the full channel-poller-reap-* family.",

  // src/web/dashboard-settings.ts + src/web/routes/connectors.ts (card 4aa87fdf, 2026-10-17,
  // plan-grilled per K3 -- paired decision, same feature, two files). Fork's installGitHubRepo()
  // deliberately NEVER runs `npm install` on a connector-added GitHub repo (its own doc comment:
  // "NO npm install here -- see the doc comment. Only DETECT that deps may be pending; never
  // install."), returning depsChanged for the FE to surface. Upstream adds a full install path:
  // runConnectorNpmInstall() actually executes npm install (with a 180s timeout, workspace
  // detection, NpmInstallRefused handling), an opt-in `runScripts` flag threaded from the PUT
  // request body through to it, and detectSkippedInstallScripts()/installWarning reporting when
  // scripts were skipped. THE DECISION: a connector "add a GitHub repo" flow accepts a repo URL
  // from the dashboard operator -- authenticated, not a sub-agent or public input -- but running
  // ANY package manager's install-time scripts (postinstall/preinstall) against an arbitrary repo's
  // package.json is executing that repo's chosen code on this host, the textbook npm-supply-chain-
  // attack surface (malicious or compromised postinstall script). Upstream's own NpmInstallRefused
  // naming suggests it already has SOME refusal path (not fully read this round), and runScripts
  // defaulting to false with an explicit opt-in is a real mitigating design -- but a full read of
  // runConnectorNpmInstall()/NpmInstallRefused/detectSkippedInstallScripts() to confirm what it
  // actually refuses, and under what conditions `runScripts: true` can be sent, was NOT done this
  // round. NOT ADOPTED here -- deliberately, not merely deferred by oversight: this is exactly the
  // class of decision plan-grilling exists for (a dashboard-operator-triggered code-execution
  // surface), and a connector-add flow executing arbitrary install scripts deserves its own
  // dedicated WhiteHat-gated card (reviewing NpmInstallRefused's actual refusal conditions, whether
  // `runScripts` can be forced by anything other than an explicit, authenticated operator action,
  // and what happens on a malicious package.json with a postinstall that reads this host's secrets)
  // rather than a solo drift-decision adoption of a code-execution feature. KEEP the fork's current
  // never-install behavior unchanged in the meantime -- it is the strictly safer default, and
  // nothing about refusing this round regresses anything the fork already does.
  'src/web/dashboard-settings.ts':
    "NOT ADOPTED -- upstream's runConnectorNpmInstall()/runScripts opt-in actually EXECUTES a " +
    "GitHub-connector repo's npm install (postinstall/preinstall scripts included), where this " +
    "fork's installGitHubRepo() deliberately never does ('NO npm install here -- see the doc " +
    "comment', its own words). This is a dashboard-operator-triggered arbitrary-code-execution " +
    "surface (npm supply-chain class: a malicious or compromised package.json's install script runs " +
    "on this host) and deserves its own dedicated WhiteHat-gated card -- reviewing exactly what " +
    "NpmInstallRefused refuses and under what conditions runScripts:true can be sent -- not a solo " +
    "drift-decision adoption. KEEP the fork's current never-install behavior (strictly safer " +
    "default) unchanged. Paired with the 'src/web/routes/connectors.ts' entry (same feature, the " +
    "route-side half of the same runScripts/installWarning/scriptsSkipped plumbing).",
  'src/web/routes/connectors.ts':
    "NOT ADOPTED -- the route-side half of the dashboard-settings.ts decision above (same entry, " +
    "not re-argued here): the PUT handler's runScripts body field and the installWarning/" +
    "scriptsSkipped response fields exist only to carry the connector npm-install feature that " +
    "entry refuses pending a dedicated WhiteHat-gated review. KEEP the fork's current depsChanged-" +
    "only response shape (detect, never install) unchanged.",

  // scripts/hooks/email-approval-gate.py (card 4aa87fdf, 2026-10-17, plan-grilled per K3 -- the
  // highest-stakes of the six named security-sensitive files, since it gates every outbound email).
  // THREE independent axes in this diff, not a side-pick.
  //
  // (1) REGRESSION, NOT ADOPTABLE: upstream's diff REMOVES the fork's _EMAIL_SERVER_RE/
  // _EMAIL_SAFE_TOOL_RE deny-by-default-on-the-whole-gmail__/resend__-server logic (built across
  // THREE Cybersec-reviewed rounds -- cards 498d53c1, 45b33b2b, bf7a7335 -- specifically because a
  // tool-NAME allowlist/denylist kept drifting and missing new send-shaped names: send_draft,
  // hyphenated resend__send-email, a prefixed/suffixed server name, a verb-prefix-then-send
  // compound name) and replaces it with a narrower _SEND_TOOL allowlist regex
  // (`send_email|manage_email|gmail__(reply|reply_all|send_message|forward)$`). The FAILURE
  // DIRECTION FLIPS: fork's structure blocks an UNRECOGNIZED tool name on an email server by
  // default (safe direction); upstream's structure ALLOWS an unrecognized tool name by default
  // (the exact drift-prone shape the fork's three rounds were built to stop recurring). Grep-
  // verified fork still has _EMAIL_SERVER_RE/_EMAIL_SAFE_TOOL_RE/_bare_tool_name intact (lines 111/
  // 131/141/146) -- KEEP wholesale, upstream's simplification is a regression and is NOT adopted,
  // full stop.
  //
  // (2) REGRESSION, NOT ADOPTABLE: the SAME diff drops inline_images from content_anchor() (the
  // RedHat NO-GO a2cb71f1 H1 fix pinning an approved letter's INLINE image bytes into the approval
  // hash, so a re-send cannot swap the inline payload without re-triggering approval) in favor of a
  // new html_sha256 field. Grep-verified fork still has the inline_images handling (lines 483-496)
  // -- KEEP wholesale. Separately, the diff's attachment-summary line reads `a['name']` where
  // fork's actual extractor (email_extract.py collect_mcp_attachments) produces `{"filename":
  // ..., "sha256": ...}` -- verified directly, NOT "name" -- so even setting the regression aside,
  // adopting that line blind would KeyError on this fork's own data shape.
  //
  // (3) GENUINELY NEW, NOT YET ADOPTED: MAILCCGATE1016 -- a mandatory owner-CC check (every
  // outbound send/draft must carry a configured MAIL_OWNER_CC address in to/cc/bcc, or the call is
  // denied with an actionable Hungarian message). OPT-IN by construction: owner_cc_address() reads
  // MAIL_OWNER_CC from the install's own .env ONLY (never the process environment, deliberately, so
  // a launch-env leak cannot silently disable it) and returns '' (check off) when unset -- a fresh
  // install, and THIS install today (grep-verified: no MAIL_OWNER_CC in .env), is UNCHANGED by
  // adopting this feature as written. Genuinely desirable for a single-owner fleet (Peti wants a
  // copy of every agent-sent email, per upstream's own measured motivation: "at least six letters
  // left through send_email without it" over four days on THEIR install) -- but NOT a mechanical
  // port: upstream wires it into ITS restructured main() flow (is_mcp_draft/is_mcp_send computed
  // ahead of the old gmail/resend-server branch), while this fork's main() keeps the (1)-described
  // _EMAIL_SERVER_RE-based structure that must NOT be removed. Porting MAILCCGATE1016 correctly
  // means inserting its check ALONGSIDE this fork's existing structure, not swapping the structure
  // for upstream's, which is real adaptation work, not a drift pick. NOT adopted in this card;
  // named as a follow-up candidate, and genuinely worth asking Peti about (it is a product/UX
  // decision -- does he want every agent-sent email CC'd to him -- not just a security call).
  'scripts/hooks/email-approval-gate.py':
    "KEEP fork's _EMAIL_SERVER_RE/_EMAIL_SAFE_TOOL_RE deny-by-default-on-whole-server logic " +
    "wholesale -- upstream's diff REMOVES this three-Cybersec-round hardening (cards 498d53c1/" +
    "45b33b2b/bf7a7335) in favor of a narrower _SEND_TOOL allowlist that flips the failure " +
    "direction (unrecognized tool name defaults to ALLOWED, not denied) -- a regression, NOT " +
    "adopted. KEEP fork's inline_images content_anchor hardening (RedHat NO-GO a2cb71f1 H1) -- " +
    "upstream's diff drops it for html_sha256, also a regression (and its companion attachment-" +
    "summary line reads a['name'] where this fork's own extractor produces 'filename', so it would " +
    "KeyError on this fork's data even ignoring the regression). NOT adopted, not merely not-yet- " +
    "adopted, same standing as (1). GENUINELY NEW, worth building correctly later: MAILCCGATE1016 " +
    "-- an opt-in (MAIL_OWNER_CC unset = off, grep-verified unset on this install) mandatory owner-" +
    "CC-on-every-outbound-email check. NOT adopted this round -- needs adapting into this fork's " +
    "own (1)-preserved main() structure rather than upstream's replacement structure, real " +
    "implementation work; also a product question for Peti (does he want every agent email CC'd to " +
    "him), not purely a security call. Named as a follow-up candidate.",

  // Card 647e0b6f (upstream-drift install-script/CI group, parent 7f0efce3). Upstream added macOS
  // i18n strings (macos.ollama_check/installed/installing/starting/done/skipped/skipped_hint,
  // macos.nomic_downloading) backing its OWN inline Ollama-install flow in install-macos.sh.
  'install-lang.sh':
    "NOT ADOPTED -- the new macos.ollama_* keys only back upstream's inline Ollama-install step in " +
    "install-macos.sh, which this fork deliberately does not run (Peti directive 2026-08-13, EPIC " +
    "ebc7b4dd: local-LLM setup is deferred to post-boot store/first-run-llm.sh, not inline during " +
    "install -- guarded by src/__tests__/installer-no-llm-preinstall.test.ts). No fork code " +
    "references these keys; adding unused translation strings would be dead weight, not a fix.",

  // Card 647e0b6f, same group. MikroB verdict (msg_id:13972/13973): decide hunk-by-hunk, not the
  // whole file at once. ADOPTED (safe, additive, no fork-feature conflict): (a) managed_settings_notice()
  // + its 3 call sites (upstream #1963) -- a one-time sudo-password explainer before the
  // managed-settings.json writes. (b) ffmpeg install made non-fatal (upstream #2125) -- same
  // graceful-degradation pattern the Ollama/Whisper blocks already use. (c) SEEDREFDIR1018
  // (upstream #2059) -- a references/ subdir loop added to BOTH scheduled-task template loops
  // (templates/scheduled-tasks AND seed-scheduled-tasks), with the fork's own extra placeholders
  // ({{CHAT_ID}}, {{PROJECT_ROOT}}) preserved, not dropped. NOT ADOPTED, each for a measured reason:
  // (d) the jq/sqlite3 forced brew-install removal -- 11+ fork scheduled-task scripts call the
  // sqlite3 CLI directly and at least 2 guard on `command -v jq`/call it unconditionally; dropping
  // the forced install with no replacement would silently break them on a fresh Mac. (e) the
  // CLAUDE_VARIANT (fresh vs preconfigured) prompt removal + the new {{TIMEZONE}} substitution --
  // removing CLAUDE_VARIANT would delete a fork-only feature (install_tailscale sibling decision,
  // same principle); {{TIMEZONE}} depends on scripts/lib/install-tz.sh and a template placeholder
  // that do not exist in this fork (upstream's own ISSUE1895 subsystem, not ported). (f)
  // SEEDSKILLSUB1018 (upstream #2061) -- the fork's existing `git archive HEAD -- seed-skills/...`
  // approach (card f39dd8fb) already ships git-tracked-only content INCLUDING subdirs via tar, AND
  // is followed by a placeholder-substitution loop (card 041681b5, a measured live bug: literal
  // {{INSTALL_DIR}} shipped in a skill command) that upstream's hunk drops entirely -- adopting it
  // would be a regression on both counts, guarded by seed-skills-untracked-check.test.ts,
  // skill-archive-no-propagation.test.ts and seed-placeholder-substitution.test.ts. (g) Tailscale
  // auto-install/login removal and seed-agents/seed-fleet-agents seeding removal -- both are
  // fork-only features (card 12dc8a5c and the seed-agents/seed-fleet-agents feature), guarded by
  // install-tailscale-step.test.ts; upstream never had them, so upstream's current lack of them is
  // not a bug upstream fixed, just a feature this fork built and upstream didn't. (h) the
  // scheduled-task registry CLI call (dist/web/schedule-registry-cli.js, hash-match gating) --
  // depends on an entire upstream subsystem (schedule_registry + runner hash-matching) this fork
  // never ported; out of this card's scope (src/web, a separate Feladat per the card's own "Nincs
  // benne" section) and would just be a permanently-skipped dead call if added here alone. (i) the
  // ISSUE1891 keepalive-helper verification block (HELPERS_DOWN/note_helper_down, 3 hunks) -- this
  // duplicates update.sh's own unit-maintenance function for the SAME idle-liveness probe, already
  // decided NOT ADOPTED and actively protected by a sibling pinning test (see the NOT-ADOPTED
  // comment this hunk would have replaced: cards ef6a8031/e47dc04a/c2aeefa5, re-removed 2026-10-14
  // after a silent reintroduction) -- re-adopting it here would be the exact regression that test
  // exists to catch. (j) the exit-3/SERVICES_STATE/print_services_remedy refactor (upstream #1881)
  // and the early-headless-probe text/scope correction (upstream #1883/#1872) are ALREADY present
  // in the fork (installer-services-state.test.ts, installer-early-probe-scope.test.ts) --
  // no action needed, not re-decided here.
  'install-macos.sh':
    "hunk-by-hunk (MikroB verdict, card 647e0b6f): ADOPTED managed_settings_notice (#1963) + 3 call " +
    "sites, ffmpeg non-fatal (#2125), SEEDREFDIR1018 refs-subdir loop x2 (#2059, fork placeholders " +
    "kept). NOT ADOPTED: jq/sqlite3 brew removal (fork scripts depend on both), CLAUDE_VARIANT " +
    "removal + {{TIMEZONE}} (fork feature + unported install-tz.sh), SEEDSKILLSUB1018 (fork's git-" +
    "archive approach already superior, dropping it regresses card 041681b5), Tailscale/seed-agents " +
    "removal (fork-only features upstream never had), schedule-registry-cli call (unported " +
    "subsystem, out of scope), ISSUE1891 keepalive-helper block (duplicate of a feature already " +
    "NOT-ADOPTED and pinning-test-protected, cards ef6a8031/e47dc04a/c2aeefa5). exit-3/" +
    "SERVICES_STATE and the #1872 headless-probe text were already adopted earlier, untouched here.",

  // Card 647e0b6f, same group. Upstream #1965 is a genuine security hardening of the whole file
  // (diff-size cap, a secret scan BEFORE any network call via a new scripts/pre-pr-review-scan.ts,
  // 0600 umask work-dir with an EXIT/INT/TERM trap, connect+total curl timeouts, a reply-body
  // control-char strip, status-code-only error reporting). No fork-specific feature conflicts with
  // any of it (the fork's own scripts/secret-gate.ts --range already exists and is reused as-is).
  'scripts/pre-pr-review.sh':
    "TAKE UPSTREAM WHOLESALE (card 647e0b6f) -- security hardening with no fork-feature conflict: " +
    "diff-size cap, pre-send secret scan (new scripts/pre-pr-review-scan.ts, ported alongside this " +
    "file since the hardened script depends on it), 0600 work-dir, curl timeouts, control-char-" +
    "stripped replies, status-only error reporting. Verified: scripts/pre-pr-review-scan.ts " +
    "imports SECRET_PATTERNS/DENIED_PATH_PATTERNS from src/security/secret-gate.ts, both already " +
    "exported there with matching shapes; smoke-tested against a secret-bearing and a clean diff " +
    "(src/__tests__/pre-pr-review-scan.test.ts, 5 cases, CLI-level).",

  // Koteg 21 (card 0ef630d7, backend3, upstream 08bfe387..24ba58622 #2041): upstream added a
  // shared scripts/lib/curl-tok.sh (curl_tok()), replacing the fork's own per-script 0600 temp
  // header-file pattern (mktemp+chmod+trap+printf before every curl call) with one function doing
  // the same thing (stdin-piped curl -K config, token never in argv/ps). Same security property,
  // less duplication -- adopted wholesale in both call sites.
  'scripts/agent-inbox.sh':
    'ADOPT curl_tok() (scripts/lib/curl-tok.sh) in place of the fork\'s manual mktemp/chmod/trap ' +
    'header-file block -- same stdin-piped-token property, no fork-specific logic lost.',
  'scripts/fleet-safe-start.sh':
    'ADOPT curl_tok() (scripts/lib/curl-tok.sh) at both call sites (agents list fetch, agent start ' +
    'POST), dropping the now-dead HDR_FILE mktemp/chmod/trap block -- same stdin-piped-token ' +
    'property, no fork-specific logic lost.',

  // Cards 417e2343/c8f33954 (trust-boundary drift re-decision, WhiteHat pre-opinion comment 26763).
  // auth.ts + its two test files: fork fully retired the HTTP break-glass path (creating the first
  // user AND resetting a password) per card 49960046 (RedHat 17005 X1/X3) -- the shared fleet
  // bearer could otherwise mint itself a session and self-escalate (chain 68254bd7/9655494c).
  // Upstream still lets the bearer create the first user over HTTP. Taking upstream would reopen a
  // documented, already-closed self-escalation path.
  'src/web/routes/auth.ts':
    'KEEP FORK -- the HTTP break-glass retirement (card 49960046, RedHat 17005 X1/X3) closes a ' +
    'self-escalation path (chain 68254bd7/9655494c) that upstream still leaves open (bearer can ' +
    'create the first user over HTTP). WhiteHat agreed (card 417e2343 comment 26763).',
  'src/__tests__/auth-routes.test.ts':
    'KEEP FORK -- pins the HTTP break-glass retirement in src/web/routes/auth.ts above. ' +
    "CORRECTED 2026-11-18 (Koteg 25, card 5dd0842a): an earlier pass of THIS SAME round's " +
    "conflict resolution wrongly imported upstream's mayIssueCredentials/DEVKEYMINT1022 " +
    "assumption into the pre-existing 'deletes a user and revokes their sessions' test, changing " +
    "the TOKEN_AUTH delete-user assertion from 200 to 403 -- directly contradicting " +
    "USER_ADMIN_KINDS = ['token', 'session'] in auth.ts, whose own comment calls token-inclusion " +
    'deliberate, existing behavior, and the auth.ts entry above already declining DEVKEYMINT1022. ' +
    'Caught by fleet-test (expected 200 to be 403). Reverted to the original assertion (token ' +
    'delete succeeds, 200); the CLI_RECOVERY_ONLY code-pinning and the session-path negative-' +
    'control additions elsewhere in the same diff are unrelated and correct, left as adopted. ' +
    '(Previously recorded, in error, under a second, malformed key carrying this parenthetical ' +
    'in the key STRING itself -- merged back into this one entry, same file, same blob pin.)',
  'src/__tests__/auth-recovery.test.ts':
    'KEEP FORK -- pins the HTTP break-glass retirement in src/web/routes/auth.ts above.',
  'scripts/hooks/sender_check.py':
    'ADOPTED, SCOPED (card 5dd0842a, Koteg 25). scripts/uptime-monitor.py (new this same Koteg) ' +
    "imports this file for its outgoing-copy CONTENT check before a Telegram alert send; it did " +
    "not land with uptime-monitor.py in the first pass (caught by fleet-test: FileNotFoundError). " +
    "Ported ONLY the Refused exception + _copy_check(text), against this fork's OWN " +
    'outgoing-copy-gate.py (unchanged, already present, different constant names than upstream -- ' +
    'BAD_NAME_STATE/STATE_BROKEN/STATE_EMPTY/STATE_ACTIVE/BROKEN_REASON, not RULES_STATE/' +
    'RULES_INVALID/RULES_MISSING/RULES_EMPTY). NOT ported: the email_send approval-level gate ' +
    '(email-approval-gate.py) and the opt-in Python recipient ledger (recipient_ledger.py) ' +
    "upstream's full sender_check.py also wires in for its OWN mail senders -- the Python ledger " +
    'module does not exist in this fork, and the Node-side equivalent (scripts/recipient-ledger.mjs) ' +
    'is an separately standing NOT ADOPTED decision elsewhere in this file. A Telegram alert refusing ' +
    'to send because an UNRELATED, unconfigured ledger feature failed to load would be a new, ' +
    'unintended failure mode, not hardening. Policy difference from upstream, deliberate: a missing/' +
    "unreadable rules file (BAD_NAME_STATE=STATE_BROKEN, BROKEN_REASON unset) is treated like " +
    'STATE_EMPTY (fail-open with a warning), not refused -- upstream refuses it unconditionally, ' +
    "correct for ITS email senders (fail-closed is the documented policy there) but wrong for a " +
    "Telegram alert (the hook's own docstring draws exactly this email-vs-Telegram line: email " +
    'fail-closed, Telegram fail-open-with-warning). Only a genuinely broken PATTERN in a present, ' +
    'parseable rules file (BROKEN_REASON set) still refuses.',
  'scripts/__tests__/seeme-send-consume.test.sh':
    "NOT ADOPTED (Koteg 25, card 5dd0842a). Upstream's own test for the HTTP-consume " +
    'APPROVALCONSUME1022 mechanism -- the exact flow the seeme-send.py entry above already KEEPS ' +
    "FORK against (weaker binding: a substring recipient-text match with no content-hash tie, " +
    'no time window). The fixture spins up a fake dashboard/gateway simulating the REJECTED ' +
    "HTTP-consume round-trip; the fork's real approval-consumption is direct-SQLite and " +
    'content-hash-bound, so the fixture exercises a code path that does not exist here (the ' +
    "script's actual --approval validation, UUID-shaped only, correctly refuses the test's " +
    "non-UUID 'appr-ext-1' fixture id -- not a bug, the test assumed the wrong mechanism). " +
    'Deleted rather than rewritten against the real mechanism: the existing hash-bound ' +
    'consume already has its own coverage elsewhere, documented at the seeme-send.py entry.',
  'src/__tests__/credential-issuance-owner-session.test.ts':
    "NOT ADOPTED (Koteg 25, card 5dd0842a). Upstream's own test for mayIssueCredentials/" +
    "DEVKEYMINT1022 -- the feature its 'first-run setup' describe block exercises is the exact " +
    'HTTP break-glass bootstrap exception card 49960046 retired (see the auth.ts entry above). ' +
    "Its beforeEach for the SECOND describe block (`addUser(TOKEN_AUTH, 'owner')` expected 201) " +
    'also depends on that same rejected exception, so every test in that block fails at setup, ' +
    "not just the first-run ones. Deleted rather than kept failing or rewritten to assert 403: " +
    'this fork already pins the retirement via auth-routes.test.ts and auth-recovery.test.ts, so ' +
    'a second, upstream-shaped pin on the same decision adds no coverage, only merge friction on ' +
    'every future koteg that touches auth.ts.',
  // security.ts ENROLL_KINDS: fork is ['session'] only, upstream is ['token','session']. This IS
  // the bridge-enroll door named in fleet.ts's own comments as one of three self-escalation routes
  // the 68254bd7 chain closed (shared bearer minting a session/device credential). WhiteHat
  // confirmed and flagged DEVICE_KEY_ADMIN_KINDS (messages.ts) as a DIFFERENT, unrelated constant
  // that also includes 'token' -- not to be read as the same thing.
  'src/web/routes/security.ts':
    "KEEP FORK -- ENROLL_KINDS = ['session'] excludes 'token' from bridge-enroll, one of the three " +
    "self-escalation routes the 68254bd7 chain closed. Upstream's ['token','session'] reopens it. " +
    'DEVICE_KEY_ADMIN_KINDS (messages.ts) is a separate constant that does include token -- do not ' +
    'conflate the two (WhiteHat, card 417e2343 comment 26763).',
  // fleet-transfer.ts: fork's isReservedSenderId check is "the fourth door" (card b46a4b7e). A
  // residual gap was raised (VOICE_CHANNEL_AGENT_ID = 'hanna' not in RESERVED_SENDER_IDS) and
  // traced by WhiteHat (comment 26763): NOT a privilege-escalation path -- POST /api/messages 403s
  // from=hanna unless the request carries an out-of-band allowlisted device key (card 7503bb31), so
  // an imported/created agent named 'hanna' cannot send AS hanna. The real residual is a NAME
  // COLLISION (messages TO 'hanna' route to the voice mailbox; create/import do not refuse the
  // name) -- a separate, LOW follow-up card for reserved agent NAMES on the create/import/scaffold
  // paths (card 13999f11, opened for exactly this gap), not a fix to
  // isReservedSenderId/RESERVED_SENDER_IDS (widening that would 403 the legitimate voice relay).
  'src/web/fleet-transfer.ts':
    "KEEP FORK -- isReservedSenderId (the 'fourth door', card b46a4b7e) closes a real self-" +
    'escalation route upstream names differently (RESERVED_AGENT_IDS/VOICECHANNELID1022). Traced ' +
    "residual: VOICE_CHANNEL_AGENT_ID ('hanna') is not in RESERVED_SENDER_IDS, but this is a name-" +
    'collision hygiene gap on create/import, NOT a privilege-escalation path (WhiteHat traced the ' +
    "full message-send path, card 417e2343 comment 26763: POST /api/messages 403s from='hanna' " +
    'unless an out-of-band allowlisted device key is presented, card 7503bb31). Do NOT widen ' +
    'RESERVED_SENDER_IDS for this -- open a separate LOW code card for reserved agent NAMES on the ' +
    'create/import/scaffold paths instead (card 13999f11).',
  'src/__tests__/fleet-transfer.test.ts':
    "KEEP FORK -- pins the 'fourth door' fix in src/web/fleet-transfer.ts above.",
  // approvals.ts: fork's consumeEmailSendApproval + its separate generic consumeApproval (db.ts,
  // used directly by fleet.ts) are both content-hash-bound and atomic single-use. Verified
  // upstream's consumeCategoryApproval (db.ts) is ALSO content-hash-bound (content_hash IS ? in its
  // UPDATE WHERE clause) and atomic -- so this is not "upstream is less secure", it is that upstream
  // generalised into one function with its own exclusion-list machinery
  // (SERVER_CONSUMED_CATEGORIES/STANDING_DECISION_CATEGORIES) that no current fork caller needs.
  // RE-BROKEN 2026-11-18 (card 5dd0842a, Koteg 25): the merge silently adopted the category
  // branch anyway (handleCategoryConsume in approvals.ts + consumeCategoryApproval in db.ts + the
  // agent-scaffold.ts autonomy text pointing every agent at it), contradicting this very entry.
  // CYBERED NO-GO 32995 on 44100d69f found it is not merely "no upgrade" but an ACTIVE REGRESSION
  // of W2 (card 2a80c6cb): the shared bearer token can burn ANY approved row of ANY category
  // through POST /api/approvals/:id/consume (200, self-declared consumed_by, no agent_id binding),
  // including a no-hash cloud_spend row -- the exact cross-feature-burn primitive W2 closed on the
  // consume-oneshot route, reopened behind a different URL shape. Reverted the adoption in full
  // (handleCategoryConsume/consumeCategoryApproval/isCategoryKey/categoryWindowSeconds/isConsumeRef
  // and the CATEGORY_CONSUME_*/SERVER_CONSUMED_CATEGORIES/STANDING_DECISION_CATEGORIES constants
  // deleted; agent-scaffold.ts buildAutonomyBody and seed-skills/approval-request-handling/SKILL.md
  // reverted to the pre-merge text; approvals-consume-category.test.ts deleted;
  // approvals-prompt-contract.test.ts's two APPROVALCONSUME1022 assertions removed).
  'src/web/routes/approvals.ts':
    'KEEP FORK -- consumeEmailSendApproval + the separate generic consumeApproval (db.ts) are both ' +
    "content-hash-bound (exact payload match) and atomic single-use. Verified upstream's " +
    'consumeCategoryApproval is NOT a neutral generalisation but an active regression of W2 (card ' +
    '2a80c6cb): a shared-token holder can burn ANY approved approval of ANY category via POST ' +
    '/api/approvals/:id/consume with no agent_id binding and a self-declared consumed_by -- the ' +
    'cross-feature-burn primitive W2 closed on consume-oneshot, reopened on a different URL shape ' +
    '(CYBERED NO-GO 32995, card 5dd0842a, 2026-11-18, confirmed by a live burn probe in a gate ' +
    'worktree). Earlier verification (backend3, re-verified by WhiteHat at 56d302fd1, card 417e2343 ' +
    'comment 26763) still holds for the hash-binding claim itself; what changed is that "adopting ' +
    'it is not a security upgrade" undersold the risk -- it is a downgrade, and the exclusion-list ' +
    'machinery (SERVER_CONSUMED_CATEGORIES/STANDING_DECISION_CATEGORIES) papers over, not closes, ' +
    'the missing caller binding. Re-decide only with a bound consume (caller key == approval.agent_id, ' +
    'or a consumer secret issued with the approval) inside the same conditional UPDATE -- option (c) ' +
    'in 32995, not the plain category branch upstream ships.',
  'src/__tests__/approvals-delivery.test.ts':
    'KEEP FORK -- pins the current single-arg notifyOwner(approval) call shape matching ' +
    'src/web/routes/approvals.ts above.',
  'src/__tests__/approvals-consume-category.test.ts':
    'NOT ADOPTED (CYBERED NO-GO 32995 follow-up, Koteg 25, card 5dd0842a, 2026-11-18). Tested ' +
    'the reverted consumeCategoryApproval/handleCategoryConsume -- the confused-deputy burn ' +
    'regression of W2 documented at src/web/routes/approvals.ts above. Deleted rather than kept ' +
    'failing or rewritten to assert the refusal: this fork already pins the revert there, and a ' +
    "second, upstream-shaped test on the same reverted feature adds no coverage, only merge " +
    'friction on the next koteg that re-touches approvals.ts. The actual regression guard lives ' +
    "in src/__tests__/approvals-consume.test.ts's new describe block instead (reproduces " +
    "Cybered's burn probe against the fork's own route, not upstream's test shape).",
  // auth-device-keys.ts: fork's mintAgentDeviceKey/findAgentDeviceKeys/revokeAgentDeviceKeys
  // (agent: prefix, card 9655494c F1) and upstream's mintBridgeDeviceKey/DEVICE_NAME_RE (Bridge
  // pairing, BRIDGEINSTKEY1020) solve different problems -- MERGE, not a real conflict. Verified
  // bridge-enroll.ts already duplicates upstream's exact replace-by-installId logic inline (its own
  // lines 193-195), so upstream's hunk is a dedup refactor of logic the fork already has, just not
  // centralised. WhiteHat's condition (comment 26763) verified: upstream's DEVICE_NAME_RE has no
  // colon (/^[\p{L}\p{N} ._-]{1,64}$/u, same class as the fork's two name-validating routes), so
  // the agent: prefix stays unreachable over HTTP either way -- the merge is neutral.
  'src/web/auth-device-keys.ts':
    'MERGE -- take both: fork keeps mintAgentDeviceKey/findAgentDeviceKeys/revokeAgentDeviceKeys ' +
    '(agent: prefix, card 9655494c F1), add upstream\'s mintBridgeDeviceKey/DEVICE_NAME_RE (Bridge ' +
    'pairing, BRIDGEINSTKEY1020). No real conflict: bridge-enroll.ts already duplicates ' +
    "mintBridgeDeviceKey's logic inline, this just centralises it. Verified upstream's " +
    'DEVICE_NAME_RE has no colon, same class as the fork\'s existing name-validation regexes, so ' +
    'the agent: prefix stays HTTP-unreachable either way (WhiteHat, card 417e2343 comment 26763). ' +
    'Centralising bridge-enroll.ts onto the new function is a future refactor, out of this scope.',
  // email-gate-matcher-drift.test.ts: already self-documented in the fork's own test comment --
  // upstream's recipient-ledger widening was rejected by Cybersec (card afd64623, HIGH) as inert
  // coverage without the ledger feature the fork does not have. Formalizing an existing decision.
  'src/__tests__/email-gate-matcher-drift.test.ts':
    "KEEP FORK -- upstream's recipient-ledger-based widening was already rejected (Cybersec, card " +
    'afd64623, HIGH): EMAIL_SERVER_RE still requires gmail/resend in the server name, so a name-' +
    'independent matcher alone would fire the hook without ever denying -- inert coverage, not a ' +
    'real gate, without the ledger feature the fork does not have.',
  // email-approval-gate.test.ts: ALREADY DECIDED (card be1df1b6, 2026-10-24, line ~1534) --
  // same ABSENT_UPSTREAM_BLOB resolution I'd have written. My drift-watch run flagged this file as
  // nobody-decided, which was WRONG (not a new decision needed); not duplicating the entry here.
  // fleet.ts: implements the human-approval-gate (FLEET_IMPORT_APPROVAL_CATEGORY,
  // createAndNotifyApproval) that IS the 68254bd7 security-fix chain's core deliverable for this
  // endpoint. WhiteHat confirmed the gate matches what they read in the code.
  'src/web/routes/fleet.ts':
    'KEEP FORK -- implements the human-resolved, payload-hash-bound, single-use approval gate ' +
    '(FLEET_IMPORT_APPROVAL_CATEGORY/createAndNotifyApproval) that is the core deliverable of the ' +
    '68254bd7 security-fix chain for apply=true. WhiteHat confirmed the gate in the code matches ' +
    'this description (card 417e2343 comment 26763).',
  // fixtures/app-js-html-allowlist.json: a SELF-VALIDATING generated fixture (verified against
  // src/__tests__/app-js-html-sinks.test.ts), not a portable security policy. The allowlist only
  // has meaning against the SAME app.js it was reviewed for: app-js-html-sinks.test.ts's own tests
  // ("the allowlist has no stale entries", "an allowlist entry covers exactly the number of sites
  // it was reviewed for") would fail immediately if upstream's allowlist (reviewed against
  // upstream's DIFFERENT app.js) were substituted in -- there is no merge operation that makes
  // sense here. WhiteHat (comment 26763): this card claims it; any future addition must be checked
  // against the fork's OWN app.js sink, not copied from upstream's census.
  'src/__tests__/fixtures/app-js-html-allowlist.json':
    'KEEP FORK -- this is a generated, self-validating census of HTML-interpolation sites in the ' +
    "fork's OWN web/app.js (checked by app-js-html-sinks.test.ts's own stale-entry and exact-count " +
    "tests), not a portable security policy. Upstream's allowlist is a census of upstream's " +
    'DIFFERENT app.js and would fail those self-checks if substituted. Any future new sink gets a ' +
    "new allowlist entry reviewed against the fork's app.js directly, never copied from upstream's " +
    'census (WhiteHat, card 417e2343 comment 26763).',
  // bash-egress-parser.test.ts: the TEST for upstream's scripts/hooks/bash-egress-parser.mjs hook,
  // which this file ALREADY records as NOT ADOPTED (see that entry above): fork's own
  // bash-egress-guard.py is an allowlist-based judge over the same threat surface, already hardened
  // against a class upstream's hook admits it doesn't close. The test for an un-adopted hook stays
  // un-adopted too -- this closes the drift report's nobody-decided flag, inheriting the existing
  // decision rather than making a new one.
  'src/__tests__/bash-egress-parser.test.ts':
    'NOT ADOPTED -- consistent with the existing NOT ADOPTED decision for ' +
    "scripts/hooks/bash-egress-parser.mjs above: fork's bash-egress-guard.py (allowlist-based) " +
    "covers the same threat surface. The test for a hook the fork doesn't ship stays un-adopted too.",
  // bash-egress-host-allow.test.ts (koteg 24, card 57044a66): the TEST for BASH_EGRESS_HOST_ALLOW's
  // ensureMainScopeBashEgressParser wiring, same un-adopted hook family as the entry above.
  'src/__tests__/bash-egress-host-allow.test.ts':
    'NOT ADOPTED -- same premise as bash-egress-parser.test.ts above: tests ' +
    "ensureMainScopeBashEgressParser/bashEgressHostAllowEnabled/bashEgressParserCovers, which this " +
    "koteg stripped from agent-scaffold.ts (duplicate-wire hazard, card 965b0b2b).",
  // bash-egress-measure.test.ts (upstream #2259, EGRESSMEASURE1025, part of the Hullam 29-31 batch,
  // card a9417631): adds a measure-only host class (anonymous GET/HEAD header reads against one
  // named product host, no body/header/cookie) to the SAME scripts/hooks/bash-egress-parser.mjs
  // module this file already records as NOT ADOPTED. The import line
  // (`from '../../scripts/hooks/bash-egress-parser.mjs'`) alone makes this un-adoptable without
  // first adopting the hook it tests, which the entries above already decided against.
  'src/__tests__/bash-egress-measure.test.ts':
    'NOT ADOPTED -- same premise as bash-egress-parser.test.ts above: it imports measureOnly/' +
    "loadMeasureHosts/classify directly from scripts/hooks/bash-egress-parser.mjs, the hook this " +
    "file already records as un-adopted. The fork's bash-egress-guard.py has no equivalent " +
    "measure-only host class; porting just that feature to the allowlist hook (if ever wanted) is " +
    "a separate, deliberate feature card, not a merge obligation.",
  // connector-install-scripts.test.ts (upstream #1877, card a9417631): the TEST for
  // tryHandleConnectors()'s GitHub-connector npm-install step (skip lifecycle scripts by default,
  // opt-in runScripts, ignore the repo's own .npmrc). This fork's connectors.ts has NO npm-install
  // call at all -- confirmed by grep, zero hits for 'npm install'/'ignore-scripts' in
  // src/web/routes/connectors.ts. The underlying vulnerability upstream is patching (arbitrary
  // lifecycle-script execution on an unreviewed cloned repo) does not exist here: card 3f576e55
  // (Cybersec NO-GO cm#6148) already removed automatic `npm install` for GitHub connector repos
  // entirely (src/web/dashboard-settings.ts only DETECTS/REPORTS pending deps, never installs) --
  // a stronger fix than upstream's skip-scripts-by-default, applied earlier. Nothing to port.
  'src/__tests__/connector-install-scripts.test.ts':
    'NOT ADOPTED -- tests tryHandleConnectors() npm-install-scripts-skip behavior for a code path ' +
    "that does not exist in this fork: connectors.ts has no npm install call at all. Card 3f576e55 " +
    "already closed the underlying vulnerability with a stronger fix (dashboard-settings.ts never " +
    "auto-installs, only detects/reports pending deps). Nothing to port.",
  // hook-fail-closed.test.ts: fork's current file already asserts security.length === 17 (vs
  // upstream's 15) because Köteg 17 ported Discord reply|edit_message plus a broader gmail regex
  // and draft_email ALONGSIDE the fork's existing narrower patterns (union, not replacement, per
  // the file's own comment) -- taking upstream's 15 would drop hook coverage the fork deliberately
  // added on top. Formalizing an existing, already-implemented decision.
  'src/__tests__/hook-fail-closed.test.ts':
    'KEEP FORK -- security.length === 17 is a UNION of upstream\'s hooks plus the fork\'s own ' +
    "narrower patterns (Köteg 17, the file's own comment), not a replacement. Taking upstream's 15 " +
    'would drop hook coverage the fork deliberately kept on top.',
  // egress-allowlist-selfedit.test.ts: fork's hunk adds more deny-coverage (history-dir decoy,
  // bash-egress-allowlist.json target, RedHat GO 1f4c046b); upstream's hunk adds case-insensitivity
  // variants (review #2001 round 3). Verified via source read: scripts/self-pace-gate.mjs already
  // lower-cases the basename before comparing against the allowlist filename, so upstream's case-
  // insensitivity test already passes against the fork's current implementation -- it is a missing
  // TEST, not a missing feature. MERGE: keep both sets of cases, no real conflict.
  'src/__tests__/egress-allowlist-selfedit.test.ts':
    "MERGE -- keep fork's history-dir/bash-allowlist deny cases (RedHat GO 1f4c046b) AND add " +
    "upstream's case-insensitivity cases (review #2001 round 3). Verified the gate implementation " +
    'already lower-cases the basename before comparing, so the case-insensitivity test already ' +
    'passes against current code -- a missing test, not a missing feature. No real conflict.',

  // Card c8f33954 (non-trust-boundary drift re-decision, sibling of 417e2343, parent 7f0efce3).
  // All of the following verified against the fork's ACTUAL current source (not assumed from the
  // hunk text alone) -- each HEAD-side test/assertion was checked to still match today's code, or
  // the real feature (module, function) it depends on was confirmed present/absent.
  'src/__tests__/claude-plans-probe-route.test.ts':
    "KEEP FORK -- verified src/web/routes/claude-plans.ts imports rejectIfNotHumanAuth from " +
    "./auth.js (./auth-gate.js chain), matching the STORE_DIR mock HEAD expects; upstream's APP_TZ " +
    'mock reflects a different config shape not needed here. Ran the test as-is: 12/12 pass ' +
    'against current code.',
  'src/__tests__/host-move-proof-recipes.test.ts':
    "KEEP FORK -- verified src/web/agent-scaffold.ts's CURRENT INSTALL_ANCHORED_SUFFIXES is " +
    "['/store/.dashboard-token', '/scripts/hooks/', '/scripts/skill-index.sh', " +
    "'/scripts/skill-lint.mjs'], matching HEAD's expected subset exactly. Upstream's expected " +
    "'/scripts/marveen-api.sh'/'/scripts/recipient-ledger.mjs' do not exist in the fork's list -- " +
    'already a known deferral (see the HOSTMOVE923/ensureProjectRootInClaudeMd entry above: ' +
    "fork's suffix list is its OWN enumeration, not a port of upstream's).",
  'src/__tests__/install-voice-venv-gate.test.ts':
    "KEEP FORK -- verified the test file's current helper is named tmpDest (not tempDest), " +
    'matching HEAD. Both sides solve the same temp-dir-cleanup problem (fork: array + afterAll ' +
    "sweep; upstream: array + afterEach splice) -- functionally equivalent, no behaviour delta, " +
    'keeping current naming avoids a pointless rename.',
  // quota-week-segments.test.ts: already extensively self-documented (SKIPPED 2026-10-15, backend3
  // card f3dd0c65) -- the weekSegments()/weekly-row port onto the fork's modularised
  // renderQuotaStrip is a real frontend adoption, correctly left as a standing follow-up rather
  // than attempted here. Formalizing the existing note, not making a new decision.
  'src/__tests__/quota-week-segments.test.ts':
    'KEEP FORK -- the two weekSegments-dependent describes stay SKIPPED per the existing, ' +
    "self-documented note (card f3dd0c65, 2026-10-15): the feature lives in web/app.js's still-" +
    'monolithic kanban/updates region, kept as the STUB scaffold by the standing web/app.js ' +
    'policy. The CSS half already landed and that half of the test stays active. Porting the ' +
    "JS half onto the fork's modularised renderQuotaStrip is a real frontend adoption, already " +
    'flagged as a follow-up, not attempted here (no upstream merge, per this card).',
  'src/__tests__/restart-dev-channels-dialog.test.ts':
    "KEEP FORK -- verified agent-process.ts's current restart wrapper is restartAgentProcess " +
    '(withLifecycleLock) calling restartAgentProcessUnlocked(name, opts), matching HEAD exactly; ' +
    "upstream's willWake/ownsResume wake-ownership refactor does not exist in the fork.",
  'src/__tests__/restart-race-lock.test.ts':
    'KEEP FORK -- withLifecycleLock (card 28eb8340) unifies the stop/start critical section by ' +
    "design (verified present, src/web/agent-process.ts), already extensively self-documented in " +
    "the test's own comment as a deliberate fork adaptation of a different mechanism than " +
    "upstream's beginRestart/endRestart, not a missing fix.",
  'src/__tests__/restart-wake.test.ts':
    "KEEP FORK -- verified no willWake variable exists in src/web/agent-process.ts; the fork " +
    "has not adopted upstream's wake-ownership refactor (willWake/ownsResume), so HEAD's test " +
    'correctly pins current behaviour.',
  'src/__tests__/schedule-runner-precheck-async.test.ts':
    "KEEP FORK -- verified src/web/schedule-runner.ts's current function is runPreCheck (not " +
    "runPreCheckAsync) and its spawn call is literally spawn('bash', [scriptPath], ...), matching " +
    "HEAD's assertion byte for byte. Upstream's preCheckInvocation/inv.args shape does not exist " +
    'in the fork.',
  'src/__tests__/tmux-exact-target.test.ts':
    "KEEP FORK -- the symlink-to-/bin/bash fix (not /bin/sleep) is a measured, cross-platform " +
    'workaround for uutils-coreutils multicall dispatch rejecting an unknown applet name ' +
    '(DEVCITMUX1022-class flake, independently reproduced on this host). A symlink to /bin/sleep ' +
    "reintroduces the flake on any host where /bin/sleep is the uutils multicall binary.",
  'src/costops/ledger.ts':
    "KEEP FORK -- verified src/costops/agent-budgets.ts does not exist; upstream's " +
    "evaluateAgentBudgets/per-agent token_prices feature is not built in this fork, which has its " +
    'own complete weekly-quota cost system (weekly-limit.ts/weekly-threshold.ts/weekly-hard-' +
    'stop.ts/apply-offload-ramp.ts). Adopting the import would require building a feature this ' +
    'fork does not have -- a feature decision, out of this no-merge card.',
  // channel-mcp-reconnect.ts + background-tasks.ts: both use makeLazyBinResolver('tmux'), the
  // fork's PREVAILING tmux-invocation idiom -- verified 8 call sites across the codebase
  // (agent-process.ts, agent-worker.ts, channel-monitor.ts, channel-plugin-unlock.ts,
  // context-restart-gate-runner.ts, reauth-healer.ts, stuck-tool-call-watcher.ts, and these two),
  // including agent-process.ts itself, which ALSO has the newer tmuxInvocationFor (used only in
  // its own restart path, per the already-decided 'src/web/routes/agent-terminal.ts' entry above).
  // tmuxInvocationFor exists now where that entry said it didn't -- but it has not replaced the
  // lazy-resolver idiom fleet-wide, it coexists for one specific call site. Adopting upstream's
  // ad-hoc promisified pattern for just these two files would fragment the convention without a
  // corresponding fork-wide migration decision.
  'src/web/channel-mcp-reconnect.ts':
    "KEEP FORK -- makeLazyBinResolver('tmux') is the fork's prevailing tmux-invocation idiom " +
    '(verified 8 call sites fleet-wide); adopting the one-off promisified pattern here would ' +
    "fragment the convention without a fork-wide migration decision. tmuxInvocationFor (the real " +
    "own-OS-user fix from the agent-terminal.ts entry above) coexists for ONE specific call site, " +
    "it has not replaced the lazy resolver fleet-wide.",
  'src/web/routes/background-tasks.ts':
    "KEEP FORK -- same reasoning as src/web/channel-mcp-reconnect.ts above: makeLazyBinResolver " +
    "is the fork's prevailing idiom, verified at 8 call sites.",
  'src/web/routes/daily-log.ts':
    "KEEP FORK -- verified agentKeyToAgentId (../auth-device-keys.js) is actually called here " +
    "(authenticatedAgentId resolution for device-key auth), core to this fork's auth system. " +
    "Upstream's containsSuspiciousContent (./memories.js) does not exist in the fork -- a " +
    'different, unbuilt content-screening feature, not a competing fix for the same problem.',
  'src/web/routes/recall.ts':
    "KEEP FORK -- verified agentKeyToAgentId is actually called here, same as daily-log.ts above. " +
    "Upstream's parseDateExpr (../../date-range.js) does not exist in the fork -- a different, " +
    'unbuilt date-expression feature.',

  // Card 4eb41f64 (backend3, 2026-10-31), the 15 files still nobody-decided out of c8f33954's
  // scope (WhiteHat pre-opinion comment 27159 on this card's own plan, comment 27153). Each
  // decision below was corrected against WhiteHat's measurements before being written here --
  // see 27159 for the full reasoning this records.
  //
  // GROUP A -- upstream-only, fork does not have the file at all. NOT ADOPTED, each a separate
  // follow-up adoption card (per WhiteHat: a deferral with no card id turns nobody-decided into
  // decided-and-forgotten).
  'scripts/hooks/credential-gate.py':
    "ADOPTED (card 42d952bc, Gate-SHA f163d6cc921ff98bcd99ef858dfe623f881408c3) -- a PreToolUse " +
    'hook blocking outgoing letters that carry a credential (password/PIN/WiFi key), with a ' +
    "shared-value list, cross-recipient dedup, and a one-shot acknowledgement CLI. Overlap check " +
    "(this card's own Kesz-ha point 1) confirmed zero hits for password/credential/PIN/wifi terms " +
    "in email-approval-gate.py and outgoing-copy-gate.py -- neither existing gate inspects letter " +
    'content for a credential, so this is net-new coverage, not a duplicate. Ported with two ' +
    'fork adaptations (documented in the file\'s own docstring): classify_mail_tool replaced with ' +
    'a local _is_mcp_send() helper reusing outgoing-copy-gate.py\'s existing deny-by-default ' +
    'classifier, and collect_mcp_body\'s arity matched to this fork\'s actual 1-arg signature. ' +
    'Wired into .claude/settings.json with the same 7 static PreToolUse matchers as ' +
    'email-approval-gate.py. (This GROUP A heading above, added by card 4eb41f64/backend3 while ' +
    'this adoption landed concurrently, still correctly describes OTHER files in this block -- ' +
    'only this one and its test below are no longer GROUP A.)',
  'scripts/__tests__/credential-gate.test.py':
    'ADOPTED (card 42d952bc, Gate-SHA f163d6cc921ff98bcd99ef858dfe623f881408c3) -- ported ' +
    'alongside scripts/hooks/credential-gate.py above, same reasoning. One upstream test case ' +
    '(bash_send() with a `< file` redirect) was changed to an inline --body literal, because this ' +
    "fork's email_extract.py (TOCTOU924, card 14256aac) deliberately treats any `< file` " +
    'redirect as unreadable_reason; a separate HTML-body case was routed through an MCP ' +
    'tool_input call instead of a Bash command string for the same reason. All PASS.',
  'scripts/recipient-ledger.mjs':
    "NOT ADOPTED (deferred, card 251ba892) -- a verified-recipient ledger backing an " +
    "outbound-address gate, preventing sends to an invented/unverified address. The fork does " +
    'not have this gate today. WhiteHat did not rank the overlap with the fork\'s existing ' +
    'outbound gates -- that check is part of card 251ba892.',
  'scripts/__tests__/morning-stamp-gate.test.sh':
    'NOT ADOPTED -- the fork already has the production fix this test describes (the ' +
    'delivery-proof SENTINEL in scripts/morning-briefing.sh: SENTINEL=MORNING_SENT_OK_$(date ' +
    '+%s)_$$, stamp only when the sentinel is the last line AND every chunk sent ok=true), with ' +
    'its own equivalent coverage already in the fork (morning-briefing-slack-delivery.test.sh, ' +
    'morning-briefing-no-poller.test.sh -- verified these assert the exact same ' +
    'not-stamped-unless-delivered invariant across Slack/Telegram combos). Duplicate coverage ' +
    'under a different harness, not a gap. Consistent with this same file\'s drift entry ' +
    '(morning-stamp-gate, line ~1648) naming it as a script the fork does not ship at that path.',
  'scripts/__tests__/morning-timer-park.test.sh':
    'NOT ADOPTED -- tests park_morning_timer, a function already explicitly NOT ADOPTED on ' +
    'this fork\'s update.sh (card c2aeefa5, re-confirmed and actually REMOVED after leaking in ' +
    'via a merge per card ef6a8031 -- see update.sh:692-701). A test for a function the fork ' +
    'deliberately does not call stays un-adopted too.',

  // GROUP B -- both sides have the file, content differs.
  // STALE PREMISE, CORRECTED 2026-11-29 (backend2, card a9417631, Hullam 29-31 part 1): the
  // original note below assumed OSS_INVENTORY_*/AGENT_TOKENS were upstream-only, unbuilt features.
  // That is no longer true -- THIS merge batch adopts both (scripts/opensource-inventory.py,
  // src/web/agent-tokens.ts + src/__tests__/agent-tokens-scope.test.ts are staged elsewhere in it),
  // plus MEMORY_CONTENT_FILTER_STRICT_COMMANDS. The conflict hunk in THIS round documented exactly
  // those three rows, fork side empty -- adopted wholesale, not re-refused on the stale premise.
  // Reason (b) below (the insecure curl recipe) was in a DIFFERENT hunk of this same file from an
  // earlier round and is untouched by this round's conflict; re-check it directly before ever
  // reusing this key's old text for a future round instead of assuming it still applies.
  'docs/config-reference.md':
    'ADOPTED (2026-11-29 round only, OSS_INVENTORY_*/MEMORY_CONTENT_FILTER_STRICT_COMMANDS/' +
    'AGENT_TOKENS rows) -- all three features are built in this same merge batch; fork side of ' +
    'the hunk was empty. See the superseded-premise note above for the EARLIER NOT-ADOPTED text ' +
    'this key used to carry (profileId rename, PERMISSION_ALERT_MARKS, daily-log mirror, and the ' +
    'insecure curl-recipe hunk) -- those were a DIFFERENT hunk/round and were not re-examined now.',
  'scripts/channel-outage-alarm.sh':
    "NOT ADOPTED (deferred, card 363339b4, LOW) -- upstream adds a real small hardening on top " +
    "of the same safe piped-curl idiom the fork already uses: rejects a bot token containing a " +
    "quote/backslash/newline before building the -K config line, preventing config-injection " +
    'via an unusual token value. Low-risk, worthwhile, but implementing it is a merge, out of ' +
    'this drift card\'s scope.',
  'scripts/channel-watchdog.sh':
    'KEEP FORK (reliability surface, not a security one -- corrected per WhiteHat 27159: ' +
    "upstream's RESPAWN_CMD DOES carry IS_SANDBOX=1 too, ROOTRESPAWN1001 is upstream's own " +
    '#1665; only the three MCP_* vars are fork-only). The fork\'s RESPAWN_CMD carries ' +
    'MCP_SERVER_CONNECTION_BATCH_SIZE/MCP_CONNECTION_NONBLOCKING/MCP_TIMEOUT (card d95f71c9, ' +
    'closes an MCP-registration-timeout outage) which upstream has none of. Taking upstream ' +
    'wholesale would silently reopen the outage the watchdog exists to recover from. Anchor ' +
    "below pins all three vars together, so dropping NONBLOCKING or TIMEOUT alone is also red.",
  'scripts/doctor.sh':
    'KEEP FORK (the fork\'s own checks); upstream\'s Spotlight (macOS) diagnostic block ' +
    'flagged as an independent, non-conflicting follow-up candidate (different, unrelated ' +
    'check; MERGE would be safe later but is out of scope now). The fork\'s own blocks here are ' +
    'real security/supply-chain checks run against the LIVE installed tree (card ec5173a5: ' +
    'bearer-token-in-curl-argv check on installed agents; card f39dd8fb: seed-skills/ ' +
    'untracked-files check) -- doctor.sh is explicitly the ONLY place these can run (the vitest ' +
    'guard cannot see a live install). Losing them silently would remove real coverage. Anchor ' +
    "below pins the argv check only (per WhiteHat 27159: the seed-skills check is fork-only too " +
    "but this map allows one anchor per entry key) -- f39dd8fb's check is NOT pinned by this " +
    'anchor and that gap is accepted, not hidden.',
  'scripts/hooks/email_extract.py':
    "KEEP FORK, WITH AN ANCHOR (corrected per WhiteHat 27159 -- this was initially mis-scoped " +
    "as NOT ADOPTED/no-anchor; it is a security surface, the shared extraction module behind " +
    'email-approval-gate.py, outgoing-copy-gate.py and email-extract-parity.test.py, so by this ' +
    "card's own rule it needs a KEEP FORK anchor like the other security surfaces). The plan's " +
    'original claim that upstream "adds @file body reading" was wrong: the fork already has it ' +
    '(collect_bash_body, GATEBINVAK916 @file/-F/--post-file/-T forms) plus fork-only fixes ' +
    '(_BASH_ATTACH_RE, TOCTOU924). Upstream\'s _read_body_file/_payload_text is a DIFFERENT ' +
    'implementation of the same thing, plus by-name tool detection in collect_mcp_body the fork ' +
    'does not have (flagged as a follow-up candidate, dedicated review per this file\'s own ' +
    "earlier entry that a security-audited function wants its own review, not a rider on a " +
    'drift re-decision).',
  'scripts/hooks/send-invocation-cases.json':
    'ACKNOWLEDGE-ONLY -- large (863-line) shared test-fixture/contract file between the two ' +
    'mail gates (outgoing-copy-gate.py, email-send-gate.mjs). The _comment difference documents ' +
    'a prior explicit decision (INTERAGENTHOMOGLIF923, NOT adopted, cards ee7bc2ba/14256aac) ' +
    'already recorded elsewhere in this same file; remaining content differences likely mirror ' +
    'the same gate-shape divergence. VERIFIED (closing the gap WhiteHat 27159 flagged as ' +
    'unverified): src/__tests__/send-invocation-conformance.test.ts reads this file\'s `cases` ' +
    'array directly and runs BOTH outgoing-copy-gate.py and email-send-gate.mjs against every ' +
    'case\'s expected verdict (grep-verified, readFileSync of this exact path). A wholesale ' +
    'upstream swap of the cases array is therefore its own tripwire through that test, not ' +
    'through this acknowledgement alone -- no separate anchor needed here. A full ' +
    'line-by-line audit of the 863 lines for subtler per-case drift remains out of this ' +
    "card's budget, deferred to a dedicated review.",
  'scripts/hooks/telegram_progress_watchdog.py':
    'NOT ADOPTED (deferred, card c6abbcf5) -- WhiteHat\'s strongest adoption candidate in this ' +
    "batch (comment 27159). Upstream's change (#2269) distinguishes a CLI-written " +
    'session-limit/API-error line from a real agent answer (stops the watchdog delivering the ' +
    "CLI's own outage text as the agent's reply), adds a round_activity check so the " +
    '15-minute wedged-backstop does not fire on a round still actively working, and ledgers ' +
    'real sends. No fork-side anchor possible (the feature does not exist); recommended its own ' +
    'dedicated card rather than a drift-card rider.',
  'scripts/self-pace-gate.mjs':
    'KEEP FORK, explicitly and firmly, for the decision itself -- but the decision text must ' +
    'NOT claim the fork side is the stronger one (WhiteHat 27159 correction): upstream is AHEAD ' +
    'on the self-pace schedule surface. Upstream\'s side removes the AST-divergence shadow-mode ' +
    'mechanism (astMode/divergenceHead/recordAstDivergence, card f16b3165\'s dark-launch ' +
    'instrumentation, two prior Cybersec F-findings on this exact mechanism) and replaces it ' +
    'with a worker_threads-based approach this fork has never reviewed -- a wholesale swap ' +
    'without dedicated WhiteHat/RedHat review would be reckless and is out of this card\'s scope ' +
    'regardless. SEPARATELY, WhiteHat measured (archived scripts/ from both trees, synthetic ' +
    'PreToolUse JSON, SELF_PACE_AST=off) a 6-shape self-scheduling gap -- python3 -c urllib POST, ' +
    'node -e fetch POST, curl to /api/sch{e,}dules, a bare file write directly under ' +
    '~/.claude/scheduled-tasks/, cp /dev/null into that dir, native Write to a file there -- ' +
    'where the fork ALLOWED and upstream DENIED. CLOSED, not a residual: follow-up card 2e04a52e ' +
    're-measured all 6 shapes against the LIVE fork gate (gateDecision, not the archived-tree ' +
    'snapshot) and found every one already denied. CORRECTED PROVENANCE (RedHat/Cybered NO-GO, ' +
    'card 2e04a52e round 2, comment 32345): the closing code is upstream commit a328d3b41 ' +
    '(#1999, 2026-10-20), which reached the fork via card 4f3c0287 (merge cea2c7e21, landed ' +
    '2026-11-14) -- an upstream-port batch, not an independent fork incident; the "4x HTTP 200" ' +
    'comment in governance-gates.test.ts describes a328d3b41\'s own upstream incident, not a ' +
    'fork-original one. CORRECTED PIN COVERAGE: only 3 of the 6 shapes (python3 urllib, node ' +
    'fetch, brace-expand curl) had a reopen-mutant-proven pin as of card 2e04a52e round 1; the ' +
    'other 3 (bare file directly under the store dir, cp /dev/null into it, native ' +
    'Write/Edit/MultiEdit on a bare file there) were added and mutation-proven in round 2. Both ' +
    'sides still allow a 7th, variable-composed shape (shared gap, unresolved, out of ' +
    '2e04a52e\'s scope). ROUND 2 ADDITION (RedHat Finding 1 HIGH / cybersec2 F3 LOW): upstream\'s ' +
    'MCP filesystem write-gate (b9dadf48d, #2502, never ported) left mcp__filesystem__write_file/ ' +
    'edit_file/create_directory/move_file completely ungated on this surface -- closed with a ' +
    'minimal mcpDecide() reusing the existing native-Write deny logic (not upstream\'s generic ' +
    'mcpDirDeny framework), wired into the injectSelfPaceGate hook matcher alongside MultiEdit. ' +
    'The anchor below pins the fork-only AST cutover mechanism as a tripwire for the ' +
    'wholesale-swap decision -- it does NOT satisfy "every KEEP FORK on a security surface is ' +
    'protected": there is no fork-only enforcement fact in this file to pin for the 6-shape ' +
    'question (SCHEDULE_STORE_RX, allowlistBashSegmentAllowed, fileToolTargetsAllowlist all exist ' +
    'on both sides) -- the actual protection for that question is the governance-gates.test.ts ' +
    'pins named above. RedHat Finding 3 (shared fork+upstream residual: printf/echo into a ' +
    'script file run after, curl -K from an echo-written config, base64-decode-piped-to-sh, ' +
    'string-concatenation, python chr()-built paths) is NOT closed by this card -- open follow-up.',
  'scripts/sms/seeme-send.py':
    'KEEP FORK (corrected per WhiteHat 27159 -- the case is stronger than originally stated, ' +
    'and the original description of upstream was wrong). The fork\'s approval-consumption is ' +
    'content-hash-bound (content_hash = sha256(recipient+text)), single-use (atomic ' +
    'consumed_at) and time-windowed (SEEME_APPROVAL_WINDOW_S) -- card 779b9660/fd10c70b WhiteHat ' +
    'F1. Upstream\'s check_approval (line 194) tests only that the recipient digits occur as a ' +
    'substring of the description, binds NO text at all, has no time window, and its consume ' +
    'call echoes the row\'s own content_hash back (rec.get("content_hash"), line ~210) -- the ' +
    'sender never compares the hash against the (recipient, text) it is about to send. This is ' +
    'a materially weaker binding than "a substring recipient-text match", which is what the ' +
    'original plan said. Named explicitly as a security surface by this card. Anchor below pins ' +
    'the strongest binding fact (the recipient-string check inside _description_binds), not the ' +
    "weakest control: the original \"if content_hash != anchor:\" needle dies on a wholesale " +
    'upstream take but survives an in-place weakening (revert _description_binds to a substring ' +
    'check, drop the APPROVAL_WINDOW_S test).',

  // GROUP C -- fork-only, upstream does not have the file at all.
  'scripts/test_garmin_run_gate.py':
    'KEEP FORK (trivial) -- upstream does not have this file at all (deleted or never existed ' +
    'there -- delete/modify conflict, no blob to pin per the drift tool\'s own report). ' +
    'Fork-only test for a fork-only feature; no real upstream side to compare against, no ' +
    'anchor needed since there is no shared content upstream could silently reopen.',

  // Card 7f0efce3, DevO, 2026-10-31. Re-decided from the drift tool's live report, not from the
  // card's own (now stale) file list -- the card named 7 files, the live report named only these 2.
  'scripts/hooks/telegram_progress_clear.py':
    'KEEP FORK (trivial) -- checked the conflicting hunks line by line: every one is comment-only ' +
    'prose describing the OUTAGE_TEXT/no-answer logic this fork already ported from upstream #2269 ' +
    '(card c6abbcf5). Both sides describe the IDENTICAL behaviour (same markers -- isApiErrorMessage, ' +
    'the "<synthetic>" model, known prefixes; same ledger write rule) in different words: ours cites ' +
    'the fork\'s own card, upstream cites its issue number. No code line differs. Nothing to merge.' +
    ' CORRECTION 2026-11-06 (DevO, card 7391f09a): "No code line differs" above is FALSE -- re-read ' +
    'via `git diff upstream/main -- scripts/hooks/telegram_progress_clear.py`, not from memory. The ' +
    'hunks are mostly comment rewording (dropping the "#2269" issue-number citations in favour of ' +
    'plain prose, since the port is long-settled), but two real code changes ride along: the local ' +
    'variable `sent_to` was renamed `dest_sent`, and the `if answer and synthetic: ... continue` / ' +
    '`if answer and dest not in sent_to:` pair was refactored into a single `if ... elif` chain. Both ' +
    'are BEHAVIOURALLY EQUIVALENT (continue-then-separate-if and if/elif skip the second branch under ' +
    'the same condition either way) -- the KEEP FORK resolution is unchanged, only the claim that ' +
    'nothing in the diff is code is withdrawn.',
  'src/web/agent-bundle.ts':
    'KEEP FORK FOR NOW, real gap flagged for a follow-up card -- this fork\'s isReservedSenderId ' +
    '(system-directive-id.ts) blocks naming an agent "system" or the SYSTEM_DIRECTIVE_SENDER id (the message-' +
    'impersonation guard from card b46a4b7e; upstream has no equivalent check at all for the ' +
    'system-directive channel, since that channel does not exist upstream). Upstream\'s competing ' +
    'check, RESERVED_AGENT_IDS (= FIXED_RESERVED_AGENT_IDS from sanitize.ts, [\'system\', ' +
    '\'heartbeat\', \'telegram-coordinator\', \'channel-coordinator\'] + an optional VOICE_CHANNEL_ID), ' +
    'is a DIFFERENT, wider list this fork does not have at all -- verified by grep: no ' +
    'RESERVED_AGENT_IDS/FIXED_RESERVED_AGENT_IDS/VOICE_CHANNEL_ID symbol exists anywhere in this ' +
    'fork\'s config.ts or web/sanitize.ts. Adopting it is not a 2-line swap: it needs config.ts + ' +
    'sanitize.ts additions AND a check for every OTHER place an agent name is validated (not just ' +
    'bundle import), since a name like "heartbeat" or "telegram-coordinator" colliding with an ' +
    'internal process is exactly the kind of bug that would NOT show up in this one file\'s tests. ' +
    'Not resolving that port under drift-reconciliation time pressure (same reasoning as the ' +
    'agent-terminal.ts TMUX entry above). Keeping the fork\'s own check as-is for now does not lose ' +
    'anything upstream already had (upstream never had isReservedSenderId); it only leaves the ' +
    'heartbeat/telegram-coordinator/channel-coordinator name-collision gap open, same as before ' +
    'this round. Follow-up: port FIXED_RESERVED_AGENT_IDS + RESERVED_AGENT_IDS and wire it in ' +
    'alongside (not instead of) isReservedSenderId at both call sites in this file.',

  // Card e3639e67 (upstream 201-300, 2f5ab62f4..6a8f7d254), MikroB decision 31172: same custom-provider
  // REST surface DEFERRED per card 965b0b2b above (tryHandleCustomProviders, src/web/custom-providers.ts) --
  // this is its "usedBy" test, wholly about the deferred route. Dropped rather than adopted; re-add
  // if/when card 965b0b2b's follow-up builds the route.
  'src/__tests__/custom-providers-used-by.test.ts':
    'NOT ADOPTED -- same premise as the tryHandleCustomProviders entry above (card 965b0b2b): the ' +
    'whole file exercises the deferred /api/custom-providers REST surface\'s "usedBy" feature, which ' +
    'this fork does not ship. Dropped whole; re-add if that surface is ever adopted.',

  // Card e3639e67, MikroB decision 31176 (re comment 44640): defer the WHOLE English-install agent-text
  // feature (PERSONAESC1107, commit 7c88111d4), not just the 5 builder functions this session found
  // missing the dispatch -- half the dispatch sites already existed from an earlier session and the
  // content-parity test showed 55/91 cases still red (translated text doesn't match this fork's own,
  // diverged Hungarian wording in several already-wired sections). Half-adopted was judged worse than
  // none. Follow-up: card 40b56847 (backend3, full adopt with English text authored against OUR
  // Hungarian content, parity table, 91/91 tests) -- do not start it until e3639e67 lands.
  'src/web/agent-scaffold-en.ts':
    'DEFERRED (not refused), follow-up card 40b56847 -- the English-twin bodies exist but were ' +
    'authored against UPSTREAM\'s own Hungarian wording, which has diverged from this fork\'s; wiring ' +
    'the dispatch without re-authoring the content against our actual text landed 55/91 tests red. ' +
    'Removed from this merge; 40b56847 does the real-content port.',
  'src/__tests__/generated-sections-en.test.ts':
    'DEFERRED, same decision as the src/web/agent-scaffold-en.ts entry above (its content-parity test) ' +
    '-- follow-up card 40b56847.',

  // Card e3639e67: trimmed one case (the second-reviewer describeCall formatting test) out of
  // approval-texts-en.test.ts. Genuinely undecided, not precedent-backed like the entries above --
  // flagged here rather than silently dropped, no follow-up card opened yet.
  'src/web/routes/review-action.ts':
    'DEFERRED (approval-texts-en.test.ts\'s second-reviewer describeCall case trimmed) -- the whole ' +
    'second-reviewer approval flow predates this card\'s 201-300 range and has zero prior precedent ' +
    'here; not re-decided under this round\'s time budget. No follow-up card opened yet -- flag for ' +
    'MikroB before the next wave touches this file.',
} as const

// THE UPSTREAM CONTENT EACH RULE ABOVE WAS DECIDED AGAINST (card a1d613e3, Cybersec msg 19105).
//
// THE DEFECT THIS CLOSES. The acknowledgement above is keyed on the FILE NAME and nothing else, so
// it is permanent: once a path appears in it, ANY later conflict in that file -- a different hunk,
// different semantics, a weakened assertion -- passes this guard silently, forever. That is not a
// hypothetical. Card 0ea89716 chose the acknowledgement list OVER GUARDED_FILES precisely BECAUSE
// "upstream legitimately keeps editing the file", so a future, different conflict there is the
// stated PREMISE of the decision, not an edge case. And one of the exempted files,
// src/__tests__/installer-start-and-fallback.test.ts, is itself a watchdog -- it measures that an
// installer abort really happened. An upstream change that weakened it would have crossed a gate
// whose only comment on the matter was "we already decided about this file".
//
// SO THE RULE IS BOUND TO CONTENT, NOT TO A NAME: the upstream-side blob sha the decision was read
// against. Same file, same blob -> the decision still describes what is there, land on. Same file,
// DIFFERENT blob -> the guard blocks again and asks for a fresh decision. The "decide once" benefit
// survives (the identical conflict never stops a landing twice); the permanence does not.
//
// GRANULARITY, STATED HONESTLY: this is the whole FILE's blob, so it also trips on an upstream edit
// that never touches the conflicting region. That over-triggering is deliberate and is the cheaper
// error -- it costs one re-read of a file we already know is contentious, whereas under-triggering
// is the defect being fixed here. It is also only ever evaluated for files that ACTUALLY conflict
// in this run, so an upstream edit that resolves the conflict is silent.
//
// Typed as Record<keyof typeof ACKNOWLEDGED_CONFLICTS, string>: a rule without a recorded blob, or
// a blob without a rule, is a COMPILE error rather than a silent gap between two lists.

export const ACKNOWLEDGED_UPSTREAM_BLOBS: Readonly<Record<keyof typeof ACKNOWLEDGED_CONFLICTS, string>> = {
  'src/web/routes/agent-terminal.ts': 'cf57ba1065272a7bde9723865d5709faaf05ed21',
  // Card 647e0b6f -- see the matching ACKNOWLEDGED_CONFLICTS entries above for the reasoning.
  'install-lang.sh': '9c640782a4db30c49de0dcb5e07343039fdd04ad',
  'install-macos.sh': 'e21ff8ec7b2fdc3f90af2bae5b8971469c6146c1',
  'scripts/pre-pr-review.sh': '4b7926fcb3cd31569820c6d0d61ded08cff6bc98',
  // Card 4f15966e: pinned at the upstream blob whose detectsPermissionDialog this resolution
  // compares against. If upstream edits this file again, the rule above is re-read before the merge
  // rather than assumed to still describe what is there.
  'src/pane-state.ts': 'b59475899e2fa352e9cfb4dbda2c847205bccd3d',
  'src/__tests__/governance-gates.test.ts': 'cbebd61b28a48a8ced6935329aa9d7c36e2f13fe',
  'src/kanban-dispatch.ts': '7fffc38f78b99573fb88fd797ac67b3593ffb872',
  'src/__tests__/kanban-dispatch-rearm.test.ts': 'd9a186a0af48c44c14299c284dbe0caf45d8feaa',
  'src/auto-restart.ts': 'a1f2d75ed063a78eb5be23acb2c4138ca14fff19',
  'src/web/hook-registration-guard.ts': '3bdb2fb5ad84325a9cf9c9dcd9edfeace526346f',
  'src/model-fallback.ts': '93ea8f17a6c9608003f047c1c9b5f8defe0f1da8',
  'src/__tests__/model-fallback.test.ts': '09bc3bf772d195be0980f4bec929eed4ecfadc67',
  'src/web/update-checker.ts': 'b4dffa346e8f60bec6466b6c9b0ca9b48202971b',
  'src/__tests__/update-checker-branch.test.ts': '517c85905023c900f85dc33d6027ee427d339279',
  // Card d79a69b5 (backend3, 2026-09-28): EXECUTED (TMUXWINDOWATTR920 + GATEMTIME922) against
  // upstream 26ac8c83's blob -- see this file's ACKNOWLEDGED_CONFLICTS entry above.
  'src/web/context-restart-gate-runner.ts': '588c35241193764152514a9ecdd196622b2fd377',
  'src/web.ts': 'cc00ef2535cb6d21698207cb2169b855e6457173',
  'src/web/keychain.ts': '1e1730ee0d8f6b1d4b51c5c254f3fab56acfa376',
  // Re-measured 2026-11-29 (backend2, card a9417631, Hullam 29-31 part 1): upstream added the
  // measure-only host class (EGRESSMEASURE1025, #2259) on top. NOT ADOPTED decision unchanged
  // (see ACKNOWLEDGED_CONFLICTS entry above); blob bumped to track it.
  // Re-measured 2026-12-13 (backend3, card e3639e67, Hullam 29-31 part 3): upstream commit
  // 8c60375415006896f29b56c4c817a9e52150d0ac (GATECOMMENTQUOTE1104) extended the shared comment
  // masking. NOT ADOPTED decision unchanged (see ACKNOWLEDGED_CONFLICTS entry above); blob bumped.
  'scripts/hooks/bash-egress-parser.mjs': 'a38fe2e0c10f10e027374d95c5acded284664158',
  'src/__tests__/bash-egress-measure.test.ts': '37b52fc3f97c4ab252be48b6badcf20d21f555e9',
  'src/__tests__/connector-install-scripts.test.ts': 'a20eba1b0d727a8f0e7e5b8d26d540f08c94f37d',
  'src/web/agent-scaffold.ts': '351cb47f5c60aa7e7cd41f6f1c3aca937a771a7b',
  'src/db.ts': 'a0e29d89865e34ed4b7a1c8c13027dd00d71faae',
  'src/memory.ts': 'af9f66316bd85499a8bafe47444a9b9e0ab779bd',
  'src/channel-coordinator/ingest.ts': 'fc13ad6f84fa90c86194d505dc05279275301b8c',
  'src/web/routes/agents.ts': '6fc429ed133ea5e7b0b49ceea817a5cbf430ffe9',
  'src/web/routes/marveen.ts': '56e36a5fc5dfa53ca0cf33e19cc264a3918169a5',
  'src/web/routes/overview.ts': '4354050c853e16c1f8ca72d30e59bc2a3ea027b8',
  // Pinned against upstream's src/__tests__/agent-provider-env.test.ts (the fork's own file at
  // this same relative path was renamed to provider-env-adoption.test.ts, card 123983f3). KEY
  // FIX 2026-09-26 (Cybersec F1 MEDIUM, ccdddce5 gate): the key must be the upstream path the
  // drift-watcher actually checks, not the fork's renamed filename.
  'src/__tests__/agent-provider-env.test.ts': 'f5392371591343fbfa160bb88f65ebcca2fd1fcf',
  'src/__tests__/agent-tool-deny.test.ts': '2fc2bb6efe27090fd3de195af9b066018f46c87c',
  'src/__tests__/api-messages-freshness.test.ts': '1a7c16690c0c6f90e7b189226afe9e16a4d4353b',
  'src/__tests__/email-send-gate.test.ts': 'c666d52c3e21ff4edc9eade2485c68a5b3ae08da',
  'src/__tests__/fleet-helper-search-carries-the-label.test.ts': '27e2e678e110f3ad2c79fc3d98075508f03fa848',
  'src/__tests__/heartbeat-db-size.test.ts': 'db39d97058e6f7d6a9998a021c79606d99acd588',
  'src/__tests__/heartbeat-summary-truncation-safe.test.ts': '421a006551756ddd01d73223299e8760f3de077c',
  'src/__tests__/memories-search-has-a-floor.test.ts': 'a8c0fca43ac21a0e2e62fc738ffad9b9b5dc1c9a',
  // ROUND 17 BLOB BUMPS, 2026-09-06 (card 26ab08a2's landing-block; upstream tip 14028011). Seven
  // pins went stale at once -- the fifth drift in one day. Three of them carry their reasoning in
  // the RULE above, because the increment lands on or beside the hunk the rule decides:
  // context-restart-gate-runner.ts, agent-scaffold.ts and routes/updates.ts.
  //
  // The four below are the ordinary kind: upstream moved, ENTIRELY outside the recorded conflict,
  // each read against its own rule rather than waved through as a set.
  //
  //   db.ts (cf4c1052 -> c554b375, +27): the other half of #1202 -- a new
  //     openInboundQuestionMessageId() beside hasOpenInboundQuestion(), returning WHICH message is
  //     open so a caller can ask whether the agent has been shown it, and '' (not null) when the
  //     row carries no id, so "unknown" reads as "not seen". This rule decides a COMMENT-ONLY
  //     collision at moveKanbanCard(); zero overlap. Pairs with the runner entry above:
  //     adopt-together-or-neither.
  //   channel-monitor.ts (8e6eeb28 -> 8195748c, +79/-0, purely additive): #1194's recovery brief
  //     after a watchdog restart -- a fresh session comes back with the plugin reloaded and the
  //     conversation gone, so the agent sits at an empty prompt while its uncommitted branch and
  //     in_progress card wait. It imports restart-recovery-brief.js, a module that does NOT exist
  //     in this fork (measured), so adopting it would be a two-file port, not a merge. This rule
  //     decides triggerMarveenMemorySave; zero overlap.
  //   scripts/channels.sh (f3bafcfa -> 287de06e, +33/-5): #1206 names every resolve_main_model
  //     failure to store/channels-failures.log instead of returning a silent empty, and searches
  //     node's standard install paths under a thin launchd PATH. This rule decides the two
  //     guard-alert POSTs and the -H @"$_hdr_file" 0600-temp-file pattern; zero overlap.
  //   scripts/hooks/outgoing-copy-gate.py (6a6224cd -> d97e9683, +53/-16): #1195/#1200 add a
  //     _gate_log() that TIMESTAMPS every line and route the existing writes through it. Their own
  //     note is worth reading rather than summarising away: 8005 log lines, four distinct messages,
  //     one of them recording a FAIL-OPEN pass-through on the Telegram branch, with no way to place
  //     it in time. One of the rewritten call sites is the load_bad_name() sentinel line this rule
  //     protects -- the SENTINEL LOGIC is untouched, only how its message reaches the log. Round 14
  //     already recorded that this fork's zero-pattern rules file passes silently under the fork's
  //     sentinel path while upstream's merged policy makes the same state loud; that argument is
  //     unchanged and still belongs on a gated card, not here.
  'src/web/routes/updates.ts': '7755cd0e260fe60fc274d1475afd31f9e4503419',
  'src/web/routes/claude-plans.ts': '5d7d740d1df2c196626413acd34b2f4b65ea1a0b',
  'scripts/dashboard-user.ts': '0711c0edd9914dd9192e2810936ea465cdd3dfbb',
  'src/config-registry.ts': '4189d07fa872e3ccf8de26c4177d51e6cf8fd561',
  'src/web/inbox-nudge-watcher.ts': '183bf0f988db707e70041119f2078bd311c46269',
  'src/web/routes/kanban.ts': '28c971dadbe0eb40bd5a7423a7711b11acc1d763',
  'scripts/hooks/egress-gate.mjs': '5a74712f1484d6a80fbdf7c4e19b47ae2fae6433',
  'src/__tests__/egress-gate.test.ts': 'c24ca54ffc49de70d602790fa1d6b80e3aea4156',
  'src/web/context-guard-runner.ts': 'c4af39f18b654d9f8d5e9d67eed35e59605bd083',
  // BLOB BUMP 2026-09-04 (card 368b77f7, the URGENT landing block) for web/app.js, package.json and
  // vitest.config.ts. Upstream moved 5c9a9252 -> 1df099be, and all three pins went stale for ONE
  // commit: BRIDGEHU813 (#1170), "the pairing errors speak the install's language". The recorded
  // RESOLUTION RULES ARE UNCHANGED -- only the upstream side moved, and it moved for a feature this
  // fork has not adopted:
  //   package.json      + a `browser-verify` npm script
  //   vitest.config.ts  + tests/browser/** added to the exclude list
  //   web/app.js        + bridgeEnrollErrorText(), translating pairing errors on the server's stable
  //                       `code` instead of its English sentence
  //   web/lang/*.js     + the auth.bridge.err.* keys those two consume (see their entries above)
  //
  // Diffed against the named slice, as web/app.js's own rule requires: this fork HAS bridge pairing
  // (bridgeEnrollFromUi lives in the extracted web/app-settings-auth.js) but NOT the code-based error
  // translation, and it has neither playwright.browser.config.ts nor tests/browser/**. So BRIDGEHU813
  // is a real, applicable adoption decision -- and it is taken on its own card, NOT folded into this
  // pin refresh. A feature adoption hidden inside a blob bump is exactly what this map exists to stop.
  //
  // ADOPTED 2026-09-04 on that separate card (73cf0a22), so the paragraph above is the record of what
  // was true at the pin refresh, not a description of today. Taken: the server-side stable `code`
  // (src/remote-enroll-core.ts, src/web/bridge-enroll.ts, src/web/routes/security.ts -- all three
  // were byte-identical to upstream's parent, so they now equal upstream's post-image exactly and
  // conflict on nothing), the 26 auth.bridge.err.* keys in both locales, and bridgeEnrollErrorText()
  // into web/app-settings-auth.js, which is the slice this file's own app.js rule names.
  //
  // NOT taken, and this is the deliberate half: playwright.browser.config.ts, tests/browser/**, the
  // `browser-verify` script, and the vitest.config.ts exclusion that exists only to serve them. The
  // fleet gate (store/fleet-test.sh) runs vitest and never invokes playwright, so an adopted browser
  // suite would be a suite nobody runs -- and an unrun suite reads as coverage while guarding
  // nothing. The guarantee it carries upstream (that the error branch actually CALLS the translator)
  // was NOT dropped with it: it is asserted directly in the adopted unit test, and that assertion
  // was measured to fail when the call site is reverted. Revisit if the fleet gate grows a
  // playwright stage.
  'web/app.js': '47729c4640fafee47f63b8481a3b042908e60494',
  'web/style.css': 'd102534e9b0e259791b623e0ff020c2066d37679',
  'src/web/agent-taskstate.ts': '625d03282bb75b554ce23822f67cc4e51b0706c1',
  'src/__tests__/agent-taskstate.test.ts': '82dc411aa813d66c0800e7f8007dfdcd2a42e43f',
  // 2026-09-02 (fron-ted, landing 5dd4a211): upstream moved 346fa637 -- body-only change in
  // correlateWithKanban() (skips parent cards via NOT EXISTS + comment), import hunk untouched,
  // the four-imports rule above still holds; additive, no collision with the fork's edits.
  'src/web/message-router.ts': '2be36206fb9d903c3dbb1c403218f27f31d483ef',
  'src/web/message-router-window.ts': '16f2c7486d9b4e6c719678c447fbbabda47fbfbd',
  'scripts/start.sh': '67edd340c70b91662f3a057c42686c53b7ca7c1f',
  'src/web/token-usage.ts': '7b097efb62193c347c4a565f23341551cb8db6d0',
  'src/__tests__/schedule-runner-autostart.test.ts': '678cbb42e4447b206598bfbb9bc271602a3f896b',
  '.gitignore': '7b32528432bd14d89baf968cb58b669d2c121ebc',
  'package.json': 'c8d00def4b51062951e5bd4cd46a5ee6b2501e75',
  'package-lock.json': 'b111c752ab71a1ee41212980849828c43d8fca75',
  'src/web/heartbeat-agent-scaffold.ts': 'ad28ed576466d9a591209c501ced06998ec1a505',
  'src/web/schedule-runner.ts': '16549da5423fc8b51aca4f9b7fad989ca0a99708',
  'vitest.config.ts': '062cdb6530f40e253657c02358ad41655dfb2e05',
  // Card 2564e877, 2026-09-25: three files new to the fork, ported verbatim.
  'src/ssh-dir.ts': '2ef3435e6eeab3030027f715c646649a372a9b53',
  'src/__tests__/setup/default-ssh-dir-seam.ts': 'e32118e5358b39fd550e68872da3134a1b217a78',
  'src/__tests__/enroll-seam-fail-closed.test.ts': 'bfdf838422e452c69f25a97372e1cd6730282893',
  'src/web/agent-process.ts': '1cefd6b8ebf62a2c83f8e14006f8821116ff4280',
  'src/web/auto-restart-runner.ts': '044dde0ad94f5a57ff8e611656f288b25fecdaff',
  'src/web/model-fallback-runner.ts': '0c54d238bec3a4f42fb647bf004ed4e6a2dca8bb',
  'src/web/routes/skills.ts': '34c1e440bd5009e79546d686ec9fbc481ba0af7e',
  'src/web/routes/agents-skills.ts': '23a380b7d40b5cd70885d9205c6fb4cc1fe9dbfe',
  'scripts/email-send-gate.mjs': '205fa38017b5a87556e2bebb8964927ec5c1538b',
  'src/__tests__/hook-command-quoting.test.ts': '1048b1988e6c8554754900c62570d76d455f1057',
  'src/__tests__/installer-start-and-fallback.test.ts': '9017ce4fcfe808b73fdcd1389ebf1c9eaf374f7e',
  'scripts/hooks/outgoing-copy-gate.py': 'b7ce82f3c115a3ba175a334b636f263aaa818743',
  'scripts/notify.sh': '0b349a43558d33de521f07390ce86d60f40ce92a',
  'scripts/lib/send-telegram.sh': 'e5de044976c7e96f4048c9fdaca291c59b67e2fe',
  'scripts/disk-space-guard.sh': 'd3f693c01d607952a8165cc4d8106024008f22e4',
  'scripts/unit-fail-notify.sh': 'ada00f95a7b3665feac1305bb5287698b81839de',
  'scripts/limit-monitor.sh': 'dc5aec1bb751286442c4bf33d7e2e8d05b63ee73',
  'scripts/lib/quota-check.py': '6da7f7f45ac12171564e64765d71dc66b3e04403',
  'scripts/__tests__/limit-monitor-signals.test.sh': '80c31f3d1d2578bd8b041ed3876150d515364cf1',
  'scripts/lib/content-hash.sh': 'a2fc1103d635bd7602229447cb299f4540cd3d22',
  'src/__tests__/content-hash.test.ts': '57cbbd6ffa36d800c3c9b9e8649acba17b960949',
  'scripts/host-restart-watchdog.sh': '07948350e336ec02d58d952df016ab6b07d7d052',
  'src/__tests__/notify-delivery-honesty.test.ts': 'f84e69aad4a3ebad926004d168446a5394c52d78',
  // Upstream deleted this file (delete/modify conflict against the fork's still-modified copy) --
  // there is no upstream blob to pin. This is the documented sentinel for that case (see
  // readyToPasteEntry's blobLine fallback below): if upstream's side of the pair ever changes
  // (e.g. a file with this path reappears upstream), the guard trips again and this needs a fresh
  // decision rather than silently comparing against a phantom blob.
  'src/__tests__/telegram-urlencode-guard.test.ts': ABSENT_UPSTREAM_BLOB,
  'src/__tests__/email-approval-gate.test.ts': ABSENT_UPSTREAM_BLOB,
  'scripts/fleet-memory-gate.sh': 'ce2e49d6460c56cc49c7637dc0073d0172d5520f',
  'scripts/github-pr-monitor.sh': 'aca5a51b633457795328412d522db3d02778e8d7',
  'scripts/set-bot-menu.sh': 'b45aca69c59f9b69748592df70d0a9ea77189206',
  'scripts/stuck-modal-guard.sh': '5bf19fc208ac41c204ae007189553efcb1d2790d',
  'src/__tests__/send-honesty-sweep.test.ts': 'afc17a2222a86a7645343f837618ebe74516dacc',
  // ROUND 19 BLOB BUMP, 2026-09-06 (backend, card 99c2eb09's own landing-block -- the 33rd
  // re-measure round on this file today, on the very card that removes this check from the landing
  // gate; 287de06e -> d0ca55bd, +23/-6).
  //
  // The recorded conflict is at the two guard-alert POST call sites (the fork's `-H @"$_hdr_file"`
  // 0600-temp-file pattern plus upstream's HTTP-status capture). Upstream's diff does not touch
  // them: it replaces the watchdog's plugin-liveness FALLBACK, a host-wide
  // `ps eww -e | grep CLAUDE_PLUGIN_ROOT`, with a `pgrep -P <this session's pane_pid> bun` scoped
  // to the session's own process tree. Zero hits on _hdr_file, guard alert, NOTIFYVAKSWEEP or
  // Authorization in the whole diff. Resolution unchanged; blob bumped.
  //
  // AND THE THING THAT MATTERS MORE THAN THE BUMP, recorded here because this is where the next
  // merger looks: THIS FORK IS EXPOSED TO THE BUG UPSTREAM JUST FIXED. Their measurement is that on
  // a multi-agent host the host-wide grep matches ANY agent's telegram plugin process, so the
  // liveness fallback is always true and the watchdog silently stops catching a dead channel (their
  // case: 14 plugin processes, one agent's channel dead from 07:40 to 08:30 with nobody told). Our
  // scripts/channels.sh line 1079 still carries that exact host-global grep, and this host had 2
  // matching processes when I measured. NOT adopted here: a behavioural fix to the channel watchdog
  // does not belong inside a landing-unblock, and it deserves a gate of its own. This note is the
  // evidence for that card, in the same shape as the token-usage entry above.
  'scripts/channels.sh': 'e67a45c5d58882d0155ba1345b30e739ecf5664c',
  // THE EXPOSURE THE ROUND 19 NOTE ABOVE FLAGGED IS NOW CLOSED (2026-09-06, backend2, card
  // 4c34f201). That note said the fork's line 1079 still carried the host-wide
  // `ps eww -e | grep CLAUDE_PLUGIN_ROOT` and deserved a gate of its own rather than being adopted
  // inside a landing-unblock -- this is that gate. NOT a blob merge: the fork did not pull
  // upstream's diff verbatim, it independently applies the SAME technique upstream's fix uses
  // (`pgrep -P <this session's own pane_pid> bun`, scoped to the session's own process tree),
  // matching the pattern the fork's own post-init unlock Check 1 already carried a few hundred
  // lines above the fallback (`pgrep -P "$CLAUDE_PID" bun`) -- proven and known on this fork
  // already, just unapplied on this one branch until now. Blob pin unchanged (upstream has not
  // moved since the round 19 measurement); this note records that the exposure itself, not the
  // diff, is resolved. Pinned by src/__tests__/channels-watchdog-fallback-scope.test.ts, which runs
  // the real extracted snippet against real process trees (a foreign bun child under a DIFFERENT
  // pid no longer counts as alive).
  // ROUND 16 BLOB BUMP, 2026-09-06 (card a6b5fea3): abca56b7 -> 1110d32d, one upstream commit,
  // 31d1e94f (#1189, AUTOUPDNODEENV905) -- the same commit that opened the new updates.ts
  // conflict above. This entry was masked by that one and surfaced the moment it was recorded.
  // Read the diff: three hunks, all of them --include=dev on an npm ci (the lock-strict install,
  // the finalize health-check rollback) plus a NEW npm ci in the build-failure rollback that
  // previously ran none. ZERO hits on either recorded hunk -- render_seed_template's two sed -e
  // lines and the AHEAD-vs-BEHIND detect block are untouched. Resolution unchanged, blob bumped.
  'src/web/session-send-lock.ts': 'd877b32e5a35b9da9800e6d2bbb089376e040726',
  'src/__tests__/session-send-lock.test.ts': 'e0564f101fed813785acbb161c6c019acf9fae52',
  // Card c2aeefa5 (2026-09-25, backend) re-decided update.sh and install-linux.sh this round --
  // pins here are the c2aeefa5 values, newer than the ones these two carried at 09d54e88's base.
  // Re-decided Köteg 12, 2026-10-13 (backend3, card 95b62f66, 9a91cfef7d76..411dd132ee5d): grouped
  // new content, none touching the two decided points. (a) BRANCHHEAL925 (git switch over checkout)
  // and UPSTREAMSRC927 (DIVERGENCE_REF measured against a fresh fetch, not stale @{u}) are genuine
  // fixes with no fork-side equivalent -- adopted (auto-merged clean, verified present). (b)
  // UPDOOMNPMCI926 (retry()'s exit-code-preserving return + npm_ci_failed() OOM-aware rollback) is
  // NOT adopted -- per DECISIONS.md 2026-??(prior round): upstream's surrounding diff deletes
  // multiple Peti-mandated fork safety mechanisms (the mandatory pre-update checkpoint, card
  // ae071239; rollback-guard.sh distance-check, card 980454f7), so wholesale adoption is refused;
  // the useful retry-exit-code half still needs its own surgical card, not taken here either.
  // Verified both mechanisms remain intact in the merged tree (checkpoint call + rollback_guard_check
  // present, untouched). (c) install_keepalive_probe_launchd (macOS twin) joins the existing
  // not-adopted cluster (install_keepalive_probe_timer / install_main_inbox_observer_unit /
  // park_morning_timer) -- same live-install-UX-change deferral, same structural guard
  // (update-unit-maintenance-order.test.ts's ADOPTED_UNIT_FUNCTIONS allowlist) keeps all four out.
  // (d) strip_legacy_notifier_telegram_env (new this round, UPDUNITTGENV930) is a narrowly-scoped,
  // safe retroactive cleanup with no fork safety overlap -- ADOPTED, wired into run_unit_maintenance
  // and added to the allowlist.
  // Both pins conflicted in the same merge (card 13b2648e, 2026-10-23; WhiteHat correction,
  // comment 22877/22888, MUST-FIX-BEFORE-LAND): this table's entries must be the UPSTREAM blob,
  // not the branch's own post-merge file content. Three-way check against the merge-base
  // (bda30c144): only origin/develop (970ba3d47) moved update.sh's pin (7951230660 -> 0e30f4f893);
  // only this branch's HEAD (dfd276d29) moved install-linux.sh's pin (66db4ab4d0 -> 73efdc3c8f).
  // Resolution takes each side's actual change, not a newly-computed post-merge blob.
  'update.sh': '0e30f4f8939bee64b7b0e1d1816f81896f9acfa9',
  'install-linux.sh': '73efdc3c8f11332e24295387e22218c93a247fdb',
  // scripts/install-prod-tree-guard-hook.sh: card b5b7eb6b child 09d54e88 (2026-09-25, backend3)
  // re-measured this one FORWARD of c2aeefa5's base (9abea4ee -> 68232de630af) -- their pin wins.
  'scripts/install-prod-tree-guard-hook.sh': '68232de630afff0a82b4dc25b237de06213df687',
  // Card b5b7eb6b child 61817eb9 (2026-09-25, backend3): five new pins above.
  '.github/workflows/test.yml': '0efcd483070517d03747851e93f914f7e0675d8a',
  'docs/telegram-progress-indicator.md': '49b6a89aa365836b0d288a1123347eade4a5bf06',
  'docs/token-usage.md': 'e7c9ae8426e9a62372d9aeffbedbd5cb2110d4a9',
  'seed-scheduled-tasks/kanban-audit/SKILL.md': '60ae0971e075db7b8e26d208d87ac4b6012c6d8b',
  'templates/CLAUDE.md.template': 'd1b08abd1a896ab4533b13da24762f747c13454d',
  // Card b5b7eb6b child 09d54e88 (2026-09-25, backend3): four new resolutions above.
  'scripts/install-channel-image-hook.sh': 'b30cb769a08c93e7a34680c88974a196e37eb4fd',
  'scripts/install-telegram-progress-hook.sh': '048e24260614150979437821bb93a0895f22d284',
  'scripts/__tests__/install-telegram-progress-hook.test.sh': '18bdfe43712ca7d4cee8966e94ad7c9e39a2a316',
  'scripts/watchdog.sh': '5b207c328859fee3404dfadd6719d9048ccb588d',
  'src/__tests__/installer-ollama-nonfatal.test.ts': '7467d0dc6674099a5af6b65d4388d18ff1f99f78',
  // Card ab4c85f2, 2026-09-03 (adopting GUARDHITELES903 into a fork that had neither half).
  'src/web/system-directive.ts': '7b69015ec8f1942349f9f912bfda228fb01ee771',
  'src/__tests__/system-directive.test.ts': '08409868f5f889240baceba1c4a240ac17d2c138',
  'src/__tests__/system-directive-auth-section.test.ts': '80d65e4651601d320447bf188d53548a5ef5f8ba',
  'src/web/channel-monitor.ts': '9c13398c96ae81b7869f0da652178dca7f6eb7d3',
  'src/web/routes/messages.ts': '8bb1cad55ab4e5b7cb2cd68ab763abbf64d8c397',
  'src/__tests__/federation-delegation-feedback.test.ts': '5c52acf4d88b79ad5a9515f221875a938f3a0149',
  'src/__tests__/messages-main-agent-no-false-warning.test.ts': '794beddce4000bcbbfb1c2a4ab66db753edf7f84',
  // Card b5b7eb6b child 057ad243, 2026-09-29 (upstream #1617/#1218).
  'src/__tests__/bash-egress-deny.test.ts': '7cc18ef433e03efa1c9cd786930e04228748f25d',
  'templates/settings.json.template': '40a5f18a907cc618c3f8a524d33e7a91259b9244',
  // Card b5b7eb6b child 7a694de2, 2026-09-29 (BRANCHHEAL925, upstream #1566).
  'src/__tests__/branch-heal-command.test.ts': 'eefeb7eb9774bcd90011e4a9560cf39269aa1716',
  // Card 368b77f7, 2026-09-04.
  'src/__tests__/bridge-pairing-i18n.test.ts': '5da8970e4ff27f4d9b1fef46b179ed26e9063ea0',
  'src/config.ts': '02c6ff722fe731e1ea6c1e4180b82f379ce8e622',
  'web/lang/en.js': '5aba99f4a387efd14378e3b11a582b520e925843',
  'web/lang/hu.js': '689682fe76de7d12ce9c42463b1b73d1f938e810',
  // Card 272361eb, 2026-09-04 (B-wave 3/6).
  'src/web/claude-plans.ts': '548f996dbe82ae1062e94ced4acb5a670bfd2bf9',
  'src/__tests__/channel-monitor-resume-recovery.test.ts': 'e7850cae42ac213af8bcb18dfc9d8c72acae9370',
  // Card 39b32ac6, 2026-09-04 (B-wave 2/6): both sides appended a SEEDREFRESH826 block at the tail.
  'src/__tests__/confirm-dialog.test.ts': '05e2e906a2097b0eabd0f945bdb15b0da28a26db',
  // Re-measured 2026-11-29 (backend2, card a9417631): FUNCS array conflict only this round --
  // upstream's render_seeded_task_config/render_seed_stream added to the union alongside the
  // fork's prune_seedbaks/seed_copy_try_merge; both pairs confirmed present in update.sh. Decision
  // unchanged, blob bumped.
  'src/__tests__/seed-refresh-untouched-only.test.ts': '79f11c13fcbade6c1d1c47d4a287cc2078aea525',
  // NEW 2026-09-09 (card 9812ee33 upstream re-pin):
  'mcp-catalog.json': 'de20a2adfdc4801dab7b6b177a40825ee288868f',
  'src/__tests__/context-guard.test.ts': 'eb72d23420fda9f45deb49af3a0394c238c693d7',
  'src/__tests__/token-usage.test.ts': '387783047a9631c41b9cb4ad9c202a39ae73e8e3',
  'src/context-guard.ts': '52208a6e6bc1084d1070f02de2ce13ffc075735c',
  'src/web/context-restart-gate-store.ts': 'f00ecccbc027deb26ec68be562168e870600f48c',
  'src/web/routes/memories.ts': 'c25e5264084fb4e79e1bcd6f6cbc984964e07971',
  'templates/sub-agents/quarantine-reader.md': '8635658e010715152a7772464d9ba9c01be227db',
  'web/index.html': '0b5d14a391cc65689c62dffbf61a3ec1d21a7677',
  // Six new pins, card 3602c2ae (backend3, 2026-09-15) -- see the matching ACKNOWLEDGED_CONFLICTS
  // entries above for the reasoning each was read against.
  // Re-measured 2026-11-29 (backend2, card a9417631): same "Funkciók" section decision as above,
  // upstream moved its generic feature list again -- resolution unchanged, blob bumped.
  'README.md': '6b3d044f73c4c3beccdb7d19b2f6c30ec8455d4f',
  // Merge of card/bb562959 into origin/develop (2026-11-06), corrected (MikroB 16683): this map
  // pins each file to its UPSTREAM blob (the module's own header: "ACKNOWLEDGED_UPSTREAM_BLOBS
  // pins each rule to an UPSTREAM blob, so a re-measure round bumps the pin whenever UPSTREAM
  // moves"), never the fork's own post-merge content -- the first resolution of this conflict
  // wrongly pinned the FORK's merged blob (`git hash-object .claude/settings.json` on the merge
  // commit, aff576e5...) instead. Both pre-merge sides HAD pinned to a value closer to the real
  // target (fd948818 from the a6325a498 Koteg 23a merge here, which was itself upstream's blob
  // at that commit; 37818edc from card 7391f09a's later drift reconciliation on develop, upstream
  // having moved again since). The correct value is upstream's CURRENT blob, confirmed directly:
  // `git rev-parse upstream/main:.claude/settings.json` = 37818edc2d8691a69ded224848eff767a04b4a3d.
  '.claude/settings.json': '37818edc2d8691a69ded224848eff767a04b4a3d',
  'src/__tests__/hook-registration-completeness.test.ts': '5c5f73f28afdcd71d181bd045b5bd40b36e1a764',
  'src/__tests__/setup/assert-not-live-install.ts': '2e85acf6f9ee83b33159d66025b345cd0fc8ccf2',
  'src/__tests__/tmp-root-prefixes.test.ts': '88f3e11b6b3228466b996bdf55ea53c7c9982d82',
  'src/web/tmp-root-prefixes.ts': 'a0bfea934912e62783f161cb978952bb3d6a99b4',
  // Card 9163495b (backend2, 2026-09-25), fork/upstream re-decision, area "dashboard/src --
  // agent-eletciklus" -- see the matching ACKNOWLEDGED_CONFLICTS entries above for the reasoning.
  // Card d79a69b5 (backend3, 2026-09-28): EXECUTED (not just re-measured) against upstream
  // 26ac8c83's blob -- see this file's ACKNOWLEDGED_CONFLICTS entry above for what landed.
  'src/web/active-model.ts': 'c7d429bdc07c4e74b39a9ad960221df7070c9470',
  'src/web/agent-config.ts': '6b3c75823d5433f43b56733cd68b49aa8d72052a',
  'src/web/agent-worker.ts': 'ca05eab399273977d2764312f061b0bf8ff1f0de',
  'src/web/command-task.ts': '9b04df64e4f57ddac7affaff7946eb86caddface',
  'src/__tests__/command-task-async.test.ts': '1327b2d861b4ddaf8ffe436152130cad274b57f0',
  'src/web/stuck-tool-call-watcher.ts': '2d8e6d9643326965fd33ea9340eb2373b4ea000c',
  // Card 14284837 (backend2, 2026-09-25), fork/upstream re-decision, area "dashboard/src --
  // tesztek 2/2" -- see the matching ACKNOWLEDGED_CONFLICTS entries above for the reasoning.
  'src/__tests__/memory-search-tier-goes-into-the-query.test.ts': 'a72bb28deed866a7c9224f90583fc423990762ea',
  'src/__tests__/model-suggest.test.ts': 'b0014b2840c6239182369492038e1ec6dda2fbb9',
  // Re-measured 2026-11-29 (backend2, card a9417631): upstream added db-write-gate.mjs
  // (APPROVALDBGATE1030, #2364) -- adopted this round (wired in the live settings.json), merged
  // into the fork's PreToolUse list rather than re-refused wholesale. Blob bumped.
  'src/__tests__/project-settings-hook-anchor.test.ts': 'c10b963c96273e0bb61d15243d9f8a9aaf9e055a',
  'src/__tests__/router-main-agent-wakeup.test.ts': '712ace38d04fddc564e4b8a416549af297be5ca9',
  'src/__tests__/router-no-silent-reinject.test.ts': 'cc8b2834a0462164d0ee3fbcb0df995fe659406a',
  'src/__tests__/token-prune-lag.test.ts': '2291117eb61bbc973d7796b45d0c1c481740e911',
  'src/__tests__/voice-channel-hanna.test.ts': '5e9adcfaae491e754f87801f053eb0120af69042',
  // Card d79a69b5 (CMD920 cherry-pick, backend3, 2026-09-28) -- see the matching
  // ACKNOWLEDGED_CONFLICTS entries above for the reasoning.
  'scripts/hooks/command_prompt.py': 'd4ad56f59073ccefe06245c02359fe33452d8781',
  'scripts/patch-telegram-plugin.py': 'bfac9905b341bbc1651b6c2676ac21760a92c73e',
  'src/__tests__/commands-dispatch-route.test.ts': 'af32734889137c89a8a8a282c7460d4c6284f124',
  'src/__tests__/custom-commands.test.ts': '00689e1dfa7ee7aa06afb8b9220cb5ecb9fa9e22',
  'src/__tests__/inbox-drain-command-prompt.test.ts': '077eedb4af1222c2346c98f59985b1f9000d6e6b',
  'src/__tests__/marveen-commands-hook.test.ts': '357be09787ce26fb9ec25309acdd76168a88701f',
  'src/__tests__/patch-telegram-plugin.test.ts': '8aa0089af6f8255a0603c7150ec23a59dcab4cb3',
  'src/__tests__/main-model.test.ts': 'ff42165400fc5f4da85dcf1815687caf7a630235',
  'src/web/main-model.ts': 'd8e1eb2f5712c51b97c20f7fd84ac30ed39d0335',
  'src/__tests__/session-control.test.ts': '0968e77b97416703280a751296e8842da2abe3e4',
  'src/web/session-control.ts': '34f50006bd47986902b5c5084da99640f5ca2c86',
  'src/__tests__/quota-strip-fable-age.test.ts': 'd024c51b8fa0c0e00fcf3d84568236d3c545b58f',
  'src/__tests__/send-honesty-round2.test.ts': '625fb881eda4ef41a8739b78468c3435d780dd42',
  'src/__tests__/status-system.test.ts': '54317c56e0960dd8f1d9a4580ffbe5447a04731b',
  'src/web/routes/status.ts': 'c818392b5c985959cc874828ea149a0ae9768233',
  'src/web/builtin-commands.ts': 'd9610d8a6b7b4218ce9f87a2c7cb05495195e79b',
  'src/web/midturn-commands.ts': '7fcd1b25e5f3b30ef2330ada780193c1cd1325cc',
  'src/web/queue-view.ts': 'e36011393e28c86e135c59d777133eebe8eb6c3f',
  'src/web/system-status.ts': '0e2778d448b7ba5d761d82ea2b81bcd1e87d4c8b',

  // Card 1eae1b41 (test/docs group of the 7f0efce3 drift decomposition, DevO, 2026-10-17).
  'scheduled-tasks/memoria-heartbeat/SKILL.md': 'dcdbce3fb10d9e40a89eace476e5f55bbff654dc',
  'seed-skills/approval-request-handling/SKILL.md': 'd48e815ccc4f39d32f8670b352cb1bcd281ed79e',
  'seed-skills/retrospective/SKILL.md': '0e0f36f70638ebdd60d5ea7eca4687a7dce2897d',
  'seed-scheduled-tasks/nap-zaro/task-config.json': 'd672e985510259c40d91bd5787032ca001ec621c',
  'scripts/__tests__/keepalive-probe-install.test.sh': '4aecd4ae23b59f96a9694d38ba1283eeac8a916a',
  'scripts/__tests__/main-inbox-observer-install.test.sh': 'd64aebfd74e31d7b737c99d32022637d39c8da3b',
  'scripts/__tests__/stuck-modal-guard-install.test.sh': '11149842763c86bcb39934d3a68c7f0d1314bb8f',
  'src/__tests__/channel-poller-reap-live-pane.test.ts': '1b2357b09d88bff40824343c661b58a0e07cc848',
  'src/__tests__/claude-plans-routes.test.ts': '237339da4a219f6f1d15bcf9c283bb5d4eb86935',
  'src/__tests__/kanban-card-method-not-allowed.test.ts': '8dd27fba1f017b4b38cc5e2e42bc50dd328be9a1',
  'src/__tests__/router-stuck-alert.test.ts': 'eab100fa908c539f84e5f9a6693a2513d9dad34b',
  'src/__tests__/schedule-catchup.test.ts': '8e9df752bc10e17dd49e8a2a9b4c62baeebb8dcb',
  'src/__tests__/kanban-search-sort.test.ts': 'c8880df20cf738149b87b23f3b36b0a9e8aa3716',
  'src/__tests__/memory-performance.test.ts': 'e161ce292ac5a345f73ad7d23f70c0953363537f',
  'src/__tests__/message-close-section.test.ts': 'eaa6e1bd808c4c8a4eac5f31f6dad2bb519c6a30',
  'src/__tests__/message-router-fair-window.test.ts': 'f2d73fcf6a036a99a0ea33d054ee71e0f93c95f6',
  'src/__tests__/router-permission-prompt-binding.test.ts': '48cca50dea15450ef28343167a5f5298feaa627d',
  'scripts/agent-msg-get.sh': '90d02f9fd6f5b62098c6c3a2bea05da8485264b5',
  'scripts/supabase-q.sh': '1c169175015268158aece377d05e58ae70351569',
  'src/web/reauth-healer.ts': 'fd4a76b57bbdbb9e616eea7fe43af077bde7dc0d',
  'src/web/dashboard-settings.ts': 'ec65baf7f5e78743c74e41776aeaeaf1d92685b4',
  'src/web/routes/connectors.ts': '02df0b232a6469f4851925499f6785411514a408',
  'scripts/hooks/email-approval-gate.py': 'f8d5726910cf5482fd839bf0a48c668ce9d1cb82',
  'src/web/channel-poller-reap.ts': '03452582d4a0bcd9fd93b7e42dd684d26d5ea916',
  'scripts/agent-inbox.sh': '256ae53dad78baad27f3dc341743b52bc89db4e1',
  'scripts/fleet-safe-start.sh': 'd24aff1b93ea2f773f9bff4c86099e37f92eb56a',
  // Cards 417e2343/c8f33954, see the matching ACKNOWLEDGED_CONFLICTS entries above.
  'src/web/routes/auth.ts': 'f60b766cc7826cb4154f56d34590362cf6212200',
  'src/__tests__/auth-routes.test.ts': '11930dd0537e432b1bf375e28e54c623dc5ac154',
  'src/__tests__/auth-recovery.test.ts': 'cc929ff2fdbcb3c85f0c409ec730a060dd069ec5',
  'src/web/routes/security.ts': '03fb34204e0a378d336f010781dae7c3b9c4e2e4',
  'src/web/fleet-transfer.ts': 'd2da1432854eaaa4ee83901089e78cafa9059f81',
  'src/__tests__/fleet-transfer.test.ts': '0efe57f4a0eabf007f23ce9bf17f5806eeb0560e',
  'src/web/routes/approvals.ts': 'b741f71e0728ca1ccd64a264c344760e5833a15d',
  'src/__tests__/approvals-delivery.test.ts': '125da1f21a19f3b10a78d0a19e38d436071e68b5',
  'src/__tests__/approvals-consume-category.test.ts': '5ef75507c2266eb46327273b7baf44cd62c61342',
  // Koteg 25, card 5dd0842a -- three entries added in the round1 fix (0acf9e1c1) that had no
  // matching pin here, a TS2739 compile error caught only on this re-measure (not by fleet-test's
  // vitest run, which does not typecheck the file it never imports from a test entry point).
  'scripts/hooks/sender_check.py': '2ffb16044eff9787eec1c9ad1e95fe5c17e8bcd4',
  'scripts/__tests__/seeme-send-consume.test.sh': '7e854ec676346b27396432881584d728ee143114',
  'src/__tests__/credential-issuance-owner-session.test.ts': '825abdd8ddf30f520f59785b6007c9be45bff664',
  'src/web/auth-device-keys.ts': '5be94598249441e497f9b07103ee31887d2d18f4',
  'src/__tests__/email-gate-matcher-drift.test.ts': '9874aa64605991a42a2416af87e9ac87775c4d3e',
  'src/web/routes/fleet.ts': 'e2a89a8fd215b77c16a9c5c5fe8dd2e1990e24fa',
  'src/__tests__/fixtures/app-js-html-allowlist.json': 'b4083ea9bf35f9b93516a8f334b4df6f17bb20f2',
  // Re-measured 2026-11-29 (backend2, card a9417631): bumped alongside the .mjs hook's own blob.
  'src/__tests__/bash-egress-parser.test.ts': '73bfec2ab10467163394143c0a911683f60eacb0',
  'src/__tests__/bash-egress-host-allow.test.ts': 'bc9a00b4f9354d8628919c2a439c047c79b4e599',
  'src/__tests__/hook-fail-closed.test.ts': '71f2eed6b8bf16a9b97fd308819496a7b46cdda4',
  'src/__tests__/egress-allowlist-selfedit.test.ts': '4729d8baf78a6fb10084078338a674769e0e8e5f',
  // Card c8f33954, see the matching ACKNOWLEDGED_CONFLICTS entries above.
  'src/__tests__/claude-plans-probe-route.test.ts': '9141370ad881f668575c76902486607ab3ff22bc',
  'src/__tests__/host-move-proof-recipes.test.ts': '840fd3d0478c6c7c78c6ae707b429e72dd5e5c04',
  'src/__tests__/install-voice-venv-gate.test.ts': 'ccae8db1588835a1e31ef6d13fc8ec2256b3b79c',
  'src/__tests__/quota-week-segments.test.ts': 'a741d7e0f0256f8a6f702bc7cd5c83aecb45e7b1',
  'src/__tests__/restart-dev-channels-dialog.test.ts': '1596a6f4672a220581b363747ed499d9158978be',
  'src/__tests__/restart-race-lock.test.ts': '0d9950642e914fb14375bf01b5137d09a0825661',
  'src/__tests__/restart-wake.test.ts': '1174a129da899428c97451956e46f139d6ffff27',
  'src/__tests__/schedule-runner-precheck-async.test.ts': '745ec1c4901b3665488abb496104a439ff445285',
  'src/__tests__/tmux-exact-target.test.ts': 'f5cd0056c59bfd01656fa5cf1a35ee01a76d4e77',
  'src/costops/ledger.ts': '4ee772e3388fb0c56af0b9654f5fcff1428a6549',
  'src/web/channel-mcp-reconnect.ts': 'd449934034981403bf6869bc6179eced0dba9c90',
  'src/web/routes/background-tasks.ts': '2fd4ead9456bc32d1e4123778dfbd251d7c78f6b',
  'src/web/routes/daily-log.ts': '6ae150a4c448c24acf087b8e980cfd736d40fab3',
  'src/web/routes/recall.ts': 'de5abbb2846d0db8c171988f6f4b2c31ed0a7882',
  // Card 4eb41f64 -- see the matching ACKNOWLEDGED_CONFLICTS entries above. GROUP A/B blobs are
  // upstream/develop's real blob for the file (`git rev-parse upstream/develop:<path>`), measured
  // 2026-10-31. GROUP C (fork-only) uses ABSENT_UPSTREAM_BLOB -- upstream genuinely has no blob.
  'scripts/hooks/credential-gate.py': '0176ee087ff5dfeb13b318ced01aaa274df14649',
  'scripts/__tests__/credential-gate.test.py': '7468607469596eee158a9764a771b70e0dfdc273',
  'scripts/recipient-ledger.mjs': '149106d5f87e3b36a48325da51c50b428f4cd34a',
  'scripts/__tests__/morning-stamp-gate.test.sh': '575deba838060ed24a5d5f58bf863356002604c7',
  'scripts/__tests__/morning-timer-park.test.sh': '31e54e67d170412edccb3577d1c827b3638442e1',
  'docs/config-reference.md': 'c26430027e7ff7e7c951f2489baf80269812f8a8',
  'scripts/channel-outage-alarm.sh': '770bc79814f7e67746868e0218e4643dd9a75a5f',
  'scripts/channel-watchdog.sh': '1a4b536e6bd4473393770119b486aef95c9935ae',
  'scripts/doctor.sh': '42dcac7f8646b10a81cc1cb519c115061929e16b',
  'scripts/hooks/email_extract.py': '4818c0bdb8c84cb077fa8fb23c2eea46102672d1',
  'scripts/hooks/send-invocation-cases.json': '76bb072c3b8e3f6f31ff5730eeea1fdd2b0e8cc4',
  'scripts/hooks/telegram_progress_watchdog.py': 'e1e032b0370b4e66f839398710611f7b447440d8',
  'scripts/self-pace-gate.mjs': '5a671866747074cf03d043295dc1e66bab69a9a4',
  'scripts/sms/seeme-send.py': 'a8801ce9a6cecb33e0a6a4b91a196003ec529e3b',
  'scripts/test_garmin_run_gate.py': ABSENT_UPSTREAM_BLOB,
  'scripts/hooks/telegram_progress_clear.py': 'b41a49ce35652eb671aaf4dcf916c3f8b6a7217d',
  'src/web/agent-bundle.ts': 'd1942be7793e78b3438f4b78b745c8799049adb5',
  'src/__tests__/custom-providers-used-by.test.ts': '5803ab77d0958c2ec4c79f519815961d09f328a0',
  'src/web/agent-scaffold-en.ts': '50a72a14fba234361917b78061eb227e207ecfb1',
  'src/__tests__/generated-sections-en.test.ts': '3467c763f5c7d57d06c5dfca418bbaf426251c31',
  'src/web/routes/review-action.ts': '26f3c87de1e87dab758e4f849cfde1d7628319a9',
}

/** A conflict whose written rule was decided against DIFFERENT upstream content than what is
 *  there now. Not "unwatched" -- somebody did look at this file -- but the thing they looked at
 *  has moved, so the acknowledgement no longer says anything about today's conflict. */
export interface StaleAcknowledgement {
  readonly file: string
  readonly recorded: string
  readonly actual: string
  /** The rule that was written LAST time, carried into the failure message. A reader who is being
   *  asked to decide again needs to see what the previous decision actually said -- otherwise the
   *  gate blocks them and makes them go look it up, which is how a re-decision becomes a
   *  rubber-stamp. It is also why ACKNOWLEDGED_CONFLICTS has a runtime consumer and not only a
   *  type-level one. */
  readonly rule: string
}

/**
 * Split a conflict set into the three verdicts. Pure and injectable (`blobOf`) ON PURPOSE: the
 * live test around it only runs when the upstream remote is reachable, so without a seam the
 * classification itself would be exercised on exactly the machines that can already do a real
 * merge, and nowhere else. `blobOf` returns null when the path does not exist upstream (a
 * delete/modify conflict), which is a STALE acknowledgement, not a pass.
 */
export function classifyConflicts(
  conflicted: readonly string[],
  blobOf: (file: string) => string | null,
  // The guarded list is a PARAMETER (card 368b77f7) so the guarded branch stays unit-testable even
  // while the live list is empty. It went empty when web/lang/* migrated to ACKNOWLEDGED_CONFLICTS,
  // and an untested branch is exactly what would break the day someone re-populates the list.
  guardedFiles: readonly string[] = GUARDED_FILES
): { guarded: string[]; unwatched: string[]; stale: StaleAcknowledgement[] } {
  const guarded = conflicted.filter((f) => guardedFiles.includes(f))
  const acknowledged = conflicted.filter(
    (f) =>
      !guarded.includes(f) && Object.prototype.hasOwnProperty.call(ACKNOWLEDGED_UPSTREAM_BLOBS, f)
  )
  const unwatched = conflicted.filter((f) => !guarded.includes(f) && !acknowledged.includes(f))
  const stale: StaleAcknowledgement[] = []
  for (const file of acknowledged) {
    const recorded = (ACKNOWLEDGED_UPSTREAM_BLOBS as Readonly<Record<string, string>>)[file]!
    const actual = blobOf(file)
    // Card be1df1b6: a file acknowledged with the ABSENT_UPSTREAM_BLOB sentinel (recorded = that
    // string, meaning "we already decided there is no upstream blob to pin") stayed stale on EVERY
    // run forever, because `actual` is `null` here and `null !== ABSENT_UPSTREAM_BLOB` is always
    // true -- the one case the sentinel exists for could never actually report clean. Normalizing
    // null to the same sentinel before comparing is what findCorruptedPins already does for this
    // exact value (it skips `git cat-file` entirely when the recorded blob IS the sentinel); this
    // is the matching fix on the stale side.
    const actualOrAbsent = actual ?? ABSENT_UPSTREAM_BLOB
    if (actualOrAbsent !== recorded) {
      const rule = (ACKNOWLEDGED_CONFLICTS as Readonly<Record<string, string>>)[file]!
      stale.push({ file, recorded, actual: actual ?? '(absent upstream)', rule })
    }
  }
  return { guarded, unwatched, stale }
}

// ---------------------------------------------------------------------------------------------
// FORK-SIDE ANCHORS (card a14812e8)
//
// THE GAP THIS CLOSES. ACKNOWLEDGED_UPSTREAM_BLOBS pins every rule to an UPSTREAM blob, so a rule
// goes stale when UPSTREAM moves. Nothing pinned OUR side, and the token-usage.ts entry went wrong
// for exactly that reason: it asserted "this fork had NO touchAncestorChain" long after card
// 4b03a88d added it. WE moved, upstream did not, so the pin stayed fresh the whole time the rule
// was asserting something false about our own tree -- and the re-measure tool reported 0 stale out
// of 23. A stale exemption is worse than a missing one: a missing entry gets caught at the next
// conflict, while that one would have told the next merger, with a "-- checked", to delete a filter
// that had become correct.
//
// WHY NOT A FORK-SIDE BLOB PIN, which is the obvious symmetry. Measured on this repo over 14 days:
// 404 fork-side commits across the 72 pinned files, and 67 of 72 files moved at all. A blob pin on
// our side would go stale roughly 29 times a day, almost always on an edit that never touches the
// region the rule is about. The upstream pin can afford whole-file granularity precisely because
// upstream moves rarely; our side does not have that property, and a gate that cries ~29 times a
// day is a gate that gets rubber-stamped.
//
// WHY OPTIONAL, AND WHY IT STAYS OPTIONAL. Of the 73 rules, 9 make any fork-side factual claim at
// all, and most of those are ADOPTION HISTORY ("not adopted this round") rather than a live,
// checkable statement about the tree. Forcing every entry into a predicate would mean rewriting
// prose into a formalism that does not fit it -- so an entry without an anchor behaves exactly as
// before, and only a DECLARED anchor is enforced.
//
// UNLIKE the blob check, this runs ALWAYS, not only for files that conflict in this run. The
// token-usage failure happened with no conflict in play: the rule was simply no longer true. Making
// it conditional on a conflict would reproduce the hole it exists to close.
//
// AN ANCHOR MUST NOT BE SATISFIABLE BY A COMMENT. Measured while choosing these: the natural anchor
// for the installer-ollama-nonfatal rule ("the fork has no code left for this test to exercise") is
// `ollama_pull`, which still appears once in install-linux.sh -- inside a comment explaining that
// the call was REMOVED. A fixed-string anchor there would assert the comment, not the code, and
// would go green for the wrong reason forever. That entry therefore gets NO anchor rather than a
// misleading one; the exclusion is deliberate and is the reason this map is Partial.

/** A named, checkable fact about OUR tree that an acknowledgement's rule rests on. */
export interface ForkAnchor {
  /** Searched as a FIXED string, never a regex: these come from prose and would otherwise have to
   *  be escaped by every future editor. */
  readonly needle: string
  /** Repo-relative file the needle is expected in (or absent from). One file, not a glob: an anchor
   *  that ranges over a tree answers a different question every time the tree grows. */
  readonly file: string
  readonly expect: 'present' | 'absent'
  /** Why this fact is load-bearing for the rule -- carried into the failure message, for the same
   *  reason StaleAcknowledgement carries `rule`: the reader is being asked to re-decide, not to
   *  bump a number. */
  readonly because: string
}

export const ACKNOWLEDGED_FORK_ANCHORS: Partial<Record<keyof typeof ACKNOWLEDGED_CONFLICTS, ForkAnchor>> = {
  // Card e3639e67: the custom-providers-used-by.test.ts entry above NOT ADOPTS the whole deferred
  // /api/custom-providers REST surface (card 965b0b2b) -- same decision, so the needle watches the
  // same import this fork does not have. If tryHandleCustomProviders appears in src/web.ts, the
  // route was adopted without re-deciding this test.
  'src/__tests__/custom-providers-used-by.test.ts': {
    needle: 'tryHandleCustomProviders',
    file: 'src/web.ts',
    expect: 'absent',
    because:
      "card 965b0b2b: the /api/custom-providers route this test exercises is DEFERRED, not " +
      "built here -- its own route handler, tryHandleCustomProviders, is not wired into src/web.ts. " +
      "If it appears, the route was adopted and this test's NOT-ADOPTED verdict needs revisiting.",
  },
  // Card 647e0b6f (fullstack/DevO, 2026-10-23): the install-lang.sh entry above NOT ADOPTS
  // upstream's macos.ollama_* translation keys, because they only back upstream's inline
  // Ollama-install step in install-macos.sh, which this fork deliberately does not run (Peti
  // directive, EPIC ebc7b4dd) -- guarded by installer-no-llm-preinstall.test.ts. If
  // 'macos.ollama_check' ever appears in install-lang.sh, either that directive was reversed or
  // the keys were added as dead weight; either way this refusal needs re-reading.
  'install-lang.sh': {
    needle: 'macos.ollama_check',
    file: 'install-lang.sh',
    expect: 'absent',
    because:
      "the macos.ollama_* keys only back upstream's inline Ollama-install step in " +
      "install-macos.sh, which this fork deliberately does not run (installer-no-llm-preinstall." +
      "test.ts guards it) -- no fork code references these keys, so adding them would be dead " +
      "weight, not a fix. If this key appears, that decision needs re-reading.",
  },
  // Card 647e0b6f (fullstack/DevO, 2026-10-23): the install-macos.sh entry above is a hunk-by-hunk
  // decision; the most load-bearing NOT-ADOPTED item is the CLAUDE_VARIANT prompt removal --
  // dropping it would delete a fork-only feature (the fresh/preconfigured install choice) with no
  // replacement. CLAUDE_VARIANT_CHOICE (the prompt's read target) is the checkable fact: if it
  // disappears from install-macos.sh, the fork-only feature was dropped and this refusal is stale.
  'install-macos.sh': {
    needle: 'CLAUDE_VARIANT_CHOICE',
    file: 'install-macos.sh',
    expect: 'present',
    because:
      "upstream's hunk removes the CLAUDE_VARIANT (fresh vs preconfigured) prompt entirely; this " +
      "fork kept it because it is a fork-only feature with no upstream replacement. If " +
      "CLAUDE_VARIANT_CHOICE disappears from install-macos.sh, that feature was silently dropped.",
  },
  // Card 1eae1b41 (fullstack/DevO, 2026-10-17): the quarantine-reader.md entry above NOT ADOPTS
  // upstream's SSRF-protection block ("Always refused, in every posture"), deferring the decision
  // to a separate security-group follow-up card.
  // Card 9529d46e (fullstack/DevO, 2026-10-25): the SSRF protection was adopted as a PreToolUse
  // egress-gate hook (scripts/hooks/egress-gate.mjs isQuarantineDenied) rather than as prose in the
  // template. Hook enforcement is strictly stronger than prose: it fires on every tool invocation,
  // regardless of what the template says or whether the template is used at all. Adding the upstream
  // prose block to the template would create a second, prose-only enforcement layer that could drift
  // out of sync with the hook and mislead future editors into thinking the template is the
  // enforcement layer. Decision: SSRF protection lives in the hook only; the template heading stays
  // absent. If this heading ever appears in the fork's quarantine-reader.md it means someone added
  // the upstream prose alongside the hook -- that duplication is the stale state this tripwire catches.
  'templates/sub-agents/quarantine-reader.md': {
    needle: 'Always refused, in every posture',
    file: 'templates/sub-agents/quarantine-reader.md',
    expect: 'absent',
    because:
      "SSRF protection was adopted in the egress-gate hook (card 9529d46e), not as prose in the " +
      "template. Hook enforcement is strictly stronger (fires on every invocation regardless of " +
      "template); adding upstream prose alongside the hook creates a duplicate that can drift out " +
      "of sync. The heading stays absent from the template; the hook is the single enforcement layer.",
  },
  // Card 9163495b (backend2, 2026-09-25): agent-config.ts's entry above refuses upstream's
  // unfiltered listAllAgentNames() -- keeping the fork's fail-closed version (card 53c59307) means
  // listRejectedAgentDirNames() and the isReservedSenderId filter it documents stay in this file.
  // The fork-only function is the checkable fact: it has no upstream counterpart at all, so its
  // disappearance can only mean the fail-closed filtering was dropped (by a hand-merge or a history
  // merge quietly taking upstream's plain rename), not that upstream caught up to it.
  'src/web/agent-config.ts': {
    needle: 'export function listRejectedAgentDirNames',
    file: 'src/web/agent-config.ts',
    expect: 'present',
    because:
      "card 53c59307's fail-closed listAllAgentNames() (filters isReservedSenderId, refusing " +
      "upstream's unfiltered rename) is what stops any live agent from mkdir'ing agents/system-" +
      "directive and joining the context-guard sweep under a reserved sender id. " +
      "listRejectedAgentDirNames() has no upstream equivalent, so its disappearance can only mean " +
      "the filtering itself was silently dropped -- that is a security regression, not a merge to " +
      "wave through.",
  },
  // Card b5b7eb6b child 971f7d4f (backend3, 2026-09-29): the templates/settings.json.template
  // entry above declines to adopt the three Slack-parallel progress hooks and the
  // PostToolUseFailure section this round. Anchored on the simplest of the two deferred items --
  // if slack_progress.py's command line ever appears in the template, someone already decided and
  // wired the Slack-parity question this entry punts on, and the "NOT ADOPTED" text needs revisiting
  // (the PostToolUseFailure deferral would need its own separate look at that point, not assumed
  // resolved by the same commit).
  'templates/settings.json.template': {
    needle: 'scripts/hooks/slack_progress.py',
    file: 'templates/settings.json.template',
    expect: 'absent',
    because:
      "this entry defers the Slack-parallel progress hooks (slack_progress.py and its two " +
      "siblings) and the PostToolUseFailure section pending a scope decision. If slack_progress.py " +
      "appears in the template, that decision already happened elsewhere and this entry's " +
      "'NOT ADOPTED' text is stale for at least that half.",
  },
  // Card b5b7eb6b child a74bead0 (backend3, 2026-09-29): the limit-monitor-signals.test.sh entry
  // above declines to adopt b49d4c5d's CHATID0 test section because scripts/lib/owner-chat.sh does
  // not exist in this fork yet (card 3026a591's job). Anchored on the PRODUCTION file the port
  // would change, not the test (per the rule below): if limit-monitor.sh's own CHAT_ID resolution
  // line disappears, 3026a591 (or something else) already replaced it with the resolver, and the
  // CHATID0 test section should be re-evaluated for adoption alongside it, not left refused.
  'scripts/__tests__/limit-monitor-signals.test.sh': {
    needle: 'resolve_alert_chat_id "$INSTALL_DIR/.env"',
    file: 'scripts/limit-monitor.sh',
    expect: 'present',
    because:
      "this is the OLD chat-id resolution the CHATID0 owner-chat.sh port (b49d4c5d, card 3026a591) " +
      "would replace with a resolver call. Its disappearance means that port landed here, and the " +
      "limit-monitor-signals.test.sh entry's 'NOT ADOPTED' verdict on the CHATID0 test section " +
      "needs revisiting -- not silently staying refused against a script that no longer has the " +
      "bug it refuses to test for. " +
      "SUPERSEDED 2026-10-09 (backend, card a55315be): the port landed. limit-monitor.sh now calls " +
      "resolve_owner_chat_id, so the needle moved onto that call (the thing that must NOT silently " +
      "regress back to the old raw ALLOWED_CHAT_ID read) and the CHATID0 '(f)' test section " +
      "(upstream blob 80c31f3d1d2578bd8b041ed3876150d515364cf1) was ported into this file, with " +
      "owner-chat.sh added to new_case()'s copied libs. Mutation-proof: reverted limit-monitor.sh " +
      "to the pre-fix raw-read shape, confirmed exactly the 3 new CHATID0 cases went red for the " +
      "expected reason (chat_id=0 sent, or no refusal-reason logged), restored, re-confirmed all " +
      "green. " +
      "RENAMED 2026-12-11 (backend3, card e3639e67): a later OWNER_ALERT_CHAT_ID override card " +
      "wrapped resolve_owner_chat_id into resolve_alert_chat_id (which falls back to it) and " +
      "limit-monitor.sh's call site moved to the wrapper; needle updated to the current call " +
      "name, same reasoning unchanged.",
  },
  // Card 14284837 (backend2, 2026-09-25): project-settings-hook-anchor.test.ts's entry above
  // refuses upstream's simplified EXPECTED map -- keeping the fork's test means it keeps pinning
  // the live .claude/settings.json, which still needs its 10 named security-guard PreToolUse
  // entries (card c00d5429). Anchored on the PRODUCTION settings.json itself, not the test file,
  // per the "anchor a production file, not a test that may declare its own copy" rule.
  'src/__tests__/project-settings-hook-anchor.test.ts': {
    needle: 'secret-write-guard.py',
    file: '.claude/settings.json',
    expect: 'present',
    because:
      "the fork's live .claude/settings.json carries 10 named PreToolUse security-guard " +
      "entries (card c00d5429) that project-settings-hook-anchor.test.ts's EXPECTED map and " +
      "(script,matcher)-pair test both pin. If secret-write-guard.py disappears from the actual " +
      "settings.json, the refusal to adopt upstream's simplified EXPECTED map (and the dropped " +
      "pair-test) needs re-deciding, not silent carry-forward.",
  },
  // Card 14284837 (backend2, 2026-09-25): router-main-agent-wakeup.test.ts's entry above records
  // NOT ADOPTED because the fork's message-router.ts still has the bug the test would catch.
  // MAIN_AGENT_WAKEUP_COOLDOWN_MS is the router's own cooldown constant driving the buggy
  // sendPromptToSession(waitForIdle:false) call into a busy main channels pane -- its removal
  // (the fix this test describes moves wakeups to the inbox-nudge-watcher instead) is the
  // checkable signal that the bug is fixed and this test can be adopted.
  'src/__tests__/router-main-agent-wakeup.test.ts': {
    needle: 'const MAIN_AGENT_WAKEUP_COOLDOWN_MS',
    file: 'src/web/message-router.ts',
    expect: 'present',
    because:
      "router-main-agent-wakeup.test.ts (not adopted) was measured RED against the fork's real " +
      "message-router.ts: it still drives a busy main channels pane via sendPromptToSession " +
      "waitForIdle:false on this cooldown. If MAIN_AGENT_WAKEUP_COOLDOWN_MS disappears, the " +
      "router-side fix likely landed and this test should be re-tried for adoption.",
  },
  // --- card 66ad1f95: anchors for the NOT-ADOPTED decisions ----------------------------------
  //
  // WHY THESE EXIST AT ALL. When an integration merges upstream's HISTORY (rather than cherry-picking),
  // the merge-base moves to the upstream tip, and from then on everything upstream added earlier and
  // this fork deliberately DID NOT take stops being visible to a git-based drift check -- not because
  // the two agree, but because the history now books it as merged. So a refusal recorded in prose can
  // reverse silently, and nothing fires.
  //
  // MEASURED, NOT FEARED (2026-09-12, on the four NOT-ADOPTED decisions that name a checkable symbol):
  //   openInboundQuestionMessageId  refused  -> PRESENT today, and nothing announced it. Silent.
  //   umask 002 / agentTmuxTarget   refused  -> PRESENT today, deliberately (card 4f15966e) and said
  //                                             so at the call site -- reversed, but announced.
  //   hookScriptAlreadyEffectiveInOtherScope  refused -> PRESENT today, arrived in the B-wave
  //                                             auto-merge (card ec7bdad8 corrected that record).
  //   injectTelegramCopyGate        refused  -> still ABSENT. The decision holds.
  // Three of four reversed; one of those with nobody noticing. The mechanism to catch it already
  // existed and ran on every landing -- it simply had no entry for any of them.
  //
  // A CAUTION FOR WHOEVER ADDS THE NEXT ONE: a raw count is not a measurement. TELEGRAM_COPY_GATE_MATCHER
  // reads as three occurrences tree-wide and looks adopted; all three are inside a TEST that declares
  // its OWN const of that name and states in its header that the export is not adopted. The anchor
  // below therefore names injectTelegramCopyGate and points at the production file, not at the symbol
  // that a test is free to re-declare.
  'src/web/context-restart-gate-runner.ts': {
    needle: 'ownerQuestionHolds',
    file: 'src/web/context-restart-gate-runner.ts',
    expect: 'present',
    because:
      "Upstream #1202 (LEDGERACK905) was refused as HALF of a two-file change, on the measured " +
      "ground that db.ts had zero occurrences of this symbol. It is adopted NOW -- db.ts declares " +
      "it, this file imports and calls it, drainSurfacedMessageId and openQuestionBlocks came with " +
      "it -- and NOTHING ANNOUNCED THAT. This anchor is the tripwire the silent arrival got past: " +
      "if the symbol ever disappears again, that is a revert of a working two-file change and needs " +
      "a decision, not a merge resolution." +
      " NEEDLE MOVED 2026-09-28 (backend3, card d79a69b5, upstream 26ac8c83): db.ts's " +
      "openInboundQuestionMessageId is UNCHANGED and still exported/called -- but no longer directly " +
      "from this file. The new src/web/open-question.ts wraps it as openQuestionIgnoringCommands " +
      "(fixes a real bug this same card's slash-command feature surfaced: the ledger logs an owner " +
      "command as an inbound question BEFORE the hook answers it, so a command was measured refusing " +
      "itself via the gate's open-question guard). context-restart-gate-runner.ts now calls the " +
      "wrapper, which calls openInboundQuestionMessageId internally -- the #1202 feature is still " +
      "live, one hop further away, not reverted. The needle moved to the wrapper because that is what " +
      "this FILE actually calls now; db.ts's own symbol has no anchor of its own here because nothing " +
      "in db.ts's diff put it at risk." +
      " NEEDLE MOVED AGAIN 2026-10-16 (backend3, card 5d9eeaf8, upstream Koteg 17, 0e681c83..9845015f): " +
      "open-question.ts gained a new export, ownerQuestionHolds(ledgerAgentId, storeDir), which is " +
      "exactly the openQuestionBlocks(openQuestionIgnoringCommands(id), drainSurfacedMessageId(id, " +
      "storeDir)) composition this file used to call directly -- verified in open-question.ts line-by-" +
      "line, the three underlying functions are unchanged. context-restart-gate-runner.ts now imports " +
      "and calls ownerQuestionHolds(ledgerId) at its one call site instead of composing the three " +
      "itself; openQuestionIgnoringCommands is no longer named in this file at all, so the old needle " +
      "would false-negative on a feature that is still fully live, one hop further behind a one-call " +
      "wrapper. The needle moves to ownerQuestionHolds for the same reason it moved before: that is " +
      "what this FILE actually calls now. The underlying three-function chain still has no anchor of " +
      "its own, because nothing in this round's diff put any of them individually at risk.",
  },
  // Card d79a69b5 (backend3, 2026-09-28): the active-model.ts entry above refuses upstream's
  // synchronous whole-file readFileSync (a measured regression this fork already fixed, cards
  // d3dc35bf/9a2fd3f7) with no anchor watching it -- found by the guard itself while landing this
  // card's own EXECUTED note on the SAME entry. The needle is the exact async signature: if a
  // future auto-merge silently reverts to upstream's sync version, the return type changes from
  // Promise<number | null> to number | null and this string vanishes.
  'src/web/active-model.ts': {
    needle: 'export function readContextTokensFromProjectDir(workingDir: string, configDir?: string): Promise<number | null>',
    file: 'src/web/active-model.ts',
    expect: 'present',
    because:
      "This fork's readContextTokensFromProjectDir/readActiveModelFromProjectDir are deliberately " +
      "ASYNC (bounded-tail-window + request-coalescing, cards d3dc35bf/9a2fd3f7) because upstream's " +
      "synchronous whole-file readFileSync version is a MEASURED regression: GET /api/agents froze " +
      "the whole fleet for 3.8-7.4s under load. If this exact async signature ever disappears, a " +
      "later auto-merge silently reopened that incident and it needs a decision, not a merge " +
      "resolution.",
  },
  'src/web/message-router.ts': {
    needle: 'selectTickWindow',
    file: 'src/web/message-router.ts',
    expect: 'absent',
    because:
      "Card b5b7eb6b child 577db3a7 (2026-09-25): NOT adopted -- upstream's fair per-recipient tick-" +
      "window selection (replacing a plain oldest-first slice that let one busy recipient's backlog " +
      "starve every other recipient), along with three sibling features from the same round " +
      "(detectsPermissionDialog/permissionPromptSummary, a getMessageStatus liveness re-check before " +
      "send, and multi-envelope batch injection) -- none touch this file's decided import-pair union. " +
      "If selectTickWindow (or the './message-router-window.js' import it lives in) ever appears here " +
      "without a fresh decision, that is a silent adoption via history-merge, not a merge resolution.",
  },
  // src/web/routes/claude-plans.ts: anchor retired 2026-10-17 (card 4aa87fdf, DevO). The original
  // 'absent' sentinel for RESTARTWAKE927 served its purpose: it fired correctly on landing when
  // backend adopted the wake-aware restart on develop between our branch-cut and landing. Decision
  // now documented in the ACKNOWLEDGED_CONFLICTS text entry above (RESOLVED note). No ongoing
  // anchor needed: the adoption is logged and the merge result has the feature from develop.
  'src/web/agent-scaffold.ts': {
    needle: 'hookScriptAlreadyEffectiveInOtherScope',
    file: 'src/web/agent-scaffold.ts',
    expect: 'present',
    because:
      "ROUND 17 refused upstream #1201 because it changes which hooks get written for every fleet " +
      "agent. The B-wave merge (card 42938a74) auto-merged it in around the conflicts being " +
      "resolved, and its own upstream test came with it, so the suite stayed green and the written " +
      "refusal stood unchallenged for days (corrected on card ec7bdad8). The code is adopted and " +
      "covered; if it vanishes, someone is 'restoring' the fork behaviour on the strength of a " +
      "sentence -- which is exactly what that entry now forbids.",
  },
  'vitest.config.ts': {
    needle: 'umask 002',
    file: 'src/web/agent-process.ts',
    expect: 'present',
    because:
      "The cmd-assembly refusal (MikroB, cards bd450735 / e80c011a) rested on agentTmuxTarget having " +
      "no runAsUser consumer here. Card 4f15966e built that dependency and adopted upstream's form " +
      "DELIBERATELY, saying so at the call site -- announced, unlike the entry above. The prefix is " +
      "load-bearing on a per-user agent: without it the agent writes 0600 files the router can no " +
      "longer stamp, which is how korall lost its onboarding flag on every restart. If it is removed, " +
      "that is a live regression, not a cleanup of an old deviation.",
  },
  'src/__tests__/seed-refresh-untouched-only.test.ts': {
    needle: 'injectTelegramCopyGate',
    file: 'src/web/agent-scaffold.ts',
    expect: 'absent',
    because:
      "This is the one refusal of the four that still HOLDS, and it is anchored so it keeps holding: " +
      "the fork ships the same capability under its own names (card 74181db2) with a Bash matcher and " +
      "a kill switch that defaults OFF. Taking upstream's alongside it double-wires the same script. " +
      "Pointed at the PRODUCTION file on purpose -- TELEGRAM_COPY_GATE_MATCHER appears three times in " +
      "a test that declares its own const of that name, so anchoring on the matcher would have read " +
      "as adopted while nothing of the sort had happened.",
  },
  // card c2aeefa5, 2026-09-25: the install-linux.sh entry records THREE separate not-adopted items
  // from the same upstream re-read (INBOX_OBSERVER_UNIT wiring, the CLIRUNSVERZIO923 _claude_runs
  // rewrite, the TELEGRAM_ENV line removal), but one ACKNOWLEDGED_FORK_ANCHORS entry watches one
  // symbol per key -- INBOX_OBSERVER_UNIT chosen because it is the cleanest single checkable token
  // (a literal shell variable name, not a rewritten function whose absence/presence is fuzzier to
  // state as one needle) and because it is the one already named as a concrete follow-up target
  // (shared with update.sh's install_main_inbox_observer_unit entry). The other two items are NOT
  // separately watched by this anchor; if either is later investigated and settled, its own record
  // should say so explicitly rather than relying on this anchor to have covered it.
  'install-linux.sh': {
    needle: 'INBOX_OBSERVER_UNIT',
    file: 'install-linux.sh',
    expect: 'absent',
    because:
      "The 2026-09-25 re-read (card c2aeefa5) declined to wire the main-agent inbox-observer systemd " +
      "unit into a fresh install, matching update.sh's parallel refusal for an EXISTING host (same " +
      "feature, two install-time paths) -- a real behaviour change to what install-linux.sh enables " +
      "on a live host, deferred to its own follow-up rather than taken inside a drift re-decision. If " +
      "this symbol appears, the refusal was lifted (or the feature arrived via an unrelated merge) " +
      "and needs a decision recorded, not a silent pin bump.",
  },
  // Not a textual "NOT ADOPTED" match (the correction note above phrases it as "reverted"), but the
  // same live-security shape the anchor mechanism exists for: a future re-adoption of the identity
  // swap WITHOUT the matcher/gateDecision extension landing in the same change would silently reopen
  // the hook-bypass Cybersec found (comment 6737, card c2aeefa5, 2026-09-25) -- send_draft/reply_all
  // reaching a live Gmail install with none of the three email-approval matchers recognising them.
  'mcp-catalog.json': {
    needle: '@artymclabin/gmail-mcp',
    file: 'mcp-catalog.json',
    expect: 'present',
    because:
      "RE-DECIDED 2026-10-16 (card a2cb71f1, backend): the identity swap landed. It was reverted " +
      "OUT in c2aeefa5 (comment 6737) because the package's 31 tools (incl. send_draft, reply_all) " +
      "were not recognised by any of the three email-approval matchers (outgoing-copy-gate.py, " +
      "email-approval-gate.py, email-send-gate.mjs's gateDecision), while the OLD package's apparent " +
      "single sending tool (gmail_send_email) already was -- but a later Cybersec finding on THIS " +
      "card (comment 1790359025) showed that claim was itself wrong: the old package's gmail_draft " +
      "multiplexer tool (action:'send') ALSO sent mail unseen by any gate, measured live as an " +
      "allow. Neither package was actually safe by name-matching alone. The precondition MikroB set " +
      "(msg 4162, 'only together with the matcher extension') is now met structurally, not by a " +
      "name list: cards 498d53c1 (deny-by-default for the whole gmail__/resend__ server segment, " +
      "landed 2026-09-29), 45b33b2b (hyphen-adjacent server names) and bf7a7335 (verb-prefix-only " +
      "bypass) together mean EMAIL_SERVER_RE + EMAIL_SAFE_TOOL_RE in gateDecision deny every tool on " +
      "a gmail/resend-named server that is not on a narrow safe-read/draft allowlist -- send_draft, " +
      "reply_all, gmail_draft (any action, since the bare name itself never matches the safe-prefix " +
      "regex), create_filter and any future send-shaped tool name are denied BY DEFAULT, not by " +
      "being individually named. outgoing-copy-gate.py and email-approval-gate.py carry the " +
      "identical mechanism (see their own '498d53c1' comments). Version pinned to 1.2.3 (Cybersec " +
      "F2). The e4eb72c9 attachment-hash predecessor (F1/F1'/F2/L1/L2 all GO) and its F3 TOCTOU " +
      "closure (absolute-path attachments now rejected fail-closed, this same card) were the " +
      "remaining go-live condition (WhiteHat2, e4eb72c9 comment 16368, repeated on this card) and " +
      "are also done. If this needle is ever removed again, re-decide this entry, do not just flip " +
      "it back -- the guard's own test enforces that.",
  },
  // Round 16 (card a6b5fea3). The updates.ts rule's central factual claim is about a file the
  // conflict does not touch: that upstream's script-side half of AUTOUPDNODEENV905 is still
  // ABSENT here, which is what makes 'not adopted' a live exposure rather than a shrug. If a
  // later card lands --include=dev, the rule stops being true about our own tree while the
  // upstream pin stays perfectly fresh -- exactly the token-usage.ts failure mode this map was
  // built for. Needle is the flag alone, not upstream's whole `npm ci --silent --include=dev`
  // line: an adopter is free to write the flags in the other order, and a needle that missed
  // that would go green for the wrong reason. An 'absent' anchor cannot be defeated by a
  // comment the way rule 12 warns a 'present' one can -- a comment merely NAMING the flag trips
  // it, which costs one re-read and never hides a closed exposure.
  'src/web/routes/updates.ts': {
    // RE-AIMED A THIRD TIME 2026-09-06 (card c116696f, Cybersec NO-GO on backend2's first version).
    // The first fix mutated the REAL process.env ('delete process.env.NODE_ENV'), which Cybersec
    // NO-GO'd: a child's env is an OS-level copy taken at ITS OWN spawn(), not a live view of the
    // parent's object, so a LOCAL copy protects update.sh and everything it spawns just as well --
    // and mutating the real one instead leaves OUR OWN long-running process's NODE_ENV deleted,
    // unbounded, if update.sh exits before its restart step (several early-exit paths exist), which
    // is the exact "repeated failed update, no restart" shape AUTOUPDNODEENV905 already produced
    // five times. The corrected code deletes from a LOCAL copy: 'delete env.NODE_ENV'. Needle
    // re-aimed to that literal string, expect stays 'present' -- the guarantee being watched (both
    // halves of AUTOUPDNODEENV905 stay adopted) is unchanged, only the exact text proving it is.
    needle: 'delete env.NODE_ENV',
    file: 'src/web/routes/updates.ts',
    expect: 'present',
    because:
      "Both halves of upstream's AUTOUPDNODEENV905 are adopted now: --include=dev on both npm ci " +
      "sites in update.sh (card 50af1a27) and NODE_ENV deleted from the LOCAL env copy inside " +
      "buildUpdateScriptEnv before spawnUpdateScript hands it to update.sh (card c116696f, " +
      "corrected per Cybersec NO-GO to not mutate the real process.env). If the delete is ever " +
      "removed, this fires and the exposure claim needs re-reading, not a silent revert.",
  },
  // The entry this card came from. Its rule says the two halves "must stay together: the filter is
  // only correct BECAUSE a parent now carries its child's updated_at". So the anchor is the half
  // that lives OUTSIDE the conflicting file -- removing ancestor stamping while the parent-skip
  // filter stays would silently start discarding correct attribution, and nothing else would notice.
  'src/web/token-usage.ts': {
    needle: 'touchAncestorChain',
    file: 'src/db.ts',
    expect: 'present',
    because:
      "token-usage.ts keeps upstream's parent-skip filter ONLY because db.ts stamps a parent with " +
      'its child updated_at. Drop the stamping and the filter starts discarding real attribution.',
  },
  'src/db.ts': {
    needle: 'export function parentWouldCycle',
    file: 'src/db.ts',
    expect: 'present',
    because:
      "Cybersec F2 MEDIUM (card f5536a70 NO-GO, komment 6862): the 'moveKanbanCard untouched' framing " +
      "hid a real live-merge conflict set (11 hunks). This is the highest-value one to anchor -- " +
      "upstream's parentWouldCycle(cardId, parentId) (mirrors the fork's own blockerWouldCycle for the " +
      "parent_id edge) is what src/web/routes/kanban.ts's own parentWouldCycle item (card 5aaf7209) " +
      "needs to call; if this symbol appears without that route wiring landing alongside it, the " +
      "adoption decision was made piecemeal and needs re-checking, not silently assumed done. " +
      "SUPERSEDED 2026-10-09 (backend, cards 16e60d3c + 5aaf7209): landed, WITH the route wiring in " +
      "the same change (PUT /api/kanban/:id 409s on a re-parent that would close a loop) -- the " +
      "piecemeal-landing concern this entry warned about did not happen. Flipped to 'present': its " +
      "disappearance would now be the regression to catch.",
  },
  // "the fork's file still has the inline functions verbatim (recorded resolution unchanged, still a
  // strict superset via the sentinel fix), so this round is acknowledge-only". A def line cannot be
  // satisfied by prose the way a bare identifier can.
  'scripts/hooks/outgoing-copy-gate.py': {
    needle: 'def is_send_invocation',
    file: 'scripts/hooks/outgoing-copy-gate.py',
    expect: 'present',
    because:
      'the rule is acknowledge-only on the ground that the fork keeps its inline send-detection ' +
      'functions; if they are extracted or removed, the "strict superset" claim needs re-deciding.',
  },
  // --- card 2f1cbaf1: backfilling the remaining 6 of the original 10 unanchored refusals ---------
  //
  // MEASURED 2026-09-25, same method as the four above: read the rule, find the concrete symbol it
  // rejects, grep the PRODUCTION tree on an identifier boundary. Of the original ten, FOUR were
  // reversed (kanban.ts/db.ts's blockers route, schedule-runner.ts's TASK_FIRE_TIMEOUT_MS,
  // notify.sh's CHATID0 guard, github-pr-monitor.sh's AUTH_ALERT_COOLDOWN) and channel-monitor.ts's
  // three items were already found and corrected under card ea86a362 earlier the same day -- see
  // the CORRECTION paragraphs on each entry rather than an anchor here, since a reversed refusal is
  // "now adopted", and a refusal that is already known-reversed does not need a tripwire, it needs
  // its own entry read as saying so. The three schedule-runner.ts/notify.sh/github-pr-monitor.sh
  // reversals share an exact pattern: an upstream commit landed 2026-09-05, and the refusal that
  // missed it was written the very next day, 2026-09-06 -- one measurement round that did not
  // re-check for same-day-prior commits, not four unrelated accidents.
  //
  // The remaining four HOLD, and are anchored below.
  'src/web.ts': {
    needle: 'ensureTelegramCopyGate',
    file: 'src/web.ts',
    expect: 'absent',
    because:
      "Upstream's ensureTelegramCopyGate (GATECOPY828) would double-wire outgoing-copy-gate.py " +
      "alongside the fork's own ensureOutgoingCopyGate (card 74181db2) under two different " +
      "matchers -- refused 2026-09-06. Same shape as the seed-refresh-untouched-only.test.ts anchor " +
      "above (injectTelegramCopyGate in agent-scaffold.ts): two names for one capability, and " +
      "adopting the second one is a duplicate wire, not an addition.",
  },
  // The 'src/web.ts' key above already carries its own anchor (ensureTelegramCopyGate), and the type
  // is one ForkAnchor per key -- so this SECOND, unrelated src/web.ts refusal (Cybersec, card
  // f5536a70 NO-GO F1, komment 6862) is carried under 'src/web/routes/agents.ts' instead, the same
  // cross-file-anchor pattern already used by 'vitest.config.ts' (file: src/web/agent-process.ts)
  // and 'src/web/token-usage.ts' (file: src/db.ts) below: the map KEY only has to be a valid
  // ACKNOWLEDGED_CONFLICTS entry without an anchor of its own, the ForkAnchor.file is what is
  // actually checked.
  'src/web/routes/agents.ts': {
    needle: '?token=${DASHBOARD_TOKEN}',
    file: 'src/web.ts',
    expect: 'absent',
    because:
      "Upstream's isTTY-gated bootstrap-URL print (b69c9dcb region) still writes the FULL " +
      "`http://127.0.0.1:<port>/?token=${DASHBOARD_TOKEN}` URL to stderr whenever stderr is a TTY " +
      "(a tmux pane in this fleet, persisted by scrollback and this fork's own context-guard pane-" +
      "snapshot mechanism) -- weaker than the fork's own renderBootstrapNotice() (card 62631948, " +
      "src/web/bootstrap-notice.ts), which never prints the token on ANY stream. Refused 2026-09-25 " +
      "(Cybersec NO-GO F1 HIGH, card f5536a70, komment 6862): adopting upstream's TTY-gate here " +
      "would be a credential-exposure REGRESSION, not a hardening. If this literal ever reappears in " +
      "src/web.ts, that is exactly the regression -- re-decide on a fresh card, do not silently keep it.",
  },
  'package.json': {
    needle: '4.1.10',
    file: 'package.json',
    expect: 'absent',
    because:
      "Upstream bumped the vitest devDependency ^2.1.0 -> ^4.1.10; refused 2026-09-06 as its own " +
      "card with its own baseline run across a 15k-test suite, travelling together with " +
      "vitest.config.ts's testTimeout line (vitest 4 enforces the 5s default that vitest 2 did " +
      "not). If this version ever appears, the pairing decision needs to be made for real, not " +
      "inherited as a side effect of an unrelated dependency bump.",
  },
  // RE-DECIDED (card 2337e4b0, Koteg 19, 2026-10-25): the round-647e0b6f refusal below was
  // "parse5 backs hook-failures.ts/bridge-device-key.ts, neither exists here, NOT adopted" -- that
  // part still holds, those two scripts still do not exist in this fork. But a LATER, UNRELATED
  // upstream round (26a4198b7, fix(web): escape data at every web/app.js sink) was adopted in this
  // same Koteg, and its rewritten sink-scanner genuinely needs parse5's tokenizer: see
  // src/__tests__/app-js-html-sinks.test.ts ("import { parseFragment } from 'parse5'") and
  // src/__tests__/helpers/app-js-sink-scan.ts ("import { Tokenizer, TokenizerMode } from
  // 'parse5'"). So "nothing in src/ references parse5" is no longer true, for a reason that has
  // nothing to do with the originally-declined scripts. The anchor flips to expect: 'present' --
  // it still watches the SAME fact (does this fork actually depend on parse5), just the opposite
  // direction now that the dependency is real; if it ever goes missing again while
  // app-js-html-sinks.test.ts/app-js-sink-scan.ts still import it, that is a broken build, not a
  // reversal to celebrate.
  'package-lock.json': {
    needle: 'parse5',
    file: 'package-lock.json',
    expect: 'present',
    because:
      "parse5@8.0.1 IS adopted as of card 2337e4b0 (Koteg 19) -- not for the originally-declined " +
      "hook-failures.ts/bridge-device-key.ts (still absent from this fork), but because the ported " +
      "web/app.js sink-scanner rewrite (upstream 26a4198b7) uses parse5's own tokenizer/fragment " +
      "parser in src/__tests__/app-js-html-sinks.test.ts and src/__tests__/helpers/app-js-sink-scan.ts. " +
      "If parse5 disappears from the lockfile while those two files still import it, npm ci is broken " +
      "-- re-check those imports before treating a missing parse5 as a return to the old decision.",
  },
  'src/web/agent-process.ts': {
    needle: 'isMinimax',
    file: 'src/web/agent-process.ts',
    expect: 'absent',
    because:
      "Peti NO-GO on the MiniMax direct-API branch in resolveProviderEnv (card 48565f81, CLAUDE.md " +
      "rule 17). This is the security-relevant half of this file's own entry; the umask/" +
      "agentTmuxTarget half is separately anchored under 'vitest.config.ts' above (that one is a " +
      "deliberate, announced adoption -- opposite direction, do not confuse the two). Pinned at " +
      "source level per that entry's own words, because after the resolveProviderEnv refactor the " +
      "declined branch is two small hunks (an isMinimax discriminator line, an if(isMinimax) " +
      "block) that read as purely additive -- exactly the shape a reflexive union would restore.",
  },
  'scripts/email-send-gate.mjs': {
    needle: "from './recipient-ledger.mjs'",
    file: 'scripts/email-send-gate.mjs',
    expect: 'absent',
    because:
      "Card b5b7eb6b child 09d54e88 (2026-09-25), FINAL DECISION 2026-09-29 (Cybersec, card " +
      "afd64623, msg 6175/8980): the recipient-ledger system is NOT ADOPTED, in ANY form (not OR, " +
      "not a replacement, not an AND layer) -- addRecipient() validates the source STRING'S FORMAT " +
      "only, never that the evidence is real, so an agent can self-certify any address with " +
      "--source owner. This is a settled security decision, not a pending one. If this import ever " +
      "appears, that decision was silently reversed -- re-open it, do not wave it through. The " +
      "Gmail-connector gate WAS adopted separately (card a4164e95, 2026-09-29, see this file's own " +
      "entry) -- that adoption does not import recipient-ledger.mjs at all, so this needle's absence " +
      "is unaffected. The commandHeads/WRAPPERS detection rewrite (paired with outgoing-copy-gate." +
      "py's escalated Round 17) remains its own, still-open question.",
  },
  // Same underlying fact as the scripts/email-send-gate.mjs anchor above, watched a second time
  // under the TEST-file key: the src/__tests__/email-send-gate.test.ts entry records the same
  // Cybersec NOT-ADOPTED ruling and needs its own tripwire per this guard's own rule.
  'src/__tests__/email-send-gate.test.ts': {
    needle: "from './recipient-ledger.mjs'",
    file: 'scripts/email-send-gate.mjs',
    expect: 'absent',
    because:
      "Cybersec's NOT-ADOPTED ruling (card afd64623, msg 6175/8980) on the recipient-ledger system " +
      "is a settled security decision. If scripts/email-send-gate.mjs ever imports recipient-" +
      "ledger.mjs, that decision was silently reversed -- re-open it with a fresh Cybersec review, " +
      "do not treat the import's mere presence as a completed adoption.",
  },
  '.github/workflows/test.yml': {
    needle: 'egress-drift-scan.test.py',
    file: '.github/workflows/test.yml',
    expect: 'absent',
    because:
      "Card b5b7eb6b child 61817eb9 (2026-09-25): NOT adopted -- upstream added nine CI steps for " +
      "scripts this fork does not have (egress-drift-scan, dash-audit-scan, mio-orszem-precheck, " +
      "memory-link-audit, keepalive-probe-install, morning-stamp-gate, morning-timer-park, " +
      "userbot-arming-gate, supabase-q-token-hiding -- verified zero hits for any of the nine under " +
      "scripts/__tests__/). This one is the representative needle: if it ever appears in this " +
      "workflow, someone wired in at least the egress-drift-scan step, which means the underlying " +
      "community-sentinel feature (and likely some of the other eight) landed too -- re-decide the " +
      "whole batch then, not just this one line.",
  },
  // NOT ANCHORED, deliberately, and left in UNANCHORED_BACKLOG (fork-upstream-conflict-guard.test.ts)
  // rather than pointed anywhere: this refusal is ABOUT a test file's own content (whether upstream's
  // minimax-m3 test case was adopted), and 'an anchor points at a PRODUCTION file, not at a test'
  // is enforced absolutely by this module's own test suite -- a test can declare its own copy of
  // anything, so a needle aimed at src/__tests__/context-guard.test.ts itself would prove nothing.
  // The decision this entry restates is the SAME one the 'src/web/agent-process.ts' anchor above
  // already watches (isMinimax, absent) -- if MiniMax is ever adopted for real, that anchor fires
  // first, on the production side, which is where the fact that matters actually lives.
  // The five below are the REVERSED half of the same backfill (see the CORRECTION paragraphs on
  // each file's own ACKNOWLEDGED_CONFLICTS entry for the evidence): each was refused, and each is
  // in fact already adopted. Anchored `present`, same as context-restart-gate-runner.ts and
  // agent-scaffold.ts above -- the point of these five is not "prove it landed" (the correction
  // paragraph already does that with a commit sha), it is to catch a FUTURE accidental reversion
  // back toward the refused state, which nothing else in this file would notice.
  'src/web/routes/kanban.ts': {
    needle: 'blockerWouldCycle',
    file: 'src/db.ts',
    expect: 'present',
    because:
      "The /api/kanban/:id/blockers route (kanban.ts) and its cycle guard blockerWouldCycle " +
      "(db.ts) landed via commit 7e9a7362, the same day this entry's 2026-09-06 measurement round " +
      "said the feature was 'not a gap'. UPDATE 2026-10-17 (card d06a325d/58669bf2, backend3): the " +
      "2026-09-25 correction's 'unused by the dashboard' half went stale too -- Koteg 14 " +
      "(2026-10-14, already on develop before that correction was re-checked) wired " +
      "web/app-kanban.js's card-detail modal to this exact route (renderCardBlockersSection, 3 call " +
      "sites), so a live, user-facing feature was silently a no-op: kanban_card_blockers had its " +
      "own cycle guard but nothing in the status gate (dependencyBlockers) ever read it. Fixed on " +
      "that card: getUnmetCardBlockers()/getUnmetCardBlockersForAllCards() feed the SAME gate " +
      "kanban_dependencies does, merged by id. The two tables stay separate (own cycle checks, own " +
      "tests) -- only the ENFORCEMENT is now shared. If blockerWouldCycle disappears while the " +
      "route stays, the cycle guard silently stops -- still the reason this anchor exists.",
  },
  'src/web/schedule-runner.ts': {
    // Moved 2026-10-14 (card d7e1d611, Köteg 14, upstream 7f521a80 #862) from the now-gone literal
    // `TASK_FIRE_TIMEOUT_MS = 2_700_000` in this file to the DEFAULT this value now flows from: the
    // value itself lives in src/config.ts's TASK_STALL_TIMEOUT_MS fallback, and schedule-runner.ts
    // reads it via `Math.min(TASK_STALL_TIMEOUT_MS, TASK_FIRE_MAX_TRACK_MS)` rather than declaring
    // it directly -- an anchor still reading the old literal here would never trip again.
    needle: 'parsed >= 60_000 ? parsed : 2_700_000',
    file: 'src/config.ts',
    expect: 'present',
    because:
      "Raising the stuck-task alert threshold from 5 to 45 minutes was refused 2026-09-06 as its " +
      "own alerting-threshold decision; commit 3496bff1 had already landed it the day before, " +
      "measured and corrected under card 2f1cbaf1. 2026-10-14: upstream made the threshold " +
      "env-configurable (TASK_STALL_TIMEOUT_MS) but kept this exact 45-minute value as the " +
      "DEFAULT. If this default reverts to 5 minutes (or otherwise much shorter), the owner is " +
      "back to the false 'possible hang' alerts the 45-minute value was measured to fix.",
  },
  'scripts/notify.sh': {
    needle: 'resolve_alert_chat_id "$ENV_FILE"',
    file: 'scripts/notify.sh',
    expect: 'present',
    because:
      "The CHATID0 guard (refuse a chat_id of \"0\", the installer placeholder) was refused " +
      "2026-09-06 as its own fallback-channel-behaviour decision; commit 3e807fe4 had already " +
      "landed it the day before, measured and corrected under card 2f1cbaf1. Without this guard a " +
      "placeholder install's fallback alert path posts to chat_id=0 instead of failing loudly. " +
      "SUPERSEDED 2026-10-09 (backend, card 3026a591): the inline `[ \"$CHAT_ID\" = \"0\" ]` string " +
      "compare was replaced by a call into scripts/lib/owner-chat.sh's resolve_owner_chat_id -- " +
      "strictly stronger, not a regression: it still refuses the bare \"0\"/empty placeholder, AND " +
      "additionally recovers a real owner chat from the main install's access.json when one is " +
      "paired. The needle moved to the resolver call so this guard tracks the actual current " +
      "protection instead of a literal that no longer exists in the file. " +
      "RENAMED 2026-12-11 (backend3, card e3639e67): a later OWNER_ALERT_CHAT_ID override card " +
      "wrapped resolve_owner_chat_id into resolve_alert_chat_id (which falls back to it) and " +
      "notify.sh's call site moved to the wrapper; needle updated to the current call name, same " +
      "reasoning unchanged.",
  },
  'scripts/github-pr-monitor.sh': {
    needle: 'AUTH_ALERT_COOLDOWN=21600',
    file: 'scripts/github-pr-monitor.sh',
    expect: 'present',
    because:
      "Keeping gh's exit status (instead of reading a failed `gh pr list` the same as a genuinely " +
      "empty one) and alerting the owner at most once per 6h was refused 2026-09-06 as its own " +
      "decision; commit 99b3b149 had already landed it the day before, measured and corrected " +
      "under card 2f1cbaf1. Reverting this brings back the silent-zero: expired auth or no network " +
      "reads as 'nothing to watch' and the monitor exits 0 while watching nothing.",
  },
  'src/web/channel-monitor.ts': {
    needle: 'shouldAlertStuckSubAgent',
    file: 'src/web/channel-monitor.ts',
    expect: 'present',
    because:
      "Card ea86a362 (2026-09-25, the same day as this backfill) found three items this file's own " +
      "entry recorded as not-adopted/undecided -- markAgentRestartPending/isWithinRestartGrace " +
      "(DANICTXHUROK906), detectsPermissionDialog (PERMDENY905), and this symbol " +
      "(shouldAlertStuckSubAgent, STUCKINPUT827) -- all three present and correctly wired, verified " +
      "directly. Anchored on the STUCKINPUT827 item specifically because it was the one the entry " +
      "stated most flatly ('neither of which this fork has'); if it disappears, re-read the entry's " +
      "2026-09-25 correction paragraph before assuming a revert is safe.",
  },
  'web/app.js': {
    // The PARTIALLY-reversed one. renderCardBlockersSection as a function is genuinely absent
    // (zero hits in app.js and app-kanban.js) -- that half of the 2026-09-06 refusal holds and is
    // what this anchor watches. The i18n-tagged HTML markup for the same feature DID land in
    // web/index.html (kanban.modal.blockers_title etc.), and nothing calls the backend's live
    // /api/kanban/:id/blockers route to populate it -- dead markup, not a working UI. See this
    // file's own CORRECTION paragraph for the full picture; anchored on the function's absence
    // because that is the checkable fact that decides whether a user can ever reach this feature,
    // which the markup alone does not.
    needle: 'renderCardBlockersSection',
    file: 'web/app.js',
    expect: 'absent',
    because:
      "Upstream's card-blockers UI is superseded by the fork's own kanban_dependencies UI (see " +
      "src/web/routes/kanban.ts's entry) -- refused 2026-09-06. If this function appears, someone " +
      "has wired the dead HTML markup up for real, which is an adoption decision (does the fleet " +
      "want two parallel card-blocking UIs, or should the dependencies one absorb this one's " +
      "markup?), not something that should happen as a side effect of an unrelated merge.",
  },
  // Card 1f252502 (backend, 2026-10-09): keychainDelete came back once already (the F1-F5 merge,
  // b8de50d2, 2026-08-26) after this file's own entry said to keep the fork's deletion -- the
  // narrower-scoped ea86a362 backfill round did not see src/web/keychain.ts, so the reversal sat
  // unwatched for 13 days until a direct re-check caught it. Re-verified before this anchor was
  // added: zero production callers (src/web/vault.ts imports only isKeychainAvailable,
  // keychainStore, keychainRetrieveStatus); the only tree-wide hits were this function's own
  // declaration and an unused key in two tests' vi.mock factories (vault-master-key.test.ts,
  // vault-export-key-resolution.test.ts), both removed in the same commit as this anchor.
  'src/web/keychain.ts': {
    needle: 'keychainDelete',
    file: 'src/web/keychain.ts',
    expect: 'absent',
    because:
      "keychainDelete is verified-dead code (no production caller on either side of the fork, " +
      "see this file's own ACKNOWLEDGED_CONFLICTS entry) that the fork deliberately deletes and " +
      "upstream deliberately keeps re-adding. It already came back once without anyone noticing " +
      "for 13 days -- if it reappears again, that is either another silent merge reversal (re-apply " +
      "the deletion) or upstream finally gave it a real caller (then the deletion decision itself " +
      "needs revisiting, per this file's entry: 'if keychainDelete ever gains a real caller " +
      "upstream, it comes back WITH that caller, not before').",
  },
  // The following nine anchors were added card 405a6da0 (backend2, 2026-10-09), the WhiteHat
  // 1f252502-gate follow-up that widened mentionsRefusal (see
  // fork-upstream-conflict-guard.test.ts) past the literal "NOT ADOPTED" string. Each covers one of
  // the newly-caught entries that WAS a real, checkable refusal (the ones that were not -- cosmetic/
  // no-functional-difference, self-referential test content, or already escalated to their own card
  // -- went to UNANCHORED_BACKLOG in that same test file instead, with the reasoning per item).
  'scripts/install-prod-tree-guard-hook.sh': {
    needle: "printf 'Authorization: Bearer",
    file: 'scripts/install-prod-tree-guard-hook.sh',
    expect: 'present',
    because:
      "UPDATED 2026-12-08 (backend3, card e30b6a0a): the needle moved from 'hdr_file' to this " +
      "process-substitution fragment because card e30b6a0a's own agent-msg-get.sh entry (this " +
      "file, above) already superseded the 0600-temp-file form fleet-wide with VOICETOKENLEAK1101 " +
      "round-3 process substitution (-H @<(printf 'Authorization: Bearer %s\\n' \"$(cat " +
      "\"$TOKEN_FILE\")\"), commit 10a189bed) -- identical security property (never touches curl's " +
      "argv), and additionally never touches disk at all. This entry's OWN needle was not updated " +
      "in that same commit, so this anchor kept pinning the retired form. The original guard's " +
      "intent is unchanged: if THIS needle disappears, the call site has reverted to an " +
      "argv-embedded or disk-based Authorization header (the token-in-argv vulnerability, " +
      "/proc/<pid>/cmdline is world-readable -- same class as watchdog.sh's b267df80 fix).",
  },
  'scripts/limit-monitor.sh': {
    needle: 'session-limit-pattern.sh',
    file: 'scripts/limit-monitor.sh',
    expect: 'present',
    because:
      "this entry keeps the fork's canonical session-limit-pattern.sh sourcing (card 115c21e7) " +
      "instead of a wholesale upstream replacement, and separately refuses to graft upstream's " +
      "measured-quota alerter because the fork already alerts from its own quota monitor -- taking " +
      "both would double-notify Peti. The sourcing line disappearing means a wholesale replacement " +
      "happened without re-deciding either point.",
  },
  'seed-scheduled-tasks/kanban-audit/SKILL.md': {
    needle: '-H @-',
    file: 'seed-scheduled-tasks/kanban-audit/SKILL.md',
    expect: 'present',
    because:
      "this entry (6a, Cybersec F1 MEDIUM) keeps the fork's piped-header curl idiom instead of " +
      "upstream's argv-embedded Authorization header -- the same token-in-argv vulnerability class " +
      "rejected everywhere else in this fork (watchdog.sh, install-prod-tree-guard-hook.sh, " +
      "templates/CLAUDE.md.template, b267df80). This file is copied verbatim into every fresh " +
      "install's seed scheduled task, so losing the idiom here teaches it to every new agent.",
  },
  'templates/CLAUDE.md.template': {
    needle: '-H @-',
    file: 'templates/CLAUDE.md.template',
    expect: 'present',
    because:
      "this entry keeps the fork's piped-header -H @\"$hdr_file\" idiom in the memory/kanban command " +
      "examples instead of upstream's argv-embedded form, same token-in-argv vulnerability class as " +
      "the other anchors in this group. This is a TEMPLATE rendered into every fresh install's own " +
      "CLAUDE.md, so losing the idiom here teaches the insecure form to every new agent by example.",
  },
  'src/model-fallback.ts': {
    // Single-quoted, array-literal form on purpose, NOT the bare phrase: the fork's own explanatory
    // comment a few lines above USAGE_LIMIT_FRAGMENTS permanently double-quotes this exact phrase to
    // document why it was dropped ('NOTE (2026-06-30): dropped the "upgrade to increase your usage
    // limit" token.') -- an absent-anchor checks RAW text (comments included, by design elsewhere in
    // this file), so the bare phrase would read as permanently "present" via that comment and this
    // anchor would never go green. The single-quoted, no-trailing-prose form is how a REINSTATED
    // array entry would actually look (every real entry in USAGE_LIMIT_FRAGMENTS is `'...',` with no
    // explanatory text attached), and that exact shape is absent today -- verified directly.
    needle: "'upgrade to increase your usage limit'",
    file: 'src/model-fallback.ts',
    expect: 'absent',
    because:
      "this entry drops the '/upgrade to increase your usage limit' startup-hint token from " +
      "upstream's limit-detection regex on purpose: it is Claude Code's own idle startup hint, not a " +
      "real limit message, and including it causes a fleet-wide false-positive fallback. This exact " +
      "array-entry shape appearing means that token was re-merged into USAGE_LIMIT_FRAGMENTS without " +
      "re-deciding the false-positive risk.",
  },
  'src/web/routes/messages.ts': {
    needle: "'Invalid JSON body'",
    file: 'src/web/routes/messages.ts',
    expect: 'present',
    because:
      "this entry's hunk-2 resolution keeps the fork's try/catch JSON-parse guard as the OUTER " +
      "layer, with upstream's notify-field type-check nesting INSIDE it, specifically so a malformed " +
      "body is rejected before any field-level validation runs. Losing this string means the guard " +
      "was removed or reordered, which is the exact regression this entry refuses to take.",
  },
  'src/web/system-directive.ts': {
    needle: 'from_agent="system"',
    file: 'src/web/system-directive.ts',
    expect: 'absent',
    because:
      "this entry keeps systemDirectiveEnvelope() interpolating the fork's own reserved-sender " +
      "const (SYSTEM_DIRECTIVE_SENDER, defined in system-directive-id.ts) instead of upstream's " +
      "hardcoded literal \"system\", because the recipient's verification checks the envelope's " +
      "claimed sender against that reserved id -- an envelope naming upstream's literal would be " +
      "refused as injection-suspect by the fork's own check. The hardcoded literal reappearing is " +
      "exactly that reversal.",
  },
  'src/web/update-checker.ts': {
    needle: 'repoConfigs',
    file: 'src/web/update-checker.ts',
    expect: 'present',
    because:
      "this entry's final re-measurement (2026-09-04, card f27c999b) concluded the fork's two-repo " +
      "repoConfigs() mechanism already achieves both of upstream's single-checker outcomes (remote " +
      "preference and correct merge-base) by a different, more general design, so upstream's " +
      "single-result rework is not ported. repoConfigs' disappearance means that conclusion's own " +
      "premise is gone and the comparison needs redoing, not assumed to still hold.",
  },
  'update.sh': {
    needle: '{{CHAT_ID}}',
    file: 'update.sh',
    expect: 'present',
    because:
      "this entry keeps the fork's {{CHAT_ID}} substitution in render_seed_template() -- dropping it " +
      "was a measured Cybered finding: a rendered seed task keeps the literal placeholder while the " +
      "installed file carries the real id, so the escalation line (`reply chat_id {{CHAT_ID}}`) " +
      "loses its destination silently. Its disappearance from update.sh is that regression returning.",
  },
  'web/lang/hu.js': {
    needle: 'activity.page_title',
    file: 'web/lang/hu.js',
    expect: 'present',
    because:
      "this entry (MikroB's decision, 2026-09-04) keeps the fork's 8 activity.* i18n keys that " +
      "upstream removed when it deleted its own Activity page and folded that content into Team -- " +
      "the fork's Activity page is still live and still references all eight keys (web/index.html, " +
      "web/app-activity.js, web/app-i18n-nav.js). Losing this key here (and its web/lang/en.js twin, " +
      "same decision, same risk) means a live fork page would start rendering raw key names.",
  },
  'scripts/hooks/bash-egress-parser.mjs': {
    needle: 'ensureBashEgressParser',
    file: 'src/web/agent-scaffold.ts',
    expect: 'absent',
    because:
      "Card 965b0b2b: NOT ADOPTED, because this fork's own scripts/hooks/bash-egress-guard.py " +
      "(allowlist-based) already covers the threat surface upstream's deny-list hook targets, and " +
      "wiring both would be the same duplicate-wire hazard as ensureTelegramCopyGate vs. " +
      "ensureOutgoingCopyGate (GATECOPY828, anchored under the 'src/web.ts' key above). If this " +
      "symbol appears, someone adopted the second hook without re-deciding the duplication -- " +
      "re-read this key's ACKNOWLEDGED_CONFLICTS entry before keeping it.",
  },
  // Cards 417e2343/c8f33954: the TEST file's NOT ADOPTED decision rests on the exact same premise
  // as the hook's own entry above (same symbol, same file) -- the test for a hook the fork does not
  // ship stays un-adopted for the same reason the hook stays un-adopted.
  'src/__tests__/bash-egress-parser.test.ts': {
    needle: 'ensureBashEgressParser',
    file: 'src/web/agent-scaffold.ts',
    expect: 'absent',
    because:
      "Card 417e2343: NOT ADOPTED, inheriting the decision at the 'scripts/hooks/bash-egress-" +
      "parser.mjs' key above -- this is the TEST for that un-adopted hook. If ensureBashEgressParser " +
      "appears, the hook was adopted without re-deciding the duplication (same anchor, same file) " +
      "-- re-read both entries before adopting this test too.",
  },
  // Koteg 24 (card 57044a66): BASH_EGRESS_HOST_ALLOW's own commit (61a6572bc) added a SECOND,
  // separate test for the exact same un-adopted mechanism (ensureMainScopeBashEgressParser/
  // bashEgressHostAllowEnabled/bashEgressParserCovers/LEGACY_BASH_EGRESS_DENY -- all symbols this
  // koteg stripped from agent-scaffold.ts, keeping only the ALREADY-adopted pre-merge
  // ensureBashEgressDeny/mergeBashEgressDeny). Caught only by a full-project tsc run (not per-file
  // isolated checks, which a still-conflicted sibling file was poisoning at the time) -- removed.
  'src/__tests__/bash-egress-host-allow.test.ts': {
    needle: 'ensureMainScopeBashEgressParser',
    file: 'src/web/agent-scaffold.ts',
    expect: 'absent',
    because:
      "Card 57044a66 (koteg 24): NOT ADOPTED, same premise as bash-egress-parser.test.ts above -- " +
      "this is the TEST for BASH_EGRESS_HOST_ALLOW's host-allow parser wiring, which the fork's own " +
      "bash-egress-guard.py allowlist already covers (duplicate-wire hazard, see card 965b0b2b). If " +
      "ensureMainScopeBashEgressParser appears in agent-scaffold.ts, re-read this and the sibling " +
      "entries before adopting this test too.",
  },
  // Card c8f33954: the fork's restart-wake behaviour (no willWake/ownsResume) is pinned by
  // src/__tests__/restart-wake.test.ts above; verified the symbol is absent today.
  'src/__tests__/restart-wake.test.ts': {
    needle: 'willWake',
    file: 'src/web/agent-process.ts',
    expect: 'absent',
    because:
      "Card c8f33954: KEEP FORK, because the fork has not adopted upstream's willWake/ownsResume " +
      "wake-ownership refactor (verified absent). If willWake appears in agent-process.ts, the " +
      "refactor landed and this test's HEAD-side assertions need re-deciding against the new code, " +
      "not assumed still correct.",
  },

  // Card 26083811 (WhiteHat L2 from the 405a6da0 gate): mentionsRefusal widened to also catch the
  // "not adopt(ed/able)" family. Four of the newly-caught entries name a checkable production fact;
  // the other eight (triaged below in UNANCHORED_BACKLOG) are either cosmetic no-op notes or decisions
  // that live entirely inside a test/setup file with no production counterpart to point at.
  'scripts/watchdog.sh': {
    needle: '-H "Authorization: Bearer $TOKEN"',
    file: 'scripts/watchdog.sh',
    expect: 'absent',
    because:
      "the 2026-09-25 UNION correction (qa2 QA FAIL, komment 6736) kept upstream's agent=${AGENT_ID} " +
      "fix but explicitly refused upstream's argv-embedded token call -- the fork keeps " +
      "-H @\"$HDR_FILE\" (a 0600 temp file, the b267df80 pattern) instead. The argv form reappearing " +
      "means /proc/<pid>/cmdline would leak the token to any local process again.",
  },
  'src/__tests__/bridge-pairing-i18n.test.ts': {
    needle: 'playwright',
    file: 'store/fleet-test.sh',
    expect: 'absent',
    because:
      "this entry's fork-only test ('the error branch actually CALLS it') exists BECAUSE the fork " +
      "deliberately did not adopt upstream's tests/browser/** playwright suite -- the fleet's one " +
      "mandatory gate (fleet-test.sh) runs vitest only and never invokes playwright, which is the " +
      "actual reason dropping this vitest test would silently give up the only coverage that the " +
      "translator is reached at all. If fleet-test.sh starts invoking playwright, that premise (and " +
      "this entry's resolution) needs re-deciding, not assuming the vitest test is still load-bearing.",
  },
  'src/__tests__/governance-gates.test.ts': {
    needle: 'TELEGRAM_COPY_GATE_MATCHER',
    file: 'src/web/agent-scaffold.ts',
    expect: 'absent',
    because:
      "this entry refuses upstream's telegram-copy-gate wiring (agentGetsTelegramCopyGate/" +
      "injectTelegramCopyGate/TELEGRAM_COPY_GATE_MATCHER) because the fork already covers the same " +
      "surface with injectOutgoingCopyGate bound to a default-OFF Bash matcher (card 74181db2, its " +
      "own coverage in outgoing-copy-gate-role-wiring.test.ts). TELEGRAM_COPY_GATE_MATCHER appearing " +
      "in the fork's own scaffold file means upstream's duplicate-wire path was adopted without " +
      "re-deciding whether both gates firing together is safe.",
  },
  // Card 3531538d (WhiteHat L1, 26083811 gate): corrects that card's own backlog triage for this
  // one entry. assert-not-live-install.ts has no describe/it blocks -- it is a vitest setupFiles
  // guard with real, running refusal logic, not a test that could fake its own copy of a symbol --
  // so the needle occurring 0 times in it is exactly an absent anchor's condition, not a reason to
  // skip anchoring. See the ACKNOWLEDGED_CONFLICTS entry above (the isTmpRootedPath/
  // TMP_ROOT_PREFIXES refusal) and the file-not-__tests__ rule's SETUP_GUARD_EXCEPTIONS carve-out
  // in fork-upstream-conflict-guard.test.ts.
  'src/__tests__/setup/assert-not-live-install.ts': {
    needle: 'isTmpRootedPath',
    file: 'src/__tests__/setup/assert-not-live-install.ts',
    expect: 'absent',
    because:
      "this entry declines upstream's isTmpRootedPath/TMP_ROOT_PREFIXES-based run-refusal; the " +
      "fork's own guard stays marker-based (checking that live-only files like store/claudeclaw.db " +
      "exist), not path-based. If isTmpRootedPath appears here, upstream's path-based refusal was " +
      "adopted without re-deciding it -- a real behaviour change (every scratchpad is tmp-rooted).",
  },

  // Card 1eae1b41 (test/docs group of the 7f0efce3 drift decomposition, DevO, 2026-10-17). Seven
  // anchors for the NOT-ADOPTED decisions above that name a checkable symbol.
  'seed-scheduled-tasks/nap-zaro/task-config.json': {
    needle: '"type": "task"',
    file: 'seed-scheduled-tasks/nap-zaro/task-config.json',
    expect: 'present',
    because:
      "this entry keeps the daily closing summary in the always-reported 'task' category, " +
      "declining upstream's type:\"heartbeat\"+skipIfBusy:true+catchUpMaxAgeMinutes:180 change. If " +
      "the type field ever flips to \"heartbeat\" here, that product decision already happened " +
      "elsewhere and this entry's reasoning needs revisiting, not silently overridden.",
  },
  'scripts/__tests__/keepalive-probe-install.test.sh': {
    needle: 'install_keepalive_probe_timer(',
    file: 'update.sh',
    expect: 'absent',
    because:
      "this is the upstream function name the ported test expects and this fork's update.sh does " +
      "not have (the fork wires the keepalive probe under its own, different convention). If this " +
      "function ever appears, the self-install-cluster adoption question (flagged to MikroB) was " +
      "decided elsewhere and this test's 'NOT adopted as-is' verdict needs re-running against the " +
      "new code, not left stale.",
  },
  'scripts/__tests__/main-inbox-observer-install.test.sh': {
    needle: 'install_main_inbox_observer_unit(',
    file: 'update.sh',
    expect: 'absent',
    because:
      "same deferred self-install cluster as keepalive-probe-install.test.sh -- this is the " +
      "upstream function name the ported test expects, absent from this fork's update.sh today. " +
      "Its appearance means the cluster adoption question was decided elsewhere.",
  },
  'scripts/__tests__/stuck-modal-guard-install.test.sh': {
    needle: 'install_stuck_modal_guard_launchd(',
    file: 'update.sh',
    expect: 'absent',
    because:
      "this is the function whose ABSENCE the fork's OWN prior resolution (card d7e1d611/Koteg 14) " +
      "deliberately pins -- the checkable fact IS the refusal. If it ever appears in update.sh, " +
      "someone adopted the self-install mechanism for this unit, and this test (which exercises " +
      "exactly that function) needs re-running against the real code, not left refused against a " +
      "function that no longer matches what the fork does.",
  },
  'src/__tests__/kanban-search-sort.test.ts': {
    needle: 'kanbanSearchHint',
    file: 'web/app.js',
    expect: 'absent',
    because:
      "the kanban toolbar search/sort feature this test exercises has no JS implementation yet -- " +
      "web/index.html ships the #kanbanSearch input and #kanbanSearchHint span, but nothing in " +
      "app.js wires them (readonly input, zero matching code). If kanbanSearchHint ever appears in " +
      "app.js, the feature was built (presumably by the Fron Ted card this entry flags), and this " +
      "test should be re-evaluated for adoption against the real implementation, not left refused.",
  },
  // RE-DECIDED AGAIN (card 01eb0d0c, 2026-11-25): the needle moved, not the invariant. Card
  // 01eb0d0c replaced the inline curl recipe in buildMessageCloseBody() with the
  // agent-message-close.sh wrapper-script recipe, and rephrased the 409-is-a-no-op sentence as
  // part of that (intentional, in-scope) rewrite -- the old literal '409-et ad' no longer appears
  // anywhere in the generated doc. The underlying fact this anchor exists to protect is unchanged:
  // the doc must still say a second close is a no-op, and message-close-section.test.ts's own
  // 'says a second close ... is a no-op' case (its regex: /MÁR lezárt[\s\S]{0,120}NEM hiba/) still
  // checks exactly that. Needle updated to the current wording instead of the historical one.
  'src/__tests__/message-close-section.test.ts': {
    needle: 'a script számára NEM hiba',
    file: 'src/web/agent-scaffold.ts',
    expect: 'present',
    because:
      "the second-close-is-a-no-op generated-doc sentence is still adopted (now via the wrapper- " +
      "script recipe, card 01eb0d0c) -- buildMessageCloseBody() produces it and " +
      "src/__tests__/message-close-section.test.ts's own 'says a second close ... is a no-op' case " +
      "checks it directly. If this sentence disappears while that test still exists, the doc " +
      "generator regressed; re-check both together.",
  },
  'src/__tests__/message-router-fair-window.test.ts': {
    needle: 'export function selectFairBatch',
    file: 'src/web/message-router.ts',
    expect: 'present',
    because:
      "this entry declines to adopt upstream's fair-window test because this fork's own " +
      "message-router-fair-batch.test.ts already covers the identical selectFairBatch/ " +
      "MAX_MESSAGES_PER_TICK mechanism, which this production file exports under that name today. " +
      "If selectFairBatch is ever renamed or removed here, the 'duplicate, not a gap' verdict " +
      "needs re-checking against whatever replaces it.",
  },

  // Card 4aa87fdf (2026-10-17), new anchors for entries this round's refusal-widening regex
  // (mentionsRefusal) catches, each naming a checkable production fact for its own file key.

  // RE-DECIDED (card 4f5e43e6, Koteg 20, 2026-10-25): adopted. Upstream 4e4dba221
  // (fix(context-guard): the owed resume prompt survives a dashboard restart;
  // READY_TIMEOUT 5 -> 20 min, #1972) landed in this round's merge with full
  // matching wiring (context-guard-resume-store.ts, the restore call in
  // startContextGuardRunner(), the clear-on-delivery/timeout/disable paths) and
  // its own mutation-tested regression suite (context-guard-resume-persist.test.ts,
  // 9 mutants checked). It fixes a measured reliability gap (a dashboard restart
  // between an agent restart and the next sweep silently dropped the owed resume
  // prompt; 3 of 13 guard restarts lost it on one live install) and carries no
  // security-adjacent flag, unlike the MEMORY_CONTENT_FILTER_STRICT_COMMANDS entry
  // below -- so this is not the same case as that one's "decline, needs WhiteHat
  // first" default. The needle now PINS the adoption instead of watching for a
  // regression into it.
  'src/web/context-guard-runner.ts': {
    needle: 'export function restorePendingResumes',
    file: 'src/web/context-guard-runner.ts',
    expect: 'present',
    because:
      "the pending-resume persistence layer (context-guard-resume-store.ts, " +
      "restorePendingResumes re-arming an 'await-ready' obligation across a dashboard " +
      "restart) was adopted in Koteg 20 (upstream 4e4dba221, card 4f5e43e6, see the " +
      "comment above this entry). If restorePendingResumes disappears from here, the " +
      "fix was reverted or refactored away -- re-check that the obligation is still " +
      "honored some other way before treating this as a clean removal.",
  },
  // RE-DECIDED (card 2337e4b0, Koteg 19, 2026-10-25): of this entry's three points-6/7 refusals,
  // TWO are no longer refusals. WORKER_AUTOUPDATE was adopted THIS round (upstream 79574ca79,
  // fix(worker): launch both workers with the auto-updater pinned) with full matching wiring --
  // src/config.ts (boot-time const), src/web/agent-worker.ts (the actual worker-launch branch),
  // and its own src/__tests__/worker-autoupdater.test.ts -- not a dangling config key, the
  // "implies matching wiring this fork lacks" premise does not apply to it. TELEGRAM_TOPICS_ENABLED
  // turns out to have been adopted ALREADY, independent of this round and probably before it:
  // grep-verified present on origin/develop BEFORE this merge, with extensive wiring (channel-
  // coordinator.ts, channel-provider.ts, scripts/patch-telegram-plugin.py, and seven more files).
  // That half of the old "declines to adopt" claim was already stale; this round did not cause it,
  // but re-checking it (as the old because: text itself asked, "if WORKER_AUTOUPDATE appears,
  // re-check TELEGRAM_TOPICS_ENABLED too") is what surfaced it. Only MEMORY_CONTENT_FILTER_STRICT_COMMANDS
  // (the security-adjacent memory-injection opt-in, flagged for WhiteHat) remains genuinely
  // NOT adopted -- the needle moves to it, since it is the one fact still worth watching here.
  'src/config-registry.ts': {
    needle: "MEMORY_CONTENT_FILTER_STRICT_COMMANDS",
    file: 'src/config-registry.ts',
    expect: 'absent',
    because:
      "MEMORY_CONTENT_FILTER_STRICT_COMMANDS (a security-adjacent memory-injection opt-in, flagged " +
      "for WhiteHat) remains NOT adopted. WORKER_AUTOUPDATE and TELEGRAM_TOPICS_ENABLED, formerly " +
      "watched by this same entry, are both adopted now (see the comment above this entry) and no " +
      "longer need a tripwire here. If MEMORY_CONTENT_FILTER_STRICT_COMMANDS appears in this file, " +
      "that decision needs WhiteHat review before it ships, not a silent blob-bump.",
  },
  'scripts/dashboard-user.ts': {
    needle: "from '../src/hidden-prompt.js'",
    file: 'scripts/dashboard-user.ts',
    expect: 'absent',
    because:
      "this entry keeps promptHidden() inline (next to the fork-only agent-key:mint/:revoke " +
      "subcommands that call it) rather than taking upstream's extraction to its own module. If " +
      "this import appears, the extraction was taken and the agent-key subcommands' use of the " +
      "inline function needs re-checking.",
  },
  'scripts/agent-msg-get.sh': {
    needle: '-H "Authorization: Bearer $(cat',
    file: 'scripts/agent-msg-get.sh',
    expect: 'absent',
    because:
      "this entry refuses upstream's argv-exposed bearer-token form (-H \"Authorization: Bearer " +
      "$(cat ...)\", readable via /proc/<pid>/cmdline) in favor of this fork's 0600-header-file " +
      "delivery. If this literal pattern appears in a -H flag here, the token-argv-exposure " +
      "regression this entry refuses has arrived.",
  },
  'src/web/reauth-healer.ts': {
    needle: "resolveFromPath('tmux')",
    file: 'src/web/reauth-healer.ts',
    expect: 'absent',
    because:
      "this entry keeps makeLazyBinResolver('tmux') (throws only on first actual use) over " +
      "upstream's eager resolveFromPath('tmux') (throws at import time on a host without tmux on " +
      "PATH yet), the same interim-vs-full tmuxInvocationFor class decided elsewhere in this card. " +
      "If this eager call appears, that cutover happened here without the coordinated decision " +
      "this card's other entries describe.",
  },
  'src/web/dashboard-settings.ts': {
    needle: 'function runConnectorNpmInstall',
    file: 'src/web/dashboard-settings.ts',
    expect: 'absent',
    because:
      "this entry refuses upstream's connector-add npm-install feature (a dashboard-operator- " +
      "triggered arbitrary-code-execution surface via postinstall/preinstall scripts) pending a " +
      "dedicated WhiteHat-gated card. If runConnectorNpmInstall appears, that feature was adopted " +
      "without the review this entry says it needs.",
  },
  'src/web/routes/connectors.ts': {
    needle: 'scriptsSkipped',
    file: 'src/web/routes/connectors.ts',
    expect: 'absent',
    because:
      "this entry is the route-side half of the dashboard-settings.ts connector-npm-install " +
      "refusal above -- scriptsSkipped only exists to surface that feature's results. If it " +
      "appears here, the paired dashboard-settings.ts refusal needs re-checking too.",
  },
  'scripts/hooks/email-approval-gate.py': {
    needle: '_EMAIL_SERVER_RE',
    file: 'scripts/hooks/email-approval-gate.py',
    expect: 'present',
    because:
      "this entry keeps the fork's deny-by-default whole-gmail__/resend__-server gate (three " +
      "Cybersec-reviewed rounds: cards 498d53c1/45b33b2b/bf7a7335) over upstream's narrower " +
      "_SEND_TOOL allowlist, which flips the failure direction on an unrecognized tool name. If " +
      "_EMAIL_SERVER_RE disappears, that regression has arrived -- the inline_images content- " +
      "anchor hardening (RedHat NO-GO a2cb71f1 H1) named in the same entry needs re-checking too.",
  },
  // Card 4aa87fdf (fullstack/DevO, 2026-10-17): the channel-poller-reap.ts entry above keeps
  // isPollerArgv() as a second, argv-based narrowing layer on top of the CLAUDE_PLUGIN_ROOT env-scan
  // (upstream's cf075d41 removed it). The 2026-09-26 incident (100+ pids reaped off bare env needle,
  // fleet-wide tmux server killed) is why both layers are kept.
  // WIDENED (card b89fbac6, 2026-10-24, WhiteHat 22621): the needle used to be the bare export
  // declaration, which an earlier merge attempt proved insufficient on its own (8d625ccd, RedHat
  // NO-GO 22524) -- the declaration survived while reapChannelOrphans's own CALL to it was dropped,
  // and nothing here would have caught that, because a declaration can go unused forever without
  // failing an anchor that only checks it is still exported. The needle is now the exact call-site
  // line inside reapChannelOrphans, so a merge that keeps the function but stops calling it (the
  // precise near-miss that already happened once) fails this anchor. A comment reproducing either
  // the name or the call does not satisfy it (guards-that-pin-behaviour skill, karpathy-guidelines
  // comments-strip rule).
  'src/web/channel-poller-reap.ts': {
    needle: 'const fromEnvScan = filterPollerPids(parseStateDirPollerPids(psEww, envVar, chanDir, pluginRootNeedle), argvOf)',
    file: 'src/web/channel-poller-reap.ts',
    expect: 'present',
    because:
      "card 4aa87fdf decided to KEEP the fork's argv-based narrowing layer (isPollerArgv + " +
      "filterPollerPids) as defence-in-depth over the CLAUDE_PLUGIN_ROOT env-scan that both the " +
      "fork (PLUGIN_ROOT_ENV_RE, line 72) and upstream (cf075d41) have. Upstream removed this " +
      "function; keeping it here is the deliberate decision after the 2026-09-26 incident where the " +
      "env-scan alone matched 100+ pids and killed the fleet-wide tmux server. If this exact call " +
      "disappears from reapChannelOrphans -- even with isPollerArgv/filterPollerPids still declared " +
      "and exported elsewhere -- the defence-in-depth is gone at the one place it matters: reap " +
      "candidates are filtered only by env-var presence, with no argv check confirming the process " +
      "is actually a bun/node server.ts poller. That is a revert to the pre-incident surface, not a " +
      "safe merge, and card b89fbac6's tests (channel-poller-reap-guards.test.ts, '(v) card b89fbac6: " +
      "a plugin process carrying BOTH markers but failing the argv-shape check is spared...' and " +
      "'(vi) card b89fbac6, RedHat NO-GO 23465: a non-bun/node process whose argv literally contains " +
      "server.ts is spared...') fail red the moment it happens, independent of this anchor.",
  },

  // Card f1e7d14c (417e2343 follow-up, WhiteHat F1 MEDIUM, comment 26936): the mentionsRefusal
  // regex above (card 66ad1f95 describe block) does not match the "KEEP FORK" / "MERGE" phrasing
  // these six closed self-escalation entries use, so none of them were ever in the `refusing` set
  // the coverage-ratchet test enforces -- an upstream history merge could reverse any of them with
  // nothing firing. DELIBERATELY NOT widening mentionsRefusal to also match /KEEP FORK/i: that
  // phrase appears in 26 entries across this file, most with no checkable production fact (style/
  // naming parity, test-file-only decisions) -- pulling all 26 into the coverage ratchet would
  // force a full backlog triage far outside this card's named scope, for files nobody has reported
  // a reversal risk on. Instead, each of the six self-escalation paths below gets its OWN
  // ACKNOWLEDGED_FORK_ANCHORS entry. That is enforced UNCONDITIONALLY by "every declared anchor
  // holds on the CURRENT tree" (this file, describe block above) -- that test iterates
  // Object.entries(ACKNOWLEDGED_FORK_ANCHORS) directly and does not consult mentionsRefusal at all,
  // so these six are protected against the exact reversal-on-history-merge failure mode this card
  // closes, without touching the regex or its 26-entry blast radius. Mutation-verified (see REVIEW
  // on card f1e7d14c): deleting each needle from its file turns "every declared anchor holds on the
  // CURRENT tree" red; restoring it turns the suite green again.
  'src/web/routes/auth.ts': {
    needle: "const CREDENTIAL_MINT_KINDS = ['session'] as const",
    file: 'src/web/routes/auth.ts',
    expect: 'present',
    because:
      'card 49960046 (RedHat 17005 X1/X3) retired the HTTP break-glass path -- both creating the ' +
      "first dashboard user and resetting a password used to accept the shared fleet bearer, which " +
      'could mint itself a session and self-escalate (chain 68254bd7/9655494c). Both mint paths now ' +
      "gate on CREDENTIAL_MINT_KINDS = ['session'] only. Upstream still lets the bearer create the " +
      "first user over HTTP; adopting that reopens the closed self-escalation chain. If this const " +
      "widens to include a bearer-reachable kind, or the check it gates is removed, that path is " +
      "reopened silently.",
  },
  'src/web/routes/security.ts': {
    needle: "const ENROLL_KINDS = ['session'] as const",
    file: 'src/web/routes/security.ts',
    expect: 'present',
    because:
      "ENROLL_KINDS = ['session'] excludes 'token' from bridge-enroll, one of the three self-" +
      'escalation routes the 68254bd7 chain closed -- a shared bearer could otherwise mint itself a ' +
      "device credential through this door. Upstream's ['token', 'session'] reopens it. If 'token' " +
      "is added back to this array, the door is open again.",
  },
  'src/web/fleet-transfer.ts': {
    needle: 'RESERVED_AGENT_IDS.includes(String(agent.name ?? \'\'))',
    file: 'src/web/fleet-transfer.ts',
    expect: 'present',
    because:
      "RE-DECIDED (card 1535f7f9, Koteg 28 upstream sync, FLEETRESERVEDNAME1021/VOICECHANNELID1022): " +
      "the 'fourth door' (card b46a4b7e) now closes on RESERVED_AGENT_IDS.includes() instead of the " +
      "narrower isReservedSenderId ({'system','system-directive'} only). RESERVED_AGENT_IDS is a " +
      "strict superset (sanitize.ts's FIXED_RESERVED_AGENT_IDS -- 'system', SYSTEM_DIRECTIVE_SENDER, " +
      "'heartbeat', 'telegram-coordinator', 'channel-coordinator' -- plus the voice-channel id in " +
      "effect), and FIXED_RESERVED_AGENT_IDS was fixed (Koteg 24, card 57044a66) to still carry " +
      "SYSTEM_DIRECTIVE_SENDER, so this widening does not narrow the door back down. It refuses an " +
      'imported/created agent whose name collides with a reserved system sender id. If this call is ' +
      "dropped from agent creation/import validation (or narrowed back to isReservedSenderId without " +
      "re-confirming FIXED_RESERVED_AGENT_IDS still carries SYSTEM_DIRECTIVE_SENDER), the fourth door " +
      "reopens. (Residual name-collision hygiene gap for VOICE_CHANNEL_AGENT_ID = 'hanna', traced NOT " +
      "privilege-escalating by WhiteHat comment 26763, tracked separately by card 13999f11 -- not a " +
      "reason to touch this call.)",
  },
  'src/web/routes/fleet.ts': {
    needle: "const FLEET_IMPORT_APPROVAL_CATEGORY = 'fleet_import_apply'",
    file: 'src/web/routes/fleet.ts',
    expect: 'present',
    because:
      'FLEET_IMPORT_APPROVAL_CATEGORY gates apply=true fleet imports behind a human-resolved, ' +
      'payload-hash-bound, single-use approval -- the core deliverable of the 68254bd7 security-fix ' +
      'chain for this endpoint (WhiteHat confirmed the gate in the code, card 417e2343 comment ' +
      '26763). If this const or the approval check it gates is removed, apply=true fleet import ' +
      'reopens as an unapproved bypass.',
  },
  'src/web/routes/daily-log.ts': {
    needle: 'agentKeyToAgentId',
    file: 'src/web/routes/daily-log.ts',
    expect: 'present',
    because:
      "agentKeyToAgentId (../auth-device-keys.js) resolves the authenticated agent id for device-" +
      "key auth here, core to this fork's auth system (card debba303 / WhiteHat2 X1: device-key " +
      "identity must override a caller-supplied ?agent= on reads, not the other way round). " +
      "Upstream's containsSuspiciousContent is a different, unbuilt content-screening feature, not " +
      "a competing fix. If this call is dropped, the ?agent= override gap reopens.",
  },
  'src/web/routes/recall.ts': {
    needle: 'agentKeyToAgentId',
    file: 'src/web/routes/recall.ts',
    expect: 'present',
    because:
      'same identity-override gap as src/web/routes/daily-log.ts above (card debba303 / WhiteHat2 ' +
      "X1) -- agentKeyToAgentId must resolve the device-key identity here too. Upstream's " +
      'parseDateExpr is a different, unbuilt date-expression feature, not a competing fix.',
  },
  // Card 4eb41f64 (backend3, 2026-10-31): the fork does not have park_morning_timer() at all
  // (grep-verified: 0 occurrences of the call form anywhere in the fork, the only two hits are
  // in explanatory `#` comments in update.sh, which the harness strips). This is the ONE file
  // out of the 9 originally-unanchored new entries where a real, checkable production fact
  // exists -- see UNANCHORED_BACKLOG below for the other 8, where it genuinely does not.
  'scripts/__tests__/morning-timer-park.test.sh': {
    needle: 'park_morning_timer()',
    file: 'update.sh',
    expect: 'absent',
    because:
      'this test exercises park_morning_timer, a function this fork deliberately does not call ' +
      '(card c2aeefa5, re-confirmed and actually REMOVED after leaking in via a merge per card ' +
      "ef6a8031 -- update.sh:692/715 name it only inside NOT-ADOPTED comments, which the " +
      "harness strips). If park_morning_timer() appears as a real call again, that decision " +
      'was silently reversed by a later auto-merge and this test-skip needs re-reading.',
  },
  // Card 4eb41f64 (backend3, 2026-10-31), the 5 anchors WhiteHat's pre-opinion (comment 27159)
  // asked for on the KEEP-FORK security-surface decisions above. All 5 needles verified fork=1
  // / upstream=0 (git show upstream/develop:<path> | grep -c <needle>) before being written here,
  // and verified to sit on a CODE line, not inside a comment the harness strips (code-quality
  // rule 12).
  'scripts/channel-watchdog.sh': {
    needle: 'MCP_SERVER_CONNECTION_BATCH_SIZE=10 MCP_CONNECTION_NONBLOCKING=1 MCP_TIMEOUT=60000',
    file: 'scripts/channel-watchdog.sh',
    expect: 'present',
    because:
      "the fork's RESPAWN_CMD carries these three vars (card d95f71c9, closes an " +
      "MCP-registration-timeout outage); upstream's RESPAWN_CMD has none of them (upstream DOES " +
      "carry IS_SANDBOX=1 too, so that flag is not what this anchor is about -- WhiteHat " +
      'correction 27159). Taking upstream wholesale, or dropping any one of the three vars, ' +
      'would silently reopen the outage the watchdog exists to recover from. All three are ' +
      'pinned together so dropping NONBLOCKING or TIMEOUT alone is also caught, not just a ' +
      'wholesale swap.',
  },
  'scripts/doctor.sh': {
    needle: 'store/sync-agent-templates.sh --check',
    file: 'scripts/doctor.sh',
    expect: 'present',
    because:
      "card ec5173a5's bearer-token-in-curl-argv check on installed agents, run against the " +
      'LIVE installed tree -- doctor.sh is the only place this can run (the vitest guard cannot ' +
      'see a live install). NOTE (WhiteHat 27159): card f39dd8fb\'s seed-skills/ untracked-files ' +
      'check (store/seed-skills-untracked-check.sh) is a second fork-only live-tree check in ' +
      'this same file and is NOT pinned by this anchor -- accepted gap, not hidden, because this ' +
      'map allows one anchor per entry key.',
  },
  'scripts/self-pace-gate.mjs': {
    needle: 'function astMode()',
    file: 'scripts/self-pace-gate.mjs',
    expect: 'present',
    because:
      'pins the fork-only AST dark-launch cutover mechanism (astMode/divergenceHead/' +
      'recordAstDivergence, card f16b3165, heredocOwnerSpans/SELF_PACE_AST fork 4 / upstream 0) ' +
      'as a tripwire for the wholesale-rewrite decision, NOT an enforcement control -- it reads ' +
      "the dark-launch FLAG (default 'shadow'), the walker still decides, and it will correctly " +
      "trip on a wholesale upstream take but will ALSO trip on a legitimate cutover to 'on'. " +
      'This anchor does NOT satisfy "every KEEP FORK on a security surface is protected": there ' +
      'is no fork-only enforcement fact in this file to pin (SCHEDULE_STORE_RX, ' +
      'allowlistBashSegmentAllowed, fileToolTargetsAllowlist all exist on both sides), and it ' +
      'says nothing about the 6-shape self-pace-schedule gap WhiteHat measured (follow-up card ' +
      '2e04a52e).',
  },
  'scripts/sms/seeme-send.py': {
    needle: 'f"Cimzett: {to_number}" in lines',
    file: 'scripts/sms/seeme-send.py',
    expect: 'present',
    because:
      'pins the STRONGEST of the fork\'s three approval-binding controls (content-hash-bound, ' +
      'single-use, time-windowed -- card 779b9660/fd10c70b WhiteHat F1): the recipient-string ' +
      'check inside _description_binds. The weaker, originally-proposed needle ' +
      '(`if content_hash != anchor:`) dies on a wholesale upstream take but survives an ' +
      'in-place weakening (revert _description_binds to a substring check, drop the ' +
      'APPROVAL_WINDOW_S test) -- WhiteHat correction 27159. Upstream\'s check_approval binds no ' +
      'text at all and echoes the row\'s own content_hash back instead of comparing it against ' +
      'the (recipient, text) about to be sent.',
  },
  'scripts/hooks/email_extract.py': {
    needle: '_BASH_ATTACH_RE',
    file: 'scripts/hooks/email_extract.py',
    expect: 'present',
    because:
      'fork-only fix (GATEBINVAK916 @file/-F/--post-file/-T forms, TOCTOU924) in the shared ' +
      'extraction module behind email-approval-gate.py, outgoing-copy-gate.py and ' +
      'email-extract-parity.test.py -- a security surface, corrected into KEEP-FORK-with-anchor ' +
      'per WhiteHat 27159 after the original plan mis-scoped it as a plain, unanchored ' +
      'deferral. Upstream\'s _read_body_file/_payload_text is a different implementation of the ' +
      'same @file-reading idea; losing this fork-only regex would reopen the TOCTOU/attach-form ' +
      'gaps it closes.',
  },
  'scripts/hooks/credential-gate.py': {
    needle: 'def _is_mcp_send',
    file: 'scripts/hooks/credential-gate.py',
    expect: 'present',
    because:
      "fork-only adaptation (card 42d952bc, Cybersec F2 comment 27301); upstream's " +
      "credential-gate.py imports classify_mail_tool, which this fork's email_extract.py does " +
      "not have, so taking it wholesale makes the hook exit 1 and the settings.json wrapper " +
      "block every Bash call of the main agent (measured: ImportError, rc=1). If _is_mcp_send " +
      "disappears, someone merged upstream's version over this fork's adaptation.",
  },
  // Card 7f0efce3 (fullstack/DevO, 2026-10-31) deferred this adoption; card 1535f7f9 (Koteg 28
  // upstream sync, FLEETRESERVEDNAME1021/VOICECHANNELID1022) RE-DECIDED and completed it: both
  // agent-bundle.ts (lines ~409-414, ~622) and fleet-transfer.ts now check
  // RESERVED_AGENT_IDS.includes(name) instead of the narrower isReservedSenderId, safe because
  // sanitize.ts's FIXED_RESERVED_AGENT_IDS was fixed (Koteg 24, card 57044a66) to still carry
  // SYSTEM_DIRECTIVE_SENDER. See the matching 'src/web/fleet-transfer.ts' entry above.
  'src/web/agent-bundle.ts': {
    needle: 'RESERVED_AGENT_IDS.includes(name)',
    file: 'src/web/agent-bundle.ts',
    expect: 'present',
    because:
      "RESERVED_AGENT_IDS (config.ts, built from sanitize.ts's FIXED_RESERVED_AGENT_IDS plus the " +
      "voice-channel id in effect) is the fork's reserved-sender-name closure here, replacing the " +
      "narrower isReservedSenderId ({'system','system-directive'} only) as of card 1535f7f9. If " +
      "this call is dropped from agent creation/import validation, a created or imported agent can " +
      "mint a reserved system sender id.",
  },
}

/** An acknowledgement whose rule rests on a fork-side fact that is no longer true. */
export interface DriftedForkAnchor {
  readonly file: string
  readonly anchor: ForkAnchor
  readonly found: boolean
}

/**
 * Substring containment is NOT enough, and this was measured rather than reasoned: renaming
 * `touchAncestorChain` to `touchAncestorChainRENAMED` -- a rename is one of the ways the anchored
 * fact stops being true -- left `content.includes(needle)` perfectly green, because the new name
 * CONTAINS the old one. The anchor would have gone on asserting a symbol that no longer exists
 * under that name.
 *
 * So a match must sit on identifier boundaries: no `[A-Za-z0-9_$]` immediately either side. The
 * needle itself stays a plain fixed string -- authors write these from prose and must not have to
 * escape anything -- the boundary is applied here instead of being pushed into the declaration.
 */
export function containsAsToken(content: string, needle: string): boolean {
  const isWordChar = (c: string | undefined): boolean => c !== undefined && /[A-Za-z0-9_$]/.test(c)
  let from = 0
  for (;;) {
    const at = content.indexOf(needle, from)
    if (at === -1) return false
    if (!isWordChar(content[at - 1]) && !isWordChar(content[at + needle.length])) return true
    from = at + 1
  }
}

/**
 * Strip line comments so a `present` anchor cannot be satisfied by a comment merely NAMING the
 * needle (card 232e01e2, Cybersec measurement on this file's own re-measure history: the needle
 * also matched inside a comment describing what the code used to do, so editing away only the CODE
 * half of a rule -- the ordinary shape of a re-measure round, see the file header above -- left the
 * anchor green for the wrong reason; a control run that also cleared the comment DID go red, proving
 * the pin had a tooth, just not where it needed one). Keyed off the anchor's own file extension
 * (`.py`/`.sh` -> `#`, everything else -> `//`) rather than scanning for both markers
 * unconditionally, because ACKNOWLEDGED_FORK_ANCHORS spans TS, Python and bash files and stripping
 * `#` inside a TS string (a URL fragment, say) or `//` inside a Python/bash one would silently eat
 * real content neither comment style owns there. Card 26083811 (WhiteHat L1, 405a6da0 gate): .sh was
 * missing from the `#`-comment branch, so a needle left behind in a bash `#` comment (as opposed to
 * removed code) satisfied a `present` anchor exactly the way the card 232e01e2 fix above already
 * closed for `//` -- the three .sh anchors this map carries (limit-monitor.sh,
 * install-prod-tree-guard-hook.sh, update.sh) rest on this branch. Deliberately line-comment-only,
 * not block comments: every needle anchored today sits in a line-commented region (measured against
 * the live anchor files), and a block-comment stripper is real complexity (nesting, a `/*` inside a
 * string) this map does not need yet.
 */
function stripLineComments(content: string, file: string): string {
  const marker = file.endsWith('.py') || file.endsWith('.sh') ? /#.*$/ : /\/\/.*$/
  return content
    .split('\n')
    .map((line) => line.replace(marker, ''))
    .join('\n')
}

/**
 * Pure and injectable (`readFile`) for the same reason classifyConflicts is: the live test reads the
 * real tree, and a classification exercised only there would be untested wherever the tree happens
 * not to trip it. `readFile` returns null for a missing file, which is DRIFT for a 'present' anchor
 * -- a rule resting on a file that is gone is exactly as stale as one resting on deleted code.
 *
 * A `present` anchor matches on the COMMENT-STRIPPED text; an `absent` one stays on the RAW text on
 * purpose (card 232e01e2) -- a statement reverted but left behind as a comment is still a prose
 * claim worth re-deciding, the same reasoning CLAUDE.md's code-quality rule 12 gives for a `present`
 * check one level up: the two directions are not symmetric, so neither can share one code path.
 */
export function classifyForkAnchors(
  anchors: Readonly<Record<string, ForkAnchor>>,
  readFile: (file: string) => string | null
): DriftedForkAnchor[] {
  const drifted: DriftedForkAnchor[] = []
  for (const [file, anchor] of Object.entries(anchors)) {
    const content = readFile(anchor.file)
    const searched =
      content !== null && anchor.expect === 'present' ? stripLineComments(content, anchor.file) : content
    const found = searched !== null && containsAsToken(searched, anchor.needle)
    if ((anchor.expect === 'present') !== found) drifted.push({ file, anchor, found })
  }
  return drifted
}

// Card 1e8111a3. Cybersec measured 8 unwatched-conflict occurrences where the failure message told
// the reader WHAT to do (decide a rule, record it in ACKNOWLEDGED_CONFLICTS/_BLOBS) but not HOW --
// every occurrence required hand-typing the file path and running `git rev-parse` to get the blob
// sha the message already had access to. These two functions build that entry instead of describing
// it, so the failure message becomes paste-and-edit rather than a from-scratch chore.

/** Pull the `<<<<<<<`/`=======`/`>>>>>>>` conflict hunks out of a merged file's raw content, so an
 *  unwatched-conflict message can show both sides without a second git invocation per file. Returns
 *  '' if the content has no conflict markers (e.g. git produced a binary "conflict" it cannot mark
 *  inline) -- the ready-to-paste entry below still works without it. */
export function extractConflictHunks(content: string, maxChars = 2000): string {
  const hunks: string[] = []
  let current: string[] | null = null
  for (const line of content.split('\n')) {
    if (line.startsWith('<<<<<<<')) {
      current = [line]
      continue
    }
    if (current) {
      current.push(line)
      if (line.startsWith('>>>>>>>')) {
        hunks.push(current.join('\n'))
        current = null
      }
    }
  }
  const joined = hunks.join('\n...\n')
  return joined.length > maxChars ? `${joined.slice(0, maxChars)}\n... (truncated)` : joined
}

/** The ACKNOWLEDGED_CONFLICTS + ACKNOWLEDGED_UPSTREAM_BLOBS entry for a brand-new unwatched
 *  conflict, pre-filled with the one value this guard can supply with certainty (the upstream blob
 *  the decision would be read against). The resolution text stays a TODO on purpose -- which side to
 *  keep is human judgement, never derived. */
export function readyToPasteEntry(file: string, upstreamBlob: string | null): string {
  const blobLine = upstreamBlob ?? ABSENT_UPSTREAM_BLOB
  return (
    `  '${file}':\n` +
    `    'TODO -- decide what to keep from each side',\n` +
    `  // ACKNOWLEDGED_UPSTREAM_BLOBS:\n` +
    `  '${file}': '${blobLine}',`
  )
}
