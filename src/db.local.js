/**
 * Local Node.js SQLite adapter using better-sqlite3.
 *
 * ⚠️  This file is ONLY used by server.js (local dev) and migrate.js.
 *     It is NEVER imported by index.js (the Cloudflare Worker entry point).
 *     Wrangler will therefore never bundle this file or better-sqlite3.
 */
import Database from 'better-sqlite3';
import path from 'path';
import fs from 'fs';
import { fileURLToPath } from 'url';

const __filename = fileURLToPath(import.meta.url);
const __dirname = path.dirname(__filename);

// Singleton SQLite connection
let localDbInstance = null;

export function getLocalDb() {
  if (!localDbInstance) {
    const dbPath = path.resolve(__dirname, '../umoja.sqlite');
    localDbInstance = new Database(dbPath);
    localDbInstance.pragma('journal_mode = WAL');
    localDbInstance.pragma('foreign_keys = ON');
  }
  return localDbInstance;
}

/**
 * Returns an async-compatible DB adapter wrapping better-sqlite3.
 * The interface matches the D1 adapter in db.js so all route handlers
 * work identically in both environments.
 */
export function getLocalDbAdapter() {
  const localDb = getLocalDb();
  return {
    async query(sql, params = []) {
      const stmt = localDb.prepare(sql);
      return stmt.all(...params);
    },
    async queryOne(sql, params = []) {
      const stmt = localDb.prepare(sql);
      return stmt.get(...params) || null;
    },
    async execute(sql, params = []) {
      const stmt = localDb.prepare(sql);
      const res = stmt.run(...params);
      return {
        success: true,
        changes: res.changes,
        lastRowId: res.lastInsertRowid
      };
    },
    async batch(statements) {
      const runBatch = localDb.transaction((stmts) => {
        for (const s of stmts) {
          localDb.prepare(s.sql).run(...(s.params || []));
        }
      });
      runBatch(statements);
      return { success: true };
    }
  };
}

/**
 * Initialize local SQLite with schema.sql and seed.sql.
 * Called once on local server startup.
 */
export function initDb(sqliteDb = null) {
  const db = sqliteDb || getLocalDb();
  const schemaPath = path.resolve(__dirname, '../schema.sql');
  const seedPath = path.resolve(__dirname, '../seed.sql');

  if (fs.existsSync(schemaPath)) {
    const schemaSql = fs.readFileSync(schemaPath, 'utf8');
    db.exec(schemaSql);
  }

  // Seed services and countries if services table is empty
  let serviceCount = 0;
  try {
    const row = db.prepare('SELECT count(*) as count FROM services').get();
    serviceCount = row ? row.count : 0;
  } catch (e) {
    serviceCount = 0;
  }

  if (serviceCount === 0 && fs.existsSync(seedPath)) {
    const seedSql = fs.readFileSync(seedPath, 'utf8');
    db.exec(seedSql);
  }

  // Idempotent column migrations for existing databases
  const ensureColumn = (table, col, def) => {
    try {
      const cols = db.prepare(`PRAGMA table_info(${table})`).all();
      if (!cols.some(c => c.name === col)) {
        db.exec(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`);
      }
    } catch (e) {
      // ignore if table doesn't exist yet
    }
  };
  ensureColumn('users', 'avatar', "TEXT DEFAULT ''");
  ensureColumn('listings', 'virtual_tour_url', "TEXT DEFAULT ''");
  ensureColumn('listings', 'posted_by_avatar', "TEXT DEFAULT ''");
  ensureColumn('plots', 'virtual_tour_url', "TEXT DEFAULT ''");
  ensureColumn('message_threads', 'contact_avatar', "TEXT DEFAULT ''");
  ensureColumn('interested', 'owner_avatar', "TEXT DEFAULT ''");
}
