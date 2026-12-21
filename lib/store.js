const fs = require('fs');
const path = require('path');

const DATA_DIR = process.env.DATA_DIR || path.join(__dirname, '..', 'data');
const ROOMS_FILE = path.join(DATA_DIR, 'rooms.json');

function persistenceEnabled() {
  const flag = String(process.env.ENABLE_PERSISTENCE || '').toLowerCase();
  return flag === '1' || flag === 'true' || flag === 'yes';
}

function ensureDir() {
  if (!fs.existsSync(DATA_DIR)) fs.mkdirSync(DATA_DIR, { recursive: true });
}

function loadRooms() {
  if (!persistenceEnabled()) return { rooms: {}, meta: {} };
  try {
    ensureDir();
    if (!fs.existsSync(ROOMS_FILE)) return { rooms: {}, meta: {} };
    const raw = fs.readFileSync(ROOMS_FILE, 'utf8');
    const obj = JSON.parse(raw || '{}');
    const meta = obj.meta || {};
    Object.keys(meta).forEach((r) => {
      if (!meta[r] || typeof meta[r] !== 'object') meta[r] = {};
      if (!meta[r].lastSeen || typeof meta[r].lastSeen !== 'object') meta[r].lastSeen = {};
    });
    return { rooms: obj.rooms || {}, meta, pendingHelp: obj.pendingHelp || [], settings: obj.settings || {}, muted: obj.muted || {}, uploads: obj.uploads || {} };
  } catch (e) {
    console.error('store.loadRooms failed:', e.message);
    return { rooms: {}, meta: {} };
  }
}

function saveRooms(storeObj) {
  if (!persistenceEnabled()) return;
  try {
    ensureDir();
    const out = { ...storeObj, rooms: storeObj.rooms || {}, meta: storeObj.meta || {} };
    const tmp = `${ROOMS_FILE}.tmp`;
    fs.writeFileSync(tmp, JSON.stringify(out), 'utf8');
    fs.renameSync(tmp, ROOMS_FILE);
  } catch (e) {
    console.error('store.saveRooms failed:', e.message);
  }
}

function signingSecret() {
  if (process.env.SESSION_SECRET) return process.env.SESSION_SECRET;
  if (!persistenceEnabled()) return null;
  ensureDir();
  const target = path.join(DATA_DIR, 'session.key');
  try {
    fs.writeFileSync(target, require('node:crypto').randomBytes(32).toString('hex'), { flag: 'wx', mode: 0o600 });
  } catch (err) { if (err.code !== 'EEXIST') throw err; }
  return fs.readFileSync(target, 'utf8').trim();
}

module.exports = { loadRooms, saveRooms, persistenceEnabled, signingSecret };
