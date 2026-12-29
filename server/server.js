'use strict';

const http = require('node:http');
const fs = require('node:fs');
const path = require('node:path');
const crypto = require('node:crypto');
const { URL } = require('node:url');
const { handleUpgrade } = require('./ws-lite');

// -----------------------------------------------------------------------------
// Configuration
// -----------------------------------------------------------------------------
const PORT = Number(process.env.PORT || 3000);
const HOST = process.env.HOST || '0.0.0.0';
const DATA_DIR = path.resolve(process.env.DATA_DIR || path.join(__dirname, 'data'));
const UPLOADS_DIR = path.join(DATA_DIR, 'uploads');
const DB_FILE = path.join(DATA_DIR, 'db.json');
const WEB_DIR = path.resolve(process.env.WEB_DIR || path.join(__dirname, '..', 'web'));
const MAX_UPLOAD_MB = Math.max(1, Number(process.env.MAX_UPLOAD_MB || 15));
const MAX_UPLOAD_BYTES = MAX_UPLOAD_MB * 1024 * 1024;
const GROUP_ROOM_ID = 'family';

// Default Owner PIN if OWNER_PIN env var is not supplied (strongly recommend setting OWNER_PIN in production!)
const INITIAL_OWNER_PIN = (process.env.OWNER_PIN || '1453').trim();
const USING_DEFAULT_PIN = !process.env.OWNER_PIN;

const AVATAR_COLORS = [
  '#0B5D4A', '#1E6F5C', '#2E8B57', '#0F766E',
  '#B45309', '#9A3412', '#7C3AED', '#2563EB',
  '#0369A1', '#BE123C', '#4338CA', '#4D7C0F',
];

const MIME_MAP = {
  '.html': 'text/html; charset=utf-8',
  '.css': 'text/css; charset=utf-8',
  '.js': 'application/javascript; charset=utf-8',
  '.json': 'application/json; charset=utf-8',
  '.svg': 'image/svg+xml',
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
  '.ico': 'image/x-icon',
  '.webm': 'audio/webm',
  '.ogg': 'audio/ogg',
  '.mp3': 'audio/mpeg',
  '.m4a': 'audio/mp4',
  '.mp4': 'video/mp4',
  '.wav': 'audio/wav',
  '.pdf': 'application/pdf',
  '.txt': 'text/plain; charset=utf-8',
  '.doc': 'application/msword',
  '.docx': 'application/vnd.openxmlformats-officedocument.wordprocessingml.document',
  '.xls': 'application/vnd.ms-excel',
  '.xlsx': 'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet',
  '.zip': 'application/zip',
};

const EXT_BY_MIME = {
  'image/png': '.png',
  'image/jpeg': '.jpg',
  'image/jpg': '.jpg',
  'image/gif': '.gif',
  'image/webp': '.webp',
  'audio/webm': '.webm',
  'audio/ogg': '.ogg',
  'audio/mpeg': '.mp3',
  'audio/mp4': '.m4a',
  'audio/x-m4a': '.m4a',
  'audio/wav': '.wav',
  'audio/aac': '.aac',
  'video/mp4': '.mp4',
  'video/webm': '.webm',
  'application/pdf': '.pdf',
  'text/plain': '.txt',
  'application/msword': '.doc',
  'application/vnd.openxmlformats-officedocument.wordprocessingml.document': '.docx',
  'application/vnd.ms-excel': '.xls',
  'application/vnd.openxmlformats-officedocument.spreadsheetml.sheet': '.xlsx',
  'application/zip': '.zip',
};

const SAFE_UPLOAD_EXTS = new Set(Object.values(EXT_BY_MIME).concat(['.jpeg', '.csv', '.ppt', '.pptx']));

// -----------------------------------------------------------------------------
// Storage Helpers
// -----------------------------------------------------------------------------
fs.mkdirSync(UPLOADS_DIR, { recursive: true });

function hashPin(pin, salt = crypto.randomBytes(16).toString('hex')) {
  const hash = crypto.scryptSync(String(pin), salt, 32).toString('hex');
  return `${salt}:${hash}`;
}

function verifyPin(pin, storedHash) {
  if (!storedHash || typeof storedHash !== 'string' || !storedHash.includes(':')) return false;
  const [salt, keyHex] = storedHash.split(':');
  const candidate = crypto.scryptSync(String(pin), salt, 32);
  const stored = Buffer.from(keyHex, 'hex');
  if (candidate.length !== stored.length) return false;
  return crypto.timingSafeEqual(candidate, stored);
}

function createInitialDb() {
  return {
    version: 2,
    ownerPinHash: hashPin(INITIAL_OWNER_PIN),
    announcement: {
      text: 'أهلًا بكم في مجلس العثمانيون العائلي 🌙 — مساحة آمنة وخاصة للتواصل بين جميع أفراد الأسرة.',
      updatedAt: Date.now(),
      updatedBy: 'النظام',
    },
    members: [],   // { id, name, nameLower, role, avatarColor, createdAt, lastSeen, mutedUntil, banned, tokenHash, deviceId }
    sessions: [],  // { tokenHash, memberId, createdAt }
    messages: [],  // { id, roomId, senderId, type, text, mediaUrl, mediaMime, mediaName, mediaSize, duration, replyToId, createdAt, deleted, deletedBy, readBy: [] }
    reports: [],   // { id, reporterId, targetType, targetId, targetMemberId, roomId, reason, note, messageSnapshot, status, resolutionNote, createdAt, resolvedAt }
  };
}

let db = createInitialDb();

function loadDb() {
  try {
    if (fs.existsSync(DB_FILE)) {
      const parsed = JSON.parse(fs.readFileSync(DB_FILE, 'utf8'));
      db = Object.assign(createInitialDb(), parsed);
      // If OWNER_PIN is explicitly passed via env on boot, sync it to db so host dashboard changes take effect
      if (process.env.OWNER_PIN && !verifyPin(INITIAL_OWNER_PIN, db.ownerPinHash)) {
        db.ownerPinHash = hashPin(INITIAL_OWNER_PIN);
        saveDbNow();
      }
      if (!Array.isArray(db.sessions)) db.sessions = [];
      if (!Array.isArray(db.members)) db.members = [];
      if (!Array.isArray(db.messages)) db.messages = [];
      if (!Array.isArray(db.reports)) db.reports = [];
    } else {
      saveDbNow();
    }
  } catch (err) {
    console.error('[DB] Failed to load database, starting fresh:', err.message);
    db = createInitialDb();
    saveDbNow();
  }
}

let saveTimer = null;
function saveDbSoon() {
  if (saveTimer) return;
  saveTimer = setTimeout(() => {
    saveTimer = null;
    saveDbNow();
  }, 150);
  saveTimer.unref?.();
}

function saveDbNow() {
  if (saveTimer) {
    clearTimeout(saveTimer);
    saveTimer = null;
  }
  const tmpFile = `${DB_FILE}.${process.pid}.tmp`;
  fs.writeFileSync(tmpFile, JSON.stringify(db, null, 2), 'utf8');
  fs.renameSync(tmpFile, DB_FILE);
}

loadDb();

// -----------------------------------------------------------------------------
// Auth & Rate Limit
// -----------------------------------------------------------------------------
const loginAttempts = new Map(); // ip -> { count, resetAt }

function checkPinRateLimit(ip) {
  const now = Date.now();
  const entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    return { allowed: true };
  }
  if (entry.count >= 8) {
    const mins = Math.ceil((entry.resetAt - now) / 60000);
    return { allowed: false, mins };
  }
  return { allowed: true };
}

function recordFailedPin(ip) {
  const now = Date.now();
  let entry = loginAttempts.get(ip);
  if (!entry || now > entry.resetAt) {
    entry = { count: 0, resetAt: now + 15 * 60 * 1000 };
    loginAttempts.set(ip, entry);
  }
  entry.count += 1;
}

function clearFailedPin(ip) {
  loginAttempts.delete(ip);
}

function hashToken(token) {
  return crypto.createHash('sha256').update(token).digest('hex');
}

function createSession(memberId) {
  const token = crypto.randomBytes(32).toString('base64url');
  const tokenHash = hashToken(token);
  db.sessions.push({ tokenHash, memberId, createdAt: Date.now() });
  // Cap sessions per member at 10
  const memberSessions = db.sessions.filter((s) => s.memberId === memberId);
  if (memberSessions.length > 10) {
    const toRemove = new Set(memberSessions.slice(0, memberSessions.length - 10).map((s) => s.tokenHash));
    db.sessions = db.sessions.filter((s) => !toRemove.has(s.tokenHash));
  }
  saveDbNow();
  return token;
}

function revokeMemberSessions(memberId) {
  db.sessions = db.sessions.filter((s) => s.memberId !== memberId);
  saveDbNow();
}

function getMemberByToken(token) {
  if (!token || typeof token !== 'string') return null;
  const th = hashToken(token);
  const sess = db.sessions.find((s) => s.tokenHash === th);
  if (!sess) return null;
  const member = db.members.find((m) => m.id === sess.memberId);
  if (!member || member.banned) return null;
  return member;
}

function parseBearer(req) {
  const auth = req.headers['authorization'] || '';
  if (auth.startsWith('Bearer ')) return auth.slice(7).trim();
  return null;
}

function getClientIp(req) {
  const xff = req.headers['x-forwarded-for'];
  if (xff) return String(xff).split(',')[0].trim();
  return req.socket.remoteAddress || 'unknown';
}

// -----------------------------------------------------------------------------
// Domain Helpers
// -----------------------------------------------------------------------------
const connections = new Map(); // memberId -> Set<WebSocketClient>

function isOnline(memberId) {
  const set = connections.get(memberId);
  return !!(set && set.size > 0);
}

function isMuted(member) {
  if (!member || !member.mutedUntil) return false;
  if (member.mutedUntil === -1) return true; // permanent
  if (Date.now() < member.mutedUntil) return true;
  // expired mute
  member.mutedUntil = 0;
  saveDbSoon();
  return false;
}

function publicMember(m) {
  return {
    id: m.id,
    name: m.name,
    role: m.role || 'member',
    avatarColor: m.avatarColor || AVATAR_COLORS[0],
    online: isOnline(m.id),
    lastSeen: m.lastSeen || m.createdAt,
    muted: isMuted(m),
    mutedUntil: isMuted(m) ? m.mutedUntil : 0,
    banned: !!m.banned,
    createdAt: m.createdAt,
  };
}

function dmRoomId(a, b) {
  return 'dm:' + [a, b].sort().join(':');
}

function canAccessRoom(member, roomId) {
  if (roomId === GROUP_ROOM_ID) return true;
  if (!roomId || !roomId.startsWith('dm:')) return false;
  const parts = roomId.slice(3).split(':');
  return parts.length === 2 && (parts[0] === member.id || parts[1] === member.id);
}

function roomParticipants(roomId) {
  if (roomId === GROUP_ROOM_ID) return db.members.filter((m) => !m.banned).map((m) => m.id);
  if (roomId.startsWith('dm:')) return roomId.slice(3).split(':');
  return [];
}

function sanitizeName(raw) {
  return String(raw || '')
    .replace(/[\u0000-\u001f\u007f]/g, '')
    .replace(/\s+/g, ' ')
    .trim()
    .slice(0, 32);
}

function pickAvatarColor(name) {
  let h = 0;
  for (let i = 0; i < name.length; i++) h = (h * 31 + name.charCodeAt(i)) >>> 0;
  return AVATAR_COLORS[h % AVATAR_COLORS.length];
}

function formatMessage(msg) {
  const sender = db.members.find((m) => m.id === msg.senderId);
  let replyPreview = null;
  if (msg.replyToId) {
    const parent = db.messages.find((m) => m.id === msg.replyToId);
    if (parent) {
      const parentSender = db.members.find((m) => m.id === parent.senderId);
      replyPreview = {
        id: parent.id,
        senderName: parentSender ? parentSender.name : 'عضو سابق',
        type: parent.deleted ? 'deleted' : parent.type,
        text: parent.deleted ? 'تم حذف هذه الرسالة' : (parent.text || '').slice(0, 120),
        mediaName: parent.mediaName || null,
      };
    }
  }
  return {
    id: msg.id,
    roomId: msg.roomId,
    senderId: msg.senderId,
    senderName: sender ? sender.name : (msg.senderNameBackup || 'عضو سابق'),
    senderRole: sender ? sender.role : 'member',
    senderColor: sender ? sender.avatarColor : '#64748B',
    type: msg.deleted ? 'deleted' : msg.type,
    text: msg.deleted ? '' : (msg.text || ''),
    mediaUrl: msg.deleted ? null : (msg.mediaUrl || null),
    mediaMime: msg.deleted ? null : (msg.mediaMime || null),
    mediaName: msg.deleted ? null : (msg.mediaName || null),
    mediaSize: msg.deleted ? null : (msg.mediaSize || null),
    duration: msg.deleted ? null : (msg.duration || null),
    replyToId: msg.replyToId || null,
    replyPreview,
    createdAt: msg.createdAt,
    deleted: !!msg.deleted,
    deletedBy: msg.deletedBy || null,
    deliveredTo: Array.isArray(msg.deliveredTo) ? msg.deliveredTo : [],
    readBy: Array.isArray(msg.readBy) ? msg.readBy : [],
  };
}

function enrichReport(r) {
  const reporter = db.members.find((m) => m.id === r.reporterId);
  const targetMember = db.members.find((m) => m.id === r.targetMemberId);
  const targetMsg = r.targetType === 'message' ? db.messages.find((m) => m.id === r.targetId) : null;
  return {
    id: r.id,
    reporterId: r.reporterId,
    reporterName: reporter ? reporter.name : (r.reporterNameBackup || 'عضو سابق'),
    targetType: r.targetType,
    targetId: r.targetId,
    targetMemberId: r.targetMemberId,
    targetMemberName: targetMember ? targetMember.name : (r.targetMemberNameBackup || 'عضو سابق'),
    targetMemberBanned: targetMember ? !!targetMember.banned : false,
    targetMemberMuted: targetMember ? isMuted(targetMember) : false,
    roomId: r.roomId,
    reason: r.reason,
    note: r.note || '',
    messageSnapshot: r.messageSnapshot || null,
    messageDeleted: targetMsg ? !!targetMsg.deleted : false,
    status: r.status,
    resolutionNote: r.resolutionNote || '',
    createdAt: r.createdAt,
    resolvedAt: r.resolvedAt || null,
  };
}

function openReportsCount() {
  return db.reports.filter((r) => r.status === 'open').length;
}

function buildConversationSummaries(me) {
  const rooms = [GROUP_ROOM_ID];
  for (const m of db.members) {
    if (m.id !== me.id) rooms.push(dmRoomId(me.id, m.id));
  }
  // Include any DM rooms involving deleted members that still have messages
  for (const msg of db.messages) {
    if (msg.roomId.startsWith('dm:') && canAccessRoom(me, msg.roomId) && !rooms.includes(msg.roomId)) {
      rooms.push(msg.roomId);
    }
  }

  const summaries = {};
  for (const roomId of rooms) {
    let lastMsg = null;
    let unread = 0;
    for (let i = db.messages.length - 1; i >= 0; i--) {
      const m = db.messages[i];
      if (m.roomId !== roomId) continue;
      if (!lastMsg) lastMsg = formatMessage(m);
      if (!m.deleted && m.senderId !== me.id && !(m.readBy || []).includes(me.id)) {
        unread += 1;
      }
    }
    summaries[roomId] = { lastMessage: lastMsg, unread };
  }
  return summaries;
}

// -----------------------------------------------------------------------------
// WebSocket Broadcasting
// -----------------------------------------------------------------------------
function sendToMember(memberId, payload) {
  const set = connections.get(memberId);
  if (!set || set.size === 0) return false;
  const raw = JSON.stringify(payload);
  let sent = false;
  for (const ws of set) {
    if (ws.sendText(raw)) sent = true;
  }
  return sent;
}

function broadcastAll(payload, exceptMemberId = null) {
  const raw = JSON.stringify(payload);
  for (const [mid, set] of connections.entries()) {
    if (exceptMemberId && mid === exceptMemberId) continue;
    for (const ws of set) {
      ws.sendText(raw);
    }
  }
}

function broadcastRoom(roomId, payload, exceptMemberId = null) {
  if (roomId === GROUP_ROOM_ID) {
    broadcastAll(payload, exceptMemberId);
    return;
  }
  for (const mid of roomParticipants(roomId)) {
    if (exceptMemberId && mid === exceptMemberId) continue;
    sendToMember(mid, payload);
  }
}

function broadcastOwners(payload) {
  const raw = JSON.stringify(payload);
  for (const m of db.members) {
    if (m.role !== 'owner' || m.banned) continue;
    const set = connections.get(m.id);
    if (!set) continue;
    for (const ws of set) ws.sendText(raw);
  }
}

function disconnectMember(memberId, reasonMessage) {
  const set = connections.get(memberId);
  if (!set) return;
  for (const ws of Array.from(set)) {
    try {
      ws.sendJSON({ type: 'force:logout', reason: reasonMessage });
      ws.close(4001, 'disconnected');
    } catch {
      // ignore
    }
  }
  connections.delete(memberId);
}

// -----------------------------------------------------------------------------
// HTTP Helpers
// -----------------------------------------------------------------------------
function setCors(res) {
  res.setHeader('Access-Control-Allow-Origin', '*');
  res.setHeader('Access-Control-Allow-Methods', 'GET, POST, PUT, PATCH, DELETE, OPTIONS');
  res.setHeader('Access-Control-Allow-Headers', 'Content-Type, Authorization');
  res.setHeader('Access-Control-Max-Age', '86400');
}

function sendJson(res, status, data) {
  setCors(res);
  const body = JSON.stringify(data);
  res.writeHead(status, {
    'Content-Type': 'application/json; charset=utf-8',
    'Content-Length': Buffer.byteLength(body),
    'Cache-Control': 'no-store',
  });
  res.end(body);
}

function readJsonBody(req, maxBytes = 25 * 1024 * 1024) {
  return new Promise((resolve, reject) => {
    const chunks = [];
    let total = 0;
    req.on('data', (chunk) => {
      total += chunk.length;
      if (total > maxBytes) {
        reject(new Error('PAYLOAD_TOO_LARGE'));
        req.destroy();
        return;
      }
      chunks.push(chunk);
    });
    req.on('end', () => {
      const raw = Buffer.concat(chunks).toString('utf8');
      if (!raw) return resolve({});
      try {
        resolve(JSON.parse(raw));
      } catch {
        reject(new Error('INVALID_JSON'));
      }
    });
    req.on('error', reject);
  });
}

function requireAuth(req, res) {
  const token = parseBearer(req);
  const member = getMemberByToken(token);
  if (!member) {
    sendJson(res, 401, { error: 'يرجى تسجيل الدخول للمتابعة' });
    return null;
  }
  return member;
}

function requireOwner(req, res) {
  const member = requireAuth(req, res);
  if (!member) return null;
  if (member.role !== 'owner') {
    sendJson(res, 403, { error: 'هذه الصلاحية مخصصة للمالك فقط' });
    return null;
  }
  return member;
}

function serveStaticFile(req, res, filePath) {
  if (!fs.existsSync(filePath) || fs.statSync(filePath).isDirectory()) return false;
  const stat = fs.statSync(filePath);
  const ext = path.extname(filePath).toLowerCase();
  const contentType = MIME_MAP[ext] || 'application/octet-stream';
  setCors(res);

  // Range support for smooth audio/video playback in Android WebView & iOS Safari
  const range = req.headers.range;
  if (range && (contentType.startsWith('audio/') || contentType.startsWith('video/'))) {
    const match = /bytes=(\d*)-(\d*)/.exec(range);
    if (match) {
      const start = match[1] ? parseInt(match[1], 10) : 0;
      const end = match[2] ? parseInt(match[2], 10) : stat.size - 1;
      if (start < stat.size && end < stat.size && start <= end) {
        res.writeHead(206, {
          'Content-Range': `bytes ${start}-${end}/${stat.size}`,
          'Accept-Ranges': 'bytes',
          'Content-Length': end - start + 1,
          'Content-Type': contentType,
          'Cache-Control': 'public, max-age=86400',
        });
        fs.createReadStream(filePath, { start, end }).pipe(res);
        return true;
      }
    }
  }

  const isHtml = ext === '.html' || path.basename(filePath) === 'config.js';
  res.writeHead(200, {
    'Content-Type': contentType,
    'Content-Length': stat.size,
    'Accept-Ranges': 'bytes',
    'Cache-Control': isHtml ? 'no-cache' : 'public, max-age=3600',
  });
  fs.createReadStream(filePath).pipe(res);
  return true;
}

// -----------------------------------------------------------------------------
// Message Processing (shared by WS & REST fallback)
// -----------------------------------------------------------------------------
function handleSendMessage(member, payload) {
  if (isMuted(member)) {
    const untilText = member.mutedUntil === -1
      ? 'بشكل دائم'
      : `حتى ${new Date(member.mutedUntil).toLocaleString('ar-EG')}`;
    return { error: `أنت مكتوم مؤقتًا من قِبل المالك (${untilText}) ولا يمكنك الإرسال الآن` };
  }

  const roomId = String(payload.roomId || GROUP_ROOM_ID);
  if (!canAccessRoom(member, roomId)) {
    return { error: 'لا يمكنك الإرسال في هذه المحادثة' };
  }

  const type = ['text', 'image', 'audio', 'file'].includes(payload.type) ? payload.type : 'text';
  const text = String(payload.text || '').replace(/\r\n/g, '\n').trim().slice(0, 4000);
  const mediaUrl = payload.mediaUrl ? String(payload.mediaUrl).trim() : null;

  if (type === 'text' && !text) {
    return { error: 'لا يمكن إرسال رسالة فارغة' };
  }
  if (type !== 'text' && (!mediaUrl || !mediaUrl.startsWith('/api/uploads/'))) {
    return { error: 'مرفق غير صالح' };
  }

  let replyToId = null;
  if (payload.replyToId) {
    const target = db.messages.find((m) => m.id === payload.replyToId && m.roomId === roomId);
    if (target) replyToId = target.id;
  }

  // Mark delivered to anyone currently online in that room
  const recipients = roomParticipants(roomId).filter((id) => id !== member.id);
  const deliveredTo = recipients.filter((id) => isOnline(id));

  const msg = {
    id: crypto.randomUUID(),
    roomId,
    senderId: member.id,
    senderNameBackup: member.name,
    type,
    text,
    mediaUrl,
    mediaMime: payload.mediaMime ? String(payload.mediaMime).slice(0, 100) : null,
    mediaName: payload.mediaName ? String(payload.mediaName).slice(0, 160) : null,
    mediaSize: payload.mediaSize ? Number(payload.mediaSize) : null,
    duration: payload.duration ? Number(payload.duration) : null,
    replyToId,
    createdAt: Date.now(),
    deleted: false,
    deletedBy: null,
    deliveredTo,
    readBy: [],
  };

  db.messages.push(msg);
  // Keep latest 5000 messages to keep JSON DB snappy for a family chat
  if (db.messages.length > 5000) {
    db.messages.splice(0, db.messages.length - 5000);
  }
  saveDbSoon();

  const formatted = formatMessage(msg);
  broadcastRoom(roomId, {
    type: 'message:new',
    message: formatted,
    clientTempId: payload.clientTempId || null,
  });

  return { ok: true, message: formatted };
}

function handleDeleteMessage(member, messageId) {
  const msg = db.messages.find((m) => m.id === messageId);
  if (!msg) return { error: 'الرسالة غير موجودة' };
  const canDelete = member.role === 'owner' || msg.senderId === member.id;
  if (!canDelete) return { error: 'لا تملك صلاحية حذف هذه الرسالة' };
  if (!msg.deleted) {
    msg.deleted = true;
    msg.deletedBy = member.role === 'owner' && msg.senderId !== member.id ? 'owner' : 'sender';
    saveDbSoon();
    broadcastRoom(msg.roomId, {
      type: 'message:deleted',
      messageId: msg.id,
      roomId: msg.roomId,
      deletedBy: msg.deletedBy,
    });
  }
  return { ok: true };
}

function handleMarkRead(member, roomId) {
  if (!canAccessRoom(member, roomId)) return;
  const changedIds = [];
  for (let i = db.messages.length - 1; i >= 0; i--) {
    const m = db.messages[i];
    if (m.roomId !== roomId || m.senderId === member.id || m.deleted) continue;
    if (!Array.isArray(m.readBy)) m.readBy = [];
    if (!m.readBy.includes(member.id)) {
      m.readBy.push(member.id);
      if (!Array.isArray(m.deliveredTo)) m.deliveredTo = [];
      if (!m.deliveredTo.includes(member.id)) m.deliveredTo.push(member.id);
      changedIds.push(m.id);
    } else if (changedIds.length === 0) {
      // Recent messages already read — avoid scanning entire history unnecessarily
      break;
    }
  }
  if (changedIds.length > 0) {
    saveDbSoon();
    broadcastRoom(roomId, {
      type: 'messages:read',
      roomId,
      readerId: member.id,
      messageIds: changedIds,
    });
  }
}

// -----------------------------------------------------------------------------
// HTTP Router
// -----------------------------------------------------------------------------
const server = http.createServer(async (req, res) => {
  setCors(res);
  if (req.method === 'OPTIONS') {
    res.writeHead(204);
    res.end();
    return;
  }

  let parsedUrl;
  try {
    parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    sendJson(res, 400, { error: 'Invalid URL' });
    return;
  }

  const pathname = parsedUrl.pathname;

  try {
    // Health Check
    if (req.method === 'GET' && (pathname === '/api/health' || pathname === '/healthz')) {
      return sendJson(res, 200, {
        ok: true,
        app: 'العثمانيون',
        version: '2.0.0',
        onlineCount: Array.from(connections.values()).filter((s) => s.size > 0).length,
        memberCount: db.members.filter((m) => !m.banned).length,
        time: Date.now(),
      });
    }

    // Serve uploaded files
    if (req.method === 'GET' && pathname.startsWith('/api/uploads/')) {
      const filename = path.basename(decodeURIComponent(pathname.slice('/api/uploads/'.length)));
      if (!/^[a-zA-Z0-9._-]+$/.test(filename)) {
        return sendJson(res, 400, { error: 'اسم ملف غير صالح' });
      }
      const target = path.join(UPLOADS_DIR, filename);
      if (!serveStaticFile(req, res, target)) {
        return sendJson(res, 404, { error: 'الملف غير موجود' });
      }
      return;
    }

    // Family Member Join (Name only!)
    if (req.method === 'POST' && pathname === '/api/auth/join') {
      const body = await readJsonBody(req, 64 * 1024);
      const name = sanitizeName(body.name);
      const deviceId = body.deviceId ? String(body.deviceId).slice(0, 80) : null;
      if (name.length < 2) {
        return sendJson(res, 400, { error: 'يرجى كتابة اسم من حرفين على الأقل' });
      }
      const nameLower = name.toLowerCase();
      let member = db.members.find((m) => m.nameLower === nameLower);

      if (member) {
        if (member.banned) {
          return sendJson(res, 403, { error: 'هذا الاسم محظور من دخول مجلس العثمانيون. تواصل مع المالك.' });
        }
        if (member.role === 'owner') {
          return sendJson(res, 403, { error: 'هذا الاسم محفوظ للمالك. يرجى الدخول من خيار "دخول المالك" بالرمز السري.' });
        }
        // If same device rejoins or normal family rejoin
        member.lastSeen = Date.now();
        if (deviceId) member.deviceId = deviceId;
        if (body.avatarColor && AVATAR_COLORS.includes(body.avatarColor)) {
          member.avatarColor = body.avatarColor;
        }
        saveDbSoon();
      } else {
        member = {
          id: crypto.randomUUID(),
          name,
          nameLower,
          role: 'member',
          avatarColor: (body.avatarColor && AVATAR_COLORS.includes(body.avatarColor))
            ? body.avatarColor
            : pickAvatarColor(name),
          createdAt: Date.now(),
          lastSeen: Date.now(),
          mutedUntil: 0,
          banned: false,
          deviceId,
        };
        db.members.push(member);
        saveDbNow();
        broadcastAll({ type: 'member:updated', member: publicMember(member) });
      }

      const token = createSession(member.id);
      return sendJson(res, 200, {
        token,
        me: publicMember(member),
        announcement: db.announcement,
      });
    }

    // Owner Login with PIN
    if (req.method === 'POST' && pathname === '/api/auth/owner') {
      const ip = getClientIp(req);
      const limit = checkPinRateLimit(ip);
      if (!limit.allowed) {
        return sendJson(res, 429, { error: `تم تجاوز عدد المحاولات. حاول مرة أخرى بعد ${limit.mins} دقيقة.` });
      }

      const body = await readJsonBody(req, 64 * 1024);
      const pin = String(body.pin || '').trim();
      if (!verifyPin(pin, db.ownerPinHash)) {
        recordFailedPin(ip);
        return sendJson(res, 401, { error: 'الرمز السري للمالك غير صحيح' });
      }
      clearFailedPin(ip);

      const requestedName = sanitizeName(body.name || '');
      let owner = db.members.find((m) => m.role === 'owner');
      if (!owner) {
        const name = requestedName.length >= 2 ? requestedName : 'المالك';
        owner = {
          id: crypto.randomUUID(),
          name,
          nameLower: name.toLowerCase(),
          role: 'owner',
          avatarColor: '#0B5D4A',
          createdAt: Date.now(),
          lastSeen: Date.now(),
          mutedUntil: 0,
          banned: false,
          deviceId: body.deviceId ? String(body.deviceId).slice(0, 80) : null,
        };
        db.members.push(owner);
      } else {
        owner.banned = false;
        owner.mutedUntil = 0;
        owner.lastSeen = Date.now();
        if (requestedName.length >= 2 && requestedName.toLowerCase() !== owner.nameLower) {
          const conflict = db.members.find((m) => m.id !== owner.id && m.nameLower === requestedName.toLowerCase());
          if (!conflict) {
            owner.name = requestedName;
            owner.nameLower = requestedName.toLowerCase();
          }
        }
      }
      saveDbNow();
      broadcastAll({ type: 'member:updated', member: publicMember(owner) });

      const token = createSession(owner.id);
      return sendJson(res, 200, {
        token,
        me: publicMember(owner),
        announcement: db.announcement,
        openReports: openReportsCount(),
      });
    }

    // Bootstrap (full initial state)
    if (req.method === 'GET' && pathname === '/api/bootstrap') {
      const me = requireAuth(req, res);
      if (!me) return;
      const members = db.members
        .filter((m) => !m.banned || me.role === 'owner')
        .map(publicMember)
        .sort((a, b) => {
          if (a.role === 'owner' && b.role !== 'owner') return -1;
          if (b.role === 'owner' && a.role !== 'owner') return 1;
          if (a.online && !b.online) return -1;
          if (b.online && !a.online) return 1;
          return a.name.localeCompare(b.name, 'ar');
        });
      return sendJson(res, 200, {
        me: publicMember(me),
        members,
        announcement: db.announcement,
        conversations: buildConversationSummaries(me),
        openReports: me.role === 'owner' ? openReportsCount() : 0,
        serverVersion: '2.0.0',
        maxUploadMb: MAX_UPLOAD_MB,
      });
    }

    // Messages history for a room
    if (req.method === 'GET' && pathname.startsWith('/api/messages/')) {
      const me = requireAuth(req, res);
      if (!me) return;
      const roomId = decodeURIComponent(pathname.slice('/api/messages/'.length));
      if (!canAccessRoom(me, roomId)) {
        return sendJson(res, 403, { error: 'غير مصرح لك بعرض هذه المحادثة' });
      }
      const before = Number(parsedUrl.searchParams.get('before') || 0);
      const limit = Math.min(100, Math.max(10, Number(parsedUrl.searchParams.get('limit') || 60)));

      const roomMsgs = db.messages.filter((m) => m.roomId === roomId && (!before || m.createdAt < before));
      const slice = roomMsgs.slice(-limit);
      return sendJson(res, 200, {
        roomId,
        hasMore: roomMsgs.length > slice.length,
        messages: slice.map(formatMessage),
      });
    }

    // REST send message fallback
    if (req.method === 'POST' && pathname === '/api/messages') {
      const me = requireAuth(req, res);
      if (!me) return;
      const body = await readJsonBody(req, 128 * 1024);
      const result = handleSendMessage(me, body);
      if (result.error) return sendJson(res, 400, { error: result.error });
      return sendJson(res, 201, result);
    }

    // Mark room read via REST
    if (req.method === 'POST' && pathname === '/api/messages/read') {
      const me = requireAuth(req, res);
      if (!me) return;
      const body = await readJsonBody(req, 16 * 1024);
      handleMarkRead(me, String(body.roomId || ''));
      return sendJson(res, 200, { ok: true });
    }

    // Delete message
    if (req.method === 'DELETE' && pathname.startsWith('/api/messages/')) {
      const me = requireAuth(req, res);
      if (!me) return;
      const messageId = decodeURIComponent(pathname.slice('/api/messages/'.length));
      const result = handleDeleteMessage(me, messageId);
      if (result.error) return sendJson(res, 403, { error: result.error });
      return sendJson(res, 200, result);
    }

    // Upload media / voice / file (base64 JSON)
    if (req.method === 'POST' && pathname === '/api/upload') {
      const me = requireAuth(req, res);
      if (!me) return;
      if (isMuted(me)) {
        return sendJson(res, 403, { error: 'أنت مكتوم ولا يمكنك إرسال مرفقات الآن' });
      }
      const body = await readJsonBody(req, Math.ceil(MAX_UPLOAD_BYTES * 1.45) + 65536);
      const base64 = String(body.dataBase64 || '').replace(/^data:[^;]+;base64,/, '');
      const mimeType = String(body.mimeType || 'application/octet-stream').split(';')[0].trim().toLowerCase();
      const origName = String(body.filename || 'file').replace(/[\r\n\t\0\\/]/g, '_').slice(0, 120);

      if (!base64) {
        return sendJson(res, 400, { error: 'بيانات الملف مفقودة' });
      }
      const buf = Buffer.from(base64, 'base64');
      if (buf.length === 0 || buf.length > MAX_UPLOAD_BYTES) {
        return sendJson(res, 400, { error: `حجم الملف يجب ألا يتجاوز ${MAX_UPLOAD_MB} ميجابايت` });
      }

      let ext = EXT_BY_MIME[mimeType] || path.extname(origName).toLowerCase();
      if (!SAFE_UPLOAD_EXTS.has(ext)) {
        ext = body.kind === 'image' ? '.jpg' : body.kind === 'audio' ? '.webm' : '.bin';
      }
      const savedName = `${Date.now()}-${crypto.randomUUID().slice(0, 12)}${ext}`;
      fs.writeFileSync(path.join(UPLOADS_DIR, savedName), buf);

      return sendJson(res, 201, {
        mediaUrl: `/api/uploads/${savedName}`,
        mediaMime: mimeType,
        mediaName: origName,
        mediaSize: buf.length,
      });
    }

    // Submit a report to the Owner
    if (req.method === 'POST' && pathname === '/api/reports') {
      const me = requireAuth(req, res);
      if (!me) return;
      const body = await readJsonBody(req, 64 * 1024);
      const targetType = body.targetType === 'member' ? 'member' : 'message';
      const targetId = String(body.targetId || '');
      const reason = String(body.reason || 'محتوى غير لائق').slice(0, 120);
      const note = String(body.note || '').trim().slice(0, 500);

      let targetMember = null;
      let roomId = String(body.roomId || GROUP_ROOM_ID);
      let messageSnapshot = null;

      if (targetType === 'message') {
        const msg = db.messages.find((m) => m.id === targetId);
        if (!msg) return sendJson(res, 404, { error: 'الرسالة المبلّغ عنها غير موجودة' });
        if (!canAccessRoom(me, msg.roomId)) {
          return sendJson(res, 403, { error: 'لا يمكنك الإبلاغ عن رسالة من خارج محادثاتك' });
        }
        targetMember = db.members.find((m) => m.id === msg.senderId);
        roomId = msg.roomId;
        messageSnapshot = {
          id: msg.id,
          type: msg.deleted ? 'deleted' : msg.type,
          text: msg.deleted ? 'تم حذف الرسالة' : (msg.text || ''),
          mediaName: msg.mediaName || null,
          mediaUrl: msg.deleted ? null : msg.mediaUrl,
          createdAt: msg.createdAt,
        };
      } else {
        targetMember = db.members.find((m) => m.id === targetId);
        if (!targetMember) return sendJson(res, 404, { error: 'العضو غير موجود' });
      }

      if (targetMember && targetMember.id === me.id) {
        return sendJson(res, 400, { error: 'لا يمكنك الإبلاغ عن نفسك' });
      }

      const report = {
        id: crypto.randomUUID(),
        reporterId: me.id,
        reporterNameBackup: me.name,
        targetType,
        targetId,
        targetMemberId: targetMember ? targetMember.id : (body.targetMemberId || null),
        targetMemberNameBackup: targetMember ? targetMember.name : 'عضو سابق',
        roomId,
        reason,
        note,
        messageSnapshot,
        status: 'open',
        resolutionNote: '',
        createdAt: Date.now(),
        resolvedAt: null,
      };
      db.reports.unshift(report);
      if (db.reports.length > 1000) db.reports.length = 1000;
      saveDbNow();

      const enriched = enrichReport(report);
      broadcastOwners({
        type: 'report:new',
        report: enriched,
        openReports: openReportsCount(),
      });

      return sendJson(res, 201, { ok: true, reportId: report.id });
    }

    // Update own profile color or logout
    if (req.method === 'POST' && pathname === '/api/auth/logout') {
      const token = parseBearer(req);
      if (token) {
        const th = hashToken(token);
        db.sessions = db.sessions.filter((s) => s.tokenHash !== th);
        saveDbSoon();
      }
      return sendJson(res, 200, { ok: true });
    }

    // -------------------- OWNER ENDPOINTS --------------------
    if (req.method === 'GET' && pathname === '/api/owner/overview') {
      if (!requireOwner(req, res)) return;
      return sendJson(res, 200, {
        stats: {
          totalMembers: db.members.filter((m) => !m.banned).length,
          bannedMembers: db.members.filter((m) => m.banned).length,
          mutedMembers: db.members.filter((m) => !m.banned && isMuted(m)).length,
          onlineMembers: db.members.filter((m) => !m.banned && isOnline(m.id)).length,
          totalMessages: db.messages.filter((m) => !m.deleted).length,
          openReports: openReportsCount(),
          totalReports: db.reports.length,
        },
        announcement: db.announcement,
        usingDefaultPin: USING_DEFAULT_PIN,
        members: db.members.map(publicMember),
        reports: db.reports.map(enrichReport),
      });
    }

    if (req.method === 'GET' && pathname === '/api/owner/reports') {
      if (!requireOwner(req, res)) return;
      return sendJson(res, 200, {
        openReports: openReportsCount(),
        reports: db.reports.map(enrichReport),
      });
    }

    if (req.method === 'PATCH' && pathname.startsWith('/api/owner/reports/')) {
      if (!requireOwner(req, res)) return;
      const reportId = decodeURIComponent(pathname.slice('/api/owner/reports/'.length));
      const report = db.reports.find((r) => r.id === reportId);
      if (!report) return sendJson(res, 404, { error: 'البلاغ غير موجود' });
      const body = await readJsonBody(req, 32 * 1024);
      report.status = body.status === 'open' ? 'open' : 'resolved';
      report.resolutionNote = String(body.resolutionNote || '').slice(0, 300);
      report.resolvedAt = report.status === 'resolved' ? Date.now() : null;
      saveDbNow();

      const enriched = enrichReport(report);
      broadcastOwners({
        type: 'report:updated',
        report: enriched,
        openReports: openReportsCount(),
      });
      return sendJson(res, 200, { ok: true, report: enriched, openReports: openReportsCount() });
    }

    if (req.method === 'POST' && pathname.match(/^\/api\/owner\/members\/[^/]+\/mute$/)) {
      if (!requireOwner(req, res)) return;
      const memberId = decodeURIComponent(pathname.split('/')[4]);
      const member = db.members.find((m) => m.id === memberId);
      if (!member) return sendJson(res, 404, { error: 'العضو غير موجود' });
      if (member.role === 'owner') return sendJson(res, 400, { error: 'لا يمكن كتم المالك' });

      const body = await readJsonBody(req, 16 * 1024);
      if (body.muted) {
        const mins = Number(body.minutes || 0);
        member.mutedUntil = mins > 0 ? Date.now() + mins * 60 * 1000 : -1;
      } else {
        member.mutedUntil = 0;
      }
      saveDbNow();
      broadcastAll({ type: 'member:updated', member: publicMember(member) });
      return sendJson(res, 200, { ok: true, member: publicMember(member) });
    }

    if (req.method === 'POST' && pathname.match(/^\/api\/owner\/members\/[^/]+\/ban$/)) {
      if (!requireOwner(req, res)) return;
      const memberId = decodeURIComponent(pathname.split('/')[4]);
      const member = db.members.find((m) => m.id === memberId);
      if (!member) return sendJson(res, 404, { error: 'العضو غير موجود' });
      if (member.role === 'owner') return sendJson(res, 400, { error: 'لا يمكن حظر المالك' });

      const body = await readJsonBody(req, 16 * 1024);
      member.banned = !!body.banned;
      saveDbNow();

      if (member.banned) {
        revokeMemberSessions(member.id);
        disconnectMember(member.id, 'تم حظر حسابك من مجلس العثمانيون بواسطة المالك.');
      }
      broadcastAll({ type: 'member:updated', member: publicMember(member) });
      return sendJson(res, 200, { ok: true, member: publicMember(member) });
    }

    if (req.method === 'POST' && pathname.match(/^\/api\/owner\/members\/[^/]+\/kick$/)) {
      if (!requireOwner(req, res)) return;
      const memberId = decodeURIComponent(pathname.split('/')[4]);
      const member = db.members.find((m) => m.id === memberId);
      if (!member) return sendJson(res, 404, { error: 'العضو غير موجود' });
      if (member.role === 'owner') return sendJson(res, 400, { error: 'لا يمكن طرد المالك' });

      revokeMemberSessions(member.id);
      disconnectMember(member.id, 'تم إخراجك من الجلسة بواسطة المالك. يمكنك إعادة الدخول بالاسم لاحقًا.');
      broadcastAll({ type: 'presence:update', memberId: member.id, online: false, lastSeen: Date.now() });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'DELETE' && pathname.startsWith('/api/owner/members/')) {
      if (!requireOwner(req, res)) return;
      const memberId = decodeURIComponent(pathname.slice('/api/owner/members/'.length));
      const member = db.members.find((m) => m.id === memberId);
      if (!member) return sendJson(res, 404, { error: 'العضو غير موجود' });
      if (member.role === 'owner') return sendJson(res, 400, { error: 'لا يمكن حذف حساب المالك' });

      revokeMemberSessions(member.id);
      disconnectMember(member.id, 'تم حذف حسابك من مجلس العثمانيون بواسطة المالك.');
      db.members = db.members.filter((m) => m.id !== memberId);
      saveDbNow();
      broadcastAll({ type: 'member:removed', memberId });
      return sendJson(res, 200, { ok: true });
    }

    if (req.method === 'PUT' && pathname === '/api/owner/announcement') {
      const owner = requireOwner(req, res);
      if (!owner) return;
      const body = await readJsonBody(req, 32 * 1024);
      const text = String(body.text || '').trim().slice(0, 400);
      db.announcement = {
        text,
        updatedAt: Date.now(),
        updatedBy: owner.name,
      };
      saveDbNow();
      broadcastAll({ type: 'announcement:updated', announcement: db.announcement });
      return sendJson(res, 200, { ok: true, announcement: db.announcement });
    }

    if (req.method === 'PUT' && pathname === '/api/owner/pin') {
      if (!requireOwner(req, res)) return;
      const body = await readJsonBody(req, 16 * 1024);
      const newPin = String(body.newPin || '').trim();
      if (newPin.length < 4 || newPin.length > 20) {
        return sendJson(res, 400, { error: 'الرمز السري الجديد يجب أن يكون بين 4 و20 خانة' });
      }
      db.ownerPinHash = hashPin(newPin);
      saveDbNow();
      return sendJson(res, 200, { ok: true });
    }

    // Serve Web App static assets (SPA fallback)
    if (req.method === 'GET') {
      const cleanRel = pathname === '/' ? 'index.html' : decodeURIComponent(pathname).replace(/^\/+/, '');
      const candidate = path.resolve(WEB_DIR, cleanRel);
      if (candidate.startsWith(WEB_DIR) && serveStaticFile(req, res, candidate)) {
        return;
      }
      if (!pathname.startsWith('/api/')) {
        const indexPath = path.join(WEB_DIR, 'index.html');
        if (serveStaticFile(req, res, indexPath)) return;
      }
    }

    return sendJson(res, 404, { error: 'المسار غير موجود' });
  } catch (err) {
    if (err && err.message === 'PAYLOAD_TOO_LARGE') {
      return sendJson(res, 413, { error: 'حجم البيانات كبير جدًا' });
    }
    if (err && err.message === 'INVALID_JSON') {
      return sendJson(res, 400, { error: 'صيغة البيانات غير صالحة' });
    }
    console.error('[HTTP ERROR]', req.method, pathname, err);
    return sendJson(res, 500, { error: 'حدث خطأ داخلي في الخادم' });
  }
});

// -----------------------------------------------------------------------------
// WebSocket Server
// -----------------------------------------------------------------------------
server.on('upgrade', (req, socket, head) => {
  let parsedUrl;
  try {
    parsedUrl = new URL(req.url, `http://${req.headers.host || 'localhost'}`);
  } catch {
    socket.destroy();
    return;
  }

  if (parsedUrl.pathname !== '/ws') {
    socket.write('HTTP/1.1 404 Not Found\r\n\r\n');
    socket.destroy();
    return;
  }

  const token = parsedUrl.searchParams.get('token');
  const member = getMemberByToken(token);
  if (!member) {
    socket.write('HTTP/1.1 401 Unauthorized\r\n\r\n');
    socket.destroy();
    return;
  }

  const ws = handleUpgrade(req, socket, head);
  if (!ws) return;

  const wasOnline = isOnline(member.id);
  if (!connections.has(member.id)) connections.set(member.id, new Set());
  connections.get(member.id).add(ws);

  member.lastSeen = Date.now();
  saveDbSoon();

  ws.sendJSON({
    type: 'hello',
    me: publicMember(member),
    onlineMemberIds: Array.from(connections.entries())
      .filter(([, s]) => s.size > 0)
      .map(([id]) => id),
    openReports: member.role === 'owner' ? openReportsCount() : 0,
  });

  if (!wasOnline) {
    broadcastAll({
      type: 'presence:update',
      memberId: member.id,
      online: true,
      lastSeen: member.lastSeen,
    });
  }

  ws.on('message', (raw) => {
    let msg;
    try {
      msg = JSON.parse(raw);
    } catch {
      return;
    }

    // Re-validate member on every event (respects instant ban/kick)
    const liveMember = db.members.find((m) => m.id === member.id);
    if (!liveMember || liveMember.banned) {
      ws.sendJSON({ type: 'force:logout', reason: 'لم يعد حسابك نشطًا.' });
      ws.close(4001, 'inactive');
      return;
    }

    switch (msg.type) {
      case 'ping':
        ws.sendJSON({ type: 'pong', time: Date.now() });
        break;
      case 'message:send': {
        const result = handleSendMessage(liveMember, msg);
        if (result.error) {
          ws.sendJSON({ type: 'error', error: result.error, clientTempId: msg.clientTempId || null });
        }
        break;
      }
      case 'message:delete': {
        const result = handleDeleteMessage(liveMember, String(msg.messageId || ''));
        if (result.error) ws.sendJSON({ type: 'error', error: result.error });
        break;
      }
      case 'message:read':
        handleMarkRead(liveMember, String(msg.roomId || ''));
        break;
      case 'typing': {
        const roomId = String(msg.roomId || GROUP_ROOM_ID);
        if (!canAccessRoom(liveMember, roomId)) return;
        broadcastRoom(roomId, {
          type: 'typing',
          roomId,
          memberId: liveMember.id,
          memberName: liveMember.name,
          isTyping: !!msg.isTyping,
        }, liveMember.id);
        break;
      }
      default:
        break;
    }
  });

  ws.on('close', () => {
    const set = connections.get(member.id);
    if (set) {
      set.delete(ws);
      if (set.size === 0) {
        connections.delete(member.id);
        const liveMember = db.members.find((m) => m.id === member.id);
        const now = Date.now();
        if (liveMember) {
          liveMember.lastSeen = now;
          saveDbSoon();
        }
        broadcastAll({
          type: 'presence:update',
          memberId: member.id,
          online: false,
          lastSeen: now,
        });
      }
    }
  });
});

// Keepalive heartbeat every 25s (prevents cloud proxies like Render/Nginx from dropping idle sockets)
const heartbeat = setInterval(() => {
  for (const [, set] of connections.entries()) {
    for (const ws of set) {
      if (!ws.isAlive) {
        ws.close(1001, 'timeout');
        continue;
      }
      ws.isAlive = false;
      ws.ping();
    }
  }
}, 25000);
heartbeat.unref?.();

process.on('SIGTERM', () => {
  saveDbNow();
  server.close(() => process.exit(0));
});
process.on('SIGINT', () => {
  saveDbNow();
  server.close(() => process.exit(0));
});

server.listen(PORT, HOST, () => {
  console.log(`==================================================`);
  console.log(`  🌙 العثمانيون — خادم الدردشة العائلية v2.0`);
  console.log(`  URL:      http://${HOST}:${PORT}`);
  console.log(`  WebDir:   ${WEB_DIR}`);
  console.log(`  DataDir:  ${DATA_DIR}`);
  if (USING_DEFAULT_PIN) {
    console.log(`  ⚠️  OWNER_PIN غير مضبوط — الرمز الافتراضي المؤقت: ${INITIAL_OWNER_PIN}`);
    console.log(`      غيّره فورًا عبر متغير البيئة OWNER_PIN أو من لوحة المالك!`);
  } else {
    console.log(`  🔐 OWNER_PIN مضبوط بنجاح من متغيرات البيئة.`);
  }
  console.log(`==================================================`);
});
