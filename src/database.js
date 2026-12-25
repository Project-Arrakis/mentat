import Database from "better-sqlite3";
import { createHash } from "node:crypto";
import { readFileSync, existsSync, mkdirSync } from "node:fs";
import { dirname } from "node:path";
import { encryptWithDEK, decryptWithDEK, activeKeyVersion, constantTimeStringsEqual, isEncryptionConfigured } from "./secretsCrypto.js";
import { consoleUrlHash, parseControlKey } from "./consoleControlSignature.js";

const SCHEMA_VERSION = 9;

const SCHEMA = `
PRAGMA journal_mode = WAL;
PRAGMA foreign_keys = ON;

CREATE TABLE IF NOT EXISTS schema_version (
  version INTEGER PRIMARY KEY
);

CREATE TABLE IF NOT EXISTS guilds (
  guild_id TEXT PRIMARY KEY,
  guild_name TEXT NOT NULL DEFAULT '',
  console_url TEXT NOT NULL DEFAULT '',
  adapter_token TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  -- stats_push_secret (schema v6, mentat#276): deliberately nullable with
  -- NO default, unlike adapter_token/access_token above -- NULL means
  -- "this operator has not opted into live-stats sharing," and the
  -- inbound push route's auth check treats NULL/empty identically as
  -- "not configured." A NOT NULL DEFAULT '' column (this table's usual
  -- convention) would blur that distinction. See the v5->v6 migration
  -- below for why a fresh CREATE TABLE here is not sufficient on its own
  -- for existing installs.
  stats_push_secret TEXT,
  -- Minimal audit trail of the consent decision itself (Layer 1 GRC
  -- finding #15) -- set on opt-in/opt-out, NOT touched on every push, so
  -- these are genuinely "when did this operator make this choice," not a
  -- last-activity timestamp.
  stats_sharing_opted_in_at TEXT,
  stats_sharing_opted_out_at TEXT
);

CREATE TABLE IF NOT EXISTS guild_roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
  role_type TEXT NOT NULL CHECK(role_type IN ('observer', 'admin', 'owner', 'moderator')),
  role_id TEXT NOT NULL,
  UNIQUE(guild_id, role_type, role_id)
);

CREATE TABLE IF NOT EXISTS guild_settings (
  guild_id TEXT PRIMARY KEY REFERENCES guilds(guild_id) ON DELETE CASCADE,
  rbac_mode TEXT NOT NULL DEFAULT 'restricted' CHECK(rbac_mode IN ('restricted', 'open')),
  default_ephemeral INTEGER NOT NULL DEFAULT 1,
  schedule_type TEXT NOT NULL DEFAULT 'none',
  schedule_channel TEXT NOT NULL DEFAULT '',
  schedule_interval_ms INTEGER NOT NULL DEFAULT 1800000,
  announcements_enabled INTEGER NOT NULL DEFAULT 0,
  announcements_channel TEXT NOT NULL DEFAULT '',
  cooldown_ms INTEGER NOT NULL DEFAULT 5000,
  admin_cooldown_ms INTEGER NOT NULL DEFAULT 1000,
  faction TEXT NOT NULL DEFAULT '' CHECK(faction IN ('', 'atreides', 'harkonnen', 'fremen')),
  -- on_duty_role_id (schema v9, mentat#372): the guild's single generic
  -- On Duty role, granted/removed alongside a per-service duty toggle --
  -- present here for a fresh install; the guarded ALTER TABLE below
  -- reaches an existing v8 install the same way v5->v6 did for faction.
  on_duty_role_id TEXT NOT NULL DEFAULT ''
);

CREATE INDEX IF NOT EXISTS idx_guild_roles_guild ON guild_roles(guild_id);
CREATE INDEX IF NOT EXISTS idx_guild_roles_type ON guild_roles(guild_id, role_type);

-- KEK/DEK hierarchy (schema v4, Phase 1 of the ecosystem-wide secrets
-- management epic -- see docs/design/pki-cmk-secrets-l1-design-audit-2026-08-08.md,
-- issues #107/#108/#109). Purely additive (CREATE TABLE IF NOT EXISTS);
-- existing operators' databases gain these three empty tables on next
-- start with zero data migration required, and every row remains
-- readable exactly as before (see secretsCrypto.js's decryptWithDEK(),
-- which transparently falls back to v1 single-key decryption for any
-- row that isn't v2-tagged).
--
-- key_versions: one row per KEK ever activated. Rotating the KEK
-- inserts a new row and marks the previous one retired_at (but never
-- deletes it -- old DEKs wrapped under a retired KEK must remain
-- unwrappable until every row using that version has been re-wrapped,
-- see rotate-keys.js).
CREATE TABLE IF NOT EXISTS key_versions (
  version INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  retired_at TEXT
);

-- secret_keys: the wrapped (KEK-encrypted) DEK for one specific
-- encrypted row/column, keyed by (table_name, row_key, column_name) so
-- one guild's adapter_token and its stats_push_secret each get their own
-- independent DEK -- compromising one wrapped DEK (or the KEK used to
-- unwrap it, absent the age identity) exposes only that one row, not
-- every secret in the database. row_key is stored as TEXT so it can hold
-- guilds.guild_id without a separate column per table. (oauth_sessions'
-- access_token was encrypted the same way until schema v7, when that
-- table moved to in-memory-only storage -- see database hardening notes
-- below the schema -- and stopped needing a DEK at all.)
CREATE TABLE IF NOT EXISTS secret_keys (
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  column_name TEXT NOT NULL,
  wrapped_dek TEXT NOT NULL,
  key_version INTEGER NOT NULL REFERENCES key_versions(version),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (table_name, row_key, column_name)
);

-- secret_access_log: append-only audit trail (GRC-2, issue #111) of
-- every decrypt/encrypt/rotate event against a KEK/DEK-protected
-- secret. Deliberately does NOT store the secret value itself, the DEK,
-- or the KEK -- only which row was touched, by which operation, and
-- when. event must be one of a fixed set so a bug elsewhere can't
-- silently write an unrecognized, unqueryable event name into this
-- table.
CREATE TABLE IF NOT EXISTS secret_access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  column_name TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('encrypt', 'decrypt', 'rotate', 'decrypt_failed')),
  key_version INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

CREATE INDEX IF NOT EXISTS idx_secret_access_log_row ON secret_access_log(table_name, row_key, column_name);
CREATE INDEX IF NOT EXISTS idx_secret_access_log_created ON secret_access_log(created_at);

-- live_messages (schema v8, mentat#370): shared "bot edits its own message
-- in place" infrastructure -- lets a feature (Coriolis countdown, and later
-- the Landsraad tracker/#the-atlas) look up a previously-posted message by
-- a stable key and edit it in place instead of posting a duplicate every
-- refresh. Purely additive (CREATE TABLE IF NOT EXISTS); rollback for this
-- one table alone, if ever needed, is a plain DROP TABLE IF EXISTS
-- live_messages -- no other table references it (no FK), and losing its
-- rows only means the next refresh posts a fresh message instead of
-- editing an old one, not a data-loss concern for anything else.
CREATE TABLE IF NOT EXISTS live_messages (
  guild_id TEXT NOT NULL,
  message_key TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (guild_id, message_key)
);

-- goals / goal_on_hand_entries / goal_audit_log (Phase 3, mentat goal/order
-- tracking -- see docs/superpowers/specs/2026-09-29-goal-order-tracking-design.md).
-- Purely additive (CREATE TABLE IF NOT EXISTS); no SCHEMA_VERSION bump
-- needed, matching the live_messages/key_versions precedent -- db.exec(SCHEMA)
-- runs unconditionally on every startup, so these appear automatically for
-- existing installs. Rollback, if ever needed: DROP TABLE IF EXISTS
-- goal_audit_log; DROP TABLE IF EXISTS goal_on_hand_entries; DROP TABLE IF
-- EXISTS goals; (child-then-parent order) -- zero blast radius on any other
-- feature, all three tables are mutually isolated from the rest of this schema.
CREATE TABLE IF NOT EXISTS goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('player', 'guild')),
  owner_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('craftable', 'simple')),
  -- Capped at 100,000, matching craftingCalculator.js's real MAX_QUANTITY --
  -- a higher cap here is schema-legal but permanently breaks
  -- resolveEffectiveOnHandCredit()/calculateCraftingPlan() for that goal.
  target_quantity INTEGER NOT NULL CHECK (target_quantity BETWEEN 1 AND 100000),
  station_tier TEXT,
  crafting_contract INTEGER NOT NULL DEFAULT 0,
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'archived')),
  -- created_by is audit-only -- NEVER used for authorization. Permission
  -- checks always compare against owner_id. See this table's own accessor
  -- functions (getGoalScoped/deleteGoalScoped) for the enforced invariant.
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
CREATE INDEX IF NOT EXISTS idx_goals_owner ON goals(owner_type, owner_id, status);

CREATE TABLE IF NOT EXISTS goal_on_hand_entries (
  goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  node TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 0 AND 100000),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (goal_id, node)
);

-- Append-only audit log. goal_id is deliberately NOT a foreign key -- this
-- table must survive a goal's hard-delete so a dispute about a deleted goal
-- still has something to check.
CREATE TABLE IF NOT EXISTS goal_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'on_hand_update', 'complete', 'delete')),
  actor_id TEXT NOT NULL,
  node TEXT,
  previous_quantity INTEGER,
  new_quantity INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX IF NOT EXISTS idx_goal_audit_log_goal ON goal_audit_log(goal_id);

-- service_channels / service_duty_status / service_applications
-- (schema v9, mentat#372): the generalized On Duty/Off Duty/Apply
-- button component backing every Chronicles of Kanly service channel.
-- See docs/design/service-duty-apply-component-l1-design-2026-09-15.md
-- for the full design and its Layer 1 audit findings register
-- (mentat#372 issue comments).
CREATE TABLE IF NOT EXISTS service_channels (
  guild_id TEXT NOT NULL,
  service_key TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  role_id TEXT NOT NULL,
  review_channel_id TEXT NOT NULL,
  status_message_id TEXT,
  requires_review INTEGER NOT NULL DEFAULT 1,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (guild_id, service_key)
);
-- Rollback: plain DROP TABLE IF EXISTS service_channels. No FK; losing
-- rows means every service channel loses its registry entry and must
-- be re-provisioned by the service-channel setup flow (draft #384) -- acceptable, no
-- in-game state depends on it.

CREATE TABLE IF NOT EXISTS service_duty_status (
  guild_id TEXT NOT NULL,
  service_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (guild_id, service_key, user_id)
);
-- Rollback: plain DROP TABLE IF EXISTS service_duty_status. No FK;
-- losing rows means every on-duty member appears off-duty until they
-- re-toggle -- acceptable, no persistent consequence beyond a stale
-- roster display.

CREATE TABLE IF NOT EXISTS service_applications (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL,
  service_key TEXT NOT NULL,
  applicant_id TEXT NOT NULL,
  character_name TEXT NOT NULL,
  proof_link TEXT,
  status TEXT NOT NULL DEFAULT 'pending',
  review_message_id TEXT,
  reviewed_by TEXT,
  reviewed_at TEXT,
  reason TEXT,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
-- The UNIQUE partial index is the real, authoritative guard against a
-- duplicate pending application (Layer 1 Architect/DBA/QA hats, all
-- three independently caught the earlier draft's missing UNIQUE
-- keyword) -- see the application-creation code in draft #384, which
-- MUST catch this constraint's violation, not just rely on a
-- pre-check. Verified directly against the real installed
-- better-sqlite3: violating this raises error.code ===
-- "SQLITE_CONSTRAINT_UNIQUE".
CREATE UNIQUE INDEX IF NOT EXISTS idx_service_applications_pending
  ON service_applications (guild_id, service_key, applicant_id)
  WHERE status = 'pending';
-- Rollback: plain DROP TABLE IF EXISTS service_applications (drops the
-- index with it). No FK; losing rows means in-flight applications
-- disappear and applicants would need to re-apply -- acceptable, no
-- in-game state depends on it.

-- console_control_keys / console_control_nonces / console_idempotency_results
-- (mentat#519) and console_registration_tombstones (mentat#523): signed console
-- control requests. New tables only, so like the goals tables above they need NO
-- SCHEMA_VERSION bump: db.exec(SCHEMA) creates them on every start, whatever the
-- version. v10 stays reserved for mentat#446 and v11 for the goal provenance
-- columns; bumping past them here would make their "version < N" steps skip.
-- Rollback: scripts/rollback-console-control.js.

-- The CHECK refuses the "plain:" form that encryptColumn() falls back to when
-- no encryption key is configured.
CREATE TABLE IF NOT EXISTS console_control_keys (
  guild_id TEXT PRIMARY KEY REFERENCES guilds(guild_id) ON DELETE CASCADE,
  control_key TEXT NOT NULL CHECK (control_key LIKE 'enc:%'),
  -- The registration the key came with (registrationRef()). A key whose guild
  -- row has since changed is ignored: older code, run after a rollback, can
  -- register another console without knowing about this table.
  registration_ref TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);

-- No foreign key on the next two: a used nonce and a stored result must
-- outlive the registration they belong to.
CREATE TABLE IF NOT EXISTS console_control_nonces (
  guild_id TEXT NOT NULL,
  nonce TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, nonce)
);
CREATE INDEX IF NOT EXISTS idx_console_control_nonces_expiry ON console_control_nonces(expires_at_ms);

CREATE TABLE IF NOT EXISTS console_idempotency_results (
  guild_id TEXT NOT NULL,
  idempotency_key TEXT NOT NULL,
  operation TEXT NOT NULL,
  request_hash TEXT NOT NULL,
  status_code INTEGER NOT NULL,
  response_json TEXT NOT NULL,
  expires_at_ms INTEGER NOT NULL,
  PRIMARY KEY (guild_id, idempotency_key)
);

-- What an unregister leaves behind for 30 days, so the console that
-- unregistered can still prove it. control_key is that console's key,
-- console_url_hash the consoleUrlHash() of its URL, result_json the answer
-- it was given. No foreign key: it must outlive the guild row.
CREATE TABLE IF NOT EXISTS console_registration_tombstones (
  guild_id TEXT PRIMARY KEY,
  control_key TEXT NOT NULL CHECK (control_key LIKE 'enc:%'),
  console_url_hash TEXT NOT NULL,
  result_json TEXT NOT NULL,
  unregistered_at_ms INTEGER NOT NULL,
  expires_at_ms INTEGER NOT NULL
);
`;

// ── Schema hardening (v7): what's NOT in the schema above, and why ──────
//
// Six tables that used to live here are gone as of v7 -- either deleted
// entirely or moved to in-memory JS state (see "Ephemeral in-memory
// state" below). None of this is data any operator needs to survive a
// process restart to be correct.
//
//   player_links            Confirmed dead code (zero callers anywhere in
//                            src/) -- see docs/multi-tenant-design.md.
//                            Player-linking has always actually lived in
//                            each operator's own Core Postgres
//                            (console.discord_account_links), reached via
//                            adapterClient.js. This table never needed to
//                            exist on this side at all.
//   guild_member_activity   Backed only guildFactionSync.js's cosmetic
//                            auto-detected themed-embed color -- the one
//                            table in this schema that read as "tracking
//                            who talks to the bot," for the least
//                            essential reason. Removed along with that
//                            feature; guild_settings.faction is still
//                            directly, manually settable.
//   oauth_sessions          Only needs to survive minutes during one live
//                            OAuth round-trip, never across a restart --
//                            now an in-memory Map with a short TTL.
//   bot_stats               A vanity command counter with no operational
//                            purpose -- now an in-memory counter that
//                            resets on restart, which is fine for a
//                            vanity counter.
//   stats_snapshot,         The public live-stats display cache. A
//   guild_stats_snapshot    restart means a brief "recomputing" gap, not
//                            lost data -- now in-memory Maps/values. The
//                            credential and consent state this feature
//                            depends on (guilds.stats_push_secret,
//                            stats_sharing_opted_in_at/opted_out_at)
//                            stays in SQLite, since THAT does need to
//                            survive a restart to mean anything.
//
// What's left on disk: schema_version, guilds (routing + the one real
// credential + the stats-sharing consent record), guild_roles,
// guild_settings, and the KEK/DEK bookkeeping tables backing whatever
// encrypted columns remain on guilds.

function ensureDataDir(dbPath) {
  const dir = dirname(dbPath);
  if (!existsSync(dir)) {
    mkdirSync(dir, { recursive: true });
  }
}

export function createDatabase(dbPath = "./data/acp.db") {
  ensureDataDir(dbPath);

  const db = new Database(dbPath);
  db.pragma("journal_mode = WAL");
  db.pragma("foreign_keys = ON");

  db.exec(SCHEMA);

  const currentVersion = db.prepare("SELECT version FROM schema_version LIMIT 1").get();
  if (!currentVersion) {
    db.prepare("INSERT INTO schema_version (version) VALUES (?)").run(SCHEMA_VERSION);
  } else if (currentVersion.version < 2) {
    try {
      db.prepare("ALTER TABLE guild_settings ADD COLUMN faction TEXT NOT NULL DEFAULT '' CHECK(faction IN ('', 'atreides', 'harkonnen', 'fremen'))").run();
      db.prepare("UPDATE schema_version SET version = 2").run();
    } catch {
      // Column may already exist from a previous migration attempt
    }
  }

  // v5->v6 (mentat#276): stats_push_secret / stats_sharing_opted_in_at /
  // stats_sharing_opted_out_at are new columns on the pre-existing guilds
  // table -- unlike v3/v4/v5's purely additive new *tables* below,
  // SCHEMA's own CREATE TABLE IF NOT EXISTS is a no-op for any operator
  // upgrading from an earlier version (it only fires on first creation),
  // so without this explicit ALTER TABLE step the columns would silently
  // never reach an existing install and the first
  // `SELECT stats_push_secret FROM guilds` would throw
  // "no such column" (Layer 1 DBA/Architect/Cloud-Security audit finding
  // #11). Follows the same guarded-ALTER-TABLE pattern as the v1->v2
  // migration above. guild_stats_snapshot itself is a brand-new table and
  // needs no migration here -- SCHEMA's CREATE TABLE IF NOT EXISTS
  // already handles it correctly for both fresh and upgraded installs.
  if (currentVersion && currentVersion.version < 6) {
    for (const ddl of [
      "ALTER TABLE guilds ADD COLUMN stats_push_secret TEXT",
      "ALTER TABLE guilds ADD COLUMN stats_sharing_opted_in_at TEXT",
      "ALTER TABLE guilds ADD COLUMN stats_sharing_opted_out_at TEXT",
    ]) {
      try {
        db.prepare(ddl).run();
      } catch {
        // Column may already exist (fresh install via SCHEMA's own
        // CREATE TABLE, or a previous migration attempt).
      }
    }
  }

  // v6->v7 (schema hardening): player_links, guild_member_activity,
  // oauth_sessions, bot_stats, stats_snapshot, and guild_stats_snapshot
  // are all removed from SCHEMA above (deleted outright, or moved to
  // in-memory state -- see the "Schema hardening (v7)" comment there for
  // why each one). DROP TABLE for an existing install that already
  // created any of these; a no-op for a fresh v7 install that never did.
  // Safe unconditionally: none of these tables is referenced BY any
  // table that survives (guild_roles/guild_settings/guild_stats_snapshot
  // reference OUT to guilds via FK, not the reverse), so dropping them
  // cannot violate a foreign key on anything left behind.
  if (currentVersion && currentVersion.version < 7) {
    for (const table of ["player_links", "guild_member_activity", "oauth_sessions", "bot_stats", "stats_snapshot", "guild_stats_snapshot"]) {
      try {
        db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
      } catch {
        // Best-effort -- a table that resists dropping is not worth
        // failing startup over; it simply becomes unused, orphaned
        // schema, same as it already was before this migration existed.
      }
    }
  }

  // v8->v9 (mentat#372): guild_settings.on_duty_role_id is a new column
  // on a pre-existing table -- SCHEMA's own CREATE TABLE IF NOT EXISTS
  // is a no-op for any operator upgrading from an earlier version, so
  // without this explicit ALTER TABLE step the column would silently
  // never reach an existing install (same reasoning as the v5->v6
  // guilds columns above). service_channels/service_duty_status/
  // service_applications are all brand-new tables and need no
  // migration here -- SCHEMA's CREATE TABLE IF NOT EXISTS already
  // handles them correctly for both fresh and upgraded installs.
  if (currentVersion && currentVersion.version < 9) {
    try {
      db.prepare("ALTER TABLE guild_settings ADD COLUMN on_duty_role_id TEXT NOT NULL DEFAULT ''").run();
    } catch (err) {
      // Only "column already exists" (a re-run or an install that took the
      // column from SCHEMA) is benign. Anything else (SQLITE_BUSY, a
      // read-only file, disk error) must stop the open, otherwise
      // schema_version would be bumped to 9 without the column.
      if (!/duplicate column name/i.test(String(err && err.message))) throw err;
    }
  }

  if (currentVersion && currentVersion.version < SCHEMA_VERSION) {
    // v3->v4, v4->v5 are purely additive (stats_snapshot, key_versions/
    // secret_keys/secret_access_log, guild_member_activity, all via
    // CREATE TABLE IF NOT EXISTS in SCHEMA above -- both later removed in
    // v7, see above); v5->v6's real work (the guilds ALTER TABLE
    // migration) and v6->v7's (the DROP TABLEs) happen in the blocks
    // above, not here -- this block just records the version once every
    // step up to SCHEMA_VERSION has run. Existing enc:v1: rows remain
    // readable unchanged; they are only ever upgraded to v2 (per-row DEK)
    // on their next write, exactly like the v0(plaintext)->v1 migration
    // this same pattern already established (see reencrypt-secrets.js
    // for the equivalent bulk-upgrade tool for that earlier transition).
    // v7->v8 (mentat#370) is purely additive (live_messages, via CREATE
    // TABLE IF NOT EXISTS above) -- same no-op-for-existing-rows shape
    // as v3->v5, no ALTER/DROP involved. v8->v9 (mentat#372) is
    // additive (three new tables) plus one guarded ALTER TABLE
    // (guild_settings.on_duty_role_id), handled in the block
    // immediately above.
    db.prepare("UPDATE schema_version SET version = ?").run(SCHEMA_VERSION);
  }

  deleteConsoleTombstones(db, "expires_at_ms <= ?", Date.now());
  return db;
}

// ── v7->v6 schema rollback (Requirement 26) ─────────────────────────────
//
// Recreates the six tables the v6->v7 hardening migration dropped, with
// their exact pre-v7 shape (see 5516a6b's diff to SCHEMA for the source of
// truth these CREATE TABLEs are copied from), and resets schema_version to
// 6 -- for the one scenario this matters: an operator upgrades to a mentat
// version carrying schema v7, then needs to roll the *code* back to a
// pre-v7 release for some unrelated reason (a regression found elsewhere,
// say) and that older code's queries (e.g. `SELECT * FROM bot_stats`) would
// otherwise throw "no such table" against an already-migrated database.
//
// IMPORTANT -- this restores SCHEMA SHAPE ONLY, not data. The v6->v7
// migration's DROP TABLE statements are destructive; whatever rows existed
// in player_links/guild_member_activity/oauth_sessions/bot_stats/
// stats_snapshot/guild_stats_snapshot at migration time are gone and this
// function cannot bring them back. None of that data needed to survive a
// restart to begin with (see the "Schema hardening (v7)" comment above the
// schema string for why each table was safe to drop), so an operator
// downgrading immediately after the v7 migration ran loses nothing they'd
// notice -- a vanity command counter resets, an in-flight OAuth session
// needs restarting, cosmetic guild-faction theming resets to blank. The
// one column with real, meaningful state (guilds.stats_push_secret /
// stats_sharing_opted_in_at/opted_out_at) was never one of the dropped
// tables and is untouched by both this function and the forward migration.
// If genuine data recovery is ever needed, it requires restoring a backup
// taken before the v6->v7 migration ran (Requirement 25), not this
// function -- see compliance/runbooks/backup-recovery.md.
//
// Exposed as a manual, operator-invoked recovery step (scripts/
// rollback-v7-schema.js) -- never called automatically. createDatabase()
// only ever migrates forward.
export function rollbackSchemaV7ToV6(db) {
  db.exec(`
    CREATE TABLE IF NOT EXISTS oauth_sessions (
      state TEXT PRIMARY KEY,
      discord_user_id TEXT NOT NULL,
      discord_username TEXT NOT NULL DEFAULT '',
      guild_id TEXT NOT NULL DEFAULT '',
      access_token TEXT NOT NULL DEFAULT '',
      expires_at TEXT NOT NULL DEFAULT '',
      created_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS player_links (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
      discord_user_id TEXT NOT NULL,
      character_name TEXT NOT NULL DEFAULT '',
      player_controller_id TEXT NOT NULL DEFAULT '',
      player_pawn_id TEXT NOT NULL DEFAULT '',
      linked_at TEXT NOT NULL DEFAULT (datetime('now')),
      UNIQUE(guild_id, discord_user_id)
    );

    CREATE TABLE IF NOT EXISTS guild_member_activity (
      guild_id TEXT NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
      discord_user_id TEXT NOT NULL,
      last_seen_at TEXT NOT NULL DEFAULT (datetime('now')),
      PRIMARY KEY (guild_id, discord_user_id)
    );

    CREATE TABLE IF NOT EXISTS bot_stats (
      key TEXT PRIMARY KEY,
      value INTEGER DEFAULT 0
    );

    CREATE TABLE IF NOT EXISTS stats_snapshot (
      id INTEGER PRIMARY KEY CHECK (id = 1),
      payload TEXT NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );

    CREATE TABLE IF NOT EXISTS guild_stats_snapshot (
      guild_id TEXT PRIMARY KEY REFERENCES guilds(guild_id) ON DELETE CASCADE,
      players_online INTEGER NOT NULL,
      spice_fields INTEGER NOT NULL,
      sietches INTEGER NOT NULL,
      updated_at TEXT NOT NULL DEFAULT (datetime('now'))
    );
  `);

  db.prepare("UPDATE schema_version SET version = 6").run();
}

// ── KEK/DEK per-row secret helpers (schema v4, issues #107/#108/#109) ──
//
// secret_keys holds the wrapped DEK for one (table, row, column) triple.
// These helpers centralize that lookup/write so getGuild()/upsertGuild()
// below don't reimplement the same three-column primary key logic.
// (oauth_sessions' access_token used this too before schema v7 moved that
// table to in-memory storage -- see the "Schema hardening (v7)" comment
// above the schema string.) Every call is a no-op (wrappedDEK stays null,
// nothing is written) when no KEK is configured -- see secretsCrypto.js's
// encryptWithDEK(), which itself falls back to v1 single-key encryption
// in that case.
function getWrappedDEK(db, tableName, rowKey, columnName) {
  const row = db.prepare(
    "SELECT wrapped_dek, key_version FROM secret_keys WHERE table_name = ? AND row_key = ? AND column_name = ?"
  ).get(tableName, rowKey, columnName);
  return row || null;
}

function putWrappedDEK(db, tableName, rowKey, columnName, wrappedDEK, keyVersion) {
  db.prepare(
    "INSERT INTO key_versions (version) VALUES (?) ON CONFLICT(version) DO NOTHING"
  ).run(keyVersion);
  db.prepare(`
    INSERT INTO secret_keys (table_name, row_key, column_name, wrapped_dek, key_version)
    VALUES (?, ?, ?, ?, ?)
    ON CONFLICT(table_name, row_key, column_name) DO UPDATE SET
      wrapped_dek = excluded.wrapped_dek,
      key_version = excluded.key_version,
      created_at = datetime('now')
  `).run(tableName, rowKey, columnName, wrappedDEK, keyVersion);
}

// logSecretAccess() is best-effort: a logging failure must never block the
// actual encrypt/decrypt operation it's describing (an audit trail that
// can crash the feature it's auditing is worse than no audit trail).
function logSecretAccess(db, tableName, rowKey, columnName, event, keyVersion = null) {
  try {
    db.prepare(`
      INSERT INTO secret_access_log (table_name, row_key, column_name, event, key_version)
      VALUES (?, ?, ?, ?, ?)
    `).run(tableName, rowKey, columnName, event, keyVersion);
  } catch {
    // Never let audit logging break the caller's real operation.
  }
}

// Encrypts a value for storage using the per-row DEK hierarchy when a KEK
// is configured, or the legacy v1 single-key path otherwise (see
// encryptWithDEK()'s own fallback). Persists the wrapped DEK to
// secret_keys when one is produced, and records the event in
// secret_access_log either way.
function encryptColumn(db, tableName, rowKey, columnName, plaintext) {
  const { ciphertext, wrappedDEK } = encryptWithDEK(plaintext);
  if (wrappedDEK) {
    const version = activeKeyVersion() || 1;
    putWrappedDEK(db, tableName, rowKey, columnName, wrappedDEK, version);
    logSecretAccess(db, tableName, rowKey, columnName, "encrypt", version);
  } else {
    logSecretAccess(db, tableName, rowKey, columnName, "encrypt");
  }
  return ciphertext;
}

// Decrypts a value previously written by encryptColumn(). Looks up the
// wrapped DEK for this row (if any -- v1-encrypted rows have none) and
// delegates to decryptWithDEK(), which transparently handles both v1 and
// v2 ciphertext formats. Logs decrypt/decrypt_failed either way so a
// pattern of failed decrypts (e.g. after a botched key rotation) is
// visible in the audit trail, not just an exception the caller happens
// to catch.
function decryptColumn(db, tableName, rowKey, columnName, stored) {
  const keyRow = getWrappedDEK(db, tableName, rowKey, columnName);
  try {
    const plaintext = decryptWithDEK(stored, keyRow ? keyRow.wrapped_dek : null);
    logSecretAccess(db, tableName, rowKey, columnName, "decrypt", keyRow ? keyRow.key_version : null);
    return plaintext;
  } catch (error) {
    logSecretAccess(db, tableName, rowKey, columnName, "decrypt_failed", keyRow ? keyRow.key_version : null);
    throw error;
  }
}

// ACP_MULTI_TENANT mode, one shared guilds table holds one row per
// connected operator, so this column is encrypted at rest (see
// secretsCrypto.js) -- a single compromise of the SQLite file should not
// hand over every connected operator's adapter credential at once.
// getGuild() transparently decrypts; every existing caller (index.js,
// onboarding.js) continues to receive a plain adapterToken string exactly
// as before.
// code-review high (hosted-bot OAuth registration, mentat#316): the new
// per-command "is this guild registered" gate in commands.js only ever
// needs `status`, but was calling getGuild() -- which unconditionally
// decrypts adapter_token and throws on a decrypt failure (e.g. mid key
// rotation, see upsertGuild()'s own comment on that below) -- for every
// single command dispatch, not just adapter-invoking ones. That widened a
// decrypt failure's blast radius from "adapter-dependent commands only" to
// "every command in the guild, including core:about/core:help", with no
// user-facing reply (the failure surfaces only as index.js's generic,
// reply-less interaction_failed log). This lightweight query never touches
// the encrypted column, so it can't fail for that reason.
export function getGuildStatus(db, guildId) {
  const row = db.prepare("SELECT status FROM guilds WHERE guild_id = ?").get(guildId);
  return row ? row.status : undefined;
}

export function getGuild(db, guildId) {
  const row = db.prepare("SELECT * FROM guilds WHERE guild_id = ?").get(guildId);
  if (!row) return row;
  return { ...row, adapter_token: decryptColumn(db, "guilds", guildId, "adapter_token", row.adapter_token) };
}

// controlKey (mentat#519): a registration that brings a control key replaces the
// guild's stored one. One that brings none keeps it only if the console URL and
// adapter token are unchanged (a status change, the setup form sent again) and
// otherwise removes it, so a console that is no longer connected cannot sign.
export function upsertGuild(db, registration) {
  // One transaction: a failed write leaves the previous registration and its
  // wrapped keys readable.
  db.transaction(() => writeGuild(db, registration))();
}

function writeGuild(db, { guildId, guildName, consoleUrl, adapterToken, status = "pending", controlKey }) {
  // Read before anything is overwritten.
  const keptKey = controlKey === undefined ? controlKeyOfSameConsole(db, guildId, consoleUrl, adapterToken) : controlKey;
  const encryptedToken = encryptColumn(db, "guilds", guildId, "adapter_token", adapterToken);
  // Compare against the raw stored row, not the decrypting getGuild(), so
  // an UPDATE vs INSERT decision never depends on successfully decrypting
  // an existing row (e.g. after a key rotation where old rows can't be
  // read back yet -- this must still be able to overwrite them).
  const existing = db.prepare("SELECT guild_id FROM guilds WHERE guild_id = ?").get(guildId);
  if (existing) {
    db.prepare(`
      UPDATE guilds SET
        guild_name = ?,
        console_url = ?,
        adapter_token = ?,
        status = ?,
        updated_at = datetime('now')
      WHERE guild_id = ?
    `).run(guildName, consoleUrl, encryptedToken, status, guildId);
  } else {
    db.prepare(`
      INSERT INTO guilds (guild_id, guild_name, console_url, adapter_token, status)
      VALUES (?, ?, ?, ?, ?)
    `).run(guildId, guildName, consoleUrl, encryptedToken, status);

    db.prepare(`
      INSERT OR IGNORE INTO guild_settings (guild_id)
      VALUES (?)
    `).run(guildId);
  }

  replaceConsoleControlKey(db, guildId, keptKey);
  // A row without a URL is not a registration: Discord reporting that the bot
  // left also writes one, after an unregister.
  if (consoleUrl) deleteConsoleTombstones(db, "guild_id = ?", guildId);
}

// ── Console control requests (mentat#519) ───────────────────────────────
const CONTROL_KEY_TABLE = "console_control_keys";
const TOMBSTONE_TABLE = "console_registration_tombstones";
const TOMBSTONE_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const CONTROL_KEY_ERROR_TTL_MS = 60 * 1000; // a read error may be temporary
const CONTROL_NONCE_TTL_MS = 10 * 60 * 1000;
const IDEMPOTENCY_TTL_MS = 30 * 24 * 60 * 60 * 1000;
const IDEMPOTENCY_MAX_PER_GUILD = 20;

// Changes with every write of the guild's URL or token, because encrypting the
// same token twice gives different ciphertext. Undefined for an unknown guild.
function registrationRef(db, guildId) {
  const row = db.prepare("SELECT console_url, adapter_token FROM guilds WHERE guild_id = ?").get(guildId);
  return row && createHash("sha256").update(JSON.stringify([row.console_url, row.adapter_token])).digest("hex");
}

// The base64url control key to carry over, or undefined. Anything unreadable
// counts as a different console, so a registration can always overwrite it.
function controlKeyOfSameConsole(db, guildId, consoleUrl, adapterToken) {
  try {
    const key = getConsoleControlKey(db, guildId);
    const guild = key && getGuild(db, guildId);
    const same = guild && guild.console_url === consoleUrl && constantTimeStringsEqual(guild.adapter_token, adapterToken);
    return same ? key.toString("base64url") : undefined;
  } catch {
    return undefined;
  }
}

// Identifies the registration a signed request was verified against. A handler
// that awaits anything must compare it again inside the transaction that makes
// its change, or it could act on a console registered in the meantime.
export function getConsoleControlRegistration(db, guildId) {
  const row = db.prepare("SELECT registration_ref FROM console_control_keys WHERE guild_id = ?").get(guildId);
  return row && row.registration_ref === registrationRef(db, guildId) ? row.registration_ref : undefined;
}

function replaceConsoleControlKey(db, guildId, controlKey) {
  if (controlKey === undefined) {
    db.prepare("DELETE FROM console_control_keys WHERE guild_id = ?").run(guildId);
    db.prepare("DELETE FROM secret_keys WHERE table_name = ? AND row_key = ?").run(CONTROL_KEY_TABLE, guildId);
    return;
  }
  if (!parseControlKey(controlKey)) throw new Error("Refusing to store a malformed console control key.");
  if (!isEncryptionConfigured()) throw new Error("Refusing to store a console control key without encryption at rest.");
  db.prepare(`
    INSERT INTO console_control_keys (guild_id, control_key, registration_ref) VALUES (?, ?, ?)
    ON CONFLICT (guild_id) DO UPDATE SET
      control_key = excluded.control_key, registration_ref = excluded.registration_ref, created_at = datetime('now')
  `).run(guildId, encryptColumn(db, CONTROL_KEY_TABLE, guildId, "control_key", controlKey), registrationRef(db, guildId));
}

// Decrypted keys (or the decryption error), kept per connection and valid only
// while the stored ciphertext is unchanged. Without this every request, signed
// or not, would decrypt and add a secret_access_log row.
const controlKeyCaches = new WeakMap();

// Decrypts the control key that `table` stores for a guild. `stored` undefined
// means there is none: forgets a cached key and returns undefined.
function readControlKey(db, table, guildId, stored) {
  if (!controlKeyCaches.has(db)) controlKeyCaches.set(db, new Map());
  const cache = controlKeyCaches.get(db);
  const cacheKey = `${table}/${guildId}`;
  if (stored === undefined) {
    cache.delete(cacheKey);
    return undefined;
  }
  let entry = cache.get(cacheKey);
  if (entry?.stored !== stored || (entry.error && Date.now() >= entry.retryAtMs)) {
    entry = { stored };
    try {
      entry.key = parseControlKey(decryptColumn(db, table, guildId, "control_key", stored));
      if (!entry.key) throw new Error("The stored console control key is not valid.");
    } catch (error) {
      entry.error = error;
      entry.retryAtMs = Date.now() + CONTROL_KEY_ERROR_TTL_MS;
    }
    cache.set(cacheKey, entry);
  }
  if (entry.error) throw entry.error;
  return entry.key;
}

// Returns the guild's 32 key bytes, or undefined if it has none that belongs to
// its current registration. Throws when a
// stored key cannot be decrypted; the caller must fail closed.
export function getConsoleControlKey(db, guildId) {
  const row = db.prepare("SELECT control_key, registration_ref FROM console_control_keys WHERE guild_id = ?").get(guildId);
  const current = row && row.registration_ref === registrationRef(db, guildId);
  return readControlKey(db, CONTROL_KEY_TABLE, guildId, current ? row.control_key : undefined);
}

// The guild's current registration without its token, which stays encrypted.
// Undefined when it has none; unregister leaves a row without a URL.
export function getConsoleRegistration(db, guildId) {
  return db.prepare("SELECT status, console_url, updated_at FROM guilds WHERE guild_id = ? AND console_url <> ''").get(guildId);
}

// What the last unregister left behind: { key, consoleUrlHash, result,
// unregisteredAtMs }. Undefined once it has expired, and whenever the guild has a
// registration, also one written by older code that does not know this table.
// Throws when the stored key cannot be decrypted; the caller must fail closed.
export function getConsoleTombstone(db, guildId, nowMs = Date.now()) {
  const row = getConsoleRegistration(db, guildId)
    ? undefined
    : db.prepare("SELECT * FROM console_registration_tombstones WHERE guild_id = ? AND expires_at_ms > ?").get(guildId, nowMs);
  const key = readControlKey(db, TOMBSTONE_TABLE, guildId, row?.control_key);
  return row && {
    key, consoleUrlHash: row.console_url_hash, result: JSON.parse(row.result_json), unregisteredAtMs: row.unregistered_at_ms
  };
}

// Part of removeGuildRegistration(): it needs the control key and URL that are
// removed after it. Replaces an earlier tombstone.
export function saveConsoleTombstone(db, { guildId, result, nowMs = Date.now() }) {
  const key = getConsoleControlKey(db, guildId);
  if (!key) throw new Error("Refusing to store a tombstone: the guild has no control key.");
  if (!isEncryptionConfigured()) throw new Error("Refusing to store a console control key without encryption at rest.");
  const urlHash = consoleUrlHash(getConsoleRegistration(db, guildId).console_url);
  db.prepare(`
    INSERT OR REPLACE INTO console_registration_tombstones
      (guild_id, control_key, console_url_hash, result_json, unregistered_at_ms, expires_at_ms)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(
    guildId, encryptColumn(db, TOMBSTONE_TABLE, guildId, "control_key", key.toString("base64url")), urlHash,
    JSON.stringify(result), nowMs, nowMs + TOMBSTONE_TTL_MS
  );
}

// Ends a guild's registration (mentat#526): blanks its URL and token, removes its
// roles, stats secret and control key, and leaves a tombstone. The blanked URL
// and the deleted key are what end the old key's access, not the status, which
// handleGuildDelete() changes to "suspended" once the bot has left. Settings,
// goals and channel records stay. Call it in the transaction that stores the
// answer. describe() gets what there was to remove and returns the result to keep.
// Returns { result, pending }: after the commit, `pending` must go to
// forgetPendingRegistrations(), or one of them could register the guild again.
export function removeGuildRegistration(db, { guildId, describe, nowMs = Date.now() }) {
  return db.transaction(() => {
    const guild = db.prepare("SELECT adapter_token, stats_push_secret FROM guilds WHERE guild_id = ?").get(guildId);
    const pending = findPendingRegistrations(db, guildId);
    const result = describe({
      adapterToken: Boolean(guild?.adapter_token),
      statsPushSecret: Boolean(guild?.stats_push_secret),
      roles: getGuildRoles(db, guildId).length > 0,
      pending: pending.confirmationIds.length + pending.inviteStates.length > 0
    });
    saveConsoleTombstone(db, { guildId, result, nowMs });
    db.prepare("DELETE FROM guild_roles WHERE guild_id = ?").run(guildId);
    replaceConsoleControlKey(db, guildId, undefined);
    db.prepare("DELETE FROM secret_keys WHERE table_name = 'guilds' AND row_key = ?").run(guildId);
    db.prepare(`
      UPDATE guilds SET
        status = 'unregistered', console_url = '', adapter_token = '', updated_at = datetime('now'),
        stats_sharing_opted_out_at = CASE WHEN stats_push_secret IS NULL THEN stats_sharing_opted_out_at ELSE datetime('now') END,
        stats_push_secret = NULL
      WHERE guild_id = ?
    `).run(guildId);
    return { result, pending };
  })();
}

// Replaces the stored answer of an unregister, for what is only known after the
// commit. A tombstone of a later unregister is left alone.
export function completeUnregisterResult(db, { guildId, idempotencyKey, body }) {
  const json = JSON.stringify(body);
  db.transaction(() => {
    db.prepare(`
      UPDATE console_registration_tombstones SET result_json = ? WHERE guild_id = ? AND json_extract(result_json, '$.unregisterId') = ?
    `).run(json, guildId, body.unregisterId);
    db.prepare("UPDATE console_idempotency_results SET response_json = ? WHERE guild_id = ? AND idempotency_key = ?").run(json, guildId, idempotencyKey);
  })();
}

// `where` is a fixed condition from this file, never input.
function deleteConsoleTombstones(db, where, value) {
  db.transaction(() => {
    db.prepare(`
      DELETE FROM secret_keys WHERE table_name = ? AND row_key IN (SELECT guild_id FROM console_registration_tombstones WHERE ${where})
    `).run(TOMBSTONE_TABLE, value);
    db.prepare(`DELETE FROM console_registration_tombstones WHERE ${where}`).run(value);
  })();
}

// Records a nonce. Returns false if this guild has already used it. Runs for
// every authenticated request, so expired tombstones are removed here too.
export function consumeConsoleControlNonce(db, { guildId, nonce, nowMs = Date.now() }) {
  deleteConsoleTombstones(db, "expires_at_ms <= ?", nowMs);
  db.prepare("DELETE FROM console_control_nonces WHERE expires_at_ms <= ?").run(nowMs);
  return db.prepare(`
    INSERT INTO console_control_nonces (guild_id, nonce, expires_at_ms) VALUES (?, ?, ?)
    ON CONFLICT (guild_id, nonce) DO NOTHING
  `).run(guildId, nonce, nowMs + CONTROL_NONCE_TTL_MS).changes === 1;
}

// Looks up a stored result: undefined (new key), { conflict: true } (the key
// was used for a different request) or { statusCode, body } to send again.
export function getConsoleIdempotentResult(db, { guildId, idempotencyKey, operation, requestHash, nowMs = Date.now() }) {
  const row = db.prepare(`
    SELECT * FROM console_idempotency_results WHERE guild_id = ? AND idempotency_key = ? AND expires_at_ms > ?
  `).get(guildId, idempotencyKey, nowMs);
  if (!row) return undefined;
  if (row.operation !== operation || row.request_hash !== requestHash) return { conflict: true };
  return { statusCode: row.status_code, body: JSON.parse(row.response_json) };
}

// Look up, change and save in ONE synchronous transaction, with outside effects
// (such as leaving a guild) after it; then two requests with the same key cannot
// both run. Throws if the key already has a result, which rolls the change back.
export function saveConsoleIdempotentResult(db, { guildId, idempotencyKey, operation, requestHash, statusCode, body, nowMs = Date.now() }) {
  db.prepare("DELETE FROM console_idempotency_results WHERE expires_at_ms <= ?").run(nowMs);
  db.prepare(`
    INSERT INTO console_idempotency_results
      (guild_id, idempotency_key, operation, request_hash, status_code, response_json, expires_at_ms)
    VALUES (?, ?, ?, ?, ?, ?, ?)
  `).run(guildId, idempotencyKey, operation, requestHash, statusCode, JSON.stringify(body), nowMs + IDEMPOTENCY_TTL_MS);
  db.prepare(`
    DELETE FROM console_idempotency_results WHERE guild_id = ? AND rowid NOT IN (
      SELECT rowid FROM console_idempotency_results WHERE guild_id = ? ORDER BY expires_at_ms DESC, rowid DESC LIMIT ?
    )
  `).run(guildId, guildId, IDEMPOTENCY_MAX_PER_GUILD);
}

export function getGuildSettings(db, guildId) {
  return db.prepare("SELECT * FROM guild_settings WHERE guild_id = ?").get(guildId);
}

export function updateGuildSettings(db, guildId, settings) {
  const fields = Object.keys(settings).filter(k => k !== "guild_id");
  if (fields.length === 0) return;

  const setClause = fields.map(f => `${f} = ?`).join(", ");
  const values = fields.map(f => settings[f]);
  values.push(guildId);

  db.prepare(`UPDATE guild_settings SET ${setClause} WHERE guild_id = ?`).run(...values);
}

export function getGuildRoles(db, guildId) {
  return db.prepare("SELECT * FROM guild_roles WHERE guild_id = ?").all(guildId);
}

// live_messages accessors (schema v8, mentat#370): see liveMessage.js for
// the "post once, edit in place" logic these back.
export function getLiveMessage(db, guildId, messageKey) {
  return db.prepare("SELECT * FROM live_messages WHERE guild_id = ? AND message_key = ?").get(guildId, messageKey);
}

export function setLiveMessage(db, guildId, messageKey, channelId, messageId) {
  db.prepare(`
    INSERT INTO live_messages (guild_id, message_key, channel_id, message_id, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT (guild_id, message_key) DO UPDATE SET
      channel_id = excluded.channel_id,
      message_id = excluded.message_id,
      updated_at = excluded.updated_at
  `).run(guildId, messageKey, channelId, messageId);
}

export function deleteLiveMessage(db, guildId, messageKey) {
  db.prepare("DELETE FROM live_messages WHERE guild_id = ? AND message_key = ?").run(guildId, messageKey);
}

export function addGuildRole(db, guildId, roleType, roleId) {
  db.prepare(`
    INSERT OR IGNORE INTO guild_roles (guild_id, role_type, role_id)
    VALUES (?, ?, ?)
  `).run(guildId, roleType, roleId);
}

export function removeGuildRole(db, guildId, roleType, roleId) {
  db.prepare(`
    DELETE FROM guild_roles WHERE guild_id = ? AND role_type = ? AND role_id = ?
  `).run(guildId, roleType, roleId);
}

export function getGuildRoleIds(db, guildId, roleType) {
  return db.prepare("SELECT role_id FROM guild_roles WHERE guild_id = ? AND role_type = ?")
    .all(guildId, roleType)
    .map(r => r.role_id);
}

// ── OAuth setup-wizard sessions (in-memory, schema v7) ──────────────────
//
// Only needs to survive minutes during one live OAuth round-trip, never
// across a process restart -- an in-memory Map with a short TTL replaces
// the old oauth_sessions table entirely (see the "Schema hardening (v7)"
// comment above the schema string). access_token is no longer run
// through encryptColumn()/decryptColumn(): it's never written to disk, so
// the KEK/DEK threat model (a stolen database file or backup) doesn't
// apply to it -- storing it as plain in-memory JS is not a regression
// from "encrypted at rest," there is no "rest" for it to be at anymore.
//
// SESSION_MAX_AGE_MS bounds both how long an abandoned setup attempt
// lingers in memory (swept lazily, on the next create/get call rather
// than a background timer) and matches the realistic window a person
// takes to read the config form and submit it.
const SESSION_MAX_AGE_MS = 30 * 60 * 1000;

// MAX_OAUTH_SESSIONS (Layer 3 /code-review ultra finding, CONFIRMED
// normal severity, mentat#277): GET /setup -- the only caller of
// createOauthSession() -- is fully public and unauthenticated, with no
// rate limit anywhere ahead of it (unlike POST /api/stats/push, which
// has statsPushRateLimit.js). Before this fix, the Map had no size cap
// at all, only the 30-minute TTL below -- sustained request volume R/sec
// could grow it to roughly R*1800 entries before the TTL ever reclaimed
// anything, all retained in the same Node process that also serves
// Discord command handlers and every other route in this file. 1000 is
// generous headroom over realistic concurrent legitimate setup-wizard
// usage (this is a low-traffic admin flow, not a public-facing feature)
// while keeping worst-case memory bounded regardless of attack volume.
const MAX_OAUTH_SESSIONS = 1000;

let oauthSessions = new Map();

// sweepExpiredOauthSessions (Layer 3 /code-review ultra finding, same as
// above): this used to scan and check EVERY entry in the Map on every
// single call, not just the expired ones. Map iterates in insertion
// order, every entry shares the identical SESSION_MAX_AGE_MS TTL, and
// createOauthSession()/updateOauthSession() never re-`.set()` an
// existing key (updateOauthSession mutates the session object in place;
// deletion never reorders what remains) -- so iteration order always
// matches creation-time order exactly, and the oldest (soonest-to-expire)
// entries are always first. Stopping at the first still-fresh entry
// turns this from an O(N) full-Map scan into O(actually-expired-count)
// on every call, instead of paying the whole Map's size on the shared
// Node event loop regardless of how few (or zero) entries actually
// expired.
function sweepExpiredOauthSessions() {
  const cutoff = Date.now() - SESSION_MAX_AGE_MS;
  for (const [state, session] of oauthSessions) {
    if (session.createdAtMs >= cutoff) break;
    oauthSessions.delete(state);
  }
}

export function createOauthSession({ state, discordUserId, discordUsername, guildId = "" }) {
  sweepExpiredOauthSessions();
  // Hard cap, independent of the TTL sweep above -- see
  // MAX_OAUTH_SESSIONS's own comment for why this is needed even with
  // the sweep in place. Evicts the single oldest entry (Map's insertion
  // order, which is also creation-time order -- see
  // sweepExpiredOauthSessions()'s comment) rather than rejecting the new
  // session, so sustained abuse degrades old, likely-already-abandoned
  // sessions instead of blocking a legitimate new setup attempt.
  if (oauthSessions.size >= MAX_OAUTH_SESSIONS) {
    const oldestState = oauthSessions.keys().next().value;
    oauthSessions.delete(oldestState);
  }
  oauthSessions.set(state, {
    state,
    discord_user_id: discordUserId,
    discord_username: discordUsername,
    guild_id: guildId,
    access_token: "",
    expires_at: "",
    createdAtMs: Date.now()
  });
}

// Callers that already treat "no session" as "Session Expired" (the
// oauth callback route) get that exact behavior for free once a session
// ages past SESSION_MAX_AGE_MS -- expired-but-present and never-existed
// are handled identically, both as undefined.
export function getOauthSession(state) {
  const session = oauthSessions.get(state);
  if (!session) return undefined;
  if (session.createdAtMs < Date.now() - SESSION_MAX_AGE_MS) {
    oauthSessions.delete(state);
    return undefined;
  }
  const { createdAtMs, ...publicShape } = session;
  return publicShape;
}

export function updateOauthSession(state, { accessToken, expiresAt }) {
  const session = oauthSessions.get(state);
  if (!session) return;
  session.access_token = accessToken;
  session.expires_at = expiresAt;
}

export function deleteOauthSession(state) {
  oauthSessions.delete(state);
}

// ─── Hosted-bot auto-invite: pending-state stores ──────────────────────
// mentat#343 (Phase 1 of dune-awakening-selfhost-docker#832's design,
// docs/design/hosted-bot-auto-invite-and-role-picker-l1-design-2026-09-10.md
// §4.5) -- two stores, deliberately separate from oauthSessions above and
// from each other, since each stage of the flow has a genuinely different
// lifetime and a different party responsible for advancing it (design
// doc's own §4.5 "why three stores instead of fewer" -- the third,
// hostedBotAutoInvitePendingStates, lives in Core, not here).

// autoInviteSessions: stage 1, bridges POST /auto-invite/start (stages
// {consoleUrl, adapterToken}) to GET /auto-invite/callback (the Discord
// redirect target). 2-minute TTL -- much shorter than oauthSessions' 30
// minutes, since the design doc's issue #844 explicitly shortens this to
// minimize the phishing-link viability window for the FIRST leg of the
// flow, before Discord ownership is even verified. Unlike oauthSessions'
// own deleteOauthSession() (confirmed dead code -- never called from
// setupServer.js), this store's delete-on-consume is REAL: the
// /auto-invite/callback handler must call deleteAutoInviteSession() on
// EVERY terminal path (success, operator-cancelled, ownership-check-
// failed, expired/already-consumed, and discord_unreachable), per design
// doc issue #836.
const AUTO_INVITE_SESSION_MAX_AGE_MS = 2 * 60 * 1000;
const MAX_AUTO_INVITE_SESSIONS = 1000;

let autoInviteSessions = new Map();

function sweepExpiredAutoInviteSessions() {
  const cutoff = Date.now() - AUTO_INVITE_SESSION_MAX_AGE_MS;
  for (const [state, session] of autoInviteSessions) {
    if (session.createdAtMs >= cutoff) break;
    autoInviteSessions.delete(state);
  }
}

export function createAutoInviteSession({ state, consoleUrl, adapterToken, controlKey }) {
  sweepExpiredAutoInviteSessions();
  if (autoInviteSessions.size >= MAX_AUTO_INVITE_SESSIONS) {
    const oldestState = autoInviteSessions.keys().next().value;
    autoInviteSessions.delete(oldestState);
  }
  autoInviteSessions.set(state, {
    state,
    console_url: consoleUrl,
    adapter_token: adapterToken,
    control_key: controlKey,
    createdAtMs: Date.now()
  });
}

// Inline expiry recheck on read (design doc issue #852, matching this
// same file's getOauthSession() precedent above) -- without it, a
// low-traffic period could let a stale entry linger past its nominal TTL
// until the next create() call's lazy sweep, which matters more here
// given this store's deliberately short 2-minute TTL.
export function getAutoInviteSession(state) {
  const session = autoInviteSessions.get(state);
  if (!session) return undefined;
  if (session.createdAtMs < Date.now() - AUTO_INVITE_SESSION_MAX_AGE_MS) {
    autoInviteSessions.delete(state);
    return undefined;
  }
  const { createdAtMs, ...publicShape } = session;
  return publicShape;
}

export function deleteAutoInviteSession(state) {
  autoInviteSessions.delete(state);
}

// pendingOwnerConfirmations: stage 2 (Phase 1 writes to this store once
// Discord ownership is verified; Phase 2 -- mentat#344+ -- adds the
// DM/slash-command machinery that reads it and is the only thing that may
// call upsertGuild() off the back of it). 15-minute TTL, matching
// writeConfirmation.js's own confirmation-window pattern extended for a
// human checking Discord, per design doc §4.5. Keyed by a fresh opaque
// confirmationId (NOT the same as the auto-invite `state` above --
// deliberately a different value, so a leaked/replayed auto-invite state
// can't be reused to probe or forge a pending owner-confirmation record).
const OWNER_CONFIRMATION_MAX_AGE_MS = 15 * 60 * 1000;
const MAX_PENDING_OWNER_CONFIRMATIONS = 1000;
// Phase 2b (dune-awakening-selfhost-docker#876, design doc §13, issue #883):
// how long a RESOLVED entry is retained (in a terminal, stripped form) after
// resolveConfirmation() commits, so Core's new confirmation-status poll has
// a real window to observe the outcome before it's gone. Deliberately a
// SEPARATE clock from OWNER_CONFIRMATION_MAX_AGE_MS above -- a terminal
// entry's own resolvedAtMs, not the original createdAtMs, is what this
// window is measured against. Using createdAtMs instead (the naive
// approach) would delete a terminal record within seconds instead of this
// full window, for any confirmation resolved late in its pending life.
const OWNER_CONFIRMATION_RESOLVED_GRACE_MS = 5 * 60 * 1000;

let pendingOwnerConfirmations = new Map();

// Correctness note (issue #883): this used to assume Map iteration order
// (== insertion order) also meant "ascending createdAtMs order," letting it
// break early once discovering a not-yet-expired entry. That assumption no
// longer holds once RESOLVED entries exist -- an older, still-pending entry
// can resolve (and start a fresh OWNER_CONFIRMATION_RESOLVED_GRACE_MS clock)
// AFTER a newer entry was created, so an early break could skip over a
// genuinely-expired terminal entry sitting later in iteration order. A full
// scan is the correct fix; the store is capped at MAX_PENDING_OWNER_CONFIRMATIONS
// (1000) entries, so an uncached linear pass here is cheap and bounded.
function sweepExpiredPendingOwnerConfirmations() {
  const now = Date.now();
  for (const [confirmationId, entry] of pendingOwnerConfirmations) {
    const expired = entry.status
      ? now - entry.resolvedAtMs > OWNER_CONFIRMATION_RESOLVED_GRACE_MS
      : now - entry.createdAtMs > OWNER_CONFIRMATION_MAX_AGE_MS;
    if (expired) pendingOwnerConfirmations.delete(confirmationId);
  }
}

// createPendingOwnerConfirmation: enforces AT MOST ONE pending confirmation
// per guildId at a time (Layer 2 audit finding, mentat#346). Without this,
// a retried auto-invite flow (e.g. the first DM never arrived, so the
// operator clicks "connect" again) leaves two independent, fully-armed
// confirmation records for the same guild -- each with its own active
// timeout timer (ownerConfirmation.js). If the owner confirms via the
// SECOND flow, the guild becomes active, but the FIRST flow's now-stale
// entry is still armed: its later timeout (or a Deny click on its now-
// abandoned DM) discards ITS OWN record and best-effort leaves the guild --
// silently destroying the connection the second flow just legitimately
// established, with no error surfaced anywhere. Returns the superseded
// entry's confirmationId (or undefined) so the caller can also cancel that
// entry's ACTIVE TIMER, which lives in a different module
// (ownerConfirmation.js) and isn't touched by this function.
//
// Phase 2b (issue #887): a RESOLVED entry for the same guildId is never a
// real conflict -- it already ran its side effect (or explicitly didn't,
// for deny/timeout) and is only lingering for the poll grace window, so it
// is deliberately excluded from the supersede scan below (`!entry.status`).
export function createPendingOwnerConfirmation({ confirmationId, guildId, guildName, consoleUrl, adapterToken, controlKey, ownerId }) {
  sweepExpiredPendingOwnerConfirmations();

  let supersededConfirmationId;
  for (const [existingId, entry] of pendingOwnerConfirmations) {
    if (!entry.status && entry.guild_id === guildId) {
      supersededConfirmationId = existingId;
      pendingOwnerConfirmations.delete(existingId);
      break; // invariant: at most one PENDING entry per guildId, so at most one match
    }
  }

  if (pendingOwnerConfirmations.size >= MAX_PENDING_OWNER_CONFIRMATIONS) {
    // Layer 2 audit finding: Map.set() on an EXISTING key (which is exactly
    // what resolvePendingOwnerConfirmation() does) does NOT move that key's
    // position in iteration order -- so `.keys().next().value` (the naive
    // "oldest by insertion order" approach) can return a confirmation that
    // was just resolved moments ago, purely because it happened to be
    // CREATED early. Evicting it would directly defeat this feature's own
    // purpose: Core's very next poll for that confirmationId would see
    // not_found instead of the real "confirmed" outcome. Scan for the
    // entry with the smallest RELEVANT timestamp instead -- resolvedAtMs
    // for a terminal entry, createdAtMs for a still-pending one -- so a
    // genuinely stale entry is evicted regardless of where it sits in Map
    // iteration order.
    let oldestId;
    let oldestTime = Infinity;
    for (const [id, entry] of pendingOwnerConfirmations) {
      const relevantTime = entry.status ? entry.resolvedAtMs : entry.createdAtMs;
      if (relevantTime < oldestTime) {
        oldestTime = relevantTime;
        oldestId = id;
      }
    }
    if (oldestId !== undefined) pendingOwnerConfirmations.delete(oldestId);
  }
  pendingOwnerConfirmations.set(confirmationId, {
    confirmation_id: confirmationId,
    guild_id: guildId,
    guild_name: guildName,
    console_url: consoleUrl,
    adapter_token: adapterToken,
    control_key: controlKey,
    owner_id: ownerId,
    createdAtMs: Date.now()
  });

  return { supersededConfirmationId };
}

// getPendingOwnerConfirmation: used ONLY by resolveConfirmation() and its
// callers (the Confirm/Deny button handler, the /confirm-connection slash
// command) -- every caller of this function must keep behaving exactly as
// it does today. Phase 2b (issue #878): a RESOLVED (terminal) entry MUST be
// treated identically to "not found" here, the same as a genuinely-deleted
// one always was -- otherwise a replayed/duplicated Discord interaction
// (webhook redelivery, a double-clicked button before the client re-renders)
// arriving after a real resolution could re-run resolveConfirmation()'s
// confirm/deny side effect a second time (e.g. a stale Deny landing after a
// legitimate Confirm silently removing the bot from a guild it was just
// connected to). Use getPendingOwnerConfirmationStatus() below for the new
// poll route -- that is the only reader allowed to see a terminal entry.
export function getPendingOwnerConfirmation(confirmationId) {
  const entry = pendingOwnerConfirmations.get(confirmationId);
  if (!entry || entry.status) return undefined;
  if (entry.createdAtMs < Date.now() - OWNER_CONFIRMATION_MAX_AGE_MS) {
    pendingOwnerConfirmations.delete(confirmationId);
    return undefined;
  }
  const { createdAtMs, ...publicShape } = entry;
  return publicShape;
}

// resolvePendingOwnerConfirmation: replaces the old deletePendingOwnerConfirmation()
// at every terminal path in ownerConfirmation.js (confirm, deny, owner-changed,
// timeout) -- issue #876/§13.2. Updates the entry IN PLACE to a stripped,
// terminal-status record instead of deleting it outright, so Core's new
// confirmation-status poll has a real (grace-window-bounded) chance to
// observe the outcome. `adapterToken`/`ownerId` are deliberately dropped --
// they've done their job (getPendingOwnerConfirmation() already consumed
// them via the caller's own local `entry` reference before calling this)
// and have no further legitimate reason to exist in memory once resolved.
//
// Layer 2 audit finding: today's only callers (ownerConfirmation.js) always
// go through getPendingOwnerConfirmation() first, which already hides a
// terminal entry -- so a double-call is not reachable YET. That's an
// accidental guard from the call graph, not a designed one; making this
// function itself refuse to overwrite an already-terminal entry is a
// cheap, explicit defense against a future call site skipping that
// pre-check and silently flipping e.g. "confirmed" back to "denied" with
// no error.
export function resolvePendingOwnerConfirmation(confirmationId, { status, guildId, guildName }) {
  const entry = pendingOwnerConfirmations.get(confirmationId);
  if (!entry || entry.status) return;
  pendingOwnerConfirmations.set(confirmationId, {
    confirmation_id: confirmationId,
    status,
    guild_id: guildId,
    guild_name: guildName,
    resolvedAtMs: Date.now()
  });
}

// getPendingOwnerConfirmationStatus: the ONLY reader allowed to see a
// terminal (resolved) entry -- backs the new GET /api/consoles/auto-invite/
// confirmation-status route (issue #876/§13.3). Deliberately returns an
// explicit, minimal allowlist shape, never a spread of the raw entry
// (issue #886) -- a genuinely-pending entry still holds `adapter_token`,
// which must never reach this response. A confirmationId that never
// existed and one that's past its grace window are deliberately
// indistinguishable ("not_found") -- matching this design's existing
// "don't over-promise specificity to an unauthenticated-by-identity caller"
// posture from /auto-invite/start's own auth model.
export function getPendingOwnerConfirmationStatus(confirmationId) {
  const entry = pendingOwnerConfirmations.get(confirmationId);
  if (!entry) return { status: "not_found" };
  if (entry.status) {
    if (Date.now() - entry.resolvedAtMs > OWNER_CONFIRMATION_RESOLVED_GRACE_MS) {
      // Layer 2 audit finding: delete-on-detection here too, matching
      // getPendingOwnerConfirmation()'s own behavior -- otherwise a
      // deployment receiving many status polls but few new
      // createPendingOwnerConfirmation() calls (the only other place
      // sweepExpiredPendingOwnerConfirmations() runs) could accumulate
      // expired-but-undeleted entries indefinitely between sweeps.
      pendingOwnerConfirmations.delete(confirmationId);
      return { status: "not_found" };
    }
    return { status: entry.status, guildId: entry.guild_id, guildName: entry.guild_name };
  }
  if (Date.now() - entry.createdAtMs > OWNER_CONFIRMATION_MAX_AGE_MS) {
    pendingOwnerConfirmations.delete(confirmationId);
    return { status: "not_found" };
  }
  return { status: "pending" };
}

// findPendingOwnerConfirmationByGuildId: the /confirm-connection slash
// command (mentat#343 Phase 2) is run inside a guild and has no
// confirmationId to look up by -- only the guildId the command was
// invoked in. This store is capacity-capped at 1000 entries (see
// MAX_PENDING_OWNER_CONFIRMATIONS above), so a linear scan here is cheap
// and bounded; not worth a second guildId-keyed index for a Map this
// small. Applies the same inline expiry recheck as getPendingOwnerConfirmation()
// so an expired-but-not-yet-swept entry is never matched. Phase 2b
// (issue #878, same reasoning as getPendingOwnerConfirmation() above): a
// RESOLVED (terminal) entry must never match here either.
export function findPendingOwnerConfirmationByGuildId(guildId) {
  const cutoff = Date.now() - OWNER_CONFIRMATION_MAX_AGE_MS;
  for (const [confirmationId, entry] of pendingOwnerConfirmations) {
    if (entry.status) continue;
    if (entry.guild_id !== guildId) continue;
    if (entry.createdAtMs < cutoff) continue;
    const { createdAtMs, ...publicShape } = entry;
    return publicShape;
  }
  return undefined;
}

// What could still register the guild with the console it is registered with now:
// owner confirmations for it, from any console and also answered ones, which a
// late poll would read as "confirmed"; and invites that hold a copy of its token.
// An invite does not know its guild yet. A token that cannot be read matches
// every invite of that console.
function findPendingRegistrations(db, guildId) {
  const url = getConsoleRegistration(db, guildId)?.console_url;
  let token;
  try {
    token = getGuild(db, guildId)?.adapter_token;
  } catch {
    // Unreadable, for example after a key was lost: it must still be removable.
  }
  const confirmationIds = [...pendingOwnerConfirmations].filter(([, entry]) => entry.guild_id === guildId).map(([id]) => id);
  const inviteStates = [...autoInviteSessions]
    .filter(([, session]) => session.console_url === url && (token === undefined || constantTimeStringsEqual(session.adapter_token, token)))
    .map(([state]) => state);
  return { confirmationIds, inviteStates };
}

export function forgetPendingRegistrations(guildId, { confirmationIds, inviteStates }) {
  for (const id of confirmationIds) pendingOwnerConfirmations.delete(id);
  for (const state of inviteStates) autoInviteSessions.delete(state);
  guildStatsSnapshots.delete(guildId);
  unregisterCounts.set(guildId, unregisterCount(guildId) + 1);
}

// How often the guild was unregistered since this process started. A
// registration that waits for Discord compares it before it stores anything, so
// an unregister that came in meanwhile is not undone.
let unregisterCounts = new Map();
export function unregisterCount(guildId) {
  return unregisterCounts.get(guildId) || 0;
}

export function getAllGuilds(db) {
  return db.prepare("SELECT * FROM guilds").all();
}

export function getActiveGuilds(db) {
  return db.prepare("SELECT * FROM guilds WHERE status = 'active'").all();
}

// A vanity command counter with no operational purpose -- in-memory,
// schema v7. Resets on restart, which is fine for a vanity counter.
let commandCount = 0;

export function incrementCommandCount() {
  commandCount += 1;
}

export function getCommandCount() {
  return commandCount;
}

// Local live-stats snapshot (replaces the Cloudflare KV
// acp-stats-aggregate write, and the on-disk stats_snapshot table before
// it -- schema v7). In-memory only: a restart means a brief "no data
// yet" gap until the next push interval repopulates it, not lost data.
// statsPusher.js calls saveStatsSnapshot on its push interval;
// setupServer.js serves the stored payload as GET /api/live-stats.
let statsSnapshotCache = null;

export function saveStatsSnapshot(stats) {
  statsSnapshotCache = stats;
}

export function getStatsSnapshot() {
  return statsSnapshotCache;
}

// ── Cross-console live-stats push (schema v6, mentat#276) ──────────────
//
// Replaces statsPusher.js's broken pull of Core's admin-tier ops:activity/
// ops:resources routes (a synthetic actor with no real Discord identity
// can never legitimately pass that authorization check) with an opt-in
// push model: each operator's own Core instance pushes its own aggregate
// stats to POST /api/stats/push, authenticated by a per-guild secret only
// that operator's console holds. See mentat#276's Layer 1 Eight-Hats
// design audit for the full rationale behind every choice below.

const STATS_PUSH_DECOY_PLACEHOLDER_PREFIX = "stats-push-decoy-";

// constantTimeStringsEqual is imported from secretsCrypto.js (L2
// /code-review high finding on mentat#276: this used to be a duplicate,
// byte-identical local copy -- setupServer.js's tokenMatches() had the
// exact same implementation. One shared helper now, see that file's
// definition for the full rationale.

// A single, process-lifetime decoy ciphertext used to give the "no real
// secret to check" branch of verifyGuildStatsPushSecret() the same
// decrypt-then-compare cost as the "real secret, wrong value" branch --
// closing the timing side-channel the Layer 1 Security Architect audit
// flagged (finding #2). Lazily generated on first use rather than at
// module load so importing this module never has a KEK-dependent side
// effect.
//
// STATS_PUSH_DECOY_ROW_KEY is a fixed, reserved secret_keys/
// secret_access_log row_key -- never a real Discord guild_id (those are
// numeric snowflakes; this deliberately isn't) -- used ONLY by the decoy
// path below, never written by any real guild's data.
//
// FIX (Layer 3 /code-review ultra, mentat#276/#277 -- CONFIRMED normal):
// the previous version of this decoy only equalized the two branches' DB
// round-trip COUNT (both call decryptColumn() once), but in KEK-configured
// deployments left a real crypto-op divergence: the decoy's wrappedDEK was
// never persisted anywhere, so decryptColumn()'s getWrappedDEK() lookup for
// an arbitrary (non-opted-in or nonexistent) guild_id correctly found
// nothing, and decryptWithDEK() throws immediately on a v2-format
// ciphertext with no wrappedDEK -- 0 AES-GCM operations -- while the
// opted-in path's real per-guild wrappedDEK let decryptWithDEK() proceed
// through unwrapDEK() + the actual secret decrypt, 2 AES-GCM operations.
// An attacker could still time that gap to enumerate which of many
// (publicly known) guild IDs have opted into stats sharing. Fixed by
// persisting the decoy's own wrappedDEK into secret_keys, once, under
// STATS_PUSH_DECOY_ROW_KEY the first time it's generated -- so the
// never-opted-in path's getWrappedDEK() lookup (keyed on this fixed row
// key, not the caller-supplied guild_id) finds a real row too, and
// decryptWithDEK() pays the identical unwrapDEK()+decrypt cost either way.
const STATS_PUSH_DECOY_ROW_KEY = "__stats_push_decoy__";
let _statsPushDecoy;
function statsPushDecoySecret(db) {
  if (_statsPushDecoy === undefined) {
    const { ciphertext, wrappedDEK } = encryptWithDEK(`${STATS_PUSH_DECOY_PLACEHOLDER_PREFIX}${Date.now()}-${Math.random()}`);
    if (wrappedDEK) {
      const version = activeKeyVersion() || 1;
      putWrappedDEK(db, "guilds", STATS_PUSH_DECOY_ROW_KEY, "stats_push_secret", wrappedDEK, version);
    }
    _statsPushDecoy = { ciphertext, wrappedDEK };
  }
  return _statsPushDecoy;
}

// verifyGuildStatsPushSecret: constant-shape, constant-cost auth check for
// POST /api/stats/push. Deliberately does NOT short-circuit on "no such
// guild," "guild exists but never opted in," or "decrypt failed" -- every
// one of those and a genuinely wrong secret all pay the identical
// lookup+decrypt+compare cost and return the identical `false`, so none
// of them are distinguishable to a caller by response shape or timing
// (Layer 1 Security Architect / QA audit findings #1/#2).
//
// FIX (Layer 2 /code-review high, mentat#276): the two branches used to
// diverge in real DB cost, not just outcome -- an opted-in guild's branch
// called decryptColumn(), which does its own getWrappedDEK() SELECT on
// secret_keys plus a logSecretAccess() INSERT on secret_access_log; the
// "no secret to check" branch skipped both and only touched the
// in-memory-cached decoy ciphertext. That's 2 extra DB round-trips only
// the opted-in path ever paid -- a real, measurable timing side-channel
// letting an attacker distinguish "this guild opted in" from "it didn't"
// by request latency alone, even though the *comparison* itself was
// already constant-time. Fixed by routing BOTH cases through the exact
// same decryptColumn() call (same table/columnName, so the same index
// lookups happen either way) -- real ciphertext when a secret exists, the
// decoy ciphertext otherwise -- so the getWrappedDEK SELECT and
// logSecretAccess INSERT happen unconditionally, once, regardless of
// which guild_id was requested or whether it ever opted in.
//
// FIX 2 (Layer 3 /code-review ultra): fix 1 above still keyed the decoy
// path's decryptColumn() call on the caller-supplied guild_id, so its
// getWrappedDEK() lookup correctly found nothing for a never-opted-in or
// nonexistent guild -- leaving a real crypto-op divergence in
// KEK-configured deployments (see statsPushDecoySecret()'s own comment
// for the full mechanism). Fixed by keying the decoy path's lookup on the
// fixed STATS_PUSH_DECOY_ROW_KEY instead of guildId, so it finds the
// decoy's own persisted wrappedDEK and pays the identical
// unwrapDEK()+decrypt cost as a real opted-in guild.
export function verifyGuildStatsPushSecret(db, guildId, providedSecret) {
  const row = db.prepare("SELECT stats_push_secret FROM guilds WHERE guild_id = ?").get(guildId);
  const hasRealSecret = Boolean(row && row.stats_push_secret);
  const ciphertextToDecrypt = hasRealSecret ? row.stats_push_secret : statsPushDecoySecret(db).ciphertext;
  const rowKeyForLookup = hasRealSecret ? guildId : STATS_PUSH_DECOY_ROW_KEY;

  let plaintext = null;
  try {
    plaintext = decryptColumn(db, "guilds", rowKeyForLookup, "stats_push_secret", ciphertextToDecrypt);
  } catch {
    // decrypt_failed is logged by decryptColumn() -- not expected to
    // actually trigger on the decoy path anymore now that its wrappedDEK
    // is real and persisted, but still possible (though rare) for a real
    // row with corrupted ciphertext. Either way, fall through to the
    // uniform-cost comparison below.
  }

  if (hasRealSecret && plaintext !== null) {
    return constantTimeStringsEqual(providedSecret, plaintext);
  }

  constantTimeStringsEqual(providedSecret, plaintext ?? "");
  return false;
}

// setGuildStatsSharingSecret: records an operator's opt-in. Called from
// the setup portal once the operator pastes back the secret their own
// Core instance generated (see docs/design -- secret generation is
// server-side, on Core, mirroring publicDirectory.js's
// getOrCreateIdentity(), NOT browser-generated; Layer 1 audit finding #5
// found the originally-proposed browser-generated pattern doesn't exist
// in this codebase and was already tried and removed, mentat#194).
export function setGuildStatsSharingSecret(db, guildId, secretPlaintext) {
  const encrypted = encryptColumn(db, "guilds", guildId, "stats_push_secret", secretPlaintext);
  db.prepare(`
    UPDATE guilds SET
      stats_push_secret = ?,
      stats_sharing_opted_in_at = datetime('now'),
      stats_sharing_opted_out_at = NULL
    WHERE guild_id = ?
  `).run(encrypted, guildId);
}

// clearGuildStatsSharingSecret: records an operator's revocation. Deletes
// the guild's in-memory snapshot entry too, rather than relying on the
// staleness window alone to stop it being read -- Layer 1 GRC/DBA audit
// findings #14/#26 both flagged that a revoke-just-stops-display (not
// delete) semantic leaves an operator with no basis to believe their
// last-known data was actually erased. The secret/consent update still
// needs to be durable (SQLite); the snapshot delete is an in-memory Map
// delete with no persistence concern, so the two no longer need a shared
// transaction -- there's nothing left to keep atomic between them.
export function clearGuildStatsSharingSecret(db, guildId) {
  db.prepare(`
    UPDATE guilds SET
      stats_push_secret = NULL,
      stats_sharing_opted_out_at = datetime('now')
    WHERE guild_id = ?
  `).run(guildId);
  guildStatsSnapshots.delete(guildId);
}

export function getGuildStatsSharingStatus(db, guildId) {
  const row = db.prepare(
    "SELECT stats_push_secret, stats_sharing_opted_in_at, stats_sharing_opted_out_at FROM guilds WHERE guild_id = ?"
  ).get(guildId);
  if (!row) return { enabled: false, optedInAt: null, optedOutAt: null };
  return {
    enabled: Boolean(row.stats_push_secret),
    optedInAt: row.stats_sharing_opted_in_at || null,
    optedOutAt: row.stats_sharing_opted_out_at || null,
  };
}

// Rejects any value the payload-validation layer wouldn't trust anyway --
// mirrors statsPusher.js's own isValidNumber(), plus explicit bounds
// (Layer 1 Security Architect audit finding #4): a compromised or
// buggy operator console must not be able to write a negative or
// absurdly large value into the shared public aggregate.
const MAX_PLAUSIBLE_STAT_VALUE = 10000;

export function isValidStatsPushValue(value) {
  return typeof value === "number" && Number.isFinite(value) && value >= 0 && value <= MAX_PLAUSIBLE_STAT_VALUE;
}

// guildStatsSnapshots: in-memory Map, guild_id -> { playersOnline,
// spiceFields, sietches, updatedAtMs }. Replaces the on-disk
// guild_stats_snapshot table (schema v7) -- same last-write-wins, one
// entry per guild semantics, just never persisted. The credential and
// consent state this feature depends on (guilds.stats_push_secret,
// stats_sharing_opted_in_at/opted_out_at) stays in SQLite; only the
// numeric values themselves moved to memory.
let guildStatsSnapshots = new Map();

// upsertGuildStatsSnapshot: writes one guild's most recent push.
// updatedAtMs is always stamped by this process's own clock (Date.now()),
// never taken from the pushed payload -- a client-supplied timestamp
// would let a Core host with clock skew make stale data look perpetually
// fresh (or vice versa), defeating the staleness window entirely (Layer 1
// Architect audit finding #10). Returns false (and writes nothing) if any
// field fails validation, leaving the previous snapshot value in place
// rather than overwriting it with garbage.
// nowMs is an optional override purely for test injection (backdating a
// snapshot to exercise the staleness window in getActiveGuildStatsAggregate
// without a real 20-minute wait) -- matches the same `now` dependency-
// injection convention already used in steamLinkRateLimit.js/
// statsPushRateLimit.js. Production callers never pass it.
export function upsertGuildStatsSnapshot(guildId, { playersOnline, spiceFields, sietches }, { nowMs = Date.now() } = {}) {
  if (![playersOnline, spiceFields, sietches].every(isValidStatsPushValue)) {
    return false;
  }
  guildStatsSnapshots.set(guildId, { playersOnline, spiceFields, sietches, updatedAtMs: nowMs });
  return true;
}

// Matches the existing 20-minute staleness concept from
// yacketrj/acp-landing:docs/kv-stats-schema.md.
const STATS_SNAPSHOT_STALENESS_MS = 20 * 60 * 1000;

// getActiveGuildStatsAggregate: sums players_online/spice_fields/sietches
// across every opted-in guild whose snapshot is still fresh AND whose
// guild is currently 'active' -- the explicit status filter is Layer 1
// Architect audit finding #6: without it, a guild the bot was removed
// from (status: 'suspended') would keep contributing to the public
// aggregate indefinitely, since its own Core console has no way to know
// it was removed and would keep pushing regardless. Still takes `db`:
// guild status is the one piece of this check that IS persisted (it
// lives on the guilds table), so this is the one place the in-memory
// snapshot Map and SQLite meet.
//
// activeGuilds is optional (L2 /code-review high finding on mentat#276):
// pushStats() already fetches getActiveGuilds(db) once for its own
// payload fields and was making this function run the identical query a
// second time on every push cycle. Callers that already have a fresh
// active-guilds list (pushStats()) should pass it directly; every other
// caller (tests, any future one-off caller) can omit it and this
// function queries it itself exactly as before.
export function getActiveGuildStatsAggregate(db, activeGuilds = getActiveGuilds(db)) {
  const activeGuildIds = new Set(activeGuilds.map((g) => g.guild_id));
  const cutoff = Date.now() - STATS_SNAPSHOT_STALENESS_MS;
  let playersOnline = 0, spiceFields = 0, sietches = 0, contributingGuilds = 0;
  for (const [guildId, snapshot] of guildStatsSnapshots) {
    if (!activeGuildIds.has(guildId)) continue;
    if (snapshot.updatedAtMs < cutoff) continue;
    playersOnline += snapshot.playersOnline;
    spiceFields += snapshot.spiceFields;
    sietches += snapshot.sietches;
    contributingGuilds += 1;
  }
  return { players_online: playersOnline, spice_fields: spiceFields, sietches, contributing_guilds: contributingGuilds };
}

export function getGuildFaction(db, guildId) {
  const row = db.prepare("SELECT faction FROM guild_settings WHERE guild_id = ?").get(guildId);
  return row?.faction || "";
}

export function setGuildFaction(db, guildId, faction) {
  db.prepare("UPDATE guild_settings SET faction = ? WHERE guild_id = ?").run(faction, guildId);
}

// ── goals / goal_on_hand_entries / goal_audit_log (Phase 3) ──
export function createGoal(db, { ownerType, ownerId, itemId, itemKind, targetQuantity, stationTier, craftingContract, dueAt, createdBy }) {
  const result = db.prepare(`
    INSERT INTO goals (owner_type, owner_id, item_id, item_kind, target_quantity, station_tier, crafting_contract, due_at, created_by)
    VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
  `).run(ownerType, ownerId, itemId, itemKind, targetQuantity, stationTier ?? null, craftingContract ? 1 : 0, dueAt ?? null, createdBy);
  return result.lastInsertRowid;
}

export function getGoalScoped(db, { id, ownerType, ownerId }) {
  return db.prepare("SELECT * FROM goals WHERE id = ? AND owner_type = ? AND owner_id = ?").get(id, ownerType, ownerId);
}

export function listGoalsByOwner(db, { ownerType, ownerId, includeCompleted = false }) {
  if (includeCompleted) {
    return db.prepare("SELECT * FROM goals WHERE owner_type = ? AND owner_id = ? ORDER BY created_at").all(ownerType, ownerId);
  }
  return db.prepare("SELECT * FROM goals WHERE owner_type = ? AND owner_id = ? AND status = 'active' ORDER BY created_at").all(ownerType, ownerId);
}

export function countGoalsByOwner(db, { ownerType, ownerId, statuses }) {
  const placeholders = statuses.map(() => "?").join(",");
  const row = db.prepare(`SELECT COUNT(*) AS n FROM goals WHERE owner_type = ? AND owner_id = ? AND status IN (${placeholders})`).get(ownerType, ownerId, ...statuses);
  return row.n;
}

export function setGoalOnHandEntry(db, { goalId, node, quantity, updatedBy }) {
  const previous = db.prepare("SELECT quantity, updated_by, updated_at FROM goal_on_hand_entries WHERE goal_id = ? AND node = ?").get(goalId, node);
  db.prepare(`
    INSERT INTO goal_on_hand_entries (goal_id, node, quantity, updated_by, updated_at)
    VALUES (?, ?, ?, ?, datetime('now'))
    ON CONFLICT (goal_id, node) DO UPDATE SET
      quantity = excluded.quantity,
      updated_by = excluded.updated_by,
      updated_at = excluded.updated_at
  `).run(goalId, node, quantity, updatedBy);
  if (!previous) return null;
  return { previousQuantity: previous.quantity, previousUpdatedBy: previous.updated_by, previousUpdatedAt: previous.updated_at };
}

export function getGoalOnHandEntries(db, goalId) {
  return db.prepare("SELECT * FROM goal_on_hand_entries WHERE goal_id = ?").all(goalId);
}

export function countGoalOnHandEntries(db, goalId) {
  return db.prepare("SELECT COUNT(*) AS n FROM goal_on_hand_entries WHERE goal_id = ?").get(goalId).n;
}

export function completeGoal(db, { id }) {
  db.prepare("UPDATE goals SET status = 'completed', completed_at = datetime('now'), updated_at = datetime('now') WHERE id = ?").run(id);
}

export function deleteGoalScoped(db, { id, ownerType, ownerId }) {
  const result = db.prepare("DELETE FROM goals WHERE id = ? AND owner_type = ? AND owner_id = ?").run(id, ownerType, ownerId);
  return result.changes > 0;
}

export function appendGoalAuditLog(db, { goalId, action, actorId, node = null, previousQuantity = null, newQuantity = null }) {
  db.prepare(`
    INSERT INTO goal_audit_log (goal_id, action, actor_id, node, previous_quantity, new_quantity)
    VALUES (?, ?, ?, ?, ?, ?)
  `).run(goalId, action, actorId, node, previousQuantity, newQuantity);
}

export function getGoalAuditLog(db, goalId) {
  return db.prepare("SELECT * FROM goal_audit_log WHERE goal_id = ? ORDER BY created_at, id").all(goalId);
}

// Resets every piece of ephemeral, in-memory-only state introduced by the
// schema v7 hardening pass (oauth sessions, the command counter, the
// live-stats caches). Test-only -- production code has no reason to ever
// clear these mid-process.
//
// _statsPushDecoy (Layer 3 /code-review ultra nit, mentat#276/#277): this
// used to be omitted here, so a decoy ciphertext/wrappedDEK minted under
// one test's crypto configuration (ACP_SECRETS_KEY/ACP_KEK_FILE, toggled
// per test elsewhere in this suite's beforeEach) was silently reused by
// later tests with a DIFFERENT configuration -- masking exactly the
// timing/crypto-cost invariants those tests exist to check. Resetting it
// here is now also load-bearing for correctness, not just hygiene: each
// test's fresh (`:memory:`) database needs its OWN persisted decoy
// secret_keys row (see statsPushDecoySecret()'s comment), and resetting
// `_statsPushDecoy` is what forces that row to be (re)persisted against
// the current test's db on its next call, instead of silently reusing a
// value -- and the DB row that came with it -- from a previous test's
// now-discarded database.
export function _resetEphemeralStateForTests() {
  oauthSessions = new Map();
  autoInviteSessions = new Map();
  pendingOwnerConfirmations = new Map();
  unregisterCounts = new Map();
  commandCount = 0;
  statsSnapshotCache = null;
  guildStatsSnapshots = new Map();
  _statsPushDecoy = undefined;
}
