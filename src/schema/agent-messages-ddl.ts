// Single source of truth for the `agent_messages` table shape (card 26ad5302).
//
// Two SEPARATE processes each create this table defensively: the dashboard (src/db.ts, the
// owner) and the channel-coordinator (src/channel-coordinator/ingest.ts, which races the
// dashboard at boot -- see that file's own comment for why it has a CREATE TABLE at all). Before
// this file, each hand-copied a DDL string with a comment asserting "identical schema"; nothing
// enforced that, and it drifted silently -- two indexes and the origin_note column were added to
// db.ts's copy and never to ingest.ts's, so a coordinator that won the boot race created a table
// missing both. Both files now execute this SAME array, in order, so that kind of drift is
// structurally impossible instead of a hoped-for invariant nobody re-checks.
//
// Every statement here is safe to re-run on an already-current database: CREATE TABLE/INDEX use
// IF NOT EXISTS, and SQLite has no "ADD COLUMN IF NOT EXISTS", so the ALTER statements are kept
// separate and the caller wraps each in try/catch, swallowing the "duplicate column" error.

export const AGENT_MESSAGES_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS agent_messages (
    id INTEGER PRIMARY KEY AUTOINCREMENT,
    from_agent TEXT NOT NULL,
    to_agent TEXT NOT NULL,
    content TEXT NOT NULL,
    status TEXT NOT NULL DEFAULT 'pending' CHECK(status IN ('pending','delivered','done','failed')),
    result TEXT,
    created_at INTEGER NOT NULL,
    delivered_at INTEGER,
    completed_at INTEGER
  )`,
  `CREATE INDEX IF NOT EXISTS idx_agent_messages_status ON agent_messages(status, to_agent)`,
  // Composite index for thread-listing queries that filter on (from_agent, to_agent) without a
  // status predicate -- the status index above does not cover these and causes full table scans
  // at scale.
  `CREATE INDEX IF NOT EXISTS idx_agent_messages_thread ON agent_messages(from_agent, to_agent, created_at)`,
  // getRecipientQueueState runs RECIPIENT_LATENCY_SQL on every POST /api/messages, synchronously.
  // Without this index it is a full scan plus a temp B-tree for the ORDER BY (measured upstream:
  // ~15-18 ms at 33k rows); with it, an index lookup read newest-first.
  `CREATE INDEX IF NOT EXISTS idx_agent_messages_delivered ON agent_messages(to_agent, delivered_at)`,
]

// Columns added after the original CREATE TABLE. Each caller must wrap these in try/catch (see
// module comment above) -- there is no portable "add column if missing" in SQLite DDL.
export const AGENT_MESSAGES_ALTER_COLUMNS: readonly string[] = [
  // Card 06f062e4: optional, self-declared attributability tag for a sub-agent sharing its
  // parent's from_agent string. Not a trust boundary -- see db.ts's fuller comment at the call site.
  `ALTER TABLE agent_messages ADD COLUMN origin_note TEXT`,
  // Card def5a189: distributed trace context propagated by the message-router middleware.
  `ALTER TABLE agent_messages ADD COLUMN trace_id TEXT`,
  `ALTER TABLE agent_messages ADD COLUMN span_id TEXT`,
  `ALTER TABLE agent_messages ADD COLUMN parent_span_id TEXT`,
  // Card 3bd457ed (parent dc35fa1a): does this message ask for an IMMEDIATE
  // interruption of the receiver, or is it content for the receiver's next
  // natural check? 1 = wake (every message before this column existed, and
  // every caller that does not say otherwise), 0 = deliver silently.
  //
  // NOT NULL DEFAULT 1 is what makes the migration bit-identical for existing
  // rows: SQLite backfills the default into every already-present row, so an
  // old row reads back as a waking message rather than as NULL, and no reader
  // has to guess what a NULL here would have meant.
  `ALTER TABLE agent_messages ADD COLUMN wake INTEGER NOT NULL DEFAULT 1`,
  // Card ad771121: delivery priority. 0 = normal: the default, and what every caller that sends no
  // priority gets, i.e. today's FIFO unchanged. 1 = high: delivered ahead of the recipient's normal
  // rows, FIFO among the high ones. Existing rows read as 0 (normal).
  `ALTER TABLE agent_messages ADD COLUMN priority INTEGER NOT NULL DEFAULT 0`,
  // Card 795d1f48 (a): an URGENT row, which the router types into a BUSY pane with the existing writer (the general form
  // of the 71263d15 STOP path). Only an in-process writer (createAgentMessage with urgent) or a POST on a device key the
  // install lists (MESSAGE_URGENT_DEVICE_IDS, routes/messages.ts) can set it; the shared dashboard token cannot, so a 1
  // here is authenticated by construction. 0 for every older row.
  `ALTER TABLE agent_messages ADD COLUMN urgent INTEGER NOT NULL DEFAULT 0`,
  // Card 71263d15 (C), 795d1f48: 1 = a STOP an authenticated writer created. A "[STOP]" row
  // reaches a BUSY pane (message-router-window.ts isStopMessage), so the privilege cannot rest on
  // the content prefix plus the self-declared from: the shared dashboard token lets any holder
  // POST from:"<main agent>". Only an in-process writer (createAgentMessage with stopAuthorized)
  // sets it; POST /api/messages never does, so a 1 here is authenticated by construction.
  // 0 for every older row.
  `ALTER TABLE agent_messages ADD COLUMN stop_authorized INTEGER NOT NULL DEFAULT 0`,
  // Koteg 27 (upstream #2194), F9: when the recipient was seen to have the message
  // (message-seen-sweep.ts). NULL until seen, so an old row reads as unseen rather than guessing.
  `ALTER TABLE agent_messages ADD COLUMN seen_at INTEGER`,
  // Federated inbound rows: the sending peer's message id (the inbox `ref`), stored so the
  // completion receipt sent back over the bridge names the message the PEER knows -- our local
  // id means nothing on the other system. Null for local rows and for federated rows from before.
  `ALTER TABLE agent_messages ADD COLUMN remote_ref TEXT`,
  // Card cbeccdfc (Restart protocol F3, parent 2658f4f8, plan 41735 R7): an opaque drain id,
  // present only on a "stop at a safe point" shutdown broadcast. Structural, not text-matched:
  // agent-boot-reconcile.sh closes any PENDING row carrying one instead of letting a fresh boot
  // deliver a stop order for a shutdown that already happened. Settable only via an in-process
  // writer or a device key listed in MESSAGE_DRAIN_DEVICE_IDS (routes/messages.ts) -- the shared
  // dashboard token cannot set it, same authentication shape as stop_authorized/urgent above.
  // NULL for every row that is not a drain broadcast (the overwhelming majority).
  `ALTER TABLE agent_messages ADD COLUMN drain_id TEXT`,
  // Card 26ad5302 follow-up: message-requeue-sweep (db.ts) revives a stuck failed row at most
  // once. requeued_at is set the moment it is revived back to pending; requeue_skipped_at is set
  // instead on a later failure once the one-shot revival is already used, so the row stays
  // failed for good rather than looping forever. Both NULL for every row the sweep has not
  // touched. These were originally added inline in db.ts instead of here, which is exactly the
  // drift class this file exists to prevent: the channel-coordinator process never got them.
  `ALTER TABLE agent_messages ADD COLUMN requeued_at INTEGER`,
  `ALTER TABLE agent_messages ADD COLUMN requeue_skipped_at INTEGER`,
  // Card 95b9cdb7: set by the bot-loop guard (web/bot-loop-guard.ts) when it holds this row for
  // exceeding its pair's sliding-window budget -- the epoch second the hold ends. NULL for every
  // row the guard never held (the overwhelming majority, and every row while the guard is off,
  // which is the default). The row's `status` stays 'pending' throughout: see getPendingMessages
  // in db.ts for why no new status value was added.
  `ALTER TABLE agent_messages ADD COLUMN held_until INTEGER`,
  // card e3639e67 merge: affects_current_work was added inline in db.ts instead of here -- the
  // exact drift class this file exists to prevent, so the coordinator process never got it.
  // Self-declared free text (not a trust boundary), read by the busy-pane heuristic to decide
  // whether an incoming message should be folded into the current turn's context.
  `ALTER TABLE agent_messages ADD COLUMN affects_current_work TEXT`,
]

// Card 95b9cdb7: the bot-loop guard's per-pair sliding-window state, one row per unordered
// (from, to) pair. Separate table, not columns on agent_messages, because this is PAIR state
// (shared by every message between the two agents), not per-message state.
export const BOT_LOOP_PAIRS_DDL: readonly string[] = [
  `CREATE TABLE IF NOT EXISTS bot_loop_pairs (
    pair_key TEXT PRIMARY KEY,
    window_start INTEGER NOT NULL,
    count INTEGER NOT NULL,
    cooldown_until INTEGER,
    last_notice_at INTEGER
  )`,
]
