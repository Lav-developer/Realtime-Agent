const path = require('path');
const fs = require('fs');
const http = require('http');
const crypto = require('crypto');
const express = require('express');
const cors = require('cors');
const multer = require('multer');
const { Server } = require('socket.io');
const store = require('./lib/store');
const { verifyHostCodeAsync, expectedDigest } = require('./lib/hostAuth');
const { createSessions } = require('./lib/session');

const PORT = Number(process.env.PORT) || 3000;
const HOST = process.env.HOST || '0.0.0.0';
const CORS_ORIGIN = process.env.CORS_ORIGIN || '*';
const MAX_TEXT = 4000;
const MAX_NAME = 32;
const MAX_ROOM = 40;
const HISTORY_SEND = 250;
const HISTORY_KEEP = 400;
const FILE_MAX = 8 * 1024 * 1024;

const MIME_EXT = {
  'image/jpeg': ['.jpg', '.jpeg'],
  'image/png': ['.png'],
  'image/gif': ['.gif'],
  'image/webp': ['.webp'],
  'application/pdf': ['.pdf'],
  'text/plain': ['.txt'],
  'application/zip': ['.zip'],
  'application/json': ['.json'],
};

const PALETTE = ['#f97316', '#eab308', '#22c55e', '#14b8a6', '#3b82f6', '#6366f1', '#a855f7', '#ec4899', '#f43f5e', '#06b6d4'];

const DEFAULT_ROOMS = [
  { name: 'General', description: 'Ask anything — everyone is welcome' },
];

const HELP_CATEGORIES = new Set(['Coding', 'College', 'Career', 'Projects', 'General', 'Other']);

function createRuntime(options = {}) {
  const corsOrigin = options.corsOrigin || CORS_ORIGIN;
  const uploadsDir = options.uploadsDir || process.env.UPLOADS_DIR || path.join(__dirname, 'uploads');
  if (!fs.existsSync(uploadsDir)) fs.mkdirSync(uploadsDir, { recursive: true });

  const app = express();
  app.disable('x-powered-by');
  // Set only when your trusted reverse proxy topology is known.
  if (process.env.TRUST_PROXY_HOPS) app.set('trust proxy', Number(process.env.TRUST_PROXY_HOPS));
  const identityKey = store.signingSecret() || crypto.randomBytes(32);
  const guestSessions = createSessions(identityKey);
  // Rotating the host access code invalidates previously issued host credentials.
  const hostSessions = createSessions(crypto.createHmac('sha256', identityKey).update(expectedDigest()).digest());
  const verifySession = (token) => guestSessions.verify(token);
  const roomKey = (name) => 'channel:' + name;
  const fail = (socket, ack, message) => { socket.emit('error-message', { message }); if (typeof ack === 'function') ack({ ok: false, error: message }); };
  const success = (ack, data = {}) => { if (typeof ack === 'function') ack({ ok: true, ...data }); };
  const server = http.createServer(app);
  const io = new Server(server, {
    cors: { origin: corsOrigin === '*' ? '*' : corsOrigin.split(',').map(x => x.trim()), methods: ['GET', 'POST'] },
    allowRequest: (req, done) => {
      const origin = req.headers.origin;
      const capacity = Number(process.env.MAX_CONNECTIONS) || 500;
      done(null, io.engine.clientsCount < capacity && (!origin || corsOrigin === '*' || corsOrigin.split(',').map(x => x.trim()).includes(origin)));
    },
    maxHttpBufferSize: 128 * 1024,
    pingInterval: 20000,
    pingTimeout: 20000,
  });

  const sockets = new Map();
  const online = new Map();
  const rooms = new Map();
  const roomsMeta = new Map();
  const messages = new Map();
  const disconnectTimers = new Map();
  const hostIds = new Set();
  const pendingHelp = [];
  const uploadHits = new Map();
  const hostHits = new Map(), globalHostHits = new Map();
  const uploads = new Map(), muted = new Map(), fileHits = new Map();
  const settings = { announcement: '', paused: false };
  const MAX_ROOMS = 150, MAX_HELP = 200;
  const MAX_UPLOAD_BYTES = Number(process.env.MAX_UPLOAD_BYTES) || 512 * 1024 * 1024;
  const ipOf = (socket) => socket.handshake.address || 'unknown';
  let activeHostChecks = 0;
  let uploadedBytes = fs.readdirSync(uploadsDir, { withFileTypes: true }).filter(d => d.isFile()).reduce((total, d) => total + fs.statSync(path.join(uploadsDir, d.name)).size, 0);
  const sweep = setInterval(() => {
    const now = Date.now();
    for (const map of [uploadHits, hostHits, globalHostHits, fileHits]) for (const [key, bucket] of map) if (now - bucket.t > 10 * 60_000) map.delete(key);
    for (const [id, until] of muted) if (until <= now) muted.delete(id);
  }, 60_000);
  sweep.unref();

  app.use(cors({ origin: corsOrigin === '*' ? '*' : corsOrigin.split(',').map(x => x.trim()) }));
  app.use((req, res, next) => {
    res.set({
      'X-Content-Type-Options': 'nosniff', 'Referrer-Policy': 'no-referrer',
      'X-Frame-Options': 'DENY', 'Permissions-Policy': 'camera=(), microphone=(), geolocation=()',
      'Content-Security-Policy': "default-src 'self'; script-src 'self'; style-src 'self' 'unsafe-inline' https://fonts.googleapis.com; font-src 'self' https://fonts.gstatic.com; img-src 'self' data: blob:; connect-src 'self' ws: wss:; object-src 'none'; base-uri 'self'; frame-ancestors 'none'; form-action 'self'",
    });
    if (req.path.startsWith('/api') || req.path === '/') res.set('Cache-Control', 'no-store');
    next();
  });
  app.use(express.json({ limit: '32kb' }));
  app.use(express.static(path.join(__dirname, 'public'), { extensions: ['html'] }));
  function allowedFile(req, name) {
    const auth = verifySession((req.get('authorization') || '').replace(/^Bearer /i, ''));
    if (!auth || !online.has(auth.id) || !hitOk(fileHits, auth.id, 200, 60_000)) return false;
    const url = '/uploads/' + name;
    if (uploads.get(url)?.owner === auth.id) return true;
    for (const [room, list] of rooms) {
      if (canAccess(room, auth.id) && list.some(m => !m.deleted && m.attachments?.some(f => f.url === url))) return true;
    }
    return false;
  }
  app.get('/uploads/:name', (req, res) => {
    const name = req.params.name;
    if (!/^[A-Za-z0-9_.-]+$/.test(name) || name.includes('..')) return res.sendStatus(404);
    if (!allowedFile(req, name)) return res.sendStatus(404);
    const full = path.join(uploadsDir, name);
    if (!fs.existsSync(full) || !fs.statSync(full).isFile()) return res.sendStatus(404);
    res.set('Cache-Control', 'private, no-store');
    const isImage = /\.(png|jpe?g|gif|webp)$/i.test(name);
    if (!isImage) return res.download(full);
    res.sendFile(full);
  });

  app.get('/download/:name', (req, res) => {
    const name = String(req.params.name || '');
    if (!/^[A-Za-z0-9_.-]+$/.test(name)) return res.sendStatus(404);
    if (!name || name.includes('..')) return res.status(400).json({ error: 'Invalid file' });
    if (!allowedFile(req, name)) return res.sendStatus(404);
    const filePath = path.join(uploadsDir, name);
    if (!fs.existsSync(filePath)) return res.status(404).json({ error: 'File not found' });
    const downloadName = String(req.query.name || name).replace(/[/\\]/g, '').slice(0, 120) || name;
    res.set('Cache-Control', 'private, no-store');
    res.download(filePath, downloadName);
  });

  const upload = multer({
    storage: multer.diskStorage({
      destination: (_req, _file, cb) => cb(null, uploadsDir),
      filename: (_req, file, cb) => {
        const ext = safeExt(file.originalname, file.mimetype);
        cb(null, `${Date.now()}-${crypto.randomBytes(16).toString('hex')}${ext}`);
      },
    }),
    limits: { fileSize: FILE_MAX, files: 1, fields: 0, parts: 2 },
    fileFilter: (_req, file, cb) => {
      if (!MIME_EXT[file.mimetype]) return cb(new Error('File type not allowed'));
      const ext = path.extname(file.originalname || '').toLowerCase();
      if (ext && !MIME_EXT[file.mimetype].includes(ext)) return cb(new Error('File extension does not match type'));
      cb(null, true);
    },
  });

  function sessionInfo() {
    let hosts = 0;
    for (const entry of online.values()) {
      if ([...entry.socketIds].some(sid => isHost(sockets.get(sid)))) hosts += 1;
    }
    return { live: true, hosts, hostOnline: hosts > 0, users: online.size, announcement: settings.announcement, paused: settings.paused };
  }

  app.get('/api/health', (_req, res) => {
    res.json({
      ok: true,
      live: true,
      users: online.size,
      hosts: sessionInfo().hosts,
      hostOnline: sessionInfo().hostOnline,
      rooms: [...roomsMeta.values()].filter(m => m.type !== 'dm').length,
      announcement: settings.announcement, paused: settings.paused,
      uptime: process.uptime(),
    });
  });

  app.post('/upload', (req, res) => {
    const auth = verifySession((req.get('authorization') || '').replace(/^Bearer /i, ''));
    if (!auth || !online.has(auth.id)) return res.status(401).json({ error: 'Join the session to upload a file' });
    const ip = req.ip || req.socket.remoteAddress || 'unknown';
    if (uploadedBytes + FILE_MAX > MAX_UPLOAD_BYTES) return res.status(507).json({ error: 'Upload storage is full' });
    if (!hitOk(uploadHits, ip, 12, 60_000)) {
      return res.status(429).json({ error: 'Too many uploads. Please wait a moment.' });
    }
    upload.single('file')(req, res, (err) => {
      if (err) {
        if (req.file && req.file.path) {
          try { fs.unlinkSync(req.file.path); } catch {}
        }
        return res.status(400).json({ error: err.message || 'Upload failed' });
      }
      if (!req.file) return res.status(400).json({ error: 'No file uploaded' });
      const info = { url: `/uploads/${req.file.filename}`,
        name: String(req.file.originalname || 'file').replace(/[/\\]/g, '').slice(0, 120),
        size: req.file.size, type: req.file.mimetype, owner: auth.id };
      if (!validateUpload(req.file.path, info.type) || uploadedBytes + info.size > MAX_UPLOAD_BYTES) {
        try { fs.unlinkSync(req.file.path); } catch {}
        return res.status(400).json({ error: 'File content does not match the allowed type or storage is full' });
      }
      uploadedBytes += info.size;
      uploads.set(info.url, info);
      persistSoon();
      const { owner, ...clientInfo } = info;
      res.json(clientInfo);
    });
  });

  function hydrate() {
    const persisted = store.loadRooms();
    Object.entries(persisted.rooms || {}).forEach(([name, list]) => {
      const arr = Array.isArray(list) ? list : [];
      rooms.set(name, arr);
      arr.forEach((m) => {
        if (m && m.id) messages.set(m.id, m);
      });
    });
    Object.entries(persisted.meta || {}).forEach(([name, meta]) => {
      roomsMeta.set(name, meta || {});
    });
    if (Array.isArray(persisted.pendingHelp)) pendingHelp.push(...persisted.pendingHelp.slice(0, MAX_HELP));
    if (persisted.settings && typeof persisted.settings === 'object') { settings.announcement = String(persisted.settings.announcement || '').slice(0, 240); settings.paused = !!persisted.settings.paused; }
    for (const [id, until] of Object.entries(persisted.muted || {})) if (Number(until) > Date.now()) muted.set(id, Number(until));
    for (const [url, info] of Object.entries(persisted.uploads || {})) if (info && typeof info === 'object') uploads.set(url, info);
    DEFAULT_ROOMS.forEach((r) => ensurePublicRoom(r.name, null, r.description));
  }

  function snapshot() {
    return { rooms: Object.fromEntries(rooms), meta: Object.fromEntries(roomsMeta), pendingHelp, settings, muted: Object.fromEntries(muted), uploads: Object.fromEntries(uploads) };
  }

  let persistTimer = null;
  function persistSoon() {
    if (shuttingDown || !store.persistenceEnabled()) return;
    clearTimeout(persistTimer);
    persistTimer = setTimeout(() => store.saveRooms(snapshot()), 400);
  }

  function ensurePublicRoom(name, createdBy, description) {
    if (!rooms.has(name)) rooms.set(name, []);
    const prev = roomsMeta.get(name) || {};
    if (prev.type === 'dm') return prev;
    const meta = {
      type: 'public',
      lastSeen: prev.lastSeen || {},
      createdAt: prev.createdAt || Date.now(),
      createdBy: prev.createdBy || createdBy || null,
      description: prev.description || description || '',
      locked: !!prev.locked, pinned: prev.pinned || null,
    };
    roomsMeta.set(name, meta);
    return meta;
  }

  function colorFromId(id) {
    let h = 0;
    const s = String(id || '');
    for (let i = 0; i < s.length; i++) h = (h * 31 + s.charCodeAt(i)) >>> 0;
    return PALETTE[h % PALETTE.length];
  }

  function validId(id) {
    return typeof id === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(id);
  }

  function sanitizeName(n) {
    const name = String(n || '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_NAME);
    return name || 'Anonymous';
  }

  function sanitizeRoom(n) {
    return String(n || '')
      .replace(/[^\w\s\-.]/g, '')
      .replace(/\s+/g, ' ')
      .trim()
      .slice(0, MAX_ROOM);
  }

  function sanitizeText(t) {
    return String(t || '').slice(0, MAX_TEXT);
  }

  function dmRoomName(a, b) {
    return `dm-${[String(a), String(b)].sort().join('--')}`;
  }

  function rateLimit(socket, key, max, windowMs) {
    if (!socket.data.rl) socket.data.rl = {};
    const now = Date.now();
    const bucket = socket.data.rl[key] || { n: 0, t: now };
    if (now - bucket.t > windowMs) {
      bucket.n = 0;
      bucket.t = now;
    }
    bucket.n += 1;
    socket.data.rl[key] = bucket;
    return bucket.n <= max;
  }

  function isHost(user) {
    return user?.role === 'host';
  }

  function publicUser(user, viewerId) {
    return {
      id: user.id,
      name: user.name,
      color: user.color,
      role: user.role === 'host' ? 'host' : 'user',
      online: true,
      self: viewerId ? user.id === viewerId : false,
    };
  }

  function lastMessagePreview(roomName) {
    const arr = rooms.get(roomName) || [];
    for (let i = arr.length - 1; i >= 0; i--) {
      const m = arr[i];
      if (!m || m.deleted) continue;
      return {
        text: m.text || (m.attachments && m.attachments.length ? 'Attachment' : ''),
        ts: m.ts,
        userName: m.user?.name || '',
      };
    }
    return null;
  }

  function unreadCount(roomName, userId) {
    if (!userId) return 0;
    const meta = roomsMeta.get(roomName) || {};
    const lastSeen = (meta.lastSeen || {})[userId] || 0;
    const arr = rooms.get(roomName) || [];
    let n = 0;
    for (let i = arr.length - 1; i >= 0; i--) {
      const m = arr[i];
      if (!m || m.ts <= lastSeen) break;
      if (m.deleted || m.user?.id === userId) continue;
      n += 1;
      if (n > 99) break;
    }
    return n;
  }

  function listPublic(userId) {
    const out = [];
    for (const [name, meta] of roomsMeta.entries()) {
      if ((meta || {}).type === 'dm') continue;
      const last = lastMessagePreview(name);
      out.push({
        name,
        description: meta.description || '',
        unread: unreadCount(name, userId),
        lastMessage: last,
        lastTs: last?.ts || meta.createdAt || 0,
        locked: !!meta.locked,
      });
    }
    const rank = (n) => DEFAULT_ROOMS.findIndex((r) => r.name === n);
    out.sort((a, b) => {
      const ra = rank(a.name);
      const rb = rank(b.name);
      if (ra >= 0 || rb >= 0) return (ra === -1 ? 99 : ra) - (rb === -1 ? 99 : rb);
      return (b.lastTs || 0) - (a.lastTs || 0);
    });
    return out;
  }

  function listDms(userId) {
    const out = [];
    if (!userId) return out;
    for (const [name, meta] of roomsMeta.entries()) {
      if ((meta || {}).type !== 'dm') continue;
      const members = meta.members || [];
      if (!members.includes(userId)) continue;
      const peerId = members.find((id) => id !== userId) || members[0];
      const peerOnline = online.get(peerId);
      const last = lastMessagePreview(name);
      out.push({
        room: name,
        peer: peerOnline
          ? publicUser(peerOnline.user, userId)
          : {
            id: peerId,
            name: meta.peerNames?.[peerId] || 'Someone',
            color: colorFromId(peerId),
            role: hostIds.has(peerId) ? 'host' : 'user',
            online: false,
            self: false,
          },
        unread: unreadCount(name, userId),
        lastMessage: last,
        lastTs: last?.ts || meta.createdAt || 0,
        locked: !!meta.locked,
        help: !!meta.help,
        resolved: !!meta.resolved,
      });
    }
    out.sort((a, b) => (b.lastTs || 0) - (a.lastTs || 0));
    return out;
  }

  function listUsers(viewerId) {
    const seen = new Set();
    const out = [];
    for (const entry of online.values()) {
      if (!entry?.user || seen.has(entry.user.id)) continue;
      seen.add(entry.user.id);
      out.push(publicUser(entry.user, viewerId));
    }
    out.sort((a, b) => {
      if (a.role === 'host' && b.role !== 'host') return -1;
      if (b.role === 'host' && a.role !== 'host') return 1;
      return a.name.localeCompare(b.name);
    });
    return out;
  }

  function emitStateTo(socket) {
    const user = sockets.get(socket.id);
    const uid = user?.id || null;
    if (!user) return;
    socket.emit('workspace', {
      public: listPublic(uid),
      dms: listDms(uid),
      users: listUsers(uid),
      online: online.size,
      session: sessionInfo(),
      canCreateRoom: isHost(user),
      currentMeta: socket.data.room ? publicMeta(socket.data.room) : null,
      helpPending: pendingHelp.filter(item => item.userId === uid).length,
      mutedUntil: muted.get(uid) || 0,
      hostPanel: isHost(user) ? { queued: pendingHelp.length, paused: settings.paused, announcement: settings.announcement, muted: [...muted.entries()] } : null,
    });
  }

  let stateTimer = null, shuttingDown = false;
  function emitStateAll() {
    if (shuttingDown) return;
    clearTimeout(stateTimer);
    stateTimer = setTimeout(() => {
      const session = sessionInfo();
      io.emit('session', session);
      for (const s of io.sockets.sockets.values()) emitStateTo(s);
    }, 80);
  }

  function markRead(room, userId) {
    if (!room || !userId) return;
    const meta = roomsMeta.get(room);
    if (!meta) return;
    if (!meta.lastSeen) meta.lastSeen = {};
    if (Object.keys(meta.lastSeen).length > 2000) {
      const oldest = Object.keys(meta.lastSeen).sort((a,b) => meta.lastSeen[a] - meta.lastSeen[b]).slice(0, 100);
      oldest.forEach(id => delete meta.lastSeen[id]);
    }
    meta.lastSeen[userId] = Date.now();
    persistSoon();
    if (meta.type === 'dm') emitReadReceipts(room, userId, meta.lastSeen[userId]);
  }

  function emitReadReceipts(room, readerId, ts) {
    const arr = rooms.get(room) || [];
    for (let i = arr.length - 1; i >= 0; i--) {
      const m = arr[i];
      if (!m || m.deleted || m.ts > ts) continue;
      if (m.user?.id === readerId) continue;
      if (m.readBy && m.readBy.includes(readerId)) continue;
      m.delivered = true;
      m.readBy = [...(m.readBy || []), readerId];
      io.to(roomKey(room)).emit('receipt', { messageId: m.id, room, read: true, readBy: m.readBy });
    }
  }

  function pushMessage(room, payload) {
    const arr = rooms.get(room) || [];
    arr.push(payload);
    while (arr.length > HISTORY_KEEP) {
      const dropped = arr.shift();
      if (dropped?.id && messages.get(dropped.id) === dropped) messages.delete(dropped.id);
    }
    const meta = roomsMeta.get(room);
    if (meta?.pinned && !messages.has(meta.pinned)) meta.pinned = null;
    rooms.set(room, arr);
    messages.set(payload.id, payload);
    persistSoon();
  }

  function roomLabel(room, userId) {
    const meta = roomsMeta.get(room);
    if (meta?.type === 'dm') {
      if (meta.help && meta.helpTitle) return meta.helpTitle;
      const peerId = (meta.members || []).find((id) => id !== userId);
      const peer = peerId && online.get(peerId);
      return peer?.user?.name || meta.peerNames?.[peerId] || 'Direct message';
    }
    return room;
  }

  function canAccess(room, userId) {
    const meta = roomsMeta.get(room);
    if (!meta) return false;
    if (meta.type === 'dm') return (meta.members || []).includes(userId);
    return true;
  }

  function joinSocketToMemberships(socket, userId) {
    for (const [name, meta] of roomsMeta.entries()) {
      if (meta.type === 'dm') {
        if ((meta.members || []).includes(userId)) socket.join(roomKey(name));
      } else {
        socket.join(roomKey(name));
      }
    }
  }

  function publicMeta(room) {
    const meta = roomsMeta.get(room) || { type: 'public' };
    return {
      type: meta.type || 'public',
      description: meta.description || '',
      members: meta.members || null,
      help: !!meta.help,
      resolved: !!meta.resolved, locked: !!meta.locked, pinned: meta.pinned && messages.get(meta.pinned) && !messages.get(meta.pinned).deleted ? { id: meta.pinned, text: messages.get(meta.pinned).text, userName: messages.get(meta.pinned).user?.name } : null,
    };
  }

  function emitToViewers(room, event, payload, exceptId) {
    for (const s of io.sockets.sockets.values()) {
      if (s.id === exceptId) continue;
      if (s.data.room === room) s.emit(event, payload);
    }
  }

  function enterRoom(socket, user, room) {
    const prev = socket.data.room;
    if (prev && prev !== room) {
      emitToViewers(prev, 'stop-typing', { room: prev, user: publicUser(user) }, socket.id);
    }
    socket.data.room = room;
    socket.join(roomKey(room));
    const prevSeen = ((roomsMeta.get(room) || {}).lastSeen || {})[user.id] || 0;
    markRead(room, user.id);
    const history = (rooms.get(room) || []).filter((m) => !m.deleted).slice(-HISTORY_SEND);
    socket.emit('room-joined', {
      room,
      label: roomLabel(room, user.id),
      meta: publicMeta(room),
      messages: history,
      lastSeen: prevSeen,
      hasOlder: (rooms.get(room) || []).filter(m => !m.deleted).length > history.length,
    });
  }

  function normalizeAttachment(file, userId) {
    if (!file || typeof file !== 'object') return null;
    const info = uploads.get(String(file.url || ''));
    if (!info || info.owner !== userId || !fs.existsSync(path.join(uploadsDir, path.basename(info.url)))) return null;
    const { owner, ...attachment } = info;
    return attachment;
  }

  function firstHost() {
    for (const entry of online.values()) {
      for (const sid of entry.socketIds) { const user = sockets.get(sid); if (isHost(user)) return user; }
    }
    return null;
  }

  function openDm(user, peerId, extraMeta = {}) {
    const room = extraMeta.room || dmRoomName(user.id, peerId);
    if (!rooms.has(room)) rooms.set(room, []);
    const peerEntry = online.get(peerId);
    const peerName = peerEntry?.user?.name || extraMeta.peerName || 'Someone';
    const prev = roomsMeta.get(room) || {};
    roomsMeta.set(room, {
      type: 'dm',
      members: prev.members || [user.id, peerId],
      lastSeen: prev.lastSeen || {},
      createdAt: prev.createdAt || Date.now(),
      peerNames: { ...(prev.peerNames || {}), [user.id]: user.name, [peerId]: peerName },
      help: extraMeta.help || prev.help || false,
      helpTitle: extraMeta.helpTitle || prev.helpTitle || '',
      resolved: extraMeta.help ? false : !!prev.resolved,
      pinned: prev.pinned || null,
    });
    persistSoon();
    const userEntry = online.get(user.id);
    if (userEntry) {
      for (const sid of userEntry.socketIds) {
        const s = io.sockets.sockets.get(sid);
        if (s) s.join(roomKey(room));
      }
    }
    if (peerEntry) {
      for (const sid of peerEntry.socketIds) {
        const peerSocket = io.sockets.sockets.get(sid);
        if (peerSocket) {
          peerSocket.join(roomKey(room));
          peerSocket.emit('dm-invite', { room, from: publicUser(user), help: !!extraMeta.help });
        }
      }
    }
    return room;
  }

  function flushPendingHelp(hostUser) {
    if (!pendingHelp.length) return;
    const queued = pendingHelp.splice(0, pendingHelp.length);
    queued.forEach((item) => {
      const asker = online.get(item.userId);
      const asUser = asker?.user || { id: item.userId, name: item.name, color: colorFromId(item.userId), role: 'user' };
      if (roomsMeta.size >= MAX_ROOMS && !roomsMeta.has(dmRoomName(asUser.id, hostUser.id))) { pendingHelp.push(item); return; }
      const room = openDm(asUser, hostUser.id, { help: true, helpTitle: item.title, peerName: hostUser.name });
      const payload = helpMessage(asUser, room, item);
      pushMessage(room, payload);
      io.to(roomKey(room)).emit('message', payload);
    });
    persistSoon();
    emitStateAll();
  }

  function helpMessage(user, room, item) {
    const cat = HELP_CATEGORIES.has(item.category) ? item.category : 'General';
    const title = sanitizeText(item.title || 'Help request').slice(0, 80);
    const body = sanitizeText(item.description || '').trim();
    return {
      id: `${user.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
      user: { id: user.id, name: user.name, color: user.color, role: user.role || 'user' },
      text: `🆘 ${title}\nCategory: ${cat}${body ? `\n\n${body}` : ''}`,
      ts: Date.now(),
      reactions: {},
      userReactions: {},
      room,
      replyTo: null,
      attachments: Array.isArray(item.attachments) ? item.attachments.map(file => normalizeAttachment(file, user.id)).filter(Boolean).slice(0, 2) : [],
      type: 'help',
      help: { title, category: cat, body },
      delivered: true,
      readBy: [],
    };
  }

  hydrate();

  io.on('connection', (socket) => {
    socket.use(([event, payload], next) => {
      if (['reaction', 'edit-message', 'delete-message', 'host-action', 'history', 'pin-message'].includes(event) &&
          (!payload || typeof payload !== 'object' || Array.isArray(payload))) return;
      const user = sockets.get(socket.id);
      if (isHost(user) && socket.data.hostExpires <= Date.now()) {
        user.role = 'user';
        socket.emit('host-expired');
        emitStateAll();
      }
      if (!rateLimit(socket, 'all', 150, 10_000)) return;
      next();
    });
    socket.emit('session', sessionInfo());

    socket.on('ping-rtt', (sentAt) => {
      socket.emit('pong-rtt', typeof sentAt === 'number' ? sentAt : Date.now());
    });

    socket.on('join', async (incoming, ack) => {
        if (socket.data.joining) return fail(socket, ack, 'Join already in progress');
        if (!rateLimit(socket, 'join', 8, 10_000)) return fail(socket, ack, 'Too many join attempts');
        if (sockets.has(socket.id)) return fail(socket, ack, 'Already joined');
        socket.data.joining = true;
      try {
        const payload = incoming && typeof incoming === 'object' ? incoming : {};
        const credential = verifySession(payload.sessionToken);
        const id = credential?.id || crypto.randomUUID();
        const name = sanitizeName(payload.name);
        const color = typeof payload.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(payload.color)
          ? payload.color
          : colorFromId(id);
        // A persisted/current DM name may be longer than a public channel name.
        // Preserve an exact known room for reconnects; only sanitize a prospective
        // public-channel label.
        const requestedRoom = typeof payload.room === 'string' ? payload.room : '';
        const preferredRoom = roomsMeta.has(requestedRoom)
          ? requestedRoom
          : (sanitizeRoom(requestedRoom) || 'General');

        const grant = hostSessions.verify(payload.hostToken);
        let role = credential && grant?.id === id && grant.role === 'host' ? 'host' : 'user';
        if (payload.hostCode) {
          if (!hitOk(hostHits, ipOf(socket), 12, 10 * 60_000) || !hitOk(globalHostHits, 'all', 60, 60_000) || activeHostChecks >= 4) {
            return fail(socket, ack, 'Too many host access attempts. Please try again later.');
          }
          activeHostChecks++;
          let verified;
          try { verified = await verifyHostCodeAsync(payload.hostCode); } finally { activeHostChecks--; }
          if (!verified) return fail(socket, ack, 'Access code not recognized. Check the code and try again.');
          hostHits.delete(ipOf(socket));
          role = 'host';
        }
        if (!socket.connected) return;
        if (role === 'host') hostIds.add(id);
        socket.data.hostExpires = role === 'host' ? Date.now() + 12 * 3600_000 : 0;
        const user = { id, name, color, socketId: socket.id, role };
        sockets.set(socket.id, user);

        const wasPending = disconnectTimers.has(id);
        if (wasPending) {
          clearTimeout(disconnectTimers.get(id));
          disconnectTimers.delete(id);
        }

        const existing = online.get(id);
        if (existing) {
          if (!isHost(existing.user) || isHost(user)) existing.user = user;
          existing.socketIds.add(socket.id);
        } else {
          online.set(id, { user, socketIds: new Set([socket.id]) });
        }

        joinSocketToMemberships(socket, id);

        let startRoom = preferredRoom;
        if (!roomsMeta.has(startRoom) || !canAccess(startRoom, id)) startRoom = 'General';

        socket.emit('joined', {
          id: user.id,
          name: user.name,
          color: user.color,
          role: user.role,
          room: startRoom,
          sessionToken: guestSessions.issue(id),
          hostToken: role === 'host' ? hostSessions.issue(id, 'host') : null,
        });
        enterRoom(socket, user, startRoom);
        emitStateAll();
        if (!wasPending && !existing) {
          for (const client of io.sockets.sockets.values()) if (sockets.has(client.id)) client.emit('presence', { type: 'join', user: publicUser(user), online: online.size, session: sessionInfo() });
        }
        if (role === 'host') flushPendingHelp(user);
        success(ack);
      } catch (e) {
        fail(socket, ack, 'Could not join the live session');
      } finally { socket.data.joining = false; }
    });

    socket.on('profile', (incoming) => {
      const user = sockets.get(socket.id);
      if (!user || !rateLimit(socket, 'profile', 10, 30_000)) return;
      const payload = incoming && typeof incoming === 'object' ? incoming : {};
      if (payload.name) user.name = sanitizeName(payload.name);
      if (typeof payload.color === 'string' && /^#[0-9a-fA-F]{6}$/.test(payload.color)) user.color = payload.color;
      sockets.set(socket.id, user);
      const entry = online.get(user.id);
      if (entry) entry.user = user;
      for (const [name, meta] of roomsMeta.entries()) {
        if (meta.type === 'dm' && (meta.members || []).includes(user.id)) {
          meta.peerNames = meta.peerNames || {};
          meta.peerNames[user.id] = user.name;
        }
      }
      persistSoon();
      socket.emit('joined', { id: user.id, name: user.name, color: user.color, role: user.role, room: socket.data.room });
      emitStateAll();
    });

    socket.on('create-room', (incoming, ack) => {
      const user = sockets.get(socket.id);
      if (!user) return fail(socket, ack, 'Join first');
      if (!isHost(user)) return fail(socket, ack, 'Only the host can create rooms');
      if (!rateLimit(socket, 'room', 6, 15_000)) return fail(socket, ack, 'Too many rooms created');
      const payload = incoming && typeof incoming === 'object' ? incoming : { name: incoming };
      const name = sanitizeRoom(payload.name);
      if (!name || name.toLowerCase() === 'general' || name.toLowerCase().startsWith('dm-')) {
        return fail(socket, ack, 'Enter a valid room name');
      }
      if (!roomsMeta.has(name) && roomsMeta.size >= MAX_ROOMS) return fail(socket, ack, 'Room capacity reached');
      const existing = roomsMeta.get(name);
      if (existing?.type === 'dm') return fail(socket, ack, 'Room not available');
      ensurePublicRoom(name, user.id, sanitizeText(payload.description || '').slice(0, 140));
      persistSoon();
      for (const s of io.sockets.sockets.values()) if (sockets.has(s.id)) s.join(roomKey(name));
      enterRoom(socket, user, name);
      emitStateAll();
      success(ack, { room: name });
    });

    socket.on('join-room', (roomName) => {
      const user = sockets.get(socket.id);
      if (!user || !rateLimit(socket, 'switch-room', 20, 10_000)) return;
      // DM names are derived from two opaque user IDs and are deliberately longer
      // than public channel names. Sanitizing them with MAX_ROOM truncated valid
      // help DMs (and made the advertised room impossible to rejoin).
      const room = typeof roomName === 'string' ? roomName : '';
      if (!room || room.length > 200) return;
      const meta = roomsMeta.get(room);
      if (!meta) {
        socket.emit('error-message', { message: 'Room not found' });
        return;
      }
      if (!canAccess(room, user.id)) {
        socket.emit('error-message', { message: 'Room not found' });
        return;
      }
      enterRoom(socket, user, room);
      emitStateAll();
    });

    socket.on('create-dm', (peerId) => {
      const user = sockets.get(socket.id);
      if (!user) return;
      const b = String(peerId || '');
      if (!validId(b) || b === user.id || !online.has(b)) return;
      if (roomsMeta.size >= MAX_ROOMS && !roomsMeta.has(dmRoomName(user.id,b))) return socket.emit('error-message', { message: 'Conversation capacity reached' });
      if (!rateLimit(socket, 'dm', 10, 10_000)) return;
      const room = openDm(user, b);
      enterRoom(socket, user, room);
      emitStateAll();
    });

    socket.on('request-help', (incoming, ack) => {
      const user = sockets.get(socket.id);
      if (!user) return fail(socket, ack, 'Join first');
      if (!rateLimit(socket, 'help', 6, 60_000)) return fail(socket, ack, 'Please wait before sending another help request');
      if (muted.get(user.id) > Date.now()) return fail(socket, ack, 'You are temporarily muted');
      const payload = incoming && typeof incoming === 'object' ? incoming : {};
      const item = {
        userId: user.id,
        name: user.name,
        title: sanitizeText(payload.title || 'Help request').slice(0, 80) || 'Help request',
        description: sanitizeText(payload.description || '').slice(0, 1500),
        category: HELP_CATEGORIES.has(payload.category) ? payload.category : 'General',
        attachments: Array.isArray(payload.attachments) ? payload.attachments.slice(0, 2).map(file => normalizeAttachment(file, user.id)).filter(Boolean) : [],
      };
      const host = firstHost();
      if (!host) {
        if (pendingHelp.length >= MAX_HELP) return fail(socket, ack, 'Help queue is full. Please try again later.');
        pendingHelp.push(item);
        persistSoon();
        emitStateAll();
        success(ack, { queued: true });
        socket.emit('help-queued', { message: 'No host is online yet. Your request is waiting.' });
        return;
      }
      if (roomsMeta.size >= MAX_ROOMS && !roomsMeta.has(dmRoomName(user.id, host.id))) return fail(socket, ack, 'Conversation capacity reached');
      const room = openDm(user, host.id, { help: true, helpTitle: item.title, peerName: host.name });
      const msg = helpMessage(user, room, item);
      pushMessage(room, msg);
      io.to(roomKey(room)).emit('message', msg);
      enterRoom(socket, user, room);
      emitStateAll();
      success(ack, { queued: false });
    });

    socket.on('message', (incoming, ack) => {
      const user = sockets.get(socket.id);
      if (!user) return fail(socket, ack, 'Join first');

      let text = '';
      let room = socket.data.room || 'General';
      let replyTo = null;
      let attachments = [];
      if (typeof incoming === 'string') text = incoming;
      else if (incoming && typeof incoming === 'object') {
        text = incoming.text || '';
        if (incoming.room) room = String(incoming.room);
        if (incoming.replyTo && incoming.replyTo.id) {
          const src = messages.get(incoming.replyTo.id);
          if (src && src.room === room) {
            replyTo = { id: src.id, text: String(src.text || '').slice(0, 160), userName: src.user?.name || 'User' };
          }
        }
        if (Array.isArray(incoming.attachments)) {
          attachments = incoming.attachments.slice(0, 4).map(file => normalizeAttachment(file, user.id)).filter(Boolean);
        }
      }
      text = sanitizeText(text).trim();
      if (!canAccess(room, user.id)) return fail(socket, ack, 'Cannot send to this room');
      const clientId = typeof incoming?.clientId === 'string' && /^[A-Za-z0-9_-]{8,80}$/.test(incoming.clientId) ? incoming.clientId : null;
      if (clientId) {
        const previous = (rooms.get(room) || []).find(m => m.user?.id === user.id && m.clientId === clientId);
        if (previous) return success(ack, { messageId: previous.id, duplicate: true });
      }
      if (!text && !attachments.length) return fail(socket, ack, 'Write a message or attach a valid file');
      if (!rateLimit(socket, 'msg', 20, 8_000)) return fail(socket, ack, 'You are sending messages too quickly');
      if (!isHost(user) && (muted.get(user.id) > Date.now() || settings.paused || roomsMeta.get(room)?.locked)) return fail(socket, ack, 'Sending messages is temporarily restricted');

      const meta = roomsMeta.get(room) || {};
      const payload = {
        id: `${user.id}-${Date.now()}-${crypto.randomBytes(3).toString('hex')}`,
        user: { id: user.id, name: user.name, color: user.color, role: user.role || 'user' },
        text,
        ts: Date.now(),
        reactions: {},
        userReactions: {},
        room,
        replyTo,
        attachments,
        type: 'text',
        clientId,
        delivered: meta.type === 'dm' ? !!(meta.members || []).some((id) => id !== user.id && online.has(id)) : true,
        readBy: [],
      };
      pushMessage(room, payload);
      io.to(roomKey(room)).emit('message', payload);
      emitStateAll();
      success(ack, { messageId: payload.id });
    });

    socket.on('reaction', ({ messageId, emoji } = {}) => {
      const user = sockets.get(socket.id);
      if (!user || !messageId || typeof emoji !== 'string') return;
      if (!rateLimit(socket, 'react', 40, 8_000)) return;
      const em = emoji.trim().slice(0, 16);
      if (!em || !/^[\p{Extended_Pictographic}\p{Emoji_Modifier}\uFE0F\u200D]+$/u.test(em)) return;
      const msg = messages.get(messageId);
      if (!msg || msg.deleted) return;
      if (!canAccess(msg.room, user.id)) return;
      if (!msg.reactions) msg.reactions = {};
      if (!msg.userReactions) msg.userReactions = {};

      const prev = msg.userReactions[user.id];
      if (prev === em) {
        const setPrev = new Set(msg.reactions[em] || []);
        setPrev.delete(user.id);
        if (setPrev.size === 0) delete msg.reactions[em];
        else msg.reactions[em] = Array.from(setPrev);
        delete msg.userReactions[user.id];
      } else {
        if (prev) {
          const setPrev = new Set(msg.reactions[prev] || []);
          setPrev.delete(user.id);
          if (setPrev.size === 0) delete msg.reactions[prev];
          else msg.reactions[prev] = Array.from(setPrev);
        }
        const setNew = new Set(msg.reactions[em] || []);
        setNew.add(user.id);
        msg.reactions[em] = Array.from(setNew);
        msg.userReactions[user.id] = em;
      }
      persistSoon();
      io.to(roomKey(msg.room)).emit('reaction', {
        messageId,
        reactions: msg.reactions,
        userReactions: msg.userReactions,
      });
    });

    socket.on('edit-message', ({ messageId, text } = {}) => {
      const user = sockets.get(socket.id);
      if (!user || !rateLimit(socket, 'message-mutation', 30, 10_000)) return;
      const msg = messages.get(messageId);
      if (!msg || msg.deleted) return;
      if (!msg.user || msg.user.id !== user.id || !canAccess(msg.room, user.id) || (!isHost(user) && (muted.get(user.id) > Date.now() || settings.paused || roomsMeta.get(msg.room)?.locked))) return;
      const next = sanitizeText(text).trim();
      if (!next && !(msg.attachments && msg.attachments.length)) return;
      msg.text = next;
      msg.edited = true;
      msg.editedTs = Date.now();
      persistSoon();
      io.to(roomKey(msg.room)).emit('message-updated', msg);
    });

    socket.on('delete-message', ({ messageId } = {}) => {
      const user = sockets.get(socket.id);
      if (!user || !rateLimit(socket, 'message-mutation', 30, 10_000)) return;
      const msg = messages.get(messageId);
      if (!msg || !canAccess(msg.room, user.id)) return;
      const owner = !!(msg.user && String(msg.user.id) === String(user.id));
      if (!owner && !isHost(user)) {
        socket.emit('error-message', { message: 'Only the host can delete other people’s messages' });
        return;
      }
      if (roomsMeta.get(msg.room)?.pinned === msg.id) roomsMeta.get(msg.room).pinned = null;
      msg.deleted = true;
      msg.text = '';
      msg.attachments = [];
      const arr = rooms.get(msg.room) || [];
      const idx = arr.findIndex((m) => m.id === messageId);
      if (idx >= 0) arr[idx] = msg;
      persistSoon();
      io.to(roomKey(msg.room)).emit('message-deleted', { messageId });
      emitStateAll();
    });

    socket.on('history', ({ room, before }, ack) => {
      const user = sockets.get(socket.id);
      if (!user || !canAccess(room, user.id) || !rateLimit(socket, 'history', 12, 10_000)) return fail(socket, ack, 'History unavailable');
      const all = (rooms.get(room) || []).filter(m => !m.deleted);
      const end = before ? all.findIndex(m => m.id === before) : all.length;
      if (end < 0) return fail(socket, ack, 'Older messages are no longer retained');
      const start = Math.max(0, end - 100);
      success(ack, { room, messages: all.slice(start, end), hasOlder: start > 0 });
    });

    socket.on('host-action', (payload, ack) => {
      const user = sockets.get(socket.id);
      if (!isHost(user)) return fail(socket, ack, 'Only hosts can manage the session');
      if (!rateLimit(socket, 'admin', 25, 10_000)) return fail(socket, ack, 'Too many management actions');
      const room = payload.room, meta = roomsMeta.get(room);
      switch (payload.action) {
        case 'announcement': settings.announcement = sanitizeText(payload.text).trim().slice(0, 240); break;
        case 'pause': settings.paused = payload.enabled === true; break;
        case 'lock':
          if (!meta || meta.type !== 'public') return fail(socket, ack, 'Select a public channel');
          meta.locked = payload.enabled === true; break;
        case 'resolve':
          if (!meta?.help || !canAccess(room, user.id)) return fail(socket, ack, 'Select your help conversation');
          meta.resolved = payload.enabled === true; break;
        case 'mute': {
          const target = online.get(payload.userId)?.user;
          if (!target || target.id === user.id || isHost(target)) return fail(socket, ack, 'Select an online guest');
          if (payload.enabled) muted.set(target.id, Date.now() + 10 * 60_000);
          else muted.delete(target.id);
          for (const sid of online.get(target.id).socketIds) io.to(sid).emit('moderation', { muted: !!payload.enabled });
          break;
        }
        case 'pin': {
          const message = messages.get(payload.messageId);
          if (!meta || !canAccess(room, user.id)) return fail(socket, ack, 'Select an accessible room');
          if (payload.messageId && (!message || message.deleted || message.room !== room)) return fail(socket, ack, 'Message unavailable');
          meta.pinned = payload.messageId || null; break;
        }
        default: return fail(socket, ack, 'Unknown management action');
      }
      persistSoon();
      emitStateAll();
      success(ack);
    });

    socket.on('typing', () => {
      const user = sockets.get(socket.id);
      const room = socket.data.room;
      if (!user || !room) return;
      if (!rateLimit(socket, 'typing', 20, 4_000)) return;
      emitToViewers(room, 'typing', { room, user: publicUser(user) }, socket.id);
    });

    socket.on('stop-typing', () => {
      const user = sockets.get(socket.id);
      const room = socket.data.room;
      if (!user || !room) return;
      emitToViewers(room, 'stop-typing', { room, user: publicUser(user) }, socket.id);
    });

    socket.on('mark-read', (roomName) => {
      const user = sockets.get(socket.id);
      if (!user || !rateLimit(socket, 'read', 30, 10_000)) return;
      const room = String(roomName || socket.data.room || '');
      if (room && canAccess(room, user.id)) { markRead(room, user.id); emitStateAll(); }
    });

    function dropSocket(sock, immediate) {
      const user = sockets.get(sock.id);
      sockets.delete(sock.id);
      if (!user) return;
      if (sock.data.room) {
        emitToViewers(sock.data.room, 'stop-typing', { room: sock.data.room, user: publicUser(user) }, sock.id);
      }
      sock.data.room = null;
      for (const room of sock.rooms) if (room !== sock.id) sock.leave(room);
      const entry = online.get(user.id);
      if (entry) {
        entry.socketIds.delete(sock.id);
        if (entry.socketIds.size > 0) { entry.user = [...entry.socketIds].map(sid => sockets.get(sid)).filter(Boolean).sort((a,b) => Number(isHost(b))-Number(isHost(a)))[0] || entry.user; emitStateAll(); return; }
      }
      const finish = () => {
        online.delete(user.id);
        emitStateAll();
        for (const client of io.sockets.sockets.values()) if (sockets.has(client.id)) client.emit('presence', {
          type: 'leave',
          user: { id: user.id, name: user.name, color: user.color, role: user.role },
          online: online.size,
          session: sessionInfo(),
        });
      };
      if (disconnectTimers.has(user.id)) {
        clearTimeout(disconnectTimers.get(user.id));
        disconnectTimers.delete(user.id);
      }
      if (immediate || shuttingDown) finish();
      else {
        disconnectTimers.set(
          user.id,
          setTimeout(() => {
            disconnectTimers.delete(user.id);
            const still = online.get(user.id);
            if (still && still.socketIds.size > 0) return;
            finish();
          }, 3500)
        );
      }
    }

    socket.on('leave', () => {
      dropSocket(socket, true);
      socket.emit('left');
    });

    socket.on('disconnect', () => {
      dropSocket(socket, false);
    });
  });

  function close() {
    shuttingDown = true;
    clearTimeout(stateTimer);
    clearTimeout(persistTimer);
    clearInterval(sweep);
    if (store.persistenceEnabled()) store.saveRooms(snapshot());
    for (const t of disconnectTimers.values()) clearTimeout(t);
    disconnectTimers.clear();
    return new Promise((resolve) => {
      io.close(() => {
        server.close(() => resolve());
      });
    });
  }

  return {
    app,
    server,
    io,
    close,
    internals: { rooms, roomsMeta, online, hostIds, pendingHelp, messages },
  };
}

function validateUpload(file, mime) {
  try {
    const data = fs.readFileSync(file);
    if (mime === 'image/png') return data.subarray(0, 8).equals(Buffer.from('89504e470d0a1a0a','hex'));
    if (mime === 'image/jpeg') return data[0] === 255 && data[1] === 216 && data[2] === 255;
    if (mime === 'image/gif') return /^GIF8[79]a$/.test(data.subarray(0,6).toString());
    if (mime === 'image/webp') return data.subarray(0,4).toString() === 'RIFF' && data.subarray(8,12).toString() === 'WEBP';
    if (mime === 'application/pdf') return data.subarray(0,5).toString() === '%PDF-';
    if (mime === 'application/zip') return ['504b0304','504b0506','504b0708'].includes(data.subarray(0,4).toString('hex'));
    if (mime === 'application/json') { JSON.parse(data.toString('utf8')); return true; }
    return mime === 'text/plain' && !data.includes(0);
  } catch { return false; }
}

function safeExt(original, mime) {
  const allowed = MIME_EXT[mime] || [];
  const ext = path.extname(original || '').toLowerCase();
  if (allowed.includes(ext)) return ext;
  return allowed[0] || '';
}

function hitOk(map, key, max, windowMs) {
  const now = Date.now();
  const bucket = map.get(key) || { n: 0, t: now };
  if (now - bucket.t > windowMs) {
    bucket.n = 0;
    bucket.t = now;
  }
  bucket.n += 1;
  if (map.size >= 10000 && !map.has(key)) return false;
  map.set(key, bucket);
  return bucket.n <= max;
}

function start(opts = {}) {
  const runtime = createRuntime(opts);
  const port = opts.port != null ? opts.port : PORT;
  const host = opts.host || HOST;
  return new Promise((resolve, reject) => {
    runtime.server.once('error', reject);
    runtime.server.listen(port, host, () => {
      const addr = runtime.server.address();
      runtime.port = addr && addr.port;
      resolve(runtime);
    });
  });
}

if (require.main === module) {
  start().then((runtime) => {
    console.log(`Realtime Agent listening on http://${HOST}:${runtime.port}`);
    if (!process.env.HOST_CODE) console.warn('Set HOST_CODE in your deployment environment to rotate the legacy host code.');
    let closing = false;
    const shutdown = async () => {
      if (closing) return;
      closing = true;
      try { await runtime.close(); } finally { process.exit(0); }
    };
    process.on('SIGTERM', shutdown);
    process.on('SIGINT', shutdown);
  }).catch(err => { console.error(err.message); process.exit(1); });
}

module.exports = { createRuntime, start };
