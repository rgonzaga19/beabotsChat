import fs from "node:fs";
import path from "node:path";
import { fileURLToPath } from "node:url";
import Database from "better-sqlite3";
import pg from "pg";

const { Pool } = pg;
const __dirname = path.dirname(fileURLToPath(import.meta.url));
const DATABASE_URL = process.env.DATABASE_URL?.trim();
const SQLITE_PATH = path.resolve(__dirname, process.env.SQLITE_PATH || "./data/beabots.sqlite");

let sqlite;
let pool;
let initialized = false;

export const databaseType = DATABASE_URL ? "Neon PostgreSQL" : "local SQLite";

function mapSqliteRow(row) {
  return {
    id: row.id,
    title: row.title,
    messages: JSON.parse(row.messages_json),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    customTitle: Boolean(row.custom_title),
  };
}

function mapPostgresRow(row) {
  return {
    id: row.id,
    title: row.title,
    messages: row.messages,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
    customTitle: row.custom_title,
  };
}

export async function initDatabase() {
  if (initialized) return;

  if (DATABASE_URL) {
    pool = new Pool({
      connectionString: DATABASE_URL,
      max: Number(process.env.PG_POOL_MAX || 5),
      idleTimeoutMillis: 30_000,
      connectionTimeoutMillis: 10_000,
      keepAlive: true,
    });
    await pool.query("CREATE TABLE IF NOT EXISTS conversations (client_id TEXT NOT NULL, id TEXT NOT NULL, title VARCHAR(80) NOT NULL, messages JSONB NOT NULL DEFAULT '[]'::jsonb, created_at BIGINT NOT NULL, updated_at BIGINT NOT NULL, custom_title BOOLEAN NOT NULL DEFAULT FALSE, PRIMARY KEY (client_id, id))");
    await pool.query("CREATE INDEX IF NOT EXISTS conversations_client_created_idx ON conversations (client_id, created_at DESC, id)");
  } else {
    fs.mkdirSync(path.dirname(SQLITE_PATH), { recursive: true });
    sqlite = new Database(SQLITE_PATH);
    sqlite.pragma("journal_mode = WAL");
    sqlite.pragma("foreign_keys = ON");
    sqlite.exec("CREATE TABLE IF NOT EXISTS conversations (client_id TEXT NOT NULL, id TEXT NOT NULL, title TEXT NOT NULL, messages_json TEXT NOT NULL DEFAULT '[]', created_at INTEGER NOT NULL, updated_at INTEGER NOT NULL, custom_title INTEGER NOT NULL DEFAULT 0, PRIMARY KEY (client_id, id)); CREATE INDEX IF NOT EXISTS conversations_client_created_idx ON conversations (client_id, created_at DESC, id);");
  }

  initialized = true;
}

export async function listConversations(clientId) {
  if (pool) {
    const { rows } = await pool.query(
      "SELECT id, title, messages, created_at, updated_at, custom_title FROM conversations WHERE client_id = $1 ORDER BY created_at DESC, id",
      [clientId]
    );
    return rows.map(mapPostgresRow);
  }

  return sqlite
    .prepare("SELECT id, title, messages_json, created_at, updated_at, custom_title FROM conversations WHERE client_id = ? ORDER BY created_at DESC, id")
    .all(clientId)
    .map(mapSqliteRow);
}

export async function saveConversation(clientId, conversation) {
  if (pool) {
    const { rowCount } = await pool.query(
      "INSERT INTO conversations (client_id, id, title, messages, created_at, updated_at, custom_title) VALUES ($1, $2, $3, $4::jsonb, $5, $6, $7) ON CONFLICT (client_id, id) DO UPDATE SET title = EXCLUDED.title, messages = EXCLUDED.messages, updated_at = EXCLUDED.updated_at, custom_title = EXCLUDED.custom_title WHERE conversations.updated_at <= EXCLUDED.updated_at",
      [
        clientId,
        conversation.id,
        conversation.title,
        JSON.stringify(conversation.messages),
        conversation.createdAt,
        conversation.updatedAt,
        conversation.customTitle,
      ]
    );
    return rowCount > 0;
  }

  const result = sqlite
    .prepare("INSERT INTO conversations (client_id, id, title, messages_json, created_at, updated_at, custom_title) VALUES (@clientId, @id, @title, @messages, @createdAt, @updatedAt, @customTitle) ON CONFLICT (client_id, id) DO UPDATE SET title = excluded.title, messages_json = excluded.messages_json, updated_at = excluded.updated_at, custom_title = excluded.custom_title WHERE conversations.updated_at <= excluded.updated_at")
    .run({
      clientId,
      id: conversation.id,
      title: conversation.title,
      messages: JSON.stringify(conversation.messages),
      createdAt: conversation.createdAt,
      updatedAt: conversation.updatedAt,
      customTitle: conversation.customTitle ? 1 : 0,
    });
  return result.changes > 0;
}

export async function deleteConversation(clientId, id) {
  if (pool) {
    const { rowCount } = await pool.query(
      "DELETE FROM conversations WHERE client_id = $1 AND id = $2",
      [clientId, id]
    );
    return rowCount > 0;
  }

  return sqlite
    .prepare("DELETE FROM conversations WHERE client_id = ? AND id = ?")
    .run(clientId, id).changes > 0;
}

export async function closeDatabase() {
  if (pool) {
    await pool.end();
    pool = null;
  }
  if (sqlite?.open) {
    sqlite.close();
    sqlite = null;
  }
  initialized = false;
}
