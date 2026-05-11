const http = require('http');
const express = require('express');
const helmet = require('helmet');
const cors = require('cors');
const { WebSocketServer } = require('ws');
const path = require('path');
const fs = require('fs');
const { config } = require('./config');
const { initDb } = require('./db');
const { createStore } = require('./services/store');
const { createApiRouter } = require('./routes/api');
const { createBotAuthMiddleware, createDeviceAuthMiddleware } = require('./services/auth');

// Rate limiting for API routes
const rateLimit = require('express-rate-limit');

function createApp() {
  const app = express();

  // Core middleware
  app.use(cors());
  app.use(helmet({
    contentSecurityPolicy: false,
    frameguard: false,
  }));

  // Preserve raw body for HMAC verification
  app.use(express.json({
    limit: '2mb',
    verify: (req, _res, buf) => { req.rawBody = buf.toString('utf8'); }
  }));

  // Rate limiting
  const limiter = rateLimit({
    windowMs: 60 * 1000, // 1 minute
    max: 100, // 100 requests per minute
    message: { error: 'RATE_LIMIT_EXCEEDED' }
  });
  app.use('/api/', limiter);

  // Health check (no rate limit)
  app.get('/health', (req, res) => {
    res.json({
      status: 'ok',
      ts: Date.now(),
      version: '1.0.0',
      uptime: process.uptime()
    });
  });

  // Initialize database
  let db;
  try {
    db = initDb(config.dbPath);
  } catch (err) {
    console.error('Database init failed:', err.message);
    process.exit(1);
  }
  const store = createStore(db, config);

  // Auth middleware
  const botAuth = createBotAuthMiddleware(config);
  const deviceAuth = createDeviceAuthMiddleware(store);

  // API routes
  app.use('/api/v1', createApiRouter({ store, config, botAuth, deviceAuth }));

  // Static media files (for uploaded files)
  const mediaDir = config.mediaDir;
  if (fs.existsSync(mediaDir)) {
    app.use('/media', express.static(mediaDir));
  }

  // Root route
  app.get('/', (req, res) => {
    res.json({
      service: 'A-Dex Backend',
      version: '1.0.0',
      health: '/health',
      docs: '/api/v1/capabilities'
    });
  });

  // Error handler
  app.use((err, req, res, next) => {
    console.error('Unhandled error:', err);
    res.status(500).json({ error: 'INTERNAL_SERVER_ERROR' });
  });

  return { app, db, store };
}

function startServer() {
  const { app } = createApp();
  const server = http.createServer(app);

  // WebSocket server for real-time device communication
  const wss = new WebSocketServer({ noServer: true });
  
  server.on('upgrade', (request, socket, head) => {
    try {
      const url = new URL(request.url, `http://${request.headers.host}`);
      if (url.pathname === '/ws') {
        wss.handleUpgrade(request, socket, head, (ws) => {
          wss.emit('connection', ws, request);
        });
      } else {
        socket.destroy();
      }
    } catch (_err) {
      socket.destroy();
    }
  });

  // Device connections map
  const deviceSockets = new Map();
  const botSockets = new Set();

  wss.on('connection', (ws) => {
    ws.isAlive = true;
    ws.session = { role: null, deviceId: null, heartbeatAt: Date.now() };

    ws.on('pong', () => { ws.isAlive = true; });

    ws.on('message', (buf) => {
      let payload;
      try {
        payload = JSON.parse(buf.toString());
      } catch (_err) {
        ws.send(JSON.stringify({ type: 'error', code: 'INVALID_JSON' }));
        return;
      }

      if (!payload.type) {
        ws.send(JSON.stringify({ type: 'error', code: 'MISSING_TYPE' }));
        return;
      }

      switch (payload.type) {
        case 'device.hello':
          handleDeviceHello(ws, payload);
          break;
        case 'device.heartbeat':
          ws.session.heartbeatAt = Date.now();
          ws.send(JSON.stringify({ type: 'heartbeat.ack', ts: Date.now() }));
          break;
        case 'device.result':
          handleDeviceResult(ws, payload);
          break;
        case 'device.event':
          handleDeviceEvent(ws, payload);
          break;
        case 'bot.subscribe':
          handleBotSubscribe(ws, payload);
          break;
        default:
          ws.send(JSON.stringify({ type: 'error', code: 'UNKNOWN_TYPE' }));
      }
    });

    ws.on('close', () => {
      if (ws.session.role === 'device' && ws.session.deviceId) {
        deviceSockets.delete(ws.session.deviceId);
      }
      botSockets.delete(ws);
    });
  });

  // Device heartbeat monitor
  setInterval(() => {
    wss.clients.forEach((ws) => {
      if (!ws.isAlive) return ws.terminate();
      ws.isAlive = false;
      ws.ping();
    });
  }, 30000);

  // Server startup
  const port = config.port || 8080;
  server.listen(port, config.host || '0.0.0.0', () => {
    console.log(`\n╔═══════════════════════════════╗`);
    console.log(`║   A-Dex Backend Started   ║`);
    console.log(`╠═══════════════════════════════╣`);
    console.log(`║ Port: ${port}                  ║`);
    console.log(`║ Health: /health             ║`);
    console.log(`║ API: /api/v1                ║`);
    console.log(`╚═══════════════════════════════╝\n`);
  });

  return { server, wss, deviceSockets, botSockets };
}

// Handler functions
function handleDeviceHello(ws, payload) {
  const { deviceId, deviceToken } = payload;
  if (!deviceId || !deviceToken) {
    ws.send(JSON.stringify({ type: 'error', code: 'AUTH_REQUIRED' }));
    ws.close();
    return;
  }

  ws.session.role = 'device';
  ws.session.deviceId = deviceId;
  
  // Remove old connection for same device
  const old = deviceSockets.get(deviceId);
  if (old && old !== ws) old.close();
  
  deviceSockets.set(deviceId, ws);
  ws.send(JSON.stringify({ type: 'ready', deviceId, ts: Date.now() }));
}

function handleBotSubscribe(ws, payload) {
  if (payload.token !== process.env.BOT_WS_TOKEN) {
    ws.send(JSON.stringify({ type: 'error', code: 'AUTH_INVALID' }));
    ws.close();
    return;
  }
  ws.session.role = 'bot';
  botSockets.add(ws);
  ws.send(JSON.stringify({ type: 'ready', ts: Date.now() }));
}

function handleDeviceResult(ws, payload) {
  const { commandId, status, data, errorCode, errorMessage } = payload;
  if (!commandId || !status) return;
  // Broadcast to bots
  const msg = JSON.stringify({ type: 'command_result', commandId, status, data, errorCode, errorMessage });
  botSockets.forEach(bot => {
    if (bot.readyState === 1) bot.send(msg);
  });
}

function handleDeviceEvent(ws, payload) {
  const { eventType, data } = payload;
  if (!eventType) return;
  const msg = JSON.stringify({ type: 'device_event', deviceId: ws.session.deviceId, eventType, data, ts: Date.now() });
  botSockets.forEach(bot => {
    if (bot.readyState === 1) bot.send(msg);
  });
}

// Start
startServer();