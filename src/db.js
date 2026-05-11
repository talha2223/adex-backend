const Database = require('better-sqlite3');
const path = require('path');
const fs = require('fs');

function initDb(dbPath) {
  const db = new Database(dbPath);
  
  // Enable WAL mode for better concurrency
  db.pragma('journal_mode = WAL');
  db.pragma('foreign_keys = ON');

  // Create schema
  const schema = `
    CREATE TABLE IF NOT EXISTS devices (
      id TEXT PRIMARY KEY,
      token TEXT NOT NULL,
      name TEXT,
      model TEXT,
      android_version TEXT,
      app_version TEXT,
      status TEXT DEFAULT 'offline',
      last_seen INTEGER,
      created_at INTEGER,
      updated_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS pairing_codes (
      code TEXT PRIMARY KEY,
      device_id TEXT NOT NULL,
      expires_at INTEGER NOT NULL,
      claimed_at INTEGER,
      claimed_by_discord_user_id TEXT,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS guild_admins (
      guild_id TEXT NOT NULL,
      discord_user_id TEXT NOT NULL,
      created_at INTEGER,
      PRIMARY KEY (guild_id, discord_user_id)
    );

    CREATE TABLE IF NOT EXISTS guild_devices (
      guild_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      created_at INTEGER,
      PRIMARY KEY (guild_id, device_id)
    );

    CREATE TABLE IF NOT EXISTS channel_device_bindings (
      channel_id TEXT PRIMARY KEY,
      guild_id TEXT NOT NULL,
      device_id TEXT NOT NULL,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS commands (
      id TEXT PRIMARY KEY,
      request_id TEXT,
      device_id TEXT NOT NULL,
      guild_id TEXT NOT NULL,
      channel_id TEXT NOT NULL,
      discord_user_id TEXT NOT NULL,
      command_name TEXT NOT NULL,
      payload_json TEXT,
      status TEXT DEFAULT 'queued',
      created_at INTEGER,
      updated_at INTEGER,
      expires_at INTEGER,
      error_code TEXT,
      error_message TEXT
    );

    CREATE TABLE IF NOT EXISTS command_results (
      id TEXT PRIMARY KEY,
      command_id TEXT NOT NULL,
      status TEXT NOT NULL,
      data_json TEXT,
      error_code TEXT,
      error_message TEXT,
      media_id TEXT,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS media_files (
      id TEXT PRIMARY KEY,
      command_id TEXT,
      file_name TEXT,
      mime_type TEXT,
      file_path TEXT,
      file_size INTEGER,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS audit_logs (
      id INTEGER PRIMARY KEY AUTOINCREMENT,
      guild_id TEXT,
      discord_user_id TEXT,
      action TEXT,
      target TEXT,
      metadata_json TEXT,
      created_at INTEGER
    );

    CREATE TABLE IF NOT EXISTS locked_apps (
      device_id TEXT NOT NULL,
      package_name TEXT NOT NULL,
      created_at INTEGER,
      PRIMARY KEY (device_id, package_name)
    );

    CREATE INDEX IF NOT EXISTS idx_commands_device ON commands(device_id);
    CREATE INDEX IF NOT EXISTS idx_commands_status ON commands(status);
    CREATE INDEX IF NOT EXISTS idx_commands_expires ON commands(expires_at);
    CREATE INDEX IF NOT EXISTS idx_audit_target ON audit_logs(target);
  `;

  db.exec(schema);
  console.log('Database initialized');

  return db;
}

module.exports = { initDb };