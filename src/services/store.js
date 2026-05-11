const { nowMs } = require('../utils/time');
const { generatePairCode, generateToken, generateId } = require('../utils/random');
const path = require('path');
const fs = require('fs');

function createStore(db, config) {
  function withJson(v) { return JSON.stringify(v ?? {}); }
  function parseJson(v, fallback = {}) {
    if (!v) return fallback;
    try { return JSON.parse(v); } catch (_) { return fallback; }
  }

  // === DEVICE ===
  function registerDevice({ deviceId, deviceToken, name, model, androidVersion, appVersion }) {
    const existing = db.prepare('SELECT * FROM devices WHERE id = ?').get(deviceId);
    const now = nowMs();
    
    if (!existing) {
      const token = generateToken();
      db.prepare(`INSERT INTO devices (id,token,name,model,android_version,app_version,status,last_seen,created_at,updated_at)
        VALUES (?,?,?,?,?,?,'offline',?,?,?)`)
        .run(deviceId, token, name, model, androidVersion, appVersion, now, now, now);
      return { token, isNew: true };
    }
    
    let token = existing.token;
    if (deviceToken && deviceToken !== existing.token) throw new Error('INVALID_TOKEN');
    if (!deviceToken) { token = generateToken(); }
    
    db.prepare(`UPDATE devices SET token=?,name=COALESCE(?,name),model=COALESCE(?,model),android_version=COALESCE(?,android_version),app_version=COALESCE(?,app_version),updated_at=?,last_seen=? WHERE id=?`)
      .run(token, name, model, androidVersion, appVersion, now, now, deviceId);
    
    return { token, isNew: false };
  }

  function validateToken(deviceId, token) {
    if (!deviceId || !token) return false;
    const row = db.prepare('SELECT id FROM devices WHERE id=? AND token=?').get(deviceId, token);
    return Boolean(row);
  }

  // === PAIRING ===
  function createPairingCode(deviceId) {
    const expiresAt = nowMs() + config.pairCodeTtlSeconds * 1000;
    let code = generatePairCode();
    
    for (let i = 0; i < 6; i++) {
      const exists = db.prepare('SELECT code FROM pairing_codes WHERE code=? AND expires_at>? AND claimed_at IS NULL').get(code, nowMs());
      if (!exists) break;
      code = generatePairCode();
    }
    
    db.prepare('DELETE FROM pairing_codes WHERE device_id=?').run(deviceId);
    db.prepare('INSERT INTO pairing_codes (code,device_id,expires_at,created_at) VALUES (?,?,?,?)')
      .run(code, deviceId, expiresAt, nowMs());
    
    return { code, expiresAt };
  }

  function claimPairingCode({ code, guildId, channelId, discordUserId }) {
    const entry = db.prepare('SELECT * FROM pairing_codes WHERE code=?').get(code);
    if (!entry) throw new Error('CODE_NOT_FOUND');
    if (entry.claimed_at) throw new Error('CODE_ALREADY_CLAIMED');
    if (entry.expires_at <= nowMs()) throw new Error('CODE_EXPIRED');

    const now = nowMs();
    db.prepare('UPDATE pairing_codes SET claimed_at=?,claimed_by_discord_user_id=? WHERE code=?')
      .run(now, discordUserId, code);

    // Attach device to guild
    db.prepare('INSERT OR IGNORE INTO guild_devices (guild_id,device_id,created_at) VALUES (?,?,?)')
      .run(guildId, entry.device_id, now);
    
    // Bind channel
    db.prepare('INSERT OR REPLACE INTO channel_device_bindings (channel_id,guild_id,device_id,created_at) VALUES (?,?,?,?)')
      .run(channelId, guildId, entry.device_id, now);

    // Bootstrap admin
    if (config.ownerDiscordUserId === discordUserId) {
      db.prepare('INSERT OR IGNORE INTO guild_admins (guild_id,discord_user_id,created_at) VALUES (?,?,?)')
        .run(guildId, discordUserId, now);
    }

    return { deviceId: entry.device_id, channelId, guildId };
  }

  // === ADMINS ===
  function ensureAdmin(guildId, userId) {
    if (config.ownerDiscordUserId === userId) return true;
    const row = db.prepare('SELECT guild_id FROM guild_admins WHERE guild_id=? AND discord_user_id=?').get(guildId, userId);
    return Boolean(row);
  }

  function addAdmin({ guildId, targetUserId, actorUserId }) {
    db.prepare('INSERT OR IGNORE INTO guild_admins (guild_id,discord_user_id,created_at) VALUES (?,?,?)')
      .run(guildId, targetUserId, nowMs());
  }

  // === CHANNEL BINDING ===
  function bindChannel({ guildId, channelId, deviceId, actorUserId }) {
    const now = nowMs();
    db.prepare('INSERT OR IGNORE INTO guild_devices (guild_id,device_id,created_at) VALUES (?,?,?)')
      .run(guildId, deviceId, now);
    db.prepare('INSERT OR REPLACE INTO channel_device_bindings (channel_id,guild_id,device_id,created_at) VALUES (?,?,?,?)')
      .run(channelId, guildId, deviceId, now);
  }

  function getBoundDevice({ guildId, channelId }) {
    return db.prepare('SELECT device_id FROM channel_device_bindings WHERE guild_id=? AND channel_id=?')
      .get(guildId, channelId);
  }

  // === DEVICES ===
  function listDevices(guildId) {
    return db.prepare(`
      SELECT d.id,d.name,d.model,d.android_version,d.app_version,d.status,d.last_seen,c.channel_id
      FROM guild_devices gd
      JOIN devices d ON d.id=gd.device_id
      LEFT JOIN channel_device_bindings c ON d.id=c.device_id
      WHERE gd.guild_id=?
      ORDER BY d.updated_at DESC
    `).all(guildId);
  }

  function markOnline(deviceId, metadata = {}) {
    const now = nowMs();
    db.prepare('UPDATE devices SET status=?,last_seen=?,updated_at=?,model=COALESCE(?,model),android_version=COALESCE(?,android_version),app_version=COALESCE(?,app_version),name=COALESCE(?,name) WHERE id=?')
      .run('online', now, now, metadata.model||null, metadata.androidVersion||null, metadata.appVersion||null, metadata.name||null, deviceId);
  }

  function markOffline(deviceId) {
    db.prepare('UPDATE devices SET status=?,last_seen=?,updated_at=? WHERE id=?')
      .run('offline', nowMs(), nowMs(), deviceId);
  }

  // === COMMANDS ===
  function createCommand({ guildId, channelId, discordUserId, deviceId, commandName, payload, requestId }) {
    const id = generateId();
    const now = nowMs();
    const expiresAt = now + config.commandTimeoutSeconds * 1000;
    
    db.prepare(`INSERT INTO commands (id,request_id,device_id,guild_id,channel_id,discord_user_id,command_name,payload_json,status,created_at,updated_at,expires_at)
      VALUES (?,?,?,?,?,?,?,?,'queued',?,?,?)`)
      .run(id, requestId, deviceId, guildId, channelId, discordUserId, commandName, withJson(payload), now, now, expiresAt);
    
    return { id, requestId, deviceId, guildId, channelId, discordUserId, commandName, payload, status: 'queued', expiresAt };
  }

  function markDispatched(commandId) {
    db.prepare("UPDATE commands SET status='dispatched',updated_at=? WHERE id=? AND status='queued'").run(nowMs(), commandId);
  }

  function completeCommand({ commandId, status, data, errorCode, errorMessage, mediaId }) {
    const now = nowMs();
    db.prepare('INSERT INTO command_results (id,command_id,status,data_json,error_code,error_message,media_id,created_at) VALUES (?,?,?,?,?,?,?,?)')
      .run(generateId(), commandId, status, withJson(data), errorCode, errorMessage, mediaId, now);
    db.prepare('UPDATE commands SET status=?,error_code=?,error_message=?,updated_at=? WHERE id=?')
      .run(status === 'success' ? 'completed' : 'failed', errorCode, errorMessage, now, commandId);
    return getCommand(commandId);
  }

  function getCommand(commandId) {
    const row = db.prepare('SELECT * FROM commands WHERE id=?').get(commandId);
    if (!row) return null;
    return { ...row, payload: parseJson(row.payload_json) };
  }

  function getQueued(deviceId, limit = 30) {
    return db.prepare(`SELECT * FROM commands WHERE device_id=? AND status='queued' AND expires_at>? ORDER BY created_at ASC LIMIT ?`)
      .all(deviceId, nowMs(), limit).map(r => ({ ...r, payload: parseJson(r.payload_json) }));
  }

  function expireTimedOut() {
    const timedOut = db.prepare(`SELECT id,guild_id,channel_id,discord_user_id,request_id,command_name FROM commands WHERE status IN ('queued','dispatched') AND expires_at<=?`)
      .all(nowMs());
    
    for (const cmd of timedOut) {
      db.prepare("UPDATE commands SET status='timed_out',error_code='TIMEOUT',error_message='Command timed out',updated_at=? WHERE id=?")
        .run(nowMs(), cmd.id);
    }
    return timedOut;
  }

  // === MEDIA ===
  function saveMedia({ commandId, fileName, mimeType, filePath, fileSize }) {
    const mediaId = generateId();
    db.prepare('INSERT INTO media_files (id,command_id,file_name,mime_type,file_path,file_size,created_at) VALUES (?,?,?,?,?,?,?)')
      .run(mediaId, commandId, fileName, mimeType, filePath, fileSize, nowMs());
    return { mediaId };
  }

  function getMedia(mediaId) {
    return db.prepare('SELECT * FROM media_files WHERE id=?').get(mediaId);
  }

  function verifyMediaAccess(commandId, deviceId) {
    const row = db.prepare('SELECT id FROM commands WHERE id=? AND device_id=?').get(commandId, deviceId);
    return Boolean(row);
  }

  function pruneMedia() {
    const cutoff = nowMs() - config.mediaRetentionHours * 3600000;
    const old = db.prepare('SELECT id,file_path FROM media_files WHERE created_at<?').all(cutoff);
    for (const r of old) {
      try { if (r.file_path && fs.existsSync(r.file_path)) fs.unlinkSync(r.file_path); } catch (_) {}
      db.prepare('DELETE FROM media_files WHERE id=?').run(r.id);
    }
    return old.length;
  }

  // === LOCKED APPS ===
  function getLockedApps(deviceId) {
    return db.prepare('SELECT package_name FROM locked_apps WHERE device_id=? ORDER BY package_name').all(deviceId).map(r => r.package_name);
  }

  function upsertLockedApp(deviceId, packageName) {
    db.prepare('INSERT OR IGNORE INTO locked_apps (device_id,package_name,created_at) VALUES (?,?,?)')
      .run(deviceId, packageName, nowMs());
  }

  return {
    registerDevice, validateToken, createPairingCode, claimPairingCode,
    ensureAdmin, addAdmin, bindChannel, getBoundDevice, listDevices,
    markOnline, markOffline, createCommand, markDispatched, completeCommand,
    getCommand, getQueued, expireTimedOut, saveMedia, getMedia,
    verifyMediaAccess, pruneMedia, getLockedApps, upsertLockedApp
  };
}

module.exports = { createStore };