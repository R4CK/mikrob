import Database from 'better-sqlite3'
import { isForceActor } from './kanban-force-actors.js'
import { join } from 'node:path'
import { existsSync, mkdirSync, readFileSync, renameSync, chmodSync, openSync, closeSync, statSync } from 'node:fs'
import { STORE_DIR, DB_FILENAME, ALLOWED_CHAT_ID, APP_TZ, MAIN_AGENT_ID, EMBED_URL, EMBED_MODEL, EMBED_DIMS } from './config.js'
import { isSearchStopword } from './memory-search-stopwords.js'
import { getEffectiveSettingValue } from './settings-store.js'
import { logger } from './logger.js'
import { TOOL_TIMEOUTS } from './tool-timeouts.js'
import { AGENT_MESSAGES_DDL, AGENT_MESSAGES_ALTER_COLUMNS, BOT_LOOP_PAIRS_DDL } from './schema/agent-messages-ddl.js'
import { isQuietMessageClass } from './web/message-wake.js'
import { isForbiddenAssignee, isInvalidAssigneeShape, FORBIDDEN_ASSIGNEE_MESSAGE, INVALID_ASSIGNEE_TYPE_MESSAGE } from './web/kanban-assignee-guard.js'
import { isGeneratedCommentAuthor } from './web/kanban-landed-guard.js'
import {
  MARKER_SOURCE,
  NODE_CARD,
  NODE_FILE,
  NODE_SHA,
  REL_GATE_SHA,
  REL_TOUCHES_FILE,
  parseQualifiedPath,
  cardEdges,
  commentEdges,
  dedupeEdges,
  edgeKey,
  type RelationEdge,
  type RelationSourceCard,
} from './kanban-relations.js'
import { triggerLikeClause } from './homoglyph.js'
import type { LiveKanban } from './web/heartbeat-kanban-verify.js'
import { compareDeliveryOrder, deliveryRankSql } from './delivery-order.js'
import { toBudapestTs, type TsRange } from './date-range.js'

let db: Database.Database
// The path the CURRENT handle was opened on (null for ':memory:'). Kept so
// size reporting measures the database actually being served, not a
// re-derived default path that an override would silently diverge from.
let openedDbPath: string | null = null

// Lock the DB file and its sidecars (WAL, SHM, rollback journal) down to
// owner-only. better-sqlite3 opens the main file with the process umask
// (typically 0o644), which leaves a TOCTOU window where any other local
// process -- malicious npm postinstall, rogue shell script, unrelated
// tool running under the operator's UID -- can open() it for read BEFORE
// we narrow the mode. The narrowed chmod would not revoke an already-
// opened fd. Defense in depth:
//   (1) Pre-create the main DB file via openSync('wx', 0o600) so better-
//       sqlite3 inherits the tight mode on fresh installs and the race
//       window is closed entirely.
//   (2) After Database() + PRAGMA wal, chmod the sidecars (WAL/SHM/
//       journal) -- they were created during the pragma call at umask.
//       This path also fixes older installs whose files sit at 0o644.
function tightenDbPermissions(dbPath: string): void {
  const sidecars = [dbPath, `${dbPath}-wal`, `${dbPath}-shm`, `${dbPath}-journal`]
  for (const path of sidecars) {
    if (!existsSync(path)) continue
    try { chmodSync(path, 0o600) } catch (err) {
      logger.warn({ err, path }, 'Failed to tighten DB file permissions')
    }
  }
}

// The claim lock's schema -- three columns on kanban_cards and the
// triggers that release a claim. Exported (and handed the connection) so the
// failure path can be tested on a handle whose ALTER fails.
//
// Columns: NULL claimed_by = unclaimed; a claim whose claim_expires_at is in the
// past is treated as unclaimed by every reader and writer (TTL, so a crashed
// agent cannot hold a card forever). Each column is added only when PRAGMA
// table_info says it is missing (the conversation_log pattern), so the ALTER
// never fails "normally" and a REAL failure (disk, lock, corrupt schema) is not
// mistaken for "already exists": it is logged at error level. The triggers
// reference NEW.claimed_by, so they are created ONLY when all three columns are
// present -- a trigger over a missing column would break every later status
// UPDATE on the board, a far worse outcome than a claim API that answers 500.
//
// Triggers (every writer: API, dashboard drag, raw SQL). A claim is released when
//   - the card is done or archived (the work is over);
//   - the card moves INTO waiting or testing (the documented handoff: a blocked
//     agent reassigns the card and sets waiting; a review close sets testing --
//     the next agent must be able to claim it, not get 409 for up to the TTL);
//   - the assignee actually changes to someone other than the holder (a
//     handoff by reassignment).
// Kept on: in_progress <-> in_progress, renewals, sort reorders, and a whole-card
// PUT that echoes the same assignee/status back. The inner UPDATEs touch only
// the claim columns, so they cannot re-fire these or the updated_at triggers.
export const KANBAN_CLAIM_COLUMNS = ['claimed_by TEXT', 'claimed_at INTEGER', 'claim_expires_at INTEGER'] as const

export function ensureKanbanClaimSchema(d: Database.Database): boolean {
  // ONE immediate transaction for the whole step: two processes starting on the
  // same file (dashboard + a script) otherwise interleave DROP, DROP, CREATE,
  // CREATE and the second CREATE fails with "trigger ... already exists", taking
  // that startup down; the column check-then-ALTER races the same way. The
  // transaction also closes the window in which a card write would find no
  // release trigger in place.
  return d.transaction((): boolean => ensureKanbanClaimSchemaStep(d)).immediate()
}

function ensureKanbanClaimSchemaStep(d: Database.Database): boolean {
  const present = () => new Set(
    (d.prepare('PRAGMA table_info(kanban_cards)').all() as { name: string }[]).map((c) => c.name),
  )
  const have = present()
  for (const col of KANBAN_CLAIM_COLUMNS) {
    const name = col.split(' ')[0]
    if (have.has(name)) continue
    try {
      d.exec(`ALTER TABLE kanban_cards ADD COLUMN ${col}`)
    } catch (err) {
      logger.error({ err, column: name }, 'kanban_cards claim-column migration FAILED -- claim lock disabled')
    }
  }
  const after = present()
  const missing = KANBAN_CLAIM_COLUMNS.map((c) => c.split(' ')[0]).filter((n) => !after.has(n))
  if (missing.length > 0) {
    logger.error({ missing }, 'kanban_cards claim columns missing -- claim release triggers NOT created')
    return false
  }
  const clear = 'UPDATE kanban_cards SET claimed_by = NULL, claimed_at = NULL, claim_expires_at = NULL WHERE id = NEW.id;'
  // DROP + CREATE (not IF NOT EXISTS alone) so a changed definition reaches a DB
  // that already carries an older one.
  d.exec('DROP TRIGGER IF EXISTS kanban_cards_claim_clears_on_status')
  d.exec(`
    CREATE TRIGGER kanban_cards_claim_clears_on_status
    AFTER UPDATE OF status, archived_at ON kanban_cards
    FOR EACH ROW WHEN NEW.claimed_by IS NOT NULL AND (
      NEW.status = 'done'
      OR NEW.archived_at IS NOT NULL
      OR (NEW.status != OLD.status AND NEW.status IN ('waiting', 'testing'))
    )
    BEGIN
      ${clear}
    END
  `)
  d.exec('DROP TRIGGER IF EXISTS kanban_cards_claim_clears_on_reassign')
  d.exec(`
    CREATE TRIGGER kanban_cards_claim_clears_on_reassign
    AFTER UPDATE OF assignee ON kanban_cards
    FOR EACH ROW WHEN NEW.claimed_by IS NOT NULL
      AND lower(COALESCE(NEW.assignee, '')) != lower(COALESCE(OLD.assignee, ''))
      AND lower(COALESCE(NEW.assignee, '')) != lower(NEW.claimed_by)
    BEGIN
      ${clear}
    END
  `)
  return true
}

// Parsed-embedding cache for vectorSearch. vectorSearch used to SELECT * every embedded
// memory and JSON.parse each vector (~16 KB of JSON text) on EVERY call, synchronously:
// on a store with ~8400 vectors that held the event loop for 0.8-2.2 s per call, and
// memory recall runs it on every inbound message. The parsed vectors live
// here, keyed by memory id and fingerprinted by octet_length(embedding), which SQLite
// reads from the record header without loading the value. Every in-process write of an
// embedding also drops its entry (forgetCachedEmbedding), and initDatabase() and
// clearMemoryCache() empty the cache. A tool that rewrites vectors from OUTSIDE this
// process is caught by the fingerprint in the normal case (a different vector almost
// always has a different JSON byte length) and in every case by a restart. Declared
// above initDatabase so no code path can reach it inside its temporal dead zone.
// vec: the stored text parsed to an array of plain numbers (the normal case).
// Otherwise vec is null and `parsed` holds whatever JSON.parse returned, or `failed`
// says it threw; such a row is scored by the old code verbatim (see vectorSearch).
type CachedEmbedding = { len: number; vec: Float64Array | null; parsed: unknown; failed: boolean; normSq: number }
const embeddingCache = new Map<number, CachedEmbedding>()
const EMBEDDING_CACHE_MAX = 200_000
// What the embedding_model column records: the model, plus the truncation
// when EMBED_DIMS is set, so a change of either one marks old vectors as
// another model's (excluded from search, re-embedded by the backfill).
// Read at call time, not at import: many tests mock config.js without the
// EMBED_* settings, and a module-level read fails their import.
function embedIdentity(): string {
  return EMBED_DIMS > 0 ? `${EMBED_MODEL}@${EMBED_DIMS}` : EMBED_MODEL
}
export function forgetCachedEmbedding(id: number | bigint): void { embeddingCache.delete(Number(id)) }
/** Exposed for tests only. */
export function getEmbeddingCacheSize(): number { return embeddingCache.size }

// dbPathOverride is for tests: pass ':memory:' (or a temp file path) to open an
// isolated database instead of the real store/claudeclaw.db. ':memory:' has no
// path to chmod, so the file-precreate (openSync 'wx') and tightenDbPermissions
// steps are skipped for it. A real on-disk override path (e.g. a /tmp temp file)
// STILL gets pre-create + tighten -- this lets the permission tests exercise the
// tightening logic on a throwaway file instead of touching the prod DB. The
// STORE_DIR mkdir stays prod-only; a temp-file override owns its own directory.
// Card 595c8f7c F-1: narrows the card_landings card_mode ALTER TABLE migration's catch to the one
// expected failure (the column already exists on an install that ran this migration before),
// exported so the rethrow branch is testable without needing to fabricate a real sqlite error.
export function isDuplicateColumnError(err: unknown): boolean {
  return err instanceof Error && /duplicate column name/i.test(err.message)
}

export function initDatabase(dbPathOverride?: string): void {
  embeddingCache.clear() // ids are per database: a re-init (tests, ':memory:') must not reuse vectors
  const useOverride = dbPathOverride !== undefined
  const isMemory = dbPathOverride === ':memory:'
  if (!useOverride) mkdirSync(STORE_DIR, { recursive: true })
  // Idempotent re-init: close a previous handle before opening a new one
  // so repeated calls (tests, hot-reload, recovery paths) do not leak
  // the old better-sqlite3 fd.
  if (db) {
    try { db.close() } catch { /* already closed */ }
  }
  const dbPath = useOverride ? dbPathOverride! : join(STORE_DIR, DB_FILENAME)
  // Step 1: close the TOCTOU window on fresh installs. openSync with 'wx'
  // + 0o600 creates the file ONLY if it doesn't exist and sets the strict
  // mode atomically. better-sqlite3 then opens the existing file rather
  // than creating one at the default umask. Skipped only for ':memory:'.
  if (!isMemory && !existsSync(dbPath)) {
    try {
      closeSync(openSync(dbPath, 'wx', 0o600))
    } catch (err) {
      const code = (err as NodeJS.ErrnoException)?.code
      // EEXIST: a concurrent startup won the race and created it. The
      // tightenDbPermissions call below will correct its mode.
      if (code !== 'EEXIST') {
        logger.warn({ err, dbPath }, 'Pre-create of DB file failed, continuing; mode will be tightened post-open')
      }
    }
  }
  try {
    db = new Database(dbPath)
  } catch (err) {
    // Native binding missing/broken (card 5b06720f): a foreign package manager (pnpm/yarn) run in
    // the shared checkout can silently move better-sqlite3's compiled binding aside, and the raw
    // error here is a generic "Could not locate the bindings file" with no hint at the real cause
    // -- the process then crash-loops on boot with no actionable message. Speak the fix instead.
    const msg = err instanceof Error ? err.message : String(err)
    if (/bindings file|Cannot find module.*better_sqlite3|invalid ELF header/i.test(msg)) {
      throw new Error(
        `better-sqlite3 native binding missing or broken (${msg}). This usually means node_modules ` +
          `was written by a non-npm package manager (pnpm/yarn) or is stale -- run 'npm ci' in the ` +
          `repo root and retry.`,
        { cause: err },
      )
    }
    throw err
  }
  openedDbPath = isMemory ? null : dbPath
  db.pragma('journal_mode = WAL')
  // Performance pragmas: safe with WAL, applied after journal_mode is set.
  // cache_size: negative value = kibibytes; -65536 → 64 MB page cache.
  // mmap_size: memory-mapped I/O in bytes; 256 MB. Skipped for :memory: (no file to map).
  // synchronous = NORMAL: safe under WAL (only full-fsync skipped, not the WAL checkpoint).
  db.pragma('cache_size = -65536')
  if (!isMemory) db.pragma('mmap_size = 268435456')
  db.pragma('synchronous = NORMAL')
  if (!isMemory) tightenDbPermissions(dbPath)

  db.exec(`
    CREATE TABLE IF NOT EXISTS sessions (
      chat_id TEXT PRIMARY KEY,
      session_id TEXT NOT NULL,
      updated_at INTEGER NOT NULL,
      message_count INTEGER NOT NULL DEFAULT 0
    )
  `)

  // Migráció: message_count oszlop hozzáadása meglévő DB-hez
  try {
    db.exec('ALTER TABLE sessions ADD COLUMN message_count INTEGER NOT NULL DEFAULT 0')
  } catch {
    // már létezik, rendben
  }

  db.exec(`
    CREATE TABLE IF NOT EXISTS memories (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      topic_key TEXT,
      content TEXT NOT NULL,
      sector TEXT NOT NULL CHECK(sector IN ('semantic','episodic')),
      salience REAL NOT NULL DEFAULT 1.0,
      created_at INTEGER NOT NULL,
      accessed_at INTEGER NOT NULL
    )
  `)

  db.exec(`
    CREATE VIRTUAL TABLE IF NOT EXISTS memories_fts USING fts5(
      content,
      content='memories',
      content_rowid='id'
    )
  `)

  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_ai AFTER INSERT ON memories BEGIN
      INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
    END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_ad AFTER DELETE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.id, old.content);
    END
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS memories_au AFTER UPDATE ON memories BEGIN
      INSERT INTO memories_fts(memories_fts, rowid, content) VALUES('delete', old.id, old.content);
      INSERT INTO memories_fts(rowid, content) VALUES (new.id, new.content);
    END
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_tasks (
      id TEXT PRIMARY KEY,
      chat_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      schedule TEXT NOT NULL,
      next_run INTEGER NOT NULL,
      last_run INTEGER,
      last_result TEXT,
      status TEXT NOT NULL DEFAULT 'active' CHECK(status IN ('active','paused')),
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tasks_status_next ON scheduled_tasks(status, next_run)`)

  // --- Local-LLM work queue (card defcc189) ---
  //
  // WHY A QUEUE. Local-LLM offload is currently SYNCHRONOUS and ONE-SHOT: an agent blocks 15-70s
  // waiting for the 7B, and a card only gets a local draft at the dispatch instant. Measured over
  // 740 calls, 87% were that single dispatch shot. Blocking is what caps the volume -- every call
  // costs the agent time it could spend on its own online work, so agents avoid making them.
  //
  // The queue makes offload ASYNC and REPEATABLE: any source (dispatch, an agent mid-task, MikroB's
  // periodic reconciliation) inserts a row and returns immediately; a single worker drains it behind
  // the existing GPU flock. `status` is the whole state machine, and `started_at`/`finished_at`
  // bound each phase so a crashed worker's rows are recoverable (see reclaimStaleRunning).
  //
  // ADDITIVE ONLY: the synchronous local-llm.sh / local-llm-rag.sh paths keep working unchanged.
  db.exec(`
    CREATE TABLE IF NOT EXISTS local_llm_queue (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      card_id TEXT,
      task_type TEXT,
      template TEXT,
      prompt TEXT NOT NULL,
      context TEXT,
      priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','done','failed','escalated')),
      source TEXT NOT NULL DEFAULT 'agent',
      attempts INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      started_at INTEGER,
      finished_at INTEGER,
      result TEXT,
      error TEXT
    )
  `)
  // The worker's hot query is "oldest pending, highest priority first"; the status+created_at index
  // serves both that and the per-status dashboard counts.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_llmq_status_created ON local_llm_queue(status, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_llmq_agent ON local_llm_queue(agent, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_llmq_card ON local_llm_queue(card_id)`)
  // Migration: add 'escalated' to local_llm_queue's status CHECK constraint (card 03fca184). SQLite
  // can't ALTER a CHECK constraint, so recreate the table when the current schema doesn't yet
  // include it -- same pattern as the kanban_cards 'testing'-status migration above. Idempotent on
  // fresh DBs (CREATE TABLE above already includes 'escalated' for those).
  try {
    const llmqSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='local_llm_queue'").get() as { sql: string } | undefined
    if (llmqSchema?.sql && !llmqSchema.sql.includes("'escalated'")) {
      db.exec(`
        CREATE TABLE local_llm_queue_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          agent TEXT NOT NULL,
          card_id TEXT,
          task_type TEXT,
          template TEXT,
          prompt TEXT NOT NULL,
          context TEXT,
          priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
          status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','running','done','failed','escalated')),
          source TEXT NOT NULL DEFAULT 'agent',
          attempts INTEGER NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          started_at INTEGER,
          finished_at INTEGER,
          result TEXT,
          error TEXT
        );
        INSERT INTO local_llm_queue_new
          SELECT id, agent, card_id, task_type, template, prompt, context, priority, status,
                 source, attempts, created_at, started_at, finished_at, result, error
          FROM local_llm_queue;
        DROP TABLE local_llm_queue;
        ALTER TABLE local_llm_queue_new RENAME TO local_llm_queue;
      `)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_llmq_status_created ON local_llm_queue(status, created_at)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_llmq_agent ON local_llm_queue(agent, created_at)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_llmq_card ON local_llm_queue(card_id)`)
    }
  } catch (err) {
    logger.warn({ err }, 'local_llm_queue escalated-status migration failed -- continuing')
  }

  // --- Kanban ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_cards (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      test_steps TEXT,
      status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','testing','waiting','done')),
      assignee TEXT,
      priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
      project TEXT,
      due_date INTEGER,
      sort_order REAL NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      archived_at INTEGER
    )
  `)
  // Migration: add project column to kanban_cards for installs created
  // before #89 (whose CREATE TABLE IF NOT EXISTS ran without `project`
  // and is a no-op on the next boot). Without this, createKanbanCard
  // and updateKanbanCard fail with `table kanban_cards has no column
  // named project` and no card can be saved.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN project TEXT')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN parent_id TEXT REFERENCES kanban_cards(id)')
  } catch {
    // column already exists
  }
  db.exec('CREATE INDEX IF NOT EXISTS idx_kanban_parent ON kanban_cards(parent_id)')
  // Migration: add dispatched_at to kanban_cards (kanban -> agent dispatch
  // once-only guard). Older installs created the table without it.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN dispatched_at INTEGER')
  } catch {
    // column already exists
  }
  // Migration: add 'testing' status to kanban_cards CHECK constraint.
  // SQLite can't ALTER a CHECK constraint, so we recreate the table when the
  // current schema doesn't yet include 'testing'. Idempotent on fresh DBs.
  try {
    const kcSchema = db.prepare("SELECT sql FROM sqlite_master WHERE type='table' AND name='kanban_cards'").get() as { sql: string } | undefined
    if (kcSchema?.sql && !kcSchema.sql.includes("'testing'")) {
      db.exec(`
        CREATE TABLE kanban_cards_new (
          id TEXT PRIMARY KEY,
          title TEXT NOT NULL,
          description TEXT,
          status TEXT NOT NULL DEFAULT 'planned' CHECK(status IN ('planned','in_progress','testing','waiting','done')),
          assignee TEXT,
          priority TEXT NOT NULL DEFAULT 'normal' CHECK(priority IN ('low','normal','high','urgent')),
          project TEXT,
          due_date INTEGER,
          sort_order REAL NOT NULL DEFAULT 0,
          created_at INTEGER NOT NULL,
          updated_at INTEGER NOT NULL,
          archived_at INTEGER,
          parent_id TEXT REFERENCES kanban_cards_new(id),
          dispatched_at INTEGER
        );
        INSERT INTO kanban_cards_new
          SELECT id, title, description, status, assignee, priority, project, due_date,
                 sort_order, created_at, updated_at, archived_at, parent_id, dispatched_at
          FROM kanban_cards;
        DROP TABLE kanban_cards;
        ALTER TABLE kanban_cards_new RENAME TO kanban_cards;
      `)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_parent ON kanban_cards(parent_id)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_status ON kanban_cards(status, archived_at)`)
    }
  } catch (err) {
    logger.warn({ err }, 'kanban_cards testing-status migration failed -- continuing')
  }
  // Kanban project summaries: a small, separate table for the one thing that
  // cannot be derived from kanban_cards -- the human-written project
  // description. Everything else the project-overview page needs (card
  // counts, last activity, who is on it) is computed live from kanban_cards
  // by GROUP BY project (see listKanbanProjectSummaries), so there is exactly
  // one source of truth for card state and the two tables can never drift out
  // of sync. `project` is the same free-text string already stored on
  // kanban_cards.project (no surrogate id, no foreign key -- a project can
  // exist here before any card is tagged with it, or vice versa).
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_projects (
      project TEXT PRIMARY KEY,
      description TEXT,
      description_updated_at INTEGER,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)

  // Migration: add test_steps to kanban_cards (card 8fe51afd -- the testing
  // instructions get a field of their own instead of living in the comment
  // thread). Placed AFTER the testing-status rebuild above on purpose: that
  // rebuild copies an explicit column list, so a column added before it would
  // be dropped again on the very installs that still need it.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN test_steps TEXT')
  } catch {
    // column already exists
  }
  // Migration: planned start of the work, for the timeline view. Without it a
  // bar ran from created_at, so a step planned for next week drew as if it had
  // started the day it was filed. Must stay AFTER the testing migration above:
  // that one recreates the table from a fixed column list, so a column added
  // before it would be dropped again on an old database.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN start_date INTEGER')
  } catch {
    // column already exists
  }
  // Migration: row version for the PUT's lost-update check (see writeKanbanCard).
  // Not updated_at: that is seconds-granular, so two writers inside the same
  // second read the same value and the check would pass -- exactly the case it
  // exists for. NOT NULL DEFAULT 0 gives every existing row a defined value, so
  // there is no "version unknown" state to guess at. Same AFTER-the-rebuild rule
  // as the two columns above.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN version INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }
  // Claim lock columns + release triggers. Run AFTER the
  // 'testing' table rebuild above on purpose: that rebuild copies an explicit
  // column list, so a column added before it would be dropped on an old DB.
  ensureKanbanClaimSchema(db)
  // Migration: done_evidence -- what an agent says it checked when it closed
  // the card (test run, PR link, file read back). Same placement rule as
  // test_steps above: after the testing-status rebuild.
  try {
    db.exec('ALTER TABLE kanban_cards ADD COLUMN done_evidence TEXT')
  } catch {
    // column already exists
  }
  // Migration: add agent_id, category, auto_generated columns to memories
  try {
    db.exec("ALTER TABLE memories ADD COLUMN agent_id TEXT NOT NULL DEFAULT 'marveen'")
  } catch {
    // column already exists
  }
  try {
    db.exec("ALTER TABLE memories ADD COLUMN category TEXT NOT NULL DEFAULT 'general' CHECK(category IN ('user_pref','project','feedback','learning','shared','general'))")
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE memories ADD COLUMN auto_generated INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }

  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent ON memories(agent_id, category)`)
  // The date filter of GET /api/memories (card f90928e3) is a range on
  // created_at inside one agent's rows: this index makes it a range scan.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent_created ON memories(agent_id, created_at)`)
  // Every agent's list also carries the shared rows (`agent_id = ? OR category
  // = 'shared'`). SQLite can serve an OR from indexes only when BOTH sides have
  // one, so without this the dated listing is a full scan.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_category_created ON memories(category, created_at)`)

  // --- Conversation-continuity ledger (deterministic; P0 2026-06-02) ---
  // A durable ROLLING TRANSCRIPT of every channel turn -- inbound user messages
  // AND outbound replies -- per agent_id + chat_id. On a respawn (a fresh
  // --channels session with no memory of the live conversation) the SessionStart
  // replay hook injects the last ~20 turns of context PLUS highlights the open
  // question (the most recent inbound with no later outbound), so the fresh
  // session continues exactly where the connection dropped -- ZERO agent
  // discretion. Generic across all three channel agents (marveen/dia/erno-ba);
  // agent_id is derived from the session cwd so each session only sees its own
  // chat. Written by the settings.json hooks (UserPromptSubmit capture +
  // PostToolUse outbound). UNIQUE(...) makes inbound capture idempotent; outbound
  // rows carry message_id=NULL so they are never deduped against each other.
  db.exec(`
    CREATE TABLE IF NOT EXISTS conversation_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      chat_id TEXT NOT NULL,
      direction TEXT NOT NULL CHECK(direction IN ('in','out')),
      message_id TEXT,
      text TEXT,
      ts TEXT,
      created_at INTEGER NOT NULL,
      attachment_kind TEXT,
      attachment_file_id TEXT,
      reply_to_message_id TEXT,
      UNIQUE(agent_id, chat_id, direction, message_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_convlog_agent ON conversation_log(agent_id, created_at)`)
  // Pure-created_at index for the daily retention prune -- idx_convlog_agent is
  // (agent_id, created_at), so its leading column makes it useless for an
  // agent-agnostic `WHERE created_at < ?` sweep.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_convlog_created ON conversation_log(created_at)`)
  // Migration for pre-existing DBs: transcript-less voice/video_note inbounds
  // keep their attachment identity so a respawned session can still download
  // and transcribe them; reply_to_message_id lets an inbound quote be
  // retraced after the fact (df3b48a7); source names the channel (PROVIDERVAK908,
  // it was missing here, so a DB only this path created had no source column);
  // sender_id / sender_name / sender_role say who sent an inbound and in what
  // role (LEDGERROLELABEL1104). Mirrors _MIGRATION_COLUMNS in
  // scripts/hooks/ledger_lib.py, locked by conversation-ledger-schema.test.ts.
  for (const col of ['attachment_kind', 'attachment_file_id', 'reply_to_message_id', 'source', 'sender_id', 'sender_name', 'sender_role']) {
    const cols = db.prepare("PRAGMA table_info(conversation_log)").all() as { name: string }[]
    if (!cols.some(c => c.name === col)) {
      db.exec(`ALTER TABLE conversation_log ADD COLUMN ${col} TEXT`)
    }
  }

  // --- Fleet PR-throughput ledger (PRLEDGER907) ----------------------------
  // One row per CLOSED pull request across the owner's repos; the collector
  // (scripts/pr-ledger-collect.mjs) upserts daily and re-derives is_live,
  // because a release retroactively makes earlier develop merges live. The
  // schema is defined in TWO places on purpose (same dual-writer contract as
  // conversation_log / ledger_lib.py): the collector may run standalone before
  // the dashboard ever migrated. Kept in sync by pr-ledger-schema.test.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pr_ledger (
      repo TEXT NOT NULL,
      number INTEGER NOT NULL,
      closed_date TEXT NOT NULL,
      base_branch TEXT NOT NULL,
      author TEXT,
      additions INTEGER,
      deletions INTEGER,
      files INTEGER,
      state TEXT NOT NULL,
      title TEXT,
      is_live INTEGER NOT NULL DEFAULT 0,
      live_since TEXT,
      measured_at INTEGER NOT NULL,
      UNIQUE(repo, number)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pr_ledger_date ON pr_ledger(closed_date)`)

  // Migration: hot/warm/cold/shared tier system with an enforced CHECK.
  // Rebuilds the table whenever its current schema doesn't include the
  // canonical CHECK -- covers both the legacy ('user_pref'...) and the
  // post-refactor-no-check states, and is idempotent on fresh DBs.
  try {
    const current = db.prepare("SELECT sql FROM sqlite_master WHERE name='memories'").get() as { sql: string } | undefined
    const hasCanonicalCheck = !!current?.sql?.match(/CHECK\s*\(\s*category\s+IN\s*\(\s*'hot'\s*,\s*'warm'\s*,\s*'cold'\s*,\s*'shared'\s*\)\s*\)/i)
    if (current?.sql && !hasCanonicalCheck) {
      // Preserve keywords if the column exists; older DBs rebuilt this table
      // before the keywords ADD COLUMN ran, so NULL out in that case.
      const cols = db.prepare("PRAGMA table_info(memories)").all() as { name: string }[]
      const keywordsExpr = cols.some(c => c.name === 'keywords') ? 'keywords' : 'NULL'
      db.exec(`
        CREATE TABLE memories_new (
          id INTEGER PRIMARY KEY AUTOINCREMENT,
          chat_id TEXT NOT NULL,
          topic_key TEXT,
          content TEXT NOT NULL,
          sector TEXT NOT NULL CHECK(sector IN ('semantic','episodic')),
          salience REAL NOT NULL DEFAULT 1.0,
          created_at INTEGER NOT NULL,
          accessed_at INTEGER NOT NULL,
          agent_id TEXT NOT NULL DEFAULT 'marveen',
          category TEXT NOT NULL DEFAULT 'warm' CHECK(category IN ('hot','warm','cold','shared')),
          auto_generated INTEGER NOT NULL DEFAULT 0,
          keywords TEXT
        );
        INSERT INTO memories_new SELECT id, chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id,
          CASE category
            WHEN 'hot' THEN 'hot'
            WHEN 'warm' THEN 'warm'
            WHEN 'cold' THEN 'cold'
            WHEN 'shared' THEN 'shared'
            WHEN 'user_pref' THEN 'warm'
            WHEN 'project' THEN 'warm'
            WHEN 'general' THEN 'warm'
            WHEN 'feedback' THEN 'cold'
            WHEN 'learning' THEN 'cold'
            ELSE 'warm'
          END,
          auto_generated,
          ${keywordsExpr}
        FROM memories;
        DROP TABLE memories;
        ALTER TABLE memories_new RENAME TO memories;
      `)
      // Recreate FTS and triggers for new schema (now includes keywords)
      db.exec(`DROP TABLE IF EXISTS memories_fts`)
      db.exec(`CREATE VIRTUAL TABLE memories_fts USING fts5(content, keywords, content='memories', content_rowid='id')`)
      db.exec(`DROP TRIGGER IF EXISTS memories_ai`)
      db.exec(`DROP TRIGGER IF EXISTS memories_ad`)
      db.exec(`DROP TRIGGER IF EXISTS memories_au`)
      db.exec(`CREATE TRIGGER memories_ai AFTER INSERT ON memories BEGIN INSERT INTO memories_fts(rowid, content, keywords) VALUES (new.id, new.content, new.keywords); END`)
      db.exec(`CREATE TRIGGER memories_ad AFTER DELETE ON memories BEGIN INSERT INTO memories_fts(memories_fts, rowid, content, keywords) VALUES('delete', old.id, old.content, old.keywords); END`)
      db.exec(`CREATE TRIGGER memories_au AFTER UPDATE ON memories BEGIN INSERT INTO memories_fts(memories_fts, rowid, content, keywords) VALUES('delete', old.id, old.content, old.keywords); INSERT INTO memories_fts(rowid, content, keywords) VALUES (new.id, new.content, new.keywords); END`)
      db.exec(`INSERT INTO memories_fts(memories_fts) VALUES('rebuild')`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent ON memories(agent_id, category)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_agent_created ON memories(agent_id, created_at)`)
      db.exec(`CREATE INDEX IF NOT EXISTS idx_memories_category_created ON memories(category, created_at)`)
    }
  } catch (err) {
    // Previously this silently swallowed every error which masked the
    // CHECK-constraint drop that Bug #2 described. Log loudly instead so
    // a broken migration is obvious in the dashboard log.
    const msg = err instanceof Error ? err.message : String(err)
    if (!/already exists/i.test(msg)) {
      console.error('[db] memories migration failed:', msg)
    }
  }

  // If the table already has the new schema but no keywords column (edge case)
  try {
    db.exec('ALTER TABLE memories ADD COLUMN keywords TEXT')
  } catch {
    // column already exists
  }

  // Migration: embedding column for vector search
  try {
    db.exec('ALTER TABLE memories ADD COLUMN embedding TEXT')
  } catch {
    // column already exists
  }

  // Migration: which embedding model wrote the vector. When the column is
  // added, every vector already stored is stamped with the model configured
  // now. Assumption: those vectors were written by this model. A model switch
  // made earlier without re-embedding is misattributed here, as it was before
  // the column existed; the next switch re-embeds those rows like any other.
  let addedEmbeddingModel = false
  try {
    db.exec('ALTER TABLE memories ADD COLUMN embedding_model TEXT')
    addedEmbeddingModel = true
  } catch {
    // column already exists
  }
  if (addedEmbeddingModel) {
    db.prepare('UPDATE memories SET embedding_model = ? WHERE embedding IS NOT NULL').run(embedIdentity())
  }

  // MEMIRASNYOM915: write-trace columns. Every agent patches memories with
  // read-modify-write (read, append, write the WHOLE text back), so a lost
  // concurrent write is invisible after the fact -- the checker only sees
  // that its OWN text is present. These columns make the LOSS visible, they
  // do not remove the race. NULL updated_at = never content-updated since
  // this migration; NULL updated_by = the writer did not attribute itself.
  try {
    db.exec('ALTER TABLE memories ADD COLUMN updated_at INTEGER')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE memories ADD COLUMN updated_by TEXT')
  } catch {
    // column already exists
  }

  // Card 84dcc5d4 (WhiteHat F1 on 86d5de34, HIGH): agent_id on a write is caller-supplied in the
  // request body and never authenticated -- anyone holding the one shared dashboard token can
  // write a memory with agent_id="qa" (or any other agent), and the session-start own-curated
  // section (card 5a4bea2e part A) would later inject it into THAT agent's context framed as its
  // OWN trusted memory. written_by_agent_key records the AUTHENTICATED caller identity (the
  // resolved per-agent device-key name, see auth-device-keys.ts), set ONLY when the write
  // authenticated via such a key; NULL for every write made with the shared token (today's near-
  // totality of writes, including every memory already in this table). The own-curated query
  // requires this column to match the querying agent (see hybridSearch's selfAuthenticatedOnly
  // param below) -- a write with no authenticated identity never counts as "self" for that
  // purpose, regardless of what agent_id it claims.
  try {
    db.exec('ALTER TABLE memories ADD COLUMN written_by_agent_key TEXT')
  } catch {
    // column already exists
  }
  // Withdrawal (retractMemory) and replacement (supersedeMemories). A retracted
  // row is kept -- who said what, and when they took it back, stays readable by
  // id -- but no recall, search or listing returns it any more. `supersedes`
  // records, on the replacing row, the ids it actually retracted.
  try {
    db.exec('ALTER TABLE memories ADD COLUMN retracted_at INTEGER')
  } catch {
    // column already exists
  }
  try {
    db.exec('ALTER TABLE memories ADD COLUMN supersedes TEXT')
  } catch {
    // column already exists
  }
  // Stamp updated_at on CONTENT-shaped updates only. Maintenance writes
  // (salience decay, accessed_at bumps, embedding backfills) must NOT stamp,
  // or updated_at would degrade into "last decay time". A separate trigger
  // rather than extending memories_au: that one is the FTS-sync contract and
  // fires on every update by design.
  // Recursion safety under PRAGMA recursive_triggers=ON: the inner UPDATE
  // changes updated_at, so the re-fired trigger fails the
  // `new.updated_at IS old.updated_at` guard and stops. A writer that sets
  // updated_at itself (updateMemory does) also fails the guard and keeps its
  // own values. updated_by is cleared when the write did not (re)attribute
  // itself, so a raw sqlite3 write never inherits the previous author --
  // NULL-at-a-fresh-updated_at reads as "unattributed write", never as a
  // false attribution. (Known edge, conservative direction: the same author
  // rewriting within the same second gets updated_by cleared.)
  // PORTABILITY (2026-09-21): the body used `unixepoch()`, which is SQLite 3.38+.
  // Ubuntu 22.04 LTS ships libsqlite3 3.37.2 and its repositories offer nothing
  // newer, so the system `python3` (and the `sqlite3` CLI) are on 3.37.2 while
  // Node's better-sqlite3 bundles 3.53. The trigger therefore fired only on the
  // Node side: every Python-side `UPDATE memories ...` died with
  // `no such function: unixepoch`, which silently took the scripted maintenance
  // path (tier-downs, dream-engine hygiene) out of service on those hosts while
  // the dashboard kept working. `strftime('%s','now')` returns TEXT and has been
  // present forever; the CAST keeps the column INTEGER, so the stored value is
  // identical to what unixepoch() wrote.
  // DROP before CREATE: `CREATE TRIGGER IF NOT EXISTS` is a no-op against the
  // already-installed old body, so an upgrade would keep the broken trigger.
  // The drop and the create are one immediate transaction, for the same reason
  // as kanban_cards_version_bump below: two processes starting together would
  // otherwise both drop, and an update in between would find no trigger.
  db.transaction(() => {
    db.exec('DROP TRIGGER IF EXISTS memories_touch')
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS memories_touch AFTER UPDATE ON memories
      WHEN (new.content IS NOT old.content
            OR new.keywords IS NOT old.keywords
            OR new.category IS NOT old.category
            OR new.agent_id IS NOT old.agent_id)
       AND new.updated_at IS old.updated_at
      BEGIN
        UPDATE memories SET
          updated_at = CAST(strftime('%s','now') AS INTEGER),
          updated_by = CASE WHEN new.updated_by IS old.updated_by THEN NULL ELSE new.updated_by END
        WHERE id = new.id;
      END
    `)
  }).immediate()

  // Memory version history (card 27ab6a18, 2026-09-14).
  //
  // WHY: PUT /api/memories/<id> overwrote `content` in place and answered
  // 200 {"ok":true}. On 2026-09-14 leanscout destroyed a 1900+ character cold
  // memory with {"content":"probe"} while only trying to find out whether the
  // endpoint EXISTED, and a DELETE the same morning took id=159 with it -- in
  // both cases the previous text was gone with nothing to restore from.
  //
  // This table is the poka-yoke leanscout asked for in preference to a gate: a
  // gate asks the agent not to make a mistake, a saved version removes the
  // CONSEQUENCE of making one. Every destructive write (PUT overwrite, DELETE)
  // writes the pre-image here FIRST, so the operation stays reversible and the
  // API can stay frictionless for the common case -- the repair loop, which is
  // measurably the normal use of this endpoint (7 of 8 logged calls).
  //
  // Nothing in the app UPDATES a row here, and exactly one path deletes: a
  // plain DELETE of the memory purges that memory's versions with it (PR #1357
  // fleet review, 2026-09-25). A secret saved by mistake and still readable
  // through /versions after the delete would be a security issue, not a
  // product choice. An overwrite (PUT/PATCH) keeps its pre-image as before.
  // The 'delete' operation value stays legal in the CHECK only so rows written
  // before the purge existed still satisfy it; new code never writes it.
  // The pre-image keeps the row's OWN agent_id/category, not the caller's,
  // because that is what a restore has to put back.
  db.exec(`
    CREATE TABLE IF NOT EXISTS memory_versions (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      memory_id INTEGER NOT NULL,
      content TEXT NOT NULL,
      agent_id TEXT,
      category TEXT,
      keywords TEXT,
      operation TEXT NOT NULL CHECK(operation IN ('update','delete')),
      superseded_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_memory_versions_mid ON memory_versions(memory_id, superseded_at)`)

  // Daily logs table
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      date TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_daily_logs_date ON daily_logs(agent_id, date)`)

  // Link between a daily-log row and the searchable memories row that mirrors
  // it (card f90928e3). UNIQUE on both sides: one log row has at most one
  // mirror, and one memory is the mirror of at most one log row -- that is what
  // makes the backfill idempotent. No foreign key on purpose: when somebody
  // deletes a mirror row the link stays, so a later backfill does not quietly
  // resurrect a memory that was removed deliberately.
  db.exec(`
    CREATE TABLE IF NOT EXISTS daily_log_memory (
      daily_log_id INTEGER NOT NULL UNIQUE,
      memory_id INTEGER NOT NULL UNIQUE,
      created_at INTEGER NOT NULL
    )
  `)

  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_status ON kanban_cards(status, archived_at)`)

  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      author TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_comments_card ON kanban_comments(card_id)`)
  // KANBANSTUCKURES916 (#1531 review): bulk and machine writers (migrations,
  // sweeps, audits) mark their own comments, so the stuck detector can tell a
  // work-trace from a sweep's footprint. Default 0: every existing writer keeps
  // working unchanged, and an unmarked comment is still judged by its author.
  try {
    db.exec('ALTER TABLE kanban_comments ADD COLUMN automated INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }

  // automated flag (card 5aaf7209 item 5 / 16e60d3c item 5): a bulk/machine comment writer's own
  // comment should not be read as a work-trace by a stuck-card detector. NULL/0 = not automated
  // (every pre-migration row and every caller that does not pass it), so the default stays
  // backwards-compatible.
  try {
    db.exec('ALTER TABLE kanban_comments ADD COLUMN automated INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }

  // Line-level (diff) comments (card 906c130f, vibe-kanban idea 227f4cc1): today's gate
  // verdicts/REVIEWs only live as free-text kanban_comments rows, with no link to a specific
  // file+line in a specific commit's diff. This table adds that binding; adatmodel+API only here,
  // rendering is the paired Fron Ted card's (c12abc67) job.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_line_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      sha TEXT NOT NULL,
      file TEXT NOT NULL,
      line INTEGER NOT NULL,
      author TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_line_comments_card_sha ON kanban_line_comments(card_id, sha)`)
  // Homoglyph journal (GATEHOMOGLIFSWEEP816): agents write kanban via sqlite3
  // directly, so an API-level check never sees those writes. These triggers
  // journal (never block, never modify) inserts whose text carries a measured
  // Cyrillic look-alike; /api/homoglyphs surfaces the journal. The fix is
  // always written by someone who read the word -- see src/homoglyph.ts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS homoglyph_findings (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      src_table TEXT NOT NULL,
      src_id TEXT NOT NULL,
      sample TEXT NOT NULL,
      found_at INTEGER NOT NULL,
      resolved_at INTEGER
    )
  `)
  // Drop + create as one immediate transaction (see kanban_cards_version_bump).
  db.transaction(() => {
    db.exec('DROP TRIGGER IF EXISTS homoglyph_kanban_comments_ai')
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS homoglyph_kanban_comments_ai AFTER INSERT ON kanban_comments
      WHEN ${triggerLikeClause('NEW.content')}
      BEGIN
        INSERT INTO homoglyph_findings (src_table, src_id, sample, found_at)
        VALUES ('kanban_comments', NEW.id, substr(NEW.content, 1, 120), CAST(strftime('%s','now') AS INTEGER));
      END
    `)
    db.exec('DROP TRIGGER IF EXISTS homoglyph_kanban_cards_ai')
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS homoglyph_kanban_cards_ai AFTER INSERT ON kanban_cards
      WHEN ${triggerLikeClause('NEW.title')}
      BEGIN
        INSERT INTO homoglyph_findings (src_table, src_id, sample, found_at)
        VALUES ('kanban_cards', NEW.id, substr(NEW.title, 1, 120), CAST(strftime('%s','now') AS INTEGER));
      END
    `)
  }).immediate()

  // Status-change audit trail: one row per real status transition so the board
  // can answer "who moved this card, when, from/to status". Written by
  // moveKanbanCard only when the status actually changes.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor TEXT,
      created_at INTEGER NOT NULL,
      forced INTEGER NOT NULL DEFAULT 0
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_events_card ON kanban_card_events(card_id, created_at)`)

  // --- Non-status field changes (card 51878c59) --------------------------------------------
  //
  // kanban_card_events above records STATUS transitions and nothing else, so every other edit was
  // traceless: no actor, no timestamp. That is not a cosmetic gap. The fleet keeps its PROGRESS
  // marker in the card TITLE ([NN%], working rule 2), so the field that says how far along a piece
  // of work is had no audit at all -- measured on card 8d673233, where a [50%] appeared, the board
  // showed progress nobody had made, and afterwards NOBODY could say who wrote it.
  //
  // A SEPARATE TABLE, deliberately, rather than more rows in kanban_card_events. That table's rows
  // mean "a status transition happened": `to_status` is NOT NULL, GET /api/kanban/:id/events hands
  // them out as a transition list, and fleet-transfer dedups them on (card_id, created_at,
  // to_status). A row carrying an unchanged status would be indistinguishable from a real move for
  // every one of those readers. Keeping the two apart costs one table and breaks nothing.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_field_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      field TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      actor TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_field_events_card ON kanban_card_field_events(card_id, created_at)`)

  // --- Card dependencies: predecessor / successor edges (card 2bb82943) --------------------
  //
  // A DIRECTED edge that is deliberately SEPARATE from parent_id. parent_id is containment (a
  // phase owns its tasks); this is ordering (this card cannot proceed until that one is done).
  // The two answer different questions and a card can have both, so they must not share a column.
  //
  //   from_card_id = the card that is BLOCKED
  //   to_card_id   = its PREDECESSOR, the card that must finish first
  //
  // A "successor" is the same row read from the other end -- one edge, two views, so there is no
  // second table to keep in sync and no way for the two directions to disagree.
  //
  // THE FOREIGN KEYS ARE ENFORCED FOR THE APP, AND NOT FOR EVERY WRITER -- correcting my own
  // earlier claim here (card 37c5605a, Cybered F-2). I first wrote that they were documentation
  // only, on a `PRAGMA foreign_keys` -> 0 reading taken with PYTHON's sqlite3 client, which
  // defaults to OFF. better-sqlite3 -- the client this application actually uses -- defaults to
  // ON: measured 1 both in-process and on the live file. So through the app these REFERENCES do
  // bite, and a card DELETE would FAIL rather than orphan an edge if nothing cleared it first.
  //
  // That is exactly why deleteKanbanCard removes these rows inside its own transaction BEFORE
  // deleting the card, in both directions. It is not belt-and-braces: with FKs on it is what
  // makes the delete possible at all.
  //
  // The reason a dangling row is still worth defending against: this fleet's agents write to the
  // database DIRECTLY with the sqlite3 CLI and python, both of which default FKs OFF -- the same
  // habit that made the timestamp-integrity triggers below necessary. A row inserted that way can
  // point at a card that does not exist, so the read path must not treat it as absent.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_dependencies (
      from_card_id TEXT NOT NULL REFERENCES kanban_cards(id),
      to_card_id   TEXT NOT NULL REFERENCES kanban_cards(id),
      created_at   INTEGER NOT NULL,
      PRIMARY KEY (from_card_id, to_card_id),
      CHECK (from_card_id <> to_card_id)
    )
  `)
  // The PRIMARY KEY already indexes (from_card_id, to_card_id) -- that covers "what blocks me".
  // The reverse question ("what am I blocking") has no index without this one, and the status
  // guard asks it on every close.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_deps_to ON kanban_dependencies(to_card_id)`)

  // --- Typed relation graph (card 9d7a247a, Fazis fe3eff9f) -----------------
  // A POLYMORPHIC edge table: "this card touched that file", "this decision belongs to that card",
  // "this card was gated at that sha". The fleet already writes these facts as structured text in
  // card comments (Gate-SHA:, Pair-FE:/Pair-BE:, parent_id), so the backfill (card 6cd61430) can
  // extract them -- no new tagging burden on the building agents.
  //
  // NO `REFERENCES` ON EITHER SIDE, deliberately, and it is not a relaxation. `to_id` may be a file
  // path or a commit sha, which cannot reference kanban_cards(id); a foreign key that only holds
  // for some rows is not a foreign key. The same posture the kanban_dependencies comment above
  // takes therefore applies here with no escape hatch: a reader must treat a dangling id as a
  // dangling id, not as "absent". deleteKanbanCard sweeps the card-side rows for that reason --
  // for data hygiene, since there is no FK to force it.
  //
  // `blocks` IS EXCLUDED, and that is the load-bearing constraint of the table. Blocking already
  // has kanban_dependencies, which the card-close guard reads on EVERY close. A `blocks` row
  // written here would be invisible to that guard: it would look like a blocker and block nothing.
  // It is a denial of ONE value rather than an allow-list, so the extraction pass can introduce a
  // new relation_type without a schema change -- only the real collision is closed.
  //
  // BY TRIGGER, NOT BY CHECK, and the difference is not stylistic: `INSERT OR IGNORE` -- the form
  // that makes the backfill re-runnable, two paragraphs down -- SILENTLY SKIPS a row that violates
  // a CHECK. Measured, not assumed: a CHECK-guarded insert of 'blocks' under OR IGNORE exits 0 and
  // writes nothing, while a trigger's RAISE(ABORT) still aborts (sqlite 19). A CHECK here would
  // therefore have told the backfill author that a blocks edge had been recorded. Same reasoning,
  // same mechanism as the epoch guards below (card a06314ea). The other constraints stay declared
  // (NOT NULL, PRIMARY KEY) because under OR IGNORE they mean exactly what the caller wants -- skip
  // this row -- and the caller can see it in the returned `changes` count.
  //
  // The PRIMARY KEY is what makes the backfill RE-RUNNABLE: with INSERT OR IGNORE, running it twice
  // is a no-op instead of doubling every row. Putting that guarantee in the schema rather than in
  // the script means "the backfill does not duplicate" stops depending on the script's discipline.
  // `source` (e.g. 'backfill-v1' / 'live' / 'manual') is the other half of that: a bad extraction is
  // undone with DELETE WHERE source = ..., surgically, without dropping the table.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_relations (
      from_type     TEXT NOT NULL,
      from_id       TEXT NOT NULL,
      to_type       TEXT NOT NULL,
      to_id         TEXT NOT NULL,
      relation_type TEXT NOT NULL,
      source        TEXT NOT NULL,
      created_at    INTEGER NOT NULL,
      PRIMARY KEY (from_type, from_id, to_type, to_id, relation_type)
    )
  `)
  // The PRIMARY KEY indexes the from-side prefix, which answers "what does card X touch". The
  // query endpoint's OTHER question -- "which cards touched file Y" -- reads the to-side, and has
  // no index without this one.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_kanban_relations_to ON kanban_relations(to_type, to_id, relation_type)`,
  )
  // Both directions of the denial: an UPDATE could otherwise land a 'blocks' edge that the INSERT
  // guard refused, by writing an allowed type first and renaming it after.
  for (const when of ['INSERT', 'UPDATE OF relation_type'] as const) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_kanban_relations_no_blocks_${when.split(' ')[0]!.toLowerCase()}
      BEFORE ${when} ON kanban_relations
      WHEN NEW.relation_type = 'blocks'
      BEGIN
        SELECT RAISE(ABORT, 'kanban_relations does not carry "blocks" -- blocking edges live in kanban_dependencies, which the card-close guard reads');
      END;
    `)
  }

  // --- Card landings: git-ground-truth for "this card is landed" (card 8e99d55d, Fazis ed332869) --
  //
  // Written ONLY by the land scripts (marveen-land.sh / mopsion-land.sh, card a8a83d48) after the
  // merge/push to origin/develop is VERIFIED -- never typed by an agent. The done-guard (F2.2) and
  // gate-closure-check.py (F2.3) read this table instead of trusting a REVIEW comment's claimed sha,
  // closing the fabricated-sha class measured this week (agents reporting landed shas that do not
  // exist after /compact, 2026-11-01/05).
  //
  // One row per actual landing, not per card: a card can land more than once (delta-gate fix after a
  // NO-GO), and one merge can carry more than one card's commits if an agent bundled several cards
  // onto one branch before landing -- so no uniqueness on card_id alone, and none on merge_sha alone.
  // The triple (repo, merge_sha, card_id) IS unique: a re-run of the land script against an
  // already-landed push must not duplicate the row for the same card.
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_landings (
      id        INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id   TEXT NOT NULL REFERENCES kanban_cards(id),
      work_sha  TEXT NOT NULL,
      merge_sha TEXT NOT NULL,
      repo      TEXT NOT NULL,
      landed_at INTEGER NOT NULL CHECK (typeof(landed_at) = 'integer'),
      landed_by TEXT NOT NULL,
      card_mode INTEGER NOT NULL DEFAULT 0
    )
  `)
  // "Is card X landed" is the question every reader asks (done-guard, gate-closure-check, dashboard).
  db.exec(`CREATE INDEX IF NOT EXISTS idx_card_landings_card ON card_landings(card_id, landed_at)`)
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_card_landings_repo_merge_card ON card_landings(repo, merge_sha, card_id)`,
  )
  // Migration: add card_mode to card_landings for installs created before card da11fbb3 (F8 prep),
  // whose CREATE TABLE IF NOT EXISTS ran without it. Additive, NOT NULL DEFAULT 0 -- an old row or
  // an old writer that never names this column keeps working unchanged (rollback path: reverting
  // the code that SETS card_mode leaves the column harmlessly defaulted, nothing downstream reads
  // it as a precondition).
  try {
    db.exec('ALTER TABLE card_landings ADD COLUMN card_mode INTEGER NOT NULL DEFAULT 0')
  } catch (err) {
    // Card 595c8f7c F-1: only "column already exists" (the expected case on every install that
    // already ran this migration) is swallowed. Anything else (disk full, locked DB, corrupt
    // schema) must surface, not be silently absorbed.
    if (!isDuplicateColumnError(err)) {
      throw err
    }
  }

  // --- Stuck incidents: the DETECTION as a row, not as prose (card f92671df / ac28bc6e) ---
  //
  // WHAT WAS ACTUALLY MISSING, because it is not what the card first looks like. The fleet already
  // has plenty of structured data ABOUT A CARD: kanban_card_events carries every status transition
  // and kanban_card_field_events carries every other edit, including the title that holds the
  // [NN%] progress marker -- so "when did it last really move" and "for how long has it been
  // still" are already derivable, and duplicating them here would be a second source of truth for
  // a question that already has one.
  //
  // What has no row anywhere is the INCIDENT: the moment the heartbeat's D section JUDGED a card
  // stuck, what it saw, and what it decided to do. That last part is the load-bearing half. The
  // shared token-protection guard (store/redispatch-guard.sh) answers DENY on NINE different
  // grounds, and every one is a DELIBERATE non-action that today leaves no trace at all. A control
  // that decides to do nothing is, in the log, indistinguishable from a control that never ran.
  //
  // NINE, not the six the heartbeat's D-section prose lists. Counted from the script itself
  // (`grep -oE 'DENY:[a-z-]+'`), because the prose and the code disagree: the documented set is
  // progress / agent-busy / backoff / cap-reached / first-seen-baseline / not-active, and the
  // script ALSO emits load-paused (the agent is cgroup-throttled or SIGSTOP-frozen -- a real
  // policy denial), card-not-found and usage. Building the writer from the prose would have left
  // three branches permanently unlogged, which is the very "a deliberate non-action leaves no
  // trace" hole this table exists to close, reproduced inside its own fix.
  //
  // AND THREE OF THEM CARRY A PAYLOAD, in PARENTHESES. Measured from the echo sites and confirmed
  // with live probes, NOT read from a comment -- because the guard's own header comment is wrong
  // about its own code here, and my first correction of this paragraph copied that comment instead
  // of measuring. The header says `DENY:backoff:<s>` (colon); the code emits:
  //
  //     DENY:not-active(<status>)     DENY:cap-reached(<count>)     DENY:backoff(<n>s)
  //
  // and the other six are bare. So a writer that equality-matches a known-reason list drops three
  // of nine, and one that prefix-matches on `DENY:backoff:` drops backoff too, because the
  // separator is `(` and not `:`. `action_detail` therefore stores the verdict VERBATIM, and any
  // classification takes the reason as the text up to the first `(` or `:` -- never an equality
  // test against a list this file would then have to keep in sync with a script it does not own.
  //
  // WHY THIS IS NOT store/redispatch-ledger.json, and why that file is deliberately untouched.
  // The ledger already counts re-dispatches per card, and `redispatch-guard.sh reset <cardId>`
  // DELETES the entry -- working rule 4 requires running it on every close. So the count is
  // destroyed exactly when the incident would become history. That is the RIGHT behaviour for what
  // the ledger is: a live backoff BUDGET. If it never reset, a card that stuck once would sit at
  // the cap forever and the guard would refuse to re-dispatch it again. A live control and a
  // history answer different questions, so they do not share a store -- the same reasoning
  // kanban_card_field_events records for its own split from kanban_card_events.
  //
  // PARTLY trigger-enforced, and the boundary is stated because an earlier version of this comment
  // claimed more than the mechanism delivered (Cybersec, 2026-09-06, measured against this DDL and
  // reproduced here before the wording was changed; that measurement is also copied into card
  // 878cd292's own description, not left to live only in a kanban comment -- MikroB, comment 21530).
  // Two triggers now cover this table: the BEFORE UPDATE one below refuses FOUR columns -- card_id,
  // detected_at, stalled_ms_at_detection, action -- plus clearing or re-pointing an already-set
  // resolved_at; a second BEFORE DELETE one (added in this same card, see below) refuses deleting a
  // row outright.
  //
  // WHAT IS STILL NOT REFUSED, measured, one attempt per shape against the shipped statements:
  //     UPDATE assignee_at_detection      PASSES   <- a DETECTION fact, and the per-agent axis
  //     UPDATE action_detail              PASSES   <- the DENY reason, i.e. the load-bearing half
  //     UPDATE resolved_by_event_id       PASSES   <- while resolved_at itself is protected
  //     UPDATE resolved_by_event_table    PASSES   <- same residual, added with this column (d05d72b3)
  //     INSERT OR REPLACE on the same id  PASSES   <- every column rewritten (see the note below)
  // (Controls, deliberately allowed: `detections + 1`, and resolved_at written once from NULL.)
  // DELETE FROM stuck_incidents is NO LONGER on this list -- closed by the BEFORE DELETE trigger
  // added below, in this same card.
  //
  // REPLACE is the reason a BEFORE UPDATE trigger cannot carry the word "append-only" on its own:
  // SQLite executes it as delete-then-insert, so the UPDATE trigger is never consulted. A BEFORE
  // DELETE trigger does NOT see that implicit delete either under SQLite's default -- only with
  // `recursive_triggers ON`, which this database never sets and which is GLOBAL to all 14 triggers
  // in this schema (Cybersec measured their own first remedy failing exactly there; see the residual
  // note below the new trigger for why this card does not flip that switch).
  //
  // UPDATE ON. This card (878cd292) is the structural half MikroB folded in here (comment 21530):
  // the table's FIRST producers, recordStuckIncident and recordSiblingHandover, land in this same
  // change, so "the table has no producer yet" -- true when this paragraph was first written -- is
  // no longer true, and the DELETE gap closes in the same commit rather than staying a promise for
  // whoever writes the first row.
  //
  // INSERT OR REPLACE remains a STATED residual, not closed here, and that is a deliberate boundary
  // rather than an oversight: the only way to make a BEFORE DELETE trigger see a REPLACE's implicit
  // delete is `PRAGMA recursive_triggers = ON`, which is GLOBAL to this one database connection and
  // therefore to all 14 triggers in this schema -- Cybersec measured their own first attempt at this
  // fix failing exactly there, and turning it on to close one column's residual risk is its own
  // blast-radius question this card does not take on. `INSERT OR REPLACE INTO stuck_incidents` has
  // no producer in this codebase today (grepped), so the residual is unexercised, not unguarded in
  // practice -- but it is not the same claim as "closed", and the difference is the whole point of
  // writing it down instead of letting the guarantee read stronger than it is. The trigger itself is
  // defined further below, after the table and its indexes, alongside the existing UPDATE one.
  //
  // The original point still stands for what IS covered: without these triggers even that much would
  // be a comment the next direct-sqlite3 writer never reads -- which is precisely how the
  // timestamp-integrity rows below went wrong.
  db.exec(`
    CREATE TABLE IF NOT EXISTS stuck_incidents (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      assignee_at_detection TEXT,
      detected_at INTEGER NOT NULL,
      stalled_ms_at_detection INTEGER NOT NULL,
      -- 'redispatch' | 'sibling_handover' | 'none_denied' | 'none_other'
      action TEXT NOT NULL,
      -- for 'none_denied': the guard's verdict verbatim (e.g. 'DENY:agent-busy'), so a non-action
      -- says WHY. Free text on purpose: the guard may grow reasons, and an unknown reason must be
      -- recordable rather than rejected.
      action_detail TEXT,
      -- how many times the D section re-observed THIS SAME unresolved stall. One stall is one row:
      -- see the dedup note below.
      detections INTEGER NOT NULL DEFAULT 1,
      resolved_at INTEGER,
      resolved_by_event_id INTEGER,
      -- 'kanban_card_events' | 'kanban_card_field_events' (card d05d72b3). Both tables have their
      -- OWN independent autoincrement id space, so resolved_by_event_id alone cannot say which one
      -- to look in -- id 5 can exist, unrelated, in both. Without this column "the resolution is
      -- traceable" (the property this table exists to deliver) would be false for exactly the rows
      -- it is supposed to hold.
      resolved_by_event_table TEXT
    )
  `)
  // Migration for a database that already had this table from before resolved_by_event_table
  // existed (ac28bc6e / 878cd292 landed the table and its first producers across several commits
  // before this column was added) -- CREATE TABLE IF NOT EXISTS above is a no-op on such a database.
  try { db.exec(`ALTER TABLE stuck_incidents ADD COLUMN resolved_by_event_table TEXT`) } catch { /* already exists */ }
  // The card asks its questions along TWO axes -- per card and per agent -- so both get an index.
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_stuck_incidents_card ON stuck_incidents(card_id, detected_at)`,
  )
  db.exec(
    `CREATE INDEX IF NOT EXISTS idx_stuck_incidents_agent ON stuck_incidents(assignee_at_detection, detected_at)`,
  )
  // ONE STALL IS ONE ROW. The D section runs every 10 minutes, so a stall that lasts an hour would
  // otherwise produce six rows, and "how often did this card get stuck" would be measuring the
  // HEARTBEAT FREQUENCY rather than the stalls -- a number that looks like data and is not. The
  // writer bumps `detections` on the open row instead; this partial index is what lets it find one
  // cheaply, and it also states the invariant: at most ONE unresolved incident per card.
  db.exec(
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_stuck_incidents_open ON stuck_incidents(card_id) WHERE resolved_at IS NULL`,
  )
  // Refuses UPDATEs to the four columns named in the WHEN below, and refuses clearing or moving an
  // already-set resolved_at. Both resolution directions matter: an UPDATE that cleared resolved_at
  // would reopen a closed incident and let a second one be inserted under the unique index above.
  //
  // NOT a complete append-only guarantee -- see the measured list on the table above. In
  // particular this fires on UPDATE only, so DELETE and INSERT OR REPLACE go straight past it.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_stuck_incidents_append_only
    BEFORE UPDATE ON stuck_incidents
    WHEN OLD.card_id <> NEW.card_id
      OR OLD.detected_at <> NEW.detected_at
      OR OLD.stalled_ms_at_detection <> NEW.stalled_ms_at_detection
      OR OLD.action <> NEW.action
      OR (OLD.resolved_at IS NOT NULL AND (NEW.resolved_at IS NULL OR NEW.resolved_at <> OLD.resolved_at))
    BEGIN
      SELECT RAISE(ABORT, 'stuck_incidents is append-only: detection facts are immutable and a resolution is written once, from NULL');
    END;
  `)
  // Closes the DELETE half of the gap the comment above the table names (card 878cd292, folded in
  // by MikroB alongside this card's first producers -- comment 21530). REPLACE remains a stated,
  // deliberately unclosed residual; see the comment above the table for why.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS trg_stuck_incidents_no_delete
    BEFORE DELETE ON stuck_incidents
    BEGIN
      SELECT RAISE(ABORT, 'stuck_incidents is append-only: rows are never deleted (see the INSERT OR REPLACE residual note above the table)');
    END;
  `)
  // (Rollback path, code-quality rule 11: `DROP TABLE stuck_incidents` removes both triggers with
  // it -- covered by the existing schema rollback tests, which assert the neighbouring tables
  // survive and that re-running the initialiser restores the table WITH its triggers, not just its
  // columns.)

  // --- Timestamp integrity (card a06314ea) ---------------------------------
  // Every timestamp in this schema is a UNIX EPOCH INTEGER, and every reader assumes it: the
  // stuck-card monitor and the re-dispatch guard both do epoch arithmetic. A row written with a
  // "2026-07-31 14:53:49" TEXT value does not fail anywhere -- it silently poisons those
  // calculations, which is how it was found.
  //
  // The API never writes text (db.ts uses Math.floor(Date.now()/1000) throughout). The rows that
  // went wrong came from agents writing DIRECTLY into SQLite with datetime('now') or a Python ISO
  // string, so a TypeScript-side fix could not have caught them. A TRIGGER can: it fires for the
  // sqlite3 CLI exactly as it does for the app, and it fails LOUDLY with the correct form in the
  // message instead of letting a bad value land.
  //
  // Repair first (the trigger would otherwise reject an UPDATE touching an already-bad row).
  db.exec(`
    UPDATE kanban_cards SET created_at = CAST(strftime('%s', created_at) AS INTEGER)
     WHERE typeof(created_at) <> 'integer' AND strftime('%s', created_at) IS NOT NULL;
    UPDATE kanban_cards SET updated_at = CAST(strftime('%s', updated_at) AS INTEGER)
     WHERE typeof(updated_at) <> 'integer' AND strftime('%s', updated_at) IS NOT NULL;
    UPDATE kanban_comments SET created_at = CAST(strftime('%s', created_at) AS INTEGER)
     WHERE typeof(created_at) <> 'integer' AND strftime('%s', created_at) IS NOT NULL;
  `)
  for (const [table, column] of [
    ['kanban_cards', 'created_at'],
    ['kanban_cards', 'updated_at'],
    ['kanban_comments', 'created_at'],
    // Card 9d7a247a: the new relation table joins the same guard. It needs no entry in the repair
    // UPDATE above -- it is created empty in this same function, so it has no legacy rows to fix.
    ['kanban_relations', 'created_at'],
  ] as const) {
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_${table}_${column}_epoch_insert
      BEFORE INSERT ON ${table}
      WHEN typeof(NEW.${column}) <> 'integer'
      BEGIN
        SELECT RAISE(ABORT, '${table}.${column} must be a unix epoch INTEGER (use unixepoch(), not datetime()/an ISO string)');
      END;
    `)
    db.exec(`
      CREATE TRIGGER IF NOT EXISTS trg_${table}_${column}_epoch_update
      BEFORE UPDATE OF ${column} ON ${table}
      WHEN typeof(NEW.${column}) <> 'integer'
      BEGIN
        SELECT RAISE(ABORT, '${table}.${column} must be a unix epoch INTEGER (use unixepoch(), not datetime()/an ISO string)');
      END;
    `)
  }
  // Migration (card c4f2de32, Cybered follow-up): mark the transitions that only happened because a
  // caller passed `force`. Without it a forced re-open is indistinguishable afterwards from a
  // regular one -- and the whole point of the guard is that re-opening reviewed work leaves a trace.
  try {
    db.exec('ALTER TABLE kanban_card_events ADD COLUMN forced INTEGER NOT NULL DEFAULT 0')
  } catch {
    // column already exists
  }

  // Migration (card 4bbb5167, parent audit 6980f9c7 point 6): the WHY of a status change had
  // nowhere to live. The audit's finding was not only that 1796 of 1880 transitions carry no
  // actor -- it is that a mass state change had no attribution AT ALL, and reversing it depended
  // on an input file happening to preserve the previous status. `forced` above records that a
  // guard was overridden; `reason` records why the transition was made in the first place.
  try {
    db.exec('ALTER TABLE kanban_card_events ADD COLUMN reason TEXT')
  } catch {
    // column already exists
  }

  // listKanbanCards()'s auto-archive sweep (below) treats a card's updated_at
  // as "when did this card last change", and archives a done card once that
  // timestamp is older than KANBAN_ARCHIVE_DONE_DAYS. Both production status
  // writers (updateKanbanCard, moveKanbanCard) always bump updated_at in the
  // same statement as the status change -- but a raw SQL UPDATE that only
  // touches status (kanban 0664aadf: an ad hoc status fix) leaves the OLD
  // updated_at in place, so a card that just became 'done' looks like it has
  // been sitting untouched for weeks and gets archived on the very next page
  // load, before anyone sees it. Self-healing rather than a CHECK constraint,
  // same reasoning as agent_messages_delivered_needs_ts above: the point is
  // to keep updated_at honest for any writer, not to police the write path.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_status_bumps_updated_at
    AFTER UPDATE OF status ON kanban_cards
    FOR EACH ROW WHEN NEW.status != OLD.status AND NEW.updated_at = OLD.updated_at
    BEGIN
      UPDATE kanban_cards SET updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = NEW.id;
    END
  `)

  // KARTYAFRISSMEZO912: the bump above covered ONLY status, so a title edit
  // (or assignee/priority/description/project/due_date) left updated_at
  // untouched -- measured on MIOORSZEM831: title rewritten 2026-09-12, the
  // card still dated 2026-09-08. Audits and cleanups bucket on this column
  // ("fresh / 7-30d / 30d+"), so the half-maintained field lied in both
  // directions. Same self-healing shape as the status trigger.
  //
  // Deliberately NOT a blanket AFTER UPDATE: sort_order changes are drag
  // reordering (whole columns get renumbered at once -- bumping would make
  // every card look fresh), and archived_at is the archive sweep itself,
  // which MEASURES updated_at to pick its victims; bumping there would
  // reward the sweep with fake freshness. Column comparisons use IS NOT,
  // not !=: assignee/description/project/due_date are nullable, and
  // NULL != 'x' is NULL, which would silently skip every NULL<->value edit.
  //
  // No recursion: the bump's own UPDATE touches only updated_at, which is
  // not in the OF list. The title-gate truncation (an UPDATE OF title from
  // inside a trigger) can re-fire this one under PRAGMA recursive_triggers=ON,
  // but that truncation only ever follows a real title edit, so the extra
  // bump lands on an already-fresh timestamp -- same value, no loop.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_fields_bump_updated_at
    AFTER UPDATE OF title, description, assignee, priority, project, due_date ON kanban_cards
    FOR EACH ROW WHEN (
      NEW.title IS NOT OLD.title OR
      NEW.description IS NOT OLD.description OR
      NEW.assignee IS NOT OLD.assignee OR
      NEW.priority IS NOT OLD.priority OR
      NEW.project IS NOT OLD.project OR
      NEW.due_date IS NOT OLD.due_date
    ) AND NEW.updated_at = OLD.updated_at
    BEGIN
      UPDATE kanban_cards SET updated_at = CAST(strftime('%s','now') AS INTEGER) WHERE id = NEW.id;
    END
  `)

  // The row version moves whenever a column the whole-card PUT writes back
  // changes (KANBAN_WRITABLE_FIELDS), whoever the writer is: updateKanbanCard,
  // /move, the archive sweep, or a script writing the table directly. A version
  // bumped only in the TypeScript write paths would miss those last ones, and a
  // stale PUT would then pass the check and overwrite them.
  //
  // Not the other columns on purpose: comments, dispatch and claim stamps and
  // updated_at do not travel back in a PUT body, so a change there cannot be
  // overwritten by one, and bumping on them would refuse writes that lose nothing.
  //
  // Dropped and recreated on every start rather than IF NOT EXISTS: the column
  // list comes from KANBAN_WRITABLE_FIELDS, and a field added there later must
  // reach the trigger on existing databases too. No recursion: the inner UPDATE
  // sets only `version`, which is not in the OF list.
  //
  // The drop and the create are ONE immediate transaction: between two separate
  // statements another process could write a card with no trigger in place (that
  // write would not move the version, and an older copy would then pass the
  // check), and two processes starting together could both drop and then collide
  // on the create.
  const versionedCols = [...KANBAN_WRITABLE_FIELDS]
  db.transaction(() => {
    db.exec('DROP TRIGGER IF EXISTS kanban_cards_version_bump')
    db.exec(`
      CREATE TRIGGER kanban_cards_version_bump
      AFTER UPDATE OF ${versionedCols.join(', ')} ON kanban_cards
      FOR EACH ROW WHEN ${versionedCols.map((c) => `NEW.${c} IS NOT OLD.${c}`).join(' OR ')}
      BEGIN
        UPDATE kanban_cards SET version = version + 1 WHERE id = NEW.id;
      END
    `)
  }).immediate()

  // KANBANCTXDEAD824 follow-up: paragraph-length card titles cost tokens in
  // every agent that reads the board, and the 2026-08-24 sweep moved ~1.3 MB
  // of accreted title text into comments by hand. These triggers automate that
  // exact transformation for future writes so the debt cannot re-accumulate.
  //
  // Deliberately NOT a CHECK constraint: agents write this table with raw
  // sqlite3 and rarely inspect exit codes, so a rejected INSERT would lose the
  // card silently -- worse than any long title. Self-healing instead, same
  // philosophy as kanban_cards_status_bumps_updated_at above: the full
  // original title is preserved as a comment on the same card (marked so the
  // reader knows a trigger wrote it), then the title is cut to fit.
  //
  // The truncated title is substr(...,1,299) || '…' = 300 chars, deliberately
  // NOT > 300: even with PRAGMA recursive_triggers=ON the re-fired WHEN
  // clause is false, so the trigger cannot loop. Existing long titles are
  // untouched (AFTER INSERT / AFTER UPDATE only) -- the 2026-08-24 sweep
  // already migrated the backlog, and re-running it is explicitly out of
  // scope here.
  //
  // The `OF title` restriction and the NEW.title != OLD.title guard are
  // deliberately REDUNDANT and both load-bearing: either alone keeps a plain
  // status flip from silently truncating one of the remaining legacy
  // long-titled cards. A regression pin covers the behavior (a non-title
  // UPDATE leaves a legacy long title byte-identical) and fails only when
  // BOTH are removed -- kanban-title-gate-trigger.test.ts.
  //
  // Second-order effect for writers: a strict write-readback comparing the
  // just-written title against the stored row sees a mismatch above 300
  // chars -- the trigger rewrote it. That divergence is the trigger WORKING,
  // not a lost write; readbacks must compare against the truncated form (or
  // look for the trigger comment) instead of raw equality.
  const titleGateBody = `
    BEGIN
      INSERT INTO kanban_comments (card_id, author, content, created_at)
      VALUES (
        NEW.id,
        'cim-kapu (trigger)',
        '[CIM-KAPU TRIGGER] A kartyara ' || length(NEW.title)
          || ' karakteres cim erkezett; a 300 feletti cimeket a tabla-olvasok'
          || ' token-koltsege miatt a trigger levagja (KANBANCTXDEAD824).'
          || ' A teljes eredeti cim valtozatlanul:' || char(10) || char(10)
          || NEW.title,
        CAST(strftime('%s','now') AS INTEGER)
      );
      UPDATE kanban_cards SET title = substr(NEW.title, 1, 299) || '…' WHERE id = NEW.id;
    END
  `
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_title_gate_insert
    AFTER INSERT ON kanban_cards
    FOR EACH ROW WHEN length(NEW.title) > 300
    ${titleGateBody}
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_title_gate_update
    AFTER UPDATE OF title ON kanban_cards
    FOR EACH ROW WHEN NEW.title != OLD.title AND length(NEW.title) > 300
    ${titleGateBody}
  `)

  // Timestamp TYPE gate. SQLite's INTEGER affinity converts a numeric string
  // ('1788721449') on the way in, so strftime('%s','now') lands as an integer
  // and nobody notices the difference -- but datetime('now') yields
  // '2026-08-29 18:29:48', which is not a well-formed integer, so it is stored
  // AS TEXT in a column declared INTEGER NOT NULL.
  //
  // Why that is not cosmetic: every sweep and every audit detector on this
  // table compares a timestamp with an integer (`updated_at < strftime(...)`),
  // and SQLite compares a TEXT value with an INTEGER by TYPE ORDER, not by
  // value -- text always sorts above numbers. So a TEXT row silently lands on
  // the same side of EVERY such comparison: it always looks fresh, never looks
  // stuck, and quietly drops out of the stale-card sweeps and the audit
  // instead of raising anything. The failure has no exception and no log line,
  // which is why it survived from 2026-08-29 to 2026-09-07 unnoticed.
  //
  // The write path cannot be fixed at a call site: the application writers all
  // pass Date.now()/1000, and the rows that went wrong were written by an
  // agent's own ad-hoc `sqlite3 ... INSERT` with datetime('now') -- measured
  // 2026-09-07, twelve cards and fifteen comments from one evening, all
  // carrying UTC datetime strings. The writer is "anyone with a shell", so the
  // guard belongs to the table.
  //
  // Self-healing rather than a CHECK constraint, for the reason already stated
  // above the title gate: agents write this table with raw sqlite3 and rarely
  // inspect exit codes, so a rejected INSERT would lose the card silently.
  // Normalising keeps the row AND makes it comparable.
  //
  // Loop safety, same argument as the title gate: the corrective UPDATE writes
  // integers, so the re-fired WHEN clause is false even with
  // PRAGMA recursive_triggers=ON.
  //
  // A REAL is cast, not parsed: strftime() would read a bare number as a
  // Julian day and turn 1788721449 into a date in the year 4.8 million. Text
  // that strftime cannot parse falls back to now() rather than to NULL, which
  // the NOT NULL column would reject -- losing the whole write to save a
  // timestamp.
  const tsNormalise = (col: string) => `
    CASE typeof(NEW.${col})
      WHEN 'integer' THEN NEW.${col}
      WHEN 'real' THEN CAST(NEW.${col} AS INTEGER)
      ELSE CAST(COALESCE(strftime('%s', NEW.${col}), strftime('%s','now')) AS INTEGER)
    END`
  const tsGateWhen = `typeof(NEW.created_at) != 'integer' OR typeof(NEW.updated_at) != 'integer'`
  const tsGateBody = `
    BEGIN
      UPDATE kanban_cards SET
        created_at = ${tsNormalise('created_at')},
        updated_at = ${tsNormalise('updated_at')}
      WHERE id = NEW.id;
    END
  `
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_timestamp_type_gate_insert
    AFTER INSERT ON kanban_cards
    FOR EACH ROW WHEN ${tsGateWhen}
    ${tsGateBody}
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_cards_timestamp_type_gate_update
    AFTER UPDATE OF created_at, updated_at ON kanban_cards
    FOR EACH ROW WHEN ${tsGateWhen}
    ${tsGateBody}
  `)

  // Same defect, same evening, same writer: kanban_comments.created_at carried
  // fifteen TEXT rows next to the twelve card rows -- one agent's ad-hoc
  // sqlite3 session, not an application path. Gating only the cards would leave
  // the protection half-built against a hazard that is demonstrably table-wide,
  // and a comment timestamp is what orders a card's history and dates its
  // entries; a TEXT one sorts above every integer sibling, so the newest
  // comment on such a card is whichever one went in wrong.
  //
  // Comments have no updated_at, so the gate is single-column; everything else
  // (self-healing over CHECK, loop safety, CAST for REAL, now() fallback over
  // NULL) is the argument written above, unchanged.
  const commentTsGateBody = `
    BEGIN
      UPDATE kanban_comments SET created_at = ${tsNormalise('created_at')} WHERE id = NEW.id;
    END
  `
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_comments_timestamp_type_gate_insert
    AFTER INSERT ON kanban_comments
    FOR EACH ROW WHEN typeof(NEW.created_at) != 'integer'
    ${commentTsGateBody}
  `)
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS kanban_comments_timestamp_type_gate_update
    AFTER UPDATE OF created_at ON kanban_comments
    FOR EACH ROW WHEN typeof(NEW.created_at) != 'integer'
    ${commentTsGateBody}
  `)

  // --- Kanban labels (tags) -----------------------------------------------
  // Labels are a separate registry (not hardcoded per-card strings) so the
  // same label can be reused across many cards and recolored in one place.
  // The colour itself is validated against the configured palette
  // (KANBAN_LABEL_COLORS) at the route layer, not hardcoded here.
  db.exec(`
    CREATE TABLE IF NOT EXISTS labels (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      color TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_labels (
      card_id TEXT NOT NULL,
      label_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (card_id, label_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_card_labels_label ON kanban_card_labels(label_id)`)

  // Blocker links: "this card is blocked by that card". A join table rather
  // than a single blocked_by column because a card genuinely waits on more
  // than one thing, and every schema change here costs a rebuild + a dashboard
  // restart the operator has to approve -- so the wider shape is paid for once.
  // Rows are deleted with either endpoint card (see deleteKanbanCard), so a
  // removed card cannot leave a dangling block on the board.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_card_blockers (
      card_id TEXT NOT NULL,
      blocker_id TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (card_id, blocker_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_card_blockers_blocker ON kanban_card_blockers(blocker_id)`)

  // --- Agent Messages ---
  // DDL lives in src/schema/agent-messages-ddl.ts, shared with the channel-coordinator's own
  // defensive table-creation call (src/channel-coordinator/ingest.ts) -- see that module's
  // comment for why (card 26ad5302: the two copies drifted silently before this). Worded this
  // way, not "CREATE TABLE", so agent-messages-ddl.test.ts's hand-copy regression guard (which
  // scans for that exact SQL phrase through to the next `agent_messages(`) does not false-match
  // across this comment into the real, unrelated idx_agent_messages_unseen CREATE INDEX below.
  // origin_note (card 06f062e4): the bus has no sender authentication -- from_agent is
  // self-declared and every sub-agent spawned under a parent shares that
  // parent's from_agent string, invisibly to the parent session and its
  // siblings (the 2026-07-12 self-fill-sweep incident's root cause: a
  // uat sub-session's message was indistinguishable from any other uat
  // session's, producing an unpinnable ~15-message contradictory dispute).
  // This does NOT add authentication (that needs per-agent bus credentials,
  // a bigger cross-fleet rollout, tracked separately) -- it's the cheap
  // half: an OPTIONAL, caller-supplied free-text tag a sub-agent can set to
  // distinguish itself from siblings sharing its parent identity, carried
  // through to delivery so a human/agent reading the message has SOMETHING
  // to go on. Self-declared, so it's an attributability aid, not a trust
  // boundary -- do not treat a present origin_note as proof of anything.
  // trace_id/span_id/parent_span_id (card def5a189): distributed trace context propagated by
  // message-router middleware. trace_id is the root trace identifier spanning an entire agent
  // chain (e.g. morning-chain); span_id is this message's own span identifier (nanoid);
  // parent_span_id is the sender's span_id, linking child back to parent in the waterfall.
  for (const stmt of AGENT_MESSAGES_DDL) db.exec(stmt)
  for (const stmt of AGENT_MESSAGES_ALTER_COLUMNS) {
    try {
      db.exec(stmt)
    } catch {
      // column already exists
    }
  }
  for (const stmt of BOT_LOOP_PAIRS_DDL) db.exec(stmt)
  // Koteg 27 (upstream 6b457343): trace_id/span_id/parent_span_id/priority/urgent/
  // stop_authorized are already in AGENT_MESSAGES_ALTER_COLUMNS above (our fork refactored the
  // same statements into src/schema/agent-messages-ddl.ts) -- only seen_at (F9: when the
  // recipient was seen to have the message, message-seen-sweep.ts) is actually new, added there
  // instead of inline to match that convention.
  try { db.exec('CREATE INDEX IF NOT EXISTS idx_agent_messages_unseen ON agent_messages(delivered_at) WHERE seen_at IS NULL') } catch { /* exists */ }
  // remote_ref (federated inbound rows: the sending peer's message id, the inbox `ref`) and
  // requeued_at/requeue_skipped_at (message-requeue-sweep, below) are also added here instead of
  // inline, same convention as seen_at above -- see src/schema/agent-messages-ddl.ts's
  // ALTER_COLUMNS array. priority/urgent/stop_authorized are likewise already added there
  // (Koteg 27 comment above); upstream's inline duplicates of all five are dropped.
  // UNBLOCKS925: the one named case besides STOP/urgent that may reach a busy pane. NULL for every older row and for
  // every row whose sender did not ask; the only stored value is 'unblocks' (src/web/unblocks-interrupt.ts). Unlike
  // urgent, the flag is the main agent's own explicit field on POST /api/messages, never inferred from the text.
  // affects_current_work is also in AGENT_MESSAGES_ALTER_COLUMNS above (card e3639e67 merge: it was
  // added inline here instead, which is exactly the drift class this file exists to prevent).

  // INVARIANT: a row that says 'delivered' must carry a delivered_at.
  //
  // On 2026-07-27 an operator bulk-closed a 28-row backlog with raw SQL that
  // set status without a timestamp. Nothing broke loudly -- but the queue,
  // which is the only signal we have for "what actually went out", started
  // claiming that messages had been delivered when they never left. It took an
  // hour of log archaeology to work out which of them the recipients had
  // genuinely received and which they had only read out of band, and the answer
  // was recoverable that day purely by luck.
  //
  // Enforced with a trigger rather than a CHECK constraint because SQLite
  // cannot add a CHECK to an existing table without rebuilding it, and this is
  // not worth a rebuild of the message log. Self-healing rather than ABORT:
  // aborting would turn a bookkeeping slip into a failed operation for the
  // caller, and the point is to keep the RECORD honest, not to police writers.
  // The row gets a timestamp AND -- if nothing else explains it -- a marker
  // saying it was closed without ever being delivered, so the distinction
  // survives in the data instead of in someone's memory.
  db.exec(`
    CREATE TRIGGER IF NOT EXISTS agent_messages_delivered_needs_ts
    AFTER UPDATE OF status ON agent_messages
    FOR EACH ROW WHEN NEW.status = 'delivered' AND NEW.delivered_at IS NULL
    BEGIN
      UPDATE agent_messages
         SET delivered_at = CAST(strftime('%s','now') AS INTEGER),
             result = COALESCE(result, 'closed-without-delivery')
       WHERE id = NEW.id;
    END
  `)

  // One-time L1 backfill: federation system ids are now stored lowercase, but
  // rows written by a pre-L1 build (an install that federated with a
  // display-cased id like "Teodor/agent") keep their old case. Left alone,
  // thread grouping and conversation history key on the exact string and
  // silently SPLIT such a peer into two threads once new lowercase rows
  // arrive. Fold the SYSTEM prefix of qualified rows in place (the agent
  // segment keeps its case -- it is the peer's namespace). Idempotent: an
  // already-lowercase prefix compares equal and is skipped, so this is a
  // safe no-op after the first run and on fresh installs.
  db.exec(`
    UPDATE agent_messages
       SET from_agent = lower(substr(from_agent, 1, instr(from_agent, '/') - 1)) || substr(from_agent, instr(from_agent, '/'))
     WHERE instr(from_agent, '/') > 0
       AND substr(from_agent, 1, instr(from_agent, '/') - 1) <> lower(substr(from_agent, 1, instr(from_agent, '/') - 1))
  `)
  db.exec(`
    UPDATE agent_messages
       SET to_agent = lower(substr(to_agent, 1, instr(to_agent, '/') - 1)) || substr(to_agent, instr(to_agent, '/'))
     WHERE instr(to_agent, '/') > 0
       AND substr(to_agent, 1, instr(to_agent, '/') - 1) <> lower(substr(to_agent, 1, instr(to_agent, '/') - 1))
  `)

  // --- Pending Channel Requests (Slack channel opt-in workflow) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_channel_requests (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      channel_name TEXT,
      user_id TEXT,
      requested_at INTEGER NOT NULL,
      resolved_at INTEGER,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','approved','denied'))
    )
  `)
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_pcr_agent_channel ON pending_channel_requests(agent, channel_id) WHERE status = 'pending'`)
  try { db.exec('ALTER TABLE pending_channel_requests ADD COLUMN resolved_at INTEGER') } catch { /* already exists */ }

  // --- Task Run History ---
  // Log every scheduled-task firing so the dashboard overview's "tasksToday"
  // survives dashboard restarts. Replaces the old store/task-run-history.json
  // which had a plain read-modify-write race under concurrent/restart.
  db.exec(`
    CREATE TABLE IF NOT EXISTS task_runs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL,
      agent TEXT NOT NULL,
      ts INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_task_runs_ts ON task_runs(ts)`)
  // Migration: add status column to task_runs (introduced 2026-06-13)
  try { db.exec(`ALTER TABLE task_runs ADD COLUMN status TEXT NOT NULL DEFAULT 'fired'`) } catch { /* already present */ }
  // Migration: completion bookkeeping (introduced 2026-08-26).
  //
  // `status` records how the DISPATCH went (fired / skipped / lost / ...) and is
  // stamped once, at injection time. It was the only column, so a run that had
  // been delivered and a run that had finished looked identical for ever --
  // 3269 'fired' rows on this install, zero completions. These two columns
  // record how the run ENDED, and are written by the post-fire watchdog sweep
  // that already computes exactly that and then threw the answer away.
  //
  // Deliberately additive: `status` keeps its meaning, so every existing query
  // and the historical rows stay valid. A NULL completed_at means "not closed",
  // which is the honest reading for every row written before this migration.
  try { db.exec(`ALTER TABLE task_runs ADD COLUMN completed_at INTEGER`) } catch { /* already present */ }
  try { db.exec(`ALTER TABLE task_runs ADD COLUMN outcome TEXT`) } catch { /* already present */ }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_task_runs_open ON task_runs(completed_at, ts)`)
  // Migration: delivery integrity (PROMPTCSONK923). What the session's own
  // transcript shows actually ARRIVED, compared with what was typed: 'intact',
  // 'intact-queued' (whole, but handed over inside a running turn, c8a6c2cc),
  // or how it broke ('head-lost', 'split', ...). NULL = not verified (remote
  // agent, command task, transcript not readable, or a row from before this
  // column). Separate from `status`, which says how the DISPATCH went and is
  // stamped before anything has arrived.
  try { db.exec(`ALTER TABLE task_runs ADD COLUMN delivery TEXT`) } catch { /* already present */ }
  // Backfill for SCHEDLOST915: terminal marker rows (lost, skipped, ...) were
  // inserted with completed_at NULL and so looked open for ever. A marker ends
  // when it is written. Idempotent: matches nothing once applied.
  db.exec(`UPDATE task_runs SET completed_at = ts
           WHERE completed_at IS NULL AND status NOT IN ('fired', 'fired_late', 'fired_busy')`)

  // --- Pending Scheduled Task Retries ---
  // Busy-skipped scheduled tasks used to live in an in-memory Map. On a
  // dashboard restart (or crash), the queue was lost -- even though the
  // operator had asked for the task to run, it silently disappeared.
  // This table persists each busy-retry across restarts so nothing is
  // dropped. When a row crosses the alert threshold, the alerting layer
  // stamps alert_sent_at before each Telegram send and clears it on
  // delivery failure, yielding at-least-once delivery with no double-
  // alerting on concurrent ticks. The scheduler itself never abandons:
  // it keeps retrying until the session frees up or the operator
  // cancels from the UI.
  db.exec(`
    CREATE TABLE IF NOT EXISTS pending_task_retries (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      task_name TEXT NOT NULL,
      agent_name TEXT NOT NULL,
      first_attempt INTEGER NOT NULL,
      last_attempt INTEGER NOT NULL,
      attempt_count INTEGER NOT NULL DEFAULT 1,
      last_reason TEXT,
      alert_sent_at INTEGER,
      UNIQUE(task_name, agent_name)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_pending_retries_first_attempt ON pending_task_retries(first_attempt)`)
  // Stage-2 escalation stamp (direct-to-owner channel alert), added
  // alongside the two-stage escalation redesign. Mirrors alert_sent_at
  // exactly (claim-before-send guard, cleared on delivery failure), just for
  // the later, bigger threshold.
  try { db.exec('ALTER TABLE pending_task_retries ADD COLUMN owner_alert_sent_at INTEGER') } catch { /* already exists */ }

  // Server-owned registry of scheduled tasks.
  // The task files live in ~/.claude/scheduled-tasks, which any same-user
  // process can write; the runner fires a task only if the sha256 of its
  // current files matches the hash recorded here when the server (API, seeder,
  // explicit operator CLI) last wrote/approved it. Kept in the DB on purpose,
  // NOT next to the files: a plant in the tasks dir cannot also plant its hash.
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_task_registry (
      name TEXT PRIMARY KEY,
      sha256 TEXT NOT NULL,
      source TEXT NOT NULL,
      registered_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS scheduled_task_registry_state (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS background_tasks (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      prompt TEXT NOT NULL,
      status TEXT NOT NULL DEFAULT 'running' CHECK(status IN ('running','done','failed','timeout')),
      tmux_session TEXT,
      started_at INTEGER NOT NULL,
      finished_at INTEGER,
      output TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_bg_tasks_agent ON background_tasks(agent_id, status)`)

  // --- Token Usage Monitoring ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS token_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent TEXT NOT NULL,
      session_id TEXT NOT NULL,
      timestamp INTEGER NOT NULL,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      model TEXT,
      content_preview TEXT,
      tool_name TEXT,
      task_title TEXT,
      project TEXT
    )
  `)
  // idx_token_usage_agent(agent) was a strict prefix of idx_token_usage_agent_ts(agent, timestamp):
  // every agent-only lookup is served by the composite, so it only cost ~5 MB and a write per row
  // (card db3903c9). Dropped on existing databases, no longer created on new ones.
  db.exec(`DROP INDEX IF EXISTS idx_token_usage_agent`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_ts ON token_usage(timestamp)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_token_usage_agent_ts ON token_usage(agent, timestamp)`)
  // Migrations for columns added after initial release
  try { db.exec('ALTER TABLE token_usage ADD COLUMN thinking_tokens INTEGER NOT NULL DEFAULT 0') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE token_usage ADD COLUMN model TEXT') } catch { /* already exists */ }

  // Drop old agent-led index and replace with agent-free key (card b774f057).
  // session_id is single-agent by definition; two different agents with the same
  // session_id + timestamp + tokens is a duplication bug, not a legitimate row.
  db.exec(`DROP INDEX IF EXISTS idx_token_usage_dedup`)
  db.exec(`
    DELETE FROM token_usage WHERE id NOT IN (
      SELECT MIN(id) FROM token_usage
      GROUP BY session_id, timestamp, input_tokens, output_tokens
    )
  `)
  db.exec(`CREATE UNIQUE INDEX IF NOT EXISTS idx_token_usage_dedup ON token_usage(session_id, timestamp, input_tokens, output_tokens)`)

  // Daily rollup of token_usage (card db3903c9). pruneTokenUsage folds every row it is about to
  // delete into this table first, so the raw log can keep a short retention window while the
  // long-range totals (per day, agent, model, project) survive indefinitely. `day` is the local
  // (Europe/Budapest) calendar date; model/project use '' instead of NULL so the primary key
  // actually deduplicates.
  db.exec(`
    CREATE TABLE IF NOT EXISTS token_usage_daily (
      day TEXT NOT NULL,
      agent TEXT NOT NULL,
      model TEXT NOT NULL DEFAULT '',
      project TEXT NOT NULL DEFAULT '',
      calls INTEGER NOT NULL DEFAULT 0,
      input_tokens INTEGER NOT NULL DEFAULT 0,
      output_tokens INTEGER NOT NULL DEFAULT 0,
      cache_read_tokens INTEGER NOT NULL DEFAULT 0,
      cache_creation_tokens INTEGER NOT NULL DEFAULT 0,
      thinking_tokens INTEGER NOT NULL DEFAULT 0,
      PRIMARY KEY (day, agent, model, project)
    )
  `)

  db.exec(`
    CREATE TABLE IF NOT EXISTS token_usage_cursors (
      file_path TEXT PRIMARY KEY,
      last_line INTEGER NOT NULL DEFAULT 0,
      last_size INTEGER NOT NULL DEFAULT 0
    )
  `)

  // --- LLM ledger (card e96d56c5, F4) ---
  // One row per non-Claude LLM call (local Ollama, Gemini, freellmapi) -- the Claude-equivalent
  // cost table already exists (token_usage, above) for Claude itself. draft_accepted starts NULL
  // and is filled in later, read back from the card's own Draft-Review comment once a human/gate
  // judges the draft (not knowable at call time).
  // card 1a3c6459 (WhiteHat2 F3 on e96d56c5): numeric columns CHECKed non-negative at the DB
  // layer, not just at the one caller we control today -- the ledger is appended from several
  // shell scripts (local-llm.sh, freellm-call.sh, gemini-offload-call.sh) plus a direct CLI
  // (store/llm-ledger-append.py --agent ... --claude-token-equiv -99999999), and a negative
  // "tokens saved" number silently corrupts the summary totals the local-LLM payoff decision
  // reads. `IS NULL OR` because every one of these stays optional (not knowable for every call
  // shape). INSERT/UPDATE violations throw; appendLlmLedgerRow's only caller with untrusted
  // numbers (the python CLI) already fails open around exactly this kind of exception.
  db.exec(`
    CREATE TABLE IF NOT EXISTS llm_ledger (
      id                  INTEGER PRIMARY KEY AUTOINCREMENT,
      ts                  INTEGER NOT NULL,
      agent_id            TEXT NOT NULL,
      card_id             TEXT,
      task_type           TEXT NOT NULL,
      provider            TEXT NOT NULL CHECK(provider IN ('local','gemini','freellm')),
      model               TEXT,
      ok                  INTEGER NOT NULL,
      fail_reason         TEXT,
      latency_ms          INTEGER CHECK(latency_ms IS NULL OR latency_ms >= 0),
      prompt_chars        INTEGER CHECK(prompt_chars IS NULL OR prompt_chars >= 0),
      response_chars      INTEGER CHECK(response_chars IS NULL OR response_chars >= 0),
      draft_accepted      INTEGER,
      claude_token_equiv  INTEGER CHECK(claude_token_equiv IS NULL OR claude_token_equiv >= 0)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_llm_ledger_ts ON llm_ledger(ts)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_llm_ledger_provider_ts ON llm_ledger(provider, ts)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_llm_ledger_agent_ts ON llm_ledger(agent_id, ts)`)

  // Per-agent daily budget override (claude_token_equiv/day), platform default in config-registry
  // (LLM_LEDGER_DEFAULT_DAILY_BUDGET). A missing row here means "use the platform default" --
  // rule 14 two-tier settings, no business value hardcoded.
  db.exec(`
    CREATE TABLE IF NOT EXISTS agent_llm_budget (
      agent_id      TEXT PRIMARY KEY,
      daily_budget  INTEGER NOT NULL,
      updated_at    INTEGER NOT NULL,
      updated_by    TEXT
    )
  `)

  // --- Idea Box ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_box (
      id TEXT PRIMARY KEY,
      title TEXT NOT NULL,
      description TEXT,
      category TEXT NOT NULL DEFAULT 'Egyéb',
      scope TEXT NOT NULL DEFAULT 'munka',
      status TEXT NOT NULL DEFAULT 'new' CHECK(status IN ('new','reviewed','kanban','rejected')),
      source TEXT NOT NULL DEFAULT 'marveen',
      kanban_id TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_box_status ON idea_box(status)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_box_category ON idea_box(category)`)
  // impact/effort scoring -- added after initial release; safe ALTER on existing DBs
  try { db.exec('ALTER TABLE idea_box ADD COLUMN impact INTEGER') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE idea_box ADD COLUMN effort INTEGER') } catch { /* already exists */ }
  // Migration: existing idea boxes predate the work/personal boundary.
  try { db.exec("ALTER TABLE idea_box ADD COLUMN scope TEXT NOT NULL DEFAULT 'munka'") } catch { /* column already exists */ }

  // --- Team notes ("Jegyzetek") ---
  // Small follow-ups ("I'll check it tomorrow") kept off the kanban board.
  // Deletion is soft: deleted_at/deleted_by/delete_reason keep the history
  // auditable, and the UI shows the last 7 days of deletions.
  db.exec(`
    CREATE TABLE IF NOT EXISTS team_notes (
      id TEXT PRIMARY KEY,
      assignee TEXT NOT NULL,
      content TEXT NOT NULL,
      due_date TEXT,
      created_at INTEGER NOT NULL,
      created_by TEXT NOT NULL,
      deleted_at INTEGER,
      deleted_by TEXT,
      delete_reason TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_team_notes_active ON team_notes(deleted_at, due_date)`)

  // --- Idea Comments ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_comments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idea_id TEXT NOT NULL,
      author TEXT NOT NULL,
      content TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_comments_idea ON idea_comments(idea_id)`)

  // --- Idea Attachments ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_attachments (
      id TEXT PRIMARY KEY,
      idea_id TEXT NOT NULL,
      filename TEXT NOT NULL,
      stored_path TEXT NOT NULL,
      mime TEXT NOT NULL,
      size INTEGER NOT NULL,
      extracted_text TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_attachments_idea ON idea_attachments(idea_id)`)

  // --- Idea Status Log ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS idea_status_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      idea_id TEXT NOT NULL,
      from_status TEXT,
      to_status TEXT NOT NULL,
      actor TEXT NOT NULL DEFAULT 'system',
      note TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_idea_status_log_idea ON idea_status_log(idea_id, created_at)`)

  // --- Tool Call Log (auto-recorder) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS tool_call_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      session_id TEXT NOT NULL,
      tool_name TEXT NOT NULL,
      input_summary TEXT,
      success INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_log_session ON tool_call_log(session_id, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_tool_log_ts ON tool_call_log(created_at)`)
  // Idempotent column additions -- guard with PRAGMA so second run does not error.
  const toolLogCols = (db.prepare('PRAGMA table_info(tool_call_log)').all() as { name: string }[]).map(r => r.name)
  if (!toolLogCols.includes('agent_id'))    db.exec('ALTER TABLE tool_call_log ADD COLUMN agent_id TEXT')
  if (!toolLogCols.includes('trace_id'))    db.exec('ALTER TABLE tool_call_log ADD COLUMN trace_id TEXT')
  if (!toolLogCols.includes('duration_ms')) db.exec('ALTER TABLE tool_call_log ADD COLUMN duration_ms INTEGER')

  // --- Skill Usage Log (persistent, no prune -- feeds dream-engine skill health) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS skill_usage (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      agent_id TEXT NOT NULL,
      skill_name TEXT NOT NULL,
      trigger_type TEXT NOT NULL CHECK(trigger_type IN ('tool_call', 'skill_read')),
      session_id TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_skill_usage_agent ON skill_usage(agent_id, created_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_skill_usage_skill ON skill_usage(skill_name, created_at)`)

  // --- Config Change Log (audit trail for /api/settings writes) ---
  // Background-only: no UI surfaces this table yet (product decision). For
  // secret settings, callers must pass null for old_value/new_value -- this
  // table only ever holds plaintext for non-secret registry entries.
  db.exec(`
    CREATE TABLE IF NOT EXISTS config_change_log (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key TEXT NOT NULL,
      old_value TEXT,
      new_value TEXT,
      actor TEXT NOT NULL DEFAULT 'unknown',
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_config_change_log_key ON config_change_log(key, created_at)`)

  // --- Store File Audit (fs-watch events on store/) ---
  // Records every write/rename in the store/ directory. Content is NEVER
  // stored -- only path, event type and file size. Sensitive files
  // (.dashboard-token, vault.json, .vault-key) are flagged so the UI can
  // render them without leaking values.
  db.exec(`
    CREATE TABLE IF NOT EXISTS store_file_audit (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      rel_path TEXT NOT NULL,
      event_type TEXT NOT NULL,
      is_sensitive INTEGER NOT NULL DEFAULT 0,
      file_size INTEGER,
      agent TEXT,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_store_file_audit_ts ON store_file_audit(created_at)`)
  // Migration: add agent column to installs that created the table before this column existed.
  try { db.exec(`ALTER TABLE store_file_audit ADD COLUMN agent TEXT`) } catch { /* column already exists */ }

  // --- CostOps (local cost ledger) ---
  // Read-mostly, FOCUS-inspired. cost_sources = provider/subscription origin,
  // cost_line_items = individual charge rows (estimate or provider-sourced).
  // No secrets/account IDs stored raw. Budgets are config-driven (costops/config.ts's
  // BudgetEntry, from store/costops-config.json) -- there is deliberately no separate
  // `budgets` DB table: an earlier draft of this schema had one, but it was never
  // read from or written to (config.budgets was always the actual source), so it was
  // a dead, unused second source of truth. Removed rather than wired up, since the
  // config file already covers this fully and a DB table would just be a sync burden
  // for no benefit.
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_sources (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      provider TEXT NOT NULL,
      source_type TEXT NOT NULL,
      account_ref TEXT,
      currency TEXT NOT NULL DEFAULT 'HUF',
      active INTEGER NOT NULL DEFAULT 1,
      notes TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`
    CREATE TABLE IF NOT EXISTS cost_line_items (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      source_id TEXT NOT NULL REFERENCES cost_sources(id),
      charge_period_start INTEGER NOT NULL,
      charge_period_end INTEGER NOT NULL,
      charge_category TEXT NOT NULL,
      service_name TEXT,
      usage_type TEXT,
      consumed_quantity REAL,
      consumed_unit TEXT,
      billed_cost REAL NOT NULL,
      effective_cost REAL,
      currency TEXT NOT NULL DEFAULT 'HUF',
      confidence TEXT NOT NULL,
      data_freshness INTEGER NOT NULL,
      source_ref TEXT,
      dedup_key TEXT UNIQUE,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cost_line_items_period ON cost_line_items(charge_period_start, charge_period_end)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_cost_line_items_source ON cost_line_items(source_id)`)

  // --- Vault SSH Keys (shared pool) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_ssh_keys (
      id TEXT PRIMARY KEY,
      label TEXT NOT NULL,
      username TEXT NOT NULL,
      vault_key_id TEXT NOT NULL,
      public_key TEXT NOT NULL,
      fingerprint TEXT NOT NULL,
      key_type TEXT NOT NULL DEFAULT 'ed25519',
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vault_ssh_keys_label ON vault_ssh_keys(label)`)

  // --- Vault SSH Servers ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS vault_ssh_servers (
      id TEXT PRIMARY KEY,
      name TEXT NOT NULL,
      host TEXT NOT NULL,
      port INTEGER NOT NULL DEFAULT 22,
      username TEXT NOT NULL,
      ssh_key_id TEXT REFERENCES vault_ssh_keys(id),
      description TEXT,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vault_ssh_servers_name ON vault_ssh_servers(name)`)
  // Migrations for installs that ran earlier schema versions. MUST run before
  // the ssh_key_id index below: on an install where vault_ssh_servers already
  // existed (pre-dating this column), CREATE TABLE IF NOT EXISTS above is a
  // no-op and never adds ssh_key_id -- indexing it before this ALTER TABLE
  // runs throws "no such column: ssh_key_id" and crashes startup entirely
  // (2026-07-01 incident: dashboard 502'd, crash-looped on every restart).
  // Drop legacy per-server key columns that are no longer written or read.
  // On older installs these were added via ALTER TABLE; fresh installs never had them.
  // SQLite 3.35+ is required; try-catch makes this a no-op on either scenario.
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN key_type') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN fingerprint') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN vault_key_id') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers DROP COLUMN key_expires_at') } catch { /* column absent or SQLite pre-3.35 */ }
  try { db.exec('ALTER TABLE vault_ssh_servers ADD COLUMN ssh_key_id TEXT REFERENCES vault_ssh_keys(id)') } catch { /* already exists */ }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_vault_ssh_servers_key ON vault_ssh_servers(ssh_key_id)`)

  // --- Approvals (HITL) ---
  db.exec(`
    CREATE TABLE IF NOT EXISTS approvals (
      id TEXT PRIMARY KEY,
      agent_id TEXT NOT NULL,
      category TEXT NOT NULL,
      action_description TEXT NOT NULL,
      action_payload TEXT,
      status TEXT NOT NULL DEFAULT 'pending'
        CHECK(status IN ('pending','approved','rejected','timeout')),
      timeout_at INTEGER,
      telegram_message_id INTEGER,
      requested_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER)),
      resolved_at INTEGER,
      resolved_by TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_status ON approvals(status, requested_at)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_agent ON approvals(agent_id, requested_at)`)
  // EMAILKAPU901 PR2: content-hash anchor + one-shot consumption. content_hash
  // pins an approval to the EXACT letter (sha256 over to+cc+subject+body,
  // computed by scripts/hooks/email-approval-gate.py); consumed_at is flipped
  // atomically by the gate on the first allowed send, so an approval can never
  // authorize two sends.
  try { db.exec('ALTER TABLE approvals ADD COLUMN content_hash TEXT') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE approvals ADD COLUMN consumed_at INTEGER') } catch { /* already exists */ }
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approvals_hash ON approvals(content_hash)`)
  // f2c5edb0: the gate only sees a send it can read in the command text, so a
  // letter sent by a script (ssh + a mailer run on another host) never flipped
  // consumed_at and one approved row could authorize a second send. Such a
  // sender now consumes on its own path (POST /api/approvals/:id/consume)
  // BEFORE the letter goes out. consumed_by names the consumer, consumed_ref
  // the Message-Id the sender generated up front, so the row says which letter
  // used it. Rows consumed by the gate leave both NULL.
  try { db.exec('ALTER TABLE approvals ADD COLUMN consumed_by TEXT') } catch { /* already exists */ }
  try { db.exec('ALTER TABLE approvals ADD COLUMN consumed_ref TEXT') } catch { /* already exists */ }
  // The sub-agent a row is GRANTED to (AGENT_TOKENS). A row the main agent
  // files (agent_id = main, often born approved via owner_approved_message_id)
  // may be acted on by a tool that runs under a sub-agent's OWN token; for_agent
  // names that sub-agent, and only it may consume the row with its token
  // (auth-gate.ts binding). Set once at creation, by a non-sub-agent principal
  // only; never updated. NULL (every older row) = no grant: the filer's own
  // token, and the main token, behave as before.
  try { db.exec('ALTER TABLE approvals ADD COLUMN for_agent TEXT') } catch { /* already exists */ }
  // APPROVALSLACK1030 (2): the request as it was posted into the owner's Slack DM, for the server's own reaction check.
  // The owner id is a SNAPSHOT taken at posting (a later change of SLACK_OWNER_USER_ID does not move an open request);
  // text_sha256 is over the exact posted text; decided_at closes the row once (a later reaction change only logs).
  // A security table: the db-write-gate denies an agent's write on it, like approvals.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_slack_posts (
      approval_id TEXT PRIMARY KEY,
      channel TEXT NOT NULL,
      ts TEXT NOT NULL,
      text_sha256 TEXT NOT NULL,
      owner_user_id TEXT NOT NULL,
      bot_user_id TEXT NOT NULL,
      posted_at INTEGER NOT NULL,
      decided_at INTEGER,
      decision TEXT,
      last_checked_ms INTEGER
    )
  `)
  // Dani 66059: the sweeper rotates by the last check, so old unanswered requests cannot starve a newer one.
  try { db.exec('ALTER TABLE approval_slack_posts ADD COLUMN last_checked_ms INTEGER') } catch { /* already exists */ }
  // APPROVALSLACK1030 B (the owner's decision of 11-04): the owner's typed reply decides too, read by the server.
  // content_basis: what the DM showed (envelope / server_filed / description); the reaction decides only on the first
  // two (#2452's rule), the reply on all three. reaction_mode / reply_mode: which decision this post was offered (a row
  // from before this change was a reaction post). decided_by_ts: the owner message that decided, unique per channel, so
  // one owner message decides one request. binding: thread / next_message. notice_ts: the server's own thread notice,
  // the only non-owner message the thread may hold before the owner's reply.
  for (const col of [
    'content_basis TEXT', 'reaction_mode INTEGER NOT NULL DEFAULT 1', 'reply_mode INTEGER NOT NULL DEFAULT 0',
    'decided_by_ts TEXT', 'binding TEXT', 'notice_ts TEXT',
    // APPROVALTAGEN1108: the language the post was made in (its words decide); NULL = hu, as every older row.
    'lang TEXT',
  ]) {
    try { db.exec(`ALTER TABLE approval_slack_posts ADD COLUMN ${col}`) } catch { /* already exists */ }
  }
  db.exec('CREATE UNIQUE INDEX IF NOT EXISTS idx_approval_slack_posts_decided_by ON approval_slack_posts(channel, decided_by_ts) WHERE decided_by_ts IS NOT NULL')
  // Every consume call leaves a row here, the refused ones too: a second send
  // attempt on a used approval is exactly the event worth seeing afterwards.
  // consumed_backfill is for a one-off data fix of rows a past send never
  // consumed; it is written by an operator script, never by the API.
  db.exec(`
    CREATE TABLE IF NOT EXISTS approval_events (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      approval_id TEXT NOT NULL,
      event TEXT NOT NULL CHECK(event IN ('consumed','consume_refused','consumed_backfill')),
      reason TEXT,
      actor TEXT,
      ref TEXT,
      created_at INTEGER NOT NULL DEFAULT (CAST(strftime('%s','now') AS INTEGER))
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_approval_events_approval ON approval_events(approval_id, created_at)`)

  // --- Control-bot custom commands (CMD920 3.12) ---
  // The owner's own slash commands. DB, not a file, so a later web admin writes
  // the same table; store/commands.json stays the import (into an EMPTY table)
  // and export path. The agent must not write this table: a sentence written
  // in one round would come back as an instruction in the next, bypassing the
  // envelope rule (routes/custom-commands.ts refuses agent-identified writes;
  // the bot shows updated_by/updated_at and asks once after a change).
  db.exec(`
    CREATE TABLE IF NOT EXISTS custom_commands (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      name TEXT NOT NULL UNIQUE,
      description TEXT NOT NULL DEFAULT '',
      kind TEXT NOT NULL CHECK(kind IN ('actions','prompt')),
      body TEXT NOT NULL,
      enabled INTEGER NOT NULL DEFAULT 1,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      updated_by TEXT NOT NULL,
      last_run_at INTEGER,
      last_run_definition_at INTEGER
    )
  `)

  // --- Owner write-command evidence, single use (#1530 review) ---
  // One row per Telegram message that has already authorised an owner WRITE
  // command (web/write-evidence.ts). The PRIMARY KEY is the single-use rule:
  // a second dispatch naming the same message is refused, across restarts.
  db.exec(`
    CREATE TABLE IF NOT EXISTS command_write_evidence (
      chat_id TEXT NOT NULL,
      message_id TEXT NOT NULL,
      used_at INTEGER NOT NULL,
      PRIMARY KEY (chat_id, message_id)
    )
  `)

  // --- Dashboard browser login (OPTIONAL; the bearer token stays primary) ---
  // Zero rows here = exactly the token-only behavior. A row is created only when
  // the operator opts in (Settings card or the dashboard-user CLI). No seeded
  // credentials -- the byte-copy-fresh-install rule forbids any default user.
  // password_hash is a PHC string (see web/password-hash.ts). username is
  // UNIQUE COLLATE NOCASE so logins are case-insensitive.
  db.exec(`
    CREATE TABLE IF NOT EXISTS dashboard_users (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      username TEXT NOT NULL UNIQUE COLLATE NOCASE,
      password_hash TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL,
      disabled INTEGER NOT NULL DEFAULT 0
    )
  `)
  // Browser login sessions. NOT named `sessions` -- that table already maps
  // Telegram chats to Claude session ids. Only sha256(session_id) is stored, so
  // a DB leak does not hand out live sessions. Rows survive dashboard restarts;
  // the in-memory cache in web/auth-sessions.ts rehydrates from here lazily.
  db.exec(`
    CREATE TABLE IF NOT EXISTS auth_sessions (
      id_hash TEXT PRIMARY KEY,
      user_id INTEGER NOT NULL,
      username TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_seen_at INTEGER NOT NULL,
      user_agent TEXT,
      remote_note TEXT
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_auth_sessions_user ON auth_sessions(user_id)`)

  // Per-device dashboard keys (AUTHPLAN1 #1). One row per enrolled device
  // (Bridge install, phone) so a single device can be revoked without rotating
  // the shared dashboard token. Only sha256(key) is stored -- the raw value is
  // shown once at mint time. expires_at is OPT-IN (null = lives until revoked;
  // a rarely used phone must not die silently). Zero rows = feature off; the
  // auth gate falls through exactly as before, so fresh installs see no change.
  db.exec(`
    CREATE TABLE IF NOT EXISTS device_keys (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      key_hash TEXT NOT NULL UNIQUE,
      name TEXT NOT NULL,
      created_at INTEGER NOT NULL,
      last_used_at INTEGER,
      expires_at INTEGER,
      install_id TEXT
    )
  `)
  // Bridge pairing (AUTHPLAN1 #2): links a device key to the SSH enrollment's
  // marveen-remote:<uuid> so revoking the key can drop the authorized_keys
  // line in the same step. Null for keys minted outside the pairing flow.
  try { db.exec(`ALTER TABLE device_keys ADD COLUMN install_id TEXT`) } catch { /* column already exists */ }
  // DASHOPERATOR1005: what a key may reach. 'full' = every existing key and the
  // default, so this column changes nothing until an 'operator' key is minted.
  try { db.exec(`ALTER TABLE device_keys ADD COLUMN scope TEXT NOT NULL DEFAULT 'full'`) } catch { /* column already exists */ }

  // Structured gate-verdict records (card 2bfa4c67, F2): a verdict comment's TEXT is parsed by
  // gate-closure-check.py and kanban-gate-completeness-guard.ts with a long, hard-won regex
  // pipeline (parser-fragility: 4b/4c CLAUDE.md rule-patches), and its `author` field comes from
  // the request BODY under the one shared dashboard token, so any caller can claim to be any gate
  // (WhiteHat2 1cdac111 F1). This table is an ADDITIVE, opt-in-read second source, not a
  // replacement: a new table + two columns on the existing design, zero rows = zero behavior
  // change, and reading it is gated on AGENT_VERDICT_RECORD (see kanban-verdicts.ts) everywhere it
  // is consulted. Rollback is `DROP TABLE kanban_verdicts` -- nothing else references it while the
  // flag is off, see kanban-verdicts.test.ts's rollback test.
  //
  // `author_verified`: per the plan-grilling verdict on this card (MikroB, load-bearing
  // assumption), the structured record does NOT by itself prove authorship while every agent still
  // shares one dashboard token (card 8ffa0c8a is the eventual network-level fix; card 2520b85a's
  // measurement-only slice observes but does not yet ENFORCE per-agent identity). So `author` is
  // resolved from an authenticated `agent:<id>` device key (card 84dcc5d4) when the caller
  // presents one, with `author_verified=1`; otherwise it falls back to the body's own claim with
  // `author_verified=0` -- stored, never silently upgraded, so a reader can tell "this really was
  // WhiteHat2" from "WhiteHat2 was merely claimed".
  //
  // `proposer`: RedHat 16225 (card 21abfe0b) -- the agent that proposed the FIX direction a gate is
  // now asked to verdict on. A gate must never verdict its own proposal (enforced at the route,
  // not here); a sibling (cybersec vs cybersec2) MAY, since they are different agents.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_verdicts (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      gate TEXT NOT NULL,
      verdict TEXT NOT NULL,
      sha TEXT,
      round INTEGER NOT NULL DEFAULT 1,
      findings_ref TEXT,
      proposer TEXT,
      author TEXT NOT NULL,
      author_verified INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_verdicts_card ON kanban_verdicts(card_id, created_at)`)

  // Structured gate-ASSIGNMENT records (card 2bfa4c67, requirement 3): which gates a card
  // requires, as a field instead of free prose in the description's "Gate: ..." line. APPEND-ONLY
  // (a new row per change, never an UPDATE) so this table doubles as its own audit trail --
  // `getKanbanGateAssignmentEvents` below reads the same rows a write produces, no separate event
  // table needed. Write access is restricted to the MikroB-only actor allowlist at the route layer
  // (kanban-verdicts.ts, reusing kanban-force-actors.ts's forceActors()), per the plan-grilling
  // verdict's requirement (2).
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_gate_assignments (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      gates TEXT NOT NULL,
      actor TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_gate_assignments_card ON kanban_gate_assignments(card_id, created_at)`)

  // Card 2bfa4c67 delta (RedHat B2 / WhiteHat W3, comments 16554/16573): who proposed the fix a
  // gate is now asked to verdict on, so a gate can never verdict its own proposal. The original
  // plan (derive the proposer from the request body, or from free-text comments) is forgeable
  // under the one shared dashboard token either way, and "fail closed if it cannot be derived"
  // (MikroB 16557) is itself a denial-of-service lever -- anyone holding the shared token could
  // block a legitimate gate with an ambiguous comment. So this table only ever gets a row from an
  // AUTHENTICATED agent:<id> device-key write (enforced at the route, not here); a card with no
  // row here simply has no verifiable proposer, and the exclusion is skipped rather than failing
  // closed. APPEND-ONLY: a new proposal (after a NO-GO/fix cycle) adds a row, the latest one wins.
  db.exec(`
    CREATE TABLE IF NOT EXISTS kanban_fix_proposals (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      card_id TEXT NOT NULL,
      proposer TEXT NOT NULL,
      created_at INTEGER NOT NULL
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_kanban_fix_proposals_card ON kanban_fix_proposals(card_id, created_at)`)
  // Card 2bfa4c67 round 2 (WhiteHat2 NO-GO, N5): the exclusion used to be "latest proposal wins",
  // so ANY later proposal from a different agent silently cleared an earlier, still-relevant
  // exclusion. `sha` scopes a proposal to the round it was written for (same convention as
  // kanban_verdicts.sha, bound to the latest REVIEW's own Gate-SHA -- see latestReviewGateSha in
  // kanban-gate-completeness-guard.ts) so the set-semantics fix below (N5) can tell "still this
  // round's proposal" from "an old round's, now irrelevant" without blocking a gate forever.
  // Nullable: additive, existing rows (written before this column existed) simply carry no scope
  // and fall back to the unscoped set-check (kanban-verdicts.ts).
  try { db.exec(`ALTER TABLE kanban_fix_proposals ADD COLUMN sha TEXT`) } catch { /* column already exists */ }

  // --- OTel Distributed Tracing (card def5a189) ---
  // SQLite-native span store. No external OTel SDK: spans are written via
  // /api/spans and the message-router middleware injects trace context into
  // agent_messages rows transparently (agents don't need to know about tracing).
  // trace_id: root identifier shared across the entire chain (generated once
  //   by the message-router for the root message, inherited by all children).
  // span_id: per-message unique id (nanoid).
  // parent_span_id: null for root; sender's span_id for downstream messages.
  // The tool_call_log.trace_id column (added by #274) holds the Claude Code
  // native tool_use_id (per-call span) -- a DIFFERENT, narrower concept. The
  // waterfall UI joins otel_spans (inter-agent latency) with tool_call_log
  // (intra-agent tool timing) via agent_id + time overlap.
  db.exec(`
    CREATE TABLE IF NOT EXISTS otel_spans (
      trace_id        TEXT NOT NULL,
      span_id         TEXT NOT NULL,
      parent_span_id  TEXT,
      agent_id        TEXT NOT NULL,
      operation       TEXT NOT NULL,
      start_ms        INTEGER NOT NULL,
      end_ms          INTEGER,
      status          TEXT NOT NULL DEFAULT 'ok' CHECK(status IN ('ok','error','timeout','running')),
      attributes      TEXT,
      PRIMARY KEY (trace_id, span_id)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_otel_spans_trace ON otel_spans(trace_id, start_ms)`)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_otel_spans_agent ON otel_spans(agent_id, start_ms)`)
  // Same reason as idx_convlog_created: the retention sweep filters on start_ms
  // alone, which neither composite index above can serve.
  db.exec(`CREATE INDEX IF NOT EXISTS idx_otel_spans_start ON otel_spans(start_ms)`)

  // One-shot migration (card 00c9fa38, testver a router zaras-egysegesitesrol -- card 99254564):
  // before card dbc0b4bf (this repo's own commit 85fcacb, 2026-09-04 19:19:24 +0200 -- fix(otel):
  // close the message span at DELIVERY) NOTHING ever closed a router span, success or failure. So
  // `status = 'running'` today means three different things at once: (1) genuinely still in
  // flight, (2) pre-dbc0b4bf junk that will NEVER be closed retroactively, (3) a POST-dbc0b4bf
  // failure that predates card 99254564's own fix (the router closed success but not its own
  // failures until that card). Meaning (2) makes `running` alone useless as a stuck-span
  // detector, which is exactly what the sibling card wants it to be able to answer cheaply.
  //
  // Splits (2) out with its own status: any row that was ALREADY 'running' with a start_ms before
  // the dbc0b4bf cutoff is relabelled 'legacy_unknown' -- not (1), not really (3) either, just
  // "we do not and cannot know what happened to this one". Everything created at or after the
  // cutoff keeps meaning exactly what its status says.
  //
  // Idempotent and safe on a fresh DB (whose CREATE TABLE above already carries the new value, so
  // sqlite_master.sql already matches and this block never fires): rebuilt on the same idiom as
  // the memories/kanban_cards CHECK-widening migrations elsewhere in this file, because SQLite has
  // no ALTER TABLE ... DROP/MODIFY CONSTRAINT.
  try {
    const current = db.prepare("SELECT sql FROM sqlite_master WHERE name='otel_spans'").get() as { sql: string } | undefined
    const hasLegacyStatus = !!current?.sql?.match(/'legacy_unknown'/)
    if (current?.sql && !hasLegacyStatus) {
      const DBC0B4BF_DELIVERY_CLOSE_CUTOFF_MS = 1788542364000
      db.exec(`
        CREATE TABLE otel_spans_new (
          trace_id        TEXT NOT NULL,
          span_id         TEXT NOT NULL,
          parent_span_id  TEXT,
          agent_id        TEXT NOT NULL,
          operation       TEXT NOT NULL,
          start_ms        INTEGER NOT NULL,
          end_ms          INTEGER,
          status          TEXT NOT NULL DEFAULT 'ok' CHECK(status IN ('ok','error','timeout','running','legacy_unknown')),
          attributes      TEXT,
          PRIMARY KEY (trace_id, span_id)
        );
        INSERT INTO otel_spans_new SELECT trace_id, span_id, parent_span_id, agent_id, operation, start_ms, end_ms,
          CASE
            WHEN status = 'running' AND start_ms < ${DBC0B4BF_DELIVERY_CLOSE_CUTOFF_MS} THEN 'legacy_unknown'
            ELSE status
          END,
          attributes
        FROM otel_spans;
        DROP TABLE otel_spans;
        ALTER TABLE otel_spans_new RENAME TO otel_spans;
        CREATE INDEX IF NOT EXISTS idx_otel_spans_trace ON otel_spans(trace_id, start_ms);
        CREATE INDEX IF NOT EXISTS idx_otel_spans_agent ON otel_spans(agent_id, start_ms);
      `)
      logger.info('otel_spans: relabelled pre-dbc0b4bf running rows to legacy_unknown (card 00c9fa38)')
    }
  } catch (err) {
    logger.warn({ err }, 'otel_spans: legacy_unknown migration failed, continuing with the existing schema')
  }

  // One-shot migration from the old JSON file (which had a read-modify-write
  // race). Import rows if they exist, then rename the file so we don't keep
  // re-importing. Wrapped in a transaction so a crash mid-import is safe.
  migrateTaskRunsFromJson()

  // --- Card checkpoints (card 8b9c2d40, Fazis 295ae6a3 F1.2) ---
  // Persist the git checkpoint commit + HEAD sha produced by store/agent-checkpoint.sh
  // per card. sha is the branchless commit under refs/mikrob/ckpt/<cardId>/<n>;
  // head_sha is the worktree HEAD at the moment the checkpoint was taken.
  // n counts from 1 within each card; PRIMARY KEY prevents duplicates.
  // REFERENCES kanban_cards(id): better-sqlite3 enforces FKs, so a checkpoint row
  // cannot outlive its card; deleteKanbanCard must sweep this table first (same
  // pattern as kanban_dependencies).
  migrateCardCheckpoints()

  // --- Telegram outbox (card ea3e7316, F2 Durable Telegram outbox with receipts) ---
  // A durable queue for outgoing Telegram sends that must survive a channel-process
  // restart (dead poller/tmux-server crash, card f490ae53) instead of being silently
  // lost. idempotency_key is UNIQUE so a retried enqueue of the same logical message
  // never creates a second row (no duplicate send). A failed delivery attempt stays
  // 'pending' and is retried (next_retry_at) -- the card's own spec has no give-up
  // condition, only a visibility warning after 3 consecutive failures (see
  // telegram-outbox.ts); 'failed' is a reserved terminal value for a future manual
  // intervention path, not written by anything in this round.
  db.exec(`
    CREATE TABLE IF NOT EXISTS telegram_outbox (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      chat_id TEXT NOT NULL,
      text TEXT NOT NULL,
      idempotency_key TEXT NOT NULL UNIQUE,
      status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','sent','failed')),
      attempts INTEGER NOT NULL DEFAULT 0,
      next_retry_at INTEGER NOT NULL,
      message_id INTEGER,
      last_error TEXT,
      created_at INTEGER NOT NULL,
      sent_at INTEGER
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_telegram_outbox_due ON telegram_outbox(status, next_retry_at)`)
}

// Exported so tests can run a down+re-up cycle on the same db handle (MikroB M1).
// The INDEX is on the table so it is dropped automatically with the table.
export function dropCardCheckpoints(): void {
  db.exec('DROP TABLE IF EXISTS card_checkpoints')
}

// Called from initDatabase() and from tests for the down+re-up cycle.
export function migrateCardCheckpoints(): void {
  db.exec(`
    CREATE TABLE IF NOT EXISTS card_checkpoints (
      card_id    TEXT    NOT NULL REFERENCES kanban_cards(id),
      n          INTEGER NOT NULL,
      sha        TEXT    NOT NULL,
      head_sha   TEXT    NOT NULL,
      agent      TEXT    NOT NULL,
      created_at INTEGER NOT NULL,
      PRIMARY KEY (card_id, n)
    )
  `)
  db.exec(`CREATE INDEX IF NOT EXISTS idx_card_checkpoints_card ON card_checkpoints(card_id)`)
}

function migrateTaskRunsFromJson(): void {
  const legacyPath = join(STORE_DIR, 'task-run-history.json')
  if (!existsSync(legacyPath)) return
  const existingCount = (db.prepare('SELECT COUNT(*) as c FROM task_runs').get() as { c: number }).c
  if (existingCount > 0) {
    // Already migrated in a previous run. Rename the file out of the way if
    // still present so the migration doesn't keep re-running with zero effect.
    try { renameSync(legacyPath, `${legacyPath}.migrated`) } catch { /* fine */ }
    return
  }
  try {
    const raw = readFileSync(legacyPath, 'utf-8')
    const arr = JSON.parse(raw)
    if (!Array.isArray(arr)) return
    const insert = db.prepare('INSERT INTO task_runs (name, agent, ts) VALUES (?, ?, ?)')
    const tx = db.transaction((rows: unknown[]) => {
      for (const e of rows) {
        if (!e || typeof e !== 'object') continue
        const { name, agent, ts } = e as { name?: unknown; agent?: unknown; ts?: unknown }
        if (typeof name !== 'string' || typeof agent !== 'string' || typeof ts !== 'number') continue
        insert.run(name, agent, ts)
      }
    })
    tx(arr)
    try { renameSync(legacyPath, `${legacyPath}.migrated`) } catch { /* fine */ }
  } catch { /* corrupt file, skip */ }
}

/** One row of the stuck-incident log. See the schema comment for what the table is FOR: the
 *  DETECTION and the DECISION, which nothing else records -- not the card history, which
 *  kanban_card_events and kanban_card_field_events already carry. */
export interface StuckIncidentInput {
  readonly cardId: string
  readonly assignee: string | null
  /** The guard's verdict, VERBATIM (e.g. `ALLOW`, `DENY:agent-busy`, `DENY:backoff(1200s)`). */
  readonly verdict: string
  readonly detectedAt: number
  readonly stalledMs: number
}

/** What `recordStuckIncident` did, so a caller (and a test) can tell the three cases apart without
 *  re-querying. `skipped` means the verdict was not a decision ABOUT a stuck card at all. */
export type StuckIncidentResult =
  | { readonly kind: 'opened'; readonly id: number }
  | { readonly kind: 'redetected'; readonly id: number; readonly detections: number }
  | { readonly kind: 'skipped'; readonly reason: string }

/**
 * Classify a guard verdict into a stored `action`, or refuse to store it at all.
 *
 * THE REASON IS THE TEXT UP TO THE FIRST `(` OR `:`, never an equality test against a list. Three of
 * the nine verdicts carry a payload in PARENTHESES -- `DENY:not-active(<status>)`,
 * `DENY:cap-reached(<count>)`, `DENY:backoff(<n>s)` -- measured from the script's own echo sites,
 * because the script's HEADER COMMENT disagrees with its code and says `DENY:backoff:<s>`. A list
 * kept in sync by hand with a script this repo does not own is a second source of truth waiting to
 * drift; a prefix read cannot drift.
 *
 * THREE KINDS, not two. `usage` and `card-not-found` are CALLING ERRORS, not verdicts about a card
 * (the distinction is MikroB's, from the corrected heartbeat D-section). Storing them would fold our
 * own bad calls into "how often did the system decide not to intervene" -- the table corrupting the
 * very number it exists to produce. They are skipped, and the caller is told why. `ledger-busy` is
 * the third kind: not a decision, not a caller mistake, but "could not evaluate" -- recorded as
 * `none_other` so it stays visible without inflating the denial count.
 *
 * THE VERDICT SET IS NOT FROZEN, and this function has already been wrong about its size once. It
 * was written against NINE reasons measured from the script's echo sites; `ledger-busy` (card
 * 09a3d52a) landed in the same afternoon and made it TEN. That is why the fallback STORES an
 * unrecognised reason rather than dropping it, and why nothing here is an equality test against a
 * frozen list: the script is owned by another card and moves on its own schedule.
 */
export function classifyStuckVerdict(
  verdict: string,
): { readonly action: string; readonly detail: string | null } | { readonly skip: string } {
  const v = verdict.trim()
  if (v === 'ALLOW') return { action: 'redispatch', detail: null }
  if (!v.startsWith('DENY:')) return { skip: `unrecognised verdict: ${v.slice(0, 24)}` }
  const rest = v.slice('DENY:'.length)
  const reason = rest.split(/[(:]/, 1)[0] ?? ''
  if (reason === 'usage' || reason === 'card-not-found') {
    return { skip: `calling error, not a decision about a card: ${reason}` }
  }
  // `ledger-busy` is a THIRD kind, and it arrived while this file was being written: the guard grew
  // it in card 09a3d52a (the ledger is now taken under a lock, and a missing lock REFUSES). It is
  // neither a decision nor a calling error -- the guard was asked and COULD NOT EVALUATE, because
  // another process held the lock.
  //
  // It is recorded, but as `none_other`, not `none_denied`. Folding it into `none_denied` would
  // inflate "how often did the system decide not to intervene" with occasions where nothing was
  // decided at all -- the same corruption that keeps usage/card-not-found out entirely, one step
  // milder. Dropping it instead would hide a real operational signal: repeated ledger-busy means
  // lock contention, and that is exactly the kind of thing this table should be able to show.
  if (reason === 'ledger-busy') return { action: 'none_other', detail: v }
  // Everything else IS a decision about a stuck card, including load-paused -- a real policy denial
  // the old six-item prose omitted. An unknown reason is still stored: the guard may grow reasons,
  // and a new one must be recordable rather than silently dropped. That is not hypothetical -- see
  // the paragraph above, which is a reason that appeared DURING this card.
  return { action: 'none_denied', detail: v }
}

/**
 * Record one stuck-card detection. ONE STALL IS ONE ROW: if an unresolved incident already exists
 * for the card, this bumps its `detections` instead of inserting. The D section runs every 10
 * minutes, so without that an hour-long stall would become six rows and the repeat count would be
 * measuring the HEARTBEAT FREQUENCY rather than the stalls.
 *
 * Never throws. Logging is not the control: a fault here must not change what the guard decided or
 * what it returns, so the caller can ignore the result entirely. The one thing it must not do is
 * pretend -- a failure returns `skipped` with the reason rather than a fake id.
 */
export function recordStuckIncident(input: StuckIncidentInput): StuckIncidentResult {
  const cls = classifyStuckVerdict(input.verdict)
  if ('skip' in cls) return { kind: 'skipped', reason: cls.skip }
  try {
    const db = getDb()
    const open = db
      .prepare(
        `SELECT id, detections FROM stuck_incidents WHERE card_id = ? AND resolved_at IS NULL`,
      )
      .get(input.cardId) as { id: number; detections: number } | undefined
    if (open) {
      db.prepare(`UPDATE stuck_incidents SET detections = detections + 1 WHERE id = ?`).run(open.id)
      return { kind: 'redetected', id: open.id, detections: open.detections + 1 }
    }
    const r = db
      .prepare(
        `INSERT INTO stuck_incidents
           (card_id, assignee_at_detection, detected_at, stalled_ms_at_detection, action, action_detail)
         VALUES (?, ?, ?, ?, ?, ?)`,
      )
      .run(
        input.cardId,
        input.assignee,
        Math.floor(input.detectedAt),
        Math.floor(input.stalledMs),
        cls.action,
        cls.detail,
      )
    return { kind: 'opened', id: Number(r.lastInsertRowid) }
  } catch (e) {
    return { kind: 'skipped', reason: `write failed: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/**
 * Record a sibling handover (rule 3a): MikroB's heartbeat D section reassigning a stuck card to the
 * assignee's sibling agent instead of re-dispatching to the same one. Called from
 * `redispatch-guard.sh sibling-handover`, in the same step the D section already does the PUT
 * assignee + agent start + dispatch, directly in place of the plain `reset` call it used to make.
 *
 * WHY THIS IS NOT `recordStuckIncident` WITH A NEW VERDICT STRING. That function bumps
 * `detections` on whatever incident is already open for the card -- correct for a re-observation of
 * the SAME stall, wrong here: `action` is one of the four columns the append-only trigger refuses to
 * rewrite (`OLD.action <> NEW.action` raises ABORT), so if an open incident already exists (e.g.
 * `none_denied` from the guard's own prior DENY calls), its action could never become
 * `sibling_handover` -- the handover would be invisible in the table, silently absorbed as a bumped
 * counter on a row still labelled as a plain denial. A handover is a DIFFERENT decision about the
 * SAME stall, not a re-observation of the old one, so it needs its own row.
 *
 * RESOLVE THEN REOPEN, atomically. The open incident (if any) is closed with `resolved_at` set to
 * the handover's own timestamp -- allowed once from NULL, per the append-only trigger -- and a new
 * row is inserted with `action = 'sibling_handover'`. Order matters under the partial unique index
 * (`idx_stuck_incidents_open`, one open row per card): resolving first is what lets the insert
 * succeed at all. Both statements run in one `db.transaction()` so a crash between them cannot leave
 * the card with zero open incidents recorded and the handover row missing, or two open rows.
 *
 * `resolved_by_event_id` is left NULL on purpose: that column is for the OTHER resolution path (card
 * d05d72b3, detecting resolution from existing event tables after the fact). A direct action the
 * caller already knows happened is a different kind of resolution than one inferred later, and the
 * NULL is what lets a reader later tell the two apart.
 *
 * Never throws, same posture as `recordStuckIncident`: a logging fault here must not stop the actual
 * handover (the PUT assignee + agent start + dispatch the caller already did before this call).
 */
export function recordSiblingHandover(input: {
  readonly cardId: string
  readonly oldAgent: string
  readonly newAgent: string
  readonly detectedAt: number
  readonly stalledMs: number
}): StuckIncidentResult {
  try {
    const database = getDb()
    const detectedAt = Math.floor(input.detectedAt)
    const id = database.transaction(() => {
      const open = database
        .prepare(`SELECT id FROM stuck_incidents WHERE card_id = ? AND resolved_at IS NULL`)
        .get(input.cardId) as { id: number } | undefined
      if (open) {
        database.prepare(`UPDATE stuck_incidents SET resolved_at = ? WHERE id = ?`).run(detectedAt, open.id)
      }
      const r = database
        .prepare(
          `INSERT INTO stuck_incidents
             (card_id, assignee_at_detection, detected_at, stalled_ms_at_detection, action, action_detail)
           VALUES (?, ?, ?, ?, 'sibling_handover', ?)`,
        )
        .run(
          input.cardId,
          input.oldAgent,
          detectedAt,
          Math.floor(input.stalledMs),
          `${input.oldAgent} -> ${input.newAgent}`,
        )
      return Number(r.lastInsertRowid)
    })()
    return { kind: 'opened', id }
  } catch (e) {
    return { kind: 'skipped', reason: `write failed: ${e instanceof Error ? e.message : String(e)}` }
  }
}

/** Which table a `resolved_by_event_id` points into -- see the column comment on the table. */
export type StuckIncidentEventTable = 'kanban_card_events' | 'kanban_card_field_events'

/**
 * Card d05d72b3: resolve an open stuck_incidents row from data the app ALREADY writes on every
 * relevant change, instead of a new explicit "resolve" call a caller would have to remember to
 * make -- the same "structural, not disciplinary" reasoning (code-quality rule 6) as the detection
 * side (878cd292). Called as a side effect of inserting the ONE qualifying event, immediately after
 * it lands, so "the first such event after detection" is simply "the one being written right now";
 * nothing needs to reconstruct order afterwards.
 *
 * QUALIFYING EVENTS, exactly as the card specifies, not broadened: a `kanban_card_events` row whose
 * `to_status` is `waiting` or `done`, or a `kanban_card_field_events` row whose `field` is `title` or
 * `assignee`. Callers pass the row they just inserted; this function does not itself decide whether
 * a change qualifies -- see the call sites in updateKanbanCard/moveKanbanCard/recordKanbanFieldChanges
 * for that filter, so the "which changes count" decision lives in ONE place per event kind, not
 * duplicated between a caller-side filter and a callee-side one that could drift apart.
 *
 * NEVER THROWS, same posture as recordStuckIncident/recordSiblingHandover -- a resolution fault
 * must not break an ordinary card write (an unrelated PUT/move failing because THIS side-effect hit
 * an error would be a much worse outcome than the incident staying open). Unlike the detection
 * side, though, the SAFE default here costs nothing to lean on: a missed resolution just leaves an
 * incident open one event longer, which the NEXT qualifying event (or the guard's own
 * DENY:progress reset) recovers from -- there is no equivalent to "a stuck card silently going
 * unhandled" on this side of the table.
 *
 * RACE-SAFE AND IDEMPOTENT VIA THE WHERE CLAUSE ALONE: `resolved_at IS NULL AND detected_at < ?` in
 * the SAME UPDATE means a second qualifying event for the same card (e.g. status AND title changed
 * in one PUT, so this runs twice) is simply a no-op the second time -- the first call already
 * cleared `resolved_at`, so the WHERE matches nothing. `detected_at < ?`, strictly less-than, is the
 * negative control the card asks for: an event that happened BEFORE detection must not resolve it
 * (this would only ever be reached in practice through a caller passing a stale timestamp, since a
 * NEWLY inserted event is by construction later than any earlier detection -- kept as a real WHERE
 * clause rather than trusted-by-construction, because a future caller might not hold that
 * invariant).
 */
export function maybeResolveStuckIncident(
  cardId: string,
  eventTable: StuckIncidentEventTable,
  eventId: number,
  atSec: number,
): void {
  try {
    db.prepare(
      `UPDATE stuck_incidents
         SET resolved_at = ?, resolved_by_event_id = ?, resolved_by_event_table = ?
       WHERE card_id = ? AND resolved_at IS NULL AND detected_at < ?`,
    ).run(atSec, eventId, eventTable, cardId, atSec)
  } catch {
    /* best effort -- see the fail-closed note above; never let this throw into a card write */
  }
}

/** One resolving event, described from its OWN table -- see recordSiblingHandover's comment for why
 *  a bare `resolved_by_event_id` cannot say which table to read. `description` is a short, human
 *  line built from that event's own columns (never re-derived or guessed); `null` if the row the id
 *  pointed to no longer exists (an event table is not append-only-guaranteed the way stuck_incidents
 *  itself is), so a dangling reference reads as "describable, but the target is gone" rather than
 *  throwing or silently pretending the incident was never resolved. */
export interface StuckIncidentResolution {
  readonly table: StuckIncidentEventTable
  readonly eventId: number
  readonly description: string | null
}

export interface StuckIncidentRecord {
  readonly id: number
  readonly cardId: string
  readonly assignee: string | null
  readonly detectedAt: number
  readonly action: string
  readonly actionDetail: string | null
  readonly detections: number
  readonly resolvedAt: number | null
  /** Seconds stuck: `resolvedAt - detectedAt` once resolved, or `now - detectedAt` while still open
   *  (card a2c452ff's own constraint: computed here from the two timestamps stuck_incidents already
   *  stores, never a third, duplicated duration column). */
  readonly durationSeconds: number
  readonly ongoing: boolean
  readonly resolution: StuckIncidentResolution | null
}

export interface StuckIncidentQuery {
  readonly cardId?: string
  readonly agent?: string
  /** Injectable for tests; defaults to the real clock. Only affects `durationSeconds` on incidents
   *  still open (`ongoing: true`) -- a resolved incident's duration never depends on "now". */
  readonly nowSec?: number
}

export interface StuckIncidentAnswers {
  /** Matching rows for the given filter (both, either, or neither of cardId/agent), newest first. */
  readonly incidents: readonly StuckIncidentRecord[]
  /** How many separate incidents THIS CARD has had, ever -- independent of any agent filter also
   *  passed in, so answering "how often did this card get stuck" does not silently narrow to "...
   *  while assigned to the one agent you happened to also filter on". Null when no cardId was given. */
  readonly repeatCountForCard: number | null
  /** Same idea, for the agent axis: how many separate incidents this agent has had across ALL its
   *  cards, independent of any cardId filter. Null when no agent was given. */
  readonly repeatCountForAgent: number | null
}

interface StuckIncidentRow {
  readonly id: number
  readonly card_id: string
  readonly assignee_at_detection: string | null
  readonly detected_at: number
  readonly action: string
  readonly action_detail: string | null
  readonly detections: number
  readonly resolved_at: number | null
  readonly resolved_by_event_id: number | null
  readonly resolved_by_event_table: string | null
}

function describeResolutionEvent(
  table: StuckIncidentEventTable,
  eventId: number,
): StuckIncidentResolution {
  if (table === 'kanban_card_events') {
    const row = db
      .prepare(`SELECT from_status, to_status FROM kanban_card_events WHERE id = ?`)
      .get(eventId) as { from_status: string | null; to_status: string } | undefined
    return {
      table,
      eventId,
      description: row ? `status: ${row.from_status ?? '(none)'} -> ${row.to_status}` : null,
    }
  }
  const row = db
    .prepare(`SELECT field, old_value, new_value FROM kanban_card_field_events WHERE id = ?`)
    .get(eventId) as { field: string; old_value: string | null; new_value: string | null } | undefined
  return {
    table,
    eventId,
    description: row ? `${row.field}: ${row.old_value ?? '(none)'} -> ${row.new_value ?? '(none)'}` : null,
  }
}

function describeStuckIncident(r: StuckIncidentRow, nowSec: number): StuckIncidentRecord {
  const ongoing = r.resolved_at == null
  const durationSeconds = (ongoing ? nowSec : r.resolved_at!) - r.detected_at
  let resolution: StuckIncidentResolution | null = null
  if (r.resolved_by_event_id != null && r.resolved_by_event_table != null) {
    resolution = describeResolutionEvent(
      r.resolved_by_event_table as StuckIncidentEventTable,
      r.resolved_by_event_id,
    )
  }
  return {
    id: r.id,
    cardId: r.card_id,
    assignee: r.assignee_at_detection,
    detectedAt: r.detected_at,
    action: r.action,
    actionDetail: r.action_detail,
    detections: r.detections,
    resolvedAt: r.resolved_at,
    durationSeconds,
    ongoing,
    resolution,
  }
}

/**
 * Card a2c452ff (4/4, parent f92671df): the card's four questions -- when did it get stuck, how
 * long, what resolved it, how often has this exact card/agent repeated -- answered from ONE call
 * against data 878cd292 and d05d72b3 already write, never a new write path of its own.
 */
export function getStuckIncidentAnswers(query: StuckIncidentQuery): StuckIncidentAnswers {
  const nowSec = query.nowSec ?? Math.floor(Date.now() / 1000)
  const conditions: string[] = []
  const params: unknown[] = []
  if (query.cardId) {
    conditions.push('card_id = ?')
    params.push(query.cardId)
  }
  if (query.agent) {
    conditions.push('assignee_at_detection = ?')
    params.push(query.agent)
  }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const rows = db
    .prepare(
      `SELECT id, card_id, assignee_at_detection, detected_at, action, action_detail, detections,
              resolved_at, resolved_by_event_id, resolved_by_event_table
         FROM stuck_incidents ${where}
        ORDER BY detected_at DESC`,
    )
    .all(...params) as StuckIncidentRow[]

  const repeatCountForCard = query.cardId
    ? (
        db.prepare(`SELECT COUNT(*) c FROM stuck_incidents WHERE card_id = ?`).get(query.cardId) as {
          c: number
        }
      ).c
    : null
  const repeatCountForAgent = query.agent
    ? (
        db
          .prepare(`SELECT COUNT(*) c FROM stuck_incidents WHERE assignee_at_detection = ?`)
          .get(query.agent) as { c: number }
      ).c
    : null

  return {
    incidents: rows.map((r) => describeStuckIncident(r, nowSec)),
    repeatCountForCard,
    repeatCountForAgent,
  }
}

// Card 7b0b822f: upstream's getStuckKanbanCards() (PULL, scans every non-done card on demand) vs
// this fork's stuck_incidents mechanism (EVENT-driven, a row only exists once heartbeat-consolidated's
// D section has actually ticked while a card was stalled, see getStuckIncidentAnswers above). These
// answer DIFFERENT questions and this function does not replace or feed the other: stuck_incidents is
// a historical log of past detections; this is a live snapshot of right-now idleness, with no
// dependency on the heartbeat having run at all (useful if the heartbeat itself is down, or before
// its first tick on a card). It is read-only and never writes to stuck_incidents.
//
// "Started-then-idle" (upstream's own term, card 5aaf7209): scoped to status === 'in_progress' only,
// the same scope the 10-minute heartbeat rule (root CLAUDE.md rule 3) already uses -- a `waiting`
// card is waiting on a gate, not stalled, and `planned`/`done`/`testing` were never "started" in that
// sense. Idle time is measured from the LATER of last_status_at (same derivation as
// listKanbanCards's own last_status_at: last kanban_card_events row, falling back to created_at) and
// the most recent NON-automated comment -- an `automated: true` comment (bulk/machine writer) must
// not look like human work-trace, per the same reasoning the automated flag itself was added for.
export const STUCK_KANBAN_IDLE_THRESHOLD_SEC = 600

export interface StuckKanbanCardSummary {
  readonly cardId: string
  readonly title: string
  readonly assignee: string | null
  readonly lastActivityAt: number
  readonly idleSeconds: number
}

export function getStuckKanbanCards(
  nowSec: number = Math.floor(Date.now() / 1000),
  idleThresholdSec: number = STUCK_KANBAN_IDLE_THRESHOLD_SEC,
): StuckKanbanCardSummary[] {
  const rows = db
    .prepare(
      `SELECT c.id, c.title, c.assignee,
              COALESCE((SELECT MAX(e.created_at) FROM kanban_card_events e WHERE e.card_id = c.id), c.created_at)
                AS last_status_at,
              (SELECT MAX(created_at) FROM kanban_comments WHERE card_id = c.id AND automated = 0) AS last_comment_at
         FROM kanban_cards c
        WHERE c.status = 'in_progress' AND c.archived_at IS NULL`,
    )
    .all() as Array<{
    id: string
    title: string
    assignee: string | null
    last_status_at: number
    last_comment_at: number | null
  }>

  return rows
    .map((r) => {
      const lastActivityAt = Math.max(r.last_status_at, r.last_comment_at ?? 0)
      return {
        cardId: r.id,
        title: r.title,
        assignee: r.assignee,
        lastActivityAt,
        idleSeconds: nowSec - lastActivityAt,
      }
    })
    .filter((s) => s.idleSeconds >= idleThresholdSec)
    .sort((a, b) => b.idleSeconds - a.idleSeconds)
}

export function getDb(): Database.Database {
  return db
}

/**
 * Close the database on the way out of the process (card 4306e862, test card a1c85a24).
 *
 * WHAT IT ACTUALLY BUYS, measured rather than assumed: closing the last connection in WAL
 * mode CHECKPOINTS the write-ahead log -- the rows move into the main `.db` file and the
 * `-wal` sidecar is removed. On a 500-row probe the main file went 4 KB -> 16 KB while a
 * 2.0 MB `-wal` disappeared.
 *
 * It does NOT prevent data loss, and this comment says so on purpose so nobody "simplifies"
 * the call away on the theory that it is only tidiness, nor panics that a missed call drops
 * writes. A process that exits WITHOUT closing leaves the rows in the `-wal`, and the next
 * open replays them: the same 500 rows were readable after an abrupt `process.exit(0)`.
 * What a missed close leaves behind is a STALE main file plus a growing `-wal` -- which
 * matters to anything reading the `.db` file directly (the repo's own backup scripts are
 * safe: they use `sqlite3 .backup` or `wal_checkpoint(TRUNCATE)` first).
 *
 * Swallows everything: this runs on the shutdown path, where the database may never have
 * been opened (a very early SIGTERM), and where throwing would replace an orderly exit with
 * a crash.
 */
export function closeDbForShutdown(): void {
  try {
    getDb().close()
  } catch {
    /* db may not be open yet, or already closed -- either way, keep exiting */
  }
}

// --- Scheduled-task registry ---

export interface ScheduledTaskRegistryRow {
  name: string
  sha256: string
  source: string
  registered_at: number
}

export function upsertScheduledTaskRegistry(name: string, sha256: string, source: string, nowSec = Math.floor(Date.now() / 1000)): void {
  db.prepare(`
    INSERT INTO scheduled_task_registry (name, sha256, source, registered_at)
    VALUES (?, ?, ?, ?)
    ON CONFLICT(name) DO UPDATE SET sha256 = excluded.sha256, source = excluded.source, registered_at = excluded.registered_at
  `).run(name, sha256, source, nowSec)
}

export function getScheduledTaskRegistryEntry(name: string): ScheduledTaskRegistryRow | undefined {
  return db.prepare('SELECT name, sha256, source, registered_at FROM scheduled_task_registry WHERE name = ?')
    .get(name) as ScheduledTaskRegistryRow | undefined
}

export function listScheduledTaskRegistry(): ScheduledTaskRegistryRow[] {
  return db.prepare('SELECT name, sha256, source, registered_at FROM scheduled_task_registry ORDER BY name')
    .all() as ScheduledTaskRegistryRow[]
}

export function deleteScheduledTaskRegistryEntry(name: string): boolean {
  return db.prepare('DELETE FROM scheduled_task_registry WHERE name = ?').run(name).changes > 0
}

export function getScheduledTaskRegistryState(key: string): string | undefined {
  const row = db.prepare('SELECT value FROM scheduled_task_registry_state WHERE key = ?').get(key) as { value: string } | undefined
  return row?.value
}

export function setScheduledTaskRegistryState(key: string, value: string): void {
  db.prepare(`
    INSERT INTO scheduled_task_registry_state (key, value) VALUES (?, ?)
    ON CONFLICT(key) DO UPDATE SET value = excluded.value
  `).run(key, value)
}

// --- Munkamenetek ---

export function getSession(chatId: string): { sessionId: string; messageCount: number } | undefined {
  const row = db
    .prepare('SELECT session_id, message_count FROM sessions WHERE chat_id = ?')
    .get(chatId) as { session_id: string; message_count: number } | undefined
  if (!row) return undefined
  return { sessionId: row.session_id, messageCount: row.message_count }
}

export function setSession(chatId: string, sessionId: string, messageCount = 0): void {
  db.prepare(
    'INSERT OR REPLACE INTO sessions (chat_id, session_id, updated_at, message_count) VALUES (?, ?, ?, ?)'
  ).run(chatId, sessionId, Math.floor(Date.now() / 1000), messageCount)
}

export function incrementSessionCount(chatId: string): number {
  db.prepare('UPDATE sessions SET message_count = message_count + 1 WHERE chat_id = ?').run(chatId)
  const row = db.prepare('SELECT message_count FROM sessions WHERE chat_id = ?').get(chatId) as { message_count: number } | undefined
  return row?.message_count ?? 0
}

export function clearSession(chatId: string): void {
  db.prepare('DELETE FROM sessions WHERE chat_id = ?').run(chatId)
}

// --- Dashboard users (optional browser login) ---

export interface DashboardUser {
  id: number
  username: string
  password_hash: string
  created_at: number
  updated_at: number
  disabled: number
}

export type DashboardUserPublic = Omit<DashboardUser, 'password_hash'>

export function createDashboardUser(username: string, passwordHash: string): DashboardUser {
  const now = Math.floor(Date.now() / 1000)
  const info = db
    .prepare('INSERT INTO dashboard_users (username, password_hash, created_at, updated_at) VALUES (?, ?, ?, ?)')
    .run(username, passwordHash, now, now)
  return { id: Number(info.lastInsertRowid), username, password_hash: passwordHash, created_at: now, updated_at: now, disabled: 0 }
}

export function getDashboardUser(username: string): DashboardUser | undefined {
  return db
    .prepare('SELECT * FROM dashboard_users WHERE username = ? COLLATE NOCASE')
    .get(username) as DashboardUser | undefined
}

export function listDashboardUsers(): DashboardUserPublic[] {
  return db
    .prepare('SELECT id, username, created_at, updated_at, disabled FROM dashboard_users ORDER BY username COLLATE NOCASE')
    .all() as DashboardUserPublic[]
}

// enabled-only count feeds `login_available`; total count feeds `setup_required`.
export function countDashboardUsers(includeDisabled = false): number {
  const sql = includeDisabled
    ? 'SELECT COUNT(*) AS c FROM dashboard_users'
    : 'SELECT COUNT(*) AS c FROM dashboard_users WHERE disabled = 0'
  return (db.prepare(sql).get() as { c: number }).c
}

export function updateDashboardUserPassword(userId: number, passwordHash: string): void {
  db.prepare('UPDATE dashboard_users SET password_hash = ?, updated_at = ? WHERE id = ?')
    .run(passwordHash, Math.floor(Date.now() / 1000), userId)
}

export function deleteDashboardUser(username: string): boolean {
  const info = db.prepare('DELETE FROM dashboard_users WHERE username = ? COLLATE NOCASE').run(username)
  return info.changes > 0
}

// --- Memória ---

export interface Memory {
  id: number
  chat_id: string
  topic_key: string | null
  content: string
  sector: 'semantic' | 'episodic'
  salience: number
  created_at: number
  accessed_at: number
  agent_id: string
  category: string  // 'hot' | 'warm' | 'cold' | 'shared'
  auto_generated: number
  keywords: string | null
  embedding: string | null
  // Card 84dcc5d4: the authenticated per-agent device-key name this write resolved to, or NULL
  // for a write made with the shared dashboard token (unauthenticated agent_id, see migration
  // above). Optional in callers that select a column subset.
  written_by_agent_key?: string | null
  /** Unix seconds when the author took it back; null while it stands. */
  retracted_at?: number | null
  /** Comma-separated ids this row replaced (and retracted); null when none. */
  supersedes?: string | null
}

export function saveMemory(
  chatId: string,
  content: string,
  sector: 'semantic' | 'episodic',
  topicKey?: string,
  // Owner of the row. The column default at the DB level is the literal
  // 'marveen' (ALTER TABLE ... DEFAULT 'marveen'), but every per-agent reader
  // filters on `agent_id = ?` with the REAL main agent id (MAIN_AGENT_ID,
  // env-overridable) -- on an install whose main agent id is anything else
  // (this one: 'mikrob'), a row that relied on the column default was
  // invisible to that agent's own memory reads/search. Measured: src/memory.ts
  // calls this for the semantic recall path and the nightly daily-log digest,
  // both main-agent-owned.
  agentId: string = MAIN_AGENT_ID
): void {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO memories (chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id) VALUES (?, ?, ?, ?, 1.0, ?, ?, ?)'
  ).run(chatId, topicKey ?? null, content, sector, now, now, agentId)
  const id = Number(info.lastInsertRowid)
  // The row now lands in the owner's list, so a cached copy of that list is stale.
  memoryCacheInvalidate(agentId)

  // Fire-and-forget embedding, the same shape saveAgentMemory already uses (card f27c999b,
  // adopted from upstream). This path had none, so a row written here reached semantic search
  // only after backfillEmbeddings() ran -- and that runs at STARTUP (index.ts), not on a timer.
  //
  // MEASURED before adopting, because the note that asked for this (and my own restatement of it)
  // overstated the effect: 0 of 1509 rows on this install are unvectorised, including all 20
  // nightly daily-log digest rows. The backfill is doing its job. What this fixes is the WINDOW,
  // not a permanent hole: a memory written at 02:00 is unsearchable until the next restart, which
  // can be a day away, and the guarantee currently depends on a sweep nobody schedules.
  generateEmbedding(content).then(emb => {
    if (emb) {
      db.prepare('UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND content = ? AND keywords IS ?').run(JSON.stringify(emb), embedIdentity(), id, content, null)
      forgetCachedEmbedding(id)
    }
  }).catch(() => {})
}

// Build a safe FTS5 MATCH expression from a free-form user query.
//
// FTS5 treats AND / OR / NOT / NEAR as reserved operators only when uppercase
// and unquoted -- so we lowercase everything, which turns them into ordinary
// search terms. We also cap the number and length of tokens to bound query
// cost (the sanitizer previously allowed an arbitrary-length prefix expansion
// that could make a single request scan the entire index).
function ftsQueryTokens(query: string): string[] {
  const MAX_TOKENS = 20
  const MAX_TOKEN_LEN = 64
  const sanitized = query
    .toLowerCase()
    // Replace punctuation with a space (not delete) so "rank-check" / "serper.dev"
    // tokenize the same way unicode61 indexed them (rank + check), instead of
    // fusing into a single unfindable token "rankcheck".
    .replace(/[^\p{L}\p{N}\s]/gu, ' ')
    .trim()
  if (!sanitized) return []
  return sanitized
    .split(/\s+/)
    .filter((t) => t.length > 0)
    .slice(0, MAX_TOKENS)
    .map((t) => t.slice(0, MAX_TOKEN_LEN))
}

export function buildFtsMatchExpression(query: string, join: 'AND' | 'OR' = 'AND'): string {
  const tokens = ftsQueryTokens(query).map((t) => t + '*')
  // A space between FTS5 terms is an implicit AND, so the default keeps the
  // strict behaviour. 'OR' is the plain OR join; the relaxed pass itself uses
  // buildRelaxedFtsExpression, which also drops the filler words.
  return join === 'OR' ? tokens.join(' OR ') : tokens.join(' ')
}

/**
 * The OR expression the relaxed pass runs: the query's
 * tokens minus filler words and one-character tokens.
 *
 * Measured on the live store, 2026-09-23: `zebra a hogy nem` returned ~50 rows,
 * none about zebras -- `a*`, `hogy*` and `nem*` prefix-match nearly every
 * Hungarian memory. A one-character token is the same hazard in general form:
 * `x*` is every word starting with x. What is left is the query's content, and
 * only content may rescue a query the strict pass could not answer. Empty when
 * nothing but filler remains, and then no relaxed pass runs at all.
 *
 * A token of digits only (of two or more characters) IS content and stays:
 * searching by an amount or an ID is common (`mennyi 5000` must find the
 * "napi limit 5000" row). The cost is known: FTS5 splits every date
 * (`2026-09-23` -> `2026`, `09`, `23`), so a year in an otherwise unmatched
 * query rescues every memory dated that year. Those rows come back labelled
 * relaxed, and strict=1 still answers only on a real match.
 */
export function buildRelaxedFtsExpression(query: string): string {
  return ftsQueryTokens(query)
    .filter((t) => t.length > 1 && !isSearchStopword(t))
    .map((t) => t + '*')
    .join(' OR ')
}

/**
 * Run an FTS query strictly first, and only if that finds nothing, run it again
 * with the tokens ORed together.
 *
 * Why a fallback and not a plain OR: joining with a space makes every word of
 * the question mandatory, so a naturally phrased question returns zero rows
 * while its keywords return the right memory at rank 1 (GH #1025 measured
 * "meddig tart a felmondasi ido" -> 0 results, "felmondasi ido" -> the correct
 * memory, first place; the store contained the answer, and the word "meddig"
 * simply appears in no memory). Switching to OR outright would relax every
 * query that works today, including the ones AND already answers well. This
 * keeps AND's precision where AND has an answer and only relaxes where the
 * alternative is nothing at all, which is what the caller was getting.
 *
 * A single-token query has nothing to relax, so it runs once.
 */
/**
 * Strict AND first, then -- only when the caller allows it -- an OR pass.
 *
 * The OR pass is genuinely useful and genuinely dangerous, and which one it is
 * depends entirely on whether the caller is told it happened. Measured: a query
 * whose every real term matched nothing still returned a row, because dropping
 * the terms left two ordinary filler words that occur in unrelated memories.
 * A caller reading that answer sees a recall; there was none.
 *
 * So the relaxation STAYS ON by default, and the strictness is what a caller
 * opts into. That order matters and was measured the hard way: the relaxation
 * exists because a naturally phrased question ("meddig tart a felmondasi ido")
 * found nothing while the memory sat there, and turning it off by default
 * would bring that back -- a false negative on real knowledge, which is worse
 * than a generous answer that says it was generous.
 *
 * What was missing is not strictness, it is the LABEL: whether a relaxation
 * happened has to reach the caller, so "we have no memory of this" can be
 * distinguished from "the search worked hard to find something". Callers that
 * need the hard answer pass allowRelaxed=false and get silence when there is
 * no strict match.
 */
// ` AND <col> >= ? AND <col> <= ?` for an optional created_at window (card
// f90928e3), plus its bound parameters. Every memory read path appends this to
// its WHERE so the window is applied in SQL, ahead of any LIMIT.
function tsClause(col: string, range?: TsRange): { sql: string; params: number[] } {
  return range
    ? { sql: ` AND ${col} >= ? AND ${col} <= ?`, params: [range.fromTs, range.toTs] }
    : { sql: '', params: [] }
}

function ftsWithOrFallback<T>(
  query: string,
  run: (terms: string) => T[],
  allowRelaxed = true,
): { rows: T[]; relaxed: boolean } {
  const strict = buildFtsMatchExpression(query)
  if (!strict) return { rows: [], relaxed: false }
  const rows = run(strict)
  if (rows.length > 0) return { rows, relaxed: false }
  if (!allowRelaxed) return { rows, relaxed: false }
  // Filler words never reach this pass. With only filler
  // left there is nothing to relax to, and the honest answer is the strict one.
  const relaxedTerms = buildRelaxedFtsExpression(query)
  if (!relaxedTerms || relaxedTerms === strict) return { rows, relaxed: false }
  return { rows: run(relaxedTerms), relaxed: true }
}

// -- Recency-weighted retrieval (Roitman 17.4.2) --
//
// score = λ·relevance + (1−λ)·recency, where recency = exp(−age/τ). Pure
// keyword rank returns whichever memory FTS scores highest regardless of age,
// so a stale fact ("reply tool down") can outrank its own correction ("reply
// tool up"). The blend keeps relevance dominant (λ = 0.7) but breaks
// near-ties in favour of the newer memory.
//
// FTS5 `rank` is bm25: negative, more negative = better. Normalized to 0..1
// via −rank/(1−rank) (monotonic, no unbounded tail). The blend runs in JS on
// an oversampled candidate set rather than in SQL so it does not depend on
// SQLite being compiled with math functions, and stays unit-testable.
export const RECENCY_LAMBDA = 0.7
export const RECENCY_TAU_SEC = 7 * 86400
// Candidates fetched per requested row before re-ranking. Bounded so a broad
// query still touches at most 4x the requested rows.
const RECENCY_OVERSAMPLE = 4

export interface RecencyRankable {
  rank: number
  created_at: number
}

export function recencyWeightedScore(
  row: RecencyRankable,
  nowSec: number,
  lambda = RECENCY_LAMBDA,
  tauSec = RECENCY_TAU_SEC,
): number {
  const relevance = row.rank < 0 ? -row.rank / (1 - row.rank) : 0
  const ageSec = Math.max(0, nowSec - row.created_at)
  const recency = Math.exp(-ageSec / tauSec)
  return lambda * relevance + (1 - lambda) * recency
}

export function reRankByRecency<T extends RecencyRankable>(
  rows: T[],
  limit: number,
  nowSec: number = Math.floor(Date.now() / 1000),
): T[] {
  return rows
    .map((row) => ({ row, score: recencyWeightedScore(row, nowSec) }))
    .sort((a, b) => b.score - a.score)
    .slice(0, limit)
    .map((x) => x.row)
}

// Strip the FTS rank column the oversampled queries select for re-ranking, so
// the public return shape stays exactly Memory.
function withoutRank<T extends { rank: number }>(rows: T[]): Omit<T, 'rank'>[] {
  return rows.map(({ rank: _rank, ...rest }) => rest)
}

export function searchMemories(
  query: string,
  chatId: string,
  limit = 3,
  allowRelaxed = true,
  category?: string,
  // Same label searchAgentMemories reports. Without it the no-agent branch of
  // the endpoint said `relaxed=false` whatever this function actually did.
  trace?: { relaxed: boolean },
  range?: TsRange,
): Memory[] {
  try {
    const dt = tsClause('m.created_at', range)
    const { rows, relaxed } = ftsWithOrFallback(query, (terms) =>
      db.prepare(
        `SELECT m.*, f.rank AS rank FROM memories m
         JOIN memories_fts f ON m.id = f.rowid
         WHERE f.memories_fts MATCH ? AND m.chat_id = ?${category ? ' AND m.category = ?' : ''} AND m.retracted_at IS NULL${dt.sql}
         ORDER BY rank
         LIMIT ?`
      ).all(terms, chatId, ...(category ? [category] : []), ...dt.params, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[]
      , allowRelaxed)
    if (trace) trace.relaxed = relaxed
    return withoutRank(reRankByRecency(rows, limit)) as Memory[]
  } catch {
    return []
  }
}

export function recentMemories(chatId: string, limit = 5): Memory[] {
  return db
    .prepare('SELECT * FROM memories WHERE chat_id = ? AND retracted_at IS NULL ORDER BY accessed_at DESC LIMIT ?')
    .all(chatId, limit) as Memory[]
}

export function touchMemory(id: number): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'UPDATE memories SET accessed_at = ?, salience = MIN(salience + 0.1, 5.0) WHERE id = ?'
  ).run(now, id)
}

// Mark a batch of memories as just-recalled (bumps accessed_at only). Used by
// the agent-memory read endpoint so that accessed_at reflects real usage --
// without this, agent memories keep accessed_at == created_at forever and any
// "not accessed in N days" staleness check (e.g. the Dream Engine hygiene pass)
// treats even freshly-recalled memories as stale. Salience is intentionally
// left untouched here; this is a lightweight recency stamp, not a ranking bump.
export function touchMemoriesAccessed(ids: number[]): void {
  if (ids.length === 0) return
  const now = Math.floor(Date.now() / 1000)
  const placeholders = ids.map(() => '?').join(',')
  db.prepare(`UPDATE memories SET accessed_at = ? WHERE id IN (${placeholders})`).run(now, ...ids)
}

export function decayMemories(): void {
  const oneWeekAgo = Math.floor(Date.now() / 1000) - 7 * 86400
  // Gentler decay: 0.5% per day, only for memories older than 1 week
  // Never delete -- salience just goes lower but memories persist
  db.prepare('UPDATE memories SET salience = MAX(salience * 0.995, 0.01) WHERE created_at < ?').run(oneWeekAgo)
}

export function getMemoriesForChat(chatId: string, limit = 10, offset = 0, category?: string, range?: TsRange): Memory[] {
  // id DESC tie-break (#947): accessed_at has 1-second granularity, so a bulk
  // import leaves hundreds of rows sharing one value; without a stable
  // secondary sort SQLite may order the ties differently between queries, and
  // LIMIT/OFFSET over them can repeat a row on one page and never return
  // another. id is the unique insertion order, so it makes paging total.
  //
  // The category goes INTO the query. It used to be a post-filter in the
  // route, applied after this function had already cut to `limit`: measured
  // 2026-10-17 on the owner store, the dashboard Hot tab (no agent filter,
  // limit 50) showed 6 of 115 hot memories.
  //
  // The date range (card f90928e3) goes into the query for the same reason.
  const dt = tsClause('created_at', range)
  return db
    .prepare(`SELECT * FROM memories WHERE chat_id = ?${category ? ' AND category = ?' : ''} AND retracted_at IS NULL${dt.sql} ORDER BY accessed_at DESC, id DESC LIMIT ? OFFSET ?`)
    .all(chatId, ...(category ? [category] : []), ...dt.params, limit, offset) as Memory[]
}

// --- In-process memory cache (TTL-based) ---
//
// Avoids a SQLite round-trip on every context-fetch by keeping the most
// recently read agent memory lists in a Map for up to MEMORY_CACHE_TTL_MS.
// Writers are responsible for evicting what they invalidate: saveAgentMemory
// and updateMemory evict the affected agent(s), and a write touching a
// 'shared' memory clears everything, because a shared row appears in EVERY
// agent's list (see getAgentMemories). Miss an eviction and the listing serves
// pre-write data for up to a minute, with nothing in the response to show it.
// The cache is intentionally coarse-grained (per agentId+limit+category) to
// stay simple and safe under concurrent async paths.

const MEMORY_CACHE_TTL_MS = 60_000

interface MemoryCacheEntry {
  value: Memory[]
  expiresAt: number
}

const memoryCache = new Map<string, MemoryCacheEntry>()

function memoryCacheGet(key: string): Memory[] | null {
  const entry = memoryCache.get(key)
  if (!entry || Date.now() > entry.expiresAt) {
    memoryCache.delete(key)
    return null
  }
  return entry.value
}

function memoryCacheSet(key: string, value: Memory[]): void {
  memoryCache.set(key, { value, expiresAt: Date.now() + MEMORY_CACHE_TTL_MS })
}

function memoryCacheInvalidate(agentId: string): void {
  for (const key of memoryCache.keys()) {
    if (key.startsWith(`${agentId}:`)) memoryCache.delete(key)
  }
}

/** Exposed for tests and diagnostics only. */
export function clearMemoryCache(): void {
  memoryCache.clear()
  embeddingCache.clear()
}

/** Exposed for tests only. */
export function getMemoryCacheSize(): number {
  return memoryCache.size
}

export function saveAgentMemory(
  agentId: string,
  content: string,
  category: string,  // hot, warm, cold, shared
  keywords?: string,
  autoGenerated: boolean = false,
  // Card 84dcc5d4: the authenticated per-agent device-key name the caller resolved to, or
  // undefined/null when the write used the shared dashboard token (every existing call site
  // except the POST /api/memories handler passes nothing, which is unchanged behaviour).
  writtenByAgentKey?: string | null
): { id: number } {
  // NOT switched to insertMemoryRow (upstream's refactor, adopted below for the daily-log mirror
  // call sites, which never need written_by_agent_key): that helper has no parameter for it, and
  // this is the ONE call site that writes it (card 84dcc5d4) -- routing through the helper would
  // silently drop the per-agent-key write attribution.
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO memories (chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id, category, auto_generated, keywords, written_by_agent_key) VALUES (?, ?, ?, ?, 1.0, ?, ?, ?, ?, ?, ?, ?)'
  ).run(ALLOWED_CHAT_ID, null, content, 'semantic', now, now, agentId, category, autoGenerated ? 1 : 0, keywords ?? null, writtenByAgentKey ?? null)
  const id = Number(info.lastInsertRowid)

  // A new 'shared' row joins EVERY agent's list, not just the author's, so
  // evicting the author alone would leave every other agent serving a list
  // that is missing it. Same call the update path makes, for the same reason.
  if (category === 'shared') clearMemoryCache()
  else memoryCacheInvalidate(agentId)

  scheduleEmbedding(id, content, keywords)

  return { id }
}

// The bare INSERT shared by saveAgentMemory and the daily-log mirror. No cache
// eviction and no embedding here: the mirror runs this inside a transaction
// that may still roll back, so side effects wait for the commit.
function insertMemoryRow(
  agentId: string,
  content: string,
  category: string,
  keywords: string | undefined,
  autoGenerated: boolean,
  sector: 'semantic' | 'episodic',
  createdAt: number,
): number {
  const info = db.prepare(
    'INSERT INTO memories (chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id, category, auto_generated, keywords) VALUES (?, ?, ?, ?, 1.0, ?, ?, ?, ?, ?, ?)'
  ).run(ALLOWED_CHAT_ID, null, content, sector, createdAt, createdAt, agentId, category, autoGenerated ? 1 : 0, keywords ?? null)
  return Number(info.lastInsertRowid)
}

// Fire-and-forget: generate the embedding asynchronously. A backend that is
// down leaves the column NULL and the existing backfill picks the row up later.
function scheduleEmbedding(id: number, content: string, keywords: string | undefined): void {
  generateEmbedding(content + (keywords ? ' ' + keywords : '')).then(emb => {
    if (emb) {
      db.prepare('UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND content = ? AND keywords IS ?').run(JSON.stringify(emb), embedIdentity(), id, content, keywords ?? null)
      forgetCachedEmbedding(id)
    }
  }).catch(() => {})
}

// The category filter belongs in SQL, ahead of the LIMIT. Filtering the rows
// afterwards would answer "the <category> ones among the N most recently
// accessed memories" instead of "the N most recent <category> memories", so an
// older-but-still-active memory would drop out of the list with no truncation
// signal -- invisible to the caller, and worst right after a restart.
export function getAgentMemories(agentId: string, limit: number = 20, category?: string, offset: number = 0, range?: TsRange): Memory[] {
  // offset is part of the cache key (#947): without it page 2 would be served
  // page 1's cached rows for up to MEMORY_CACHE_TTL_MS. id DESC tie-break for
  // the same reason getMemoriesForChat has one -- accessed_at ties are common
  // after a bulk import and make LIMIT/OFFSET non-total without it. The date
  // range (card f90928e3) is part of the key for the same reason, and goes
  // into the query ahead of the LIMIT, never after it.
  const key = `${agentId}:${limit}:${category ?? ''}:${offset}${range ? `:${range.fromTs}-${range.toTs}` : ''}`
  const cached = memoryCacheGet(key)
  if (cached) return cached
  const dt = tsClause('created_at', range)
  const result = db.prepare(
    `SELECT * FROM memories WHERE (agent_id = ? OR category = 'shared')${category ? ' AND category = ?' : ''} AND retracted_at IS NULL${dt.sql} ORDER BY accessed_at DESC, id DESC LIMIT ? OFFSET ?`
  ).all(agentId, ...(category ? [category] : []), ...dt.params, limit, offset) as Memory[]
  memoryCacheSet(key, result)
  return result
}

// Content-SHAPE prefixes the activity_memory_capture.py PostToolUse hook writes (card 3bcc1242
// part 1). Deliberately NOT keyed off `auto_generated` -- that flag also marks 475 hand-written
// fleet memories (the whole shared tier, most of warm), so filtering on it would make those
// invisible/effectively-deleted from search with no error to signal it. The SHAPE is what
// actually distinguishes a raw tool-call trace from a written-down memory, regardless of how the
// row got there. Measured live: 844 of 858 backend auto_generated rows (98%) start with one of
// these exact prefixes.
export const TOOL_LOG_CONTENT_PREFIXES = [
  'Bash: ', 'Write: ', 'Edit: ', 'Read: ', 'NotebookEdit: ', 'Agent spawned: ', 'Workflow: ',
] as const

/** `AND`-able SQL fragment (one `NOT LIKE ?` per prefix) plus its bind params, in order. Applied
 *  INSIDE the query (not as a post-filter) so RECENCY_OVERSAMPLE's candidate pool is already
 *  clean -- a post-filter on an oversampled batch would starve results on a corpus that is
 *  mostly tool-log noise (measured: 77-98% for a heavy tool-using agent). */
export function excludeToolLogShapeSql(): { sql: string; params: string[] } {
  return {
    sql: TOOL_LOG_CONTENT_PREFIXES.map(() => 'm.content NOT LIKE ?').join(' AND '),
    params: TOOL_LOG_CONTENT_PREFIXES.map((p) => `${p}%`),
  }
}

// MERGE UNION, hand-built (B-wave, card 42938a74). Neither side was usable alone here:
// upstream's hunk drops `shapeFilter`, which the catch-branch below still uses (compile error),
// while the fork's hunk leaves this the ONLY memory-search path without the AND-then-OR fallback --
// its three siblings (searchMemories, recallSearch and the 2502 call site) took ftsWithOrFallback
// through a clean auto-merge, and fts-or-fallback.test.ts calls THIS function with the 4th `trace`
// argument. So: the fork's tool-log shape filter (card 3bcc1242) AND upstream's relaxed-pass
// fallback, together. ftsWithOrFallback does the buildFtsMatchExpression()/empty-terms early-out
// itself, so the explicit guard the fork had here is preserved, not dropped.
// MEMKERESVAK917: `category` is a filter on the QUERY, not on the answer.
// It used to be applied by the route AFTER this function had already cut the
// result to `limit`, so a filtered search silently truncated: measured on the
// owner store, q=billingo&category=warm returned 9 rows at limit=50 and 39 at
// limit=200, while 38 warm rows contain the word. The caller was told
// `relaxed=false` -- "matched as asked" -- on an answer missing three quarters
// of its matches. Pushing it down makes the limit mean rows the caller asked
// for, and it is also less work: the oversample now fills with candidates that
// can survive the filter instead of being thrown away after ranking.
// Card 84dcc5d4: appended to a WHERE clause (never the first predicate) when the caller needs
// "written by an AUTHENTICATED caller matching this agent", not just "claims this agent_id" --
// see written_by_agent_key's migration comment. `sql` is '' (no-op) when disabled, so every
// existing caller that omits the new param is byte-for-byte unaffected.
function selfAuthenticatedSql(enabled: boolean): { sql: string; params: string[] } {
  return enabled ? { sql: " AND m.written_by_agent_key = ?", params: [] } : { sql: '', params: [] }
}

export function searchAgentMemories(
  agentId: string,
  query: string,
  limit: number = 10,
  trace?: { relaxed: boolean },
  allowRelaxed = true,
  category?: string,
  selfAuthenticatedOnly = false,
  // Card f90928e3: a created_at window, pushed into every query below for the
  // same reason as `category` -- a window applied after the LIMIT would answer
  // "which of the N best matches fall in the window", not "the best matches
  // inside the window".
  range?: TsRange,
): Memory[] {
  const shapeFilter = excludeToolLogShapeSql()
  const selfAuth = selfAuthenticatedSql(selfAuthenticatedOnly)
  const selfAuthParams = selfAuthenticatedOnly ? [agentId] : []
  const dt = tsClause('m.created_at', range)
  try {
    const { rows, relaxed } = ftsWithOrFallback(query, (terms) =>
      (category
        ? db.prepare(
            `SELECT m.*, f.rank AS rank FROM memories m
             JOIN memories_fts f ON m.id = f.rowid
             WHERE f.memories_fts MATCH ? AND (m.agent_id = ? OR m.category = 'shared')
               AND m.category = ? AND m.retracted_at IS NULL AND (${shapeFilter.sql})${selfAuth.sql}${dt.sql}
             ORDER BY rank LIMIT ?`
          ).all(terms, agentId, category, ...shapeFilter.params, ...selfAuthParams, ...dt.params, limit * RECENCY_OVERSAMPLE)
        : db.prepare(
            `SELECT m.*, f.rank AS rank FROM memories m
             JOIN memories_fts f ON m.id = f.rowid
             WHERE f.memories_fts MATCH ? AND (m.agent_id = ? OR m.category = 'shared')
               AND m.retracted_at IS NULL AND (${shapeFilter.sql})${selfAuth.sql}${dt.sql}
             ORDER BY rank LIMIT ?`
          ).all(terms, agentId, ...shapeFilter.params, ...selfAuthParams, ...dt.params, limit * RECENCY_OVERSAMPLE)) as (Memory & { rank: number })[]
    , allowRelaxed)
    if (trace) trace.relaxed = relaxed
    return withoutRank(reRankByRecency(rows, limit)) as Memory[]
  } catch {
    // `FROM memories m`: the shape fragment above is alias-qualified for the FTS join (see
    // excludeToolLogShapeSql). Without the alias here this catch raised `no such column:
    // m.content` -- so the designated safety net for an FTS failure threw a SECOND, unrelated
    // error instead of degrading, turning a recoverable outage into a hard 500 (card ad209cdf).
    // Koteg 24 (card 57044a66): combined with upstream's own independent fix here -- a raw
    // `query` substring in a LIKE pattern lets `%`/`_`/`\` act as wildcards instead of literal
    // characters (a search for "100%" matches anything); escapeLike + ESCAPE '\' pins them literal.
    const pattern = `%${escapeLike(query)}%`
    return (category
      ? db.prepare(
          `SELECT * FROM memories m WHERE (agent_id = ? OR category = 'shared') AND category = ? AND retracted_at IS NULL AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\')
           AND (${shapeFilter.sql})${selfAuth.sql}${dt.sql} ORDER BY accessed_at DESC LIMIT ?`
        ).all(agentId, category, pattern, pattern, ...shapeFilter.params, ...selfAuthParams, ...dt.params, limit)
      : db.prepare(
          `SELECT * FROM memories m WHERE (agent_id = ? OR category = 'shared') AND retracted_at IS NULL AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\')
           AND (${shapeFilter.sql})${selfAuth.sql}${dt.sql} ORDER BY accessed_at DESC LIMIT ?`
        ).all(agentId, pattern, pattern, ...shapeFilter.params, ...selfAuthParams, ...dt.params, limit)) as Memory[]
  }
}

export function getMemoryStats(): { total: number; byAgent: Record<string, number>; byTier: Record<string, number>; withEmbedding: number } {
  const total = (db.prepare('SELECT COUNT(*) as c FROM memories').get() as {c:number}).c
  const withEmbedding = (db.prepare('SELECT COUNT(*) as c FROM memories WHERE embedding IS NOT NULL').get() as {c:number}).c
  const agentRows = db.prepare('SELECT agent_id, COUNT(*) as c FROM memories GROUP BY agent_id').all() as {agent_id:string, c:number}[]
  const tierRows = db.prepare('SELECT category, COUNT(*) as c FROM memories GROUP BY category').all() as {category:string, c:number}[]
  const byAgent: Record<string, number> = {}
  const byTier: Record<string, number> = {}
  for (const r of agentRows) byAgent[r.agent_id] = r.c
  for (const r of tierRows) byTier[r.category] = r.c
  return { total, byAgent, byTier, withEmbedding }
}

// --- Episodic: failed-episode lessons (card baeddb21) ---

export interface FailedEpisodeParams {
  agentId: string
  task: string       // what was attempted
  attempt: string    // how it was tried
  error: string      // what went wrong
  lesson: string     // what to do instead
  keywords?: string  // optional extra search terms
}

export interface FailedEpisodeMemory {
  id: number
  agentId: string
  topicKey: string
  content: string
}

let _failedEpisodeSeq = 0
export function saveFailedEpisode(params: FailedEpisodeParams): FailedEpisodeMemory {
  const { agentId, task, attempt, error, lesson, keywords } = params
  const now = Math.floor(Date.now() / 1000)
  const seq = ++_failedEpisodeSeq
  // slug: first 24 chars of task, safe for topic_key
  const slug = task.toLowerCase().replace(/[^\p{L}\p{N}]+/gu, '-').slice(0, 24).replace(/-+$/, '')
  const topicKey = `failed_episode:${slug}:${now}:${seq}`
  const content = `[BUKOTT_EPIZÓD] Feladat: ${task} | Próbálkozás: ${attempt} | Hiba: ${error} | Tanulság: ${lesson}`
  const kw = [
    'bukott epizod tanulsag hiba',
    task.slice(0, 60),
    keywords || '',
  ].filter(Boolean).join(' ')

  const info = db.prepare(
    'INSERT INTO memories (chat_id, topic_key, content, sector, salience, created_at, accessed_at, agent_id, category, auto_generated, keywords) VALUES (?, ?, ?, ?, 1.5, ?, ?, ?, ?, ?, ?)'
  ).run(ALLOWED_CHAT_ID, topicKey, content, 'episodic', now, now, agentId, 'cold', 1, kw)
  const id = Number(info.lastInsertRowid)

  generateEmbedding(content + ' ' + kw).then(emb => {
    if (emb) db.prepare('UPDATE memories SET embedding = ? WHERE id = ?').run(JSON.stringify(emb), id)
  }).catch(() => {})

  return { id, agentId, topicKey, content }
}

export function listFailedEpisodes(agentId: string, limit: number = 20): Memory[] {
  return db.prepare(
    "SELECT * FROM memories WHERE agent_id = ? AND sector = 'episodic' AND topic_key LIKE 'failed_episode:%' ORDER BY created_at DESC LIMIT ?"
  ).all(agentId, limit) as Memory[]
}

// --- LoCoMo-inspired recall audit (card baeddb21) ---

export interface MemoryRecallAudit {
  sampleSize: number
  testedCount: number
  keywordPrecisionAtK: number      // % of keyword-tagged memories found in top-10 search
  staleRatio: number               // % memories never accessed after creation
  tierDistribution: Record<string, number>
  failedEpisodeCount: number       // total failed_episode entries for agent
  ftsHealthy: boolean              // basic FTS5 self-check
  runAt: number
}

export function auditMemoryRecall(agentId: string, sampleSize: number = 50): MemoryRecallAudit {
  const now = Math.floor(Date.now() / 1000)

  // FTS5 health check: run a harmless wildcard query, no throw = healthy
  let ftsHealthy = true
  try {
    db.prepare(
      "SELECT m.id FROM memories m JOIN memories_fts f ON m.id = f.rowid WHERE f.memories_fts MATCH ? AND (m.agent_id = ? OR m.category = 'shared') LIMIT 1"
    ).all('health*', agentId)
  } catch {
    ftsHealthy = false
  }

  // Sample memories for the agent
  const sampled = db.prepare(
    "SELECT * FROM memories WHERE (agent_id = ? OR category = 'shared') ORDER BY RANDOM() LIMIT ?"
  ).all(agentId, sampleSize) as Memory[]

  // Tier distribution
  const tierDistribution: Record<string, number> = { hot: 0, warm: 0, cold: 0, shared: 0 }
  let staleCount = 0
  for (const m of sampled) {
    tierDistribution[m.category] = (tierDistribution[m.category] ?? 0) + 1
    if (m.accessed_at <= m.created_at + 2) staleCount++  // +2s tolerance for write race
  }

  // Keyword precision@10: test memories that have keywords
  const withKeywords = sampled.filter(m => m.keywords && m.keywords.trim().length > 3)
  let hits = 0
  for (const m of withKeywords) {
    const firstKeyword = (m.keywords ?? '').split(/[,\s]+/).find(t => t.trim().length > 2) ?? ''
    if (!firstKeyword) continue
    const terms = buildFtsMatchExpression(firstKeyword)
    if (!terms) continue
    try {
      const found = db.prepare(
        "SELECT m2.id FROM memories m2 JOIN memories_fts f ON m2.id = f.rowid WHERE f.memories_fts MATCH ? AND (m2.agent_id = ? OR m2.category = 'shared') ORDER BY rank LIMIT 10"
      ).all(terms, agentId) as { id: number }[]
      if (found.some(r => r.id === m.id)) hits++
    } catch {
      // FTS error on this row -- skip
    }
  }
  const testedCount = withKeywords.length
  const keywordPrecisionAtK = testedCount > 0 ? hits / testedCount : 0

  // Failed episode count for agent
  const failedEpisodeCount = (db.prepare(
    "SELECT COUNT(*) as c FROM memories WHERE agent_id = ? AND sector = 'episodic' AND topic_key LIKE 'failed_episode:%'"
  ).get(agentId) as { c: number }).c

  return {
    sampleSize,
    testedCount,
    keywordPrecisionAtK: Math.round(keywordPrecisionAtK * 1000) / 1000,
    staleRatio: sampled.length > 0 ? Math.round(staleCount / sampled.length * 1000) / 1000 : 0,
    tierDistribution,
    failedEpisodeCount,
    ftsHealthy,
    runAt: now,
  }
}

/** One stored memory row, as the destructive-write paths need to see it. */
export interface MemoryRow {
  id: number
  agent_id: string | null
  category: string | null
  keywords: string | null
  content: string
}

/**
 * Read one memory row by id, or undefined. The PUT/DELETE routes call this
 * BEFORE writing: the guard needs the old length, the owner and the tier, and
 * an error message that names them is what makes the agent's next step
 * checkable instead of guessed (card 27ab6a18).
 */
export function getMemoryById(id: number): MemoryRow | undefined {
  return db.prepare('SELECT id, agent_id, category, keywords, content FROM memories WHERE id = ?').get(id) as MemoryRow | undefined
}

/**
 * Copy a row's CURRENT state into memory_versions. Called inside the same
 * transaction as the destructive write, never on its own -- a pre-image written
 * outside the transaction can survive a write that then fails, and a restore
 * would put back something that was never superseded.
 */
function snapshotMemoryVersion(row: MemoryRow, operation: 'update', now: number): void {
  db.prepare(
    'INSERT INTO memory_versions (memory_id, content, agent_id, category, keywords, operation, superseded_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(row.id, row.content, row.agent_id, row.category, row.keywords, operation, now)
}

/** Pre-images for one memory, newest first. Empty when nothing overwrote it. */
export function getMemoryVersions(memoryId: number, limit: number = 20): Array<MemoryRow & { operation: string; superseded_at: number }> {
  return db.prepare(
    'SELECT id, memory_id, content, agent_id, category, keywords, operation, superseded_at FROM memory_versions WHERE memory_id = ? ORDER BY superseded_at DESC, id DESC LIMIT ?'
  ).all(memoryId, limit) as Array<MemoryRow & { operation: string; superseded_at: number }>
}

/**
 * Delete a memory AND every version of it, in one transaction.
 *
 * A delete must not leave the content readable (PR #1357 fleet review,
 * 2026-09-25): a memory deleted because it held something it should not -- a
 * pasted secret -- would otherwise stay readable through
 * GET /api/memories/<id>/versions and in every backup taken after. So a plain
 * delete is final, and it takes the update pre-images with it too, not only
 * the row: an earlier overwrite's pre-image can hold the very same secret.
 *
 * What protects against the ACCIDENTAL delete (the id=159 case, 2026-09-14) is
 * no longer the version table but the route's guard: a large shared/warm row
 * is refused with 409 unless the caller confirms with ?confirm_overwrite=1.
 */
export function deleteMemoryById(id: number): boolean {
  const before = getMemoryById(id)
  if (!before) return false
  db.transaction(() => {
    db.prepare('DELETE FROM memory_versions WHERE memory_id = ?').run(id)
    db.prepare('DELETE FROM memories WHERE id = ?').run(id)
  })()
  forgetCachedEmbedding(id)
  // A shared row is listed for every agent, so evicting one owner is not enough.
  if (before.category === 'shared') clearMemoryCache()
  else if (before.agent_id) memoryCacheInvalidate(before.agent_id)
  return true
}

export type RetractOutcome = 'retracted' | 'not_found' | 'not_owner' | 'already_retracted'

/**
 * Take back one's own memory without deleting it. The row stays readable by id
 * (who said what, and when it was taken back), but no recall, search or listing
 * returns it any more. Only the row's author (its agent_id) can retract it.
 *
 * Returns what actually happened, so a caller can tell "withdrawn" from "not
 * yours" from "already withdrawn" -- outcomes an `ok: true` would flatten.
 * ONE conditional UPDATE, not read-then-write: two callers racing on the same
 * id must not both be told `retracted`.
 */
export function retractMemory(id: number, agentId: string): RetractOutcome {
  const done = db.prepare(
    'UPDATE memories SET retracted_at = ? WHERE id = ? AND agent_id = ? AND retracted_at IS NULL'
  ).run(Math.floor(Date.now() / 1000), id, agentId)
  const row = db.prepare('SELECT agent_id, category, retracted_at FROM memories WHERE id = ?').get(id) as
    { agent_id: string; category: string; retracted_at: number | null } | undefined
  if (done.changes === 1) {
    // Listings are cached; a retracted row must leave them now, not after the TTL.
    if (row?.category === 'shared') clearMemoryCache()
    else memoryCacheInvalidate(agentId)
    return 'retracted'
  }
  if (!row) return 'not_found'
  if (row.agent_id !== agentId) return 'not_owner'
  return 'already_retracted'
}

export interface SupersedeResult {
  /** Ids this call retracted; recorded on the new row. */
  superseded: number[]
  /** Ids it left alone, and why. */
  skipped: Array<{ id: number; reason: Exclude<RetractOutcome, 'retracted'> | 'self' | 'duplicate' }>
}

/**
 * Save a memory that REPLACES older ones: the new row is saved, each listed id
 * is retracted through retractMemory (so only the author's own rows go, the
 * same rule as the retract endpoint), and the new row records, in `supersedes`,
 * the ids it actually retracted. One transaction, so a failure leaves neither a
 * half-applied replacement nor a new row claiming replacements that did not
 * happen.
 */
export function saveAgentMemorySuperseding(
  agentId: string,
  content: string,
  category: string,
  keywords: string | undefined,
  supersedes: number[],
): { id: number } & SupersedeResult {
  return db.transaction(() => {
    const { id } = saveAgentMemory(agentId, content, category, keywords, true)
    const superseded: number[] = []
    const skipped: SupersedeResult['skipped'] = []
    const seen = new Set<number>()
    for (const old of supersedes) {
      if (seen.has(old)) { skipped.push({ id: old, reason: 'duplicate' }); continue }
      seen.add(old)
      if (old === id) { skipped.push({ id: old, reason: 'self' }); continue }
      const outcome = retractMemory(old, agentId)
      if (outcome === 'retracted') superseded.push(old)
      else skipped.push({ id: old, reason: outcome })
    }
    if (superseded.length > 0) {
      db.prepare('UPDATE memories SET supersedes = ? WHERE id = ?').run(superseded.join(','), id)
    }
    return { id, superseded, skipped }
  })()
}

export function updateMemory(id: number, content: string, category?: string, agentId?: string, keywords?: string, updatedBy?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  // Read the row's CURRENT owner and category before writing. The agentId
  // parameter is optional and means "reassign to this agent", so it is absent
  // on the ordinary edit -- it cannot be used to decide whose cache went
  // stale. Only the row itself knows that. content/keywords come along for the
  // staleness check below, for the same reason: the parameters alone cannot say
  // whether the embedded text changed. One read serves three readers: the
  // staleness check, the version snapshot (it needs the id, card 27ab6a18) and
  // the MEMVERSION930 stamp below (it needs updated_at). getMemoryById alone
  // does not carry updated_at, and without it the stamp would silently fall
  // back to `now` (PR #1357 merge with #1661).
  const before = db.prepare('SELECT id, agent_id, category, content, keywords, updated_at FROM memories WHERE id = ?').get(id) as
    (MemoryRow & { updated_at: number | null }) | undefined
  // MEMIRASNYOM915: attributed write-trace. updated_at is set explicitly here
  // (which keeps the memories_touch trigger from firing); updated_by is the
  // caller's self-reported identity, or explicit NULL -- never the previous
  // author left in place.
  //
  // MEMVERSION930: the stamp must DIFFER from the stored one, not merely be set.
  // memories_touch fires when `new.updated_at IS old.updated_at`, so a second
  // edit of the same row within the same second used to fire it; its nested
  // UPDATE re-ran memories_au, whose FTS 'delete' then targeted an index entry
  // that was not there yet, and SQLite aborted the write with "database disk
  // image is malformed". Two agents editing one shared row back to back hit
  // exactly this. Keeping the stamp strictly increasing (at most a second
  // ahead of the clock under a burst) keeps the trigger out of it.
  const stamp = Math.max(now, (before?.updated_at ?? 0) + 1)
  const sets: string[] = ['content = ?', 'accessed_at = ?', 'updated_at = ?', 'updated_by = ?']
  const params: unknown[] = [content, now, stamp, updatedBy ?? null]
  // The stored embedding was generated from the OLD text, so an edit silently
  // leaves the vector describing text that is no longer there. Nothing in the
  // schema records that mismatch (there is no embedding_generated_at column),
  // and neither search path errors: FTS and the LIKE fallback read `content`
  // live and stay correct, while hybridSearch keeps fusing the stale vector's
  // ranking in. Dropping it to NULL hands the row back to backfillEmbeddings,
  // which processes exactly `WHERE embedding IS NULL` and is therefore
  // idempotent and resumable. Deliberately NOT regenerating here: that would
  // put a synchronous Ollama call in the path of a DB write.
  //
  // The trigger is the embedded TEXT changing, which is content AND keywords:
  // both saveAgentMemory and backfillEmbeddings embed `content + ' ' + keywords`,
  // so a keywords-only edit leaves exactly the same stale vector.
  //
  // Compare against the stored values rather than testing for the parameter's
  // presence -- `content` is required and every caller passes it (the PUT route
  // resends the unchanged body on a category-only edit), so presence alone says
  // nothing about a change.
  const keywordsChanged = keywords !== undefined && (before?.keywords ?? null) !== keywords
  if (before && (before.content !== content || keywordsChanged)) {
    sets.push('embedding = NULL')
    sets.push('embedding_model = NULL')
  }
  if (category) { sets.push('category = ?'); params.push(category) }
  if (agentId) { sets.push('agent_id = ?'); params.push(agentId) }
  if (keywords !== undefined) { sets.push('keywords = ?'); params.push(keywords) }
  params.push(id)
  // The pre-image and the overwrite are ONE transaction: a snapshot that
  // survives a failed write would offer a restore to a state that never ended,
  // and a write without its snapshot is the unrecoverable case this closes.
  const changed = db.transaction(() => {
    if (before) snapshotMemoryVersion(before, 'update', now)
    return db.prepare(`UPDATE memories SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
  })()
  if (changed) {
    if (before?.category === 'shared' || category === 'shared') {
      // A shared row is listed for every agent, so evicting one owner is not
      // enough. Same blunt call the DELETE route makes, for the same reason.
      clearMemoryCache()
    } else {
      if (before?.agent_id) memoryCacheInvalidate(before.agent_id)
      if (agentId && agentId !== before?.agent_id) memoryCacheInvalidate(agentId)
    }
  }
  return changed
}

// --- Daily logs ---

// Tier of the searchable copy of a log entry: cold, so the hot list (the
// "what is in flight right now" list) does not fill up with diary lines that
// would read as open tasks.
const DAILY_LOG_MIRROR_CATEGORY = 'cold'

/**
 * Text and keywords of the memories row that mirrors one daily-log entry:
 * `[Napló ÉÉÉÉ-HH-NN ÓÓ:PP] <text>`. The date is the log row's own date; the
 * clock time is the entry's created_at in the install zone.
 */
export function dailyLogMirrorText(date: string, createdAt: number, text: string): { content: string; keywords: string } {
  const parts = new Intl.DateTimeFormat('en-GB', {
    timeZone: APP_TZ, hour: '2-digit', minute: '2-digit', hourCycle: 'h23',
  }).formatToParts(new Date(createdAt * 1000))
  const get = (t: string) => parts.find(p => p.type === t)?.value ?? '00'
  return {
    content: `[Napló ${date} ${get('hour')}:${get('minute')}] ${text}`,
    keywords: `napi-naplo, ${date}`,
  }
}

/**
 * Appends a daily-log entry. With `mirror: true` the same transaction also
 * inserts the searchable memories row and the link row, so the log entry is
 * findable by the memory search the moment this returns (FTS comes from the
 * memories_ai trigger; the embedding follows asynchronously). Any DB error
 * rolls BOTH rows back and throws. Content-filter decisions are the caller's:
 * a refused entry is simply appended with `mirror: false`.
 */
export function appendDailyLog(
  agentId: string,
  content: string,
  opts: { mirror?: boolean } = {},
): { id: number; memoryId: number | null } {
  const now = Math.floor(Date.now() / 1000)
  // Budapest calendar day, not UTC -- otherwise an entry written 00:00-02:00
  // local time lands on the previous day and the "ma" recall query misses it.
  // en-CA formats as YYYY-MM-DD.
  const today = new Date().toLocaleDateString('en-CA', { timeZone: APP_TZ })
  const mirror = opts.mirror === true ? dailyLogMirrorText(today, now, content) : null
  const result = db.transaction((): { id: number; memoryId: number | null } => {
    const info = db.prepare('INSERT INTO daily_logs (agent_id, date, content, created_at) VALUES (?, ?, ?, ?)').run(agentId, today, content, now)
    const id = Number(info.lastInsertRowid)
    if (!mirror) return { id, memoryId: null }
    const memoryId = insertMemoryRow(agentId, mirror.content, DAILY_LOG_MIRROR_CATEGORY, mirror.keywords, true, 'episodic', now)
    db.prepare('INSERT INTO daily_log_memory (daily_log_id, memory_id, created_at) VALUES (?, ?, ?)').run(id, memoryId, now)
    return { id, memoryId }
  })()
  if (mirror && result.memoryId !== null) {
    memoryCacheInvalidate(agentId)
    scheduleEmbedding(result.memoryId, mirror.content, mirror.keywords)
  }
  return result
}

export interface DailyLogBackfillResult {
  /** daily_logs rows in the table */
  total: number
  /** rows that already had a mirror (link row present) */
  already: number
  /** mirrors written (apply) */
  created: number
  /** mirrors a --apply run would write (dry run) */
  wouldCreate: number
  /** log rows whose mirror memory already exists unlinked (fleet import): link row only */
  relinked: number
  /** relinks a --apply run would do (dry run) */
  wouldRelink: number
  /** refused by the content filter or empty: no mirror, log row untouched */
  skipped: number
  /** rows whose mirror insert threw (the others are unaffected) */
  failed: number
}

// Looks for a memory that already IS the mirror of this log row but has no link
// row: a fleet import brings daily_logs and the `[Napló ...]` memories without
// daily_log_memory. Same agent, exact mirror content, same created_at; memories
// in `taken` (claimed by an earlier identical row in this run) are skipped.
function findUnlinkedMirror(
  handle: Database.Database,
  row: { agent_id: string; date: string; content: string; created_at: number },
  taken: Set<number>,
  linkTable: boolean,
): number | null {
  const m = dailyLogMirrorText(row.date, row.created_at, row.content)
  const cands = handle.prepare(
    `SELECT id FROM memories WHERE agent_id = ? AND content = ? AND created_at = ?${linkTable
      ? ' AND NOT EXISTS (SELECT 1 FROM daily_log_memory k WHERE k.memory_id = memories.id)'
      : ''} ORDER BY id`
  ).all(row.agent_id, m.content, row.created_at) as { id: number }[]
  const hit = cands.find(c => !taken.has(c.id))
  return hit ? hit.id : null
}

/**
 * Mirrors every daily_logs row that has no link yet, with its own created_at.
 * Idempotent: the link table is the "done" marker, so a second run finds
 * nothing to do. A row whose mirror memory already exists without a link (fleet
 * import) is only re-linked, never mirrored twice. Dry run unless `apply`. Embeddings are left to the existing
 * backfill (the CLI process exits before an async embed could land).
 */
export function backfillDailyLogMemories(opts: { apply: boolean; reject?: (content: string) => boolean }): DailyLogBackfillResult {
  const total = (db.prepare('SELECT COUNT(*) AS n FROM daily_logs').get() as { n: number }).n
  const pending = db.prepare(
    `SELECT l.id, l.agent_id, l.date, l.content, l.created_at FROM daily_logs l
      LEFT JOIN daily_log_memory k ON k.daily_log_id = l.id
      WHERE k.daily_log_id IS NULL ORDER BY l.id`
  ).all() as { id: number; agent_id: string; date: string; content: string; created_at: number }[]
  const result: DailyLogBackfillResult = { total, already: total - pending.length, created: 0, wouldCreate: 0, relinked: 0, wouldRelink: 0, skipped: 0, failed: 0 }
  const link = db.prepare('INSERT INTO daily_log_memory (daily_log_id, memory_id, created_at) VALUES (?, ?, ?)')
  const taken = new Set<number>()
  for (const row of pending) {
    if (!row.content.trim() || opts.reject?.(row.content)) { result.skipped++; continue }
    const existing = findUnlinkedMirror(db, row, taken, true)
    if (existing !== null) {
      taken.add(existing)
      if (!opts.apply) { result.wouldRelink++; continue }
      try {
        link.run(row.id, existing, Math.floor(Date.now() / 1000))
        result.relinked++
      } catch (err) {
        result.failed++
        logger.warn({ err: (err as Error)?.message, dailyLogId: row.id }, 'daily-log backfill: relink failed')
      }
      continue
    }
    if (!opts.apply) { result.wouldCreate++; continue }
    try {
      const m = dailyLogMirrorText(row.date, row.created_at, row.content)
      db.transaction(() => {
        const memoryId = insertMemoryRow(row.agent_id, m.content, DAILY_LOG_MIRROR_CATEGORY, m.keywords, true, 'episodic', row.created_at)
        link.run(row.id, memoryId, Math.floor(Date.now() / 1000))
      })()
      result.created++
    } catch (err) {
      result.failed++
      logger.warn({ err: (err as Error)?.message, dailyLogId: row.id }, 'daily-log backfill: mirror insert failed')
    }
  }
  if (result.created > 0) clearMemoryCache()
  return result
}

/**
 * Dry run of the backfill against a handle the CALLER opened read-only, with
 * no migration: it must not write anything, not even the empty link table.
 * A database that never ran the mirror migration has no daily_log_memory
 * table; then every log row counts as pending and `linkTableMissing` says
 * that `--apply` would create the table first. A database without even a
 * daily_logs table reports zero rows.
 */
export function dryRunDailyLogBackfill(
  handle: Database.Database,
  opts: { reject?: (content: string) => boolean } = {},
): DailyLogBackfillResult & { linkTableMissing: boolean } {
  const has = (name: string) =>
    handle.prepare("SELECT 1 AS x FROM sqlite_master WHERE type = 'table' AND name = ?").get(name) !== undefined
  const linkTableMissing = !has('daily_log_memory')
  if (!has('daily_logs')) {
    return { total: 0, already: 0, created: 0, wouldCreate: 0, relinked: 0, wouldRelink: 0, skipped: 0, failed: 0, linkTableMissing }
  }
  const total = (handle.prepare('SELECT COUNT(*) AS n FROM daily_logs').get() as { n: number }).n
  const pending = (linkTableMissing
    ? handle.prepare('SELECT id, agent_id, date, content, created_at FROM daily_logs ORDER BY id')
    : handle.prepare(
        `SELECT l.id, l.agent_id, l.date, l.content, l.created_at FROM daily_logs l
          LEFT JOIN daily_log_memory k ON k.daily_log_id = l.id
          WHERE k.daily_log_id IS NULL ORDER BY l.id`
      )).all() as { id: number; agent_id: string; date: string; content: string; created_at: number }[]
  const result = { total, already: total - pending.length, created: 0, wouldCreate: 0, relinked: 0, wouldRelink: 0, skipped: 0, failed: 0, linkTableMissing }
  const canRelink = has('memories')
  const taken = new Set<number>()
  for (const row of pending) {
    if (!row.content.trim() || opts.reject?.(row.content)) { result.skipped++; continue }
    const existing = canRelink ? findUnlinkedMirror(handle, row, taken, !linkTableMissing) : null
    if (existing !== null) { taken.add(existing); result.wouldRelink++ }
    else result.wouldCreate++
  }
  return result
}

export function getDailyLog(agentId: string, date: string): { id: number; content: string; created_at: number }[] {
  return db.prepare('SELECT id, content, created_at FROM daily_logs WHERE agent_id = ? AND date = ? ORDER BY created_at ASC').all(agentId, date) as { id: number; content: string; created_at: number }[]
}

export function getDailyLogDates(agentId: string, limit: number = 14): string[] {
  return (db.prepare('SELECT DISTINCT date FROM daily_logs WHERE agent_id = ? ORDER BY date DESC LIMIT ?').all(agentId, limit) as { date: string }[]).map(r => r.date)
}

// --- Session Recall ---

export interface RecallResult {
  logs: { id: number; agent_id: string; date: string; content: string; created_at: number }[]
  memories: Memory[]
  dateRange: { from: string; to: string }
}

// Escapes a user query for `LIKE ? ESCAPE '\\'`: without it `%` and `_` in the
// query are wildcards, so a search for q=% or q=_ matches every row.
export function escapeLike(s: string): string {
  return s.replace(/\\/g, '\\\\').replace(/%/g, '\\%').replace(/_/g, '\\_')
}

// SQL fragments: the memory row is NOT the mirror of a daily-log entry. The
// mirror is already in `logs`, so recall leaves it out of `memories` and every
// entry shows once (card f90928e3).
const NOT_MIRROR = 'NOT EXISTS (SELECT 1 FROM daily_log_memory dlm WHERE dlm.memory_id = id)'
const NOT_MIRROR_M = 'NOT EXISTS (SELECT 1 FROM daily_log_memory dlm WHERE dlm.memory_id = m.id)'

export function recallByDateRange(from: string, to: string, agentId?: string): RecallResult {
  const logSql = agentId
    ? 'SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE date >= ? AND date <= ? AND agent_id = ? ORDER BY date ASC, created_at ASC'
    : 'SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE date >= ? AND date <= ? ORDER BY date ASC, created_at ASC'
  const logParams = agentId ? [from, to, agentId] : [from, to]
  const logs = db.prepare(logSql).all(...logParams) as RecallResult['logs']

  const fromTs = toBudapestTs(from, false)
  const toTs = toBudapestTs(to, true)
  const memSql = agentId
    ? `SELECT * FROM memories WHERE created_at >= ? AND created_at <= ? AND (agent_id = ? OR category = 'shared') AND retracted_at IS NULL AND ${NOT_MIRROR} ORDER BY created_at ASC`
    : `SELECT * FROM memories WHERE created_at >= ? AND created_at <= ? AND retracted_at IS NULL AND ${NOT_MIRROR} ORDER BY created_at ASC`
  const memParams = agentId ? [fromTs, toTs, agentId] : [fromTs, toTs]
  const memories = db.prepare(memSql).all(...memParams) as Memory[]

  return { logs, memories, dateRange: { from, to } }
}

export function recallSearch(query: string, agentId?: string, limit = 50): RecallResult {
  let memories: Memory[] = []
  const escaped = escapeLike(query)
  if (buildFtsMatchExpression(query)) {
    try {
      // Was ORDER BY created_at DESC (pure recency, relevance ignored); now the
      // same λ-blend as the other search paths, so a strongly matching older
      // memory can still surface above barely-matching fresh noise.
      const sql = agentId
        ? `SELECT m.*, f.rank AS rank FROM memories m JOIN memories_fts f ON m.id = f.rowid WHERE f.memories_fts MATCH ? AND (m.agent_id = ? OR m.category = 'shared') AND m.retracted_at IS NULL AND ${NOT_MIRROR_M} ORDER BY rank LIMIT ?`
        : `SELECT m.*, f.rank AS rank FROM memories m JOIN memories_fts f ON m.id = f.rowid WHERE f.memories_fts MATCH ? AND m.retracted_at IS NULL AND ${NOT_MIRROR_M} ORDER BY rank LIMIT ?`
      const { rows } = ftsWithOrFallback(query, (terms) =>
        agentId
          ? db.prepare(sql).all(terms, agentId, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[]
          : db.prepare(sql).all(terms, limit * RECENCY_OVERSAMPLE) as (Memory & { rank: number })[]
      )
      memories = withoutRank(reRankByRecency(rows, limit)) as Memory[]
    } catch {
      const sql = agentId
        ? `SELECT * FROM memories WHERE (agent_id = ? OR category = 'shared') AND retracted_at IS NULL AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\') AND ${NOT_MIRROR} ORDER BY created_at DESC LIMIT ?`
        : `SELECT * FROM memories WHERE retracted_at IS NULL AND (content LIKE ? ESCAPE '\\' OR keywords LIKE ? ESCAPE '\\') AND ${NOT_MIRROR} ORDER BY created_at DESC LIMIT ?`
      const pat = `%${escaped}%`
      memories = agentId
        ? db.prepare(sql).all(agentId, pat, pat, limit) as Memory[]
        : db.prepare(sql).all(pat, pat, limit) as Memory[]
    }
  }

  const logSql = agentId
    ? "SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE content LIKE ? ESCAPE '\\' AND agent_id = ? ORDER BY date DESC, created_at DESC LIMIT ?"
    : "SELECT id, agent_id, date, content, created_at FROM daily_logs WHERE content LIKE ? ESCAPE '\\' ORDER BY date DESC, created_at DESC LIMIT ?"
  const logPat = `%${escaped}%`
  const logs = agentId
    ? db.prepare(logSql).all(logPat, agentId, limit) as RecallResult['logs']
    : db.prepare(logSql).all(logPat, limit) as RecallResult['logs']

  const dates = logs.map(l => l.date)
  const from = dates.length ? dates[dates.length - 1] : ''
  const to = dates.length ? dates[0] : ''

  return { logs, memories, dateRange: { from, to } }
}

// --- Background tasks ---

export interface BackgroundTask {
  id: string
  agent_id: string
  prompt: string
  status: 'running' | 'done' | 'failed' | 'timeout'
  tmux_session: string | null
  started_at: number
  finished_at: number | null
  output: string | null
}

export function createBackgroundTaskAtomic(id: string, agentId: string, prompt: string, tmuxSession: string, maxConcurrent: number): BackgroundTask | null {
  const now = Math.floor(Date.now() / 1000)
  const result = db.transaction(() => {
    const running = (db.prepare("SELECT COUNT(*) as c FROM background_tasks WHERE agent_id = ? AND status = 'running'").get(agentId) as { c: number }).c
    if (running >= maxConcurrent) return null
    db.prepare('INSERT INTO background_tasks (id, agent_id, prompt, status, tmux_session, started_at) VALUES (?, ?, ?, ?, ?, ?)')
      .run(id, agentId, prompt, 'running', tmuxSession, now)
    return { id, agent_id: agentId, prompt, status: 'running' as const, tmux_session: tmuxSession, started_at: now, finished_at: null, output: null }
  })()
  return result
}

export function getRunningBackgroundTasks(): BackgroundTask[] {
  return db.prepare("SELECT * FROM background_tasks WHERE status = 'running'").all() as BackgroundTask[]
}

export function finishBackgroundTask(id: string, status: 'done' | 'failed' | 'timeout', output: string | null): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare('UPDATE background_tasks SET status = ?, finished_at = ?, output = ? WHERE id = ?')
    .run(status, now, output, id)
}

export function getBackgroundTasks(agentId?: string, includeFinished = false): BackgroundTask[] {
  if (agentId) {
    const sql = includeFinished
      ? 'SELECT * FROM background_tasks WHERE agent_id = ? ORDER BY started_at DESC LIMIT 50'
      : "SELECT * FROM background_tasks WHERE agent_id = ? AND status = 'running' ORDER BY started_at DESC"
    return db.prepare(sql).all(agentId) as BackgroundTask[]
  }
  const sql = includeFinished
    ? 'SELECT * FROM background_tasks ORDER BY started_at DESC LIMIT 50'
    : "SELECT * FROM background_tasks WHERE status = 'running' ORDER BY started_at DESC"
  return db.prepare(sql).all() as BackgroundTask[]
}

export function getBackgroundTask(id: string): BackgroundTask | undefined {
  return db.prepare('SELECT * FROM background_tasks WHERE id = ?').get(id) as BackgroundTask | undefined
}

export function markOrphanedTasksFailed(): number {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare("UPDATE background_tasks SET status = 'failed', finished_at = ?, output = '(orphaned on restart)' WHERE status = 'running'")
    .run(now)
  return info.changes
}

// --- Ütemezett feladatok ---

export interface ScheduledTask {
  id: string
  chat_id: string
  prompt: string
  schedule: string
  next_run: number
  last_run: number | null
  last_result: string | null
  status: 'active' | 'paused'
  created_at: number
}

export function createTask(
  id: string,
  chatId: string,
  prompt: string,
  schedule: string,
  nextRun: number
): void {
  db.prepare(
    'INSERT INTO scheduled_tasks (id, chat_id, prompt, schedule, next_run, created_at) VALUES (?, ?, ?, ?, ?, ?)'
  ).run(id, chatId, prompt, schedule, nextRun, Math.floor(Date.now() / 1000))
}

export function getDueTasks(): ScheduledTask[] {
  const now = Math.floor(Date.now() / 1000)
  return db
    .prepare("SELECT * FROM scheduled_tasks WHERE status = 'active' AND next_run <= ?")
    .all(now) as ScheduledTask[]
}

export function updateTaskAfterRun(id: string, nextRun: number, result: string): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'UPDATE scheduled_tasks SET last_run = ?, next_run = ?, last_result = ? WHERE id = ?'
  ).run(now, nextRun, result, id)
}

export function listTasks(): ScheduledTask[] {
  return db
    .prepare('SELECT * FROM scheduled_tasks ORDER BY created_at DESC')
    .all() as ScheduledTask[]
}

export function deleteTask(id: string): boolean {
  return db.prepare('DELETE FROM scheduled_tasks WHERE id = ?').run(id).changes > 0
}

export function pauseTask(id: string): boolean {
  return (
    db.prepare("UPDATE scheduled_tasks SET status = 'paused' WHERE id = ?").run(id).changes > 0
  )
}

export function resumeTask(id: string): boolean {
  return (
    db.prepare("UPDATE scheduled_tasks SET status = 'active' WHERE id = ?").run(id).changes > 0
  )
}

export function getTask(id: string): ScheduledTask | undefined {
  return db.prepare('SELECT * FROM scheduled_tasks WHERE id = ?').get(id) as
    | ScheduledTask
    | undefined
}

export function updateTask(id: string, prompt: string, schedule: string, nextRun: number): boolean {
  return db.prepare('UPDATE scheduled_tasks SET prompt = ?, schedule = ?, next_run = ? WHERE id = ?').run(prompt, schedule, nextRun, id).changes > 0
}

// --- Kanban ---

export interface KanbanCard {
  id: string
  // Stable running number derived from the SQLite rowid (insertion order, never
  // reused) -- a human-friendly "#N" shown next to the 8-char hex id.
  seq?: number
  title: string
  description: string | null
  // Numbered, short steps the tester has to walk through (card 8fe51afd). Kept
  // apart from `description` because the two answer different questions: the
  // description is what the task IS, this is how to check it is done. Written
  // into comments before, where the current version was unfindable.
  test_steps: string | null
  // What the closing agent says it checked (test run, PR link, file read back,
  // measured number). Set only by a move to done that carries it; never by PUT.
  done_evidence?: string | null
  status: 'planned' | 'in_progress' | 'waiting' | 'testing' | 'done'
  assignee: string | null
  priority: 'low' | 'normal' | 'high' | 'urgent'
  project: string | null
  parent_id: string | null
  due_date: number | null
  start_date?: number | null
  sort_order: number
  created_at: number
  updated_at: number
  // Unix seconds of the card's last STATUS CHANGE (from kanban_card_events),
  // falling back to created_at when it has never moved. Use this for ageing and
  // stuck detection; updated_at is reset by comments and edits.
  last_status_at?: number
  archived_at: number | null
  // Set the first time the card is moved to in_progress and the assigned agent
  // is woken (kanban -> agent dispatch). NULL = never dispatched; the once-only
  // guard so re-dragging a card does not re-prompt the agent.
  dispatched_at: number | null
  // Row version, moved by a trigger on every change to a writable field. A PUT
  // that sends back the version it read is refused (409) if the card changed
  // since, instead of overwriting the change (writeKanbanCard).
  version: number
  // Seconds this card has spent SITTING IN in_progress, summed over every stay
  // there (kanban_card_events), plus the open stay up to now when it is in
  // progress right now. This is wall-clock time in the column, NOT hours of
  // work: nobody clocks in and out, so a card left in the column overnight
  // counts the night. undefined = the card has no event rows at all (it
  // predates the event table, or it has never moved), which is different from
  // 0 and must stay distinguishable -- 0 would claim a measurement we do not
  // have. Every reader must carry the distinction into what it renders.
  active_seconds?: number
  // Claim lock. Written ONLY by claimKanbanCard /
  // releaseKanbanCardClaim (and cleared by the release triggers in ensureKanbanClaimSchema); a claim whose
  // claim_expires_at <= now is expired and counts as no claim. Optional in the
  // type because rows built by hand in tests and older call sites omit them.
  claimed_by?: string | null
  claimed_at?: number | null
  claim_expires_at?: number | null
}

// A card as referenced FROM another card (blocker links). Deliberately narrow:
// the detail panel needs a name and a state to render a link, never the whole row.
export interface KanbanCardRef {
  id: string
  seq?: number
  title: string
  status: KanbanCard['status']
  archived_at: number | null
}

export interface KanbanComment {
  id: number
  card_id: string
  author: string
  content: string
  created_at: number
  /** True when the writer self-reported this as a machine/bulk comment, so a
   *  stuck-card detector does not read it as human work-trace. */
  automated: boolean
}

export interface KanbanLineComment {
  id: number
  card_id: string
  sha: string
  file: string
  line: number
  author: string
  content: string
  created_at: number
}

// Card 965b0b2b (upstream adoption): this sweep used to run INSIDE listKanbanCards(), i.e. on
// every READ of the board -- so the act of measuring the kanban changed the kanban, and the set
// a caller then saw was not the set that existed a moment earlier. Extracted to its own function,
// run on a clock (src/web/kanban-archive-runner.ts) instead of on whoever happens to look.
// Returns the number of cards archived, so a caller (the runner, or a test) can log/assert it.
export function sweepArchivedKanbanCards(): number {
  const archiveDays = Number(getEffectiveSettingValue('KANBAN_ARCHIVE_DONE_DAYS'))
  const archiveCutoff = Math.floor(Date.now() / 1000) - archiveDays * 86400
  // Auto-archive done cards older than KANBAN_ARCHIVE_DONE_DAYS days
  const result = db.prepare(
    "UPDATE kanban_cards SET archived_at = ? WHERE status = 'done' AND archived_at IS NULL AND updated_at < ?"
  ).run(Math.floor(Date.now() / 1000), archiveCutoff)
  return result.changes
}

// last_status_at: when the card LAST CHANGED COLUMN, not when its row was
// last touched. These are not the same thing, and the difference is a real
// blind spot: addKanbanComment() sets updated_at, so a card that has not
// moved in weeks looks fresh the moment anyone comments on it. The main agent
// comments more than anyone, so ageing measured on updated_at is mostly
// measuring the watcher, not the work. Falls back to created_at for cards
// that have never moved (no event rows), which is the honest age for those.
export function listKanbanCards(
  opts: { includeArchived?: boolean; agent?: string; statuses?: readonly string[]; ids?: readonly string[] } = {},
): KanbanCard[] {
  // A szures SZERVER-oldalon tortenik, mert a hivo nem tudja ellenorizni, hogy megtortent-e.
  // A defektus, amit ez javit: az `agent=` parametert a vegpont NEMAN eldobta, tehat egy
  // ugynok a TELJES tablat kapta vissza sajatjakent (mert eset: 139 idegen lapot "sajatnak"
  // latott, es egy elo tulajdonosi SOS-rol kezdett kerdezni).
  const feltetelek: string[] = []
  const ertekek: unknown[] = []
  if (!opts.includeArchived) feltetelek.push('c.archived_at IS NULL')
  // COLLATE NOCASE: configured names are capitalised (BOT_NAME=Marveen) while stored
  // assignees are typically lowercase (`marveen`); an exact match found neither spelling.
  if (opts.agent) { feltetelek.push('c.assignee = ? COLLATE NOCASE'); ertekek.push(opts.agent) }
  // Card 12b0f698: the status and id filters run in SQL, so a narrow read never builds the
  // whole board. An empty list is a caller's "match nothing", never "no filter".
  if (opts.statuses) {
    feltetelek.push(opts.statuses.length ? `c.status IN (${opts.statuses.map(() => '?').join(', ')})` : '0')
    ertekek.push(...opts.statuses)
  }
  if (opts.ids) {
    feltetelek.push(opts.ids.length ? `c.id IN (${opts.ids.map(() => '?').join(', ')})` : '0')
    ertekek.push(...opts.ids)
  }
  const where = feltetelek.length ? `WHERE ${feltetelek.join(' AND ')} ` : ''
  const cards = db
    .prepare(`SELECT c.rowid AS seq, c.*,
                     COALESCE((SELECT MAX(e.created_at) FROM kanban_card_events e
                               WHERE e.card_id = c.id), c.created_at) AS last_status_at
              FROM kanban_cards c ${where}ORDER BY c.sort_order ASC`)
    .all(...ertekek) as KanbanCard[]
  // In-progress dwell time per card (see sumInProgressSeconds below).
  const active = sumInProgressSeconds(cards.map((c) => c.id))
  for (const c of cards) {
    const v = active.get(c.id)
    if (v !== undefined) c.active_seconds = v
  }
  return cards
}

// Whether any card -- archived included -- is assigned to `name`, case-insensitively.
// The kanban `agent=` filter accepts such a name even when it is not a configured agent:
// external contributors get cards too, and they must be filterable.
export function kanbanAssigneeExists(name: string): boolean {
  return db.prepare('SELECT 1 FROM kanban_cards WHERE assignee = ? COLLATE NOCASE LIMIT 1').get(name) !== undefined
}

/**
 * The id of the in_progress card this agent is currently working, for the
 * context-guard new-card-dispatch tier (card f5f78e13). Picks the one whose
 * most recent move-to-in_progress EVENT is newest, not the one with the
 * newest `updated_at` -- `updated_at` moves on any comment, including one
 * posted by an unrelated gate/tool on a DIFFERENT in_progress card this same
 * agent holds (CYBERSEC F1, comment 31757: live board had 4 agents with
 * more than one in_progress card, including this tier's own live-proof
 * target), which would flap the tier's "current card" every time anyone
 * commented. `kanban_card_events` rows are written only by real status
 * transitions (moveKanbanCard / card creation), never by a comment, so
 * joining on the newest such event is immune to that. Picks the most
 * recently dispatched one when an agent somehow holds more than one -- a
 * known simplification (that case should not happen per the fleet's
 * one-card-at-a-time workflow, but this must not throw if it briefly does).
 * Returns null when the agent holds none, which the tier reads as "nothing
 * dispatched, never fires".
 */
export function getInProgressCardIdForAgent(assignee: string): string | null {
  const row = db
    .prepare(
      `SELECT c.id AS id
       FROM kanban_card_events e
       JOIN kanban_cards c ON c.id = e.card_id
       WHERE c.assignee = ? COLLATE NOCASE AND c.status = 'in_progress' AND c.archived_at IS NULL
         AND e.to_status = 'in_progress'
       ORDER BY e.created_at DESC, e.id DESC LIMIT 1`,
    )
    .get(assignee) as { id: string } | undefined
  return row?.id ?? null
}

// How long each card has stood in in_progress, summed over every separate stay.
//
// Read off kanban_card_events, which records from_status -> to_status per move.
// A stay opens on any event whose to_status is 'in_progress' and closes on the
// next event for that card; a card sitting in the column right now has an open
// stay that runs to `now`.
//
// WHAT THIS NUMBER IS NOT. It is wall-clock time in the column, not time worked.
// An agent that picks a card up at 09:00 and hands it back at 17:00 having spent
// twenty minutes on it scores eight hours here. We have no per-card clock-in, so
// this is the honest upper bound and nothing better is available today; every
// place that shows it says so.
//
// Cards with no event rows return NO entry rather than 0. The event table starts
// mid-history, so "never moved, or moved before we logged moves" and "moved, and
// spent zero time in progress" are genuinely different, and collapsing them into
// 0 would dress an absent measurement up as a measured zero.
export function sumInProgressSeconds(cardIds: string[]): Map<string, number> {
  const out = new Map<string, number>()
  if (cardIds.length === 0) return out
  const rows = db
    .prepare('SELECT card_id, to_status, created_at FROM kanban_card_events ORDER BY card_id, created_at ASC, id ASC')
    .all() as { card_id: string; to_status: string; created_at: number }[]
  const wanted = new Set(cardIds)
  const now = Math.floor(Date.now() / 1000)
  let openedAt: number | null = null
  let current = ''
  const flush = () => {
    // An open stay at the end of a card's event list is still running: the card
    // is in in_progress now, so it is charged up to the present moment.
    if (current && wanted.has(current) && openedAt !== null) {
      out.set(current, (out.get(current) ?? 0) + Math.max(0, now - openedAt))
    }
    openedAt = null
  }
  for (const r of rows) {
    if (r.card_id !== current) {
      flush()
      current = r.card_id
      // A card seen in the event table gets an entry even if it never entered
      // in_progress: that is a measured zero, unlike a card with no rows at all.
      if (wanted.has(current) && !out.has(current)) out.set(current, 0)
    }
    if (openedAt !== null) {
      if (wanted.has(current)) out.set(current, (out.get(current) ?? 0) + Math.max(0, r.created_at - openedAt))
      openedAt = null
    }
    if (r.to_status === 'in_progress') openedAt = r.created_at
  }
  flush()
  return out
}

export function getKanbanCard(id: string): KanbanCard | undefined {
  return db.prepare('SELECT rowid AS seq, * FROM kanban_cards WHERE id = ?').get(id) as KanbanCard | undefined
}

/** How far up a parent chain one stamp will walk. The fleet's own decomposition rule is four levels
 *  (Phase -> Task -> subtask -> step); 16 is slack, not a target, and the limit exists so a malformed
 *  chain cannot spin. */
//
// WHAT IS DELIBERATELY NOT HERE, AND HOW FAR THAT HOLDS. Archive, unarchive and delete do NOT
// bubble up: those tidy a thread rather than advance it, and a parent that looks "active" because
// a subcard was filed away is the same false signal in a new costume. Left out on purpose, not
// forgotten -- but only for the three dedicated functions (archiveKanbanCard, unarchiveKanbanCard,
// deleteKanbanCard), which is what the test asserts.
//
// It does NOT hold at the HTTP boundary. PUT /api/kanban/:id hands the raw JSON body to
// updateKanbanCard() with no field whitelist (routes/kanban.ts), so an `archived_at` arriving that
// way travels the bubbling path like any other field -- and this is live, not theoretical:
// web/app.js sends whole `{...card}` objects on the assignee and parent edits, so editing an
// already-archived card stamps its parent today. The fix belongs to the endpoint rather than here
// at the endpoint rather than here. TWO CORRECTIONS (B-wave, card 42938a74), because this comment
// pointed at something that does not exist and implied a fix that does not cover this case:
//   (1) card 531c6500 is NOT on the board -- not in the API, not in kanban_cards. The follow-up it
//       deferred to was never opened, so "when it lands" was waiting on nothing.
//   (2) A field whitelist DID land with this merge (KANBAN_WRITABLE_FIELDS + the PUT route's 400 on
//       an unknown field), and it does NOT close this case: `archived_at` is ON the writable list,
//       so a PUT carrying it is accepted and still bubbles. The hazard below stands as written.
const ANCESTOR_DEPTH_LIMIT = 16

/**
 * Stamp `updated_at` up the whole parent chain (adopted from upstream, card 4b03a88d).
 *
 * WHY THE FORK NEEDS THIS, measured on the live board while taking this card: phase card 607254fb
 * read as 4.7 HOURS stale while one of its children had been touched 1 minute earlier and another 11
 * minutes earlier. That is not cosmetic -- working rule 3 detects a stuck card from `updated_at`, and
 * the orchestrator acted on exactly this reading, judging the lane idle while it was mid-task. A
 * parent whose children are moving is not stale, and until now nothing said so.
 *
 * Cycle- and depth-guarded: `parent_id` is editable through the API, so a looping or runaway chain is
 * reachable input rather than a theoretical worry. Both cases stop and warn instead of throwing -- a
 * bad edge must not take down the write that triggered the stamp. NOT a `while (parent)` loop for the
 * same reason upstream's own version of this comment gives: a path that writes parent_id directly (a
 * script, a migration, a hand-edited database) can bypass parentWouldCycle (card 16e60d3c/5aaf7209,
 * already adopted further down this file), so this loop has to survive a cycle that got in some other
 * way, not just the one the public API refuses up front.
 */
function touchAncestorChain(parentId: string | null | undefined, now: number, startedAt: string): void {
  if (!parentId) return // root card: the common case, and it costs nothing
  const readParent = db.prepare('SELECT parent_id FROM kanban_cards WHERE id = ?')
  const stamp = db.prepare('UPDATE kanban_cards SET updated_at = ? WHERE id = ?')
  const seen = new Set<string>([startedAt])
  let current: string | null = parentId
  let depth = 0
  while (current) {
    if (seen.has(current)) {
      logger.warn({ cycleAt: current, from: startedAt }, 'kanban: parent_id cycle -- ancestor stamping stopped')
      return
    }
    if (++depth > ANCESTOR_DEPTH_LIMIT) {
      logger.warn({ from: startedAt, limit: ANCESTOR_DEPTH_LIMIT }, 'kanban: parent chain too deep -- ancestor stamping stopped')
      return
    }
    seen.add(current)
    stamp.run(now, current)
    current = (readParent.get(current) as { parent_id: string | null } | undefined)?.parent_id ?? null
  }
}

/** Look the card's parent up and stamp from there -- for call sites that already wrote the card row
 *  and do not otherwise need its parent_id. */
function touchAncestorsOf(cardId: string, now: number): void {
  const row = db.prepare('SELECT parent_id FROM kanban_cards WHERE id=?').get(cardId) as { parent_id: string | null } | undefined
  touchAncestorChain(row?.parent_id, now, cardId)
}
// NOTE: upstream's own parentWouldCycle(cardId, parentId) landed in THIS same hunk's upstream half
// (94765127) -- not adopted here as a second definition, because the fork already has one, further
// down this file (card 16e60d3c/5aaf7209, ACKNOWLEDGED_FORK_ANCHORS 'src/db.ts' tripwire), already
// wired into src/web/routes/kanban.ts's PUT/POST handlers. CORRECTION (card 14256aac, same merge):
// the two were NOT functionally equivalent -- upstream's walk fails closed (refuses) on a
// pre-existing cycle or a chain past ANCESTOR_DEPTH_LIMIT, the fork's prior version silently broke
// out and allowed the write (caught by upstream's own new src/__tests__/kanban-parent-cycle.test.ts,
// "terminates on data that already contains a cycle"). The fork's kept definition below now matches
// upstream's fail-closed contract; keeping both would still be a duplicate `export function
// parentWouldCycle` and a TypeScript error, so there is still only one definition.

// Kartya e25a549a, QA FAIL (qa2, 15782) + CYBERSEC NO-GO (10562): a kanban.ts ket HTTP
// route-handlere mar elutasitja az assignee="mikrob" irast, de a HARMADIK/NEGYEDIK/OTODIK iro-ut
// (POST /api/kanban/:id/breakdown/accept, POST /api/ideas/:id/promote[-breakdown]) KOZVETLENUL ezt
// a fuggvenyt hivja, a route-szintu ellenorzes megkerulesevel. Strukturalis vedelem a KOZOS
// iro-fuggvenyben (kodminosegi elv 6), nem csak a ket ismert hivoban -- egy jovoben nyilo hatodik
// iro-ut sem tudja megkerulni csendben.
function assertValidAssignee(assignee: unknown): void {
  if (isInvalidAssigneeShape(assignee)) throw new Error(INVALID_ASSIGNEE_TYPE_MESSAGE)
  if (isForbiddenAssignee(assignee)) throw new Error(FORBIDDEN_ASSIGNEE_MESSAGE)
}

// start_date and due_date are INTEGER unix seconds and every reader does
// `* 1000`, but SQLite is dynamically typed: a caller that sent "2026-09-12"
// (the natural shape when an agent writes a date) stored a STRING, which read
// back as NaN -- "Invalid Date" on the card and a card missing from the
// timeline. Coerced once, on the way in, instead of at every read site.
//
// Exactly three shapes are accepted, everything else becomes null:
//   1. epoch SECONDS, as a number or as digits in a string (also a decimal
//      shape, "1790000000.0", which the INTEGER column would store as the same
//      value -- kanban-field-events test), floored, below MAX_CARD_EPOCH_SECONDS
//      so a millisecond timestamp is refused instead of stored as a date tens
//      of thousands of years ahead;
//   2. a bare "YYYY-MM-DD", as UTC midnight -- the same instant the dashboard's
//      own <input type="date"> handler produces (`new Date(value)`). Local
//      midnight would be off by one in the edit modal (which reads the value
//      back with toISOString) for any timezone east of UTC, and saving the
//      modal would then move the date a day earlier;
//   3. a full ISO timestamp with an explicit offset ("Z" or "+02:00"), so the
//      instant does not depend on the server's timezone.
// No `Date.parse` fallback: V8's legacy formats read "12.09.2026" and
// "12/09/2026" month-first, "2026.09.12" as local midnight, "-5" and "Sep 12"
// as dates in 2001 -- a wrong date stored silently is worse than null. A day
// that does not exist on the calendar ("2026-02-30", which V8 rolls over to
// 2 March) is null too.
export const MAX_CARD_EPOCH_SECONDS = 1e11 // year 5138; any ms timestamp after 1973 is above it

const CARD_DATE_RE = /^(\d{4})-(\d{2})-(\d{2})$/
const CARD_ISO_OFFSET_RE =
  /^(\d{4})-(\d{2})-(\d{2})T\d{2}:\d{2}(?::\d{2}(?:\.\d+)?)?(?:Z|[+-]\d{2}:?\d{2})$/

function isCalendarDay(y: string, m: string, d: string): boolean {
  const dt = new Date(Date.UTC(Number(y), Number(m) - 1, Number(d)))
  return dt.getUTCFullYear() === Number(y) && dt.getUTCMonth() === Number(m) - 1 && dt.getUTCDate() === Number(d)
}

function epochSecondsOrNull(n: number): number | null {
  if (!Number.isFinite(n) || n < 0 || n >= MAX_CARD_EPOCH_SECONDS) return null
  return Math.floor(n)
}

export function normaliseCardDate(v: unknown): number | null {
  if (v === null || v === undefined || v === '') return null
  if (typeof v === 'number') return epochSecondsOrNull(v)
  if (typeof v !== 'string') return null
  const trimmed = v.trim()
  if (/^\d+(\.\d+)?$/.test(trimmed)) return epochSecondsOrNull(Number(trimmed))
  const m = CARD_DATE_RE.exec(trimmed) ?? CARD_ISO_OFFSET_RE.exec(trimmed)
  if (!m || !isCalendarDay(m[1], m[2], m[3])) return null
  const ms = Date.parse(trimmed)
  return Number.isNaN(ms) ? null : epochSecondsOrNull(ms / 1000)
}

// The fields createKanbanCard actually reads off its argument. Deliberately a
// SUBSET of KANBAN_WRITABLE_FIELDS (the PUT/update set), not the same list:
// creation computes its own `sort_order` (see below) and never accepts
// `archived_at` (a new card is never pre-archived), so a caller that POSTs
// either is silently ignored no matter what the row ends up looking like.
// Exported so the HTTP boundary (POST /api/kanban) can build its "known
// field" warn-set from what this function actually writes instead of
// borrowing PUT's set and silently under-warning on these two (Szotasz's
// review on #1501: `POST {title, archived_at: 12345, sort_order: 99}`
// returned 200, stored `archived_at=null` and `sort_order=0`, logged nothing).
export const KANBAN_CREATE_FIELDS = [
  'title', 'description', 'test_steps', 'status', 'assignee', 'priority', 'project', 'parent_id', 'due_date',
  'start_date',
] as const

export function createKanbanCard(card: {
  id: string
  title: string
  description?: string
  test_steps?: string
  status?: KanbanCard['status']
  assignee?: string
  priority?: KanbanCard['priority']
  project?: string
  parent_id?: string
  due_date?: number | string | null
  start_date?: number | string | null
}): void {
  assertValidAssignee(card.assignee)
  const now = Math.floor(Date.now() / 1000)
  const status = card.status ?? 'planned'
  const maxRow = db.prepare(
    'SELECT MAX(sort_order) as m FROM kanban_cards WHERE status = ? AND archived_at IS NULL'
  ).get(status) as { m: number | null }
  const sortOrder = (maxRow?.m ?? -1) + 1

  db.prepare(
    `INSERT INTO kanban_cards (id, title, description, test_steps, status, assignee, priority, project, parent_id, due_date, start_date, sort_order, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(
    card.id, card.title, card.description ?? null, card.test_steps ?? null, status,
    card.assignee ?? null, card.priority ?? 'normal',
    card.project ?? null, card.parent_id ?? null, normaliseCardDate(card.due_date), normaliseCardDate(card.start_date), sortOrder, now, now
  )
  // A card BORN in a status other than 'planned' gets its opening event row
  // here, because nothing else will ever write one for it: kanban_card_events
  // is only appended on a MOVE, so a card created straight into in_progress had
  // no history at all and its time-in-progress read "not measured" forever.
  // from_status is NULL, which is the honest value -- the card came into being
  // here, it did not move from somewhere.
  if (status !== 'planned') {
    db.prepare(
      'INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at) VALUES (?, ?, ?, ?, ?)'
    ).run(card.id, null, status, card.assignee ?? null, now)
  }
  // Filing a new subcard is work on the thread.
  touchAncestorChain(card.parent_id, now, card.id)
  // Card 6cd61430: a new card can already state its pair and its parent.
  noteRelations(cardEdges({ id: card.id, description: card.description, parent_id: card.parent_id }))
}

// recordCardLanding/listCardLandings (card_landings read/write) moved to card-landings-record.ts
// (card ec34c025) -- re-exported here so no existing import site (../db.js) has to move.
export { recordCardLanding, listCardLandings } from './card-landings-record.js'

/**
 * The last signal a card carries in its comments:
 *   'review'  -- the author reported the work done and nothing has judged it yet;
 *   'verdict' -- a gate answered after that REVIEW (PASS/GO or FAIL/NO-GO);
 *   'none'    -- neither.
 *
 * Used by {@link reviewedCardBlocksInProgress}: a card sitting on an unanswered REVIEW must not be
 * yanked back into in_progress, but one that has been FAILED (or passed) may legitimately move.
 */
/** Authors whose PASS/FAIL/GO/NO-GO counts as a gate verdict -- the same set the gate-scan scripts
 *  filter on. The orchestrator is deliberately NOT here (card c4f2de32, Cybered): MikroB's routine
 *  tiering sentence ("DONE csak QA PASS + Cybersec GO") reads exactly like a verdict, so counting it
 *  would silently switch the guard off for that card and bring the churn straight back. Nor is the
 *  card's own author -- a "REVIEW ... tests PASS" must not clear its own review. */
const GATE_AUTHORS = ['qa', 'qa2', 'cybersec', 'cybersec2', 'cybered']

/** A verdict is ANCHORED at the start of the comment (card c4f2de32, Cybersec NO-GO). Matching
 *  anywhere in the opening 200 characters let a passing MENTION of a verdict -- "the paired card got
 *  its GO", a progress note written after the QA PASS -- clear the guard. */
const VERDICT_HEAD_RE = /^\W*(?:\[[^\]]{0,32}\]\s*)?(?:[A-Z][A-Z0-9_-]{0,16}\s+){0,3}(PASS|FAIL|GO|NO-GO)\b/i

/** Comments the offload script posts on the card automatically. They are 7B free text, so a phrase
 *  inside one must never decide whether a workflow control holds (same class as the 3307b428
 *  draft-guard finding). Skipped before any classification. */
const DRAFT_MARKER_RE = /^\W*(\[)?LOCAL[- ]?LLM/i

function isDraftComment(content: string): boolean {
  return DRAFT_MARKER_RE.test((content || '').trimStart())
}

function firstLine(content: string): string {
  return (content || '').trim().split('\n')[0] ?? ''
}

/**
 * The last signal a card carries in its comments:
 *   'review'  -- the author reported the work done and no GATE has judged it since;
 *   'verdict' -- a gate answered after that REVIEW (PASS/GO or FAIL/NO-GO);
 *   'none'    -- neither exists.
 *
 * Each class is looked up on its OWN (newest REVIEW, newest gate verdict) rather than scanned in a
 * fixed window (card c4f2de32, Cybersec NO-GO): with a 20-comment window, a chatty card pushed its
 * own REVIEW out of view and the guard stopped seeing it -- comment volume must not decide whether a
 * control holds.
 */
export function latestKanbanSignal(cardId: string): 'review' | 'verdict' | 'none' {
  const rows = db.prepare(
    'SELECT id, author, content FROM kanban_comments WHERE card_id = ? ORDER BY id DESC'
  ).all(cardId) as { id: number; author: string; content: string }[]

  let lastReviewId = 0
  let lastVerdictId = 0
  for (const r of rows) {
    if (isDraftComment(r.content)) continue
    const head = firstLine(r.content)
    const author = (r.author || '').toLowerCase()
    if (lastVerdictId === 0 && GATE_AUTHORS.includes(author) && VERDICT_HEAD_RE.test(head)) {
      lastVerdictId = r.id
    }
    if (lastReviewId === 0 && /^\W*REVIEW\b/i.test(head)) lastReviewId = r.id
    if (lastReviewId !== 0 && lastVerdictId !== 0) break
  }

  if (lastReviewId === 0 && lastVerdictId === 0) return 'none'
  return lastVerdictId > lastReviewId ? 'verdict' : 'review'
}

/**
 * True when moving `id` to `in_progress` would re-open work that is finished and waiting to be
 * judged (card c4f2de32).
 *
 * The failure this prevents, seen three times in one afternoon: a card sits at waiting with a
 * REVIEW comment and a commit, something flips it back to in_progress, and the next agent to look
 * at the board sees "in progress, no movement" and rebuilds work that already exists. A gate FAIL
 * is the legitimate way back into in_progress -- and that leaves a verdict comment, which is
 * exactly what distinguishes the two cases.
 */
export function reviewedCardBlocksInProgress(id: string, nextStatus: string): boolean {
  if (nextStatus !== 'in_progress') return false
  const current = (db.prepare('SELECT status FROM kanban_cards WHERE id=?').get(id) as { status: string } | undefined)?.status
  if (current !== 'waiting') return false
  // FAIL-CLOSED (card c4f2de32, Cybersec NO-GO): only a gate verdict newer than the last REVIEW
  // opens the way back. An unclassifiable card blocks too -- a waiting card whose comments say
  // nothing is exactly the case where re-opening it silently is most likely to be a mistake, and
  // `force` (recorded as such) is the deliberate way through.
  return latestKanbanSignal(id) !== 'verdict'
}

/**
 * The unmet predecessors that BLOCK a transition, or [] when it may proceed (card a8aa9ae5).
 *
 * ONE PREDICATE, EVERY WRITER. The enforcement lives in moveKanbanCard and updateKanbanCard rather
 * than in the HTTP handlers, because there are THREE doors into a status change -- PUT
 * /api/kanban/:id, POST /api/kanban/:id/move, and the scheduler's direct moveKanbanCard() call in
 * this file -- and a route-level guard sees two of them. The routes still call this to build the
 * 409 body; they get the same answer because it is the same function, not a second copy.
 *
 * BOTH DIRECTIONS ARE GUARDED (in_progress AND done), per Peti: the dependency has to be met for
 * the work to be COMPLETED, not merely to be started. `waiting` is deliberately NOT guarded -- a
 * builder must be able to hand finished work to a gate; the block lands at the close.
 */
export function dependencyBlockers(id: string, nextStatus: string): KanbanCard[] {
  if (nextStatus !== 'in_progress' && nextStatus !== 'done') return []
  // card d06a325d/58669bf2: kanban_card_blockers is a second, independent predecessor-edge type
  // (the /blockers route) that used to go unenforced here -- see getUnmetCardBlockers's own
  // comment. Merged in, deduped by id (a predecessor set via BOTH routes counts once).
  const predecessors = getUnmetKanbanPredecessors(id)
  const seen = new Set(predecessors.map((c) => c.id))
  for (const blocker of getUnmetCardBlockers(id)) {
    if (!seen.has(blocker.id)) { predecessors.push(blocker); seen.add(blocker.id) }
  }
  return predecessors
}

/**
 * How wide a window counts as "at once", and how many status writes inside it make a burst
 * (card 4bbb5167). Both are env-tunable because the right number is a property of the fleet's
 * traffic, not of this code, and the fleet grows.
 *
 * THE NUMBER IS MEASURED, not chosen for roundness. Over the 1880 status events on the board,
 * the densest 60-second window per day was: 1, 289, 111, 15, 2. The two three-digit days are the
 * mass triage this card's parent audit (6980f9c7) is about. The 15 is a real, deliberate bulk
 * sweep (the 2026-09-08 ghost-card reconstruction) -- it belongs on the bulk side of the line and
 * it already named an actor. Every other moment of ordinary fleet work sits at 1-2. So 10 leaves
 * five times the headroom over normal traffic while still catching both mass episodes and the one
 * legitimate sweep.
 */
export const BULK_ATTRIBUTION_WINDOW_SECONDS = Number(process.env.KANBAN_BULK_WINDOW_SECONDS) > 0
  ? Number(process.env.KANBAN_BULK_WINDOW_SECONDS)
  : 60
export const BULK_ATTRIBUTION_THRESHOLD = Number(process.env.KANBAN_BULK_THRESHOLD) > 0
  ? Number(process.env.KANBAN_BULK_THRESHOLD)
  : 10

/** The message a refused bulk write gets. Exported so the route and the test name the same text. */
export const BULK_ATTRIBUTION_MESSAGE =
  'Tömeges állapotváltoztatás: az utolsó ' + BULK_ATTRIBUTION_WINDOW_SECONDS + ' másodpercben már ' +
  BULK_ATTRIBUTION_THRESHOLD + ' vagy több kártya státusza változott, ezért ez az írás csak ' +
  'attribúcióval mehet át. Küldd el mindkét mezőt: "actor" (ki csinálja) és "reason" (miért), ' +
  'például {"status":"done","actor":"mikrob","reason":"triázs-köteg 2/3, QA PASS visszaigazolva"}. ' +
  'Egy-egy kártya mozgatását ez nem érinti.'

/**
 * Does THIS status write need an actor and a reason, because it is part of a burst? (card 4bbb5167)
 *
 * WHY A BURST AND NOT AN ENDPOINT. The card asks for mandatory attribution "on the bulk paths",
 * and the measurement says there are none: the board has exactly one status door per verb
 * (POST /api/kanban/:id/move and PUT /api/kanban/:id), no endpoint anywhere takes a list of card
 * ids, and no committed script loops over them. A mass close is N ordinary writes, so the only
 * thing that distinguishes it from ordinary work is its SHAPE, and that is what this measures.
 *
 * Deliberately NOT bypassable by `force`: `force` says "I know a guard is in the way", which is a
 * different claim from "here is who I am and why". The way past this one is to answer it.
 *
 * A refused write inserts no row, so the window drains on its own -- a caller can never lock the
 * board out of status changes by tripping this.
 *
 * Card 1bd7debf / Cybersec F-1: a refusal used to leave no trace anywhere -- an audit asking "how
 * many unattributed bursts did the guard actually stop" had no way to answer. Logged here, once,
 * so every caller (both status doors) gets it for free instead of three separate call sites having
 * to remember to log the same thing.
 */
export function bulkAttributionRequired(
  nowSec: number,
  actor?: string | null,
  reason?: string | null,
  cardId?: string
): boolean {
  if (actor?.trim() && reason?.trim()) return false
  const since = nowSec - BULK_ATTRIBUTION_WINDOW_SECONDS
  const row = db
    .prepare('SELECT COUNT(*) AS n FROM kanban_card_events WHERE created_at >= ?')
    .get(since) as { n: number } | undefined
  const recentEvents = row?.n ?? 0
  const fires = recentEvents >= BULK_ATTRIBUTION_THRESHOLD
  if (fires) {
    // reason is caller-supplied free text and can be present even when the guard fires (e.g. actor
    // missing, reason not) -- unbounded, it would let an unauthenticated caller inflate a log line
    // arbitrarily (card 1ef7bd9c, Cybersec LOW on 1bd7debf).
    logger.warn(
      {
        cardId,
        actor: actor ?? null,
        reason: reason ? reason.slice(0, 200) : null,
        recentEvents,
        windowSeconds: BULK_ATTRIBUTION_WINDOW_SECONDS,
      },
      'bulk-attribution guard refused an unattributed status write (card 1bd7debf)'
    )
  }
  return fires
}

/**
 * Update a card's fields. A status change made THROUGH THIS PATH is audited like a move
 * ({@link moveKanbanCard}) instead of silently rewriting the column: an unaudited status write is
 * how a waiting+REVIEW card kept reappearing as in_progress with nothing in kanban_card_events to
 * show for it (card c4f2de32).
 *
 * Returns false and changes NOTHING when the status change is blocked by
 * {@link reviewedCardBlocksInProgress} -- pass `force` for the rare deliberate override.
 */
// A status change made through here is audited exactly like one made through
// moveKanbanCard. Until this, only the dashboard's drag-and-drop (the /move
// route) recorded kanban_card_events, while the PUT route -- the one every
// agent and every script uses -- wrote none. Measured 2026-08-29: 8 events in
// the whole table, the newest 6 weeks old, so "when did this card become
// in_progress" was unanswerable for essentially every card on the board.
// The columns updateKanbanCard actually writes. Exported so the HTTP boundary
// (PUT /api/kanban/:id) can validate a body against exactly this set instead of
// duplicating the list -- a field that is not here is silently dropped by the
// spread below, which is the #1023 data-loss bug when the caller believed it
// was writing one (e.g. `description_append`).
//
// `archived_at` is DELIBERATELY NOT HERE (card db3ff9bd, Cybersec+Cybered finding). It used to be
// on this list, which let a generic PUT /api/kanban/:id body carrying `archived_at` (the whole-card
// round-trip shape web/app.js sends on an assignee/parent edit) bubble the field straight through
// this function's UPDATE -- completely bypassing archiveKanbanCard's open-children guard and its
// own dedicated audit row (recordKanbanFieldEvent), and doing so silently, one card at a time, with
// no trace beyond a generic field-change row. archiveKanbanCard/unarchiveKanbanCard are the ONLY
// writers now; see the archived_at pin below.
export const KANBAN_WRITABLE_FIELDS = [
  'title', 'description', 'test_steps', 'status', 'assignee', 'priority', 'project',
  // Koteg 22 (upstream #1862): 'start_date' adopted -- a genuine new field (planned
  // start date, drawn as the timeline bar start). 'archived_at' is deliberately NOT
  // added back: see the comment above this array (card db3ff9bd, Cybersec+Cybered
  // finding) -- re-adding it here would reopen the exact bypass that card closed.
  'parent_id', 'due_date', 'start_date', 'sort_order',
] as const

// The columns whose changes updateKanbanCard records in kanban_card_field_events
// (card f6fba9ec). An audit asking "when did the deadline move, and who moved
// it" could not be answered: kanban_card_events holds status transitions only,
// and updated_at moves on any write. Status keeps its own table.
export const KANBAN_AUDITED_FIELDS = ['due_date', 'assignee', 'priority', 'archived_at'] as const

// dispatched_at guards ONE in_progress spell (one activation -> one wake-up
// message), it is not a permanent tombstone. The rule every status path shares
// -- moveKanbanCard, updateKanbanCard and scripts/kartya-es-ertesites.py (whose
// test mirrors this function): a write that leaves the card anywhere but
// in_progress clears it, whatever the previous status was, so the next pull to
// in_progress wakes the assignee again and a row already stuck this way heals.
// Only clearing is shared: the wake-up itself (fireKanbanDispatch) stays on the
// /move route, so a PUT or the script never sends one.
export function kanbanWriteClearsDispatch(nextStatus: string | null | undefined): boolean {
  return nextStatus !== 'in_progress'
}

export type KanbanCardWriteResult =
  | { ok: true; version: number }
  | { ok: false; reason: 'not_found' }
  | { ok: false; reason: 'stale'; current_version: number }
  // Koteg 24 (card 57044a66): the pre-existing guard refusals (reviewed-card reopen without
  // force, an unmet predecessor without a forced actor, a bulk status change without
  // attribution) folded into this result type rather than overloading 'not_found' for them --
  // each already has its OWN dedicated error body at the route layer (dependencyBlockBody,
  // the bulk_attribution_required check), so the exact reason reaching here is a backstop
  // detail, not load-bearing for the caller's response.
  | { ok: false; reason: 'blocked' }

// The boolean form for callers that make no claim about what they read: true when
// the card exists (written or a no-op), false when it does not.
export function updateKanbanCard(
  id: string,
  fields: Partial<Omit<KanbanCard, 'id' | 'created_at' | 'version'>>,
  opts?: { actor?: string; force?: boolean; reason?: string }
): boolean {
  return writeKanbanCard(id, fields, opts?.actor, null, opts).ok
}

// `expectedVersion` is the version the caller based its body on. A client that
// GETs a card, sits on it and PUTs the whole object back would otherwise overwrite
// whatever changed meanwhile: by then the stale values are its own request body,
// and nothing here can tell them from a deliberate edit. With the version it is
// told it lost ('stale' -> 409 at the route) and nothing is written. Without it
// (null/undefined) the write is last-writer-wins, as before.
//
// For such a caller the check is also in the UPDATE itself (`version = ?`), not
// only in the comparison below: another process writing the table between that
// read and this write would otherwise slip through. A caller without a version
// gets the unconditional write it always got.
//
// Koteg 24 (card 57044a66): `opts` carries this fork's own guard-bypass controls (force/reason),
// unrelated to upstream's optimistic-concurrency `expectedVersion` -- both are needed by the
// same /api/kanban/:id PUT route, so both parameters live on the one real implementation rather
// than forking into two incompatible writers.
export function writeKanbanCard(
  id: string,
  fields: Partial<Omit<KanbanCard, 'id' | 'created_at' | 'version'>>,
  actor?: string,
  expectedVersion?: number | null,
  opts?: { force?: boolean; reason?: string },
): KanbanCardWriteResult {
  if (fields.assignee !== undefined) assertValidAssignee(fields.assignee)
  const card = getKanbanCard(id)
  if (!card) return { ok: false, reason: 'not_found' }
  // Before the no-op check on purpose: a caller holding an old copy is told so even
  // when its body happens to change nothing, rather than reading the ok as "my copy
  // is current".
  if (expectedVersion != null && expectedVersion !== card.version) {
    return { ok: false, reason: 'stale', current_version: card.version }
  }
  const statusChanges = fields.status !== undefined && fields.status !== card.status
  const blocked = statusChanges && reviewedCardBlocksInProgress(id, fields.status as string)
  if (blocked && !opts?.force) return { ok: false, reason: 'blocked' }
  // Card a8aa9ae5: an unmet predecessor blocks the same two transitions here as everywhere else.
  // Card a8aa9ae5 / Cybersec F-1: `force` alone is NOT the bypass -- the three sibling guards on
  // this state machine all require an allowlisted actor with it, and the one place that did not
  // (newDevStop, before 31cc1cd4) was abused. `force` without an actor is now just a refusal.
  const depBlocked = statusChanges && dependencyBlockers(id, fields.status as string).length > 0
  if (depBlocked && !isForceActor(opts?.force === true, actor)) return { ok: false, reason: 'blocked' }
  // Card 4bbb5167: a status write that is part of a burst has to say who and why. Checked here
  // rather than in the routes for the reason dependencyBlockers gives above -- there are three
  // doors into a status change and a route-level guard sees two of them.
  if (statusChanges && bulkAttributionRequired(Math.floor(Date.now() / 1000), actor, opts?.reason, id)) {
    return { ok: false, reason: 'blocked' }
  }
  // `forced` records only whether THIS transition actually needed the reviewed-card-reopen
  // override -- an ordinary in_progress move that happens to carry `force:true` (e.g. an exempt
  // agent's client always sends it) is not itself a guard override and must not read as one; see
  // the sibling fix in moveKanbanCard (kanban-review-guard.test.ts pins the same contract there).
  const forcedFlag = blocked || depBlocked ? 1 : 0
  const now = Math.floor(Date.now() / 1000)
  // Coerce only what the CALLER sent, never the merged record: normalising a
  // legacy value already in the row would make an unrelated PUT look like a
  // real change and stamp updated_at.
  const incoming = { ...fields }
  if ('due_date' in incoming) incoming.due_date = normaliseCardDate(incoming.due_date)
  if ('start_date' in incoming) incoming.start_date = normaliseCardDate(incoming.start_date)
  // archived_at pinned to the CARD's own value, after the fields spread, so a caller's attempt to
  // change it (accidental round-trip or deliberate) can never take effect through this function --
  // see the KANBAN_WRITABLE_FIELDS comment above for why (card db3ff9bd).
  const f = { ...card, ...incoming, archived_at: card.archived_at, updated_at: now }
  // #1023: bump updated_at ONLY when a writable column actually changes. The
  // UPDATE below always matches the row, so a no-op PUT (an unknown field, or a
  // known field echoed back unchanged) used to stamp updated_at=now and report
  // success -- destroying the exact "this card is stale, go look" signal the
  // failed write should have preserved. A no-op is not a failure: return true
  // (the card exists) but touch nothing.
  const realChange = KANBAN_WRITABLE_FIELDS.some((k) => f[k] !== card[k])
  if (!realChange) return { ok: true, version: card.version }
  // Bound twice as two anonymous parameters: a numbered `?N` would alias the N-th
  // parameter of the whole statement, not this clause.
  const guard = expectedVersion ?? null
  // ONE TRANSACTION for the card write and every row it owes (card f6fba9ec,
  // a review finding): the UPDATE, the ancestor stamps, the status event and the
  // field events either all happen or none does. Before, a row insert that
  // threw (an actor SQLite cannot bind: a PUT with actor true answered 500)
  // left the card changed with no row saying who changed it.
  return db.transaction((): KanbanCardWriteResult => {
    const changed = db.prepare(
      `UPDATE kanban_cards SET title=?, description=?, test_steps=?, status=?, assignee=?, priority=?, project=?, parent_id=?, due_date=?, start_date=?, sort_order=?, updated_at=?, archived_at=?
       WHERE id=? AND (? IS NULL OR version=?)`
    ).run(f.title, f.description, f.test_steps, f.status, f.assignee, f.priority, f.project, f.parent_id, f.due_date, f.start_date ?? null, f.sort_order, f.updated_at, f.archived_at, id, guard, guard).changes > 0
    if (!changed) {
      // Gone, or (only with a version) moved on between the read above and this write.
      const current = getKanbanCard(id)
      return current ? { ok: false, reason: 'stale', current_version: current.version } : { ok: false, reason: 'not_found' }
    }
    // Same dispatched_at rule as moveKanbanCard (kanbanWriteClearsDispatch). Before,
    // a card the PUT took out of in_progress kept its stamp, and the next /move to
    // in_progress woke nobody. The PUT only clears: it never dispatches.
    if (changed && kanbanWriteClearsDispatch(f.status)) {
      db.prepare('UPDATE kanban_cards SET dispatched_at=NULL WHERE id=?').run(id)
    }
    if (changed) {
      touchAncestorChain(f.parent_id, now, id)
      // A re-parent leaves the OLD chain stale too: that subtree just lost a child, which is a change
      // to it even though no row beneath it was written.
      if (card.parent_id && card.parent_id !== f.parent_id) touchAncestorChain(card.parent_id, now, id)
    }
    // Only a REAL transition is an event: a PUT that edits the title or the
    // assignee and echoes the unchanged status back must not log one, or the
    // history fills with noise that hides the transitions worth reading.
    if (changed && statusChanges) {
      const r = db.prepare(
        'INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at, forced, reason) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(id, card.status, f.status, actor ?? null, now, forcedFlag, opts?.reason?.trim() || null)
      // Card d05d72b3: waiting/done is the qualifying transition -- see maybeResolveStuckIncident's
      // own comment for why the filter lives here, at the ONE place that knows a status event was
      // just written, rather than duplicated inside that function.
      if (f.status === 'waiting' || f.status === 'done') {
        maybeResolveStuckIncident(id, 'kanban_card_events', Number(r.lastInsertRowid), now)
      }
    }
    if (changed) recordKanbanFieldChanges(id, card, actor, now)
    // Card 6cd61430: an edit can ADD a Pair-* line or a parent. It can also REMOVE one, and this
    // insert-only path cannot see that -- reconcileKanbanRelations() is what deletes the stale edge,
    // which is why the sweep is a reconcile and not a backfill.
    if (changed) noteRelations(cardEdges({ id, description: f.description, parent_id: f.parent_id }))
    // Koteg 24 (card 57044a66): read back, not card.version + 1 -- a trigger may move it more
    // than once in one write (the title gate's own UPDATE re-fires it), and the caller chains
    // its next write on the value actually stored.
    const stored = getKanbanCard(id)
    return { ok: true, version: stored?.version ?? card.version + 1 }
  })()
}

/** The fields whose changes are audited here. `status` is excluded because kanban_card_events
 *  already owns it, and `updated_at` because it changes on every write and would say nothing.
 *  KANBAN_AUDITED_FIELDS first and in ITS order (card f6fba9ec): a write that changes several of
 *  them at once inserts in that order, which kanban-field-events.test.ts pins -- getKanbanCardFieldEvents
 *  filters its own result to that public subset, but the insert order is one shared sequence. */
const AUDITED_CARD_FIELDS = [
  ...KANBAN_AUDITED_FIELDS,
  'title',
  'description',
  'project',
  'parent_id',
] as const

/** `sort_order` is deliberately NOT audited: a drag inside a column rewrites it on every card that
 *  shifted, so auditing it would bury the edits somebody actually wants to find under reordering
 *  noise. The question this table exists to answer is "who changed what this card SAYS". */
/** How much of a changed value the trail keeps (card 7fd6dd23, Cybersec F-3).
 *
 *  `title` and `description` are free text, so without a cap this table would keep EVERY past
 *  version of a long description for ever, and the endpoint hands them back. Two consequences the
 *  parent card did not consider: unbounded growth, and text that an editor removed from a card
 *  living on in the audit unless it is deleted in TWO places.
 *
 *  A cap, not a hash: a hash bounds the growth and destroys the only thing the row is for --
 *  telling a reader WHAT it used to say. 500 characters answers "who put the [50%] there", which
 *  is the question this table exists for, and a truncated tail is marked so nobody reads a cut
 *  value as the whole one. The two-place-deletion point stays TRUE and is documented rather than
 *  pretended away -- it is inherent to keeping any history at all. */
export const FIELD_AUDIT_VALUE_MAX = 500

function clipAuditValue(v: unknown): string | null {
  if (v === null || v === undefined) return null
  const s = String(v)
  return s.length <= FIELD_AUDIT_VALUE_MAX ? s : `${s.slice(0, FIELD_AUDIT_VALUE_MAX)}…[levágva]`
}

function recordKanbanFieldChanges(
  id: string,
  before: KanbanCard,
  actor: string | undefined,
  nowMs: number,
): void {
  // Card f6fba9ec: compared against the row as STORED after the write, not the caller's in-memory
  // `after` -- a value sent back in a shape the column stores the same way (a due date as the
  // string "1790000000" for a stored 1790000000) is then correctly not a change.
  const stored = getKanbanCard(id)
  if (!stored) return
  const stmt = db.prepare(
    'INSERT INTO kanban_card_field_events (card_id, field, old_value, new_value, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  )
  for (const field of AUDITED_CARD_FIELDS) {
    const rawA = (before as unknown as Record<string, unknown>)[field]
    const rawB = (stored as unknown as Record<string, unknown>)[field]
    const a = rawA == null ? null : String(rawA)
    const b = rawB == null ? null : String(rawB)
    if (a === b) continue
    const r = stmt.run(id, field, clipAuditValue(a), clipAuditValue(b), actor ?? null, nowMs)
    // Card d05d72b3: title ([NN%] progress) or assignee changing is the OTHER qualifying signal --
    // see maybeResolveStuckIncident's own comment. `archived_at`/`predecessor_removed`, written via
    // the sibling recordKanbanFieldEvent below, are NOT in this loop and are deliberately excluded.
    if (field === 'title' || field === 'assignee') {
      maybeResolveStuckIncident(id, 'kanban_card_field_events', Number(r.lastInsertRowid), nowMs)
    }
  }
}

/** One audited field change. Used by the paths that write a column with their own UPDATE and so
 *  never pass through updateKanbanCard's comparison loop. */
function recordKanbanFieldEvent(
  cardId: string,
  field: string,
  oldValue: string | null,
  newValue: string | null,
  actor: string | undefined,
  nowMs: number,
): void {
  db.prepare(
    'INSERT INTO kanban_card_field_events (card_id, field, old_value, new_value, actor, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(cardId, field, clipAuditValue(oldValue), clipAuditValue(newValue), actor ?? null, nowMs)
}

// --- Structured gate-verdict records (card 2bfa4c67) -- see the CREATE TABLE comment above for
// the full rationale (additive, author_verified, proposer). ---

export type GateVerdictGate = 'QA' | 'CYBERSEC' | 'CYBERED'
export type GateVerdictWord = 'PASS' | 'FAIL' | 'GO' | 'NO-GO'

export interface KanbanVerdict {
  readonly id: number
  readonly card_id: string
  readonly gate: GateVerdictGate
  readonly verdict: GateVerdictWord
  readonly sha: string | null
  readonly round: number
  readonly findings_ref: string | null
  readonly proposer: string | null
  readonly author: string
  readonly author_verified: 0 | 1
  readonly created_at: number
}

export interface AddKanbanVerdictInput {
  gate: GateVerdictGate
  verdict: GateVerdictWord
  sha?: string | null
  round?: number
  findingsRef?: string | null
  proposer?: string | null
  author: string
  authorVerified: boolean
}

export function addKanbanVerdict(cardId: string, input: AddKanbanVerdictInput): KanbanVerdict {
  const now = Math.floor(Date.now() / 1000)
  const info = db
    .prepare(
      'INSERT INTO kanban_verdicts (card_id, gate, verdict, sha, round, findings_ref, proposer, author, author_verified, created_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
    )
    .run(
      cardId,
      input.gate,
      input.verdict,
      input.sha ?? null,
      input.round ?? 1,
      input.findingsRef ?? null,
      input.proposer ?? null,
      input.author,
      input.authorVerified ? 1 : 0,
      now,
    )
  return db.prepare('SELECT * FROM kanban_verdicts WHERE id = ?').get(info.lastInsertRowid) as KanbanVerdict
}

/** All verdicts for a card, oldest first -- the full history, not just the latest per gate. */
export function getKanbanVerdicts(cardId: string): KanbanVerdict[] {
  return db
    .prepare('SELECT * FROM kanban_verdicts WHERE card_id = ? ORDER BY created_at ASC, id ASC')
    .all(cardId) as KanbanVerdict[]
}

/** Every verdict row for `gate` on `cardId` at or after `sinceTs` (or all, if `sinceTs` is null),
 *  oldest first -- card 2bfa4c67 round 2 (WhiteHat2 N2): the completeness guard needs the whole
 *  sequence, not just the newest row, to apply authenticated-negative precedence (a verified
 *  FAIL/NO-GO must not be silently overridden by a later UNVERIFIED PASS/GO). Replaces the old
 *  single-row `getFreshKanbanVerdict`, which could only ever see the latest row and therefore had
 *  no way to apply that precedence at all. */
export function getKanbanVerdictsForGate(cardId: string, gate: GateVerdictGate, sinceTs: number | null): KanbanVerdict[] {
  return (
    sinceTs === null
      ? db.prepare('SELECT * FROM kanban_verdicts WHERE card_id = ? AND gate = ? ORDER BY created_at ASC, id ASC').all(cardId, gate)
      : db.prepare('SELECT * FROM kanban_verdicts WHERE card_id = ? AND gate = ? AND created_at >= ? ORDER BY created_at ASC, id ASC').all(cardId, gate, sinceTs)
  ) as KanbanVerdict[]
}

// --- Structured gate-ASSIGNMENT records (card 2bfa4c67) -- append-only, latest row = current. ---

export interface KanbanGateAssignment {
  readonly id: number
  readonly card_id: string
  readonly gates: string
  readonly actor: string
  readonly created_at: number
}

export function setKanbanGateAssignment(cardId: string, gates: readonly GateVerdictGate[], actor: string): KanbanGateAssignment {
  const now = Math.floor(Date.now() / 1000)
  const info = db
    .prepare('INSERT INTO kanban_gate_assignments (card_id, gates, actor, created_at) VALUES (?, ?, ?, ?)')
    .run(cardId, JSON.stringify(gates), actor, now)
  return db.prepare('SELECT * FROM kanban_gate_assignments WHERE id = ?').get(info.lastInsertRowid) as KanbanGateAssignment
}

// --- Structured fix-PROPOSAL records (card 2bfa4c67 delta, B2/W3) -- append-only, latest row =
// the current, authenticated claim of who proposed the fix a gate is being asked to verdict on.

export interface KanbanFixProposal {
  readonly id: number
  readonly card_id: string
  readonly proposer: string
  readonly sha: string | null
  readonly created_at: number
}

export function addKanbanFixProposal(cardId: string, proposer: string, sha: string | null = null): KanbanFixProposal {
  const now = Math.floor(Date.now() / 1000)
  const info = db
    .prepare('INSERT INTO kanban_fix_proposals (card_id, proposer, sha, created_at) VALUES (?, ?, ?, ?)')
    .run(cardId, proposer, sha, now)
  return db.prepare('SELECT * FROM kanban_fix_proposals WHERE id = ?').get(info.lastInsertRowid) as KanbanFixProposal
}

/** Every proposal ever recorded for this card, oldest first -- card 2bfa4c67 round 2 (WhiteHat2
 *  N5): the self-exclusion check needs the WHOLE set, not just the latest row, because "latest
 *  wins" let a later, unrelated proposal from a different agent silently clear an earlier, still-
 *  relevant exclusion. */
export function getKanbanFixProposals(cardId: string): KanbanFixProposal[] {
  return db
    .prepare('SELECT * FROM kanban_fix_proposals WHERE card_id = ? ORDER BY created_at ASC, id ASC')
    .all(cardId) as KanbanFixProposal[]
}

/** The most recently claimed proposer for this card, or null if none was ever authenticated. */
export function getLatestKanbanFixProposal(cardId: string): KanbanFixProposal | null {
  const row = db
    .prepare('SELECT * FROM kanban_fix_proposals WHERE card_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(cardId)
  return (row as KanbanFixProposal | undefined) ?? null
}

/** The current assignment (latest row), or null if none was ever set for this card. */
export function getKanbanGateAssignment(cardId: string): KanbanGateAssignment | null {
  const row = db
    .prepare('SELECT * FROM kanban_gate_assignments WHERE card_id = ? ORDER BY created_at DESC, id DESC LIMIT 1')
    .get(cardId)
  return (row as KanbanGateAssignment | undefined) ?? null
}

/** Every assignment ever set for this card, oldest first -- the append-only log IS the audit
 *  trail (plan-grilling requirement (2): "minden módosítás eseménynaplóba kerüljön"). */
export function getKanbanGateAssignmentEvents(cardId: string): KanbanGateAssignment[] {
  return db
    .prepare('SELECT * FROM kanban_gate_assignments WHERE card_id = ? ORDER BY created_at ASC, id ASC')
    .all(cardId) as KanbanGateAssignment[]
}

export function getChildCards(parentId: string): KanbanCard[] {
  return db.prepare('SELECT * FROM kanban_cards WHERE parent_id = ? AND archived_at IS NULL ORDER BY sort_order ASC').all(parentId) as KanbanCard[]
}

// The statuses the kanban_cards CHECK constraint accepts. Exported so the HTTP
// boundary can validate a caller-supplied status (e.g. the /move route's
// `expected_status`) against exactly this set.
export const KANBAN_STATUSES: readonly KanbanCard['status'][] = [
  'planned', 'in_progress', 'testing', 'waiting', 'done',
]

// Card 973ed6eb (upstream #1975, adopted 2026-10-24 during Koteg 19): the fork's own
// (force, reason) positional parameters predate this and have ~60 existing call sites
// (production and test), so expectedStatus is appended as a NEW trailing parameter rather
// than consolidated into an options object -- that would have required updating every one
// of those call sites for no functional gain. Koteg 27 (upstream #2026, "evidence on done"):
// same convention applies -- evidence is another trailing positional parameter, not folded
// into an options object the way upstream did it.
export function moveKanbanCard(
  id: string,
  status: KanbanCard['status'],
  sortOrder: number,
  actor?: string,
  force?: boolean,
  reason?: string,
  // Compare-and-set guard. When given, the move only happens if the card's current status
  // equals this value; otherwise nothing is written and the call returns false. Without it
  // the move is unconditional (last writer wins), exactly as before.
  expectedStatus?: KanbanCard['status'],
  // Koteg 27 (upstream #2026): what an agent says it checked when it closes a card.
  // Stored in done_evidence with the move, in the same statement. Only honoured when the
  // move goes to 'done'; a move elsewhere leaves it alone.
  evidence?: string,
): boolean {
  const now = Math.floor(Date.now() / 1000)
  // Card c4f2de32: a card waiting on an unanswered REVIEW is finished work, not stalled work --
  // pulling it back to in_progress is what made other agents rebuild it. A gate FAIL leaves a
  // verdict comment and is allowed through; `force` covers a deliberate human override.
  const forcedOverride = reviewedCardBlocksInProgress(id, status)
  if (forcedOverride && !force) return false
  // Read the previous status first so we only record an audit event on a real
  // status transition (not a pure sort_order reorder within the same column).
  // parent_id comes along in the same read: the ancestor chain has to be stamped too, and this
  // path (drag / status change) is the most common subcard event there is -- an subcard moved to
  // done. Leaving it out would make the false alarm rarer instead of gone.
  const row = db.prepare('SELECT status, parent_id FROM kanban_cards WHERE id=?').get(id) as
    { status: string; parent_id: string | null } | undefined
  const prev = row?.status
  // Card a8aa9ae5. Gated on a REAL transition, not on the target status alone: this function is
  // also the reorder path, so an unchanged status must stay writable. Otherwise a card already in
  // in_progress with an open predecessor could never be dragged within its own column.
  const depBlocked = prev !== undefined && prev !== status && dependencyBlockers(id, status).length > 0
  // Card a8aa9ae5 / Cybersec F-1: the bypass is force AND an allowlisted actor, like every sibling
  // guard on this state machine. A bare force:true from an unnamed caller does not open it.
  if (depBlocked && !isForceActor(force === true, actor)) return false
  // Card 4bbb5167: same predicate as updateKanbanCard's, gated on a REAL transition so a
  // sort_order reorder inside one column never trips it.
  if (prev !== undefined && prev !== status && bulkAttributionRequired(now, actor, reason, id)) return false
  // dispatched_at: nothing used to clear it, so a card pulled to in_progress and
  // put BACK burned its dispatch forever: the board showed it alive while the
  // next pull woke nobody. The clear follows kanbanWriteClearsDispatch, the rule
  // the whole-card PUT and the card script share (it also heals a row already
  // stuck this way, since the clear does not depend on the previous status).
  //
  // With expectedStatus the status check is part of the SAME statement
  // (WHERE id=? AND status=?), so check and write cannot be split by another
  // writer. A false return then means "missing card" OR "status mismatch"; the
  // caller tells them apart with a follow-up read (see the /move route).
  //
  // ONE TRANSACTION for the move and the row it owes, as in updateKanbanCard (card f6fba9ec, X16): the UPDATE, the
  // ancestor stamps and the status event either all happen or none does, so a row insert that throws cannot leave a
  // card moved with no row saying who moved it.
  // 'testing' too (Koteg 27, card e5c13c0e): an agent-actor move to 'done' with evidence is
  // redirected to 'testing' by the caller (kanban.ts's rule-4 enforcement) BEFORE this function
  // ever sees 'done' -- the evidence must still land in done_evidence so whoever reviews the
  // card out of testing sees it, or it would be silently dropped on exactly the path this
  // column exists for.
  const evidenceToStore = (status === 'done' || status === 'testing') && typeof evidence === 'string' && evidence.trim() !== ''
    ? evidence.trim()
    : undefined
  const baseSet = kanbanWriteClearsDispatch(status)
    ? 'SET status=?, sort_order=?, updated_at=?, dispatched_at=NULL'
    : 'SET status=?, sort_order=?, updated_at=?'
  const setClause = evidenceToStore !== undefined ? `${baseSet}, done_evidence=?` : baseSet
  const setArgs: (string | number)[] = evidenceToStore !== undefined ? [status, sortOrder, now, evidenceToStore] : [status, sortOrder, now]
  return db.transaction((): boolean => {
    const changed = (expectedStatus === undefined
      ? db.prepare(`UPDATE kanban_cards ${setClause} WHERE id=?`).run(...setArgs, id)
      : db.prepare(`UPDATE kanban_cards ${setClause} WHERE id=? AND status=?`).run(...setArgs, id, expectedStatus)
    ).changes > 0
    if (changed) touchAncestorChain(row?.parent_id, now, id)
    // With the guard, a successful UPDATE proves the status WAS `expectedStatus` at
    // the write, which is a stronger fact than the read above.
    const from = expectedStatus ?? prev
    if (changed && from !== undefined && from !== status) {
      // `forced` records only whether THIS transition actually needed the reviewed-card-reopen
      // override -- an ordinary move that happens to carry `force:true` (e.g. an exempt agent's
      // client always sends it) is not itself a guard override and must not read as one; a caller
      // that wants the newDevStop route-layer bypass in the audit trail records that separately.
      const r = db.prepare(
        'INSERT INTO kanban_card_events (card_id, from_status, to_status, actor, created_at, forced, reason) VALUES (?, ?, ?, ?, ?, ?, ?)'
      ).run(id, from, status, actor ?? null, now, forcedOverride || depBlocked ? 1 : 0, reason?.trim() || null)
      // Card d05d72b3: the drag/move path is the other live writer of a status transition -- see
      // updateKanbanCard's sibling hook and maybeResolveStuckIncident's own comment.
      if (status === 'waiting' || status === 'done') {
        maybeResolveStuckIncident(id, 'kanban_card_events', Number(r.lastInsertRowid), now)
      }
    }
    if (changed) touchAncestorsOf(id, now)
    return changed
  })()
}

/**
 * CLAIM the once-only kanban -> agent dispatch guard. Returns true only if THIS call took it.
 *
 * WHAT CHANGED AND WHY (card 5b00c5ec, parent 01c846bf). The statement used to be
 * `WHERE id=?`, so `changes > 0` answered "does this row exist?" -- and every caller read that
 * answer as "did I win the claim?". Those are different questions, and the old one is true for
 * both winner and loser. Adding `AND dispatched_at IS NULL` makes the write itself the arbiter:
 * SQLite applies it atomically, so exactly one of two concurrent callers can see changes > 0.
 *
 * NOT A LIVE BUG TODAY, and the card says so too -- worth repeating here rather than letting a
 * future reader assume an incident. `fireKanbanDispatch` reads the card and marks it with no
 * `await` in between (checked, not assumed), so on one event loop there is nothing to interleave.
 * This is hardening against the first edit that introduces one: at that moment the window opens
 * silently, and nothing about the old statement would have started failing to announce it.
 *
 * THE COLUMN IS NOT A TOMBSTONE, which is what makes a real claim safe here: `moveKanbanCard`
 * clears `dispatched_at` when a card leaves in_progress, and `kanban-dispatch-rearm.test.ts` pins
 * that. So a claim that is taken and then not used is recoverable by moving the card out and back,
 * rather than burning the card's dispatch forever.
 *
 * Returns false for a missing card id, unchanged -- and now ALSO false for a card that some other
 * caller has already claimed. Callers that only wanted "did the row exist" would read that as a
 * failure; there are none (the two call sites are in fireKanbanDispatch), and card c4da93bf is
 * where the caller starts branching on this value deliberately.
 */
export function markKanbanCardDispatched(id: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return (
    db
      .prepare('UPDATE kanban_cards SET dispatched_at=? WHERE id=? AND dispatched_at IS NULL')
      .run(now, id).changes > 0
  )
}

export type ArchiveKanbanCardResult =
  | { ok: true }
  | { ok: false; reason: 'not-found' }
  | { ok: false; reason: 'already-archived' }
  | { ok: false; reason: 'open-children'; openChildren: string[] }

// Card 037277a0 (onaudit finding 317b39f7): archiving used to ignore children entirely -- a
// parent could be archived while non-done children still pointed parent_id at it, orphaning
// them from every parent-based summary/dispatch view with no signal that it happened. Refuses
// by default when open (non-done) children exist; `force` is the deliberate override (matches
// the force+actor convention already used for card moves elsewhere in this file/route).
export function archiveKanbanCard(id: string, opts?: { force?: boolean; actor?: string }): ArchiveKanbanCardResult {
  const openChildren = getChildCards(id).filter(c => c.status !== 'done').map(c => c.id)
  if (openChildren.length > 0 && !opts?.force) {
    return { ok: false, reason: 'open-children', openChildren }
  }
  const now = Math.floor(Date.now() / 1000)
  // `AND archived_at IS NULL` mirrors the sibling unarchive below (card 394fb5ce, Cybersec L-1).
  // Without it, archiving an ALREADY archived card overwrote the original archival timestamp --
  // the one fact the column exists to record -- and wrote a second audit row claiming null -> T,
  // i.e. that the card had not been archived before. It had, and the row that said when was just
  // replaced by the row denying it.
  const changed = db.prepare('UPDATE kanban_cards SET archived_at=?, updated_at=? WHERE id=? AND archived_at IS NULL').run(now, now, id).changes > 0
  // Card 7fd6dd23, Cybersec F-1: `archived_at` was DECLARED in the audited-field list and could
  // never fire, because this function writes the column with its own UPDATE and nobody reaches it
  // through updateKanbanCard. A declared-but-unreachable audit field claims coverage it does not
  // have -- worse than an honest gap, because a reader stops looking. It writes its own row now,
  // and takes an actor so the row can name somebody.
  if (changed) {
    recordKanbanFieldEvent(id, 'archived_at', null, String(now), opts?.actor, now)
    return { ok: true }
  }
  // Nothing changed, and the two reasons are not the same answer: reporting 'not-found' for a card
  // that is sitting right there in the archive sends the reader looking for a sync bug (the exact
  // wrong-diagnosis loop card ebf7d95c is about). The caller decides what an idempotent re-archive
  // should mean; this only refuses to guess.
  const row = db.prepare('SELECT archived_at FROM kanban_cards WHERE id=?').get(id) as { archived_at: number | null } | undefined
  if (row === undefined) return { ok: false, reason: 'not-found' }
  return { ok: false, reason: 'already-archived' }
}

export function unarchiveKanbanCard(id: string, opts?: { actor?: string }): boolean {
  const now = Math.floor(Date.now() / 1000)
  const prev = (db.prepare('SELECT archived_at FROM kanban_cards WHERE id=?').get(id) as { archived_at: number | null } | undefined)?.archived_at
  const changed = db.prepare('UPDATE kanban_cards SET archived_at=NULL, updated_at=? WHERE id=? AND archived_at IS NOT NULL').run(now, id).changes > 0
  if (changed) recordKanbanFieldEvent(id, 'archived_at', prev === null || prev === undefined ? null : String(prev), null, opts?.actor, now)
  return changed
}

export interface ArchivedKanbanCard {
  id: string
  title: string
  status: string
  project: string | null
  priority: string
  assignee: string | null
  archived_at: number
  updated_at: number
}

export function listArchivedKanbanCards(opts: {
  q?: string
  project?: string
  label?: string
  from?: number
  to?: number
  limit: number
}): ArchivedKanbanCard[] {
  const { q, project, label, from, to, limit } = opts
  let sql = `
    SELECT DISTINCT kc.id, kc.title, kc.status, kc.project, kc.priority, kc.assignee, kc.archived_at, kc.updated_at
    FROM kanban_cards kc
  `
  const params: unknown[] = []
  if (label) {
    sql += `
      JOIN kanban_card_labels kcl ON kcl.card_id = kc.id
      JOIN labels l ON l.id = kcl.label_id AND l.name = ?
    `
    params.push(label)
  }
  sql += ' WHERE kc.archived_at IS NOT NULL'
  if (project) { sql += ' AND kc.project = ?'; params.push(project) }
  if (from)    { sql += ' AND kc.archived_at >= ?'; params.push(from) }
  if (to)      { sql += ' AND kc.archived_at <= ?'; params.push(to) }
  if (q) {
    sql += ' AND (kc.title LIKE ? OR kc.project LIKE ? OR kc.assignee LIKE ?)'
    const like = `%${q}%`
    params.push(like, like, like)
  }
  sql += ' ORDER BY kc.archived_at DESC LIMIT ?'
  params.push(limit)
  return db.prepare(sql).all(...params) as ArchivedKanbanCard[]
}

export function listKanbanProjects(): string[] {
  const rows = db.prepare(
    "SELECT DISTINCT project FROM kanban_cards WHERE project IS NOT NULL AND project != '' AND archived_at IS NULL ORDER BY project"
  ).all() as Array<{ project: string }>
  return rows.map(r => r.project)
}

export interface KanbanProjectSummary {
  project: string
  /** Human-written 1-2 sentence description; null when no one has set one yet. */
  description: string | null
  descriptionUpdatedAt: number | null
  cardTotal: number
  cardDone: number
  /** MAX(updated_at) across the project's non-archived cards. */
  lastActivityAt: number | null
  /** Distinct assignees on cards currently in_progress/testing; falls back to
   *  every assignee who has ever touched the project when nothing is in
   *  flight right now, so the summary is never blank between active pushes. */
  activeAssignees: string[]
}

/**
 * One summary row per project that has at least one non-archived card.
 * Everything except `description`/`descriptionUpdatedAt` is computed live
 * from kanban_cards -- never stored -- so it can never drift from the board
 * itself. Fully-archived projects (e.g. a wrapped-up initiative where every
 * card was archived) intentionally do not appear here: this mirrors
 * listKanbanProjects()'s own archived_at IS NULL filter, and keeps the
 * overview to "what has live work", not a permanent project registry.
 */
export function listKanbanProjectSummaries(): KanbanProjectSummary[] {
  const rows = db.prepare(`
    SELECT
      kc.project AS project,
      COUNT(*) AS cardTotal,
      SUM(CASE WHEN kc.status = 'done' THEN 1 ELSE 0 END) AS cardDone,
      MAX(kc.updated_at) AS lastActivityAt,
      kp.description AS description,
      kp.description_updated_at AS descriptionUpdatedAt
    FROM kanban_cards kc
    LEFT JOIN kanban_projects kp ON kp.project = kc.project
    WHERE kc.archived_at IS NULL AND kc.project IS NOT NULL AND kc.project != ''
    GROUP BY kc.project
    ORDER BY kc.project
  `).all() as Array<{
    project: string; cardTotal: number; cardDone: number; lastActivityAt: number | null
    description: string | null; descriptionUpdatedAt: number | null
  }>

  // Active assignees are a second, per-project query rather than a
  // GROUP_CONCAT in the query above: the "in-flight, else ever-touched"
  // fallback needs two different WHERE filters, which GROUP_CONCAT cannot
  // express in one pass without a much less readable CASE-inside-aggregate.
  // Both statements are prepared once, outside the loop, and reused per row.
  const activeStmt = db.prepare(
    `SELECT DISTINCT assignee FROM kanban_cards
     WHERE project = ? AND archived_at IS NULL AND assignee IS NOT NULL
       AND status IN ('in_progress', 'testing')`
  )
  const everStmt = db.prepare(
    `SELECT DISTINCT assignee FROM kanban_cards
     WHERE project = ? AND archived_at IS NULL AND assignee IS NOT NULL`
  )

  return rows.map((r) => {
    let assignees = (activeStmt.all(r.project) as Array<{ assignee: string }>).map((a) => a.assignee)
    if (assignees.length === 0) {
      assignees = (everStmt.all(r.project) as Array<{ assignee: string }>).map((a) => a.assignee)
    }
    return {
      project: r.project,
      description: r.description ?? null,
      descriptionUpdatedAt: r.descriptionUpdatedAt ?? null,
      cardTotal: r.cardTotal,
      cardDone: r.cardDone,
      lastActivityAt: r.lastActivityAt,
      activeAssignees: assignees,
    }
  })
}

/**
 * Upsert a project's human-written description. A no-op write (submitted text
 * identical to what is already stored) does NOT bump description_updated_at
 * or updated_at -- so re-saving the same text does not make the project card
 * look freshly edited. Returns whether the stored value actually changed.
 */
export function upsertKanbanProjectDescription(project: string, description: string): { changed: boolean } {
  const trimmed = description.trim()
  const existing = db.prepare('SELECT description FROM kanban_projects WHERE project = ?').get(project) as
    | { description: string | null }
    | undefined
  if (!existing && trimmed === '') {
    // Nothing stored, nothing meaningful to store -- do not create a blank row.
    return { changed: false }
  }
  if (existing && (existing.description ?? '') === trimmed) {
    return { changed: false }
  }
  const now = Math.floor(Date.now() / 1000)
  db.prepare(`
    INSERT INTO kanban_projects (project, description, description_updated_at, created_at, updated_at)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(project) DO UPDATE SET
      description = excluded.description,
      description_updated_at = excluded.description_updated_at,
      updated_at = excluded.updated_at
  `).run(project, trimmed, now, now, now)
  return { changed: true }
}

export function deleteKanbanCard(id: string, actor?: string): boolean {
  // Wrapped in a transaction to ensure atomicity: all mutations succeed
  // together or none of them do. Steps in FK-safe order:
  //   1. Delete comments that reference this card (FK: kanban_comments.card_id).
  //   2. Delete this card's label associations (FK: kanban_card_labels.card_id)
  //      -- the labels themselves stay in the registry, only the link goes.
  //   3. Null-out child cards that reference this card as their parent
  //      (FK: kanban_cards.parent_id). Setting parent_id = NULL keeps the
  //      children alive as root-level cards rather than leaving them with a
  //      dangling reference. kanban_cards.parent_id carries no REFERENCES
  //      clause at all (unlike kanban_dependencies below), so this step is not
  //      about FK enforcement either way -- the dangling parent_id is a data
  //      bug regardless: orphaned children do not appear under any parent and
  //      are invisible in hierarchy views.
  //   4. Delete every dependency edge touching this card, in BOTH directions
  //      (card 2bb82943), AND audit every successor it unblocks (card
  //      d3f8d2c3, Cybered): a successor that was blocked by this card
  //      becomes unblocked because the requirement is GONE, not because it
  //      was met, and that silent unblock deserves the same kind of audit
  //      trail a `force` bypass already gets -- see recordKanbanFieldEvent
  //      below. FK enforcement on kanban_dependencies IS on for this app's
  //      own better-sqlite3 connection (measured 1, corrected 2026-08-23 --
  //      see the CREATE TABLE comment above), so this DELETE is not optional
  //      belt-and-braces: without it, deleting a card with a live edge would
  //      fail outright. A dangling edge is still reachable, though, from an
  //      agent writing SQL directly with FKs off (sqlite3 CLI/python default).
  //   5. Delete the card itself.
  return db.transaction((cardId: string, deleteActor: string | undefined, nowMs: number) => {
    db.prepare('DELETE FROM kanban_comments WHERE card_id = ?').run(cardId)
    db.prepare('DELETE FROM kanban_line_comments WHERE card_id = ?').run(cardId)
    db.prepare('DELETE FROM kanban_card_labels WHERE card_id = ?').run(cardId)
    // Both directions: the card's own blockers AND the links where it blocks
    // someone else. Dropping only the first would leave another card marked
    // "blocked by" a card that no longer exists -- a block nobody can clear.
    db.prepare('DELETE FROM kanban_card_blockers WHERE card_id = ? OR blocker_id = ?').run(cardId, cardId)
    db.prepare('UPDATE kanban_cards SET parent_id = NULL WHERE parent_id = ?').run(cardId)
    // AUDIT the unblock BEFORE cutting the edges (card d3f8d2c3, Cybered): a `force` bypass of the
    // dependency guard writes an audited row (kanban_card_events.forced); deleting the predecessor
    // achieved the SAME outcome -- the successor proceeds without its requirement being met -- with
    // NOTHING recorded on either card. One row per successor this deletion unblocks, so a later
    // reader of getKanbanCardFieldEvents(successorId) can see WHY it stopped being blocked.
    const successors = db
      .prepare('SELECT from_card_id AS id FROM kanban_dependencies WHERE to_card_id = ?')
      .all(cardId) as { id: string }[]
    for (const { id: successorId } of successors) {
      recordKanbanFieldEvent(successorId, 'predecessor_removed', cardId, null, deleteActor, nowMs)
    }
    db.prepare('DELETE FROM kanban_dependencies WHERE from_card_id = ? OR to_card_id = ?').run(cardId, cardId)
    // Card 9d7a247a: relation edges on BOTH sides, but only where the END IS A CARD -- a row whose
    // other end is a file path or a sha is not this card's to delete, and card ids are short hex,
    // so a bare id comparison would collide with one. kanban_relations carries no
    // REFERENCES (see its CREATE TABLE), so nothing forces this: without it the relation query
    // endpoint would serve edges pointing at a card that no longer exists.
    db
      .prepare(
        "DELETE FROM kanban_relations WHERE (from_type = 'card' AND from_id = ?) OR (to_type = 'card' AND to_id = ?)",
      )
      .run(cardId, cardId)
    db.prepare('DELETE FROM card_checkpoints WHERE card_id = ?').run(cardId)
    return db.prepare('DELETE FROM kanban_cards WHERE id = ?').run(cardId).changes > 0
  })(id, actor, Math.floor(Date.now() / 1000)) as boolean
}

// --- Relation extraction (card 6cd61430) ----------------------------------------------------
//
// The write side of kanban_relations for everything derived from the fleet's existing markers.
// The rules themselves live in kanban-relations.ts and are pure; this file only decides WHEN they
// run and what happens when they fail.

/** Write extracted edges. INSERT OR IGNORE, so re-running is a no-op rather than a duplicate --
 *  the guarantee sits in the table's 5-part PRIMARY KEY (card 9d7a247a), not in a caller's care.
 *  Returns how many rows were actually new. */
function writeRelationEdges(
  edges: readonly RelationEdge[],
  now: number,
  source: string = MARKER_SOURCE,
): number {
  if (edges.length === 0) return 0
  const stmt = db.prepare(
    `INSERT OR IGNORE INTO kanban_relations
       (from_type, from_id, to_type, to_id, relation_type, source, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?)`,
  )
  let inserted = 0
  for (const e of edges) {
    inserted += stmt.run(e.from_type, e.from_id, e.to_type, e.to_id, e.relation_type, source, now)
      .changes
  }
  return inserted
}

/**
 * The live half of "folyamatos beszuras": run the extractor after a card or comment is written.
 *
 * ISOLATED FROM ITS CALLER ON PURPOSE, and this is the one judgement call in the file worth
 * arguing. kanban_relations carries a trigger that ABORTS on relation_type 'blocks' (card
 * 9d7a247a) -- a RAISE(ABORT) raised inside addKanbanComment's write would take the COMMENT down
 * with it. The extractor never emits 'blocks', so this should never fire; the isolation is for the
 * class, not the instance. The asymmetry decides it: kanban_relations is a DERIVED index that
 * reconcileKanbanRelations() recomputes from scratch, so a dropped edge heals on the next sweep,
 * while a refused REVIEW comment does not heal at all and the fleet's whole gate flow runs on
 * those comments. Logged at warn, never swallowed silently.
 */
function noteRelations(edges: readonly RelationEdge[]): void {
  try {
    writeRelationEdges(dedupeEdges(edges), Math.floor(Date.now() / 1000))
  } catch (err) {
    logger.warn({ err }, 'kanban_relations: live extraction failed (the reconcile sweep will heal it)')
  }
}

export interface ReconcileRelationsReport {
  readonly scannedCards: number
  readonly scannedComments: number
  /** Distinct edges the corpus states right now. */
  readonly edges: number
  /** Edges the corpus states that the table does not hold yet. */
  readonly missing: number
  /** `source='marker-v1'` rows the corpus no longer states. */
  readonly stale: number
  /** Whether the two counts above were actually written. False on a dry run.
   *
   *  The counts are reported EITHER WAY, deliberately: a dry run whose report reads 0/0 because
   *  nothing was written tells the operator nothing about what --yes would do, which is the only
   *  question a dry run exists to answer. */
  readonly applied: boolean
}

/**
 * Full recompute of every `source='marker-v1'` edge: insert what the corpus states and is missing,
 * DELETE what the table holds and the corpus no longer states.
 *
 * A RECONCILE RATHER THAN A BACKFILL, for two failures an insert-only pass cannot reach, neither
 * of them hypothetical:
 *   - ORDER. Rule 8a has the backend card name its `Pair-FE:` partner, and the two cards are
 *     opened together -- but nothing guarantees the partner exists when the first one is written.
 *     A one-shot live hook that only fires on write would miss that edge permanently.
 *   - EDITS. Correct a mistyped `Pair-FE:`, or re-parent a card, and the insert-only pass adds the
 *     new edge and leaves the old one next to it. `parent_id` is materialised here precisely
 *     because this sweep makes that safe: the derived copy cannot drift from the column for longer
 *     than one sweep.
 *
 * Only `source='marker-v1'` rows are considered on the delete side, so a hand-inserted edge under
 * any other source is never touched by this.
 *
 * `apply: false` computes and reports without writing -- the default for the CLI, because a tool
 * that deletes rows on a bare invocation is a foot-gun in a fleet where agents run scripts out of
 * card text.
 */
export function reconcileKanbanRelations(opts?: { apply?: boolean }): ReconcileRelationsReport {
  const cards = db
    .prepare('SELECT id, description, parent_id FROM kanban_cards')
    .all() as RelationSourceCard[]
  const comments = db
    .prepare('SELECT card_id, content, author FROM kanban_comments')
    .all() as { card_id: string; content: string; author: string | null }[]

  const wanted: RelationEdge[] = []
  for (const card of cards) wanted.push(...cardEdges(card))
  // Card 60aeca01 (F3): same generated-author exclusion as the live write path above, applied to
  // the full-recompute sweep -- a stray relation edge from an old local-llm draft would otherwise
  // survive every reconcile forever, since the sweep is this module's only way to delete one.
  for (const c of comments) if (!isGeneratedCommentAuthor(c.author)) wanted.push(...commentEdges(c.card_id, c.content))

  return {
    ...reconcileRelationSource(MARKER_SOURCE, wanted, opts),
    scannedCards: cards.length,
    scannedComments: comments.length,
  }
}

/**
 * The reconcile itself, for ONE `source` tag: make the table's rows under that tag equal `wanted`.
 * Insert what is missing, DELETE what the caller no longer states, touch nothing under any other
 * source.
 *
 * Split out of reconcileKanbanRelations (card 1f1e3ae4) because the git-derived sweep needs the
 * exact same insert-and-delete mechanics under its own tag. Two copies of "reconcile a source"
 * would be two chances to get the delete predicate subtly different -- and the delete side is the
 * half that can lose data.
 *
 * The caller may pass duplicates; they are collapsed here on the table's PRIMARY KEY identity.
 */
export function reconcileRelationSource(
  source: string,
  wanted: readonly RelationEdge[],
  opts?: { apply?: boolean },
): Omit<ReconcileRelationsReport, 'scannedCards' | 'scannedComments'> {
  const apply = opts?.apply === true
  const deduped = dedupeEdges(wanted)
  const wantedKeys = new Set(deduped.map(edgeKey))

  const existing = db
    .prepare(
      `SELECT from_type, from_id, to_type, to_id, relation_type
         FROM kanban_relations WHERE source = ?`,
    )
    .all(source) as RelationEdge[]
  const existingKeys = new Set(existing.map(edgeKey))
  const missing = deduped.filter((e) => !existingKeys.has(edgeKey(e)))
  const stale = existing.filter((e) => !wantedKeys.has(edgeKey(e)))

  if (apply && (missing.length > 0 || stale.length > 0)) {
    const now = Math.floor(Date.now() / 1000)
    db.transaction(() => {
      writeRelationEdges(missing, now, source)
      const del = db.prepare(
        `DELETE FROM kanban_relations
          WHERE source = ? AND from_type = ? AND from_id = ? AND to_type = ? AND to_id = ?
            AND relation_type = ?`,
      )
      for (const e of stale) {
        del.run(source, e.from_type, e.from_id, e.to_type, e.to_id, e.relation_type)
      }
    })()
  }

  return {
    edges: deduped.length,
    missing: missing.length,
    stale: stale.length,
    applied: apply,
  }
}

/** Every distinct sha the marker extraction currently points a `gate-sha` edge at -- the input the
 *  git sweep (card 1f1e3ae4) resolves to files. Read from the TABLE rather than re-parsed from the
 *  comments, so the two hops are keyed on exactly the same strings and the join cannot miss. */
export function gateShaTargets(): string[] {
  return (
    db
      .prepare(
        `SELECT DISTINCT to_id FROM kanban_relations
          WHERE relation_type = ? AND to_type = ? ORDER BY to_id`,
      )
      .all(REL_GATE_SHA, NODE_SHA) as { to_id: string }[]
  ).map((r) => r.to_id)
}

// --- Relation queries (card 69396b63, FELADAT 3/4) ------------------------------------------
//
// The READ side of kanban_relations. Three questions, and the third is why this is not a single
// row filter: "which cards touched file X" is TWO hops (card -gate-sha-> sha -touches-file-> file),
// so a caller given only a row filter would fetch the shas and then issue one request per sha --
// the N+1 this file already refuses elsewhere, against 4919 file edges.

/** The columns a caller may filter on. An ALLOWLIST because the name reaches the SQL as a COLUMN,
 *  where a placeholder cannot stand in for it -- and because a filter that is accepted and then
 *  ignored is the defect card 37ea2f96 documented (the caller trusts it and reads the wrong set).
 *  Values are always bound, never interpolated. */
export const RELATION_FILTER_COLUMNS = [
  'from_type',
  'from_id',
  'to_type',
  'to_id',
  'relation_type',
  'source',
] as const
export type RelationFilterColumn = (typeof RELATION_FILTER_COLUMNS)[number]

export interface RelationRow extends RelationEdge {
  readonly source: string
  readonly created_at: number
}

export interface RelationQuery {
  readonly filters?: Partial<Record<RelationFilterColumn, readonly string[]>>
  readonly limit: number
  readonly offset: number
}

export interface RelationQueryResult {
  /** The count BEFORE limit/offset -- what the filter actually matches. */
  readonly total: number
  readonly limit: number
  readonly offset: number
  readonly edges: RelationRow[]
}

/** Rows matching the filters, bounded. `total` is the unbounded count, so a caller can tell "this
 *  is everything" apart from "this is the first page" without a second request. */
export function queryKanbanRelations(q: RelationQuery): RelationQueryResult {
  const where: string[] = []
  const params: string[] = []
  for (const column of RELATION_FILTER_COLUMNS) {
    const values = q.filters?.[column]
    if (!values || values.length === 0) continue
    where.push(`${column} IN (${values.map(() => '?').join(', ')})`)
    params.push(...values)
  }
  const clause = where.length > 0 ? ` WHERE ${where.join(' AND ')}` : ''
  const total = (
    db.prepare(`SELECT COUNT(*) AS n FROM kanban_relations${clause}`).get(...params) as { n: number }
  ).n
  // ORDER BY the PRIMARY KEY prefix: a stable total order, so `offset` pages over a fixed sequence
  // rather than whatever order the planner happens to produce for a given filter.
  const edges = db
    .prepare(
      `SELECT from_type, from_id, to_type, to_id, relation_type, source, created_at
         FROM kanban_relations${clause}
        ORDER BY from_type, from_id, to_type, to_id, relation_type
        LIMIT ? OFFSET ?`,
    )
    .all(...params, q.limit, q.offset) as RelationRow[]
  return { total, limit: q.limit, offset: q.offset, edges }
}

export interface CardTouchingFile {
  readonly id: string
  /** Null when the edge names a card the board no longer holds. Reported rather than dropped:
   *  deleteKanbanCard sweeps card-ended edges (card 9d7a247a), so a null here is a real anomaly
   *  worth seeing, and silently filtering it would hide it. */
  readonly title: string | null
  readonly status: string | null
  readonly assignee: string | null
  readonly project: string | null
  /** The gate-shas of THIS card that touch the file, as stated. */
  readonly shas: string[]
}

export interface CardsTouchingFileResult {
  readonly file: string
  readonly shaCount: number
  readonly cardCount: number
  readonly cards: CardTouchingFile[]
}

/** Which cards touched a file -- the question the whole relation layer exists to answer.
 *
 *  `file` is the REPO-QUALIFIED id ("marveen:src/db.ts"), because both repos have a README.md and
 *  a package.json -- a bare path would fuse two projects' cards into one answer.
 *
 *  ON THE PLAN, measured rather than assumed (8284 live edges, 2026-09-02): SQLite serves this from
 *  the PRIMARY KEY's covering index in both loops -- NOT from idx_kanban_relations_to, even though
 *  the file hop matches that index's three columns exactly. The reason is that the join also needs
 *  `from_id`, which that index does not carry, so the PK index wins on coverage. Left alone at
 *  0.6 ms/query: forcing the other order with CROSS JOIN was MEASURED at 3.3 ms, five times worse,
 *  so the planner's choice is the right one and an index hint here would be a pessimisation. */
export function cardsTouchingFile(file: string): CardsTouchingFileResult {
  const rows = db
    .prepare(
      `SELECT gate.from_id AS card_id, touch.from_id AS sha,
              c.title AS title, c.status AS status, c.assignee AS assignee, c.project AS project
         FROM kanban_relations touch
         JOIN kanban_relations gate
           ON gate.to_type = ? AND gate.to_id = touch.from_id
          AND gate.relation_type = ? AND gate.from_type = ?
    LEFT JOIN kanban_cards c ON c.id = gate.from_id
        WHERE touch.to_type = ? AND touch.to_id = ? AND touch.relation_type = ?
          AND touch.from_type = ?
        ORDER BY gate.from_id, touch.from_id`,
    )
    .all(NODE_SHA, REL_GATE_SHA, NODE_CARD, NODE_FILE, file, REL_TOUCHES_FILE, NODE_SHA) as {
    card_id: string
    sha: string
    title: string | null
    status: string | null
    assignee: string | null
    project: string | null
  }[]

  const byCard = new Map<string, CardTouchingFile & { shas: string[] }>()
  const shas = new Set<string>()
  for (const r of rows) {
    shas.add(r.sha)
    let card = byCard.get(r.card_id)
    if (!card) {
      card = {
        id: r.card_id,
        title: r.title,
        status: r.status,
        assignee: r.assignee,
        project: r.project,
        shas: [],
      }
      byCard.set(r.card_id, card)
    }
    if (!card.shas.includes(r.sha)) card.shas.push(r.sha)
  }
  const cards = [...byCard.values()]
  return { file, shaCount: shas.size, cardCount: cards.length, cards }
}

export interface FileTouchedByCard {
  /** The stored, repo-qualified id -- what a follow-up query on this endpoint takes back. */
  readonly id: string
  readonly repo: string | null
  readonly path: string
  readonly shas: string[]
}

export interface FilesTouchedByCardResult {
  readonly card: string
  readonly shaCount: number
  readonly fileCount: number
  /** Every sha the card states, INCLUDING ones that resolved to no file (a sha git could not find,
   *  or one whose commit touched nothing this sweep saw). Without them a card whose shas are all
   *  unresolvable is indistinguishable from a card that states none. */
  readonly shas: string[]
  readonly files: FileTouchedByCard[]
}

/** Which files a card touched, through the shas its comments stated. The mirror of
 *  {@link cardsTouchingFile}, and the same measured plan: the PK covering index on both loops,
 *  1.7 ms for the busiest card on the board today (27 files). */
export function filesTouchedByCard(cardId: string): FilesTouchedByCardResult {
  const stated = (
    db
      .prepare(
        `SELECT DISTINCT to_id FROM kanban_relations
          WHERE from_type = ? AND from_id = ? AND relation_type = ? AND to_type = ?
          ORDER BY to_id`,
      )
      .all(NODE_CARD, cardId, REL_GATE_SHA, NODE_SHA) as { to_id: string }[]
  ).map((r) => r.to_id)

  const rows = db
    .prepare(
      `SELECT touch.to_id AS file, gate.to_id AS sha
         FROM kanban_relations gate
         JOIN kanban_relations touch
           ON touch.from_type = ? AND touch.from_id = gate.to_id AND touch.relation_type = ?
          AND touch.to_type = ?
        WHERE gate.from_type = ? AND gate.from_id = ? AND gate.relation_type = ?
          AND gate.to_type = ?
        ORDER BY touch.to_id, gate.to_id`,
    )
    .all(NODE_SHA, REL_TOUCHES_FILE, NODE_FILE, NODE_CARD, cardId, REL_GATE_SHA, NODE_SHA) as {
    file: string
    sha: string
  }[]

  const byFile = new Map<string, FileTouchedByCard & { shas: string[] }>()
  for (const r of rows) {
    let file = byFile.get(r.file)
    if (!file) {
      const { repo, path } = parseQualifiedPath(r.file)
      file = { id: r.file, repo, path, shas: [] }
      byFile.set(r.file, file)
    }
    if (!file.shas.includes(r.sha)) file.shas.push(r.sha)
  }
  const files = [...byFile.values()]
  return { card: cardId, shaCount: stated.length, fileCount: files.length, shas: stated, files }
}

// --- Card dependencies (card 2bb82943) ------------------------------------------------------

/** Why an edge was refused. `ok` carries no reason. */
export type AddDependencyResult =
  | { ok: true }
  | { ok: false; reason: 'self' }
  | { ok: false; reason: 'not-found'; missing: string }
  | { ok: false; reason: 'cycle'; path: string[] }
  | { ok: false; reason: 'duplicate' }

/**
 * Would adding `from -> to` ("from is blocked by to") close a loop? It does exactly when `from` is
 * ALREADY reachable from `to` by following predecessors, i.e. to depends on ... depends on from.
 *
 * TRANSITIVE, not just the A<->B pair, and that is the point: a two-card check would let A->B,
 * B->C, C->A through, and the result is worse than a rejected edge -- every card in the loop
 * blocks every other one, so the status guard can never pass and only `force` gets anyone out.
 * The recursion is bounded by UNION (not UNION ALL), which stops on a node already seen, so an
 * ALREADY-cyclic table cannot hang this query either.
 */
function predecessorClosure(startId: string): string[] {
  return (
    db
      .prepare(
        `WITH RECURSIVE reach(id) AS (
           SELECT to_card_id FROM kanban_dependencies WHERE from_card_id = ?
           UNION
           SELECT d.to_card_id FROM kanban_dependencies d JOIN reach r ON d.from_card_id = r.id
         )
         SELECT id FROM reach`,
      )
      .all(startId) as { id: string }[]
  ).map((r) => r.id)
}

/** Add "fromCardId depends on toCardId". Refuses self-edges, unknown cards, duplicates and cycles. */
export function addKanbanDependency(fromCardId: string, toCardId: string): AddDependencyResult {
  if (fromCardId === toCardId) return { ok: false, reason: 'self' }
  if (!getKanbanCard(fromCardId)) return { ok: false, reason: 'not-found', missing: fromCardId }
  if (!getKanbanCard(toCardId)) return { ok: false, reason: 'not-found', missing: toCardId }
  const closure = predecessorClosure(toCardId)
  if (closure.includes(fromCardId)) return { ok: false, reason: 'cycle', path: closure }
  const now = Math.floor(Date.now() / 1000)
  const changes = db
    .prepare('INSERT OR IGNORE INTO kanban_dependencies (from_card_id, to_card_id, created_at) VALUES (?, ?, ?)')
    .run(fromCardId, toCardId, now).changes
  return changes > 0 ? { ok: true } : { ok: false, reason: 'duplicate' }
}

export function removeKanbanDependency(fromCardId: string, toCardId: string): boolean {
  return (
    db
      .prepare('DELETE FROM kanban_dependencies WHERE from_card_id = ? AND to_card_id = ?')
      .run(fromCardId, toCardId).changes > 0
  )
}

/** The status a dangling edge reports. NOT a real card status -- it exists so a predecessor that
 *  cannot be resolved is visibly unresolved rather than quietly absent. */
export const MISSING_PREDECESSOR_STATUS = 'missing'

/**
 * A dependency row whose predecessor cannot be found (card 37c5605a, Cybered F-2).
 *
 * An INNER JOIN drops such a row, and dropping it is FAIL-OPEN: the edge still exists, the card is
 * still marked as depending on something, and the guard would report "nothing blocks you". A
 * predecessor we cannot resolve is an UNKNOWN state, and unknown must block -- the alternative is a
 * silent unblock that nobody can see. Rendered with the id in the title so a human can go look.
 */
function missingPredecessor(id: string): KanbanCard {
  return {
    id,
    title: `(hiányzó kártya: ${id})`,
    status: MISSING_PREDECESSOR_STATUS,
  } as unknown as KanbanCard
}

/** Drop the join-only `dep_id` column so it never travels out as part of a card object. Written
 *  as a delete rather than a `{ dep_id: _unused, ...rest }` destructure because the lint rule here
 *  counts that binding as unused however it is named. */
function withoutDepId(row: Record<string, unknown>): KanbanCard {
  const card = { ...row }
  delete card['dep_id']
  return card as unknown as KanbanCard
}

/** The cards THIS card is waiting for. A predecessor that no longer exists is reported as missing,
 *  never omitted -- see missingPredecessor(). */
export function getKanbanPredecessors(cardId: string): KanbanCard[] {
  const rows = db
    .prepare(
      `SELECT d.to_card_id AS dep_id, c.* FROM kanban_dependencies d
         LEFT JOIN kanban_cards c ON c.id = d.to_card_id
        WHERE d.from_card_id = ? ORDER BY c.status, c.sort_order ASC`,
    )
    .all(cardId) as (Partial<KanbanCard> & { dep_id: string })[]
  return rows.map((r) => (r.id === null || r.id === undefined ? missingPredecessor(r.dep_id) : withoutDepId(r)))
}

/** The cards waiting for THIS card. */
export function getKanbanSuccessors(cardId: string): KanbanCard[] {
  return db
    .prepare(
      `SELECT c.* FROM kanban_dependencies d JOIN kanban_cards c ON c.id = d.from_card_id
        WHERE d.to_card_id = ? ORDER BY c.status, c.sort_order ASC`,
    )
    .all(cardId) as KanbanCard[]
}

/**
 * The predecessors that are NOT satisfied yet -- the list the status guard refuses on, and the list
 * the board shows as "blocked by".
 *
 * SATISFIED MEANS `status = 'done'`, AND NOTHING ELSE. The plan said "done OR archived", on the
 * premise that archiving only ever happens to done cards. That premise holds for the AUTOMATIC
 * sweep (db.ts: `UPDATE ... SET archived_at = ? WHERE status = 'done' AND ...`) but NOT for the
 * manual one: archiveKanbanCard() checks only that the card's CHILDREN are done and never looks at
 * the card's own status, so `POST /api/kanban/:id/archive` archives a `planned` leaf happily. Under
 * "done OR archived" that single unauthenticated-by-force call would silently satisfy a dependency
 * nobody finished -- a one-call bypass of this whole guard, with no force flag and no audit row.
 *
 * Reading `status` alone loses nothing the plan wanted: archiving does not change `status`, so an
 * auto-archived predecessor still reads `done` here and still counts.
 */
export function getUnmetKanbanPredecessors(cardId: string): KanbanCard[] {
  return getKanbanPredecessors(cardId).filter((c) => c.status !== 'done')
}

/**
 * Card d06a325d/58669bf2: kanban_card_blockers (the `/api/kanban/:id/blockers` route, wired into
 * the UI since Koteg 14, 2026-10-14) stores a second, independent predecessor-edge type -- its own
 * table, its own cycle guard (blockerWouldCycle), but NOTHING ever read it from the status gate.
 * A user adding a "blocker" via the live UI got a visible link and a silent no-op: the card closed
 * anyway, because dependencyBlockers() only ever queried kanban_dependencies. Treated here as a
 * second source feeding the SAME gate, not folded into kanban_dependencies itself -- the two tables
 * have independent cycle checks and tests (kanban-blockers.test.ts), and merging them would be a
 * bigger, riskier change than this LOW card asked for.
 */
export function getUnmetCardBlockers(cardId: string): KanbanCard[] {
  return getBlockersForCard(cardId)
    .filter((ref) => ref.status !== 'done')
    .map((ref) => getKanbanCard(ref.id))
    .filter((c): c is KanbanCard => c !== undefined)
}

/**
 * The newDevStop exception (CLAUDE.md rule 1e, card b73722e1): is `cardId` a child (via the
 * `parent_id` chain), predecessor, or successor of a card that was ALREADY `in_progress` at the
 * moment the stop activated? If so, it is a subtask of work already underway, not new development,
 * and the weekly newDevStop should not refuse it.
 *
 * `stopActivatedAt` must be the stop's own ACTIVATION moment (`flag.newDevStopActivatedAt`), not a
 * routine re-write timestamp -- WhiteHat2's NO-GO (gate comment 19003, F1) measured that
 * store/pre-dispatch-check.sh's old `updatedAt` field is rewritten on EVERY run, including while
 * the stop stays continuously active, so an "edge older than updatedAt" check drifted forward with
 * it and the bypass window reopened after every write (PoC: reparent onto an in_progress card,
 * wait for the next flag write, retry -- 409 then 200). EVERY edge used to reach the snapshotted
 * card must predate the TRUE activation moment -- an edge written after that point is not trusted,
 * and the walk stops there rather than climbing past it.
 *
 * `inProgressAtActivation` is the FROZEN set of card ids that were `in_progress` at that exact
 * moment (F2, same gate comment): checking the ancestor/predecessor/successor's CURRENT status
 * instead would let a `done` parent that gets reopened to `in_progress` AFTER the stop started
 * retroactively exempt its pre-stop children too -- a live status is something anyone can flip,
 * the frozen snapshot is not. Membership in this set, not a live status lookup, is the actual
 * exemption condition; an archived snapshotted card still counts (it genuinely was in-progress
 * work at activation), closing WhiteHat2's L1 as a side effect of dropping the live-status read.
 *
 * `stopActivatedAt === null` or an empty snapshot (an old-format flag, or a snapshot that could not
 * be taken) means there is no safe reference point, so the exception never applies -- the stop
 * stays fully in force, same as before this function existed.
 */
export function isLinkedToInProgressCard(
  cardId: string,
  stopActivatedAt: number | null,
  inProgressAtActivation: readonly string[],
): boolean {
  if (stopActivatedAt === null || inProgressAtActivation.length === 0) return false
  const snapshot = new Set(inProgressAtActivation)

  // (a) ancestor chain via parent_id -- same cycle/depth guard shape as parentWouldCycle above.
  const cardStmt = db.prepare('SELECT parent_id, created_at FROM kanban_cards WHERE id = ?')
  const edgeStmt = db.prepare(
    `SELECT created_at FROM kanban_card_field_events
      WHERE card_id = ? AND field = 'parent_id' AND new_value = ?
      ORDER BY created_at DESC LIMIT 1`,
  )
  const seen = new Set<string>([cardId])
  let current = cardId
  let depth = 0
  for (;;) {
    const row = cardStmt.get(current) as { parent_id: string | null; created_at: number } | undefined
    const parentId = row?.parent_id ?? null
    if (!parentId || seen.has(parentId) || ++depth > ANCESTOR_DEPTH_LIMIT) break
    seen.add(parentId)
    // When this child's parent_id was last set to exactly this parent: the most recent audited
    // change, or (no such row) the child's own created_at -- parent_id set at creation is never
    // itself an audited "change".
    const edgeRow = edgeStmt.get(current, parentId) as { created_at: number } | undefined
    const edgeAt = edgeRow?.created_at ?? row!.created_at
    if (edgeAt >= stopActivatedAt) break // too recent to trust -- do not climb past it either
    if (snapshot.has(parentId)) return true
    current = parentId
  }

  // (b) dependency edges: cardId is a predecessor of a snapshotted successor, or a successor of a
  // snapshotted predecessor. kanban_dependencies rows are insert/delete only (never updated), so the
  // row's own created_at is the edge's age -- no field-event lookup needed here.
  const linkedViaDeps = (sql: string) =>
    (db.prepare(sql).all(cardId) as { id: string; edge_at: number }[]).some(
      (r) => snapshot.has(r.id) && r.edge_at < stopActivatedAt,
    )
  if (
    linkedViaDeps(
      `SELECT c.id AS id, d.created_at AS edge_at FROM kanban_dependencies d
         JOIN kanban_cards c ON c.id = d.from_card_id WHERE d.to_card_id = ?`,
    )
  ) return true
  if (
    linkedViaDeps(
      `SELECT c.id AS id, d.created_at AS edge_at FROM kanban_dependencies d
         JOIN kanban_cards c ON c.id = d.to_card_id WHERE d.from_card_id = ?`,
    )
  ) return true

  return false
}

/**
 * Every card's UNMET predecessors, in ONE query (card 38788337).
 *
 * The board list returns the whole board, so asking per card would be an N+1 over a few hundred
 * rows on every dashboard poll. Same reason and same shape as getLabelsForAllCards, which the list
 * handler already uses for exactly this. Cards with no unmet predecessor are simply absent from
 * the map -- the caller treats a missing key as "not blocked".
 *
 * "Unmet" is `status <> 'done'`, the same rule getUnmetKanbanPredecessors applies, for the reason
 * written there: archiving does not change `status`, and archiving a card is NOT a way to satisfy
 * a dependency nobody finished.
 */
export function getUnmetPredecessorsForAllCards(): Map<string, KanbanCard[]> {
  // LEFT JOIN and an explicit `c.id IS NULL` arm, for the reason spelled out on
  // missingPredecessor(): an INNER JOIN would DROP an edge pointing at a card that is gone, which
  // reads as "not blocked" -- fail-open. Unknown blocks.
  const rows = db
    .prepare(
      `SELECT d.from_card_id AS blocked_id, d.to_card_id AS dep_id, c.*
         FROM kanban_dependencies d
         LEFT JOIN kanban_cards c ON c.id = d.to_card_id
        WHERE c.id IS NULL OR c.status <> 'done'
        ORDER BY c.status, c.sort_order ASC`,
    )
    .all() as (Partial<KanbanCard> & { blocked_id: string; dep_id: string })[]
  const out = new Map<string, KanbanCard[]>()
  for (const row of rows) {
    const { blocked_id: blockedId, dep_id: depId, ...rest } = row
    const card = rest.id === null || rest.id === undefined ? missingPredecessor(depId) : (rest as KanbanCard)
    const list = out.get(blockedId)
    if (list) list.push(card)
    else out.set(blockedId, [card])
  }
  return out
}

/** Bulk variant of getUnmetCardBlockers, same reasoning and shape as getUnmetPredecessorsForAllCards. */
export function getUnmetCardBlockersForAllCards(): Map<string, KanbanCard[]> {
  const rows = db
    .prepare(
      `SELECT b.card_id AS blocked_id, b.blocker_id AS blocker_id, c.*
         FROM kanban_card_blockers b
         LEFT JOIN kanban_cards c ON c.id = b.blocker_id
        WHERE c.id IS NULL OR c.status <> 'done'
        ORDER BY c.status, c.sort_order ASC`,
    )
    .all() as (Partial<KanbanCard> & { blocked_id: string; blocker_id: string })[]
  const out = new Map<string, KanbanCard[]>()
  for (const row of rows) {
    const { blocked_id: blockedId, blocker_id: blockerId, ...rest } = row
    const card = rest.id === null || rest.id === undefined ? missingPredecessor(blockerId) : (rest as KanbanCard)
    const list = out.get(blockedId)
    if (list) list.push(card)
    else out.set(blockedId, [card])
  }
  return out
}

export function getKanbanComments(cardId: string): KanbanComment[] {
  // F3/T4 (card 1e763f16, RedHat comment 21903/21917): `ORDER BY created_at ASC` alone has no
  // tie-break, so two comments posted in the same second (common under concurrent gate dispatch)
  // can come back in either order -- the gate guard's latest-wins tie-break (`>=` on the last row
  // seen) then silently depends on that undefined order: [FAIL, PASS] in one second read as a
  // fresh PASS, [PASS, FAIL] as FAIL. `id` is the insertion-order primary key, so it is the
  // deterministic secondary key that matches what actually happened.
  const rows = db.prepare('SELECT * FROM kanban_comments WHERE card_id = ? ORDER BY created_at ASC, id ASC').all(cardId) as
    Array<KanbanComment & { automated: number | boolean }>
  // SQLite has no boolean type -- the column is INTEGER 0/1. Coerce here so the
  // API/JSON response carries a real boolean, not a number that merely looks truthy.
  return rows.map(r => ({ ...r, automated: !!r.automated }))
}

export function addKanbanLineComment(
  cardId: string,
  sha: string,
  file: string,
  line: number,
  author: string,
  content: string,
): KanbanLineComment {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO kanban_line_comments (card_id, sha, file, line, author, content, created_at) VALUES (?, ?, ?, ?, ?, ?, ?)'
  ).run(cardId, sha, file, line, author, content, now)
  db.prepare('UPDATE kanban_cards SET updated_at = ? WHERE id = ?').run(now, cardId)
  touchAncestorsOf(cardId, now)
  return { id: Number(info.lastInsertRowid), card_id: cardId, sha, file, line, author, content, created_at: now }
}

// `sha` narrows to one commit's diff (the common case: a gate reviewing one Gate-SHA); omitted
// returns every line comment ever recorded on the card, across every sha it has been reviewed at.
export function getKanbanLineComments(cardId: string, sha?: string): KanbanLineComment[] {
  if (sha) {
    return db.prepare(
      'SELECT * FROM kanban_line_comments WHERE card_id = ? AND sha = ? ORDER BY created_at ASC'
    ).all(cardId, sha) as KanbanLineComment[]
  }
  return db.prepare(
    'SELECT * FROM kanban_line_comments WHERE card_id = ? ORDER BY created_at ASC'
  ).all(cardId) as KanbanLineComment[]
}

// --- Card checkpoint rows (card 8b9c2d40, Fazis 295ae6a3 F1.2) ---

export interface CardCheckpoint {
  card_id: string
  n: number
  sha: string
  head_sha: string
  agent: string
  created_at: number
}

/** Insert a checkpoint row for a card. n is auto-assigned as MAX(n)+1 within the card's scope;
 *  the INSERT is atomic (SQLite single-writer), so no TOCTOU race. */
export function addKanbanCheckpoint(
  cardId: string,
  sha: string,
  headSha: string,
  agent: string,
  now = Math.floor(Date.now() / 1000),
): CardCheckpoint {
  return db.prepare<[string, string, string, string, string, number], CardCheckpoint>(
    `INSERT INTO card_checkpoints (card_id, n, sha, head_sha, agent, created_at)
     VALUES (?, (SELECT COALESCE(MAX(n), 0) + 1 FROM card_checkpoints WHERE card_id = ?), ?, ?, ?, ?)
     RETURNING *`,
  ).get(cardId, cardId, sha, headSha, agent, now)!
}

/** F2 (Cybersec2 30439): the route's own cap check used to run as a separate SELECT before the
 *  request body was even read -- a client that opens many requests and sends the body slowly
 *  (any authenticated caller, no special timing needed) can land far more rows than the cap
 *  before any of them sees an up-to-date count (measured: 150 slow-body requests on a 99-row card
 *  -> 249 rows past a cap of 100). The count and the insert must be ONE statement: COUNT(*) and
 *  MAX(n) are computed from the same read as the INSERT, inside SQLite's single-writer
 *  serialisation, so no two concurrent calls can both pass the HAVING check for the same slot.
 *  A bare aggregate query with no GROUP BY still returns exactly one row even when zero rows
 *  match the WHERE (COUNT=0, MAX=NULL), so this also covers a card's very first checkpoint.
 *  Returns null when the cap is already met (nothing inserted) -- the caller turns that into a
 *  400, same error shape as before. */
export function tryAddKanbanCheckpoint(
  cardId: string,
  sha: string,
  headSha: string,
  agent: string,
  cap: number,
  now = Math.floor(Date.now() / 1000),
): CardCheckpoint | null {
  const row = db.prepare<[string, string, string, string, number, string, number], CardCheckpoint>(
    `INSERT INTO card_checkpoints (card_id, n, sha, head_sha, agent, created_at)
     SELECT ?, COALESCE(MAX(n), 0) + 1, ?, ?, ?, ?
     FROM card_checkpoints WHERE card_id = ?
     HAVING COUNT(*) < ?
     RETURNING *`,
  ).get(cardId, sha, headSha, agent, now, cardId, cap)
  return row ?? null
}

export function getKanbanCheckpoints(cardId: string): CardCheckpoint[] {
  return db.prepare<[string], CardCheckpoint>(
    `SELECT * FROM card_checkpoints WHERE card_id = ? ORDER BY n ASC`,
  ).all(cardId)
}

export function countKanbanCheckpoints(cardId: string): number {
  return (db.prepare<[string], { c: number }>(
    `SELECT COUNT(*) as c FROM card_checkpoints WHERE card_id = ?`,
  ).get(cardId) as { c: number }).c
}

export interface KanbanCardEvent {
  id: number
  card_id: string
  from_status: string | null
  to_status: string
  actor: string | null
  created_at: number
  /** 1 when the transition only happened because the caller passed `force` past the
   *  reviewed-card guard (card c4f2de32). 0 for every ordinary move. */
  forced: number
  /** Why this transition was made. Optional for a single move; REQUIRED once the write is part of
   *  a burst -- see {@link bulkAttributionRequired} (card 4bbb5167). */
  reason: string | null
}

export function getKanbanCardEvents(cardId: string): KanbanCardEvent[] {
  return db.prepare('SELECT * FROM kanban_card_events WHERE card_id = ? ORDER BY created_at ASC, id ASC').all(cardId) as KanbanCardEvent[]
}

/** Who changed what on this card, oldest first. The consumer is whoever has to answer "where did
 *  this come from" after the fact -- the question nobody could answer on 8d673233. */
export interface KanbanCardFieldEvent {
  readonly id: number
  readonly card_id: string
  readonly field: (typeof AUDITED_CARD_FIELDS)[number]
  readonly old_value: string | null
  readonly new_value: string | null
  readonly actor: string | null
  readonly created_at: number
}

export function getKanbanCardFieldEvents(cardId: string): KanbanCardFieldEvent[] {
  // Unfiltered: this table also carries title/description/project/parent_id rows for the fork's
  // own, pre-existing stuck-incident-resolution trail (card d05d72b3, kanban-field-audit.test.ts
  // reads them through this exact function). A caller that wants only the card f6fba9ec public
  // subset (due_date/assignee/priority/archived_at) filters on `field` itself.
  return db.prepare('SELECT * FROM kanban_card_field_events WHERE card_id = ? ORDER BY created_at ASC, id ASC').all(cardId) as KanbanCardFieldEvent[]
}

// Lookup a kanban card's `seq` (its sqlite rowid) by the 8-char hex id stored
// in `kanban_cards.id`. Used by the kanban-ref normalizer to rewrite hex
// references to the human-facing `#<seq>` form. Returns null when the prefix
// matches zero rows OR more than one row (ambiguous → leave the message
// untouched rather than guess). Case-insensitive: breakdown subtask ids are
// uppercased while createKanbanCard ids stay lowercase.
export function getKanbanSeqByIdPrefix(prefix: string): number | null {
  const rows = db.prepare(
    'SELECT rowid AS seq FROM kanban_cards WHERE id = ? COLLATE NOCASE LIMIT 2'
  ).all(prefix) as { seq: number }[]
  if (rows.length !== 1) return null
  return rows[0].seq
}

/**
 * The board's CURRENT view of one card, for the send-time state stamp (card ffaa4ff1).
 *
 * Prefix-safe like getKanbanSeqByIdPrefix: `LIMIT 2` and a rows.length !== 1 bail, so an ambiguous
 * prefix resolves to nothing rather than to whichever row SQLite happened to return first. Archived
 * cards are included on purpose -- "this card is archived" is exactly the staleness the stamp exists
 * to surface, and hiding it would make an archived card look like a live one.
 */
export function getKanbanCardStateByIdPrefix(
  prefix: string,
): { id: string; status: string; updatedAt: number } | null {
  const rows = db
    .prepare('SELECT id, status, updated_at FROM kanban_cards WHERE id = ? COLLATE NOCASE LIMIT 2')
    .all(prefix) as { id: string; status: string; updated_at: number }[]
  if (rows.length !== 1) return null
  const r = rows[0]
  return { id: r.id, status: r.status, updatedAt: r.updated_at }
}

// Find an active (non-archived) kanban card by exact title match, or
// undefined when none exists.
export function findActiveKanbanCardByTitle(title: string): KanbanCard | undefined {
  return db.prepare(
    'SELECT rowid AS seq, * FROM kanban_cards WHERE title = ? AND archived_at IS NULL LIMIT 1'
  ).get(title) as KanbanCard | undefined
}

// Move the first active kanban card whose title equals `taskName` to the
// 'waiting' status, appending it at the end of the waiting column.
// Returns the card id when a match was found and updated, null otherwise.
// Used by the scheduled-task fire-timeout watchdog when alerting about a
// potentially stuck task.
export function markScheduledTaskKanbanWaiting(taskName: string): string | null {
  const card = findActiveKanbanCardByTitle(taskName)
  if (!card) return null
  const maxResult = db.prepare(
    "SELECT MAX(sort_order) as m FROM kanban_cards WHERE status = 'waiting' AND archived_at IS NULL"
  ).get() as { m: number | null }
  const sortOrder = (maxResult.m ?? 0) + 100
  // Card 4bbb5167: the only in-repo automated status writer. It moves one card, but a burst is a
  // board-wide condition -- a mass triage running at the same second would otherwise silence this
  // watchdog exactly when the board is busiest. It has a real answer, so it gives one.
  moveKanbanCard(card.id, 'waiting', sortOrder, 'scheduler', false, 'ütemezett feladat fire-timeout watchdog')
  return card.id
}

export function addKanbanComment(cardId: string, author: string, content: string, automated = false): KanbanComment {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO kanban_comments (card_id, author, content, created_at, automated) VALUES (?, ?, ?, ?, ?)'
  ).run(cardId, author, content, now, automated ? 1 : 0)
  db.prepare('UPDATE kanban_cards SET updated_at = ? WHERE id = ?').run(now, cardId)
  touchAncestorsOf(cardId, now)
  // Card 6cd61430: the REVIEW comment carrying `Gate-SHA:` is the fleet's most common marker, and
  // it arrives here. noteRelations cannot fail this write -- see its own comment for why that
  // isolation is deliberate rather than defensive.
  //
  // Card 60aeca01 (F3): a generated (local-llm/gate-pretriage/gemini-orch-review) comment's
  // unescaped output can contain a stray "Gate-SHA: <sha>"-looking line with no human having
  // declared it -- the same risk kanban-landed-guard.ts and kanban-gate-completeness-guard.ts
  // already guard their own readers against, now closed for the relation graph too.
  if (!isGeneratedCommentAuthor(author)) noteRelations(commentEdges(cardId, content))
  return { id: Number(info.lastInsertRowid), card_id: cardId, author, content, created_at: now, automated }
}

// --- Kanban labels (tags) ---

export interface Label {
  id: string
  name: string
  color: string
  created_at: number
}

export function listLabels(): Label[] {
  return db.prepare('SELECT * FROM labels ORDER BY name ASC').all() as Label[]
}

export function getLabel(id: string): Label | undefined {
  return db.prepare('SELECT * FROM labels WHERE id = ?').get(id) as Label | undefined
}

export function createLabel(label: { id: string; name: string; color: string }): Label {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO labels (id, name, color, created_at) VALUES (?, ?, ?, ?)'
  ).run(label.id, label.name, label.color, now)
  return { ...label, created_at: now }
}

export function updateLabel(id: string, fields: Partial<Pick<Label, 'name' | 'color'>>): boolean {
  const label = getLabel(id)
  if (!label) return false
  const f = { ...label, ...fields }
  return db.prepare('UPDATE labels SET name=?, color=? WHERE id=?').run(f.name, f.color, id).changes > 0
}

export function deleteLabel(id: string): boolean {
  // Transaction: drop every card<->label link before the label row itself,
  // otherwise the join table keeps dangling references to a label that no
  // longer exists (FK enforcement is off by default, but the orphan rows
  // would still silently resurrect a "deleted" label in card detail views).
  return db.transaction((labelId: string) => {
    db.prepare('DELETE FROM kanban_card_labels WHERE label_id = ?').run(labelId)
    return db.prepare('DELETE FROM labels WHERE id = ?').run(labelId).changes > 0
  })(id) as boolean
}

export function addLabelToCard(cardId: string, labelId: string): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT OR IGNORE INTO kanban_card_labels (card_id, label_id, created_at) VALUES (?, ?, ?)'
  ).run(cardId, labelId, now)
}

export function removeLabelFromCard(cardId: string, labelId: string): boolean {
  return db.prepare(
    'DELETE FROM kanban_card_labels WHERE card_id = ? AND label_id = ?'
  ).run(cardId, labelId).changes > 0
}

export function getLabelsForCard(cardId: string): Label[] {
  return db.prepare(`
    SELECT l.* FROM labels l
    JOIN kanban_card_labels cl ON cl.label_id = l.id
    WHERE cl.card_id = ?
    ORDER BY l.name ASC
  `).all(cardId) as Label[]
}

// Bulk variant for the board list view -- one JOIN query instead of an N+1
// per-card lookup when rendering footer pills for every card at once.
export function getLabelsForAllCards(): Map<string, Label[]> {
  const rows = db.prepare(`
    SELECT cl.card_id AS card_id, l.id AS id, l.name AS name, l.color AS color, l.created_at AS created_at
    FROM kanban_card_labels cl
    JOIN labels l ON l.id = cl.label_id
    ORDER BY l.name ASC
  `).all() as Array<Label & { card_id: string }>
  const map = new Map<string, Label[]>()
  for (const row of rows) {
    const { card_id, ...label } = row
    const list = map.get(card_id)
    if (list) list.push(label)
    else map.set(card_id, [label])
  }
  return map
}

// === Card blockers ===
// "Card A is blocked by card B": one row per (card_id = A, blocker_id = B).

// A blocker link is only useful while it can eventually clear. A cycle (A waits
// on B, B waits on A) can never clear, so it is refused at insert time rather
// than rendered as a permanent deadlock. Walks the existing links from the
// proposed blocker: if the card being blocked is already reachable from it, the
// new link would close a loop. Iterative with a seen-set, so a pre-existing
// cycle in the data cannot hang the walk.
export function blockerWouldCycle(cardId: string, blockerId: string): boolean {
  if (cardId === blockerId) return true
  const stmt = db.prepare('SELECT blocker_id FROM kanban_card_blockers WHERE card_id = ?')
  const seen = new Set<string>([blockerId])
  const stack = [blockerId]
  while (stack.length > 0) {
    const current = stack.pop() as string
    for (const row of stmt.all(current) as Array<{ blocker_id: string }>) {
      if (row.blocker_id === cardId) return true
      if (seen.has(row.blocker_id)) continue
      seen.add(row.blocker_id)
      stack.push(row.blocker_id)
    }
  }
  return false
}

// parentWouldCycle (card 16e60d3c item 4 / 5aaf7209 item 4, ACKNOWLEDGED_FORK_ANCHORS tripwire
// 'src/db.ts'): the parent_id edge instead of the blocker edge. parent_id is single-valued per row
// (a tree, not a general graph), so a simple upward walk suffices -- no stack of multiple children
// needed the way blockerWouldCycle's multi-edge walk requires.
//
// FAIL-CLOSED on a pre-existing cycle or a chain past ANCESTOR_DEPTH_LIMIT, not just on a cycle
// through cardId itself (card 14256aac, upstream-sync batch 8 merge, src/__tests__/kanban-parent-
// cycle.test.ts "terminates on data that already contains a cycle"): a parent chain that cannot be
// walked to a root is already broken data, and extending a new write onto it is refused rather than
// silently accepted -- matching touchAncestorChain's own depth/cycle guard above.
export function parentWouldCycle(cardId: string, parentId: string): boolean {
  if (cardId === parentId) return true
  const stmt = db.prepare('SELECT parent_id FROM kanban_cards WHERE id = ?')
  const seen = new Set<string>()
  let current: string | null = parentId
  let depth = 0
  while (current) {
    if (current === cardId) return true
    if (seen.has(current) || ++depth > ANCESTOR_DEPTH_LIMIT) return true
    seen.add(current)
    current = (stmt.get(current) as { parent_id: string | null } | undefined)?.parent_id ?? null
  }
  return false
}

export function addCardBlocker(cardId: string, blockerId: string): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT OR IGNORE INTO kanban_card_blockers (card_id, blocker_id, created_at) VALUES (?, ?, ?)'
  ).run(cardId, blockerId, now)
}

export function removeCardBlocker(cardId: string, blockerId: string): boolean {
  return db.prepare(
    'DELETE FROM kanban_card_blockers WHERE card_id = ? AND blocker_id = ?'
  ).run(cardId, blockerId).changes > 0
}

// The cards THIS card waits on. Archived blockers are kept in the result: a
// blocker that was archived without being finished still blocks, and hiding it
// would silently clear the block.
export function getBlockersForCard(cardId: string): KanbanCardRef[] {
  return db.prepare(`
    SELECT c.id, c.rowid AS seq, c.title, c.status, c.archived_at
    FROM kanban_card_blockers b
    JOIN kanban_cards c ON c.id = b.blocker_id
    WHERE b.card_id = ?
    ORDER BY b.created_at ASC
  `).all(cardId) as KanbanCardRef[]
}

// The reverse view: the cards waiting on THIS one. Shown on the detail panel so
// the operator can see the cost of leaving a card open before closing the modal.
export function getBlockedByCard(cardId: string): KanbanCardRef[] {
  return db.prepare(`
    SELECT c.id, c.rowid AS seq, c.title, c.status, c.archived_at
    FROM kanban_card_blockers b
    JOIN kanban_cards c ON c.id = b.card_id
    WHERE b.blocker_id = ?
    ORDER BY b.created_at ASC
  `).all(cardId) as KanbanCardRef[]
}

// When `cardId` last went INTO done (a reorder inside done is not a closing),
// or null when no such transition is recorded. The unblock notice dedupes on it:
// a freed card's system comment from this closing on means it was already told.
export function getLatestDoneTransitionAt(cardId: string): number | null {
  const row = db.prepare(`
    SELECT created_at FROM kanban_card_events
    WHERE card_id = ? AND to_status = 'done' AND (from_status IS NULL OR from_status <> 'done')
    ORDER BY created_at DESC, id DESC LIMIT 1
  `).get(cardId) as { created_at: number } | undefined
  return row ? row.created_at : null
}

// The cards that the closing of `blockerId` has just freed (card 08bf8326, #567):
// cards it blocks that are still open (not done, not archived) and have NO other
// unfinished blocker left. Called after `blockerId` reached done, so it does not
// count against itself. An archived blocker that never reached done still blocks,
// the same rule as getBlockersForCard.
export function getCardsUnblockedBy(blockerId: string): Array<KanbanCardRef & { assignee: string | null }> {
  return db.prepare(`
    SELECT c.id, c.rowid AS seq, c.title, c.status, c.archived_at, c.assignee
    FROM kanban_card_blockers b
    JOIN kanban_cards c ON c.id = b.card_id
    WHERE b.blocker_id = ?
      AND c.status <> 'done'
      AND c.archived_at IS NULL
      AND NOT EXISTS (
        SELECT 1 FROM kanban_card_blockers b2
        JOIN kanban_cards c2 ON c2.id = b2.blocker_id
        WHERE b2.card_id = c.id AND c2.status <> 'done'
      )
    ORDER BY b.created_at ASC
  `).all(blockerId) as Array<KanbanCardRef & { assignee: string | null }>
}

// Bulk variant for the board list view -- one JOIN query instead of an N+1
// per-card lookup, the same shape as getLabelsForAllCards.
export function getBlockersForAllCards(): Map<string, KanbanCardRef[]> {
  const rows = db.prepare(`
    SELECT b.card_id AS card_id, c.id AS id, c.rowid AS seq, c.title AS title,
           c.status AS status, c.archived_at AS archived_at
    FROM kanban_card_blockers b
    JOIN kanban_cards c ON c.id = b.blocker_id
    ORDER BY b.created_at ASC
  `).all() as Array<KanbanCardRef & { card_id: string }>
  const map = new Map<string, KanbanCardRef[]>()
  for (const row of rows) {
    const { card_id, ...ref } = row
    const list = map.get(card_id)
    if (list) list.push(ref)
    else map.set(card_id, [ref])
  }
  return map
}

// === Card claim lock ===
// Two fleet agents must never both pick up the same card. Moving a card to
// in_progress cannot guarantee that: two agents can each read "planned" and
// each move it. A claim is the lock: exactly one agent holds a card at a time,
// until it releases it, the card is closed or handed over (see the triggers in
// ensureKanbanClaimSchema), or the TTL runs out.
//
// The TTL exists for the crash case: an agent whose session dies mid-task
// cannot release, and without an expiry its card would stay locked forever.
// The holder renews by claiming again (same agent = renewal, not a conflict).

export const KANBAN_CLAIM_DEFAULT_TTL_SEC = 2 * 3600
export const KANBAN_CLAIM_MIN_TTL_SEC = 60
export const KANBAN_CLAIM_MAX_TTL_SEC = 24 * 3600

// The compare-and-set. ONE conditional UPDATE, so the "is it free?" check and
// the write are a single atomic step inside SQLite: two concurrent claimers,
// even on separate connections or processes, cannot both see the card free and
// both write -- the second UPDATE re-evaluates the WHERE against the first
// one's committed row and matches nothing. Exported so the concurrency test can
// race this exact statement from several connections.
//
// SQLite evaluates every SET expression against the OLD row, so the CASE sees
// the previous holder: a renewal by the same agent keeps the original
// claimed_at (when the work started), a fresh or taken-over claim restamps it.
export const KANBAN_CLAIM_SQL = `
  UPDATE kanban_cards
     SET claimed_at = CASE
                        WHEN claimed_by = @agent COLLATE NOCASE AND claim_expires_at > @now THEN claimed_at
                        ELSE @now
                      END,
         claimed_by = @agent,
         claim_expires_at = @expires
   WHERE id = @id
     AND archived_at IS NULL
     AND status != 'done'
     AND (claimed_by IS NULL
          OR claimed_by = @agent COLLATE NOCASE
          OR claim_expires_at IS NULL
          OR claim_expires_at <= @now)`

export interface KanbanClaimState {
  claimed_by: string | null
  claimed_at: number | null
  claim_expires_at: number | null
}

export type KanbanClaimResult =
  | (KanbanClaimState & { ok: true; renewed: boolean; took_over_from: string | null })
  | (Partial<KanbanClaimState> & { ok: false; reason: 'not_found' | 'archived' | 'done' | 'held' })

export type KanbanReleaseResult =
  | { ok: true; released: boolean; previous: string | null }
  | (Partial<KanbanClaimState> & { ok: false; reason: 'not_found' | 'held' })

type ClaimRow = KanbanClaimState & { status: string; archived_at: number | null }

function readClaimRow(id: string): ClaimRow | undefined {
  return db.prepare(
    'SELECT status, archived_at, claimed_by, claimed_at, claim_expires_at FROM kanban_cards WHERE id = ?'
  ).get(id) as ClaimRow | undefined
}

function sameAgent(a: string | null | undefined, b: string | null | undefined): boolean {
  return !!a && !!b && a.toLowerCase() === b.toLowerCase()
}

// A claim counts only while it is unexpired. Every reader goes through this so
// "is this card held?" has one answer everywhere.
export function isKanbanClaimActive(
  card: Partial<KanbanClaimState> | undefined,
  now: number = Math.floor(Date.now() / 1000),
): boolean {
  return !!card?.claimed_by && typeof card.claim_expires_at === 'number' && card.claim_expires_at > now
}

export function claimKanbanCard(
  id: string,
  agent: string,
  ttlSec: number = KANBAN_CLAIM_DEFAULT_TTL_SEC,
  now: number = Math.floor(Date.now() / 1000),
): KanbanClaimResult {
  // IMMEDIATE: take the write lock before the diagnostic read, so the
  // before/after rows reported to the caller describe THIS claim and not a
  // neighbour's interleaved write. Correctness does not depend on it -- the
  // UPDATE is a compare-and-set on its own -- only the report does.
  return db.transaction((): KanbanClaimResult => {
    const before = readClaimRow(id)
    if (!before) return { ok: false, reason: 'not_found' }
    const changed = db.prepare(KANBAN_CLAIM_SQL).run({ id, agent, now, expires: now + ttlSec }).changes > 0
    if (!changed) {
      if (before.archived_at !== null) return { ok: false, reason: 'archived' }
      if (before.status === 'done') return { ok: false, reason: 'done' }
      return {
        ok: false, reason: 'held',
        claimed_by: before.claimed_by, claimed_at: before.claimed_at, claim_expires_at: before.claim_expires_at,
      }
    }
    const after = readClaimRow(id)!
    const wasActive = isKanbanClaimActive(before, now)
    return {
      ok: true,
      claimed_by: after.claimed_by,
      claimed_at: after.claimed_at,
      claim_expires_at: after.claim_expires_at,
      renewed: wasActive && sameAgent(before.claimed_by, agent),
      // Only an EXPIRED foreign claim can be taken over (an active one fails
      // the WHERE); naming it lets the route leave a trace on the card.
      took_over_from: before.claimed_by && !sameAgent(before.claimed_by, agent) ? before.claimed_by : null,
    }
  }).immediate()
}

// Release by the holder. An expired claim may be cleared by anyone (it no
// longer holds anything); `force` is the operator's override for a live claim
// held by an agent that is not coming back.
export function releaseKanbanCardClaim(
  id: string,
  agent: string,
  opts: { force?: boolean } = {},
  now: number = Math.floor(Date.now() / 1000),
): KanbanReleaseResult {
  return db.transaction((): KanbanReleaseResult => {
    const before = readClaimRow(id)
    if (!before) return { ok: false, reason: 'not_found' }
    const changed = db.prepare(`
      UPDATE kanban_cards SET claimed_by = NULL, claimed_at = NULL, claim_expires_at = NULL
       WHERE id = @id
         AND claimed_by IS NOT NULL
         AND (@force = 1
              OR claimed_by = @agent COLLATE NOCASE
              OR claim_expires_at IS NULL
              OR claim_expires_at <= @now)
    `).run({ id, agent, now, force: opts.force ? 1 : 0 }).changes > 0
    if (changed) return { ok: true, released: true, previous: before.claimed_by }
    if (!before.claimed_by) return { ok: true, released: false, previous: null }
    return {
      ok: false, reason: 'held',
      claimed_by: before.claimed_by, claimed_at: before.claimed_at, claim_expires_at: before.claim_expires_at,
    }
  }).immediate()
}

// === Dependency unblock ===
// When a card reaches done, every card that was waiting ONLY on finished work
// goes back to planned, with a comment saying why. Deliberately narrow:
//   - only `waiting` cards move: a planned card is already pickable, and an
//     in_progress one is someone's live work the board must not reshuffle;
//   - only when EVERY blocker is done: a card that still waits on something
//     else stays where it is (a partial clear is not an unblock);
//   - an archived-but-unfinished blocker still blocks, same rule as
//     getBlockersForCard.
// The blocker links are kept: they are history, and the board already renders
// a done blocker as cleared.
export interface KanbanUnblocked {
  id: string
  seq?: number
  title: string
}

export function unblockDependentsOf(doneCardId: string, actor = 'kanban-unblock'): KanbanUnblocked[] {
  const blocker = getKanbanCard(doneCardId)
  if (!blocker || blocker.status !== 'done') return []
  const candidates = db.prepare(`
    SELECT c.id, c.rowid AS seq, c.title
      FROM kanban_card_blockers b
      JOIN kanban_cards c ON c.id = b.card_id
     WHERE b.blocker_id = ? AND c.status = 'waiting' AND c.archived_at IS NULL
  `).all(doneCardId) as KanbanUnblocked[]
  const openBlockers = db.prepare(`
    SELECT COUNT(*) AS n
      FROM kanban_card_blockers b
      JOIN kanban_cards c ON c.id = b.blocker_id
     WHERE b.card_id = ? AND c.status != 'done'
  `)
  const unblocked: KanbanUnblocked[] = []
  for (const card of candidates) {
    if ((openBlockers.get(card.id) as { n: number }).n > 0) continue
    db.transaction(() => {
      const maxResult = db.prepare(
        "SELECT MAX(sort_order) as m FROM kanban_cards WHERE status = 'planned' AND archived_at IS NULL"
      ).get() as { m: number | null }
      moveKanbanCard(card.id, 'planned', (maxResult.m ?? 0) + 100, actor)
      const ref = blocker.seq ? `#${blocker.seq}` : doneCardId
      // Entering waiting released any claim, but a card can be claimed WHILE
      // waiting (someone reserving it for when it clears). That claim is kept --
      // it was taken on purpose -- so the comment must not call the card free.
      const now = Math.floor(Date.now() / 1000)
      const held = getKanbanCard(card.id)
      const pickup = held && isKanbanClaimActive(held, now)
        ? `a kártyát ${held.claimed_by} foglalja (lejár: ${new Date(held.claim_expires_at! * 1000).toISOString()}).`
        : 'a kártya felvehető.'
      addKanbanComment(
        card.id,
        'system',
        `Automatikus feloldás: a blokkoló kártya (${ref} "${blocker.title.slice(0, 120)}") elkészült, ` +
        `más nyitott blokkoló nincs. Státusz: waiting -> planned, ${pickup}`,
      )
    })()
    unblocked.push(card)
  }
  return unblocked
}

// === Done evidence ("no done without evidence") ===
// Minimal, measurable form of the rule: a card closing as done should carry at
// least one human/agent comment written since the work started (its latest
// move to in_progress; its creation if it never went through in_progress).
// Comments by `system` are machine notes (dispatch failures, auto-unblock) and
// do not count as evidence. SOFT by design: the caller reports a warning, the
// move itself is never refused -- no existing agent or the dashboard drag
// breaks on it.
export function getDoneEvidence(cardId: string): { since: number; comments: number } | undefined {
  const card = getKanbanCard(cardId)
  if (!card) return undefined
  const started = db.prepare(
    "SELECT MAX(created_at) AS t FROM kanban_card_events WHERE card_id = ? AND to_status = 'in_progress'"
  ).get(cardId) as { t: number | null }
  const since = started.t ?? card.created_at
  const row = db.prepare(
    "SELECT COUNT(*) AS n FROM kanban_comments WHERE card_id = ? AND created_at >= ? AND author != 'system'"
  ).get(cardId, since) as { n: number }
  return { since, comments: row.n }
}

// --- Heartbeat helpers ---

export interface HeartbeatKanbanSummary {
  urgent: KanbanCard[]
  in_progress: KanbanCard[]
  waiting: KanbanCard[]
}

/**
 * The ONE definition of "what the heartbeat lists". Both consumers read it from
 * here: the built-in heartbeat prompt (heartbeat.ts) and the heartbeat AGENT,
 * which gets it over /api/kanban/heartbeat-summary instead of composing its own
 * query. Two hand-written copies of the same filter is how they drift apart.
 *
 * `urgent` means urgent and NOT FINISHED: priority='urgent', not archived, not
 * `done`. `planned` stays IN on purpose -- "urgent and nobody has touched it" is
 * one of the states most worth seeing, and a list that hides it would be quiet
 * for the wrong reason. (A first draft of this change narrowed it to
 * waiting/in_progress; that was withdrawn precisely because it would have hidden
 * untouched urgent work.)
 *
 * What DID have to go is closed work: on 2026-08-04 the 09:00 report listed five
 * items of which three were already `done`, and the 08-03 count was 22 done
 * against 2 waiting -- the most prominent line of an hourly report was mostly
 * finished cards, so it stopped being read. Those 22 were only reachable through
 * a hand-written query; this statement never returned them, which is why the real
 * fix is that the heartbeat agent no longer writes its own query.
 */
/** Exported so a test can execute the SHIPPED statement against a fixture DB
 *  instead of re-typing an equivalent one and proving nothing. */
export const HEARTBEAT_URGENT_SQL =
  "SELECT * FROM kanban_cards WHERE archived_at IS NULL AND priority = 'urgent' AND status != 'done'"
export const HEARTBEAT_IN_PROGRESS_SQL =
  "SELECT * FROM kanban_cards WHERE archived_at IS NULL AND status = 'in_progress'"
export const HEARTBEAT_WAITING_SQL =
  "SELECT * FROM kanban_cards WHERE archived_at IS NULL AND status = 'waiting'"

// HBKANBANDRIFT819 follow-up: the heartbeat report format asks for a planned
// line, so the number needs a sanctioned server-side source like every other
// count -- without it the agent manufactures the value (measured: planned: 0
// reported against a real 305). COUNT only: no card list is served for
// planned, the line is a bare number.
export const HEARTBEAT_PLANNED_COUNT_SQL =
  "SELECT COUNT(*) AS n FROM kanban_cards WHERE archived_at IS NULL AND status = 'planned'"

export function countPlannedKanbanCards(): number {
  const row = db.prepare(HEARTBEAT_PLANNED_COUNT_SQL).get() as { n: number } | undefined
  return row?.n ?? 0
}

// HBFABRIC1003: what a heartbeat digest's Kanban lines are checked against at
// send time (src/web/heartbeat-kanban-verify.ts). The counts come from the SAME
// queries the heartbeat-summary endpoint serves, so a digest that copied its
// metrics block matches by construction. `movedInWindow` is the allowed drift:
// the cards whose updated_at is inside the window, archived ones included.
export function getHeartbeatKanbanLive(windowSec: number): LiveKanban {
  const s = getHeartbeatKanbanSummary()
  const since = Math.floor(Date.now() / 1000) - windowSec
  const moved = db.prepare('SELECT COUNT(*) AS n FROM kanban_cards WHERE updated_at >= ?').get(since) as { n: number }
  const byId = db.prepare('SELECT status, priority, archived_at, updated_at FROM kanban_cards WHERE id = ?')
  return {
    counts: { urgent: s.urgent.length, in_progress: s.in_progress.length, waiting: s.waiting.length, planned: countPlannedKanbanCards() },
    movedInWindow: moved.n,
    card: (id: string) => {
      const r = byId.get(id) as { status: string; priority: string; archived_at: number | null; updated_at: number | null } | undefined
      if (!r) return null
      return { status: r.status, priority: r.priority, archived: r.archived_at !== null, movedInWindow: (r.updated_at ?? 0) >= since }
    },
  }
}

export function getHeartbeatKanbanSummary(): HeartbeatKanbanSummary {
  const urgent = db.prepare(HEARTBEAT_URGENT_SQL).all() as KanbanCard[]
  const in_progress = db.prepare(HEARTBEAT_IN_PROGRESS_SQL).all() as KanbanCard[]
  const waiting = db.prepare(HEARTBEAT_WAITING_SQL).all() as KanbanCard[]
  return { urgent, in_progress, waiting }
}

/**
 * HBMEMBLIND819: the heartbeat's "new hot memories (1h)" number is computed
 * HERE, server-side, and served over /api/kanban/heartbeat-summary -- the
 * heartbeat agent copies it like the kanban counts, it never runs the query.
 *
 * This is the SECOND failure of the prescribe-the-query pattern for this
 * metric. HBMEMBLIND807 (2026-08-07): the agent composed its own SQL and
 * reported 0 beside three hot memories; the fix prescribed a ready-made query
 * with "do not rewrite the query". HBMEMBLIND819 (2026-08-19): measured
 * 14/14 rounds reporting 0 over 24h with real values of 2 in three of them --
 * the agent ran the prescribed query SHAPE but with agent_id='heartbeat'
 * substituted for the main agent's id. Timeline over 8 sessions / 196 runs:
 * the identity rewrite appears on post-compact rounds (the agent reconstructs
 * the query from memory as "count MY hot memories" instead of re-reading the
 * prescription) and then persists as its own precedent. A prescription the
 * measured party must re-copy every round is not a mechanism; the kanban
 * counts on the SAME agent never drifted, because an endpoint number has no
 * query to rewrite. Same closure as getHeartbeatKanbanSummary above.
 */
/** Exported so a test can execute the SHIPPED statement against a fixture DB
 *  instead of re-typing an equivalent one and proving nothing. */
export const HEARTBEAT_NEW_HOT_MEMORIES_SQL =
  "SELECT COUNT(*) AS n FROM memories WHERE agent_id = ? AND category = 'hot' AND created_at > unixepoch() - 3600"

export function countNewHotMemories(agentId: string): number {
  const row = db.prepare(HEARTBEAT_NEW_HOT_MEMORIES_SQL).get(agentId) as { n: number } | undefined
  return row?.n ?? 0
}


/**
 * HBDBMERET822: the heartbeat's "DB size" number is computed HERE, server-side,
 * and served over /api/kanban/heartbeat-summary -- same closure as the kanban
 * counts and countNewHotMemories above. Before this, the scaffold's template
 * had a bare `DB size: <X> MB` placeholder with no sanctioned source, so each
 * session re-invented the measurement: the format drifted round to round
 * (`158 MB` -> `160M`, a du -h shape) and on 2026-08-22 15:00 the report said
 * `0.0 MB` against a real 159 MB. A zero here is the dangerous direction --
 * the metric exists as a GROWTH signal, and a permanent 0.0 does not die
 * loudly, it just looks calm.
 *
 * Returns null (never 0) when the size cannot be measured: for ':memory:'
 * databases and on stat failure. 0 is a plausible reading; null is not --
 * the consumer renders it as "nincs adat". Same lesson as the silent
 * `catch { return 0 }` this replaces in heartbeat.ts collectSystem.
 */
export function getDbFileSizeMb(): number | null {
  if (!openedDbPath) return null
  try {
    return Math.round((statSync(openedDbPath).size / (1024 * 1024)) * 10) / 10
  } catch (err) {
    logger.warn({ err, dbPath: openedDbPath }, 'DB size stat failed; serving null, not 0')
    return null
  }
}

// --- Agent Messages ---

export interface AgentMessage {
  id: number
  from_agent: string
  to_agent: string
  content: string
  status: 'pending' | 'delivered' | 'done' | 'failed'
  result: string | null
  created_at: number
  delivered_at: number | null
  // F9: when the recipient was seen to have the message: the pull drain itself,
  // or the message's own header found in the recipient's transcript. Null until then.
  seen_at?: number | null
  completed_at: number | null
  // Card 06f062e4: optional, self-declared attributability tag (e.g. a
  // sub-agent's own task/branch name) -- NOT an authentication mechanism,
  // see the table-creation comment. Null for every caller that doesn't pass one.
  origin_note: string | null
  // Card def5a189: distributed trace context (message-router middleware).
  trace_id: string | null
  span_id: string | null
  parent_span_id: string | null
  // Card 3bd457ed: 1 = this message asks to interrupt the receiver now, 0 = it
  // waits for the receiver's next natural check. Typed as a number, not a
  // boolean, on purpose: these rows come straight out of SQLite via SELECT *,
  // so the runtime value IS 0/1, and a `boolean` annotation here would make
  // `msg.wake === false` a comparison that is never true. Read it through
  // messageWakesReceiver(), not by truthiness.
  wake: number
  // Card ad771121: delivery priority, 0 = normal (the column default), 1 = high. Optional in the type
  // because a few RETURNING projections and test doubles predate it; read it as `priority ?? 0`.
  priority?: number
  // Card 795d1f48 (a): 1 = an authenticated urgent row (see the migration). Optional in the type only because rows built
  // in code before the column (tests, fixtures) do not carry it; every row read from the table has it.
  urgent?: number
  // Card 71263d15 (C): 1 = a STOP from an authenticated writer (see the migration). Optional in the type
  // only because rows built in code before the column (tests, fixtures) do not carry it.
  stop_authorized?: number
  // The SENDER's own id for a federated inbound row (the bridge's `ref`), so a completion
  // receipt can name the message the peer knows. Null for local rows and older federated ones.
  remote_ref?: string | null
  // Card cbeccdfc: an opaque drain id on a "stop at a safe point" shutdown broadcast (see the
  // migration). Null for every row that is not a drain broadcast.
  drain_id?: string | null
  // Card 95b9cdb7: set when the bot-loop guard (web/bot-loop-guard.ts) held this row for
  // exceeding its pair's sliding-window budget. The row still reads 'pending' (no CHECK-
  // constraint rebuild needed) -- getPendingMessages excludes it from delivery until
  // held_until <= now, at which point it is picked up exactly like any other pending row. Null
  // for every row the guard never held, and for every row when the guard is disabled (default).
  held_until?: number | null
  // UNBLOCKS925: 'unblocks' when the main agent flagged the row as releasing a blocker of the recipient's current
  // work; null or absent otherwise. Optional in the type for the same reason as urgent.
  affects_current_work?: string | null
}

export function createAgentMessage(
  from: string,
  to: string,
  content: string,
  originNote?: string | null,
  traceCtx?: { trace_id: string; span_id: string; parent_span_id: string | null } | null,
  // Card 795d1f48 (a) / 71263d15 (C): urgent/stopAuthorized are IN-PROCESS-ONLY grants -- the whole
  // point is that POST /api/messages on the shared dashboard token can never set them (see the
  // migration comments), so they live next to quietClass rather than in a route-reachable opts bag.
  opts?: { quietClass?: string; urgent?: boolean; stopAuthorized?: boolean; priority?: 0 | 1; remoteRef?: string | null; drainId?: string | null; heldUntil?: number | null; affectsCurrentWork?: string | null },
): AgentMessage {
  const now = Math.floor(Date.now() / 1000)
  // A wake:false message waits for the receiver's NEXT NATURAL CHECK -- so the
  // receiver has to have one. Only the main agent does: it drains its own inbox
  // every turn (/api/agents/<main>/drain-inbox, which refuses any other agent by
  // design). Sub-agents are push-only; the router's tmux inject IS their
  // delivery. A wake:false row addressed to a sub-agent would therefore not
  // "wait quietly", it would sit pending until MESSAGE_ABANDON_WINDOW_MS marked
  // it FAILED -- the message would disappear, which is precisely what this field
  // is not allowed to do.
  //
  // So the request is honoured for the main agent and coerced back to a wake for
  // everyone else, and the coercion is recorded rather than performed silently:
  // the row that gets stored says 1, so the queue never reports a suppression
  // that did not happen. Federated addresses ('peer/agent') land here too, and
  // for the same reason -- there is no local pull for them either.
  // Card 7d47ca16: a caller does not get to hand in a raw boolean. It names a
  // MESSAGE CLASS, and only a class on QUIET_MESSAGE_CLASSES buys silence -- so
  // the gate reads a string it can find in the source instead of trusting the
  // caller's judgement. An unlisted class is not an error the caller has to
  // handle; it simply wakes, and the refusal is logged so a typo shows up as a
  // line rather than as a message that quietly stopped being quiet.
  let wake = 1
  if (opts?.quietClass !== undefined) {
    if (isQuietMessageClass(opts.quietClass)) {
      wake = 0
    } else {
      logger.warn({ to, from, quietClass: opts.quietClass }, 'createAgentMessage: quiet delivery refused -- the class is not on QUIET_MESSAGE_CLASSES; delivering as a normal wake')
    }
  }
  if (wake === 0 && to !== MAIN_AGENT_ID) {
    logger.warn({ to, from }, 'createAgentMessage: a quiet delivery is only honoured for the main agent (no pull path elsewhere); delivering as a normal wake')
    wake = 1
  }
  // Card 795d1f48 (a): urgent only when a caller asks for it; the callers that may are the in-process writers and the
  // listed device keys of POST /api/messages.
  const urgent = opts?.urgent === true ? 1 : 0
  // Card 71263d15 (C): STOP authority only when an in-process caller asks for it; POST /api/messages never does
  // (a listed device key's STOP rides on its urgent flag instead: message-router-window.ts isStopMessage).
  const stopAuthorized = opts?.stopAuthorized === true ? 1 : 0
  // Card ad771121: the stored delivery priority (0 normal, 1 high), as the caller decided it (the route's
  // per-pair budget, decidePriority). An urgent row is above high by its own column; the route stores it 0.
  const priority: 0 | 1 = opts?.priority === 1 ? 1 : 0
  const remoteRef = opts?.remoteRef ?? null
  // Card cbeccdfc: a drain id travels only when the caller explicitly asks (opts.drainId) --
  // the HTTP route (routes/messages.ts) is the one place that decides WHO may ask; this
  // function stores whatever it is given, same division of labor as stopAuthorized above.
  const drainId = opts?.drainId ?? null
  // Card 95b9cdb7: the bot-loop guard's own decision (web/bot-loop-guard.ts) -- never set by any
  // caller other than the route that computed it right before this insert, same division of
  // labor as priority/decidePriority above.
  const heldUntil = opts?.heldUntil ?? null
  const affectsCurrentWork = opts?.affectsCurrentWork ?? null
  const info = db.prepare(
    'INSERT INTO agent_messages (from_agent, to_agent, content, status, created_at, origin_note, trace_id, span_id, parent_span_id, wake, urgent, stop_authorized, priority, remote_ref, drain_id, held_until, affects_current_work) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)'
  ).run(from, to, content, 'pending', now, originNote ?? null, traceCtx?.trace_id ?? null, traceCtx?.span_id ?? null, traceCtx?.parent_span_id ?? null, wake, urgent, stopAuthorized, priority, remoteRef, drainId, heldUntil, affectsCurrentWork)
  return {
    id: Number(info.lastInsertRowid),
    from_agent: from, to_agent: to, content, status: 'pending',
    result: null, created_at: now, delivered_at: null, seen_at: null, completed_at: null,
    origin_note: originNote ?? null,
    trace_id: traceCtx?.trace_id ?? null,
    span_id: traceCtx?.span_id ?? null,
    parent_span_id: traceCtx?.parent_span_id ?? null,
    wake,
    urgent,
    stop_authorized: stopAuthorized,
    priority,
    remote_ref: remoteRef,
    drain_id: drainId,
    held_until: heldUntil,
    affects_current_work: affectsCurrentWork,
  }
}

// The router's pre-delivery re-read: the CURRENT status of one row, or null if
// the row is gone.
//
// Deliberately not getAgentMessage(): that is a SELECT * on a table whose
// `content` column routinely holds thousands of characters, and the delivery
// loop needs exactly one short string. This keeps the check to an indexed
// primary-key lookup of a single column, so it can sit on the hot path without
// being felt.
export function getMessageStatus(id: number): string | null {
  const row = db.prepare('SELECT status FROM agent_messages WHERE id = ?').get(id) as { status: string } | undefined
  return row ? row.status : null
}

// Card ad771121: the delivery order (compareDeliveryOrder): by class, then FIFO. A recipient whose
// rows are all normal gets exactly today's order (created_at; id breaks a same-second tie). The
// classes (delivery-order.ts): an authenticated STOP, an urgent row, a system or owner row (whatever
// it stored: review point 1, a priority only reorders peer traffic), a granted peer high, the rest.
// Card 95b9cdb7: a row the bot-loop guard held (held_until set, in the future) is excluded from
// delivery here -- the ONE chokepoint every delivery path reads through (router tick, pull
// endpoint, inbox watcher, agent status; verified by grep, nothing else selects status='pending'
// for actual delivery). Once held_until <= now the row needs no separate release step: it simply
// starts matching this WHERE clause again on the next call, same as any other pending row.
export function getPendingMessages(toAgent?: string): AgentMessage[] {
  const rank = deliveryRankSql()
  const now = Math.floor(Date.now() / 1000)
  if (toAgent) {
    return db.prepare(`SELECT * FROM agent_messages WHERE status = 'pending' AND to_agent = ? AND (held_until IS NULL OR held_until <= ?) ORDER BY ${rank.sql} DESC, created_at ASC, id ASC`)
      .all(toAgent, now, ...rank.params) as AgentMessage[]
  }
  return db.prepare(`SELECT * FROM agent_messages WHERE status = 'pending' AND (held_until IS NULL OR held_until <= ?) ORDER BY ${rank.sql} DESC, created_at ASC, id ASC`)
    .all(now, ...rank.params) as AgentMessage[]
}

// Card 95b9cdb7: the bot-loop guard's own per-(unordered-pair) sliding-window state. One row per
// pair, upserted on every event the guard evaluates; absent = the pair has never tripped the
// guard (or the guard has never run for it).
export interface BotLoopPairRow {
  window_start: number
  count: number
  cooldown_until: number | null
  last_notice_at: number | null
}

export function getBotLoopPairState(pairKey: string): BotLoopPairRow | null {
  const row = db.prepare('SELECT window_start, count, cooldown_until, last_notice_at FROM bot_loop_pairs WHERE pair_key = ?').get(pairKey) as BotLoopPairRow | undefined
  return row ?? null
}

export function setBotLoopPairState(pairKey: string, state: BotLoopPairRow): void {
  db.prepare(
    `INSERT INTO bot_loop_pairs (pair_key, window_start, count, cooldown_until, last_notice_at) VALUES (?, ?, ?, ?, ?)
     ON CONFLICT(pair_key) DO UPDATE SET window_start = excluded.window_start, count = excluded.count,
       cooldown_until = excluded.cooldown_until, last_notice_at = excluded.last_notice_at`,
  ).run(pairKey, state.window_start, state.count, state.cooldown_until, state.last_notice_at)
}

// Card ad771121 (K3): the high rows one sender got accepted for one recipient since `sinceSec`. Keyed
// by the PAIR because a priority reorders the recipient's own queue: a per-sender count would cut a
// legitimate urgent fan-out to many recipients after the first few. (When more recipients wait than the
// router's tick window holds, a high row also decides who is in it; see HIGH_PRIORITY_PER_HOUR_DEFAULT
// in web/message-priority.ts.) A downgraded row is stored as normal, so it does not count against the
// budget. Served by idx_agent_messages_thread.
export function countHighForPairSince(from: string, to: string, sinceSec: number): number {
  // urgent = 0: an urgent row never spends the pair's high budget (it is above high by its own column).
  return (db.prepare('SELECT count(*) AS n FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND created_at >= ? AND priority > 0 AND urgent = 0')
    .get(from, to, sinceSec) as { n: number }).n
}

// Last moment a PULL-delivery agent proved it is alive on the API, in epoch
// seconds (null = never). A pull agent has no session this install can watch,
// so "is anyone serving this queue?" has to be answered from its own API
// traffic instead of from a pane. The weakest honest evidence is a row it
// WROTE: sending a message requires its scoped token, so a from_agent row is
// proof of a live, authenticated client. It is deliberately not proof that it
// READ anything -- that is why the router only warns on staleness and never
// closes the row.
export function lastMessageFromAgentAt(agent: string): number | null {
  const row = db.prepare('SELECT MAX(created_at) AS ts FROM agent_messages WHERE from_agent = ?')
    .get(agent) as { ts: number | null } | undefined
  return row?.ts ?? null
}

// Status-guarded (pending only): the federation removal path bulk-fails
// pending rows CONCURRENTLY with an in-flight bridge send -- an unguarded
// UPDATE would flip such a row failed->delivered after the fact. If the row
// is no longer pending, this returns false and the caller must not record a
// result either.
export function markMessageDelivered(id: number): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'delivered', delivered_at = ? WHERE id = ? AND status = 'pending'").run(now, id).changes > 0
}

// Freshness input for the delivery annotation (adopted from upstream, card f27c999b). How many
// strictly-newer, non-failed messages the SAME sender has queued for the same recipient since this
// one. A queued message can be delivered long after it was written, describing an already-closed
// state, while the sender's newer -- current -- messages sit further down the queue; upstream
// measured that shape nearly re-executing a superseded PROD DEPLOY-GO on 2026-08-22.
//
// Deliberately distinct from this fork's own formatDeliveryStalenessNote, which asks a DIFFERENT
// question: it re-reads the kanban board for the cards the message was stamped with and reports
// which ones MOVED while it waited. One is "the world changed", the other is "the sender has since
// said more". Verified as non-overlapping before adopting; keeping both is the point.
//
// Higher id == strictly newer (monotonic autoincrement). 'failed' is excluded: a message that never
// reached the receiver cannot be "the current truth". idx_agent_messages_thread(from_agent,
// to_agent, created_at) seeks the query to the (from,to) partition on its two equality columns;
// `id > ?` and `status != 'failed'` are NOT index bounds -- they filter every row of that partition
// (EXPLAIN QUERY PLAN confirms: only the two equalities use the index). Cheap today (a from->to
// partition is a few hundred rows), but it is a per-partition scan, not an id-bounded range. If a
// partition ever reaches tens of thousands, bound created_at too (the caller knows the delivered
// message's created_at) or add an (from_agent, to_agent, id) index.
export function countNewerMessagesFromSameSender(fromAgent: string, toAgent: string, msgId: number): number {
  const row = db.prepare(
    "SELECT COUNT(*) AS n FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND id > ? AND status != 'failed'"
  ).get(fromAgent, toAgent, msgId) as { n: number }
  return row.n
}

// Batch form of the above for a LIST of rows: the JSON mailbox endpoints
// annotate every row they return, up to a full page of them.
//
// Not a loop over countNewerMessagesFromSameSender: that function is a
// per-partition scan (see the note above it), so calling it per row turns one
// list read into N scans of the same few partitions -- the classic N+1, and on
// the exact endpoint the dashboard polls. Instead we read each distinct
// (from_agent, to_agent) partition ONCE, from the oldest id we care about
// upward, and count in memory. Same answer, same 'failed'-excluded rule.
export function countNewerMessagesForRows(
  rows: { id: number; from_agent: string; to_agent: string }[],
): Map<number, number> {
  const out = new Map<number, number>()
  if (!rows.length) return out

  const partitions = new Map<string, { from: string; to: string; ids: number[] }>()
  for (const r of rows) {
    // \u0000 as the separator: an agent id cannot contain a NUL, so two
    // different (from, to) pairs can never collide into one key.
    const key = `${r.from_agent}\u0000${r.to_agent}`
    const p = partitions.get(key)
    if (p) p.ids.push(r.id)
    else partitions.set(key, { from: r.from_agent, to: r.to_agent, ids: [r.id] })
  }

  const stmt = db.prepare(
    "SELECT id FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND id > ? AND status != 'failed' ORDER BY id"
  )
  for (const p of partitions.values()) {
    const oldest = Math.min(...p.ids)
    // Ascending ids of everything strictly newer than the oldest row of interest.
    const newerIds = (stmt.all(p.from, p.to, oldest) as { id: number }[]).map((r) => r.id)
    for (const id of p.ids) {
      // How many of those are strictly newer than THIS row: binary search for
      // the first index past `id`, the rest of the array is the answer.
      let lo = 0
      let hi = newerIds.length
      while (lo < hi) {
        const mid = (lo + hi) >> 1
        if (newerIds[mid] <= id) lo = mid + 1
        else hi = mid
      }
      out.set(id, newerIds.length - lo)
    }
  }
  return out
}

// Per-agent backlog: how many messages are waiting, and how old the oldest one
// is. The queue only surfaces when somebody opens a pane and notices, which is
// how an 18-row backlog went unseen on 2026-07-27 and got mistaken for data
// loss. Age matters more than count: three messages from a minute ago is a busy
// agent working normally, one message from two hours ago is an agent that is
// never going to pick it up.
export type AgentBacklog = { agent: string; pending: number; oldestAgeSeconds: number }

export function getPendingBacklogByAgent(agent?: string): AgentBacklog[] {
  // Az `agent` szures SZERVER-oldalon: enelkul a hivo a TELJES flotta backlogjat kapta,
  // es a sajatjanak olvashatta. Ugyanaz a hibaosztaly, mint a /api/kanban `agent=`-je.
  const now = Math.floor(Date.now() / 1000)
  const rows = db.prepare(
    `SELECT to_agent AS agent, COUNT(*) AS pending, MIN(created_at) AS oldest
       FROM agent_messages
      WHERE status = 'pending'${agent ? ' AND to_agent = ?' : ''}
      GROUP BY to_agent`,
  ).all(...(agent ? [agent] : [])) as { agent: string; pending: number; oldest: number }[]
  return rows
    .map(r => ({ agent: r.agent, pending: r.pending, oldestAgeSeconds: Math.max(0, now - r.oldest) }))
    // oldest-first: whoever has been waiting longest is the one worth looking at
    .sort((a, b) => b.oldestAgeSeconds - a.oldestAgeSeconds)
}

/**
 * Contents of the `[session-stuck]` alerts the router has already sent about stuck agents.
 *
 * Card 1e7ba5c1 round 2 (Cybered F1): the message-backlog watcher is a SUPPLEMENT to that alert, not
 * a second channel -- `[session-stuck]` fires on the same phenomenon with strictly more information
 * (it reads the pane, so it can say busy vs idle, which the queue alone cannot). Measured: 174 of
 * them in 7 days. The backlog watcher only speaks where that one has been silent, so this is the
 * dedup input. Returning the raw text keeps the agent-name extraction in the watcher, next to the
 * test that pins it against the router's own formatter.
 */
// --- Task-event feed for the Swimlane Timeline (card a5bbfb98) ------------------------------------
//
// WHAT THE MEASUREMENT SAID, AND WHY THERE IS NO NEW TABLE. The card allowed for building an
// append-only event log if none existed, and asked to check first. Checked, on live data:
//
//   local_llm_queue  2473 rows, 2464 started / 2473 finished, task_type on 2447 -- real blocks
//   token_usage    371849 rows, model + agent + tokens, indexed (agent, timestamp)
//   otel_spans       9229 rows, but only 12 CLOSED (0.13%) and ZERO attributes
//   task_runs       22076 rows, but (name, agent, ts) only -- a firing, not a span
//
// otel_spans looked like the right source and was not: `operation` only ever holds
// `sender->recipient` for inter-agent messages, and at the time of measurement 9217 of 9229 rows
// sat in 'running' forever with no end_ms, carrying no duration, no category and no attributes.
//
// That was card dbc0b4bf, and it is now fixed at the source: the router closes each span when the
// message is DELIVERED, which is the operation the span opens and what this table's own header
// calls it (inter-agent latency). Note what the defect actually was -- the close path was never
// broken. Of the 12 traced messages that ever reached a terminal status, 12 had closed spans.
// Tracing and completion were on disjoint populations: nothing marks a tmux-injected message done,
// because there is no completion signal to observe.
//
// It still does not serve THIS endpoint. A send->deliver latency is not a task duration, and the
// `operation` column still holds only a sender->recipient pair, with no category. The timeline
// below is unchanged; this note is here so the next reader does not re-derive the same dead end.
//
// So the timeline is served from what actually holds the data, and the shape below is deliberately
// honest about the seam: local tasks HAVE real start/end blocks, online-model work has token counts
// but no per-task duration anywhere in this database. The endpoint reports that rather than
// inventing a block width.
//
// UNITS. local_llm_queue stamps MILLISECONDS (measured: 1788528687675), token_usage.timestamp and
// task_runs.ts stamp SECONDS. Mixing them silently puts blocks in 1970 or 56000 AD, so every
// boundary here converts to ms and the conversion is pinned by a test.

export interface TaskEvent {
  readonly id: number
  readonly lane: string
  readonly agent: string
  readonly category: string
  readonly startMs: number
  readonly endMs: number
  readonly durationMs: number
  readonly status: string
  readonly cardId: string | null
}

/** Finished local-LLM tasks overlapping [fromMs, toMs), oldest first. Only rows with a real
 *  start AND end become blocks -- a running task has no width yet, and guessing one would draw a
 *  block that shrinks on the next poll. */
export function getTaskEvents(fromMs: number, toMs: number, agent: string | null, limit: number): TaskEvent[] {
  const rows = db.prepare(
    `SELECT id, agent, COALESCE(task_type,'(uncategorised)') AS category,
            started_at, finished_at, status, card_id
       FROM local_llm_queue
      WHERE started_at IS NOT NULL AND finished_at IS NOT NULL
        AND finished_at > started_at
        AND started_at < ? AND finished_at >= ?
        AND (? IS NULL OR agent = ?)
      ORDER BY started_at ASC
      LIMIT ?`,
  ).all(toMs, fromMs, agent, agent, limit) as {
    id: number; agent: string; category: string; started_at: number; finished_at: number;
    status: string; card_id: string | null
  }[]
  return rows.map(r => ({
    id: r.id,
    lane: 'local',
    agent: r.agent,
    category: r.category,
    startMs: r.started_at,
    endMs: r.finished_at,
    durationMs: r.finished_at - r.started_at,
    status: r.status,
    cardId: r.card_id,
  }))
}

export interface ModelUsage {
  readonly model: string
  readonly requests: number
  readonly inputTokens: number
  readonly outputTokens: number
  readonly agents: number
}

/** One line of the per-model requests-per-bucket series (card eea1ba52). Same field names
 *  (`key`/`counts`) as the FE's own client-side llmMonBucketize() output, on purpose: the
 *  renderer that already draws the workload-by-category chart can draw this one too, unchanged. */
export interface ModelSeriesLine {
  readonly key: string
  readonly counts: readonly number[]
}

export interface TaskSeries {
  readonly bucketMs: number
  readonly starts: readonly number[]
  readonly models: readonly ModelSeriesLine[]
}

export interface TaskSummary {
  readonly fromMs: number
  readonly toMs: number
  readonly models: ModelUsage[]
  readonly activeModels: number
  readonly taskCount: number
  readonly failedCount: number
  readonly byCategory: Record<string, number>
  readonly avgDurationMs: number | null
  /** Named seam, not decoration: which lanes can draw real blocks. A caller that assumes every
   *  model has task blocks would silently render an empty timeline and look like a bug. */
  readonly blockCoverage: { readonly lanes: string[]; readonly note: string }
  /** Present only when the caller asked for `?buckets=N` (card eea1ba52) -- the per-model
   *  requests-per-minute curves the FE's "LLM monitor" page names as its one known gap
   *  ("NOT here, said out loud" in app-llm-monitor.js's own header). Omitted, not null, when
   *  not requested: every existing caller of GET /api/task-summary keeps its old response
   *  shape untouched. */
  readonly series?: TaskSeries
}

// Same TOP-N-plus-"(other)" shape as the FE's LLM_MON_TOP_SERIES (app-llm-monitor.js): the
// legend and the top of the curve should lead with what matters, whichever side computes it.
const TASK_SUMMARY_TOP_MODELS = 4
const TASK_SUMMARY_OTHER_MODEL_KEY = '(other)'

/** Per-model requests-per-bucket series (card eea1ba52), computed the same way the FE already
 *  buckets task-category events client-side: a token_usage row lands in the bucket of its
 *  timestamp, top models (already known from the caller's own `models` list, sorted by request
 *  count) keep their own line, everything else folds into "(other)". */
function buildTaskSeries(fromMs: number, toMs: number, buckets: number, topModels: readonly string[]): TaskSeries {
  const count = Math.max(1, Math.min(500, Math.floor(buckets)))
  const span = Math.max(1, toMs - fromMs)
  const bucketMs = span / count
  const fromS = Math.floor(fromMs / 1000)
  const toS = Math.ceil(toMs / 1000)

  const rows = db.prepare(
    `SELECT COALESCE(model,'(unreported)') AS model, timestamp
       FROM token_usage
      WHERE timestamp >= ? AND timestamp < ?`,
  ).all(fromS, toS) as { model: string; timestamp: number }[]

  const top = new Set(topModels.slice(0, TASK_SUMMARY_TOP_MODELS))
  const keys = [...topModels.slice(0, TASK_SUMMARY_TOP_MODELS), TASK_SUMMARY_OTHER_MODEL_KEY]
  const lines = new Map<string, number[]>(keys.map((k) => [k, new Array(count).fill(0)]))
  let otherUsed = false
  for (const r of rows) {
    const tsMs = r.timestamp * 1000
    const rel = (tsMs - fromMs) / span
    const i = Math.min(count - 1, Math.max(0, Math.floor(rel * count)))
    const key = top.has(r.model) ? r.model : TASK_SUMMARY_OTHER_MODEL_KEY
    if (key === TASK_SUMMARY_OTHER_MODEL_KEY) otherUsed = true
    lines.get(key)![i] += 1
  }
  if (!otherUsed) lines.delete(TASK_SUMMARY_OTHER_MODEL_KEY)

  const starts = Array.from({ length: count }, (_, i) => fromMs + i * bucketMs)
  const models = [...lines.entries()].map(([key, counts]) => ({ key, counts }))
  return { bucketMs, starts, models }
}

export function getTaskSummary(fromMs: number, toMs: number, buckets?: number): TaskSummary {
  const fromS = Math.floor(fromMs / 1000)
  const toS = Math.ceil(toMs / 1000)

  const models = db.prepare(
    `SELECT COALESCE(model,'(unreported)') AS model, COUNT(*) AS requests,
            SUM(input_tokens) AS inputTokens, SUM(output_tokens) AS outputTokens,
            COUNT(DISTINCT agent) AS agents
       FROM token_usage
      WHERE timestamp >= ? AND timestamp < ?
      GROUP BY 1 ORDER BY requests DESC`,
  ).all(fromS, toS) as { model: string; requests: number; inputTokens: number | null; outputTokens: number | null; agents: number }[]

  const tasks = db.prepare(
    `SELECT COALESCE(task_type,'(uncategorised)') AS category, COUNT(*) AS n,
            SUM(status = 'failed') AS failed,
            AVG(CASE WHEN finished_at > started_at THEN finished_at - started_at END) AS avgMs
       FROM local_llm_queue
      WHERE started_at IS NOT NULL AND started_at < ? AND COALESCE(finished_at, started_at) >= ?
      GROUP BY 1 ORDER BY n DESC`,
  ).all(toMs, fromMs) as { category: string; n: number; failed: number; avgMs: number | null }[]

  const byCategory: Record<string, number> = {}
  let taskCount = 0
  let failedCount = 0
  let weighted = 0
  let weightedN = 0
  for (const r of tasks) {
    byCategory[r.category] = r.n
    taskCount += r.n
    failedCount += r.failed
    if (r.avgMs !== null) { weighted += r.avgMs * r.n; weightedN += r.n }
  }

  return {
    fromMs,
    toMs,
    models: models.map(m => ({
      model: m.model,
      requests: m.requests,
      inputTokens: m.inputTokens ?? 0,
      outputTokens: m.outputTokens ?? 0,
      agents: m.agents,
    })),
    activeModels: models.length,
    taskCount,
    failedCount,
    byCategory,
    avgDurationMs: weightedN > 0 ? Math.round(weighted / weightedN) : null,
    blockCoverage: {
      lanes: ['local'],
      note: 'Only local-LLM tasks record start and end, so only the "local" lane can draw timeline blocks. Online-model work is counted and its tokens summed, but no per-task duration is stored anywhere in this database (otel_spans measures inter-agent send->deliver latency, not task work).',
    },
    ...(buckets && buckets > 0
      ? { series: buildTaskSeries(fromMs, toMs, buckets, models.map((m) => m.model)) }
      : {}),
  }
}

export function recentStuckAlertContents(sinceEpochSeconds: number): string[] {
  const rows = db.prepare(
    `SELECT content FROM agent_messages
      WHERE from_agent = 'system' AND created_at >= ? AND content LIKE '[session-stuck]%'`,
  ).all(sinceEpochSeconds) as { content: string }[]
  return rows.map(r => r.content)
}

/**
 * What a sender needs to know at the moment they send: how far back of the
 * queue this message just landed, and roughly how long that queue takes.
 *
 * WHY THIS EXISTS (2026-08-20, measured). The router can only tmux-inject into
 * an IDLE gap in the recipient's pane, so a busy agent's queue drains at
 * whatever rate its turns end -- nothing to do with how fast we post. Measured
 * that day from the main agent to a busy sub-agent: six consecutive messages
 * took 51, 94, 97, 86, 82 and 81 minutes to arrive, ~7-9 minutes apart, while the sender saw only
 * `{"id":N,"status":"pending"}` and read it as "sent". Two agents ended up
 * measuring the same production database in the same two minutes because
 * neither knew the other's instruction was still 80 minutes from landing.
 *
 * The backlog endpoint already existed -- and that was exactly the problem: it
 * had to be ASKED. The sender decides whether to send the NEXT message at the
 * moment they get this response, so the number belongs HERE, where it cannot
 * be forgotten. (A fix that depends on someone remembering something is not
 * a fix.)
 *
 * Deliberately NOT a refusal above some threshold: an urgent message must be
 * able to get through. The goal is visibility, not prohibition.
 */
export interface RecipientQueueState {
  /** Pending messages ahead of, and including, the one just created. */
  queueDepth: number
  /** Age of the oldest pending message for this recipient, in seconds. */
  oldestPendingSec: number
  /**
   * Median created -> delivered latency over this recipient's recent
   * deliveries, in seconds. NULL when there is no delivery history to measure:
   * a 0 here would read as "arrives instantly", which is the opposite of what
   * "we don't know yet" means.
   */
  estimatedDelaySec: number | null
}

/** How many recent deliveries the latency estimate is drawn from. */
const QUEUE_LATENCY_SAMPLE = 10

/**
 * The newest QUEUE_LATENCY_SAMPLE deliveries to one recipient. Exported so the
 * test can check the plan of THIS statement (idx_agent_messages_delivered), not
 * of a copy that could drift from it.
 */
export const RECIPIENT_LATENCY_SQL = `SELECT (delivered_at - created_at) AS latency
       FROM agent_messages
      WHERE to_agent = ? AND delivered_at IS NOT NULL AND delivered_at >= created_at
      ORDER BY delivered_at DESC
      LIMIT ?`

export function getRecipientQueueState(toAgent: string): RecipientQueueState {
  const now = Math.floor(Date.now() / 1000)
  const pending = db.prepare(
    `SELECT COUNT(*) AS n, MIN(created_at) AS oldest
       FROM agent_messages
      WHERE status = 'pending' AND to_agent = ?`,
  ).get(toAgent) as { n: number; oldest: number | null }

  // Median, not mean: one message that sat overnight because the agent was
  // offline would drag a mean far past anything the sender will actually
  // experience.
  const latencies = db.prepare(RECIPIENT_LATENCY_SQL)
    .all(toAgent, QUEUE_LATENCY_SAMPLE) as { latency: number }[]

  let estimatedDelaySec: number | null = null
  if (latencies.length > 0) {
    const sorted = latencies.map(r => r.latency).sort((a, b) => a - b)
    const mid = Math.floor(sorted.length / 2)
    estimatedDelaySec = sorted.length % 2 === 1
      ? sorted[mid]
      : Math.round((sorted[mid - 1] + sorted[mid]) / 2)
  }

  return {
    queueDepth: pending.n,
    oldestPendingSec: pending.oldest === null ? 0 : Math.max(0, now - pending.oldest),
    estimatedDelaySec,
  }
}

// The queue state the context guard's restart notice reports for one agent:
// rows still pending (the router delivers them into the fresh session) and rows
// that failed since `failedSinceEpoch` (the router does not retry those).
export function countRestartQueueState(agent: string, failedSinceEpoch: number): { pending: number; failed: number } {
  const pending = db.prepare(
    "SELECT COUNT(*) AS c FROM agent_messages WHERE status = 'pending' AND to_agent = ?",
  ).get(agent) as { c: number }
  const failed = db.prepare(
    "SELECT COUNT(*) AS c FROM agent_messages WHERE status = 'failed' AND to_agent = ? AND completed_at > ?",
  ).get(agent, failedSinceEpoch) as { c: number }
  return { pending: pending.c, failed: failed.c }
}

// F9: delivered rows not yet seen, delivered at or after `sinceSec`, that did
// reach a recipient (rows closed without delivery are excluded).
export function listDeliveredUnseen(sinceSec: number): Array<{ id: number; to_agent: string; from_agent: string }> {
  return db.prepare(
    `SELECT id, to_agent, from_agent FROM agent_messages
      WHERE status IN ('delivered', 'done') AND seen_at IS NULL
        AND delivered_at IS NOT NULL AND delivered_at >= ?
        AND (result IS NULL OR result NOT LIKE ?)
      ORDER BY id ASC`,
  ).all(sinceSec, `${CLOSED_WITHOUT_DELIVERY_PREFIX}%`) as Array<{ id: number; to_agent: string; from_agent: string }>
}

// F9: set seen_at once; a row that already has one keeps it.
export function markMessagesSeen(ids: number[], nowSec: number): number {
  if (!ids.length) return 0
  const stmt = db.prepare('UPDATE agent_messages SET seen_at = ? WHERE id = ? AND seen_at IS NULL')
  const run = db.transaction((rows: number[]) => {
    let n = 0
    for (const id of rows) n += stmt.run(nowSec, id).changes
    return n
  })
  return run(ids)
}

// Close a pending backlog that is NOT going to be delivered -- stale rows an
// operator does not want the router to replay (an old thank-you note, a legal
// warning whose content has since changed). Separate from markMessageDelivered
// because the two mean opposite things: one records that a message went out,
// this one records that it never will. Both leave a timestamp, and this one
// leaves a reason, so the log can still answer "was this actually delivered?"
// afterwards. Without it the only way to clear a backlog is raw SQL, which is
// how the queue got 24 rows claiming delivery they never had.
export function closeMessagesWithoutDelivery(ids: number[], reason: string): number {
  if (!ids.length) return 0
  const now = Math.floor(Date.now() / 1000)
  const note = `${CLOSED_WITHOUT_DELIVERY_PREFIX}: ${reason}`
  const stmt = db.prepare(
    `UPDATE agent_messages SET status = 'delivered', delivered_at = ?, result = ?
      WHERE id = ? AND status = 'pending'`,
  )
  const run = db.transaction((rows: number[]) => {
    let n = 0
    for (const id of rows) n += stmt.run(now, note, id).changes
    return n
  })
  return run(ids)
}

// Supplementary result text WITHOUT a status change. The federation bridge
// records the peer-assigned id on delivered rows ("fed:<peer>:<remote id>")
// so a cross-system message can be traced without a schema migration.
export function setMessageResult(id: number, result: string): boolean {
  return db.prepare('UPDATE agent_messages SET result = ? WHERE id = ?').run(result, id).changes > 0
}

// Bulk-fail PENDING federated (slash-qualified to_agent) messages -- the
// deterministic counterpart of the bridge's drip-fail on disable/removal.
// ONE statement (claimPendingForAgent idiom: no SELECT-then-UPDATE window).
// pending only: delivered/done/failed rows are conversation history.
// Per-peer scoping compares the exact prefix segment via instr/substr -- a
// LIKE pattern would treat '_' in a peer id as a wildcard ('te_dor' purging
// 'teodor'). lower() on both sides: system ids are case-insensitive, and rows
// written before the lowercase normalization may carry an uppercase prefix
// that must still be purged with its peer (ASCII-only lower() is fine -- the
// id charset is [a-zA-Z0-9_-]).
export function failPendingFederatedMessages(peerId: string | undefined, reason: string): number[] {
  const now = Math.floor(Date.now() / 1000)
  const rows = peerId === undefined
    ? db.prepare(
        `UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ?
           WHERE status = 'pending' AND instr(to_agent, '/') > 0
         RETURNING id`,
      ).all(reason, now) as Array<{ id: number }>
    : db.prepare(
        `UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ?
           WHERE status = 'pending' AND instr(to_agent, '/') > 0
             AND lower(substr(to_agent, 1, instr(to_agent, '/') - 1)) = lower(?)
         RETURNING id`,
      ).all(reason, now, peerId) as Array<{ id: number }>
  return rows.map((r) => r.id)
}

// Atomically CLAIM (pending -> delivered) the oldest `limit` pending messages
// for an agent, returning the claimed rows. A SINGLE `UPDATE ... WHERE
// status='pending' RETURNING` (NOT a SELECT-then-UPDATE) so two concurrent
// drains can never double-claim the same message (-> no ghost double-delivery).
// Backs the main-agent inbox PULL model: the main agent drains its own inbox at
// each turn (via the drain-inbox endpoint + UserPromptSubmit hook) instead of
// the router tmux-injecting into its perpetually-busy channel session.
export function claimPendingForAgent(toAgent: string, limit: number): AgentMessage[] {
  const now = Math.floor(Date.now() / 1000)
  const rank = deliveryRankSql()
  const rows = db.prepare(
    `UPDATE agent_messages SET status = 'delivered', delivered_at = ?, seen_at = COALESCE(seen_at, ?)
       WHERE id IN (
         SELECT id FROM agent_messages
         WHERE to_agent = ? AND status = 'pending'
         ORDER BY ${rank.sql} DESC, created_at ASC, id ASC
         LIMIT ?
       )
     RETURNING id, from_agent, to_agent, content, status, result, created_at, delivered_at, seen_at, completed_at, priority, urgent, stop_authorized`,
  ).all(now, now, toAgent, ...rank.params, limit) as AgentMessage[]
  // RETURNING row order is unspecified; restore the delivery order (card ad771121: high first, then
  // FIFO with id as the tiebreaker for same-second inserts).
  return rows.sort(compareDeliveryOrder)
}

export function markMessageDone(id: number, result?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  // COALESCE: some done-transitions skip the delivered step entirely (e.g. a
  // still-pending row marked done directly via PUT), so backfill delivered_at
  // only when it was never set -- don't clobber a real earlier delivery time.
  return db.prepare("UPDATE agent_messages SET status = 'done', result = ?, completed_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ?").run(result ?? null, now, now, id).changes > 0
}

export function markMessageFailed(id: number, error?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ?").run(error ?? null, now, id).changes > 0
}

// The result text the router stores when it abandons a message because the
// target session was absent for the whole retry window.
export const ABANDONED_SESSION_ABSENT = 'Abandoned: target session absent for full retry window'

export interface RequeueAbandonedOpts { maxAgeSec?: number; cap?: number; now?: number }

// A "card anchor": a bracketed card id inside a handoff's content, e.g.
// "[ABCDEF1234] deploy PROD". The id must look like a card id -- uppercase
// letters and digits, 6-40 characters, at least one digit: plain bracketed
// words ([HOLD], [URGENT]) are tags, not cards, and would match far too much
// traffic to mean anything. Returned WITH the brackets, distinct, in order of
// first appearance.
const CARD_ANCHOR_RE = /\[([A-Z][A-Z0-9]{5,39})\]/g

export function cardAnchors(content: string | null | undefined): string[] {
  if (!content) return []
  const anchors: string[] = []
  for (const match of content.matchAll(CARD_ANCHOR_RE)) {
    // a card id always has a digit in it, so [URGENT]-style tags stay out
    if (/[0-9]/.test(match[1]) && !anchors.includes(match[0])) anchors.push(match[0])
  }
  return anchors
}

// Put an agent's messages that were abandoned while its session was down back
// in its queue. Each row is revived at most once (requeued_at), so a row that
// is abandoned again stays failed and does not re-notify. A row carrying a
// delivered_at was delivered or closed before something overwrote it to failed,
// and is never revived. Stop and urgent rows are never revived either: they
// only meant something at the time they were sent. A row is also left failed
// when the sender has moved on -- either the same sender wrote the same
// recipient anything after the abandon, or it wrote a NEWER message to any
// recipient carrying one of the row's card anchors (a bracketed id matching
// /\[([A-Z][A-Z0-9]{5,39})\]/g with a digit in it): the card was re-sent or
// re-delegated elsewhere, and reviving the old copy would duplicate the work.
// The window (24 hours by default) and the cap (20 by default) bound the
// backlog as a whole: of the eligible rows the newest `cap` are revived and
// every remaining one is marked requeue_skipped_at and stays failed for good.
// The rows themselves go back to 'pending' (not copies), so delivery shows
// their real age. Returns the requeued ids, oldest first.
export function requeueAbandonedForAgent(agent: string, opts: RequeueAbandonedOpts = {}): number[] {
  const maxAgeSec = opts.maxAgeSec ?? 24 * 3600
  const cap = opts.cap ?? 20
  const now = opts.now ?? Math.floor(Date.now() / 1000)
  if (cap <= 0 || maxAgeSec <= 0) return []
  return db.transaction(() => {
    const rows = db.prepare(
      `SELECT m.id, m.from_agent, m.content, COALESCE(m.completed_at, m.created_at) AS since_ts FROM agent_messages m
       WHERE m.to_agent = ? AND m.status = 'failed' AND m.result = ? AND m.created_at >= ?
         AND m.requeued_at IS NULL AND m.requeue_skipped_at IS NULL AND m.delivered_at IS NULL
         -- a stop or an urgent message only means something at the time it was sent, so it is never revived
         AND m.stop_authorized = 0 AND m.urgent = 0
         AND NOT EXISTS (
           SELECT 1 FROM agent_messages n
           WHERE n.from_agent = m.from_agent AND n.to_agent = m.to_agent
             AND n.id > m.id AND n.created_at >= COALESCE(m.completed_at, m.created_at)
         )
       ORDER BY m.created_at DESC, m.id DESC`
    ).all(agent, ABANDONED_SESSION_ABSENT, now - maxAgeSec) as { id: number; from_agent: string; content: string | null; since_ts: number }[]
    // The card-anchor half of "moved on". instr, not LIKE: LIKE is
    // case-insensitive for ASCII in SQLite, and [abcdef1234] is a different
    // card from [ABCDEF1234].
    const anchorSentOn = db.prepare(
      'SELECT 1 FROM agent_messages n WHERE n.from_agent = ? AND n.id > ? AND n.created_at >= ? AND instr(n.content, ?) > 0 LIMIT 1'
    )
    const revive = db.prepare(
      "UPDATE agent_messages SET status = 'pending', result = NULL, completed_at = NULL, delivered_at = NULL, requeued_at = ? WHERE id = ? AND status = 'failed' AND result = ? AND requeued_at IS NULL AND delivered_at IS NULL"
    )
    const skip = db.prepare(
      "UPDATE agent_messages SET requeue_skipped_at = ? WHERE id = ? AND status = 'failed' AND result = ? AND requeued_at IS NULL AND requeue_skipped_at IS NULL AND delivered_at IS NULL"
    )
    const kept: number[] = []
    const skipped: number[] = []
    for (const m of rows) {
      // an anchor-blocked row is neither revived nor marked: the cap must
      // count only rows the sender has NOT moved on from
      if (cardAnchors(m.content).some(a => anchorSentOn.get(m.from_agent, m.id, m.since_ts, a))) continue
      if (kept.length < cap) {
        if (revive.run(now, m.id, ABANDONED_SESSION_ABSENT).changes === 1) kept.push(m.id)
      } else if (skip.run(now, m.id, ABANDONED_SESSION_ABSENT).changes === 1) {
        skipped.push(m.id)
      }
    }
    if (skipped.length) logger.info({ agent, skipped: skipped.length, ids: skipped }, 'abandoned messages over the requeue cap stay failed')
    // Selected newest first by created_at; hand them back oldest first.
    return kept.reverse()
  })()
}

// Close a message that is still OPEN (pending or delivered), atomically: the
// status check and the write are one UPDATE, so of two concurrent closes only
// one changes the row. Used by the PUT /api/messages/:id route, where a second
// close of an already-closed row used to overwrite its result and send a
// second completion report in the recipient's name. The router keeps the
// unguarded markMessageDone/markMessageFailed above for its own transitions.
export function closeOpenMessage(id: number, status: 'done' | 'failed', result?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sql = status === 'done'
    ? "UPDATE agent_messages SET status = 'done', result = ?, completed_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND status NOT IN ('done', 'failed')"
    : "UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ? AND status NOT IN ('done', 'failed')"
  const args = status === 'done' ? [result ?? null, now, now, id] : [result ?? null, now, id]
  return db.prepare(sql).run(...args).changes > 0
}

// The close a SUB-AGENT token may perform (auth-gate.ts, AGENT_TOKENS),
// enforced in the write itself: closeOpenMessage plus `to_agent = recipient`,
// one statement, so nothing can slip between a check and the update. The
// gate's to_agent lookup runs before the route awaits the rest of its work;
// a write guarded by `id` alone would let a PUT pre-armed on the NEXT id close
// another agent's message the moment it is created. Returns false when 0 rows
// changed; the caller then creates NO completion report. The main-token path
// keeps closeOpenMessage unchanged.
export function closeMessageAsRecipient(id: number, recipient: string, status: 'done' | 'failed', result?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sql = status === 'done'
    ? "UPDATE agent_messages SET status = 'done', result = ?, completed_at = ?, delivered_at = COALESCE(delivered_at, ?) WHERE id = ? AND to_agent = ? AND status NOT IN ('done', 'failed')"
    : "UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ? AND to_agent = ? AND status NOT IN ('done', 'failed')"
  const args = status === 'done' ? [result ?? null, now, now, id, recipient] : [result ?? null, now, id, recipient]
  return db.prepare(sql).run(...args).changes > 0
}

// Status-guarded fail for the federation bridge's terminal branches: it must
// only fire (and only bounce a failure notice) when THIS call actually closed
// a still-pending row. The unguarded markMessageFailed above would also
// "succeed" on a row a concurrent disable/removal purge already failed
// (result/completed_at change -> changes>0), producing a spurious second
// notice. The drain-inbox path deliberately keeps the unguarded variant (it
// fails an already-delivered row).
export function markPendingFederatedFailed(id: number, error: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ? AND status = 'pending'").run(error, now, id).changes > 0
}

// The same status guard for the router's ABANDONED write: it may only fail a
// row that is still pending. The router decides from the pending snapshot it
// took at the top of the tick, with awaits in between, so a PUT
// /api/messages/<id> close can land first; the unguarded markMessageFailed
// would then overwrite that close with failed + abandoned, and a handoff that
// HAD landed would read as abandoned. Returns false on such a row, so the
// caller skips the sender's failure notice, which must only follow a close
// THIS call performed.
export function markPendingMessageFailed(id: number, error: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare("UPDATE agent_messages SET status = 'failed', result = ?, completed_at = ? WHERE id = ? AND status = 'pending'").run(error, now, id).changes > 0
}

export function listAgentMessages(limit = 50): AgentMessage[] {
  return db.prepare('SELECT * FROM agent_messages ORDER BY created_at DESC LIMIT ?').all(limit) as AgentMessage[]
}

// --- Context-restart gate helpers -------------------------------------------

export interface DispatchedPendingStats {
  /** Count of messages sent by fromAgent with status pending|delivered, within staleCutoffMs. */
  count: number
  /** Any messages sent by fromAgent that WOULD have blocked but are beyond staleCutoffMs. */
  hasStale: boolean
}

/**
 * Check how many outbound messages this agent dispatched that have not yet
 * received a result (status pending or delivered), separating live (within
 * staleCutoffMs) from stale (beyond it). Used by the context-restart gate.
 *
 * Completion reports are excluded. Closing an inbound message auto-creates an
 * `[Result] msg_id:<n> status:<s>` message back to the sender (see the PUT
 * /api/messages/:id route, which uses this same prefix to avoid ping-pong).
 * Those are notifications, not dispatched work: nobody is expected to answer
 * them, and they are never marked done, so they accumulate. Counting them made
 * a busy agent permanently ineligible for a soft restart -- on 2026-08-12 the
 * gate reported 11 blocking messages for the main agent and several were its
 * own acknowledgements.
 *
 * Self-addressed rows are excluded for the same reason, one level in: an alert
 * the agent writes to itself is not delegated work and can never come back and
 * clear. Counting them deadlocked the gate against its own persistent-block
 * alert -- blocked, alert, pending count 1, still blocked, and the alert re-sent
 * every alert interval. Measured live on 2026-08-11.
 */
export const COMPLETION_REPORT_PREFIX = '[Result]'

/**
 * The prefix COMPLETION_REPORT_PREFIX carried before card 867fa8f2 (2026-10-25) renamed it to
 * English. Rows written before that rename still start with this string, and the exclusion
 * below must keep matching them -- otherwise every pre-rename completion report starts counting
 * as outstanding dispatched work the moment the rename lands (L1, card a1eceda6).
 */
export const LEGACY_COMPLETION_REPORT_PREFIX = '[Eredmény]'

/**
 * origin_note stamped on the restart gate's persistent-block alert. Shared so
 * the writer and the counter that must ignore it cannot drift apart -- the
 * defect this constant closes was exactly a string agreement that did not exist.
 */
export const GATE_ALERT_ORIGIN_NOTE = 'context-restart-gate persistent-block alert'

/**
 * Prefix the `result` field carries when a row was closed WITHOUT ever being
 * delivered -- written in two places (the delivered_at trigger and
 * closeMessagesWithoutDelivery), so the writers and the counter that must skip
 * such rows cannot drift apart. Same reason the constant above exists.
 */
export const CLOSED_WITHOUT_DELIVERY_PREFIX = 'closed-without-delivery'

export function getDispatchedPendingStats(
  fromAgent: string,
  nowMs: number,
  staleCutoffMs: number,
  mainAgent: string = MAIN_AGENT_ID,
): DispatchedPendingStats {
  const cutoffEpoch = Math.floor((nowMs - staleCutoffMs) / 1000)
  // Bound parameter, not interpolation: the prefix contains no LIKE wildcards
  // today, but a future edit adding one would silently widen the exclusion.
  const ackPattern = `${COMPLETION_REPORT_PREFIX}%`
  const legacyAckPattern = `${LEGACY_COMPLETION_REPORT_PREFIX}%`
  const deadPattern = `${CLOSED_WITHOUT_DELIVERY_PREFIX}%`
  // Kept as one fragment so the live and stale halves can never drift apart.
  //
  // The origin_note exclusion is NOT cosmetic (GATESELFBLOCK922, measured
  // 2026-09-22/23). The restart gate's own persistent-block alert used to be
  // written FROM the blocked agent TO the main agent, so for a sub-agent it
  // landed inside the very set it complains about: every alert the block
  // produced raised by one the number that caused the block. Self-feeding loop,
  // and the numbers show it closing to the second -- the alert cadence is 2h
  // and the staleness cutoff is 2h, so the previous alert fell out of the
  // window 3 SECONDS before the next one fell in, holding the count at a
  // permanent 1. The main agent was immune only by accident: its alert is
  // self-addressed, which `to_agent != from_agent` already dropped.
  //
  // The exclusion is deliberately NARROW: a genuinely open report SHOULD hold a
  // restart back, that is the whole point of this signal. The only thing
  // filtered is the gate's own noise about itself. Widening this to all pending
  // outbound would restart agents that really do have work in flight.
  //
  // GATEREPORTDIR924: a row a SUB-agent sent to the MAIN agent is not dispatched
  // work either, and it used to be the bulk of this number. Measured on all 14
  // pending-outbound persistent-block alerts: in the 7 raised by the main agent
  // the window really did hold delegations ("Most rajtad a sor: RENDERELD LE",
  // "A KET ELUTEST JAVITSD KI", "UJ FELADAT LACITOL"); in the 7 raised by
  // sub-agents there was not a single one -- every row was a report ("KESZ:",
  // "A KERT MERES MEGVAN", "LEALLITVA, ES MEGMERTEM").
  //
  // THE RULE IS ABOUT THE MAIN AGENT, NOT ABOUT A LEAD. A report to a non-main
  // lead (a sub-agent reporting to another sub-agent) is still counted, and on
  // the reviewing fleet's live queue that is 15% of upward reports over 7 days
  // (2026-09-24). That is deliberate -- this gate is about the main session --
  // but the wording used to promise otherwise, so the next reader expected a
  // case that is not handled.
  //
  // The reason is NOT that a sub-agent never asks the main agent for anything
  // -- it does, and a permission escalation is exactly that. The reason is that
  // the two directions are ASYMMETRIC:
  //   main -> sub: the main agent carries the THREAD. It has to fit the answer
  //     into a larger picture, and the owner sees one channel, the main one. If
  //     that context is lost before the answer lands, the cost is real.
  //   sub -> main: the sub-agent's message stands on its own. The answer
  //     arrives as a NEW message, and a freshly started sub-agent can act on it
  //     just as well. There is nothing to lose by restarting in between.
  // Hence this exclusion applies ONLY when the sender is not the main agent;
  // widening it to every sender (i.e. dropping 'delivered' wholesale) would
  // restart the main agent out from under work it really is waiting on -- the
  // 7 alerts above are what that would have thrown away.
  const reportsUpward = fromAgent !== mainAgent
  const OUTSTANDING_WORK =
    `from_agent = ? AND to_agent != from_agent
       AND status IN ('pending','delivered')
       AND content NOT LIKE ?
       AND content NOT LIKE ?
       AND COALESCE(result, '') NOT LIKE ?
       AND COALESCE(origin_note, '') != '${GATE_ALERT_ORIGIN_NOTE}'`
    + (reportsUpward ? `
       AND to_agent != ?` : '')
  const bindings = reportsUpward
    ? [fromAgent, ackPattern, legacyAckPattern, deadPattern, mainAgent]
    : [fromAgent, ackPattern, legacyAckPattern, deadPattern]
  const liveRow = db.prepare(
    `SELECT COUNT(*) AS cnt FROM agent_messages
       WHERE ${OUTSTANDING_WORK}
         AND CAST(created_at AS INTEGER) > ?`,
  ).get(...bindings, cutoffEpoch) as { cnt: number }
  const staleRow = db.prepare(
    `SELECT COUNT(*) AS cnt FROM agent_messages
       WHERE ${OUTSTANDING_WORK}
         AND CAST(created_at AS INTEGER) <= ?`,
  ).get(...bindings, cutoffEpoch) as { cnt: number }
  return {
    count:    liveRow?.cnt ?? 0,
    hasStale: (staleRow?.cnt ?? 0) > 0,
  }
}

/**
 * True when the agent's last inbound channel message has no later outbound
 * (unanswered question). Used by the context-restart gate.
 */
/**
 * The message id of the newest inbound that has no outbound after it, or null
 * when nothing is open. Same rule as hasOpenInboundQuestion, but it hands back
 * WHICH message, so a caller can ask whether the agent has already been shown
 * it (see openQuestionBlocks in web/open-question.ts).
 *
 * Returns '' for an open question whose row carries no message id: the caller
 * cannot match that against a marker, and the safe reading of "unknown" is
 * that the agent has not seen it.
 */
export function openInboundQuestionMessageId(agentId: string): string | null {
  const row = db.prepare(
    `SELECT id, created_at, message_id FROM conversation_log
       WHERE agent_id = ? AND direction = 'in'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(agentId) as { id: number; created_at: number; message_id: string | null } | undefined
  if (!row) return null
  const laterOut = db.prepare(
    `SELECT 1 FROM conversation_log
       WHERE agent_id = ? AND direction = 'out'
         AND (created_at > ? OR (created_at = ? AND id > ?))
       LIMIT 1`,
  ).get(agentId, row.created_at, row.created_at, row.id)
  if (laterOut) return null
  return row.message_id == null ? '' : String(row.message_id)
}

export function hasOpenInboundQuestion(agentId: string): boolean {
  const row = db.prepare(
    `SELECT id, created_at FROM conversation_log
       WHERE agent_id = ? AND direction = 'in'
       ORDER BY created_at DESC, id DESC LIMIT 1`,
  ).get(agentId) as { id: number; created_at: number } | undefined
  if (!row) return false
  const laterOut = db.prepare(
    `SELECT 1 FROM conversation_log
       WHERE agent_id = ? AND direction = 'out'
         AND (created_at > ? OR (created_at = ? AND id > ?))
       LIMIT 1`,
  ).get(agentId, row.created_at, row.created_at, row.id)
  return !laterOut
}

// System/automation participants that are not real conversation peers. They are
// excluded as THREAD rows in the dashboard sidebar (you don't chat with the
// heartbeat or the coordinator), but messages involving them still count toward
// the human/agent peer they are paired with (so a thread's count matches what
// getAgentConversation returns when you open it).
export const CHAT_SYSTEM_AGENTS = ['heartbeat', 'telegram-coordinator', 'channel-coordinator', 'system'] as const

const AGENT_MESSAGE_LIMIT_CAP = 200

// The actual last-N messages for ONE agent, filtered in SQL (NOT global-last-N
// then JS-filter -- that starved rarely-active agents' threads, dashboard bug
// 2026-06-03). `beforeId` pages older: pass the oldest id you already have to
// fetch the next-older batch (scroll-up pagination). Newest-first.
export function getAgentConversation(agent: string, limit = 50, beforeId?: number): AgentMessage[] {
  const cap = Math.min(Math.max(1, Math.floor(limit) || 1), AGENT_MESSAGE_LIMIT_CAP)
  if (beforeId !== undefined && Number.isFinite(beforeId)) {
    return db.prepare(
      'SELECT * FROM agent_messages WHERE (from_agent = ? OR to_agent = ?) AND id < ? ORDER BY created_at DESC, id DESC LIMIT ?'
    ).all(agent, agent, beforeId, cap) as AgentMessage[]
  }
  return db.prepare(
    'SELECT * FROM agent_messages WHERE (from_agent = ? OR to_agent = ?) ORDER BY created_at DESC, id DESC LIMIT ?'
  ).all(agent, agent, cap) as AgentMessage[]
}

export interface AgentThread {
  agent: string
  count: number
  lastMessage: AgentMessage | null
}

// One row per distinct conversation peer (from_agent OR to_agent), excluding
// CHAT_SYSTEM_AGENTS, each with its total message count and its most-recent
// message. Drives the dashboard sidebar. Recency is computed per-peer (max
// created_at) so a rarely-active peer's last message is never hidden behind the
// global recency window (the bug the JS-filter path had). Sorted newest-first.
//
// `scopeToAgent` (Cybersec NO-GO F1, card debba303): an agent-key caller must see
// only ITS OWN peers and ITS OWN last message with each peer -- not the fleet-wide
// list with every peer's globally-last message, which can belong to a conversation
// the caller was never part of. When set, both the peer set and each peer's count/
// lastMessage are restricted to rows where scopeToAgent is one of the two parties.
// Omitted (dashboard/session callers): unchanged fleet-wide behavior.
export function getAgentConversationThreads(scopeToAgent?: string): AgentThread[] {
  const system = new Set<string>(CHAT_SYSTEM_AGENTS)

  if (scopeToAgent) {
    const parties = db.prepare(`
      SELECT DISTINCT CASE WHEN from_agent = ? THEN to_agent ELSE from_agent END AS agent
      FROM agent_messages
      WHERE from_agent = ? OR to_agent = ?
    `).all(scopeToAgent, scopeToAgent, scopeToAgent) as { agent: string }[]

    const countStmt = db.prepare(`
      SELECT COUNT(*) AS count FROM agent_messages
      WHERE (from_agent = ? AND to_agent = ?) OR (from_agent = ? AND to_agent = ?)
    `)
    const lastStmt = db.prepare(`
      SELECT * FROM agent_messages
      WHERE (from_agent = ? AND to_agent = ?) OR (from_agent = ? AND to_agent = ?)
      ORDER BY created_at DESC, id DESC LIMIT 1
    `)

    const threads: AgentThread[] = []
    for (const p of parties) {
      if (!p.agent || p.agent === scopeToAgent || system.has(p.agent)) continue
      const count = (countStmt.get(scopeToAgent, p.agent, p.agent, scopeToAgent) as { count: number }).count
      const lastMessage = (lastStmt.get(scopeToAgent, p.agent, p.agent, scopeToAgent) as AgentMessage | undefined) ?? null
      threads.push({ agent: p.agent, count, lastMessage })
    }
    threads.sort((a, b) => {
      const ca = a.lastMessage?.created_at ?? 0
      const cb = b.lastMessage?.created_at ?? 0
      if (cb !== ca) return cb - ca
      return (b.lastMessage?.id ?? 0) - (a.lastMessage?.id ?? 0)
    })
    return threads
  }

  const parties = db.prepare(`
    WITH parties AS (
      SELECT from_agent AS agent FROM agent_messages
      UNION
      SELECT to_agent AS agent FROM agent_messages
    )
    SELECT p.agent AS agent,
      (SELECT COUNT(*) FROM agent_messages m WHERE m.from_agent = p.agent OR m.to_agent = p.agent) AS count
    FROM parties p
  `).all() as { agent: string; count: number }[]

  const lastStmt = db.prepare(
    'SELECT * FROM agent_messages WHERE from_agent = ? OR to_agent = ? ORDER BY created_at DESC, id DESC LIMIT 1'
  )

  const threads: AgentThread[] = []
  for (const p of parties) {
    if (!p.agent || system.has(p.agent)) continue
    const lastMessage = (lastStmt.get(p.agent, p.agent) as AgentMessage | undefined) ?? null
    threads.push({ agent: p.agent, count: p.count, lastMessage })
  }
  threads.sort((a, b) => {
    const ca = a.lastMessage?.created_at ?? 0
    const cb = b.lastMessage?.created_at ?? 0
    if (cb !== ca) return cb - ca
    return (b.lastMessage?.id ?? 0) - (a.lastMessage?.id ?? 0) // tiebreak: newest id first
  })
  return threads
}

// --- Task Run History ---

export interface TaskRunEntry { name: string; agent: string; ts: number; status: string }

export interface TaskRunHistoryEntry {
  ts: number
  status: string
  tokens_est: number | null
  // Completion bookkeeping (2026-08-26). null = the run was never closed:
  // either it is still in flight, or it predates this migration. The UI must
  // render that as 'unknown', NOT as 'still running' -- the two are different
  // claims and conflating them is how a finished task kept looking stuck.
  completed_at: number | null
  outcome: string | null
  // Delivery integrity (PROMPTCSONK923): what the transcript shows arrived.
  // null = not verified -- NOT 'intact'.
  delivery: string | null
  duration_ms: number | null
}

const TASK_RUN_TTL_MS = 30 * 24 * 60 * 60 * 1000

// Dispatch statuses that open a run (closed later by markTaskRunCompleted or
// reconcileOpenTaskRuns). Must match reconcileOpenTaskRuns' own filter.
// 'fired_busy' (AUDITBORITEKVESZ918) belongs here with the other two: it is a
// DELIVERED run whose prompt went into a busy pane, so it is open until the
// watchdog sweep closes it. Left out, appendTaskRun would stamp completed_at at
// injection time and a run that has not even started would read as finished --
// and the authentication path that proves a wrapper-less prompt really came from
// the scheduler (see docs + the boritek-nelkuli skill) looks for an OPEN run.
export const OPEN_TASK_RUN_STATUSES: ReadonlySet<string> = new Set(['fired', 'fired_late', 'fired_busy'])

// HBFABRIC1003 gap guard: did a heartbeat digest (first line "## Heartbeat ")
// from `fromAgent` reach `toAgent` at or after `sinceMs`? created_at is seconds.
export function hasHeartbeatDigestSince(fromAgent: string, toAgent: string, sinceMs: number): boolean {
  const row = db.prepare(
    "SELECT 1 FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND created_at >= ? AND substr(content, 1, 13) = '## Heartbeat ' LIMIT 1",
  ).get(fromAgent, toAgent, Math.floor(sinceMs / 1000))
  return row !== undefined
}

// HBFABRIC1003 gap guard: has a message starting with `prefix` already been
// queued from `fromAgent` to `toAgent`? Keeps the one-note-per-slot rule across
// a dashboard restart (the in-memory state would not).
export function hasAgentMessageStartingWith(fromAgent: string, toAgent: string, prefix: string): boolean {
  const row = db.prepare(
    'SELECT 1 FROM agent_messages WHERE from_agent = ? AND to_agent = ? AND substr(content, 1, ?) = ? LIMIT 1',
  ).get(fromAgent, toAgent, prefix.length, prefix)
  return row !== undefined
}

/**
 * Record that a run was dispatched. Returns the row id so the caller can close
 * the run later with markTaskRunCompleted -- without it there is no way to
 * attach an ending to a beginning, which is why completions were never written.
 */
export function appendTaskRun(name: string, agent: string, status = 'fired'): number {
  const now = Date.now()
  // Only a dispatch opens a run the watchdog will later close. Every other
  // status (lost, lost-giveup, skipped, missed, error, ...) is a terminal marker
  // with nothing to wait for, so it is closed at insert. Left NULL, each of them
  // read as "still running" to any open-run query, for ever: 1127 'lost' rows on
  // the reference install, the oldest 13 days, none ever closed (SCHEDLOST915).
  const completedAt = OPEN_TASK_RUN_STATUSES.has(status) ? null : now
  const info = db.prepare('INSERT INTO task_runs (name, agent, ts, status, completed_at) VALUES (?, ?, ?, ?, ?)').run(name, agent, now, status, completedAt)
  // Opportunistic TTL prune: cheap indexed DELETE, keeps the table bounded.
  db.prepare('DELETE FROM task_runs WHERE ts < ?').run(now - TASK_RUN_TTL_MS)
  return Number(info.lastInsertRowid)
}

/** How a run ENDED. Distinct from `status`, which is how it was dispatched. */
export type TaskRunOutcome = 'done' | 'abandoned' | 'lost' | 'interrupted'

/**
 * Close a run. Idempotent by design: the WHERE clause refuses to overwrite an
 * already-closed row, so a duplicate sweep (or a reconcile racing a live sweep)
 * cannot turn a 'done' into an 'abandoned'. First writer wins.
 */
/**
 * Record the delivery-integrity verdict of a run (PROMPTCSONK923). Written
 * once: a later sweep cannot overwrite the first observation. Returns true
 * when the row was updated.
 */
export function setTaskRunDelivery(runId: number, verdict: string): boolean {
  const info = db.prepare(
    'UPDATE task_runs SET delivery = ? WHERE id = ? AND delivery IS NULL'
  ).run(verdict, runId)
  return info.changes > 0
}

export function markTaskRunCompleted(runId: number, outcome: TaskRunOutcome, completedAt = Date.now()): boolean {
  const info = db.prepare(
    'UPDATE task_runs SET completed_at = ?, outcome = ? WHERE id = ? AND completed_at IS NULL'
  ).run(completedAt, outcome, runId)
  return info.changes > 0
}

/**
 * Close EVERY run that a restart orphaned (SCHEDSORZAR923).
 *
 * The watchdog's in-flight map lives in memory, so a dashboard restart loses
 * every open run it was tracking. Nothing else can ever close those rows: the
 * sweep that closes rows only walks the map. Until 2026-09-23 this reconcile
 * closed only rows OLDER than the tracking ceiling (6 h), so a run that was
 * minutes old at the restart stayed open for ever and fed the stuck-run alert
 * for hours (measured: hermes-soak-orszem 08:34:48, 8 minutes old at the
 * 08:43:12 restart, still open 4 hours later). Age is not a criterion: the map
 * is gone for ALL of them.
 *
 * The close stamp is completed_at = ts, a zero duration, on purpose. A "now"
 * stamp LOOKS like a measurement and lies: the 2026-09-10 sweep produced
 * 14-16 day "durations" that way and a threshold was later derived from them.
 * A zero duration is obviously not a measurement, and outcome 'interrupted'
 * says why: we genuinely do not know whether the run finished. Duration
 * statistics filter on outcome = 'done' and never see these rows.
 */
export function reconcileOpenTaskRuns(now = Date.now()): number {
  const info = db.prepare(
    // 'fired_busy' (AUDITBORITEKVESZ918) is an open dispatch status like the
    // other two, so the reconcile must be able to close it.
    `UPDATE task_runs SET completed_at = ts, outcome = 'interrupted'
     WHERE completed_at IS NULL AND ts <= ? AND status IN ('fired', 'fired_late', 'fired_busy')`
  ).run(now)
  return info.changes
}

/** Is there a scheduled-task run for this agent that has not been closed yet (card f419bdae)? */
export function hasOpenTaskRun(agent: string): boolean {
  const row = db.prepare('SELECT 1 FROM task_runs WHERE agent = ? AND completed_at IS NULL LIMIT 1').get(agent)
  return row !== undefined
}

/**
 * Median wall-clock duration of the recent COMPLETED runs of a task, in ms.
 * Returns null until there is enough history to be meaningful.
 *
 * This is what turns the stuck-task alert from a bare threshold into a
 * judgement the operator can make: "running 5 min, typically finishes in 40 s"
 * says something; "running 5 min" alone does not.
 */
/** The dispatch status of one task_runs row ('fired' | 'fired_late' | 'fired_busy' | ...), or null. */
export function getTaskRunStatus(runId: number): string | null {
  const row = db.prepare('SELECT status FROM task_runs WHERE id = ?').get(runId) as { status: string } | undefined
  return row?.status ?? null
}

export function getTaskRunMedianDurationMs(name: string, minSamples = 5, limit = 50): number | null {
  const rows = db.prepare(
    `SELECT (completed_at - ts) AS d FROM task_runs
     WHERE name = ? AND outcome = 'done' AND completed_at IS NOT NULL
     ORDER BY ts DESC LIMIT ?`
  ).all(name, limit) as { d: number }[]
  const ds = rows.map(r => r.d).filter(d => Number.isFinite(d) && d >= 0).sort((a, b) => a - b)
  if (ds.length < minSamples) return null
  const mid = Math.floor(ds.length / 2)
  return ds.length % 2 === 0 ? Math.round((ds[mid - 1] + ds[mid]) / 2) : ds[mid]
}

export function listTaskRunHistory(name: string, limit: number): TaskRunHistoryEntry[] {
  const rows = db.prepare(
    'SELECT ts, status, agent, completed_at, outcome, delivery FROM task_runs WHERE name = ? ORDER BY ts DESC LIMIT ?'
  ).all(name, limit) as { ts: number; status: string; agent: string; completed_at: number | null; outcome: string | null; delivery: string | null }[]

  // token_usage.timestamp is in seconds; task_runs.ts is in ms -- divide by 1000
  const tokenStmt = db.prepare(
    `SELECT COALESCE(SUM(input_tokens + output_tokens + cache_read_tokens), 0) as total
     FROM token_usage WHERE agent = ? AND timestamp >= ? AND timestamp < ?`
  )

  // Rows are DESC (newest first). For each run, approximate token usage as
  // the sum for that agent in the window [ts, next_newer_ts) capped at 1 hour.
  return rows.map((row, i) => {
    const newerTs = i > 0 ? rows[i - 1].ts : undefined
    const windowEnd = newerTs !== undefined ? Math.min(row.ts + 3600000, newerTs) : row.ts + 3600000
    const tokenRow = tokenStmt.get(row.agent, Math.floor(row.ts / 1000), Math.floor(windowEnd / 1000)) as { total: number }
    const completedAt = row.completed_at ?? null
    return {
      ts: row.ts,
      status: row.status,
      tokens_est: tokenRow.total > 0 ? tokenRow.total : null,
      completed_at: completedAt,
      outcome: row.outcome ?? null,
      delivery: row.delivery ?? null,
      duration_ms: completedAt != null ? completedAt - row.ts : null,
    }
  })
}

export function countTaskRunsBetween(fromTs: number, toTs?: number): number {
  if (toTs === undefined) {
    const row = db.prepare('SELECT COUNT(*) as c FROM task_runs WHERE ts >= ?').get(fromTs) as { c: number }
    return row.c
  }
  const row = db.prepare('SELECT COUNT(*) as c FROM task_runs WHERE ts >= ? AND ts < ?').get(fromTs, toTs) as { c: number }
  return row.c
}

export function getAgentMessage(id: number): AgentMessage | undefined {
  return db.prepare('SELECT * FROM agent_messages WHERE id = ?').get(id) as AgentMessage | undefined
}

export function getActiveScheduledTaskCount(): { count: number; nextRun: number | null } {
  const row = db
    .prepare("SELECT COUNT(*) as count, MIN(next_run) as next_run FROM scheduled_tasks WHERE status = 'active'")
    .get() as { count: number; next_run: number | null }
  return { count: row.count, nextRun: row.next_run }
}

// --- Pending scheduled-task retries ------------------------------------

export interface PendingTaskRetryRow {
  id: number
  task_name: string
  agent_name: string
  first_attempt: number
  last_attempt: number
  attempt_count: number
  last_reason: string | null
  alert_sent_at: number | null
  owner_alert_sent_at: number | null
}

/**
 * Insert a busy-skipped scheduled task into the retry queue if and only if
 * no row exists for the (task_name, agent_name) pair. Returns true on
 * insert, false if a row already existed. Used for the first "busy" hit
 * from the cron loop.
 */
export function insertPendingTaskRetryIfNew(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): boolean {
  return db.prepare(`
    INSERT OR IGNORE INTO pending_task_retries
      (task_name, agent_name, first_attempt, last_attempt, attempt_count, last_reason)
    VALUES (?, ?, ?, ?, 1, ?)
  `).run(taskName, agentName, now, now, reason).changes > 0
}

/**
 * Update an existing retry row's last_attempt / attempt_count / last_reason.
 * Returns true if a row was updated, false if none existed (e.g. the
 * operator cancelled the row between a tick loading it and this call).
 * Used from the retry loop so a cancelled row isn't silently re-created.
 */
export function updatePendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): boolean {
  return db.prepare(`
    UPDATE pending_task_retries
       SET last_attempt = ?,
           attempt_count = attempt_count + 1,
           last_reason = ?
     WHERE task_name = ? AND agent_name = ?
  `).run(now, reason, taskName, agentName).changes > 0
}

/** Back-compat shim used by tests written against the original upsert
 * semantics. Internal code should use the explicit insert-if-new /
 * update-if-exists pair above. */
export function upsertPendingTaskRetry(
  taskName: string,
  agentName: string,
  now: number,
  reason: string,
): void {
  if (!updatePendingTaskRetry(taskName, agentName, now, reason)) {
    insertPendingTaskRetryIfNew(taskName, agentName, now, reason)
  }
}

/** Clear the alert timestamp so the next tick is free to re-alert. Used
 * when a Telegram send failed after we stamped the row optimistically. */
export function clearPendingTaskRetryAlert(taskName: string, agentName: string): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET alert_sent_at = NULL WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

export function listPendingTaskRetries(): PendingTaskRetryRow[] {
  return db
    .prepare('SELECT * FROM pending_task_retries ORDER BY first_attempt ASC')
    .all() as PendingTaskRetryRow[]
}

export function getPendingTaskRetry(taskName: string, agentName: string): PendingTaskRetryRow | undefined {
  return db
    .prepare('SELECT * FROM pending_task_retries WHERE task_name = ? AND agent_name = ?')
    .get(taskName, agentName) as PendingTaskRetryRow | undefined
}

export function deletePendingTaskRetry(taskName: string, agentName: string): boolean {
  return db
    .prepare('DELETE FROM pending_task_retries WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

export function deletePendingTaskRetryById(id: number): boolean {
  return db
    .prepare('DELETE FROM pending_task_retries WHERE id = ?')
    .run(id).changes > 0
}

// fe6668aa F-2/R-1 (CYBERSEC GO 42984 / CYBERED GO 42985 comment 42986): the cancel-by-id route
// needs the row's agent_name to check ownership BEFORE deleting it.
export function getPendingTaskRetryById(id: number): PendingTaskRetryRow | undefined {
  return db
    .prepare('SELECT * FROM pending_task_retries WHERE id = ?')
    .get(id) as PendingTaskRetryRow | undefined
}

export function markPendingTaskRetryAlert(taskName: string, agentName: string, ts: number): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET alert_sent_at = ? WHERE task_name = ? AND agent_name = ? AND alert_sent_at IS NULL')
    .run(ts, taskName, agentName).changes > 0
}

/** Stage-2 (direct-to-owner) mirror of markPendingTaskRetryAlert / clearPendingTaskRetryAlert. */
export function markPendingTaskRetryOwnerAlert(taskName: string, agentName: string, ts: number): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET owner_alert_sent_at = ? WHERE task_name = ? AND agent_name = ? AND owner_alert_sent_at IS NULL')
    .run(ts, taskName, agentName).changes > 0
}

export function clearPendingTaskRetryOwnerAlert(taskName: string, agentName: string): boolean {
  return db
    .prepare('UPDATE pending_task_retries SET owner_alert_sent_at = NULL WHERE task_name = ? AND agent_name = ?')
    .run(taskName, agentName).changes > 0
}

// --- Vector Search (Ollama, model + endpoint configurable) ---
// The model and endpoint come from config (EMBED_MODEL / EMBED_URL /
// EMBED_DIMS) instead of a hardcoded literal; see the rationale block in
// config.ts. Defaults reproduce the previous behaviour exactly.

// SILENTOLLAMA926 (card 035e46d0): on 2026-09-24/25 Ollama was not installed at
// all on this host, every embedding call failed, and the ONLY trace was a
// debug-level line nobody reads by default: backfillEmbeddings() returned 0
// two nights running and the memory search silently degraded to FTS-only.
// The first failure of an outage is now a WARN (naming the URL and model, so
// the operator can tell "not installed" from "wrong model"); repeats within
// the same outage stay at debug so a machine without Ollama does not fill
// the log; a success re-arms the warning for the next outage.
let embeddingBackendWarned = false

// Pure: which level the next embedding failure is logged at.
export function decideEmbeddingFailureLevel(alreadyWarned: boolean): 'warn' | 'debug' {
  return alreadyWarned ? 'debug' : 'warn'
}

// Pure: a backfill that had work and embedded NONE of it is the outage
// signature (every call failed), worth one WARN per run. Zero pending is the
// normal quiet case; a partial result means the backend answered.
export function backfillNeedsWarning(pending: number, embedded: number): boolean {
  return pending > 0 && embedded === 0
}

// The text set before a query or a stored memory when it is embedded
// (EMBED_QUERY_PREFIX / EMBED_DOCUMENT_PREFIX). Some models are trained with
// such task prefixes and retrieve worse without them. Empty = none, the
// behaviour before these settings existed. Read per call, like the floor.
// A literal \n in the value is a line break: the settings field is one line,
// and some prefixes (qwen3-embedding's) span two.
function embedPrefix(kind: 'query' | 'document'): string {
  try {
    return String(getEffectiveSettingValue(kind === 'query' ? 'EMBED_QUERY_PREFIX' : 'EMBED_DOCUMENT_PREFIX') ?? '')
      .replace(/\\n/g, '\n')
  } catch {
    return ''
  }
}

// Ollama's keep_alive for the embedding model (EMBED_KEEP_ALIVE). Empty = not
// sent, so Ollama's own default applies. A bare integer is sent as a number
// (seconds; negative keeps the model loaded), a duration such as "30m" as a
// string. Anything else (a value set outside the settings UI, past the registry
// check) is not sent: a keep_alive Ollama refuses would fail every embedding request.
export function parseEmbedKeepAlive(raw: string): string | number | undefined {
  const t = raw.trim()
  if (t === '') return undefined
  if (/^-?\d+$/.test(t)) return Number.isSafeInteger(Number(t)) ? Number(t) : undefined
  return /^-?(\d+(\.\d+)?(ns|us|µs|ms|s|m|h))+$/.test(t) ? t : undefined
}

function embedKeepAlive(): string | number | undefined {
  try { return parseEmbedKeepAlive(String(getEffectiveSettingValue('EMBED_KEEP_ALIVE') ?? '')) } catch { return undefined }
}

export async function generateEmbedding(text: string, kind: 'query' | 'document' = 'document'): Promise<number[] | null> {
  try {
    const keepAlive = embedKeepAlive()
    const resp = await fetch(`${EMBED_URL}/api/embeddings`, {
      method: 'POST',
      headers: { 'Content-Type': 'application/json' },
      body: JSON.stringify({
        model: EMBED_MODEL,
        prompt: embedPrefix(kind) + text.slice(0, 2000),
        ...(keepAlive !== undefined ? { keep_alive: keepAlive } : {}),
      }),
      signal: AbortSignal.timeout(TOOL_TIMEOUTS['ollama-embedding']),
    })
    const data = await resp.json() as { embedding?: number[] }
    if (!data.embedding || data.embedding.length === 0) return null
    embeddingBackendWarned = false
    // Matryoshka truncation. Only ever CUT, never pad: slicing a vector that is
    // already shorter than EMBED_DIMS would silently store a dimension that
    // does not match what the model produces.
    return EMBED_DIMS > 0 && data.embedding.length > EMBED_DIMS
      ? data.embedding.slice(0, EMBED_DIMS)
      : data.embedding
  } catch (err) {
    // First failure of an outage: WARN once (see SILENTOLLAMA926 above). Later
    // failures: debug, so a host without Ollama does not spam default INFO
    // logs while "why does hybrid search only return FTS results?" stays
    // diagnosable.
    const level = decideEmbeddingFailureLevel(embeddingBackendWarned)
    embeddingBackendWarned = true
    logger[level](
      { err: (err as Error)?.message ?? String(err), embedUrl: EMBED_URL, embedModel: EMBED_MODEL },
      level === 'warn'
        ? 'Embedding generation failed -- embedding backend unreachable or model missing (Ollama not installed/running at EMBED_URL?). Memory search runs FTS-only until it recovers; further failures are logged at debug.'
        : 'Embedding generation failed (backend still unavailable)',
    )
    return null
  }
}

export function cosineSimilarity(a: number[], b: number[]): number {
  let dotProduct = 0, normA = 0, normB = 0
  for (let i = 0; i < a.length; i++) {
    dotProduct += a[i] * b[i]
    normA += a[i] * a[i]
    normB += b[i] * b[i]
  }
  return dotProduct / (Math.sqrt(normA) * Math.sqrt(normB))
}

/**
 * The vector branch's floor.
 *
 * Without one the branch always answers with its top-N, however unrelated:
 * measured on the live store, 2026-09-23, hybrid `q=zebra` returned 5 rows, all
 * vector-only. An ABSOLUTE cosine floor cannot fix that on nomic-embed-text,
 * because the model's scores sit on a query-dependent plateau. Calibrated on the
 * live store (135 embedded rows, read-only) with 26 real queries and 29 nonsense
 * ones:
 *
 *   nonsense top-1 cosine   0.382 .. 0.704   ("zebra" 0.443,
 *                                              "XYZZY-NINCS-ILYEN-KIFEJEZES-2026" 0.704)
 *   real target cosine      0.451 .. 0.788   ("who signs outgoing email" 0.509)
 *
 * The ranges overlap, so no absolute value separates them. What does is the
 * height ABOVE the plateau, measured against the query's median similarity to
 * the corpus:
 *
 *   nonsense top-1 minus median   0.042 .. 0.096
 *   real target minus median      -0.024 .. 0.296  (15 of 26 at >= 0.104)
 *
 * A margin of 0.10 leaves 0 of 29 nonsense queries with any vector hit and keeps
 * 15 of 26 real targets. Of the 11 it loses, 10 were ranked 2nd to 70th by the
 * vector branch already; the one rank-1 loss sat at 0.077, inside the nonsense
 * band, where no margin can keep it without letting the nonsense back in.
 *
 * Below VECTOR_BASELINE_MIN_ROWS scored rows a median describes nothing, so a
 * small corpus falls back to an absolute floor just above the highest nonsense
 * top-1 measured (0.704). That is conservative: on a small store a vector-only
 * hit has to be a near-duplicate. Lexical hits are never subject to either.
 * The row count is the number of rows scored for THIS query, i.e. after the
 * agent and category filter, so a small tier (e.g. hot) on a large store also
 * takes the absolute floor. That is intended: the median is computed over the
 * same filtered rows, and on a handful of rows it describes nothing either.
 *
 * The three values below are the DEFAULTS. They were calibrated on one store
 * and one embedding model (nomic-embed-text), and EMBED_MODEL is a setting, so
 * each one can be overridden (config-overrides.json > .env > default):
 * MEMORY_VECTOR_MIN_MARGIN, MEMORY_VECTOR_BASELINE_MIN_ROWS and
 * MEMORY_VECTOR_SMALL_CORPUS_MIN_SIMILARITY. An unset, unparsable or
 * out-of-range value falls back to the default.
 */
export const VECTOR_MIN_MARGIN = 0.10
export const VECTOR_BASELINE_MIN_ROWS = 10
export const VECTOR_SMALL_CORPUS_MIN_SIMILARITY = 0.72

export interface VectorFloorParams {
  minMargin: number
  baselineMinRows: number
  smallCorpusMinSimilarity: number
}

function numericSetting(key: string, fallback: number, valid: (n: number) => boolean): number {
  try {
    const raw = String(getEffectiveSettingValue(key) ?? '').trim()
    if (raw === '') return fallback
    const n = Number(raw)
    return Number.isFinite(n) && valid(n) ? n : fallback
  } catch {
    return fallback
  }
}

/** The floor's thresholds as configured right now (read per search, no restart needed). */
export function vectorFloorParams(): VectorFloorParams {
  return {
    minMargin: numericSetting('MEMORY_VECTOR_MIN_MARGIN', VECTOR_MIN_MARGIN, (n) => n >= 0 && n <= 1),
    baselineMinRows: numericSetting('MEMORY_VECTOR_BASELINE_MIN_ROWS', VECTOR_BASELINE_MIN_ROWS, (n) => Number.isInteger(n) && n >= 1),
    smallCorpusMinSimilarity: numericSetting('MEMORY_VECTOR_SMALL_CORPUS_MIN_SIMILARITY', VECTOR_SMALL_CORPUS_MIN_SIMILARITY, (n) => n >= 0 && n <= 1),
  }
}

export function vectorSimilarityFloor(scores: number[], params: VectorFloorParams = vectorFloorParams()): number {
  if (scores.length < params.baselineMinRows) return params.smallCorpusMinSimilarity
  const sorted = [...scores].sort((a, b) => a - b)
  const mid = Math.floor(sorted.length / 2)
  const median = sorted.length % 2 ? sorted[mid] : (sorted[mid - 1] + sorted[mid]) / 2
  return median + params.minMargin
}

interface VectorHit {
  memory: Memory
  similarity: number
}

function vectorSearch(
  agentId: string,
  queryEmbedding: number[],
  limit: number = 10,
  category?: string,
  // Card 84dcc5d4: true restricts the branch to rows whose written_by_agent_key matches
  // agentId -- i.e. rows an AUTHENTICATED per-agent key wrote, not merely rows claiming this
  // agent_id in the body.
  selfAuthenticatedOnly = false,
  range?: TsRange,
): { hits: VectorHit[]; floor: number } {
  // Same push-down as searchAgentMemories: this branch scores EVERY embedded
  // row in JS, so filtering in SQL is both correct and strictly less work.
  // Same WHERE as the full-row read it replaces, but only the id and the
  // vector's byte length: the vectors come from embeddingCache.
  //
  // Koteg 24 (card 57044a66): combined with this fork's own shape filter (card 3bcc1242, it used
  // to be FTS-only, which let tool-log-shaped rows back in through this branch alone) and the
  // self-authenticated-only scoping (card 84dcc5d4) -- both apply to the lean id+length candidate
  // query exactly as they did to the full-row one it replaces, since they gate WHICH rows are
  // even candidates, not which columns come back.
  // Koteg 25: the date window (card f90928e3, tsClause) joins the same candidate query -- it
  // narrows WHICH rows are candidates too, so the similarity floor below is computed over the
  // windowed rows, same reasoning as the shape filter and self-auth scoping already here.
  // A vector from another model with the same dimension cannot be told apart by length, so the
  // model name is also a filter. The migration stamps the vectors it finds; a NULL row was
  // written later by a build from before the column and keeps the length check.
  const shapeFilter = excludeToolLogShapeSql()
  const selfAuth = selfAuthenticatedSql(selfAuthenticatedOnly)
  const selfAuthParams = selfAuthenticatedOnly ? [agentId] : []
  const dt = tsClause('created_at', range)
  const cands = (category
    ? db.prepare(
        `SELECT id, octet_length(embedding) AS elen FROM memories m WHERE embedding IS NOT NULL AND (embedding_model IS NULL OR embedding_model = ?) AND (agent_id = ? OR category = 'shared') AND category = ? AND retracted_at IS NULL AND (${shapeFilter.sql})${selfAuth.sql}${dt.sql}`
      ).all(embedIdentity(), agentId, category, ...shapeFilter.params, ...selfAuthParams, ...dt.params)
    : db.prepare(
        `SELECT id, octet_length(embedding) AS elen FROM memories m WHERE embedding IS NOT NULL AND (embedding_model IS NULL OR embedding_model = ?) AND (agent_id = ? OR category = 'shared') AND retracted_at IS NULL AND (${shapeFilter.sql})${selfAuth.sql}${dt.sql}`
      ).all(embedIdentity(), agentId, ...shapeFilter.params, ...selfAuthParams, ...dt.params)) as { id: number; elen: number }[]

  // Parse only what is new or changed since the last call.
  let getVec: Database.Statement | null = null
  const live: { id: number; entry: CachedEmbedding }[] = []
  for (const c of cands) {
    let entry = embeddingCache.get(c.id)
    if (!entry || entry.len !== c.elen) {
      getVec ??= db.prepare('SELECT embedding, octet_length(embedding) AS elen FROM memories WHERE id = ?')
      const r = getVec.get(c.id) as { embedding: string | null; elen: number } | undefined
      if (!r || r.embedding == null) { embeddingCache.delete(c.id); continue }
      // A vector that does not parse keeps its former treatment: scored 0, not dropped.
      let vec: Float64Array | null = null
      let parsed: unknown = undefined
      let failed = false
      let normSq = 0
      try { parsed = JSON.parse(r.embedding) } catch { failed = true }
      if (!failed && Array.isArray(parsed) && parsed.every(x => typeof x === 'number')) {
        vec = Float64Array.from(parsed as number[])
        for (let i = 0; i < vec.length; i++) normSq += vec[i] * vec[i]
        parsed = undefined
      }
      entry = { len: r.elen, vec, parsed, failed, normSq }
      // The bound holds at every insert, not only between calls.
      if (embeddingCache.size >= EMBEDDING_CACHE_MAX) embeddingCache.clear()
      embeddingCache.set(c.id, entry)
    }
    live.push({ id: c.id, entry })
  }

  // A vector written by a DIFFERENT model has a different length, and the
  // cosine loop walks the QUERY's length: the missing entries read as undefined
  // and the score comes back NaN. NaN compares false against everything, so it
  // neither sorts to the top nor raises -- the search quietly returns junk.
  // Drop the mismatches instead, so a half-migrated table degrades to "fewer
  // results" rather than "wrong results". The score is cosineSimilarity's,
  // bit for bit: each sum is accumulated in index order, as there.
  let normQ = 0
  for (let i = 0; i < queryEmbedding.length; i++) normQ += queryEmbedding[i] * queryEmbedding[i]
  const scored = live.flatMap(({ id, entry }): { id: number; similarity: number }[] => {
    if (entry.vec === null) {
      // Anything but an array of numbers (never written by this code): the old
      // per-row code verbatim, so its result, including a throw scored 0, is unchanged.
      if (entry.failed) return [{ id, similarity: 0 }]
      try {
        const emb = entry.parsed as number[]
        if (emb.length !== queryEmbedding.length) return []
        return [{ id, similarity: cosineSimilarity(queryEmbedding, emb) }]
      } catch {
        return [{ id, similarity: 0 }]
      }
    }
    if (entry.vec.length !== queryEmbedding.length) return []
    let dot = 0
    for (let i = 0; i < queryEmbedding.length; i++) dot += queryEmbedding[i] * entry.vec[i]
    return [{ id, similarity: dot / (Math.sqrt(normQ) * Math.sqrt(entry.normSq)) }]
  })

  // The floor comes from EVERY scored row, before the cut to `limit`: the
  // plateau is a property of the corpus, not of the top of the list.
  const floor = vectorSimilarityFloor(scored.map(s => s.similarity))
  scored.sort((a, b) => b.similarity - a.similarity)
  const top = scored.slice(0, limit)
  if (top.length === 0) return { hits: [], floor }
  // Full rows only for the hits, one primary-key read each (no parameter list that
  // grows with `limit`); a row deleted between the two reads is skipped.
  const getRow = db.prepare('SELECT * FROM memories WHERE id = ?')
  const hits: VectorHit[] = []
  for (const t of top) {
    const memory = getRow.get(t.id) as Memory | undefined
    if (memory) hits.push({ memory, similarity: t.similarity })
  }
  return { hits, floor }
}

/**
 * What a hybrid search actually did. GH #1025: when the FTS branch returns
 * nothing, RRF does not return nothing -- the vector branch fills the whole
 * result list on its own, and the caller gets confident-looking rows with no
 * lexical support and no sign that half the search failed. The trace makes that
 * case observable instead of leaving the caller to infer it.
 */
export interface HybridSearchTrace {
  ftsHits: number
  /** Vector rows that entered the fusion: above the floor, or vouched for lexically. */
  vectorHits: number
  /** The FTS branch found nothing with AND and was retried with OR. */
  ftsRelaxed: boolean
  /** Every returned row came from the vector branch alone. */
  vectorOnly: boolean
  /** Vector-only rows dropped for scoring below the similarity floor. */
  vectorDropped?: number
}

/**
 * Per-row provenance on a hybrid answer, additive to Memory. The header labels
 * the answer as a whole; this labels each row, so a caller holding one row can still tell what vouched for it.
 */
export type HybridSearchHit = Memory & {
  match_kind: 'lexical' | 'vector' | 'lexical+vector'
  /** The fused RRF score the ranking used. */
  score: number
  /** Cosine similarity to the query, when the vector branch scored this row. */
  similarity?: number
}

export async function hybridSearch(
  agentId: string,
  query: string,
  limit: number = 10,
  trace?: HybridSearchTrace,
  category?: string,
  // Card 84dcc5d4: true restricts BOTH branches to rows whose written_by_agent_key matches
  // agentId -- i.e. rows an AUTHENTICATED per-agent key wrote, not merely rows claiming this
  // agent_id in the body. The session-start own-curated injection (the HIGH-severity consumer)
  // passes true; every other hybridSearch caller (plain dashboard/API search) omits it and is
  // unaffected.
  selfAuthenticatedOnly = false,
  range?: TsRange,
): Promise<HybridSearchHit[]> {
  const k = 60 // RRF constant
  // Per-branch weights (MEMORY_RRF_FTS_WEIGHT / MEMORY_RRF_VECTOR_WEIGHT), 1/1 by
  // default: equal fusion, as before. A model with good multilingual vectors can
  // do better with a lighter keyword branch, whose relaxed OR-matches otherwise
  // pull good vector hits down; that is a measurement per install, not a default.
  const wFts = numericSetting('MEMORY_RRF_FTS_WEIGHT', 1, (n) => n >= 0 && n <= 10)
  const wVec = numericSetting('MEMORY_RRF_VECTOR_WEIGHT', 1, (n) => n >= 0 && n <= 10)

  // FTS5 results
  const ftsTrace = { relaxed: false }
  // Relaxed on purpose, and unchanged by the strict default introduced for the
  // endpoint: the hybrid answer fuses two rankings and already reports which
  // branch produced it, so a loose lexical hit here is labelled, not silent.
  const ftsResults = searchAgentMemories(agentId, query, limit * 2, ftsTrace, true, category, selfAuthenticatedOnly, range)
  const ftsIds = new Set(ftsResults.map(m => m.id))

  // Vector results. A row below the floor survives only when the keyword
  // branch found it too: lexical support is evidence of its own. Its fusion
  // score is NOT the one it had before the floor existed: the vector rank below
  // is computed on the already filtered list, so a kept row moves up past the
  // dropped ones and its RRF term grows accordingly.
  const queryEmbedding = await generateEmbedding(query, 'query')
  const vec = queryEmbedding
    ? vectorSearch(agentId, queryEmbedding, limit * 2, category, selfAuthenticatedOnly, range)
    : { hits: [] as VectorHit[], floor: 0 }
  const vecResults = vec.hits.filter(h => h.similarity >= vec.floor || ftsIds.has(h.memory.id))
  const vectorDropped = vec.hits.length - vecResults.length

  if (trace) {
    trace.ftsHits = ftsResults.length
    trace.vectorHits = vecResults.length
    trace.ftsRelaxed = ftsTrace.relaxed
    trace.vectorOnly = ftsResults.length === 0 && vecResults.length > 0
    trace.vectorDropped = vectorDropped
  }
  if (ftsResults.length === 0 && vecResults.length > 0) {
    logger.warn(
      { agentId, query, vectorHits: vecResults.length },
      'hybrid search: the keyword branch found nothing, the answer comes from the vector branch alone',
    )
  }

  // Reciprocal Rank Fusion
  const scores: Map<number, number> = new Map()
  const byId: Map<number, Memory> = new Map()
  const similarityById: Map<number, number> = new Map()

  ftsResults.forEach((m, rank) => {
    scores.set(m.id, (scores.get(m.id) || 0) + wFts / (k + rank + 1))
    byId.set(m.id, m)
  })

  vecResults.forEach((h, rank) => {
    const m = h.memory
    scores.set(m.id, (scores.get(m.id) || 0) + wVec / (k + rank + 1))
    similarityById.set(m.id, h.similarity)
    byId.set(m.id, m)
  })

  const ranked = [...scores.entries()].sort((a, b) => b[1] - a[1])
  return ranked.slice(0, limit).map(([id, score]): HybridSearchHit => {
    const lexical = ftsIds.has(id)
    const similarity = similarityById.get(id)
    const vector = similarity !== undefined
    return {
      ...byId.get(id)!,
      match_kind: lexical && vector ? 'lexical+vector' : lexical ? 'lexical' : 'vector',
      score,
      ...(vector ? { similarity } : {}),
    }
  })
}

// What one backfill run did. BACKFILLZERO (card 370f34c0): the old bare
// number only counted successes, so "every call failed" and "nothing to do"
// both came back as 0 and the endpoint answered {ok:true,count:0} for both.
// `attempted` separates the two: attempted>0 && embedded===0 is the outage.
export interface BackfillResult {
  attempted: number
  embedded: number
  failed: number
}

export async function backfillEmbeddings(): Promise<BackfillResult> {
  const rows = db.prepare('SELECT id, content, keywords FROM memories WHERE (embedding IS NULL OR (embedding_model IS NOT NULL AND embedding_model != ?)) AND retracted_at IS NULL').all(embedIdentity()) as { id: number; content: string; keywords: string | null }[]
  let count = 0
  for (const row of rows) {
    const text = row.content + (row.keywords ? ' ' + row.keywords : '')
    const emb = await generateEmbedding(text)
    if (emb) {
      // The write only lands if the row still holds the text that was embedded; an
      // edit in between leaves the vector NULL for the next backfill round.
      const stored = db.prepare('UPDATE memories SET embedding = ?, embedding_model = ? WHERE id = ? AND content = ? AND keywords IS ?').run(JSON.stringify(emb), embedIdentity(), row.id, row.content, row.keywords).changes > 0
      forgetCachedEmbedding(row.id)
      if (stored) count++
    }
    // Small delay to not overwhelm Ollama
    await new Promise(r => setTimeout(r, 100))
  }
  if (backfillNeedsWarning(rows.length, count)) {
    // The 2026-09-24/25 signature: work pending, nothing embedded, no error
    // surfaced. One WARN per run names it.
    logger.warn(
      { pending: rows.length, embedUrl: EMBED_URL, embedModel: EMBED_MODEL },
      'Embedding backfill embedded 0 of the pending memories -- the embedding backend answered none of them (Ollama not installed/running, or EMBED_MODEL missing); the backlog stays until it does',
    )
  }
  return { attempted: rows.length, embedded: count, failed: rows.length - count }
}

// --- Pending Channel Requests ---

export interface PendingChannelRequest {
  id: number
  agent: string
  channel_id: string
  channel_name: string | null
  user_id: string | null
  requested_at: number
  status: 'pending' | 'approved' | 'denied'
}

export function upsertChannelRequest(agent: string, channelId: string, userId?: string): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sevenDaysAgo = now - 7 * 86400
  const existing = db.prepare(
    "SELECT id FROM pending_channel_requests WHERE agent = ? AND channel_id = ? AND (status = 'pending' OR (status = 'denied' AND COALESCE(resolved_at, requested_at) > ?))"
  ).get(agent, channelId, sevenDaysAgo)
  if (existing) return false
  db.prepare(
    'INSERT INTO pending_channel_requests (agent, channel_id, user_id, requested_at, status) VALUES (?, ?, ?, ?, ?)'
  ).run(agent, channelId, userId ?? null, now, 'pending')
  return true
}

export function listPendingChannelRequests(agent: string): PendingChannelRequest[] {
  return db.prepare(
    "SELECT * FROM pending_channel_requests WHERE agent = ? AND status = 'pending' ORDER BY requested_at DESC"
  ).all(agent) as PendingChannelRequest[]
}

export function updateChannelRequestStatus(id: number, status: 'approved' | 'denied'): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(
    'UPDATE pending_channel_requests SET status = ?, resolved_at = ? WHERE id = ? AND status = ?'
  ).run(status, now, id, 'pending').changes > 0
}

export function updateChannelRequestName(id: number, channelName: string): void {
  db.prepare('UPDATE pending_channel_requests SET channel_name = ? WHERE id = ?').run(channelName, id)
}


// --- Idea Box ---

export interface IdeaBoxRow {
  id: string
  title: string
  description: string | null
  category: string
  scope: 'munka' | 'szemelyes'
  status: 'new' | 'reviewed' | 'kanban' | 'rejected'
  source: string
  kanban_id: string | null
  impact: number | null
  effort: number | null
  created_at: number
  updated_at: number
}

export function listIdeas(opts?: { status?: string; category?: string; scope?: IdeaBoxRow['scope'] }): IdeaBoxRow[] {
  let q = 'SELECT * FROM idea_box WHERE 1=1'
  const params: string[] = []
  if (opts?.status) { q += ' AND status = ?'; params.push(opts.status) }
  if (opts?.category) { q += ' AND category = ?'; params.push(opts.category) }
  if (opts?.scope) { q += ' AND scope = ?'; params.push(opts.scope) }
  q += ' ORDER BY created_at DESC'
  return db.prepare(q).all(...params) as IdeaBoxRow[]
}

export function createIdea(idea: Omit<IdeaBoxRow, 'created_at' | 'updated_at'>): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO idea_box (id, title, description, category, scope, status, source, kanban_id, impact, effort, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(idea.id, idea.title, idea.description ?? null, idea.category, idea.scope, idea.status, idea.source, idea.kanban_id ?? null, idea.impact ?? null, idea.effort ?? null, now, now)
}

export function updateIdea(id: string, patch: Partial<Pick<IdeaBoxRow, 'title' | 'description' | 'category' | 'scope' | 'status' | 'kanban_id' | 'impact' | 'effort'>>): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sets: string[] = ['updated_at = ?']
  const params: unknown[] = [now]
  if (patch.title !== undefined) { sets.push('title = ?'); params.push(patch.title) }
  if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description) }
  if (patch.category !== undefined) { sets.push('category = ?'); params.push(patch.category) }
  if (patch.scope !== undefined) { sets.push('scope = ?'); params.push(patch.scope) }
  if (patch.status !== undefined) { sets.push('status = ?'); params.push(patch.status) }
  if (patch.kanban_id !== undefined) { sets.push('kanban_id = ?'); params.push(patch.kanban_id) }
  if (patch.impact !== undefined) { sets.push('impact = ?'); params.push(patch.impact) }
  if (patch.effort !== undefined) { sets.push('effort = ?'); params.push(patch.effort) }
  params.push(id)
  return db.prepare(`UPDATE idea_box SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
}

// The idea's attachments and comments go with it (no foreign keys hold them). Its idea_status_log rows stay: that
// table is an audit log, read by the audit page and pruned by AUDIT_LOG_RETENTION_DAYS, so it outlives the idea.
export function deleteIdea(id: string): boolean {
  const remove = db.transaction(() => {
    db.prepare('DELETE FROM idea_attachments WHERE idea_id = ?').run(id)
    db.prepare('DELETE FROM idea_comments WHERE idea_id = ?').run(id)
    return db.prepare('DELETE FROM idea_box WHERE id = ?').run(id).changes > 0
  })
  return remove()
}

export function listIdeaCategories(): string[] {
  return (db.prepare('SELECT DISTINCT category FROM idea_box ORDER BY category').all() as { category: string }[]).map(r => r.category)
}

// --- Team notes ---

export interface TeamNoteRow {
  id: string
  assignee: string
  content: string
  due_date: string | null
  created_at: number
  created_by: string
  deleted_at: number | null
  deleted_by: string | null
  delete_reason: string | null
}

/**
 * Active notes, due_date ascending with undated notes last, then oldest first.
 * `assignee` narrows to that assignee's lines plus the 'mindenki' (everyone)
 * lines. `includeDeletedSince` (unix s) also returns notes soft-deleted at or
 * after that moment.
 */
export function listTeamNotes(opts?: { assignee?: string; includeDeletedSince?: number }): TeamNoteRow[] {
  let q = 'SELECT * FROM team_notes WHERE '
  const params: unknown[] = []
  if (opts?.includeDeletedSince !== undefined) {
    q += '(deleted_at IS NULL OR deleted_at >= ?)'
    params.push(opts.includeDeletedSince)
  } else {
    q += 'deleted_at IS NULL'
  }
  // Case-insensitive: the API stores lower-case, but a row written before
  // that (or straight into the table) must not fall out of the filter.
  if (opts?.assignee) { q += " AND (lower(assignee) = lower(?) OR lower(assignee) = 'mindenki')"; params.push(opts.assignee) }
  q += ' ORDER BY (due_date IS NULL), due_date ASC, created_at ASC, rowid ASC'
  return db.prepare(q).all(...params) as TeamNoteRow[]
}

export function getTeamNote(id: string): TeamNoteRow | undefined {
  return db.prepare('SELECT * FROM team_notes WHERE id = ?').get(id) as TeamNoteRow | undefined
}

export function createTeamNote(note: Pick<TeamNoteRow, 'id' | 'assignee' | 'content' | 'due_date' | 'created_by'>): void {
  db.prepare(
    `INSERT INTO team_notes (id, assignee, content, due_date, created_at, created_by)
     VALUES (?, ?, ?, ?, ?, ?)`
  ).run(note.id, note.assignee, note.content, note.due_date ?? null, Math.floor(Date.now() / 1000), note.created_by)
}

/** Soft delete; returns false when missing or already deleted. */
export function softDeleteTeamNote(id: string, by: string, reason: string | null): boolean {
  return db.prepare(
    'UPDATE team_notes SET deleted_at = ?, deleted_by = ?, delete_reason = ? WHERE id = ? AND deleted_at IS NULL'
  ).run(Math.floor(Date.now() / 1000), by, reason, id).changes > 0
}

// --- Idea Comments ---

export interface IdeaComment {
  id: number
  idea_id: string
  author: string
  content: string
  created_at: number
}

export function getIdeaComments(ideaId: string): IdeaComment[] {
  return db.prepare('SELECT * FROM idea_comments WHERE idea_id = ? ORDER BY created_at ASC').all(ideaId) as IdeaComment[]
}

export function addIdeaComment(ideaId: string, author: string, content: string): IdeaComment {
  const now = Math.floor(Date.now() / 1000)
  const info = db.prepare(
    'INSERT INTO idea_comments (idea_id, author, content, created_at) VALUES (?, ?, ?, ?)'
  ).run(ideaId, author, content, now)
  db.prepare('UPDATE idea_box SET updated_at = ? WHERE id = ?').run(now, ideaId)
  return { id: Number(info.lastInsertRowid), idea_id: ideaId, author, content, created_at: now }
}

// --- Idea Attachments ---

export interface IdeaAttachmentRow {
  id: string
  idea_id: string
  filename: string
  stored_path: string
  mime: string
  size: number
  extracted_text: string | null
  created_at: number
}

export function listIdeaAttachments(ideaId: string): IdeaAttachmentRow[] {
  return db.prepare('SELECT * FROM idea_attachments WHERE idea_id = ? ORDER BY created_at ASC').all(ideaId) as IdeaAttachmentRow[]
}

export function getIdeaAttachment(id: string): IdeaAttachmentRow | undefined {
  return db.prepare('SELECT * FROM idea_attachments WHERE id = ?').get(id) as IdeaAttachmentRow | undefined
}

export function addIdeaAttachment(row: IdeaAttachmentRow): void {
  db.prepare(
    `INSERT INTO idea_attachments (id, idea_id, filename, stored_path, mime, size, extracted_text, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(row.id, row.idea_id, row.filename, row.stored_path, row.mime, row.size, row.extracted_text ?? null, row.created_at)
}

export function deleteIdeaAttachment(id: string): boolean {
  return db.prepare('DELETE FROM idea_attachments WHERE id = ?').run(id).changes > 0
}

// --- Idea Status Log ---

export interface IdeaStatusLogRow {
  id: number
  idea_id: string
  from_status: string | null
  to_status: string
  actor: string
  note: string | null
  created_at: number
}

export function logIdeaStatusChange(
  ideaId: string,
  fromStatus: string | null,
  toStatus: string,
  actor: string,
  note?: string,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO idea_status_log (idea_id, from_status, to_status, actor, note, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(ideaId, fromStatus ?? null, toStatus, actor, note ?? null, now)
}

export function getIdeaStatusLog(ideaId: string): IdeaStatusLogRow[] {
  return db.prepare('SELECT * FROM idea_status_log WHERE idea_id = ? ORDER BY created_at ASC').all(ideaId) as IdeaStatusLogRow[]
}

// Revert a promoted idea back to 'reviewed' when its kanban card is deleted or archived.
// Returns the idea id if a matching idea was found and reverted, null otherwise.
export function revertIdeaFromKanban(kanbanId: string): string | null {
  const idea = db.prepare("SELECT id, status FROM idea_box WHERE kanban_id = ? AND status = 'kanban'").get(kanbanId) as { id: string; status: string } | undefined
  if (!idea) return null
  const now = Math.floor(Date.now() / 1000)
  db.prepare("UPDATE idea_box SET status = 'reviewed', kanban_id = NULL, updated_at = ? WHERE id = ?").run(now, idea.id)
  logIdeaStatusChange(idea.id, 'kanban', 'reviewed', 'system', `Kanban card removed: ${kanbanId}`)
  return idea.id
}

// --- Tool Call Log ---

export function logToolCall(
  sessionId: string,
  toolName: string,
  inputSummary: string | null,
  success = true,
  agentId: string | null = null,
  traceId: string | null = null,
  durationMs: number | null = null,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO tool_call_log (session_id, tool_name, input_summary, success, created_at, agent_id, trace_id, duration_ms) VALUES (?, ?, ?, ?, ?, ?, ?, ?)',
  ).run(sessionId, toolName, inputSummary, success ? 1 : 0, now, agentId, traceId, durationMs)
}

export interface ToolCallLogRow {
  id: number
  session_id: string
  tool_name: string
  input_summary: string | null
  success: number
  created_at: number
  agent_id: string | null
  trace_id: string | null
  duration_ms: number | null
}

export interface WorkflowCandidate {
  session_id: string
  tool_calls: ToolCallLogRow[]
  start_ts: number
  end_ts: number
  duration_minutes: number
}

export function getRecentToolCalls(sinceSecs: number): ToolCallLogRow[] {
  const cutoff = Math.floor(Date.now() / 1000) - sinceSecs
  return db.prepare('SELECT * FROM tool_call_log WHERE created_at >= ? ORDER BY created_at ASC').all(cutoff) as ToolCallLogRow[]
}

// Per-agent tool-call telemetry for the status view, in ONE query.
//
// `total` distinguishes the two answers the view must never conflate: an agent
// missing from this map has NO telemetry (the hook is not registered for it),
// which is not the same as an agent that made zero calls since it started.
// `sinceWork` counts only the calls after the given per-agent start time.
export function getAgentToolActivity(
  windowSecs: number,
  workStartByAgent: Record<string, number | null> = {},
): Record<string, { total: number; sinceWork: number; lastAt: number }> {
  const cutoff = Math.floor(Date.now() / 1000) - windowSecs
  const rows = db.prepare(
    `SELECT agent_id, COUNT(*) AS total, MAX(created_at) AS last_at
     FROM tool_call_log
     WHERE created_at >= ? AND agent_id IS NOT NULL
     GROUP BY agent_id`
  ).all(cutoff) as { agent_id: string; total: number; last_at: number }[]

  const out: Record<string, { total: number; sinceWork: number; lastAt: number }> = {}
  const sinceStmt = db.prepare(
    'SELECT COUNT(*) AS n FROM tool_call_log WHERE agent_id = ? AND created_at >= ?'
  )
  for (const r of rows) {
    const start = workStartByAgent[r.agent_id]
    const sinceWork = start == null
      ? r.total
      : (sinceStmt.get(r.agent_id, Math.max(start, cutoff)) as { n: number }).n
    out[r.agent_id] = { total: r.total, sinceWork, lastAt: r.last_at }
  }
  return out
}

// Last inbound (task handed TO the agent) and last outbound (the agent itself
// reporting) per agent. delivered_at is the honest inbound stamp: a row exists
// from the moment it is queued, but it only reached the agent once delivered.
export function getAgentMessageActivity(): Record<string, {
  lastInboundAt: number | null
  lastOutboundAt: number | null
  lastInboundSubject: string | null
}> {
  const out: Record<string, { lastInboundAt: number | null; lastOutboundAt: number | null; lastInboundSubject: string | null }> = {}
  const ensure = (a: string) => (out[a] ??= { lastInboundAt: null, lastOutboundAt: null, lastInboundSubject: null })

  const inbound = db.prepare(
    `SELECT to_agent AS agent, MAX(delivered_at) AS at
     FROM agent_messages WHERE delivered_at IS NOT NULL GROUP BY to_agent`
  ).all() as { agent: string; at: number }[]
  for (const r of inbound) ensure(r.agent).lastInboundAt = r.at

  const outbound = db.prepare(
    `SELECT from_agent AS agent, MAX(created_at) AS at
     FROM agent_messages GROUP BY from_agent`
  ).all() as { agent: string; at: number }[]
  for (const r of outbound) ensure(r.agent).lastOutboundAt = r.at

  const subjectStmt = db.prepare(
    `SELECT content FROM agent_messages
     WHERE to_agent = ? AND delivered_at IS NOT NULL
     ORDER BY delivered_at DESC LIMIT 1`
  )
  for (const agent of Object.keys(out)) {
    if (out[agent].lastInboundAt === null) continue
    const row = subjectStmt.get(agent) as { content: string } | undefined
    if (row) out[agent].lastInboundSubject = row.content.split('\n')[0].slice(0, 120)
  }
  return out
}

// The card each agent currently has in_progress, with the moment it entered
// that status. enteredStatusAt comes from kanban_card_events and is null for
// cards whose transition predates the event log covering this path -- null, not
// a guess: updated_at moves on every edit and would silently misreport age.
export function getAgentCurrentCards(): Record<string, { id: string; title: string; enteredStatusAt: number | null }> {
  const cards = db.prepare(
    `SELECT id, title, assignee FROM kanban_cards
     WHERE status = 'in_progress' AND archived_at IS NULL AND assignee IS NOT NULL
     ORDER BY updated_at DESC`
  ).all() as { id: string; title: string; assignee: string }[]

  const enteredStmt = db.prepare(
    `SELECT MAX(created_at) AS at FROM kanban_card_events
     WHERE card_id = ? AND to_status = 'in_progress'`
  )
  const out: Record<string, { id: string; title: string; enteredStatusAt: number | null }> = {}
  for (const c of cards) {
    // One row per agent: the most recently touched card wins, matching the
    // one-in_progress-card-at-a-time rule the fleet already works under.
    if (out[c.assignee]) continue
    const at = (enteredStmt.get(c.id) as { at: number | null } | undefined)?.at ?? null
    out[c.assignee] = { id: c.id, title: c.title, enteredStatusAt: at }
  }
  return out
}

export function analyzeWorkflowCandidates(sinceSecs = 3600, minToolCalls = 5, gapSecs = 300): WorkflowCandidate[] {
  const calls = getRecentToolCalls(sinceSecs)
  if (calls.length === 0) return []

  // Group by session_id, then split by time gaps > gapSecs
  const bySession: Map<string, ToolCallLogRow[]> = new Map()
  for (const c of calls) {
    if (!bySession.has(c.session_id)) bySession.set(c.session_id, [])
    bySession.get(c.session_id)!.push(c)
  }

  const candidates: WorkflowCandidate[] = []
  for (const [sessionId, sessionCalls] of bySession) {
    // Split into chunks by time gap
    const chunks: ToolCallLogRow[][] = []
    let current: ToolCallLogRow[] = [sessionCalls[0]]
    for (let i = 1; i < sessionCalls.length; i++) {
      if (sessionCalls[i].created_at - sessionCalls[i - 1].created_at > gapSecs) {
        chunks.push(current)
        current = []
      }
      current.push(sessionCalls[i])
    }
    chunks.push(current)

    for (const chunk of chunks) {
      if (chunk.length >= minToolCalls) {
        candidates.push({
          session_id: sessionId,
          tool_calls: chunk,
          start_ts: chunk[0].created_at,
          end_ts: chunk[chunk.length - 1].created_at,
          duration_minutes: Math.round((chunk[chunk.length - 1].created_at - chunk[0].created_at) / 60),
        })
      }
    }
  }

  return candidates
}

export function pruneToolCallLog(olderThanSecs = 86400): void {
  const cutoff = Math.floor(Date.now() / 1000) - olderThanSecs
  db.prepare('DELETE FROM tool_call_log WHERE created_at < ?').run(cutoff)
}

// --- Skill Usage Log ---

export interface SkillUsageRow {
  id: number
  agent_id: string
  skill_name: string
  trigger_type: 'tool_call' | 'skill_read'
  session_id: string | null
  created_at: number
}

export interface SkillUsageStatRow {
  skill_name: string
  call_count: number
  read_count: number
  total_count: number
  agent_count: number
  last_used_at: number
}

export function logSkillUsage(
  agentId: string,
  skillName: string,
  triggerType: 'tool_call' | 'skill_read',
  sessionId?: string | null,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO skill_usage (agent_id, skill_name, trigger_type, session_id, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(agentId, skillName, triggerType, sessionId ?? null, now)
}

export function getSkillUsageRows(opts: {
  since?: number
  agentId?: string
  skillName?: string
  limit?: number
}): SkillUsageRow[] {
  const { since, agentId, skillName, limit = 500 } = opts
  const cutoff = since ? Math.floor(Date.now() / 1000) - since : 0
  const conditions: string[] = ['created_at >= ?']
  const params: unknown[] = [cutoff]
  if (agentId) { conditions.push('agent_id = ?'); params.push(agentId) }
  if (skillName) { conditions.push('skill_name = ?'); params.push(skillName) }
  params.push(limit)
  return db.prepare(
    `SELECT * FROM skill_usage WHERE ${conditions.join(' AND ')} ORDER BY created_at DESC LIMIT ?`,
  ).all(...params) as SkillUsageRow[]
}

/**
 * What the skill_usage signal can and cannot see (card a10ecfe3).
 *
 * THIS IS NOT A DISCLAIMER, IT IS THE LOAD-BEARING FACT. skill_usage is written by ONE hook
 * (scripts/hooks/skill-usage-capture.py), which fires on exactly two events: the `Skill` tool being
 * invoked, and a Read of a literal `~/.claude/skills/<name>/SKILL.md` path. The fleet's DOMINANT way
 * of using a skill is neither: a skill named in an agent's own CLAUDE.md, or pulled in by its
 * trigger description, is already in the model's context and is followed without any tool event at
 * all. Nothing observes that, and no PostToolUse hook can -- there is no tool call to hook.
 *
 * MEASURED, 2026-09-11, on this fleet's own install: 152 skills on disk, 12 with any row at all.
 * Every one of the ten skills backend2's own CLAUDE.md designates as its CORE set
 * (engineering-standards, karpathycoder, project-workflow, senior-engineer-modes, ...) has ZERO
 * rows, while demonstrably governing every card that agent shipped that week. 25 of the 30 rows
 * belong to mikrob, the one agent that routinely calls the `Skill` tool explicitly.
 *
 * THE INFERENCE THIS EXISTS TO BLOCK: "skill X has no rows, therefore nobody uses it, therefore
 * antiquate it." On this data that conclusion would fire on 140 of 152 skills, including the most
 * load-bearing ones in the fleet, and the suggestion it produces is destructive. An absent row means
 * "not observed by the two paths above", never "not used". Consumers get this next to the numbers
 * rather than in a comment they will not read, which is why the stats endpoint returns it inline.
 */
export const SKILL_USAGE_COVERAGE = {
  observes: ['tool_call (the Skill tool was invoked)', 'skill_read (a SKILL.md file was Read)'],
  blindTo:
    'a skill already in the agent context -- named in its CLAUDE.md or matched by its trigger ' +
    'description -- is followed with no tool event, so it is never recorded',
  zeroRowsMeansUnused: false,
  doNotUseFor: 'deciding that a skill is unused, antiquated, or safe to delete',
} as const

export function getSkillUsageStats(sinceSecs?: number): SkillUsageStatRow[] {
  const cutoff = sinceSecs ? Math.floor(Date.now() / 1000) - sinceSecs : 0
  return db.prepare(`
    SELECT
      skill_name,
      SUM(CASE WHEN trigger_type = 'tool_call' THEN 1 ELSE 0 END) AS call_count,
      SUM(CASE WHEN trigger_type = 'skill_read' THEN 1 ELSE 0 END) AS read_count,
      COUNT(*) AS total_count,
      COUNT(DISTINCT agent_id) AS agent_count,
      MAX(created_at) AS last_used_at
    FROM skill_usage
    WHERE created_at >= ?
    GROUP BY skill_name
    ORDER BY total_count DESC
  `).all(cutoff) as SkillUsageStatRow[]
}

// --- Config Change Log ---
// Pass null for oldValue/newValue when the registry entry is secret:true --
// this keeps secret values out of the audit trail entirely rather than
// relying on a UI to not display them.
export function logConfigChange(
  key: string,
  oldValue: string | number | null,
  newValue: string | number | null,
  actor: string,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO config_change_log (key, old_value, new_value, actor, created_at) VALUES (?, ?, ?, ?, ?)',
  ).run(key, oldValue === null ? null : String(oldValue), newValue === null ? null : String(newValue), actor, now)
}

export interface ConfigChangeLogRow {
  id: number
  key: string
  old_value: string | null
  new_value: string | null
  actor: string
  created_at: number
}

export function getRecentConfigChanges(limit = 200): ConfigChangeLogRow[] {
  // id DESC as a tiebreaker: created_at has 1-second resolution, so two
  // saves in the same second would otherwise sort arbitrarily.
  return db.prepare('SELECT * FROM config_change_log ORDER BY created_at DESC, id DESC LIMIT ?').all(limit) as ConfigChangeLogRow[]
}

// --- Store File Audit ---

export interface StoreFileAuditRow {
  id: number
  rel_path: string
  event_type: string
  is_sensitive: number
  file_size: number | null
  agent: string | null
  created_at: number
}

export function logStoreFileEvent(
  relPath: string,
  eventType: string,
  isSensitive: number,
  fileSize: number | null,
  agent: string | null = null,
): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    'INSERT INTO store_file_audit (rel_path, event_type, is_sensitive, file_size, agent, created_at) VALUES (?, ?, ?, ?, ?, ?)',
  ).run(relPath, eventType, isSensitive, fileSize, agent, now)
}

// --- Unified Audit Log Query ---

export type AuditSource = 'config' | 'idea' | 'store' | 'diary'

export interface AuditLogEntry {
  id: number
  source: AuditSource
  created_at: number
  actor?: string
  // config
  key?: string
  old_value?: string | null
  new_value?: string | null
  // idea
  idea_id?: string
  from_status?: string | null
  to_status?: string
  note?: string | null
  // store
  rel_path?: string
  event_type?: string
  is_sensitive?: number
  file_size?: number | null
  // diary (daily_logs + memories)
  agent_id?: string
  content?: string
  category?: string
  keywords?: string
  entry_type?: 'log' | 'memory'
}

export function queryAuditLog(opts: {
  sources: AuditSource[]
  from?: number
  to?: number
  q?: string
  agent?: string
  limit: number
}): AuditLogEntry[] {
  const { sources, from, to, q, agent, limit } = opts
  const all: AuditSource[] = ['config', 'idea', 'store', 'diary']
  const active = sources.length > 0 ? sources : all

  const parts: AuditLogEntry[] = []

  if (active.includes('config')) {
    let sql = 'SELECT id, key, old_value, new_value, actor, created_at FROM config_change_log WHERE 1=1'
    const params: unknown[] = []
    if (from) { sql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { sql += ' AND created_at <= ?'; params.push(to) }
    if (q)    { sql += ' AND (key LIKE ? OR old_value LIKE ? OR new_value LIKE ? OR actor LIKE ?)'; const p = `%${q}%`; params.push(p, p, p, p) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; params.push(limit)
    const rows = db.prepare(sql).all(...params) as ConfigChangeLogRow[]
    for (const r of rows) parts.push({ ...r, source: 'config' })
  }

  if (active.includes('idea')) {
    let sql = 'SELECT id, idea_id, from_status, to_status, actor, note, created_at FROM idea_status_log WHERE 1=1'
    const params: unknown[] = []
    if (from) { sql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { sql += ' AND created_at <= ?'; params.push(to) }
    if (q)    { sql += ' AND (idea_id LIKE ? OR to_status LIKE ? OR note LIKE ? OR actor LIKE ?)'; const p = `%${q}%`; params.push(p, p, p, p) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; params.push(limit)
    const rows = db.prepare(sql).all(...params) as Array<{ id: number; idea_id: string; from_status: string | null; to_status: string; actor: string; note: string | null; created_at: number }>
    for (const r of rows) parts.push({ ...r, source: 'idea' })
  }

  if (active.includes('store')) {
    let sql = 'SELECT id, rel_path, event_type, is_sensitive, file_size, agent, created_at FROM store_file_audit WHERE 1=1'
    const params: unknown[] = []
    if (from) { sql += ' AND created_at >= ?'; params.push(from) }
    if (to)   { sql += ' AND created_at <= ?'; params.push(to) }
    if (agent) { sql += ' AND agent = ?'; params.push(agent) }
    if (q)    { sql += ' AND (rel_path LIKE ? OR agent LIKE ?)'; const p = `%${q}%`; params.push(p, p) }
    sql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; params.push(limit)
    const rows = db.prepare(sql).all(...params) as StoreFileAuditRow[]
    for (const r of rows) parts.push({ ...r, source: 'store' })
  }

  if (active.includes('diary')) {
    // daily_logs
    let logSql = 'SELECT id, agent_id, content, created_at FROM daily_logs WHERE 1=1'
    const logParams: unknown[] = []
    if (from)  { logSql += ' AND created_at >= ?'; logParams.push(from) }
    if (to)    { logSql += ' AND created_at <= ?'; logParams.push(to) }
    if (agent) { logSql += ' AND agent_id = ?'; logParams.push(agent) }
    if (q)     { logSql += ' AND content LIKE ?'; logParams.push(`%${q}%`) }
    logSql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; logParams.push(limit)
    const logRows = db.prepare(logSql).all(...logParams) as Array<{ id: number; agent_id: string; content: string; created_at: number }>
    for (const r of logRows) parts.push({ id: r.id, source: 'diary', created_at: r.created_at, agent_id: r.agent_id, content: r.content, entry_type: 'log' })

    // memories. A daily-log entry's `[Napló ...]` mirror (linked in daily_log_memory)
    // is the same entry the log rows above already list, so it is left out here, the
    // way recall leaves it out (#2428). Real memories and unmirrored log rows stay.
    let memSql = `SELECT id, agent_id, content, category, keywords, created_at FROM memories WHERE ${NOT_MIRROR}`
    const memParams: unknown[] = []
    if (from)  { memSql += ' AND created_at >= ?'; memParams.push(from) }
    if (to)    { memSql += ' AND created_at <= ?'; memParams.push(to) }
    if (agent) { memSql += ' AND agent_id = ?'; memParams.push(agent) }
    if (q)     { memSql += ' AND (content LIKE ? OR keywords LIKE ?)'; memParams.push(`%${q}%`, `%${q}%`) }
    memSql += ' ORDER BY created_at DESC, id DESC LIMIT ?'; memParams.push(limit)
    const memRows = db.prepare(memSql).all(...memParams) as Array<{ id: number; agent_id: string; content: string; category: string; keywords: string | null; created_at: number }>
    for (const r of memRows) parts.push({ id: r.id, source: 'diary', created_at: r.created_at, agent_id: r.agent_id, content: r.content, category: r.category, keywords: r.keywords ?? undefined, entry_type: 'memory' })
  }

  // Merge and sort by created_at DESC, then id DESC as tiebreaker
  parts.sort((a, b) => b.created_at - a.created_at || (b.id ?? 0) - (a.id ?? 0))
  return parts.slice(0, limit)
}

// Prune all three audit tables to AUDIT_LOG_RETENTION_DAYS. Called from the
// daily decay sweep so old entries do not accumulate indefinitely.
export function pruneAuditLogs(): void {
  const retentionDays = Number(getEffectiveSettingValue('AUDIT_LOG_RETENTION_DAYS'))
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  db.prepare('DELETE FROM config_change_log WHERE created_at < ?').run(cutoff)
  db.prepare('DELETE FROM idea_status_log WHERE created_at < ?').run(cutoff)
  db.prepare('DELETE FROM store_file_audit WHERE created_at < ?').run(cutoff)
}

// Prune token_usage rows older than TOKEN_USAGE_RETENTION_DAYS. The table is the
// main DB-growth driver (one row per inbound token-log event); without this it
// grows unbounded. Called from the daily decay sweep. `timestamp` is unix
// SECONDS. Returns the number of rows removed (for logging).
//
// Before deleting, the doomed rows are folded into token_usage_daily in the same
// transaction (card db3903c9): a crash between the two statements can neither lose
// the totals nor count them twice.
export function pruneTokenUsage(): number {
  const retentionDays = Number(getEffectiveSettingValue('TOKEN_USAGE_RETENTION_DAYS'))
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  const rollupAndDelete = db.transaction((c: number): number => {
    db.prepare(`
      INSERT INTO token_usage_daily (day, agent, model, project, calls, input_tokens, output_tokens,
        cache_read_tokens, cache_creation_tokens, thinking_tokens)
      SELECT date(timestamp, 'unixepoch', 'localtime'), agent, COALESCE(model, ''), COALESCE(project, ''),
        COUNT(*), SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens),
        SUM(cache_creation_tokens), SUM(COALESCE(thinking_tokens, 0))
      FROM token_usage WHERE timestamp < ?
      GROUP BY 1, 2, 3, 4
      ON CONFLICT (day, agent, model, project) DO UPDATE SET
        calls = calls + excluded.calls,
        input_tokens = input_tokens + excluded.input_tokens,
        output_tokens = output_tokens + excluded.output_tokens,
        cache_read_tokens = cache_read_tokens + excluded.cache_read_tokens,
        cache_creation_tokens = cache_creation_tokens + excluded.cache_creation_tokens,
        thinking_tokens = thinking_tokens + excluded.thinking_tokens
    `).run(c)
    return db.prepare('DELETE FROM token_usage WHERE timestamp < ?').run(c).changes
  })
  return rollupAndDelete(cutoff)
}

// Non-destructive daily rollup for RECENT data, so the dashboard/reports do not have to wait
// TOKEN_USAGE_RETENTION_DAYS (default 30) before a day shows up in token_usage_daily (card
// d8f44d15 req 2). pruneTokenUsage only folds a day in once it is OLD ENOUGH to delete -- by
// design, not a bug (verified live: max(day) always sits exactly retentionDays behind "now").
// This fills the gap for days still inside the retention window.
//
// REPLACE, NOT ADD, and ONLY STRICTLY-PAST-THE-CUTOFF-DAY days (card d8f44d15): pruneTokenUsage's
// upsert is additive because it deletes the source rows in the same transaction, so each raw row
// is ever folded in exactly once. This function does NOT delete anything, so re-running it over
// the same still-live rows must RECOMPUTE the total fresh each time, never add to a prior run's
// result, or every sweep would double/triple-count. That recompute is only safe on a day whose
// raw data pruneTokenUsage could not have touched yet -- the cutoff instant can fall mid-day, so
// the calendar day CONTAINING the cutoff may already hold a partial, additively-built total from
// pruneTokenUsage; a REPLACE there would erase it. Restricting to `day > cutoffDay` skips exactly
// that one boundary day, which pruneTokenUsage itself finishes off within one more sweep cycle.
export function rollupRecentTokenUsageDaily(): number {
  const retentionDays = Number(getEffectiveSettingValue('TOKEN_USAGE_RETENTION_DAYS'))
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  const cutoffDay = db.prepare(`SELECT date(?, 'unixepoch', 'localtime') AS d`).get(cutoff) as { d: string }
  const result = db.prepare(`
    INSERT INTO token_usage_daily (day, agent, model, project, calls, input_tokens, output_tokens,
      cache_read_tokens, cache_creation_tokens, thinking_tokens)
    SELECT date(timestamp, 'unixepoch', 'localtime'), agent, COALESCE(model, ''), COALESCE(project, ''),
      COUNT(*), SUM(input_tokens), SUM(output_tokens), SUM(cache_read_tokens),
      SUM(cache_creation_tokens), SUM(COALESCE(thinking_tokens, 0))
    FROM token_usage WHERE date(timestamp, 'unixepoch', 'localtime') > ?
    GROUP BY 1, 2, 3, 4
    ON CONFLICT (day, agent, model, project) DO UPDATE SET
      calls = excluded.calls,
      input_tokens = excluded.input_tokens,
      output_tokens = excluded.output_tokens,
      cache_read_tokens = excluded.cache_read_tokens,
      cache_creation_tokens = excluded.cache_creation_tokens,
      thinking_tokens = excluded.thinking_tokens
  `).run(cutoffDay.d)
  return result.changes
}

// --- LLM ledger (card e96d56c5, F4) ---

export interface LlmLedgerRow {
  id: number
  ts: number
  agent_id: string
  card_id: string | null
  task_type: string
  provider: 'local' | 'gemini' | 'freellm'
  model: string | null
  ok: number
  fail_reason: string | null
  latency_ms: number | null
  prompt_chars: number | null
  response_chars: number | null
  draft_accepted: number | null
  claude_token_equiv: number | null
}

// One row per non-Claude call. ok/draft_accepted are stored as 0/1 (SQLite has
// no boolean column type); draft_accepted is NULL until filled in later.
//
// card 1a3c6459 (WhiteHat2 F3 on e96d56c5): params.agentId is ATTRIBUTION, not AUTHENTICATION --
// it comes verbatim from a shell caller's own --caller/--agent argument (local-llm.sh,
// freellm-call.sh, gemini-offload-call.sh, or a direct llm-ledger-append.py invocation), and the
// whole fleet runs under one shared OS user and one shared dashboard token, so there is no
// identity this call site could check it against. The summary this feeds is advisory ("tokens
// saved" totals a human reads to judge local-LLM payoff), not an enforcement input -- see the
// PUT /api/llm-ledger/budget/:agentId handler for the one write path that DOES need, and now has,
// a real authenticated writer (ctx.auth, never request-body-supplied).
export function appendLlmLedgerRow(params: {
  agentId: string
  cardId?: string | null
  taskType: string
  provider: 'local' | 'gemini' | 'freellm'
  model?: string | null
  ok: boolean
  failReason?: string | null
  latencyMs?: number | null
  promptChars?: number | null
  responseChars?: number | null
  claudeTokenEquiv?: number | null
  nowS?: number
}): number {
  const ts = params.nowS ?? Math.floor(Date.now() / 1000)
  const info = db.prepare(`
    INSERT INTO llm_ledger (ts, agent_id, card_id, task_type, provider, model, ok, fail_reason,
      latency_ms, prompt_chars, response_chars, claude_token_equiv)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    ts, params.agentId, params.cardId ?? null, params.taskType, params.provider, params.model ?? null,
    params.ok ? 1 : 0, params.failReason ?? null, params.latencyMs ?? null, params.promptChars ?? null,
    params.responseChars ?? null, params.claudeTokenEquiv ?? null,
  )
  return info.lastInsertRowid as number
}

// Fills in draft_accepted on the matching row, read back later from the card's own
// Draft-Review comment once a human/gate judges the draft (not knowable at call time).
export function markLlmLedgerDraftAccepted(id: number, accepted: boolean): boolean {
  return db.prepare('UPDATE llm_ledger SET draft_accepted = ? WHERE id = ?').run(accepted ? 1 : 0, id).changes > 0
}

export interface LlmLedgerProviderSummary {
  provider: string
  calls: number
  ok: number
  fail: number
  accepted: number
  avg_latency_ms: number | null
  claude_token_equiv_saved: number
}

export interface LlmLedgerTaskTypeSummary {
  task_type: string
  calls: number
  ok: number
  fail: number
  accepted: number
  claude_token_equiv_saved: number
}

export interface LlmLedgerAgentSummary {
  agent_id: string
  calls: number
  ok: number
  fail: number
  claude_token_equiv_saved: number
  daily_budget: number
  budget_source: 'override' | 'platform'
}

export interface LlmLedgerSummary {
  days: number
  since: number
  providers: LlmLedgerProviderSummary[]
  task_types: LlmLedgerTaskTypeSummary[]
  agents: LlmLedgerAgentSummary[]
  totals: { calls: number; ok: number; fail: number; claude_token_equiv_saved: number }
}

export function getAgentLlmBudget(agentId: string): { daily_budget: number; source: 'override' | 'platform' } {
  const row = db.prepare('SELECT daily_budget FROM agent_llm_budget WHERE agent_id = ?').get(agentId) as { daily_budget: number } | undefined
  if (row) return { daily_budget: row.daily_budget, source: 'override' }
  return { daily_budget: Number(getEffectiveSettingValue('LLM_LEDGER_DEFAULT_DAILY_BUDGET')), source: 'platform' }
}

export function setAgentLlmBudget(agentId: string, dailyBudget: number, updatedBy?: string | null): void {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(`
    INSERT INTO agent_llm_budget (agent_id, daily_budget, updated_at, updated_by) VALUES (?, ?, ?, ?)
    ON CONFLICT(agent_id) DO UPDATE SET daily_budget = excluded.daily_budget, updated_at = excluded.updated_at, updated_by = excluded.updated_by
  `).run(agentId, dailyBudget, now, updatedBy ?? null)
}

export function getLlmLedgerSummary(days: number): LlmLedgerSummary {
  const since = Math.floor(Date.now() / 1000) - days * 86400
  const providers = db.prepare(`
    SELECT provider,
      COUNT(*) AS calls,
      SUM(ok) AS ok,
      SUM(1 - ok) AS fail,
      SUM(COALESCE(draft_accepted, 0)) AS accepted,
      AVG(latency_ms) AS avg_latency_ms,
      SUM(COALESCE(claude_token_equiv, 0)) AS claude_token_equiv_saved
    FROM llm_ledger WHERE ts >= ? GROUP BY provider ORDER BY provider
  `).all(since) as LlmLedgerProviderSummary[]

  const taskTypes = db.prepare(`
    SELECT task_type,
      COUNT(*) AS calls,
      SUM(ok) AS ok,
      SUM(1 - ok) AS fail,
      SUM(COALESCE(draft_accepted, 0)) AS accepted,
      SUM(COALESCE(claude_token_equiv, 0)) AS claude_token_equiv_saved
    FROM llm_ledger WHERE ts >= ? GROUP BY task_type ORDER BY task_type
  `).all(since) as LlmLedgerTaskTypeSummary[]

  const agentRows = db.prepare(`
    SELECT agent_id,
      COUNT(*) AS calls,
      SUM(ok) AS ok,
      SUM(1 - ok) AS fail,
      SUM(COALESCE(claude_token_equiv, 0)) AS claude_token_equiv_saved
    FROM llm_ledger WHERE ts >= ? GROUP BY agent_id ORDER BY agent_id
  `).all(since) as Array<Omit<LlmLedgerAgentSummary, 'daily_budget' | 'budget_source'>>
  const agents: LlmLedgerAgentSummary[] = agentRows.map((a) => {
    const budget = getAgentLlmBudget(a.agent_id)
    return { ...a, daily_budget: budget.daily_budget, budget_source: budget.source }
  })

  const totals = db.prepare(`
    SELECT COUNT(*) AS calls, SUM(ok) AS ok, SUM(1 - ok) AS fail,
      SUM(COALESCE(claude_token_equiv, 0)) AS claude_token_equiv_saved
    FROM llm_ledger WHERE ts >= ?
  `).get(since) as { calls: number; ok: number | null; fail: number | null; claude_token_equiv_saved: number }

  return {
    days, since, providers, task_types: taskTypes, agents,
    totals: { calls: totals.calls, ok: totals.ok ?? 0, fail: totals.fail ?? 0, claude_token_equiv_saved: totals.claude_token_equiv_saved },
  }
}

export interface FreellmCallRow {
  ts: number
  agent_id: string
  card_id: string | null
  model: string | null
  ok: boolean
  fail_reason: string | null
  latency_ms: number | null
}

// Card 685f25cb: the FreeLLM dashboard page needs a per-call list. llm_ledger ALREADY carries one
// row per freellm call (appendLlmLedgerRow, called from freellm-call.sh's _freellm_ledger_log on
// every exit path) -- no prompt/response content, no key material, ever written to this table.
// The real gap was that nothing queried it for this page; no new journal file needed.
export function getFreellmCallRows(params: { sinceS: number; limit: number; excludeAgents?: string[] }): FreellmCallRow[] {
  const excl = params.excludeAgents ?? []
  const exclClause = excl.length > 0 ? `AND agent_id NOT IN (${excl.map(() => '?').join(',')})` : ''
  const rows = db.prepare(`
    SELECT ts, agent_id, card_id, model, ok, fail_reason, latency_ms
    FROM llm_ledger WHERE provider = 'freellm' AND ts >= ? ${exclClause}
    ORDER BY ts DESC LIMIT ?
  `).all(params.sinceS, ...excl, params.limit) as Array<Omit<FreellmCallRow, 'ok'> & { ok: number }>
  return rows.map((r) => ({ ...r, ok: r.ok === 1 }))
}

export interface FreellmOutcomeCounts {
  ok: number
  fail: number
  stalled: number
  rate_429: number
  auth: number
}

// Mirrors freellmOutcome() in src/web/routes/freellm-status.ts exactly (same four fail_reason
// shapes freellm-call.sh itself writes: auth_401/auth_403, quota_429, the empty-code "http_" a
// fully-stalled retry loop leaves, everything else). Computed in SQL rather than by fetching every
// row in the window, because the window can hold thousands of rows (measured: 6092 in the current
// period) and the counts must cover the whole window regardless of the `calls` list's own limit.
export function getFreellmOutcomeCounts(sinceS: number, excludeAgents: string[] = []): FreellmOutcomeCounts {
  const exclClause = excludeAgents.length > 0 ? `AND agent_id NOT IN (${excludeAgents.map(() => '?').join(',')})` : ''
  const row = db.prepare(`
    SELECT
      SUM(CASE WHEN ok = 1 THEN 1 ELSE 0 END) AS ok,
      SUM(CASE WHEN ok = 0 AND COALESCE(fail_reason, '') LIKE 'auth\\_%' ESCAPE '\\' THEN 1 ELSE 0 END) AS auth,
      SUM(CASE WHEN ok = 0 AND COALESCE(fail_reason, '') = 'quota_429' THEN 1 ELSE 0 END) AS rate_429,
      SUM(CASE WHEN ok = 0 AND COALESCE(fail_reason, '') = 'http_' THEN 1 ELSE 0 END) AS stalled,
      SUM(CASE WHEN ok = 0
            AND COALESCE(fail_reason, '') NOT LIKE 'auth\\_%' ESCAPE '\\'
            AND COALESCE(fail_reason, '') != 'quota_429'
            AND COALESCE(fail_reason, '') != 'http_'
          THEN 1 ELSE 0 END) AS fail
    FROM llm_ledger WHERE provider = 'freellm' AND ts >= ? ${exclClause}
  `).get(sinceS, ...excludeAgents) as { ok: number | null; auth: number | null; rate_429: number | null; stalled: number | null; fail: number | null }
  return {
    ok: row.ok ?? 0, fail: row.fail ?? 0, stalled: row.stalled ?? 0,
    rate_429: row.rate_429 ?? 0, auth: row.auth ?? 0,
  }
}

export function getLatestFreellmFailure(sinceS: number, excludeAgents: string[] = []): { ts: number; fail_reason: string | null } | undefined {
  const exclClause = excludeAgents.length > 0 ? `AND agent_id NOT IN (${excludeAgents.map(() => '?').join(',')})` : ''
  return db.prepare(`
    SELECT ts, fail_reason FROM llm_ledger
    WHERE provider = 'freellm' AND ok = 0 AND ts >= ? ${exclClause}
    ORDER BY ts DESC LIMIT 1
  `).get(sinceS, ...excludeAgents) as { ts: number; fail_reason: string | null } | undefined
}

export interface LlmChainStageSummary {
  provider: 'local' | 'freellm'
  calls: number
  ok: number
  failReasons: Array<{ reason: string; count: number }>
  avgLatencyMs: number | null
}

// Card 954a6a93 (GET /api/llm/chain, contract ACCEPTed Fron Ted comment 37917 / backend2 comment
// 37945): per-stage call/ok/fail-reason/latency, local + freellm only -- 'online' calls are never
// appended to llm_ledger (only offloaded calls are), and 'gemini' is a separate stage the FE
// contract explicitly excludes (2026-11-20 audit: gemini is not in the live chain). Excludes
// known test callers by default, same list/reasoning as getFreellmOutcomeCounts.
export function getLlmChainStageSummary(sinceS: number, excludeAgents: string[] = []): LlmChainStageSummary[] {
  const exclClause = excludeAgents.length > 0 ? `AND agent_id NOT IN (${excludeAgents.map(() => '?').join(',')})` : ''
  const agg = db.prepare(`
    SELECT provider, COUNT(*) AS calls, SUM(ok) AS ok, AVG(latency_ms) AS avg_latency_ms
    FROM llm_ledger WHERE provider IN ('local','freellm') AND ts >= ? ${exclClause}
    GROUP BY provider
  `).all(sinceS, ...excludeAgents) as Array<{ provider: 'local' | 'freellm'; calls: number; ok: number; avg_latency_ms: number | null }>

  const failRows = db.prepare(`
    SELECT provider, COALESCE(fail_reason, 'unknown') AS reason, COUNT(*) AS count
    FROM llm_ledger WHERE provider IN ('local','freellm') AND ts >= ? AND ok = 0 ${exclClause}
    GROUP BY provider, reason
  `).all(sinceS, ...excludeAgents) as Array<{ provider: 'local' | 'freellm'; reason: string; count: number }>

  return (['local', 'freellm'] as const).map((provider) => {
    const a = agg.find((r) => r.provider === provider)
    return {
      provider,
      calls: a?.calls ?? 0,
      ok: a?.ok ?? 0,
      failReasons: failRows.filter((r) => r.provider === provider).map((r) => ({ reason: r.reason, count: r.count })),
      avgLatencyMs: a?.avg_latency_ms ?? null,
    }
  })
}

export interface LlmChainDraftReviewCounts {
  accepted: number
  rejected: number
}

// Card 954a6a93: llm_ledger.draft_accepted is a boolean column (markLlmLedgerDraftAccepted has no
// caller anywhere in the codebase today -- backend2's 2026-11-20 audit measured it NULL in all
// 14804 rows), so it can only ever express accepted/not-accepted, never the 4-way
// ELFOGADVA/RESZBEN/ELUTASITVA/FELESLEGES distinction the kanban Draft-Review comment vocabulary
// uses. Dynamic (not hardcoded false), so the day a separate card wires a real caller, this count
// reflects it immediately instead of staying silently stale.
export function getLlmChainDraftReviewCounts(sinceS: number, excludeAgents: string[] = []): LlmChainDraftReviewCounts {
  const exclClause = excludeAgents.length > 0 ? `AND agent_id NOT IN (${excludeAgents.map(() => '?').join(',')})` : ''
  const row = db.prepare(`
    SELECT
      SUM(CASE WHEN draft_accepted = 1 THEN 1 ELSE 0 END) AS accepted,
      SUM(CASE WHEN draft_accepted = 0 THEN 1 ELSE 0 END) AS rejected
    FROM llm_ledger WHERE ts >= ? ${exclClause}
  `).get(sinceS, ...excludeAgents) as { accepted: number | null; rejected: number | null }
  return { accepted: row.accepted ?? 0, rejected: row.rejected ?? 0 }
}

// The decay-sweep cadence. Lives HERE, beside the prune it drives, because
// db.ts is what needs it for the lag tolerance below and memory.ts already
// imports from db.ts -- putting it there would close an import cycle.
// index.ts sweeps once at boot AND on this interval, so a restart only ever
// SHORTENS the gap between two sweeps.
export const DECAY_SWEEP_INTERVAL_MS = 24 * 60 * 60 * 1000

/**
 * HBDBKUSZOB823: whether the daily token_usage prune is still running.
 *
 * WHY THIS AND NOT A DB-SIZE THRESHOLD. The heartbeat carried a
 * `dbSize > 100 MB` warning. Measured 2026-09-13: the DB is 481.7 MB and about
 * 65 % of it IS the token ledger, which this sweep holds at exactly
 * TOKEN_USAGE_RETENTION_DAYS (oldest row: 90.01 days against a 90-day
 * retention). The size is bounded BY DESIGN and can never fall under such a
 * threshold, so the warning can never go quiet -- and the one failure it
 * claims to watch, the prune silently stopping, is invisible to it, because
 * "the DB is big" is already permanently true.
 *
 * WHAT THE LAG MEASURES. Rows below `now - retention` are deleted, so the
 * oldest surviving row's overshoot past that cutoff IS the time since the last
 * successful sweep. No separate last-run bookkeeping, and a sweep that ran but
 * deleted nothing cannot fake it.
 *
 * WHY TWO SWEEP CYCLES AND NOT A ROUND NUMBER. Measured on the live DB the
 * same day: 50 rows sat past the cutoff, the oldest overshooting by 16.4
 * MINUTES -- rows that merely aged past it since the last sweep. So a naive
 * "oldest row older than retention" test is true almost always and would die
 * of false positives exactly the way the size threshold died of always-true.
 * The tolerance is derived from DECAY_SWEEP_INTERVAL_MS so it cannot drift
 * from the real cadence; two cycles means two consecutive missed sweeps with
 * no restart in between, which is not jitter.
 *
 * A STATE, never a bare number: 'empty' (no rows yet) is a fresh install with
 * nothing to judge, and must read as neither healthy nor broken.
 */
export const TOKEN_PRUNE_OLDEST_SQL = 'SELECT MIN(timestamp) AS oldest FROM token_usage'

export const TOKEN_PRUNE_TOLERANCE_CYCLES = 2

export interface TokenPruneLag {
  state: 'ok' | 'stale' | 'empty' | 'invalid'
  retention_days: number
  tolerance_hours: number
  /** Hours the oldest row overshoots the cutoff = time since the last sweep. */
  lag_hours: number | null
  oldest_age_days: number | null
}

/**
 * The verdict itself, as a PURE function: three lines of decision inside a
 * DB-reading wrapper is exactly the place a later refactor drops in silence,
 * with only an end-to-end run left to notice. Exported so the controls run
 * against the SHIPPED decision and not a re-typed equivalent.
 */
export function classifyTokenPruneLag(
  oldestTimestamp: number | null,
  retentionDays: number,
  nowSeconds: number,
  toleranceHours: number,
): TokenPruneLag {
  if (oldestTimestamp == null) {
    return {
      state: 'empty',
      retention_days: retentionDays,
      tolerance_hours: toleranceHours,
      lag_hours: null,
      oldest_age_days: null,
    }
  }
  // A non-finite retention/tolerance makes every relational comparison below
  // false, which would otherwise read as 'ok' (lagHours === NaN) -- see card
  // 63b9e332. Surface it as its own state instead of a silent false negative.
  if (!Number.isFinite(retentionDays) || !Number.isFinite(toleranceHours)) {
    return {
      state: 'invalid',
      retention_days: retentionDays,
      tolerance_hours: toleranceHours,
      lag_hours: null,
      oldest_age_days: null,
    }
  }
  const ageSeconds = nowSeconds - oldestTimestamp
  const lagHours = (ageSeconds - retentionDays * 86400) / 3600
  return {
    // A negative lag (nothing has aged past the cutoff yet) is healthy, not a
    // finding -- it only means the sweep ran recently.
    state: lagHours > toleranceHours ? 'stale' : 'ok',
    retention_days: retentionDays,
    tolerance_hours: toleranceHours,
    lag_hours: Math.round(lagHours * 100) / 100,
    oldest_age_days: Math.round((ageSeconds / 86400) * 100) / 100,
  }
}

export function getTokenPruneLag(): TokenPruneLag {
  const row = db.prepare(TOKEN_PRUNE_OLDEST_SQL).get() as { oldest: number | null } | undefined
  return classifyTokenPruneLag(
    row?.oldest ?? null,
    Number(getEffectiveSettingValue('TOKEN_USAGE_RETENTION_DAYS')),
    Math.floor(Date.now() / 1000),
    (TOKEN_PRUNE_TOLERANCE_CYCLES * DECAY_SWEEP_INTERVAL_MS) / 3_600_000,
  )
}

// Retention window for one of the opt-in prunes below, or null when the owner
// has not switched it on. These four tables (conversation_log, otel_spans,
// agent_messages, tool_call_log) keep everything by default: 0 means "keep
// forever", and so does a value that does not parse to a positive integer
// (an empty .env entry, a hand-edited override). Deleting history on an
// install whose owner never asked for it is the one failure mode here that
// cannot be undone, so anything other than a positive day count is a no-op.
function optInRetentionDays(key: string): number | null {
  const days = Number(getEffectiveSettingValue(key))
  return Number.isFinite(days) && days > 0 ? days : null
}

// Prune conversation_log rows older than CONVERSATION_LOG_RETENTION_DAYS.
// Opt-in: 0 / unset keeps everything (see optInRetentionDays).
// `created_at` is unix SECONDS. Served by idx_convlog_created.
export function pruneConversationLog(): number {
  const retentionDays = optInRetentionDays('CONVERSATION_LOG_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  return db.prepare('DELETE FROM conversation_log WHERE created_at < ?').run(cutoff).changes
}

// Prune otel_spans older than OTEL_SPAN_RETENTION_DAYS (opt-in, 0 = keep
// forever). `start_ms` is unix
// MILLISECONDS (unlike every other table here, which uses seconds). Spans still
// marked 'running' are pruned too: a span that never got an end_ms within the
// retention window is not in flight, it is a leaked row from a crashed process.
export function pruneOtelSpans(): number {
  const retentionDays = optInRetentionDays('OTEL_SPAN_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoffMs = Date.now() - retentionDays * 86400 * 1000
  return db.prepare('DELETE FROM otel_spans WHERE start_ms < ?').run(cutoffMs).changes
}

// Prune settled agent_messages older than AGENT_MESSAGE_RETENTION_DAYS
// (opt-in, 0 = keep forever).
// Deliberately limited to 'done' and 'failed': a 'pending' or 'delivered' row
// that is still around after weeks means delivery or processing got stuck, and
// silently deleting it would erase the only evidence of that. Stuck rows are a
// signal, not garbage -- they stay until someone looks at them.
export function pruneAgentMessages(): number {
  const retentionDays = optInRetentionDays('AGENT_MESSAGE_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  return db
    .prepare("DELETE FROM agent_messages WHERE created_at < ? AND status IN ('done','failed')")
    .run(cutoff)
    .changes
}

// Prune tool_call_log to TOOL_CALL_LOG_RETENTION_DAYS (opt-in, 0 = keep
// forever). Thin wrapper over
// pruneToolCallLog() so the daily sweep reads the configured retention instead
// of that function's 24-hour call-site default (which the dashboard endpoint
// still uses for an explicit manual purge).
export function pruneToolCallLogRetention(): number {
  const retentionDays = optInRetentionDays('TOOL_CALL_LOG_RETENTION_DAYS')
  if (retentionDays === null) return 0
  const cutoff = Math.floor(Date.now() / 1000) - retentionDays * 86400
  return db.prepare('DELETE FROM tool_call_log WHERE created_at < ?').run(cutoff).changes
}

/** Fraction of the DB that must be free pages before a VACUUM is worth it. */
const VACUUM_FREE_RATIO = 0.2
/** Below this many free pages a VACUUM cannot reclaim anything meaningful. */
const VACUUM_MIN_FREE_PAGES = 1000

export interface CompactResult {
  /** WAL frames still in the log after the checkpoint (0 means fully drained). */
  walFramesLeft: number
  /** True when the checkpoint could not run because a reader/writer held the DB. */
  checkpointBusy: boolean
  vacuumed: boolean
  freePagesBefore: number
}

// Drain the WAL and, when the file has enough dead space to be worth it, VACUUM.
//
// Without an explicit checkpoint the WAL only auto-truncates on the last
// connection closing, which for a long-running daemon is "never" -- the sidecar
// then grows past the DB itself. TRUNCATE both applies the frames and shrinks
// the file back to zero.
//
// VACUUM is gated on free-page ratio because it rewrites the whole DB under an
// exclusive lock; running it daily on a healthy file is pure I/O for no gain.
// Both steps tolerate SQLITE_BUSY: another connection is mid-write, and the
// next daily sweep will get it.
export function checkpointAndCompact(): CompactResult {
  const result: CompactResult = { walFramesLeft: -1, checkpointBusy: false, vacuumed: false, freePagesBefore: 0 }

  try {
    // better-sqlite3 returns [{ busy, log, checkpointed }] for wal_checkpoint.
    const rows = db.pragma('wal_checkpoint(TRUNCATE)') as Array<{ busy: number; log: number; checkpointed: number }>
    const row = rows?.[0]
    if (row) {
      result.checkpointBusy = row.busy === 1
      result.walFramesLeft = row.log
    }
  } catch (err) {
    result.checkpointBusy = true
    logger.warn({ err }, 'WAL checkpoint sikertelen, a kovetkezo sweep ujraprobalja')
  }

  try {
    const freePages = Number((db.pragma('freelist_count', { simple: true }) as number) ?? 0)
    const totalPages = Number((db.pragma('page_count', { simple: true }) as number) ?? 0)
    result.freePagesBefore = freePages
    if (freePages >= VACUUM_MIN_FREE_PAGES && totalPages > 0 && freePages / totalPages >= VACUUM_FREE_RATIO) {
      db.exec('VACUUM')
      result.vacuumed = true
    }
  } catch (err) {
    logger.warn({ err }, 'VACUUM sikertelen, a kovetkezo sweep ujraprobalja')
  }

  return result
}

// --- Vault SSH Keys (shared key pool) ---
// Each key is independent of any server -- one key may be assigned to many
// servers. The private key blob lives in the AES-256-GCM vault (vault.ts);
// only its id (vault_key_id) is stored here. public_key and fingerprint are
// safe to surface in the API; the private key never leaves the backend.

export interface VaultSshKey {
  id: string
  label: string
  username: string
  vault_key_id: string
  public_key: string
  fingerprint: string
  key_type: string
  created_at: number
}

export function listVaultSshKeys(): VaultSshKey[] {
  return db.prepare('SELECT * FROM vault_ssh_keys ORDER BY label ASC').all() as VaultSshKey[]
}

export function getVaultSshKey(id: string): VaultSshKey | undefined {
  return db.prepare('SELECT * FROM vault_ssh_keys WHERE id = ?').get(id) as VaultSshKey | undefined
}

export function createVaultSshKey(key: Pick<VaultSshKey, 'id' | 'label' | 'username' | 'vault_key_id' | 'public_key' | 'fingerprint' | 'key_type'>): VaultSshKey {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO vault_ssh_keys (id, label, username, vault_key_id, public_key, fingerprint, key_type, created_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(key.id, key.label, key.username, key.vault_key_id, key.public_key, key.fingerprint, key.key_type, now)
  return { ...key, created_at: now }
}

// Unassign the key from all servers, then delete it. Returns the count of
// servers that were unassigned so callers can surface that in the response.
export function deleteVaultSshKey(id: string): { deleted: boolean; unassigned: number } {
  return db.transaction(() => {
    const unassigned = db.prepare(
      'UPDATE vault_ssh_servers SET ssh_key_id = NULL, updated_at = ? WHERE ssh_key_id = ?'
    ).run(Math.floor(Date.now() / 1000), id).changes
    const deleted = db.prepare('DELETE FROM vault_ssh_keys WHERE id = ?').run(id).changes > 0
    return { deleted, unassigned }
  })()
}

// --- Vault SSH Servers ---
// Stores server metadata. The ssh_key_id FK points to vault_ssh_keys (nullable;
// null = no key assigned = keyStatus "missing"). Legacy per-server key columns
// (vault_key_id, key_type, fingerprint, key_expires_at) have been removed via
// DROP COLUMN migration above.

export interface VaultSshServer {
  id: string
  name: string
  host: string
  port: number
  username: string
  ssh_key_id: string | null
  description: string | null
  created_at: number
  updated_at: number
}

export type SshKeyStatus = 'ok' | 'missing'

export function computeSshKeyStatus(server: VaultSshServer): SshKeyStatus {
  return server.ssh_key_id ? 'ok' : 'missing'
}

export function listVaultSshServers(): VaultSshServer[] {
  return db.prepare('SELECT * FROM vault_ssh_servers ORDER BY name ASC').all() as VaultSshServer[]
}

export function getVaultSshServer(id: string): VaultSshServer | undefined {
  return db.prepare('SELECT * FROM vault_ssh_servers WHERE id = ?').get(id) as VaultSshServer | undefined
}

export function createVaultSshServer(server: Pick<VaultSshServer, 'id' | 'name' | 'host' | 'port' | 'username' | 'description'>): VaultSshServer {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(
    `INSERT INTO vault_ssh_servers (id, name, host, port, username, description, created_at, updated_at)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`
  ).run(server.id, server.name, server.host, server.port, server.username, server.description ?? null, now, now)
  return { ...server, ssh_key_id: null, created_at: now, updated_at: now }
}

export function updateVaultSshServer(id: string, patch: Partial<Pick<VaultSshServer, 'name' | 'host' | 'port' | 'username' | 'ssh_key_id' | 'description'>>): boolean {
  const now = Math.floor(Date.now() / 1000)
  const sets: string[] = ['updated_at = ?']
  const params: unknown[] = [now]
  if (patch.name !== undefined)        { sets.push('name = ?');        params.push(patch.name) }
  if (patch.host !== undefined)        { sets.push('host = ?');        params.push(patch.host) }
  if (patch.port !== undefined)        { sets.push('port = ?');        params.push(patch.port) }
  if (patch.username !== undefined)    { sets.push('username = ?');    params.push(patch.username) }
  if (patch.ssh_key_id !== undefined)  { sets.push('ssh_key_id = ?'); params.push(patch.ssh_key_id) }
  if (patch.description !== undefined) { sets.push('description = ?'); params.push(patch.description) }
  params.push(id)
  return db.prepare(`UPDATE vault_ssh_servers SET ${sets.join(', ')} WHERE id = ?`).run(...params).changes > 0
}

export function deleteVaultSshServer(id: string): boolean {
  return db.prepare('DELETE FROM vault_ssh_servers WHERE id = ?').run(id).changes > 0
}

// --- Approvals (HITL) ---

export interface Approval {
  id: string
  agent_id: string
  category: string
  action_description: string
  action_payload: string | null
  status: 'pending' | 'approved' | 'rejected' | 'timeout'
  timeout_at: number | null
  telegram_message_id: number | null
  requested_at: number
  resolved_at: number | null
  resolved_by: string | null
  // f2c5edb0: who consumed the approval and with which letter; they pair with
  // consumed_at below. Optional in the type only: a row read from the DB always
  // carries both (NULL until consumed); hand-built literals made before these
  // columns existed need not list them.
  consumed_by?: string | null
  consumed_ref?: string | null
  content_hash: string | null
  consumed_at: number | null
  // The sub-agent allowed to consume this row with its own token; NULL = none.
  // Optional in the type only, like consumed_by above.
  for_agent?: string | null
}

export function createApproval(params: {
  id: string
  agent_id: string
  category: string
  action_description: string
  action_payload?: string | null
  timeout_at?: number | null
  content_hash?: string | null
  for_agent?: string | null
}): Approval {
  const now = Math.floor(Date.now() / 1000)
  db.prepare(`
    INSERT INTO approvals (id, agent_id, category, action_description, action_payload, timeout_at, requested_at, content_hash, for_agent)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(
    params.id,
    params.agent_id,
    params.category,
    params.action_description,
    params.action_payload ?? null,
    params.timeout_at ?? null,
    now,
    params.content_hash ?? null,
    params.for_agent ?? null,
  )
  return {
    id: params.id,
    agent_id: params.agent_id,
    category: params.category,
    action_description: params.action_description,
    action_payload: params.action_payload ?? null,
    status: 'pending',
    timeout_at: params.timeout_at ?? null,
    telegram_message_id: null,
    requested_at: now,
    resolved_at: null,
    resolved_by: null,
    consumed_by: null,
    consumed_ref: null,
    content_hash: params.content_hash ?? null,
    consumed_at: null,
    for_agent: params.for_agent ?? null,
  }
}

export function getApproval(id: string): Approval | undefined {
  return db.prepare('SELECT * FROM approvals WHERE id = ?').get(id) as Approval | undefined
}

export function resolveApproval(id: string, status: 'approved' | 'rejected' | 'timeout', resolvedBy: string, telegramMessageId?: number | null): boolean {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(`
    UPDATE approvals
    SET status = ?, resolved_at = ?, resolved_by = ?,
        telegram_message_id = COALESCE(?, telegram_message_id)
    WHERE id = ? AND status = 'pending'
  `).run(status, now, resolvedBy, telegramMessageId ?? null, id).changes > 0
}

// APPROVALSLACK1030 (2): the posted request (approval_slack_posts).
export interface ApprovalSlackPostRow {
  approval_id: string
  channel: string
  ts: string
  text_sha256: string
  owner_user_id: string
  bot_user_id: string
  posted_at: number
  decided_at: number | null
  decision: string | null
  last_checked_ms: number | null
  content_basis: string | null
  reaction_mode: number
  reply_mode: number
  decided_by_ts: string | null
  binding: string | null
  notice_ts: string | null
  lang: string | null
}

export function recordApprovalSlackPost(p: {
  approvalId: string; channel: string; ts: string; textSha256: string; ownerUserId: string; botUserId: string
  contentBasis?: string; reactionMode?: boolean; replyMode?: boolean; lang?: 'hu' | 'en'
}): boolean {
  return db.prepare(`
    INSERT OR IGNORE INTO approval_slack_posts (approval_id, channel, ts, text_sha256, owner_user_id, bot_user_id, posted_at, content_basis, reaction_mode, reply_mode, lang)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(p.approvalId, p.channel, p.ts, p.textSha256, p.ownerUserId, p.botUserId, Math.floor(Date.now() / 1000),
    p.contentBasis ?? null, p.reactionMode === false ? 0 : 1, p.replyMode === true ? 1 : 0, p.lang === 'en' ? 'en' : null).changes > 0
}

/**
 * Posts still waiting for the owner: undecided, the request pending and not timed out. The least recently checked come
 * first (never checked before any checked one), then the oldest: a sweep takes the head of this list and stamps what it
 * checked, so every pending post is reached within ceil(pending / SWEEP_MAX_PER_ROUND) rounds, however many older
 * requests the owner leaves unanswered (Dani 66059: oldest-first starved a newer request until the old ones expired).
 */
export function pendingApprovalSlackPosts(limit = 50): ApprovalSlackPostRow[] {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(`
    SELECT p.* FROM approval_slack_posts p JOIN approvals a ON a.id = p.approval_id
    WHERE p.decided_at IS NULL AND a.status = 'pending' AND (a.timeout_at IS NULL OR a.timeout_at > ?)
    ORDER BY COALESCE(p.last_checked_ms, 0) ASC, p.posted_at ASC, p.rowid ASC LIMIT ?
  `).all(now, limit) as ApprovalSlackPostRow[]
}

export function getApprovalSlackPost(approvalId: string): ApprovalSlackPostRow | undefined {
  return db.prepare('SELECT * FROM approval_slack_posts WHERE approval_id = ?').get(approvalId) as ApprovalSlackPostRow | undefined
}

/** Stamps the moment the sweeper last asked Slack about this post (the rotation key of pendingApprovalSlackPosts). */
export function markApprovalSlackPostChecked(approvalId: string, atMs: number = Date.now()): void {
  db.prepare('UPDATE approval_slack_posts SET last_checked_ms = ? WHERE approval_id = ?').run(atMs, approvalId)
}

/** The server's own thread notice on [approvalId]'s post (the one non-owner message the thread may hold). */
export function setApprovalSlackNotice(approvalId: string, ts: string): void {
  db.prepare('UPDATE approval_slack_posts SET notice_ts = ? WHERE approval_id = ? AND notice_ts IS NULL').run(ts, approvalId)
}

export type SlackDecisionOutcome = 'recorded' | 'already_decided' | 'reply_already_used'

/**
 * One decision from Slack, in ONE transaction (APPROVALSLACK1030 B, egm M7): the post row closes once, with the owner
 * message that decided (unique per channel: one owner message, one decision); then the request is resolved, and an
 * approval only while it is still pending and not past its timeout (the Slack reads before this were async). The
 * second return value says whether the request itself changed.
 */
export function decideApprovalFromSlack(p: {
  approvalId: string; decision: string; status: 'approved' | 'rejected'; resolvedBy: string
  decidedByTs?: string | null; binding?: string | null
}): { outcome: SlackDecisionOutcome; changed: boolean } {
  const now = Math.floor(Date.now() / 1000)
  try {
    return db.transaction(() => {
      const closed = db.prepare(`
        UPDATE approval_slack_posts SET decided_at = ?, decision = ?, decided_by_ts = ?, binding = ?
        WHERE approval_id = ? AND decided_at IS NULL
      `).run(now, p.decision, p.decidedByTs ?? null, p.binding ?? null, p.approvalId).changes > 0
      if (!closed) return { outcome: 'already_decided' as const, changed: false }
      const changed = db.prepare(`
        UPDATE approvals SET status = ?, resolved_at = ?, resolved_by = ?
        WHERE id = ? AND status = 'pending' AND (? = 'rejected' OR timeout_at IS NULL OR timeout_at > ?)
      `).run(p.status, now, p.resolvedBy, p.approvalId, p.status, now).changes > 0
      return { outcome: 'recorded' as const, changed }
    })()
  } catch (err) {
    if (err instanceof Error && /UNIQUE constraint failed/.test(err.message)) return { outcome: 'reply_already_used', changed: false }
    throw err
  }
}

// The CREATE path stamps the owner-notification message id onto the row
// (APPROVALVAK821): until this existed, telegram_message_id was only writable
// through resolveApproval, so a pending request could never carry it.
export function setApprovalTelegramMessageId(id: string, telegramMessageId: number): boolean {
  return db.prepare('UPDATE approvals SET telegram_message_id = ? WHERE id = ?')
    .run(telegramMessageId, id).changes > 0
}

// Card 68254bd7 (MikroB 14841, RedHat NO-GO 14837): the same approved-unconsumed-in-window-
// content-hash pattern scripts/hooks/email-approval-gate.py already uses for outgoing email,
// now needed from TypeScript (POST /api/fleet/import?apply=true). Mirrors that hook's own SQL
// exactly (category/status/content_hash/consumed_at/resolved_at-window), so a caller only has
// to supply the two things that differ per use: the category and the window.
export function findConsumableApproval(category: string, contentHash: string, windowSeconds: number): Approval | undefined {
  const cutoff = Math.floor(Date.now() / 1000) - windowSeconds
  return db.prepare(`
    SELECT * FROM approvals
    WHERE category = ? AND status = 'approved' AND content_hash = ?
      AND consumed_at IS NULL AND resolved_at >= ?
    ORDER BY resolved_at DESC LIMIT 1
  `).get(category, contentHash, cutoff) as Approval | undefined
}

// M2 (2a80c6cb): status/window/audit-guarded one-shot consume for non-email categories.
// Mirrors consumeEmailSendApproval: the conditional UPDATE is the whole decision (race-safe),
// approval_events row written on success AND refusal, status='approved' + resolved_at window
// enforced inside the transaction.
export function consumeApproval(params: {
  id: string
  category: string
  consumer: string
  windowSeconds: number
  nowS?: number
}): ApprovalConsumeResult {
  const now = params.nowS ?? Math.floor(Date.now() / 1000)
  return db.transaction((): ApprovalConsumeResult => {
    const changes = db.prepare(`
      UPDATE approvals SET consumed_at = ?, consumed_by = ?
       WHERE id = ? AND category = ? AND status = 'approved' AND consumed_at IS NULL
         AND resolved_at IS NOT NULL AND resolved_at >= ?
    `).run(now, params.consumer, params.id, params.category, now - params.windowSeconds).changes
    const event = db.prepare(`
      INSERT INTO approval_events (approval_id, event, reason, actor, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `)
    const row = getApproval(params.id)
    if (changes === 1) {
      event.run(params.id, 'consumed', null, params.consumer, null, now)
      return { ok: true, approval: row }
    }
    let reason: ApprovalConsumeRefusal
    if (!row) reason = 'not_found'
    else if (row.category !== params.category) reason = 'wrong_category'
    else if (row.consumed_at != null) reason = 'already_consumed'
    else if (row.status !== 'approved') reason = 'not_approved'
    else reason = 'expired'
    if (row) event.run(params.id, 'consume_refused', reason, params.consumer, null, now)
    return { ok: false, reason, approval: row }
  })()
}

// A pending request for the SAME category+hash already exists -- reused so a caller retrying
// before the owner has acted does not spam a fresh Telegram ping on every retry (mirrors the
// email gate's own standing-recipient dedup, email-approval-gate.py lines ~411-412).
export function findPendingApproval(category: string, contentHash: string): Approval | undefined {
  return db.prepare(`
    SELECT * FROM approvals WHERE category = ? AND content_hash = ? AND status = 'pending'
    ORDER BY requested_at DESC LIMIT 1
  `).get(category, contentHash) as Approval | undefined
}

export function listApprovals(opts: {
  agent_id?: string
  category?: string
  status?: string
  limit?: number
}): Approval[] {
  const conditions: string[] = []
  const params: unknown[] = []
  if (opts.agent_id) { conditions.push('agent_id = ?'); params.push(opts.agent_id) }
  if (opts.category) { conditions.push('category = ?'); params.push(opts.category) }
  if (opts.status) { conditions.push('status = ?'); params.push(opts.status) }
  const where = conditions.length ? `WHERE ${conditions.join(' AND ')}` : ''
  const limit = Math.min(opts.limit ?? 100, 500)
  params.push(limit)
  return db.prepare(`SELECT * FROM approvals ${where} ORDER BY requested_at DESC LIMIT ?`).all(...params) as Approval[]
}

// Stamp trace context onto an agent_messages row that was created without one.
// Called by the message-router tick BEFORE delivery so the span is stamped
// exactly once (pending rows only -- delivered/done rows are already closed).
export function stampMessageTrace(
  id: number,
  traceId: string,
  spanId: string,
  parentSpanId: string | null,
): boolean {
  return db.prepare(`
    UPDATE agent_messages
       SET trace_id = ?, span_id = ?, parent_span_id = ?
     WHERE id = ? AND status = 'pending' AND trace_id IS NULL
  `).run(traceId, spanId, parentSpanId, id).changes > 0
}

export function expireTimedOutApprovals(): number {
  const now = Math.floor(Date.now() / 1000)
  return db.prepare(`
    UPDATE approvals SET status = 'timeout', resolved_at = ?
    WHERE status = 'pending' AND timeout_at IS NOT NULL AND timeout_at <= ?
  `).run(now, now).changes
}

// f2c5edb0: why a consume was refused. Classified AFTER the write failed, so
// the write itself never depends on a read that could go stale.
export type ApprovalConsumeRefusal =
  | 'not_found' | 'wrong_category' | 'already_consumed' | 'not_approved' | 'hash_mismatch' | 'expired'

export interface ApprovalConsumeResult {
  ok: boolean
  reason?: ApprovalConsumeRefusal
  approval?: Approval
}

// One-shot consumption of an email_send approval by the SEND path itself
// (f2c5edb0). The single conditional UPDATE is the whole decision: only the
// call that flips consumed_at from NULL wins, so two concurrent senders can
// never both get a yes. The conditions mirror the gate's find_and_consume
// (scripts/hooks/email-approval-gate.py): same category, approved, unconsumed,
// the exact content anchor, resolved inside the time window. A row the gate
// consumed is refused here and vice versa -- both read consumed_at IS NULL.
export function consumeEmailSendApproval(params: {
  id: string
  contentHash: string
  consumer: string
  messageId?: string | null
  windowSeconds: number
  nowS?: number
  // MARVEENGAPS1020 (a): the memory delete consumes a data_delete approval on
  // the same one-shot terms. Every existing caller is the email path.
  category?: string
}): ApprovalConsumeResult {
  const now = params.nowS ?? Math.floor(Date.now() / 1000)
  const ref = params.messageId ?? null
  const category = params.category ?? 'email_send'
  return db.transaction((): ApprovalConsumeResult => {
    const changes = db.prepare(`
      UPDATE approvals SET consumed_at = ?, consumed_by = ?, consumed_ref = ?
       WHERE id = ? AND category = ? AND status = 'approved' AND consumed_at IS NULL
         AND content_hash = ? AND resolved_at IS NOT NULL AND resolved_at >= ?
    `).run(now, params.consumer, ref, params.id, category, params.contentHash, now - params.windowSeconds).changes
    const event = db.prepare(`
      INSERT INTO approval_events (approval_id, event, reason, actor, ref, created_at) VALUES (?, ?, ?, ?, ?, ?)
    `)
    const row = getApproval(params.id)
    if (changes === 1) {
      event.run(params.id, 'consumed', null, params.consumer, ref, now)
      return { ok: true, approval: row }
    }
    let reason: ApprovalConsumeRefusal
    if (!row) reason = 'not_found'
    else if (row.category !== category) reason = 'wrong_category'
    else if (row.consumed_at != null) reason = 'already_consumed'
    else if (row.status !== 'approved') reason = 'not_approved'
    else if (row.content_hash !== params.contentHash) reason = 'hash_mismatch'
    else reason = 'expired'
    if (row) event.run(params.id, 'consume_refused', reason, params.consumer, ref, now)
    return { ok: false, reason, approval: row }
  })()
}

export interface ApprovalEvent {
  id: number
  approval_id: string
  event: 'consumed' | 'consume_refused' | 'consumed_backfill'
  reason: string | null
  actor: string | null
  ref: string | null
  created_at: number
}

export function listApprovalEvents(approvalId: string): ApprovalEvent[] {
  return db.prepare('SELECT * FROM approval_events WHERE approval_id = ? ORDER BY id').all(approvalId) as ApprovalEvent[]
}

// --- OTel Distributed Tracing (card def5a189) ---

export interface OtelSpan {
  trace_id: string
  span_id: string
  parent_span_id: string | null
  agent_id: string
  operation: string
  start_ms: number
  end_ms: number | null
  status: 'ok' | 'error' | 'timeout' | 'running'
  attributes: string | null
}

export function upsertOtelSpan(span: Omit<OtelSpan, 'end_ms' | 'status'> & { end_ms?: number | null; status?: OtelSpan['status'] }): void {
  db.prepare(`
    INSERT INTO otel_spans (trace_id, span_id, parent_span_id, agent_id, operation, start_ms, end_ms, status, attributes)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
    ON CONFLICT (trace_id, span_id) DO UPDATE SET
      end_ms = excluded.end_ms,
      status = excluded.status,
      attributes = COALESCE(excluded.attributes, otel_spans.attributes)
  `).run(
    span.trace_id, span.span_id, span.parent_span_id ?? null,
    span.agent_id, span.operation, span.start_ms,
    span.end_ms ?? null, span.status ?? 'running', span.attributes ?? null,
  )
}

export function closeOtelSpan(traceId: string, spanId: string, endMs: number, status: OtelSpan['status']): boolean {
  return db.prepare(`
    UPDATE otel_spans SET end_ms = ?, status = ? WHERE trace_id = ? AND span_id = ?
  `).run(endMs, status, traceId, spanId).changes > 0
}

/**
 * Close a span only if it is still open -- FIRST terminal event wins.
 *
 * Card dbc0b4bf. These spans are opened by the message router and measure the one thing this
 * table's own header calls it: inter-agent latency, send -> delivered. A message can ALSO be marked
 * done later via PUT /api/messages/:id, and closing again there would silently overwrite a measured
 * latency with a work duration -- two different quantities in one column, indistinguishable
 * afterwards. Whichever terminal event happens first is the one the span was measuring.
 *
 * Deliberately NOT a change to closeOtelSpan above: routes/spans.ts uses that function's return
 * value to detect "span does not exist yet" and falls back to an upsert-close, so making it
 * first-writer-wins there would send an already-closed span down the not-found path and rewrite it
 * anyway. External reporters keep the old, unconditional semantics.
 */
export function closeOtelSpanIfOpen(traceId: string, spanId: string, endMs: number, status: OtelSpan['status']): boolean {
  return db.prepare(`
    UPDATE otel_spans SET end_ms = ?, status = ?
    WHERE trace_id = ? AND span_id = ? AND end_ms IS NULL
  `).run(endMs, status, traceId, spanId).changes > 0
}

/**
 * One span by identity, or null. Card 63beeb8a.
 *
 * Exists so routes/spans.ts can tell "no such span" from "already closed" -- three states the
 * boolean returns of the two close helpers cannot distinguish between them. That distinction is the
 * whole point: closeOtelSpanIfOpen() returning false means EITHER, and the not-found branch of that
 * route creates-and-closes, so treating an already-closed span as not-found would rewrite the very
 * measurement the first-writer-wins rule exists to protect. The doc comment on closeOtelSpanIfOpen
 * above names that trap; this is what lets the route avoid it.
 */
export function getOtelSpan(traceId: string, spanId: string): OtelSpan | null {
  return (db.prepare('SELECT * FROM otel_spans WHERE trace_id = ? AND span_id = ?')
    .get(traceId, spanId) as OtelSpan | undefined) ?? null
}

export function getOtelTrace(traceId: string): OtelSpan[] {
  return db.prepare('SELECT * FROM otel_spans WHERE trace_id = ? ORDER BY start_ms ASC')
    .all(traceId) as OtelSpan[]
}

export interface OtelTraceSummary {
  trace_id: string
  root_operation: string
  root_agent: string
  start_ms: number
  end_ms: number | null
  span_count: number
  status: string
}

export function listOtelTraces(limit = 50): OtelTraceSummary[] {
  return db.prepare(`
    SELECT
      s.trace_id,
      s.operation  AS root_operation,
      s.agent_id   AS root_agent,
      s.start_ms,
      (SELECT MAX(end_ms) FROM otel_spans WHERE trace_id = s.trace_id) AS end_ms,
      (SELECT COUNT(*)    FROM otel_spans WHERE trace_id = s.trace_id) AS span_count,
      CASE
        WHEN EXISTS (SELECT 1 FROM otel_spans WHERE trace_id = s.trace_id AND status = 'error')   THEN 'error'
        WHEN EXISTS (SELECT 1 FROM otel_spans WHERE trace_id = s.trace_id AND status = 'timeout') THEN 'timeout'
        WHEN EXISTS (SELECT 1 FROM otel_spans WHERE trace_id = s.trace_id AND status = 'running') THEN 'running'
        ELSE 'ok'
      END AS status
    FROM otel_spans s
    WHERE s.parent_span_id IS NULL
    ORDER BY s.start_ms DESC
    LIMIT ?
  `).all(limit) as OtelTraceSummary[]
}

// --- Fleet PR-throughput ledger (PRLEDGER907) --------------------------------

export interface PrLedgerRow {
  repo: string
  number: number
  closed_date: string
  base_branch: string
  author: string | null
  additions: number | null
  deletions: number | null
  files: number | null
  state: 'merged' | 'closed'
  title: string | null
  is_live: number
  live_since: string | null
  measured_at: number
}

export interface PrLedgerSummary { closed: number; merged: number; rejected: number; live: number }

/**
 * Read-only window query over the ledger: inclusive [from, to] on closed_date
 * (YYYY-MM-DD), optional repo filter. The summary is derived from the SAME
 * row set the caller gets, so the numbers and the list cannot disagree.
 */
export function listPrLedger(from: string, to: string, repo?: string): { rows: PrLedgerRow[]; summary: PrLedgerSummary } {
  const rows = (repo
    ? db.prepare('SELECT * FROM pr_ledger WHERE closed_date BETWEEN ? AND ? AND repo = ? ORDER BY closed_date DESC, repo, number DESC').all(from, to, repo)
    : db.prepare('SELECT * FROM pr_ledger WHERE closed_date BETWEEN ? AND ? ORDER BY closed_date DESC, repo, number DESC').all(from, to)
  ) as PrLedgerRow[]
  let merged = 0, live = 0
  for (const r of rows) { if (r.state === 'merged') merged++; if (r.is_live) live++ }
  return { rows, summary: { closed: rows.length, merged, rejected: rows.length - merged, live } }
}

// --- Control-bot custom commands (CMD920 3.12) ---
// Times are epoch ms. `last_run_definition_at` is the `updated_at` the owner
// last ran: a definition changed since then is not sent without asking once.

export interface CustomCommandRow {
  id: number
  name: string
  description: string
  kind: 'actions' | 'prompt'
  body: string
  enabled: number
  created_at: number
  updated_at: number
  updated_by: string
  last_run_at: number | null
  last_run_definition_at: number | null
}

export function listCustomCommands(): CustomCommandRow[] {
  return db.prepare('SELECT * FROM custom_commands ORDER BY name').all() as CustomCommandRow[]
}

export function getCustomCommand(name: string): CustomCommandRow | undefined {
  return db.prepare('SELECT * FROM custom_commands WHERE name = ?').get(name) as CustomCommandRow | undefined
}

export function countCustomCommands(): number {
  return (db.prepare('SELECT COUNT(*) AS n FROM custom_commands').get() as { n: number }).n
}

export function insertCustomCommand(c: {
  name: string
  description: string
  kind: 'actions' | 'prompt'
  body: string
  enabled: boolean
  updatedBy: string
  now?: number
}): CustomCommandRow {
  const now = c.now ?? Date.now()
  db.prepare(
    `INSERT INTO custom_commands (name, description, kind, body, enabled, created_at, updated_at, updated_by)
     VALUES (?, ?, ?, ?, ?, ?, ?, ?)`,
  ).run(c.name, c.description, c.kind, c.body, c.enabled ? 1 : 0, now, now, c.updatedBy)
  return getCustomCommand(c.name)!
}

export function updateCustomCommand(
  name: string,
  fields: { description?: string; kind?: 'actions' | 'prompt'; body?: string; enabled?: boolean },
  updatedBy: string,
  now = Date.now(),
): CustomCommandRow | undefined {
  const cur = getCustomCommand(name)
  if (!cur) return undefined
  db.prepare(
    `UPDATE custom_commands SET description = ?, kind = ?, body = ?, enabled = ?, updated_at = ?, updated_by = ? WHERE name = ?`,
  ).run(
    fields.description ?? cur.description,
    fields.kind ?? cur.kind,
    fields.body ?? cur.body,
    fields.enabled === undefined ? cur.enabled : (fields.enabled ? 1 : 0),
    now, updatedBy, name,
  )
  return getCustomCommand(name)
}

export function deleteCustomCommand(name: string): boolean {
  return db.prepare('DELETE FROM custom_commands WHERE name = ?').run(name).changes > 0
}

export function markCustomCommandRun(name: string, runAt: number, definitionAt: number): void {
  db.prepare('UPDATE custom_commands SET last_run_at = ?, last_run_definition_at = ? WHERE name = ?').run(runAt, definitionAt, name)
}

/**
 * Claim one Telegram message as the evidence of an owner WRITE command. True
 * only for the first claim of that (chat, message); every later one is false
 * (web/write-evidence.ts, single use). Rows older than a day are pruned on
 * the way: the evidence window is minutes, so an older row cannot matter.
 */
export function claimCommandWriteEvidence(chatId: string, messageId: string, nowMs: number): boolean {
  db.prepare('DELETE FROM command_write_evidence WHERE used_at < ?').run(nowMs - 24 * 60 * 60 * 1000)
  const r = db.prepare(
    'INSERT OR IGNORE INTO command_write_evidence (chat_id, message_id, used_at) VALUES (?, ?, ?)',
  ).run(chatId, messageId, nowMs)
  return r.changes === 1
}

// --- Telegram outbox (card ea3e7316) ---

export interface TelegramOutboxRow {
  id: number
  chat_id: string
  text: string
  idempotency_key: string
  status: 'pending' | 'sent' | 'failed'
  attempts: number
  next_retry_at: number
  message_id: number | null
  last_error: string | null
  created_at: number
  sent_at: number | null
}

/**
 * Enqueues a Telegram send, or returns the EXISTING row if idempotency_key was
 * already seen (no duplicate row, no reset of its attempts/status -- a retried
 * enqueue of the same logical message is a no-op, not a fresh send).
 */
export function enqueueTelegramOutbox(chatId: string, text: string, idempotencyKey: string, now = Date.now()): TelegramOutboxRow {
  db.prepare(
    `INSERT INTO telegram_outbox (chat_id, text, idempotency_key, status, attempts, next_retry_at, created_at)
     VALUES (?, ?, ?, 'pending', 0, ?, ?)
     ON CONFLICT(idempotency_key) DO NOTHING`,
  ).run(chatId, text, idempotencyKey, now, now)
  return db.prepare('SELECT * FROM telegram_outbox WHERE idempotency_key = ?').get(idempotencyKey) as TelegramOutboxRow
}

export function getTelegramOutboxRow(id: number): TelegramOutboxRow | undefined {
  return db.prepare('SELECT * FROM telegram_outbox WHERE id = ?').get(id) as TelegramOutboxRow | undefined
}

/**
 * Rows due for a delivery attempt right now, oldest first -- but a row is
 * skipped if an EARLIER (lower id) pending row for the SAME chat_id exists,
 * due or not (CYBERSEC/CYBERED NO-GO 35157 F-E, RedHat 22517): per-chat
 * order must hold under retry, so a later row of the same chat waits until
 * the earlier one reaches a terminal state (sent, or 'failed' after
 * MAX_ATTEMPTS), instead of jumping ahead while the earlier one is still
 * mid-backoff. Other chats are unaffected -- the NOT EXISTS is scoped to
 * chat_id.
 */
export function listDueTelegramOutbox(now = Date.now(), limit = 25): TelegramOutboxRow[] {
  return db.prepare(
    `SELECT * FROM telegram_outbox t
     WHERE t.status = 'pending' AND t.next_retry_at <= ?
       AND NOT EXISTS (
         SELECT 1 FROM telegram_outbox e
         WHERE e.chat_id = t.chat_id AND e.status = 'pending' AND e.id < t.id
       )
     ORDER BY t.id ASC LIMIT ?`,
  ).all(now, limit) as TelegramOutboxRow[]
}

export function markTelegramOutboxSent(id: number, messageId: number | null, now = Date.now()): void {
  db.prepare(
    `UPDATE telegram_outbox SET status = 'sent', message_id = ?, sent_at = ?, last_error = NULL WHERE id = ?`,
  ).run(messageId, now, id)
}

/**
 * Records a failed delivery attempt and schedules the next one. Stays
 * 'pending' (not 'failed') -- the caller (drainTelegramOutboxOnce) is the one
 * that decides when attempts has crossed MAX_ATTEMPTS and switches to
 * markTelegramOutboxTerminallyFailed instead of calling this again.
 */
export function markTelegramOutboxFailed(id: number, sanitizedError: string, nextRetryAt: number): number {
  db.prepare(
    `UPDATE telegram_outbox SET attempts = attempts + 1, last_error = ?, next_retry_at = ? WHERE id = ?`,
  ).run(sanitizedError, nextRetryAt, id)
  return (db.prepare('SELECT attempts FROM telegram_outbox WHERE id = ?').get(id) as { attempts: number }).attempts
}

/**
 * Terminal give-up (CYBERSEC/CYBERED NO-GO 35157 F-F, RedHat 22517): after
 * MAX_ATTEMPTS consecutive failures, status becomes 'failed' -- a reserved
 * value the schema already had but nothing wrote -- instead of retrying
 * every 300s forever. `attempts` still increments so the row's history is
 * accurate; `next_retry_at` is left as-is (the row is no longer selected by
 * listDueTelegramOutbox once its status is not 'pending').
 */
export function markTelegramOutboxTerminallyFailed(id: number, sanitizedError: string): number {
  db.prepare(
    `UPDATE telegram_outbox SET status = 'failed', attempts = attempts + 1, last_error = ? WHERE id = ?`,
  ).run(sanitizedError, id)
  return (db.prepare('SELECT attempts FROM telegram_outbox WHERE id = ?').get(id) as { attempts: number }).attempts
}

/**
 * Retention (CYBERSEC/CYBERED NO-GO 35157 F-G, RedHat 22517): a row that has
 * reached a terminal state (sent or failed) loses its message TEXT once it is
 * older than `olderThanMs` -- the receipt (id, chat_id, status, attempts,
 * message_id, sent_at, created_at) is kept, only the body is redacted. A
 * 'pending' row (still retrying) is never touched, regardless of age.
 */
export function redactStaleTelegramOutboxText(now: number, olderThanMs: number): number {
  const cutoff = now - olderThanMs
  const res = db.prepare(
    `UPDATE telegram_outbox SET text = ''
     WHERE status IN ('sent', 'failed') AND text != '' AND COALESCE(sent_at, created_at) < ?`,
  ).run(cutoff)
  return res.changes
}
