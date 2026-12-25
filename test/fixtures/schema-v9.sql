-- Schema v9 exactly as v1.0.0 creates it (sqlite_master dump, comments removed). Frozen: never regenerate it from newer code.
CREATE TABLE schema_version (
  version INTEGER PRIMARY KEY
);
CREATE TABLE guilds (
  guild_id TEXT PRIMARY KEY,
  guild_name TEXT NOT NULL DEFAULT '',
  console_url TEXT NOT NULL DEFAULT '',
  adapter_token TEXT NOT NULL DEFAULT '',
  status TEXT NOT NULL DEFAULT 'pending',
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  stats_push_secret TEXT,
  stats_sharing_opted_in_at TEXT,
  stats_sharing_opted_out_at TEXT
);
CREATE TABLE guild_roles (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  guild_id TEXT NOT NULL REFERENCES guilds(guild_id) ON DELETE CASCADE,
  role_type TEXT NOT NULL CHECK(role_type IN ('observer', 'admin', 'owner', 'moderator')),
  role_id TEXT NOT NULL,
  UNIQUE(guild_id, role_type, role_id)
);
CREATE TABLE guild_settings (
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
  on_duty_role_id TEXT NOT NULL DEFAULT ''
);
CREATE INDEX idx_guild_roles_guild ON guild_roles(guild_id);
CREATE INDEX idx_guild_roles_type ON guild_roles(guild_id, role_type);
CREATE TABLE key_versions (
  version INTEGER PRIMARY KEY,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  retired_at TEXT
);
CREATE TABLE secret_keys (
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  column_name TEXT NOT NULL,
  wrapped_dek TEXT NOT NULL,
  key_version INTEGER NOT NULL REFERENCES key_versions(version),
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (table_name, row_key, column_name)
);
CREATE TABLE secret_access_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  table_name TEXT NOT NULL,
  row_key TEXT NOT NULL,
  column_name TEXT NOT NULL,
  event TEXT NOT NULL CHECK(event IN ('encrypt', 'decrypt', 'rotate', 'decrypt_failed')),
  key_version INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_secret_access_log_row ON secret_access_log(table_name, row_key, column_name);
CREATE INDEX idx_secret_access_log_created ON secret_access_log(created_at);
CREATE TABLE live_messages (
  guild_id TEXT NOT NULL,
  message_key TEXT NOT NULL,
  channel_id TEXT NOT NULL,
  message_id TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (guild_id, message_key)
);
CREATE TABLE goals (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  owner_type TEXT NOT NULL CHECK (owner_type IN ('player', 'guild')),
  owner_id TEXT NOT NULL,
  item_id TEXT NOT NULL,
  item_kind TEXT NOT NULL CHECK (item_kind IN ('craftable', 'simple')),
  target_quantity INTEGER NOT NULL CHECK (target_quantity BETWEEN 1 AND 100000),
  station_tier TEXT,
  crafting_contract INTEGER NOT NULL DEFAULT 0,
  due_at TEXT,
  status TEXT NOT NULL DEFAULT 'active' CHECK (status IN ('active', 'completed', 'archived')),
  created_by TEXT NOT NULL,
  created_at TEXT NOT NULL DEFAULT (datetime('now')),
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  completed_at TEXT
);
CREATE INDEX idx_goals_owner ON goals(owner_type, owner_id, status);
CREATE TABLE goal_on_hand_entries (
  goal_id INTEGER NOT NULL REFERENCES goals(id) ON DELETE CASCADE,
  node TEXT NOT NULL,
  quantity INTEGER NOT NULL CHECK (quantity BETWEEN 0 AND 100000),
  updated_by TEXT NOT NULL,
  updated_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (goal_id, node)
);
CREATE TABLE goal_audit_log (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  goal_id INTEGER NOT NULL,
  action TEXT NOT NULL CHECK (action IN ('create', 'on_hand_update', 'complete', 'delete')),
  actor_id TEXT NOT NULL,
  node TEXT,
  previous_quantity INTEGER,
  new_quantity INTEGER,
  created_at TEXT NOT NULL DEFAULT (datetime('now'))
);
CREATE INDEX idx_goal_audit_log_goal ON goal_audit_log(goal_id);
CREATE TABLE service_channels (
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
CREATE TABLE service_duty_status (
  guild_id TEXT NOT NULL,
  service_key TEXT NOT NULL,
  user_id TEXT NOT NULL,
  started_at TEXT NOT NULL DEFAULT (datetime('now')),
  PRIMARY KEY (guild_id, service_key, user_id)
);
CREATE TABLE service_applications (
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
CREATE UNIQUE INDEX idx_service_applications_pending
  ON service_applications (guild_id, service_key, applicant_id)
  WHERE status = 'pending';
INSERT INTO schema_version (version) VALUES (9);
