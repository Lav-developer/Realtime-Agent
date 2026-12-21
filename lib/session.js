const crypto = require('node:crypto');

function createSessions(secret) {
  const key = secret || crypto.randomBytes(32);
  const sign = (body) => crypto.createHmac('sha256', key).update(body).digest('base64url');
  function issue(id, role = 'user') {
    const body = Buffer.from(JSON.stringify({
      id, role, expires: Date.now() + (role === 'host' ? 12 * 3600 : 30 * 86400) * 1000,
    })).toString('base64url');
    return body + '.' + sign(body);
  }
  function verify(token) {
    if (typeof token !== 'string' || token.length > 1024) return null;
    const parts = token.split('.');
    if (parts.length !== 2) return null;
    const [body, signature] = parts;
    const a = Buffer.from(signature), b = Buffer.from(sign(body));
    if (a.length !== b.length || !crypto.timingSafeEqual(a, b)) return null;
    try {
      const data = JSON.parse(Buffer.from(body, 'base64url'));
      if (!/^[A-Za-z0-9_-]{8,80}$/.test(data.id) || !['host', 'user'].includes(data.role) ||
          !Number.isFinite(data.expires) || data.expires <= Date.now()) return null;
      return data;
    } catch { return null; }
  }
  return { issue, verify };
}

module.exports = { createSessions };
