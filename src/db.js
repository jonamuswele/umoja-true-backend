/**
 * Worker-safe Database Adapter for Hono.
 *
 * - In Cloudflare Workers (production): uses the D1 binding (c.env.DB)
 * - In local Node.js dev (server.js): uses a SQLite adapter injected via
 *   middleware as '__localDb' on the Hono context.
 *
 * ⚠️  This file has NO Node.js imports (no fs, path, better-sqlite3, url).
 *     It is safe to bundle with Wrangler for Cloudflare Workers.
 *     All local-only SQLite code lives in db.local.js.
 */

import { SCHEMA_SQL, SEED_SQL } from './initialData.js';

const SAFE_IDENT = /^[a-z_][a-z0-9_]*$/i;

function sanitizeParams(params) {
  if (!Array.isArray(params)) throw new Error('SQL parameters must be an array');
  return params.map((p) => {
    if (p === undefined) return null;
    if (p === null || typeof p === 'string' || typeof p === 'number' || typeof p === 'bigint') return p;
    if (typeof p === 'boolean') return p ? 1 : 0;
    throw new Error('Invalid SQL parameter type');
  });
}

function assertSingleStatement(sql) {
  if (typeof sql !== 'string' || !sql.trim()) throw new Error('Invalid SQL statement');
  const stripped = sql.replace(/'([^']|'')*'/g, "''").trim().replace(/;$/, '');
  if (stripped.includes(';')) {
    throw new Error('Multi-statement SQL queries are prohibited');
  }
}

let isInitialized = false;

/**
 * Automatically ensures D1 tables and initial seed data exist
 * without requiring manual CLI command execution.
 */
export async function ensureDbInitialized(c) {
  if (isInitialized) return;
  const d1 = c?.env?.DB;
  if (d1) {
    try {
      const tableCheck = await d1.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='services'").first();
      if (!tableCheck) {
        console.log('⚡ Initializing Cloudflare D1 tables and baseline catalog...');
        if (typeof d1.exec === 'function') {
          await d1.exec(SCHEMA_SQL);
          await d1.exec(SEED_SQL);
        } else {
          const stmts = SCHEMA_SQL.split(';').map(s => s.trim()).filter(Boolean);
          for (const s of stmts) {
            await d1.prepare(s).run();
          }
          const seedStmts = SEED_SQL.split(';').map(s => s.trim()).filter(Boolean);
          for (const s of seedStmts) {
            await d1.prepare(s).run();
          }
        }
        console.log('✅ D1 auto-schema & seed complete!');
      } else {
        const ensureD1Column = async (table, col, def) => {
          if (!SAFE_IDENT.test(table) || !SAFE_IDENT.test(col)) {
            throw new Error('Unsafe table or column identifier');
          }
          try {
            const { results } = await d1.prepare(`PRAGMA table_info(${table})`).all();
            if (!results?.some(c => c.name === col)) {
              await d1.prepare(`ALTER TABLE ${table} ADD COLUMN ${col} ${def}`).run();
            }
          } catch (e) {
            // non-blocking
          }
        };
        await ensureD1Column('users', 'avatar', "TEXT DEFAULT ''");
        await ensureD1Column('users', 'email_verified', 'INTEGER NOT NULL DEFAULT 1');
        await ensureD1Column('listings', 'virtual_tour_url', "TEXT DEFAULT ''");
        await ensureD1Column('listings', 'posted_by_avatar', "TEXT DEFAULT ''");
        await ensureD1Column('plots', 'virtual_tour_url', "TEXT DEFAULT ''");
        await ensureD1Column('message_threads', 'contact_avatar', "TEXT DEFAULT ''");
        await ensureD1Column('interested', 'owner_avatar', "TEXT DEFAULT ''");

        await d1.prepare(`
          CREATE TABLE IF NOT EXISTS pending_registrations (
            id TEXT PRIMARY KEY,
            name TEXT NOT NULL,
            email TEXT UNIQUE NOT NULL,
            phone TEXT DEFAULT '',
            location TEXT DEFAULT '',
            avatar TEXT DEFAULT '',
            role_title TEXT DEFAULT 'Verified Member',
            password_hash TEXT NOT NULL,
            token_hash TEXT NOT NULL,
            expires_at INTEGER NOT NULL,
            created_at DATETIME DEFAULT CURRENT_TIMESTAMP
          )
        `).run();
        await d1.prepare('CREATE INDEX IF NOT EXISTS idx_pending_reg_email ON pending_registrations(email)').run();
        await d1.prepare('CREATE INDEX IF NOT EXISTS idx_pending_reg_token ON pending_registrations(token_hash)').run();
      }
      isInitialized = true;
    } catch (err) {
      console.warn('D1 auto-init check:', err.message);
    }
  }
}

/**
 * Returns a unified async DB adapter for any route handler.
 * Works in both Cloudflare Workers (D1) and local Node.js (better-sqlite3).
 */
export function getDb(c) {
  // --- Cloudflare Workers: D1 binding ---
  const d1 = c?.env?.DB;
  if (d1) {
    return {
      async query(sql, params = []) {
        assertSingleStatement(sql);
        const stmt = d1.prepare(sql).bind(...sanitizeParams(params));
        const { results } = await stmt.all();
        return results || [];
      },
      async queryOne(sql, params = []) {
        assertSingleStatement(sql);
        const stmt = d1.prepare(sql).bind(...sanitizeParams(params));
        return await stmt.first();
      },
      async execute(sql, params = []) {
        assertSingleStatement(sql);
        const stmt = d1.prepare(sql).bind(...sanitizeParams(params));
        const res = await stmt.run();
        return {
          success: res.success,
          changes: res.meta?.changes ?? 0,
          lastRowId: res.meta?.last_row_id
        };
      },
      async batch(statements) {
        const d1Stmts = statements.map(s => {
          assertSingleStatement(s.sql);
          return d1.prepare(s.sql).bind(...sanitizeParams(s.params || []));
        });
        return await d1.batch(d1Stmts);
      }
    };
  }

  // --- Local Node.js dev: adapter injected by server.js middleware or global ---
  const localDb = c?.get?.('__localDb') || globalThis.__localDb;
  if (localDb) return localDb;

  throw new Error(
    'No database available. In Workers: check D1 binding in wrangler.toml. ' +
    'In local dev: ensure server.js injects the __localDb context variable.'
  );
}
