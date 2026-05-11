require('dotenv').config();
const express = require('express');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const http = require('http');
const fs = require('fs');
const path = require('path');

const app = express();
const server = http.createServer(app);
const wss = new WebSocketServer({ server, path: '/ws' });

app.use(cors());
app.use(express.json({ limit: '10mb' }));
app.use(express.static('public'));

// ====== IN-MEMORY STORE (like Redis) ======
const devices = new Map();
const commands = new Map();
const commandResults = new Map();
const pendingCommands = new Map(); // deviceId -> queue
const onlineDevices = new Set();

// ====== WEBSOCKET HUB ======
wss.on('connection', (ws) => {
  console.log('[WS] New connection');
  ws.isAlive = true;
  ws.deviceId = null;
  ws.on('pong', () => { ws.isAlive = true; });

  ws.on('message', (data) => {
    try {
      const msg = JSON.parse(data.toString());
      handleWsMessage(ws, msg);
    } catch (e) {
      console.error('[WS] Parse error:', e.message);
    }
  });

  ws.on('close', () => {
    if (ws.deviceId) {
      onlineDevices.delete(ws.deviceId);
      devices.get(ws.deviceId)?.delete('ws');
      broadcast({ type: 'device_offline', deviceId: ws.deviceId });
      console.log(`[WS] Device ${ws.deviceId} disconnected`);
    }
  });
});

// Heartbeat
setInterval(() => {
  wss.clients.forEach((ws) => {
    if (!ws.isAlive) return ws.terminate();
    ws.isAlive = false;
    ws.ping();
  });
}, 30000);

function handleWsMessage(ws, msg) {
  switch (msg.type) {
    case 'device.hello':
      handleDeviceHello(ws, msg);
      break;
    case 'device.heartbeat':
      ws.send(JSON.stringify({ type: 'server.heartbeat.ack' }));
      break;
    case 'device.result':
      handleDeviceResult(ws, msg);
      break;
    case 'device.event':
      handleDeviceEvent(ws, msg);
      break;
    case 'bot.subscribe':
      handleBotSubscribe(ws, msg);
      break;
    default:
      ws.send(JSON.stringify({ type: 'server.error', code: 'UNKNOWN_TYPE' }));
  }
}

function handleDeviceHello(ws, msg) {
  const { deviceId, deviceToken, name, model, androidVersion } = msg;
  if (!deviceId || !deviceToken) {
    ws.send(JSON.stringify({ type: 'server.error', code: 'AUTH_REQUIRED' }));
    ws.close();
    return;
  }

  // Simple token validation (in production, check against DB)
  const storedToken = devices.get(deviceId)?.get('token');
  if (storedToken && storedToken !== deviceToken) {
    ws.send(JSON.stringify({ type: 'server.error', code: 'AUTH_FAILED' }));
    ws.close();
    return;
  }

  // Register device
  if (!devices.has(deviceId)) {
    devices.set(deviceId, new Map());
  }
  devices.get(deviceId).set('ws', ws);
  devices.get(deviceId).set('name', name || 'Unknown');
  devices.get(deviceId).set('model', model || 'Android');
  devices.get(deviceId).set('androidVersion', androidVersion || 'Unknown');
  devices.get(deviceId).set('lastSeen', Date.now());
  devices.get(deviceId).set('token', deviceToken);

  ws.deviceId = deviceId;
  onlineDevices.add(deviceId);

  ws.send(JSON.stringify({ type: 'server.device.ready', deviceId, ts: Date.now() }));
  broadcast({ type: 'device_online', deviceId, name, model, androidVersion });

  // Flush pending commands
  const pending = pendingCommands.get(deviceId) || [];
  pendingCommands.delete(deviceId);
  pending.forEach(cmd => sendToDevice(deviceId, cmd));
  console.log(`[WS] Device ${deviceId} registered. Online: ${onlineDevices.size}`);
}

function handleDeviceResult(ws, msg) {
  const { commandId, status, data, errorCode } = msg;
  commandResults.set(commandId, { status, data, errorCode, ts: Date.now() });
  broadcast({ type: 'command_result', commandId, status, data, errorCode, deviceId: ws.deviceId });
  ws.send(JSON.stringify({ type: 'server.result.ack', commandId }));
}

function handleDeviceEvent(ws, msg) {
  const { eventType, data } = msg;
  broadcast({ type: 'device_event', deviceId: ws.deviceId, eventType, data, ts: Date.now() });
  console.log(`[WS] Event from ${ws.deviceId}: ${eventType}`);
}

const botClients = new Set();
function handleBotSubscribe(ws, msg) {
  if (msg.token === process.env.BOT_TOKEN || msg.token === 'dev-bot-token') {
    ws.isBot = true;
    botClients.add(ws);
    ws.send(JSON.stringify({ type: 'server.bot.ready' }));
    console.log('[WS] Bot subscribed. Total bots:', botClients.size);
  } else {
    ws.send(JSON.stringify({ type: 'server.error', code: 'INVALID_TOKEN' }));
  }
}

function sendToDevice(deviceId, command) {
  const device = devices.get(deviceId);
  const ws = device?.get('ws');
  if (ws && ws.readyState === 1) {
    ws.send(JSON.stringify(command));
    return true;
  }
  // Queue for later
  if (!pendingCommands.has(deviceId)) pendingCommands.set(deviceId, []);
  pendingCommands.get(deviceId).push(command);
  return false;
}

function broadcast(msg) {
  const data = JSON.stringify(msg);
  botClients.forEach(ws => {
    if (ws.readyState === 1) ws.send(data);
  });
}

// ====== REST API ======

// Health
app.get('/api/health', (req, res) => {
  res.json({
    status: 'ok',
    online: onlineDevices.size,
    total: devices.size,
    uptime: process.uptime()
  });
});

// Device stats
app.get('/api/devices', (req, res) => {
  const list = [];
  devices.forEach((data, id) => {
    list.push({
      deviceId: id,
      name: data.get('name'),
      model: data.get('model'),
      androidVersion: data.get('androidVersion'),
      online: onlineDevices.has(id),
      lastSeen: data.get('lastSeen')
    });
  });
  res.json({ devices: list, total: devices.size, online: onlineDevices.size });
});

// Get single device
app.get('/api/devices/:id', (req, res) => {
  const d = devices.get(req.params.id);
  if (!d) return res.status(404).json({ error: 'NOT_FOUND' });
  res.json({
    deviceId: req.params.id,
    name: d.get('name'),
    model: d.get('model'),
    androidVersion: d.get('androidVersion'),
    online: onlineDevices.has(req.params.id),
    lastSeen: d.get('lastSeen')
  });
});

// Register device (first time)
app.post('/api/devices/register', (req, res) => {
  const { deviceId, name, model, androidVersion, appVersion } = req.body;
  if (!deviceId) return res.status(400).json({ error: 'DEVICE_ID_REQUIRED' });

  const token = Math.random().toString(36).substring(2) + Date.now().toString(36);
  if (!devices.has(deviceId)) devices.set(deviceId, new Map());
  devices.get(deviceId).set('token', token);
  devices.get(deviceId).set('name', name || 'Android Device');
  devices.get(deviceId).set('model', model || 'Unknown');
  devices.get(deviceId).set('androidVersion', androidVersion || 'Unknown');
  devices.get(deviceId).set('appVersion', appVersion || '1.0.0');
  devices.get(deviceId).set('registeredAt', Date.now());

  console.log(`[API] Device registered: ${deviceId}`);
  res.json({ deviceId, token, registered: true });
});

// Send command to device
app.post('/api/commands', (req, res) => {
  const { deviceId, command, payload } = req.body;
  if (!deviceId || !command) return res.status(400).json({ error: 'DEVICE_ID_AND_COMMAND_REQUIRED' });

  const commandId = `cmd_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const cmdObj = {
    type: 'device.command',
    commandId,
    commandName: command,
    payload: payload || {},
    ts: Date.now()
  };

  commands.set(commandId, { deviceId, command, payload, status: 'pending', createdAt: Date.now() });

  const sent = sendToDevice(deviceId, cmdObj);
  res.json({
    commandId,
    status: sent ? 'dispatched' : 'queued',
    message: sent ? 'Command sent to device' : 'Device offline, queued'
  });
});

// Get command result
app.get('/api/commands/:id', (req, res) => {
  const result = commandResults.get(req.params.id);
  const cmd = commands.get(req.params.id);
  if (!cmd) return res.status(404).json({ error: 'NOT_FOUND' });
  res.json({ commandId: req.params.id, ...cmd, result });
});

// ====== A-DEX SPECIFIC ROUTES ======

// A-Dex device register with features
app.post('/api/adex/register', (req, res) => {
  const { deviceId, name, model, androidVersion, appVersion, features } = req.body;
  if (!deviceId) return res.status(400).json({ error: 'DEVICE_ID_REQUIRED' });

  const token = `adex_${Math.random().toString(36).substring(2, 18)}`;
  if (!devices.has(deviceId)) devices.set(deviceId, new Map());
  const d = devices.get(deviceId);
  d.set('token', token);
  d.set('name', name || 'A-Dex Agent');
  d.set('model', model || 'Android');
  d.set('androidVersion', androidVersion || 'Unknown');
  d.set('appVersion', appVersion || '1.0.0');
  d.set('features', features || {});
  d.set('registeredAt', Date.now());
  d.set('agentType', 'adex');

  console.log(`[A-Dex] Registered: ${deviceId}`);
  res.json({ deviceId, token, registered: true, agentType: 'adex' });
});

// A-Dex command dispatch
app.post('/api/adex/command', (req, res) => {
  const { deviceId, command, payload } = req.body;
  if (!deviceId || !command) return res.status(400).json({ error: 'REQUIRED' });

  const commandId = `adex_${Date.now()}_${Math.random().toString(36).substr(2, 9)}`;
  const cmdObj = {
    type: 'device.command',
    commandId,
    commandName: command,
    payload: payload || {},
    ts: Date.now()
  };

  commands.set(commandId, { deviceId, command, payload, status: 'pending', createdAt: Date.now(), agentType: 'adex' });
  const sent = sendToDevice(deviceId, cmdObj);

  res.json({ commandId, dispatched: sent, status: sent ? 'sent' : 'queued' });
});

// A-Dex live stats
app.get('/api/adex/stats', (req, res) => {
  const adexDevices = [];
  devices.forEach((data, id) => {
    if (data.get('agentType') === 'adex') {
      adexDevices.push({
        deviceId: id,
        name: data.get('name'),
        model: data.get('model'),
        online: onlineDevices.has(id),
        lastSeen: data.get('lastSeen'),
        features: data.get('features') || {}
      });
    }
  });
  res.json({
    totalAgents: adexDevices.length,
    onlineAgents: adexDevices.filter(d => d.online).length,
    agents: adexDevices
  });
});

// A-Dex events stream (SSE)
app.get('/api/adex/events', (req, res) => {
  res.setHeader('Content-Type', 'text/event-stream');
  res.setHeader('Cache-Control', 'no-cache');
  res.setHeader('Connection', 'keep-alive');
  res.flushHeaders();

  const sendEvent = (data) => {
    res.write(`data: ${JSON.stringify(data)}\n\n`);
  };

  // Send initial ping
  sendEvent({ type: 'connected', ts: Date.now() });

  // Keep connection alive
  const interval = setInterval(() => {
    sendEvent({ type: 'ping', ts: Date.now() });
  }, 20000);

  req.on('close', () => {
    clearInterval(interval);
  });
});

// ====== STATS DASHBOARD ======
app.get('/api/stats/public', (req, res) => {
  res.json({
    totalDevices: devices.size,
    onlineDevices: onlineDevices.size,
    uptime: process.uptime(),
    timestamp: Date.now()
  });
});

// ====== CATCH-ALL FOR STATIC BUILD ======
app.get('*', (req, res) => {
  const filePath = path.join(__dirname, 'public', req.path);
  if (fs.existsSync(filePath)) {
    res.sendFile(filePath);
  } else {
    const indexPath = path.join(__dirname, 'public', 'index.html');
    if (fs.existsSync(indexPath)) {
      res.sendFile(indexPath);
    } else {
      res.json({ status: 'ok', message: 'RealHackers HQ API', endpoints: ['/api/health', '/api/devices', '/api/commands', '/api/adex/*', '/ws'] });
    }
  }
});

// ====== START ======
const PORT = process.env.PORT || 3001;
server.listen(PORT, '0.0.0.0', () => {
  console.log(`\n🔥 A-Dex Backend running on port ${PORT}`);
  console.log(`📡 WebSocket: ws://localhost:${PORT}/ws`);
  console.log(`🌐 HTTP API: http://localhost:${PORT}/api`);
  console.log(`📊 Stats: http://localhost:${PORT}/api/stats/public\n`);
});