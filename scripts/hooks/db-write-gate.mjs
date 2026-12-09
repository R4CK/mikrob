#!/usr/bin/env node
// PreToolUse gate: agent writes to the dashboard's SECURITY surface
// (APPROVALDBGATE1030), for EVERY agent, the main agent included.
//
// What it denies:
//   1. An SQL write (INSERT / UPDATE / DELETE / REPLACE / DROP / ALTER / CREATE
//      TRIGGER|INDEX ... ON) on a security table of the dashboard database
//      (SECURITY_TABLES in self-pace-gate.mjs: approvals, approval_events,
//      auth_sessions, dashboard_users, device_keys, vault_ssh_keys), whatever
//      program runs it: sqlite3, python -c, node -e, a heredoc, a pipe. Also
//      PRAGMA writable_schema and any write on sqlite_master / sqlite_schema
//      (and the temp aliases): through them a table is renamed, written under
//      the new name and renamed back without its name ever being spelled.
//   2. A FILE-level write of the database (store/claudeclaw.db and its -wal,
//      -shm, -journal): a redirect onto it, cp/mv/tee/dd/rm/ln/... naming it, a
//      sqlite3 dot-command that replaces or runs files, a native Write/Edit.
//   3. A write of this gate's own wiring and of the autonomy levels, in THIS
//      INSTALL: .claude/settings.json, .claude/settings.local.json,
//      scripts/hooks/, scripts/self-pace-gate.mjs, store/extra-hooks.json,
//      store/autonomy-config.json. "This install" is the root this file sits in
//      (scripts/hooks/ -> ../..), never the cwd: the same Edit in a worktree's
//      own copy passes, and every path is compared after realpath (symlinks and
//      ".." resolved, case folded as a case-insensitive volume reads it). An
//      archive extracted or a patch applied with no target directory writes
//      into the cwd: there the cwd is the target.
//
// What still passes: SQL reads (SELECT, sqlite3 -readonly), SQL writes on any
// other table (UPDATE agent_messages in the skills, the daily_logs date fix in
// CLAUDE.md), the kanban tool, reads of the protected files (cat/grep/jq/diff,
// git diff/log/show), running a hook script, and MESSAGE TEXT that merely
// quotes such a command: the data argument of curl -d/--data*, git commit -m/-F,
// gh --body/--title, scripts/agent-msg.sh, the kanban tool's --title. Only that
// argument is dropped, never the segment: `curl -d '...'; sqlite3 ... 'UPDATE
// approvals ...'` is still denied on its second segment.
//
// THE LIMIT, stated (Samu 56076, Dani 56081): this is a TEXT-BASED BRAKE, NOT AN
// OS BOUNDARY. It reads the command text; a program that builds the statement or
// the path at run time (a script file written earlier with the Write tool, a
// string assembled from pieces in an interpreter) passes. The owner-approval
// record is trustworthy only once GROMZODONTES1030 (F1-F3) moves the decision
// to the mxd store, which no agent can forge; this gate does not make the
// approvals table that place.
//
// Engine: scheduleSurfaceDeny in scripts/self-pace-gate.mjs (segments, quoting,
// escape/glob variants, message-data residue), run with `surface: 'security'`.

import { existsSync, readFileSync, realpathSync, statSync } from 'node:fs'
import { homedir } from 'node:os'
import { basename, dirname, join, resolve } from 'node:path'
import { fileURLToPath } from 'node:url'
import { Worker, isMainThread, parentPort, workerData } from 'node:worker_threads'
import {
  commandName,
  cwdAfterSegment,
  dataResidue,
  expandBraces,
  expandHome,
  globMatchesName,
  isReadOnlyFsCommand,
  laterRuns,
  nameForms,
  normalizePathSegments,
  pathKey,
  sameKey,
  scheduleSurfaceDeny,
  scheduleSurfaceVariants,
  shellSegments,
  shellWords,
  splitSegments,
  underKey,
} from '../self-pace-gate.mjs'

// The install this gate guards: scripts/hooks/ -> scripts/ -> root.
export const INSTALL_ROOT = resolve(dirname(fileURLToPath(import.meta.url)), '..', '..')

// The install's own gate wiring and autonomy levels (Dani 56081 point 5, Samu 56090).
export const PROTECTED_INSTALL_PATHS = [
  { rel: '.claude/settings.json' },
  { rel: '.claude/settings.local.json' },
  { rel: 'scripts/hooks', dir: true },
  { rel: 'scripts/self-pace-gate.mjs' },
  { rel: 'store/extra-hooks.json' },
  { rel: 'store/autonomy-config.json' },
  // The sub-agents' sender-role gates (GROMZOGATECONF1030 (c), Samu 59516): only the dashboard writes them, so no
  // agent can widen its own gate for its next restart.
  { rel: 'store/agent-sender-role-gates.json' },
  // The main checkout's git wiring (Samu 56299 2, Dani 56284): its remote, its remote-tracking refs and its hooks. A
  // worktree shares them, so a ref or a URL changed from a worktree is changed for the install's pull as well.
  { rel: '.git/config' },
  { rel: '.git/packed-refs' },
  { rel: '.git/refs/remotes', dir: true },
  { rel: '.git/hooks', dir: true },
  // The user's git config, read by every git on the machine (Samu 56310 2): an url.*.insteadOf there redirects origin.
  { home: '.gitconfig' },
  { home: 'git/config', xdg: true },
]
// The database file, by NAME anywhere (as the Bash rule reads it).
const DB_FILE_NAME_RX = /(?:^|\/)claudeclaw\.db(?:-wal|-shm|-journal)?$/i

const targetCache = new Map()
export function installTargets(root = INSTALL_ROOT) {
  const k = resolve(root)
  if (!targetCache.has(k)) {
    targetCache.set(k, {
      rootKey: pathKey(k),
      list: PROTECTED_INSTALL_PATHS.map((t) => {
        const abs = t.home == null ? resolve(k, t.rel)
          : t.xdg ? resolve(process.env.XDG_CONFIG_HOME || join(homedir(), '.config'), t.home) : resolve(homedir(), t.home)
        const key = pathKey(abs)
        // the lexical and the real spelling, segment by segment, for glob words
        const segs = [normalizePathSegments(abs), normalizePathSegments(key[0])]
        return { ...t, abs, key, segs }
      }),
    })
  }
  return targetCache.get(k)
}

// Which words are resolved at all: anything path-like (a slash, a dotted name,
// a ~), since a symlink under any name can lead into a target (Dani 56096), and
// any word that names a target segment, a glob or an expansion. Inside a
// protected directory every relative word is a candidate.
const PATH_LIKE_RX = /\/|\.\w|^~/
const TARGET_SEGMENT_NAMES = new Set(['settings.json', 'settings.local.json', 'hooks', 'self-pace-gate.mjs',
  'extra-hooks.json', 'autonomy-config.json', 'agent-sender-role-gates.json', '.claude', 'scripts', 'store', '.', '..', '~'])
const GLOB_CHAR_RX = /[*?[{]/
const UNRESOLVED_RX = /\$\{[^}]*\}|\$\(|\$[A-Za-z_]\w*|\$[0-9@*#?$!-]|[`\u0000\u0003]/

// Every path-like word of a text: split on shell and code punctuation, in every
// spelling scheduleSurfaceVariants reads (quotes removed, escapes decoded, string
// concatenation glued). Once with , and {} as separators (code: open('x','w')),
// once without (a brace-expansion word stays whole).
function pathWords(text) {
  const out = new Set()
  const src = String(text ?? '').replace(/\$\{HOME\}|\$HOME(?!\w)/g, homedir())
  for (const v of scheduleSurfaceVariants(src)) {
    for (const t of v.split(/[\s;&|<>()'"`=,:{}]+/)) if (t) out.add(t)
    for (const t of v.split(/[\s;&|<>()'"`=]+/)) if (t) out.add(t)
  }
  return [...out]
}

function isCandidate(word, ctx) {
  if (GLOB_CHAR_RX.test(word) || UNRESOLVED_RX.test(word)) return true
  if (ctx.cwdInsideDir && !word.startsWith('/') && !word.startsWith('~')) return true
  if (PATH_LIKE_RX.test(word)) return true
  const root = basename(ctx.root).toLowerCase()
  return nameForms(word).some((f) => f.split('/').some((s) => TARGET_SEGMENT_NAMES.has(s) || s === root))
}

// Where a word lands relative to the protected paths: 'exact' (the path
// itself), 'under' (inside a protected directory), 'ancestor' (a directory at
// or below the install root that contains a protected path), or null.
// 'unresolved': an expansion this gate cannot resolve, followed by a protected
// path's tail (`$WT/.claude/settings.json`): read as that path (fail closed).
export function classifyWord(word, ctx) {
  const { list, rootKey } = installTargets(ctx.root)
  let w = String(word)
  if (w === '~' || w.startsWith('~/')) w = expandHome(w === '~' ? '~/' : w)
  if (UNRESOLVED_RX.test(w)) {
    const tail = ('/' + w.split(UNRESOLVED_RX).pop()).replace(/\/+/g, '/').replace(/\/$/, '')
    for (const f of nameForms(tail)) {
      for (const t of list) {
        const rel = '/' + (t.rel ?? t.home).toLowerCase()
        if (f.endsWith(rel) || (t.dir && f.includes(rel + '/'))) return 'unresolved'
      }
    }
    return null
  }
  if (GLOB_CHAR_RX.test(w)) {
    const exps = /[{}]/.test(w) ? expandBraces(w, 1024) : [w]
    if (!exps) return 'unresolved' // too many expansions to prove harmless
    let best = null
    for (const e of exps) {
      const abs = e.startsWith('/') ? e : (ctx.cwd ? resolve(ctx.cwd, e) : null)
      if (!abs) continue
      const W = normalizePathSegments(abs)
      for (const t of list) {
        for (const T of t.segs) {
          const n = Math.min(W.length, T.length)
          let ok = true
          for (let i = 0; i < n && ok; i++) ok = nameForms(W[i]).some((f) => globMatchesName(f, T[i]))
          if (!ok) continue
          if (W.length === T.length) return 'exact'
          if (W.length > T.length) { if (t.dir) return 'under'; continue }
          best = 'ancestor'
        }
      }
    }
    return best
  }
  const abs = w.startsWith('/') ? w : (ctx.cwd ? resolve(ctx.cwd, w) : null)
  if (!abs) return null
  const key = pathKey(abs)
  let best = null
  for (const t of list) {
    if (sameKey(key, t.key)) return 'exact'
    if (t.dir && underKey(key, t.key)) return 'under'
    if (underKey(t.key, key) && underKey(key, rootKey)) best = 'ancestor'
  }
  return best
}

function hitsIn(text, ctx) {
  const hits = []
  for (const w of pathWords(text)) {
    if (!isCandidate(w, ctx)) continue
    const c = classifyWord(w, ctx)
    if (c) hits.push({ word: w, kind: c })
  }
  return hits
}

// Commands that only read a file they name (the output redirect is checked apart).
const READERS = new Set(['cat', 'head', 'tail', 'less', 'more', 'grep', 'egrep', 'fgrep', 'rg', 'jq', 'wc', 'ls',
  'stat', 'file', 'shasum', 'sha1sum', 'sha256sum', 'md5', 'md5sum', 'diff', 'cmp', 'echo', 'printf', 'test', '[',
  'readlink', 'realpath', 'basename', 'dirname', 'du', 'pwd', 'cd', 'pushd', 'popd'])
const GIT_READ = new Set(['diff', 'log', 'show', 'status', 'blame', 'ls-files', 'grep', 'rev-parse', 'ls-tree', 'cat-file'])
const INTERPRETERS = new Set(['python', 'python3', 'node', 'bash', 'sh', 'zsh'])
// Commands that change what a DIRECTORY holds: pointed at a directory that
// contains a protected path, they reach it without naming it.
const DIR_CHANGERS = new Set(['rm', 'rmdir', 'mv', 'cp', 'rsync', 'ln', 'install', 'tar', 'bsdtar', 'gtar', 'unzip',
  'cpio', 'patch', 'ditto', '7z', '7za', 'chmod', 'chown', 'chflags', 'find'])

// Programs that write into the CWD when no target directory is named: an
// archive extracted, a patch applied (Dani 56276 2a). The names they create
// come from the archive or the patch, not from the command.
const IMPLICIT_WRITER_RX = /(?:^|[\s;&|(/`"'])(?:tar|bsdtar|gtar|unzip|patch|cpio|7z|7za)(?=\s|$)/
function writesIntoCwd(words, name) {
  const vals = words.map((w) => w.value)
  const named = (...flags) => vals.some((v, i) => flags.some((f) =>
    v === f ? i + 1 < vals.length : v.startsWith(f + '=') || (f.length === 2 && v.startsWith(f) && v.length > 2)))
  if (name === 'tar' || name === 'bsdtar' || name === 'gtar') {
    const extract = vals.slice(1).some((v) => v === '--extract' || v === '--get' || (!v.startsWith('--') && /^-?[A-Za-z]*x/.test(v)))
    return extract && !named('-C', '--directory', '--cd')
  }
  if (name === 'unzip') return !named('-d')
  if (name === 'patch') return !named('-d', '--directory')
  if (name === 'cpio') return vals.slice(1).some((v) => /^-[A-Za-z]*i/.test(v) || v === '--extract') && !named('-D', '--directory')
  if (name === '7z' || name === '7za') return ['x', 'e'].includes(vals[1]) && !vals.some((v) => v.startsWith('-o'))
  return false
}

// GIT (Samu 56294/56299/56310, Dani 56284/56308; measured on a throwaway clone, probes/gitprobe-2b-1030.txt): a
// worktree shares the main checkout's refs and .git/config, so `merge --ff-only origin/<branch>` in the install can take
// a commit any worktree put under refs/remotes/origin; `pull --ff-only origin <branch>` fetches the ref itself and does
// not, unless the remote's address is redirected (url.*.insteadOf from -c, from the GIT_CONFIG_* environment or from the
// user's config). So:
//   - everywhere: no write of refs/remotes/* (update-ref, a refspec onto it, branch -f/-m/-c on an origin name), no
//     write of the remote/hook config keys (any scope), no -c or --config-env with such a key, no GIT_CONFIG_* / GIT_DIR /
//     GIT_WORK_TREE in the command;
//   - in the install's main checkout (the cwd or a -C/--git-dir/--work-tree inside it, an unresolved one counted as
//     inside): only reads, `fetch [origin]` and exactly `pull --ff-only origin <branch>`, plus `checkout -- <paths>` and
//     `restore <paths>` with no ref (they put back the reviewed tree: the host update skill's clean-up step); every
//     other writing subcommand is denied, and so is any -c there.
const GIT_WORD_RX = /(?:^|[\s;&|(/`"'])git(?=\s|$)/
const GIT_ENV_RX = /(?:^|[\s;&|(])(?:export\s+|env\s+)?GIT_(?:CONFIG\w*|DIR|WORK_TREE|COMMON_DIR|INDEX_FILE|OBJECT_DIRECTORY|SSH_COMMAND|SSH|EXEC_PATH|TEMPLATE_DIR|ALTERNATE_OBJECT_DIRECTORIES)=/
const GIT_PROTECTED_KEY_RX = /^(?:remote\..+\.(?:url|pushurl|fetch|pushurl)|core\.hookspath|include\.path|includeif\..+|url\..+\.(?:insteadof|pushinsteadof))$/i
// 'archive' added (card a9417631, F-7): store/agent-skill-drift-sync.sh's _copy_skill_from_git_head
// runs `git -C "$ROOT" archive HEAD -- "$rel" | tar -x ...` against the INSTALL ROOT to read a
// skill's committed shape, not the working tree -- measured as the one real root-cwd caller of a
// git read verb missing here (grepped store/ + scripts/ for every GIT_ROOT_READS-adjacent verb
// against a root-pointed -C; no other caller found for hash-object/commit-tree/read-tree/
// write-tree/update-index/diff-tree, so those stay OUT of this set -- 'archive' only exports a
// tree, it can never write a ref, the index or the working tree, same read-only guarantee as
// every other name already in this set.
const GIT_ROOT_READS = new Set([...['diff', 'log', 'show', 'status', 'blame', 'ls-files', 'grep', 'rev-parse', 'ls-tree', 'cat-file'],
  'rev-list', 'merge-base', 'describe', 'shortlog', 'for-each-ref', 'show-ref', 'name-rev', 'check-ignore', 'count-objects',
  'ls-remote', 'cherry', 'whatchanged', 'version', 'help', 'archive'])
const GIT_FETCH_FLAGS = new Set(['-q', '--quiet', '--prune', '-p'])

// Card 29206a91 round 3 (CYBERED NO-GO 40889 F-3, MikroB DECISION 40891 item 4): `env git ...`
// was the only wrapper gitWords saw through -- `command git`, `time git`, `nohup git` and
// `xargs git ...` all passed `commandName(rest) === 'git'` straight through on the UNSTRIPPED
// word list (commandName(words) looks only at words[0], so a leading wrapper word made it see
// "command"/"time"/"nohup"/"xargs" instead of "git" and return ''), reading as a non-git command
// and skipping the git rule entirely. These are the "simple prefix wrapper" shapes MikroB scoped
// in; `bash -c "git ..."`/`sh -c "git ..."` (a re-parse of a QUOTED argument, not a bare prefix
// word in the same segment) is a documented residual for a follow-up card, not fixed here.
const GIT_WRAPPER_WORDS = new Set(['env', 'command', 'time', 'nohup', 'xargs'])

// The git words of a segment: the words after any leading assignments and wrapper words
// (env/command/time/nohup/xargs, each possibly repeated and each skipping its own flag words),
// or null when it is not git.
function gitWords(words) {
  let i = 0
  for (;;) {
    if (ASSIGN_RX.test(words[i]?.value)) { i++; continue }
    if (GIT_WRAPPER_WORDS.has(words[i]?.value)) {
      i++
      while (i < words.length && (ASSIGN_RX.test(words[i].value) || words[i].value.startsWith('-'))) i++
      continue
    }
    break
  }
  const rest = words.slice(i)
  return commandName(rest) === 'git' ? rest : null
}

// The directory after a segment (cwdAfterSegment), and one thing it cannot see: a cd joined to the next command by ";" or a
// newline, not "&&", that may FAIL. bash then runs the next command in the old directory, so "cd <dir>; git ..." would
// write the install when <dir> is missing (found while measuring Dani 60251's case 4). A target that does not exist now is
// such a cd: the directory after it is unknown, which the git rule takes as the install. With "&&" a failed cd runs
// nothing after it, and an existing directory is taken as reached. A FILE fails a cd too (Dani 60262: "cd <file> ||
// git ..." runs the git only then), so the test is "a directory", not "exists".
function isDirectory(p) {
  try { return statSync(p).isDirectory() } catch { return false }
}

function moveCwd(own, seg, ctx) {
  cwdAfterSegment(own, ctx)
  const first = shellWords(String(own ?? '').trim())?.[0]?.value
  if (ctx.cwd && seg.sep !== '&&' && (first === 'cd' || first === 'pushd') && !isDirectory(ctx.cwd)) ctx.cwd = null
}

// The main checkout this repo dir belongs to: the nearest directory up from it that has a .git entry.
function repoTop(dir) {
  for (let d = resolve(dir); ; d = dirname(d)) {
    if (existsSync(join(d, '.git'))) return d
    if (dirname(d) === d) return null
  }
}

// 'deny', 'allow' (an allowed write in the main checkout: decided, no path rule after it), or null (judge as any other).
export function gitDecision(words, ctx) {
  const { rootKey } = installTargets(ctx.root)
  const inRootDir = (dir) => { const top = dir && repoTop(dir); return !!top && sameKey(pathKey(top), rootKey) }
  let dir = ctx.cwd
  let dirUnknown = !ctx.cwd
  let pointsIn = false
  const configs = []
  let i = 1
  for (; i < words.length && words[i].value.startsWith('-'); i++) {
    const v = words[i].value
    const val = () => (v.includes('=') ? v.slice(v.indexOf('=') + 1) : words[++i]?.value ?? '')
    if (v === '-C') {
      const d = val()
      if (/[$`\u0000]/.test(d) || words[i]?.dollar) dirUnknown = true
      else if (d.startsWith('/') || d === '~' || d.startsWith('~/')) { dir = resolve(expandHome(d === '~' ? '~/' : d)); dirUnknown = false }
      else if (dir) dir = resolve(dir, d)
      else dirUnknown = true
    } else if (v === '-c' || v.startsWith('--config-env')) {
      configs.push(val().split('=')[0])
    } else if (/^--(?:git-dir|work-tree)(?:=|$)/.test(v)) {
      const d = val()
      if (/[$`\u0000]/.test(d) || !(d.startsWith('/') || ctx.cwd)) pointsIn = true
      else if (inRootDir(resolve(ctx.cwd ?? '/', expandHome(d)))) pointsIn = true
    }
  }
  const sub = words[i]?.value ?? ''
  const args = words.slice(i + 1).map((w) => w.value)
  // everywhere
  if (configs.some((k) => GIT_PROTECTED_KEY_RX.test(k))) return 'deny'
  if (args.some((a) => /(?:^|:)\+?refs\/remotes\//.test(a) && (a.includes(':') || sub === 'update-ref' || sub === 'symbolic-ref'))) return 'deny'
  if (sub === 'update-ref' && args.includes('--stdin')) return 'deny'
  if (sub === 'fetch' && args.some((a) => a.startsWith('--refmap'))) return 'deny'
  if (sub === 'branch' && args.some((a) => /^-[A-Za-z]*[fmMcC]|^--(?:force|move|copy)$/.test(a))
    && args.some((a) => /^(?:origin\/|remotes\/|refs\/remotes\/)/.test(a))) return 'deny'
  if (sub === 'config') {
    const plain = args.filter((a) => !a.startsWith('-'))
    const verb = ['set', 'unset', 'get', 'list', 'edit', 'rename-section', 'remove-section'].includes(plain[0]) ? plain.shift() : null
    const reading = verb === 'get' || verb === 'list' || args.some((a) => /^--(?:get|get-all|get-regexp|get-urlmatch|list)$|^-l$/.test(a))
      || (!verb && plain.length === 1 && !args.some((a) => /^--(?:unset|unset-all|add|replace-all|rename-section|remove-section|edit)$|^-e$/.test(a)))
    if (!reading && (verb === 'edit' || args.some((a) => a === '--edit' || a === '-e') || GIT_PROTECTED_KEY_RX.test(plain[0] ?? '')
      || ['rename-section', 'remove-section'].includes(verb ?? '') || args.some((a) => /^--(?:rename|remove)-section$/.test(a)))) return 'deny'
  }
  if (sub === 'remote' && ['set-url', 'rename', 'remove', 'rm', 'set-branches', 'set-head'].includes(args[0] ?? '')) return 'deny'
  if (sub === 'remote' && args[0] === 'add' && args.includes('origin')) return 'deny'
  // the main checkout
  const inRoot = pointsIn || dirUnknown || inRootDir(dir)
  if (!inRoot) return null
  if (configs.length) return 'deny'
  if (GIT_ROOT_READS.has(sub)) return null
  if (sub === 'fetch') return args.every((a) => GIT_FETCH_FLAGS.has(a)) || (args.filter((a) => !GIT_FETCH_FLAGS.has(a)).join(' ') === 'origin') ? 'allow' : 'deny'
  if (sub === 'pull') {
    const rest = args.filter((a) => a !== '-q' && a !== '--quiet')
    return rest.length === 3 && rest[0] === '--ff-only' && rest[1] === 'origin' && /^[A-Za-z0-9._\/-]+$/.test(rest[2]) && !rest[2].startsWith('-') ? 'allow' : 'deny'
  }
  if (sub === 'checkout') {
    const dash = args.indexOf('--')
    return dash >= 0 && dash < args.length - 1 && args.slice(0, dash).every((a) => a === '-q' || a === '--quiet') ? 'allow' : 'deny'
  }
  if (sub === 'restore') {
    return args.some((a) => /^(?:-s|--source)(?:=|$)|^-s./.test(a)) || !args.some((a) => !a.startsWith('-')) ? 'deny' : 'allow'
  }
  // branch / tag: a listing only. A name without a listing option creates one.
  const listing = (flags, listFlags) => {
    const names = args.filter((a) => !a.startsWith('-'))
    return args.filter((a) => a.startsWith('-')).every((a) => flags.test(a)) && (!names.length || args.some((a) => listFlags.test(a)))
  }
  const LIST_ARG = /^(?:-l|--list|--contains|--no-contains|--merged|--no-merged|--points-at)$/
  // A local branch deleted after its worktree is gone (Samu 56807: the fleet could add worktrees but not clean up):
  // allowed, but never a remote-tracking ref (-r, an origin/ or refs/ name) and never the branch the install runs.
  if (sub === 'branch' && args.some((a) => /^-[A-Za-z]*[dD]$|^--delete$/.test(a))) {
    const names = args.filter((a) => !a.startsWith('-'))
    const head = (() => { try { return readFileSync(join(ctx.root, '.git', 'HEAD'), 'utf-8').trim().replace(/^ref: refs\/heads\//, '') } catch { return null } })()
    const bad = !names.length || args.some((a) => /^-[A-Za-z]*r$|^--remotes$/.test(a))
      || names.some((n) => /^(?:origin\/|remotes\/|refs\/)/.test(n) || n === head || /[$`\u0000]/.test(n))
    return bad ? 'deny' : null
  }
  if (sub === 'branch') return listing(/^(?:-a|-r|-v|-vv|-l|--list|--all|--remotes|--show-current|--verbose|--no-color|--color|--contains|--no-contains|--merged|--no-merged|--format=.*|--sort=.*)$/, LIST_ARG) ? null : 'deny'
  if (sub === 'tag') return listing(/^(?:-l|--list|-n\d*|--contains|--no-contains|--points-at|--merged|--no-merged|--sort=.*|--format=.*)$/, LIST_ARG) ? null : 'deny'
  if (sub === 'remote') return args.length === 0 || ['-v', '--verbose', 'show', 'get-url'].includes(args[0]) ? null : 'deny'
  if (sub === 'config') return args.some((a) => /^--(?:get|get-all|get-regexp|get-urlmatch|list)$|^-l$/.test(a)) || ['get', 'list'].includes(args[0]) ? null : 'deny'
  if (sub === 'stash') return ['list', 'show'].includes(args[0]) ? null : 'deny'
  // A worktree is added, moved or removed only OUTSIDE the install (Samu 56807): one inside it would be a second
  // checkout of the tree the install runs.
  if (sub === 'worktree') {
    if (args[0] === 'list' || args[0] === 'prune') return null
    if (!['add', 'remove', 'move'].includes(args[0])) return 'deny'
    const paths = []
    for (let j = 1; j < args.length; j++) {
      if (['-b', '-B', '--reason'].includes(args[j])) { j++; continue }
      if (!args[j].startsWith('-')) paths.push(args[j])
    }
    const where = args[0] === 'add' ? paths.slice(0, 1) : paths
    if (!where.length || where.some((p) => /[$`\u0000]/.test(p))) return 'deny'
    return where.some((p) => underKey(pathKey(resolve(dir ?? ctx.cwd ?? '/', expandHome(p))), rootKey)) ? 'deny' : null
  }
  return 'deny'
}

function gitIsRead(words) {
  let i = 1
  while (i < words.length && words[i].value.startsWith('-')) {
    if (['-C', '--git-dir', '--work-tree'].includes(words[i].value)) i++
    else if (words[i].value === '-c') return false // a config override can name a pager or a hook
    i++
  }
  return GIT_READ.has(words[i]?.value) && !words.some((w) => /^--(?:ext-diff|output)(?:=|$)/.test(w.value))
}

// Round 4 (MikroB decision 41209) added a shape-A carve-out here (gitArgsAreSafeReadOnly /
// segmentIsSafeGitReadOnly): a NAME=$(<safe-looking read-only git call>) segment was treated
// as a safe taint rather than a write. REMOVED (round 6, MikroB decision 41361, binding
// fallback of decision 41270) -- see the comment at the removed call site in
// installFileDeny() for why: the allow-list only inspected words that already started with
// "-", so a tainted variable that expanded to a flag at run time (e.g. --output=<path>) was
// invisible to it, and `git log --output=<path>` writes attacker-chosen text into that file.

// Running a protected script is not writing it: `node <path>`, `python3 <path>`,
// `bash <path>`, or the path as the command word, with the hit as the script.
function isExecOf(words, name, hitWords) {
  if (hitWords.has(words[0]?.value) && !words.slice(1).some((w) => hitWords.has(w.value))) return true
  if (!INTERPRETERS.has(name)) return false
  const script = words.findIndex((w, i) => i > 0 && !w.value.startsWith('-'))
  if (script < 0 || words.slice(1, script).some((w) => /^-[A-Za-z]*[ceE]$/.test(w.value))) return false
  return hitWords.has(words[script].value) && !words.slice(script + 1).some((w) => hitWords.has(w.value))
}

// The live command substitutions of a command line, as their inner text: backticks and $(...)
// outside single quotes, $'...' and the body of a heredoc with a quoted tag (those are literal text). The segment
// parser replaces a substitution by an opaque marker, so a git write inside one never reached the git rule (Dani 56844:
// `git update-ref refs/remotes/...` in backticks passed; measured: a flat $(...) too).
export function liveSubstitutions(cmd) {
  const out = []
  const s = String(cmd ?? '')
  let i = 0
  while (i < s.length) {
    const c = s[i]
    if (c === '\\') { i += 2; continue }
    if (c === "'") { const e = s.indexOf("'", i + 1); i = e < 0 ? s.length : e + 1; continue }
    if (c === '$' && s[i + 1] === "'") {
      let j = i + 2
      while (j < s.length && s[j] !== "'") j += s[j] === '\\' ? 2 : 1
      i = j + 1
      continue
    }
    const here = /^<<-?\s*(['"])([A-Za-z_]\w*)\1/.exec(s.slice(i))
    if (here) {
      const nl = s.indexOf('\n', i)
      const end = nl < 0 ? -1 : s.slice(nl + 1).search(new RegExp(`^[ \\t]*${here[2]}[ \\t]*$`, 'm'))
      i = nl < 0 || end < 0 ? s.length : nl + 1 + end + here[2].length
      continue
    }
    if (c === '`') {
      let j = i + 1
      while (j < s.length && s[j] !== '`') j += s[j] === '\\' ? 2 : 1
      const inner = s.slice(i + 1, j)
      out.push(inner)
      i = j + 1
      continue
    }
    if (c === '$' && s[i + 1] === '(' && s[i + 2] !== '(') {
      let j = i + 2
      let depth = 1
      while (j < s.length && depth > 0) {
        if (s[j] === '\\') { j += 2; continue }
        if (s[j] === "'") { const e = s.indexOf("'", j + 1); j = e < 0 ? s.length : e + 1; continue }
        if (s[j] === '(') depth++
        else if (s[j] === ')') depth--
        j++
      }
      const inner = s.slice(i + 2, j - 1)
      out.push(inner)
      i = j
      continue
    }
    i++
  }
  return out
}

// Every command of a command line whose quoting does not resolve, read roughly: split at the separators, at every
// command substitution's start and end and at every parenthesis (a subshell, a case pattern), the quotes taken off each
// word. Only for the rules that must not be lost there.
const ROUGH_CONTROL = new Set(['do', 'then', 'else', 'elif', 'if', 'while', 'until', '!', '{', 'time'])
function roughCommands(cmd) {
  const out = []
  for (const seg of splitSegments(cmd)) {
    for (const piece of seg.split(/\$\(|`|\(|\)/)) {
      let words = piece.trim().split(/\s+/).filter(Boolean)
        .map((v) => ({ value: v.replace(/^['"]+|['"]+$/g, ''), dollar: v.includes('$') }))
      while (words.length && ROUGH_CONTROL.has(words[0].value)) words = words.slice(1)
      if (words.length) out.push(words)
    }
  }
  return out
}

const ASSIGN_RX = /^([A-Za-z_]\w*)=/

// Round 6 (CYBERSEC NO-GO 44268, F-1/F-2, Peti decision 15534 via MikroB 44270, ABSOLUTELY
// FINAL round): round 5 only read ONE segment of the assignment's shell word -- a single
// leading quote pair, or a bare run up to the first whitespace -- and returned as soon as THAT
// segment ended, so a word bash builds out of more than one adjacent segment was only ever
// checked up to the first segment boundary. A='HEAD --output" (bare + double-quoted tail) read
// as just "HEAD" (stopped at the quote); A='HEAD'' --output' (two single-quoted segments) read
// as just "HEAD" (stopped at the first closing quote); A=HEAD\ --output (bare + an escaped
// space) read as "HEAD\" (the backslash was never treated as an escape, so the real space right
// after it fell outside the matched text). Rewritten to scan the WHOLE word: walk every segment
// (bare run / single-quoted / double-quoted / backslash-escaped char), each ended only by a real
// top-level separator, not by the next segment's opening character, decoding backslash escapes
// (including an escaped space) into the returned text. A `$` or a backtick anywhere in the word,
// bare or inside double quotes, already makes UNSAFE_LITERAL_RX below reject the value, so an
// ANSI-C $'...' tail or a command-substitution tail needs no separate handling here -- it is
// denied through that existing character check, not because this function decodes it correctly.
function readAssignmentRhs(rest) {
  let out = ''
  let i = 0
  while (i < rest.length) {
    const c = rest[i]
    if (/[\s;&|)]/.test(c)) break // real top-level word terminator
    if (c === '\\') {
      if (i + 1 >= rest.length) return null // trailing backslash: cannot vouch for it
      out += rest[i + 1]
      i += 2
      continue
    }
    if (c === "'") {
      const end = rest.indexOf("'", i + 1)
      if (end === -1) return null // unterminated quote: cannot vouch for it
      out += rest.slice(i + 1, end)
      i = end + 1
      continue
    }
    if (c === '"') {
      let j = i + 1
      let seg = ''
      let closed = false
      for (; j < rest.length; j++) {
        if (rest[j] === '\\' && j + 1 < rest.length) { seg += rest[j + 1]; j++; continue }
        if (rest[j] === '"') { closed = true; j++; break }
        seg += rest[j]
      }
      if (!closed) return null // unterminated quote: cannot vouch for it
      out += seg
      i = j
      continue
    }
    out += c
    i += 1
  }
  return out
}
const UNSAFE_LITERAL_RX = /[$`\u0000\s()*?[\]]/

// Round 3 (CYBERSEC NO-GO 44225): the round-2 taint model enumerated binding FORMS (plain
// assign, read, set --) and missed every form it did not list (here-string read, for-in,
// printf -v, mapfile/readarray, +=) -- each a fresh bypass of the same three-line decision.
// Fix-Direction: stop enumerating forms, invert to a structural rule over the WHOLE command
// text: a name is TRUSTED only if EVERY whole-word occurrence of it is a bare reference
// ($NAME / ${NAME} / ${!NAME}) or a plain NAME=<literal> assignment whose literal is
// non-empty, does not start with '-', and contains no $/backtick/the collapsed-substitution
// marker. Any other whole-word occurrence (read NAME, for NAME in, printf -v NAME,
// mapfile/readarray NAME, NAME+=, or a second, unsafe assignment) taints it. Computed once
// over the whole command, up front -- conservative/fail-closed by design: a bad occurrence
// anywhere taints the name even where it is referenced earlier in the text, same trade-off
// already accepted for LOW-1/LOW-2.
function structurallyTaintedNames(cmdText) {
  const candidates = new Set()
  for (const m of cmdText.matchAll(/\$\{?!?([A-Za-z_]\w*)\}?/g)) candidates.add(m[1])
  for (const m of cmdText.matchAll(/(?:^|[\s;&|(])([A-Za-z_]\w*)=/g)) candidates.add(m[1])
  const tainted = new Set()
  for (const name of candidates) {
    const occRx = new RegExp(`(?<!\\w)${name}(?!\\w)`, 'g')
    let m
    let bad = false
    while ((m = occRx.exec(cmdText))) {
      const i = m.index
      const before2 = cmdText.slice(Math.max(0, i - 2), i)
      if (before2.endsWith('$')) continue // $NAME
      if (before2.endsWith('{') && cmdText[i - 2] === '$') {
        if (cmdText[i + name.length] === '}') continue // ${NAME}
        bad = true
        continue
      }
      if (before2.endsWith('!') && cmdText[i - 2] === '{' && cmdText[i - 3] === '$' && cmdText[i + name.length] === '}') continue // ${!NAME}
      if (cmdText[i + name.length] === '=' && cmdText[i + name.length + 1] !== '=') {
        // a plain NAME=<literal> assignment: trusted only if the literal itself is safe
        const rest = cmdText.slice(i + name.length + 1)
        const rhs = readAssignmentRhs(rest)
        if (rhs === null || rhs === '' || rhs.startsWith('-') || UNSAFE_LITERAL_RX.test(rhs)) bad = true
        continue
      }
      bad = true // read NAME, for NAME in, printf -v NAME, mapfile/readarray NAME, NAME+=, declare -n NAME, ...
    }
    if (bad) tainted.add(name)
  }
  return tainted
}

// Round 3 (CYBERSEC NO-GO 44225), the second half of the Fix-Direction: a git word shaped
// like a flag that embeds a run-time expansion is refused regardless of what any variable
// holds -- the gate cannot resolve the expansion, so it cannot vouch for the word's eventual
// value either way (C1: a literal flag with the path split over literal variables; N1-N4:
// the flag text itself built from literal pieces and an expansion). A parameter expansion
// that carries an operator (default/alternate/trim -- not a bare $NAME/${NAME}/${!NAME}
// reference) can inject flag text directly into the command line without even touching a
// tainted name (N10). An ANSI-C-quoted word (N16) is denied the same way regardless of its
// parsed text -- shellWords (self-pace-gate.mjs readWord) does not resolve \xNN hex escapes
// the way a real shell does, so its own `ansi` flag on the word, not a text match, is the
// only thing this gate can trust for that shape.
const DASH_WORD_WITH_EXPANSION_RX = /^-[^\s]*\$/
const COMPLEX_EXPANSION_RX = /\$\{[A-Za-z_]\w*[:#%+-]/

// Round 4 (CYBERSEC NO-GO 44235, third consecutive NO-GO; MikroB bounding decision 44236, option
// (a), FINAL round): round 3 inverted the rule for NAMES but left WORDS judged by what the names
// in them are known to hold -- a word the command never binds to a safe single-word literal
// (unbound-with-a-literal-suffix: U7; an array's first element: A1s; a literal that itself holds
// more than one word, split at runtime by whitespace or a custom IFS: W1/W3; `read`/`mapfile`
// with no explicit name, defaulting to REPLY/MAPFILE: I1s; the shell's own last-argument special
// parameter: I3; a positional parameter: F3) is a fresh bypass of the same decision every time,
// and a literal brace in a git word (E1) skips the word parser (readWord) entirely, landing in
// the rough-command fallback below where no shape rule ran at all.
//
// Fix-Direction (44235 option (a), as bounded by 44236): POSITIVE, not enumerated -- a git word
// that contains any expansion is trusted ONLY if it is exactly one reference ($NAME/${NAME},
// quoted or not: shellWords/readWord already normalizes a quoted and an unquoted reference to the
// same `.value` text, so one regex covers both) or a literal, non-dash PREFIX immediately followed
// by exactly one such reference with NOTHING after it. Any other shape -- a literal SUFFIX after
// the reference (U7), more than one reference concatenated (A1s/W1/W3/I1s), a reference the
// identifier pattern below does not even match ($1, $_  only matches as a plain identifier and is
// explicitly denied by name below, $@, $*) -- fails to match either shape and is refused by that
// alone, independent of what any variable holds.
//
// A name that DOES appear in an allowed shape is additionally required to be the one case this
// gate has always accepted as a residual, bounded risk (LOW-1/LOW-2): EITHER never assigned
// anywhere in the command at all (truly unknown value, unchanged risk -- keeps the 3f5/3h CONTROL
// "an entirely unbound variable reference still passes", L41), OR bound by EXACTLY one plain
// NAME=literal whose literal has no whitespace, parenthesis, glob character or dash (keeps L31,
// L32 -- the very thing round 1 already denies when violated). `tainted` (the round-3 structural
// scan, already computed above) already marks every OTHER binding form -- read NAME, for NAME in,
// printf -v NAME, mapfile/readarray NAME, NAME+=, declare -n NAME, or a second, unsafe assignment
// -- so reusing it here is not a new pass, just a new consumer of the same fact. REPLY, MAPFILE
// and `_` are refused by NAME regardless of any assignment textually present elsewhere in the
// command (I1s, I3): a bare `read`/`mapfile` with no explicit name writes there by default no
// matter what an earlier unrelated `REPLY=...`/`MAPFILE=...` line claims, and `_` is the shell's
// own special parameter, never something a textual NAME=literal scan can vouch for. `$1`..`$9`,
// `$@` and `$*` never match the identifier pattern below at all, so they fall out of BOTH shapes
// on that basis alone (F3) -- no separate name check is needed for them.
const GIT_WORD_REF_ONLY_RX = /^\$\{?([A-Za-z_]\w*)\}?$/
const GIT_WORD_PREFIX_REF_RX = /^([^$]+)\$\{?([A-Za-z_]\w*)\}?$/
const GIT_WORD_SPECIAL_DENY_NAMES = new Set(['REPLY', 'MAPFILE', '_'])
// Round 5 (CYBERSEC NO-GO 44250 item 1): IFS reassigned via `printf -v IFS ...` carries the same
// word-splitting risk as a textual `IFS=` but does not match it textually -- the only variant
// actually reproduced in 44250, so this is the only extra form added, not an open enumeration.
const IFS_ASSIGNED_RX = /(?:^|[\s;&|(])IFS=|\bprintf\s+-v\s+IFS\b/

// true = this word is NOT in either allowed shape, or its referenced name is not one the gate can
// vouch for -- deny the git segment outright, same contract as DASH_WORD_WITH_EXPANSION_RX above.
function gitWordFailsPositiveRule(word, cmdText, tainted, ifsAssignedAnywhere) {
  const v = word.value
  if (!v.includes('$')) return false // no expansion at all: this rule has nothing to say
  const refOnly = GIT_WORD_REF_ONLY_RX.exec(v)
  const prefixRef = refOnly ? null : GIT_WORD_PREFIX_REF_RX.exec(v)
  if (!refOnly && !prefixRef) return true // neither allowed shape (U7, A1s, W1, W3, I1s, F3, ...)
  const name = refOnly ? refOnly[1] : prefixRef[2]
  const prefix = prefixRef ? prefixRef[1] : ''
  if (prefix.startsWith('-')) return true // dash-led prefix: refused regardless of the name
  if (GIT_WORD_SPECIAL_DENY_NAMES.has(name)) return true // REPLY, MAPFILE, _ (I1s, I3)
  if (word.dollar && ifsAssignedAnywhere) return true // an unquoted reference, splittable by IFS (W3)
  if (tainted.has(name)) return true // bound, but not by a single safe plain literal
  const assignCount = [...cmdText.matchAll(new RegExp(`(?:^|[\\s;&|(])${name}=`, 'g'))].length
  return assignCount > 1 // "EXACTLY one" plain NAME=literal, not more
}

// A segment's subshell parentheses: the "(" that open one before its command (after a control word too) and the ")"
// that close one after it, counted, and the command between. The word reader cannot split a parenthesis, and a
// segment it could not split passed unjudged: `(git reset --hard)` went through (Bence 57071). A ")" that is not a
// subshell's (a case pattern's) only ends the cwd of an enclosing subshell early: the stricter reading.
export function subshellParts(own) {
  let body = own
  let opens = 0
  for (let m; (m = /^(?:(?:do|then|else|elif|if|while|until|!|\{)\s+|\(\s*)/.exec(body));) {
    if (m[0].startsWith('(')) opens++
    body = body.slice(m[0].length)
  }
  // A trailing ")" that CLOSES a `$(...)`/`` `...` `` substitution inside `body`
  // (e.g. `do n=$(git ... 2>/dev/null)`) is not a subshell-closing paren at all, even with
  // opens=0 (no subshell was opened for THIS segment). An unconditional strip eats that
  // character anyway, corrupting `body` one character short of balanced for every
  // do/then/else/elif/if/while/until/!/{-prefixed segment whose last word ends in a command
  // substitution -- this is what made the round-4 (shape A) read-only-git-in-substitution
  // carve-out unreachable for the `while read ...; do n=$(git ... ); ...; done` shape.
  // `skeleton` mirrors `body` 1:1 except every substitution's span (parens included) is
  // blanked out, so the strip-loop's regex only ever matches a BARE closing paren -- one
  // actually left over from an earlier/outer subshell -- never one that belongs to a
  // substitution opened within this same body.
  let skeleton = substitutionSkeleton(body)
  let closes = 0
  for (let m; (m = /(?<!\\)\s*\)$/.exec(skeleton));) {
    closes++
    body = body.slice(0, m.index)
    skeleton = skeleton.slice(0, m.index)
  }
  return { opens, body: body.trim(), closes }
}

// Same char-by-char scan as liveSubstitutions, but FILLS each matched span with
// same-length 'X' instead of extracting it, so a position-based check (e.g. "does the
// string end in a bare, unmatched paren?") can tell a substitution's own closing
// character apart from a bare one, without losing the original length/positions.
function substitutionSkeleton(s) {
  const s2 = String(s ?? '')
  let i = 0
  let out = ''
  while (i < s2.length) {
    const c = s2[i]
    if (c === '\\') { out += 'X'.repeat(Math.min(2, s2.length - i)); i += 2; continue }
    if (c === "'") {
      const e = s2.indexOf("'", i + 1)
      const end = e < 0 ? s2.length : e + 1
      out += 'X'.repeat(end - i); i = end; continue
    }
    if (c === '$' && s2[i + 1] === "'") {
      let j = i + 2
      while (j < s2.length && s2[j] !== "'") j += s2[j] === '\\' ? 2 : 1
      j = Math.min(j + 1, s2.length)
      out += 'X'.repeat(j - i); i = j; continue
    }
    if (c === '`') {
      let j = i + 1
      while (j < s2.length && s2[j] !== '`') j += s2[j] === '\\' ? 2 : 1
      j = Math.min(j + 1, s2.length)
      out += 'X'.repeat(j - i); i = j; continue
    }
    if (c === '$' && s2[i + 1] === '(' && s2[i + 2] !== '(') {
      let j = i + 2
      let depth = 1
      while (j < s2.length && depth > 0) {
        if (s2[j] === '\\') { j += 2; continue }
        if (s2[j] === "'") { const e = s2.indexOf("'", j + 1); j = e < 0 ? s2.length : e + 1; continue }
        if (s2[j] === '(') depth++
        else if (s2[j] === ')') depth--
        j++
      }
      out += 'X'.repeat(j - i); i = j; continue
    }
    out += c; i++
  }
  return out
}

const SCRIPT_RUN_INTERPRETERS = new Set(['python3', 'bash', 'node', 'sh'])
const LITERAL_ARG_RX = /[$`]/

// Round 4 (MikroB decision 41209, shape B), hardened in round 5 delta (CYBERSEC NO-GO 41272
// F-2, cybersec2 NO-GO 41267 F-4b): 'allow'/'deny' when the WHOLE command is exactly
// NAME=<absolute literal path>; <interpreter> $NAME/<literal relative path> [literal args], NAME
// mentioned nowhere else -- null (no decision, fall through to the normal per-segment judging)
// for anything else. No variable resolution needed: the assignment's own RHS is checked literal,
// absolute, single-token and `..`-free, the interpreter word is checked literal, and then the
// SECOND SEGMENT'S OWN TEXT -- not just the joined script path -- is resolved (NAME replaced by
// its literal value) and classified by the SAME hitsIn/classifyWord rule the bare, literal
// spelling of this command would get. Round 4's own version only ever looked at the joined
// path; any further argument naming a protected file passed unexamined.
function narrowScriptRunDecision(segs, ctx) {
  if (segs.length !== 2) return null
  const [seg1, seg2] = segs
  if (seg1.bodies.length || seg2.bodies.length) return null
  if (subshellParts(seg1.own).opens || subshellParts(seg2.own).opens) return null
  const w1 = shellWords(seg1.own)
  if (!w1 || w1.length !== 1 || w1.redirects.length || w1.hasInputRedirect) return null
  const am = ASSIGN_RX.exec(w1[0].value)
  if (!am) return null
  const name = am[1]
  const rhs = w1[0].value.slice(am[0].length)
  if (!rhs.startsWith('/') || UNRESOLVED_RX.test(rhs) || GLOB_CHAR_RX.test(rhs)
    || /\s/.test(rhs) || rhs.split('/').includes('..')) return null
  const w2 = shellWords(seg2.own)
  if (!w2 || w2.length < 2 || w2.redirects.length) return null
  if (!SCRIPT_RUN_INTERPRETERS.has(w2[0].value)) return null
  const argRx = new RegExp(`^\\$\\{?${name}\\}?/([^$\`*?\\[{]+)$`)
  const am2 = argRx.exec(w2[1].value)
  if (!am2 || am2[1].split('/').includes('..')) return null
  if (w2.slice(2).some((w) => LITERAL_ARG_RX.test(w.value))) return null
  const resolvedRx = new RegExp(`\\$\\{${name}\\}|\\$${name}(?!\\w)`, 'g')
  const resolved = seg2.own.replace(resolvedRx, rhs)
  if (hitsIn(resolved, ctx).some((h) => h.kind !== 'ancestor')) return 'deny'
  const rw = shellWords(resolved)
  if (!rw) return 'deny'
  return rw.slice(1).some((w) => ['exact', 'under', 'unresolved'].includes(classifyWord(w.value, ctx))) ? 'deny' : 'allow'
}

// Bash: does the command write a protected install path? true = deny.
export function installFileDeny(command, opts = {}) {
  const cmd = String(command ?? '')
  const ctx0 = { root: opts.root ?? INSTALL_ROOT, cwd: opts.cwd ? resolve(String(opts.cwd)) : null }
  const insideDir = (cwd) => !!cwd && installTargets(ctx0.root).list.some((t) => t.dir && underKey(pathKey(cwd), t.key))
  const ctx = { ...ctx0, cwdInsideDir: insideDir(ctx0.cwd) }
  // fast path: nothing in any spelling of the whole command reaches a target,
  // and no program in it writes into the cwd on its own
  if (!hitsIn(cmd, ctx).length && !IMPLICIT_WRITER_RX.test(cmd) && !GIT_WORD_RX.test(cmd)) return false
  // the git environment that redirects a remote or points git at another repo or work tree, anywhere in a git command
  if (GIT_WORD_RX.test(cmd) && GIT_ENV_RX.test(cmd)) return 'git'
  // the cwd is the install root, a directory on the way to a protected path, or
  // inside a protected directory: an implicit writer there reaches it
  const { list, rootKey } = installTargets(ctx.root)
  const cwdReaches = (cwd) => {
    if (!cwd) return false
    const key = pathKey(cwd)
    return underKey(key, rootKey) && list.some((t) => underKey(t.key, key) || (t.dir && underKey(key, t.key)))
  }
  // A flat $(...) naming a protected path is kept as written (not replaced by an
  // opaque marker), so its segment fails to parse below and is denied.
  const segs = shellSegments(cmd, { surface: 'security', projectRoot: ctx.root, keepSubst: (inner) => hitsIn(inner, ctx).length > 0 })
  // A git write or an implicit cwd writer inside a live command substitution: the segments below see only a marker
  // in its place.
  for (const inner of liveSubstitutions(cmd)) {
    for (const words of roughCommands(inner)) {
      const git = gitWords(words)
      if (git && gitDecision(git, ctx) === 'deny') return 'git'
      if (writesIntoCwd(words, commandName(words)) && cwdReaches(ctx.cwd)) return true
    }
  }
  // An unresolved quoting whose only mention is a directory on the way to a protected path, the install root itself
  // most often (`cd <root>; ... "$(cd $d; git remote get-url origin)"`, Marveen 57083). Holds when the rest, read
  // roughly with its cd followed, names no protected path from the cwd each command runs in, and no substitution's own
  // text names one (ancestor too) from any of those cwds. A cd that cannot be followed outside a substitution: no.
  // The git rule and the implicit writer rule run from the followed cwd too, every command of a substitution from each
  // of those cwds (Dani 57368: measured from the caller's cwd, `cd <root>; tar -xf ...; echo "$(date $y)"` passed).
  const writes = (words, cw) => {
    const git = gitWords(words)
    return (git && gitDecision(git, cw) === 'deny') || (writesIntoCwd(words, commandName(words)) && cwdReaches(cw.cwd))
  }
  const ancestorOnlyHolds = (text) => {
    const subs = liveSubstitutions(text)
    let outer = text
    for (const s of subs) outer = outer.split('$(' + s + ')').join(' ').split('`' + s + '`').join(' ')
    const c = { ...ctx }
    const cwds = [c.cwd]
    // Every command is measured from EVERY cwd the reading has passed, the caller's included: the rough reading follows
    // each cd unconditionally (one in a subshell, or after || / &&, may not run, Dani 57400), so a cd followed wrongly
    // can only make it stricter.
    for (const words of roughCommands(outer)) {
      c.cwdInsideDir = insideDir(c.cwd)
      const line = words.map((w) => w.value).join(' ')
      for (const cwd of cwds) {
        const at = { ...ctx, cwd, cwdInsideDir: insideDir(cwd) }
        if (hitsIn(line, at).some((h) => h.kind !== 'ancestor') || writes(words, at)) return false
      }
      if (!['cd', 'pushd', 'popd'].includes(words[0].value)) continue
      cwdAfterSegment(line, c)
      if (!c.cwd) return false
      if (!cwds.includes(c.cwd)) cwds.push(c.cwd)
    }
    return !subs.some((s) => cwds.some((cwd) => {
      const at = { ...ctx, cwd, cwdInsideDir: insideDir(cwd) }
      return hitsIn(s, at).length || roughCommands(s).some((words) => writes(words, at))
    }))
  }
  if (!segs) {
    // The quoting does not resolve: a command substitution with quotes or an expansion inside, most often a plain reader
    // (`echo "$(git log -1 --format='%ad' $c)"`, Dani 56794). A protected path anywhere in it: fail closed. Otherwise
    // the git and the implicit-writer rules still run on a rough reading of every command in it, so a write hidden in
    // a substitution is not lost.
    const hits = hitsIn(cmd, ctx)
    if (hits.some((h) => h.kind !== 'ancestor') || (hits.length && !ancestorOnlyHolds(cmd))) return true
    for (const words of roughCommands(cmd)) {
      const git = gitWords(words)
      if (git && gitDecision(git, ctx) === 'deny') return 'git'
      if (writesIntoCwd(words, commandName(words)) && cwdReaches(ctx.cwd)) return true
    }
    return false
  }
  // Round 4 (MikroB decision 41209, shape B): the one script-run shape that needs no variable
  // tracking at all -- exactly NAME=<absolute literal path>; <python3|bash|node|sh>
  // $NAME/<literal relative path> [literal args], NAME mentioned nowhere else in the command
  // line. Checked once, on the whole command, before the per-segment loop below (which stays
  // develop's conservative deny for anything this does not match structurally).
  const narrowScript = narrowScriptRunDecision(segs, ctx)
  if (narrowScript === 'allow') return false
  if (narrowScript === 'deny') return true
  const tainted = new Set()
  // Round 3 (CYBERSEC NO-GO 44225): pre-populate from the whole-command structural scan
  // (see structurallyTaintedNames above) before any per-segment, in-order taint logic runs --
  // this is the inverted allowlist, not an addition to the round-2 enumeration below.
  for (const n of structurallyTaintedNames(cmd)) tainted.add(n)
  // Card 8883261b CYBERSEC NO-GO 44211 (F-1 fix-direction): varValues resolves a plain
  // NAME=OTHERNAME assignment (no `$`) so an indirect `${!N}` expansion can be traced back to a
  // tainted name even though N itself holds only a literal identifier string, never a path or a
  // flag. positionalTainted is a single flag, not per-index: `set -- ...` rewrites every
  // positional parameter at once and this gate has no way to know which index later carries
  // which value, so once it has been seen, EVERY `$1`.."$9"/`$@`/`$*` reference is treated as
  // tainted for the rest of the command -- conservative (fail-closed), matching the Fix-Direction.
  const varValues = new Map()
  let positionalTainted = false
  // A subshell's cd ends with it: the cwd before its "(" comes back after its ")".
  const cwdStack = []
  let closing = 0
  for (const seg of segs) {
    for (; closing > 0; closing--) if (cwdStack.length) ctx.cwd = cwdStack.pop()
    const sub = subshellParts(seg.own)
    for (let k = 0; k < sub.opens; k++) cwdStack.push(ctx.cwd)
    closing = sub.closes
    const own = sub.body
    const view = { ...seg, own, text: [own, ...seg.bodies].join('\n') }
    ctx.cwdInsideDir = insideDir(ctx.cwd)
    const rawHits = hitsIn(view.text, ctx)
    // Card 8883261b (F-1): beyond the direct name match, a tainted name reached through an
    // indirect `${!N}` expansion (N itself a plain, untainted identifier whose STORED value names
    // a tainted variable), or through any positional parameter once `set --` has been seen
    // anywhere earlier in the command (positionalTainted), also counts as "uses tainted" --
    // computed from the state as it stood BEFORE this segment's own assignments (added below),
    // same ordering the plain name-match already relied on.
    const indirectTainted = [...own.matchAll(/\$\{!([A-Za-z_]\w*)\}/g)]
      .some((m) => { const target = varValues.get(m[1]); return target !== undefined && tainted.has(target) })
    const usesTainted = indirectTainted
      || (positionalTainted && /\$\{?[1-9@*](?!\w)/.test(own))
      || [...tainted].some((n) => new RegExp(`\\$\\{?${n}(?!\\w)`).test(own))
    const words = shellWords(own)
    // A segment the word reader still cannot split (a case pattern, an arithmetic group): its git commands are read
    // roughly, so they reach the git rule.
    if (!words) {
      for (const rough of roughCommands(own)) {
        const g = gitWords(rough)
        if (g && gitDecision(g, ctx) === 'deny') return 'git'
        // Round 4 (CYBERSEC NO-GO 44235, E1): a literal, unescaped brace in a git word is exactly
        // what made shellWords/readWord refuse to parse this segment in the first place (readWord
        // returns null on a bare `{`/`}` outside of a `${...}` expansion) -- brace expansion can
        // turn that one textual word into SEVERAL argv words at run time, one of which may be the
        // dangerous flag while the word as written looks harmless. Refused outright, same as the
        // properly-parsed path's gitWordFailsPositiveRule.
        if (g && g.some((w) => /[{}]/.test(w.value))) return 'git'
        // Round 4 (F3): the SAME positive word-shape rule, for a git call the rough reader finds
        // (e.g. inside a `name() { ... }` function body, which readWord cannot split at all --
        // the braces are stripped by ROUGH_CONTROL before gitWords ever sees them, so without this
        // the shape rule above never runs for this path). roughCommands' words carry {value,
        // dollar} only (no .ansi), which is exactly the shape gitWordFailsPositiveRule needs.
        if (g && g.some((w) => gitWordFailsPositiveRule(w, cmd, tainted, IFS_ASSIGNED_RX.test(cmd)))) return 'git'
      }
      // Round 4 (MikroB decision 41209) added a shape-A carve-out here: `own` fails to parse
      // because a kept-raw substitution mentions a protected/ancestor path, and if the whole
      // segment was nothing but `NAME=$(<safe read-only git call>)` it was treated as a safe
      // taint, not a write. REMOVED (round 6, MikroB decision 41361, binding fallback of
      // decision 41270): CYBERSEC NO-GO 41362 / cybersec2 NO-GO 41353 both proved the allow-list
      // gitArgsAreSafeReadOnly() used only inspects words that already START with "-" -- a
      // tainted variable that EXPANDS to a flag (e.g. F=--output=<protected path>; git log $F)
      // passes untouched, and git log --output writes attacker-chosen commit text into the
      // named file. The fix is this deletion, not another allow-list patch: an unparseable
      // segment now falls through to the existing conservative rules below (deny), exactly as
      // on develop before round 4.
    }
    const name = words ? commandName(words) : ''
    // Card 8883261b CYBERSEC NO-GO 44211 (F-1): widen WHEN a name gets tainted, unconditionally,
    // BEFORE the `!rawHits.length && !usesTainted` short-circuit below -- the original gate only
    // ever added to `tainted` inside a block that short-circuit made unreachable unless the
    // segment's own text already named a protected path (F-1's root cause exactly: A=--output=
    // never got tainted, because that assignment names no protected path by itself). Covers:
    //   - a flag-like or non-literal RHS (starts with '-', or contains a `$`/backtick/the
    //     \u0000-fenced NONCONTENT_MARKER a collapsed command substitution leaves behind) --
    //     V1 (A=--output=), V2 (F=--output), V6 (F from an echo substitution), V7 (export F=...);
    //   - `NAME=OTHERNAME` (no `$`): not tainted itself, but its literal VALUE is remembered
    //     (varValues) so a later `${!NAME}` indirect expansion (V9) can be traced to OTHERNAME;
    //   - `read NAME [NAME...]` (V5, a here-string or any other stdin): read's value is never a
    //     literal this gate can see, so every named variable is tainted unconditionally;
    //   - `set -- ...`: flips positionalTainted (V4), read by usesTainted above.
    if (words && words.length) {
      const isAssignSeg = words.every((w) => ASSIGN_RX.test(w.value)) || /^(?:export|local|declare|readonly|typeset)$/.test(words[0].value)
      if (isAssignSeg) {
        // Round 3 (CYBERSEC NO-GO 44225, C2d): `declare -n NAME=OTHER` textually looks like
        // a plain, safe NAME=<literal-identifier> assignment to the structural scan above --
        // but it declares NAME a nameref, so $NAME dereferences OTHER's value at run time.
        // Tainted unconditionally, regardless of the RHS text.
        const isNameref = words.some((w) => w.value === '-n')
        for (const w of words) {
          const m = ASSIGN_RX.exec(w.value)
          if (!m) continue
          if (isNameref) { tainted.add(m[1]); continue }
          const rhs = w.value.slice(m[0].length)
          if (rhs === '' || rhs.startsWith('-') || /[$`\u0000]/.test(rhs)) tainted.add(m[1])
          else if (/^[A-Za-z_]\w*$/.test(rhs)) varValues.set(m[1], rhs)
        }
      } else if (name === 'read') {
        for (const w of words.slice(1)) {
          if (w.value.startsWith('-')) continue
          if (/^[A-Za-z_]\w*$/.test(w.value)) tainted.add(w.value)
        }
      } else if (name === 'set' && words.some((w) => w.value === '--')) {
        positionalTainted = true
      }
    }
    const git = words && gitWords(words)
    if (git) {
      // Round 3 (CYBERSEC NO-GO 44225): refused BEFORE the rawHits/usesTainted skip below,
      // whatever any variable holds (see DASH_WORD_WITH_EXPANSION_RX / COMPLEX_EXPANSION_RX
      // comment above) -- C1, N1-N4, N10, N16.
      if (git.some((w) => w.ansi || DASH_WORD_WITH_EXPANSION_RX.test(w.value) || COMPLEX_EXPANSION_RX.test(w.value))) return 'git'
      // Round 4 (CYBERSEC NO-GO 44235, MikroB 44236): the positive word-shape rule, same
      // "refused before the rawHits/usesTainted skip, whatever any variable holds" contract as
      // the round-3 checks just above.
      if (git.some((w) => gitWordFailsPositiveRule(w, cmd, tainted, IFS_ASSIGNED_RX.test(cmd)))) return 'git'
      const g = gitDecision(git, ctx)
      if (g === 'deny') return 'git'
      if (g === 'allow') continue
    }
    if (!rawHits.length && !usesTainted) {
      if (words && words.length && writesIntoCwd(words, name) && cwdReaches(ctx.cwd)) return true
      moveCwd(own, seg, ctx)
      continue
    }
    if (!words || !words.length) return true
    // an output redirect onto a protected path (or onto a word built at run time)
    for (const r of words.redirects) {
      if (r.value === '/dev/null') continue
      if (['exact', 'under', 'unresolved'].includes(classifyWord(r.value, ctx))) return true
      if (usesTainted && /\$/.test(r.value)) return true
    }
    // a heredoc body that names a protected path, written to a file that the same command then runs or feeds (a
    // script); a message or comment file that only mentions the path passes (Marveen 56653)
    const fileTargets = words.redirects.map((t) => t.value).filter((v) => v !== '/dev/null')
    if (seg.bodies.length && seg.bodies.some((b) => hitsIn(b, ctx).length) && laterRuns(segs, segs.indexOf(seg), fileTargets)) return true
    // an assignment carries the path to a later word (`F=<path>; cp x $F`): the
    // name is tainted, and a later segment that uses it is judged as naming it
    if (words.every((w) => ASSIGN_RX.test(w.value)) || /^(?:export|local|declare|readonly|typeset)$/.test(words[0].value)) {
      for (const w of words) { const m = ASSIGN_RX.exec(w.value); if (m) tainted.add(m[1]) }
      continue
    }
    const hits = hitsIn(dataResidue(view, words, name, { surface: 'security' }), ctx)
    if (!hits.length && !usesTainted) { moveCwd(own, seg, ctx); continue } // only message data names it
    if (READERS.has(name) || isReadOnlyFsCommand(words, name)) {
      // ...but not as the file list of a pipe into a program that acts on it (xargs rm)
      const next = segs[segs.indexOf(seg) + 1]
      if ((seg.sep === '|' || seg.sep === '|&') && next) {
        const nw = shellWords(next.own)
        const nn = nw ? commandName(nw) : ''
        if (!nw || !(READERS.has(nn) || isReadOnlyFsCommand(nw, nn))) return true
      }
      moveCwd(own, seg, ctx)
      continue
    }
    // usesTainted: a variable set earlier in the command carries the git words here. gitIsRead
    // only inspects each word's LITERAL text for --output/--ext-diff/--output= -- a tainted word
    // (e.g. $F resolving to --output=<protected path> at run time) never matches that regex, so
    // without this guard a dangerous flag hidden in a variable read as a plain revision argument
    // and the segment passed as a safe read (late finding, cybersec2 msg 30512, CYBERSEC NO-GO
    // 44201; the command-substitution form of this same bypass was already closed in round 6,
    // see 3f2 above -- this is the bare, non-substitution shape that round 6 missed).
    if (name === 'git' && !usesTainted && gitIsRead(words)) continue
    const hitWords = new Set(hits.map((h) => h.word))
    if (!usesTainted && isExecOf(words, name, hitWords)) continue
    if (!usesTainted && hits.every((h) => h.kind === 'ancestor') && !DIR_CHANGERS.has(name)) continue
    return true
  }
  // (A path inside a $(...) is not lost to the parser: keepSubst above keeps
  // that substitution as written, and its segment then fails to parse.)
  return false
}

// Native file tools: the target, resolved against the payload cwd.
export function fileToolDeny(toolInput, opts = {}) {
  const raw = String(toolInput?.file_path ?? toolInput?.notebook_path ?? '')
  if (!raw) return null
  if (nameForms(raw).some((f) => DB_FILE_NAME_RX.test(f))) return 'db'
  const ctx = { root: opts.root ?? INSTALL_ROOT, cwd: opts.cwd ? resolve(String(opts.cwd)) : process.cwd() }
  const c = classifyWord(raw, ctx)
  return c === 'exact' || c === 'under' || c === 'unresolved' ? 'install-file' : null
}

function decide(toolName, toolInput, opts = {}) {
  const name = String(toolName ?? '')
  if (name === 'Write' || name === 'Edit' || name === 'MultiEdit' || name === 'NotebookEdit') {
    const r = fileToolDeny(toolInput, opts)
    return r ? { deny: true, reason: r } : { deny: false }
  }
  if (name === 'Bash') {
    const command = String(toolInput?.command ?? '')
    if (scheduleSurfaceDeny(command, { surface: 'security', projectRoot: opts.root ?? INSTALL_ROOT })) return { deny: true, reason: 'db' }
    const file = installFileDeny(command, opts)
    if (file) return { deny: true, reason: file === 'git' ? 'git' : 'install-file' }
  }
  return { deny: false }
}

// Pure decision; an exception inside it is a DENY.
export function gateDecision(toolName, toolInput, opts = {}) {
  try {
    return decide(toolName, toolInput, opts)
  } catch (err) {
    return { deny: true, error: String(err?.stack ?? err) }
  }
}

const LIMIT_MSG =
  ' (Ez szoveg-alapu fek, NEM OS-hatar: egy elore megirt szkriptfajl atmegy rajta. A jovahagyas ' +
  'hitelessege a GROMZODONTES1030 F1-F3 utan az mxd-taron mulik, nem ezen a kapun.)'

export const DB_GATE_MSG =
  'Biztonsagi DB-iras TILTOTT (APPROVALDBGATE1030, minden ugynokre, a fo ugynokre is). NEM irhatod a ' +
  'dashboard adatbazisanak biztonsagi tablait (approvals, approval_events, auth_sessions, dashboard_users, ' +
  'device_keys, vault_ssh_keys) semmilyen programmal (sqlite3, python, node, heredoc), es NEM irhatod fajl ' +
  'szinten a store/claudeclaw.db-t (-wal/-shm/-journal is: cp/mv/tee/>/rm/ln, sqlite3 .restore/.read/.backup), ' +
  'es NEM hasznalhatod a PRAGMA writable_schema-t, sem a sqlite_master/sqlite_schema irasat. ' +
  'Jovahagyast a dashboard API-n kerj es hasznalj fel (/api/approvals). Olvasni szabad (SELECT, sqlite3 -readonly), ' +
  'mas tablat irni is (agent_messages, daily_logs). Egy $(...) behelyettesitesben allo sqlite3-at (idezojellel benne) ' +
  'viszont a kapu nem olvassa, es tiltja: futtasd a sqlite3-at kulon parancskent, behelyettesites nelkul (a kimenetet ' +
  'fajlba vagy kiirva; Samu 60400). Masolat a DB-rol: sqlite3 -readonly <db> "VACUUM INTO \'/tmp/x.db\'". ' +
  'Ha egy uzenet vagy kanban-szoveg idez ilyen parancsot: curl -d / git commit -m / a kanban-eszkoz --title atmegy; ' +
  'egy fajlba irt szoveg is atmegy, KIVEVE ha ugyanaz a parancs utana futtatja vagy a sqlite3-ba tolja ' +
  '(az egy SQL-szkript).' + LIMIT_MSG

export const INSTALL_FILE_GATE_MSG =
  'Telepitesi kapu-fajl irasa TILTOTT (APPROVALDBGATE1030, minden ugynokre, a fo ugynokre is). NEM irhatod a ' +
  'futo telepites .claude/settings.json, .claude/settings.local.json, scripts/hooks/, scripts/self-pace-gate.mjs, ' +
  'store/extra-hooks.json, store/autonomy-config.json es store/agent-sender-role-gates.json fajljat (Write/Edit, cp/mv/tee/>/sed -i/python, symlinken ' +
  'vagy ..-on at sem; tar -x/unzip/patch/cpio/7z celkonyvtar nelkul a telepites gyokereben vagy a scripts/-ben sem). ' +
  'Egy git worktree SAJAT masolata szabad: ott fejlessz, es PR-ral kerul a telepitesbe. ' +
  'Olvasni szabad (cat/grep/jq/diff, git diff/log/show), egy hook-szkriptet KOZVETLENUL futtatni is ' +
  '(python3 scripts/hooks/x.py); egy masik szkriptnek vagy ertelmezonek ARGUMENTUMKENT adott vedett ut viszont tilt, ' +
  'mert az irhat bele. Valtoztatas a gazda jovahagyasaval a fo ugynokon at. Ha egy feloldatlan valtozo utan vedett ' +
  'ut-veg all ($X/.claude/settings.json), azt nem tudom ellenorizni, ezert tiltom: kifejezett ut kell. Ha a parancs ' +
  'idezese nem bonthato fel (idezojeles parancs-behelyettesites) ES vedett utat emlit, tiltom. Egy fajlba irt szoveg, ' +
  'ami csak EMLITI a vedett utat (uzenet, komment), atmegy; az nem, amit ugyanaz a parancs utana futtat (egy szkript). ' +
  'Elrontott telepites helyreallitasa: docs/db-write-gate.md, "Vesz-helyreallitas" szakasz.' + LIMIT_MSG

// The rescue path is named in the text (Samu 56320 2): the owner's own terminal, or an approval request for it.
export const RESCUE_DOC = 'docs/db-write-gate.md'
export const GIT_GATE_MSG =
  'Git-iras a telepitesben TILTOTT (APPROVALDBGATE1030, minden ugynokre, a fo ugynokre is). A futo telepites fo ' +
  'checkoutjaban (cwd vagy -C) csak olvaso git mehet, plusz pontosan "git fetch [origin]", "git pull --ff-only origin <ag>", ' +
  'es a "git checkout -- <utak>" / "git restore <utak>" ref nelkul. Tiltott ott: merge (--ff-only origin/<ag> is: egy ' +
  'worktree-bol atirt refbol huzna), reset (origin/-lal is), checkout <ag>, switch, rebase, cherry-pick, apply, am, stash, ' +
  'clean, restore --source, pull nem-origin forrasbol, es barmilyen -c. Mindenhol tiltott: a refs/remotes/* irasa ' +
  '(update-ref, refspec, branch -f origin-nevvel), a remote.*.url/pushurl/fetch, core.hooksPath, include.path, includeIf.*, ' +
  'url.*.insteadOf config-irasa (--global/--system is), es a GIT_CONFIG_*/GIT_DIR/GIT_WORK_TREE kornyezeti valtozo. ' +
  'Fejleszteni worktree-ben kell: egy SAJAT, a telepitesen KIVULI worktree-ben minden git mehet (checkout, fetch, teszt), ' +
  'de a celt LITERALIS abszolut uttal add meg: "git -C /Users/marvin/<worktree> ..." vagy "cd /Users/marvin/<worktree> && git ..." ' +
  '(&&-vel). Valtozo ("-C $W") vagy $(...) eseten a kapu a celt nem ismeri, es a telepitesnek veszi; ugyanigy egy ' +
  ';-vel lancolt cd utan, ha a mappa most nem letezik (bukott cd utan a git a telepitesben futna; APPROVALDBGATE1030, Dani 60251). ' +
  'Elrontott prod fa helyreallitasa: ' + RESCUE_DOC + ', "Vesz-helyreallitas" szakasz ' +
  '(a gazda sajat terminaljaban, vagy jovahagyas-keressel a pontos paranccsal).' + LIMIT_MSG

function allow() { process.exit(0) }

function deny(reason) {
  process.stdout.write(JSON.stringify({
    hookSpecificOutput: {
      hookEventName: 'PreToolUse',
      permissionDecision: 'deny',
      permissionDecisionReason: reason,
    },
  }))
  process.exit(0)
}

function isInvokedDirectly() {
  try {
    const self = realpathSync(fileURLToPath(import.meta.url))
    const entry = process.argv[1] ? realpathSync(process.argv[1]) : ''
    return self === entry
  } catch {
    return false
  }
}

// The hook entry, as self-pace-gate's: the decision runs in a worker with a
// deadline, and a throw, a hang or a missing verdict is a DENY (exit 1 or a
// harness timeout would read as "allow"). Stdin that is not JSON allows: it
// comes from the harness, not from the agent.
const DECISION_DEADLINE_MS = Math.min(5000, Math.max(100, Number(process.env.DB_WRITE_GATE_DEADLINE_MS) || 5000))

const FAIL_CLOSED_MSG = (why) => 'DB-iro kapu: belso hiba vagy idotullepes a vizsgalat kozben ' +
  `(${String(why).slice(0, 200)}). Fail-closed: a hivas nem vizsgalhato, ezert TILTVA.` + LIMIT_MSG

function decideInWorker(toolName, toolInput, opts = {}) {
  return new Promise((resolvePromise, reject) => {
    const w = new Worker(new URL(import.meta.url), {
      workerData: { dbWriteGateWorker: true, toolName, toolInput, opts },
    })
    const timer = setTimeout(() => {
      w.terminate()
      reject(new Error(`decision exceeded ${DECISION_DEADLINE_MS} ms`))
    }, DECISION_DEADLINE_MS)
    w.once('message', (m) => {
      clearTimeout(timer)
      w.terminate()
      if (m?.ok === true && typeof m.deny === 'boolean') resolvePromise(m)
      else reject(new Error(m?.error ?? 'malformed verdict from the decision worker'))
    })
    w.once('error', (e) => { clearTimeout(timer); reject(e) })
    w.once('exit', (code) => { clearTimeout(timer); reject(new Error(`decision worker exited ${code} without a verdict`)) })
  })
}

if (!isMainThread && workerData?.dbWriteGateWorker) {
  try {
    const verdict = gateDecision(workerData.toolName, workerData.toolInput, workerData.opts ?? {})
    parentPort.postMessage({ ok: true, deny: verdict.deny === true, reason: verdict.reason, error: verdict.error })
  } catch (err) {
    parentPort.postMessage({ ok: false, error: String(err?.stack ?? err) })
  }
} else if (isMainThread && isInvokedDirectly()) {
  process.on('uncaughtException', (err) => deny(FAIL_CLOSED_MSG(err?.message ?? err)))
  process.on('unhandledRejection', (err) => deny(FAIL_CLOSED_MSG(err?.message ?? err)))
  let payload
  try {
    payload = JSON.parse(readFileSync(0, 'utf-8'))
  } catch {
    allow()
  }
  try {
    const verdict = await decideInWorker(payload?.tool_name, payload?.tool_input, { cwd: payload?.cwd })
    if (verdict.error) deny(FAIL_CLOSED_MSG(verdict.error.split('\n')[0]))
    if (verdict.deny) deny(verdict.reason === 'git' ? GIT_GATE_MSG : verdict.reason === 'install-file' ? INSTALL_FILE_GATE_MSG : DB_GATE_MSG)
    allow()
  } catch (err) {
    deny(FAIL_CLOSED_MSG(err?.message ?? err))
  }
}
