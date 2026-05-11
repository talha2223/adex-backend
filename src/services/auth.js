const crypto = require('crypto');

function computeSignature(secret, timestamp, rawBody) {
  return crypto.createHmac('sha256', secret).update(`${timestamp}.${rawBody || ''}`).digest('hex');
}

function createBotAuthMiddleware(config) {
  return function botAuth(req, res, next) {
    // Option 1: Direct token match (for simple setups)
    const directToken = req.header('x-adex-bot-token');
    if (directToken && directToken === config.botWsToken) return next();

    // Option 2: HMAC signature
    const signature = req.header('x-adex-signature');
    const timestamp = req.header('x-adex-timestamp');

    if (!signature || !timestamp) {
      return res.status(401).json({ error: 'AUTH_HEADERS_MISSING' });
    }

    const ts = Number(timestamp);
    if (!Number.isFinite(ts)) return res.status(401).json({ error: 'AUTH_TIMESTAMP_INVALID' });

    // Reject old timestamps (5 min)
    if (Math.abs(Date.now() - ts) > 300000) {
      return res.status(401).json({ error: 'AUTH_TIMESTAMP_EXPIRED' });
    }

    const expected = computeSignature(config.botHmacSecret, timestamp, req.rawBody || '');
    const expectedBuf = Buffer.from(expected);
    const sigBuf = Buffer.from(signature);

    if (expectedBuf.length !== sigBuf.length || !crypto.timingSafeEqual(expectedBuf, sigBuf)) {
      return res.status(401).json({ error: 'AUTH_SIGNATURE_INVALID' });
    }

    next();
  };
}

function createDeviceAuthMiddleware(store) {
  return function deviceAuth(req, res, next) {
    const deviceId = req.header('x-device-id');
    const auth = req.header('authorization') || '';
    const token = auth.startsWith('Bearer ') ? auth.slice(7) : null;

    if (!deviceId || !token) {
      return res.status(401).json({ error: 'AUTH_HEADERS_MISSING' });
    }

    if (!store.validateToken(deviceId, token)) {
      return res.status(401).json({ error: 'AUTH_INVALID' });
    }

    req.deviceId = deviceId;
    next();
  };
}

module.exports = { createBotAuthMiddleware, createDeviceAuthMiddleware };