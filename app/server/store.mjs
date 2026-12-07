import { DatabaseSync } from 'node:sqlite';
import { mkdirSync } from 'node:fs';
import { dirname } from 'node:path';

export class Store {
  constructor(path) {
    if (path !== ':memory:') mkdirSync(dirname(path), { recursive: true });
    this.db = new DatabaseSync(path);
    this.db.exec(`PRAGMA foreign_keys = ON;
      PRAGMA secure_delete = ON;
      PRAGMA journal_mode = DELETE;
      CREATE TABLE IF NOT EXISTS sessions (id TEXT PRIMARY KEY, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS contacts (user_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, data TEXT NOT NULL);
      CREATE TABLE IF NOT EXISTS events (user_id TEXT NOT NULL REFERENCES sessions(id) ON DELETE CASCADE, name TEXT NOT NULL, data TEXT NOT NULL);
    `);
    if (!this.db.prepare('PRAGMA table_info(sessions)').all().some(column => column.name === 'updated_at')) {
      this.db.exec('ALTER TABLE sessions ADD COLUMN updated_at TEXT');
    }
  }
  updatedAt(id) {
    const row = this.db.prepare('SELECT updated_at, data FROM sessions WHERE id = ?').get(id);
    if (!row || row.updated_at) return row?.updated_at;
    const { last_activity_at, created_at } = JSON.parse(row.data);
    return last_activity_at || created_at;
  }
  get(id) {
    const row = this.db.prepare('SELECT data FROM sessions WHERE id = ?').get(id);
    if (!row) return null;
    const state = JSON.parse(row.data);
    state.contacts = this.db.prepare('SELECT data FROM contacts WHERE user_id = ?').all(id).map(row => JSON.parse(row.data));
    state.events = this.db.prepare('SELECT data FROM events WHERE user_id = ?').all(id).map(row => JSON.parse(row.data));
    return state;
  }
  save(state, { updatedAt = new Date().toISOString(), notify = true } = {}) {
    const { contacts, events, ...record } = state;
    this.db.exec('BEGIN IMMEDIATE');
    try {
      this.db.prepare(`INSERT INTO sessions(id, data, updated_at) VALUES(?, ?, ?)
        ON CONFLICT(id) DO UPDATE SET data = excluded.data, updated_at = excluded.updated_at`)
        .run(state.user_id, JSON.stringify(record), updatedAt);
      this.db.prepare('DELETE FROM contacts WHERE user_id = ?').run(state.user_id);
      for (const contact of contacts) this.db.prepare('INSERT INTO contacts(user_id, data) VALUES(?, ?)').run(state.user_id, JSON.stringify(contact));
      this.db.prepare('DELETE FROM events WHERE user_id = ?').run(state.user_id);
      for (const event of events) this.db.prepare('INSERT INTO events(user_id, name, data) VALUES(?, ?, ?)').run(state.user_id, event.name, JSON.stringify(event));
      this.db.exec('COMMIT');
    } catch (error) {
      this.db.exec('ROLLBACK');
      throw error;
    }
    if (notify) this.onSave?.(state, updatedAt);
  }
  all() {
    return this.db.prepare('SELECT id FROM sessions').all().map(row => this.get(row.id));
  }
  delete(id) {
    this.db.prepare('DELETE FROM sessions WHERE id = ?').run(id);
    this.onDelete?.(id);
    this.db.exec('VACUUM');
  }
  close() { this.db.close(); }
}
