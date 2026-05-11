const crypto = require('crypto');

function generateId() {
  return crypto.randomBytes(12).toString('hex');
}

function generateToken() {
  return crypto.randomBytes(24).toString('base64url');
}

function generatePairCode() {
  const chars = 'ABCDEFGHJKLMNPQRSTUVWXYZ23456789';
  let code = '';
  for (let i = 0; i < 6; i++) {
    code += chars[crypto.randomInt(chars.length)];
  }
  return code;
}

module.exports = { generateId, generateToken, generatePairCode };