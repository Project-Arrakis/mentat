#!/usr/bin/env node
//
// rollback-console-control.js -- removes the console control tables
// (mentat#519, mentat#523) from a mentat database.
//
// Rolling the CODE back does not need this: older code ignores these
// tables. Use it to remove the stored control keys as well, or to start the
// feature again from nothing. schema_version is not touched, because the
// tables never had a version of their own.
//
// Run the newest version of this script you have, before the code goes back: an
// older one does not know the newer tables and leaves them behind.
//
// Effect: every console has to register again to get a new control key. A console
// that has unregistered can no longer read that it did, and its server stays
// unregistered. Guild registrations, adapter tokens and role mappings are not
// touched, and what an unregister removed does not come back.
//
// Stop the bot first. Newer code creates the tables again, empty, on its next
// start. A backup is written next to the database before anything is dropped;
// to undo, stop the bot and put that file back (remove the -wal and -shm files
// of the replaced database). The backup holds the encrypted secrets, so delete
// it when it is no longer needed.
//
// Usage:
//   node scripts/rollback-console-control.js [--db path/to/acp.db] [--dry-run]
//
// Exit codes: 0 = success (or dry-run), 1 = failure / refused.

import { chmodSync } from "node:fs";
import { pathToFileURL } from "node:url";
import { parseArgs } from "node:util";
import Database from "better-sqlite3";

const TABLES = ["console_control_keys", "console_control_nonces", "console_idempotency_results", "console_registration_tombstones"];

export async function runRollback(dbPath, { dryRun = false } = {}) {
  const db = new Database(dbPath, { fileMustExist: true });
  try {
    const exists = db.prepare("SELECT 1 FROM sqlite_master WHERE type = 'table' AND name = ?").pluck();
    if (!exists.get("schema_version") || !exists.get("secret_keys")) {
      throw new Error(`${dbPath} does not look like a mentat database. Refusing to change it.`);
    }
    const rows = {};
    for (const table of TABLES) {
      if (exists.get(table)) rows[table] = db.prepare(`SELECT count(*) FROM ${table}`).pluck().get();
    }
    if (dryRun || Object.keys(rows).length === 0) return { dryRun, rows, backupPath: null };

    const backupPath = `${dbPath}.pre-console-control-rollback-${new Date().toISOString().replace(/[:.]/g, "-")}`;
    await db.backup(backupPath);
    chmodSync(backupPath, 0o600);
    db.transaction(() => {
      for (const table of TABLES) db.prepare(`DROP TABLE IF EXISTS ${table}`).run();
      db.prepare("DELETE FROM secret_keys WHERE table_name IN ('console_control_keys', 'console_registration_tombstones')").run();
    })();
    return { dryRun, rows, backupPath };
  } finally {
    db.close();
  }
}

async function main() {
  let options;
  try {
    // Strict: a mistyped --dry-run must not run the real thing.
    options = parseArgs({ options: { db: { type: "string" }, "dry-run": { type: "boolean", default: false } } }).values;
    if (options.db === "") throw new Error("--db needs a path.");
  } catch (err) {
    throw new Error(`${err.message}\nUsage: node scripts/rollback-console-control.js [--db path/to/acp.db] [--dry-run]`);
  }
  const dbPath = options.db || process.env.ACP_DB_PATH || "data/acp.db";
  const result = await runRollback(dbPath, { dryRun: options["dry-run"] });

  const found = Object.entries(result.rows).map(([table, count]) => `${table} (${count} rows)`).join(", ");
  if (!found) console.log(`[rollback-console-control] ${dbPath} has none of the tables. Nothing to do.`);
  else if (result.dryRun) console.log(`[rollback-console-control] dry-run: would drop ${found}. Nothing modified.`);
  else console.log(`[rollback-console-control] dropped ${found}. Backup: ${result.backupPath}`);
}

if (process.argv[1] && import.meta.url === pathToFileURL(process.argv[1]).href) {
  main().catch((err) => {
    console.error(`[rollback-console-control] ABORT: ${err.message}`);
    process.exitCode = 1;
  });
}
