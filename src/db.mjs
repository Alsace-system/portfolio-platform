import { DatabaseSync } from 'node:sqlite';
import fs from 'node:fs';
import path from 'node:path';
import { nowIso, uuid } from './util.mjs';

export function openDb(dataDir) {
  fs.mkdirSync(path.join(dataDir, 'media'), { recursive: true });
  const db = new DatabaseSync(path.join(dataDir, 'app.db'));
  // Single-replica deployment on an NFS PVC: avoid WAL (shared-memory
  // requirement) and rely on busy_timeout + one writer process.
  db.exec(`
    PRAGMA journal_mode = DELETE;
    PRAGMA busy_timeout = 5000;
    PRAGMA foreign_keys = ON;

    CREATE TABLE IF NOT EXISTS users (
      id TEXT PRIMARY KEY,
      email TEXT,
      email_verified INTEGER NOT NULL DEFAULT 0,
      display_name TEXT NOT NULL DEFAULT '',
      handle TEXT UNIQUE,
      role TEXT NOT NULL DEFAULT 'owner',
      status TEXT NOT NULL DEFAULT 'onboarding',
      eligible INTEGER,
      eligibility_guild_id TEXT,
      eligibility_checked_at TEXT,
      suspended_reason TEXT,
      created_at TEXT NOT NULL,
      last_login_at TEXT
    );
    CREATE TABLE IF NOT EXISTS identities (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      provider TEXT NOT NULL,
      iss TEXT NOT NULL,
      sub TEXT NOT NULL,
      created_at TEXT NOT NULL,
      UNIQUE(iss, sub)
    );
    CREATE TABLE IF NOT EXISTS sessions (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      created_at TEXT NOT NULL,
      expires_at TEXT NOT NULL,
      last_seen_at TEXT NOT NULL,
      user_agent TEXT
    );
    CREATE TABLE IF NOT EXISTS auth_states (
      state TEXT PRIMARY KEY,
      provider TEXT NOT NULL,
      nonce TEXT NOT NULL,
      code_verifier TEXT NOT NULL,
      invite_code TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS consents (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      document TEXT NOT NULL,
      version TEXT NOT NULL,
      agreed_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS portfolios (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL UNIQUE REFERENCES users(id),
      headline TEXT NOT NULL DEFAULT '',
      bio TEXT NOT NULL DEFAULT '',
      location TEXT NOT NULL DEFAULT '',
      links TEXT NOT NULL DEFAULT '[]',
      accent_color TEXT NOT NULL DEFAULT '#2563eb',
      theme TEXT NOT NULL DEFAULT 'simple',
      visibility TEXT NOT NULL DEFAULT 'draft',
      moderation_hidden INTEGER NOT NULL DEFAULT 0,
      show_email INTEGER NOT NULL DEFAULT 0,
      avatar_media_id TEXT,
      skills TEXT NOT NULL DEFAULT '[]',
      career TEXT NOT NULL DEFAULT '[]',
      published_snapshot TEXT,
      published_at TEXT,
      version INTEGER NOT NULL DEFAULT 1,
      updated_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS works (
      id TEXT PRIMARY KEY,
      portfolio_id TEXT NOT NULL REFERENCES portfolios(id),
      slug TEXT NOT NULL,
      title TEXT NOT NULL DEFAULT '',
      summary TEXT NOT NULL DEFAULT '',
      body_blocks TEXT NOT NULL DEFAULT '[]',
      cover_media_id TEXT,
      tags TEXT NOT NULL DEFAULT '[]',
      period TEXT NOT NULL DEFAULT '',
      role TEXT NOT NULL DEFAULT '',
      links TEXT NOT NULL DEFAULT '[]',
      sort_order INTEGER NOT NULL DEFAULT 0,
      visibility TEXT NOT NULL DEFAULT 'draft',
      moderation_hidden INTEGER NOT NULL DEFAULT 0,
      version INTEGER NOT NULL DEFAULT 1,
      created_at TEXT NOT NULL,
      updated_at TEXT NOT NULL,
      UNIQUE(portfolio_id, slug)
    );
    CREATE TABLE IF NOT EXISTS media (
      id TEXT PRIMARY KEY,
      user_id TEXT NOT NULL REFERENCES users(id),
      storage_key TEXT NOT NULL,
      mime TEXT NOT NULL,
      alt_text TEXT NOT NULL DEFAULT '',
      byte_size INTEGER NOT NULL,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS reports (
      id TEXT PRIMARY KEY,
      target_type TEXT NOT NULL,
      target_id TEXT NOT NULL,
      target_handle TEXT,
      category TEXT NOT NULL,
      detail TEXT NOT NULL DEFAULT '',
      reporter_contact TEXT,
      status TEXT NOT NULL DEFAULT 'open',
      handled_by TEXT,
      resolution TEXT,
      created_at TEXT NOT NULL,
      handled_at TEXT
    );
    CREATE TABLE IF NOT EXISTS audit_logs (
      id TEXT PRIMARY KEY,
      actor_user_id TEXT,
      action TEXT NOT NULL,
      target TEXT,
      detail TEXT,
      created_at TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS settings (
      key TEXT PRIMARY KEY,
      value TEXT NOT NULL
    );
    CREATE TABLE IF NOT EXISTS handle_history (
      handle TEXT PRIMARY KEY,
      user_id TEXT,
      released_at TEXT NOT NULL,
      reusable_at TEXT NOT NULL
    );
  `);
  // Additive migrations for databases created before a column existed.
  const portfolioCols = db.prepare('PRAGMA table_info(portfolios)').all().map((r) => r.name);
  if (!portfolioCols.includes('skills')) {
    db.exec("ALTER TABLE portfolios ADD COLUMN skills TEXT NOT NULL DEFAULT '[]'");
  }
  if (!portfolioCols.includes('career')) {
    db.exec("ALTER TABLE portfolios ADD COLUMN career TEXT NOT NULL DEFAULT '[]'");
  }
  return db;
}

export function audit(db, actorUserId, action, target = null, detail = null) {
  db.prepare('INSERT INTO audit_logs (id, actor_user_id, action, target, detail, created_at) VALUES (?,?,?,?,?,?)')
    .run(uuid(), actorUserId, action, target, detail ? JSON.stringify(detail) : null, nowIso());
}

export function getSetting(db, key, fallback = null) {
  const row = db.prepare('SELECT value FROM settings WHERE key = ?').get(key);
  return row ? row.value : fallback;
}

export function setSetting(db, key, value) {
  db.prepare('INSERT INTO settings (key, value) VALUES (?,?) ON CONFLICT(key) DO UPDATE SET value = excluded.value')
    .run(key, value);
}
